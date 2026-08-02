import type { Env } from "../types/env";
import type { RiskLevel } from "../types/tool-results";
import { AppError } from "../google-ads/errors";
import { consumeRateLimit } from "../db/repositories";

/**
 * Canonical risk classification for every tool in the catalog, including the
 * phase-2 names that are not registered yet. Registration reads from here so a
 * tool can never ship without an explicit risk level.
 */
export const TOOL_RISK: Record<string, RiskLevel> = {
  // Accounts & access
  list_google_ads_customers: "LOW",
  get_google_ads_account_info: "LOW",
  send_google_ads_invitation: "HIGH",

  // Campaigns
  get_google_ads_campaigns: "LOW",
  get_google_ads_campaign_metrics: "LOW",
  create_google_ads_campaign: "MEDIUM",
  update_google_ads_campaign: "MEDIUM",
  pause_google_ads_campaign: "MEDIUM",
  enable_google_ads_campaign: "HIGH",
  set_google_ads_geo_targeting: "MEDIUM",
  set_google_ads_language_targeting: "MEDIUM",
  update_google_ads_network_settings: "MEDIUM",
  create_google_ads_pmax_campaign: "MEDIUM",
  create_google_ads_shopping_listing_group_tree: "MEDIUM",

  // Ad groups
  get_google_ads_ad_groups: "LOW",
  get_google_ads_ad_group_metrics: "LOW",
  create_google_ads_ad_group: "MEDIUM",
  update_google_ads_ad_group: "MEDIUM",

  // Ads
  get_google_ads_ads: "LOW",
  get_google_ads_ad_metrics: "LOW",
  create_google_ads_responsive_search_ad: "MEDIUM",
  pause_google_ads_ad: "MEDIUM",
  enable_google_ads_ad: "HIGH",
  update_google_ads_video_ad_text: "MEDIUM",

  // Keywords
  get_google_ads_keywords: "LOW",
  get_google_ads_keyword_metrics: "LOW",
  get_google_ads_keyword_ideas: "LOW",
  get_google_ads_negative_keywords: "LOW",
  add_google_ads_keywords: "MEDIUM",
  add_google_ads_negative_keywords: "MEDIUM",
  pause_google_ads_keyword: "MEDIUM",
  enable_google_ads_keyword: "HIGH",
  update_google_ads_keyword_bid: "MEDIUM",
  remove_google_ads_keywords: "HIGH",
  remove_google_ads_negative_keywords: "HIGH",

  // Reports
  get_google_ads_search_terms_report: "LOW",
  get_google_ads_geo_performance: "LOW",
  get_google_ads_device_performance: "LOW",
  get_google_ads_hour_of_day_performance: "LOW",
  get_google_ads_auction_insights: "LOW",
  get_google_ads_bidding_strategy_report: "LOW",

  // Advanced
  execute_google_ads_gaql_query: "LOW",
  execute_google_ads_mutate: "HIGH",
  query_google_ads_api_docs: "LOW",
  submit_feedback: "LOW",

  // Assets & creatives
  list_google_ads_assets: "LOW",
  upload_google_ads_asset: "LOW",
  get_google_ads_pmax_asset_groups: "LOW",
  update_google_ads_pmax_asset_group: "MEDIUM",
  create_google_ads_image_assets_from_urls: "MEDIUM",

  // Audiences
  get_google_ads_audiences: "LOW",
  create_google_ads_custom_audience: "MEDIUM",
  add_google_ads_audience_to_campaign: "MEDIUM",

  // Extensions
  get_google_ads_extensions: "LOW",
  create_google_ads_sitelink: "MEDIUM",
  create_google_ads_callout: "MEDIUM",
  create_google_ads_structured_snippet: "MEDIUM",
  update_google_ads_extension_status: "MEDIUM",
  remove_google_ads_extension: "HIGH",

  // Billing
  list_google_ads_invoices: "LOW",
  download_google_ads_invoice_pdf: "LOW",

  // Connection management
  refresh_google_ads_accounts: "LOW",
};

export function riskFor(toolName: string): RiskLevel {
  const risk = TOOL_RISK[toolName];
  if (!risk) {
    // Fail closed: an unclassified tool is treated as the most dangerous.
    return "HIGH";
  }
  return risk;
}

/** Tools that always demand a fresh, explicit confirmation token. */
export function alwaysRequiresConfirmation(toolName: string): boolean {
  return riskFor(toolName) === "HIGH";
}

export interface RateLimitRule {
  limit: number;
  windowSeconds: number;
}

/** Per-user quotas, straight from the build spec. */
export const RATE_LIMITS: Record<string, RateLimitRule> = {
  read: { limit: 60, windowSeconds: 60 },
  write: { limit: 10, windowSeconds: 60 },
  raw_gaql: { limit: 20, windowSeconds: 60 },
  raw_mutate: { limit: 2, windowSeconds: 60 },
  account_refresh: { limit: 3, windowSeconds: 900 },
};

export function rateLimitBucketFor(toolName: string): keyof typeof RATE_LIMITS {
  if (toolName === "execute_google_ads_gaql_query") return "raw_gaql";
  if (toolName === "execute_google_ads_mutate") return "raw_mutate";
  if (toolName === "refresh_google_ads_accounts") return "account_refresh";
  return riskFor(toolName) === "LOW" ? "read" : "write";
}

export async function enforceRateLimit(env: Env, appUserId: string, toolName: string): Promise<void> {
  const bucket = rateLimitBucketFor(toolName);
  const rule = RATE_LIMITS[bucket];
  const verdict = await consumeRateLimit(env, `${appUserId}:${bucket}`, rule.limit, rule.windowSeconds);

  if (!verdict.allowed) {
    throw new AppError({
      code: "RATE_LIMITED",
      message: `Rate limit reached for ${bucket} operations (${rule.limit} per ${rule.windowSeconds}s).`,
      retryable: true,
      suggestedAction: `Retry in ${verdict.retryAfterSeconds} seconds.`,
      httpStatus: 429,
      details: { retry_after_seconds: verdict.retryAfterSeconds },
    });
  }
}
