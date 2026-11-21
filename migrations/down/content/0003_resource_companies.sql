-- Undo migrations/content/0003_resource_companies.sql. Safe at any time: the Worker uses the original joins when the table is absent.
DROP TABLE IF EXISTS resource_companies;
