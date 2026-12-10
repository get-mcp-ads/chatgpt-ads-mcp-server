/**
 * chatgpt-ads-mcp-server: an open-source MCP server for the ChatGPT Ads Advertiser API.
 * Copyright 2026 GetMCPAds. https://www.getmcpads.com
 * SPDX-License-Identifier: Apache-2.0
 *
 * ChatGPT Ads custom audiences: creation, then member additions.
 * Source: https://developers.openai.com/ads/custom-audiences and the pinned OpenAPI contracts
 * (CreateCustomAudienceBody, CustomAudienceMembershipMutationBody, UploadBlobBody).
 *
 * Customer identifiers are normalized and SHA-256 hashed here, before anything else sees them:
 * OpenAI receives digests only, the in-memory preview keeps counts and a digest of the set, and
 * previews, receipts and errors never carry a raw or hashed identifier.
 */
import { z } from "zod";
import { OpenAIAdsError, type OpenAIAdsClient } from "./client.js";
import { adsHash } from "./schema.js";
import { accountParam as account, type Collector, type ToolContext } from "./context.js";
import type { ToolResult } from "./tool-errors.js";

export const AUDIENCE_DOCS = "https://developers.openai.com/ads/custom-audiences";
/** The small-update path of an inline addition: documented batches of up to 10,000 identifiers. */
export const AUDIENCE_MAX_MEMBERS = 10_000;
type Digest = { identifier_type: "email_sha256" | "phone_number_sha256"; identifier: string };

const member = z.object({
  email: z.string().max(320).optional().describe("Customer email address. Trimmed and lowercased, then hashed."),
  phone: z.string().max(40).optional().describe("Customer phone number in E.164 form, with + and the country code. Hashed."),
  email_sha256: z.string().max(128).optional().describe("SHA-256 of a normalized email, 64 hexadecimal characters."),
  phone_number_sha256: z.string().max(128).optional().describe("SHA-256 of an E.164 phone number, 64 hexadecimal characters."),
}).strict().refine(m => Object.values(m).filter(v => v !== undefined).length === 1, "Give exactly one identifier per member.");
export const audienceMembers = z.array(member).min(1).max(AUDIENCE_MAX_MEMBERS)
  .describe("Customers, one identifier each: email, phone (E.164 with + and country code), or an existing SHA-256 digest (email_sha256, phone_number_sha256). This server normalizes and hashes them; raw values are never sent, kept or returned.");

const hex = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), b => b.toString(16).padStart(2, "0")).join("");

/**
 * The documented rule: trim and lowercase an email (dots and plus tags kept); a phone in E.164 with +
 * and its country code; SHA-256 of the UTF-8 value without a trailing newline, as 64 lowercase
 * hexadecimal characters. Spaces, dots, hyphens and parentheses are removed from a phone and a leading
 * 00 becomes +; a national number without its country code is refused, never guessed. Invalid entries
 * are named by position only.
 */
export async function hashMembers(members: z.infer<typeof audienceMembers>) {
  const invalid: number[] = [], digests = new Map<string, Digest>();
  for (const [index, m] of members.entries()) {
    let digest: Digest | null = null;
    if (m.email !== undefined) {
      const value = m.email.trim().toLowerCase();
      if (/^[^\s@]+@[^\s@]+$/.test(value)) digest = { identifier_type: "email_sha256", identifier: await hex(value) };
    } else if (m.phone !== undefined) {
      let value = m.phone.trim().replace(/[\s().-]/g, "");
      if (value.startsWith("00")) value = "+" + value.slice(2);
      if (/^\+[1-9]\d{6,14}$/.test(value)) digest = { identifier_type: "phone_number_sha256", identifier: await hex(value) };
    } else {
      const [type, value] = m.email_sha256 !== undefined ? ["email_sha256", m.email_sha256] as const : ["phone_number_sha256", m.phone_number_sha256!] as const;
      if (/^[0-9a-f]{64}$/i.test(value.trim())) digest = { identifier_type: type, identifier: value.trim().toLowerCase() };
    }
    if (digest) digests.set(`${digest.identifier_type}:${digest.identifier}`, digest);
    else invalid.push(index);
  }
  if (invalid.length) throw new OpenAIAdsError(400, "INVALID_IDENTIFIERS", `Members at positions ${invalid.slice(0, 20).join(", ")}${invalid.length > 20 ? ` and ${invalid.length - 20} more` : ""} (from 0) are not valid: an email needs one @, a phone E.164 with + and its country code, a digest 64 hexadecimal characters. No value is repeated here and nothing was sent.`);
  const identifiers = [...digests.values()].sort((a, b) => a.identifier_type.localeCompare(b.identifier_type) || a.identifier.localeCompare(b.identifier));
  const count = (type: Digest["identifier_type"]) => identifiers.filter(d => d.identifier_type === type).length;
  return {
    identifiers,
    summary: { count: identifiers.length, email_sha256: count("email_sha256"), phone_number_sha256: count("phone_number_sha256"), duplicatesRemoved: members.length - identifiers.length, setSha256: await adsHash(identifiers), hashing: "SHA-256 of the normalized value, computed by this server; raw identifiers are not kept" },
  };
}

