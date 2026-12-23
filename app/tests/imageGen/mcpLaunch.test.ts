// @vitest-environment node
import { brokerEnv } from '../../src/main/brokerTokenFile';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IMAGE_GEN_DEV_SCRIPT_PATH,
  IMAGE_GEN_MCP_SERVER_NAME,
  IMAGE_GEN_PACKAGED_SCRIPT_PATH,
  createImageGenMcpDelivery,
  imageGenMcpLaunch,
} from '../../src/main/imageGen/mcpLaunch';
import { IMAGE_GEN_BROKER_ENV, IMAGE_GEN_TOKEN_ENV } from '../../src/main/imageGen/mcpStdio';
import {
  CLAUDE_MCP_CONFIG_FILE,
  TOOL_DELIVERY_ENV,
  createToolDelivery,
  tomlString,
} from '../../src/main/toolDelivery';
import type { ImageGenSettings } from '../../src/shared/imageGen/types';
import type { PartnerToolSwitches } from '../../src/shared/toolDelivery/types';

const BROKER = 'http://127.0.0.1:43210';
const TOKEN = 'token-0123456789abcdef0123456789';
const SECRET = 'sk-must-never-leak-123456';
const ON_SETTINGS: ImageGenSettings = {
  enabled: true,
  vendor: 'minimax',
  model: 'image-01',
  origin: 'https://api.minimaxi.com',
};

describe('imageGenMcpLaunch (S195)', () => {
  it('names the server tellurion_image_gen and pins both script paths', () => {
    expect(IMAGE_GEN_MCP_SERVER_NAME).toBe('tellurion_image_gen');
    expect(IMAGE_GEN_DEV_SCRIPT_PATH).toBe(join('out', 'main', 'imageGenMcp.js'));
    expect(IMAGE_GEN_PACKAGED_SCRIPT_PATH).toBe(join('mcp', 'imageGenMcp.js'));
  });

  it('development launch runs electron.exe with ELECTRON_RUN_AS_NODE and only three env vars', () => {
    const config = imageGenMcpLaunch({
      isPackaged: false,
      execPath: 'C:\\app\\electron.exe',
      resourcesPath: '',
      appPath: 'C:\\app',
      brokerUrl: BROKER,
      token: TOKEN,
    });
    expect(config).toEqual({
      command: 'C:\\app\\electron.exe',
      args: [join('C:\\app', IMAGE_GEN_DEV_SCRIPT_PATH)],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        [IMAGE_GEN_BROKER_ENV]: BROKER,
        [IMAGE_GEN_TOKEN_ENV]: TOKEN,
      },
    });
    expect(Object.keys(config.env).sort()).toEqual(['ELECTRON_RUN_AS_NODE', 'TELLURION_IMAGE_GEN_BROKER', 'TELLURION_IMAGE_GEN_TOKEN']);
    // Nothing in the child process config can carry a provider key.
    expect(JSON.stringify(config)).not.toContain(SECRET);
  });

  it('packaged launch resolves the script under resources/mcp', () => {
    const config = imageGenMcpLaunch({
      isPackaged: true,
      execPath: 'C:\\Program Files\\Tellurion\\Tellurion.exe',
      resourcesPath: 'C:\\Program Files\\Tellurion\\resources',
      appPath: 'C:\\Program Files\\Tellurion\\resources\\app.asar',
      brokerUrl: BROKER,
      token: TOKEN,
    });
    expect(config.args).toEqual([join('C:\\Program Files\\Tellurion\\resources', 'mcp', 'imageGenMcp.js')]);
    expect(config.command).toBe('C:\\Program Files\\Tellurion\\Tellurion.exe');
    expect(config.env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      [IMAGE_GEN_BROKER_ENV]: BROKER,
      [IMAGE_GEN_TOKEN_ENV]: TOKEN,
    });
  });

  it('validates its options', () => {
    const base = {
      isPackaged: false,
      execPath: 'C:\\app\\electron.exe',
      resourcesPath: '',
      appPath: 'C:\\app',
      brokerUrl: BROKER,
      token: TOKEN,
    };
    expect(() => imageGenMcpLaunch(null as never)).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, execPath: '' })).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, appPath: '' })).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, isPackaged: true, resourcesPath: '' })).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, brokerUrl: 'http://localhost:43210' })).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, brokerUrl: 'https://127.0.0.1:43210' })).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, brokerUrl: 'http://127.0.0.1:43210/v1' })).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, token: 'short' })).toThrow(TypeError);
    expect(() => imageGenMcpLaunch({ ...base, token: `a b ${'x'.repeat(20)}` })).toThrow(TypeError);
  });
});

