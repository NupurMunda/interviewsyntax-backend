-- Undo migrations/content/0002_company_counts.sql. Safe at any time: the Worker counts live when the table is absent.
DROP INDEX IF EXISTS idx_cr_company_window_freq;
DROP TABLE IF EXISTS company_dsa_counts;
