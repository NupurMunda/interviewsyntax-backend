-- Free-tier read savings for the public content database (additive: one new table and one index; no existing row is changed).
--
-- company_dsa_counts: the number of visible coding questions per company, time window and difficulty ('*' = any), so a
-- company page reads one row for its total instead of walking every question the company has (about 7,000 rows read for
-- Google). A database loaded by scripts/export-d1.mjs already has it; this brings an older database up to date.
-- The Worker checks for the table and counts live when it is absent, so applying this is never required for correctness.
--
-- Cost of applying it: it writes about 3,400 rows for the table and about 37,000 index entries for the index (roughly 41,000
-- of the 100,000 rows the Free plan allows per day), so apply it on a day with little other write traffic. It reads about 75,000 rows.
-- Rollback: migrations/down/content/0002_company_counts.sql.

-- Safe to run again: it first drops what it creates, so a repeat or a retry after an interrupted run rebuilds the table (the Worker meanwhile uses the original queries).
DROP INDEX IF EXISTS idx_cr_company_window_freq;
DROP TABLE IF EXISTS company_dsa_counts;

CREATE TABLE company_dsa_counts (
  company_id INTEGER NOT NULL REFERENCES companies(id),
  "window" TEXT NOT NULL,
  level TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (company_id, "window", level)
) WITHOUT ROWID;

INSERT INTO company_dsa_counts (company_id, "window", level, n)
SELECT cr.company_id, cr."window", '*', COUNT(*)
FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
WHERE r.category IN ('leetcode') AND s.display_mode IN ('full','link')
GROUP BY cr.company_id, cr."window"
UNION ALL
SELECT cr.company_id, cr."window", r.level, COUNT(*)
FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
WHERE r.category IN ('leetcode') AND s.display_mode IN ('full','link') AND r.level IS NOT NULL
GROUP BY cr.company_id, cr."window", r.level;

CREATE INDEX idx_cr_company_window_freq ON company_resources(company_id, "window", frequency DESC, resource_id);
