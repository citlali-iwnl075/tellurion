// @vitest-environment node
import * as fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provide } from '../../protocol/providers.mjs';
import { createToolDelivery, codexMcpArgs, CLAUDE_MCP_CONFIG_FILE, TOOL_DELIVERY_ENV } from '../src/main/toolDelivery';
import { createKnowledgeRoots } from '../src/main/knowledge/rootsStore';
import { knowledgeMcpLaunch } from '../src/main/knowledge/mcpLaunch';

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

const CLAUDE_ARGS = [
  '-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
  '--no-session-persistence', '--setting-sources', 'project,local',
];
const CODEX_ARGS = [
  'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
  '--sandbox', 'read-only', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"', '-c', 'service_tier="default"',
];
const AGY_POLICY = JSON.stringify({
  permissions: {
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
  },
});
const GEMINI_ARGS = [
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
  '--mode', 'plan', '--sandbox', '--settings', AGY_POLICY, '--print-timeout', '150s',
  '--model', 'gemini-4-neon-medium',
];

/**
 * Offline stand-in for a partner CLI: records argv / cwd / stdin and prints a
 * minimal reply the provider parser accepts. No real claude / codex is started.
 */
function fakeCli(outPath: string): string {
  return `import { writeFileSync } from 'node:fs';
const out = ${JSON.stringify(outPath)};
const argv = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
writeFileSync(out, JSON.stringify({ argv, cwd: process.cwd(), input: Buffer.concat(chunks).toString('utf8') }));
if (argv[0] === 'exec') {
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2, cached_input_tokens: 0 } }) + '\\n');
} else if (argv.includes('--input-format')) {
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok', usage: { input_tokens: 1, output_tokens: 2 } } }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ result: 'ok', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
}
`;
}

interface Capture {
  argv: string[];
  cwd: string;
  input: string;
}

interface Harness {
  profile: string;
  script: string;
  capturePath: string;
}

async function makeHarness(): Promise<Harness> {
  const root = await makeTemp('tellurion-provider-test-');
  const profile = join(root, 'profile');
  await fsp.mkdir(profile, { recursive: true });
  const capturePath = join(root, 'capture.json');
  const script = join(root, 'fake-cli.mjs');
  await fsp.writeFile(script, fakeCli(capturePath), 'utf8');
  return { profile, script, capturePath };
}

async function readCapture(path: string): Promise<Capture> {
  return JSON.parse(await fsp.readFile(path, 'utf8')) as Capture;
}

function job(partnerId: string, extra: Record<string, unknown> = {}) {
  return { partnerId, history: [] as Array<readonly [string, string]>, text: 'hello', ...extra };
}

