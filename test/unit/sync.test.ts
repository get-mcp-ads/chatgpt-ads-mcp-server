/**
 * Behaviour synchronized from the getmcpads gateway at revision c1b22d03: reach metrics, cost
 * targets, multi-image and price rules, 429 handling, status and budget tools, review guidance
 * and hashed custom audience writes. Synthetic data only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAIAdsClient, openaiAdsComparable, type OpenAIAdsReportQuery } from "../../src/client.js";
import { hashMembers } from "../../src/audiences.js";
import { withOpenAIAdsGuidance } from "../../src/guidance.js";
import { OPENAI_ADS_OPERATIONS } from "../../src/schema.js";
import { account, accountId, apiKey, json, path, setup, stubFetch } from "./harness.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
const uuid = () => crypto.randomUUID();
const campaign = { name: "Paused acceptance campaign", status: "paused", budget: { lifetime_spend_limit_micros: 1000000 }, bidding_type: "impressions" };

/** Entities by path; POST updates or creates; records every request with its body. */
function api(extra: (route: string, method: string, body: any) => Response | undefined = () => undefined) {
  const entities = new Map<string, any>(), requests: { path: string; method: string; body?: any; form?: FormData }[] = [];
  const fetcher = vi.fn(async (input: unknown, init: RequestInit = {}) => {
    const route = path(input).replace("/v1", ""), method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ path: route, method, body, ...(init.body instanceof FormData ? { form: init.body } : {}) });
    const special = extra(route, method, body);
    if (special) return special;
    if (method === "GET") return json(route === "/ad_account" ? account : entities.get(route) ?? {});
    let data: any;
    if (route === "/campaigns") { data = { ...body, id: "cmpn_123" }; entities.set("/campaigns/cmpn_123", data); }
    else if (/^\/(campaigns|ad_groups|ads)\/[a-z]+_[^/]+$/.test(route)) { data = { ...entities.get(route), ...body }; entities.set(route, data); }
    else if (/\/(pause|activate|archive)$/.test(route)) { const target = route.replace(/\/(pause|activate|archive)$/, ""); data = { ...entities.get(target), status: { pause: "paused", activate: "active", archive: "archived" }[route.split("/").pop()!] }; entities.set(target, data); }
    else data = { ok: true };
    return json(data);
  });
  vi.stubGlobal("fetch", fetcher);
  return { entities, requests, posts: () => requests.filter(r => r.method !== "GET") };
}

describe("pinned contracts", () => {
  it("keeps 38 operations, bodiless lifecycle calls and idempotency on hierarchy creations only", () => {
    expect(OPENAI_ADS_OPERATIONS).toHaveLength(38);
    expect(OPENAI_ADS_OPERATIONS.filter(o => o.idempotentCreate).map(o => o.name)).toEqual(["openai_ads_create_campaign", "openai_ads_create_ad_group", "openai_ads_create_ad"]);
    expect(OPENAI_ADS_OPERATIONS.filter(o => /_(pause|activate|archive)_(campaign|ad_group|ad)$/.test(o.name)).every(o => o.body === null)).toBe(true);
  });
});

