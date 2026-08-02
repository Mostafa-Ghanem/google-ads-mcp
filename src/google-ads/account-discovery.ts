import type { Env } from "../types/env";
import { callGoogleAds, searchGoogleAds } from "./client";
import { replaceAccounts, type GoogleAdsAccountRow, type GoogleConnectionRow } from "../db/repositories";

type DiscoveredAccount = Omit<GoogleAdsAccountRow, "app_user_id" | "google_connection_id" | "last_discovered_at">;

const CUSTOMER_QUERY = `
  SELECT customer.id, customer.descriptive_name, customer.currency_code,
         customer.time_zone, customer.manager, customer.status, customer.test_account
  FROM customer
  LIMIT 1`;

/**
 * `customer_client` returns the whole subtree below a manager, at every level,
 * so one query per top-level manager covers arbitrarily nested MCCs.
 */
const CUSTOMER_CLIENT_QUERY = `
  SELECT customer_client.client_customer, customer_client.id, customer_client.descriptive_name,
         customer_client.currency_code, customer_client.time_zone, customer_client.manager,
         customer_client.level, customer_client.status, customer_client.hidden
  FROM customer_client
  WHERE customer_client.status = 'ENABLED'`;

interface ListAccessibleCustomersResponse {
  resourceNames?: string[];
}

/**
 * Discover every Google Ads account the connected Google user can reach and
 * persist the resolved MCC mapping.
 *
 * The user is never asked for a login_customer_id: it is derived here.
 */
export async function discoverAccounts(
  env: Env,
  accessToken: string
): Promise<DiscoveredAccount[]> {
  const accessible = await callGoogleAds<ListAccessibleCustomersResponse>(env, {
    accessToken,
    path: "customers:listAccessibleCustomers",
    method: "GET",
  });

  const directIds = (accessible.resourceNames ?? [])
    .map((name) => name.split("/").pop() ?? "")
    .filter(Boolean);

  // customer_id -> row. Direct access always wins over manager-mediated access.
  const discovered = new Map<string, DiscoveredAccount>();

  for (const customerId of directIds) {
    let info: Record<string, any> | undefined;
    try {
      const response = await searchGoogleAds(env, {
        customerId,
        accessToken,
        query: CUSTOMER_QUERY,
        pageSize: 1,
      });
      info = response.results?.[0]?.customer;
    } catch {
      // A listed customer can still be unreadable (suspended, cancelled…).
      // Skip it rather than failing the whole discovery run.
      continue;
    }

    if (!info) continue;

    const isManager = Boolean(info.manager);
    discovered.set(customerId, {
      customer_id: customerId,
      descriptive_name: info.descriptiveName ?? null,
      currency_code: info.currencyCode ?? null,
      time_zone: info.timeZone ?? null,
      account_status: info.status ?? null,
      is_manager: isManager ? 1 : 0,
      // Manager accounts are never metrics-queryable.
      can_query_metrics: isManager ? 0 : 1,
      direct_access: 1,
      login_customer_id: null,
      manager_customer_id: null,
      hierarchy_level: 0,
    });

    if (!isManager) continue;

    // Walk the manager's subtree.
    try {
      const children = await searchGoogleAds(env, {
        customerId,
        loginCustomerId: customerId,
        accessToken,
        query: CUSTOMER_CLIENT_QUERY,
        pageSize: 1000,
      });

      for (const row of children.results ?? []) {
        const client = row.customerClient ?? {};
        const childId = String(client.id ?? (client.clientCustomer ?? "").split("/").pop() ?? "");
        if (!childId || childId === customerId) continue;

        const childIsManager = Boolean(client.manager);
        const existing = discovered.get(childId);
        if (existing?.direct_access) continue; // direct access takes precedence

        discovered.set(childId, {
          customer_id: childId,
          descriptive_name: client.descriptiveName ?? null,
          currency_code: client.currencyCode ?? null,
          time_zone: client.timeZone ?? null,
          account_status: client.status ?? null,
          is_manager: childIsManager ? 1 : 0,
          can_query_metrics: childIsManager ? 0 : 1,
          direct_access: 0,
          // Always authenticate through the top-level manager we can reach.
          login_customer_id: customerId,
          manager_customer_id: customerId,
          hierarchy_level: Number(client.level ?? 1),
        });
      }
    } catch {
      // A manager whose children cannot be listed still stays in the map.
      continue;
    }
  }

  return [...discovered.values()];
}

/** Discover and persist, replacing the previous snapshot for this connection. */
export async function syncAccounts(
  env: Env,
  appUserId: string,
  connection: GoogleConnectionRow,
  accessToken: string
): Promise<DiscoveredAccount[]> {
  const accounts = await discoverAccounts(env, accessToken);
  await replaceAccounts(env, appUserId, connection.id, accounts);
  return accounts;
}
