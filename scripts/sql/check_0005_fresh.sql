-- Freshness check for content_blobs (migration 0005): how many stored snapshot rows differ from what the live content gives now.
-- Expect stale_blobs = 0. A number above 0 means content changed (for example an answers delta load) without re-running
-- migrations/content/0005_content_blobs.sql, which is safe to run again. Reads about 9,000 rows; writes nothing.
-- If the table is absent the Worker uses the live queries, so this is only needed once 0005 has been applied.
SELECT COUNT(*) AS stale_blobs FROM (
  SELECT name, json FROM (SELECT 'catalog' AS name, json_object(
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
) AS json)
  EXCEPT SELECT name, json FROM content_blobs
);
