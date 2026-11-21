// Decisions the production rehearsal (scripts/production-rehearsal.mjs) makes about an imported export, kept apart so a test can cover them.

// Migration 0001 (migrations/content/0001_deletion_ledger.sql) creates deletion_ledger. An export taken before it went live (the launch
// export) lacks the table and the rehearsal must apply 0001 first; an export taken afterwards already has it, and applying 0001 again
// fails with "table deletion_ledger already exists". `tables` are the table names found in the imported database.
export const needsLedgerMigration = (tables) => !tables.some((name) => name.toLowerCase() === 'deletion_ledger');
