-- Recounts the question totals the dashboard shows (table content_totals). The export (scripts/export-d1.mjs) already does
-- this as part of every full load, so you only need it after editing `resources` or `sources` by hand, or after a partial load
-- that changed which questions are visible. If it is forgotten the dashboard's "x of N" is stale; it is never unsafe.
-- Run against the CONTENT database: wrangler d1 execute roundwise-db --remote --file ops/refresh-content-totals.sql
DELETE FROM content_totals;
INSERT INTO content_totals (category, n)
  SELECT r.category AS category, COUNT(*) AS n FROM resources r JOIN sources s ON s.id = r.source_id
  WHERE s.display_mode IN ('full','link') AND r.category IN ('leetcode','ai','hld','system-design') GROUP BY r.category;
