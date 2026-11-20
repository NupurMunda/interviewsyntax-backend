// The release-readiness gate. It runs every automated suite in both projects and then looks at the things only the owner can
// settle. It prints READY only if all of them pass; otherwise NOT READY and exactly what is blocking. It never changes
// anything, deploys, pushes or touches a remote service: everything runs locally.
//
//   node scripts/release-check.mjs [--skip-load] [--static]
//     --static     only the checks that need no test run (owner items, config, secrets, git state): seconds
//     --skip-load  skip the local load test (about 5 minutes)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const backend = new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1').replace(/[\\/]$/, '');
const frontend = join(backend, '..', 'roundwise-frontend');
const staticOnly = process.argv.includes('--static');
const skipLoad = process.argv.includes('--skip-load');
const gates = [];
const record = (area, name, ok, detail = '') => {
  gates.push({ area, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${area}] ${name}${ok || !detail ? '' : `\n        ${detail}`}`);
};

const run = (cwd, command, minutes = 15) => {
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: minutes * 60_000, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '') };
};
const tail = (out, n = 6) => out.trim().split('\n').slice(-n).join(' | ').slice(0, 400);
const sh = (cwd, command) => run(cwd, command, 2).out.trim();

// ---- 1. the frontend sits next to the backend ----------------------------------------------------------------------------
if (!existsSync(frontend)) {
  console.error(`NOT READY: ${frontend} not found (the frontend repository must sit next to this one)`);
  process.exit(1);
}

// ---- 2. owner items ----------------------------------------------------------------------------------------------------
const page = readFileSync(join(frontend, 'privacy.html'), 'utf8');
record('owner', 'privacy page has a real contact address (no placeholder left)', !/data-contact-placeholder|\[PLACEHOLDER/i.test(page),
  'privacy.html still contains the marked contact placeholder; only the owner can supply the address');
for (const file of ['REAL-GOOGLE-CHECKLIST.md', 'LAUNCH-CHECKLIST.md']) {
  const lines = readFileSync(join(backend, 'docs', file), 'utf8').split('\n');
  const open = lines.filter((l) => /^\s*- \[ \]/.test(l)).length;
  const done = lines.filter((l) => /^\s*- \[[xX]\]/.test(l)).length;
  record('owner', `docs/${file}: every box ticked`, open === 0 && done > 0, `${open} of ${open + done} items still open`);
}

// ---- 3. configuration that must stay off until the owner says otherwise ------------------------------------------------------
const wrangler = readFileSync(join(backend, 'wrangler.toml'), 'utf8').replace(/^\s*#.*$/gm, '');
record('config', 'wrangler.toml does not switch sign-in on', !/AUTH_ENABLED\s*=/.test(wrangler), 'AUTH_ENABLED is set in wrangler.toml; it must be set deliberately in Cloudflare, not committed');
record('config', 'wrangler.toml does not switch self-service deletion on', !/SELF_SERVICE_DELETE\s*=/.test(wrangler), 'SELF_SERVICE_DELETE is set in wrangler.toml');

// ---- 4. no secrets in the tracked files, trees committed ----------------------------------------------------------------------
const SECRET_PATTERNS = ['GOCSPX-[A-Za-z0-9_-]{20,}', '-----BEGIN [A-Z ]*PRIVATE KEY-----', 'AIza[0-9A-Za-z_-]{35}', 'cfut_[A-Za-z0-9]{20,}', 'ghp_[A-Za-z0-9]{30,}', 'xox[bp]-[A-Za-z0-9-]{20,}'];
for (const [name, dir] of [['backend', backend], ['frontend', frontend]]) {
  const hits = sh(dir, `git grep -I -l -E "${SECRET_PATTERNS.join('|')}" -- . ":!package-lock.json"`);
  record('secrets', `${name}: no secret-shaped text in tracked files`, hits === '', `found in: ${hits.split('\n').join(', ')}`);
  const dirty = sh(dir, 'git status --porcelain');
  record('git', `${name}: everything is committed`, dirty === '', `${dirty.split('\n').length} uncommitted change(s)`);
}

// ---- 5. suites ------------------------------------------------------------------------------------------------------------
if (!staticOnly) {
  const suites = [
    [backend, 'backend', 'npx tsc --noEmit', 'typecheck'],
    [backend, 'backend', 'npm test', 'unit and API tests (vitest)'],
    [backend, 'backend', 'npm run test:d1-local', 'real D1 engine (local): migrations and queries'],
    [backend, 'backend', 'npm run test:worker-d1', 'real Worker on local D1 under workerd'],
    [backend, 'backend', 'npm run test:budget-failure', 'real Worker on local D1: dashboard fails closed with the budget table missing, everything else works'],
    [frontend, 'frontend', 'npm test', 'frontend unit tests (proxy, sync, privacy, routing, preview checker)'],
  ];
  for (const [cwd, area, command, name] of suites) {
    const r = run(cwd, command);
    record(area, name, r.ok, tail(r.out));
  }

  const browser = [
    ['browser tests: public site, sign-in UI, accessibility, layout 320-768px (desktop and mobile)', 'npx playwright test'],
    ['browser tests: real Worker, real proxy, local Google (desktop and mobile)', 'npx playwright test -c playwright.real.config.mjs'],
  ];
  for (const [name, command] of browser) {
    const r = run(frontend, command, 25);
    const count = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(r.out)?.[1] ?? 0);
    const [passed, skipped, flaky] = [count('passed'), count('skipped'), count('flaky')];
    record('frontend', name, r.ok && skipped === 0 && flaky === 0 && passed > 0, r.ok ? `${skipped} skipped, ${flaky} flaky (neither is allowed)` : tail(r.out));
    if (r.ok) console.log(`        ${passed} passed, ${skipped} skipped, ${flaky} flaky`);
  }

  if (skipLoad) console.log('SKIP  local load test (--skip-load)');
  else record('backend', 'local load test: correctness under concurrency and rate limits', run(backend, 'node scripts/load-test.mjs', 15).ok, 'see the load test output (run it alone)');

  const leftover = sh(backend, 'tasklist /FI "IMAGENAME eq workerd.exe" /NH');
  record('hygiene', 'no test Worker process left running', !/workerd\.exe/i.test(leftover), 'a workerd process is still running');
}

// ---- verdict -------------------------------------------------------------------------------------------------------------------
const failed = gates.filter((g) => !g.ok);
const automated = failed.filter((g) => g.area !== 'owner');
console.log(`\n${gates.length - failed.length} of ${gates.length} gates passed.`);
if (!failed.length) {
  console.log("READY: every automated check passed and every owner item is done. (The decision to deploy is still the owner's.)");
} else {
  console.log(`NOT READY: ${failed.length} blocker(s):`);
  for (const g of failed) console.log(`  - [${g.area}] ${g.name}`);
  console.log(automated.length ? '\nAutomated checks need attention first.' : '\nAll automated checks passed; the remaining blockers are owner items.');
}
process.exit(failed.length ? 1 : 0);
