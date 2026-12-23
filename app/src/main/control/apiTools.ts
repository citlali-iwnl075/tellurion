import type { ControlToolCall, ControlToolResult } from '../../../../protocol/index';
import { controlTools, parseControl, parseUiaControl, uiaControlTools, type UiaToolCall } from '../../../../protocol/control.mjs';
import { desktopToolDescription } from '../../shared/control/desktopControlRules';

export type ControlErrorCode =
  | 'INVALID'
  | 'UNAVAILABLE'
  | 'DENIED'
  | 'STALE'
  | 'BUSY'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'UNKNOWN_RESULT';

export const MAX_TOOL_CALLS = 32;
export const MAX_INPUT_BYTES = 64 * 1024;

type DesktopCall = ControlToolCall | UiaToolCall;

export type ToolInvoke<T extends DesktopCall = ControlToolCall> = (
  id: string,
  call: T,
  signal: AbortSignal
) => Promise<ControlToolResult>;

const failure = (code: ControlErrorCode): ControlToolResult => ({ ok: false, code });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const clampLimit = (value: unknown, hardMax: number): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return hardMax;
  return Math.min(value, hardMax);
};

export const upstreamIdKey = (id: unknown): string | null => {
  if (typeof id === 'number') return Number.isSafeInteger(id) ? `n:${id}` : null;
  if (typeof id === 'string') return id.length > 0 ? `s:${id}` : null;
  return null;
};

const ERROR_CODES: ReadonlySet<string> = new Set([
  'INVALID',
  'UNAVAILABLE',
  'DENIED',
  'STALE',
  'BUSY',
  'CANCELLED',
  'TIMEOUT',
  'UNKNOWN_RESULT',
]);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export const cleanResult = (value: unknown): ControlToolResult => {
  const unknown: ControlToolResult = { ok: false, code: 'UNKNOWN_RESULT' };
  if (!isRecord(value)) return unknown;
  if (value.ok === false) {
    const code = value.code;
    if (typeof code === 'string' && ERROR_CODES.has(code)) {
      return { ok: false, code: code as ControlErrorCode };
    }
    return unknown;
  }
  if (value.ok !== true) return unknown;
  if (value.kind === 'done') return { ok: true, kind: 'done' };
  if (value.kind === 'windows') {
    if (!Array.isArray(value.windows)) return unknown;
    const windows: { windowId: string; title: string }[] = [];
    for (const item of value.windows) {
      if (!isRecord(item) || typeof item.windowId !== 'string' || typeof item.title !== 'string') {
        return unknown;
      }
      windows.push({ windowId: item.windowId, title: item.title });
    }
    return { ok: true, kind: 'windows', windows };
  }
  if (value.kind === 'view') {
    if (
      typeof value.viewId !== 'string' ||
      !isFiniteNumber(value.width) ||
      !isFiniteNumber(value.height) ||
      typeof value.controls !== 'string'
    ) {
      return unknown;
    }
    return {
      ok: true,
      kind: 'view',
      viewId: value.viewId,
      width: value.width,
      height: value.height,
      controls: value.controls,
    };
  }
  return unknown;
};

interface GateEntryOf<T> {
  key: string;
  callKey: string;
  invokeId: string;
  toolCall: T;
  controller: AbortController;
  result: Promise<ControlToolResult>;
  resolve: (value: ControlToolResult) => void;
  settled: boolean;
  started: boolean;
}

export interface CallGateOptions<T extends DesktopCall = ControlToolCall> {
  invoke: ToolInvoke<T>;
}

export interface CallGate<T extends DesktopCall = ControlToolCall> {
  readonly stopped: boolean;
  readonly stopCode: ControlErrorCode | null;
  call(id: string | number, call: T, signal?: AbortSignal): Promise<ControlToolResult>;
  stop(code?: ControlErrorCode): void;
}

