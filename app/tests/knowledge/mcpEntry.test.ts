// @vitest-environment node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEV_MCP_SCRIPT_PATH,
  ELECTRON_RUN_AS_NODE_ENV,
  knowledgeMcpLaunch,
  PACKAGED_MCP_SCRIPT_PATH,
} from '../../src/main/knowledge/mcpLaunch';
import type { McpRoot } from '../../src/main/knowledge/mcpServer';

const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const electronExe = join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const builtEntry = join(appRoot, DEV_MCP_SCRIPT_PATH);
const packagedDir = process.env.TELLURION_PACKAGED_DIR ?? join(tmpdir(), 'tellurion-dist', 'win-unpacked');
const packagedExe = join(packagedDir, 'Tellurion.exe');
const packagedScript = join(packagedDir, 'resources', PACKAGED_MCP_SCRIPT_PATH);

const builtSkipReason = !existsSync(builtEntry)
  ? `out/main/knowledgeMcp.js not found (run: node node_modules/electron-vite/bin/electron-vite.js build)`
  : !existsSync(electronExe)
    ? `electron.exe not found at ${electronExe}`
    : null;
if (builtSkipReason) console.warn(`[mcpEntry.test] skipping built-entry real-process test: ${builtSkipReason}`);

const packagedSkipReason = !existsSync(packagedExe)
  ? `packaged Tellurion.exe not found at ${packagedExe} (run: node node_modules/electron-builder/cli.js --win --dir --config electron-builder.yml)`
  : !existsSync(packagedScript)
    ? `packaged MCP script not found at ${packagedScript} (extraResources mcp/knowledgeMcp.js missing)`
    : null;
if (packagedSkipReason) {
  console.warn(`[mcpEntry.test] skipping packaged real-process test: ${packagedSkipReason}`);
}

interface Fixture {
  base: string;
  roots: McpRoot[];
  userData: string;
}

const tempBases: string[] = [];

async function makeFixture(): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), 'tellurion-mcp-entry-'));
  tempBases.push(base);
  const rootDir = join(base, '专案资料');
  await mkdir(join(rootDir, 'notes'), { recursive: true });
  await writeFile(join(rootDir, 'notes', '简介.md'), '第一行 鲸鱼量子 测试文件\n第二行 其他内容\n', 'utf8');
  await writeFile(join(rootDir, 'todo.md'), '待办事项\n', 'utf8');
  const userData = join(base, 'userdata');
  await mkdir(userData, { recursive: true });
  return { base, roots: [{ id: 'root-a', name: '专案资料', dir: rootDir }], userData };
}

afterEach(async () => {
  while (tempBases.length > 0) {
    const base = tempBases.pop();
    if (base) await rm(base, { recursive: true, force: true });
  }
});

/** The spawn env is exactly the three MCP variables plus minimal Windows essentials. */
function spawnEnv(baseEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of ['SystemRoot', 'SystemDrive', 'windir'] as const) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  return env;
}

/** MCP handshake + tool discovery + one search over the temporary Chinese root. */
function sessionLines(): string[] {
  return [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'mcp-entry-test', version: '1.0' },
      },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'search_files', arguments: { query: '鲸鱼量子' } },
    }),
  ];
}

interface StdioResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawn a real MCP stdio process, write all requests, wait until all responses
 * arrive while stdin is still open, then close stdin and wait for exit.
 */
function runStdioSession(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  lines: string[],
  expectedResponses: number,
  timeoutMs = 20_000,
): Promise<StdioResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let stdinEnded = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new Error(`MCP child timed out after ${timeoutMs}ms; stderr=${stderr}`));
    }, timeoutMs);

    const maybeCloseStdin = () => {
      if (stdinEnded) return;
      const lineCount = stdout.split('\n').filter((line) => line.length > 0).length;
      if (lineCount >= expectedResponses) {
        stdinEnded = true;
        child.stdin.end();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      maybeCloseStdin();
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.on('error', () => {
      /* EPIPE if the child exits before reading everything; the close handler reports it */
    });
    child.on('error', (error) => fail(error));
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr });
    });

    for (const line of lines) child.stdin.write(`${line}\n`);
  });
}

