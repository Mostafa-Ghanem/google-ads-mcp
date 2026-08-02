import type { Env } from "../types/env";
import type { ToolResult } from "../types/tool-results";
import { AppError, toErrorEnvelope } from "../google-ads/errors";
import { getActiveConnection, type GoogleConnectionRow } from "../db/repositories";
import { getAccessToken } from "../auth/token-store";
import { resolveAccountContext, withPermissionRetry } from "../google-ads/account-resolver";
import { syncAccounts } from "../google-ads/account-discovery";
import { logAudit, summarize } from "../db/audit";
import { enforceRateLimit, riskFor } from "./permissions";
import { requireConfirmation } from "./confirmations";
import { assertRiskConsistency, getTool, toolListPayload } from "./tools";
import type { ToolRuntime } from "./tools/shared";

export const SERVER_INFO = {
  name: "grenada-google-ads-mcp",
  title: "Grenada Google Ads MCP",
  version: "1.0.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const INSTRUCTIONS = `Google Ads connector for ${SERVER_INFO.title}.

Rules this server enforces, so you do not have to guess:
- Never ask the user for an MCC or login_customer_id. Pass only customer_id; the manager account is resolved internally.
- Start with list_google_ads_customers and use an account where can_query_metrics is true. Manager accounts cannot return metrics.
- Campaigns, ad groups, ads and keywords are created PAUSED. Nothing spends until enable_google_ads_campaign is called.
- High-risk tools answer with CONFIRMATION_REQUIRED and a confirmation_token. Show the summary to the user, and only resend the identical call with the token once they explicitly approve.
- Money is returned as micros plus the account currency plus a formatted value. 1 currency unit = 1,000,000 micros.`;

/* -------------------------------------------------------------------------- */
/* JSON-RPC plumbing                                                           */
/* -------------------------------------------------------------------------- */

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: "2.0" as const, id: id ?? null, result };
}

function rpcError(id: string | number | null | undefined, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0" as const, id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

function notConnected(): AppError {
  return new AppError({
    code: "GOOGLE_NOT_CONNECTED",
    message: "No Google Ads account is connected for this user.",
    suggestedAction: "Open /google/connect in a browser and grant access, then retry.",
    httpStatus: 412,
  });
}

/** MCP tool payload: human-readable text plus the machine-readable envelope. */
function toolContent(envelope: ToolResult, isError: boolean) {
  return {
    content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
    isError,
  };
}

/* -------------------------------------------------------------------------- */
/* Tool execution                                                              */
/* -------------------------------------------------------------------------- */

async function buildRuntime(
  env: Env,
  appUserId: string,
  connection: GoogleConnectionRow | null,
  toolName: string,
  args: Record<string, unknown>,
  collected: { resources: string[]; loginCustomerIdUsed?: string; customerId?: string }
): Promise<ToolRuntime> {
  let cachedToken: string | undefined;

  const requireConnection = (): GoogleConnectionRow => {
    if (!connection) throw notConnected();
    return connection;
  };

  const runtime: ToolRuntime = {
    env,
    appUserId,
    connection,
    async accessToken() {
      if (!cachedToken) cachedToken = await getAccessToken(env, requireConnection());
      return cachedToken;
    },
    async resolveAccount(customerId, options) {
      const context = await resolveAccountContext(env.DB, appUserId, customerId as string, options);
      collected.customerId = context.customerId;
      return context;
    },
    async resync() {
      await syncAccounts(env, appUserId, requireConnection(), await runtime.accessToken());
    },
    recordResources(names) {
      collected.resources.push(...names);
    },
    setLoginCustomerIdUsed(value) {
      collected.loginCustomerIdUsed = value;
    },
    async confirm(summaryText, preview, customerId) {
      await requireConfirmation(env, {
        appUserId,
        toolName,
        customerId: customerId ?? collected.customerId ?? null,
        args,
        summary: summaryText,
        preview,
      });
    },
  };

  return runtime;
}

export async function callTool(
  env: Env,
  appUserId: string,
  toolName: string,
  rawArgs: unknown
): Promise<{ envelope: ToolResult; isError: boolean }> {
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  const risk = riskFor(toolName);
  const collected: { resources: string[]; loginCustomerIdUsed?: string; customerId?: string } = { resources: [] };

  try {
    const tool = getTool(toolName);
    if (!tool) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: `Unknown tool: ${toolName}`,
        suggestedAction: "Call tools/list to see the available tools.",
        httpStatus: 404,
      });
    }

    await enforceRateLimit(env, appUserId, toolName);

    const needsGoogle = tool.requiresGoogleAccount !== false;
    const connection = await getActiveConnection(env, appUserId);
    if (!connection && needsGoogle) throw notConnected();

    const runtime = await buildRuntime(env, appUserId, connection, toolName, args, collected);

    // HIGH-risk tools are gated before the handler can touch Google at all.
    if (tool.risk === "HIGH") {
      const described = tool.confirmationSummary
        ? await tool.confirmationSummary(args, runtime)
        : { summary: `Confirm the high-risk operation ${toolName}.`, preview: undefined, customerId: undefined };

      await requireConfirmation(env, {
        appUserId,
        toolName,
        customerId: described.customerId ?? collected.customerId ?? null,
        args,
        summary: described.summary,
        preview: described.preview,
      });
    }

    const result = await withPermissionRetry(
      env,
      appUserId,
      () => runtime.resync(),
      () => tool.handler(args, runtime)
    );

    if (tool.risk !== "LOW") {
      await logAudit(env, {
        appUserId,
        googleConnectionId: connection?.id ?? null,
        customerId: collected.customerId ?? null,
        loginCustomerIdUsed: collected.loginCustomerIdUsed ?? null,
        toolName,
        riskLevel: tool.risk,
        requestSummary: summarize(toolName, args),
        resourceNames: collected.resources,
        resultStatus: "SUCCESS",
      });
    }

    return { envelope: { success: true, ...result }, isError: false };
  } catch (error) {
    const envelope = toErrorEnvelope(error);

    if (risk !== "LOW") {
      await logAudit(env, {
        appUserId,
        customerId: collected.customerId ?? null,
        loginCustomerIdUsed: collected.loginCustomerIdUsed ?? null,
        toolName,
        riskLevel: risk,
        requestSummary: summarize(toolName, args),
        resultStatus: envelope.error.code === "CONFIRMATION_REQUIRED" ? "BLOCKED" : "ERROR",
        errorCode: envelope.error.code,
      });
    }

    return { envelope, isError: true };
  }
}

/* -------------------------------------------------------------------------- */
/* MCP method dispatch                                                         */
/* -------------------------------------------------------------------------- */

export async function handleJsonRpc(
  env: Env,
  appUserId: string,
  message: JsonRpcRequest
): Promise<object | null> {
  const { method, id, params } = message;

  switch (method) {
    case "initialize": {
      const requested = (params?.protocolVersion as string) ?? DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }

    // Notifications carry no id and expect no response body.
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      assertRiskConsistency();
      return rpcResult(id, { tools: toolListPayload() });

    case "tools/call": {
      const name = String(params?.name ?? "");
      const { envelope, isError } = await callTool(env, appUserId, name, params?.arguments);
      return rpcResult(id, toolContent(envelope, isError));
    }

    case "resources/list":
      return rpcResult(id, { resources: [] });

    case "prompts/list":
      return rpcResult(id, { prompts: [] });

    default:
      if (method.startsWith("notifications/")) return null;
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
