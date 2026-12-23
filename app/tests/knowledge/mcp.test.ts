// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_NAME,
  createKnowledgeMcp,
  type JsonRpcResponse,
  type KnowledgeMcp,
  type McpRoot,
} from '../../src/main/knowledge/mcpServer';
import {
  MAX_MCP_LINE_BYTES,
  connectKnowledgeMcpStdio,
  parseMcpEnv,
  runKnowledgeMcpStdio,
} from '../../src/main/knowledge/mcpStdio';
import type { KnowledgeIndex, KnowledgeLocator, KnowledgeRoot, KnowledgeSection } from '../../src/shared/knowledge/types';
import { sampleDocx, samplePptx, sampleXlsx } from './fixtures';

const created: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await fsp
      .rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      .catch((): undefined => undefined);
  }
});

async function writeAt(file: string, data: string | Buffer): Promise<void> {
  await fsp.mkdir(dirname(file), { recursive: true });
  await fsp.writeFile(file, data);
}

interface Fixture {
  base: string;
  userData: string;
  root: string;
  otherRoot: string;
  roots: McpRoot[];
}

async function makeFixture(): Promise<Fixture> {
  const base = await makeTemp('know-mcp-');
  const userData = join(base, 'user-data');
  const root = join(base, '专案资料');
  const otherRoot = join(base, '工作笔记');
  await fsp.mkdir(userData, { recursive: true });
  await writeAt(
    join(root, 'notes', '简介.md'),
    '# 简介\n这是一份关于鲸鱼量子的文件。\n第三行 其他主题\n'
  );
  await writeAt(join(root, 'docs', 'english.txt'), 'alpha\nquasarNeedle line\nomega\n');
  await writeAt(join(root, 'book.xlsx'), sampleXlsx());
  await writeAt(join(root, 'slides.pptx'), samplePptx());
  await writeAt(join(root, 'report.docx'), sampleDocx());
  await writeAt(join(root, 'empty.txt'), Buffer.from([0, 1, 2]));
  await writeAt(join(root, 'data.bin'), 'not a supported extension');
  await writeAt(join(otherRoot, 'todo.md'), '明天检查鲸鱼量子专案进度\n');
  const roots: McpRoot[] = [
    { id: 'root-a', name: '专案资料', dir: root },
    { id: 'root-b', name: '工作笔记', dir: otherRoot },
  ];
  return { base, userData, root, otherRoot, roots };
}

function request(id: string | number, method: string, params?: unknown): Record<string, unknown> {
  return params === undefined
    ? { jsonrpc: '2.0', id, method }
    : { jsonrpc: '2.0', id, method, params };
}

async function call(mcp: KnowledgeMcp, id: string | number, method: string, params?: unknown): Promise<JsonRpcResponse> {
  const response = await mcp.handle(request(id, method, params));
  expect(response).toBeDefined();
  return response as JsonRpcResponse;
}

function resultOf(response: JsonRpcResponse): Record<string, unknown> {
  if ('error' in response) throw new Error(`unexpected JSON-RPC error: ${response.error.code} ${response.error.message}`);
  return response.result as Record<string, unknown>;
}

function errorOf(response: JsonRpcResponse): { code: number; message: string } {
  if (!('error' in response)) throw new Error('expected a JSON-RPC error');
  return response.error;
}

function textOf(response: JsonRpcResponse): string {
  const result = resultOf(response);
  const content = result.content as Array<{ type: string; text: string }>;
  expect(content).toHaveLength(1);
  expect(content[0].type).toBe('text');
  return content[0].text;
}

async function toolCall(
  mcp: KnowledgeMcp,
  id: string | number,
  name: string,
  args: Record<string, unknown>
): Promise<JsonRpcResponse> {
  return call(mcp, id, 'tools/call', { name, arguments: args });
}

