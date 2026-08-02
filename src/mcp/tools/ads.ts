import { searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { buildDateCondition, numericId } from "../../google-ads/gaql";
import { mutate } from "../../google-ads/mutate";
import {
  CONFIRMATION_PROPERTY,
  CUSTOMER_ID_PROPERTY,
  DATE_PROPERTIES,
  METRIC_FIELDS,
  limitOf,
  readMetrics,
  scopeConditions,
  str,
  strArray,
  totalsOf,
  type ToolDefinition,
  type ToolRuntime,
} from "./shared";
import type { AccountContext } from "../../google-ads/account-resolver";

/* -------------------------------------------------------------------------- */
/* Responsive Search Ad validation (exported for the unit tests)               */
/* -------------------------------------------------------------------------- */

export const RSA_LIMITS = {
  headlineMin: 3,
  headlineMax: 15,
  headlineChars: 30,
  descriptionMin: 2,
  descriptionMax: 4,
  descriptionChars: 90,
  pathChars: 15,
};

export function validateRsaAssets(headlines: string[], descriptions: string[]): void {
  if (headlines.length < RSA_LIMITS.headlineMin || headlines.length > RSA_LIMITS.headlineMax) {
    throw validationError(
      `headlines must contain between ${RSA_LIMITS.headlineMin} and ${RSA_LIMITS.headlineMax} entries (got ${headlines.length}).`
    );
  }
  if (descriptions.length < RSA_LIMITS.descriptionMin || descriptions.length > RSA_LIMITS.descriptionMax) {
    throw validationError(
      `descriptions must contain between ${RSA_LIMITS.descriptionMin} and ${RSA_LIMITS.descriptionMax} entries (got ${descriptions.length}).`
    );
  }

  const longHeadline = headlines.find((h) => h.length > RSA_LIMITS.headlineChars);
  if (longHeadline) {
    throw validationError(
      `Each headline must be at most ${RSA_LIMITS.headlineChars} characters. Too long: "${longHeadline}" (${longHeadline.length}).`
    );
  }

  const longDescription = descriptions.find((d) => d.length > RSA_LIMITS.descriptionChars);
  if (longDescription) {
    throw validationError(
      `Each description must be at most ${RSA_LIMITS.descriptionChars} characters. Too long: "${longDescription}" (${longDescription.length}).`
    );
  }

  if (new Set(headlines).size !== headlines.length) {
    throw validationError("Headlines must be unique.");
  }
  if (new Set(descriptions).size !== descriptions.length) {
    throw validationError("Descriptions must be unique.");
  }
}

export function validatePath(path: string, field: string): string {
  if (path.length > RSA_LIMITS.pathChars) {
    throw validationError(`${field} must be at most ${RSA_LIMITS.pathChars} characters.`);
  }
  if (/[\s/]/.test(path)) {
    throw validationError(`${field} must not contain spaces or slashes.`);
  }
  return path;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * An ad is addressed through its ad-group link: `adGroupAds/{adGroupId}~{adId}`.
 * When only the ad id is known we look the pairing up first.
 */
async function resolveAdGroupAd(
  runtime: ToolRuntime,
  account: AccountContext,
  args: Record<string, unknown>
): Promise<{ adId: string; adGroupId: string; resourceName: string; name: string | null; status: string | null; adGroupName: string | null; campaignName: string | null; campaignStatus: string | null }> {
  const adId = numericId(args.ad_id, "ad_id");
  const providedAdGroup = str(args, "ad_group_id", false);

  const response = await searchGoogleAds(runtime.env, {
    customerId: account.customerId,
    loginCustomerId: account.loginCustomerId,
    accessToken: await runtime.accessToken(),
    query: `
      SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.status, ad_group.id, ad_group.name,
             campaign.name, campaign.status
      FROM ad_group_ad
      WHERE ad_group_ad.ad.id = ${adId}
        ${providedAdGroup ? `AND ad_group.id = ${numericId(providedAdGroup, "ad_group_id")}` : ""}
      LIMIT 1`,
    pageSize: 1,
  });

  const row = response.results?.[0];
  if (!row) {
    throw validationError(`Ad ${adId} was not found in account ${account.customerId}.`);
  }

  const adGroupId = String(row.adGroup?.id ?? "");
  return {
    adId,
    adGroupId,
    resourceName: `customers/${account.customerId}/adGroupAds/${adGroupId}~${adId}`,
    name: row.adGroupAd?.ad?.name ?? null,
    status: row.adGroupAd?.status ?? null,
    adGroupName: row.adGroup?.name ?? null,
    campaignName: row.campaign?.name ?? null,
    campaignStatus: row.campaign?.status ?? null,
  };
}

const AD_TARGET_PROPERTIES = {
  customer_id: CUSTOMER_ID_PROPERTY,
  ad_id: { type: "string", description: "Numeric ad id." },
  ad_group_id: { type: "string", description: "Optional ad group id, to disambiguate a shared ad." },
};

/* -------------------------------------------------------------------------- */
/* Tools                                                                       */
/* -------------------------------------------------------------------------- */

export const adTools: ToolDefinition[] = [
  {
    name: "get_google_ads_ads",
    title: "List ads",
    description:
      "Lists ads in a Google Ads account with their type, status, final URLs and — for responsive search ads — their headlines and descriptions.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Restrict to a campaign id." },
        ad_group_id: { type: "string", description: "Restrict to an ad group id." },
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
      if (status && status !== "ALL") conditions.push(`ad_group_ad.status = '${status}'`);
      else conditions.push(`ad_group_ad.status != 'REMOVED'`);

      const campaignId = str(args, "campaign_id", false);
      if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);
      const adGroupId = str(args, "ad_group_id", false);
      if (adGroupId) conditions.push(`ad_group.id = ${numericId(adGroupId, "ad_group_id")}`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.status,
                 ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines,
                 ad_group_ad.ad.responsive_search_ad.descriptions,
                 ad_group_ad.ad.responsive_search_ad.path1, ad_group_ad.ad.responsive_search_ad.path2,
                 ad_group_ad.policy_summary.approval_status,
                 ad_group.id, ad_group.name, campaign.id, campaign.name
          FROM ad_group_ad
          WHERE ${conditions.join(" AND ")}
          ORDER BY ad_group_ad.ad.id
          LIMIT ${limitOf(args)}`,
        pageSize: limitOf(args),
      });

      const ads = (response.results ?? []).map((row) => {
        const ad = row.adGroupAd?.ad ?? {};
        const rsa = ad.responsiveSearchAd;
        return {
          id: String(ad.id ?? ""),
          type: ad.type ?? null,
          status: row.adGroupAd?.status ?? null,
          approval_status: row.adGroupAd?.policySummary?.approvalStatus ?? null,
          final_urls: ad.finalUrls ?? [],
          headlines: rsa?.headlines?.map((h: any) => h.text) ?? undefined,
          descriptions: rsa?.descriptions?.map((d: any) => d.text) ?? undefined,
          path1: rsa?.path1 ?? undefined,
          path2: rsa?.path2 ?? undefined,
          ad_group_id: String(row.adGroup?.id ?? ""),
          ad_group_name: row.adGroup?.name ?? null,
          campaign_id: String(row.campaign?.id ?? ""),
          campaign_name: row.campaign?.name ?? null,
        };
      });

      return { customer_id: account.customerId, count: ads.length, ads };
    },
  },

  {
    name: "create_google_ads_responsive_search_ad",
    title: "Create responsive search ad (paused)",
    description:
      "Creates a Responsive Search Ad in an ad group. Requires 3-15 headlines (max 30 chars each) and 2-4 descriptions (max 90 chars each). Created PAUSED by default.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Numeric id of the target ad group." },
        final_url: { type: "string", description: "Landing page URL, must be http(s)." },
        headlines: {
          type: "array",
          items: { type: "string" },
          description: "3-15 unique headlines, each at most 30 characters.",
        },
        descriptions: {
          type: "array",
          items: { type: "string" },
          description: "2-4 unique descriptions, each at most 90 characters.",
        },
        path1: { type: "string", description: "First display-URL path segment, max 15 characters." },
        path2: { type: "string", description: "Second display-URL path segment, max 15 characters." },
        status: { type: "string", enum: ["PAUSED", "ENABLED"], description: "Defaults to PAUSED." },
      },
      required: ["customer_id", "ad_group_id", "final_url", "headlines", "descriptions"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const finalUrl = str(args, "final_url");
      if (!/^https?:\/\//i.test(finalUrl)) {
        throw validationError("final_url must start with http:// or https://.");
      }

      const headlines = strArray(args, "headlines");
      const descriptions = strArray(args, "descriptions");
      validateRsaAssets(headlines, descriptions);

      const path1 = str(args, "path1", false);
      const path2 = str(args, "path2", false);
      if (path1) validatePath(path1, "path1");
      if (path2) {
        if (!path1) throw validationError("path2 requires path1.");
        validatePath(path2, "path2");
      }

      const status = (str(args, "status", false) || "PAUSED").toUpperCase();

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "adGroupAds", [
        {
          create: {
            adGroup: `customers/${account.customerId}/adGroups/${adGroupId}`,
            status: status === "ENABLED" ? "ENABLED" : "PAUSED",
            ad: {
              finalUrls: [finalUrl],
              responsiveSearchAd: {
                headlines: headlines.map((text) => ({ text })),
                descriptions: descriptions.map((text) => ({ text })),
                ...(path1 ? { path1 } : {}),
                ...(path2 ? { path2 } : {}),
              },
            },
          },
        },
      ]);

      runtime.recordResources(result.resourceNames);
      const resourceName = result.resourceNames[0] ?? "";

      return {
        customer_id: account.customerId,
        ad: {
          resource_name: resourceName,
          ad_group_id: adGroupId,
          status: status === "ENABLED" ? "ENABLED" : "PAUSED",
          final_url: finalUrl,
          headline_count: headlines.length,
          description_count: descriptions.length,
        },
      };
    },
  },

  {
    name: "get_google_ads_ad_metrics",
    title: "Ad performance",
    description:
      "Fetches performance metrics per ad (impressions, clicks, cost, conversions, CTR, CPC, ROAS) over a date range, optionally segmented by day. Use it to compare creatives inside an ad group.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ...DATE_PROPERTIES,
        campaign_id: { type: "string", description: "Restrict to a campaign id." },
        ad_group_id: { type: "string", description: "Restrict to an ad group id." },
        segment_by_date: { type: "boolean", description: "Return one row per ad per day." },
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
        "ad_group_ad.status != 'REMOVED'",
        ...scopeConditions(args),
      ];

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.status,
                 ad_group.id, ad_group.name, campaign.id, campaign.name,
                 ${segmentByDate ? "segments.date," : ""}
                 ${METRIC_FIELDS}, customer.currency_code
          FROM ad_group_ad
          WHERE ${conditions.join(" AND ")}
          ORDER BY metrics.cost_micros DESC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const currency = response.results?.[0]?.customer?.currencyCode ?? account.currencyCode;

      const rows = (response.results ?? []).map((row) => ({
        ad_id: String(row.adGroupAd?.ad?.id ?? ""),
        ad_type: row.adGroupAd?.ad?.type ?? null,
        status: row.adGroupAd?.status ?? null,
        ad_group_id: String(row.adGroup?.id ?? ""),
        ad_group_name: row.adGroup?.name ?? null,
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
    name: "pause_google_ads_ad",
    title: "Pause ad",
    description: "Pauses a single ad so it stops serving. Reversible with enable_google_ads_ad.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: { ...AD_TARGET_PROPERTIES },
      required: ["customer_id", "ad_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const target = await resolveAdGroupAd(runtime, account, args);
      const result = await mutate(runtime.env, account, await runtime.accessToken(), "adGroupAds", [
        { update: { resourceName: target.resourceName, status: "PAUSED" }, updateMask: "status" },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        ad_id: target.adId,
        ad_group_id: target.adGroupId,
        status: "PAUSED",
      };
    },
  },

  {
    name: "enable_google_ads_ad",
    title: "Enable ad",
    description:
      "Enables an ad so it starts serving. High risk: inside a live campaign this immediately affects delivery and spend, so an explicit confirmation is always required.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: { ...AD_TARGET_PROPERTIES, confirmation_token: CONFIRMATION_PROPERTY },
      required: ["customer_id", "ad_id"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      const target = await resolveAdGroupAd(runtime, account, args);
      return {
        customerId: account.customerId,
        summary:
          `Enable ad ${target.adId} in ad group "${target.adGroupName}" (campaign "${target.campaignName}", ` +
          `currently ${target.campaignStatus}) on account ${account.descriptiveName ?? account.customerId}?`,
        preview: {
          account_name: account.descriptiveName,
          customer_id: account.customerId,
          ad_id: target.adId,
          ad_group: target.adGroupName,
          campaign: target.campaignName,
          campaign_status: target.campaignStatus,
          current_ad_status: target.status,
        },
      };
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const target = await resolveAdGroupAd(runtime, account, args);
      const result = await mutate(runtime.env, account, await runtime.accessToken(), "adGroupAds", [
        { update: { resourceName: target.resourceName, status: "ENABLED" }, updateMask: "status" },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        ad_id: target.adId,
        ad_group_id: target.adGroupId,
        status: "ENABLED",
        warning:
          target.campaignStatus === "ENABLED"
            ? "The parent campaign is live, so this ad can now serve and spend."
            : "The parent campaign is not enabled, so the ad will only serve once the campaign is enabled.",
      };
    },
  },

  {
    name: "update_google_ads_video_ad_text",
    title: "Update video ad text",
    description:
      "Updates the creative text of an existing responsive video ad: long headline (max 90 chars), short headlines (max 30 chars each) and descriptions (max 90 chars each). Only the fields you supply are changed.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_id: { type: "string", description: "Numeric id of the responsive video ad." },
        long_headline: { type: "string", description: "New long headline, max 90 characters." },
        headlines: {
          type: "array",
          items: { type: "string" },
          description: "Replacement short headlines, max 30 characters each.",
        },
        descriptions: {
          type: "array",
          items: { type: "string" },
          description: "Replacement descriptions, max 90 characters each.",
        },
      },
      required: ["customer_id", "ad_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adId = numericId(args.ad_id, "ad_id");
      const longHeadline = str(args, "long_headline", false);
      const headlines = strArray(args, "headlines", false);
      const descriptions = strArray(args, "descriptions", false);

      if (!longHeadline && !headlines.length && !descriptions.length) {
        throw validationError("Provide at least one of long_headline, headlines or descriptions.");
      }

      const tooLongHeadline = headlines.find((h) => h.length > RSA_LIMITS.headlineChars);
      if (tooLongHeadline) {
        throw validationError(`Short headlines must be at most 30 characters: "${tooLongHeadline}".`);
      }
      if (longHeadline.length > RSA_LIMITS.descriptionChars) {
        throw validationError("long_headline must be at most 90 characters.");
      }
      const tooLongDescription = descriptions.find((d) => d.length > RSA_LIMITS.descriptionChars);
      if (tooLongDescription) {
        throw validationError(`Descriptions must be at most 90 characters: "${tooLongDescription}".`);
      }

      const videoAd: Record<string, unknown> = {};
      const mask: string[] = [];
      if (longHeadline) {
        videoAd.longHeadlines = [{ text: longHeadline }];
        mask.push("video_responsive_ad.long_headlines");
      }
      if (headlines.length) {
        videoAd.headlines = headlines.map((text) => ({ text }));
        mask.push("video_responsive_ad.headlines");
      }
      if (descriptions.length) {
        videoAd.descriptions = descriptions.map((text) => ({ text }));
        mask.push("video_responsive_ad.descriptions");
      }

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "ads", [
        {
          update: { resourceName: `customers/${account.customerId}/ads/${adId}`, videoResponsiveAd: videoAd },
          updateMask: mask.join(","),
        },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        ad_id: adId,
        updated_fields: mask,
        headline_count: headlines.length || undefined,
        description_count: descriptions.length || undefined,
      };
    },
  },
];
