import { searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { buildDateCondition, numericId } from "../../google-ads/gaql";
import { mutate } from "../../google-ads/mutate";
import { money } from "../../types/tool-results";
import {
  CUSTOMER_ID_PROPERTY,
  DATE_PROPERTIES,
  METRIC_FIELDS,
  limitOf,
  num,
  readMetrics,
  scopeConditions,
  str,
  totalsOf,
  type ToolDefinition,
} from "./shared";

export const adGroupTools: ToolDefinition[] = [
  {
    name: "get_google_ads_ad_groups",
    title: "List ad groups",
    description:
      "Lists ad groups in a Google Ads account, optionally filtered to a single campaign, with status, type and default CPC bid.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Restrict to a single campaign id." },
        status: { type: "string", enum: ["ALL", "ENABLED", "PAUSED", "REMOVED"], description: "Status filter." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 100)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const conditions: string[] = [];
      const status = str(args, "status", false).toUpperCase();
      if (status && status !== "ALL") conditions.push(`ad_group.status = '${status}'`);
      else conditions.push(`ad_group.status != 'REMOVED'`);

      const campaignId = str(args, "campaign_id", false);
      if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.type,
                 ad_group.cpc_bid_micros, campaign.id, campaign.name, customer.currency_code
          FROM ad_group
          WHERE ${conditions.join(" AND ")}
          ORDER BY ad_group.id
          LIMIT ${limitOf(args)}`,
        pageSize: limitOf(args),
      });

      const adGroups = (response.results ?? []).map((row) => ({
        id: String(row.adGroup?.id ?? ""),
        name: row.adGroup?.name ?? null,
        status: row.adGroup?.status ?? null,
        type: row.adGroup?.type ?? null,
        cpc_bid: money(row.adGroup?.cpcBidMicros, row.customer?.currencyCode ?? account.currencyCode),
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
      }));

      return { customer_id: account.customerId, count: adGroups.length, ad_groups: adGroups };
    },
  },

  {
    name: "create_google_ads_ad_group",
    title: "Create ad group (paused)",
    description:
      "Creates an ad group inside an existing campaign. Created PAUSED by default so nothing serves before the ads and keywords are in place.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric id of the parent campaign." },
        name: { type: "string", description: "Ad group name, unique within the campaign." },
        cpc_bid_micros: {
          type: "integer",
          description: "Default CPC bid in micros. Only used by manual bidding strategies.",
        },
        status: {
          type: "string",
          enum: ["PAUSED", "ENABLED"],
          description: "Defaults to PAUSED. ENABLED only takes effect once the parent campaign is enabled.",
        },
      },
      required: ["customer_id", "campaign_id", "name"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");
      const status = (str(args, "status", false) || "PAUSED").toUpperCase();
      const cpcBid = num(args, "cpc_bid_micros", false);

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "adGroups", [
        {
          create: {
            name: str(args, "name"),
            campaign: `customers/${account.customerId}/campaigns/${campaignId}`,
            status: status === "ENABLED" ? "ENABLED" : "PAUSED",
            type: "SEARCH_STANDARD",
            ...(cpcBid ? { cpcBidMicros: String(Math.trunc(cpcBid)) } : {}),
          },
        },
      ]);

      runtime.recordResources(result.resourceNames);
      const resourceName = result.resourceNames[0] ?? "";

      return {
        customer_id: account.customerId,
        ad_group: {
          id: resourceName.split("/").pop() ?? "",
          resource_name: resourceName,
          name: str(args, "name"),
          campaign_id: campaignId,
          status: status === "ENABLED" ? "ENABLED" : "PAUSED",
        },
      };
    },
  },

  {
    name: "get_google_ads_ad_group_metrics",
    title: "Ad group performance",
    description:
      "Fetches performance metrics for ad groups (impressions, clicks, cost, conversions, CTR, CPC, ROAS) over a date range, optionally segmented by day.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        campaign_id: { type: "string", description: "Restrict to a campaign id." },
        ad_group_id: { type: "string", description: "Restrict to an ad group id." },
        segment_by_date: { type: "boolean", description: "Return one row per ad group per day." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const segmentByDate = args.segment_by_date === true;
      const conditions = [buildDateCondition(args as any), "ad_group.status != 'REMOVED'", ...scopeConditions(args)];

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group.id, ad_group.name, ad_group.status, campaign.id, campaign.name,
                 ${segmentByDate ? "segments.date," : ""}
                 ${METRIC_FIELDS}, customer.currency_code
          FROM ad_group
          WHERE ${conditions.join(" AND ")}
          ORDER BY metrics.cost_micros DESC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => ({
        ad_group_id: String(row.adGroup?.id ?? ""),
        ad_group_name: row.adGroup?.name ?? null,
        status: row.adGroup?.status ?? null,
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
        ...(segmentByDate ? { date: row.segments?.date ?? null } : {}),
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
    name: "update_google_ads_ad_group",
    title: "Update ad group",
    description:
      "Updates an ad group's name, status or default CPC bid. Enabling an ad group inside a live campaign requires an explicit confirmation.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Numeric ad group id." },
        name: { type: "string", description: "New ad group name." },
        status: { type: "string", enum: ["ENABLED", "PAUSED"], description: "New status." },
        cpc_bid_micros: { type: "integer", description: "New default CPC bid in micros." },
        confirmation_token: {
          type: "string",
          description: "Token from a previous CONFIRMATION_REQUIRED response, once the user has approved.",
        },
      },
      required: ["customer_id", "ad_group_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const newName = str(args, "name", false);
      const newStatus = str(args, "status", false).toUpperCase();
      const newBid = num(args, "cpc_bid_micros", false);

      if (!newName && !newStatus && newBid === undefined) {
        throw validationError("Provide at least one field to update.");
      }
      if (newStatus && !["ENABLED", "PAUSED"].includes(newStatus)) {
        throw validationError("status must be ENABLED or PAUSED.");
      }

      const accessToken = await runtime.accessToken();

      const snapshot = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken,
        query: `
          SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros,
                 campaign.id, campaign.name, campaign.status, customer.currency_code
          FROM ad_group
          WHERE ad_group.id = ${adGroupId}
          LIMIT 1`,
        pageSize: 1,
      });

      const current = snapshot.results?.[0];
      if (!current) throw validationError(`Ad group ${adGroupId} was not found in account ${account.customerId}.`);

      const campaignIsLive = current.campaign?.status === "ENABLED";
      const enabling = newStatus === "ENABLED" && current.adGroup?.status !== "ENABLED";

      if (enabling && campaignIsLive) {
        await runtime.confirm(
          `Enable ad group "${current.adGroup?.name}" (${adGroupId}) inside the live campaign "${current.campaign?.name}"? It will start serving and spending.`,
          {
            account: account.descriptiveName,
            customer_id: account.customerId,
            ad_group: current.adGroup?.name,
            campaign: current.campaign?.name,
            campaign_status: current.campaign?.status,
          },
          account.customerId
        );
      }

      const update: Record<string, unknown> = {
        resourceName: `customers/${account.customerId}/adGroups/${adGroupId}`,
      };
      const mask: string[] = [];
      if (newName) {
        update.name = newName;
        mask.push("name");
      }
      if (newStatus) {
        update.status = newStatus;
        mask.push("status");
      }
      if (newBid !== undefined) {
        update.cpcBidMicros = String(Math.trunc(newBid));
        mask.push("cpc_bid_micros");
      }

      const result = await mutate(runtime.env, account, accessToken, "adGroups", [
        { update, updateMask: mask.join(",") },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        ad_group_id: adGroupId,
        updated_fields: mask,
        ad_group: {
          name: newName || current.adGroup?.name,
          status: newStatus || current.adGroup?.status,
          cpc_bid: money(
            newBid !== undefined ? Math.trunc(newBid) : current.adGroup?.cpcBidMicros,
            current.customer?.currencyCode ?? account.currencyCode
          ),
        },
      };
    },
  },
];
