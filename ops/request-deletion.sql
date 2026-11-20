-- Operator-assisted account deletion, used while self-service deletion is off (SELF_SERVICE_DELETE).
-- It only MARKS the account as deleting; the 15-minute cron then runs the normal deletion steps, so the ledger rules
-- in src/deletion.ts always apply and nothing is deleted by hand.
-- The person gives you their reference (shown in their account menu, from GET /v1/me "ref").
-- Run against the USERS database, replacing the placeholder:
--   wrangler d1 execute interviewsyntax-users --remote --command "<the statement below with the reference filled in>"
-- Then run ops/deletion-status.sql until it returns no rows.
UPDATE users SET deleting_at = COALESCE(deleting_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000) WHERE public_ref = 'REPLACE-WITH-REFERENCE';
