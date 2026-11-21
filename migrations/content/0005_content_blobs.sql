-- Free-tier read savings (additive: one new table; no existing row is changed).
--
-- content_blobs: the company catalog (every company with its counts, and the "asked together" edges) and the prep-page filters
-- (topics, companies, totals) as ONE row each. A Worker that starts used to read about 1,100 rows for the catalog and 7,500 for
-- the AI prep filters; it now reads 1 row each. A database loaded by scripts/export-d1.mjs already has it; this brings an older
-- one up to date. The Worker checks for the row and uses the live queries when it is absent, so applying this is never required
-- for correctness. RE-RUN (drop, recreate) whenever content is reloaded, because the rows are a snapshot of the content.
--
-- Cost of applying it: 3 rows written; about 9,000 rows read (once). Rollback: migrations/down/content/0005_content_blobs.sql.

-- Safe to run again: it first drops what it creates, so a repeat or a retry after an interrupted run rebuilds the table (the Worker meanwhile uses the original queries).
DROP TABLE IF EXISTS content_blobs;

CREATE TABLE content_blobs (
  name TEXT PRIMARY KEY,
  json TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO content_blobs (name, json) SELECT 'catalog' AS name, json_object(
  'companies', json((SELECT COALESCE(json_group_array(json_object('id', id, 'name', name, 'slug', slug, 'dsa', dsa, 'hld', hld, 'ai', ai, 'behavioral', behavioral, 'has_profile', has_profile)), '[]')
    FROM (SELECT c.id AS id, c.name AS name, c.slug AS slug, st.dsa AS dsa, st.hld AS hld, st.ai AS ai, st.behavioral AS behavioral, st.has_profile AS has_profile
          FROM companies c JOIN company_stats st ON st.company_id = c.id ORDER BY c.id))),
  'edges', json((SELECT COALESCE(json_group_array(json_array(company_a, company_b, weight)), '[]') FROM (SELECT company_a, company_b, weight FROM company_edges ORDER BY company_a, company_b)))
) AS json
UNION ALL SELECT 'prep_facets:ai' AS name, json_object(
  'questions', (SELECT COUNT(*) AS n FROM resources r JOIN sources s ON s.id = r.source_id WHERE r.category = 'ai' AND s.display_mode IN ('full','link')),
  'topics', json((SELECT COALESCE(json_group_array(json_object('name', name, 'answered', answered, 'total', total)), '[]') FROM (SELECT j.value AS name, COUNT(*) AS total, COUNT(qa.resource_id) AS answered
  FROM resources r JOIN sources s ON s.id = r.source_id JOIN json_each(r.topics) j
  LEFT JOIN question_answers qa ON qa.resource_id = r.id
  WHERE r.category = 'ai' AND s.display_mode IN ('full','link') GROUP BY j.value ORDER BY total DESC, name))),
  'companies', json((SELECT COALESCE(json_group_array(json_object('slug', slug, 'name', name, 'total', total)), '[]') FROM (SELECT c.slug AS slug, c.name AS name, COUNT(DISTINCT r.id) AS total
  FROM company_resources cr JOIN companies c ON c.id = cr.company_id JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
  JOIN question_answers qa ON qa.resource_id = r.id WHERE r.category = 'ai' AND s.display_mode IN ('full','link') GROUP BY c.id ORDER BY total DESC, c.name)))
) AS json
UNION ALL SELECT 'prep_facets:hld' AS name, json_object(
  'questions', (SELECT COUNT(*) AS n FROM resources r JOIN sources s ON s.id = r.source_id WHERE r.category = 'hld' AND s.display_mode IN ('full','link')),
  'topics', json((SELECT COALESCE(json_group_array(json_object('name', name, 'answered', answered, 'total', total)), '[]') FROM (SELECT j.value AS name, COUNT(*) AS total, COUNT(qa.resource_id) AS answered
  FROM resources r JOIN sources s ON s.id = r.source_id JOIN json_each(r.topics) j
  LEFT JOIN question_answers qa ON qa.resource_id = r.id
  WHERE r.category = 'hld' AND s.display_mode IN ('full','link') GROUP BY j.value ORDER BY total DESC, name))),
  'companies', json((SELECT COALESCE(json_group_array(json_object('slug', slug, 'name', name, 'total', total)), '[]') FROM (SELECT c.slug AS slug, c.name AS name, COUNT(DISTINCT r.id) AS total
  FROM company_resources cr JOIN companies c ON c.id = cr.company_id JOIN resources r ON r.id = cr.resource_id JOIN sources s ON s.id = r.source_id
  WHERE r.category = 'hld' AND s.display_mode IN ('full','link') GROUP BY c.id ORDER BY total DESC, c.name)))
) AS json;
