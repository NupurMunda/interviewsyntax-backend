import { describe, expect, it, vi } from 'vitest';
import { assertReadOnly, ReadOnlyViolation, readOnlyBinding } from '../src/read-only';
import { d1Db } from '../src/db';
import { companyExists, questionExists } from '../src/user/queries';

// The staging Worker shares production's content database, so its binding must refuse every write (src/read-only.ts).
describe('read-only content binding', () => {
  it('allows reads and refuses anything that writes or changes the schema', () => {
    for (const sql of ['SELECT 1', '  select * from companies where id = ?', 'WITH x AS (SELECT 1) SELECT * FROM x', 'SELECT updated_at, deleted_at FROM t']) expect(() => assertReadOnly(sql), sql).not.toThrow();
    for (const sql of [
      'INSERT INTO deletion_ledger VALUES (1)', 'UPDATE companies SET name = 1', 'DELETE FROM companies', 'REPLACE INTO t VALUES (1)', 'DROP TABLE companies',
      'CREATE TABLE x (a)', 'ALTER TABLE t ADD COLUMN c', 'ATTACH DATABASE x AS y', 'PRAGMA writable_schema = 1', 'VACUUM',
      'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', 'SELECT 1; DROP TABLE t', 'select 1 ; delete from t', '-- hi\nDELETE FROM t', '',
    ]) expect(() => assertReadOnly(sql), sql).toThrow(ReadOnlyViolation);
  });

  it('refuses a write before it reaches the database, and offers no other way in', () => {
    const prepared: string[] = [];
    const real = { prepare: (sql: string) => { prepared.push(sql); return { bind: () => ({}) }; }, batch: async () => [], exec: () => { throw new Error('must not be reachable'); } };
    const guarded = readOnlyBinding(real) as typeof real;
    guarded.prepare('SELECT 1');
    expect(() => guarded.prepare('DELETE FROM companies')).toThrow(ReadOnlyViolation);
    expect(prepared).toEqual(['SELECT 1']);
    expect((guarded as Record<string, unknown>).exec).toBeUndefined();
  });

  it('the content reads the account routes make all pass the guard', async () => {
    const seen: string[] = [];
    const content = d1Db(readOnlyBinding({
      prepare: (sql: string) => ({ bind: () => { seen.push(sql); return sql; } }),
      batch: async (statements: unknown[]) => statements.map(() => ({ results: [{ ok: 1 }] })),
    }) as never);
    await questionExists(content, 'company_dsa', 1);
    await questionExists(content, 'ai', 1);
    await questionExists(content, 'system_design', 1);
    await companyExists(content, 'acme');
    expect(seen.length).toBe(4);
  });

  it('through the Worker entry point, every public route still reads fine with the guard on, and nothing but SELECTs is prepared', async () => {
    vi.resetModules();
    const sql: string[] = [];
    const db = { prepare: (text: string) => { sql.push(text); return { bind: () => ({ all: async () => ({ results: [] }) }) }; }, batch: async () => [] };
    const limiter = { limit: async () => ({ success: true }) };
    const worker = (await import('../src/worker')).default;
    const paths = ['/v1/health', '/v1/companies', '/v1/graph', '/v1/companies/acme', '/v1/companies/acme/dsa', '/v1/companies/acme/hld', '/v1/companies/acme/ai', '/v1/companies/acme/behavioral',
      '/v1/prep/ai', '/v1/prep/system-design', '/v1/prep/dsa', '/v1/sources', '/v1/resources/1'];
    for (const path of paths) {
      const res = await worker.fetch(new Request(`https://api.example${path}`), { DB: db, RATE_LIMITER: limiter, CONTENT_READONLY: 'true' } as never, {});
      expect(res.status, path).toBeLessThan(500); // a refused write would surface as 503
    }
    expect(sql.length).toBeGreaterThan(5);
    for (const text of sql) expect(() => assertReadOnly(text), text).not.toThrow();
  });
});