/** Every stdout line must be JSON-RPC for the expected ids, and the search must succeed. */
function assertSession(result: StdioResult): void {
  expect(result.code).toBe(0);
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe('');

  // Every stdout line is a complete JSON-RPC message; nothing else is allowed on stdout.
  expect(result.stdout.endsWith('\n')).toBe(true);
  const rawLines = result.stdout.split('\n');
  rawLines.pop(); // trailing newline -> empty string
  expect(rawLines).toHaveLength(3);
  for (const line of rawLines) expect(line.length).toBeGreaterThan(0);
  const responses = rawLines.map(
    (line) => JSON.parse(line) as { jsonrpc: string; id: number; result?: unknown; error?: unknown },
  );
  expect(responses.map((response) => response.jsonrpc)).toEqual(['2.0', '2.0', '2.0']);
  expect(responses.map((response) => response.id)).toEqual([1, 2, 3]);
  for (const response of responses) expect(response.error).toBeUndefined();

  const initialized = responses[0].result as {
    protocolVersion: string;
    capabilities: unknown;
    serverInfo: { name: string; version: string };
  };
  expect(initialized.protocolVersion).toBe('2025-06-18');
  expect(initialized.capabilities).toEqual({ tools: {} });
  expect(initialized.serverInfo.name).toBe('tellurion-knowledge');

  const listed = responses[1].result as { tools: Array<{ name: string }> };
  expect(listed.tools.map((tool) => tool.name)).toEqual(['search_files', 'read_section']);

  const callResult = responses[2].result as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  expect(callResult.isError).toBeUndefined();
  expect(callResult.content).toHaveLength(1);
  expect(callResult.content[0].type).toBe('text');
  const text = callResult.content[0].text;
  expect(text).toContain('[专案资料]');
  expect(text).toContain('notes/简介.md');
  expect(text).toContain('(line 1)');
  expect(text).toContain('鲸鱼量子');
}

describe('knowledgeMcpLaunch', () => {
  const roots: McpRoot[] = [{ id: 'root-a', name: '专案资料', dir: 'C:\\fixtures\\专案资料' }];
  const userDataPath = 'C:\\fixtures\\userdata';
  const execPath = 'C:\\Program Files\\Tellurion\\Tellurion.exe';

  it('builds the development launch config with only the three MCP env vars', () => {
    const launch = knowledgeMcpLaunch({
      roots,
      userDataPath,
      isPackaged: false,
      execPath: 'D:\\electron\\electron.exe',
      resourcesPath: 'D:\\unused\\resources',
      appPath: 'C:\\work\\tellurion\\app',
    });
    expect(launch.command).toBe('D:\\electron\\electron.exe');
    expect(launch.args).toEqual([join('C:\\work\\tellurion\\app', 'out', 'main', 'knowledgeMcp.js')]);
    expect(Object.keys(launch.env).sort()).toEqual([
      'ELECTRON_RUN_AS_NODE',
      'TELLURION_KNOWLEDGE_ROOTS',
      'TELLURION_USERDATA',
    ]);
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(launch.env.TELLURION_USERDATA).toBe(userDataPath);
    expect(JSON.parse(launch.env.TELLURION_KNOWLEDGE_ROOTS)).toEqual(roots);
    // Never forwards the parent process env (no PATH, no token-like variables).
    expect(launch.env).not.toHaveProperty('PATH');
    expect(launch.env).not.toHaveProperty('TELLURION_TOKEN');
  });

  it('builds the packaged launch config pointing at resources/mcp/knowledgeMcp.js', () => {
    const launch = knowledgeMcpLaunch({
      roots,
      userDataPath,
      isPackaged: true,
      execPath,
      resourcesPath: 'C:\\Program Files\\Tellurion\\resources',
      appPath: 'C:\\Program Files\\Tellurion\\resources\\app.asar',
    });
    expect(launch.command).toBe(execPath);
    expect(launch.args).toEqual([join('C:\\Program Files\\Tellurion\\resources', 'mcp', 'knowledgeMcp.js')]);
    expect(Object.keys(launch.env).sort()).toEqual([
      'ELECTRON_RUN_AS_NODE',
      'TELLURION_KNOWLEDGE_ROOTS',
      'TELLURION_USERDATA',
    ]);
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(JSON.parse(launch.env.TELLURION_KNOWLEDGE_ROOTS)).toEqual(roots);
    expect(launch.env[ELECTRON_RUN_AS_NODE_ENV]).toBe('1');
  });

  it('strips extra root properties and rejects invalid roots or userDataPath', () => {
    const launch = knowledgeMcpLaunch({
      roots: [{ id: 'r', name: 'n', dir: 'C:\\fixtures\\r', secret: 'x' } as McpRoot],
      userDataPath,
      isPackaged: false,
      execPath: 'electron.exe',
      resourcesPath: '',
      appPath: 'D:\\app',
    });
    expect(JSON.parse(launch.env.TELLURION_KNOWLEDGE_ROOTS)).toEqual([{ id: 'r', name: 'n', dir: 'C:\\fixtures\\r' }]);
    expect(() =>
      knowledgeMcpLaunch({
        roots: [{ id: '', name: 'n', dir: 'C:\\fixtures\\r' }],
        userDataPath,
        isPackaged: false,
        execPath: 'electron.exe',
        resourcesPath: '',
        appPath: 'D:\\app',
      }),
    ).toThrow(TypeError);
    expect(() =>
      knowledgeMcpLaunch({
        roots: [{ id: 'a', name: 'b', dir: 'relative\\dir' }],
        userDataPath,
        isPackaged: false,
        execPath: 'electron.exe',
        resourcesPath: '',
        appPath: 'D:\\app',
      }),
    ).toThrow(TypeError);
    expect(() =>
      knowledgeMcpLaunch({
        roots,
        userDataPath: 'relative\\userdata',
        isPackaged: false,
        execPath: 'electron.exe',
        resourcesPath: '',
        appPath: 'D:\\app',
      }),
    ).toThrow(TypeError);
  });
});

