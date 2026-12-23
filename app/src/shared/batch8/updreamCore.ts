// Pure port of the old `src/common/chat/updreamCore.ts`. The old file ran the
// official Updream CLI in the desktop main process, touched the file system and
// downloaded results; this copy keeps only the pure helpers (key redaction,
// child environment, envelope parsing, credits/status/secret stripping, URL and
// status extraction, CLI lookup) and takes its `exists` probe from the caller.
// The key only ever travels in the child's environment (UPDREAM_API_KEY), never
// in arguments, files or logs.

import { posix, win32 } from 'node:path';
import { updreamKeyHint } from './updream';

export type UpdreamResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; message: string; data?: Record<string, unknown> };

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Replace every occurrence of the key in a text (the CLI masks it already; this is a second line of defence). */
export function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join(updreamKeyHint(apiKey) ?? 'sk-…');
}

/** Forward only runtime paths, locale and system directories. */
export function cliEnv(base: NodeJS.ProcessEnv, apiKey: string, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (/^(path|pathext|systemroot|windir|tmp|temp|tmpdir|lang|lc_all)$/i.test(name)) env[name] = value;
  }
  env.UPDREAM_API_KEY = apiKey;
  env.HOME = home;
  env.USERPROFILE = home;
  return env;
}

/** Turn the CLI's JSON envelope (`{schema, ok, data | error}`) into a result. */
export function parseEnvelope(stdout: string, exitCode: number | null): UpdreamResult {
  const text = stdout.trim();
  const start = text.indexOf('{');
  let value: Record<string, unknown> | undefined;
  try {
    value = asRecord(JSON.parse(start > 0 ? text.slice(start) : text));
  } catch {
    value = undefined;
  }
  if (!value) {
    return {
      ok: false,
      code: 'CLI_OUTPUT',
      message: `The updream CLI did not return JSON (exit code ${exitCode ?? 'none'}).`,
    };
  }
  if (value.ok === true) return { ok: true, data: asRecord(value.data) ?? {} };
  const error = asRecord(value.error) ?? {};
  const data = asRecord(value.data) ?? asRecord(error.data);
  return {
    ok: false,
    code: typeof error.code === 'string' ? error.code : 'UNKNOWN',
    message: typeof error.message === 'string' ? error.message : 'The updream CLI reported an error.',
    ...(data ? { data } : {}),
  };
}

export type Exists = (file: string) => boolean;
const sensitiveField = /api[_-]?key|secret|token|password|authorization|^(__proto__|constructor|prototype)$/i;

/** The configured CLI if it exists, else `updream` on PATH, else `%USERPROFILE%\bin\updream.exe` (the tutorial's spot). */
export function findUpdreamCli(
  configured: string | undefined,
  env: NodeJS.ProcessEnv,
  exists: Exists = () => false,
  platform: NodeJS.Platform
): string | undefined {
  const path = platform === 'win32' ? win32 : posix;
  if (configured) return path.isAbsolute(configured) && exists(configured) ? configured : undefined;
  const names = platform === 'win32' ? ['updream.exe'] : ['updream'];
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = (env.PATH || env.Path || '').split(sep).filter(Boolean);
  const home = env.USERPROFILE || env.HOME;
  if (home) dirs.push(path.join(home, 'bin'));
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (path.isAbsolute(candidate) && exists(candidate)) return candidate;
    }
  }
  return undefined;
}

export function updreamCredits(data: Record<string, unknown>) {
  const credits = asRecord(data.credits);
  const count = (value: unknown) => {
    const parsed = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  };
  return { available: count(credits?.balance_credits), frozen: count(credits?.frozen_credits) };
}

/** Pick a display name and the credit balance out of `auth status`, whatever the exact field names are. */
export function summarizeStatus(data: Record<string, unknown>): { account?: string; credits?: string } {
  let account: string | undefined;
  let credits = updreamCredits(data).available?.toString();
  const visit = (value: unknown, depth: number) => {
    const record = asRecord(value);
    if (!record || depth > 3) return;
    for (const [name, field] of Object.entries(record)) {
      if (sensitiveField.test(name)) continue;
      if (!account && /^(nickname|uname|user_?name|name)$/i.test(name) && typeof field === 'string' && field) {
        account = field;
      }
      if (
        !credits &&
        /^(credits?|balance|points?|balance_credits)$/i.test(name) &&
        (typeof field === 'number' || (typeof field === 'string' && /^\d+(?:\.\d+)?$/.test(field))) &&
        Number.isFinite(Number(field)) && Number(field) >= 0
      ) {
        credits = String(field);
      }
    }
    for (const [name, field] of Object.entries(record)) {
      if (!sensitiveField.test(name)) visit(field, depth + 1);
    }
  };
  visit(data, 0);
  return { account, credits };
}

/** Drop anything that looks like a credential before handing CLI output to an agent. */
export function stripSecrets(value: unknown, apiKey: string, depth = 0): unknown {
  if (typeof value === 'string') return redactKey(value, apiKey);
  if (depth > 12) return undefined;
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item, apiKey, depth + 1));
  const record = asRecord(value);
  if (!record) return value;
  const out: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(record)) {
    if (sensitiveField.test(name) || (apiKey && name.includes(apiKey))) continue;
    out[name] = stripSecrets(field, apiKey, depth + 1);
  }
  return out;
}

export class UpdreamError extends Error {}

/** Collect result links from a task (`result_urls`, `result_url`, nested `task`). */
export function resultUrls(data: Record<string, unknown> | undefined): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    const record = asRecord(value);
    if (!record || depth > 3) return;
    for (const [name, field] of Object.entries(record)) {
      if (name === 'result_urls' && Array.isArray(field)) {
        for (const url of field) if (typeof url === 'string') found.add(url);
      } else if (name === 'result_url' && typeof field === 'string' && field) {
        found.add(field);
      } else if (field && typeof field === 'object' && !Array.isArray(field)) {
        visit(field, depth + 1);
      }
    }
  };
  visit(data, 0);
  return [...found].filter((url) => /^https:\/\//i.test(url));
}

export function taskStatus(data: Record<string, unknown> | undefined): string | undefined {
  const status = data?.status ?? asRecord(data?.task)?.status;
  return typeof status === 'string' ? status : undefined;
}
