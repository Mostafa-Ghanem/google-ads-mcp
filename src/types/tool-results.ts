/** Risk classification driving the permission + confirmation middleware. */
export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

/** Uniform success envelope returned by every tool. */
export type ToolSuccess<T = Record<string, unknown>> = {
  success: true;
} & T;

/** Uniform error envelope. Never contains stack traces or secrets. */
export interface ToolError {
  success: false;
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    suggested_action?: string;
    request_id?: string;
    details?: unknown;
  };
}

export type ToolResult<T = Record<string, unknown>> = ToolSuccess<T> | ToolError;

export type ErrorCode =
  | "NOT_AUTHENTICATED"
  | "GOOGLE_NOT_CONNECTED"
  | "TOKEN_REFRESH_FAILED"
  | "ACCOUNT_NOT_CONNECTED"
  | "MANAGER_ACCOUNT_NOT_QUERYABLE"
  | "MCC_MAPPING_STALE"
  | "USER_PERMISSION_DENIED"
  | "TWO_STEP_VERIFICATION_REQUIRED"
  | "DEVELOPER_TOKEN_RESTRICTED"
  | "RATE_LIMITED"
  | "CONFIRMATION_REQUIRED"
  | "VALIDATION_ERROR"
  | "GOOGLE_ADS_API_ERROR"
  | "INTERNAL_ERROR";

/** A money value expressed three ways, as required by the GAQL rules. */
export interface Money {
  micros: number;
  currency_code: string | null;
  formatted: string;
}

export function money(micros: number | string | null | undefined, currencyCode: string | null): Money {
  const value = typeof micros === "string" ? Number(micros) : micros ?? 0;
  const amount = (value || 0) / 1_000_000;
  return {
    micros: value || 0,
    currency_code: currencyCode,
    formatted: `${currencyCode ? currencyCode + " " : ""}${amount.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`,
  };
}
