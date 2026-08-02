-- Grenada Google Ads MCP — initial Cloudflare D1 schema.

CREATE TABLE IF NOT EXISTS app_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  display_name TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_email ON app_users(email);

CREATE TABLE IF NOT EXISTS google_connections (
  id TEXT PRIMARY KEY,
  app_user_id TEXT NOT NULL,
  google_subject TEXT NOT NULL,
  google_email TEXT,
  encrypted_refresh_token TEXT NOT NULL,
  token_key_version INTEGER NOT NULL DEFAULT 1,
  scopes TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'REVOKED', 'ERROR')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(app_user_id, google_subject),
  FOREIGN KEY (app_user_id) REFERENCES app_users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS google_ads_accounts (
  app_user_id TEXT NOT NULL,
  google_connection_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  descriptive_name TEXT,
  currency_code TEXT,
  time_zone TEXT,
  account_status TEXT,
  is_manager INTEGER NOT NULL DEFAULT 0 CHECK (is_manager IN (0,1)),
  can_query_metrics INTEGER NOT NULL DEFAULT 0 CHECK (can_query_metrics IN (0,1)),
  direct_access INTEGER NOT NULL DEFAULT 0 CHECK (direct_access IN (0,1)),
  login_customer_id TEXT,
  manager_customer_id TEXT,
  hierarchy_level INTEGER,
  last_discovered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app_user_id, google_connection_id, customer_id),
  FOREIGN KEY (app_user_id) REFERENCES app_users(id) ON DELETE CASCADE,
  FOREIGN KEY (google_connection_id) REFERENCES google_connections(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ads_accounts_customer
  ON google_ads_accounts(customer_id);

CREATE INDEX IF NOT EXISTS idx_ads_accounts_user_leaf
  ON google_ads_accounts(app_user_id, can_query_metrics);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  app_user_id TEXT,
  code_verifier_encrypted TEXT,
  redirect_uri TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS pending_confirmations (
  id TEXT PRIMARY KEY,
  app_user_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  customer_id TEXT,
  payload_hash TEXT NOT NULL,
  human_summary TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (app_user_id) REFERENCES app_users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  app_user_id TEXT NOT NULL,
  google_connection_id TEXT,
  customer_id TEXT,
  login_customer_id_used TEXT,
  tool_name TEXT NOT NULL,
  risk_level TEXT NOT NULL
    CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH')),
  request_summary TEXT,
  resource_names TEXT,
  google_request_id TEXT,
  result_status TEXT NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (app_user_id) REFERENCES app_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_audit_user_created
  ON audit_logs(app_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tool_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------------
-- MCP authorization server (layer 1: MCP client <-> Worker)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS mcp_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL DEFAULT 'authorization_code refresh_token',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  token_hash TEXT PRIMARY KEY,
  token_type TEXT NOT NULL CHECK (token_type IN ('access', 'refresh')),
  app_user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'mcp',
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (app_user_id) REFERENCES app_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user
  ON mcp_tokens(app_user_id, token_type);
