-- Rollback for migrations/content/0001_deletion_ledger.sql. It only drops the ledger table and leaves every content
-- table untouched. Export the ledger first if it holds rows: dropping it forgets which accounts were deleted.
DROP TABLE deletion_ledger;
