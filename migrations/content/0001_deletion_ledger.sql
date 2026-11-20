-- Content database (roundwise-db): the primary copy of the deletion ledger. It sits here, not in the users database,
-- so that restoring the users database can never roll it back. It is never served by any route and is not part of
-- the content export (scripts/export-d1.mjs only writes the content tables). Keyed hashes only, never an identifier.
-- Keep this table identical to the one in migrations/users/0001_users.sql (a test compares them).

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
