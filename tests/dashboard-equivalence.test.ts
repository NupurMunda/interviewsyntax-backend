import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { sqliteDb } from '../src/db-sqlite';
import { DERIVED_TABLES_SQL } from '../src/store/queries';
import { CONTENT_TOTALS_DDL, CONTENT_TOTALS_FILL, dashboard, resetDashboardMemo } from '../src/user/queries';

// The dashboard reads one precomputed row per marked question (resource_companies). It must give exactly the answer the
// original joins gave. Both are run on the same content and the same marks, including companies the person tracked,
// hid after marking, or never touched. Set CATALOG_EQ_DB to a knowledge base file to check real content too.
const source = process.env.CATALOG_EQ_DB ?? new URL('../fixtures/sample.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const usersSql = new URL('../migrations/users/0001_users.sql', import.meta.url);
beforeEach(resetDashboardMemo);

function content() {
  const file = join(mkdtempSync(join(tmpdir(), 'iw-deq-')), 'c.db');
  copyFileSync(source, file);
  const db = sqliteDb(file);
  db.raw.exec(DERIVED_TABLES_SQL);
  db.raw.exec(`${CONTENT_TOTALS_DDL}; ${CONTENT_TOTALS_FILL};`);
  return db;
}

const TYPE_OF: Record<string, string> = { leetcode: 'company_dsa', ai: 'ai', hld: 'system_design', 'system-design': 'system_design' };
// A small deterministic generator, so a failure can be reproduced.
const rng = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

describe('dashboard: precomputed companies per question vs the original joins', () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`gives the identical dashboard (random marks, seed ${seed})`, async () => {
      const db = content();
      const users = sqliteDb(':memory:');
      users.raw.exec(await import('node:fs').then((fs) => fs.readFileSync(usersSql, 'utf8')));
      users.raw.prepare("INSERT INTO users (public_ref, google_sub, created_at) VALUES ('r', 's', 1)").run();
      const random = rng(seed);

      const questions = db.raw.prepare(`SELECT r.id, r.category FROM resources r JOIN sources s ON s.id = r.source_id WHERE s.display_mode IN ('full','link') AND r.category IN ('leetcode','ai','hld','system-design')`).all() as { id: number; category: string }[];
      const insert = users.raw.prepare("INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at) VALUES (1, ?, ?, ?, 1, 'o', ?)");
      const density = [0.02, 0.1, 0.5, 1, 0.3, 0.05][seed - 1];
      for (const q of questions) {
        if (random() > density) continue;
        insert.run(TYPE_OF[q.category], q.id, random() < 0.3 ? 'revisit' : random() < 0.1 ? 'none' : 'done', 1000 + Math.floor(random() * 5000));
      }
      // A mark with a kind that does not match the question, and one for a question that does not exist: both must be ignored.
      if (questions[0]) insert.run(TYPE_OF[questions[0].category] === 'ai' ? 'company_dsa' : 'ai', questions[0].id, 'done', 3000);
      insert.run('ai', 999_999_999, 'done', 3000);

      // Companies: some tracked, some hidden after their marks, some explicit but without marks.
      const companies = db.raw.prepare('SELECT slug FROM companies ORDER BY id').all() as { slug: string }[];
      const track = users.raw.prepare("INSERT INTO user_companies (user_id, company_slug, tracked, rev, last_op, updated_at) VALUES (1, ?, ?, 1, 'o', ?)");
      for (const c of companies) {
        const x = random();
        if (x < 0.1) track.run(c.slug, 1, 2000);
        else if (x < 0.2) track.run(c.slug, 0, 100_000); // hidden after any mark
        else if (x < 0.25) track.run(c.slug, 0, 10); // hidden before the marks: marks bring it back
      }
      track.run('no-such-company', 1, 5);

      resetDashboardMemo();
      const fast = await dashboard(users, db, 1, 50_000_000);
      db.raw.exec('DROP TABLE temp.resource_companies');
      resetDashboardMemo();
      const legacy = await dashboard(users, db, 1, 50_000_000);
      expect(fast).toEqual(legacy);
      if (process.env.CATALOG_EQ_DB) expect(fast.companies.length).toBeGreaterThan(0); // the tiny fixture can leave a low-density run with nothing to show
    });
  }

  it('answers an account with no marks and no companies without reading company data', async () => {
    const db = content();
    const users = sqliteDb(':memory:');
    users.raw.exec(await import('node:fs').then((fs) => fs.readFileSync(usersSql, 'utf8')));
    users.raw.prepare("INSERT INTO users (public_ref, google_sub, created_at) VALUES ('r', 's', 1)").run();
    const out = await dashboard(users, db, 1, 1);
    expect(out.companies).toEqual([]);
  });
});

describe('dashboard: an account above the breakdown cap stays cheap and honest', () => {
  it('counts every mark in the totals, builds the company breakdown from the most recent marks only, and says so', async () => {
    const db = content();
    const users = sqliteDb(':memory:');
    users.raw.exec(await import('node:fs').then((fs) => fs.readFileSync(usersSql, 'utf8')));
    users.raw.prepare("INSERT INTO users (public_ref, google_sub, created_at) VALUES ('r', 's', 1)").run();
    const questions = db.raw.prepare(`SELECT r.id, r.category FROM resources r JOIN sources s ON s.id = r.source_id WHERE s.display_mode IN ('full','link') AND r.category IN ('leetcode','ai','hld','system-design') ORDER BY r.id`).all() as { id: number; category: string }[];
    const insert = users.raw.prepare("INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at) VALUES (1, ?, ?, ?, 1, 'o', ?)");
    questions.forEach((q, i) => insert.run(TYPE_OF[q.category], q.id, i % 4 === 0 ? 'revisit' : 'done', 1000 + i)); // later questions are more recent
    const cap = Math.max(2, Math.floor(questions.length / 2));

    resetDashboardMemo();
    const capped = await dashboard(users, db, 1, 50_000_000, undefined, cap);
    const full = await dashboard(users, db, 1, 50_000_000, undefined, Number.MAX_SAFE_INTEGER);
    expect(full.partial).toBeUndefined(); // within the cap: the same shape as before, no extra field
    expect(capped.partial).toBe(true);
    expect(capped.breakdownMarks).toBe(cap);
    expect(full.breakdownMarks).toBeUndefined();
    expect(capped.totals).toEqual(full.totals); // every mark is counted in the totals

    // The breakdown equals a full dashboard of an account that has only the most recent `cap` marks.
    const recent = sqliteDb(':memory:');
    recent.raw.exec(await import('node:fs').then((fs) => fs.readFileSync(usersSql, 'utf8')));
    recent.raw.prepare("INSERT INTO users (public_ref, google_sub, created_at) VALUES ('r', 's', 1)").run();
    const insertRecent = recent.raw.prepare("INSERT INTO user_progress (user_id, question_type, question_id, status, rev, last_op, updated_at) VALUES (1, ?, ?, ?, 1, 'o', ?)");
    questions.forEach((q, i) => { if (i >= questions.length - cap) insertRecent.run(TYPE_OF[q.category], q.id, i % 4 === 0 ? 'revisit' : 'done', 1000 + i); });
    resetDashboardMemo();
    const reference = await dashboard(recent, db, 1, 50_000_000, undefined, Number.MAX_SAFE_INTEGER);
    expect(capped.companies).toEqual(reference.companies);
  });
});
