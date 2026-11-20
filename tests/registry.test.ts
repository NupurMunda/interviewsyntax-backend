import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Guards the permanent question ids (data/question-ids.tsv, written by the kb build). Progress is keyed on these ids,
// so they must never be reused, renumbered or lost. The file must be tracked, and later versions may only add rows.
const rel = 'data/question-ids.tsv';
const root = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
const rows = (text: string) => text.split(/\r?\n/).filter((l) => l && !l.startsWith('#') && !l.startsWith('id\t')).map((l) => l.split('\t'));

describe('question id registry', () => {
  it('is tracked by git', () => {
    expect(() => git('ls-files', '--error-unmatch', rel)).not.toThrow();
  });

  it('has unique, positive ids and unique (source, key) slots', () => {
    const r = rows(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'));
    expect(r.length).toBeGreaterThan(0);
    expect(new Set(r.map((x) => x[0])).size).toBe(r.length);
    expect(r.every((x) => Number.isInteger(Number(x[0])) && Number(x[0]) > 0)).toBe(true);
    expect(new Set(r.map((x) => `${x[1]}\t${x[3]}`)).size).toBe(r.length);
  });

  it('only ever appends: every id in the last commit (or staged copy) is still present, unchanged and not reused', () => {
    let before: string;
    try { before = git('show', `HEAD:${rel}`); } catch { before = git('show', `:${rel}`); }
    const now = new Map(rows(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')).map((x) => [x[0], x]));
    for (const [id, source, , key] of rows(before)) {
      const kept = now.get(id);
      expect(kept, `id ${id} was removed`).toBeDefined();
      expect([kept![1], kept![3]], `id ${id} moved to another question`).toEqual([source, key]);
    }
  });
});