export const createCallGate = <T extends DesktopCall = ControlToolCall>(options: CallGateOptions<T>): CallGate<T> => {
  type GateEntry = GateEntryOf<T>;
  const invoke = options.invoke;
  const seen = new Map<string, GateEntry>();
  const queue: GateEntry[] = [];
  let current: GateEntry | null = null;
  let stoppedCode: ControlErrorCode | null = null;

  const settle = (entry: GateEntry, value: ControlToolResult): void => {
    if (entry.settled) return;
    entry.settled = true;
    entry.resolve(value);
  };

  const removeFromQueue = (entry: GateEntry): void => {
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
  };

  const abortEntry = (entry: GateEntry): void => {
    if (!entry.controller.signal.aborted) entry.controller.abort();
  };

  const haltWith = (code: ControlErrorCode): void => {
    if (stoppedCode === null) stoppedCode = code;
    const pending = queue.splice(0);
    for (const item of pending) settle(item, failure(stoppedCode));
  };

  function start(entry: GateEntry): void {
    Promise.resolve()
      .then(() => {
        if (stoppedCode !== null || entry.settled || entry.controller.signal.aborted) {
          settle(entry, failure(stoppedCode ?? 'CANCELLED'));
          return null;
        }
        let pending: Promise<ControlToolResult>;
        try {
          pending = Promise.resolve(invoke(entry.invokeId, entry.toolCall, entry.controller.signal));
        } catch {
          return { ok: false as const, value: failure('UNKNOWN_RESULT') };
        }
        return pending.then(
          (raw) => ({ ok: true as const, value: cleanResult(raw) }),
          () => ({ ok: false as const, value: failure('UNKNOWN_RESULT') })
        );
      })
      .then((outcome) => {
        if (outcome === null) {
          if (current === entry) current = null;
          pump();
          return;
        }
        const value = outcome.value;
        if (!entry.settled) settle(entry, value);
        if (current === entry) current = null;
        if (value.ok === false && value.code === 'UNKNOWN_RESULT') {
          haltWith('UNKNOWN_RESULT');
          return;
        }
        pump();
      });
  }

  function pump(): void {
    while (current === null && stoppedCode === null && queue.length > 0) {
      const next = queue.shift() as GateEntry;
      if (next.settled) continue;
      current = next;
      next.started = true;
      start(next);
      return;
    }
  }

  const cancelEntry = (entry: GateEntry): void => {
    if (entry.settled) return;
    settle(entry, failure(stoppedCode ?? 'CANCELLED'));
    if (!entry.started) {
      removeFromQueue(entry);
    } else {
      abortEntry(entry);
    }
  };

  const waitFor = (entry: GateEntry, signal?: AbortSignal): Promise<ControlToolResult> => {
    if (!signal) return entry.result;
    if (signal.aborted) {
      cancelEntry(entry);
      return entry.result;
    }
    const onAbort = (): void => cancelEntry(entry);
    signal.addEventListener('abort', onAbort, { once: true });
    return entry.result.then((value) => {
      signal.removeEventListener('abort', onAbort);
      return value;
    });
  };

  const call = (
    id: string | number,
    toolCall: T,
    signal?: AbortSignal
  ): Promise<ControlToolResult> => {
    const key = upstreamIdKey(id);
    if (key === null) return Promise.resolve(failure('INVALID'));
    const invokeId = typeof id === 'string' ? id : String(id);
    const callKey = `${toolCall.name}\n${JSON.stringify(toolCall.arguments)}`;
    const prior = seen.get(key);
    if (prior) {
      if (prior.callKey !== callKey) return Promise.resolve(failure('INVALID'));
      return waitFor(prior, signal);
    }
    if (stoppedCode !== null) return Promise.resolve(failure(stoppedCode));
    if (signal?.aborted) return Promise.resolve(failure('CANCELLED'));
    let resolveEntry!: (value: ControlToolResult) => void;
    const result = new Promise<ControlToolResult>((resolve) => {
      resolveEntry = resolve;
    });
    const entry: GateEntry = {
      key,
      callKey,
      invokeId,
      toolCall,
      controller: new AbortController(),
      result,
      resolve: resolveEntry,
      settled: false,
      started: false,
    };
    seen.set(key, entry);
    queue.push(entry);
    pump();
    return waitFor(entry, signal);
  };

  const stop = (code: ControlErrorCode = 'CANCELLED'): void => {
    if (stoppedCode === null) stoppedCode = code;
    const pending = queue.splice(0);
    for (const item of pending) settle(item, failure(stoppedCode));
    if (current !== null) {
      settle(current, failure(stoppedCode));
      abortEntry(current);
    }
  };

  return {
    get stopped() {
      return stoppedCode !== null;
    },
    get stopCode() {
      return stoppedCode;
    },
    call,
    stop,
  };
};

export interface ApiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: unknown;
  };
}

