-- Free-tier read savings for company pages (additive: one new table; no existing row is changed).
--
-- company_prep_questions: the AI (type 1) and system design (type 2) questions each company asks, one row per company and
-- question. A company page used to walk every link the company has, coding questions included, to find these (about 11,000 rows
-- read for Google, twice per page); with this table it reads one page of rows (scripts/bench.mjs). A database loaded by
-- scripts/export-d1.mjs already has it; this brings an older database up to date. The Worker checks for the table and uses the
-- original query when it is absent, so applying this is never required for correctness.
--
-- Cost of applying it: about 800 rows written; about 40,000 rows read (once). Rollback: migrations/down/content/0004_company_prep_questions.sql.

-- Safe to run again: it first drops what it creates, so a repeat or a retry after an interrupted run rebuilds the table (the Worker meanwhile uses the original queries).
DROP TABLE IF EXISTS company_prep_questions;

CREATE TABLE company_prep_questions (
  company_id INTEGER NOT NULL REFERENCES companies(id),
  type_code INTEGER NOT NULL,
  resource_id INTEGER NOT NULL REFERENCES resources(id),
  PRIMARY KEY (company_id, type_code, resource_id)
) WITHOUT ROWID;

INSERT INTO company_prep_questions (company_id, type_code, resource_id)
SELECT DISTINCT cr.company_id, CASE WHEN r.category IN ('ai') THEN 1 ELSE 2 END, r.id
FROM company_resources cr JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
WHERE r.category IN ('ai','hld','system-design') AND s.display_mode IN ('full','link');
