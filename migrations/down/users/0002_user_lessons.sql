-- Rollback for migrations/users/0002_user_lessons.sql. DESTRUCTIVE: it deletes every person's course progress.
-- Kept outside migrations/users so that `wrangler d1 migrations apply` never runs it.
DROP TABLE user_lessons;
