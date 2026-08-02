import type { Env } from "../types/env";
import { baseUrl } from "../types/env";
import { randomToken, sha256Base64Url, sha256Hex, timingSafeEqual, hmacSign, hmacVerify } from "../crypto/aes-gcm";

/**
 * Layer 1 of the OAuth story: this Worker acts as an OAuth 2.1 authorization
 * server for MCP clients (Claude, ChatGPT, Codex, MCP Inspector…).
 *
 * User identity comes from the same Google sign-in that grants Google Ads
 * access, so one consent screen covers both layers.
 */

const AUTH_REQUEST_PREFIX = "mcpauth:";
const AUTH_CODE_PREFIX = "mcpcode:";
const AUTH_REQUEST_TTL = 900; // 15 minutes to complete Google consent
const AUTH_CODE_TTL = 300; // 5 minutes to redeem the code
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
const SESSION_TTL_SECONDS = 7 * 24 * 3600;

export interface PendingAuthorization {
  client_id: string;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  scope: string;
  resource?: string;
}

export interface RegisteredClient {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
}

/**
 * OAuth redirect URIs must use HTTPS, except for loopback clients during local
 * development. Arbitrary HTTP redirect URIs would allow authorization codes to
 * travel over an unencrypted connection.
 */
export function isValidRegisteredRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  const isLoopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  const validScheme = parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback);

  // OAuth redirect URIs must not contain a fragment, and credentials in a
  // redirect URI are never appropriate.
  return validScheme && !parsed.hash && !parsed.username && !parsed.password;
}

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders,
    },
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status);
}

/* -------------------------------------------------------------------------- */
/* Discovery metadata                                                          */
/* -------------------------------------------------------------------------- */

export function authorizationServerMetadata(env: Env, request: Request): Response {
  const base = baseUrl(env, request);
  return json({
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    scopes_supported: ["mcp"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    service_documentation: `${base}/`,
  });
}

export function protectedResourceMetadata(env: Env, request: Request): Response {
  const base = baseUrl(env, request);
  return json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["mcp"],
    bearer_methods_supported: ["header"],
    resource_documentation: `${base}/`,
  });
}

/* -------------------------------------------------------------------------- */
/* Dynamic client registration                                                 */
/* -------------------------------------------------------------------------- */

export async function handleRegister(env: Env, request: Request): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return oauthError("invalid_client_metadata", "Body must be JSON.");
  }

  const redirectUris: string[] = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
  if (!redirectUris.length) {
    return oauthError("invalid_redirect_uri", "At least one redirect_uri is required.");
  }

  for (const uri of redirectUris) {
    // Loopback http is allowed for local MCP clients; everything else must be https.
    if (!isValidRegisteredRedirectUri(uri)) {
      return oauthError("invalid_redirect_uri", `redirect_uri must use https (or loopback http): ${uri}`);
    }
  }

  const clientId = `mcp_${randomToken(16)}`;
  await env.DB.prepare(
    `INSERT INTO mcp_clients (client_id, client_name, redirect_uris, grant_types, token_endpoint_auth_method, created_at)
     VALUES (?1, ?2, ?3, 'authorization_code refresh_token', 'none', ?4)`
  )
    .bind(clientId, body?.client_name ?? null, JSON.stringify(redirectUris), new Date().toISOString())
    .run();

  return json(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: body?.client_name ?? undefined,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201
  );
}

async function getClient(env: Env, clientId: string): Promise<RegisteredClient | null> {
  const row = await env.DB.prepare(
    `SELECT client_id, client_name, redirect_uris FROM mcp_clients WHERE client_id = ?1`
  )
    .bind(clientId)
    .first<{ client_id: string; client_name: string | null; redirect_uris: string }>();

  if (!row) return null;
  return {
    client_id: row.client_id,
    client_name: row.client_name,
    redirect_uris: JSON.parse(row.redirect_uris) as string[],
  };
}

/** Exact-match allowlist. No prefix matching, no wildcards. */
export function isAllowedRedirectUri(client: RegisteredClient, redirectUri: string): boolean {
  return client.redirect_uris.some((uri) => timingSafeEqual(uri, redirectUri));
}

/* -------------------------------------------------------------------------- */
/* /authorize                                                                  */
/* -------------------------------------------------------------------------- */

