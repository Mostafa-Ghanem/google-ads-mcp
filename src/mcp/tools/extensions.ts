import { searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { numericId } from "../../google-ads/gaql";
import { mutate } from "../../google-ads/mutate";
import type { AccountContext } from "../../google-ads/account-resolver";
import {
  CONFIRMATION_PROPERTY,
  CUSTOMER_ID_PROPERTY,
  limitOf,
  oneOf,
  str,
  strArray,
  type ToolDefinition,
  type ToolRuntime,
} from "./shared";

/** Asset field types that can be linked to a campaign as an "extension". */
export const EXTENSION_FIELD_TYPES = ["SITELINK", "CALLOUT", "STRUCTURED_SNIPPET", "CALL", "PROMOTION", "PRICE"] as const;

/** Headers Google accepts for a structured snippet, per its published list. */
export const SNIPPET_HEADERS = [
  "Amenities",
  "Brands",
  "Courses",
  "Degree programs",
  "Destinations",
  "Featured hotels",
  "Insurance coverage",
  "Models",
  "Neighborhoods",
  "Service catalog",
  "Shows",
  "Styles",
  "Types",
] as const;

export const EXTENSION_TEXT_LIMITS = {
  sitelinkLinkText: 25,
  sitelinkDescription: 35,
  calloutText: 25,
  snippetValue: 25,
};

function assertLength(value: string, max: number, field: string): string {
  if (!value) throw validationError(`${field} is required.`);
  if (value.length > max) {
    throw validationError(`${field} must be at most ${max} characters (got ${value.length}).`);
  }
  return value;
}

/**
 * Create the asset, then optionally link it to a campaign.
 * Google models every modern extension as an asset plus a CampaignAsset link.
 */
async function createAndLinkAsset(
  runtime: ToolRuntime,
  account: AccountContext,
  args: Record<string, unknown>,
  assetPayload: Record<string, unknown>,
  fieldType: (typeof EXTENSION_FIELD_TYPES)[number]
) {
  const accessToken = await runtime.accessToken();

  const assetResult = await mutate(runtime.env, account, accessToken, "assets", [{ create: assetPayload }]);
  const assetResourceName = assetResult.resourceNames[0];
  if (!assetResourceName) throw validationError("Google did not return an asset resource name.");

  const campaignId = str(args, "campaign_id", false);
  let linkResourceName: string | null = null;

  if (campaignId) {
    const linkResult = await mutate(runtime.env, account, accessToken, "campaignAssets", [
      {
        create: {
          campaign: `customers/${account.customerId}/campaigns/${numericId(campaignId, "campaign_id")}`,
          asset: assetResourceName,
          fieldType,
        },
      },
    ]);
    linkResourceName = linkResult.resourceNames[0] ?? null;
  }

  runtime.recordResources([assetResourceName, ...(linkResourceName ? [linkResourceName] : [])]);

  return {
    customer_id: account.customerId,
    field_type: fieldType,
    asset: {
      id: assetResourceName.split("/").pop() ?? "",
      resource_name: assetResourceName,
    },
    linked_to_campaign: campaignId ? numericId(campaignId, "campaign_id") : null,
    campaign_asset_resource_name: linkResourceName,
    note: campaignId
      ? "The extension is linked and will show once the campaign serves."
      : "The asset exists in the account but is not linked to any campaign yet. Pass campaign_id to link it.",
  };
}

const CAMPAIGN_LINK_PROPERTY = {
  type: "string",
  description: "Campaign id to link the new extension to. Omit to only create the asset in the account library.",
};

export const extensionTools: ToolDefinition[] = [
  {
    name: "create_google_ads_sitelink",
    title: "Create sitelink extension",
    description:
      "Creates a sitelink asset (link text max 25 chars, two optional description lines max 35 chars each) and optionally links it to a campaign.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        link_text: { type: "string", description: "Clickable sitelink text, max 25 characters." },
        final_url: { type: "string", description: "Destination URL, must be http(s)." },
        description1: { type: "string", description: "First description line, max 35 characters." },
        description2: { type: "string", description: "Second description line, max 35 characters." },
        campaign_id: CAMPAIGN_LINK_PROPERTY,
      },
      required: ["customer_id", "link_text", "final_url"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const linkText = assertLength(str(args, "link_text"), EXTENSION_TEXT_LIMITS.sitelinkLinkText, "link_text");
      const finalUrl = str(args, "final_url");
      if (!/^https?:\/\//i.test(finalUrl)) throw validationError("final_url must start with http:// or https://.");

      const description1 = str(args, "description1", false);
      const description2 = str(args, "description2", false);
      if (description1) assertLength(description1, EXTENSION_TEXT_LIMITS.sitelinkDescription, "description1");
      if (description2) {
        if (!description1) throw validationError("description2 requires description1.");
        assertLength(description2, EXTENSION_TEXT_LIMITS.sitelinkDescription, "description2");
      }

      return createAndLinkAsset(
        runtime,
        account,
        args,
        {
          name: `Sitelink: ${linkText}`,
          finalUrls: [finalUrl],
          sitelinkAsset: {
            linkText,
            ...(description1 ? { description1 } : {}),
            ...(description2 ? { description2 } : {}),
          },
        },
        "SITELINK"
      );
    },
  },

  {
    name: "create_google_ads_callout",
    title: "Create callout extension",
    description:
      "Creates a callout asset — a short highlight such as 'Free shipping', max 25 characters — and optionally links it to a campaign.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        callout_text: { type: "string", description: "Callout text, max 25 characters." },
        campaign_id: CAMPAIGN_LINK_PROPERTY,
      },
      required: ["customer_id", "callout_text"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const calloutText = assertLength(str(args, "callout_text"), EXTENSION_TEXT_LIMITS.calloutText, "callout_text");

      return createAndLinkAsset(
        runtime,
        account,
        args,
        { name: `Callout: ${calloutText}`, calloutAsset: { calloutText } },
        "CALLOUT"
      );
    },
  },

  {
    name: "create_google_ads_structured_snippet",
    title: "Create structured snippet extension",
    description:
      "Creates a structured snippet asset — a header from Google's fixed list plus 3-10 values, each max 25 characters — and optionally links it to a campaign.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        header: {
          type: "string",
          enum: [...SNIPPET_HEADERS],
          description: "Snippet header. Google only accepts values from this list.",
        },
        values: {
          type: "array",
          items: { type: "string" },
          description: "3-10 values, each at most 25 characters.",
        },
        campaign_id: CAMPAIGN_LINK_PROPERTY,
      },
      required: ["customer_id", "header", "values"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const header = str(args, "header");
      if (!(SNIPPET_HEADERS as readonly string[]).includes(header)) {
        throw validationError(`header must be one of: ${SNIPPET_HEADERS.join(", ")}`);
      }

      const values = strArray(args, "values");
      if (values.length < 3 || values.length > 10) {
        throw validationError(`values must contain between 3 and 10 entries (got ${values.length}).`);
      }
      for (const value of values) assertLength(value, EXTENSION_TEXT_LIMITS.snippetValue, `value "${value}"`);

      return createAndLinkAsset(
        runtime,
        account,
        args,
        { name: `Snippet: ${header}`, structuredSnippetAsset: { header, values } },
        "STRUCTURED_SNIPPET"
      );
    },
  },

  {
    name: "get_google_ads_extensions",
    title: "List campaign extensions",
    description:
      "Lists the extensions (assets) linked to campaigns — sitelinks, callouts, structured snippets, call extensions and more — with their status and the text they display.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Restrict to one campaign." },
        field_type: {
          type: "string",
          enum: [...EXTENSION_FIELD_TYPES],
          description: "Restrict to one extension type.",
        },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const conditions = ["campaign_asset.status != 'REMOVED'"];
      const campaignId = str(args, "campaign_id", false);
      if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);
      const fieldType = str(args, "field_type", false);
      if (fieldType) {
        conditions.push(`campaign_asset.field_type = '${oneOf(fieldType, EXTENSION_FIELD_TYPES, "field_type")}'`);
      }

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT campaign_asset.resource_name, campaign_asset.field_type, campaign_asset.status,
                 asset.id, asset.name, asset.type, asset.final_urls,
                 asset.sitelink_asset.link_text, asset.sitelink_asset.description1,
                 asset.sitelink_asset.description2, asset.callout_asset.callout_text,
                 asset.structured_snippet_asset.header, asset.structured_snippet_asset.values,
                 asset.call_asset.phone_number, campaign.id, campaign.name
          FROM campaign_asset
          WHERE ${conditions.join(" AND ")}
          ORDER BY campaign.id
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const extensions = (response.results ?? []).map((row) => {
        const asset = row.asset ?? {};
        return {
          campaign_asset_resource_name: row.campaignAsset?.resourceName ?? null,
          field_type: row.campaignAsset?.fieldType ?? null,
          status: row.campaignAsset?.status ?? null,
          asset_id: String(asset.id ?? ""),
          asset_name: asset.name ?? null,
          final_urls: asset.finalUrls ?? [],
          sitelink: asset.sitelinkAsset
            ? {
                link_text: asset.sitelinkAsset.linkText,
                description1: asset.sitelinkAsset.description1 ?? null,
                description2: asset.sitelinkAsset.description2 ?? null,
              }
            : undefined,
          callout_text: asset.calloutAsset?.calloutText ?? undefined,
          structured_snippet: asset.structuredSnippetAsset
            ? { header: asset.structuredSnippetAsset.header, values: asset.structuredSnippetAsset.values ?? [] }
            : undefined,
          phone_number: asset.callAsset?.phoneNumber ?? undefined,
          campaign_id: String(row.campaign?.id ?? ""),
          campaign_name: row.campaign?.name ?? null,
        };
      });

      return { customer_id: account.customerId, count: extensions.length, extensions };
    },
  },

  {
    name: "update_google_ads_extension_status",
    title: "Pause or resume an extension",
    description:
      "Enables or pauses a campaign-asset link, without deleting it. Use this to stop an extension showing while keeping it available for later.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_asset_resource_name: {
          type: "string",
          description: "Full resource name from get_google_ads_extensions, e.g. customers/123/campaignAssets/456~789~SITELINK.",
        },
        status: { type: "string", enum: ["ENABLED", "PAUSED"], description: "New link status." },
      },
      required: ["customer_id", "campaign_asset_resource_name", "status"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const resourceName = str(args, "campaign_asset_resource_name");
      if (!resourceName.startsWith(`customers/${account.customerId}/campaignAssets/`)) {
        throw validationError("campaign_asset_resource_name does not belong to this customer account.");
      }

      const status = oneOf(str(args, "status"), ["ENABLED", "PAUSED"] as const, "status");

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "campaignAssets", [
        { update: { resourceName, status }, updateMask: "status" },
      ]);
      runtime.recordResources(result.resourceNames);

      return { customer_id: account.customerId, campaign_asset_resource_name: resourceName, status };
    },
  },

  {
    name: "remove_google_ads_extension",
    title: "Remove an extension from a campaign",
    description:
      "Unlinks an extension from a campaign by removing the campaign-asset link. The underlying asset stays in the account library. High risk and irreversible — the link must be re-created to restore it.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_asset_resource_name: {
          type: "string",
          description: "Full resource name from get_google_ads_extensions.",
        },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "campaign_asset_resource_name"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      const resourceName = str(args, "campaign_asset_resource_name");
      const [, , , link] = resourceName.split("/");
      const [campaignId, assetId, fieldType] = (link ?? "").split("~");

      return {
        customerId: account.customerId,
        summary:
          `Unlink the ${fieldType ?? "extension"} asset ${assetId ?? ""} from campaign ${campaignId ?? ""} ` +
          `on ${account.descriptiveName ?? account.customerId}? The link cannot be restored, only re-created.`,
        preview: {
          account_name: account.descriptiveName,
          customer_id: account.customerId,
          campaign_id: campaignId ?? null,
          asset_id: assetId ?? null,
          field_type: fieldType ?? null,
          asset_kept_in_library: true,
          reversible: false,
        },
      };
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const resourceName = str(args, "campaign_asset_resource_name");
      if (!resourceName.startsWith(`customers/${account.customerId}/campaignAssets/`)) {
        throw validationError("campaign_asset_resource_name does not belong to this customer account.");
      }

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "campaignAssets", [
        { remove: resourceName },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        removed_link: resourceName,
        asset_kept_in_library: true,
      };
    },
  },
];