export const toApiTools = (permitted?: boolean, catalog = controlTools): ApiToolDefinition[] => {
  if (permitted !== true) return [];
  return catalog.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: desktopToolDescription(tool.name, tool.description),
      parameters: tool.inputSchema,
    },
  }));
};

export interface ApiToolMessage {
  role: 'tool';
  tool_call_id: string;
  content: string;
}

export interface ApiToolsOptions<T extends DesktopCall = ControlToolCall> {
  invoke: ToolInvoke<T>;
  permitted?: boolean;
  maxCalls?: number;
}

export interface ApiTools {
  readonly stopped: boolean;
  tools(): ApiToolDefinition[];
  run(toolCalls: readonly unknown[], signal?: AbortSignal): Promise<ApiToolMessage[]>;
  stop(): void;
}

export const createApiTools = (options: ApiToolsOptions) => createFrom(options, controlTools, parseControl);
export const createUiaTools = (options: ApiToolsOptions<UiaToolCall>) => createFrom(options, uiaControlTools, parseUiaControl);

// Both profiles use precisely the same throttling, serialization, deduplication
// and cancellation rules. Only the advertised schema and its parser differ.
function createFrom<T extends DesktopCall>(
  options: ApiToolsOptions<T>, catalog: typeof controlTools, parse: (name: unknown, args: unknown) => T
): ApiTools {
  const permitted = options.permitted === true;
  const maxCalls = clampLimit(options.maxCalls, MAX_TOOL_CALLS);
  const gate = createCallGate({ invoke: options.invoke });
  let stopCode: ControlErrorCode | null = null;
  let calls = 0;

  const haltedCode = (): ControlErrorCode | null => stopCode ?? gate.stopCode;
  const isStopped = (): boolean => stopCode !== null || gate.stopped;
  const halt = (code: ControlErrorCode): void => {
    if (stopCode === null && gate.stopCode === null) stopCode = code;
    gate.stop(code);
  };

  const run = async (
    toolCalls: readonly unknown[],
    signal?: AbortSignal
  ): Promise<ApiToolMessage[]> => {
    const messages: ApiToolMessage[] = [];
    const list: readonly unknown[] = Array.isArray(toolCalls) ? toolCalls : [];
    for (const item of list) {
      const record = isRecord(item) ? item : null;
      const replyId = record !== null && typeof record.id === 'string' ? record.id : '';
      const push = (result: ControlToolResult): void => {
        messages.push({ role: 'tool', tool_call_id: replyId, content: JSON.stringify(result) });
      };

      const halted = haltedCode();
      if (halted !== null) {
        push(failure(halted));
        continue;
      }
      if (signal?.aborted) {
        halt('CANCELLED');
        push(failure('CANCELLED'));
        continue;
      }

      let size = 0;
      try {
        const serialized = JSON.stringify(item);
        size = typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : 0;
      } catch {
        size = MAX_INPUT_BYTES + 1;
      }
      if (size > MAX_INPUT_BYTES) {
        halt('INVALID');
        push(failure('INVALID'));
        continue;
      }

      if (calls >= maxCalls) {
        halt('INVALID');
        push(failure('INVALID'));
        continue;
      }
      calls += 1;

      if (record === null || typeof record.id !== 'string' || record.id.length === 0) {
        push(failure('INVALID'));
        continue;
      }
      if (!permitted) {
        push(failure('DENIED'));
        continue;
      }
      if (record.type !== undefined && record.type !== 'function') {
        push(failure('INVALID'));
        continue;
      }
      const fn = record.function;
      if (!isRecord(fn) || typeof fn.name !== 'string' || typeof fn.arguments !== 'string') {
        push(failure('INVALID'));
        continue;
      }
      let call: T | null = null;
      try {
        const args: unknown = JSON.parse(fn.arguments);
        call = parse(fn.name, args);
      } catch {
        call = null;
      }
      if (!call) {
        push(failure('INVALID'));
        continue;
      }
      if (upstreamIdKey(record.id) === null) {
        push(failure('INVALID'));
        continue;
      }

      const result = await gate.call(record.id, call, signal);
      if (signal?.aborted) halt('CANCELLED');
      push(result);
    }
    return messages;
  };

  return {
    get stopped() {
      return isStopped();
    },
    tools: () => (isStopped() ? [] : toApiTools(permitted, catalog)),
    run,
    stop: () => halt('CANCELLED'),
  };
}
