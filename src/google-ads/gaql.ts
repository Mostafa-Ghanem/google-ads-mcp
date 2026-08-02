import { AppError, validationError } from "./errors";

export const DEFAULT_GAQL_LIMIT = 500;
export const MAX_GAQL_LIMIT = 10_000;

/** Statements that must never reach Google through a read-only tool. */
const FORBIDDEN_KEYWORDS = /\b(insert|update|delete|remove|mutate|drop|alter|create|grant|revoke|attach|pragma)\b/i;

/** Strip GAQL/SQL comments so they cannot be used to smuggle keywords. */
function stripComments(query: string): string {
  return query
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/#[^\n]*/g, " ");
}

export interface GaqlValidationOptions {
  defaultLimit?: number;
  maxLimit?: number;
}

/**
 * Validate a caller-supplied GAQL query and return a safe, limited version.
 * Read-only: SELECT statements only, single statement, always bounded.
 */
export function sanitizeReadOnlyGaql(rawQuery: string, options: GaqlValidationOptions = {}): string {
  const defaultLimit = options.defaultLimit ?? DEFAULT_GAQL_LIMIT;
  const maxLimit = options.maxLimit ?? MAX_GAQL_LIMIT;

  if (typeof rawQuery !== "string" || !rawQuery.trim()) {
    throw validationError("query is required and must be a non-empty GAQL SELECT statement.");
  }

  const withoutComments = stripComments(rawQuery).replace(/\s+/g, " ").trim();

  if (!withoutComments) {
    throw validationError("query contained no executable statement.");
  }

  if (withoutComments.includes(";")) {
    throw validationError("Only a single statement is allowed; remove the ';'.");
  }

  if (!/^select\s/i.test(withoutComments)) {
    throw validationError("Only SELECT queries are allowed by this tool.");
  }

  if (!/\sfrom\s/i.test(withoutComments)) {
    throw validationError("GAQL requires a FROM clause.");
  }

  // Ignore the SELECT field list when scanning for write keywords: field names
  // such as `campaign.creation_time` are legitimate, standalone verbs are not.
  const fromIndex = withoutComments.toLowerCase().indexOf(" from ");
  const selectList = withoutComments.slice(0, fromIndex);
  const remainder = withoutComments.slice(fromIndex);

  if (FORBIDDEN_KEYWORDS.test(remainder) || FORBIDDEN_KEYWORDS.test(selectList.replace(/[a-z_]+\.[a-z_]+/gi, ""))) {
    throw validationError("Write operations are not permitted through the read-only GAQL tool.");
  }

  const limitMatch = withoutComments.match(/\slimit\s+(\d+)\s*$/i);
  if (!limitMatch) {
    return `${withoutComments} LIMIT ${defaultLimit}`;
  }

  const requested = Number(limitMatch[1]);
  if (requested > maxLimit) {
    return withoutComments.replace(/\slimit\s+\d+\s*$/i, ` LIMIT ${maxLimit}`);
  }
  return withoutComments;
}

/** True when the query asks for metrics, which manager accounts cannot serve. */
export function queryRequestsMetrics(query: string): boolean {
  return /\bmetrics\./i.test(query);
}

/** Google Ads predefined date ranges accepted by the reporting tools. */
export const DATE_RANGES = [
  "TODAY",
  "YESTERDAY",
  "LAST_7_DAYS",
  "LAST_14_DAYS",
  "LAST_30_DAYS",
  "THIS_MONTH",
  "LAST_MONTH",
  "THIS_WEEK_SUN_TODAY",
  "LAST_BUSINESS_WEEK",
] as const;

export type DateRange = (typeof DATE_RANGES)[number];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Build the WHERE fragment for a date filter.
 * Either a predefined range, or an explicit start/end pair.
 */
export function buildDateCondition(input: {
  date_range?: string;
  start_date?: string;
  end_date?: string;
}): string {
  if (input.start_date || input.end_date) {
    if (!input.start_date || !input.end_date) {
      throw validationError("start_date and end_date must be provided together (YYYY-MM-DD).");
    }
    if (!DATE_PATTERN.test(input.start_date) || !DATE_PATTERN.test(input.end_date)) {
      throw validationError("start_date and end_date must use the YYYY-MM-DD format.");
    }
    if (input.start_date > input.end_date) {
      throw validationError("start_date must not be after end_date.");
    }
    return `segments.date BETWEEN '${input.start_date}' AND '${input.end_date}'`;
  }

  const range = (input.date_range ?? "LAST_30_DAYS").toUpperCase();
  if (!(DATE_RANGES as readonly string[]).includes(range)) {
    throw validationError(`date_range must be one of: ${DATE_RANGES.join(", ")}`);
  }
  return `segments.date DURING ${range}`;
}

/** Escape a value destined for a GAQL string literal. */
export function gaqlString(value: string): string {
  if (/[\\']/.test(value)) {
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  return `'${value}'`;
}

/** Guard used by resource-id arguments so nothing but digits reaches GAQL. */
export function numericId(value: unknown, field: string): string {
  const normalized = String(value ?? "").replace(/\D/g, "");
  if (!normalized) throw validationError(`${field} must be a numeric id.`);
  return normalized;
}

export function assertNoMetricsOnManager(query: string, canQueryMetrics: boolean): void {
  if (queryRequestsMetrics(query) && !canQueryMetrics) {
    throw new AppError({
      code: "MANAGER_ACCOUNT_NOT_QUERYABLE",
      message: "Metrics cannot be requested on a manager (MCC) account.",
      suggestedAction: "Choose one of the client accounts listed by list_google_ads_customers.",
    });
  }
}
