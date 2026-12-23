// @vitest-environment node
// S409: 停掉正在跑的伙伴时要连它开出来的子进程一起结束（Windows 只杀第一层会留下 npm test、cmd 包出来的 node 继续跑）。
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { killTree } from '../../protocol/killTree.mjs';
import { runClaudeWorkspace } from '../../protocol/providers.mjs';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5 });
});

function tmp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** 这个 PID 还在不在（只能查进程，不能按名字杀）。 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function fakeSpawn() {
  const calls: Array<{ exe: string; args: string[]; opts: Record<string, unknown> }> = [];
  const children: EventEmitter[] = [];
  const impl = vi.fn((exe: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ exe, args, opts });
    const e = new EventEmitter();
    children.push(e);
    return e;
  });
  return { calls, children, impl };
}

describe('S409 killTree', () => {
  it('Windows：用完整路径的 taskkill.exe /PID <pid> /T /F（参数数组、shell:false、windowsHide:true），不先杀父进程', async () => {
    const s = fakeSpawn();
    const child = { pid: 4321, exitCode: null, signalCode: null, kill: vi.fn() };
    const r = killTree(child, { platform: 'win32', spawn: s.impl, env: { SystemRoot: 'C:\\Windows' } });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].exe).toBe('C:\\Windows\\System32\\taskkill.exe');
    expect(s.calls[0].args).toEqual(['/PID', '4321', '/T', '/F']);
    expect(s.calls[0].opts).toMatchObject({ shell: false, windowsHide: true, stdio: 'ignore' });
    expect(child.kill).not.toHaveBeenCalled();
    s.children[0].emit('close', 0);
    await expect(r).resolves.toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('Windows：taskkill 起不来（error）或失败（非 0）就退回 child.kill(SIGKILL)', async () => {
    const s1 = fakeSpawn();
    const c1 = { pid: 11, exitCode: null, signalCode: null, kill: vi.fn() };
    const r1 = killTree(c1, { platform: 'win32', spawn: s1.impl, env: { SystemRoot: 'C:\\Windows' } });
    s1.children[0].emit('error', new Error('ENOENT'));
    await expect(r1).resolves.toBe(false);
    expect(c1.kill).toHaveBeenCalledWith('SIGKILL');

    const s2 = fakeSpawn();
    const c2 = { pid: 12, exitCode: null, signalCode: null, kill: vi.fn() };
    const r2 = killTree(c2, { platform: 'win32', spawn: s2.impl, env: { SystemRoot: 'C:\\Windows' } });
    s2.children[0].emit('close', 128);
    await expect(r2).resolves.toBe(false);
    expect(c2.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('子进程已经结束就不做（不叫 taskkill、也不 kill）', async () => {
    const s = fakeSpawn();
    const c = { pid: 13, exitCode: 0, signalCode: null, kill: vi.fn() };
    await expect(killTree(c, { platform: 'win32', spawn: s.impl, env: { SystemRoot: 'C:\\Windows' } })).resolves.toBe(false);
    expect(s.calls).toHaveLength(0);
    expect(c.kill).not.toHaveBeenCalled();
  });

  it('其他系统维持原来的 child.kill(SIGKILL)', async () => {
    const s = fakeSpawn();
    const c = { pid: 14, exitCode: null, signalCode: null, kill: vi.fn() };
    await expect(killTree(c, { platform: 'linux', spawn: s.impl })).resolves.toBe(true);
    expect(s.calls).toHaveLength(0);
    expect(c.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.skipIf(process.platform !== 'win32')(
    '真进程：node 开一个孙进程每 100ms 写暂存档；killTree 之后孙进程不在了、档案不再增长',
    async () => {
      const dir = tmp('s409-kill-');
      const file = join(dir, 'tick.txt');
      const pidFile = join(dir, 'grand.pid');
      const grand = join(dir, 'grand.cjs');
      const parent = join(dir, 'parent.cjs');
      writeFileSync(
        grand,
        `const fs=require('node:fs');
setInterval(()=>{ try{ fs.appendFileSync(process.argv[2],'x'); }catch{} },100);
setInterval(()=>{},1000);
`,
      );
      writeFileSync(
        parent,
        `const {spawn}=require('node:child_process');
const fs=require('node:fs');
const g=spawn(process.execPath,[process.argv[2],process.argv[3]],{stdio:'ignore'});
fs.writeFileSync(process.argv[4],String(g.pid));
setInterval(()=>{},1000);
`,
      );
      const p = spawn(process.execPath, [parent, grand, file, pidFile], { stdio: 'ignore', windowsHide: true });
      let gpid = 0;
      await vi.waitFor(
        () => {
          expect(existsSync(pidFile)).toBe(true);
          gpid = Number(readFileSync(pidFile, 'utf8'));
          expect(gpid).toBeGreaterThan(0);
          expect(gpid).not.toBe(p.pid);
          expect(existsSync(file)).toBe(true);
          expect(statSync(file).size).toBeGreaterThan(2);
        },
        { timeout: 15000 },
      );
      expect(alive(gpid)).toBe(true);

      await expect(killTree(p)).resolves.toBe(true);
      await vi.waitFor(() => expect(alive(gpid)).toBe(false), { timeout: 10000 });
      // 孙进程死了以后档案就不再长了
      const size = statSync(file).size;
      await new Promise((r) => setTimeout(r, 500));
      expect(statSync(file).size).toBe(size);
      expect(alive(gpid)).toBe(false);
    },
    30000,
  );

  it.skipIf(process.platform !== 'win32')(
    '真进程：停掉 claude 伙伴（runClaudeWorkspace abort）时，它开的孙进程也会被结束',
    async () => {
      const dir = tmp('s409-claude-');
      const file = join(dir, 'tick.txt');
      const pidFile = join(dir, 'grand.pid');
      const grand = join(dir, 'grand.cjs');
      const cli = join(dir, 'claude.mjs');
      writeFileSync(
        grand,
        `const fs=require('node:fs');
setInterval(()=>{ try{ fs.appendFileSync(process.argv[2],'x'); }catch{} },100);
setInterval(()=>{},1000);
`,
      );
      writeFileSync(
        cli,
        `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const grand = ${JSON.stringify(grand)};
const file = ${JSON.stringify(file)};
const pidFile = ${JSON.stringify(pidFile)};
const g = spawn(process.execPath, [grand, file], { stdio: 'ignore' });
writeFileSync(pidFile, String(g.pid));
createInterface({ input: process.stdin }).on('line', () => {});
setInterval(() => {}, 1000);
`,
      );
      const ac = new AbortController();
      const p = runClaudeWorkspace({ runId: 'r1' } as any, { path: cli } as any, dir, [], 'hi', 'm', ac.signal as any, undefined as any, undefined as any);
      const settled = p.then(
        () => 'resolved',
        (e: Error) => e.message,
      );
      let gpid = 0;
      await vi.waitFor(
        () => {
          expect(existsSync(pidFile)).toBe(true);
          gpid = Number(readFileSync(pidFile, 'utf8'));
          expect(gpid).toBeGreaterThan(0);
          expect(existsSync(file)).toBe(true);
          expect(statSync(file).size).toBeGreaterThan(2);
        },
        { timeout: 20000 },
      );
      expect(alive(gpid)).toBe(true);

      ac.abort();
      await expect(settled).resolves.toBe('ABORTED');
      await vi.waitFor(() => expect(alive(gpid)).toBe(false), { timeout: 10000 });
      const size = statSync(file).size;
      await new Promise((r) => setTimeout(r, 500));
      expect(statSync(file).size).toBe(size);
    },
    40000,
  );
});
