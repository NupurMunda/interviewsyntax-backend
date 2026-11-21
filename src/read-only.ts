// A D1 binding that can only read. Used by the staging Worker, which shares the production content database (roundwise-db) and must
// never change it: staging is configured with CONTENT_READONLY="true" and every route that touches content goes through this.
// D1 has no read-only binding of its own, so the rule is enforced here: a statement must start with SELECT (or WITH) and contain no
// word that writes or changes the schema. Anything else is refused when it is prepared, before it can reach the database.
const WRITES = /\b(insert|update|delete|replace|drop|create|alter|attach|detach|vacuum|reindex|pragma|truncate)\b/i;
const READS = /^\s*(select|with)\b/i;

export class ReadOnlyViolation extends Error {}

export function assertReadOnly(sql: string): void {
  if (!READS.test(sql) || WRITES.test(sql) || sql.includes(';')) throw new ReadOnlyViolation('this database is read-only here');
}

// Only prepare() and batch() exist on the returned object. Statements in a batch were already checked when they were prepared;
// exec, dump and every other method are not offered at all.
export function readOnlyBinding<T extends { prepare(sql: string): unknown; batch?(statements: unknown[]): unknown }>(db: T): T {
  const guarded = {
    prepare(sql: string) { assertReadOnly(sql); return db.prepare(sql); },
    batch(statements: unknown[]) { return (db.batch as (s: unknown[]) => unknown)(statements); },
  };
  return guarded as unknown as T;
}
