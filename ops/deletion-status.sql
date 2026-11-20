-- Read-only. Run against the USERS database: wrangler d1 execute interviewsyntax-users --remote --file ops/deletion-status.sql
-- Every row is a deletion that has not finished. "stuck" = retries exhausted (8); the cron no longer tries.
SELECT id,
       deleting_at,
       deletion_attempts,
       deletion_next_at,
       CASE WHEN deletion_attempts >= 8 THEN 'stuck' ELSE 'retrying' END AS state
FROM users
WHERE deleting_at IS NOT NULL
ORDER BY deleting_at;
