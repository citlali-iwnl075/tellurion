import { join } from 'node:path';
import type {
  KnowledgeIndex,
  KnowledgeLocator,
  KnowledgeRoot,
  KnowledgeSearchResult,
  KnowledgeSection,
} from '../../shared/knowledge/types';
import { errnoCode } from '../fsRetry';
import { createKnowledgeIndex } from './index';
import { localPath } from './paths';

/**
 * Minimal MCP server core for the user's knowledge folders (stdio JSON-RPC
 * without the official SDK). `mcpStdio.ts` does the line framing; this file
 * only turns one JSON-RPC message into one response object.
 */

export const MCP_SERVER_NAME = 'tellurion-knowledge';
export const MCP_SERVER_VERSION = '0.1.0';

/** Protocol revisions we speak, newest first. */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_LATEST_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0];

export const MAX_SEARCH_QUERY_LENGTH = 512;
export const MAX_SEARCH_LIMIT = 20;
export const DEFAULT_SEARCH_LIMIT = 10;

/** One row of TELLURION_KNOWLEDGE_ROOTS: `{ id, name, dir }`. */
export type McpRoot = { id: string; name: string; dir: string };

export interface KnowledgeMcpOptions {
  roots: readonly McpRoot[];
  userDataPath: string;
  /** Injectable for tests; defaults to createKnowledgeIndex({ userDataPath }). */
  index?: KnowledgeIndex;
}

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };

export interface KnowledgeMcp {
  /**
   * Handle one JSON-RPC message (raw JSON text or an already parsed value).
   * Returns the response object, or undefined when nothing must be sent
   * (notifications and messages without an `id`). Never throws.
   */
  handle(message: unknown): Promise<JsonRpcResponse | undefined>;
}

