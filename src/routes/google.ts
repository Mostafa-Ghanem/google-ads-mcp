import type { Env } from "../types/env";
import { baseUrl, GOOGLE_OAUTH_SCOPES } from "../types/env";
import { randomToken } from "../crypto/aes-gcm";
import {
  buildGoogleAuthUrl,
  exchangeCodeForTokens,
  fetchGoogleUserInfo,
  revokeGoogleToken,
} from "../auth/google-oauth";
import { getAccessToken, invalidateAccessToken, storeRefreshToken } from "../auth/token-store";
import {
  clearSessionCookie,
  createSessionCookie,
  issueAuthorizationCode,
  readSession,
  takePendingAuthorization,
} from "../auth/mcp-oauth";
import { deleteConnection, getActiveConnection, upsertAppUser, upsertGoogleConnection } from "../db/repositories";
import { syncAccounts } from "../google-ads/account-discovery";

const STATE_PREFIX = "gstate:";
const STATE_TTL = 900;

interface FlowState {
  mode: "connect" | "mcp";
  /** Key of the pending MCP authorization request, for mode === "mcp". */
  mcpKey?: string;
}

export function googleRedirectUri(env: Env, request: Request): string {
  return `${baseUrl(env, request)}/google/callback`;
}

/** Kick off the Google consent flow and remember why we started it. */
export async function startGoogleFlow(env: Env, request: Request, flow: FlowState): Promise<Response> {
  const state = randomToken(24);
  await env.OAUTH_KV.put(`${STATE_PREFIX}${state}`, JSON.stringify(flow), { expirationTtl: STATE_TTL });

  return Response.redirect(buildGoogleAuthUrl(env, googleRedirectUri(env, request), state), 302);
}

function errorPage(message: string, status = 400): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Connection failed</title>
     <body style="font:16px system-ui;max-width:640px;margin:80px auto;padding:0 24px">
     <h1 style="font-size:22px">Connection failed</h1>
     <p>${message.replace(/[<>&]/g, "")}</p>
     <p><a href="/">Back to the home page</a></p></body>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

/**
 * Google OAuth callback. Serves both layers:
 * - `connect` finishes a browser-initiated link and drops a session cookie.
 * - `mcp` finishes an MCP client's /authorize and issues its auth code.
 */
export async function handleGoogleCallback(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);

  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    return errorPage(`Google reported: ${oauthError}. No data was stored.`);
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return errorPage("Missing code or state in the callback.");

  // CSRF: the state must match one we created, and it is single-use.
  const stateKey = `${STATE_PREFIX}${state}`;
  const rawFlow = await env.OAUTH_KV.get(stateKey);
  if (!rawFlow) return errorPage("This authorization link has expired or was already used. Please start again.");
  await env.OAUTH_KV.delete(stateKey);

  const flow = JSON.parse(rawFlow) as FlowState;

  const tokens = await exchangeCodeForTokens(env, code, googleRedirectUri(env, request));
  if (!tokens.refresh_token) {
    return errorPage(
      "Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and connect again."
    );
  }

  const profile = await fetchGoogleUserInfo(tokens.access_token);
  const email = profile.email ?? `${profile.sub}@google-user.local`;

  const user = await upsertAppUser(env, email, profile.name ?? null);
  const connection = await upsertGoogleConnection(env, {
    appUserId: user.id,
    googleSubject: profile.sub,
    googleEmail: profile.email ?? null,
    encryptedRefreshToken: await storeRefreshToken(env, tokens.refresh_token),
    scopes: tokens.scope || GOOGLE_OAUTH_SCOPES,
  });

  // Populate the account map straight away. A failure here (for example a
  // developer token still pending approval) must not break the connection.
  try {
    await syncAccounts(env, user.id, connection, tokens.access_token);
  } catch {
    /* the user can retry from /account */
  }

  if (flow.mode === "mcp" && flow.mcpKey) {
    const pending = await takePendingAuthorization(env, flow.mcpKey);
    if (!pending) return errorPage("The MCP authorization request expired. Please retry from your MCP client.");

    const redirectTo = await issueAuthorizationCode(env, pending, user.id);
    return new Response(null, {
      status: 302,
      headers: { Location: redirectTo, "Set-Cookie": await createSessionCookie(env, user.id) },
    });
  }

  return new Response(null, {
    status: 302,
    headers: { Location: "/account", "Set-Cookie": await createSessionCookie(env, user.id) },
  });
}

export async function handleDisconnect(env: Env, request: Request): Promise<Response> {
  const appUserId = await readSession(env, request);
  if (!appUserId) return new Response(null, { status: 302, headers: { Location: "/" } });

  const connection = await getActiveConnection(env, appUserId);
  if (connection) {
    try {
      // Revoke at Google first so the grant disappears from their account too.
      const accessToken = await getAccessToken(env, connection);
      await revokeGoogleToken(accessToken);
    } catch {
      /* revocation is best effort */
    }
    await invalidateAccessToken(env, connection.id);
  }

  await deleteConnection(env, appUserId);
  await env.DB.prepare(`UPDATE mcp_tokens SET revoked = 1 WHERE app_user_id = ?1`).bind(appUserId).run();

  return new Response(null, {
    status: 302,
    headers: { Location: "/", "Set-Cookie": clearSessionCookie() },
  });
}

export async function handleRefreshAccounts(env: Env, request: Request): Promise<Response> {
  const appUserId = await readSession(env, request);
  if (!appUserId) return new Response(null, { status: 302, headers: { Location: "/" } });

  const connection = await getActiveConnection(env, appUserId);
  if (!connection) return new Response(null, { status: 302, headers: { Location: "/account" } });

  try {
    await syncAccounts(env, appUserId, connection, await getAccessToken(env, connection));
  } catch (error) {
    return errorPage(`Account discovery failed: ${(error as Error).message}`, 502);
  }

  return new Response(null, { status: 302, headers: { Location: "/account" } });
}
