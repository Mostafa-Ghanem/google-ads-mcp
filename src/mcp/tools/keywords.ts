import { callGoogleAds, searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { buildDateCondition, numericId } from "../../google-ads/gaql";
import { mutate } from "../../google-ads/mutate";
import { money } from "../../types/tool-results";
import {
  CONFIRMATION_PROPERTY,
  CUSTOMER_ID_PROPERTY,
  DATE_PROPERTIES,
  METRIC_FIELDS,
  limitOf,
  num,
  oneOf,
  readMetrics,
  scopeConditions,
  str,
  strArray,
  totalsOf,
  type ToolDefinition,
} from "./shared";
import { LANGUAGE_CONSTANTS } from "./campaigns";

export const MATCH_TYPES = ["EXACT", "PHRASE", "BROAD"] as const;

/** Keyword text limits enforced by Google. */
export function validateKeywordText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw validationError("Keyword text must not be empty.");
  if (trimmed.length > 80) throw validationError(`Keyword "${trimmed}" exceeds the 80 character limit.`);
  if (trimmed.split(/\s+/).length > 10) {
    throw validationError(`Keyword "${trimmed}" exceeds the 10 word limit.`);
  }
  return trimmed;
}

interface KeywordInput {
  text: string;
  matchType: (typeof MATCH_TYPES)[number];
}

/** Accept either ["shoes"] or [{ text, match_type }]. */
export function parseKeywordList(
  value: unknown,
  defaultMatchType: (typeof MATCH_TYPES)[number],
  field: string
): KeywordInput[] {
  if (!Array.isArray(value) || !value.length) {
    throw validationError(`${field} must be a non-empty array.`);
  }

  return value.map((entry) => {
    if (typeof entry === "string") {
      return { text: validateKeywordText(entry), matchType: defaultMatchType };
    }
    if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      const text = validateKeywordText(String(record.text ?? ""));
      const matchType = record.match_type
        ? oneOf(String(record.match_type), MATCH_TYPES, "match_type")
        : defaultMatchType;
      return { text, matchType };
    }
    throw validationError(`${field} entries must be strings or { text, match_type } objects.`);
  });
}

/** Criterion ids arrive as `criterion_ids`, always alongside their ad group. */
function criterionResourceNames(customerId: string, adGroupId: string, ids: string[]): string[] {
  return ids.map((id) => `customers/${customerId}/adGroupCriteria/${adGroupId}~${numericId(id, "criterion_ids")}`);
}