export interface AuthorizeDecision {
  kind: "redirect_to_google";
  stateKey: string;
  pending: PendingAuthorization;
}

export async function handleAuthorize(
  env: Env,
  request: Request
): Promise<{ error: Response } | { ok: AuthorizeDecision }> {
  const url = new URL(request.url);
  const params = url.searchParams;

  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const responseType = params.get("response_type") ?? "";
  const codeChallenge = params.get("code_challenge") ?? "";
  const codeChallengeMethod = params.get("code_challenge_method") ?? "";

  const client = clientId ? await getClient(env, clientId) : null;
  if (!client) {
    return { error: oauthError("invalid_client", "Unknown client_id. Register first at /register.") };
  }
  if (!isAllowedRedirectUri(client, redirectUri)) {
    return { error: oauthError("invalid_request", "redirect_uri is not registered for this client.") };
  }
  if (responseType !== "code") {
    return { error: oauthError("unsupported_response_type", "Only response_type=code is supported.") };
  }
  if (!codeChallenge || codeChallengeMethod !== "S256") {
    return { error: oauthError("invalid_request", "PKCE with code_challenge_method=S256 is required.") };
  }

  const pending: PendingAuthorization = {
    client_id: clientId,
    redirect_uri: redirectUri,
    state: params.get("state") ?? undefined,
    code_challenge: codeChallenge,
    scope: params.get("scope") ?? "mcp",
    resource: params.get("resource") ?? undefined,
  };

  const stateKey = randomToken(24);
  await env.OAUTH_KV.put(`${AUTH_REQUEST_PREFIX}${stateKey}`, JSON.stringify(pending), {
    expirationTtl: AUTH_REQUEST_TTL,
  });

  return { ok: { kind: "redirect_to_google", stateKey, pending } };
}

export async function takePendingAuthorization(env: Env, stateKey: string): Promise<PendingAuthorization | null> {
  const key = `${AUTH_REQUEST_PREFIX}${stateKey}`;
  const raw = await env.OAUTH_KV.get(key);
  if (!raw) return null;
  await env.OAUTH_KV.delete(key); // single use — protects against replay
  return JSON.parse(raw) as PendingAuthorization;
}

/** Issue the authorization code and build the redirect back to the MCP client. */
export async function issueAuthorizationCode(
  env: Env,
  pending: PendingAuthorization,
  appUserId: string
): Promise<string> {
  const code = randomToken(32);
  await env.OAUTH_KV.put(
    `${AUTH_CODE_PREFIX}${code}`,
    JSON.stringify({ ...pending, app_user_id: appUserId }),
    { expirationTtl: AUTH_CODE_TTL }
  );

  const target = new URL(pending.redirect_uri);
  target.searchParams.set("code", code);
  if (pending.state) target.searchParams.set("state", pending.state);
  return target.toString();
}

/* -------------------------------------------------------------------------- */
/* /token                                                                      */
/* -------------------------------------------------------------------------- */

