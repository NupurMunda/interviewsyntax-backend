import type { Row } from './store/queries';
import { StoreUnavailableError } from './store/types';

// The whole database interface for user data. `batch` is all-or-nothing: if any statement fails, none of them apply.
export interface Statement { sql: string; params?: unknown[] }
export interface Db {
  run(sql: string, params?: unknown[]): Promise<Row[]>;
  batch(statements: Statement[]): Promise<Row[][]>;
}

export interface D1Binding {
  prepare(sql: string): { bind(...values: unknown[]): unknown };
  batch(statements: unknown[]): Promise<{ results?: Row[] }[]>;
}

// D1 runs a batch as one transaction and enforces foreign keys (docs: developers.cloudflare.com/d1/worker-api/d1-database/).
export function d1Db(db: D1Binding): Db {
  const wrap = async <T>(fn: () => Promise<T>) => {
    try { return await fn(); } catch (cause) { throw new StoreUnavailableError('database unavailable', { cause }); }
  };
  const bound = ({ sql, params = [] }: Statement) => db.prepare(sql).bind(...params);
  return {
    run: async (sql, params = []) => (await wrap(() => db.batch([bound({ sql, params })])))[0].results ?? [],
    batch: async (statements) => (await wrap(() => db.batch(statements.map(bound)))).map((r) => r.results ?? []),
  };
}
