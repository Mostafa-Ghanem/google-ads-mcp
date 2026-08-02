import type { Env } from "./types/env";
import { baseUrl } from "./types/env";
import {
  authenticateBearer,
  authorizationServerMetadata,
  handleAuthorize,
  handleRegister,
  handleToken,
  protectedResourceMetadata,
  unauthorizedResponse,
} from "./auth/mcp-oauth";
import { handleJsonRpc } from "./mcp/server";
import { accountPage, dataDeletionPage, healthResponse, homePage, notFound, privacyPage, termsPage } from "./routes/pages";
import { handleDisconnect, handleGoogleCallback, handleRefreshAccounts, startGoogleFlow } from "./routes/google";
import { pruneExpired } from "./db/repositories";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS },
  });
}

/** POST /mcp — the Streamable HTTP endpoint. Stateless: one request, one response. */
async function handleMcp(env: Env, request: Request, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "GET") {
    // Server-initiated SSE streams are not used by this server.
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, DELETE", ...CORS_HEADERS } });
  }
  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST", ...CORS_HEADERS } });
  }

  const auth = await authenticateBearer(env, request);
  if (!auth) return unauthorizedResponse(env, request);

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const messages = Array.isArray(payload) ? payload : [payload];
  const responses: object[] = [];

  for (const message of messages) {
    const response = await handleJsonRpc(env, auth.appUserId, message as any);
    if (response) responses.push(response);
  }

  // Opportunistic housekeeping, off the response path.
  ctx.waitUntil(pruneExpired(env).catch(() => undefined));

  // Notifications only: nothing to return.
  if (!responses.length) return new Response(null, { status: 202, headers: CORS_HEADERS });

  return jsonResponse(Array.isArray(payload) ? responses : responses[0]);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      switch (true) {
        /* ---------------- Public pages ---------------- */
        case path === "/" && request.method === "GET":
          return homePage(env, request);
        case path === "/health":
          return healthResponse(env);
        case path === "/privacy":
          return privacyPage(env);
        case path === "/terms":
          return termsPage(env);
        case path === "/data-deletion":
          return dataDeletionPage(env);
        case path === "/account":
          return accountPage(env, request);

        /* ---------------- MCP OAuth (layer 1) ---------------- */
        case path === "/.well-known/oauth-authorization-server" ||
          path.startsWith("/.well-known/oauth-authorization-server/"):
          return authorizationServerMetadata(env, request);

        case path === "/.well-known/oauth-protected-resource" ||
          path.startsWith("/.well-known/oauth-protected-resource/"):
          return protectedResourceMetadata(env, request);

        case path === "/register" && request.method === "POST":
          return handleRegister(env, request);

        case path === "/authorize" && request.method === "GET": {
          const decision = await handleAuthorize(env, request);
          if ("error" in decision) return decision.error;
          // Identity comes from Google, which also grants the Ads scope.
          return startGoogleFlow(env, request, { mode: "mcp", mcpKey: decision.ok.stateKey });
        }

        case path === "/token" && request.method === "POST":
          return handleToken(env, request);

        /* ---------------- Google OAuth (layer 2) ---------------- */
        case path === "/google/connect" && request.method === "GET":
          return startGoogleFlow(env, request, { mode: "connect" });
        case path === "/google/callback" && request.method === "GET":
          return handleGoogleCallback(env, request);
        case path === "/google/disconnect" && request.method === "POST":
          return handleDisconnect(env, request);
        case path === "/google/refresh-accounts" && request.method === "POST":
          return handleRefreshAccounts(env, request);

        /* ---------------- MCP ---------------- */
        case path === "/mcp":
          return handleMcp(env, request, ctx);

        default:
          return notFound();
      }
    } catch (error) {
      // Never leak a stack trace to the caller.
      console.error("unhandled_request_error", {
        path,
        method: request.method,
        name: (error as Error)?.name,
        message: (error as Error)?.message,
      });
      return jsonResponse(
        {
          success: false,
          error: {
            code: "INTERNAL_ERROR",
            message: "An unexpected internal error occurred.",
            retryable: true,
            suggested_action: `Retry shortly. If it persists contact ${env.SUPPORT_EMAIL}.`,
          },
        },
        500
      );
    }
  },
};

export { baseUrl };