describe("reach and frequency", () => {
  const query: OpenAIAdsReportQuery = { adAccountId: accountId, since: "2026-10-14", until: "2026-10-15", level: "campaign", metrics: ["reach", "frequency", "unique_ctr"], timeGranularity: "none" };
  it("requests reach at the report level, reads flat or level-prefixed keys and says reach is not additive", async () => {
    const fetcher = stubFetch(() => json({ data: [{ campaign_id: "cmpn_1", reach: 1200, frequency: 2.5 }, { campaign_id: "cmpn_2", campaign_reach: 300, campaign_unique_ctr: 0.02 }], has_more: false }));
    const r = await new OpenAIAdsClient({ apiKey, accountId, enableWrites: false, enableActivation: false }).insights(query);
    expect(r.rows).toMatchObject([{ reach: 1200, frequency: 2.5 }, { reach: 300, unique_ctr: 0.02 }]);
    const call = fetcher.mock.calls.find(([u]) => path(u) === "/v1/ad_account/insights")!;
    expect(new URL(String(call[0])).searchParams.getAll("fields[]")).toEqual(expect.arrayContaining(["campaign.reach", "campaign.frequency", "campaign.unique_ctr"]));
    expect(r.notes.join(" ")).toContain("not additive");
  });
  it("segments reach by country with the segment values", async () => {
    stubFetch(() => json({ data: [{ country_name: "France", reach: 9999, country_reach: 800, country_cost_per_1000_reached: 12 }], has_more: false }));
    const r = await new OpenAIAdsClient({ apiKey, accountId, enableWrites: false, enableActivation: false }).insights({ ...query, metrics: ["reach", "cost_per_1000_reached"], breakdown: "country" });
    expect(r.rows[0]).toMatchObject({ country: "France", reach: 800, cost_per_1000_reached: 12 });
  });
});

describe("cost targets and creatives", () => {
  const op = (name: string) => OPENAI_ADS_OPERATIONS.find(o => o.name === name)!;
  const client = () => new OpenAIAdsClient({ apiKey, accountId, enableWrites: true, enableActivation: false });
  const target = { billing_event_type: "click", strategy: "target_cpa", target_micros: 25000000 };
  it("changes only the amount of an existing target, and creates targets through max_bid_micros", () => {
    expect(() => client().validateMutation(accountId, op("openai_ads_update_ad_group"), { ad_group_id: "adgrp_1", body: { bidding_config: target } })).not.toThrow();
    for (const [name, body] of [
      ["openai_ads_create_ad_group", { campaign_id: "cmpn_1", name: "Target group", status: "paused", bidding_config: target }],
      ["openai_ads_update_ad_group", { bidding_config: { ...target, max_bid_micros: 25000000 } }],
      ["openai_ads_update_ad_group", { bidding_config: { billing_event_type: "click", strategy: "target_cpc" } }],
    ] as const) expect(() => client().validateMutation(accountId, op(name), { ad_group_id: "adgrp_1", body })).toThrow(expect.objectContaining({ code: "TARGET_BID_UPDATE_ONLY" }));
    expect(() => client().validateMutation(accountId, op("openai_ads_update_ad_group"), { ad_group_id: "adgrp_1", body: { bidding_config: { billing_event_type: "click", max_bid_micros: 1000, target_micros: 1000 } } })).toThrow(expect.objectContaining({ code: "TARGET_STRATEGY_REQUIRED" }));
  });
  it("refuses a target amount change on a group that does not use that target", async () => {
    const f = api(), { call } = setup();
    f.entities.set("/ad_groups/adgrp_123", { id: "adgrp_123", name: "Group", status: "paused", bidding_config: { billing_event_type: "click", target_strategy: "target_cpc", target_micros: 500000 } });
    expect((await call("openai_ads_update_ad_group", { ad_group_id: "adgrp_123", requestId: uuid(), body: { bidding_config: { ...target } } })).data.error.code).toBe("TARGET_STRATEGY_MISMATCH");
    expect((await call("openai_ads_update_ad_group", { ad_group_id: "adgrp_123", requestId: uuid(), body: { bidding_config: { billing_event_type: "click", strategy: "target_cpc", target_micros: 600000 } } })).data.confirmationToken).toBeTruthy();
  });
  it("compares the read model with the request that produced it", () => {
    const read = { billing_event_type: "click", target_strategy: "target_cpa", target_micros: 25000000 };
    expect(openaiAdsComparable({ bidding_config: { billing_event_type: "click", max_bid_micros: 25000000 } }, { bidding_config: read }).actual.bidding_config).toEqual({ billing_event_type: "click", strategy: "fixed_bid", max_bid_micros: 25000000 });
    const amount = openaiAdsComparable({ bidding_config: target }, { bidding_config: read });
    expect(amount.actual.bidding_config).toEqual(amount.expected.bidding_config);
    const places = openaiAdsComparable({ targeting: { locations: { countries: ["FR", "DE"] } }, creative: { target_url: "https://Shop.example.org", file_ids: ["f1", "f2"] } }, { targeting: { locations: { include: [{ type: "country", country_code: "DE" }, { type: "country", country_code: "FR" }] } }, creative: { target_url: "https://shop.example.org/", images: [{ file_id: "f1" }, { file_id: "f2" }] } });
    expect(places.actual.targeting).toEqual(places.expected.targeting);
    expect(places.actual.creative).toMatchObject(places.expected.creative);
  });
  it("accepts 4 to 6 distinct images, refuses a chat_card price and requires a product template price", () => {
    const create = op("openai_ads_create_ad"), card = { type: "chat_card", title: "Title", body: "Copy", target_url: "https://shop.example.org/" };
    const check = (creative: Record<string, unknown>) => () => client().validateMutation(accountId, create, { body: { ad_group_id: "adgrp_1", name: "Ad", status: "paused", creative } });
    expect(check({ ...card, file_ids: ["f1", "f2", "f3", "f4"] })).not.toThrow();
    expect(check({ ...card, file_ids: ["f1", "f1", "f3", "f4"] })).toThrow(expect.objectContaining({ code: "INVALID_CREATIVE" }));
    expect(check({ ...card, file_id: "f1", file_ids: ["f1", "f2", "f3", "f4"] })).toThrow(expect.objectContaining({ code: "INVALID_CREATIVE" }));
    expect(check({ ...card, file_id: "f1", price: "10 EUR" })).toThrow(/price/);
    expect(check({ type: "product_ad_template", title: "{{product.title}}", body: "{{product.body}}" })).toThrow(/needs a price/);
  });
});