describe('knowledge MCP handle: protocol', () => {
  it('initialize echoes a supported protocolVersion and advertises only tools', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });
    expect(MCP_PROTOCOL_VERSIONS).toEqual(['2025-06-18', '2025-03-26', '2024-11-05']);
    expect(MCP_LATEST_PROTOCOL_VERSION).toBe('2025-06-18');

    for (const version of MCP_PROTOCOL_VERSIONS) {
      const response = await call(mcp, 1, 'initialize', {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0' },
      });
      const result = resultOf(response);
      expect(response).toMatchObject({ jsonrpc: '2.0', id: 1 });
      expect(result.protocolVersion).toBe(version);
      expect(result.capabilities).toEqual({ tools: {} });
      expect(Object.keys(result.capabilities as object)).toEqual(['tools']);
      expect((result.serverInfo as { name: string }).name).toBe(MCP_SERVER_NAME);
      expect(MCP_SERVER_NAME).toBe('tellurion-knowledge');
    }

    const unknown = resultOf(await call(mcp, 'v', 'initialize', { protocolVersion: '1999-01-01' }));
    expect(unknown.protocolVersion).toBe(MCP_LATEST_PROTOCOL_VERSION);

    const noParams = resultOf(await call(mcp, 2, 'initialize'));
    expect(noParams.protocolVersion).toBe(MCP_LATEST_PROTOCOL_VERSION);
  });

  it('never answers notifications (messages without an id)', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-06-18' } })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'no/such/method' })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'search_files', arguments: {} } })).toBeUndefined();
  });

  it('answers ping and rejects unknown methods with -32601', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    expect(resultOf(await call(mcp, 7, 'ping'))).toEqual({});
    expect(resultOf(await call(mcp, 'ping-1', 'ping'))).toEqual({});
    expect(resultOf(await call(mcp, 0, 'ping'))).toEqual({});

    const unknown = await call(mcp, 8, 'resources/list');
    expect(unknown).toMatchObject({ jsonrpc: '2.0', id: 8 });
    expect(errorOf(unknown)).toEqual({ code: -32601, message: 'Method not found' });
  });

  it('maps malformed input to -32700 / -32600 / -32602', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    expect(await mcp.handle('{not json')).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    expect(await mcp.handle('')).toMatchObject({ id: null, error: { code: -32700 } });

    for (const input of ['[1,2]', '42', 'null', '"hi"', {}, { jsonrpc: '1.0', id: 5, method: 'ping' }, { jsonrpc: '2.0', id: 6, method: 42 }]) {
      const response = await mcp.handle(input);
      expect(response).toMatchObject({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' } });
    }
    expect(await mcp.handle({ jsonrpc: '2.0', id: {}, method: 'ping' })).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    // Malformed messages without an id are Invalid Request (id null), not silent notifications.
    expect(await mcp.handle({ jsonrpc: '1.0', method: 'ping' })).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 5, method: '' })).toMatchObject({
      id: 5,
      error: { code: -32600, message: 'Invalid Request' },
    });

    // Invalid tools/call parameters are -32602.
    expect(errorOf(await call(mcp, 10, 'tools/call'))).toMatchObject({ code: -32602 });
    expect(errorOf(await call(mcp, 11, 'tools/call', 'search_files'))).toMatchObject({ code: -32602 });
    expect(errorOf(await call(mcp, 12, 'tools/call', { name: 42 }))).toMatchObject({ code: -32602 });
    expect(errorOf(await call(mcp, 13, 'tools/call', { name: 'search_files', arguments: [] }))).toMatchObject({
      code: -32602,
    });
    expect(errorOf(await call(mcp, 14, 'tools/call', { name: 'delete_everything', arguments: {} }))).toMatchObject({
      code: -32602,
    });
  });

  it('keeps request ids and handles requests one at a time in order', async () => {
    const fixture = await makeFixture();
    const order: string[] = [];
    const fakeIndex = {
      search: async (_roots: KnowledgeRoot[], query: string) => {
        order.push(`search:${query}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`search-done:${query}`);
        return { hits: [] };
      },
      readSection: async () => [],
      cacheDir: fixture.userData,
    } as unknown as KnowledgeIndex;
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData, index: fakeIndex });

    const responses = await Promise.all([
      call(mcp, 'a', 'tools/call', { name: 'search_files', arguments: { query: 'first' } }),
      call(mcp, 'b', 'tools/call', { name: 'search_files', arguments: { query: 'second' } }),
      call(mcp, 3, 'ping'),
    ]);

    expect(responses.map((r) => r.id)).toEqual(['a', 'b', 3]);
    expect(order).toEqual(['search:first', 'search-done:first', 'search:second', 'search-done:second']);
  });
});

describe('knowledge MCP tools: schema and validation', () => {
  it('tools/list exposes search_files and read_section with strict schemas', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    const tools = resultOf(await call(mcp, 1, 'tools/list')).tools as Array<Record<string, any>>;
    expect(tools.map((t) => t.name)).toEqual(['search_files', 'read_section']);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(typeof tool.description).toBe('string');
    }

    const search = tools[0].inputSchema;
    expect(search.required).toEqual(['query']);
    expect(search.properties.query).toMatchObject({ type: 'string', minLength: 1, maxLength: 512 });
    expect(search.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 20 });

    const read = tools[1].inputSchema;
    expect(read.required).toEqual(['root_id', 'relative_path', 'locator']);
    expect(read.properties.locator.additionalProperties).toBe(false);
    expect(read.properties.locator.minProperties).toBe(1);
    expect(Object.keys(read.properties.locator.properties).sort()).toEqual(['line', 'page', 'sheet', 'slide']);
  });

  it('search_files rejects bad query and limit arguments with -32602', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    const badArgs: Array<Record<string, unknown>> = [
      {},
      { query: '' },
      { query: '   ' },
      { query: 42 },
      { query: 'x'.repeat(513) },
      { query: 'ok', limit: 0 },
      { query: 'ok', limit: 21 },
      { query: 'ok', limit: 2.5 },
      { query: 'ok', limit: '5' },
      { query: 'ok', limit: null },
      // There is no way to point search_files at another folder.
      { query: 'ok', root_id: 'root-a' },
      { query: 'ok', dir: fixture.otherRoot },
    ];
    for (const args of badArgs) {
      const response = await toolCall(mcp, 1, 'search_files', args);
      expect(errorOf(response)).toMatchObject({ code: -32602 });
      expect(errorOf(response).message.startsWith('Invalid params: ')).toBe(true);
    }

    // Boundaries are accepted.
    expect(resultOf(await toolCall(mcp, 2, 'search_files', { query: 'x'.repeat(512), limit: 20 }))).toHaveProperty(
      'content'
    );
    expect(resultOf(await toolCall(mcp, 3, 'search_files', { query: 'ok', limit: 1 }))).toHaveProperty('content');
  });

  it('read_section rejects bad arguments with -32602', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    const locator = { line: 1 };
    const badArgs: Array<Record<string, unknown>> = [
      {},
      { root_id: 'root-a', relative_path: 'notes/简介.md' },
      { root_id: 1, relative_path: 'notes/简介.md', locator },
      { root_id: '', relative_path: 'notes/简介.md', locator },
      { root_id: 'root-a', relative_path: '', locator },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: 'line 1' },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: {} },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { line: 0 } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { line: 1.5 } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { line: '1' } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { slide: -1 } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { sheet: '' } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { sheet: 3 } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { column: 1 } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { line: 1, extra: true } },
      { root_id: 'root-a', relative_path: 'notes/简介.md', locator, page_break: true },
    ];
    for (const args of badArgs) {
      const response = await toolCall(mcp, 1, 'read_section', args);
      expect(errorOf(response)).toMatchObject({ code: -32602 });
    }
  });
});

describe('knowledge MCP tools: search_files', () => {
  it('finds Chinese and English files with folder name, relative path, locator and snippet', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    const chinese = textOf(await toolCall(mcp, 1, 'search_files', { query: '鲸鱼量子' }));
    expect(chinese).toContain('notes/简介.md');
    expect(chinese).toContain('[专案资料]');
    expect(chinese).toContain('(line 1)');
    expect(chinese).toContain('鲸鱼量子');
    // Another configured root is searched too, with its own folder name.
    expect(chinese).toContain('[工作笔记]');
    expect(chinese).toContain('todo.md');
    // skipped files are only counted, never listed by name.
    expect(chinese).toMatch(/Skipped: \d+ file\(s\)/);
    expect(chinese).toMatch(/Skipped: 1 file\(s\)/);
    expect(chinese).not.toContain('empty.txt');

    const english = textOf(await toolCall(mcp, 2, 'search_files', { query: 'quasarNeedle' }));
    expect(english).toContain('[专案资料] docs/english.txt');
    expect(english).toMatch(/\(line \d+\)/);
    expect(english).toContain('quasarNeedle');

    const sheet = textOf(await toolCall(mcp, 3, 'search_files', { query: '预算' }));
    expect(sheet).toContain('[专案资料] book.xlsx (sheet 预算表)');
    expect(sheet).toContain('预算');

    const slide = textOf(await toolCall(mcp, 4, 'search_files', { query: '议程' }));
    expect(slide).toContain('[专案资料] slides.pptx (slide 2)');
    expect(slide).toContain('第二张 议程');

    const docx = textOf(await toolCall(mcp, 5, 'search_files', { query: '白皮书' }));
    expect(docx).toContain('[专案资料] report.docx (line 1)');
    expect(docx).toContain('白皮书');

    // No absolute paths leak into tool output.
    for (const text of [chinese, english, sheet, slide, docx]) {
      expect(text).not.toContain(fixture.base);
      expect(text).not.toContain(fixture.userData);
    }
  });

  it('respects limit and reports empty results', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    const limited = textOf(await toolCall(mcp, 1, 'search_files', { query: '鲸鱼量子', limit: 1 }));
    expect(limited).toContain('Found 1 match(es)');
    expect(limited.match(/^\d+\. \[/gm) ?? []).toHaveLength(1);

    const none = textOf(await toolCall(mcp, 2, 'search_files', { query: 'zzzz-no-such-word' }));
    expect(none).toContain('No matches found');
    expect(none).not.toContain('鲸鱼量子');
    expect(none).toMatch(/Skipped: 1 file\(s\)/);
  });

  it('passes only the startup roots to the index (injected index)', async () => {
    const fixture = await makeFixture();
    const searchCalls: Array<{ roots: KnowledgeRoot[]; query: string; limit: number }> = [];
    const readCalls: Array<{ root: string; file: string; locator: KnowledgeLocator }> = [];
    const fakeIndex = {
      search: async (roots: KnowledgeRoot[], query: string, limit: number) => {
        searchCalls.push({ roots, query, limit });
        return { hits: [] };
      },
      readSection: async (root: string, file: string, locator: KnowledgeLocator): Promise<KnowledgeSection[]> => {
        readCalls.push({ root, file, locator });
        return [{ locator: { line: 1 }, text: 'todo body' }];
      },
      cacheDir: fixture.userData,
    } as unknown as KnowledgeIndex;
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData, index: fakeIndex });

    const searched = textOf(await toolCall(mcp, 1, 'search_files', { query: 'hello' }));
    expect(searched).toContain('No matches found');
    expect(searchCalls).toEqual([
      {
        roots: [
          { pe_id: 'root-a', dir: fixture.root },
          { pe_id: 'root-b', dir: fixture.otherRoot },
        ],
        query: 'hello',
        limit: 10,
      },
    ]);

    const read = textOf(
      await toolCall(mcp, 2, 'read_section', {
        root_id: 'root-b',
        relative_path: 'todo.md',
        locator: { line: 1 },
      })
    );
    expect(read).toContain('[工作笔记] todo.md (line 1)');
    expect(read).toContain('todo body');
    expect(readCalls).toEqual([
      { root: fixture.otherRoot, file: join(fixture.otherRoot, 'todo.md'), locator: { line: 1 } },
    ]);
  });
});

describe('knowledge MCP tools: read_section', () => {
  it('reads a line window and Office sheet/slide sections with provenance', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    const md = resultOf(
      await toolCall(mcp, 1, 'read_section', {
        root_id: 'root-a',
        relative_path: 'notes/简介.md',
        locator: { line: 2 },
      })
    );
    expect(md.isError).toBeUndefined();
    const mdText = textOf(
      await toolCall(mcp, 2, 'read_section', {
        root_id: 'root-a',
        relative_path: 'notes/简介.md',
        locator: { line: 2 },
      })
    );
    expect(mdText).toContain('[专案资料] notes/简介.md (line 1)');
    expect(mdText).toContain('鲸鱼量子');
    expect(mdText).toContain('第三行 其他主题');

    // Backslashes in relative_path are accepted too.
    const backslash = textOf(
      await toolCall(mcp, 3, 'read_section', {
        root_id: 'root-a',
        relative_path: 'notes\\简介.md',
        locator: { line: 2 },
      })
    );
    expect(backslash).toContain('[专案资料] notes/简介.md');
    expect(backslash).toContain('鲸鱼量子');

    const sheet = textOf(
      await toolCall(mcp, 4, 'read_section', {
        root_id: 'root-a',
        relative_path: 'book.xlsx',
        locator: { sheet: '预算表' },
      })
    );
    expect(sheet).toContain('[专案资料] book.xlsx (sheet 预算表)');
    expect(sheet).toContain('预算,128,备注');

    const slide = textOf(
      await toolCall(mcp, 5, 'read_section', {
        root_id: 'root-a',
        relative_path: 'slides.pptx',
        locator: { slide: 2 },
      })
    );
    expect(slide).toContain('[专案资料] slides.pptx (slide 2)');
    expect(slide).toContain('第二张 议程');

    const docx = textOf(
      await toolCall(mcp, 6, 'read_section', {
        root_id: 'root-a',
        relative_path: 'report.docx',
        locator: { line: 1 },
      })
    );
    expect(docx).toContain('[专案资料] report.docx (line 1)');
    expect(docx).toContain('白皮书');
  });

  it('rejects escapes, unknown roots, symlinks, missing and unsupported files without leaking absolute paths', async () => {
    const fixture = await makeFixture();
    const outsideDir = join(fixture.base, 'outside');
    await writeAt(join(outsideDir, 'memo.txt'), 'outside note body\n');
    await writeAt(join(fixture.base, 'outside.txt'), 'flat outside body\n');
    await fsp.symlink(outsideDir, join(fixture.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeAt(join(fixture.root, '.hidden.md'), 'hidden body\n');
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });

    const cases: Array<{ args: Record<string, unknown>; expect: RegExp }> = [
      {
        args: { root_id: 'root-a', relative_path: '../outside.txt', locator: { line: 1 } },
        expect: /safe relative path/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'notes/../../outside.txt', locator: { line: 1 } },
        expect: /safe relative path/i,
      },
      {
        args: { root_id: 'root-a', relative_path: join(fixture.root, 'notes', '简介.md'), locator: { line: 1 } },
        expect: /safe relative path/i,
      },
      {
        args: { root_id: 'root-unknown', relative_path: 'notes/简介.md', locator: { line: 1 } },
        expect: /root_id/i,
      },
      {
        args: { root_id: 'root-b', relative_path: 'notes/简介.md', locator: { line: 1 } },
        expect: /file does not exist/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'notes/missing.md', locator: { line: 1 } },
        expect: /file does not exist/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'linked/memo.txt', locator: { line: 1 } },
        expect: /symbolic link/i,
      },
      {
        args: { root_id: 'root-a', relative_path: '.hidden.md', locator: { line: 1 } },
        expect: /not part of the knowledge folders|file/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'data.bin', locator: { line: 1 } },
        expect: /(type is not supported|invalid|not a readable knowledge file)/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { line: 999 } },
        expect: /line does not exist/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { sheet: 'NoSuchSheet' } },
        expect: /section does not exist/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'book.xlsx', locator: { sheet: '不存在' } },
        expect: /section does not exist/i,
      },
      {
        args: { root_id: 'root-a', relative_path: 'notes/简介.md', locator: { slide: 1 } },
        expect: /(section does not exist|not exist)/i,
      },
    ];

    for (const { args, expect: pattern } of cases) {
      const response = await toolCall(mcp, 1, 'read_section', args);
      const result = resultOf(response);
      expect(result.isError).toBe(true);
      const text = textOf(response);
      expect(text).toMatch(pattern);
      // No absolute path, base temp folder or secret file content leaks.
      expect(text).not.toContain(fixture.base);
      expect(text).not.toContain(fixture.root);
      expect(text).not.toContain(fixture.otherRoot);
      expect(text).not.toContain(fixture.userData);
      expect(text).not.toContain(outsideDir);
      expect(text).not.toContain('outside note body');
      expect(text).not.toContain('flat outside body');
      expect(text).not.toContain('hidden body');
      expect(text).not.toMatch(/\bat\s+\S+:\d+:\d+/); // no stack frames
    }
  });
});

describe('knowledge MCP stdio framing', () => {
  it('reads newline-delimited JSON-RPC (including CRLF and split chunks) and writes only JSON to stdout', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });
    const input = new PassThrough();
    const output = new PassThrough();
    const errors = new PassThrough();
    let out = '';
    let err = '';
    output.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    errors.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    const done = connectKnowledgeMcpStdio(mcp, input, output, errors);

    const lines = [
      JSON.stringify(request(1, 'initialize', { protocolVersion: '2025-03-26' })),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify(request(2, 'tools/list')),
      JSON.stringify(request(3, 'tools/call', { name: 'search_files', arguments: { query: 'quasarNeedle', limit: 5 } })),
      JSON.stringify(request(4, 'ping')),
    ];
    const raw = `${lines.join('\r\n')}\r\n`;
    input.write(raw.slice(0, 37));
    input.write(raw.slice(37, 91));
    input.write(raw.slice(91));
    input.end();
    await done;

    expect(err).toBe('');
    const outLines = out.split('\n').filter((line) => line.length > 0);
    expect(outLines).toHaveLength(4); // the notification produced no line
    // stdout carries JSON-RPC only: every line parses and looks like a response.
    for (const line of outLines) {
      expect(line.startsWith('{')).toBe(true);
      expect(line.endsWith('}')).toBe(true);
      expect(JSON.parse(line).jsonrpc).toBe('2.0');
    }
    const responses = outLines.map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(resultOf(responses[0]).protocolVersion).toBe('2025-03-26');
    expect((resultOf(responses[1]).tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'search_files',
      'read_section',
    ]);
    expect(textOf(responses[2])).toContain('docs/english.txt');
    expect(resultOf(responses[3])).toEqual({});
  });

  it('keeps UTF-8 characters split across chunks intact', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    const done = connectKnowledgeMcpStdio(mcp, input, output);

    const line = JSON.stringify(request(1, 'tools/call', { name: 'search_files', arguments: { query: '鲸鱼量子' } }));
    const bytes = Buffer.from(`${line}\n`, 'utf8');
    // Cut in the middle of the multi-byte query characters.
    const cut = bytes.indexOf(Buffer.from('鲸', 'utf8')) + 1;
    input.write(bytes.subarray(0, cut));
    input.write(bytes.subarray(cut));
    input.end();
    await done;

    const responses = out
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as JsonRpcResponse);
    expect(responses).toHaveLength(1);
    expect(textOf(responses[0])).toContain('notes/简介.md');
    expect(textOf(responses[0])).toContain('鲸鱼量子');
  });

  it('drops a line larger than 1 MiB with one error response, then keeps reading', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });
    const input = new PassThrough();
    const output = new PassThrough();
    const errors = new PassThrough();
    let out = '';
    let err = '';
    output.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    errors.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    const done = connectKnowledgeMcpStdio(mcp, input, output, errors);

    const oversized = 'x'.repeat(MAX_MCP_LINE_BYTES + 1);
    const ping = JSON.stringify(request(9, 'ping'));
    // Feed the oversized line in pieces without a newline first, so it can
    // never be buffered whole, then finish the line and send a valid request.
    input.write(oversized.slice(0, 400_000));
    input.write(oversized.slice(400_000));
    input.write('\n');
    input.write(`${ping}\n`);
    input.write(JSON.stringify(request(10, 'ping')));
    input.write('\n');
    input.end();
    await done;

    const outLines = out.split('\n').filter((l) => l.length > 0);
    expect(outLines).toHaveLength(3);
    const responses = outLines.map((l) => JSON.parse(l) as JsonRpcResponse);
    expect(responses[0]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Request line exceeds 1048576 bytes' },
    });
    expect(responses[1]).toMatchObject({ id: 9, result: {} });
    expect(responses[2]).toMatchObject({ id: 10, result: {} });
    expect(err).toContain('larger than 1048576 bytes');
    // Nothing from the dropped line was echoed to stdout.
    expect(out).not.toContain('xxxx');
  });

  it('accepts a line exactly at the 1 MiB limit', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    const done = connectKnowledgeMcpStdio(mcp, input, output);

    const ping = JSON.stringify(request(5, 'ping'));
    const padded = ping + ' '.repeat(MAX_MCP_LINE_BYTES - Buffer.byteLength(ping));
    expect(Buffer.byteLength(padded)).toBe(MAX_MCP_LINE_BYTES);
    input.write(`${padded}\n`);
    input.write(`${padded} \n`); // one byte over the limit
    input.end();
    await done;

    const outLines = out.split('\n').filter((l) => l.length > 0);
    expect(outLines).toHaveLength(2);
    const responses = outLines.map((l) => JSON.parse(l) as JsonRpcResponse);
    expect(responses[0]).toMatchObject({ id: 5, result: {} });
    expect(responses[1]).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it('answers bad JSON lines with -32700, ignores blank lines, and handles a last line without newline', async () => {
    const fixture = await makeFixture();
    const mcp = createKnowledgeMcp({ roots: fixture.roots, userDataPath: fixture.userData });
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    const done = connectKnowledgeMcpStdio(mcp, input, output);

    input.write('{oops\n');
    input.write('\n');
    input.write('   \r\n');
    input.write(JSON.stringify(request(1, 'ping'))); // no trailing newline before end
    input.end();
    await done;

    const responses = out
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as JsonRpcResponse);
    expect(responses).toHaveLength(2);
    expect(responses[0]).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    expect(responses[1]).toMatchObject({ id: 1, result: {} });
  });
});

describe('knowledge MCP stdio environment', () => {
  it('reads TELLURION_KNOWLEDGE_ROOTS and TELLURION_USERDATA and serves requests', async () => {
    const fixture = await makeFixture();
    const env = {
      TELLURION_USERDATA: fixture.userData,
      TELLURION_KNOWLEDGE_ROOTS: JSON.stringify(fixture.roots),
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const errors = new PassThrough();
    let out = '';
    let err = '';
    output.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    errors.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });

    const run = runKnowledgeMcpStdio({ env, input, output, error: errors });
    input.write(`${JSON.stringify(request(1, 'tools/call', { name: 'search_files', arguments: { query: '鲸鱼量子' } }))}\n`);
    input.write(`${JSON.stringify(request(2, 'tools/call', { name: 'read_section', arguments: { root_id: 'root-b', relative_path: 'todo.md', locator: { line: 1 } } }))}\n`);
    input.end();
    const code = await run;

    expect(code).toBe(0);
    expect(err).toBe('');
    const responses = out
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as JsonRpcResponse);
    expect(responses.map((r) => r.id)).toEqual([1, 2]);
    expect(textOf(responses[0])).toContain('[专案资料]');
    expect(textOf(responses[0])).toContain('todo.md');
    expect(textOf(responses[1])).toContain('[工作笔记] todo.md');
    expect(textOf(responses[1])).toContain('鲸鱼量子');
    expect(out).not.toContain(fixture.base);
  });

  it('parseMcpEnv accepts the documented shape and rejects malformed environments', async () => {
    const fixture = await makeFixture();
    const ok = parseMcpEnv({
      TELLURION_USERDATA: fixture.userData,
      TELLURION_KNOWLEDGE_ROOTS: JSON.stringify(fixture.roots),
    });
    expect(ok).toEqual({ roots: fixture.roots, userDataPath: fixture.userData });

    // An empty roots list is well-formed.
    expect(
      parseMcpEnv({ TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: '[]' })
    ).toEqual({ roots: [], userDataPath: fixture.userData });

    const bad: Array<{ env: Record<string, string | undefined>; message: RegExp }> = [
      { env: {}, message: /TELLURION_USERDATA is not set/ },
      { env: { TELLURION_USERDATA: '   ' }, message: /TELLURION_USERDATA is not set/ },
      { env: { TELLURION_USERDATA: 'relative/userdata' }, message: /TELLURION_USERDATA must be an absolute local path/ },
      { env: { TELLURION_USERDATA: fixture.userData }, message: /TELLURION_KNOWLEDGE_ROOTS is not set/ },
      { env: { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: 'not json' }, message: /TELLURION_KNOWLEDGE_ROOTS is not valid JSON/ },
      { env: { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: '{}' }, message: /TELLURION_KNOWLEDGE_ROOTS must be an array/ },
      { env: { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: '[42]' }, message: /TELLURION_KNOWLEDGE_ROOTS\[0\] must be an object/ },
      { env: { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: JSON.stringify([{ name: 'A', dir: fixture.root }]) }, message: /TELLURION_KNOWLEDGE_ROOTS\[0\]\.id must be a non-empty string/ },
      { env: { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: JSON.stringify([{ id: 'a', dir: fixture.root }]) }, message: /TELLURION_KNOWLEDGE_ROOTS\[0\]\.name must be a non-empty string/ },
      { env: { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: JSON.stringify([{ id: 'a', name: 'A', dir: 'relative/dir' }]) }, message: /TELLURION_KNOWLEDGE_ROOTS\[0\]\.dir must be an absolute local path/ },
      { env: { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: JSON.stringify([{ id: 'a', name: 'A', dir: fixture.root }, { id: 'a', name: 'B', dir: fixture.otherRoot }]) }, message: /TELLURION_KNOWLEDGE_ROOTS has duplicate ids/ },
    ];
    for (const { env, message } of bad) {
      expect(() => parseMcpEnv(env)).toThrow(message);
      try {
        parseMcpEnv(env);
      } catch (err) {
        expect((err as Error).message).not.toContain(fixture.base);
        expect((err as Error).message).not.toContain(tmpdir());
      }
    }
  });

  it('fails to start with exit code 1 and a stderr reason (stdout stays empty) on bad env', async () => {
    const fixture = await makeFixture();
    const envs = [
      {},
      { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: '{broken' },
      { TELLURION_USERDATA: fixture.userData, TELLURION_KNOWLEDGE_ROOTS: JSON.stringify([{ id: 'a', name: 'A', dir: 'rel' }]) },
    ];
    const expected = [
      /TELLURION_USERDATA is not set/,
      /TELLURION_KNOWLEDGE_ROOTS is not valid JSON/,
      /TELLURION_KNOWLEDGE_ROOTS\[0\]\.dir must be an absolute local path/,
    ];
    for (let i = 0; i < envs.length; i++) {
      const input = new PassThrough();
      const output = new PassThrough();
      const errors = new PassThrough();
      let out = '';
      let err = '';
      output.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      errors.on('data', (chunk: Buffer) => {
        err += chunk.toString('utf8');
      });
      // Even with a valid request waiting, bad config never reads it.
      input.write(`${JSON.stringify(request(1, 'ping'))}\n`);
      const code = await runKnowledgeMcpStdio({ env: envs[i], input, output, error: errors, index: undefined });
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toMatch(expected[i]);
      expect(err).toContain('tellurion-knowledge:');
      expect(err).not.toContain(fixture.base);
      expect(err).not.toContain(tmpdir());
    }
  });

  it('ends cleanly when stdin closes', async () => {
    const fixture = await makeFixture();
    const env = {
      TELLURION_USERDATA: fixture.userData,
      TELLURION_KNOWLEDGE_ROOTS: JSON.stringify(fixture.roots),
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const errors = new PassThrough();
    let out = '';
    let err = '';
    output.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    errors.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    const run = runKnowledgeMcpStdio({ env, input, output, error: errors });
    input.end();
    expect(await run).toBe(0);
    expect(out).toBe('');
    expect(err).toBe('');
  });
});
