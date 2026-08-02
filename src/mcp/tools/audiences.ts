import { searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { numericId } from "../../google-ads/gaql";
import { mutate } from "../../google-ads/mutate";
import { CUSTOMER_ID_PROPERTY, limitOf, num, oneOf, str, strArray, type ToolDefinition } from "./shared";

export const CUSTOM_AUDIENCE_TYPES = ["AUTO", "INTEREST", "PURCHASE_INTENT", "SEARCH"] as const;
export const AUDIENCE_KINDS = ["USER_LIST", "CUSTOM_AUDIENCE", "AUDIENCE"] as const;

/** Members of a custom audience: keywords, URLs, apps or verticals. */
export function buildCustomAudienceMembers(args: Record<string, unknown>): Record<string, unknown>[] {
  const members: Record<string, unknown>[] = [];

  for (const keyword of strArray(args, "keywords", false)) {
    members.push({ memberType: "KEYWORD", keyword });
  }
  for (const url of strArray(args, "urls", false)) {
    if (!/^https?:\/\//i.test(url)) throw validationError(`urls entries must start with http(s): "${url}".`);
    members.push({ memberType: "URL", url });
  }
  for (const app of strArray(args, "app_ids", false)) {
    members.push({ memberType: "APP", app });
  }

  if (!members.length) {
    throw validationError("A custom audience needs at least one signal: keywords, urls or app_ids.");
  }
  return members;
}

export const audienceTools: ToolDefinition[] = [
  {
    name: "get_google_ads_audiences",
    title: "List audiences",
    description:
      "Lists the audience segments available for targeting in the account: remarketing user lists, custom audiences, and combined audience assets, with their sizes where Google reports them.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        kind: {
          type: "string",
          enum: [...AUDIENCE_KINDS],
          description: "Restrict to one kind. Omit to return all three.",
        },
        limit: { type: "integer", description: "Maximum rows per kind (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const accessToken = await runtime.accessToken();
      const limit = limitOf(args, 200);
      const kind = str(args, "kind", false).toUpperCase();
      const wanted = (k: string) => !kind || kind === k;

      const audiences: Record<string, unknown>[] = [];

      if (wanted("USER_LIST")) {
        const response = await searchGoogleAds(runtime.env, {
          customerId: account.customerId,
          loginCustomerId: account.loginCustomerId,
          accessToken,
          query: `
            SELECT user_list.id, user_list.name, user_list.description, user_list.type,
                   user_list.membership_status, user_list.size_for_search, user_list.size_for_display,
                   user_list.eligible_for_search, user_list.eligible_for_display
            FROM user_list
            WHERE user_list.membership_status != 'CLOSED'
            LIMIT ${limit}`,
          pageSize: limit,
        });

        for (const row of response.results ?? []) {
          audiences.push({
            kind: "USER_LIST",
            id: String(row.userList?.id ?? ""),
            resource_name: `customers/${account.customerId}/userLists/${row.userList?.id ?? ""}`,
            name: row.userList?.name ?? null,
            description: row.userList?.description ?? null,
            type: row.userList?.type ?? null,
            size_for_search: Number(row.userList?.sizeForSearch ?? 0),
            size_for_display: Number(row.userList?.sizeForDisplay ?? 0),
            eligible_for_search: row.userList?.eligibleForSearch ?? null,
            eligible_for_display: row.userList?.eligibleForDisplay ?? null,
          });
        }
      }

      if (wanted("CUSTOM_AUDIENCE")) {
        try {
          const response = await searchGoogleAds(runtime.env, {
            customerId: account.customerId,
            loginCustomerId: account.loginCustomerId,
            accessToken,
            query: `
              SELECT custom_audience.id, custom_audience.name, custom_audience.description,
                     custom_audience.type, custom_audience.status
              FROM custom_audience
              WHERE custom_audience.status != 'REMOVED'
              LIMIT ${limit}`,
            pageSize: limit,
          });

          for (const row of response.results ?? []) {
            audiences.push({
              kind: "CUSTOM_AUDIENCE",
              id: String(row.customAudience?.id ?? ""),
              resource_name: `customers/${account.customerId}/customAudiences/${row.customAudience?.id ?? ""}`,
              name: row.customAudience?.name ?? null,
              description: row.customAudience?.description ?? null,
              type: row.customAudience?.type ?? null,
              status: row.customAudience?.status ?? null,
            });
          }
        } catch {
          // Accounts without custom audiences simply return nothing useful here.
        }
      }

      if (wanted("AUDIENCE")) {
        try {
          const response = await searchGoogleAds(runtime.env, {
            customerId: account.customerId,
            loginCustomerId: account.loginCustomerId,
            accessToken,
            query: `
              SELECT audience.id, audience.name, audience.description, audience.status
              FROM audience
              WHERE audience.status != 'REMOVED'
              LIMIT ${limit}`,
            pageSize: limit,
          });

          for (const row of response.results ?? []) {
            audiences.push({
              kind: "AUDIENCE",
              id: String(row.audience?.id ?? ""),
              resource_name: `customers/${account.customerId}/audiences/${row.audience?.id ?? ""}`,
              name: row.audience?.name ?? null,
              description: row.audience?.description ?? null,
              status: row.audience?.status ?? null,
            });
          }
        } catch {
          // Same: an empty audience library is a normal state.
        }
      }

      return {
        customer_id: account.customerId,
        count: audiences.length,
        by_kind: {
          user_lists: audiences.filter((a) => a.kind === "USER_LIST").length,
          custom_audiences: audiences.filter((a) => a.kind === "CUSTOM_AUDIENCE").length,
          audiences: audiences.filter((a) => a.kind === "AUDIENCE").length,
        },
        audiences,
      };
    },
  },

  {
    name: "create_google_ads_custom_audience",
    title: "Create custom audience",
    description:
      "Creates a custom audience (custom segment) from keyword, URL and app signals — the people who searched for these terms or browsed these kinds of sites. Nothing is targeted until you attach it with add_google_ads_audience_to_campaign.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        name: { type: "string", description: "Audience name, unique within the account." },
        description: { type: "string", description: "Optional description." },
        type: {
          type: "string",
          enum: [...CUSTOM_AUDIENCE_TYPES],
          description: "Segment type. AUTO lets Google choose; SEARCH targets people who searched the keywords.",
        },
        keywords: { type: "array", items: { type: "string" }, description: "Keyword signals." },
        urls: { type: "array", items: { type: "string" }, description: "URL signals, must be http(s)." },
        app_ids: { type: "array", items: { type: "string" }, description: "App id signals." },
      },
      required: ["customer_id", "name"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const name = str(args, "name");
      const type = oneOf(str(args, "type", false) || "AUTO", CUSTOM_AUDIENCE_TYPES, "type");
      const members = buildCustomAudienceMembers(args);

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "customAudiences", [
        {
          create: {
            name,
            type,
            status: "ENABLED",
            ...(str(args, "description", false) ? { description: str(args, "description", false) } : {}),
            members,
          },
        },
      ]);
      runtime.recordResources(result.resourceNames);

      const resourceName = result.resourceNames[0] ?? "";

      return {
        customer_id: account.customerId,
        custom_audience: {
          id: resourceName.split("/").pop() ?? "",
          resource_name: resourceName,
          name,
          type,
          signal_count: members.length,
        },
        next_step: "Attach it to a campaign with add_google_ads_audience_to_campaign.",
      };
    },
  },

  {
    name: "add_google_ads_audience_to_campaign",
    title: "Add audience to campaign",
    description:
      "Attaches a user list, custom audience or audience asset to a campaign for targeting or observation, with an optional bid modifier. Can also add it as an exclusion.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        campaign_id: { type: "string", description: "Numeric campaign id." },
        audience_kind: {
          type: "string",
          enum: [...AUDIENCE_KINDS],
          description: "Which kind of audience the id refers to, as reported by get_google_ads_audiences.",
        },
        audience_id: { type: "string", description: "Numeric id of the user list, custom audience or audience." },
        bid_modifier: {
          type: "number",
          description: "Optional bid multiplier, e.g. 1.2 for +20%. Ignored by fully automated bidding.",
        },
        negative: { type: "boolean", description: "Add as an exclusion instead of a target. Defaults to false." },
      },
      required: ["customer_id", "campaign_id", "audience_kind", "audience_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const campaignId = numericId(args.campaign_id, "campaign_id");
      const audienceId = numericId(args.audience_id, "audience_id");
      const kind = oneOf(str(args, "audience_kind"), AUDIENCE_KINDS, "audience_kind");
      const negative = args.negative === true;
      const bidModifier = num(args, "bid_modifier", false);

      if (negative && bidModifier !== undefined) {
        throw validationError("bid_modifier cannot be combined with negative targeting.");
      }

      const criterion: Record<string, unknown> = {
        campaign: `customers/${account.customerId}/campaigns/${campaignId}`,
        ...(negative ? { negative: true } : {}),
        ...(bidModifier !== undefined ? { bidModifier } : {}),
      };

      if (kind === "USER_LIST") {
        criterion.userList = { userList: `customers/${account.customerId}/userLists/${audienceId}` };
      } else if (kind === "CUSTOM_AUDIENCE") {
        criterion.customAudience = {
          customAudience: `customers/${account.customerId}/customAudiences/${audienceId}`,
        };
      } else {
        criterion.audience = { audience: `customers/${account.customerId}/audiences/${audienceId}` };
      }

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "campaignCriteria", [
        { create: criterion },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        campaign_id: campaignId,
        audience_kind: kind,
        audience_id: audienceId,
        negative,
        bid_modifier: bidModifier ?? null,
        criterion_resource_name: result.resourceNames[0] ?? null,
      };
    },
  },
];
