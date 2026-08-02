/**
 * Environment bindings for the Worker.
 *
 * `vars` come from wrangler.jsonc, secrets from `wrangler secret put`.
 * Nothing in here is ever logged.
 */
export interface Env {
  // Bindings
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  CACHE_KV?: KVNamespace;

  // Public vars
  APP_NAME: string;
  APP_OWNER: string;
  APP_ORGANIZATION: string;
  SUPPORT_EMAIL: string;
  PUBLIC_BASE_URL: string;
  GOOGLE_ADS_API_VERSION: string;

  // Secrets
  GOOGLE_OAUTH_CLIENT_ID: string;
  GOOGLE_OAUTH_CLIENT_SECRET: string;
  GOOGLE_ADS_DEVELOPER_TOKEN: string;
  TOKEN_ENCRYPTION_KEY: string;
  MCP_COOKIE_ENCRYPTION_KEY: string;
}

/** Base URL of the deployment, preferring the actual request origin in dev. */
export function baseUrl(env: Env, request?: Request): string {
  const configured = (env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  if (!request) return configured;

  const origin = new URL(request.url).origin;
  // On workers.dev / localhost the configured custom domain may not be live yet.
  if (!configured || origin.includes("localhost") || origin.includes("127.0.0.1") || origin.includes("workers.dev")) {
    return origin;
  }
  return configured;
}

export const GOOGLE_ADS_SCOPE = "https://www.googleapis.com/auth/adwords";
export const GOOGLE_OAUTH_SCOPES = `openid email profile ${GOOGLE_ADS_SCOPE}`;
