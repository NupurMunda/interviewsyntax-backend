-- Read-only. Run against the USERS database: wrangler d1 execute interviewsyntax-users --remote --file ops/sessions-status.sql
-- "waiting_for_purge" should stay small: the 15-minute cron removes expired rows (up to 5,000 per run). A number that keeps
-- growing means the purge is failing (look for purge_failed in the logs). Expired rows never authenticate either way.
SELECT COUNT(*) AS sessions,
       SUM(CASE WHEN expires_at <= CAST(strftime('%s', 'now') AS INTEGER) * 1000 THEN 1 ELSE 0 END) AS waiting_for_purge,
       COUNT(DISTINCT user_id) AS people_signed_in,
       (SELECT COUNT(*) FROM oauth_attempts WHERE expires_at <= CAST(strftime('%s', 'now') AS INTEGER) * 1000) AS attempts_waiting_for_purge
FROM sessions;