describe("throttled writes", () => {
  it("turns a 429 on the write into a wait and applies the same approved preview once afterwards", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-18T21:00:00.000Z"));
    let throttled = false;
    const f = api((route, method) => {
      if (method === "POST" && route === "/campaigns" && !throttled) { throttled = true; return json({ error: { message: "Too many requests" } }, 429, { "retry-after": "20" }); }
      return undefined;
    });
    const { call, store } = setup(), requestId = uuid();
    const { data: preview } = await call("openai_ads_create_campaign", { requestId, body: campaign });
    const { data: first } = await call("openai_ads_create_campaign", { requestId, body: campaign, confirm: true, confirmationToken: preview.confirmationToken });
    expect(first).toMatchObject({ applied: false, outcome: "rate_limited", retryAt: "2026-11-18T21:00:20.000Z", retrySafe: true });
    expect(store.read(preview.confirmationToken)?.state).toBe("PREVIEW");
    const { data: again } = await call("openai_ads_create_campaign", { requestId, body: campaign });
    expect(again.confirmationToken).toBe(preview.confirmationToken);
    expect((await call("openai_ads_create_campaign", { requestId, body: campaign, confirm: true, confirmationToken: again.confirmationToken })).data).toMatchObject({ applied: true, result: { id: "cmpn_123" } });
    expect(f.posts().map(r => r.path)).toEqual(["/campaigns", "/campaigns"]);
  });
  it("keeps a server error on the write uncertain and never reusable", async () => {
    api((route, method) => method === "POST" ? json({}, 500) : undefined);
    const { call, store } = setup(), requestId = uuid();
    const { data: preview } = await call("openai_ads_create_campaign", { requestId, body: campaign });
    await call("openai_ads_create_campaign", { requestId, body: campaign, confirm: true, confirmationToken: preview.confirmationToken });
    expect(store.read(preview.confirmationToken)?.state).not.toBe("PREVIEW");
  });
});

