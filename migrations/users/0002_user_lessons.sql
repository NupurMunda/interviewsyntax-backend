-- Progress through the System Design Foundations course (the lessons live in the website, not in a database, so a lesson is named by
-- its slug and checked against a fixed list in src/user/lesson-slugs.ts). Same rule as user_progress: a missing row is revision 0, and
-- a reset to "not started" is kept as a 'none' row so its revision survives. Additive: no existing table or row is touched.
CREATE TABLE user_lessons (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,   -- removed with the account, like every other row of a person
  lesson_slug TEXT NOT NULL CHECK (lesson_slug GLOB '[a-z0-9]*' AND length(lesson_slug) <= 81),
  status TEXT NOT NULL CHECK (status IN ('done', 'revisit', 'none')),
  rev INTEGER NOT NULL CHECK (rev >= 1),
  last_op TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, lesson_slug)
) WITHOUT ROWID;
