import { createRequire } from 'node:module';
import type { DatabaseSync as Database } from 'node:sqlite';
import type { Db } from './db';
import type { Row } from './store/queries';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

// Local and test adapter. Foreign keys are on, as in D1, and the batch is one transaction.
export function sqliteDb(path: string, options: { failBatchAfter?: () => number | undefined } = {}): Db & { raw: Database } {
  const raw: Database = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = ON');
  const all = (sql: string, params: unknown[]) => raw.prepare(sql).all(...(params as never[])) as Row[];
  return {
    raw,
    run: async (sql, params = []) => all(sql, params),
    batch: async (statements) => {
      raw.exec('BEGIN');
      try {
        const out = statements.map(({ sql, params = [] }, i) => {
          if (options.failBatchAfter?.() === i) throw new Error('injected failure');
          return all(sql, params);
        });
        raw.exec('COMMIT');
        return out;
      } catch (cause) {
        raw.exec('ROLLBACK');
        throw cause;
      }
    },
  };
}