async function issueTokenPair(
  env: Env,
  appUserId: string,
  clientId: string,
  scope: string
): Promise<Response> {
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  const nowIso = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO mcp_tokens (token_hash, token_type, app_user_id, client_id, scope, expires_at, revoked, created_at)
       VALUES (?1, 'access', ?2, ?3, ?4, ?5, 0, ?6)`
    ).bind(
      await sha256Hex(accessToken),
      appUserId,
      clientId,
      scope,
      new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
      nowIso
    ),
    env.DB.prepare(
      `INSERT INTO mcp_tokens (token_hash, token_type, app_user_id, client_id, scope, expires_at, revoked, created_at)
       VALUES (?1, 'refresh', ?2, ?3, ?4, ?5, 0, ?6)`
    ).bind(
      await sha256Hex(refreshToken),
      appUserId,
      clientId,
      scope,
      new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
      nowIso
    ),
  ]);

  return json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope,
  });
}

export async function handleToken(env: Env, request: Request): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const grantType = form.get("grant_type");

  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    const codeVerifier = form.get("code_verifier") ?? "";
    const clientId = form.get("client_id") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";

    const key = `${AUTH_CODE_PREFIX}${code}`;
    const raw = code ? await env.OAUTH_KV.get(key) : null;
    if (!raw) return oauthError("invalid_grant", "Authorization code is invalid or expired.");
    await env.OAUTH_KV.delete(key); // codes are single-use

    const stored = JSON.parse(raw) as PendingAuthorization & { app_user_id: string };

    if (stored.client_id !== clientId) return oauthError("invalid_grant", "client_id mismatch.");
    if (redirectUri && stored.redirect_uri !== redirectUri) {
      return oauthError("invalid_grant", "redirect_uri mismatch.");
    }
    if (!codeVerifier) return oauthError("invalid_request", "code_verifier is required.");

    const challenge = await sha256Base64Url(codeVerifier);
    if (!timingSafeEqual(challenge, stored.code_challenge)) {
      return oauthError("invalid_grant", "PKCE verification failed.");
    }

    return issueTokenPair(env, stored.app_user_id, stored.client_id, stored.scope || "mcp");
  }

  if (grantType === "refresh_token") {
    const refreshToken = form.get("refresh_token") ?? "";
    const clientId = form.get("client_id") ?? "";
    if (!refreshToken) return oauthError("invalid_request", "refresh_token is required.");

    const hash = await sha256Hex(refreshToken);
    const row = await env.DB.prepare(
      `SELECT app_user_id, client_id, scope FROM mcp_tokens
        WHERE token_hash = ?1 AND token_type = 'refresh' AND revoked = 0 AND expires_at > ?2`
    )
      .bind(hash, new Date().toISOString())
      .first<{ app_user_id: string; client_id: string; scope: string }>();

    if (!row) return oauthError("invalid_grant", "Refresh token is invalid or expired.");
    if (clientId && row.client_id !== clientId) return oauthError("invalid_grant", "client_id mismatch.");

    // Rotate: the presented refresh token cannot be reused.
    await env.DB.prepare(`UPDATE mcp_tokens SET revoked = 1 WHERE token_hash = ?1`).bind(hash).run();

    return issueTokenPair(env, row.app_user_id, row.client_id, row.scope);
  }

  return oauthError("unsupported_grant_type", "Supported grants: authorization_code, refresh_token.");
}

/* -------------------------------------------------------------------------- */
/* Bearer authentication for /mcp                                              */
/* -------------------------------------------------------------------------- */

export interface AuthenticatedUser {
  appUserId: string;
  clientId: string;
  scope: string;
}

export async function authenticateBearer(env: Env, request: Request): Promise<AuthenticatedUser | null> {
  const header = request.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;

  const row = await env.DB.prepare(
    `SELECT app_user_id, client_id, scope FROM mcp_tokens
      WHERE token_hash = ?1 AND token_type = 'access' AND revoked = 0 AND expires_at > ?2`
  )
    .bind(await sha256Hex(match[1].trim()), new Date().toISOString())
    .first<{ app_user_id: string; client_id: string; scope: string }>();

  if (!row) return null;
  return { appUserId: row.app_user_id, clientId: row.client_id, scope: row.scope };
}

export function unauthorizedResponse(env: Env, request: Request): Response {
  const base = baseUrl(env, request);
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Authentication required. Complete the OAuth flow to use this MCP server." },
      id: null,
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer realm="mcp", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
        "Access-Control-Allow-Origin": "*",
      },
    }
  );
}

/* -------------------------------------------------------------------------- */
/* Browser session cookie (for the /account dashboard)                         */
/* -------------------------------------------------------------------------- */

const SESSION_COOKIE = "gg_session";

export async function createSessionCookie(env: Env, appUserId: string): Promise<string> {
  const payload = JSON.stringify({ u: appUserId, exp: Date.now() + SESSION_TTL_SECONDS * 1000 });
  const encoded = btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const signature = await hmacSign(encoded, env.MCP_COOKIE_ENCRYPTION_KEY);
  return `${SESSION_COOKIE}=${encoded}.${signature}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export async function readSession(env: Env, request: Request): Promise<string | null> {
  const cookies = request.headers.get("Cookie") ?? "";
  const match = cookies.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
  if (!match) return null;

  const [encoded, signature] = match[1].split(".");
  if (!encoded || !signature) return null;
  if (!(await hmacVerify(encoded, signature, env.MCP_COOKIE_ENCRYPTION_KEY))) return null;

  try {
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4)));
    if (!payload?.u || typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
    return payload.u as string;
  } catch {
    return null;
  }
}
