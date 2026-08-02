import { searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { buildDateCondition, numericId } from "../../google-ads/gaql";
import { mutate } from "../../google-ads/mutate";
import { money } from "../../types/tool-results";
import {
  CONFIRMATION_PROPERTY,
  CUSTOMER_ID_PROPERTY,
  DATE_PROPERTIES,
  bool,
  limitOf,
  num,
  oneOf,
  str,
  strArray,
  summarizeMoney,
  type ToolDefinition,
  type ToolRuntime,
} from "./shared";

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

export const CHANNEL_TYPES = ["SEARCH", "DISPLAY"] as const;

export const BIDDING_STRATEGIES = [
  "MAXIMIZE_CONVERSIONS",
  "MAXIMIZE_CONVERSION_VALUE",
  "MAXIMIZE_CLICKS",
  "MANUAL_CPC",
  "TARGET_CPA",
  "TARGET_ROAS",
] as const;

export type BiddingStrategy = (typeof BIDDING_STRATEGIES)[number];

/** Search-network defaults mandated by the build spec. */
export const SEARCH_NETWORK_DEFAULTS = {
  targetGoogleSearch: true,
  targetSearchNetwork: false,
  targetContentNetwork: false,
  targetPartnerSearchNetwork: false,
};

/**
 * Language constant ids for the codes we accept by name.
 * Anything else must be passed explicitly through `language_ids`.
 */
export const LANGUAGE_CONSTANTS: Record<string, string> = {
  ar: "1019",
  en: "1000",
  de: "1001",
  fr: "1002",
  es: "1003",
  it: "1004",
  ja: "1005",
  nl: "1010",
  ko: "1012",
  pt: "1014",
  sv: "1015",
  zh_cn: "1017",
  zh_tw: "1018",
  ru: "1031",
  tr: "1037",
  pl: "1030",
  hi: "1023",
  th: "1044",
  vi: "1040",
  id: "1025",
  he: "1027",
  el: "1022",
  cs: "1021",
  hu: "1024",
  ro: "1032",
  uk: "1036",
  da: "1009",
  fi: "1011",
  no: "1013",
};

/* -------------------------------------------------------------------------- */
/* Validation helpers (exported for the unit tests)                            */
/* -------------------------------------------------------------------------- */

export const MIN_DAILY_BUDGET_MICROS = 1_000; // 0.001 of the account currency

export function validateDailyBudgetMicros(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    throw validationError(
      "budget_amount_micros is required. A campaign is never created with a silent default budget."
    );
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw validationError("budget_amount_micros must be a whole number of micros (1 currency unit = 1,000,000).");
  }
  if (parsed < MIN_DAILY_BUDGET_MICROS) {
    throw validationError(`budget_amount_micros must be at least ${MIN_DAILY_BUDGET_MICROS}.`);
  }
  return parsed;
}