describe.skipIf(builtSkipReason !== null)('knowledge MCP built entry (out/main/knowledgeMcp.js)', () => {
  it('does not import electron or start the main window', () => {
    const source = readFileSync(builtEntry, 'utf8');
    expect(source).not.toMatch(/require\(\s*['"]electron['"]\s*\)/);
    expect(source).not.toMatch(/from\s*['"]electron['"]/);
    expect(source).not.toContain('BrowserWindow');
    expect(source).not.toContain('app.whenReady');
  });

  it('runs under electron.exe with ELECTRON_RUN_AS_NODE=1 as a real stdio MCP server', async () => {
    const fixture = await makeFixture();
    const launch = knowledgeMcpLaunch({
      roots: fixture.roots,
      userDataPath: fixture.userData,
      isPackaged: false,
      execPath: electronExe,
      resourcesPath: join(appRoot, 'resources'),
      appPath: appRoot,
    });
    const env = spawnEnv(launch.env);
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
    const result = await runStdioSession(launch.command, launch.args, env, sessionLines(), 3);
    assertSession(result);
  });
});

describe.skipIf(packagedSkipReason !== null)('knowledge MCP packaged entry (win-unpacked)', () => {
  it('ships resources/mcp/knowledgeMcp.js outside app.asar without electron imports', () => {
    const source = readFileSync(packagedScript, 'utf8');
    expect(source).not.toMatch(/require\(\s*['"]electron['"]\s*\)/);
    expect(source).not.toMatch(/from\s*['"]electron['"]/);
    expect(source).not.toContain('BrowserWindow');
    expect(source).not.toContain('app.whenReady');
  });

  it('runs via win-unpacked/Tellurion.exe with ELECTRON_RUN_AS_NODE=1 as a real stdio MCP server', async () => {
    const fixture = await makeFixture();
    const launch = knowledgeMcpLaunch({
      roots: fixture.roots,
      userDataPath: fixture.userData,
      isPackaged: true,
      execPath: packagedExe,
      resourcesPath: join(packagedDir, 'resources'),
      appPath: join(packagedDir, 'resources', 'app.asar'),
    });
    const env = spawnEnv(launch.env);
    // Defensive: never launch Tellurion.exe without ELECTRON_RUN_AS_NODE=1.
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
    const result = await runStdioSession(launch.command, launch.args, env, sessionLines(), 3);
    assertSession(result);
  });
});
