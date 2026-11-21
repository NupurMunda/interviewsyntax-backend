-- Free-tier read savings for the signed-in dashboard (additive: one new table; no existing row is changed).
--
-- resource_companies: one row per visible question with its kind (0 coding, 1 AI, 2 system design) and the ids of every
-- company that asks it. The dashboard reads one such row per marked question instead of joining each question to each of its
-- companies, which cut a view by a person who marked everything from about 113,000 rows read to about 12,300 (scripts/bench.mjs).
-- A database loaded by scripts/export-d1.mjs already has it; this brings an older database up to date. The Worker checks for the
-- table and uses the original joins when it is absent, so applying this is never required for correctness.
--
-- Cost of applying it: about 4,100 rows written; about 100,000 rows read (once). Rollback: migrations/down/content/0003_resource_companies.sql.

-- Safe to run again: it first drops what it creates, so a repeat or a retry after an interrupted run rebuilds the table (the Worker meanwhile uses the original queries).
DROP TABLE IF EXISTS resource_companies;

CREATE TABLE resource_companies (
  resource_id INTEGER PRIMARY KEY REFERENCES resources(id),
  type_code INTEGER NOT NULL,
  company_ids TEXT NOT NULL
);

INSERT INTO resource_companies (resource_id, type_code, company_ids)
SELECT r.id,
  CASE WHEN r.category IN ('leetcode') THEN 0 WHEN r.category IN ('ai') THEN 1 ELSE 2 END,
  COALESCE((SELECT json_group_array(company_id) FROM (SELECT DISTINCT cr.company_id AS company_id FROM company_resources cr WHERE cr.resource_id = r.id ORDER BY cr.company_id)), '[]')
FROM resources r JOIN sources s ON s.id = r.source_id
WHERE s.display_mode IN ('full','link') AND r.category IN ('leetcode','hld','system-design','ai');
