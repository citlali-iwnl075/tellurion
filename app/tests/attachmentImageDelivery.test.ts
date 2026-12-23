// @vitest-environment node
/**
 * S347 图片附件：图片要真的交给模型看。
 * - Claude：stream-json 的 image content block（非 workspace 加 `--input-format stream-json` 并写一行
 *   user 消息；workspace 第一行 user 消息的 content 换成区块数组）
 * - Codex：exec 加 `--image=<绝对临时檔路径>`；workspace app-server 的 turn/start 输入加 localImage
 * - Gemini CLI／DeepSeek API／自定义 API：不支持图片，照旧只给档名，提示词明说「这张图你看不到」
 * - dispatch：只有 Claude／Codex 的 run 会经 `providers.attachmentContent(id)` 取回图片字节
 */
import { existsSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { provide } from '../../protocol/providers.mjs';
import { resolveWorkspacePath } from '../src/main/workspace';

// 1x1 transparent PNG.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_B64, 'base64');
const ATTACHED_TEXT = '这张图已随消息附上';
const UNSEEN_TEXT = '这张图你看不到';

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

function fakeCli(outPath: string): string {
  return `import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = ${JSON.stringify(outPath)};
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : ''; };
const assistant = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\\n';
const claudeResult = (text) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) + '\\n';
const geminiResult = (text) => JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text, usage: { input_tokens: 1, output_tokens: 2 } } }) + '\\n';
const single = (text) => JSON.stringify({ result: text, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
const isGemini = argv.includes('--print-timeout') || argv.includes('--mode');
if (argv.includes('--input-format')) {
  const rl = createInterface({ input: process.stdin });
  let answered = false;
  rl.on('line', (line) => {
    if (answered) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || (msg.type !== 'user' && msg.event !== 'user')) return;
    answered = true;
    writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: msg.message.content }));
    if (isGemini) process.stdout.write(geminiResult('ok'));
    else if (flag('--output-format') === 'stream-json') {
      process.stdout.write(assistant('ok'));
      process.stdout.write(claudeResult('ok'));
    } else {
      process.stdout.write(single('ok'));
    }
  });
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (argv[0] === 'exec') {
    const images = argv.filter((a) => typeof a === 'string' && a.startsWith('--image=')).map((a) => {
      const p = a.slice('--image='.length);
      return { path: p, base64: readFileSync(p).toString('base64') };
    });
    writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: text, images }));
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } }) + '\\n');
  } else {
    writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: text }));
    process.stdout.write(single('ok'));
  }
}
`;
}

interface Capture {
  argv: string[];
  cwd: string;
  input: string | Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }>;
  images?: Array<{ path: string; base64: string }>;
}

async function makeHarness(): Promise<{ root: string; profile: string; script: string; capturePath: string }> {
  const root = await makeTemp('tellurion-s347-');
  const profile = join(root, 'profile');
  await fsp.mkdir(profile, { recursive: true });
  const capturePath = join(root, 'capture.json');
  const script = join(root, 'fake-cli.mjs');
  await fsp.writeFile(script, fakeCli(capturePath), 'utf8');
  return { root, profile, script, capturePath };
}

async function readCapture(path: string): Promise<Capture> {
  return JSON.parse(await fsp.readFile(path, 'utf8')) as Capture;
}

function imageAttachment(withData: boolean) {
  const attachment = { id: 'att-1', name: 'diagram.png', mime: 'image/png', bytes: PNG_BYTES.length, kind: 'image' };
  return withData ? { ...attachment, data: PNG_B64 } : attachment;
}

function baseJob(partnerId: string, extra: Record<string, unknown> = {}, withData = true) {
  return {
    runId: 'run-1',
    requestId: 'req-1',
    partnerId,
    channelId: 'chan-1',
    text: '看这张图',
    history: [],
    attachments: [imageAttachment(withData)],
    ...extra,
  };
}

