// Runs the pinned local wrangler directly with node (no npx, no shell), so the process we start is the real one and
// can be stopped together with the workerd processes it owns.
import { execFileSync, spawn } from 'node:child_process';

const bin = new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');

export const runWrangler = (args, options = {}) =>
  execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });

export const startWrangler = (args, options = {}) => spawn(process.execPath, [bin, ...args], { stdio: 'ignore', ...options });

// Stops the process and every process it started (workerd included), then waits until it is gone.
export async function stopTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch { /* already exited */ }
  await new Promise((resolve) => (child.exitCode !== null || child.signalCode ? resolve() : child.once('exit', resolve)));
}
