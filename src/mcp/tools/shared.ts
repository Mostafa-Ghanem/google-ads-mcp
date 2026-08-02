import type { Env } from "../../types/env";
import { money, type Money, type RiskLevel } from "../../types/tool-results";
import { AppError, validationError } from "../../google-ads/errors";
import { numericId } from "../../google-ads/gaql";
import type { AccountContext } from "../../google-ads/account-resolver";
import type { GoogleConnectionRow } from "../../db/repositories";

/** Everything a tool handler needs, prepared once per call by the server. */
export interface ToolRuntime {
  env: Env;
  appUserId: string;
  /** Null only for the handful of tools that never talk to Google. */
  connection: GoogleConnectionRow | null;
  /** Cached per call. Throws GOOGLE_NOT_CONNECTED when there is no connection. */
  accessToken(): Promise<string>;
  resolveAccount(customerId: unknown, options?: { allowManager?: boolean }): Promise<AccountContext>;
  /** Re-run account discovery (used by the USER_PERMISSION_DENIED retry). */
  resync(): Promise<void>;
  /** Resource names touched by this call, collected for the audit log. */
  recordResources(names: string[]): void;
  setLoginCustomerIdUsed(value: string | undefined): void;
  /**
   * Demand an explicit one-time confirmation for the current call.
   * Throws CONFIRMATION_REQUIRED until the caller re-sends identical arguments
   * with a valid confirmation_token.
   */
  confirm(summary: string, preview?: Record<string, unknown>, customerId?: string): Promise<void>;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  risk: RiskLevel;
  /**
   * Set false for tools that never call Google (documentation lookups,
   * feedback). Defaults to true: the call fails with GOOGLE_NOT_CONNECTED
   * before the handler runs.
   */
  requiresGoogleAccount?: boolean;
  inputSchema: Record<string, unknown>;
  /**
   * HIGH-risk tools are gated by the server before the handler runs. This hook
   * lets the tool describe exactly what is about to happen.
   */
  confirmationSummary?(
    args: Record<string, unknown>,
    runtime: ToolRuntime
  ): Promise<{ summary: string; preview?: Record<string, unknown>; customerId?: string }>;
  handler(args: Record<string, unknown>, runtime: ToolRuntime): Promise<Record<string, unknown>>;
}

/* -------------------------------------------------------------------------- */
/* Argument helpers                                                            */
/* -------------------------------------------------------------------------- */

export function str(args: Record<string, unknown>, key: string, required = true): string {
  const value = args[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw validationError(`${key} is required.`);
    return "";
  }
  if (typeof value !== "string") throw validationError(`${key} must be a string.`);
  return value.trim();
}

export function num(args: Record<string, unknown>, key: string, required = true): number | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw validationError(`${key} is required.`);
    return undefined;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) throw validationError(`${key} must be a number.`);
  return parsed;
}

export function bool(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw validationError(`${key} must be a boolean.`);
}

export function strArray(args: Record<string, unknown>, key: string, required = true): string[] {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw validationError(`${key} is required.`);
    return [];
  }
  if (!Array.isArray(value)) throw validationError(`${key} must be an array.`);
  const items = value.map((v) => String(v).trim()).filter(Boolean);
  if (required && !items.length) throw validationError(`${key} must contain at least one entry.`);
  return items;
}

export function oneOf<T extends string>(value: string, allowed: readonly T[], key: string): T {
  const upper = value.toUpperCase() as T;
  if (!allowed.includes(upper)) {
    throw validationError(`${key} must be one of: ${allowed.join(", ")}`);
  }
  return upper;
}

export function limitOf(args: Record<string, unknown>, fallback = 100, max = 1000): number {
  const value = num(args, "limit", false);
  if (value === undefined) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1), max);
}

/* -------------------------------------------------------------------------- */
/* Shared JSON-schema fragments                                                */
/* -------------------------------------------------------------------------- */

export const CUSTOMER_ID_PROPERTY = {
  type: "string",
  description:
    "Google Ads customer id of the account to operate on (digits or 123-456-7890). Manager/MCC ids are never accepted here and login_customer_id is resolved automatically.",
};

export const CONFIRMATION_PROPERTY = {
  type: "string",
  description:
    "Token returned by the previous CONFIRMATION_REQUIRED response. Only supply it after the user has explicitly approved the change.",
};

export const DATE_PROPERTIES = {
  date_range: {
    type: "string",
    enum: [
      "TODAY",
      "YESTERDAY",
      "LAST_7_DAYS",
      "LAST_14_DAYS",
      "LAST_30_DAYS",
      "THIS_MONTH",
      "LAST_MONTH",
      "THIS_WEEK_SUN_TODAY",
      "LAST_BUSINESS_WEEK",
    ],
    description: "Predefined reporting window. Ignored when start_date/end_date are supplied. Defaults to LAST_30_DAYS.",
  },
  start_date: { type: "string", description: "Inclusive start date, YYYY-MM-DD. Must be paired with end_date." },
  end_date: { type: "string", description: "Inclusive end date, YYYY-MM-DD. Must be paired with start_date." },
};

/* -------------------------------------------------------------------------- */
/* Small shared guards                                                         */
/* -------------------------------------------------------------------------- */

export function assertMutableStatus(status: string | undefined, action: string): void {
  if (status === "REMOVED") {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Cannot ${action}: the resource has been removed.`,
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Shared metric projection                                                    */
/* -------------------------------------------------------------------------- */

/** Metric columns selected by every performance report. */
export const METRIC_FIELDS = `metrics.impressions, metrics.clicks, metrics.cost_micros,
                       metrics.conversions, metrics.conversions_value, metrics.ctr,
                       metrics.average_cpc`;

export interface MetricRow {
  impressions: number;
  clicks: number;
  cost: Money;
  conversions: number;
  conversions_value: number;
  ctr: number;
  average_cpc: Money;
  cost_per_conversion: Money | null;
  roas: number | null;
}

/** Normalise a GAQL metrics block into the shape every report returns. */
export function readMetrics(row: Record<string, any>, currency: string | null): MetricRow {
  const m = row.metrics ?? {};
  const cost = Number(m.costMicros ?? 0);
  const conversions = Number(m.conversions ?? 0);
  const conversionsValue = Number(m.conversionsValue ?? 0);
  return {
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
}

export function totalsOf(rows: MetricRow[], currency: string | null) {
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
  return { ...totals, cost: money(totals.cost_micros, currency) };
}

/** Scope filter shared by the segment reports. */
export function scopeConditions(args: Record<string, unknown>): string[] {
  const conditions: string[] = [];
  const campaignId = str(args, "campaign_id", false);
  if (campaignId) conditions.push(`campaign.id = ${numericId(campaignId, "campaign_id")}`);
  const adGroupId = str(args, "ad_group_id", false);
  if (adGroupId) conditions.push(`ad_group.id = ${numericId(adGroupId, "ad_group_id")}`);
  return conditions;
}

export const SCOPE_PROPERTIES = {
  campaign_id: { type: "string", description: "Restrict to a campaign id." },
  ad_group_id: { type: "string", description: "Restrict to an ad group id." },
};

/** Micros helper with a clear error for the classic "I passed dollars" mistake. */
export function toMicros(value: number, field: string): number {
  if (value <= 0) throw validationError(`${field} must be greater than zero.`);
  if (!Number.isInteger(value)) throw validationError(`${field} must be an integer number of micros (1 unit = 1,000,000).`);
  return value;
}

export function summarizeMoney(micros: number, currency: string | null): string {
  return `${currency ?? ""} ${(micros / 1_000_000).toFixed(2)}`.trim();
}
