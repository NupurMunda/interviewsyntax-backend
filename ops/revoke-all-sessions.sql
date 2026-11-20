-- Signs EVERYONE out (suspected session leak, after restoring the users database, before rotating secrets).
-- Progress and accounts are untouched; people sign in with Google again. Run against the USERS database:
--   wrangler d1 execute interviewsyntax-users --remote --file ops/revoke-all-sessions.sql
-- Unfinished sign-ins are cleared too so nobody completes a flow that started before the incident.
DELETE FROM sessions;
DELETE FROM oauth_attempts;
