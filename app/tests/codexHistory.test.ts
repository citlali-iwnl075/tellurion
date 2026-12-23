// @vitest-environment node
/**
 * S415: 主进程 codexHistory 模块单测（不碰真 Codex、不碰网络）。
 *
 * 覆盖：
 *  - 设置存储：按伙伴存 { mode: 'off' | 'team' | 'task' }，默认 off；坏档默认 off；写入原子、失败不改。
 *  - 映射存储：<userData>/codex-history/threads.json 按账号分开；键=账号+频道+伙伴(+任务)；
 *    只存指纹；写临时档再改名；坏档搁置重来；读失败回 { ok:false }（上层降级 ①）。
 *  - 标题：团队名 / 团队名 · 任务名 / 私聊伙伴显示名；去控制字符与换行；≤80 字。
 *  - 计划：off→null；读/取上下文失败→null；同键并发第二轮 acquire 拿到 null；读写不抛。
 *  - 上下文：账号 activeId、团队频道名、任务名（assignRunId / reviewRunId 匹配）、私聊显示名。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODEX_HISTORY_DIR_NAME,
  CODEX_HISTORY_THREADS_FILE,
  codexHistoryName,
  codexThreadKey,
  createCodexHistoryContext,
  createCodexHistoryService,
  createCodexHistorySettingsStore,
  createCodexHistoryThreadsStore,
  sanitizeCodexHistoryName,
  type CodexHistoryFs,
  type CodexHistoryMode,
  type CodexHistoryRecord,
} from '../src/main/codexHistory';
import { codexHistoryFingerprint, codexHistoryInjections, codexHistoryMessages } from '../../protocol/codexWorkspace.mjs';

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 's415-hist-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const REC: CodexHistoryRecord = {
  threadId: '0199aaaa-bbbb-cccc-dddd-eeeeffff0001',
  fingerprint: FP_A,
  boundary: FP_B,
  named: true,
};

/* ------------------------------- 设置存储 ------------------------------- */