/** Translate a friendly strategy name into the Google Ads campaign field. */
export function biddingStrategyPayload(
  strategy: BiddingStrategy,
  options: { target_cpa_micros?: number; target_roas?: number }
): Record<string, unknown> {
  switch (strategy) {
    case "MAXIMIZE_CONVERSIONS":
      return {
        maximizeConversions: options.target_cpa_micros
          ? { targetCpaMicros: String(options.target_cpa_micros) }
          : {},
      };
    case "MAXIMIZE_CONVERSION_VALUE":
      return {
        maximizeConversionValue: options.target_roas ? { targetRoas: options.target_roas } : {},
      };
    case "MAXIMIZE_CLICKS":
      return { targetSpend: {} };
    case "MANUAL_CPC":
      return { manualCpc: { enhancedCpcEnabled: false } };
    case "TARGET_CPA":
      if (!options.target_cpa_micros) throw validationError("target_cpa_micros is required for TARGET_CPA.");
      return { targetCpa: { targetCpaMicros: String(options.target_cpa_micros) } };
    case "TARGET_ROAS":
      if (!options.target_roas) throw validationError("target_roas is required for TARGET_ROAS.");
      return { targetRoas: { targetRoas: options.target_roas } };
  }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function optionalDate(args: Record<string, unknown>, key: string): string | undefined {
  const value = str(args, key, false);
  if (!value) return undefined;
  if (!DATE_ONLY.test(value)) throw validationError(`${key} must use the YYYY-MM-DD format.`);
  return value;
}

async function campaignSnapshot(runtime: ToolRuntime, account: { customerId: string; loginCustomerId?: string }, campaignId: string) {
  const response = await searchGoogleAds(runtime.env, {
    customerId: account.customerId,
    loginCustomerId: account.loginCustomerId,
    accessToken: await runtime.accessToken(),
    query: `
      SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
             campaign_budget.amount_micros, campaign_budget.resource_name, customer.currency_code
      FROM campaign
      WHERE campaign.id = ${campaignId}
      LIMIT 1`,
    pageSize: 1,
  });

  const row = response.results?.[0];
  if (!row) {
    throw validationError(`Campaign ${campaignId} was not found in account ${account.customerId}.`);
  }
  return {
    id: String(row.campaign?.id ?? campaignId),
    name: row.campaign?.name ?? null,
    status: row.campaign?.status ?? null,
    channel: row.campaign?.advertisingChannelType ?? null,
    budgetMicros: Number(row.campaignBudget?.amountMicros ?? 0),
    budgetResourceName: row.campaignBudget?.resourceName ?? null,
    currency: row.customer?.currencyCode ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/* Tools                                                                       */
/* -------------------------------------------------------------------------- */

export const campaignTools: ToolDefinition[] = [
  {
    name: "get_google_ads_campaigns",
    title: "List campaigns",
    description:
      "Lists campaigns in a Google Ads account with status, channel type, bidding strategy and daily budget. No metrics — use get_google_ads_campaign_metrics for performance.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        status: {
          type: "string",
          enum: ["ALL", "ENABLED", "PAUSED", "REMOVED"],
          description: "Filter by campaign status. Defaults to ALL except REMOVED.",
        },
        name_contains: { type: "string", description: "Case-insensitive substring filter on the campaign name." },
        limit: { type: "integer", description: "Maximum rows to return (1-1000, default 100)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const status = str(args, "status", false).toUpperCase();
      const nameContains = str(args, "name_contains", false);

      const conditions: string[] = [];
      if (status && status !== "ALL") conditions.push(`campaign.status = '${status}'`);
      else conditions.push(`campaign.status != 'REMOVED'`);
      if (nameContains) conditions.push(`campaign.name LIKE '%${nameContains.replace(/'/g, "")}%'`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
                 campaign.bidding_strategy_type, campaign.start_date, campaign.end_date,
                 campaign_budget.amount_micros, campaign_budget.resource_name, customer.currency_code
          FROM campaign
          WHERE ${conditions.join(" AND ")}
          ORDER BY campaign.id
          LIMIT ${limitOf(args)}`,
        pageSize: limitOf(args),
      });

      const campaigns = (response.results ?? []).map((row) => ({
        id: String(row.campaign?.id ?? ""),
        name: row.campaign?.name ?? null,
        status: row.campaign?.status ?? null,
        channel_type: row.campaign?.advertisingChannelType ?? null,
        bidding_strategy_type: row.campaign?.biddingStrategyType ?? null,
        start_date: row.campaign?.startDate ?? null,
        end_date: row.campaign?.endDate ?? null,
        daily_budget: money(row.campaignBudget?.amountMicros, row.customer?.currencyCode ?? account.currencyCode),
        budget_resource_name: row.campaignBudget?.resourceName ?? null,
      }));

      return { customer_id: account.customerId, count: campaigns.length, campaigns };
    },
  },

  {
    name: "get_google_ads_campaign_metrics",
    title: "Campaign performance",
    description:
      "Fetches campaign performance metrics (impressions, clicks, cost, conversions, CTR, CPC, ROAS) for a date range, optionally segmented by day. Costs are returned in micros, the account currency and a formatted value.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        campaign_ids: {
          type: "array",
          items: { type: "string" },
          description: "Restrict to specific campaign ids. Omit for all campaigns.",
        },
        segment_by_date: {
          type: "boolean",
          description: "Return one row per campaign per day instead of one aggregated row per campaign.",
        },
        limit: { type: "integer", description: "Maximum rows to return (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const dateCondition = buildDateCondition(args as any);
      const segmentByDate = bool(args, "segment_by_date", false);
      const campaignIds = strArray(args, "campaign_ids", false).map((id) => numericId(id, "campaign_ids"));

      const conditions = [dateCondition, "campaign.status != 'REMOVED'"];
      if (campaignIds.length) conditions.push(`campaign.id IN (${campaignIds.join(",")})`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT campaign.id, campaign.name, campaign.status,
                 ${segmentByDate ? "segments.date," : ""}
                 metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions,
                 metrics.conversions_value, metrics.ctr, metrics.average_cpc, metrics.all_conversions,
                 customer.currency_code
          FROM campaign
          WHERE ${conditions.join(" AND ")}
          ORDER BY metrics.cost_micros DESC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => {
        const m = row.metrics ?? {};
        const cost = Number(m.costMicros ?? 0);
        const conversions = Number(m.conversions ?? 0);
        const conversionsValue = Number(m.conversionsValue ?? 0);
        return {
          campaign_id: String(row.campaign?.id ?? ""),
          campaign_name: row.campaign?.name ?? null,
          status: row.campaign?.status ?? null,
          ...(segmentByDate ? { date: row.segments?.date ?? null } : {}),
          impressions: Number(m.impressions ?? 0),
          clicks: Number(m.clicks ?? 0),
          cost: money(cost, currency),
          conversions,
          conversions_value: conversionsValue,
          ctr: Number(m.ctr ?? 0),
          average_cpc: money(m.averageCpc ?? 0, currency),
          cost_per_conversion: conversions ? money(Math.round(cost / conversions), currency) : null,
          roas: cost ? Number((conversionsValue / (cost / 1_000_000)).toFixed(2)) : null,
        };
      });

      const totals = rows.reduce(
        (acc, row) => {
          acc.impressions += row.impressions;
          acc.clicks += row.clicks;
          acc.cost_micros += row.cost.micros;
          acc.conversions += row.conversions;
          acc.conversions_value += row.conversions_value;
          return acc;
        },
        { impressions: 0, clicks: 0, cost_micros: 0, conversions: 0, conversions_value: 0 }
      );

      return {
        customer_id: account.customerId,
        currency_code: currency,
        date_filter: dateCondition,
        count: rows.length,
        totals: { ...totals, cost: money(totals.cost_micros, currency) },
        rows,
      };
    },
  },

  {
    name: "create_google_ads_campaign",
    title: "Create campaign (paused)",
    description:
      "Creates a daily budget and a new campaign. The campaign is ALWAYS created PAUSED and never starts spending on its own — enabling it is a separate, explicitly confirmed step via enable_google_ads_campaign.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        name: { type: "string", description: "Campaign name. Must be unique within the account." },
        budget_amount_micros: {
          type: "integer",
          description:
            "Daily budget in micros of the account currency (1 unit = 1,000,000). Required — there is no default budget.",
        },
        channel_type: {
          type: "string",
          enum: [...CHANNEL_TYPES],
          description: "Advertising channel. Defaults to SEARCH.",
        },
        bidding_strategy: {
          type: "string",
          enum: [...BIDDING_STRATEGIES],
          description: "Bidding strategy. Defaults to MAXIMIZE_CLICKS.",
        },
        target_cpa_micros: { type: "integer", description: "Target CPA in micros (TARGET_CPA / MAXIMIZE_CONVERSIONS)." },
        target_roas: { type: "number", description: "Target ROAS as a ratio, e.g. 4 means 400% (TARGET_ROAS)." },
        start_date: { type: "string", description: "YYYY-MM-DD. Defaults to today in the account time zone." },
        end_date: { type: "string", description: "YYYY-MM-DD. Optional." },
        budget_name: { type: "string", description: "Name for the new budget. Defaults to '<campaign name> budget'." },
        shared_budget: { type: "boolean", description: "Create the budget as shared. Defaults to false." },
      },
      required: ["customer_id", "name", "budget_amount_micros"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const name = str(args, "name");
      const budgetMicros = validateDailyBudgetMicros(args.budget_amount_micros);
      const channelType = oneOf(str(args, "channel_type", false) || "SEARCH", CHANNEL_TYPES, "channel_type");
      const strategy = oneOf(
        str(args, "bidding_strategy", false) || "MAXIMIZE_CLICKS",
        BIDDING_STRATEGIES,
        "bidding_strategy"
      );

      const accessToken = await runtime.accessToken();

      // 1. Budget.
      const budgetResult = await mutate(
        runtime.env,
        account,
        accessToken,
        "campaignBudgets",
        [
          {
            create: {
              name: str(args, "budget_name", false) || `${name} budget`,
              amountMicros: String(budgetMicros),
              deliveryMethod: "STANDARD",
              explicitlyShared: bool(args, "shared_budget", false),
            },
          },
        ]
      );

      const budgetResourceName = budgetResult.resourceNames[0];
      if (!budgetResourceName) {
        throw validationError("Google did not return a budget resource name; the campaign was not created.");
      }

      // 2. Campaign — always PAUSED.
      const campaign: Record<string, unknown> = {
        name,
        advertisingChannelType: channelType,
        status: "PAUSED",
        campaignBudget: budgetResourceName,
        ...biddingStrategyPayload(strategy, {
          target_cpa_micros: num(args, "target_cpa_micros", false),
          target_roas: num(args, "target_roas", false),
        }),
      };

      if (channelType === "SEARCH") campaign.networkSettings = { ...SEARCH_NETWORK_DEFAULTS };
      const startDate = optionalDate(args, "start_date");
      const endDate = optionalDate(args, "end_date");
      if (startDate) campaign.startDate = startDate;
      if (endDate) campaign.endDate = endDate;

      const campaignResult = await mutate(runtime.env, account, accessToken, "campaigns", [{ create: campaign }]);
      runtime.recordResources([...budgetResult.resourceNames, ...campaignResult.resourceNames]);

      const campaignResourceName = campaignResult.resourceNames[0] ?? "";
      const campaignId = campaignResourceName.split("/").pop() ?? "";

      return {
        customer_id: account.customerId,
        campaign: {
          id: campaignId,
          resource_name: campaignResourceName,
          name,
          status: "PAUSED",
          channel_type: channelType,
          bidding_strategy: strategy,
          currency_code: account.currencyCode,
          budget_amount_micros: budgetMicros,
          budget_resource_name: budgetResourceName,
          budget_summary: `${summarizeMoney(budgetMicros, account.currencyCode)}/day`,
          start_date: startDate ?? null,
          end_date: endDate ?? null,
        },
        requires_separate_enable_confirmation: true,
        next_step:
          "Review the campaign with the user. Nothing is spent while it is PAUSED. Call enable_google_ads_campaign only after they explicitly approve.",
      };
    },
  },

  {
    name: "update_google_ads_campaign",
    title: "Update campaign",
    description:
      "Updates a campaign's name, budget, end date or status. Raising a budget, editing a live (ENABLED) campaign, or switching a campaign to ENABLED all require an explicit confirmation.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric campaign id." },
        name: { type: "string", description: "New campaign name." },
        status: { type: "string", enum: ["ENABLED", "PAUSED"], description: "New campaign status." },
        budget_amount_micros: { type: "integer", description: "New daily budget in micros." },
        end_date: { type: "string", description: "New end date, YYYY-MM-DD." },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "campaign_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");
      const snapshot = await campaignSnapshot(runtime, account, campaignId);

      const newName = str(args, "name", false);
      const newStatus = str(args, "status", false).toUpperCase();
      const newBudget = args.budget_amount_micros === undefined ? undefined : validateDailyBudgetMicros(args.budget_amount_micros);
      const newEndDate = optionalDate(args, "end_date");

      if (!newName && !newStatus && newBudget === undefined && !newEndDate) {
        throw validationError("Provide at least one field to update.");
      }
      if (newStatus && !["ENABLED", "PAUSED"].includes(newStatus)) {
        throw validationError("status must be ENABLED or PAUSED.");
      }

      const raisesBudget = newBudget !== undefined && newBudget > snapshot.budgetMicros;
      const enablesCampaign = newStatus === "ENABLED" && snapshot.status !== "ENABLED";
      const touchesLiveCampaign = snapshot.status === "ENABLED";

      if (raisesBudget || enablesCampaign || touchesLiveCampaign) {
        const reasons = [
          enablesCampaign ? "it switches the campaign to ENABLED (it will start spending)" : null,
          raisesBudget
            ? `it raises the daily budget from ${summarizeMoney(snapshot.budgetMicros, snapshot.currency)} to ${summarizeMoney(newBudget!, snapshot.currency)}`
            : null,
          !enablesCampaign && !raisesBudget && touchesLiveCampaign ? "the campaign is currently live" : null,
        ].filter(Boolean);

        await runtime.confirm(
          `Confirm changes to campaign "${snapshot.name}" (${campaignId}) in account ${account.customerId} — ${reasons.join(" and ")}.`,
          {
            account: account.descriptiveName,
            customer_id: account.customerId,
            campaign: snapshot.name,
            currency: snapshot.currency,
            current_status: snapshot.status,
            new_status: newStatus || snapshot.status,
            current_daily_budget: summarizeMoney(snapshot.budgetMicros, snapshot.currency),
            new_daily_budget: newBudget !== undefined ? summarizeMoney(newBudget, snapshot.currency) : "unchanged",
          },
          account.customerId
        );
      }

      const accessToken = await runtime.accessToken();
      const resources: string[] = [];

      if (newBudget !== undefined && snapshot.budgetResourceName) {
        const budgetResult = await mutate(runtime.env, account, accessToken, "campaignBudgets", [
          {
            update: { resourceName: snapshot.budgetResourceName, amountMicros: String(newBudget) },
            updateMask: "amount_micros",
          },
        ]);
        resources.push(...budgetResult.resourceNames);
      }

      const update: Record<string, unknown> = {
        resourceName: `customers/${account.customerId}/campaigns/${campaignId}`,
      };
      const maskFields: string[] = [];
      if (newName) {
        update.name = newName;
        maskFields.push("name");
      }
      if (newStatus) {
        update.status = newStatus;
        maskFields.push("status");
      }
      if (newEndDate) {
        update.endDate = newEndDate;
        maskFields.push("end_date");
      }

      if (maskFields.length) {
        const result = await mutate(runtime.env, account, accessToken, "campaigns", [
          { update, updateMask: maskFields.join(",") },
        ]);
        resources.push(...result.resourceNames);
      }

      runtime.recordResources(resources);

      return {
        customer_id: account.customerId,
        campaign_id: campaignId,
        updated_fields: [...maskFields, ...(newBudget !== undefined ? ["daily_budget"] : [])],
        campaign: {
          name: newName || snapshot.name,
          status: newStatus || snapshot.status,
          daily_budget: summarizeMoney(newBudget ?? snapshot.budgetMicros, snapshot.currency),
        },
      };
    },
  },

  {
    name: "pause_google_ads_campaign",
    title: "Pause campaign",
    description: "Pauses a campaign so it stops serving and stops spending. Reversible with enable_google_ads_campaign.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric campaign id." },
      },
      required: ["customer_id", "campaign_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");
      const result = await mutate(runtime.env, account, await runtime.accessToken(), "campaigns", [
        {
          update: { resourceName: `customers/${account.customerId}/campaigns/${campaignId}`, status: "PAUSED" },
          updateMask: "status",
        },
      ]);
      runtime.recordResources(result.resourceNames);

      return { customer_id: account.customerId, campaign_id: campaignId, status: "PAUSED" };
    },
  },

  {
    name: "enable_google_ads_campaign",
    title: "Enable campaign",
    description:
      "Enables a campaign so it starts serving and SPENDING the daily budget. High risk: always requires an explicit user confirmation showing account, campaign, currency and daily budget.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric campaign id." },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "campaign_id"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      const campaignId = numericId(args.campaign_id, "campaign_id");
      const snapshot = await campaignSnapshot(runtime, account, campaignId);

      return {
        customerId: account.customerId,
        summary:
          `Enable campaign "${snapshot.name}" (${campaignId}) in ${account.descriptiveName ?? account.customerId}? ` +
          `It will start spending up to ${summarizeMoney(snapshot.budgetMicros, snapshot.currency)} per day.`,
        preview: {
          account_name: account.descriptiveName,
          customer_id: account.customerId,
          campaign_name: snapshot.name,
          campaign_id: campaignId,
          currency: snapshot.currency,
          daily_budget: summarizeMoney(snapshot.budgetMicros, snapshot.currency),
          channel_type: snapshot.channel,
          current_status: snapshot.status,
        },
      };
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");
      const result = await mutate(runtime.env, account, await runtime.accessToken(), "campaigns", [
        {
          update: { resourceName: `customers/${account.customerId}/campaigns/${campaignId}`, status: "ENABLED" },
          updateMask: "status",
        },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        campaign_id: campaignId,
        status: "ENABLED",
        warning: "The campaign is now live and will spend its daily budget.",
      };
    },
  },

  {
    name: "set_google_ads_geo_targeting",
    title: "Set geo targeting",
    description:
      "Adds location targeting criteria to a campaign. Accepts Google geo target constant ids directly, or resolves location names (optionally scoped by country) through the Google suggestion service.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric campaign id." },
        location_ids: {
          type: "array",
          items: { type: "string" },
          description: "Geo target constant ids, e.g. 2818 for Egypt, 2682 for Saudi Arabia.",
        },
        location_names: {
          type: "array",
          items: { type: "string" },
          description: "Location names to resolve, e.g. ['Cairo', 'Alexandria']. Used when location_ids is not given.",
        },
        country_code: { type: "string", description: "ISO country code scoping location_names, e.g. EG." },
        locale: { type: "string", description: "Locale for resolving names. Defaults to en." },
        negative: { type: "boolean", description: "Add the locations as exclusions instead of targets." },
      },
      required: ["customer_id", "campaign_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");
      const accessToken = await runtime.accessToken();

      let locationIds = strArray(args, "location_ids", false).map((id) => numericId(id, "location_ids"));
      const resolved: { name: string; id: string; reach?: string }[] = [];

      if (!locationIds.length) {
        const names = strArray(args, "location_names", false);
        if (!names.length) {
          throw validationError("Provide either location_ids or location_names.");
        }

        const { callGoogleAds } = await import("../../google-ads/client");
        const suggestion = await callGoogleAds<any>(runtime.env, {
          accessToken,
          path: "geoTargetConstants:suggest",
          method: "POST",
          body: {
            locale: str(args, "locale", false) || "en",
            ...(str(args, "country_code", false) ? { countryCode: str(args, "country_code", false) } : {}),
            locationNames: { names },
          },
        });

        for (const entry of suggestion?.geoTargetConstantSuggestions ?? []) {
          const id = String(entry?.geoTargetConstant?.id ?? "");
          if (!id) continue;
          resolved.push({ name: entry?.geoTargetConstant?.name ?? "", id, reach: entry?.reach });
        }
        locationIds = resolved.map((r) => r.id);

        if (!locationIds.length) {
          throw validationError("None of the supplied location_names could be resolved to a Google geo target.");
        }
      }

      const negative = bool(args, "negative", false);
      const operations = locationIds.map((id) => ({
        create: {
          campaign: `customers/${account.customerId}/campaigns/${campaignId}`,
          location: { geoTargetConstant: `geoTargetConstants/${id}` },
          ...(negative ? { negative: true } : {}),
        },
      }));

      const result = await mutate(runtime.env, account, accessToken, "campaignCriteria", operations);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        campaign_id: campaignId,
        negative,
        applied_location_ids: locationIds,
        resolved_locations: resolved.length ? resolved : undefined,
        criteria_created: result.resourceNames.length,
      };
    },
  },

  {
    name: "set_google_ads_language_targeting",
    title: "Set language targeting",
    description:
      "Adds language targeting criteria to a campaign. Accepts language constant ids, or short codes such as ar, en, fr.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric campaign id." },
        language_ids: {
          type: "array",
          items: { type: "string" },
          description: "Google language constant ids, e.g. 1019 for Arabic, 1000 for English.",
        },
        language_codes: {
          type: "array",
          items: { type: "string" },
          description: `Short codes resolved locally. Supported: ${Object.keys(LANGUAGE_CONSTANTS).join(", ")}.`,
        },
      },
      required: ["customer_id", "campaign_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");

      const ids = new Set(strArray(args, "language_ids", false).map((id) => numericId(id, "language_ids")));
      for (const code of strArray(args, "language_codes", false)) {
        const mapped = LANGUAGE_CONSTANTS[code.toLowerCase().replace("-", "_")];
        if (!mapped) {
          throw validationError(
            `Unknown language_code "${code}". Supported codes: ${Object.keys(LANGUAGE_CONSTANTS).join(", ")}. Otherwise pass language_ids.`
          );
        }
        ids.add(mapped);
      }

      if (!ids.size) throw validationError("Provide either language_ids or language_codes.");

      const operations = [...ids].map((id) => ({
        create: {
          campaign: `customers/${account.customerId}/campaigns/${campaignId}`,
          language: { languageConstant: `languageConstants/${id}` },
        },
      }));

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "campaignCriteria", operations);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        campaign_id: campaignId,
        applied_language_ids: [...ids],
        criteria_created: result.resourceNames.length,
      };
    },
  },

  {
    name: "update_google_ads_network_settings",
    title: "Update network settings",
    description:
      "Controls where a Search campaign may serve: Google Search, search partners, the Display Network and partner search. Turning a network on widens reach and spend, so doing so on a live campaign requires confirmation.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric campaign id." },
        target_google_search: { type: "boolean", description: "Serve on Google Search results." },
        target_search_network: { type: "boolean", description: "Serve on Google search partner sites." },
        target_content_network: { type: "boolean", description: "Serve on the Google Display Network." },
        target_partner_search_network: {
          type: "boolean",
          description: "Serve on the Google Partners network (available to select accounts only).",
        },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "campaign_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");
      const accessToken = await runtime.accessToken();

      const fields: Record<string, string> = {
        target_google_search: "targetGoogleSearch",
        target_search_network: "targetSearchNetwork",
        target_content_network: "targetContentNetwork",
        target_partner_search_network: "targetPartnerSearchNetwork",
      };

      const settings: Record<string, boolean> = {};
      const mask: string[] = [];
      for (const [argKey, apiKey] of Object.entries(fields)) {
        if (args[argKey] === undefined) continue;
        settings[apiKey] = bool(args, argKey, false);
        mask.push(`network_settings.${argKey}`);
      }

      if (!mask.length) throw validationError("Provide at least one network setting to change.");

      const snapshot = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken,
        query: `
          SELECT campaign.id, campaign.name, campaign.status,
                 campaign.network_settings.target_google_search,
                 campaign.network_settings.target_search_network,
                 campaign.network_settings.target_content_network,
                 campaign.network_settings.target_partner_search_network
          FROM campaign
          WHERE campaign.id = ${campaignId}
          LIMIT 1`,
        pageSize: 1,
      });

      const current = snapshot.results?.[0]?.campaign;
      if (!current) throw validationError(`Campaign ${campaignId} was not found in account ${account.customerId}.`);

      const widening = Object.entries(settings).some(
        ([apiKey, value]) => value === true && current.networkSettings?.[apiKey] !== true
      );

      if (current.status === "ENABLED" && widening) {
        await runtime.confirm(
          `Enable additional networks on the live campaign "${current.name}" (${campaignId})? Reach and spend will increase.`,
          {
            account: account.descriptiveName,
            customer_id: account.customerId,
            campaign: current.name,
            current_networks: current.networkSettings,
            requested_networks: settings,
          },
          account.customerId
        );
      }

      const result = await mutate(runtime.env, account, accessToken, "campaigns", [
        {
          update: {
            resourceName: `customers/${account.customerId}/campaigns/${campaignId}`,
            networkSettings: settings,
          },
          updateMask: mask.join(","),
        },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        campaign_id: campaignId,
        updated_fields: mask,
        network_settings: { ...current.networkSettings, ...settings },
      };
    },
  },
];
