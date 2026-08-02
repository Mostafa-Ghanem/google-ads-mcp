import type { Env } from "../types/env";
import { randomId } from "../crypto/aes-gcm";

export interface AppUserRow {
  id: string;
  email: string;
  display_name: string | null;
}

export interface GoogleConnectionRow {
  id: string;
  app_user_id: string;
  google_subject: string;
  google_email: string | null;
  encrypted_refresh_token: string;
  token_key_version: number;
  scopes: string;
  status: "ACTIVE" | "REVOKED" | "ERROR";
}

export interface GoogleAdsAccountRow {
  app_user_id: string;
  google_connection_id: string;
  customer_id: string;
  descriptive_name: string | null;
  currency_code: string | null;
  time_zone: string | null;
  account_status: string | null;
  is_manager: number;
  can_query_metrics: number;
  direct_access: number;
  login_customer_id: string | null;
  manager_customer_id: string | null;
  hierarchy_level: number | null;
  last_discovered_at: string;
}

const now = () => new Date().toISOString();

/* -------------------------------------------------------------------------- */
/* Users                                                                       */
/* -------------------------------------------------------------------------- */

export async function upsertAppUser(env: Env, email: string, displayName: string | null): Promise<AppUserRow> {
  const existing = await env.DB.prepare(`SELECT id, email, display_name FROM app_users WHERE email = ?1`)
    .bind(email)
    .first<AppUserRow>();

  if (existing) {
    await env.DB.prepare(`UPDATE app_users SET display_name = ?2, updated_at = ?3 WHERE id = ?1`)
      .bind(existing.id, displayName, now())
      .run();
    return { ...existing, display_name: displayName };
  }

  const id = randomId();
  await env.DB.prepare(
    `INSERT INTO app_users (id, email, display_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)`
  )
    .bind(id, email, displayName, now())
    .run();
  return { id, email, display_name: displayName };
}

export async function getAppUser(env: Env, appUserId: string): Promise<AppUserRow | null> {
  return env.DB.prepare(`SELECT id, email, display_name FROM app_users WHERE id = ?1`)
    .bind(appUserId)
    .first<AppUserRow>();
}

/* -------------------------------------------------------------------------- */
/* Google connections                                                          */
/* -------------------------------------------------------------------------- */

export async function upsertGoogleConnection(
  env: Env,
  input: {
    appUserId: string;
    googleSubject: string;
    googleEmail: string | null;
    encryptedRefreshToken: string;
    scopes: string;
  }
): Promise<GoogleConnectionRow> {
  const existing = await env.DB.prepare(
    `SELECT * FROM google_connections WHERE app_user_id = ?1 AND google_subject = ?2`
  )
    .bind(input.appUserId, input.googleSubject)
    .first<GoogleConnectionRow>();

  if (existing) {
    await env.DB.prepare(
      `UPDATE google_connections
         SET encrypted_refresh_token = ?2, google_email = ?3, scopes = ?4, status = 'ACTIVE', updated_at = ?5
       WHERE id = ?1`
    )
      .bind(existing.id, input.encryptedRefreshToken, input.googleEmail, input.scopes, now())
      .run();
    return {
      ...existing,
      encrypted_refresh_token: input.encryptedRefreshToken,
      google_email: input.googleEmail,
      scopes: input.scopes,
      status: "ACTIVE",
    };
  }

  const id = randomId();
  await env.DB.prepare(
    `INSERT INTO google_connections
       (id, app_user_id, google_subject, google_email, encrypted_refresh_token, token_key_version, scopes, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, 'ACTIVE', ?7, ?7)`
  )
    .bind(
      id,
      input.appUserId,
      input.googleSubject,
      input.googleEmail,
      input.encryptedRefreshToken,
      input.scopes,
      now()
    )
    .run();

  return {
    id,
    app_user_id: input.appUserId,
    google_subject: input.googleSubject,
    google_email: input.googleEmail,
    encrypted_refresh_token: input.encryptedRefreshToken,
    token_key_version: 1,
    scopes: input.scopes,
    status: "ACTIVE",
  };
}

