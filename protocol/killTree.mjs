// S409: stop a partner together with every process it started.
// On Windows child.kill() only ends the first layer, so tools it spawned (npm test, node behind
// a cmd wrapper) would keep running; taskkill /T /F ends the whole tree. The parent must still
// be alive when taskkill runs. On macOS only signal groups we explicitly started.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const groups = new WeakMap();
export function spawnMacGroup(program, args, options) {
  if (process.platform !== 'darwin') throw Error('Mac runner required');
  const child = spawn(program, args, { ...options, detached: true });
  const pid = child.pid;
  if (pid > 1) {
    const end = () => {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
    };
    groups.set(child, end);
    // Do not wait for close: a grandchild may still hold one of the pipes.
    child.once('exit', () => { groups.delete(child); end(); });
  }
  return child;
}

/**
 * @param {{ pid?: number, exitCode?: number | null, signalCode?: string | null, kill: (signal: string) => unknown }} child
 * @param {{ platform?: string, spawn?: typeof spawn, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<boolean>} true when the tree was ended (taskkill succeeded, or non-Windows kill)
 */
export function killTree(child, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnFn = options.spawn ?? spawn;
  const env = options.env ?? process.env;
  return new Promise((resolve) => {
    if (!child || child.pid == null || child.exitCode !== null || child.signalCode !== null) {
      resolve(false);
      return;
    }
    const direct = () => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    if (platform === 'darwin' && groups.has(child)) {
      groups.get(child)();
      resolve(true);
      return;
    }
    if (platform !== 'win32') {
      direct();
      resolve(true);
      return;
    }
    const root = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
    const exe = join(root, 'System32', 'taskkill.exe');
    let killer;
    try {
      killer = spawnFn(exe, ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      direct();
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (!ok) direct();
      resolve(ok);
    };
    killer.once('error', () => finish(false));
    killer.once('close', (code) => finish(code === 0));
  });
}