/** One identifier type: a TXT list of digests with its identifier_type. Both: a CSV with one digest column each, resolved by `auto`. */
export function audienceFile(identifiers: Digest[], requestId: string) {
  const types = [...new Set(identifiers.map(d => d.identifier_type))];
  const text = types.length === 1 ? identifiers.map(d => d.identifier).join("\n")
    : ["email_sha256,phone_number_sha256", ...identifiers.map(d => d.identifier_type === "email_sha256" ? `${d.identifier},` : `,${d.identifier}`)].join("\n");
  const bytes = new TextEncoder().encode(text), csv = types.length > 1;
  return { bytes, mimetype: csv ? "text/csv" as const : "text/plain" as const, filename: `audience-${requestId}.${csv ? "csv" : "txt"}`, file_size: bytes.byteLength, ...(csv ? { identifier_resolution: "auto" as const } : { identifier_type: types[0] }) };
}

const approval = {
  requestId: z.string().guid().describe("A UUID you choose for this exact change. Keep it for the preview, the confirmation and any later reconciliation."),
  confirm: z.boolean().prefault(false).describe("false returns a saved preview and changes nothing. true applies only that exact preview after the person explicitly approved it."),
  confirmationToken: z.string().guid().optional().describe("The confirmationToken returned by the preview of these exact arguments. Required with confirm:true."),
};

/** Non-archived audiences carrying this exact name: a lost creation reply shows up here. */
async function sameName(client: OpenAIAdsClient, id: string, name: string) {
  const found: string[] = [];
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await client.native(id, "openai_ads_get_custom_audiences", { query: { limit: 500, ...(after ? { after } : {}) } });
    if (!Array.isArray(result.data)) throw new OpenAIAdsError(502, "INVALID_RESPONSE", "ChatGPT Ads returned an incomplete audience list.");
    for (const a of result.data as Record<string, unknown>[]) if (a.name === name && a.status !== "archived" && typeof a.id === "string") found.push(a.id);
    if (result.has_more !== true) return found;
    if (typeof result.last_id !== "string" || result.last_id === after) throw new OpenAIAdsError(502, "INVALID_RESPONSE", "ChatGPT Ads omitted the audience list cursor.");
    after = result.last_id;
  }
  throw new OpenAIAdsError(409, "AUDIENCE_INVENTORY_INCOMPLETE", "The account has more audiences than can be checked for this name. Nothing was created.");
}

