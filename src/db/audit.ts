import type { Env } from "../types/env";
import type { RiskLevel } from "../types/tool-results";
import { randomId } from "../crypto/aes-gcm";

export interface AuditEntry {
  appUserId: string;
  googleConnectionId?: string | null;
  customerId?: string | null;
  loginCustomerIdUsed?: string | null;
  toolName: string;
  riskLevel: RiskLevel;
  requestSummary?: string | null;
  resourceNames?: string[] | null;
  googleRequestId?: string | null;
  resultStatus: "SUCCESS" | "ERROR" | "BLOCKED";
  errorCode?: string | null;
}

/**
 * Keys that must never reach the audit log or any log line.
 * Used both for redaction and as the guard asserted by the security tests.
 */
export const FORBIDDEN_LOG_KEYS = [
  "access_token",
  "refresh_token",
  "developer_token",
  "developer-token",
  "client_secret",
  "authorization_code",
  "code_verifier",
  "id_token",
  "authorization",
];

/** Strip anything credential-shaped out of an object before it is persisted. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_LOG_KEYS.includes(key.toLowerCase())) {
        out[key] = "[redacted]";
      } else {
        out[key] = redact(entry, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/** Build a short, secret-free one-line summary of a tool call. */
export function summarize(toolName: string, args: Record<string, unknown>): string {
  const safe = redact({ ...args, confirmation_token: undefined }) as Record<string, unknown>;
  const json = JSON.stringify(safe);
  return `${toolName} ${json.length > 900 ? json.slice(0, 900) + "…" : json}`;
}

/** Write-path audit logging. Never throws into the caller's path. */
export async function logAudit(env: Env, entry: AuditEntry): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs
         (id, app_user_id, google_connection_id, customer_id, login_customer_id_used, tool_name,
          risk_level, request_summary, resource_names, google_request_id, result_status, error_code, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
    )
      .bind(
        randomId(),
        entry.appUserId,
        entry.googleConnectionId ?? null,
        entry.customerId ?? null,
        entry.loginCustomerIdUsed ?? null,
        entry.toolName,
        entry.riskLevel,
        entry.requestSummary ?? null,
        entry.resourceNames ? JSON.stringify(entry.resourceNames) : null,
        entry.googleRequestId ?? null,
        entry.resultStatus,
        entry.errorCode ?? null,
        new Date().toISOString()
      )
      .run();
  } catch {
    // Audit failures must not break the tool call; they are non-fatal.
  }
}