describe('createImageGenMcpDelivery (S195)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'tellurion-img-delivery-'));
    dirs.push(dir);
    return dir;
  }

  interface FakeBroker {
    starts: number;
    issued: string[];
    disposed: number;
    start(): Promise<string>;
    issue(cwd: string): string;
    dispose(): Promise<void>;
  }

  function fakeBroker(opts: { startRejects?: boolean } = {}): FakeBroker {
    const broker: FakeBroker = {
      starts: 0,
      issued: [],
      disposed: 0,
      async start() {
        broker.starts += 1;
        if (opts.startRejects) throw new Error('port busy');
        return BROKER;
      },
      issue(cwd: string) {
        broker.issued.push(cwd);
        return TOKEN;
      },
      async dispose() {
        broker.disposed += 1;
      },
    };
    return broker;
  }

  function delivery(
    overrides: Partial<Parameters<typeof createImageGenMcpDelivery>[0]> = {},
    readSettings: () => Promise<{ ok: true; data: ImageGenSettings }> = async () => ({ ok: true, data: ON_SETTINGS }),
    hasKey: () => Promise<boolean> = async () => true,
    broker = fakeBroker()
  ) {
    const store = {
      read: async () => {
        const r = await readSettings();
        return r;
      },
    };
    const keys = {
      has: async () => {
        return hasKey();
      },
    };
    const subject = createImageGenMcpDelivery({
      userDataPath: 'C:\\tmp\\tellurion-userdata',
      isPackaged: false,
      execPath: 'C:\\app\\electron.exe',
      resourcesPath: '',
      appPath: 'C:\\app',
      broker,
      settingsStore: store,
      keyStore: keys,
      ...overrides,
    });
    return { subject, broker };
  }

  it('validates options and userDataPath', () => {
    expect(() => createImageGenMcpDelivery(null as never)).toThrow(TypeError);
    expect(() =>
      createImageGenMcpDelivery({
        userDataPath: 'relative/dir',
        isPackaged: false,
        execPath: 'C:\\app\\electron.exe',
        resourcesPath: '',
        appPath: 'C:\\app',
      })
    ).toThrow(TypeError);
  });

  it('returns null (and never starts the broker) when settings are off, incomplete or not whitelisted', async () => {
    const cwd = await tempDir();
    const bad: { settings: ImageGenSettings }[] = [
      { settings: { ...ON_SETTINGS, enabled: false } },
      { settings: { enabled: true } },
      { settings: { enabled: true, vendor: 'minimax', model: 'image-01' } },
      { settings: { enabled: true, vendor: 'minimax', model: 'image-01', origin: 'https://evil.example.com' } },
      { settings: { enabled: true, vendor: 'minimax', model: 'nope', origin: 'https://api.minimaxi.com' } },
      { settings: { enabled: true, vendor: 'minimax', model: 'image-01', origin: 'https://api.openai.com' } },
    ];
    for (const b of bad) {
      const { subject, broker } = delivery({}, async () => ({ ok: true, data: b.settings }));
      expect(await subject.launch(cwd), JSON.stringify(b.settings)).toBeNull();
      expect(broker.starts).toBe(0);
    }
    const throwing = createImageGenMcpDelivery({
      userDataPath: 'C:\\tmp\\tellurion-userdata',
      isPackaged: false,
      execPath: 'C:\\app\\electron.exe',
      resourcesPath: '',
      appPath: 'C:\\app',
      broker: fakeBroker(),
      settingsStore: {
        read: async () => {
          throw new Error('disk');
        },
      },
      keyStore: { has: async () => true },
    });
    expect(await throwing.launch(cwd)).toBeNull();
  });

  it('returns null when no key is stored, the key check fails, the broker fails or cwd is not absolute', async () => {
    const cwd = await tempDir();
    const noKey = delivery({}, undefined, async () => false);
    expect(await noKey.subject.launch(cwd)).toBeNull();
    expect(noKey.broker.starts).toBe(0);

    const keyThrows = delivery({}, undefined, async () => {
      throw new Error('corrupt');
    });
    expect(await keyThrows.subject.launch(cwd)).toBeNull();

    const brokerFails = fakeBroker({ startRejects: true });
    const failing = delivery({}, undefined, undefined, brokerFails);
    expect(await failing.subject.launch(cwd)).toBeNull();
    expect(brokerFails.issued).toEqual([]);

    const ok = delivery();
    expect(await ok.subject.launch('')).toBeNull();
    expect(await ok.subject.launch('relative/dir')).toBeNull();
    expect(ok.broker.starts).toBe(0);
  });

  it('launches with the per-run token bound to cwd and exposes only the three env vars', async () => {
    const cwd = await tempDir();
    const { subject, broker } = delivery();
    const config = await subject.launch(cwd);
    expect(config).not.toBeNull();
    expect(broker.starts).toBe(1);
    expect(broker.issued).toEqual([cwd]);
    expect(config?.command).toBe('C:\\app\\electron.exe');
    expect(config?.args).toEqual([join('C:\\app', IMAGE_GEN_DEV_SCRIPT_PATH)]);
    expect(config?.env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      [IMAGE_GEN_BROKER_ENV]: BROKER,
      [IMAGE_GEN_TOKEN_ENV]: TOKEN,
    });
    expect(Object.keys(config?.env ?? {}).sort()).toEqual([
      'ELECTRON_RUN_AS_NODE',
      'TELLURION_IMAGE_GEN_BROKER',
      'TELLURION_IMAGE_GEN_TOKEN',
    ]);
    // The delivery never reads the key for the child; it only asks whether one exists.
    expect(JSON.stringify(config)).not.toContain('sk-');
    await subject.dispose();
    expect(broker.disposed).toBe(1);
  });
});

