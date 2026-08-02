import { searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { numericId } from "../../google-ads/gaql";
import { mutate, mutateOperations, tempResourceNamer } from "../../google-ads/mutate";
import { money } from "../../types/tool-results";
import {
  CUSTOMER_ID_PROPERTY,
  limitOf,
  num,
  oneOf,
  str,
  strArray,
  summarizeMoney,
  type ToolDefinition,
} from "./shared";
import { validateDailyBudgetMicros } from "./campaigns";

/* -------------------------------------------------------------------------- */
/* Performance Max asset rules                                                 */
/* -------------------------------------------------------------------------- */

export const PMAX_LIMITS = {
  headlineMin: 3,
  headlineMax: 15,
  headlineChars: 30,
  longHeadlineMin: 1,
  longHeadlineMax: 5,
  longHeadlineChars: 90,
  descriptionMin: 2,
  descriptionMax: 5,
  shortDescriptionChars: 60,
  descriptionChars: 90,
  businessNameChars: 25,
};

/**
 * Google refuses an asset group that is missing any required asset type, so we
 * check the whole set up front rather than letting the API fail halfway.
 */
export function validatePmaxAssets(input: {
  headlines: string[];
  longHeadlines: string[];
  descriptions: string[];
  businessName: string;
  logoAssetIds: string[];
  marketingImageAssetIds: string[];
  squareMarketingImageAssetIds: string[];
}): void {
  const { headlines, longHeadlines, descriptions, businessName } = input;

  if (headlines.length < PMAX_LIMITS.headlineMin || headlines.length > PMAX_LIMITS.headlineMax) {
    throw validationError(
      `headlines must contain between ${PMAX_LIMITS.headlineMin} and ${PMAX_LIMITS.headlineMax} entries (got ${headlines.length}).`
    );
  }
  const longHeadline = headlines.find((h) => h.length > PMAX_LIMITS.headlineChars);
  if (longHeadline) {
    throw validationError(`Each headline must be at most 30 characters. Too long: "${longHeadline}".`);
  }

  if (longHeadlines.length < PMAX_LIMITS.longHeadlineMin || longHeadlines.length > PMAX_LIMITS.longHeadlineMax) {
    throw validationError(
      `long_headlines must contain between ${PMAX_LIMITS.longHeadlineMin} and ${PMAX_LIMITS.longHeadlineMax} entries.`
    );
  }
  const oversizedLong = longHeadlines.find((h) => h.length > PMAX_LIMITS.longHeadlineChars);
  if (oversizedLong) {
    throw validationError(`Each long headline must be at most 90 characters. Too long: "${oversizedLong}".`);
  }

  if (descriptions.length < PMAX_LIMITS.descriptionMin || descriptions.length > PMAX_LIMITS.descriptionMax) {
    throw validationError(
      `descriptions must contain between ${PMAX_LIMITS.descriptionMin} and ${PMAX_LIMITS.descriptionMax} entries.`
    );
  }
  // Google requires at least one short description (<= 60 characters).
  if (!descriptions.some((d) => d.length <= PMAX_LIMITS.shortDescriptionChars)) {
    throw validationError("At least one description must be 60 characters or fewer (Google's short description slot).");
  }
  const oversizedDescription = descriptions.find((d) => d.length > PMAX_LIMITS.descriptionChars);
  if (oversizedDescription) {
    throw validationError(`Each description must be at most 90 characters. Too long: "${oversizedDescription}".`);
  }

  if (!businessName || businessName.length > PMAX_LIMITS.businessNameChars) {
    throw validationError("business_name is required and must be at most 25 characters.");
  }

  if (!input.logoAssetIds.length) {
    throw validationError("At least one square (1:1) logo asset id is required. Upload it with upload_google_ads_asset.");
  }
  if (!input.marketingImageAssetIds.length) {
    throw validationError("At least one landscape (1.91:1) marketing image asset id is required.");
  }
  if (!input.squareMarketingImageAssetIds.length) {
    throw validationError("At least one square (1:1) marketing image asset id is required.");
  }
}

/* -------------------------------------------------------------------------- */
/* Shopping listing groups                                                     */
/* -------------------------------------------------------------------------- */

export const LISTING_DIMENSIONS = [
  "PRODUCT_BRAND",
  "PRODUCT_TYPE_L1",
  "PRODUCT_ITEM_ID",
  "PRODUCT_CONDITION",
  "PRODUCT_CUSTOM_ATTRIBUTE_0",
] as const;

export type ListingDimension = (typeof LISTING_DIMENSIONS)[number];

/** Build the `caseValue` for one branch of a listing group tree. */
export function listingCaseValue(dimension: ListingDimension, value: string | null): Record<string, unknown> {
  switch (dimension) {
    case "PRODUCT_BRAND":
      return { productBrand: value === null ? {} : { value } };
    case "PRODUCT_TYPE_L1":
      return { productType: value === null ? { level: "LEVEL1" } : { level: "LEVEL1", value } };
    case "PRODUCT_ITEM_ID":
      return { productItemId: value === null ? {} : { value } };
    case "PRODUCT_CONDITION":
      return { productCondition: value === null ? {} : { condition: value.toUpperCase() } };
    case "PRODUCT_CUSTOM_ATTRIBUTE_0":
      return { productCustomAttribute: value === null ? { index: "INDEX0" } : { index: "INDEX0", value } };
  }
}

/* -------------------------------------------------------------------------- */
/* Tools                                                                       */
/* -------------------------------------------------------------------------- */

export const pmaxTools: ToolDefinition[] = [
  {
    name: "create_google_ads_pmax_campaign",
    title: "Create Performance Max campaign (paused)",
    description:
      "Creates a complete Performance Max campaign in one atomic request: budget, campaign, asset group, all required text assets, the image assets you supply, and optional search themes. The campaign and asset group are created PAUSED and never start spending on their own. Upload images first with upload_google_ads_asset.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        name: { type: "string", description: "Campaign name." },
        budget_amount_micros: {
          type: "integer",
          description: "Daily budget in micros (1 unit = 1,000,000). Required — there is no default.",
        },
        final_url: { type: "string", description: "Landing page URL for the asset group." },
        business_name: { type: "string", description: "Business name, max 25 characters." },
        headlines: { type: "array", items: { type: "string" }, description: "3-15 headlines, max 30 characters each." },
        long_headlines: {
          type: "array",
          items: { type: "string" },
          description: "1-5 long headlines, max 90 characters each.",
        },
        descriptions: {
          type: "array",
          items: { type: "string" },
          description: "2-5 descriptions; at least one must be 60 characters or fewer.",
        },
        logo_asset_ids: {
          type: "array",
          items: { type: "string" },
          description: "Asset ids of square (1:1) logos, at least one.",
        },
        marketing_image_asset_ids: {
          type: "array",
          items: { type: "string" },
          description: "Asset ids of landscape (1.91:1) marketing images, at least one.",
        },
        square_marketing_image_asset_ids: {
          type: "array",
          items: { type: "string" },
          description: "Asset ids of square (1:1) marketing images, at least one.",
        },
        youtube_video_asset_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional YouTube video asset ids.",
        },
        search_themes: {
          type: "array",
          items: { type: "string" },
          description: "Optional search themes (max 25) that steer the campaign, similar to keywords.",
        },
        target_roas: { type: "number", description: "Optional target ROAS; switches bidding to maximise conversion value." },
        target_cpa_micros: { type: "integer", description: "Optional target CPA in micros." },
        asset_group_name: { type: "string", description: "Asset group name. Defaults to '<campaign name> asset group'." },
      },
      required: [
        "customer_id",
        "name",
        "budget_amount_micros",
        "final_url",
        "business_name",
        "headlines",
        "long_headlines",
        "descriptions",
        "logo_asset_ids",
        "marketing_image_asset_ids",
        "square_marketing_image_asset_ids",
      ],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const name = str(args, "name");
      const budgetMicros = validateDailyBudgetMicros(args.budget_amount_micros);
      const finalUrl = str(args, "final_url");
      if (!/^https?:\/\//i.test(finalUrl)) throw validationError("final_url must start with http:// or https://.");

      const headlines = strArray(args, "headlines");
      const longHeadlines = strArray(args, "long_headlines");
      const descriptions = strArray(args, "descriptions");
      const businessName = str(args, "business_name");
      const logoAssetIds = strArray(args, "logo_asset_ids").map((id) => numericId(id, "logo_asset_ids"));
      const marketingImageAssetIds = strArray(args, "marketing_image_asset_ids").map((id) =>
        numericId(id, "marketing_image_asset_ids")
      );
      const squareMarketingImageAssetIds = strArray(args, "square_marketing_image_asset_ids").map((id) =>
        numericId(id, "square_marketing_image_asset_ids")
      );
      const youtubeAssetIds = strArray(args, "youtube_video_asset_ids", false).map((id) =>
        numericId(id, "youtube_video_asset_ids")
      );
      const searchThemes = strArray(args, "search_themes", false);
      if (searchThemes.length > 25) throw validationError("A PMax asset group accepts at most 25 search themes.");

      validatePmaxAssets({
        headlines,
        longHeadlines,
        descriptions,
        businessName,
        logoAssetIds,
        marketingImageAssetIds,
        squareMarketingImageAssetIds,
      });

      const targetRoas = num(args, "target_roas", false);
      const targetCpa = num(args, "target_cpa_micros", false);

      const temp = tempResourceNamer(account.customerId);
      const budgetName = temp("campaignBudgets");
      const campaignName = temp("campaigns");
      const assetGroupName = temp("assetGroups");

      const operations: Record<string, unknown>[] = [
        {
          campaignBudgetOperation: {
            create: {
              resourceName: budgetName,
              name: `${name} budget`,
              amountMicros: String(budgetMicros),
              deliveryMethod: "STANDARD",
              explicitlyShared: false,
            },
          },
        },
        {
          campaignOperation: {
            create: {
              resourceName: campaignName,
              name,
              status: "PAUSED",
              advertisingChannelType: "PERFORMANCE_MAX",
              campaignBudget: budgetName,
              // PMax only supports the two value-based automated strategies.
              ...(targetRoas
                ? { maximizeConversionValue: { targetRoas } }
                : { maximizeConversions: targetCpa ? { targetCpaMicros: String(Math.trunc(targetCpa)) } : {} }),
              urlExpansionOptOut: false,
            },
          },
        },
        {
          assetGroupOperation: {
            create: {
              resourceName: assetGroupName,
              campaign: campaignName,
              name: str(args, "asset_group_name", false) || `${name} asset group`,
              finalUrls: [finalUrl],
              status: "PAUSED",
            },
          },
        },
      ];

      // Text assets are created inline and linked in the same atomic request.
      const linkText = (texts: string[], fieldType: string) => {
        for (const text of texts) {
          const assetResource = temp("assets");
          operations.push({ assetOperation: { create: { resourceName: assetResource, textAsset: { text } } } });
          operations.push({
            assetGroupAssetOperation: {
              create: { assetGroup: assetGroupName, asset: assetResource, fieldType },
            },
          });
        }
      };

      linkText(headlines, "HEADLINE");
      linkText(longHeadlines, "LONG_HEADLINE");
      linkText(descriptions, "DESCRIPTION");
      linkText([businessName], "BUSINESS_NAME");

      // Image and video assets already exist in the library; only link them.
      const linkExisting = (ids: string[], fieldType: string) => {
        for (const id of ids) {
          operations.push({
            assetGroupAssetOperation: {
              create: {
                assetGroup: assetGroupName,
                asset: `customers/${account.customerId}/assets/${id}`,
                fieldType,
              },
            },
          });
        }
      };

      linkExisting(logoAssetIds, "LOGO");
      linkExisting(marketingImageAssetIds, "MARKETING_IMAGE");
      linkExisting(squareMarketingImageAssetIds, "SQUARE_MARKETING_IMAGE");
      linkExisting(youtubeAssetIds, "YOUTUBE_VIDEO");

      for (const theme of searchThemes) {
        operations.push({
          assetGroupSignalOperation: { create: { assetGroup: assetGroupName, searchTheme: { text: theme } } },
        });
      }

      const result = await mutateOperations(runtime.env, account, await runtime.accessToken(), operations);
      runtime.recordResources(result.resourceNames);

      const createdCampaign = result.resourceNames.find((n) => n.includes("/campaigns/")) ?? "";
      const createdAssetGroup = result.resourceNames.find((n) => n.includes("/assetGroups/")) ?? "";

      return {
        customer_id: account.customerId,
        campaign: {
          id: createdCampaign.split("/").pop() ?? "",
          resource_name: createdCampaign,
          name,
          status: "PAUSED",
          channel_type: "PERFORMANCE_MAX",
          currency_code: account.currencyCode,
          budget_amount_micros: budgetMicros,
          budget_summary: `${summarizeMoney(budgetMicros, account.currencyCode)}/day`,
          bidding: targetRoas ? `MAXIMIZE_CONVERSION_VALUE (tROAS ${targetRoas})` : "MAXIMIZE_CONVERSIONS",
        },
        asset_group: {
          id: createdAssetGroup.split("/").pop() ?? "",
          resource_name: createdAssetGroup,
          status: "PAUSED",
          final_url: finalUrl,
          headlines: headlines.length,
          long_headlines: longHeadlines.length,
          descriptions: descriptions.length,
          images: logoAssetIds.length + marketingImageAssetIds.length + squareMarketingImageAssetIds.length,
          search_themes: searchThemes.length,
        },
        resources_created: result.resourceNames.length,
        requires_separate_enable_confirmation: true,
        next_step:
          "Review the asset group, then enable the campaign with enable_google_ads_campaign once the user approves. Nothing spends while it is PAUSED.",
      };
    },
  },

  {
    name: "get_google_ads_pmax_asset_groups",
    title: "List PMax asset groups",
    description:
      "Lists the asset groups of Performance Max campaigns with their status, final URLs, the assets linked to each field type, and their search themes.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Restrict to one Performance Max campaign." },
        asset_group_id: { type: "string", description: "Restrict to one asset group." },
        limit: { type: "integer", description: "Maximum asset groups (1-1000, default 50)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const accessToken = await runtime.accessToken();
      const conditions = ["asset_group.status != 'REMOVED'"];
      const campaignId = str(args, "campaign_id", false);
      if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);
      const assetGroupId = str(args, "asset_group_id", false);
      if (assetGroupId) conditions.push(`asset_group.id = ${numericId(assetGroupId, "asset_group_id")}`);

      const groups = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken,
        query: `
          SELECT asset_group.id, asset_group.name, asset_group.status, asset_group.final_urls,
                 asset_group.path1, asset_group.path2, campaign.id, campaign.name, campaign.status
          FROM asset_group
          WHERE ${conditions.join(" AND ")}
          ORDER BY asset_group.id
          LIMIT ${limitOf(args, 50)}`,
        pageSize: limitOf(args, 50),
      });

      const assetGroups = (groups.results ?? []).map((row) => ({
        id: String(row.assetGroup?.id ?? ""),
        name: row.assetGroup?.name ?? null,
        status: row.assetGroup?.status ?? null,
        final_urls: row.assetGroup?.finalUrls ?? [],
        path1: row.assetGroup?.path1 ?? null,
        path2: row.assetGroup?.path2 ?? null,
        campaign_id: String(row.campaign?.id ?? ""),
        campaign_name: row.campaign?.name ?? null,
        campaign_status: row.campaign?.status ?? null,
        assets: [] as Record<string, unknown>[],
        search_themes: [] as string[],
      }));

      if (!assetGroups.length) {
        return { customer_id: account.customerId, count: 0, asset_groups: [] };
      }

      const idList = assetGroups.map((g) => g.id).filter(Boolean).join(",");
      const byId = new Map(assetGroups.map((g) => [g.id, g]));

      const assets = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken,
        query: `
          SELECT asset_group_asset.field_type, asset_group_asset.status, asset_group.id,
                 asset.id, asset.type, asset.text_asset.text,
                 asset.image_asset.full_size.url, asset.youtube_video_asset.youtube_video_id
          FROM asset_group_asset
          WHERE asset_group.id IN (${idList}) AND asset_group_asset.status != 'REMOVED'
          LIMIT 1000`,
        pageSize: 1000,
      });

      for (const row of assets.results ?? []) {
        const group = byId.get(String(row.assetGroup?.id ?? ""));
        if (!group) continue;
        group.assets.push({
          field_type: row.assetGroupAsset?.field_type ?? row.assetGroupAsset?.fieldType ?? null,
          status: row.assetGroupAsset?.status ?? null,
          asset_id: String(row.asset?.id ?? ""),
          asset_type: row.asset?.type ?? null,
          text: row.asset?.textAsset?.text ?? undefined,
          image_url: row.asset?.imageAsset?.fullSize?.url ?? undefined,
          youtube_video_id: row.asset?.youtubeVideoAsset?.youtubeVideoId ?? undefined,
        });
      }

      try {
        const signals = await searchGoogleAds(runtime.env, {
          customerId: account.customerId,
          loginCustomerId: account.loginCustomerId,
          accessToken,
          query: `
            SELECT asset_group_signal.search_theme.text, asset_group.id
            FROM asset_group_signal
            WHERE asset_group.id IN (${idList})
            LIMIT 1000`,
          pageSize: 1000,
        });

        for (const row of signals.results ?? []) {
          const group = byId.get(String(row.assetGroup?.id ?? ""));
          const text = row.assetGroupSignal?.searchTheme?.text;
          if (group && text) group.search_themes.push(text);
        }
      } catch {
        // Audience-only signals produce no search themes; not an error.
      }

      return { customer_id: account.customerId, count: assetGroups.length, asset_groups: assetGroups };
    },
  },

  {
    name: "update_google_ads_pmax_asset_group",
    title: "Update PMax asset group",
    description:
      "Adds or removes assets and search themes in an existing Performance Max asset group, and can rename it or change its status. Removing an asset that Google counts as required will be rejected by the API.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        asset_group_id: { type: "string", description: "Numeric asset group id." },
        name: { type: "string", description: "New asset group name." },
        status: { type: "string", enum: ["ENABLED", "PAUSED"], description: "New asset group status." },
        add_headlines: { type: "array", items: { type: "string" }, description: "Headlines to add, max 30 chars each." },
        add_long_headlines: { type: "array", items: { type: "string" }, description: "Long headlines to add, max 90 chars." },
        add_descriptions: { type: "array", items: { type: "string" }, description: "Descriptions to add, max 90 chars." },
        add_image_asset_ids: {
          type: "array",
          items: { type: "string" },
          description: "Existing image asset ids to link.",
        },
        add_image_field_type: {
          type: "string",
          enum: ["MARKETING_IMAGE", "SQUARE_MARKETING_IMAGE", "PORTRAIT_MARKETING_IMAGE", "LOGO", "LANDSCAPE_LOGO"],
          description: "Field type for add_image_asset_ids. Defaults to MARKETING_IMAGE.",
        },
        add_search_themes: { type: "array", items: { type: "string" }, description: "Search themes to add." },
        remove_asset_group_asset_resource_names: {
          type: "array",
          items: { type: "string" },
          description: "Full assetGroupAssets resource names to unlink, from get_google_ads_pmax_asset_groups.",
        },
      },
      required: ["customer_id", "asset_group_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const assetGroupId = numericId(args.asset_group_id, "asset_group_id");
      const assetGroupResource = `customers/${account.customerId}/assetGroups/${assetGroupId}`;
      const accessToken = await runtime.accessToken();

      const newName = str(args, "name", false);
      const newStatus = str(args, "status", false).toUpperCase();
      const addHeadlines = strArray(args, "add_headlines", false);
      const addLongHeadlines = strArray(args, "add_long_headlines", false);
      const addDescriptions = strArray(args, "add_descriptions", false);
      const addImages = strArray(args, "add_image_asset_ids", false).map((id) => numericId(id, "add_image_asset_ids"));
      const addThemes = strArray(args, "add_search_themes", false);
      const removeLinks = strArray(args, "remove_asset_group_asset_resource_names", false);

      if (
        !newName &&
        !newStatus &&
        !addHeadlines.length &&
        !addLongHeadlines.length &&
        !addDescriptions.length &&
        !addImages.length &&
        !addThemes.length &&
        !removeLinks.length
      ) {
        throw validationError("Provide at least one change.");
      }

      const oversized = [
        ...addHeadlines.filter((h) => h.length > PMAX_LIMITS.headlineChars),
        ...addLongHeadlines.filter((h) => h.length > PMAX_LIMITS.longHeadlineChars),
        ...addDescriptions.filter((d) => d.length > PMAX_LIMITS.descriptionChars),
      ];
      if (oversized.length) {
        throw validationError(`These texts exceed their character limit: ${oversized.join(" | ")}`);
      }

      for (const link of removeLinks) {
        if (!link.startsWith(`customers/${account.customerId}/assetGroupAssets/`)) {
          throw validationError(`"${link}" is not an assetGroupAssets resource name for this account.`);
        }
      }

      const temp = tempResourceNamer(account.customerId);
      const operations: Record<string, unknown>[] = [];

      if (newName || newStatus) {
        const update: Record<string, unknown> = { resourceName: assetGroupResource };
        const mask: string[] = [];
        if (newName) {
          update.name = newName;
          mask.push("name");
        }
        if (newStatus) {
          if (!["ENABLED", "PAUSED"].includes(newStatus)) throw validationError("status must be ENABLED or PAUSED.");
          update.status = newStatus;
          mask.push("status");
        }
        operations.push({ assetGroupOperation: { update, updateMask: mask.join(",") } });
      }

      const addText = (texts: string[], fieldType: string) => {
        for (const text of texts) {
          const assetResource = temp("assets");
          operations.push({ assetOperation: { create: { resourceName: assetResource, textAsset: { text } } } });
          operations.push({
            assetGroupAssetOperation: {
              create: { assetGroup: assetGroupResource, asset: assetResource, fieldType },
            },
          });
        }
      };

      addText(addHeadlines, "HEADLINE");
      addText(addLongHeadlines, "LONG_HEADLINE");
      addText(addDescriptions, "DESCRIPTION");

      const imageFieldType = str(args, "add_image_field_type", false).toUpperCase() || "MARKETING_IMAGE";
      for (const id of addImages) {
        operations.push({
          assetGroupAssetOperation: {
            create: {
              assetGroup: assetGroupResource,
              asset: `customers/${account.customerId}/assets/${id}`,
              fieldType: imageFieldType,
            },
          },
        });
      }

      for (const theme of addThemes) {
        operations.push({
          assetGroupSignalOperation: { create: { assetGroup: assetGroupResource, searchTheme: { text: theme } } },
        });
      }

      for (const link of removeLinks) {
        operations.push({ assetGroupAssetOperation: { remove: link } });
      }

      const result = await mutateOperations(runtime.env, account, accessToken, operations);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        asset_group_id: assetGroupId,
        renamed: Boolean(newName),
        status: newStatus || undefined,
        added: {
          headlines: addHeadlines.length,
          long_headlines: addLongHeadlines.length,
          descriptions: addDescriptions.length,
          images: addImages.length,
          search_themes: addThemes.length,
        },
        removed_links: removeLinks.length,
        resources_touched: result.resourceNames.length,
      };
    },
  },

  {
    name: "create_google_ads_shopping_listing_group_tree",
    title: "Create shopping listing group tree",
    description:
      "Builds the product listing group tree for a Standard Shopping ad group: a root subdivision, one unit per value you list, and a catch-all 'everything else' unit. Each unit can carry its own CPC bid. The ad group must not already have a tree.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        ad_group_id: { type: "string", description: "Shopping ad group that will own the tree." },
        dimension: {
          type: "string",
          enum: [...LISTING_DIMENSIONS],
          description: "How to subdivide the products. Defaults to PRODUCT_BRAND.",
        },
        values: {
          type: "array",
          items: { type: "string" },
          description:
            "Values to split out, e.g. brand names or product types. For PRODUCT_CONDITION use NEW, USED or REFURBISHED.",
        },
        cpc_bid_micros: { type: "integer", description: "CPC bid in micros applied to each listed value." },
        other_cpc_bid_micros: {
          type: "integer",
          description: "CPC bid for the catch-all 'everything else' unit. Omit to exclude it from serving.",
        },
      },
      required: ["customer_id", "ad_group_id", "values"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const adGroupId = numericId(args.ad_group_id, "ad_group_id");
      const dimension = oneOf(
        str(args, "dimension", false) || "PRODUCT_BRAND",
        LISTING_DIMENSIONS,
        "dimension"
      ) as ListingDimension;
      const values = strArray(args, "values");
      const bid = num(args, "cpc_bid_micros", false);
      const otherBid = num(args, "other_cpc_bid_micros", false);

      if (dimension === "PRODUCT_CONDITION") {
        for (const value of values) {
          if (!["NEW", "USED", "REFURBISHED"].includes(value.toUpperCase())) {
            throw validationError(`PRODUCT_CONDITION values must be NEW, USED or REFURBISHED (got "${value}").`);
          }
        }
      }

      const adGroupResource = `customers/${account.customerId}/adGroups/${adGroupId}`;
      // Temporary criterion ids live inside the ad-group-scoped resource name.
      let tempId = -1;
      const criterionResource = () => `customers/${account.customerId}/adGroupCriteria/${adGroupId}~${tempId--}`;

      const rootResource = criterionResource();
      const operations: Record<string, unknown>[] = [
        {
          create: {
            resourceName: rootResource,
            adGroup: adGroupResource,
            status: "ENABLED",
            listingGroup: { type: "SUBDIVISION" },
          },
        },
      ];

      for (const value of values) {
        operations.push({
          create: {
            resourceName: criterionResource(),
            adGroup: adGroupResource,
            status: "ENABLED",
            ...(bid ? { cpcBidMicros: String(Math.trunc(bid)) } : {}),
            listingGroup: {
              type: "UNIT",
              parentAdGroupCriterion: rootResource,
              caseValue: listingCaseValue(dimension, value),
            },
          },
        });
      }

      // Google requires the "everything else" branch to close the subdivision.
      operations.push({
        create: {
          resourceName: criterionResource(),
          adGroup: adGroupResource,
          status: "ENABLED",
          ...(otherBid ? { cpcBidMicros: String(Math.trunc(otherBid)) } : { negative: true }),
          listingGroup: {
            type: "UNIT",
            parentAdGroupCriterion: rootResource,
            caseValue: listingCaseValue(dimension, null),
          },
        },
      });

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "adGroupCriteria", operations);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        ad_group_id: adGroupId,
        dimension,
        units_created: values.length,
        catch_all: otherBid
          ? { bid: money(Math.trunc(otherBid), account.currencyCode), serving: true }
          : { serving: false, note: "'Everything else' was excluded, so only the listed values can serve." },
        criteria_created: result.resourceNames.length,
        resource_names: result.resourceNames,
      };
    },
  },
];