describe('provide + prepareRun argument snapshots', () => {
  it('claude: arguments are unchanged without prepareRun', async () => {
    const h = await makeHarness();
    const reply = await provide(job('claude'), { path: h.script }, h.profile);
    expect(reply.text).toBe('ok');
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual(CLAUDE_ARGS);
    expect(capture.cwd.startsWith(join(h.profile, 'provider-'))).toBe(true);
    expect(capture.input).toContain('hello');
    expect(existsSync(capture.cwd)).toBe(false); // temp cwd removed after the run
  });

  it('claude: prepareRun returning null leaves arguments byte-identical', async () => {
    const h = await makeHarness();
    const seen: Array<{ id: string; cwd: string; existed: boolean; spawned: boolean }> = [];
    const prepareRun = async (id: string, cwd: string) => {
      seen.push({ id, cwd, existed: existsSync(cwd), spawned: existsSync(h.capturePath) });
      return null;
    };
    const reply = await provide(job('claude'), { path: h.script, prepareRun }, h.profile);
    expect(reply.text).toBe('ok');
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual(CLAUDE_ARGS);
    expect(seen).toEqual([{ id: 'claude', cwd: capture.cwd, existed: true, spawned: false }]);
  });

  it('claude: returned args are appended after the existing arguments', async () => {
    const h = await makeHarness();
    const extra = ['--mcp-config', 'C:\\temp\\tellurion-mcp.json'];
    const prepareRun = vi.fn(async () => ({ args: extra }));
    await provide(job('claude'), { path: h.script, prepareRun }, h.profile);
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual([...CLAUDE_ARGS, ...extra]);
    expect(prepareRun).toHaveBeenCalledTimes(1);
    expect(prepareRun).toHaveBeenCalledWith('claude', capture.cwd, expect.objectContaining({ partnerId: 'claude' }));
  });

  it('claude: extra args come after --effort / --model', async () => {
    const h = await makeHarness();
    const extra = ['--mcp-config', 'C:\\temp\\mcp.json'];
    await provide(
      job('claude'),
      { path: h.script, effort: 'high', model: 'claude-opus-4-1', prepareRun: async () => ({ args: extra }) },
      h.profile
    );
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual([...CLAUDE_ARGS, '--effort', 'high', '--model', 'claude-opus-4-1', ...extra]);
  });

  it('codex: arguments are unchanged without prepareRun and with a null result', async () => {
    const h = await makeHarness();
    await provide(job('codex'), { path: h.script }, h.profile);
    const plain = await readCapture(h.capturePath);
    expect(plain.argv).toEqual([...CODEX_ARGS, '-']);

    await fsp.rm(h.capturePath);
    const prepareRun = vi.fn(async () => null);
    const reply = await provide(job('codex'), { path: h.script, prepareRun }, h.profile);
    expect(reply.text).toBe('ok');
    const withNull = await readCapture(h.capturePath);
    expect(withNull.argv).toEqual([...CODEX_ARGS, '-']);
    expect(prepareRun).toHaveBeenCalledWith('codex', withNull.cwd, expect.objectContaining({ partnerId: 'codex' }));
  });

  it('codex: returned args are inserted before the trailing "-" (after --model)', async () => {
    const h = await makeHarness();
    const extra = ['-c', 'mcp_servers.tellurion_knowledge.command="C:\\\\x\\\\Tellurion.exe"'];
    await provide(
      job('codex'),
      { path: h.script, effort: 'high', model: 'gpt-5.2-codex', prepareRun: async () => ({ args: extra }) },
      h.profile
    );
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual([
      ...CODEX_ARGS,
      '-c', 'model_reasoning_effort="high"',
      '--model', 'gpt-5.2-codex',
      ...extra,
      '-',
    ]);
    expect(capture.argv.at(-1)).toBe('-');
  });

  it('gemini: prepareRun is never called and the arguments are unchanged', async () => {
    const h = await makeHarness();
    const prepareRun = vi.fn(async () => ({ args: ['--should-not-appear'] }));
    const reply = await provide(job('gemini'), { path: h.script, prepareRun }, h.profile);
    expect(reply.text).toBe('ok');
    expect(prepareRun).not.toHaveBeenCalled();
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual(GEMINI_ARGS);
  });

  it('gemini: a custom model id is passed through verbatim (S202a)', async () => {
    const h = await makeHarness();
    const reply = await provide(job('gemini'), { path: h.script, model: 'gemini-4-vega' }, h.profile);
    expect(reply.text).toBe('ok');
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual([...GEMINI_ARGS.slice(0, -1), 'gemini-4-vega']);

    // Safe punctuation is kept as-is; the id is not rewritten with an effort suffix.
    await fsp.rm(h.capturePath);
    await provide(job('gemini'), { path: h.script, model: 'gemini/next:preview', effort: 'high' }, h.profile);
    const slashed = await readCapture(h.capturePath);
    expect(slashed.argv).toEqual([...GEMINI_ARGS.slice(0, -1), 'gemini/next:preview']);
  });

  it('gemini: built-in families still map to family + effort suffix (S202a)', async () => {
    const h = await makeHarness();
    await provide(job('gemini'), { path: h.script, model: 'gemini-4-neon', effort: 'high' }, h.profile);
    const neon = await readCapture(h.capturePath);
    expect(neon.argv).toEqual([...GEMINI_ARGS.slice(0, -1), 'gemini-4-neon-high']);

    await fsp.rm(h.capturePath);
    await provide(job('gemini'), { path: h.script, model: 'gemini-4-carbon', effort: 'xhigh' }, h.profile);
    const carbon = await readCapture(h.capturePath);
    expect(carbon.argv).toEqual([...GEMINI_ARGS.slice(0, -1), 'gemini-4-carbon-high']);
  });

  it('gemini: helium is a built-in family with all four levels (S308)', async () => {
    const h = await makeHarness();
    await provide(job('gemini'), { path: h.script, model: 'gemini-helium', effort: 'xhigh' }, h.profile);
    const helium = await readCapture(h.capturePath);
    expect(helium.argv).toEqual([...GEMINI_ARGS.slice(0, -1), 'gemini-helium-xhigh']);
  });

  it('gemini: dispatch fits the active CLI levels without sharing families between providers', async () => {
    const h = await makeHarness();
    const name = 'gemini-5-lithium';
    const geminiCatalog = async (exe: string) => {
      expect(exe).toBe(h.script);
      return {models:[{id:name,efforts:['medium','high']},{id:'claude-opus-5-5',efforts:['high']}]};
    };
    for (const [model,effort,expected] of [
      [name,'high',name+'-high'],
      [name,undefined,name+'-medium'],
      [name,'xhigh',name+'-high'],
      ['claude-opus-5-5','xhigh','claude-opus-5-5-high'],
      ['custom/vendor:v2','high','custom/vendor:v2'],
    ] as const) {
      await provide(job('gemini'), { path:h.script, model, effort, geminiCatalog }, h.profile);
      const row = await readCapture(h.capturePath);
      expect(row.argv).toEqual([...GEMINI_ARGS.slice(0,-1),expected]);
      await fsp.rm(h.capturePath);
    }
    await provide(job('gemini'), { path:h.script, model:name, effort:'high' }, h.profile);
    expect((await readCapture(h.capturePath)).argv).toEqual([...GEMINI_ARGS.slice(0,-1),name]);
  });

  it('gemini: never takes an arbitrary name, flag or level from a listing', async () => {
    const h = await makeHarness();
    const model = 'gemini-5-lithium';
    const geminiCatalog = async () => ({models:[
      {id:'--option',efforts:['low']}, {id:model,efforts:['medium','--bad-level']},
    ]});
    for (const unsafe of ['--option', 'bad id', 'x\\cmd', 'x\ny']) {
      await expect(provide(job('gemini'), { path:h.script, model:unsafe, geminiCatalog }, h.profile)).rejects.toThrow('BAD_MODEL');
    }
    for (const effort of ['ultracode','--bad-level']) {
      await expect(provide(job('gemini'), { path:h.script, model, effort, geminiCatalog }, h.profile)).rejects.toThrow('BAD_EFFORT');
    }
    expect(existsSync(h.capturePath)).toBe(false);
    await provide(job('gemini'), { path:h.script, model, effort:'high', geminiCatalog }, h.profile);
    expect((await readCapture(h.capturePath)).argv).toEqual([...GEMINI_ARGS.slice(0,-1),model+'-medium']);
  });

  it('gemini: an unsafe custom id is still rejected by the slug check (S202a)', async () => {
    const h = await makeHarness();
    await expect(provide(job('gemini'), { path: h.script, model: 'bad id' }, h.profile)).rejects.toThrow('BAD_MODEL');
    expect(existsSync(h.capturePath)).toBe(false);
  });

  it('rejects a malformed prepareRun result before spawning the CLI', async () => {
    const h = await makeHarness();
    await expect(
      provide(job('claude'), { path: h.script, prepareRun: async () => ({ args: [1 as unknown as string] }) }, h.profile)
    ).rejects.toThrow('BAD_PREPARE');
    expect(existsSync(h.capturePath)).toBe(false);

    await expect(
      provide(job('codex'), { path: h.script, prepareRun: async () => ({}) as { args: string[] } }, h.profile)
    ).rejects.toThrow('BAD_PREPARE');
    expect(existsSync(h.capturePath)).toBe(false);
  });

  it('propagates a prepareRun failure without spawning the CLI', async () => {
    const h = await makeHarness();
    await expect(
      provide(job('claude'), { path: h.script, prepareRun: async () => { throw new Error('BOOM'); } }, h.profile)
    ).rejects.toThrow('BOOM');
    expect(existsSync(h.capturePath)).toBe(false);
  });
});

