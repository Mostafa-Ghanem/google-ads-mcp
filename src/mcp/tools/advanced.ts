import { searchGoogleAds } from "../../google-ads/client";
import { validationError } from "../../google-ads/errors";
import { assertNoMetricsOnManager, sanitizeReadOnlyGaql } from "../../google-ads/gaql";
import { mutateOperations } from "../../google-ads/mutate";
import { DATE_RANGE_KEYWORDS, GAQL_DOCS, GAQL_RULES, searchDocs } from "../../google-ads/api-docs";
import { randomId } from "../../crypto/aes-gcm";
import {
  CONFIRMATION_PROPERTY,
  CUSTOMER_ID_PROPERTY,
  limitOf,
  num,
  str,
  type ToolDefinition,
} from "./shared";

/** Operation keys accepted by googleAds:mutate. */
const MUTATE_OPERATION_PATTERN = /^[a-z][a-zA-Z]*Operation$/;
const MAX_RAW_OPERATIONS = 50;

/** Summarise a raw operation list without dumping the whole payload. */
export function describeMutateOperations(operations: unknown[]): { kind: string; action: string; target: string }[] {
  return operations.map((operation) => {
    const entries = Object.entries((operation ?? {}) as Record<string, unknown>);
    const [key, value] = entries[0] ?? ["unknown", {}];
    const body = (value ?? {}) as Record<string, unknown>;
    const action = body.create ? "create" : body.update ? "update" : body.remove ? "remove" : "unknown";
    const target =
      action === "remove"
        ? String(body.remove)
        : String(((body[action] ?? {}) as Record<string, unknown>).resourceName ?? "(new resource)");

    return { kind: key.replace(/Operation$/, ""), action, target };
  });
}

export function validateRawMutateOperations(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.length) {
    throw validationError("operations must be a non-empty array of googleAds:mutate operations.");
  }
  if (value.length > MAX_RAW_OPERATIONS) {
    throw validationError(`At most ${MAX_RAW_OPERATIONS} operations are allowed in one raw mutate.`);
  }

  for (const [index, operation] of value.entries()) {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
      throw validationError(`operations[${index}] must be an object.`);
    }
    const keys = Object.keys(operation as Record<string, unknown>);
    if (keys.length !== 1) {
      throw validationError(`operations[${index}] must contain exactly one <resource>Operation key.`);
    }
    if (!MUTATE_OPERATION_PATTERN.test(keys[0])) {
      throw validationError(
        `operations[${index}] key "${keys[0]}" is not a valid mutate operation, e.g. "campaignOperation".`
      );
    }
    const body = (operation as Record<string, any>)[keys[0]];
    if (!body || typeof body !== "object") {
      throw validationError(`operations[${index}].${keys[0]} must be an object.`);
    }
    if (!("create" in body) && !("update" in body) && !("remove" in body)) {
      throw validationError(`operations[${index}].${keys[0]} needs a create, update or remove member.`);
    }
    if ("update" in body && !body.updateMask) {
      throw validationError(`operations[${index}].${keys[0]} is an update and therefore needs an updateMask.`);
    }
  }

  return value as Record<string, unknown>[];
}

