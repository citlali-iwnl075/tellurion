import type { ControlToolCall, ControlToolResult } from '../../../../protocol/index';
import { controlTools, parseControl } from '../../../../protocol/control.mjs';
import { DESKTOP_SERVER_INSTRUCTIONS, desktopToolDescription } from '../../shared/control/desktopControlRules';
import {
  clampLimit,
  createCallGate,
  MAX_INPUT_BYTES,
  MAX_TOOL_CALLS,
  upstreamIdKey,
  type ControlErrorCode,
  type ToolInvoke,
} from './apiTools';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

/** Tool list shown to MCP clients: desktop_look / desktop_open carry DESKTOP_ONLY_WHEN_ASKED. */
const listedTools = controlTools.map((tool) => ({
  ...tool,
  description: desktopToolDescription(tool.name, tool.description),
}));

export type McpInput = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  pause?(): unknown;
};

export type McpOutput = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  write(chunk: string): unknown;
  end(): unknown;
};

export interface McpAdapterOptions {
  input: McpInput;
  output: McpOutput;
  invoke: ToolInvoke;
  permitted?: boolean;
  maxCalls?: number;
  maxLineBytes?: number;
}

export interface McpAdapter {
  readonly stopped: boolean;
  stop(): void;
}

type JsonRpcId = string | number;

interface ActiveEntry {
  controller: AbortController;
  cancelled: boolean;
  pending: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isRequestId = (value: unknown): value is JsonRpcId =>
  (typeof value === 'number' && Number.isSafeInteger(value)) ||
  (typeof value === 'string' && value.length > 0);

const failure = (code: ControlErrorCode): ControlToolResult => ({ ok: false, code });

const errorResponse = (
  id: JsonRpcId | null,
  code: number,
  message: string
): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});

