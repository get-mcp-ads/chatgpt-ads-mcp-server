# Changelog

## 1.1.0 - 2026-12-10 - Reach, cost targets, audiences and status tools
- `openai_ads_get_insights` accepts the reach and frequency metrics (`reach`, `frequency`, `click_reach`, `click_frequency`, `total_reach`, `total_frequency`, `unique_ctr`, `unique_cpc`, `cost_per_1000_reached`), also with a breakdown, and notes that reach is not additive.
- Pinned contracts regenerated from the OpenAPI document retrieved on 2026-12-09, including the custom audience definitions.
- Cost targets: `target_cpc` and `target_cpa` can be sent only to change the amount of an ad group's existing target. A fixed click bid that reads back as a target is confirmed as the request that produced it. Write context and write schema explain the change and the Max Bid retirement on 1 January 2027.
- New write tools `openai_ads_update_campaign_status`, `openai_ads_update_ad_group_status` and `openai_ads_update_ad_status` pause or reactivate one entity and show its current status. Reactivation still requires `OPENAI_ADS_ENABLE_ACTIVATION=true`.
- New write tool `openai_ads_update_campaign_budget` changes a daily or lifetime budget in major units of the account currency.
- New write tools `openai_ads_create_custom_audience` and `openai_ads_add_custom_audience_members`. Emails and E.164 phones are normalized and SHA-256 hashed by this server before any request; raw identifiers are never sent, kept or returned.
- A confirmed write throttled with HTTP 429 returns `outcome: "rate_limited"` with `retryAt`, and the same preview can be confirmed again.
- `openai_ads_get_ad` and `openai_ads_get_ads` add `guidance.review` with the fix for a rejected review; `openai_ads_get_ad_group` and `openai_ads_get_ad_groups` add `guidance.bidding` for groups still on Max Bid.
- Chat cards accept 4 to 6 distinct `file_ids`. A price on a chat card is refused, since ChatGPT Ads drops it, and a product template needs one.
- Image uploads no longer require 640 x 640; OpenAI checks the size. A feed product update names the products missing from the feed.
- A new ad group or ad missing from its parent inventory is read again twice before verification is reported incomplete.
- Update the lockfile to `hono` 4.13.24, `@hono/node-server` 2.1.11 and `cross-spawn` 7.1.2, which fix the advisories GHSA-ghv9-86vm-4v8m, GHSA-jpvv-r467-5p4w and GHSA-4m76-xfj5-7975 among others. `npm audit --omit=dev` reports no vulnerability again.

## 1.0.2 - 2026-11-08 - Maintainer metadata update
- List the getmcpads team as maintainer in `package.json`, the README and `SOURCE_SYNC.md`.
- No change to tools, parameters, descriptions or runtime behaviour.

## 1.0.1 - 2026-10-26 - Zod 4 security update
- Update `zod` to 4.6.7. Every Zod release before 4.6.6 is covered by the high-severity advisory GHSA-mrhx-c7xc-m3w5: validating an oversized constrained collection can exhaust memory, and no Zod 3 release carries the fix. `npm audit --omit=dev` reports no vulnerability again.
- Keep the Zod 3 validation behaviour. A parameter default is still validated and completed before use, so an omitted object must still supply its required fields.
- Keep each parameter's own description when the parameter is optional or has a default. Zod 4 stores a description on the wrapped schema only, so the shared fallback description could otherwise replace it.
- Tool names, parameters and descriptions published over MCP are unchanged. `server-card.json` is regenerated with Zod 4's JSON Schema output, which spells some constraints differently.

## 1.0.0 - 2026-10-23 - First standalone release
- Create the first standalone server for the ChatGPT Ads Advertiser API, ported from the hosted getmcpads gateway at revision 3e1c2c8.
- Expose 30 read tools, 28 write tools that are disabled by default, and one guide resource.
- Read the account, campaigns, ad groups, ads, chat card creatives, performance insights with country, device and platform breakdowns, conversion setup and insights, product feeds, custom audiences, audit logs, spend limits and Bulk API jobs.
- Pin the native request schemas to the public OpenAPI document (sha256 `266e7e19`), with a generator that refreshes them from a saved copy.
- Scope every call to the account in `OPENAI_ADS_ACCOUNT_ID` and verify on the first request that the API key belongs to it.
- Preview every write and apply only the exact saved preview after confirmation. Creations are paused, activation needs its own flag, and nothing is retried automatically.
- Send requests only to `api.ads.openai.com`, refuse redirects, bound response size and time, and redact the key from provider text.
- Require Node.js 22.23.4, 24.22.1, 26.12.1 or newer within each line, and warn on stderr when the runtime lacks the October 2026 security fixes.
