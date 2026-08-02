import type { Env } from "../types/env";
import { decryptSecret, encryptSecret } from "../crypto/aes-gcm";
import { AppError } from "../google-ads/errors";
import { refreshAccessToken } from "./google-oauth";
import type { GoogleConnectionRow } from "../db/repositories";

const ACCESS_TOKEN_KV_PREFIX = "gads:access:";
/** Refresh a minute before Google expires the token. */
const EXPIRY_SAFETY_SECONDS = 60;

export async function storeRefreshToken(env: Env, refreshToken: string): Promise<string> {
  return encryptSecret(refreshToken, env.TOKEN_ENCRYPTION_KEY);
}

/**
 * Return a usable Google access token for a connection.
 * Short-lived tokens are cached in KV; the refresh token never leaves here.
 */
export async function getAccessToken(env: Env, connection: GoogleConnectionRow): Promise<string> {
  const cacheKey = `${ACCESS_TOKEN_KV_PREFIX}${connection.id}`;
  const cached = await env.OAUTH_KV.get(cacheKey);
  if (cached) return cached;

  let refreshToken: string;
  try {
    refreshToken = await decryptSecret(connection.encrypted_refresh_token, env.TOKEN_ENCRYPTION_KEY);
  } catch {
    throw new AppError({
      code: "TOKEN_REFRESH_FAILED",
      message: "Stored Google credentials could not be read.",
      suggestedAction: "Reconnect the Google account.",
      httpStatus: 401,
    });
  }

  const tokens = await refreshAccessToken(env, refreshToken);

  const ttl = Math.max(60, (tokens.expires_in || 3600) - EXPIRY_SAFETY_SECONDS);
  await env.OAUTH_KV.put(cacheKey, tokens.access_token, { expirationTtl: ttl });

  return tokens.access_token;
}

/** Drop any cached access token, e.g. on disconnect. */
export async function invalidateAccessToken(env: Env, connectionId: string): Promise<void> {
  await env.OAUTH_KV.delete(`${ACCESS_TOKEN_KV_PREFIX}${connectionId}`);
}