export const advancedTools: ToolDefinition[] = [
  {
    name: "execute_google_ads_gaql_query",
    title: "Run a GAQL query (read-only)",
    description:
      "Runs an arbitrary read-only Google Ads Query Language SELECT statement and returns the raw rows. Write statements are rejected, results are always bounded by a LIMIT, and metrics cannot be queried on a manager account.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        query: {
          type: "string",
          description:
            "A GAQL SELECT statement, e.g. \"SELECT campaign.id, campaign.name FROM campaign WHERE campaign.status = 'ENABLED'\". When you reference a resource in SELECT or WHERE, also select its id field.",
        },
        limit: {
          type: "integer",
          description: "Row cap applied when the query has no LIMIT of its own (default 500, max 10000).",
        },
      },
      required: ["customer_id", "query"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id, { allowManager: true });
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const query = sanitizeReadOnlyGaql(str(args, "query"), {
        defaultLimit: limitOf(args, 500, 10_000),
        maxLimit: 10_000,
      });

      // A manager account can answer structural queries but never metrics.
      assertNoMetricsOnManager(query, account.canQueryMetrics);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query,
        pageSize: limitOf(args, 500, 10_000),
      });

      return {
        customer_id: account.customerId,
        executed_query: query,
        field_mask: response.fieldMask ?? null,
        count: response.results?.length ?? 0,
        has_more: Boolean(response.nextPageToken),
        results: response.results ?? [],
      };
    },
  },

  {
    name: "execute_google_ads_mutate",
    title: "Run a raw mutate (high risk)",
    description:
      "Executes an arbitrary googleAds:mutate request — any create, update or remove the API supports, applied atomically. This bypasses every purpose-built guard, so it always requires an explicit confirmation, is capped at 50 operations, and is rate limited to 2 calls per minute. Prefer a dedicated tool whenever one exists. Use validate_only first to dry-run.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        operations: {
          type: "array",
          description:
            "googleAds:mutate operations, e.g. [{\"campaignOperation\":{\"update\":{\"resourceName\":\"customers/1/campaigns/2\",\"status\":\"PAUSED\"},\"updateMask\":\"status\"}}]. Temporary resource names may use negative ids to cross-reference new resources.",
          items: { type: "object" },
        },
        validate_only: {
          type: "boolean",
          description: "Send the request to Google for validation without applying it. Strongly recommended first.",
        },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["customer_id", "operations"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id, { allowManager: true });
      const operations = validateRawMutateOperations(args.operations);
      const described = describeMutateOperations(operations);
      const dryRun = args.validate_only === true;

      const writes = described.filter((op) => op.action !== "unknown");
      const removals = described.filter((op) => op.action === "remove");

      return {
        customerId: account.customerId,
        summary: dryRun
          ? `Validate (without applying) ${operations.length} raw mutate operation(s) on ${account.descriptiveName ?? account.customerId}.`
          : `Apply ${operations.length} raw mutate operation(s) directly to ${account.descriptiveName ?? account.customerId}` +
            `${removals.length ? `, including ${removals.length} irreversible removal(s)` : ""}. This bypasses the guardrails of the dedicated tools.`,
        preview: {
          account_name: account.descriptiveName,
          customer_id: account.customerId,
          validate_only: dryRun,
          operation_count: operations.length,
          removals: removals.length,
          operations: writes,
          reversible: dryRun || removals.length === 0,
        },
      };
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id, { allowManager: true });
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const operations = validateRawMutateOperations(args.operations);
      const validateOnly = args.validate_only === true;

      const result = await mutateOperations(
        runtime.env,
        account,
        await runtime.accessToken(),
        operations,
        { validateOnly }
      );
      runtime.recordResources(result.resourceNames);

      return {
        customer_id: account.customerId,
        validate_only: validateOnly,
        operation_count: operations.length,
        operations: describeMutateOperations(operations),
        resource_names: result.resourceNames,
        applied: !validateOnly,
        note: validateOnly
          ? "Validation only — Google accepted the request shape but nothing was changed."
          : "The operations were applied atomically.",
      };
    },
  },

  {
    name: "query_google_ads_api_docs",
    title: "Look up GAQL resources and fields",
    description:
      "Answers 'which resource and fields do I need?' from a curated GAQL reference: the resource to query FROM, the fields worth selecting, valid segments, whether metrics are supported, and a working example query. Use it before writing a query with execute_google_ads_gaql_query.",
    risk: "LOW",
    // Pure reference lookup: no Google call, so it works before connecting.
    requiresGoogleAccount: false,
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description:
            "What you are trying to report on, e.g. 'search terms with no conversions', 'who changed the budget', 'audience sizes'.",
        },
        resource: {
          type: "string",
          description: "Look a specific GAQL resource up by name, e.g. 'search_term_view'.",
        },
        limit: { type: "integer", description: "Maximum entries to return (1-10, default 5)." },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const resource = str(args, "resource", false);
      const question = str(args, "question", false);
      const max = Math.min(Math.max(Math.trunc(num(args, "limit", false) ?? 5), 1), 10);

      if (!resource && !question) {
        return {
          rules: GAQL_RULES,
          date_ranges: DATE_RANGE_KEYWORDS,
          available_resources: GAQL_DOCS.map((doc) => ({ resource: doc.resource, summary: doc.summary })),
          hint: "Pass a question or a resource name for field-level detail.",
        };
      }

      const matches = resource
        ? GAQL_DOCS.filter((doc) => doc.resource === resource.toLowerCase().trim())
        : searchDocs(question, max);

      if (!matches.length) {
        return {
          query: resource || question,
          matches: [],
          available_resources: GAQL_DOCS.map((doc) => doc.resource),
          hint: `No curated entry matched. This reference covers the most common resources; anything else can still be queried directly with execute_google_ads_gaql_query.`,
        };
      }

      return {
        query: resource || question,
        rules: GAQL_RULES,
        date_ranges: DATE_RANGE_KEYWORDS,
        count: matches.length,
        matches: matches.map((doc) => ({
          resource: doc.resource,
          summary: doc.summary,
          key_fields: doc.keyFields,
          segments: doc.segments,
          supports_metrics: doc.supportsMetrics,
          example_query: doc.example,
          notes: doc.notes ?? null,
        })),
      };
    },
  },

  {
    name: "submit_feedback",
    title: "Send feedback to the operator",
    description:
      "Records a bug report, missing-feature request or general feedback about this connector for its operator. Stored against your user id; no Google Ads data is sent anywhere.",
    risk: "LOW",
    requiresGoogleAccount: false,
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["BUG", "FEATURE_REQUEST", "QUESTION", "OTHER"],
          description: "What kind of feedback this is.",
        },
        message: { type: "string", description: "The feedback itself, up to 4000 characters." },
        tool_name: { type: "string", description: "Optional tool the feedback relates to." },
      },
      required: ["category", "message"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const category = str(args, "category").toUpperCase();
      if (!["BUG", "FEATURE_REQUEST", "QUESTION", "OTHER"].includes(category)) {
        throw validationError("category must be BUG, FEATURE_REQUEST, QUESTION or OTHER.");
      }

      const message = str(args, "message");
      if (message.length > 4000) throw validationError("message must be at most 4000 characters.");

      const id = randomId();
      await runtime.env.DB.prepare(
        `INSERT INTO feedback (id, app_user_id, category, tool_name, message, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
      )
        .bind(id, runtime.appUserId, category, str(args, "tool_name", false) || null, message, new Date().toISOString())
        .run();

      return {
        submitted: true,
        feedback_id: id,
        category,
        note: `Thanks — this was recorded for ${runtime.env.APP_OWNER}. For anything urgent, email ${runtime.env.SUPPORT_EMAIL}.`,
      };
    },
  },
];