export const keywordTools: ToolDefinition[] = [
  {
    name: "get_google_ads_keywords",
    title: "List keywords",
    description:
      "Lists positive keywords in a Google Ads account with match type, status, bid and quality score. Use get_google_ads_negative_keywords for exclusions.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Restrict to a campaign id." },
        ad_group_id: { type: "string", description: "Restrict to an ad group id." },
        status: { type: "string", enum: ["ALL", "ENABLED", "PAUSED", "REMOVED"], description: "Status filter." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const conditions = ["ad_group_criterion.type = 'KEYWORD'", "ad_group_criterion.negative = FALSE"];
      const status = str(args, "status", false).toUpperCase();
      if (status && status !== "ALL") conditions.push(`ad_group_criterion.status = '${status}'`);
      else conditions.push(`ad_group_criterion.status != 'REMOVED'`);

      const campaignId = str(args, "campaign_id", false);
      if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);
      const adGroupId = str(args, "ad_group_id", false);
      if (adGroupId) conditions.push(`ad_group.id = ${numericId(adGroupId, "ad_group_id")}`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text,
                 ad_group_criterion.keyword.match_type, ad_group_criterion.status,
                 ad_group_criterion.cpc_bid_micros, ad_group_criterion.quality_info.quality_score,
                 ad_group.id, ad_group.name, campaign.id, campaign.name, customer.currency_code
          FROM ad_group_criterion
          WHERE ${conditions.join(" AND ")}
          ORDER BY ad_group_criterion.criterion_id
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const keywords = (response.results ?? []).map((row) => ({
        criterion_id: String(row.adGroupCriterion?.criterionId ?? ""),
        text: row.adGroupCriterion?.keyword?.text ?? null,
        match_type: row.adGroupCriterion?.keyword?.matchType ?? null,
        status: row.adGroupCriterion?.status ?? null,
        cpc_bid: money(row.adGroupCriterion?.cpcBidMicros, row.customer?.currencyCode ?? account.currencyCode),
        quality_score: row.adGroupCriterion?.qualityInfo?.qualityScore ?? null,
        ad_group_id: String(row.adGroup?.id ?? ""),
        ad_group_name: row.adGroup?.name ?? null,
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
      }));

      return { customer_id: account.customerId, count: keywords.length, keywords };
    },
  },

  {
    name: "add_google_ads_keywords",
    title: "Add keywords",
    description:
      "Adds positive keywords to an ad group. Accepts plain strings or { text, match_type } objects. Keywords are added PAUSED by default so they cannot start spending unreviewed.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Numeric id of the target ad group." },
        keywords: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  text: { type: "string" },
                  match_type: { type: "string", enum: [...MATCH_TYPES] },
                },
                required: ["text"],
              },
            ],
          },
          description: "Keywords to add. Max 80 characters and 10 words each.",
        },
        match_type: {
          type: "string",
          enum: [...MATCH_TYPES],
          description: "Default match type for plain-string entries. Defaults to PHRASE.",
        },
        cpc_bid_micros: { type: "integer", description: "Optional CPC bid in micros applied to every keyword." },
        status: { type: "string", enum: ["PAUSED", "ENABLED"], description: "Defaults to PAUSED." },
      },
      required: ["customer_id", "ad_group_id", "keywords"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const defaultMatch = oneOf(str(args, "match_type", false) || "PHRASE", MATCH_TYPES, "match_type");
      const keywords = parseKeywordList(args.keywords, defaultMatch, "keywords");
      const cpcBid = num(args, "cpc_bid_micros", false);
      const status = (str(args, "status", false) || "PAUSED").toUpperCase() === "ENABLED" ? "ENABLED" : "PAUSED";

      const operations = keywords.map((keyword) => ({
        create: {
          adGroup: `customers/${account.customerId}/adGroups/${adGroupId}`,
          status,
          keyword: { text: keyword.text, matchType: keyword.matchType },
          ...(cpcBid ? { cpcBidMicros: String(Math.trunc(cpcBid)) } : {}),
        },
      }));

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "adGroupCriteria", operations);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        ad_group_id: adGroupId,
        status,
        added: keywords.length,
        keywords: keywords.map((k) => ({ text: k.text, match_type: k.matchType })),
        resource_names: result.resourceNames,
      };
    },
  },

  {
    name: "add_google_ads_negative_keywords",
    title: "Add negative keywords",
    description:
      "Adds negative (excluded) keywords at campaign level or ad group level. Negatives only reduce reach and never increase spend.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Add campaign-level negatives. Mutually exclusive with ad_group_id." },
        ad_group_id: { type: "string", description: "Add ad-group-level negatives. Mutually exclusive with campaign_id." },
        keywords: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  text: { type: "string" },
                  match_type: { type: "string", enum: [...MATCH_TYPES] },
                },
                required: ["text"],
              },
            ],
          },
          description: "Negative keywords to add.",
        },
        match_type: {
          type: "string",
          enum: [...MATCH_TYPES],
          description: "Default match type for plain-string entries. Defaults to PHRASE.",
        },
      },
      required: ["customer_id", "keywords"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = str(args, "campaign_id", false);
      const adGroupId = str(args, "ad_group_id", false);
      if (Boolean(campaignId) === Boolean(adGroupId)) {
        throw validationError("Provide exactly one of campaign_id or ad_group_id.");
      }

      const defaultMatch = oneOf(str(args, "match_type", false) || "PHRASE", MATCH_TYPES, "match_type");
      const keywords = parseKeywordList(args.keywords, defaultMatch, "keywords");
      const accessToken = await runtime.accessToken();

      let result;
      if (campaignId) {
        const id = numericId(campaignId, "campaign_id");
        result = await mutate(
          runtime.env,
          account,
          accessToken,
          "campaignCriteria",
          keywords.map((keyword) => ({
            create: {
              campaign: `customers/${account.customerId}/campaigns/${id}`,
              negative: true,
              keyword: { text: keyword.text, matchType: keyword.matchType },
            },
          }))
        );
      } else {
        const id = numericId(adGroupId, "ad_group_id");
        result = await mutate(
          runtime.env,
          account,
          accessToken,
          "adGroupCriteria",
          keywords.map((keyword) => ({
            create: {
              adGroup: `customers/${account.customerId}/adGroups/${id}`,
              negative: true,
              keyword: { text: keyword.text, matchType: keyword.matchType },
            },
          }))
        );
      }

      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        level: campaignId ? "CAMPAIGN" : "AD_GROUP",
        target_id: campaignId ? numericId(campaignId, "campaign_id") : numericId(adGroupId, "ad_group_id"),
        added: keywords.length,
        keywords: keywords.map((k) => ({ text: k.text, match_type: k.matchType })),
        resource_names: result.resourceNames,
      };
    },
  },

  {
    name: "get_google_ads_negative_keywords",
    title: "List negative keywords",
    description:
      "Lists the negative (excluded) keywords on a campaign or an ad group, so you can audit what is already blocked before adding more.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "List campaign-level negatives for this campaign." },
        ad_group_id: { type: "string", description: "List ad-group-level negatives for this ad group." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = str(args, "campaign_id", false);
      const adGroupId = str(args, "ad_group_id", false);
      const accessToken = await runtime.accessToken();
      const limit = limitOf(args, 200);

      const negatives: Record<string, unknown>[] = [];

      // Campaign level, unless the caller explicitly asked for an ad group only.
      if (!adGroupId) {
        const conditions = ["campaign_criterion.negative = TRUE", "campaign_criterion.type = 'KEYWORD'"];
        if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);

        const response = await searchGoogleAds(runtime.env, {
          customerId: account.customerId,
          loginCustomerId: account.loginCustomerId,
          accessToken,
          query: `
            SELECT campaign_criterion.criterion_id, campaign_criterion.keyword.text,
                   campaign_criterion.keyword.match_type, campaign.id, campaign.name
            FROM campaign_criterion
            WHERE ${conditions.join(" AND ")}
            LIMIT ${limit}`,
          pageSize: limit,
        });

        for (const row of response.results ?? []) {
          negatives.push({
            level: "CAMPAIGN",
            criterion_id: String(row.campaignCriterion?.criterionId ?? ""),
            text: row.campaignCriterion?.keyword?.text ?? null,
            match_type: row.campaignCriterion?.keyword?.matchType ?? null,
            campaign_id: String(row.campaign?.id ?? ""),
            campaign_name: row.campaign?.name ?? null,
          });
        }
      }

      // Ad group level, unless the caller explicitly asked for a campaign only.
      if (!campaignId || adGroupId) {
        const conditions = ["ad_group_criterion.negative = TRUE", "ad_group_criterion.type = 'KEYWORD'"];
        if (adGroupId) conditions.push(`ad_group.id = ${numericId(adGroupId, "ad_group_id")}`);
        if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);

        const response = await searchGoogleAds(runtime.env, {
          customerId: account.customerId,
          loginCustomerId: account.loginCustomerId,
          accessToken,
          query: `
            SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text,
                   ad_group_criterion.keyword.match_type, ad_group.id, ad_group.name,
                   campaign.id, campaign.name
            FROM ad_group_criterion
            WHERE ${conditions.join(" AND ")}
            LIMIT ${limit}`,
          pageSize: limit,
        });

        for (const row of response.results ?? []) {
          negatives.push({
            level: "AD_GROUP",
            criterion_id: String(row.adGroupCriterion?.criterionId ?? ""),
            text: row.adGroupCriterion?.keyword?.text ?? null,
            match_type: row.adGroupCriterion?.keyword?.matchType ?? null,
            ad_group_id: String(row.adGroup?.id ?? ""),
            ad_group_name: row.adGroup?.name ?? null,
            campaign_id: String(row.campaign?.id ?? ""),
            campaign_name: row.campaign?.name ?? null,
          });
        }
      }

      return {
        customer_id: account.customerId,
        count: negatives.length,
        campaign_level: negatives.filter((n) => n.level === "CAMPAIGN").length,
        ad_group_level: negatives.filter((n) => n.level === "AD_GROUP").length,
        negative_keywords: negatives,
      };
    },
  },

  {
    name: "get_google_ads_keyword_metrics",
    title: "Keyword performance",
    description:
      "Fetches performance metrics per keyword (impressions, clicks, cost, conversions, CTR, CPC, ROAS) over a date range, optionally segmented by day. Highlights keywords that spend without converting.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        campaign_id: { type: "string", description: "Restrict to a campaign id." },
        ad_group_id: { type: "string", description: "Restrict to an ad group id." },
        segment_by_date: { type: "boolean", description: "Return one row per keyword per day." },
        min_cost_micros: { type: "integer", description: "Only include keywords that spent at least this much." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const segmentByDate = args.segment_by_date === true;
      const conditions = [
        buildDateCondition(args as any),
        "ad_group_criterion.status != 'REMOVED'",
        ...scopeConditions(args),
      ];
      const minCost = num(args, "min_cost_micros", false);
      if (minCost !== undefined) conditions.push(`metrics.cost_micros >= ${Math.trunc(minCost)}`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text,
                 ad_group_criterion.keyword.match_type, ad_group_criterion.status,
                 ad_group_criterion.quality_info.quality_score,
                 ad_group.id, ad_group.name, campaign.id, campaign.name,
                 ${segmentByDate ? "segments.date," : ""}
                 ${METRIC_FIELDS}, customer.currency_code
          FROM keyword_view
          WHERE ${conditions.join(" AND ")}
          ORDER BY metrics.cost_micros DESC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => {
        const metrics = readMetrics(row, currency);
        return {
          criterion_id: String(row.adGroupCriterion?.criterionId ?? ""),
          text: row.adGroupCriterion?.keyword?.text ?? null,
          match_type: row.adGroupCriterion?.keyword?.matchType ?? null,
          status: row.adGroupCriterion?.status ?? null,
          quality_score: row.adGroupCriterion?.qualityInfo?.qualityScore ?? null,
          ad_group_id: String(row.adGroup?.id ?? ""),
          ad_group_name: row.adGroup?.name ?? null,
          campaign_id: String(row.campaign?.id ?? ""),
          campaign_name: row.campaign?.name ?? null,
          ...(segmentByDate ? { date: row.segments?.date ?? null } : {}),
          ...metrics,
          zero_conversion_spend: metrics.conversions === 0 && metrics.cost.micros > 0,
        };
      });

      const wasted = rows.filter((r) => r.zero_conversion_spend);

      return {
        customer_id: account.customerId,
        currency_code: currency,
        count: rows.length,
        totals: totalsOf(rows, currency),
        zero_conversion_keywords: wasted.length,
        zero_conversion_cost: money(
          wasted.reduce((sum, r) => sum + r.cost.micros, 0),
          currency
        ),
        rows,
      };
    },
  },

  {
    name: "get_google_ads_keyword_ideas",
    title: "Keyword research",
    description:
      "Generates keyword ideas with average monthly searches, competition and top-of-page bid ranges, seeded by keywords and/or a landing page URL. Read-only research; nothing is added to the account.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        keywords: {
          type: "array",
          items: { type: "string" },
          description: "Seed keywords. Provide these, a url, or both.",
        },
        url: { type: "string", description: "Seed landing page URL." },
        language_code: {
          type: "string",
          description: `Short language code for the results. Supported: ${Object.keys(LANGUAGE_CONSTANTS).join(", ")}. Defaults to en.`,
        },
        language_id: { type: "string", description: "Google language constant id, overrides language_code." },
        location_ids: {
          type: "array",
          items: { type: "string" },
          description: "Geo target constant ids to scope the search volume, e.g. 2818 for Egypt.",
        },
        network: {
          type: "string",
          enum: ["GOOGLE_SEARCH", "GOOGLE_SEARCH_AND_PARTNERS"],
          description: "Keyword plan network. Defaults to GOOGLE_SEARCH.",
        },
        include_adult_keywords: { type: "boolean", description: "Defaults to false." },
        limit: { type: "integer", description: "Maximum ideas to return (1-1000, default 100)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const seedKeywords = strArray(args, "keywords", false);
      const url = str(args, "url", false);
      if (!seedKeywords.length && !url) {
        throw validationError("Provide seed keywords, a url, or both.");
      }

      const languageId =
        str(args, "language_id", false) ||
        LANGUAGE_CONSTANTS[(str(args, "language_code", false) || "en").toLowerCase().replace("-", "_")];
      if (!languageId) {
        throw validationError(
          `Unknown language_code. Supported: ${Object.keys(LANGUAGE_CONSTANTS).join(", ")}, or pass language_id.`
        );
      }

      const locationIds = strArray(args, "location_ids", false).map((id) => numericId(id, "location_ids"));

      const body: Record<string, unknown> = {
        language: `languageConstants/${numericId(languageId, "language_id")}`,
        keywordPlanNetwork: str(args, "network", false).toUpperCase() || "GOOGLE_SEARCH",
        includeAdultKeywords: args.include_adult_keywords === true,
        pageSize: limitOf(args),
      };
      if (locationIds.length) body.geoTargetConstants = locationIds.map((id) => `geoTargetConstants/${id}`);

      // Google accepts one seed shape at a time; keywords+url is its own type.
      if (seedKeywords.length && url) body.keywordAndUrlSeed = { url, keywords: seedKeywords };
      else if (seedKeywords.length) body.keywordSeed = { keywords: seedKeywords };
      else body.urlSeed = { url };

      const response = await callGoogleAds<any>(runtime.env, {
        // Custom verb endpoint: `customers/{id}:generateKeywordIdeas` has no path segment.
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        path: `customers/${account.customerId}:generateKeywordIdeas`,
        method: "POST",
        body,
      });

      const ideas = (response?.results ?? []).slice(0, limitOf(args)).map((result: any) => {
        const m = result?.keywordIdeaMetrics ?? {};
        return {
          keyword: result?.text ?? null,
          avg_monthly_searches: Number(m.avgMonthlySearches ?? 0),
          competition: m.competition ?? null,
          competition_index: m.competitionIndex !== undefined ? Number(m.competitionIndex) : null,
          low_top_of_page_bid: money(m.lowTopOfPageBidMicros ?? 0, account.currencyCode),
          high_top_of_page_bid: money(m.highTopOfPageBidMicros ?? 0, account.currencyCode),
        };
      });

      return {
        customer_id: account.customerId,
        seed: { keywords: seedKeywords, url: url || null },
        language_id: languageId,
        location_ids: locationIds,
        count: ideas.length,
        ideas,
      };
    },
  },

  {
    name: "pause_google_ads_keyword",
    title: "Pause keywords",
    description: "Pauses one or more keywords in an ad group so they stop triggering ads. Reversible.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Ad group that owns the keywords." },
        criterion_ids: {
          type: "array",
          items: { type: "string" },
          description: "Criterion ids from get_google_ads_keywords.",
        },
      },
      required: ["customer_id", "ad_group_id", "criterion_ids"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const names = criterionResourceNames(account.customerId, adGroupId, strArray(args, "criterion_ids"));

      const result = await mutate(
        runtime.env,
        account,
        await runtime.accessToken(),
        "adGroupCriteria",
        names.map((resourceName) => ({ update: { resourceName, status: "PAUSED" }, updateMask: "status" }))
      );
      runtime.recordResources(result.resourceNames);

      return { customer_id: account.customerId, ad_group_id: adGroupId, paused: names.length, status: "PAUSED" };
    },
  },

  {
    name: "enable_google_ads_keyword",
    title: "Enable keywords",
    description:
      "Enables one or more keywords so they can trigger ads again. High risk: inside a live campaign this immediately widens what the account spends on, so a confirmation is always required.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Ad group that owns the keywords." },
        criterion_ids: {
          type: "array",
          items: { type: "string" },
          description: "Criterion ids from get_google_ads_keywords.",
        },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "ad_group_id", "criterion_ids"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const ids = strArray(args, "criterion_ids").map((id) => numericId(id, "criterion_ids"));

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text,
                 ad_group_criterion.keyword.match_type, ad_group.name, campaign.name, campaign.status
          FROM ad_group_criterion
          WHERE ad_group.id = ${adGroupId} AND ad_group_criterion.criterion_id IN (${ids.join(",")})
          LIMIT ${ids.length}`,
        pageSize: ids.length,
      });

      const keywords = (response.results ?? []).map(
        (row) => `${row.adGroupCriterion?.keyword?.text} [${row.adGroupCriterion?.keyword?.matchType}]`
      );
      const campaign = response.results?.[0]?.campaign;

      return {
        customerId: account.customerId,
        summary:
          `Enable ${ids.length} keyword(s) in ad group "${response.results?.[0]?.adGroup?.name ?? adGroupId}" ` +
          `(campaign "${campaign?.name}", currently ${campaign?.status}) on ${account.descriptiveName ?? account.customerId}?`,
        preview: {
          account_name: account.descriptiveName,
          customer_id: account.customerId,
          campaign: campaign?.name,
          campaign_status: campaign?.status,
          keywords,
        },
      };
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const names = criterionResourceNames(account.customerId, adGroupId, strArray(args, "criterion_ids"));

      const result = await mutate(
        runtime.env,
        account,
        await runtime.accessToken(),
        "adGroupCriteria",
        names.map((resourceName) => ({ update: { resourceName, status: "ENABLED" }, updateMask: "status" }))
      );
      runtime.recordResources(result.resourceNames);

      return { customer_id: account.customerId, ad_group_id: adGroupId, enabled: names.length, status: "ENABLED" };
    },
  },

  {
    name: "update_google_ads_keyword_bid",
    title: "Update keyword bids",
    description:
      "Sets the maximum CPC bid on one or more keywords. Only affects manual or enhanced-CPC bidding; automated strategies ignore keyword-level bids. Raising bids inside a live campaign requires confirmation.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Ad group that owns the keywords." },
        criterion_ids: {
          type: "array",
          items: { type: "string" },
          description: "Criterion ids to re-bid.",
        },
        cpc_bid_micros: { type: "integer", description: "New max CPC bid in micros (1 unit = 1,000,000)." },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "ad_group_id", "criterion_ids", "cpc_bid_micros"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const ids = strArray(args, "criterion_ids").map((id) => numericId(id, "criterion_ids"));
      const bid = num(args, "cpc_bid_micros");
      if (bid === undefined || bid <= 0 || !Number.isInteger(bid)) {
        throw validationError("cpc_bid_micros must be a positive whole number of micros.");
      }

      const accessToken = await runtime.accessToken();

      // Compare against the current bids so we only interrupt for real increases.
      const snapshot = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken,
        query: `
          SELECT ad_group_criterion.criterion_id, ad_group_criterion.cpc_bid_micros,
                 ad_group_criterion.keyword.text, campaign.name, campaign.status, customer.currency_code
          FROM ad_group_criterion
          WHERE ad_group.id = ${adGroupId} AND ad_group_criterion.criterion_id IN (${ids.join(",")})
          LIMIT ${ids.length}`,
        pageSize: ids.length,
      });

      const currency = snapshot.results?.[0]?.customer?.currencyCode ?? account.currencyCode;
      const campaignLive = snapshot.results?.[0]?.campaign?.status === "ENABLED";
      const raises = (snapshot.results ?? []).filter(
        (row) => Number(row.adGroupCriterion?.cpcBidMicros ?? 0) < bid
      );

      if (campaignLive && raises.length) {
        await runtime.confirm(
          `Raise the max CPC bid to ${money(bid, currency).formatted} on ${raises.length} keyword(s) in the live campaign "${snapshot.results?.[0]?.campaign?.name}"?`,
          {
            account: account.descriptiveName,
            customer_id: account.customerId,
            campaign: snapshot.results?.[0]?.campaign?.name,
            new_bid: money(bid, currency).formatted,
            keywords: raises.map((row) => ({
              text: row.adGroupCriterion?.keyword?.text,
              current_bid: money(row.adGroupCriterion?.cpcBidMicros ?? 0, currency).formatted,
            })),
          },
          account.customerId
        );
      }

      const result = await mutate(
        runtime.env,
        account,
        accessToken,
        "adGroupCriteria",
        criterionResourceNames(account.customerId, adGroupId, ids).map((resourceName) => ({
          update: { resourceName, cpcBidMicros: String(bid) },
          updateMask: "cpc_bid_micros",
        }))
      );
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        ad_group_id: adGroupId,
        updated: ids.length,
        cpc_bid: money(bid, currency),
      };
    },
  },

  {
    name: "remove_google_ads_keywords",
    title: "Remove keywords",
    description:
      "Permanently removes keywords from an ad group. High risk and irreversible — removed criteria cannot be restored, only re-created. Prefer pause_google_ads_keyword unless removal is really intended.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Ad group that owns the keywords." },
        criterion_ids: {
          type: "array",
          items: { type: "string" },
          description: "Criterion ids to remove.",
        },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "ad_group_id", "criterion_ids"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const ids = strArray(args, "criterion_ids").map((id) => numericId(id, "criterion_ids"));

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text,
                 ad_group_criterion.keyword.match_type, ad_group.name, campaign.name
          FROM ad_group_criterion
          WHERE ad_group.id = ${adGroupId} AND ad_group_criterion.criterion_id IN (${ids.join(",")})
          LIMIT ${ids.length}`,
        pageSize: ids.length,
      });

      return {
        customerId: account.customerId,
        summary:
          `Permanently remove ${ids.length} keyword(s) from ad group "${response.results?.[0]?.adGroup?.name ?? adGroupId}" ` +
          `on ${account.descriptiveName ?? account.customerId}? This cannot be undone.`,
        preview: {
          account_name: account.descriptiveName,
          customer_id: account.customerId,
          campaign: response.results?.[0]?.campaign?.name,
          keywords: (response.results ?? []).map(
            (row) => `${row.adGroupCriterion?.keyword?.text} [${row.adGroupCriterion?.keyword?.matchType}]`
          ),
          reversible: false,
        },
      };
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const names = criterionResourceNames(account.customerId, adGroupId, strArray(args, "criterion_ids"));

      const result = await mutate(
        runtime.env,
        account,
        await runtime.accessToken(),
        "adGroupCriteria",
        names.map((resourceName) => ({ remove: resourceName }))
      );
      runtime.recordResources(result.resourceNames);

      return { customer_id: account.customerId, ad_group_id: adGroupId, removed: names.length };
    },
  },

  {
    name: "remove_google_ads_negative_keywords",
    title: "Remove negative keywords",
    description:
      "Removes negative keywords from a campaign or ad group, so those queries can trigger ads again. High risk: it widens what the account can spend on, and it is irreversible.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Remove campaign-level negatives. Mutually exclusive with ad_group_id." },
        ad_group_id: { type: "string", description: "Remove ad-group-level negatives. Mutually exclusive with campaign_id." },
        criterion_ids: {
          type: "array",
          items: { type: "string" },
          description: "Criterion ids from get_google_ads_negative_keywords.",
        },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "criterion_ids"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      const campaignId = str(args, "campaign_id", false);
      const ids = strArray(args, "criterion_ids").map((id) => numericId(id, "criterion_ids"));

      return {
        customerId: account.customerId,
        summary:
          `Remove ${ids.length} negative keyword(s) at ${campaignId ? "campaign" : "ad group"} level on ` +
          `${account.descriptiveName ?? account.customerId}? Those searches will be able to trigger ads and spend again.`,
        preview: {
          account_name: account.descriptiveName,
          customer_id: account.customerId,
          level: campaignId ? "CAMPAIGN" : "AD_GROUP",
          target_id: campaignId || str(args, "ad_group_id", false),
          criterion_ids: ids,
          reversible: false,
        },
      };
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = str(args, "campaign_id", false);
      const adGroupId = str(args, "ad_group_id", false);
      if (Boolean(campaignId) === Boolean(adGroupId)) {
        throw validationError("Provide exactly one of campaign_id or ad_group_id.");
      }

      const ids = strArray(args, "criterion_ids").map((id) => numericId(id, "criterion_ids"));
      const service = campaignId ? "campaignCriteria" : "adGroupCriteria";
      const parentId = campaignId
        ? numericId(campaignId, "campaign_id")
        : numericId(adGroupId, "ad_group_id");

      const names = ids.map((id) => `customers/${account.customerId}/${service}/${parentId}~${id}`);

      const result = await mutate(
        runtime.env,
        account,
        await runtime.accessToken(),
        service,
        names.map((resourceName) => ({ remove: resourceName }))
      );
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        level: campaignId ? "CAMPAIGN" : "AD_GROUP",
        target_id: parentId,
        removed: names.length,
      };
    },
  },
];
