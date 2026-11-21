-- Rollback for migrations/users/0001_users.sql. DESTRUCTIVE: it deletes every account, session and progress row.
-- Only run it after an export (see docs/DELETION-RECOVERY.md and the runbook), and only against an empty or disposable
-- database. Kept outside migrations/users so that `wrangler d1 migrations apply` never runs it.
DROP TABLE activity_daily;
DROP TABLE user_activity;
DROP TABLE dashboard_budget;
DROP TABLE deletion_ledger;
DROP TABLE user_companies;
DROP TABLE user_progress;
DROP TABLE oauth_attempts;
DROP TABLE sessions;
DROP TABLE users;
