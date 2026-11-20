import { describe, expect, it } from 'vitest';
import { d1Db, type D1Binding } from '../src/db';
import { sqliteDb } from '../src/db-sqlite';
import { StoreUnavailableError } from '../src/store/types';

// The D1 adapter must hand every statement of a batch to D1's own batch() (one transaction) and turn any failure
// into StoreUnavailableError. The all-or-nothing behaviour itself is proven on the real engine: npm run test:d1-local.
describe('d1Db', () => {
  it('sends a whole batch through D1 batch() with bound parameters', async () => {
    const seen: unknown[] = [];
    const binding: D1Binding = {
      prepare: (sql) => ({ bind: (...values) => ({ sql, values }) }),
      batch: async (statements) => { seen.push(...statements); return statements.map(() => ({ results: [{ ok: 1 }] })); },
    };
    const out = await d1Db(binding).batch([{ sql: 'A', params: [1] }, { sql: 'B' }]);
    expect(seen).toEqual([{ sql: 'A', values: [1] }, { sql: 'B', values: [] }]);
    expect(out).toEqual([[{ ok: 1 }], [{ ok: 1 }]]);
  });

  it('reports failures as StoreUnavailableError', async () => {
    const binding: D1Binding = { prepare: () => ({ bind: () => ({}) }), batch: async () => { throw new Error('D1_ERROR'); } };
    await expect(d1Db(binding).run('SELECT 1')).rejects.toBeInstanceOf(StoreUnavailableError);
    await expect(d1Db(binding).batch([{ sql: 'x' }])).rejects.toBeInstanceOf(StoreUnavailableError);
  });
});

describe('sqliteDb batch', () => {
  it('rolls back every statement when one fails, and enforces foreign keys like D1', async () => {
    const db = sqliteDb(':memory:');
    db.raw.exec('CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p_id INTEGER REFERENCES p(id))');
    await expect(db.batch([{ sql: 'INSERT INTO p VALUES (1)' }, { sql: 'INSERT INTO c VALUES (2)' }])).rejects.toThrow();
    expect(await db.run('SELECT COUNT(*) n FROM p')).toEqual([{ n: 0 }]);
    await db.batch([{ sql: 'INSERT INTO p VALUES (1)' }, { sql: 'INSERT INTO c VALUES (1)' }]);
    expect(await db.run('SELECT COUNT(*) n FROM c')).toEqual([{ n: 1 }]);
  });
});
