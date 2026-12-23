// @vitest-environment node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalUsage, cacheFilePath, localDay, sessionIdFromFileName, type LocalUsageService } from '../src/main/usage/usageLocal';
import type { LocalUsageData, LocalUsageRow, LocalUsageTotals } from '../src/shared/usageLocal/types';

const tempDirs: string[] = [];
const services: LocalUsageService[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of services.splice(0)) s.dispose();
  for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function makeRoot(): Promise<{ root: string; home: string; userData: string }> {
  const root = await mkdtemp(join(tmpdir(), 'tellurion-usage-local-'));
  tempDirs.push(root);
  return { root, home: join(root, 'home'), userData: join(root, 'userData') };
}

async function writeLines(file: string, lines: string[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, lines.join('\n') + '\n', 'utf8');
}

function claudePath(home: string, project: string, name: string): string {
  return join(home, '.claude', 'projects', project, name);
}

function codexPath(home: string, day: string, name: string): string {
  return join(home, '.codex', 'sessions', day, name);
}

function makeService(root: { home: string; userData: string }, overrides: Partial<Parameters<typeof createLocalUsage>[0]> = {}): LocalUsageService {
  const svc = createLocalUsage({
    userDataPath: root.userData,
    homeDir: root.home,
    env: {},
    limits: { refreshMs: 60_000 },
    ...overrides,
  });
  services.push(svc);
  return svc;
}

const tsOf = (y: number, m: number, d: number, h = 12, mi = 0): string => new Date(y, m - 1, d, h, mi, 0, 0).toISOString();

interface ClaudeOpts {
  ts: string;
  id?: string | null;
  requestId?: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  text?: string;
}

function claudeLine(o: ClaudeOpts): string {
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: [{ type: 'text', text: o.text ?? 'SOME CHAT TEXT' }],
    model: o.model ?? 'claude-sonnet-4-5',
    usage: {
      input_tokens: o.input ?? 10,
      output_tokens: o.output ?? 5,
      cache_read_input_tokens: o.cacheRead ?? 0,
      cache_creation_input_tokens: o.cacheWrite ?? 0,
    },
  };
  if (o.id !== null) message.id = o.id ?? 'msg_default';
  return JSON.stringify({ type: 'assistant', timestamp: o.ts, requestId: o.requestId ?? 'req_default', message });
}

function claudeUserLine(ts: string, text = 'TOP SECRET USER TEXT'): string {
  return JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });
}

interface UsageNumbersInput {
  input?: number;
  output?: number;
  cached?: number;
  write?: number;
  reasoning?: number;
}

function usageObj(o: UsageNumbersInput): Record<string, number> {
  const input = o.input ?? 0;
  const output = o.output ?? 0;
  return {
    input_tokens: input,
    cached_input_tokens: o.cached ?? 0,
    cache_write_input_tokens: o.write ?? 0,
    output_tokens: output,
    reasoning_output_tokens: o.reasoning ?? 0,
    total_tokens: input + output,
  };
}

function codexMeta(ts: string, sessionId: string, cwd = 'C:\\Users\\secret\\my-secret-project'): string {
  return JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: sessionId, timestamp: ts, cwd, originator: 'codex_cli_rs', cli_version: '0.55.0' } });
}

function codexTurn(ts: string, turnId: string, model: string): string {
  return JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { turn_id: turnId, model, cwd: 'C:\\Users\\secret\\my-secret-project' } });
}

interface CodexRecordOpts {
  ts: string;
  sessionId: string;
  turnId: string;
  responseId?: string;
  model?: string;
  usage: UsageNumbersInput;
  turnTotal?: UsageNumbersInput;
  threadTotal?: UsageNumbersInput;
}

function codexRecord(o: CodexRecordOpts): string {
  return JSON.stringify({
    timestamp: o.ts,
    type: 'token_usage_record',
    payload: {
      thread_id: 'thread-1',
      turn_id: o.turnId,
      session_id: o.sessionId,
      root_turn_id: o.turnId,
      response_id: o.responseId ?? 'resp-1',
      model: o.model ?? 'gpt-5-codex',
      usage: usageObj(o.usage),
      turn_token_usage: usageObj(o.turnTotal ?? o.usage),
      thread_token_usage: usageObj(o.threadTotal ?? o.usage),
    },
  });
}

function codexTokenCount(ts: string, ordinal: number, last: UsageNumbersInput | null, total: UsageNumbersInput | null): string {
  return JSON.stringify({
    timestamp: ts,
    ordinal,
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: total ? usageObj(total) : null, last_token_usage: last ? usageObj(last) : null, model_context_window: 258400 } },
  });
}

function rowsOf(data: LocalUsageData): LocalUsageRow[] {
  return data.rows;
}

function sumOf(data: LocalUsageData): LocalUsageTotals {
  return data.totals;
}

