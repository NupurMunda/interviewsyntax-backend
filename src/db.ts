import type { Row } from './store/queries';
import { StoreUnavailableError } from './store/types';

// The whole database interface for user data. `batch` is all-or-nothing: if any statement fails, none of them apply.
export interface Statement { sql: string; params?: unknown[] }
export interface Db {
  run(sql: string, params?: unknown[]): Promise<Row[]>;
  batch(statements: Statement[]): Promise<Row[][]>;
  // A view of this database that reports the rows D1 says each statement read (meta.rows_read), so a request can be charged
  // what it really cost. Absent on the local SQLite adapter, which has no such number.
  metered?(onRead: (rows: number) => void): Db;
}

export interface D1Binding {
  prepare(sql: string): { bind(...values: unknown[]): unknown };
  batch(statements: unknown[]): Promise<{ results?: Row[]; meta?: { rows_read?: number } }[]>;
}

// D1 runs a batch as one transaction and enforces foreign keys (docs: developers.cloudflare.com/d1/worker-api/d1-database/).
export function d1Db(db: D1Binding, onRead?: (rows: number) => void): Db {
  const wrap = async <T>(fn: () => Promise<T>) => {
    try { return await fn(); } catch (cause) { throw new StoreUnavailableError('database unavailable', { cause }); }
  };
  const bound = ({ sql, params = [] }: Statement) => db.prepare(sql).bind(...params);
  const seen = <T extends { meta?: { rows_read?: number } }>(results: T[]) => {
    if (onRead) onRead(results.reduce((n, r) => n + (r.meta?.rows_read ?? 0), 0));
    return results;
  };
  return {
    run: async (sql, params = []) => seen(await wrap(() => db.batch([bound({ sql, params })])))[0].results ?? [],
    batch: async (statements) => seen(await wrap(() => db.batch(statements.map(bound)))).map((r) => r.results ?? []),
    metered: (report) => d1Db(db, report),
  };
}
