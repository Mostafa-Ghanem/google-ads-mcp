/**
 * A small, self-contained GAQL knowledge base.
 *
 * It exists so the model can answer "which resource and fields do I need?"
 * without a network call to a third-party documentation service. It is
 * deliberately curated rather than exhaustive: these are the resources that
 * cover the overwhelming majority of real reporting questions.
 */

export interface DocEntry {
  resource: string;
  summary: string;
  /** Fields worth selecting, grouped so the model can pick sensibly. */
  keyFields: string[];
  /** Segments that are valid on this resource. */
  segments: string[];
  /** Whether metrics.* can be selected from it. */
  supportsMetrics: boolean;
  example: string;
  notes?: string;
  keywords: string[];
}

export const GAQL_DOCS: DocEntry[] = [
  {
    resource: "customer",
    summary: "The account itself: name, currency, time zone, manager flag and optimisation score.",
    keyFields: [
      "customer.id",
      "customer.descriptive_name",
      "customer.currency_code",
      "customer.time_zone",
      "customer.manager",
      "customer.test_account",
      "customer.auto_tagging_enabled",
      "customer.optimization_score",
    ],
    segments: ["segments.date"],
    supportsMetrics: true,
    example:
      "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1",
    notes: "Metrics on a manager account are rejected; query a client account instead.",
    keywords: ["account", "customer", "currency", "timezone", "manager", "mcc", "settings"],
  },
  {
    resource: "customer_client",
    summary: "The full account tree under a manager account, at every level of nesting.",
    keyFields: [
      "customer_client.client_customer",
      "customer_client.id",
      "customer_client.descriptive_name",
      "customer_client.currency_code",
      "customer_client.time_zone",
      "customer_client.manager",
      "customer_client.level",
      "customer_client.status",
    ],
    segments: [],
    supportsMetrics: false,
    example:
      "SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.level FROM customer_client WHERE customer_client.status = 'ENABLED'",
    notes: "Must be run against a manager account. Returns descendants at all levels, not just direct children.",
    keywords: ["mcc", "manager", "hierarchy", "children", "sub accounts", "tree"],
  },
  {
    resource: "campaign",
    summary: "Campaigns with status, channel type, bidding strategy, dates and network settings.",
    keyFields: [
      "campaign.id",
      "campaign.name",
      "campaign.status",
      "campaign.advertising_channel_type",
      "campaign.bidding_strategy_type",
      "campaign.start_date",
      "campaign.end_date",
      "campaign.network_settings.target_google_search",
      "campaign_budget.amount_micros",
    ],
    segments: ["segments.date", "segments.device", "segments.hour", "segments.day_of_week", "segments.conversion_action_name"],
    supportsMetrics: true,
    example:
      "SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.conversions FROM campaign WHERE segments.date DURING LAST_30_DAYS AND campaign.status != 'REMOVED' ORDER BY metrics.cost_micros DESC",
    notes: "campaign_budget is joinable directly from campaign; no separate query needed.",
    keywords: ["campaign", "budget", "status", "channel", "bidding", "network"],
  },
  {
    resource: "ad_group",
    summary: "Ad groups with type, status and default CPC bid.",
    keyFields: ["ad_group.id", "ad_group.name", "ad_group.status", "ad_group.type", "ad_group.cpc_bid_micros"],
    segments: ["segments.date", "segments.device"],
    supportsMetrics: true,
    example:
      "SELECT ad_group.id, ad_group.name, metrics.clicks, metrics.cost_micros FROM ad_group WHERE segments.date DURING LAST_7_DAYS",
    keywords: ["ad group", "adgroup", "bid"],
  },
  {
    resource: "ad_group_ad",
    summary: "Ads and their creative content, approval status and per-ad performance.",
    keyFields: [
      "ad_group_ad.ad.id",
      "ad_group_ad.ad.type",
      "ad_group_ad.status",
      "ad_group_ad.ad.final_urls",
      "ad_group_ad.ad.responsive_search_ad.headlines",
      "ad_group_ad.ad.responsive_search_ad.descriptions",
      "ad_group_ad.policy_summary.approval_status",
    ],
    segments: ["segments.date", "segments.device"],
    supportsMetrics: true,
    example:
      "SELECT ad_group_ad.ad.id, ad_group_ad.ad.responsive_search_ad.headlines, metrics.impressions FROM ad_group_ad WHERE segments.date DURING LAST_30_DAYS",
    notes: "An ad is addressed for writes as customers/{cid}/adGroupAds/{adGroupId}~{adId}.",
    keywords: ["ad", "creative", "rsa", "headline", "description", "disapproved", "policy"],
  },
  {
    resource: "keyword_view",
    summary: "Keyword performance. The reporting view over ad_group_criterion keywords.",
    keyFields: [
      "ad_group_criterion.criterion_id",
      "ad_group_criterion.keyword.text",
      "ad_group_criterion.keyword.match_type",
      "ad_group_criterion.status",
      "ad_group_criterion.quality_info.quality_score",
    ],
    segments: ["segments.date", "segments.device"],
    supportsMetrics: true,
    example:
      "SELECT ad_group_criterion.keyword.text, metrics.cost_micros, metrics.conversions FROM keyword_view WHERE segments.date DURING LAST_30_DAYS ORDER BY metrics.cost_micros DESC",
    notes: "Use keyword_view for metrics and ad_group_criterion for structure or writes.",
    keywords: ["keyword", "quality score", "match type", "cpc"],
  },
  {
    resource: "ad_group_criterion",
    summary: "Ad group level criteria: keywords (positive and negative), audiences, placements.",
    keyFields: [
      "ad_group_criterion.criterion_id",
      "ad_group_criterion.type",
      "ad_group_criterion.negative",
      "ad_group_criterion.keyword.text",
      "ad_group_criterion.keyword.match_type",
      "ad_group_criterion.cpc_bid_micros",
    ],
    segments: [],
    supportsMetrics: false,
    example:
      "SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text FROM ad_group_criterion WHERE ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD'",
    notes: "Write resource name: customers/{cid}/adGroupCriteria/{adGroupId}~{criterionId}.",
    keywords: ["negative keyword", "criterion", "exclusion", "placement"],
  },
  {
    resource: "campaign_criterion",
    summary: "Campaign level criteria: locations, languages, negative keywords, audiences, ad schedules.",
    keyFields: [
      "campaign_criterion.criterion_id",
      "campaign_criterion.type",
      "campaign_criterion.negative",
      "campaign_criterion.keyword.text",
      "campaign_criterion.location.geo_target_constant",
      "campaign_criterion.language.language_constant",
      "campaign_criterion.bid_modifier",
    ],
    segments: [],
    supportsMetrics: false,
    example:
      "SELECT campaign_criterion.criterion_id, campaign_criterion.location.geo_target_constant FROM campaign_criterion WHERE campaign_criterion.type = 'LOCATION'",
    notes: "Write resource name: customers/{cid}/campaignCriteria/{campaignId}~{criterionId}.",
    keywords: ["location", "language", "geo", "targeting", "negative", "schedule", "bid modifier"],
  },
  {
    resource: "search_term_view",
    summary: "The real queries that triggered ads, and how each performed.",
    keyFields: ["search_term_view.search_term", "search_term_view.status", "segments.search_term_match_type"],
    segments: ["segments.date", "segments.search_term_match_type"],
    supportsMetrics: true,
    example:
      "SELECT search_term_view.search_term, metrics.cost_micros, metrics.conversions FROM search_term_view WHERE segments.date DURING LAST_30_DAYS ORDER BY metrics.cost_micros DESC",
    notes: "The main source for finding negative keywords. Also covers Performance Max search terms.",
    keywords: ["search term", "query", "wasted spend", "negative"],
  },
  {
    resource: "geographic_view",
    summary: "Performance by location.",
    keyFields: ["geographic_view.country_criterion_id", "geographic_view.location_type"],
    segments: ["segments.date", "segments.geo_target_city", "segments.geo_target_region", "segments.geo_target_metro"],
    supportsMetrics: true,
    example:
      "SELECT geographic_view.country_criterion_id, metrics.clicks, metrics.cost_micros FROM geographic_view WHERE segments.date DURING LAST_30_DAYS",
    notes: "Country comes back as a criterion id; city and region come back as geoTargetConstant resource names.",
    keywords: ["geo", "country", "city", "region", "location performance"],
  },
  {
    resource: "asset",
    summary: "The account asset library: images, text assets, YouTube videos, sitelinks, callouts.",
    keyFields: [
      "asset.id",
      "asset.name",
      "asset.type",
      "asset.image_asset.full_size.url",
      "asset.text_asset.text",
      "asset.sitelink_asset.link_text",
      "asset.callout_asset.callout_text",
    ],
    segments: [],
    supportsMetrics: false,
    example: "SELECT asset.id, asset.name, asset.type FROM asset WHERE asset.type = 'IMAGE'",
    keywords: ["asset", "image", "logo", "video", "library", "creative"],
  },
  {
    resource: "campaign_asset",
    summary: "Which assets are linked to which campaign, and as what kind of extension.",
    keyFields: ["campaign_asset.resource_name", "campaign_asset.field_type", "campaign_asset.status"],
    segments: ["segments.date"],
    supportsMetrics: true,
    example:
      "SELECT campaign_asset.field_type, asset.sitelink_asset.link_text FROM campaign_asset WHERE campaign_asset.status != 'REMOVED'",
    notes: "Write resource name: customers/{cid}/campaignAssets/{campaignId}~{assetId}~{fieldType}.",
    keywords: ["extension", "sitelink", "callout", "snippet", "link"],
  },
  {
    resource: "asset_group",
    summary: "Performance Max asset groups, their final URLs and status.",
    keyFields: ["asset_group.id", "asset_group.name", "asset_group.status", "asset_group.final_urls"],
    segments: ["segments.date"],
    supportsMetrics: true,
    example: "SELECT asset_group.id, asset_group.name, asset_group.status FROM asset_group",
    notes: "Pair with asset_group_asset for the creative and asset_group_signal for search themes.",
    keywords: ["pmax", "performance max", "asset group", "search theme"],
  },
  {
    resource: "user_list",
    summary: "Remarketing and customer-match audiences owned by the account.",
    keyFields: [
      "user_list.id",
      "user_list.name",
      "user_list.type",
      "user_list.membership_status",
      "user_list.size_for_search",
      "user_list.size_for_display",
    ],
    segments: [],
    supportsMetrics: false,
    example: "SELECT user_list.id, user_list.name, user_list.size_for_search FROM user_list",
    keywords: ["audience", "remarketing", "user list", "customer match"],
  },
  {
    resource: "billing_setup",
    summary: "Billing setups, needed before invoices can be listed.",
    keyFields: ["billing_setup.id", "billing_setup.status", "billing_setup.payments_account_info.payments_account_id"],
    segments: [],
    supportsMetrics: false,
    example: "SELECT billing_setup.id, billing_setup.status FROM billing_setup WHERE billing_setup.status = 'APPROVED'",
    keywords: ["billing", "invoice", "payments"],
  },
  {
    resource: "change_event",
    summary: "An audit trail of recent changes made to the account, and by whom.",
    keyFields: [
      "change_event.change_date_time",
      "change_event.change_resource_type",
      "change_event.user_email",
      "change_event.client_type",
      "change_event.resource_change_operation",
    ],
    segments: [],
    supportsMetrics: false,
    example:
      "SELECT change_event.change_date_time, change_event.user_email, change_event.change_resource_type FROM change_event WHERE change_event.change_date_time DURING LAST_14_DAYS LIMIT 100",
    notes: "Requires an explicit date filter and a LIMIT of at most 10000. Only the last 30 days are retained.",
    keywords: ["change history", "audit", "who changed", "log"],
  },
];