describe('createToolDelivery imageGen switch (S195)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'tellurion-img-gate-'));
    dirs.push(dir);
    return dir;
  }

  const LAUNCHED = {
    command: 'C:\\app\\electron.exe',
    args: ['C:\\app\\out\\main\\imageGenMcp.js'],
    env: { ELECTRON_RUN_AS_NODE: '1', TELLURION_IMAGE_GEN_BROKER: BROKER, TELLURION_IMAGE_GEN_TOKEN: TOKEN },
  };

  function makeDelivery(opts: {
    switches?: PartnerToolSwitches;
    noSettingsStore?: boolean;
    imageGen?: { launch(cwd: string): Promise<typeof LAUNCHED | null> };
  }) {
    const calls: string[] = [];
    const imageGen =
      opts.imageGen === undefined && !('imageGen' in opts)
        ? {
            launch: async (cwd: string) => {
              calls.push(cwd);
              return null;
            },
          }
        : opts.imageGen;
    const wrapped = imageGen
      ? {
          launch: async (cwd: string) => {
            calls.push(cwd);
            return imageGen.launch(cwd);
          },
        }
      : undefined;
    const settingsStore = opts.noSettingsStore
      ? undefined
      : {
          partner: async () =>
            opts.switches ?? { skills: false, knowledge: false, teamStatus: false, imageGen: true, crossTeam: false, teamDispatch: false, appTools: false },
        };
    const delivery = createToolDelivery({
      userDataPath: join(tmpdir(), 'tellurion-img-gate-userdata'),
      skillStore: { list: async () => ({ ok: true as const, data: [] }) },
      rootsStore: { list: async () => ({ ok: true as const, data: [] }) },
      isPackaged: false,
      execPath: 'C:\\app\\electron.exe',
      resourcesPath: '',
      appPath: 'C:\\app',
      env: { [TOOL_DELIVERY_ENV]: '1' },
      ...(settingsStore ? { settingsStore } : {}),
      ...(wrapped ? { imageGen: wrapped } : {}),
    });
    return { delivery, calls };
  }

  it('adds tellurion_image_gen to the claude MCP config when the switch is on and delivery returns config', async () => {
    const cwd = await tempDir();
    const { delivery, calls } = makeDelivery({ imageGen: { launch: async () => LAUNCHED } });
    const prepared = await delivery.prepareRun('claude', cwd);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(calls).toEqual([cwd]);
    const parsed = JSON.parse(await readFile(join(cwd, CLAUDE_MCP_CONFIG_FILE), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual([IMAGE_GEN_MCP_SERVER_NAME]);
    expect(parsed.mcpServers[IMAGE_GEN_MCP_SERVER_NAME]).toEqual({
      command: LAUNCHED.command,
      args: LAUNCHED.args,
      env: LAUNCHED.env,
    });
    expect(Object.keys(parsed.mcpServers[IMAGE_GEN_MCP_SERVER_NAME].env).sort()).toEqual([
      'ELECTRON_RUN_AS_NODE',
      'TELLURION_IMAGE_GEN_BROKER',
      'TELLURION_IMAGE_GEN_TOKEN',
    ]);
    const raw = JSON.stringify(parsed);
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('apiKey');
  });

  it('passes the same server to codex as -c mcp_servers.tellurion_image_gen.* overrides', async () => {
    const cwd = await tempDir();
    const { delivery } = makeDelivery({ imageGen: { launch: async () => LAUNCHED } });
    const prepared = await delivery.prepareRun('codex', cwd);
    expect(prepared).not.toBeNull();
    const args = prepared?.args ?? [];
    expect(args).toContain(`mcp_servers.${IMAGE_GEN_MCP_SERVER_NAME}.command=${tomlString(LAUNCHED.command)}`);
    expect(args).toContain(
      `mcp_servers.${IMAGE_GEN_MCP_SERVER_NAME}.env.TELLURION_IMAGE_GEN_BROKER=${tomlString(BROKER)}`
    );
    const ref = args.find(a => a.includes('.env.TELLURION_IMAGE_GEN_TOKEN_FILE='))!;
    const name = JSON.parse(ref.slice(ref.indexOf('=') + 1));
    expect(args.join(' ')).not.toContain(TOKEN);
    const fileEnv = { TELLURION_IMAGE_GEN_TOKEN_FILE: name };
    expect((await brokerEnv(fileEnv, IMAGE_GEN_TOKEN_ENV, cwd))[IMAGE_GEN_TOKEN_ENV]).toBe(TOKEN);
    await prepared!.dispose!();
    await expect(brokerEnv(fileEnv, IMAGE_GEN_TOKEN_ENV, cwd)).rejects.toThrow('Invalid broker configuration');
    expect(args).toContain(`mcp_servers.${IMAGE_GEN_MCP_SERVER_NAME}.env.ELECTRON_RUN_AS_NODE="1"`);
    expect(args.join(' ')).not.toContain(SECRET);
  });

  it('does not call launch and adds no server when the imageGen switch is off', async () => {
    const cwd = await tempDir();
    const { delivery, calls } = makeDelivery({
      switches: { skills: false, knowledge: false, teamStatus: false, imageGen: false, crossTeam: false, teamDispatch: false, appTools: false },
      imageGen: { launch: async () => LAUNCHED },
    });
    expect(await delivery.prepareRun('claude', cwd)).toEqual({ args: [] });
    expect(await delivery.prepareRun('codex', cwd)).toEqual({ args: [] });
    expect(calls).toEqual([]);
  });

  it('skips quietly when launch returns null, throws, or no imageGen delivery is wired', async () => {
    const cwd = await tempDir();
    const nullLaunch = makeDelivery({ imageGen: { launch: async () => null } });
    expect(await nullLaunch.delivery.prepareRun('claude', cwd)).toEqual({ args: [] });
    expect(nullLaunch.calls).toEqual([cwd]);

    const throwing = makeDelivery({
      imageGen: {
        launch: async () => {
          throw new Error('boom');
        },
      },
    });
    expect(await throwing.delivery.prepareRun('codex', cwd)).toEqual({ args: [] });

    const legacy = createToolDelivery({
      userDataPath: join(tmpdir(), 'tellurion-img-gate-userdata'),
      skillStore: { list: async () => ({ ok: true as const, data: [] }) },
      rootsStore: { list: async () => ({ ok: true as const, data: [] }) },
      isPackaged: false,
      execPath: 'C:\\app\\electron.exe',
      resourcesPath: '',
      appPath: 'C:\\app',
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: {
        partner: async () => ({ skills: false, knowledge: false, teamStatus: false, imageGen: true, crossTeam: false, teamDispatch: false, appTools: false }),
      },
    });
    expect(await legacy.prepareRun('claude', cwd)).toEqual({ args: [] });
  });

  it('defaults the imageGen switch to on when no partner settings were ever saved', async () => {
    const cwd = await tempDir();
    const { delivery, calls } = makeDelivery({
      noSettingsStore: true,
      imageGen: { launch: async () => LAUNCHED },
    });
    const prepared = await delivery.prepareRun('claude', cwd);
    expect(calls).toEqual([cwd]);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
  });
});
