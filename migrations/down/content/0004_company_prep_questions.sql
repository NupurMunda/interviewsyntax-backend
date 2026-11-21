-- Undo migrations/content/0004_company_prep_questions.sql. Safe at any time: the Worker uses the original query when the table is absent.
DROP TABLE IF EXISTS company_prep_questions;
