import type { ErrorCode, ToolError } from "../types/tool-results";

/** Application error carrying the public error envelope fields. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly suggestedAction?: string;
  readonly httpStatus: number;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(opts: {
    code: ErrorCode;
    message: string;
    retryable?: boolean;
    suggestedAction?: string;
    httpStatus?: number;
    details?: unknown;
    requestId?: string;
  }) {
    super(opts.message);
    this.name = "AppError";
    this.code = opts.code;
    this.retryable = opts.retryable ?? false;
    this.suggestedAction = opts.suggestedAction;
    this.httpStatus = opts.httpStatus ?? 400;
    this.details = opts.details;
    this.requestId = opts.requestId;
  }

  toEnvelope(): ToolError {
    return {
      success: false,
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        suggested_action: this.suggestedAction,
        request_id: this.requestId,
        details: this.details,
      },
    };
  }
}

export function validationError(message: string, details?: unknown): AppError {
  return new AppError({
    code: "VALIDATION_ERROR",
    message,
    retryable: false,
    suggestedAction: "Fix the arguments and call the tool again.",
    details,
  });
}

/** Turn any thrown value into the public envelope, without leaking internals. */
export function toErrorEnvelope(error: unknown): ToolError {
  if (error instanceof AppError) return error.toEnvelope();
  return {
    success: false,
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected internal error occurred.",
      retryable: true,
      suggested_action: "Retry shortly. If it persists, contact support.",
    },
  };
}

interface GoogleAdsFailureDetail {
  errorCode?: Record<string, string>;
  message?: string;
  trigger?: unknown;
  location?: unknown;
}

/**
 * Map a Google Ads REST failure onto an internal code.
 * Keeps the Google message (it is user-facing and safe) but drops everything
 * that could carry credentials.
 */
export function normalizeGoogleAdsError(status: number, payload: unknown): AppError {
  const body = (payload ?? {}) as Record<string, any>;
  const requestId: string | undefined = body?.error?.details?.[0]?.requestId ?? body?.requestId;

  const failures: GoogleAdsFailureDetail[] = [];
  const details: any[] = body?.error?.details ?? [];
  for (const detail of details) {
    for (const failure of detail?.errors ?? []) failures.push(failure);
  }

  const firstCodeObject = failures[0]?.errorCode ?? {};
  const firstCodeValue = Object.values(firstCodeObject)[0] as string | undefined;
  const googleMessage: string = failures[0]?.message ?? body?.error?.message ?? "Google Ads API request failed.";
  const flattened = `${Object.keys(firstCodeObject).join(",")}:${firstCodeValue ?? ""}`;

  const base = {
    message: googleMessage,
    requestId,
    details: failures.length ? failures.map((f) => ({ code: f.errorCode, message: f.message })) : undefined,
  };

  if (firstCodeValue === "USER_PERMISSION_DENIED" || flattened.includes("USER_PERMISSION_DENIED")) {
    return new AppError({
      ...base,
      code: "USER_PERMISSION_DENIED",
      message: "Google account does not currently have access to this Ads account.",
      retryable: false,
      suggestedAction: "Reconnect Google Ads or refresh accessible accounts.",
      httpStatus: 403,
    });
  }

  if (firstCodeValue === "TWO_STEP_VERIFICATION_NOT_ENROLLED" || flattened.includes("TWO_STEP_VERIFICATION")) {
    return new AppError({
      ...base,
      code: "TWO_STEP_VERIFICATION_REQUIRED",
      retryable: false,
      suggestedAction: "Enable 2-Step Verification on the Google account, then retry.",
      httpStatus: 403,
    });
  }

  if (
    firstCodeValue === "DEVELOPER_TOKEN_NOT_APPROVED" ||
    firstCodeValue === "DEVELOPER_TOKEN_PROHIBITED" ||
    flattened.includes("DEVELOPER_TOKEN")
  ) {
    return new AppError({
      ...base,
      code: "DEVELOPER_TOKEN_RESTRICTED",
      retryable: false,
      suggestedAction: "The developer token lacks the required access level for this account.",
      httpStatus: 403,
    });
  }

  if (status === 429 || firstCodeValue === "RESOURCE_EXHAUSTED" || flattened.includes("QUOTA")) {
    return new AppError({
      ...base,
      code: "RATE_LIMITED",
      retryable: true,
      suggestedAction: "Wait and retry with backoff.",
      httpStatus: 429,
    });
  }

  if (status === 401) {
    return new AppError({
      ...base,
      code: "TOKEN_REFRESH_FAILED",
      message: "Google rejected the access token.",
      retryable: true,
      suggestedAction: "Reconnect the Google account.",
      httpStatus: 401,
    });
  }

  return new AppError({
    ...base,
    code: "GOOGLE_ADS_API_ERROR",
    retryable: status >= 500,
    suggestedAction: status >= 500 ? "Transient Google error, retry shortly." : "Review the request arguments.",
    httpStatus: status >= 500 ? 502 : 400,
  });
}