describe('Claude transcripts', () => {
  it('aggregates by local day, model and partner with cache fields folded into input', async () => {
    const root = await makeRoot();
    const day1 = tsOf(2026, 12, 15, 10);
    const day2 = tsOf(2026, 12, 14, 9);
    await writeLines(claudePath(root.home, 'proj-secret', 'sess-a.jsonl'), [
      claudeUserLine(day1),
      claudeLine({ ts: day1, id: 'msg_1', input: 100, output: 50, cacheRead: 1000, cacheWrite: 200, model: 'claude-sonnet-4-5' }),
      claudeLine({ ts: day1, id: 'msg_2', input: 20, output: 10, model: 'claude-sonnet-4-5' }),
      claudeLine({ ts: day2, id: 'msg_3', input: 5, output: 2, model: 'claude-haiku-5-5' }),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.scanning).toBe(false);
    expect(r.data.partial).toBe(false);
    expect(typeof r.data.updatedAt).toBe('number');
    expect(rowsOf(r.data)).toEqual([
      {
        partner: 'claude',
        day: localDay(Date.parse(day1)),
        model: 'claude-sonnet-4-5',
        input: 1320,
        output: 60,
        cacheRead: 1000,
        cacheWrite: 200,
        requests: 2,
      },
      {
        partner: 'claude',
        day: localDay(Date.parse(day2)),
        model: 'claude-haiku-5-5',
        input: 5,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        requests: 1,
      },
    ]);
    expect(sumOf(r.data)).toEqual({ input: 1325, output: 62, cacheRead: 1000, cacheWrite: 200, requests: 3 });
  });

  it('de-duplicates the same assistant message by message id, within a file and across subagent files', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'proj', 'sess-a.jsonl'), [
      // Same message repeated three times (streamed content blocks), same usage.
      claudeLine({ ts, id: 'msg_dup', requestId: 'req_dup', input: 40, output: 8 }),
      claudeLine({ ts, id: 'msg_dup', requestId: 'req_dup', input: 40, output: 8 }),
      claudeLine({ ts, id: 'msg_dup', requestId: 'req_dup', input: 40, output: 8 }),
      claudeLine({ ts, id: 'msg_other', requestId: 'req_other', input: 10, output: 2 }),
    ]);
    // Subagent transcript holds the same message id again plus its own message.
    await writeLines(claudePath(root.home, 'proj', join('sess-a', 'subagents', 'agent-1.jsonl')), [
      claudeLine({ ts, id: 'msg_dup', requestId: 'req_dup', input: 40, output: 8 }),
      claudeLine({ ts, id: 'msg_sub', requestId: 'req_sub', input: 7, output: 3 }),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows).toHaveLength(1);
    expect(r.data.rows[0]).toMatchObject({ partner: 'claude', input: 57, output: 13, requests: 3 });
    expect(r.data.totals.requests).toBe(3);
  });

  it('falls back to requestId/uuid, skips malformed lines and zero-token records, and defaults the model to unknown', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const noId = JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      requestId: 'req_only',
      message: { model: '', usage: { input_tokens: 3, output_tokens: 4 } },
    });
    const noIdDup = noId;
    const uuidOnly = JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      uuid: 'line-uuid-1',
      message: { usage: { input_tokens: 1, output_tokens: 1 } },
    });
    const negative = JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      message: { id: 'msg_neg', model: 'claude-sonnet-4-5', usage: { input_tokens: -50, output_tokens: 2, cache_read_input_tokens: 'oops' } },
    });
    const zero = JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      message: { id: 'msg_zero', model: 'claude-sonnet-4-5', usage: { input_tokens: 0, output_tokens: 0 } },
    });
    const noTs = JSON.stringify({ type: 'assistant', message: { id: 'msg_nots', usage: { input_tokens: 9, output_tokens: 9 } } });
    const badTs = JSON.stringify({ type: 'assistant', timestamp: 'not-a-date', message: { id: 'msg_badts', usage: { input_tokens: 9, output_tokens: 9 } } });
    const noUsage = JSON.stringify({ type: 'assistant', timestamp: ts, message: { id: 'msg_nousage', model: 'claude-sonnet-4-5' } });
    const noIds = JSON.stringify({ type: 'assistant', timestamp: ts, message: { usage: { input_tokens: 5, output_tokens: 5 } } });
    await writeLines(claudePath(root.home, 'proj', 'sess-bad.jsonl'), [
      'not json at all',
      '{"type":"assistant","timestamp":', // truncated
      '{}',
      claudeUserLine(ts),
      noId,
      noIdDup,
      uuidOnly,
      negative,
      zero,
      noTs,
      badTs,
      noUsage,
      noIds,
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // noId (3/4, counted once) + uuidOnly (1/1) + negative (0/2) = input 4, output 7, requests 3
    expect(r.data.rows).toEqual([
      { partner: 'claude', day: localDay(Date.parse(ts)), model: 'claude-sonnet-4-5', input: 0, output: 2, cacheRead: 0, cacheWrite: 0, requests: 1 },
      { partner: 'claude', day: localDay(Date.parse(ts)), model: 'unknown', input: 4, output: 5, cacheRead: 0, cacheWrite: 0, requests: 2 },
    ]);
  });
});

describe('Codex rollout files', () => {
  it('uses token_usage_record deltas and ignores the mirrored token_count events (no double count)', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 11);
    const file = codexPath(root.home, '2026/12/15', 'rollout-2026-12-15T11-00-00-11111111-1111-1111-1111-111111111111.jsonl');
    await writeLines(file, [
      codexMeta(ts, 'sess-1'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      codexRecord({ ts, sessionId: 'sess-1', turnId: 'turn-1', responseId: 'r1', usage: { input: 100, cached: 40, output: 10 } }),
      codexTokenCount(ts, 1, { input: 100, cached: 40, output: 10 }, { input: 100, cached: 40, output: 10 }),
      codexRecord({
        ts,
        sessionId: 'sess-1',
        turnId: 'turn-1',
        responseId: 'r2',
        usage: { input: 50, cached: 0, output: 5 },
        turnTotal: { input: 150, cached: 40, output: 15 },
        threadTotal: { input: 150, cached: 40, output: 15 },
      }),
      codexTokenCount(ts, 2, { input: 50, cached: 0, output: 5 }, { input: 150, cached: 40, output: 15 }),
      JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'message', content: [{ type: 'input_text', text: 'TOP SECRET CODEX CHAT' }] } }),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows).toEqual([
      { partner: 'codex', day: localDay(Date.parse(ts)), model: 'gpt-5-codex', input: 150, output: 15, cacheRead: 40, cacheWrite: 0, requests: 2 },
    ]);
  });

  it('de-duplicates token_usage_record by session + turn + response, across lines and files', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 11);
    const rec = (responseId: string, input: number) =>
      codexRecord({ ts, sessionId: 'sess-1', turnId: 'turn-1', responseId, usage: { input, output: 1 } });
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-a.jsonl'), [
      codexMeta(ts, 'sess-1'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      rec('r1', 100),
      rec('r1', 100), // same line repeated
      rec('r2', 20),
    ]);
    // Another file for the same session (resumed/forked) repeats r1 and adds r3.
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-b.jsonl'), [
      codexMeta(ts, 'sess-1'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      rec('r1', 100),
      rec('r3', 5),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows).toHaveLength(1);
    expect(r.data.rows[0]).toMatchObject({ partner: 'codex', input: 125, output: 3, requests: 3 });
  });

  it('falls back to token_count last_token_usage deltas when there are no token_usage_record lines', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 12);
    const file = codexPath(root.home, '2026/12/15', 'rollout-legacy.jsonl');
    await writeLines(file, [
      codexMeta(ts, 'sess-legacy'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      codexTokenCount(ts, 1, { input: 30, cached: 5, output: 7 }, { input: 30, cached: 5, output: 7 }),
      codexTokenCount(ts, 2, { input: 30, cached: 0, output: 7 }, { input: 60, cached: 5, output: 14 }),
      // Mirrored duplicate of ordinal 2 must not add again.
      codexTokenCount(ts, 2, { input: 30, cached: 0, output: 7 }, { input: 60, cached: 5, output: 14 }),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows).toEqual([
      { partner: 'codex', day: localDay(Date.parse(ts)), model: 'gpt-5-codex', input: 60, output: 14, cacheRead: 5, cacheWrite: 0, requests: 2 },
    ]);
  });

  it('uses the positive difference of total_token_usage when last_token_usage is missing (cumulative is never summed)', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 12);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-cumulative.jsonl'), [
      codexMeta(ts, 'sess-cum'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      codexTokenCount(ts, 1, null, { input: 10, output: 2 }),
      codexTokenCount(ts, 2, null, { input: 10, output: 2 }), // unchanged snapshot: zero delta
      codexTokenCount(ts, 3, null, { input: 25, output: 5 }), // +15 / +3
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows).toHaveLength(1);
    expect(r.data.rows[0]).toMatchObject({ input: 25, output: 5, requests: 2 });
  });

  it('takes the model from turn_context when the record has none, falls back to the file-name uuid and defaults model to unknown', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 13);
    const fileWithUuid = codexPath(root.home, '2026/12/15', 'rollout-2026-12-15T13-00-00-22222222-2222-2222-2222-222222222222.jsonl');
    expect(sessionIdFromFileName(fileWithUuid)).toBe('22222222-2222-2222-2222-222222222222');
    await writeLines(fileWithUuid, [
      codexTurn(ts, 'turn-1', 'gpt-5.1-codex'),
      JSON.stringify({
        timestamp: ts,
        type: 'token_usage_record',
        payload: { turn_id: 'turn-1', response_id: 'r1', usage: usageObj({ input: 8, output: 3 }) },
      }),
      // No turn_context for turn-2 and no payload.model: latest known model is used.
      JSON.stringify({
        timestamp: ts,
        type: 'token_usage_record',
        payload: { turn_id: 'turn-2', response_id: 'r2', usage: usageObj({ input: 2, output: 1 }) },
      }),
    ]);
    // Completely model-less file -> 'unknown'.
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-nomodel.jsonl'), [
      codexMeta(ts, 'sess-nomodel'),
      JSON.stringify({
        timestamp: ts,
        type: 'token_usage_record',
        payload: { turn_id: 'turn-x', response_id: 'rx', usage: usageObj({ input: 1, output: 1 }) },
      }),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(rowsOf(r.data)).toEqual([
      { partner: 'codex', day: localDay(Date.parse(ts)), model: 'gpt-5.1-codex', input: 10, output: 4, cacheRead: 0, cacheWrite: 0, requests: 2 },
      { partner: 'codex', day: localDay(Date.parse(ts)), model: 'unknown', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 },
    ]);
  });

  it('de-duplicates legacy token_count events by session + ordinal across files', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 13);
    const lines = [
      codexMeta(ts, 'sess-legacy'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      codexTokenCount(ts, 7, { input: 12, output: 3 }, { input: 12, output: 3 }),
    ];
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-x1.jsonl'), lines);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-x2.jsonl'), lines);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows).toHaveLength(1);
    expect(r.data.rows[0]).toMatchObject({ input: 12, output: 3, requests: 1 });
  });
});

