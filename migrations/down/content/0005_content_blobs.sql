-- Undo migrations/content/0005_content_blobs.sql. Safe at any time: the Worker uses the live queries when the table is absent.
DROP TABLE IF EXISTS content_blobs;
