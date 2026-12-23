// Runs the official Updream CLI (`updream`, https://www.bilibili.com/aka/cli/) for the desktop main
// process. Port of the runner part of the old `common/chat/updreamCore.ts`; the pure helpers
// (redaction, child environment, envelope parsing, CLI lookup) live in `shared/batch8/updreamCore.ts`.
//
// The key only ever travels in the child's environment (`UPDREAM_API_KEY`), never in arguments,
// files or logs. Every error message is passed through `redactKey` before it leaves this file.

import { spawn as nodeSpawn } from 'node:child_process';
import * as fs from 'node:fs';
import {
  cliEnv,
  findUpdreamCli,
  parseEnvelope,
  redactKey,
  type Exists,
  type UpdreamResult,
} from '../../shared/batch8/updreamCore';

export type SpawnLike = typeof nodeSpawn;

export type UpdreamRunOptions = {
  cli: string;
  apiKey: string;
  /** Private home folder for the CLI (`<userData>/updream-home`): it keeps its current project there. */
  home: string;
  cwd: string;
  args: string[];
  timeoutMs?: number;
  /** Injectable for tests; defaults to `child_process.spawn`. */
  spawn?: SpawnLike;
  /** Injectable for tests; defaults to `process.env`. Only the whitelisted names reach the child. */
  env?: NodeJS.ProcessEnv;
};

export const UPDREAM_DEFAULT_TIMEOUT_MS = 120_000;
export const UPDREAM_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;

/**
 * Run the CLI once and parse its JSON envelope. Never rejects: spawn failures, timeouts and bad
 * output all come back as `{ ok: false, code, message }` with the key redacted.
 */
export function runUpdream(options: UpdreamRunOptions): Promise<UpdreamResult> {
  const { cli, apiKey, home, cwd, args } = options;
  const spawn = options.spawn ?? nodeSpawn;
  const timeoutMs = options.timeoutMs ?? UPDREAM_DEFAULT_TIMEOUT_MS;
  const baseEnv = options.env ?? process.env;

  return new Promise<UpdreamResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: UpdreamResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (result.ok === false) result.message = redactKey(result.message, apiKey);
      resolve(result);
    };

    try {
      fs.mkdirSync(home, { recursive: true });
    } catch {
      // The CLI reports its own error if it cannot keep its settings there.
    }

    let child: ReturnType<SpawnLike>;
    try {
      child = spawn(cli, args, {
        cwd,
        env: cliEnv(baseEnv, apiKey, home),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      finish({ ok: false, code: 'CLI_NOT_STARTED', message: `Could not start the updream CLI: ${String(error)}` });
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= UPDREAM_OUTPUT_LIMIT_BYTES) chunks.push(chunk);
    });
    // stderr carries progress and logs; it is not read and must not block the child.
    child.stderr?.resume();

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already gone
      }
      finish({
        ok: false,
        code: 'CLI_TIMEOUT',
        message: `The updream CLI did not finish within ${Math.round(timeoutMs / 1000)} seconds.`,
      });
    }, timeoutMs);

    child.on('error', (error: Error) =>
      finish({ ok: false, code: 'CLI_NOT_STARTED', message: `Could not start the updream CLI: ${error.message}` })
    );
    child.on('close', (code: number | null) => finish(parseEnvelope(Buffer.concat(chunks).toString('utf8'), code)));
  });
}

const isFile: Exists = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** `findUpdreamCli` bound to this machine's file system, environment and platform. */
export function findUpdreamCliHere(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: Exists = isFile
): string | undefined {
  return findUpdreamCli(configured, env, exists, platform);
}