describe('roots, cache and safety', () => {
  it('reads CLAUDE_CONFIG_DIR/projects and CODEX_HOME/sessions instead of the home defaults when set', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    // Files in the default home locations must be ignored.
    await writeLines(claudePath(root.home, 'proj', 'ignored.jsonl'), [claudeLine({ ts, id: 'msg_home', input: 999, output: 999 })]);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-home.jsonl'), [
      codexMeta(ts, 'sess-home'),
      codexRecord({ ts, sessionId: 'sess-home', turnId: 't', responseId: 'r', usage: { input: 999, output: 999 } }),
    ]);
    const claudeBase = join(root.root, 'custom-claude');
    const codexBase = join(root.root, 'custom-codex');
    await writeLines(join(claudeBase, 'projects', 'p1', 's1.jsonl'), [claudeLine({ ts, id: 'msg_custom', input: 4, output: 2 })]);
    await writeLines(join(codexBase, 'sessions', '2026', '12', '15', 'rollout-c.jsonl'), [
      codexMeta(ts, 'sess-c'),
      codexRecord({ ts, sessionId: 'sess-c', turnId: 't', responseId: 'r', usage: { input: 6, output: 3 } }),
    ]);
    const svc = makeService(root, { env: { CLAUDE_CONFIG_DIR: claudeBase, CODEX_HOME: codexBase } });
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(sumOf(r.data)).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, requests: 2 });
    expect(r.data.rows.map((x) => x.partner).sort()).toEqual(['claude', 'codex']);
  });

  it('never writes chat text, project names, session ids, message ids or paths to the cache or the result', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'my-secret-project', 'session-secret-id.jsonl'), [
      claudeUserLine(ts, 'TOP SECRET CHAT TEXT'),
      claudeLine({ ts, id: 'msg_secret_id', requestId: 'req_secret_id', text: 'TOP SECRET ASSISTANT TEXT', input: 1, output: 2 }),
    ]);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-2026-12-15T10-00-00-33333333-3333-3333-3333-333333333333.jsonl'), [
      codexMeta(ts, 'sess-secret-id'),
      codexTurn(ts, 'turn-secret', 'gpt-5-codex'),
      codexRecord({ ts, sessionId: 'sess-secret-id', turnId: 'turn-secret', responseId: 'resp-secret', usage: { input: 5, output: 1 } }),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const cacheText = await readFile(cacheFilePath(root.userData), 'utf8');
    const resultText = JSON.stringify(r.data);
    for (const secret of [
      'TOP SECRET',
      'my-secret-project',
      'session-secret-id',
      'msg_secret_id',
      'req_secret_id',
      'sess-secret-id',
      'turn-secret',
      'resp-secret',
      '33333333-3333',
      root.root,
    ]) {
      expect(cacheText, `cache must not contain ${secret}`).not.toContain(secret);
      expect(resultText, `result must not contain ${secret}`).not.toContain(secret);
    }
    const parsed = JSON.parse(cacheText) as {
      version: number;
      files: Record<
        string,
        {
          partner?: string;
          offset?: number;
          done?: boolean;
          size?: number;
          records: unknown[][];
          state?: { sessionPart?: string; turnModels?: Record<string, string>; hasPrimary?: boolean };
        }
      >;
    };
    expect(parsed.version).toBe(2);
    // Cache keys are hashes, records are numeric tuples with a 16-hex hash.
    for (const key of Object.keys(parsed.files)) expect(key).toMatch(/^[0-9a-f]{24}$/);
    const allRecords = Object.values(parsed.files).flatMap((e) => e.records);
    expect(allRecords.length).toBe(2);
    for (const rec of allRecords) expect(String(rec[0])).toMatch(/^[0-9a-f]{16}$/);
    // Incremental entry: byte offset covers the whole file and the Codex state
    // holds only hashes (session hash part, hashed turn keys) — never raw ids.
    for (const entry of Object.values(parsed.files)) {
      expect(entry.done).toBe(true);
      expect(entry.offset).toBe(entry.size);
    }
    const codexEntry = Object.values(parsed.files).find((e) => e.partner === 'codex');
    expect(codexEntry?.state?.sessionPart).toMatch(/^[0-9a-f]{16}$/);
    expect(codexEntry?.state?.hasPrimary).toBe(true);
    for (const key of Object.keys(codexEntry?.state?.turnModels ?? {})) expect(key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('re-scans incrementally: unchanged files are served from the cache, changed files are re-read, removed files keep their tally as gone', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const fileA = claudePath(root.home, 'p', 'a.jsonl');
    const fileB = claudePath(root.home, 'p', 'b.jsonl');
    await writeLines(fileA, [claudeLine({ ts, id: 'msg_a', input: 10, output: 1 })]);
    await writeLines(fileB, [claudeLine({ ts, id: 'msg_b', input: 20, output: 2 })]);
    const spy = vi.spyOn(fs, 'createReadStream');
    const svc = makeService(root);
    const first = await svc.scan();
    expect(first.ok && first.data.totals).toEqual({ input: 30, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
    expect(spy).toHaveBeenCalledTimes(2);

    // Nothing changed: no file is opened again.
    spy.mockClear();
    const second = await svc.scan();
    expect(second.ok && second.data.totals.requests).toBe(2);
    expect(spy).not.toHaveBeenCalled();

    // Only the changed file is re-read.
    await writeLines(fileB, [
      claudeLine({ ts, id: 'msg_b', input: 20, output: 2 }),
      claudeLine({ ts, id: 'msg_b2', input: 5, output: 1 }),
    ]);
    const third = await svc.scan();
    expect(third.ok && third.data.totals).toEqual({ input: 35, output: 4, cacheRead: 0, cacheWrite: 0, requests: 3 });
    expect(spy).toHaveBeenCalledTimes(1);

    // Removed file: its tally stays in place (gone) so the totals do not shrink.
    spy.mockClear();
    await rm(fileA);
    const fourth = await svc.scan();
    expect(fourth.ok && fourth.data.totals).toEqual({ input: 35, output: 4, cacheRead: 0, cacheWrite: 0, requests: 3 });
    expect(spy).toHaveBeenCalledTimes(0);
    const cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { gone?: boolean; records: unknown[][] }>;
    };
    expect(Object.keys(cache.files)).toHaveLength(2);
    const gone = Object.values(cache.files).find((e) => e.gone === true);
    expect(gone).toBeTruthy();
    expect(gone?.records.map((r) => [r[3], r[4]])).toEqual([[10, 1]]);
    // A further pass keeps serving the same numbers without opening anything.
    spy.mockClear();
    const fifth = await svc.scan();
    expect(fifth.ok && fifth.data.totals).toEqual({ input: 35, output: 4, cacheRead: 0, cacheWrite: 0, requests: 3 });
    expect(spy).not.toHaveBeenCalled();
  });

  it('treats a missing or corrupt cache file as empty and overwrites it with a valid one', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 3, output: 4 })]);
    await mkdir(dirname(cacheFilePath(root.userData)), { recursive: true });
    await writeFile(cacheFilePath(root.userData), 'not json at all', 'utf8');
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.totals).toEqual({ input: 3, output: 4, cacheRead: 0, cacheWrite: 0, requests: 1 });
    const cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as { version: number };
    expect(cache.version).toBe(2);
    const dir = dirname(cacheFilePath(root.userData));
    const backups = (await readdir(dir)).filter((n) => n.startsWith('local.json.broken-'));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0]), 'utf8')).toBe('not json at all');
  });

  it('does not create a broken backup when the cache file simply did not exist yet', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 3, output: 4 })]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    const backups = (await readdir(dirname(cacheFilePath(root.userData)))).filter((n) => n.startsWith('local.json.broken-'));
    expect(backups).toHaveLength(0);
  });

  it('rejects an unknown cache version and ignores malformed cache entries/records', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = claudePath(root.home, 'p', 'a.jsonl');
    await writeLines(file, [claudeLine({ ts, id: 'msg_a', input: 3, output: 4 })]);
    await mkdir(dirname(cacheFilePath(root.userData)), { recursive: true });
    await writeFile(
      cacheFilePath(root.userData),
      JSON.stringify({
        version: 99,
        updatedAt: 1,
        skipped: { tooLarge: 5, unreadable: 5 },
        files: { abc: { partner: 'claude', mtimeMs: 1, size: 1, records: [['h', '2026-01-01', 'm', 999, 0, 0, 0]] } },
      }),
      'utf8',
    );
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.totals).toEqual({ input: 3, output: 4, cacheRead: 0, cacheWrite: 0, requests: 1 });
    expect(r.data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 0 });
    const dir = dirname(cacheFilePath(root.userData));
    const backups = (await readdir(dir)).filter((n) => n.startsWith('local.json.broken-'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await readFile(join(dir, backups[0]), 'utf8'))).toMatchObject({ version: 99 });
  });

  it('retires a deleted log as gone, keeping its per-day numbers but dropping parser state', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const claudeFile = claudePath(root.home, 'p', 'a.jsonl');
    const codexFile = codexPath(root.home, '2026/12/15', 'rollout-a.jsonl');
    await writeLines(claudeFile, [claudeLine({ ts, id: 'msg_a', input: 10, output: 1 })]);
    await writeLines(codexFile, [
      codexMeta(ts, 'sess-a'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      codexRecord({ ts, sessionId: 'sess-a', turnId: 'turn-1', responseId: 'r1', usage: { input: 5, output: 2 } }),
    ]);
    const svc = makeService(root);
    const first = await svc.scan();
    expect(first.ok && first.data.totals).toEqual({ input: 15, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
    expect(first.ok && first.data.partial).toBe(false);

    await rm(claudeFile);
    await rm(codexFile);
    const second = await svc.scan();
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.totals).toEqual({ input: 15, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
    expect(second.data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 0 });
    expect(second.data.partial).toBe(false);
    const cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { partner: string; gone?: boolean; state?: unknown; records: unknown[][] }>;
    };
    const entries = Object.values(cache.files);
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry.gone).toBe(true);
    const codexEntry = entries.find((e) => e.partner === 'codex');
    expect(codexEntry).toBeTruthy();
    expect(codexEntry?.state).toBeUndefined();
    const claudeEntry = entries.find((e) => e.partner === 'claude');
    expect(claudeEntry?.records.map((r) => [r[3], r[4]])).toEqual([[10, 1]]);
  });

  it('counts a log restored at the same path once and clears its gone tally', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = claudePath(root.home, 'p', 'a.jsonl');
    const line = claudeLine({ ts, id: 'msg_a', input: 10, output: 1 });
    await writeLines(file, [line]);
    const svc = makeService(root);
    await svc.scan();
    await rm(file);
    const gone = await svc.scan();
    expect(gone.ok && gone.data.totals.requests).toBe(1);

    await writeLines(file, [line]);
    const back = await svc.scan();
    expect(back.ok && back.data.totals).toEqual({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });
    const cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { gone?: boolean; records: unknown[][] }>;
    };
    const entries = Object.values(cache.files);
    expect(entries).toHaveLength(1);
    expect(entries[0].gone).toBeUndefined();
    expect(entries[0].records).toHaveLength(1);
  });

  it('keeps a deleted log tally under #kept: when an unrelated file appears at the same path', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = claudePath(root.home, 'p', 'a.jsonl');
    await writeLines(file, [claudeLine({ ts, id: 'msg_old', input: 10, output: 1 })]);
    const svc = makeService(root);
    await svc.scan();
    await rm(file);
    await svc.scan();

    await writeLines(file, [claudeLine({ ts, id: 'msg_new', input: 20, output: 2 })]);
    const next = await svc.scan();
    expect(next.ok && next.data.totals).toEqual({ input: 30, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
    const cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { gone?: boolean; records: unknown[][] }>;
    };
    const keys = Object.keys(cache.files);
    expect(keys).toHaveLength(2);
    const keptKey = keys.find((k) => k.includes('#kept:'));
    expect(keptKey).toBeTruthy();
    expect(cache.files[keptKey as string].gone).toBe(true);
    expect(cache.files[keptKey as string].records).toHaveLength(1);
    const live = Object.values(cache.files).find((e) => e.gone !== true);
    expect(live?.records).toHaveLength(1);

    const again = await svc.scan();
    expect(again.ok && again.data.totals).toEqual({ input: 30, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
  });

  it('counts a log moved to another path once and prunes the covered gone tally', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const from = claudePath(root.home, 'p', 'a.jsonl');
    const to = claudePath(root.home, 'p', 'b.jsonl');
    await writeLines(from, [claudeLine({ ts, id: 'msg_a', input: 10, output: 1 })]);
    const svc = makeService(root);
    await svc.scan();
    await rename(from, to);
    const moved = await svc.scan();
    expect(moved.ok && moved.data.totals).toEqual({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });
    const cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { gone?: boolean }>;
    };
    const entries = Object.values(cache.files);
    expect(entries).toHaveLength(1);
    expect(entries[0].gone).toBeUndefined();
  });

  it('keeps the cached tally of an unreadable file and retries it on the next pass', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = claudePath(root.home, 'p', 'a.jsonl');
    await writeLines(file, [claudeLine({ ts, id: 'msg_a', input: 10, output: 1 })]);
    const svc = makeService(root);
    const first = await svc.scan();
    expect(first.ok && first.data.totals.requests).toBe(1);

    // The file grows, then the read fails once.
    await writeLines(file, [
      claudeLine({ ts, id: 'msg_a', input: 10, output: 1 }),
      claudeLine({ ts, id: 'msg_b', input: 5, output: 1 }),
    ]);
    const spy = vi.spyOn(fs, 'createReadStream');
    spy.mockImplementationOnce(() => {
      throw new Error('locked');
    });
    const broken = await svc.scan();
    expect(broken.ok).toBe(true);
    if (!broken.ok) return;
    expect(broken.data.totals).toEqual({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });
    expect(broken.data.skipped).toEqual({ tooLarge: 0, unreadable: 1, pending: 0 });
    expect(broken.data.partial).toBe(true);
    const held = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { gone?: boolean; done?: boolean }>;
    };
    expect(Object.values(held.files)[0].gone).toBeUndefined();
    expect(Object.values(held.files)[0].done).toBe(false);
    spy.mockRestore();

    const retried = await svc.scan();
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.data.totals).toEqual({ input: 15, output: 2, cacheRead: 0, cacheWrite: 0, requests: 2 });
    expect(retried.data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 0 });
    expect(retried.data.partial).toBe(false);
  });

  it('does not retire cached entries while a folder cannot be listed', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = claudePath(root.home, 'p', 'a.jsonl');
    await writeLines(file, [claudeLine({ ts, id: 'msg_a', input: 10, output: 1 })]);
    const svc = makeService(root);
    await svc.scan();
    await rm(file);

    const realReaddir = fsp.readdir;
    const spy = vi.spyOn(fsp, 'readdir').mockImplementation(((target: unknown, options?: unknown) => {
      if (String(target).includes(join(root.home, '.claude'))) {
        return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
      }
      if (options === undefined) return (realReaddir as unknown as (p: unknown) => Promise<unknown>)(target);
      return (realReaddir as unknown as (p: unknown, o: unknown) => Promise<unknown>)(target, options);
    }) as unknown as typeof fsp.readdir);
    const blocked = await svc.scan();
    expect(blocked.ok).toBe(true);
    if (!blocked.ok) return;
    expect(blocked.data.totals).toEqual({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });
    expect(blocked.data.skipped.unreadable).toBe(1);
    expect(blocked.data.partial).toBe(true);
    let cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { gone?: boolean }>;
    };
    expect(Object.values(cache.files)[0].gone).toBeUndefined();
    spy.mockRestore();

    const after = await svc.scan();
    expect(after.ok && after.data.totals).toEqual({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });
    expect(after.ok && after.data.skipped.unreadable).toBe(0);
    cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as typeof cache;
    expect(Object.values(cache.files)[0].gone).toBe(true);
  });

  it('keeps only the three newest broken cache backups', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 3, output: 4 })]);
    const cacheFile = cacheFilePath(root.userData);
    await mkdir(dirname(cacheFile), { recursive: true });
    let now = 1000;
    for (let i = 1; i <= 5; i++) {
      await writeFile(cacheFile, `broken-${i}`, 'utf8');
      const svc = makeService(root, { clock: () => ++now });
      const r = await svc.scan();
      expect(r.ok && r.data.totals.input).toBe(3);
      svc.dispose();
    }
    const dir = dirname(cacheFile);
    const names = (await readdir(dir)).filter((n) => n.startsWith('local.json.broken-')).sort();
    expect(names).toHaveLength(3);
    const contents = await Promise.all(names.map((n) => readFile(join(dir, n), 'utf8')));
    expect(contents.sort()).toEqual(['broken-3', 'broken-4', 'broken-5']);
  });

  it('leaves a broken cache untouched when its backup cannot be written, then retries next pass', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 3, output: 4 })]);
    const cacheFile = cacheFilePath(root.userData);
    await mkdir(dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, 'not json', 'utf8');
    const realWriteFile = fsp.writeFile.bind(fsp);
    const spy = vi.spyOn(fsp, 'writeFile').mockImplementation(((file: unknown, data: unknown, options?: unknown) => {
      if (String(file).includes('local.json.broken-')) return Promise.reject(new Error('disk full'));
      return (realWriteFile as unknown as (p: unknown, d: unknown, o?: unknown) => Promise<void>)(file, data, options);
    }) as unknown as typeof fsp.writeFile);
    const svc = makeService(root, { clock: () => 424242 });
    const blocked = await svc.scan();
    expect(blocked.ok).toBe(true);
    expect(await readFile(cacheFile, 'utf8')).toBe('not json');
    spy.mockRestore();

    const retried = await svc.scan();
    expect(retried.ok && retried.data.totals.input).toBe(3);
    const saved = JSON.parse(await readFile(cacheFile, 'utf8')) as { version: number };
    expect(saved.version).toBe(2);
    const dir = dirname(cacheFile);
    const names = (await readdir(dir)).filter((n) => n.startsWith('local.json.broken-'));
    expect(names).toHaveLength(1);
    expect(await readFile(join(dir, names[0]), 'utf8')).toBe('not json');
  });

  it('caps how far one file advances per pass (maxFileBytes) and continues it on the next pass instead of skipping it', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'small.jsonl'), [claudeLine({ ts, id: 'msg_s', input: 2, output: 1 })]);
    await writeLines(claudePath(root.home, 'p', 'big.jsonl'), [
      claudeLine({ ts, id: 'msg_big1', input: 500, output: 500, text: 'x'.repeat(600) }),
      claudeLine({ ts, id: 'msg_big2', input: 300, output: 200 }),
    ]);
    const svc = makeService(root, { limits: { maxFileBytes: 400 } });
    const first = await svc.scan();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // Small file finished; the big file got its first line and is suspended, not skipped.
    expect(first.data.totals).toEqual({ input: 502, output: 501, cacheRead: 0, cacheWrite: 0, requests: 2 });
    expect(first.data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 1 });
    expect(first.data.scanning).toBe(true);
    expect(first.data.partial).toBe(true);

    const second = await svc.scan();
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.totals).toEqual({ input: 802, output: 701, cacheRead: 0, cacheWrite: 0, requests: 3 });
    expect(second.data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 0 });
    expect(second.data.scanning).toBe(false);
    expect(second.data.partial).toBe(false);
  });

  it('sorts rows across partners (day DESC, partner ASC, model ASC) and sums totals', async () => {
    const root = await makeRoot();
    const ts1 = tsOf(2026, 12, 15, 10);
    const ts2 = tsOf(2026, 12, 14, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [
      claudeLine({ ts: ts1, id: 'msg_c1', model: 'claude-sonnet-4-5', input: 1, output: 1 }),
      claudeLine({ ts: ts2, id: 'msg_c2', model: 'claude-sonnet-4-5', input: 2, output: 2 }),
    ]);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-m.jsonl'), [
      codexMeta(ts1, 'sess-m'),
      codexRecord({ ts: ts1, sessionId: 'sess-m', turnId: 't', responseId: 'r1', model: 'gpt-5-codex', usage: { input: 4, output: 1 } }),
      codexRecord({ ts: ts1, sessionId: 'sess-m', turnId: 't', responseId: 'r2', model: 'gpt-5.1-codex', usage: { input: 8, output: 2 } }),
    ]);
    const svc = makeService(root);
    const r = await svc.scan();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rows.map((x) => `${x.day}|${x.partner}|${x.model}`)).toEqual([
      `${localDay(Date.parse(ts1))}|claude|claude-sonnet-4-5`,
      `${localDay(Date.parse(ts1))}|codex|gpt-5-codex`,
      `${localDay(Date.parse(ts1))}|codex|gpt-5.1-codex`,
      `${localDay(Date.parse(ts2))}|claude|claude-sonnet-4-5`,
    ]);
    expect(r.data.totals).toEqual({ input: 15, output: 6, cacheRead: 0, cacheWrite: 0, requests: 4 });
  });
});