describe("status and budget tools", () => {
  it("pauses through the native pause call and shows the current status", async () => {
    const f = api(), { call } = setup();
    f.entities.set("/campaigns/cmpn_123", { id: "cmpn_123", name: "Campaign", status: "active", budget: { daily_spend_limit_micros: 20000000 } });
    const { data: preview } = await call("openai_ads_update_campaign_status", { campaignId: "cmpn_123", status: "paused" });
    expect(preview).toMatchObject({ applied: false, action: "openai_ads_update_campaign_status", summary: { currentStatus: "active", newStatus: "paused" } });
    expect(f.posts()).toHaveLength(0);
    const { data: applied } = await call("openai_ads_update_campaign_status", { campaignId: "cmpn_123", status: "paused", confirm: true });
    expect(applied).toMatchObject({ applied: true, verification: { confirmed: true } });
    expect(f.posts().map(r => r.path)).toEqual(["/campaigns/cmpn_123/pause"]);
    expect((await call("openai_ads_update_campaign_status", { campaignId: "cmpn_123", status: "paused" })).data).toMatchObject({ unchanged: true });
  });
  it("refuses reactivation without the activation flag", async () => {
    const f = api(), { call } = setup();
    f.entities.set("/ads/ad_123", { id: "ad_123", name: "Ad", status: "paused" });
    expect((await call("openai_ads_update_ad_status", { adId: "ad_123", status: "active" })).data.error.code).toBe("ACTIVATION_DISABLED");
    expect(f.posts()).toHaveLength(0);
  });
  it("changes a daily budget in micros and refuses the other budget kind", async () => {
    const f = api(), { call } = setup();
    f.entities.set("/campaigns/cmpn_123", { id: "cmpn_123", name: "Campaign", status: "paused", budget: { daily_spend_limit_micros: 20000000 } });
    const { data: preview } = await call("openai_ads_update_campaign_budget", { campaignId: "cmpn_123", dailyBudget: 35.5 });
    expect(preview.summary).toEqual({ target: "cmpn_123", budgetKind: "daily", currentBudget: 20, newBudget: 35.5 });
    await call("openai_ads_update_campaign_budget", { campaignId: "cmpn_123", dailyBudget: 35.5, confirm: true });
    expect(f.posts()).toEqual([expect.objectContaining({ path: "/campaigns/cmpn_123", body: { budget: { daily_spend_limit_micros: 35500000 } } })]);
    expect((await call("openai_ads_update_campaign_budget", { campaignId: "cmpn_123", lifetimeBudget: 100 })).data.error.code).toBe("BUDGET_KIND_MISMATCH");
    expect((await call("openai_ads_update_campaign_budget", { campaignId: "cmpn_123", dailyBudget: 1, lifetimeBudget: 100 })).data.error.code).toBe("BUDGET_REQUIRED");
  });
});

describe("review and bidding guidance", () => {
  it("explains a rejected review and a retiring Max Bid", () => {
    expect(withOpenAIAdsGuidance({ id: "ad_1", review: { status: "rejected", reason: "crawler_404" } })).toMatchObject({ guidance: { review: { status: "rejected", reason: "crawler_404", fix: expect.stringContaining("404") } } });
    expect(withOpenAIAdsGuidance({ id: "adgrp_1", bidding_config: { billing_event_type: "click", strategy: "fixed_bid", max_bid_micros: 500000 } })).toMatchObject({ guidance: { bidding: { code: "MAX_BID_RETIRING", retiresOn: "2027-01-01" } } });
    expect(withOpenAIAdsGuidance({ id: "ad_2", review: { status: "approved" } })).not.toHaveProperty("guidance");
  });
});

