import { describe, expect, it } from "vitest";
import { AppError, normalizeGoogleAdsError, toErrorEnvelope } from "../src/google-ads/errors";

function googleFailure(errorCode: Record<string, string>, message = "boom", requestId = "req-123") {
  return {
    error: {
      code: 400,
      message: "Request contains an invalid argument.",
      details: [
        {
          "@type": "type.googleapis.com/google.ads.googleads.v24.errors.GoogleAdsFailure",
          errors: [{ errorCode, message }],
          requestId,
        },
      ],
    },
  };
}

describe("normalizeGoogleAdsError", () => {
  it("maps USER_PERMISSION_DENIED and keeps the request id", () => {
    const error = normalizeGoogleAdsError(403, googleFailure({ authorizationError: "USER_PERMISSION_DENIED" }));
    expect(error.code).toBe("USER_PERMISSION_DENIED");
    expect(error.retryable).toBe(false);
    expect(error.requestId).toBe("req-123");
    expect(error.suggestedAction).toMatch(/refresh accessible accounts/i);
  });

  it("maps a missing 2-step verification enrolment", () => {
    const error = normalizeGoogleAdsError(
      403,
      googleFailure({ authenticationError: "TWO_STEP_VERIFICATION_NOT_ENROLLED" })
    );
    expect(error.code).toBe("TWO_STEP_VERIFICATION_REQUIRED");
  });

  it("maps developer token problems", () => {
    const error = normalizeGoogleAdsError(403, googleFailure({ authorizationError: "DEVELOPER_TOKEN_NOT_APPROVED" }));
    expect(error.code).toBe("DEVELOPER_TOKEN_RESTRICTED");
  });

  it("maps quota exhaustion to a retryable rate limit", () => {
    const error = normalizeGoogleAdsError(429, googleFailure({ quotaError: "RESOURCE_EXHAUSTED" }));
    expect(error.code).toBe("RATE_LIMITED");
    expect(error.retryable).toBe(true);
  });

  it("treats 401 as an expired token", () => {
    const error = normalizeGoogleAdsError(401, { error: { message: "Invalid Credentials" } });
    expect(error.code).toBe("TOKEN_REFRESH_FAILED");
  });

  it("falls back to GOOGLE_ADS_API_ERROR and marks 5xx retryable", () => {
    expect(normalizeGoogleAdsError(400, googleFailure({ fieldError: "REQUIRED" })).code).toBe("GOOGLE_ADS_API_ERROR");
    expect(normalizeGoogleAdsError(503, {}).retryable).toBe(true);
  });
});

describe("toErrorEnvelope", () => {
  it("preserves AppError details", () => {
    const envelope = toErrorEnvelope(
      new AppError({ code: "VALIDATION_ERROR", message: "bad input", suggestedAction: "fix it" })
    );
    expect(envelope).toEqual({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "bad input",
        retryable: false,
        suggested_action: "fix it",
        request_id: undefined,
        details: undefined,
      },
    });
  });

  it("never leaks an unexpected error's message or stack", () => {
    const envelope = toErrorEnvelope(new Error("secret token abc123 leaked"));
    expect(envelope.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(envelope)).not.toContain("abc123");
  });
});
