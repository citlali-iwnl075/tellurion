// S378: Claude Code's own model names. The partner page stores aliases (`opus`, `fable`), which
// always mean the newest model the installed CLI knows, so the version must come from the CLI.
// Its stream-json `initialize` handshake lists every model with a display name ("Opus 5.6").
// No user message is sent: no model call, no tokens. Any failure returns null and the UI shows
// the plain alias.

import { tmpdir } from 'node:os';
import { spawnProvider } from '../../../protocol/providers.mjs';

export interface ClaudeCatalog {
  /** Alias or full model id -> name shown to the user. */
  labels: Record<string, string>;
}

export interface ClaudeCatalogOptions {
  exe: () => string | null;
  /** Resolves with the raw `models` value of the handshake; tests inject a fake. */
  run?: (exe: string) => Promise<unknown>;
  ttlMs?: number;
  now?: () => number;
}

export const CLAUDE_CATALOG_TTL_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 1024 * 1024;
const ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'project,local'];

/** Untrusted CLI output: keep short, printable names for ids the dispatcher would accept. */
export function parseClaudeModels(raw: unknown): ClaudeCatalog | null {
  if (!Array.isArray(raw)) return null;
  const labels: Record<string, string> = {};
  for (const entry of raw.slice(0, 100)) {
    if (!entry || typeof entry !== 'object') continue;
    const { value, displayName } = entry as { value?: unknown; displayName?: unknown };
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,153}$/.test(value) || value === 'default') continue;
    if (typeof displayName !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,59}$/u.test(displayName)) continue;
    labels[value] = displayName;
  }
  return Object.keys(labels).length > 0 ? { labels } : null;
}

function handshake(exe: string): Promise<unknown> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnProvider>;
    try {
      child = spawnProvider(exe, ARGS, tmpdir(), undefined, 'claude');
    } catch {
      resolve(null);
      return;
    }
    let buffer = '';
    let size = 0;
    let settled = false;
    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
      try { child.kill(); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => finish(null), TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) return finish(null);
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          if (msg?.type === 'control_response') return finish(msg.response?.response?.models ?? null);
        } catch { /* not a protocol line */ }
      }
    });
    child.stderr?.resume();
    child.stdin?.on('error', () => finish(null));
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin?.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n');
  });
}

export function createClaudeCatalogReader(options: ClaudeCatalogOptions) {
  const ttlMs = options.ttlMs ?? CLAUDE_CATALOG_TTL_MS;
  const now = options.now ?? Date.now;
  const run = options.run ?? handshake;
  let active: { exe: string; last: ClaudeCatalog | null; at?: number; pending?: Promise<ClaudeCatalog | null> } | undefined;
  return {
    invalidate() { active = undefined; },
    read(): Promise<ClaudeCatalog | null> {
      let exe: string | null = null;
      try { exe = options.exe(); } catch { /* unresolved CLI */ }
      if (!exe) {
        active = undefined;
        return Promise.resolve(null);
      }
      if (active?.exe !== exe) active = { exe, last: null };
      const entry = active;
      if (entry.pending) return entry.pending;
      const age = entry.at === undefined ? Infinity : now() - entry.at;
      if (age >= 0 && age < ttlMs) return Promise.resolve(entry.last);
      entry.pending = run(exe).catch(() => null).then((raw) => {
        entry.last = parseClaudeModels(raw) ?? entry.last;
        entry.at = now();
        return entry.last;
      }).finally(() => { entry.pending = undefined; });
      return entry.pending;
    },
  };
}