describe('S347 providers: image attachments really reach Claude and Codex', () => {
  it('claude (one-shot): adds --input-format stream-json and sends an image content block', async () => {
    const h = await makeHarness();
    const job = baseJob('claude');
    await provide(job as never, { path: h.script } as never, h.profile, undefined, undefined, undefined);
    const cap = await readCapture(h.capturePath);
    expect(cap.argv).toContain('--input-format');
    expect(cap.argv[cap.argv.indexOf('--input-format') + 1]).toBe('stream-json');
    expect(cap.argv).toContain('--output-format');
    expect(cap.argv[cap.argv.indexOf('--output-format') + 1]).toBe('json');
    expect(Array.isArray(cap.input)).toBe(true);
    const blocks = cap.input as Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }>;
    expect(blocks[0].type).toBe('text');
    expect(blocks[0].text).toContain('diagram.png');
    expect(blocks[0].text).toContain(ATTACHED_TEXT);
    expect(blocks[0].text).not.toContain(UNSEEN_TEXT);
    expect(blocks[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } });
  });

  it('claude (workspace): first stream-json user message carries the image content block', async () => {
    const h = await makeHarness();
    const ws = await fsp.mkdtemp(join(tmpdir(), 'tellurion-s347-ws-'));
    tempDirs.push(ws);
    const job = baseJob('claude', { workspaceDir: ws });
    const cfg = { path: h.script, workspaceCheck: (dir: string) => ({ ok: true, path: realpathSync(dir) }) };
    await provide(job as never, cfg as never, h.profile, undefined, undefined, undefined);
    const cap = await readCapture(h.capturePath);
    expect(cap.argv).toContain('--input-format');
    expect(cap.argv[cap.argv.indexOf('--input-format') + 1]).toBe('stream-json');
    const blocks = cap.input as Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }>;
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks[0].type).toBe('text');
    expect(blocks[0].text).toContain(ATTACHED_TEXT);
    expect(blocks[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } });
  });

  it('codex (exec): passes --image=<temp file> with the real PNG bytes and the attached note', async () => {
    const h = await makeHarness();
    const job = baseJob('codex');
    await provide(job as never, { path: h.script } as never, h.profile, undefined, undefined, undefined);
    const cap = await readCapture(h.capturePath);
    const imageArg = cap.argv.find((a) => a.startsWith('--image='));
    expect(imageArg).toBeTruthy();
    const file = imageArg!.slice('--image='.length);
    expect(isAbsolute(file)).toBe(true);
    expect(cap.argv[cap.argv.length - 1]).toBe('-');
    expect(cap.images).toEqual([{ path: file, base64: PNG_B64 }]);
    expect(typeof cap.input).toBe('string');
    expect(cap.input).toContain('diagram.png');
    expect(cap.input).toContain(ATTACHED_TEXT);
    expect(cap.input).not.toContain(UNSEEN_TEXT);
    // The temp cwd (image files included) is cleaned up when the run settles.
    expect(existsSync(file)).toBe(false);
  });

  it('codex (workspace app-server): turn/start input carries a localImage item pointing at the PNG', async () => {
    const cwd = await fsp.realpath(await makeTemp('tellurion-s347-codex-'));
    const script = join(cwd, 'stub.mjs');
    await fsp.writeFile(
      script,
      `
    import { createInterface } from 'node:readline';
    import { appendFileSync, readFileSync } from 'node:fs';
    const log = data => appendFileSync('events', JSON.stringify(data)+'\\n');
    const write = data => process.stdout.write(JSON.stringify(data)+'\\r\\n');
    const note = (method, params) => write({method,params:{threadId:'thread',turnId:'turn',...params}});
    for await (const raw of createInterface({input:process.stdin})) {
      const msg = JSON.parse(raw), {id,method,params} = msg;
      log(msg);
      if (method === 'initialize') write({id,result:{userAgent:'stub'}});
      if (method === 'config/read') write({id,result:{config:{mcp_servers:{}}}});
      if (method === 'thread/start') write({id,result:{thread:{id:'thread'},model:params.model,cwd:process.cwd(),
        approvalPolicy:'untrusted',approvalsReviewer:'user',sandbox:{type:'readOnly',networkAccess:false}}});
      if (method === 'turn/start') {
        const images = (params.input || []).filter(i => i.type === 'localImage').map(i => ({
          path: i.path, base64: readFileSync(i.path).toString('base64')
        }));
        log({ step: 'turn-images', input: params.input, images });
        write({id,result:{turn:{id:'turn'}}});
        note('item/completed',{item:{type:'agentMessage',id:'reply',phase:'final_answer',text:'ok'}});
        note('turn/completed',{turn:{id:'turn',status:'completed'}});
      }
    }
  `,
      'utf8'
    );
    const dispose = vi.fn(async () => {});
    const config = {
      path: script,
      billing: 'subscription',
      workspaceCheck: () => ({ ok: true, path: cwd }),
      workspaceResolve: resolveWorkspacePath,
      fileEdits: { record: vi.fn(), check: vi.fn(async () => ({ conflicts: [] })) },
      approve: vi.fn(async () => 'allowed'),
      prepareRun: async () => ({ args: [] as string[], dispose }),
    };
    const job = baseJob('codex', { workspaceDir: cwd, model: 'gpt-6-luna', filePolicy: 'ask' });
    await provide(job as never, config as never, cwd, AbortSignal.timeout(8000));
    const events = (await fsp.readFile(join(cwd, 'events'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, any>);
    const turn = events.find((e) => e.method === 'turn/start') as { params: { input: Array<Record<string, unknown>> } } | undefined;
    expect(turn).toBeTruthy();
    const turnInput = turn!.params.input;
    expect(turnInput[0]).toMatchObject({ type: 'text' });
    expect(String(turnInput[0].text)).toContain('diagram.png');
    expect(String(turnInput[0].text)).toContain(ATTACHED_TEXT);
    expect(String(turnInput[0].text)).not.toContain(UNSEEN_TEXT);
    const localImage = turnInput.find((i) => i.type === 'localImage') as { type: string; path: string } | undefined;
    expect(localImage).toBeTruthy();
    expect(isAbsolute(localImage!.path)).toBe(true);
    const step = events.find((e) => e.step === 'turn-images') as { images: unknown } | undefined;
    expect(step!.images).toEqual([{ path: localImage!.path, base64: PNG_B64 }]);
    // Temp image dir is removed after the run.
    expect(existsSync(localImage!.path)).toBe(false);
  });

  it('gemini CLI: text only — no image bytes, and the prompt says the image cannot be seen', async () => {
    const h = await makeHarness();
    const job = baseJob('gemini');
    await provide(job as never, { path: h.script } as never, h.profile, undefined, undefined, undefined);
    const cap = await readCapture(h.capturePath);
    expect(typeof cap.input).toBe('string');
    const prompt = cap.input as string;
    expect(prompt).toContain('diagram.png');
    expect(prompt).toContain(UNSEEN_TEXT);
    expect(prompt).not.toContain(ATTACHED_TEXT);
    expect(prompt).not.toContain(PNG_B64);
    expect(cap.argv.some((a) => a.startsWith('--image'))).toBe(false);
  });

  it('deepseek API: text only — the chat message says 这张图你看不到 and sends no image part', async () => {
    const h = await makeHarness();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    const job = baseJob('deepseek', { model: 'deepseek-chat' });
    await provide(job as never, { apiKey: 'sk-test-1234567890' } as never, h.profile, undefined, undefined, undefined);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const user = body.messages.find((m) => m.role === 'user');
    expect(typeof user?.content).toBe('string');
    expect(String(user?.content)).toContain('diagram.png');
    expect(String(user?.content)).toContain(UNSEEN_TEXT);
    expect(String(user?.content)).not.toContain(PNG_B64);
    expect(JSON.stringify(body)).not.toContain('image_url');
  });

  it('custom API partner: text only — the chat message says 这张图你看不到 and sends no image part', async () => {
    const h = await makeHarness();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    const job = baseJob('custom-abc');
    const cfg = {
      partner: {
        id: 'custom-abc',
        kind: 'api',
        baseUrl: 'https://api.example.com/v1',
        model: 'm1',
        models: ['m1'],
        efforts: [],
        effort: null,
      },
      partnerKey: () => 'sk-test-1234567890',
    };
    await provide(job as never, cfg as never, h.profile, undefined, undefined, undefined);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const user = body.messages.find((m) => m.role === 'user');
    expect(String(user?.content)).toContain(UNSEEN_TEXT);
    expect(String(user?.content)).not.toContain(PNG_B64);
    expect(JSON.stringify(body)).not.toContain('image_url');
  });
});