describe('provide + toolDelivery switch (TELLURION_TOOL_DELIVERY)', () => {
  async function makeDeliveryHarness() {
    const h = await makeHarness();
    const userData = await makeTemp('tellurion-provider-data-');
    const docs = await makeTemp('tellurion-provider-docs-');
    await fsp.writeFile(join(docs, 'note.md'), '# notes\n', 'utf8');
    const rootsStore = createKnowledgeRoots({ userDataPath: userData });
    const added = await rootsStore.add(docs);
    if (!added.ok) throw new Error('failed to add test root');
    const root = { id: added.data.id, name: added.data.name, dir: added.data.dir };
    const base = {
      userDataPath: userData,
      skillStore: { list: async () => ({ ok: true as const, data: [] }) },
      rootsStore,
      isPackaged: false,
      execPath: process.execPath,
      resourcesPath: '',
      appPath: 'C:\\apps\\tellurion',
    };
    return { h, userData, root, base };
  }

  it('claude: switch off → baseline args; switch on → --mcp-config pointing inside the run cwd', async () => {
    const { h, base } = await makeDeliveryHarness();
    const off = createToolDelivery({ ...base, env: {} });
    await provide(job('claude'), { path: h.script, prepareRun: off.prepareRun }, h.profile);
    expect((await readCapture(h.capturePath)).argv).toEqual(CLAUDE_ARGS);

    await fsp.rm(h.capturePath);
    const on = createToolDelivery({ ...base, env: { [TOOL_DELIVERY_ENV]: '1' } });
    await provide(job('claude'), { path: h.script, prepareRun: on.prepareRun }, h.profile);
    const capture = await readCapture(h.capturePath);
    expect(capture.argv).toEqual([...CLAUDE_ARGS, '--mcp-config', join(capture.cwd, CLAUDE_MCP_CONFIG_FILE)]);
  });

  it('codex: switch off → baseline args; switch on → -c mcp_servers args before the trailing "-"', async () => {
    const { h, userData, root, base } = await makeDeliveryHarness();
    const off = createToolDelivery({ ...base, env: {} });
    await provide(job('codex'), { path: h.script, prepareRun: off.prepareRun }, h.profile);
    expect((await readCapture(h.capturePath)).argv).toEqual([...CODEX_ARGS, '-']);

    await fsp.rm(h.capturePath);
    const on = createToolDelivery({ ...base, env: { [TOOL_DELIVERY_ENV]: '1' } });
    await provide(job('codex'), { path: h.script, prepareRun: on.prepareRun }, h.profile);
    const capture = await readCapture(h.capturePath);
    const launch = knowledgeMcpLaunch({
      roots: [root],
      userDataPath: userData,
      isPackaged: false,
      execPath: process.execPath,
      resourcesPath: '',
      appPath: 'C:\\apps\\tellurion',
    });
    const extra = codexMcpArgs(launch);
    expect(extra.length).toBeGreaterThan(0);
    expect(extra.every((arg) => typeof arg === 'string')).toBe(true);
    expect(capture.argv).toEqual([...CODEX_ARGS, ...extra, '-']);
    expect(capture.argv.at(-1)).toBe('-');
    expect(capture.cwd.startsWith(join(h.profile, 'provider-'))).toBe(true);
  });
});