describe("custom audiences", () => {
  const email = "Person.One+tag@Example.ORG ", digest = async (v: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))), b => b.toString(16).padStart(2, "0")).join("");
  it("normalizes and hashes identifiers, removes duplicates and names invalid ones by position only", async () => {
    const r = await hashMembers([{ email }, { email: "person.one+tag@example.org" }, { phone: "00 33 6 12 34 56 78" }]);
    expect(r.identifiers).toEqual([{ identifier_type: "email_sha256", identifier: await digest("person.one+tag@example.org") }, { identifier_type: "phone_number_sha256", identifier: await digest("+33612345678") }]);
    expect(r.summary).toMatchObject({ count: 2, duplicatesRemoved: 1 });
    await expect(hashMembers([{ email: "no-at-sign" }, { phone: "0612345678" }])).rejects.toMatchObject({ code: "INVALID_IDENTIFIERS", message: expect.not.stringContaining("no-at-sign") });
  });
  it("creates an audience from a hashed list file and never sends or returns a raw identifier", async () => {
    const f = api((route, method) => {
      if (route === "/custom_audiences" && method === "GET") return json({ data: [{ id: "ca_old", name: "Other", status: "ready" }], has_more: false });
      if (route === "/uploads") return json({ file_id: "file_list" });
      if (route === "/custom_audiences" && method === "POST") return json({ id: "ca_new", name: "Buyers", status: "processing" });
      if (route === "/custom_audiences/ca_new") return json({ id: "ca_new", name: "Buyers", status: "processing" });
      return undefined;
    });
    const { call } = setup(), requestId = uuid(), args = { requestId, name: "Buyers", members: [{ email }] };
    const { data: preview } = await call("openai_ads_create_custom_audience", args);
    expect(JSON.stringify(preview)).not.toContain("Example.ORG");
    expect(f.posts()).toHaveLength(0);
    const { data: applied } = await call("openai_ads_create_custom_audience", { ...args, confirm: true, confirmationToken: preview.confirmationToken });
    expect(applied).toMatchObject({ applied: true, result: { id: "ca_new" }, verification: { confirmed: true } });
    const upload = f.posts().find(r => r.path === "/uploads")!;
    expect(await (upload.form!.get("file") as Blob).text()).toBe(await digest("person.one+tag@example.org"));
    expect(f.posts().find(r => r.path === "/custom_audiences")!.body).toMatchObject({ name: "Buyers", file_id: "file_list", identifier_type: "email_sha256" });
    expect(JSON.stringify(f.requests.map(r => r.body))).not.toMatch(/example\.org/i);
  });
  it("refuses a name already used by an active audience before anything is sent", async () => {
    const f = api((route, method) => route === "/custom_audiences" && method === "GET" ? json({ data: [{ id: "ca_old", name: "Buyers", status: "ready" }], has_more: false }) : undefined);
    expect((await setup().call("openai_ads_create_custom_audience", { requestId: uuid(), name: "Buyers" })).data.error.code).toBe("AUDIENCE_NAME_EXISTS");
    expect(f.posts()).toHaveLength(0);
  });
  it("adds members to a ready audience with its expected revision", async () => {
    const f = api((route, method) => {
      if (route === "/custom_audiences/ca_1") return json({ id: "ca_1", name: "Buyers", status: "ready", membership_revision: 3 });
      if (route === "/custom_audiences/ca_1/add" && method === "POST") return json({ operation_id: "op_1", custom_audience_id: "ca_1", status: "pending" });
      if (route === "/custom_audiences/ca_1/operations/op_1") return json({ operation_id: "op_1", custom_audience_id: "ca_1", status: "pending" });
      return undefined;
    });
    const { call } = setup(), requestId = uuid(), args = { requestId, customAudienceId: "ca_1", members: [{ phone: "+33612345678" }] };
    const { data: preview } = await call("openai_ads_add_custom_audience_members", args);
    const { data: applied } = await call("openai_ads_add_custom_audience_members", { ...args, confirm: true, confirmationToken: preview.confirmationToken });
    expect(applied).toMatchObject({ applied: true, verification: { confirmed: null, mode: "asynchronous_operation_receipt" } });
    expect(f.posts()[0].body).toEqual({ expected_revision: 3, identifiers: [{ identifier_type: "phone_number_sha256", identifier: await digest("+33612345678") }] });
  });
});
