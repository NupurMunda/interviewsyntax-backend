-- Signs ONE person out everywhere (lost device, support request). Their progress is untouched.
-- The person gives you their reference (shown in their account menu). Run against the USERS database, replacing the placeholder:
--   wrangler d1 execute interviewsyntax-users --remote --command "<the statement below with the reference filled in>"
-- Takes effect on their next request: the session row is gone, so the cookie no longer matches anything.
DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE public_ref = 'REPLACE-WITH-REFERENCE');
