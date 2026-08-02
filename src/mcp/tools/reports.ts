import { searchGoogleAds } from "../../google-ads/client";
import { buildDateCondition, numericId } from "../../google-ads/gaql";
import { money } from "../../types/tool-results";
import {
  CUSTOMER_ID_PROPERTY,
  DATE_PROPERTIES,
  METRIC_FIELDS,
  SCOPE_PROPERTIES,
  limitOf,
  num,
  oneOf,
  readMetrics,
  scopeConditions,
  str,
  totalsOf,
  type MetricRow,
  type ToolDefinition,
} from "./shared";

export const reportTools: ToolDefinition[] = [
  {
    name: "get_google_ads_search_terms_report",
    title: "Search terms report",
    description:
      "Shows the actual queries that triggered your ads, with impressions, clicks, cost and conversions. The primary input for finding negative keywords and wasted spend.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        ...SCOPE_PROPERTIES,
        min_impressions: { type: "integer", description: "Only return terms with at least this many impressions." },
        order_by: {
          type: "string",
          enum: ["COST", "IMPRESSIONS", "CLICKS", "CONVERSIONS"],
          description: "Sort key, descending. Defaults to COST.",
        },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const conditions = [buildDateCondition(args as any), ...scopeConditions(args)];
      const minImpressions = num(args, "min_impressions", false);
      if (minImpressions !== undefined) conditions.push(`metrics.impressions >= ${Math.trunc(minImpressions)}`);

      const orderMap: Record<string, string> = {
        COST: "metrics.cost_micros",
        IMPRESSIONS: "metrics.impressions",
        CLICKS: "metrics.clicks",
        CONVERSIONS: "metrics.conversions",
      };
      const orderBy = orderMap[(str(args, "order_by", false) || "COST").toUpperCase()] ?? orderMap.COST;

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT search_term_view.search_term, search_term_view.status,
                 segments.search_term_match_type, campaign.id, campaign.name,
                 ad_group.id, ad_group.name, ${METRIC_FIELDS}, customer.currency_code
          FROM search_term_view
          WHERE ${conditions.join(" AND ")}
          ORDER BY ${orderBy} DESC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const terms = (response.results ?? []).map((row) => {
        const metrics = readMetrics(row, currency);
        return {
          search_term: row.searchTermView?.searchTerm ?? null,
          status: row.searchTermView?.status ?? null,
          match_type: row.segments?.searchTermMatchType ?? null,
          campaign_id: String(row.campaign?.id ?? ""),
          campaign_name: row.campaign?.name ?? null,
          ad_group_id: String(row.adGroup?.id ?? ""),
          ad_group_name: row.adGroup?.name ?? null,
          ...metrics,
          zero_conversion_spend: metrics.conversions === 0 && metrics.cost.micros > 0,
        };
      });

      const wasted = terms.filter((t) => t.zero_conversion_spend);

      return {
        customer_id: account.customerId,
        currency_code: currency,
        count: terms.length,
        zero_conversion_terms: wasted.length,
        zero_conversion_cost: money(
          wasted.reduce((sum, t) => sum + t.cost.micros, 0),
          currency
        ),
        search_terms: terms,
      };
    },
  },

  {
    name: "get_google_ads_geo_performance",
    title: "Geographic performance",
    description:
      "Breaks performance down by location so you can see where the budget converts. Choose COUNTRY, REGION or CITY granularity.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        ...SCOPE_PROPERTIES,
        level: {
          type: "string",
          enum: ["COUNTRY", "REGION", "CITY"],
          description: "Granularity of the breakdown. Defaults to COUNTRY.",
        },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 100)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const level = oneOf(str(args, "level", false) || "COUNTRY", ["COUNTRY", "REGION", "CITY"] as const, "level");
      const dimension =
        level === "CITY"
          ? "segments.geo_target_city"
          : level === "REGION"
            ? "segments.geo_target_region"
            : "geographic_view.country_criterion_id";

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ${dimension}, geographic_view.location_type, campaign.id, campaign.name,
                 ${METRIC_FIELDS}, customer.currency_code
          FROM geographic_view
          WHERE ${[buildDateCondition(args as any), ...scopeConditions(args)].join(" AND ")}
          ORDER BY metrics.cost_micros DESC
          LIMIT ${limitOf(args)}`,
        pageSize: limitOf(args),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => ({
        level,
        // Country comes back as a criterion id; region/city as a geoTargetConstant resource name.
        location:
          level === "COUNTRY"
            ? `geoTargetConstants/${row.geographicView?.countryCriterionId ?? ""}`
            : (level === "CITY" ? row.segments?.geoTargetCity : row.segments?.geoTargetRegion) ?? null,
        location_type: row.geographicView?.locationType ?? null,
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
        ...readMetrics(row, currency),
      }));

      return {
        customer_id: account.customerId,
        currency_code: currency,
        level,
        count: rows.length,
        totals: totalsOf(rows, currency),
        rows,
      };
    },
  },

  {
    name: "get_google_ads_device_performance",
    title: "Device performance",
    description:
      "Breaks performance down by device (mobile, desktop, tablet, connected TV) so you can spot where bid adjustments are needed.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        ...SCOPE_PROPERTIES,
        limit: { type: "integer", description: "Maximum rows (1-1000, default 100)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT segments.device, campaign.id, campaign.name, ${METRIC_FIELDS}, customer.currency_code
          FROM campaign
          WHERE ${[buildDateCondition(args as any), "campaign.status != 'REMOVED'", ...scopeConditions(args)].join(" AND ")}
          ORDER BY metrics.cost_micros DESC
          LIMIT ${limitOf(args)}`,
        pageSize: limitOf(args),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => ({
        device: row.segments?.device ?? null,
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
        ...readMetrics(row, currency),
      }));

      // Roll the per-campaign rows up into one line per device.
      const byDevice = new Map<string, MetricRow & { device: string }>();
      for (const row of rows) {
        const key = row.device ?? "UNKNOWN";
        const existing = byDevice.get(key);
        if (!existing) {
          byDevice.set(key, { ...row, device: key });
          continue;
        }
        existing.impressions += row.impressions;
        existing.clicks += row.clicks;
        existing.conversions += row.conversions;
        existing.conversions_value += row.conversions_value;
        existing.cost = money(existing.cost.micros + row.cost.micros, currency);
      }

      return {
        customer_id: account.customerId,
        currency_code: currency,
        count: rows.length,
        totals: totalsOf(rows, currency),
        by_device: [...byDevice.values()].map((row) => ({
          device: row.device,
          impressions: row.impressions,
          clicks: row.clicks,
          cost: row.cost,
          conversions: row.conversions,
          conversions_value: row.conversions_value,
        })),
        rows,
      };
    },
  },

  {
    name: "get_google_ads_hour_of_day_performance",
    title: "Hour-of-day performance",
    description:
      "Shows how performance varies across the 24 hours of the day, optionally split by day of week, so you can build an ad schedule.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        ...SCOPE_PROPERTIES,
        include_day_of_week: { type: "boolean", description: "Also segment by day of week. Defaults to false." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const includeDow = args.include_day_of_week === true;

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT segments.hour${includeDow ? ", segments.day_of_week" : ""},
                 campaign.id, campaign.name, ${METRIC_FIELDS}, customer.currency_code
          FROM campaign
          WHERE ${[buildDateCondition(args as any), "campaign.status != 'REMOVED'", ...scopeConditions(args)].join(" AND ")}
          ORDER BY segments.hour ASC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => ({
        hour: Number(row.segments?.hour ?? 0),
        ...(includeDow ? { day_of_week: row.segments?.dayOfWeek ?? null } : {}),
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
        ...readMetrics(row, currency),
      }));

      return {
        customer_id: account.customerId,
        currency_code: currency,
        count: rows.length,
        totals: totalsOf(rows, currency),
        rows,
      };
    },
  },

  {
    name: "get_google_ads_auction_insights",
    title: "Competitive position (impression share)",
    description:
      "Reports your competitive position: search impression share, top and absolute-top share, and the share lost to rank or budget. The Google Ads API does not expose the competitor rows of the Auction Insights UI report, so this returns your own auction position metrics.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        level: {
          type: "string",
          enum: ["CAMPAIGN", "AD_GROUP"],
          description: "Reporting level. Defaults to CAMPAIGN.",
        },
        campaign_id: { type: "string", description: "Restrict to a campaign id." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 100)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const level = oneOf(str(args, "level", false) || "CAMPAIGN", ["CAMPAIGN", "AD_GROUP"] as const, "level");
      const resource = level === "AD_GROUP" ? "ad_group" : "campaign";

      const shareFields = `metrics.search_impression_share, metrics.search_top_impression_share,
                           metrics.search_absolute_top_impression_share,
                           metrics.search_rank_lost_impression_share,
                           metrics.search_budget_lost_impression_share`;

      const conditions = [buildDateCondition(args as any), `${resource}.status != 'REMOVED'`];
      const campaignId = str(args, "campaign_id", false);
      if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT campaign.id, campaign.name${level === "AD_GROUP" ? ", ad_group.id, ad_group.name" : ""},
                 ${shareFields}, ${METRIC_FIELDS}, customer.currency_code
          FROM ${resource}
          WHERE ${conditions.join(" AND ")}
          ORDER BY metrics.impressions DESC
          LIMIT ${limitOf(args)}`,
        pageSize: limitOf(args),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => {
        const m = row.metrics ?? {};
        return {
          campaign_id: String(row.campaign?.id ?? ""),
          campaign_name: row.campaign?.name ?? null,
          ...(level === "AD_GROUP"
            ? { ad_group_id: String(row.adGroup?.id ?? ""), ad_group_name: row.adGroup?.name ?? null }
            : {}),
          search_impression_share: m.searchImpressionShare ?? null,
          search_top_impression_share: m.searchTopImpressionShare ?? null,
          search_absolute_top_impression_share: m.searchAbsoluteTopImpressionShare ?? null,
          share_lost_to_rank: m.searchRankLostImpressionShare ?? null,
          share_lost_to_budget: m.searchBudgetLostImpressionShare ?? null,
          ...readMetrics(row, currency),
        };
      });

      return {
        customer_id: account.customerId,
        currency_code: currency,
        level,
        count: rows.length,
        note: "Impression share values are fractions between 0 and 1. A value above 0.9 is reported by Google as '> 0.9'.",
        rows,
      };
    },
  },

  {
    name: "get_google_ads_bidding_strategy_report",
    title: "Bidding strategy report",
    description:
      "Summarises how each bidding strategy is performing: portfolio strategies from the account's strategy library, plus the per-campaign strategy actually in use with its targets and results.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        limit: { type: "integer", description: "Maximum campaign rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const accessToken = await runtime.accessToken();
      const dateCondition = buildDateCondition(args as any);

      const campaigns = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken,
        query: `
          SELECT campaign.id, campaign.name, campaign.status, campaign.bidding_strategy_type,
                 campaign.bidding_strategy, campaign.target_cpa.target_cpa_micros,
                 campaign.target_roas.target_roas, campaign.maximize_conversions.target_cpa_micros,
                 campaign.maximize_conversion_value.target_roas,
                 ${METRIC_FIELDS}, customer.currency_code
          FROM campaign
          WHERE ${dateCondition} AND campaign.status != 'REMOVED'
          ORDER BY metrics.cost_micros DESC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const currency = campaigns.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      // Portfolio (shared) strategies live in their own resource.
      let portfolio: Record<string, unknown>[] = [];
      try {
        const shared = await searchGoogleAds(runtime.env, {
          customerId: account.customerId,
          loginCustomerId: account.loginCustomerId,
          accessToken,
          query: `
            SELECT bidding_strategy.id, bidding_strategy.name, bidding_strategy.type,
                   bidding_strategy.status, bidding_strategy.campaign_count,
                   bidding_strategy.target_cpa.target_cpa_micros, bidding_strategy.target_roas.target_roas
            FROM bidding_strategy
            WHERE bidding_strategy.status != 'REMOVED'
            LIMIT 200`,
          pageSize: 200,
        });
        portfolio = (shared.results ?? []).map((row) => ({
          id: String(row.biddingStrategy?.id ?? ""),
          name: row.biddingStrategy?.name ?? null,
          type: row.biddingStrategy?.type ?? null,
          status: row.biddingStrategy?.status ?? null,
          campaign_count: Number(row.biddingStrategy?.campaignCount ?? 0),
          target_cpa: row.biddingStrategy?.targetCpa?.targetCpaMicros
            ? money(row.biddingStrategy.targetCpa.targetCpaMicros, currency)
            : null,
          target_roas: row.biddingStrategy?.targetRoas?.targetRoas ?? null,
        }));
      } catch {
        // An account with no portfolio strategies is a normal state, not an error.
      }

      const rows = (campaigns.results ?? []).map((row) => ({
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
        status: row.campaign?.status ?? null,
        bidding_strategy_type: row.campaign?.biddingStrategyType ?? null,
        portfolio_strategy: row.campaign?.biddingStrategy ?? null,
        target_cpa:
          row.campaign?.targetCpa?.targetCpaMicros ?? row.campaign?.maximizeConversions?.targetCpaMicros
            ? money(
                row.campaign?.targetCpa?.targetCpaMicros ?? row.campaign?.maximizeConversions?.targetCpaMicros,
                currency
              )
            : null,
        target_roas:
          row.campaign?.targetRoas?.targetRoas ?? row.campaign?.maximizeConversionValue?.targetRoas ?? null,
        ...readMetrics(row, currency),
      }));

      // Aggregate by strategy type for the headline view.
      const byStrategy = new Map<string, { strategy: string; campaigns: number; cost_micros: number; conversions: number; conversions_value: number }>();
      for (const row of rows) {
        const key = row.bidding_strategy_type ?? "UNSPECIFIED";
        const entry = byStrategy.get(key) ?? {
          strategy: key,
          campaigns: 0,
          cost_micros: 0,
          conversions: 0,
          conversions_value: 0,
        };
        entry.campaigns += 1;
        entry.cost_micros += row.cost.micros;
        entry.conversions += row.conversions;
        entry.conversions_value += row.conversions_value;
        byStrategy.set(key, entry);
      }

      return {
        customer_id: account.customerId,
        currency_code: currency,
        count: rows.length,
        totals: totalsOf(rows, currency),
        by_strategy: [...byStrategy.values()].map((entry) => ({
          strategy: entry.strategy,
          campaigns: entry.campaigns,
          cost: money(entry.cost_micros, currency),
          conversions: entry.conversions,
          cost_per_conversion: entry.conversions
            ? money(Math.round(entry.cost_micros / entry.conversions), currency)
            : null,
          roas: entry.cost_micros
            ? Number((entry.conversions_value / (entry.cost_micros / 1_000_000)).toFixed(2))
            : null,
        })),
        portfolio_strategies: portfolio,
        campaigns: rows,
      };
    },
  },
];