export const createMcpAdapter = (options: McpAdapterOptions): McpAdapter => {
  const input = options.input;
  const output = options.output;
  const permitted = options.permitted === true;
  const maxCalls = clampLimit(options.maxCalls, MAX_TOOL_CALLS);
  const maxLineBytes = clampLimit(options.maxLineBytes, MAX_INPUT_BYTES);
  const gate = createCallGate({ invoke: options.invoke });

  let stopped = false;
  let outputEnded = false;
  let phase: 'new' | 'awaiting' | 'ready' = 'new';
  let buffer: Buffer = Buffer.alloc(0);
  let calls = 0;
  const active = new Map<string, ActiveEntry>();

  function endOutput(): void {
    if (outputEnded) return;
    outputEnded = true;
    try {
      output.end();
    } catch {
      // ignore stream teardown errors
    }
  }

  function halt(): void {
    if (stopped) return;
    stopped = true;
    try {
      input.pause?.();
    } catch {
      // ignore pause failures
    }
    try {
      gate.stop('CANCELLED');
    } catch {
      // ignore gate teardown failures
    }
    endOutput();
  }

  const writeMessage = (message: unknown): void => {
    if (stopped) return;
    try {
      output.write(`${JSON.stringify(message)}\n`);
    } catch {
      halt();
    }
  };

  const sendToolResult = (id: JsonRpcId, result: ControlToolResult): void => {
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        isError: !result.ok,
      },
    });
  };

  const handleToolCall = (requestId: JsonRpcId, params: unknown): void => {
    if (calls >= maxCalls) {
      sendToolResult(requestId, failure('INVALID'));
      halt();
      return;
    }
    calls += 1;
    let call: ControlToolCall | null = null;
    if (isRecord(params) && typeof params.name === 'string') {
      try {
        call = parseControl(params.name, params.arguments) as ControlToolCall | null;
      } catch {
        call = null;
      }
    }
    if (!call) {
      sendToolResult(requestId, failure('INVALID'));
      return;
    }
    if (!permitted) {
      sendToolResult(requestId, failure('DENIED'));
      return;
    }
    const key = upstreamIdKey(requestId);
    if (key === null) {
      sendToolResult(requestId, failure('INVALID'));
      return;
    }
    let entry = active.get(key);
    if (!entry) {
      entry = { controller: new AbortController(), cancelled: false, pending: 0 };
      active.set(key, entry);
    }
    const activeEntry = entry;
    activeEntry.pending += 1;
    void gate.call(requestId, call, activeEntry.controller.signal).then((result) => {
      activeEntry.pending -= 1;
      if (!stopped && !activeEntry.cancelled) sendToolResult(requestId, result);
      if (active.get(key) === activeEntry && (activeEntry.cancelled || activeEntry.pending <= 0)) {
        active.delete(key);
      }
    });
  };

  const handleRequest = (id: JsonRpcId, method: string, params: unknown): void => {
    if (method === 'initialize') {
      if (phase !== 'new') {
        writeMessage(errorResponse(id, -32600, 'Invalid Request'));
        return;
      }
      const version = isRecord(params) ? params.protocolVersion : undefined;
      if (
        typeof version !== 'string' ||
        !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version)
      ) {
        writeMessage(errorResponse(id, -32602, 'Invalid params'));
        return;
      }
      phase = 'awaiting';
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: version,
          capabilities: permitted ? { tools: {} } : {},
          ...(permitted ? { instructions: DESKTOP_SERVER_INSTRUCTIONS } : {}),
          serverInfo: { name: 'tellurion-desktop-control', version: '1.0.0' },
        },
      });
      return;
    }
    if (phase !== 'ready') {
      writeMessage(errorResponse(id, -32002, 'Server not initialized'));
      return;
    }
    if (method === 'tools/list') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: { tools: permitted && !gate.stopped ? listedTools : [] },
      });
      return;
    }
    if (method === 'tools/call') {
      handleToolCall(id, params);
      return;
    }
    writeMessage(errorResponse(id, -32601, 'Method not found'));
  };

  const handleNotification = (method: string, params: unknown): void => {
    if (method === 'notifications/initialized') {
      if (phase === 'awaiting') phase = 'ready';
      return;
    }
    if (method === 'notifications/cancelled') {
      if (!isRecord(params)) return;
      const key = upstreamIdKey(params.requestId);
      if (key === null) return;
      const entry = active.get(key);
      if (!entry) return;
      entry.cancelled = true;
      active.delete(key);
      try {
        entry.controller.abort();
      } catch {
        // ignore abort failures
      }
    }
  };

  const handleParsed = (parsed: unknown): void => {
    if (Array.isArray(parsed) || !isRecord(parsed)) {
      writeMessage(errorResponse(null, -32600, 'Invalid Request'));
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id');
    if (!hasId) {
      if (parsed.jsonrpc === '2.0' && typeof parsed.method === 'string') {
        handleNotification(parsed.method, parsed.params);
      } else {
        writeMessage(errorResponse(null, -32600, 'Invalid Request'));
      }
      return;
    }
    const rawId = parsed.id;
    if (!isRequestId(rawId)) {
      writeMessage(errorResponse(null, -32600, 'Invalid Request'));
      return;
    }
    if (parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
      writeMessage(errorResponse(rawId, -32600, 'Invalid Request'));
      return;
    }
    handleRequest(rawId, parsed.method, parsed.params);
  };

  const processLine = (line: Buffer): void => {
    if (stopped || line.length === 0) return;
    const text = line.toString('utf8');
    if (text.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      writeMessage(errorResponse(null, -32700, 'Parse error'));
      return;
    }
    handleParsed(parsed);
  };

  const onData = (chunk: string | Uint8Array): void => {
    if (stopped) return;
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    buffer = buffer.length === 0 ? data : Buffer.concat([buffer, data]);
    while (!stopped) {
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        const crlfBoundary = buffer.length === maxLineBytes + 1 && buffer[buffer.length - 1] === 0x0d;
        if (buffer.length > maxLineBytes && !crlfBoundary) {
          writeMessage(errorResponse(null, -32600, 'Invalid Request'));
          halt();
        }
        return;
      }
      let line = buffer.subarray(0, newline);
      buffer = buffer.subarray(newline + 1);
      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      if (line.length > maxLineBytes) {
        writeMessage(errorResponse(null, -32600, 'Invalid Request'));
        halt();
        return;
      }
      processLine(line);
    }
  };

  input.on('data', (chunk: unknown) => {
    if (stopped) return;
    if (typeof chunk === 'string') {
      onData(chunk);
      return;
    }
    if (ArrayBuffer.isView(chunk)) {
      const view = chunk as ArrayBufferView;
      onData(Buffer.from(view.buffer, view.byteOffset, view.byteLength));
      return;
    }
    if (chunk instanceof ArrayBuffer) {
      onData(new Uint8Array(chunk));
      return;
    }
    if (chunk !== undefined && chunk !== null) {
      onData(String(chunk));
    }
  });
  input.on('end', () => halt());
  input.on('close', () => halt());
  input.on('error', () => halt());
  output.on('error', () => halt());
  output.on('close', () => halt());

  return {
    get stopped() {
      return stopped;
    },
    stop: () => halt(),
  };
};
