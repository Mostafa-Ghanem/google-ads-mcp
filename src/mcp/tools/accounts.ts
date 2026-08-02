import { normalizeCustomerId, searchGoogleAds } from "../../google-ads/client";
import { AppError, validationError } from "../../google-ads/errors";
import { mutate } from "../../google-ads/mutate";
import { listAccounts } from "../../db/repositories";
import { bool, CONFIRMATION_PROPERTY, CUSTOMER_ID_PROPERTY, oneOf, str, type ToolDefinition } from "./shared";

const ACCOUNT_QUERY = `
  SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone,
         customer.status, customer.manager, customer.test_account, customer.auto_tagging_enabled,
         customer.tracking_url_template, customer.optimization_score
  FROM customer
  LIMIT 1`;

export const accountTools: ToolDefinition[] = [
  {
    name: "list_google_ads_customers",
    title: "List Google Ads accounts",
    description:
      "Lists every Google Ads account the connected Google user can reach, already resolved into usable client accounts and manager (MCC) accounts. Use the returned customer_id with the other tools. Manager accounts are marked and cannot be used for metrics.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description: "Re-run account discovery against Google before returning. Defaults to false.",
        },
      },
      additionalProperties: false,
    },
    async handler(args, runtime) {
      if (bool(args, "refresh", false)) {
        await runtime.resync();
      }

      let rows = await listAccounts(runtime.env, runtime.appUserId);
      if (!rows.length) {
        // First call after connecting: populate the map on demand.
        await runtime.resync();
        rows = await listAccounts(runtime.env, runtime.appUserId);
      }

      const accounts = rows.map((row) => ({
        customer_id: row.customer_id,
        name: row.descriptive_name,
        currency_code: row.currency_code,
        time_zone: row.time_zone,
        status: row.account_status,
        is_manager: Boolean(row.is_manager),
        can_query_metrics: Boolean(row.can_query_metrics),
        access: row.direct_access ? "DIRECT" : "VIA_MANAGER",
        last_discovered_at: row.last_discovered_at,
      }));

      return {
        google_email: runtime.connection?.google_email ?? null,
        total: accounts.length,
        usable_accounts: accounts.filter((a) => a.can_query_metrics).length,
        manager_accounts: accounts.filter((a) => a.is_manager).length,
        accounts,
      };
    },
  },

  {
    name: "get_google_ads_account_info",
    title: "Get account details",
    description:
      "Fetches settings and identity details for a single Google Ads account: name, currency, time zone, status, auto-tagging and optimization score.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: { customer_id: CUSTOMER_ID_PROPERTY },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      // Manager accounts are allowed here: this reads settings, not metrics.
      const account = await runtime.resolveAccount(args.customer_id, { allowManager: true });
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: ACCOUNT_QUERY,
        pageSize: 1,
      });

      const customer = response.results?.[0]?.customer ?? {};

      return {
        customer_id: account.customerId,
        account: {
          id: customer.id ?? account.customerId,
          name: customer.descriptiveName ?? account.descriptiveName,
          currency_code: customer.currencyCode ?? account.currencyCode,
          time_zone: customer.timeZone ?? account.timeZone,
          status: customer.status ?? null,
          is_manager: Boolean(customer.manager ?? account.isManager),
          is_test_account: Boolean(customer.testAccount),
          auto_tagging_enabled: customer.autoTaggingEnabled ?? null,
          tracking_url_template: customer.trackingUrlTemplate ?? null,
          optimization_score: customer.optimizationScore ?? null,
        },
        access: account.loginCustomerId ? "VIA_MANAGER" : "DIRECT",
        can_query_metrics: account.canQueryMetrics,
      };
    },
  },

  {
    name: "refresh_google_ads_accounts",
    title: "Refresh accessible accounts",
    description:
      "Re-runs Google Ads account discovery for the connected Google user and rebuilds the manager-account mapping. Use after access has been granted or revoked in Google Ads.",
    risk: "LOW",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async handler(_args, runtime) {
      await runtime.resync();
      const rows = await listAccounts(runtime.env, runtime.appUserId);
      return {
        refreshed: true,
        total: rows.length,
        usable_accounts: rows.filter((r) => r.can_query_metrics).length,
      };
    },
  },

  {
    name: "send_google_ads_invitation",
    title: "Invite an account under a manager",
    description:
      "Sends a manager-account (MCC) link invitation from one of your manager accounts to a client account. The client must accept it in their own Google Ads interface. High risk: it grants your manager account administrative access over someone else's advertising account, so an explicit confirmation is always required.",
    risk: "HIGH",
    inputSchema: {
      type: "object",
      properties: {
        manager_customer_id: {
          type: "string",
          description: "Your manager (MCC) account that will send the invitation.",
        },
        client_customer_id: {
          type: "string",
          description: "The Google Ads account being invited, digits or 123-456-7890.",
        },
        access_role: {
          type: "string",
          enum: ["ADMIN", "STANDARD", "READ_ONLY"],
          description: "Access level requested. Defaults to ADMIN, which is what Google Ads uses for managed accounts.",
        },
        confirmation_token: CONFIRMATION_PROPERTY,
      },
      required: ["manager_customer_id", "client_customer_id"],
      additionalProperties: false,
    },
    async confirmationSummary(args, runtime) {
      // Manager accounts are legitimate here, so allowManager is required.
      const manager = await runtime.resolveAccount(args.manager_customer_id, { allowManager: true });
      const clientId = normalizeCustomerId(args.client_customer_id as string);
      const role = (str(args, "access_role", false) || "ADMIN").toUpperCase();

      return {
        customerId: manager.customerId,
        summary:
          `Send an MCC link invitation from manager account "${manager.descriptiveName ?? manager.customerId}" ` +
          `to client account ${clientId}, requesting ${role} access? Once the client accepts, your manager account can ` +
          `change their campaigns and spend.`,
        preview: {
          manager_account: manager.descriptiveName,
          manager_customer_id: manager.customerId,
          client_customer_id: clientId,
          access_role: role,
          requires_client_acceptance: true,
        },
      };
    },
    async handler(args, runtime) {
      const manager = await runtime.resolveAccount(args.manager_customer_id, { allowManager: true });
      runtime.setLoginCustomerIdUsed(manager.loginCustomerId);

      if (!manager.isManager) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: `Account ${manager.customerId} is not a manager account and cannot send invitations.`,
          suggestedAction: "Use one of your MCC accounts as manager_customer_id.",
        });
      }

      const clientId = normalizeCustomerId(args.client_customer_id as string);
      if (clientId === manager.customerId) {
        throw validationError("An account cannot invite itself.");
      }

      const role = oneOf(
        str(args, "access_role", false) || "ADMIN",
        ["ADMIN", "STANDARD", "READ_ONLY"] as const,
        "access_role"
      );

      // The link is created PENDING; the client accepts it on their side.
      const result = await mutate(runtime.env, manager, await runtime.accessToken(), "customerClientLinks", [
        {
          create: {
            clientCustomer: `customers/${clientId}`,
            status: "PENDING",
          },
        },
      ]);
      runtime.recordResources(result.resourceNames);

      return {
        manager_customer_id: manager.customerId,
        client_customer_id: clientId,
        requested_access_role: role,
        status: "PENDING",
        resource_name: result.resourceNames[0] ?? null,
        next_step:
          "The client must accept the invitation in their Google Ads account. After they do, call refresh_google_ads_accounts to pick the account up.",
      };
    },
  },
];