describe('S347 dispatch: attachmentContent hook feeds Claude / Codex, not Gemini', () => {
  async function runAndCapture(
    h: { profile: string; script: string; capturePath: string },
    job: Record<string, unknown>,
    providers: Record<string, unknown>
  ): Promise<Capture> {
    let claimed = false;
    const request = vi.fn(async (path: string, method?: string) => {
      if (path === '/v1/internal/claim' && method === 'POST') {
        if (claimed) return null;
        claimed = true;
        return job;
      }
      if (path === '/v1/internal/runs/' + job.runId && method === 'POST') return {};
      if (path === '/v1/internal/quota') return {};
      if (path === '/v1/partners') return { items: [] };
      return {};
    });
    const stream = { readyState: 1, addEventListener: vi.fn(), close: vi.fn() };
    const stop = startDispatch(request as never, () => stream as never, h.profile, providers as never, 0);
    try {
      const start = Date.now();
      while (Date.now() - start < 8000) {
        try {
          await fsp.access(h.capturePath);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      stop();
    }
    return readCapture(h.capturePath);
  }

  it('claude: dispatch fetches the attachment bytes via attachmentContent and the CLI receives the image block', async () => {
    const h = await makeHarness();
    const hook = vi.fn(async () => PNG_BYTES);
    const cap = await runAndCapture(h, baseJob('claude', {}, false), { claude: { path: h.script }, attachmentContent: hook });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith('att-1');
    const blocks = cap.input as Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }>;
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks[0].text).toContain(ATTACHED_TEXT);
    expect(blocks[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } });
  });

  it('codex: dispatch fetches the attachment bytes via attachmentContent and the CLI receives --image', async () => {
    const h = await makeHarness();
    const hook = vi.fn(async () => PNG_BYTES);
    const cap = await runAndCapture(h, baseJob('codex', {}, false), { codex: { path: h.script }, attachmentContent: hook });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith('att-1');
    expect(cap.argv.some((a) => a.startsWith('--image='))).toBe(true);
    expect(cap.images?.[0]?.base64).toBe(PNG_B64);
    expect(String(cap.input)).toContain(ATTACHED_TEXT);
  });

  it('gemini: dispatch never calls attachmentContent; the prompt still says 这张图你看不到', async () => {
    const h = await makeHarness();
    const hook = vi.fn(async () => PNG_BYTES);
    const cap = await runAndCapture(h, baseJob('gemini', {}, false), { gemini: { path: h.script }, attachmentContent: hook });
    expect(hook).not.toHaveBeenCalled();
    expect(typeof cap.input).toBe('string');
    expect(String(cap.input)).toContain(UNSEEN_TEXT);
    expect(String(cap.input)).not.toContain(PNG_B64);
  });

  it('claude: a failing attachmentContent read falls back to the text-only 这张图你看不到 note', async () => {
    const h = await makeHarness();
    const hook = vi.fn(async () => {
      throw new Error('OFFLINE');
    });
    const cap = await runAndCapture(h, baseJob('claude', {}, false), { claude: { path: h.script }, attachmentContent: hook });
    expect(hook).toHaveBeenCalledTimes(1);
    // No usable image bytes → plain text stdin, no stream-json input, no image block.
    expect(typeof cap.input).toBe('string');
    expect(String(cap.input)).toContain('diagram.png');
    expect(String(cap.input)).toContain(UNSEEN_TEXT);
    expect(String(cap.input)).not.toContain(ATTACHED_TEXT);
    expect(cap.argv).not.toContain('--input-format');
    expect(cap.argv).not.toContain('--image');
  });
});