export async function getActiveConnection(env: Env, appUserId: string): Promise<GoogleConnectionRow | null> {
  return env.DB.prepare(
    `SELECT * FROM google_connections
      WHERE app_user_id = ?1 AND status = 'ACTIVE'
      ORDER BY updated_at DESC LIMIT 1`
  )
    .bind(appUserId)
    .first<GoogleConnectionRow>();
}

export async function deleteConnection(env: Env, appUserId: string): Promise<void> {
  // Accounts cascade through the FK, but D1 needs foreign_keys pragma support,
  // so delete explicitly to be certain nothing is orphaned.
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM google_ads_accounts WHERE app_user_id = ?1`).bind(appUserId),
    env.DB.prepare(`DELETE FROM google_connections WHERE app_user_id = ?1`).bind(appUserId),
  ]);
}

/* -------------------------------------------------------------------------- */
/* Google Ads accounts                                                         */
/* -------------------------------------------------------------------------- */

export async function replaceAccounts(
  env: Env,
  appUserId: string,
  connectionId: string,
  rows: Omit<GoogleAdsAccountRow, "app_user_id" | "google_connection_id" | "last_discovered_at">[]
): Promise<void> {
  const timestamp = now();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`DELETE FROM google_ads_accounts WHERE app_user_id = ?1 AND google_connection_id = ?2`).bind(
      appUserId,
      connectionId
    ),
  ];

  for (const row of rows) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO google_ads_accounts
           (app_user_id, google_connection_id, customer_id, descriptive_name, currency_code, time_zone,
            account_status, is_manager, can_query_metrics, direct_access, login_customer_id,
            manager_customer_id, hierarchy_level, last_discovered_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`
      ).bind(
        appUserId,
        connectionId,
        row.customer_id,
        row.descriptive_name,
        row.currency_code,
        row.time_zone,
        row.account_status,
        row.is_manager,
        row.can_query_metrics,
        row.direct_access,
        row.login_customer_id,
        row.manager_customer_id,
        row.hierarchy_level,
        timestamp
      )
    );
  }

  await env.DB.batch(statements);
}

export async function listAccounts(env: Env, appUserId: string): Promise<GoogleAdsAccountRow[]> {
  const result = await env.DB.prepare(
    `SELECT * FROM google_ads_accounts WHERE app_user_id = ?1 ORDER BY is_manager ASC, descriptive_name ASC`
  )
    .bind(appUserId)
    .all<GoogleAdsAccountRow>();
  return result.results ?? [];
}

/* -------------------------------------------------------------------------- */
/* Rate limiting                                                               */
/* -------------------------------------------------------------------------- */

export interface RateLimitVerdict {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Fixed-window counter kept in D1. Windows are aligned to `windowSeconds`
 * boundaries so the bucket key itself carries the window and old rows are
 * simply overwritten.
 */
export async function consumeRateLimit(
  env: Env,
  key: string,
  limit: number,
  windowSeconds: number
): Promise<RateLimitVerdict> {
  const nowMs = Date.now();
  const windowStart = Math.floor(nowMs / (windowSeconds * 1000)) * windowSeconds * 1000;
  const bucketKey = `${key}:${windowStart}`;
  const iso = new Date(windowStart).toISOString();

  await env.DB.prepare(
    `INSERT INTO tool_rate_limits (bucket_key, window_started_at, request_count, updated_at)
     VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(bucket_key) DO UPDATE SET request_count = request_count + 1, updated_at = ?3`
  )
    .bind(bucketKey, iso, new Date(nowMs).toISOString())
    .run();

  const row = await env.DB.prepare(`SELECT request_count FROM tool_rate_limits WHERE bucket_key = ?1`)
    .bind(bucketKey)
    .first<{ request_count: number }>();

  const count = row?.request_count ?? 1;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowSeconds * 1000 - nowMs) / 1000));

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds,
  };
}

/** Best-effort cleanup of expired bookkeeping rows. */
export async function pruneExpired(env: Env): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM tool_rate_limits WHERE updated_at < ?1`).bind(cutoff),
    env.DB.prepare(`DELETE FROM pending_confirmations WHERE expires_at < ?1`).bind(new Date().toISOString()),
    env.DB.prepare(`DELETE FROM mcp_tokens WHERE expires_at < ?1`).bind(new Date().toISOString()),
  ]);
}