describe('background scan, time budget and lifecycle', () => {
  it('scan() with a zero budget leaves everything pending, and a later full pass finishes the job', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 10, output: 1 })]);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-z.jsonl'), [
      codexMeta(ts, 'sess-z'),
      codexRecord({ ts, sessionId: 'sess-z', turnId: 't', responseId: 'r', usage: { input: 5, output: 2 } }),
    ]);
    const svc = makeService(root);
    const partial = await svc.scan({ budgetMs: 0 });
    expect(partial.ok).toBe(true);
    if (!partial.ok) return;
    expect(partial.data.rows).toEqual([]);
    expect(partial.data.scanning).toBe(true);
    expect(partial.data.partial).toBe(true);
    expect(partial.data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 2 });

    const done = await svc.scan({ budgetMs: 60_000 });
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.data.scanning).toBe(false);
    expect(done.data.partial).toBe(false);
    expect(done.data.skipped.pending).toBe(0);
    expect(done.data.totals).toEqual({ input: 15, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
  });

  it('stops a file at a line boundary when the budget runs out, keeps the parsed prefix and resumes from there', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const lines: string[] = [];
    for (let i = 0; i < 50; i++) lines.push(claudeUserLine(ts, `noise ${i}`));
    lines.push(claudeLine({ ts, id: 'msg_early', input: 9, output: 9 }));
    for (let i = 0; i < 100; i++) lines.push(claudeUserLine(ts, `noise2 ${i}`));
    lines.push(claudeLine({ ts, id: 'msg_late', input: 4, output: 1 }));
    await writeLines(claudePath(root.home, 'p', 'big-ish.jsonl'), lines);
    let tick = 0;
    const clock = (): number => (tick += 1);
    const svc = makeService(root, { clock, limits: { maxTotalMs: 2 } });
    const first = await svc.scan();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // Budget ran out after line 64: msg_early (line 51) is already counted and kept.
    expect(first.data.rows).toHaveLength(1);
    expect(first.data.totals).toEqual({ input: 9, output: 9, cacheRead: 0, cacheWrite: 0, requests: 1 });
    expect(first.data.scanning).toBe(true);
    expect(first.data.skipped.pending).toBe(1);
    const cache = JSON.parse(await readFile(cacheFilePath(root.userData), 'utf8')) as {
      files: Record<string, { offset: number; size: number; done: boolean }>;
    };
    const entry = Object.values(cache.files)[0];
    expect(entry.done).toBe(false);
    expect(entry.offset).toBeGreaterThan(0);
    expect(entry.offset).toBeLessThan(entry.size);

    // Next pass continues from the offset and picks up the late record without re-counting the early one.
    const done = await svc.scan({ budgetMs: 1_000_000 });
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.data.rows).toHaveLength(1);
    expect(done.data.totals).toEqual({ input: 13, output: 10, cacheRead: 0, cacheWrite: 0, requests: 2 });
    expect(done.data.scanning).toBe(false);
  });

  it('snapshot() returns immediately with scanning=true and the background pass finishes on later polls', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 7, output: 3 })]);
    const svc = makeService(root);
    const first = await svc.snapshot();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.scanning).toBe(true);
    let latest: LocalUsageData = first.data;
    for (let i = 0; i < 200 && latest.scanning; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const next = await svc.snapshot();
      if (!next.ok) throw new Error('unexpected failure');
      latest = next.data;
    }
    expect(latest.scanning).toBe(false);
    expect(latest.totals).toEqual({ input: 7, output: 3, cacheRead: 0, cacheWrite: 0, requests: 1 });
  });

  it('snapshot() resumes a budget-limited scan: pending files are picked up by the next pass', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 2, output: 2 })]);
    await writeLines(claudePath(root.home, 'p', 'b.jsonl'), [claudeLine({ ts, id: 'msg_b', input: 3, output: 3 })]);
    const svc = makeService(root, { limits: { refreshMs: 20 } });
    const limited = await svc.scan({ budgetMs: 0 });
    expect(limited.ok && limited.data.scanning).toBe(true);
    let latest: LocalUsageData | null = null;
    for (let i = 0; i < 200; i++) {
      const next = await svc.snapshot();
      if (!next.ok) throw new Error('unexpected failure');
      latest = next.data;
      if (!latest.scanning) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(latest?.scanning).toBe(false);
    expect(latest?.totals).toEqual({ input: 5, output: 5, cacheRead: 0, cacheWrite: 0, requests: 2 });
  });

  it('background passes are spaced by refreshMs while work is pending (fake clock); scan() is not throttled', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(claudePath(root.home, 'p', 'a.jsonl'), [claudeLine({ ts, id: 'msg_a', input: 2, output: 2 })]);
    await writeLines(claudePath(root.home, 'p', 'b.jsonl'), [claudeLine({ ts, id: 'msg_b', input: 3, output: 3 })]);
    let now = 1_000_000;
    const svc = makeService(root, { clock: () => now, limits: { refreshMs: 5_000 } });
    const limited = await svc.scan({ budgetMs: 0 });
    expect(limited.ok && limited.data.scanning).toBe(true);
    expect(limited.ok && limited.data.skipped.pending).toBe(2);
    // Explicit scan() is not throttled by refreshMs.
    const again = await svc.scan({ budgetMs: 0 });
    expect(again.ok && again.data.skipped.pending).toBe(2);

    // Within refreshMs of the previous pass end: snapshot keeps scanning=true (pending) but starts no pass.
    now += 4_999;
    const resting = await svc.snapshot();
    expect(resting.ok).toBe(true);
    if (!resting.ok) return;
    expect(resting.data.scanning).toBe(true);
    expect(resting.data.skipped.pending).toBe(2);
    expect(resting.data.totals).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stillResting = await svc.snapshot();
    expect(stillResting.ok && stillResting.data.totals).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 });

    // Once refreshMs has elapsed the next snapshot kicks the pending pass and it finishes.
    now += 1;
    await svc.snapshot();
    let latest: LocalUsageData | null = null;
    for (let i = 0; i < 200; i++) {
      const next = await svc.snapshot();
      if (!next.ok) throw new Error('unexpected failure');
      latest = next.data;
      if (!latest.scanning) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(latest?.scanning).toBe(false);
    expect(latest?.totals).toEqual({ input: 5, output: 5, cacheRead: 0, cacheWrite: 0, requests: 2 });

    // Completed passes are spaced by refreshMs too: no new background pass until it elapses.
    now += 4_999;
    const quiet = await svc.snapshot();
    expect(quiet.ok && quiet.data.scanning).toBe(false);
    now += 1;
    const nextPass = await svc.snapshot();
    expect(nextPass.ok && nextPass.data.scanning).toBe(true);
    for (let i = 0; i < 200; i++) {
      const next = await svc.snapshot();
      if (!next.ok) throw new Error('unexpected failure');
      if (!next.data.scanning) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });

  it('returns DISPOSED after dispose() and stops answering', async () => {
    const root = await makeRoot();
    const svc = makeService(root);
    svc.dispose();
    expect(await svc.snapshot()).toEqual({ ok: false, code: 'DISPOSED' });
    expect(await svc.scan()).toEqual({ ok: false, code: 'DISPOSED' });
    svc.dispose();
  });
});

