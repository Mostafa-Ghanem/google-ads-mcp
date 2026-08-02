import type { Env } from "../types/env";
import { AppError, normalizeGoogleAdsError } from "./errors";

export const GOOGLE_ADS_HOST = "https://googleads.googleapis.com";
const DEFAULT_TIMEOUT_MS = 25_000;

export interface GoogleAdsRequest {
  /** Omit for version-root endpoints such as `customers:listAccessibleCustomers`. */
  customerId?: string;
  loginCustomerId?: string;
  accessToken: string;
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
  timeoutMs?: number;
}

export function apiVersion(env: Env): string {
  return env.GOOGLE_ADS_API_VERSION || "v24";
}

/** Digits-only customer id. Accepts `123-456-7890`, `1234567890`, spaces, etc. */
export function normalizeCustomerId(customerId: string | number | null | undefined): string {
  const normalized = String(customerId ?? "").replace(/\D/g, "");
  if (!normalized) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "customer_id is required and must contain digits.",
      suggestedAction: "Call list_google_ads_customers to see the available accounts.",
    });
  }
  return normalized;
}

/**
 * Single choke point for every Google Ads REST call.
 * The API version lives in one environment variable, never in the call sites.
 */
export async function callGoogleAds<T = unknown>(env: Env, req: GoogleAdsRequest): Promise<T> {
  const version = apiVersion(env);
  const url = req.customerId
    ? `${GOOGLE_ADS_HOST}/${version}/customers/${req.customerId}/${req.path}`
    : `${GOOGLE_ADS_HOST}/${version}/${req.path}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${req.accessToken}`,
    "developer-token": env.GOOGLE_ADS_DEVELOPER_TOKEN,
    "Content-Type": "application/json",
  };

  // Only sent when the account is reached through a manager account.
  if (req.loginCustomerId) {
    headers["login-customer-id"] = req.loginCustomerId;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(url, {
      method: req.method || "POST",
      headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    throw new AppError({
      code: "GOOGLE_ADS_API_ERROR",
      message: (error as Error)?.name === "AbortError" ? "Google Ads request timed out." : "Could not reach the Google Ads API.",
      retryable: true,
      suggestedAction: "Retry shortly.",
      httpStatus: 504,
    });
  } finally {
    clearTimeout(timer);
  }

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw normalizeGoogleAdsError(response.status, payload);
  }

  return payload as T;
}

export interface SearchResponse {
  results?: Record<string, any>[];
  nextPageToken?: string;
  totalResultsCount?: string;
  fieldMask?: string;
}

/** `googleAds:search` with page-size capping and optional pagination. */
export async function searchGoogleAds(
  env: Env,
  opts: {
    customerId: string;
    loginCustomerId?: string;
    accessToken: string;
    query: string;
    pageSize?: number;
    pageToken?: string;
  }
): Promise<SearchResponse> {
  return callGoogleAds<SearchResponse>(env, {
    customerId: opts.customerId,
    loginCustomerId: opts.loginCustomerId,
    accessToken: opts.accessToken,
    path: "googleAds:search",
    method: "POST",
    body: {
      query: opts.query,
      pageSize: Math.min(Math.max(opts.pageSize ?? 1000, 1), 10_000),
      ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
    },
  });
}

/** Extract the resource names created/updated by a mutate response. */
export function extractResourceNames(payload: unknown): string[] {
  const results = (payload as any)?.results ?? [];
  return results.map((r: any) => r?.resourceName).filter((name: unknown): name is string => typeof name === "string");
}
