import type { Env } from "../types/env";
import { callGoogleAds, extractResourceNames } from "./client";
import { validationError } from "./errors";
import type { AccountContext } from "./account-resolver";

export interface MutateOutcome {
  resourceNames: string[];
  raw: unknown;
}

/**
 * POST a `<service>:mutate` request for the resolved account.
 * `partialFailure` is intentionally false: a half-applied write is worse than
 * a clean failure the caller can retry.
 */
export async function mutate(
  env: Env,
  ctx: AccountContext,
  accessToken: string,
  service: string,
  operations: unknown[],
  extra: Record<string, unknown> = {}
): Promise<MutateOutcome> {
  if (!operations.length) {
    throw validationError("At least one operation is required.");
  }

  const raw = await callGoogleAds(env, {
    customerId: ctx.customerId,
    loginCustomerId: ctx.loginCustomerId,
    accessToken,
    path: `${service}:mutate`,
    method: "POST",
    body: { operations, partialFailure: false, validateOnly: false, ...extra },
  });

  return { resourceNames: extractResourceNames(raw), raw };
}

/**
 * Atomic multi-resource write through `googleAds:mutate`.
 *
 * This is the only way to create things that reference each other in one go
 * (budget -> campaign -> asset group -> assets), using negative temporary ids
 * in the resource names.
 */
export async function mutateOperations(
  env: Env,
  ctx: AccountContext,
  accessToken: string,
  operations: unknown[],
  options: { validateOnly?: boolean } = {}
): Promise<MutateOutcome> {
  if (!operations.length) {
    throw validationError("At least one mutate operation is required.");
  }

  const raw = await callGoogleAds(env, {
    customerId: ctx.customerId,
    loginCustomerId: ctx.loginCustomerId,
    accessToken,
    path: "googleAds:mutate",
    method: "POST",
    body: {
      mutateOperations: operations,
      partialFailure: false,
      validateOnly: options.validateOnly === true,
      responseContentType: "RESOURCE_NAME_ONLY",
    },
  });

  return { resourceNames: extractMutateOperationResourceNames(raw), raw };
}

/**
 * `googleAds:mutate` nests each result one level deeper, under a per-service
 * key such as `campaignResult` or `assetGroupAssetResult`.
 */
export function extractMutateOperationResourceNames(payload: unknown): string[] {
  const responses = (payload as any)?.mutateOperationResponses ?? [];
  const names: string[] = [];

  for (const response of responses) {
    for (const value of Object.values(response ?? {})) {
      const resourceName = (value as any)?.resourceName;
      if (typeof resourceName === "string") names.push(resourceName);
    }
  }

  return names;
}

/** Allocate the negative temporary ids used to cross-reference new resources. */
export function tempResourceNamer(customerId: string) {
  let next = -1;
  return (collection: string): string => `customers/${customerId}/${collection}/${next--}`;
}

/** Build the `updateMask` Google requires alongside every update operation. */
export function updateMask(fields: Record<string, unknown>, prefix = ""): string {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      paths.push(...updateMask(value as Record<string, unknown>, path).split(",").filter(Boolean));
    } else {
      paths.push(path);
    }
  }
  return paths.join(",");
}

/** Drop undefined entries so they never widen the update mask. */
export function compact<T extends Record<string, unknown>>(input: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}
