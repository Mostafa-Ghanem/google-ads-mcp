import type { Env } from "../types/env";
import { AppError } from "./errors";
import { normalizeCustomerId } from "./client";

export interface AccountContext {
  customerId: string;
  /** Only set when the account is reached through a manager account. */
  loginCustomerId?: string;
  canQueryMetrics: boolean;
  isManager: boolean;
  descriptiveName: string | null;
  currencyCode: string | null;
  timeZone: string | null;
  googleConnectionId: string;
}

interface AccountRow {
  customer_id: string;
  login_customer_id: string | null;
  direct_access: number;
  can_query_metrics: number;
  is_manager: number;
  descriptive_name: string | null;
  currency_code: string | null;
  time_zone: string | null;
  google_connection_id: string;
}

/**
 * Resolve which Google Ads account a tool call targets and whether a
 * `login-customer-id` header is needed.
 *
 * Ownership is enforced here: a customer_id is only usable if it was
 * discovered for *this* app user. User input alone never grants access.
 */
export async function resolveAccountContext(
  db: D1Database,
  appUserId: string,
  customerId: string | number,
  options: { allowManager?: boolean } = {}
): Promise<AccountContext> {
  const normalized = normalizeCustomerId(customerId);

  const account = await db
    .prepare(
      `SELECT customer_id, login_customer_id, direct_access, can_query_metrics, is_manager,
              descriptive_name, currency_code, time_zone, google_connection_id
         FROM google_ads_accounts
        WHERE app_user_id = ?1 AND customer_id = ?2
        ORDER BY direct_access DESC
        LIMIT 1`
    )
    .bind(appUserId, normalized)
    .first<AccountRow>();

  if (!account) {
    throw new AppError({
      code: "ACCOUNT_NOT_CONNECTED",
      message: `Account ${normalized} is not among the accounts connected to this user.`,
      suggestedAction: "Call list_google_ads_customers, or refresh the account list after granting access.",
      httpStatus: 404,
    });
  }

  if (!account.can_query_metrics && !options.allowManager) {
    throw new AppError({
      code: "MANAGER_ACCOUNT_NOT_QUERYABLE",
      message: `Account ${normalized} is a manager (MCC) account and cannot serve campaign data.`,
      suggestedAction: "Pick one of its client accounts instead.",
    });
  }

  return {
    customerId: account.customer_id,
    loginCustomerId: account.direct_access ? undefined : account.login_customer_id ?? undefined,
    canQueryMetrics: Boolean(account.can_query_metrics),
    isManager: Boolean(account.is_manager),
    descriptiveName: account.descriptive_name,
    currencyCode: account.currency_code,
    timeZone: account.time_zone,
    googleConnectionId: account.google_connection_id,
  };
}

/**
 * Run a Google Ads operation, and on USER_PERMISSION_DENIED re-sync the
 * account map exactly once before retrying exactly once.
 */
export async function withPermissionRetry<T>(
  env: Env,
  appUserId: string,
  resync: () => Promise<void>,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AppError && error.code === "USER_PERMISSION_DENIED") {
      try {
        await resync();
      } catch {
        throw error; // keep the original, more actionable failure
      }
      return operation();
    }
    throw error;
  }
}
