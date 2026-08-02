import type { Env } from "../types/env";
import { AppError } from "../google-ads/errors";
import { canonicalJson, randomId, sha256Hex } from "../crypto/aes-gcm";

const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

/** Hash the call arguments so a token cannot be reused for a different change. */
export async function payloadHash(toolName: string, args: Record<string, unknown>): Promise<string> {
  const { confirmation_token: _ignored, ...rest } = args;
  return sha256Hex(`${toolName}|${canonicalJson(rest)}`);
}

export interface ConfirmationRequest {
  appUserId: string;
  toolName: string;
  customerId?: string | null;
  args: Record<string, unknown>;
  summary: string;
  /** Extra context echoed back to the user before they confirm. */
  preview?: Record<string, unknown>;
}

/**
 * Two-phase confirmation for high-risk operations.
 *
 * First call (no `confirmation_token`) registers a pending confirmation and
 * throws CONFIRMATION_REQUIRED with the token and a human summary. The second
 * call must present that token together with byte-identical arguments; the
 * token is then consumed and cannot be replayed.
 */
export async function requireConfirmation(env: Env, req: ConfirmationRequest): Promise<void> {
  const token = typeof req.args.confirmation_token === "string" ? req.args.confirmation_token.trim() : "";
  const hash = await payloadHash(req.toolName, req.args);

  if (!token) {
    const id = randomId();
    await env.DB.prepare(
      `INSERT INTO pending_confirmations
         (id, app_user_id, tool_name, customer_id, payload_hash, human_summary, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
    )
      .bind(
        id,
        req.appUserId,
        req.toolName,
        req.customerId ?? null,
        hash,
        req.summary,
        new Date(Date.now() + CONFIRMATION_TTL_MS).toISOString(),
        new Date().toISOString()
      )
      .run();

    throw new AppError({
      code: "CONFIRMATION_REQUIRED",
      message: req.summary,
      retryable: false,
      suggestedAction:
        "Show this summary to the user. If they approve, call the same tool again with identical arguments plus confirmation_token.",
      httpStatus: 428,
      details: {
        confirmation_token: id,
        expires_in_seconds: CONFIRMATION_TTL_MS / 1000,
        review: req.preview ?? null,
      },
    });
  }

  const row = await env.DB.prepare(
    `SELECT id, app_user_id, tool_name, payload_hash, expires_at, consumed_at
       FROM pending_confirmations WHERE id = ?1`
  )
    .bind(token)
    .first<{
      id: string;
      app_user_id: string;
      tool_name: string;
      payload_hash: string;
      expires_at: string;
      consumed_at: string | null;
    }>();

  const reject = (message: string) =>
    new AppError({
      code: "CONFIRMATION_REQUIRED",
      message,
      retryable: false,
      suggestedAction: "Call the tool again without confirmation_token to obtain a fresh one.",
      httpStatus: 428,
    });

  if (!row) throw reject("Confirmation token is unknown.");
  if (row.app_user_id !== req.appUserId) throw reject("Confirmation token does not belong to this user.");
  if (row.tool_name !== req.toolName) throw reject("Confirmation token was issued for a different tool.");
  if (row.consumed_at) throw reject("Confirmation token has already been used.");
  if (new Date(row.expires_at).getTime() < Date.now()) throw reject("Confirmation token has expired.");
  if (row.payload_hash !== hash) throw reject("Arguments changed since the confirmation was requested.");

  // Consume atomically: the UPDATE only matches while consumed_at is still NULL.
  const consumed = await env.DB.prepare(
    `UPDATE pending_confirmations SET consumed_at = ?2 WHERE id = ?1 AND consumed_at IS NULL`
  )
    .bind(token, new Date().toISOString())
    .run();

  if (!consumed.meta.changes) {
    throw reject("Confirmation token has already been used.");
  }
}
