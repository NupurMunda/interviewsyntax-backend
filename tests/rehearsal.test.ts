import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript module shared with the rehearsal script
import { needsLedgerMigration } from '../scripts/lib/rehearsal.mjs';

describe('production rehearsal: when migration 0001 is applied', () => {
  it('applies it to an export taken before the ledger existed (no deletion_ledger table)', () => {
    expect(needsLedgerMigration(['sources', 'companies', 'resources', 'company_resources'])).toBe(true);
    expect(needsLedgerMigration([])).toBe(true);
  });

  it('skips it for an export that already has the table (taken after migration 0001 went live)', () => {
    expect(needsLedgerMigration(['sources', 'companies', 'deletion_ledger'])).toBe(false);
    expect(needsLedgerMigration(['DELETION_LEDGER'])).toBe(false);
  });

  it('is not fooled by a table whose name merely contains the words', () => {
    expect(needsLedgerMigration(['deletion_ledger_archive', 'my_deletion_ledger'])).toBe(true);
  });

  // The two real exports kept in C:\Project\backups, when present on this machine: the launch export lacks the table, the later one has it.
  const launch = 'C:/Project/backups/roundwise-db-20261121T010401Z.sql';
  const later = 'C:/Project/backups/roundwise-db-20261121T100829Z.sql';
  const tablesOf = (file: string) => [...readFileSync(file, 'utf8').matchAll(/^CREATE TABLE (\w+)/gm)].map((m) => m[1]);
  it.skipIf(!existsSync(launch))('the launch export needs 0001', () => expect(needsLedgerMigration(tablesOf(launch))).toBe(true));
  it.skipIf(!existsSync(later))('the post-0001 export does not', () => expect(needsLedgerMigration(tablesOf(later))).toBe(false));
});
