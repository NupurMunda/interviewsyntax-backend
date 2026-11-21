-- Users database (interviewsyntax-users): accounts, sessions, progress, tracked companies and a replica of the
-- deletion ledger. Nothing here is public content. All timestamps are integer milliseconds since the epoch (UTC).

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,       -- never reused: a deleted account's id must not be handed to a new person
  public_ref TEXT NOT NULL UNIQUE,            -- random, opaque; keys the browser cache; not derived from anything
  google_sub TEXT NOT NULL UNIQUE,            -- Google's opaque account id; the only identity we keep
  created_at INTEGER NOT NULL,
  deleting_at INTEGER,                        -- set when deletion starts; such a user can no longer authenticate
  deletion_attempts INTEGER NOT NULL DEFAULT 0,
  deletion_next_at INTEGER
);
CREATE INDEX idx_users_deleting ON users(deleting_at) WHERE deleting_at IS NOT NULL;

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,                   -- SHA-256 of the cookie token; the token itself is never stored
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT,                                  -- shown in the menu; lives and dies with the session
  email TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  reauth_at INTEGER
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

CREATE TABLE oauth_attempts (
  state_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  next_path TEXT NOT NULL,
  intent TEXT NOT NULL CHECK (intent IN ('login', 'reauth')),
  session_hash TEXT,                          -- the session a reauth attempt belongs to
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_attempts_expires ON oauth_attempts(expires_at);
CREATE INDEX idx_attempts_session ON oauth_attempts(session_hash) WHERE session_hash IS NOT NULL;

-- A missing row is revision 0. A reset to "not started" is kept as a 'none' row so its revision survives.
CREATE TABLE user_progress (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_type TEXT NOT NULL CHECK (question_type IN ('company_dsa', 'ai', 'system_design')),
  question_id INTEGER NOT NULL CHECK (question_id > 0),   -- resources.id in the content database (permanent ids)
  status TEXT NOT NULL CHECK (status IN ('done', 'revisit', 'none')),
  rev INTEGER NOT NULL CHECK (rev >= 1),
  last_op TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, question_type, question_id)
) WITHOUT ROWID;
-- Lets maintenance find old 'none' tombstones without scanning every progress row.
CREATE INDEX idx_progress_tombstones ON user_progress(updated_at) WHERE status = 'none';

CREATE TABLE user_companies (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_slug TEXT NOT NULL CHECK (company_slug <> ''),
  tracked INTEGER NOT NULL CHECK (tracked IN (0, 1)),
  rev INTEGER NOT NULL CHECK (rev >= 1),
  last_op TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, company_slug)
) WITHOUT ROWID;

-- Replica of the deletion ledger that also lives in the content database. Keyed hashes only, never an identifier.
CREATE TABLE deletion_ledger (
  hmac TEXT NOT NULL,
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  deleted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'complete')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  PRIMARY KEY (hmac, key_version, deleted_at)
) WITHOUT ROWID;
CREATE INDEX idx_ledger_expires ON deletion_ledger(expires_at);
CREATE INDEX idx_ledger_pending ON deletion_ledger(status) WHERE status = 'pending';

-- Daily read budget for the dashboard, the one expensive request (src/user/budget.ts). One row per person per UTC day,
-- plus user_id 0 for the whole service, so one account (or all of them together) cannot use up the shared D1 allowance.
-- No foreign key on purpose: it must not cascade away or block anything, and the cron prunes old days.
CREATE TABLE dashboard_budget (
  day INTEGER NOT NULL,                 -- UTC day number (milliseconds since 1970 / 86,400,000)
  user_id INTEGER NOT NULL,             -- 0 = the whole service
  rows_read INTEGER NOT NULL CHECK (rows_read >= 0),
  PRIMARY KEY (day, user_id)
) WITHOUT ROWID;

-- Product analytics, kept deliberately small (docs/ANALYTICS.md). One row per person per UTC day on which they were active, with
-- four small counters. No names, emails, tokens, addresses or question content: only a day number and the opaque internal id.
-- The foreign key removes a person's rows with their account; idx_activity_user keeps that cascade from scanning the table.
-- After 13 months the cron folds a day into activity_daily (totals only, no ids) and deletes its per-person rows.
CREATE TABLE user_activity (
  day INTEGER NOT NULL,                       -- UTC day number (milliseconds since 1970 / 86,400,000)
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  marks_done INTEGER NOT NULL DEFAULT 0,      -- times the person set a question to Done that day
  marks_revisit INTEGER NOT NULL DEFAULT 0,
  companies_tracked INTEGER NOT NULL DEFAULT 0,
  dashboard_opens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
) WITHOUT ROWID;
CREATE INDEX idx_activity_user ON user_activity(user_id);

-- Anonymous daily totals. `registrations` is counted when an account is created, so it survives account deletion; the other
-- columns are filled when old per-person rows are folded in.
CREATE TABLE activity_daily (
  day INTEGER PRIMARY KEY,
  registrations INTEGER NOT NULL DEFAULT 0,
  active_users INTEGER NOT NULL DEFAULT 0,
  marks_done INTEGER NOT NULL DEFAULT 0,
  marks_revisit INTEGER NOT NULL DEFAULT 0,
  companies_tracked INTEGER NOT NULL DEFAULT 0,
  dashboard_opens INTEGER NOT NULL DEFAULT 0,
  dashboard_users INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