export function registerOpenAIAudienceWrites(c: Collector, ctx: ToolContext, handle: (fn: (raw: Record<string, unknown>) => Promise<unknown>) => (raw: Record<string, unknown>) => Promise<ToolResult>): void {
  const { client, mutations } = ctx;
  const gate = (id: string) => { client.scope(id); if (!client.writesEnabled) throw new OpenAIAdsError(403, "WRITES_DISABLED", "ChatGPT Ads audience writes are disabled. Set OPENAI_ADS_ENABLE_WRITES=true to enable them."); };

  const createShape = {
    adAccountId: account,
    name: z.string().trim().min(3).max(1000).describe("Audience name, at least 3 characters, unique among the account's active audiences."),
    description: z.string().max(1000).optional().describe("Optional internal note about the audience."),
    members: audienceMembers.optional().describe("Optional first customers, sent as one hashed list file. Omit for an empty audience (accounts with small audiences enabled), then add members."),
    ...approval,
  };
  c.tool("openai_ads_create_custom_audience", "Create a ChatGPT Ads custom audience, empty or with first customers. Emails and E.164 phones are normalized and SHA-256 hashed by this server; raw identifiers are never sent, kept or returned. Refused when an active audience already has the name. Not for campaigns targeting the EEA or Switzerland. Previews by default; confirm:true applies the saved preview once the person approves. Nothing is retried automatically.", createShape, handle(async raw => {
    const a = z.object(createShape).strict().parse(raw);
    gate(a.adAccountId);
    const hashed = a.members ? await hashMembers(a.members) : null, file = hashed ? audienceFile(hashed.identifiers, a.requestId) : null;
    const fields = { name: a.name, ...(a.description !== undefined ? { description: a.description } : {}) };
    const listFields = file ? { filename: file.filename, mimetype: file.mimetype, file_size: file.file_size, ...("identifier_type" in file ? { identifier_type: file.identifier_type } : { identifier_resolution: file.identifier_resolution }) } : null;
    const change = { ...fields, members: hashed?.summary ?? null, list: listFields, docs: AUDIENCE_DOCS };
    return mutations.run(a.adAccountId, "openai_ads_create_custom_audience", a.requestId, change, a.confirm, a.confirmationToken, async () => {
      const existing = await sameName(client, a.adAccountId, a.name);
      if (existing.length) throw new OpenAIAdsError(409, "AUDIENCE_NAME_EXISTS", `An active audience already has this name (${existing.join(", ")}). Use it, or choose another name. Nothing was created.`);
      const acc = await client.account(a.adAccountId);
      return { id: acc.id, currency: acc.currency_code, timezone: acc.timezone };
    }, async () => {
      if (!file) return client.createCustomAudience(a.adAccountId, fields);
      const upload = await client.uploadAudienceFile(a.adAccountId, file.bytes, file.mimetype, file.filename);
      return client.createCustomAudience(a.adAccountId, { ...fields, file_id: upload.file_id, ...listFields });
    }, async r => {
      const current = await client.native(a.adAccountId, "openai_ads_get_custom_audience", { custom_audience_id: String(r.id) });
      return {
        confirmed: current.id === r.id && current.name === a.name && (a.description === undefined || current.description === a.description), mode: "native_readback", current,
        nextAction: "Read openai_ads_get_custom_audience until status is ready before adding members or targeting it. Exclusion has no minimum size; inclusion and bid multipliers need about 25,000 matched users.",
      };
    });
  }));

  const addShape = {
    adAccountId: account,
    customAudienceId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).describe("Exact native ID of a ready custom audience in the configured account."),
    members: audienceMembers,
    ...approval,
  };
  c.tool("openai_ads_add_custom_audience_members", "Add up to 10,000 customers to a ready ChatGPT Ads custom audience. Emails and E.164 phones are normalized and SHA-256 hashed by this server; raw identifiers are never sent, kept or returned. The preview binds the audience's membership revision. Then poll openai_ads_get_audience_operation. Previews by default; confirm:true applies the saved preview once the person approves. Nothing is retried automatically.", addShape, handle(async raw => {
    const a = z.object(addShape).strict().parse(raw);
    gate(a.adAccountId);
    const hashed = await hashMembers(a.members);
    let read: Record<string, unknown> | null = null;
    return mutations.run(a.adAccountId, "openai_ads_add_custom_audience_members", a.requestId, { customAudienceId: a.customAudienceId, members: hashed.summary, docs: AUDIENCE_DOCS }, a.confirm, a.confirmationToken, async () => {
      const current = await client.native(a.adAccountId, "openai_ads_get_custom_audience", { custom_audience_id: a.customAudienceId });
      if (current.id !== a.customAudienceId) throw new OpenAIAdsError(502, "INVALID_RESPONSE", "The audience readback returned another audience.");
      if (current.status !== "ready") throw new OpenAIAdsError(409, "AUDIENCE_NOT_READY", `This audience is ${String(current.status)}. Add members once it is ready; nothing was sent.`);
      read = current;
      // The approval binds the revision: a membership change in between makes the preview stale.
      return { id: current.id, name: current.name, status: current.status, membership_revision: current.membership_revision ?? null };
    }, () => {
      const revision = read?.membership_revision;
      return client.addCustomAudienceMembers(a.adAccountId, a.customAudienceId, { ...(Number.isInteger(revision) ? { expected_revision: revision } : {}), identifiers: hashed.identifiers }, a.requestId);
    }, async r => {
      const operation = await client.native(a.adAccountId, "openai_ads_get_audience_operation", { custom_audience_id: a.customAudienceId, operation_id: String(r.operation_id) });
      const bound = operation.operation_id === r.operation_id && operation.custom_audience_id === a.customAudienceId;
      // Accepted is not processed: only a succeeded operation confirms the change.
      return {
        confirmed: !bound || operation.status === "failed" ? false : operation.status === "succeeded" ? true : null, mode: "asynchronous_operation_receipt", operation,
        nextAction: "Poll openai_ads_get_audience_operation until succeeded or failed, then read the audience for its new membership_revision. Never resubmit with a new requestId to retry.",
      };
    });
  }));
}