async function scanAll(svc: LocalUsageService, maxPasses = 60): Promise<{ data: LocalUsageData; passes: number }> {
  let passes = 0;
  for (let i = 0; i < maxPasses; i++) {
    const r = await svc.scan({ budgetMs: 60_000 });
    passes++;
    if (!r.ok) throw new Error(`scan failed: ${r.code}`);
    if (!r.data.scanning) return { data: r.data, passes };
  }
  throw new Error('scan did not finish within maxPasses');
}

async function referenceData(root: { root: string; home: string }): Promise<LocalUsageData> {
  const ref = makeService({ home: root.home, userData: join(root.root, 'ref-userdata') });
  const r = await ref.scan({ budgetMs: 60_000 });
  if (!r.ok) throw new Error(`reference scan failed: ${r.code}`);
  return r.data;
}

describe('S151b incremental resume (byte offset + parser state)', () => {
  it('Claude: byte-capped passes resume from the cached offset and match a one-shot read', async () => {
    const root = await makeRoot();
    const d1 = tsOf(2026, 12, 15, 10);
    const d2 = tsOf(2026, 12, 14, 11);
    await writeLines(claudePath(root.home, 'p', 'long.jsonl'), [
      claudeUserLine(d1),
      claudeLine({ ts: d1, id: 'msg_1', input: 100, output: 10, cacheRead: 50, cacheWrite: 5, model: 'claude-sonnet-4-5' }),
      claudeLine({ ts: d1, id: 'msg_2', input: 20, output: 4, model: 'claude-haiku-5-5' }),
      claudeLine({ ts: d1, id: 'msg_3', input: 30, output: 6, cacheRead: 7, model: 'claude-sonnet-4-5', text: 'y'.repeat(120) }),
      claudeLine({ ts: d2, id: 'msg_4', input: 8, output: 2, model: 'claude-opus-5-5' }),
      claudeLine({ ts: d2, id: 'msg_5', input: 9, output: 3, model: 'claude-sonnet-4-5' }),
    ]);
    const expected = await referenceData(root);
    const svc = makeService(root, { limits: { maxFileBytes: 220 } });
    const first = await svc.scan({ budgetMs: 60_000 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.scanning).toBe(true);
    expect(first.data.skipped.pending).toBe(1);
    expect(first.data.skipped.tooLarge).toBe(0);
    const { data, passes } = await scanAll(svc);
    expect(passes).toBeGreaterThan(1);
    expect(data.scanning).toBe(false);
    expect(data.skipped).toEqual({ tooLarge: 0, unreadable: 0, pending: 0 });
    expect(data.rows).toEqual(expected.rows);
    expect(data.totals).toEqual(expected.totals);
  });

  it('Claude: resumes at a line boundary after the budget runs out and dedupes a repeated message id across passes', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const lines: string[] = [];
    for (let i = 0; i < 50; i++) lines.push(claudeUserLine(ts, `noise ${i}`));
    lines.push(claudeLine({ ts, id: 'msg_dup', input: 10, output: 2 }));
    for (let i = 0; i < 100; i++) lines.push(claudeUserLine(ts, `noise2 ${i}`));
    // Same message id again after the pass boundary: the resumed dedupe set must skip it.
    lines.push(claudeLine({ ts, id: 'msg_dup', input: 10, output: 2 }));
    lines.push(claudeLine({ ts, id: 'msg_new', input: 5, output: 1 }));
    await writeLines(claudePath(root.home, 'p', 'dup.jsonl'), lines);
    const expected = await referenceData(root);
    expect(expected.totals).toEqual({ input: 15, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
    let tick = 0;
    const clock = (): number => (tick += 1);
    const svc = makeService(root, { clock, limits: { maxTotalMs: 2 } });
    const first = await svc.scan();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.rows).toHaveLength(1);
    expect(first.data.rows[0].requests).toBe(1);
    expect(first.data.scanning).toBe(true);
    const second = await svc.scan({ budgetMs: 1_000_000 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.scanning).toBe(false);
    expect(second.data.totals).toEqual(expected.totals);
    expect(second.data.rows).toEqual(expected.rows);
  });

  it('Claude: restarts from byte 0 when the file is truncated or its mtime goes backwards', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = claudePath(root.home, 'p', 'rewrite.jsonl');
    await writeLines(file, [
      claudeLine({ ts, id: 'msg_a', input: 10, output: 1 }),
      claudeLine({ ts, id: 'msg_b', input: 20, output: 2 }),
    ]);
    const svc = makeService(root);
    const r1 = await svc.scan();
    expect(r1.ok && r1.data.totals).toEqual({ input: 30, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });

    // Truncated (smaller size): restart from byte 0, old records gone.
    await writeLines(file, [claudeLine({ ts, id: 'msg_c', input: 7, output: 1 })]);
    const r2 = await svc.scan();
    expect(r2.ok && r2.data.totals).toEqual({ input: 7, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });

    // Rewritten to a larger file whose mtime is older than the cached one: still restart from byte 0
    // (resuming from the old offset would land in the middle of a line).
    await writeLines(file, [
      claudeLine({ ts, id: 'msg_d', input: 9, output: 3 }),
      claudeLine({ ts, id: 'msg_e', input: 4, output: 2 }),
      claudeLine({ ts, id: 'msg_f', input: 1, output: 1 }),
    ]);
    const back = new Date(Date.now() - 86_400_000);
    fs.utimesSync(file, back, back);
    const r3 = await svc.scan();
    expect(r3.ok && r3.data.totals).toEqual({ input: 14, output: 6, cacheRead: 0, cacheWrite: 0, requests: 3 });
  });

  it('Codex: restarts from byte 0 after truncation (cached state and records are dropped)', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    const file = codexPath(root.home, '2026/12/15', 'rollout-rewrite.jsonl');
    await writeLines(file, [
      codexMeta(ts, 'sess-rw'),
      codexRecord({ ts, sessionId: 'sess-rw', turnId: 't1', responseId: 'r1', usage: { input: 10, output: 2 } }),
    ]);
    const svc = makeService(root);
    const r1 = await svc.scan();
    expect(r1.ok && r1.data.totals).toEqual({ input: 10, output: 2, cacheRead: 0, cacheWrite: 0, requests: 1 });

    await writeLines(file, [
      codexMeta(ts, 'sess-rw2'),
      codexRecord({ ts, sessionId: 'sess-rw2', turnId: 't1', responseId: 'r9', usage: { input: 3, output: 1 } }),
    ]);
    const r2 = await svc.scan();
    expect(r2.ok && r2.data.totals).toEqual({ input: 3, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 });
  });

  it('Codex: keeps the cumulative token_count baseline across byte-capped passes and skips a repeated ordinal', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-legacy.jsonl'), [
      codexMeta(ts, 'sess-legacy'),
      codexTokenCount(ts, 1, { input: 10, output: 2 }, { input: 10, output: 2 }),
      codexTokenCount(ts, 2, null, { input: 25, output: 5 }),
      codexTokenCount(ts, 2, null, { input: 25, output: 5 }),
      codexTokenCount(ts, 3, null, { input: 40, output: 9 }),
    ]);
    const expected = await referenceData(root);
    expect(expected.totals).toEqual({ input: 40, output: 9, cacheRead: 0, cacheWrite: 0, requests: 3 });
    const svc = makeService(root, { limits: { maxFileBytes: 120 } });
    const first = await svc.scan({ budgetMs: 60_000 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.scanning).toBe(true);
    expect(first.data.skipped.tooLarge).toBe(0);
    const { data, passes } = await scanAll(svc);
    expect(passes).toBeGreaterThan(1);
    expect(data.rows).toEqual(expected.rows);
    expect(data.totals).toEqual(expected.totals);
  });

  it('Codex: drops resumed legacy fallback records once the first token_usage_record appears in a later pass', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-mixed.jsonl'), [
      codexMeta(ts, 'sess-mixed'),
      codexTurn(ts, 'turn-1', 'gpt-5-codex'),
      codexTokenCount(ts, 1, { input: 5, output: 1 }, { input: 5, output: 1 }),
      codexRecord({ ts, sessionId: 'sess-mixed', turnId: 'turn-1', responseId: 'resp-1', usage: { input: 7, output: 2 } }),
      codexTokenCount(ts, 2, { input: 7, output: 2 }, { input: 12, output: 4 }),
      codexRecord({ ts, sessionId: 'sess-mixed', turnId: 'turn-1', responseId: 'resp-2', usage: { input: 3, output: 1 } }),
    ]);
    const expected = await referenceData(root);
    expect(expected.totals).toEqual({ input: 10, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
    const svc = makeService(root, { limits: { maxFileBytes: 120 } });
    const first = await svc.scan({ budgetMs: 60_000 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.scanning).toBe(true);
    const { data, passes } = await scanAll(svc);
    expect(passes).toBeGreaterThan(1);
    expect(data.rows).toEqual(expected.rows);
    expect(data.totals).toEqual(expected.totals);
  });

  it('Codex: does not double count a token_usage_record repeated across a resume boundary', async () => {
    const root = await makeRoot();
    const ts = tsOf(2026, 12, 15, 10);
    await writeLines(codexPath(root.home, '2026/12/15', 'rollout-dup.jsonl'), [
      codexMeta(ts, 'sess-dup'),
      codexRecord({ ts, sessionId: 'sess-dup', turnId: 't1', responseId: 'r1', usage: { input: 4, output: 1 } }),
      codexRecord({ ts, sessionId: 'sess-dup', turnId: 't1', responseId: 'r1', usage: { input: 4, output: 1 } }),
      codexRecord({ ts, sessionId: 'sess-dup', turnId: 't1', responseId: 'r2', usage: { input: 6, output: 2 } }),
    ]);
    const expected = await referenceData(root);
    expect(expected.totals).toEqual({ input: 10, output: 3, cacheRead: 0, cacheWrite: 0, requests: 2 });
    const svc = makeService(root, { limits: { maxFileBytes: 120 } });
    const first = await svc.scan({ budgetMs: 60_000 });
    expect(first.ok).toBe(true);
    const { data } = await scanAll(svc);
    expect(data.rows).toEqual(expected.rows);
    expect(data.totals).toEqual(expected.totals);
  });
});