type ToolTextContent = { type: 'text'; text: string };
type ToolCallResult = { content: ToolTextContent[]; isError?: true };

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function textResult(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Validate a roots array (`{ id, name, dir }`); shared with mcpStdio env parsing. */
export function validateMcpRoots(value: unknown, label = 'roots'): McpRoot[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of { id, name, dir }`);
  const roots: McpRoot[] = [];
  const seen = new Set<string>();
  value.forEach((item, i) => {
    if (!isPlainObject(item)) throw new TypeError(`${label}[${i}] must be an object`);
    const { id, name, dir } = item;
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new TypeError(`${label}[${i}].id must be a non-empty string`);
    }
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new TypeError(`${label}[${i}].name must be a non-empty string`);
    }
    if (typeof dir !== 'string' || dir.trim().length === 0 || !localPath(dir)) {
      throw new TypeError(`${label}[${i}].dir must be an absolute local path`);
    }
    if (seen.has(id)) throw new TypeError(`${label} has duplicate ids`);
    seen.add(id);
    roots.push({ id, name, dir });
  });
  return roots;
}

/** Human-readable locator: `line 12`, `sheet 预算`, `slide 2`, `page 3`. */
export function formatKnowledgeLocator(locator: KnowledgeLocator | undefined): string {
  if (!locator) return '';
  const parts: string[] = [];
  if (typeof locator.line === 'number') parts.push(`line ${locator.line}`);
  if (typeof locator.sheet === 'string') parts.push(`sheet ${locator.sheet}`);
  if (typeof locator.slide === 'number') parts.push(`slide ${locator.slide}`);
  if (typeof locator.page === 'number') parts.push(`page ${locator.page}`);
  return parts.join(', ');
}

function toolDefinitions(): Array<Record<string, unknown>> {
  return [
    {
      name: 'search_files',
      description:
        "Search the user's knowledge folders for a word or phrase. Returns matching files with the folder name, " +
        'relative path, location (line, worksheet or slide) and a short snippet. Use read_section to read more.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_SEARCH_QUERY_LENGTH,
            description: 'Text to look for.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_SEARCH_LIMIT,
            description: 'Maximum number of hits to return (default 10).',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    {
      name: 'read_section',
      description:
        "Read a section of a file from the user's knowledge folders: the lines around a line locator, or a " +
        'worksheet/slide around a sheet/slide locator. Pass root_id, relative_path and locator from a search_files result.',
      inputSchema: {
        type: 'object',
        properties: {
          root_id: { type: 'string', minLength: 1, description: 'Knowledge folder id from a search_files result.' },
          relative_path: { type: 'string', minLength: 1, description: 'Relative path from a search_files result.' },
          locator: {
            type: 'object',
            properties: {
              sheet: { type: 'string', minLength: 1 },
              slide: { type: 'integer', minimum: 1 },
              page: { type: 'integer', minimum: 1 },
              line: { type: 'integer', minimum: 1 },
            },
            additionalProperties: false,
            minProperties: 1,
          },
        },
        required: ['root_id', 'relative_path', 'locator'],
        additionalProperties: false,
      },
    },
  ];
}

/**
 * Tool failures are shown to the model, so only static, plain-language
 * messages are allowed through — never a raw fs error (those embed absolute
 * paths) and never a stack trace.
 */
const SAFE_TOOL_MESSAGES: Readonly<Record<string, string>> = {
  'Invalid file': 'That path is not a readable knowledge file.',
  'Invalid project path': 'That path is not valid.',
  'Excluded file': 'That file is not part of the knowledge folders.',
  'File outside project': 'That path is outside the knowledge folder.',
  'Symbolic link not allowed': 'Symbolic links are not allowed.',
  'Local project required': 'That knowledge folder is not a local folder.',
  'Select a project folder': 'That knowledge folder is not available.',
  'Unknown line': 'That line does not exist in this file.',
  'Unknown section': 'That section does not exist in this file.',
  'Unsupported file': 'That file type is not supported.',
  'Binary file': 'That file is not plain text.',
  'Document too large': 'That file is too large to read.',
  'Invalid Office zip': 'That Office file could not be read.',
  'Missing Office part': 'That Office file could not be read.',
  'Invalid Office XML': 'That Office file could not be read.',
  'Encrypted Office document': 'That file is encrypted and cannot be read.',
  'Unsupported Office compression': 'That Office file could not be read.',
  'Missing sheet': 'That worksheet does not exist in this file.',
  'Missing slide': 'That slide does not exist in this file.',
  'Encrypted PDF': 'That PDF is encrypted and cannot be read.',
  'Invalid PDF': 'That PDF file could not be read.',
  'PDF has no text': 'That PDF has no selectable text (it may be a scanned image).',
  'PDF support unavailable': 'PDF reading is not available on this computer.',
};

function describeToolError(err: unknown, kind: 'search' | 'read'): string {
  const code = errnoCode(err);
  if (code === 'ENOENT') {
    return kind === 'search' ? 'A knowledge folder or file could not be found.' : 'That file does not exist.';
  }
  if (code === 'EACCES' || code === 'EPERM') return 'That knowledge folder or file cannot be read.';
  if (code === 'EISDIR' || code === 'ENOTDIR') return 'That path is not a readable file.';
  if (err instanceof Error) {
    const known = SAFE_TOOL_MESSAGES[err.message];
    if (known !== undefined) return known;
  }
  return kind === 'search' ? 'The knowledge folders could not be searched.' : 'That section could not be read.';
}

function formatSearchResult(
  result: KnowledgeSearchResult,
  query: string,
  rootNames: ReadonlyMap<string, string>
): string {
  const hits = result.hits ?? [];
  const skipped = result.skipped?.length ?? 0;
  const shownQuery = query.replace(/\s+/g, ' ').trim();
  const lines: string[] = [];
  if (hits.length === 0) {
    lines.push(`No matches found for "${shownQuery}".`);
  } else {
    lines.push(`Found ${hits.length} match(es) for "${shownQuery}":`);
    hits.forEach((hit, i) => {
      const rootName = rootNames.get(hit.pe_id) ?? hit.pe_id;
      const locator = formatKnowledgeLocator(hit.locator);
      const where = locator ? ` (${locator})` : '';
      const snippet = hit.snippet.replace(/\s+/g, ' ').trim();
      lines.push('');
      lines.push(`${i + 1}. [${rootName}] ${hit.relative_path}${where}`);
      lines.push(`   ${snippet}`);
    });
  }
  if (skipped > 0) {
    lines.push('');
    lines.push(`Skipped: ${skipped} file(s) could not be searched.`);
  }
  return lines.join('\n');
}

function formatSections(rootName: string, relativePath: string, sections: readonly KnowledgeSection[]): string {
  if (sections.length === 0) return `[${rootName}] ${relativePath}\n(no text)`;
  return sections
    .map((section) => {
      const locator = formatKnowledgeLocator(section.locator);
      const header = `[${rootName}] ${relativePath}${locator ? ` (${locator})` : ''}`;
      return `${header}\n${section.text}`;
    })
    .join('\n\n---\n\n');
}

function splitRelativePath(relativePath: string): string[] | null {
  if (relativePath.includes('\0') || relativePath.includes(':') || localPath(relativePath)) return null;
  const parts = relativePath.split(/[\\/]+/).filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  if (parts.some((part) => part === '..' || part === '.')) return null;
  return parts;
}

interface SearchArguments {
  query: string;
  limit: number;
}

function parseSearchArguments(args: Record<string, unknown>): SearchArguments | string {
  for (const key of Object.keys(args)) {
    if (key !== 'query' && key !== 'limit') return `unexpected argument "${key.slice(0, 40)}"`;
  }
  if (typeof args.query !== 'string') return 'query must be a string';
  if (args.query.trim().length === 0) return 'query must not be empty';
  if (args.query.length > MAX_SEARCH_QUERY_LENGTH) {
    return `query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters`;
  }
  let limit = DEFAULT_SEARCH_LIMIT;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== 'number' ||
      !Number.isInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > MAX_SEARCH_LIMIT
    ) {
      return `limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`;
    }
    limit = args.limit;
  }
  return { query: args.query, limit };
}

interface ReadArguments {
  rootId: string;
  relativePath: string;
  locator: KnowledgeLocator;
}

function parseReadArguments(args: Record<string, unknown>): ReadArguments | string {
  for (const key of Object.keys(args)) {
    if (key !== 'root_id' && key !== 'relative_path' && key !== 'locator') {
      return `unexpected argument "${key.slice(0, 40)}"`;
    }
  }
  if (typeof args.root_id !== 'string' || args.root_id.trim().length === 0) {
    return 'root_id must be a non-empty string';
  }
  if (typeof args.relative_path !== 'string' || args.relative_path.trim().length === 0) {
    return 'relative_path must be a non-empty string';
  }
  if (!isPlainObject(args.locator)) return 'locator must be an object';
  const raw = args.locator;
  const locator: KnowledgeLocator = {};
  for (const key of Object.keys(raw)) {
    if (key !== 'sheet' && key !== 'slide' && key !== 'page' && key !== 'line') {
      return `locator has an unexpected field "${key.slice(0, 40)}"`;
    }
  }
  if ('sheet' in raw) {
    if (typeof raw.sheet !== 'string' || raw.sheet.trim().length === 0) {
      return 'locator.sheet must be a non-empty string';
    }
    locator.sheet = raw.sheet;
  }
  for (const key of ['slide', 'page', 'line'] as const) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      return `locator.${key} must be a positive integer`;
    }
    locator[key] = value;
  }
  if (Object.keys(locator).length === 0) return 'locator must name a line, sheet, slide or page';
  return { rootId: args.root_id, relativePath: args.relative_path, locator };
}

export function createKnowledgeMcp(options: KnowledgeMcpOptions): KnowledgeMcp {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  const roots = validateMcpRoots(options.roots);
  if (typeof options.userDataPath !== 'string' || options.userDataPath.trim().length === 0) {
    throw new TypeError('userDataPath must be a non-empty string');
  }
  const index = options.index ?? createKnowledgeIndex({ userDataPath: options.userDataPath });
  const rootById = new Map(roots.map((root) => [root.id, root]));
  const rootNames = new Map(roots.map((root) => [root.id, root.name]));
  // The tools can only ever see the roots given at startup.
  const searchRoots: KnowledgeRoot[] = roots.map((root) => ({ pe_id: root.id, dir: root.dir }));

  function initializeResult(params: unknown): Record<string, unknown> {
    const requested =
      isPlainObject(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion =
      requested !== undefined && MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    };
  }

  async function runSearch(args: SearchArguments): Promise<ToolCallResult> {
    try {
      const result = await index.search(searchRoots, args.query, args.limit);
      return textResult(formatSearchResult(result, args.query, rootNames));
    } catch (err) {
      return errorResult(describeToolError(err, 'search'));
    }
  }

  async function runRead(args: ReadArguments): Promise<ToolCallResult> {
    const root = rootById.get(args.rootId);
    if (!root) return errorResult('No knowledge folder with that root_id.');
    const parts = splitRelativePath(args.relativePath);
    if (!parts) return errorResult('That path is not a safe relative path inside the knowledge folder.');
    const file = join(root.dir, ...parts);
    try {
      const sections = await index.readSection(root.dir, file, args.locator);
      return textResult(formatSections(root.name, parts.join('/'), sections));
    } catch (err) {
      return errorResult(describeToolError(err, 'read'));
    }
  }

  async function callTool(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainObject(params)) return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: expected an object');
    const name = params.name;
    if (typeof name !== 'string' || name.length === 0) {
      return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: tool name must be a string');
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: arguments must be an object');
    }
    const args: Record<string, unknown> = (params.arguments as Record<string, unknown> | undefined) ?? {};

    if (name === 'search_files') {
      const parsed = parseSearchArguments(args);
      if (typeof parsed === 'string') return fail(id, JSON_RPC_INVALID_PARAMS, `Invalid params: ${parsed}`);
      return ok(id, await runSearch(parsed));
    }
    if (name === 'read_section') {
      const parsed = parseReadArguments(args);
      if (typeof parsed === 'string') return fail(id, JSON_RPC_INVALID_PARAMS, `Invalid params: ${parsed}`);
      return ok(id, await runRead(parsed));
    }
    return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: unknown tool');
  }

  async function dispatch(input: unknown): Promise<JsonRpcResponse | undefined> {
    let message: unknown;
    if (typeof input === 'string') {
      try {
        message = JSON.parse(input);
      } catch {
        return fail(null, JSON_RPC_PARSE_ERROR, 'Parse error');
      }
    } else {
      message = input;
    }
    if (!isPlainObject(message)) return fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    let id: JsonRpcId = null;
    if (hasId) {
      const rawId = message.id;
      if (!(typeof rawId === 'string' || typeof rawId === 'number' || rawId === null)) {
        return fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
      }
      id = rawId;
    }
    if (message.jsonrpc !== '2.0') return fail(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
    const method = message.method;
    if (typeof method !== 'string' || method.length === 0) {
      return fail(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
    }

    // A structurally valid JSON-RPC notification (no `id` member) never gets a
    // response; malformed messages above are still answered with -32600 (id null).
    if (!hasId) return undefined;

    try {
      switch (method) {
        case 'initialize':
          return ok(id, initializeResult(message.params));
        case 'notifications/initialized':
          return ok(id, {});
        case 'ping':
          return ok(id, {});
        case 'tools/list':
          return ok(id, { tools: toolDefinitions() });
        case 'tools/call':
          return await callTool(id, message.params);
        default:
          return fail(id, JSON_RPC_METHOD_NOT_FOUND, 'Method not found');
      }
    } catch {
      return fail(id, JSON_RPC_INTERNAL_ERROR, 'Internal error');
    }
  }

  // Requests are handled one at a time, in arrival order.
  let chain: Promise<unknown> = Promise.resolve();
  return {
    handle(message: unknown): Promise<JsonRpcResponse | undefined> {
      const run = chain.then(() => dispatch(message));
      chain = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}
