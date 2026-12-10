/**
 * chatgpt-ads-mcp-server: an open-source MCP server for the ChatGPT Ads Advertiser API.
 * Copyright 2026 GetMCPAds. https://www.getmcpads.com
 * SPDX-License-Identifier: Apache-2.0
 *
 * Guidance added to entity reads: the native review reason of a rejected ad with its fix, and
 * the retirement of Max Bid on click and conversion ad groups.
 */
const CRAWLER_FIX = "Make the destination page publicly reachable by the ChatGPT Ads crawler without login, captcha or bot blocking, then request a new review.";

const REVIEW_FIXES: Record<string, string> = {
  crawl_failed: "The landing page could not be crawled. " + CRAWLER_FIX,
  crawler_bot_blocked: "The site blocked the crawler as a bot. Allow it in the firewall or bot protection. " + CRAWLER_FIX,
  crawler_captcha: "The crawler hit a captcha. " + CRAWLER_FIX,
  crawler_login_required: "The landing page requires a login. Use a public page as destination.",
  crawler_400: "The landing page answered HTTP 400. Check the destination URL and its parameters.",
  crawler_401: "The landing page answered HTTP 401 (authentication required). Use a public page as destination.",
  crawler_403: "The landing page answered HTTP 403 (forbidden). " + CRAWLER_FIX,
  crawler_404: "The landing page answered HTTP 404. Fix the destination URL.",
  crawler_408: "The landing page timed out. Check page speed and availability, then request a new review.",
  crawler_410: "The landing page is gone (HTTP 410). Use a live destination URL.",
  crawler_429: "The site rate-limited the crawler (HTTP 429). Relax rate limiting for it, then request a new review.",
  crawler_500: "The landing page answered a server error (HTTP 500). Fix the page, then request a new review.",
  crawler_502: "The landing page answered HTTP 502. Check the server or CDN, then request a new review.",
  crawler_503: "The landing page was unavailable (HTTP 503). Request a new review once it is up.",
  crawler_504: "The landing page timed out at the gateway (HTTP 504). Check the server or CDN, then request a new review.",
  robots_txt: "robots.txt disallows the crawler on this page. Allow it, then request a new review.",
  unsupported_content_type: "The destination is not an HTML page. Link to a web page, not a file.",
  landing_page_image_processing_failed: "Images on the landing page could not be processed. Check that they load publicly.",
  landing_page_unusable: "The landing page was judged unusable (empty, broken or not matching the ad). Fix the page or choose another destination.",
  missing_favicon: "The site has no favicon. Add one, then request a new review.",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

export function openaiAdsReviewGuidance(review: unknown) {
  if (!object(review) || review.status !== "rejected" && review.status !== "in_review") return null;
  if (review.status === "in_review") return { status: "in_review", fix: "The ad is in review and cannot serve yet. No change is needed." };
  const reason = typeof review.reason === "string" ? review.reason : null;
  return {
    status: "rejected",
    reason,
    fix: (reason && Object.hasOwn(REVIEW_FIXES, reason) ? REVIEW_FIXES[reason] : null) ?? "Read the review message in Ads Manager and its Policy Center for the applicable policy, then revise the ad or request a new review. Approval guidelines are unchanged.",
    ...(typeof review.screenshot_url === "string" ? { screenshot_url: review.screenshot_url } : {}),
  };
}

export function openaiAdsBiddingNotice(bidding: unknown) {
  if (!object(bidding) || bidding.billing_event_type !== "click" || bidding.strategy !== "fixed_bid" || typeof bidding.max_bid_micros !== "number") return null;
  return {
    code: "MAX_BID_RETIRING",
    retiresOn: "2027-01-01",
    message: "This ad group still uses Max Bid or Max CPC, which retire on 1 January 2027. ChatGPT Ads will then treat this amount as a target average cost per click (clicks campaign) or per conversion (conversions campaign). Compare it with the recent actual CPC or CPA and adjust before then: a restrictive target or a weak conversion signal reduces delivery.",
  };
}

export function withOpenAIAdsGuidance<T>(entity: T): T {
  if (!object(entity)) return entity;
  const guidance: Record<string, unknown> = {};
  const review = openaiAdsReviewGuidance(entity.review);
  if (review) guidance.review = review;
  const bidding = openaiAdsBiddingNotice(entity.bidding_config);
  if (bidding) guidance.bidding = bidding;
  return Object.keys(guidance).length ? { ...entity, guidance } : entity;
}

export function withOpenAIAdsPageGuidance<T>(page: T): T {
  if (!object(page) || !Array.isArray(page.data)) return page;
  return { ...page, data: page.data.map(withOpenAIAdsGuidance) };
}