export const GAQL_RULES = [
  "Only SELECT statements exist in GAQL; writes go through the mutate services.",
  "Every query needs a FROM clause naming exactly one resource.",
  "Metrics can only be selected from resources that support them, and never from a manager (MCC) account.",
  "Date filters use segments.date, either DURING <RANGE> or BETWEEN 'YYYY-MM-DD' AND 'YYYY-MM-DD'.",
  "When you filter or order by a resource's field, select that resource's id field as well.",
  "Money is returned in micros: divide by 1,000,000 to get the account currency.",
  "Segmenting by a field multiplies the rows; without segments.date the metrics are aggregated over the whole range.",
  "LIMIT is always applied by this server, defaulting to 500 rows.",
];

export const DATE_RANGE_KEYWORDS = [
  "TODAY",
  "YESTERDAY",
  "LAST_7_DAYS",
  "LAST_14_DAYS",
  "LAST_30_DAYS",
  "THIS_MONTH",
  "LAST_MONTH",
  "THIS_WEEK_SUN_TODAY",
  "LAST_BUSINESS_WEEK",
];

/** Rank the curated entries against a free-text question. */
export function searchDocs(question: string, limit = 5): DocEntry[] {
  const terms = question
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((term) => term.length > 2);

  if (!terms.length) return GAQL_DOCS.slice(0, limit);

  const scored = GAQL_DOCS.map((entry) => {
    let score = 0;
    const haystack = `${entry.resource} ${entry.summary} ${entry.keywords.join(" ")}`.toLowerCase();

    for (const term of terms) {
      if (entry.resource.includes(term)) score += 5;
      if (entry.keywords.some((keyword) => keyword.includes(term))) score += 3;
      if (haystack.includes(term)) score += 1;
      if (entry.keyFields.some((field) => field.toLowerCase().includes(term))) score += 2;
    }

    return { entry, score };
  })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);

  return (scored.length ? scored : GAQL_DOCS.map((entry) => ({ entry, score: 0 })))
    .slice(0, limit)
    .map((row) => row.entry);
}
