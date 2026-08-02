-- Feedback captured by the submit_feedback tool.
-- Kept local to this deployment; nothing is forwarded to a third party.

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  app_user_id TEXT NOT NULL,
  category TEXT NOT NULL
    CHECK (category IN ('BUG', 'FEATURE_REQUEST', 'QUESTION', 'OTHER')),
  tool_name TEXT,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (app_user_id) REFERENCES app_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at DESC);
