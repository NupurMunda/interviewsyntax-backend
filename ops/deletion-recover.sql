-- Resume deletions whose retries were exhausted. Run it AFTER fixing the cause (see docs/DELETION-RECOVERY.md),
-- against the USERS database: wrangler d1 execute interviewsyntax-users --remote --file ops/deletion-recover.sql
-- It only clears the retry counter and backoff. The next cron run (within 15 minutes) performs the deletion itself,
-- so the ledger rules in src/deletion.ts always apply. Nothing is deleted by this file.
UPDATE users SET deletion_attempts = 0, deletion_next_at = NULL WHERE deleting_at IS NOT NULL AND deletion_attempts >= 8;