describe('codexHistory settings store', () => {
  it('默认 off；set/get/all 生效并持久化；off 会删掉记录', async () => {
    const userDataPath = tmp();
    const store = createCodexHistorySettingsStore({ userDataPath });
    expect(store.file).toBe(join(userDataPath, CODEX_HISTORY_DIR_NAME, 'settings.json'));
    expect(await store.get('codex')).toBe('off');
    expect(await store.all()).toEqual({});

    expect(await store.set('codex', 'task')).toEqual({ ok: true, mode: 'task' });
    expect(await store.get('codex')).toBe('task');
    // 按伙伴分开
    expect(await store.get('other')).toBe('off');
    expect(await store.set('other', 'team')).toEqual({ ok: true, mode: 'team' });
    expect(await store.all()).toEqual({ codex: 'task', other: 'team' });

    // 新实例从文件读
    const again = createCodexHistorySettingsStore({ userDataPath });
    expect(await again.get('codex')).toBe('task');
    expect(await again.get('other')).toBe('team');

    await again.set('codex', 'off');
    expect(await again.get('codex')).toBe('off');
    expect(await again.all()).toEqual({ other: 'team' });
    const raw = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(raw).toEqual({ version: 1, partners: { other: { mode: 'team' } } });
  });

  it('不合法的伙伴 id / mode 回 INVALID 且不动文件', async () => {
    const userDataPath = tmp();
    const store = createCodexHistorySettingsStore({ userDataPath });
    await store.set('codex', 'team');
    for (const bad of ['', ' codex', 'codex ', 'a\nb', 'x'.repeat(201), null, 3]) {
      expect(await store.set(bad as unknown as string, 'task')).toEqual({ ok: false, code: 'INVALID' });
    }
    for (const bad of ['', 'ON', 'both', null, 1, undefined]) {
      expect(await store.set('codex', bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await store.get('codex')).toBe('team');
  });

  it('坏档（不是 JSON / 结构不对）一律当 off；下次 set 会重写干净', async () => {
    const userDataPath = tmp();
    const dir = join(userDataPath, CODEX_HISTORY_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{not json', 'utf8');
    const store = createCodexHistorySettingsStore({ userDataPath });
    expect(await store.get('codex')).toBe('off');
    expect(await store.all()).toEqual({});
    await store.set('codex', 'task');
    expect(await store.get('codex')).toBe('task');
    expect(JSON.parse(readFileSync(file, 'utf8')).partners.codex.mode).toBe('task');

    writeFileSync(file, JSON.stringify({ version: 1, partners: [] }), 'utf8');
    expect(await store.all()).toEqual({});
    writeFileSync(file, JSON.stringify({ version: 1, partners: { codex: { mode: 'bogus' } } }), 'utf8');
    expect(await store.get('codex')).toBe('off');
  });

  it('写档失败回 STORAGE，旧值不变，暂存档清掉', async () => {
    const userDataPath = tmp();
    const real = createCodexHistorySettingsStore({ userDataPath });
    await real.set('codex', 'team');
    const tmpNames: string[] = [];
    const realFs = await import('node:fs/promises');
    const fs: CodexHistoryFs = {
      readFile: (p, enc) => realFs.readFile(p, enc),
      writeFile: (p, data, opts) => {
        tmpNames.push(String(p));
        return realFs.writeFile(p, data, opts);
      },
      mkdir: (p, opts) => realFs.mkdir(p, opts),
      rm: (p, opts) => realFs.rm(p, opts),
      rename: async () => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
    };
    const store = createCodexHistorySettingsStore({ userDataPath, fs });
    expect(await store.set('codex', 'task')).toEqual({ ok: false, code: 'STORAGE' });
    expect(await real.get('codex')).toBe('team');
    expect(tmpNames.length).toBe(1);
    const left = readdirSync(join(userDataPath, CODEX_HISTORY_DIR_NAME)).filter((n) => n.includes('.tmp-'));
    expect(left).toEqual([]);
  });

  it('并发 set 全部持久化（写入排队不丢更新）', async () => {
    const userDataPath = tmp();
    const store = createCodexHistorySettingsStore({ userDataPath });
    await Promise.all(
      ['p1', 'p2', 'p3', 'p4', 'p5'].map((id, i) => store.set(id, i % 2 ? 'team' : 'task'))
    );
    expect(await store.all()).toEqual({ p1: 'task', p2: 'team', p3: 'task', p4: 'team', p5: 'task' });
  });
});

/* --------------------------------- 标题 --------------------------------- */

describe('codexHistory naming', () => {
  it('② 团队：团队名；私聊传伙伴显示名', () => {
    expect(codexHistoryName({ mode: 'team', baseName: '研发一队' })).toBe('研发一队');
    expect(codexHistoryName({ mode: 'team', baseName: '小克', taskTitle: '不该出现' })).toBe('小克');
    expect(codexHistoryName({ mode: 'off', baseName: '研发一队' })).toBe('');
  });

  it('③ 团队 · 任务名；没有任务名只用团队名', () => {
    expect(codexHistoryName({ mode: 'task', baseName: '研发一队', taskTitle: '做登录页' })).toBe(
      '研发一队 · 做登录页'
    );
    expect(codexHistoryName({ mode: 'task', baseName: '研发一队', taskTitle: '' })).toBe('研发一队');
    expect(codexHistoryName({ mode: 'task', baseName: '研发一队', taskTitle: '  \n\t ' })).toBe('研发一队');
    expect(codexHistoryName({ mode: 'task', baseName: '研发一队', taskTitle: null })).toBe('研发一队');
    expect(codexHistoryName({ mode: 'task', baseName: '', taskTitle: '只有任务' })).toBe('只有任务');
    expect(codexHistoryName({ mode: 'task', baseName: null, taskTitle: null })).toBe('');
  });

  it('去掉控制字符与换行，空白收成单空格', () => {
    expect(sanitizeCodexHistoryName('  研发\n一队\r\t 甲\u0000\u001b\u007f ')).toBe('研发一队 甲');
    expect(sanitizeCodexHistoryName('a\nb')).toBe('ab');
    expect(sanitizeCodexHistoryName(123)).toBe('');
    expect(sanitizeCodexHistoryName(null)).toBe('');
    expect(codexHistoryName({ mode: 'team', baseName: '团\n队\t名' })).toBe('团队名');
    expect(codexHistoryName({ mode: 'task', baseName: '团\n队', taskTitle: '任\t务' })).toBe('团队 · 任务');
  });

  it('最长 80 字（按码点算，不劈 emoji）', () => {
    const long = '团'.repeat(100);
    expect(Array.from(sanitizeCodexHistoryName(long)).length).toBe(80);
    const emoji = '😀'.repeat(90);
    const cut = sanitizeCodexHistoryName(emoji);
    expect(Array.from(cut).length).toBe(80);
    expect(cut).toBe('😀'.repeat(80));

    const base = '甲'.repeat(70);
    const name = codexHistoryName({ mode: 'task', baseName: base, taskTitle: '乙'.repeat(30) });
    expect(Array.from(name).length).toBe(80);
    expect(name.startsWith(base + ' · ')).toBe(true);
    expect(name).toBe(base + ' · ' + '乙'.repeat(7));

    // 团队名自己就 80 字：保住完整团队名，不带任务名
    const full = '丙'.repeat(80);
    expect(codexHistoryName({ mode: 'task', baseName: full, taskTitle: '任务' })).toBe(full);
    expect(Array.from(codexHistoryName({ mode: 'team', baseName: '丁'.repeat(200) })).length).toBe(80);
  });
});

/* ------------------------------- 映射存储 ------------------------------- */

describe('codexHistory threads store', () => {
  it('按账号 + 键读写，互不干扰；文件结构是 accounts[account][key]', async () => {
    const userDataPath = tmp();
    const store = createCodexHistoryThreadsStore({ userDataPath });
    expect(store.file).toBe(join(userDataPath, CODEX_HISTORY_DIR_NAME, CODEX_HISTORY_THREADS_FILE));
    const keyTeam = codexThreadKey({ channelId: 'c1', partnerId: 'codex', taskId: '' });
    const keyTask = codexThreadKey({ channelId: 'c1', partnerId: 'codex', taskId: 't9' });
    expect(keyTeam).not.toBe(keyTask);
    expect(codexThreadKey({ channelId: 'a|b', partnerId: 'codex' })).not.toBe(
      codexThreadKey({ channelId: 'a', partnerId: 'b|codex' })
    );

    expect(await store.read('acc1', keyTeam)).toEqual({ ok: true, record: null });
    expect(await store.write('acc1', keyTeam, REC)).toBe(true);
    expect(await store.read('acc1', keyTeam)).toEqual({ ok: true, record: REC });
    // 不同账号 / 不同键看不到
    expect(await store.read('acc2', keyTeam)).toEqual({ ok: true, record: null });
    expect(await store.read('acc1', keyTask)).toEqual({ ok: true, record: null });

    const other = { ...REC, threadId: '0199aaaa-bbbb-cccc-dddd-eeeeffff0002', named: false };
    expect(await store.write('acc2', keyTeam, other)).toBe(true);
    expect(await store.write('acc1', keyTask, { ...REC, fingerprint: null, boundary: null })).toBe(true);
    expect((await store.read('acc1', keyTeam)) as never).toEqual({ ok: true, record: REC });
    expect((await store.read('acc2', keyTeam)) as never).toEqual({ ok: true, record: other });

    // 只存指纹不存原文
    const raw = readFileSync(store.file, 'utf8');
    expect(raw).not.toContain('用户原话');
    const parsed = JSON.parse(raw);
    expect(Object.keys(parsed.accounts).sort()).toEqual(['acc1', 'acc2']);
    expect(parsed.accounts.acc1[keyTeam]).toEqual(REC);

    // 新实例重读
    const again = createCodexHistoryThreadsStore({ userDataPath });
    expect(await again.read('acc1', keyTeam)).toEqual({ ok: true, record: REC });
  });

  it('坏档改名搁置（.corrupt-*）后当空重来，之后写入正常', async () => {
    const userDataPath = tmp();
    const dir = join(userDataPath, CODEX_HISTORY_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, CODEX_HISTORY_THREADS_FILE);
    writeFileSync(file, '{"version":1,"accounts":', 'utf8');
    const store = createCodexHistoryThreadsStore({ userDataPath, now: () => 1234, random: () => 'abcdefgh-1234' });
    expect(await store.read('acc1', 'k')).toEqual({ ok: true, record: null });
    const names = readdirSync(dir);
    expect(names).toContain('threads.json.corrupt-1234-abcdefgh');
    expect(names).not.toContain('threads.json');
    expect(readFileSync(join(dir, 'threads.json.corrupt-1234-abcdefgh'), 'utf8')).toBe(
      '{"version":1,"accounts":'
    );
    expect(await store.write('acc1', 'k', REC)).toBe(true);
    expect(await store.read('acc1', 'k')).toEqual({ ok: true, record: REC });
  });

  it('结构不对也算坏档', async () => {
    const userDataPath = tmp();
    const dir = join(userDataPath, CODEX_HISTORY_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, CODEX_HISTORY_THREADS_FILE);
    for (const bad of ['[]', 'null', '{"accounts":[]}', '"x"']) {
      writeFileSync(file, bad, 'utf8');
      const store = createCodexHistoryThreadsStore({ userDataPath });
      expect(await store.read('acc1', 'k')).toEqual({ ok: true, record: null });
      expect(readdirSync(dir).some((n) => n.startsWith('threads.json.corrupt-'))).toBe(true);
    }
  });

  it('记录字段不合法：写回 false；档里坏条目当没有（不整档丢）', async () => {
    const userDataPath = tmp();
    const store = createCodexHistoryThreadsStore({ userDataPath });
    expect(await store.write('acc1', 'k', { ...REC, threadId: '../bad' })).toBe(false);
    expect(await store.write('acc1', 'k', { ...REC, fingerprint: 'xyz' })).toBe(false);
    expect(await store.write('', 'k', REC)).toBe(false);

    const dir = join(userDataPath, CODEX_HISTORY_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, CODEX_HISTORY_THREADS_FILE),
      JSON.stringify({
        version: 1,
        accounts: {
          acc1: {
            ok: REC,
            bad: { threadId: 'x y', fingerprint: null, boundary: null },
            bad2: { threadId: REC.threadId, fingerprint: '__', boundary: null },
          },
        },
      }),
      'utf8'
    );
    const fresh = createCodexHistoryThreadsStore({ userDataPath });
    expect(await fresh.read('acc1', 'ok')).toEqual({ ok: true, record: REC });
    expect(await fresh.read('acc1', 'bad')).toEqual({ ok: true, record: null });
    expect(await fresh.read('acc1', 'bad2')).toEqual({ ok: true, record: null });
  });

  it('读失败回 { ok:false }（不抛）；搁置失败也回 { ok:false }', async () => {
    const userDataPath = tmp();
    const dir = join(userDataPath, CODEX_HISTORY_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, CODEX_HISTORY_THREADS_FILE);

    const realFs = await import('node:fs/promises');
    const readFail: CodexHistoryFs = {
      readFile: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
      writeFile: (p, data, opts) => realFs.writeFile(p, data, opts),
      mkdir: (p, opts) => realFs.mkdir(p, opts),
      rm: (p, opts) => realFs.rm(p, opts),
      rename: (from, to) => realFs.rename(from, to),
    };
    const store = createCodexHistoryThreadsStore({ userDataPath, fs: readFail });
    expect(await store.read('acc1', 'k')).toEqual({ ok: false });
    expect(await store.write('acc1', 'k', REC)).toBe(false);

    // 坏档 + 改名失败 → { ok:false }
    writeFileSync(file, 'broken', 'utf8');
    const renameFail: CodexHistoryFs = {
      ...readFail,
      readFile: (p, enc) => realFs.readFile(p, enc),
      rename: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    };
    const store2 = createCodexHistoryThreadsStore({ userDataPath, fs: renameFail });
    expect(await store2.read('acc1', 'k')).toEqual({ ok: false });
  });

  it('写入走临时档 + renameWithRetry（EPERM 后重试成功），失败清暂存档', async () => {
    const userDataPath = tmp();
    const realFs = await import('node:fs/promises');
    const renames: Array<[string, string]> = [];
    let fails = 2;
    const fs: CodexHistoryFs = {
      readFile: (p, enc) => realFs.readFile(p, enc),
      writeFile: (p, d, o) => realFs.writeFile(p, d, o),
      mkdir: (p, o) => realFs.mkdir(p, o),
      rm: (p, o) => realFs.rm(p, o),
      rename: async (from, to) => {
        renames.push([from, to]);
        if (fails > 0) {
          fails--;
          throw Object.assign(new Error('locked'), { code: 'EPERM' });
        }
        return realFs.rename(from, to);
      },
    };
    const store = createCodexHistoryThreadsStore({ userDataPath, fs });
    expect(await store.write('acc1', 'k', REC)).toBe(true);
    expect(renames.length).toBe(3);
    expect(renames[0][0]).toContain('threads.json.tmp-');
    expect(renames[0][1]).toBe(store.file);
    expect(await store.read('acc1', 'k')).toEqual({ ok: true, record: REC });
  });

  it('并发写不同账号/键不丢更新', async () => {
    const userDataPath = tmp();
    const store = createCodexHistoryThreadsStore({ userDataPath });
    const jobs: Array<Promise<boolean>> = [];
    for (let i = 0; i < 12; i++) {
      jobs.push(
        store.write(`acc${i % 3}`, `key${i}`, {
          threadId: `0199aaaa-bbbb-cccc-dddd-eeeeffff${String(i).padStart(4, '0')}`,
          fingerprint: i % 2 ? FP_A : null,
          boundary: i % 2 ? FP_B : null,
          named: i % 2 === 0,
        })
      );
    }
    expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
    for (let i = 0; i < 12; i++) {
      const got = await store.read(`acc${i % 3}`, `key${i}`);
      expect(got.ok).toBe(true);
      if (got.ok) expect(got.record?.threadId.endsWith(String(i).padStart(4, '0'))).toBe(true);
    }
  });
});

/* ------------------------------ 续接算法（protocol） ------------------------------ */

describe('codexWorkspace history fingerprint / injections', () => {
  const msgs = (pairs: Array<[string, string]>) => codexHistoryMessages(pairs);
  const fp = (role: 'user' | 'assistant', text: string) => codexHistoryFingerprint(role, text);

  it('指纹是 角色 \\0 内容的 sha256 hex', () => {
    const expected = createHashHex("user\u0000你好");
    expect(fp('user', '你好')).toBe(expected);
    expect(fp('assistant', '你好')).not.toBe(expected);
    expect(fp('user', '你好')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('历史摊成 user/assistant 消息，跳过不成形的对', () => {
    expect(msgs([['问1', '答1']])).toEqual([
      { role: 'user', text: '问1' },
      { role: 'assistant', text: '答1' },
    ]);
    expect(codexHistoryMessages([['只有问'] as never, ['问2', '答2'], null as never, [1, 2] as never])).toEqual([
      { role: 'user', text: '问2' },
      { role: 'assistant', text: '答2' },
    ]);
    expect(codexHistoryMessages(undefined as never)).toEqual([]);
  });

  it('从后往前找指纹：user 锚点跳过它紧跟的 assistant；assistant 锚点只跳它自己', () => {
    const messages = msgs([
      ['问1', '答1'],
      ['问2', '答2'],
      ['问3', '答3'],
    ]);
    // user 锚点在问2（index 2）→ 跳过 index 2,3 → 只补 问3/答3
    expect(codexHistoryInjections(messages, fp('user', '问2'), null)).toEqual([
      { role: 'user', text: '问3' },
      { role: 'assistant', text: '答3' },
    ]);
    // assistant 锚点在答2（index 3）→ 跳过 index 3 → 同样只补 问3/答3
    expect(codexHistoryInjections(messages, fp('assistant', '答2'), null)).toEqual([
      { role: 'user', text: '问3' },
      { role: 'assistant', text: '答3' },
    ]);
    // user 锚点在最后一对（问3）→ 跳过 问3/答3 → 空
    expect(codexHistoryInjections(messages, fp('user', '问3'), null)).toEqual([]);
    // assistant 锚点在最后一对（答3）→ 跳过答3 → 空
    expect(codexHistoryInjections(messages, fp('assistant', '答3'), null)).toEqual([]);
  });

  it('相同问题用答复指纹定位，保留在其他窗口完成的同名问答', () => {
    const messages = msgs([['继续','第一答'],['中间','另一答'],['继续','第二答']]);
    expect(codexHistoryInjections(messages, fp('user','继续'), null, fp('assistant','第一答')))
      .toEqual(messages.slice(2));
  });

  it('从后往前优先：重复内容取最后一处', () => {
    const messages = msgs([
      ['继续', '好的1'],
      ['别的', '答'],
      ['继续', '好的2'],
      ['最后', '答'],
    ]);
    // 最后一个 user "继续" 在 index 4，跳过 4,5 → 补 最后/答
    expect(codexHistoryInjections(messages, fp('user', '继续'), null)).toEqual([
      { role: 'user', text: '最后' },
      { role: 'assistant', text: '答' },
    ]);
  });

  it('找不到指纹用 boundary；都找不到就把历史全部注入，不猜', () => {
    const messages = msgs([
      ['问1', '答1'],
      ['问2', '答2'],
    ]);
    expect(codexHistoryInjections(messages, 'f'.repeat(64), fp('assistant', '答1'))).toEqual([
      { role: 'user', text: '问2' },
      { role: 'assistant', text: '答2' },
    ]);
    expect(codexHistoryInjections(messages, 'f'.repeat(64), null)).toEqual(messages);
    expect(codexHistoryInjections(messages, null, null)).toEqual(messages);
    expect(codexHistoryInjections([], fp('user', 'x'), fp('assistant', 'y'))).toEqual([]);
    // boundary 是 user 锚点也按锚点规则（跳过它和紧跟的 assistant）
    expect(codexHistoryInjections(messages, null, fp('user', '问1'))).toEqual([
      { role: 'user', text: '问2' },
      { role: 'assistant', text: '答2' },
    ]);
  });
});

function createHashHex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/* --------------------------------- 计划 --------------------------------- */

describe('codexHistory service plan', () => {
  function fakeThreads() {
    const map = new Map<string, CodexHistoryRecord>();
    const calls: Array<{ op: string; accountId: string; key: string; record?: CodexHistoryRecord }> = [];
    return {
      calls,
      map,
      threads: {
        async read(accountId: string, key: string) {
          calls.push({ op: 'read', accountId, key });
          return { ok: true as const, record: map.get(`${accountId}\u001f${key}`) ?? null };
        },
        async write(accountId: string, key: string, record: CodexHistoryRecord) {
          calls.push({ op: 'write', accountId, key, record });
          map.set(`${accountId}\u001f${key}`, record);
          return true;
        },
      },
    };
  }
  const mode = (m: CodexHistoryMode) => ({ get: async () => m });

  it('off → null；不读映射也不拿并发守卫', async () => {
    const f = fakeThreads();
    const svc = createCodexHistoryService({
      settings: mode('off'),
      threads: f.threads,
      context: async () => ({ accountId: 'acc1', baseName: '团队' }),
    });
    expect(await svc.planFor({ partnerId: 'codex', channelId: 'c1' })).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it('缺 partnerId / 取设置抛错 / 取上下文失败 → null（降级 ①，不抛）', async () => {
    const f = fakeThreads();
    const base = { threads: f.threads, context: async () => ({ accountId: 'acc1', baseName: '团队' }) };
    expect(
      await createCodexHistoryService({ ...base, settings: mode('team') }).planFor({ channelId: 'c1' })
    ).toBeNull();
    expect(
      await createCodexHistoryService({ ...base, settings: mode('team') }).planFor(null)
    ).toBeNull();
    expect(
      await createCodexHistoryService({
        ...base,
        settings: { get: async () => { throw new Error('boom'); } },
      }).planFor({ partnerId: 'codex' })
    ).toBeNull();
    expect(
      await createCodexHistoryService({
        ...base,
        settings: mode('team'),
        context: async () => { throw new Error('boom'); },
      }).planFor({ partnerId: 'codex' })
    ).toBeNull();
    expect(
      await createCodexHistoryService({
        ...base,
        settings: mode('team'),
        context: async () => ({ ok: false }),
      }).planFor({ partnerId: 'codex' })
    ).toBeNull();
    expect(
      await createCodexHistoryService({
        ...base,
        settings: mode('team'),
        context: async () => ({ accountId: '', baseName: '团队' }),
      }).planFor({ partnerId: 'codex' })
    ).toBeNull();
  });

  it('标题和键：② 只用团队名，键=频道|伙伴|空；③ 带任务编号；私聊用伙伴显示名', async () => {
    const f = fakeThreads();
    const ctxCalls: unknown[] = [];
    const mk = (m: CodexHistoryMode, ctx: Record<string, unknown>) =>
      createCodexHistoryService({
        settings: mode(m),
        threads: f.threads,
        context: async (job) => {
          ctxCalls.push(job);
          return { accountId: 'acc1', ...ctx } as never;
        },
      });

    const job = { partnerId: 'codex', channelId: 'c1', runId: 'r1', teamChannel: true };
    const pTeam = await mk('team', { baseName: '研发一队', taskTitle: '做登录', taskId: 't9' }).planFor(job);
    expect(pTeam).not.toBeNull();
    expect(pTeam!.mode).toBe('team');
    expect(pTeam!.name).toBe('研发一队');

    const pTask = await mk('task', { baseName: '研发一队', taskTitle: '做登录', taskId: 't9' }).planFor(job);
    expect(pTask!.mode).toBe('task');
    expect(pTask!.name).toBe('研发一队 · 做登录');

    const pNoTask = await mk('task', { baseName: '研发一队', taskTitle: null, taskId: null }).planFor(job);
    expect(pNoTask!.name).toBe('研发一队');

    await pTeam!.read();
    await pTask!.read();
    await pNoTask!.read();
    const reads = f.calls.filter((c) => c.op === 'read');
    expect(reads[0].accountId).toBe('acc1');
    expect(reads[0].key).toBe(codexThreadKey({ channelId: 'c1', partnerId: 'codex', taskId: '' }));
    expect(reads[1].key).toBe(codexThreadKey({ channelId: 'c1', partnerId: 'codex', taskId: 't9' }));
    expect(reads[2].key).toBe(codexThreadKey({ channelId: 'c1', partnerId: 'codex', taskId: '' }));
    expect(reads[0].key).not.toBe(reads[1].key);

    // 私聊：上下文给的 baseName 是伙伴显示名
    const pp = await mk('task', { baseName: '小克', taskTitle: null, taskId: null }).planFor({
      partnerId: 'codex',
      channelId: 'direct-1',
      teamChannel: false,
    });
    expect(pp!.name).toBe('小克');
    await pp!.read();
    expect(f.calls[f.calls.length - 1].key).toBe(
      codexThreadKey({ channelId: 'direct-1', partnerId: 'codex', taskId: '' })
    );

    // 写转发到同一个账号+键
    await pTeam!.write(REC);
    const w = f.calls[f.calls.length - 1];
    expect(w).toEqual({
      op: 'write',
      accountId: 'acc1',
      key: codexThreadKey({ channelId: 'c1', partnerId: 'codex', taskId: '' }),
      record: REC,
    });
    // 标题为空（拿不到名字）→ null
    expect(
      await mk('team', { baseName: '', taskTitle: null, taskId: null }).planFor(job)
    ).toBeNull();
  });

  it('同键并发：第一轮拿到 release，期间第二轮 acquire 得 null，释放后又能拿；不同键/账号互不影响', async () => {
    const f = fakeThreads();
    const svc = createCodexHistoryService({
      settings: mode('team'),
      threads: f.threads,
      context: async (job) =>
        (job as { account?: string }).account
          ? { ok: true as const, context: { accountId: String((job as { account?: string }).account), baseName: '团队' } }
          : { ok: true as const, context: { accountId: 'acc1', baseName: '团队' } },
    });
    const job1 = { partnerId: 'codex', channelId: 'c1' };
    const p1 = (await svc.planFor(job1))!;
    const p2 = (await svc.planFor(job1))!;
    const release = p1.acquire();
    expect(typeof release).toBe('function');
    expect(p2.acquire()).toBeNull();
    // 别的键可以拿
    const pOther = (await svc.planFor({ partnerId: 'codex', channelId: 'c2' }))!;
    const relOther = pOther.acquire();
    expect(typeof relOther).toBe('function');
    // 别的账号同一个键也可以拿
    const jobAcc2 = { partnerId: 'codex', channelId: 'c1', account: 'acc2' } as unknown as typeof job1;
    const pAcc2 = (await svc.planFor(jobAcc2))!;
    const relAcc2 = pAcc2.acquire();
    expect(typeof relAcc2).toBe('function');

    // 别的键/别的账号被占着不影响 p2
    release!();
    const rel2 = p2.acquire();
    expect(typeof rel2).toBe('function');
    // 旧 release 再调不会把 p2 的守卫放掉
    release!();
    expect((await svc.planFor(job1))!.acquire()).toBeNull();
    // 别的键还被 pOther 占着
    expect((await svc.planFor({ partnerId: 'codex', channelId: 'c2' }))!.acquire()).toBeNull();
    rel2!();
    relOther!();
    relAcc2!();
    expect(typeof (await svc.planFor(job1))!.acquire()).toBe('function');
    expect(typeof (await svc.planFor({ partnerId: 'codex', channelId: 'c2' }))!.acquire()).toBe('function');
  });

  it('acquire 释放后同键能再拿（重复 release 幂等）', async () => {
    const f = fakeThreads();
    const svc = createCodexHistoryService({
      settings: mode('task'),
      threads: f.threads,
      context: async () => ({ accountId: 'acc1', baseName: '团队', taskTitle: '任务', taskId: 't1' }),
    });
    const job = { partnerId: 'codex', channelId: 'c1' };
    const p1 = (await svc.planFor(job))!;
    const p2 = (await svc.planFor(job))!;
    const rel = p1.acquire()!;
    expect(p2.acquire()).toBeNull();
    rel();
    const rel2 = p2.acquire();
    expect(typeof rel2).toBe('function');
    rel(); // 旧 release 再调不会把 p2 的守卫放掉
    expect((await svc.planFor(job))!.acquire()).toBeNull();
    rel2!();
    expect(typeof (await svc.planFor(job))!.acquire()).toBe('function');
  });

  it('映射读/写抛错或回失败都不抛出：read 回 {ok:false}，write 回 false（上层据此降级 ①）', async () => {
    const svcThrow = createCodexHistoryService({
      settings: mode('team'),
      threads: {
        read: async () => { throw new Error('boom'); },
        write: async () => { throw new Error('boom'); },
      },
      context: async () => ({ accountId: 'acc1', baseName: '团队' }),
    });
    const p = (await svcThrow.planFor({ partnerId: 'codex', channelId: 'c1' }))!;
    expect(await p.read()).toEqual({ ok: false });
    expect(await p.write(REC)).toBe(false);

    const svcBad = createCodexHistoryService({
      settings: mode('team'),
      threads: {
        read: async () => ({ ok: false }),
        write: async () => false,
      },
      context: async () => ({ accountId: 'acc1', baseName: '团队' }),
    });
    const p2 = (await svcBad.planFor({ partnerId: 'codex', channelId: 'c1' }))!;
    expect(await p2.read()).toEqual({ ok: false });
    expect(await p2.write(REC)).toBe(false);
  });
});

/* --------------------------------- 上下文 --------------------------------- */

describe('codexHistory context', () => {
  const accountsOk = (activeId: string | null) => ({
    read: async () => ({
      ok: true as const,
      data: { providers: { codex: { activeId }, claude: { activeId: 'other' } } },
    }),
  });

  function fakeRequest(routes: Record<string, unknown>) {
    const calls: Array<[string, string]> = [];
    const request = async (path: string, method: string) => {
      calls.push([path, method]);
      if (path in routes) return routes[path];
      throw new Error(`404 ${path}`);
    };
    return { calls, request };
  }

  it('账号：activeId 用作 accountId；系统默认用 system，读失败不留档', async () => {
    const { request } = fakeRequest({ '/v1/partners': { items: [{ id: 'codex', name: '小克' }] } });
    const ctx = createCodexHistoryContext({ accounts: accountsOk('acc-9'), request });
    expect((await ctx({ partnerId: 'codex', teamChannel: false })) as never).toEqual({
      ok: true,
      context: { accountId: 'acc-9', baseName: '小克', taskTitle: null, taskId: null },
    });
    const ctxNull = createCodexHistoryContext({ accounts: accountsOk(null), request });
    expect(((await ctxNull({ partnerId: 'codex' })) as never as { context: { accountId: string } }).context.accountId).toBe(
      'system'
    );
    expect(await ctxNull({ partnerId: 'codex', codexHome: 'other' })).toEqual({ ok: false });
    expect(await ctx({ partnerId: 'codex', codexHome: null })).toEqual({ ok: false });
    const ctxFail = createCodexHistoryContext({
      accounts: { read: async () => ({ ok: false as const }) },
      request,
    });
    expect(await ctxFail({ partnerId: 'codex' })).toEqual({ ok: false });
    const ctxThrow = createCodexHistoryContext({
      accounts: { read: async () => { throw new Error('boom'); } },
      request,
    });
    expect(await ctxThrow({ partnerId: 'codex' })).toEqual({ ok: false });
  });

  it('团队频道：团队名来自 /v1/channels；任务按 assignRunId / reviewRunId 匹配本次 runId', async () => {
    const routes = {
      '/v1/channels': {
        items: [
          { id: 'c1', kind: 'team', name: '研发一队' },
          { id: 'c2', kind: 'team', name: '别的队' },
        ],
      },
      '/v1/channels/c1/goal': {
        goalTitle: '总目标',
        tasks: [
          { id: 't1', title: '做登录页', assignRunId: 'r0', reviewRunId: 'r1' },
          { id: 't2', title: '做注册页', assignRunId: 'r2', reviewRunId: null },
          { id: 't3', title: '', assignRunId: 'r3' },
        ],
      },
    };
    const { calls, request } = fakeRequest(routes);
    const ctx = createCodexHistoryContext({ accounts: accountsOk('acc1'), request });

    // 任务被指派给本次 run
    expect(await ctx({ partnerId: 'codex', channelId: 'c1', runId: 'r0', teamChannel: true })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: '研发一队', taskTitle: '做登录页', taskId: 't1' },
    });
    // 任务验收给本次 run
    expect(await ctx({ partnerId: 'codex', channelId: 'c1', runId: 'r1', teamChannel: true })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: '研发一队', taskTitle: '做登录页', taskId: 't1' },
    });
    expect(await ctx({ partnerId: 'codex', channelId: 'c1', runId: 'r2', teamChannel: true })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: '研发一队', taskTitle: '做注册页', taskId: 't2' },
    });
    // 没匹配任务 → 没有任务名/编号（③ 只用团队名）
    expect(await ctx({ partnerId: 'codex', channelId: 'c1', runId: 'rX', teamChannel: true })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: '研发一队', taskTitle: null, taskId: null },
    });
    // 不同频道名跟着 job.channelId 走（c2 没有 goal 接口 → 没有任务名，仍回团队名）
    expect(await ctx({ partnerId: 'codex', channelId: 'c2', runId: 'r0', teamChannel: true })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: '别的队', taskTitle: null, taskId: null },
    });
    expect(calls).toContainEqual(['/v1/channels/c1/goal', 'GET']);
    expect(calls).toContainEqual(['/v1/channels', 'GET']);
  });

  it('团队频道：频道名/任务接口失败不抛，拿不到名字就让标题为空（上层降级 ①）', async () => {
    const { request } = fakeRequest({});
    const ctx = createCodexHistoryContext({ accounts: accountsOk('acc1'), request });
    expect(await ctx({ partnerId: 'codex', channelId: 'c1', runId: 'r1', teamChannel: true })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: null, taskTitle: null, taskId: null },
    });
    // 没有 request（离线）也一样
    const offline = createCodexHistoryContext({ accounts: accountsOk('acc1'), request: null });
    expect(await offline({ partnerId: 'codex', channelId: 'c1', runId: 'r1', teamChannel: true })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: null, taskTitle: null, taskId: null },
    });
  });

  it('私聊：用伙伴显示名（/v1/partners），拿不到退回本地伙伴表；不查团队/任务接口', async () => {
    const { calls, request } = fakeRequest({ '/v1/partners': { items: [{ id: 'codex', name: '柯德' }] } });
    const ctx = createCodexHistoryContext({ accounts: accountsOk('acc1'), request });
    expect(await ctx({ partnerId: 'codex', channelId: 'direct-1', runId: 'r1', teamChannel: false })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: '柯德', taskTitle: null, taskId: null },
    });
    expect(calls.map((c) => c[0])).toEqual(['/v1/partners']);

    const failReq = fakeRequest({});
    const ctx2 = createCodexHistoryContext({
      accounts: accountsOk('acc1'),
      request: failReq.request,
      partnerName: (id) => (id === 'codex' ? '本地小克' : null),
    });
    expect(await ctx2({ partnerId: 'codex', channelId: 'direct-1', teamChannel: false })).toEqual({
      ok: true,
      context: { accountId: 'acc1', baseName: '本地小克', taskTitle: null, taskId: null },
    });
  });

  it('缺 partnerId 回 { ok:false }', async () => {
    const ctx = createCodexHistoryContext({ accounts: accountsOk('acc1'), request: null });
    expect(await ctx({ channelId: 'c1' })).toEqual({ ok: false });
  });
});
