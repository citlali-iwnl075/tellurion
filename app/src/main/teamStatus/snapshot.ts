import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { renameWithRetry } from '../fsRetry';
import { fetchTeamStatus, type TeamStatusRequest } from './fetch';
import { parseTeamStatusSnapshot, type TeamStatusSnapshot } from './status';

/**
 * S187 (#29): the team status snapshot file.
 *
 * The MCP server runs as a separate plain-Node process and must never get the
 * local service token, so the main process writes this sanitized snapshot to
 * <userData>/team-status/status.json and the MCP server only reads it.
 */

export const TEAM_STATUS_DIR = 'team-status';
export const TEAM_STATUS_FILE = 'status.json';
export const TEAM_STATUS_MAX_FILE_BYTES = 256 * 1024;

export function teamStatusSnapshotPath(userDataPath: string): string {
  return join(userDataPath, TEAM_STATUS_DIR, TEAM_STATUS_FILE);
}

export interface TeamStatusStoreOptions {
  userDataPath: string;
  /** Injectable for tests; defaults to Date.now. */
  now?: () => number;
}

export interface TeamStatusStore {
  /** Absolute path of the snapshot file (never sent to the tool output). */
  readonly file: string;
  /** Validate + atomically replace the snapshot (temp file, then rename with retries on Windows). */
  write(snapshot: TeamStatusSnapshot): Promise<void>;
  /** Parsed snapshot, or null when missing / unreadable / invalid / too large. */
  read(): Promise<TeamStatusSnapshot | null>;
  has(): Promise<boolean>;
  /** Fetch from the service, write the snapshot, and return it; null on any failure (old snapshot stays). */
  refresh(request: TeamStatusRequest): Promise<TeamStatusSnapshot | null>;
}

export function createTeamStatusStore(options: TeamStatusStoreOptions): TeamStatusStore {
  if (typeof options !== 'object' || options === null) throw new TypeError('options must be an object');
  if (typeof options.userDataPath !== 'string' || options.userDataPath.trim().length === 0) {
    throw new TypeError('userDataPath must be a non-empty string');
  }
  const file = teamStatusSnapshotPath(options.userDataPath);
  const now = options.now ?? (() => Date.now());

  async function read(): Promise<TeamStatusSnapshot | null> {
    let raw: string;
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > TEAM_STATUS_MAX_FILE_BYTES) return null;
      raw = await readFile(file, 'utf8');
    } catch {
      return null;
    }
    try {
      return parseTeamStatusSnapshot(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async function write(snapshot: TeamStatusSnapshot): Promise<void> {
    const clean = parseTeamStatusSnapshot(snapshot);
    if (!clean) throw new Error('INVALID_SNAPSHOT');
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    await writeFile(tmp, JSON.stringify(clean) + '\n', 'utf8');
    try {
      await renameWithRetry({ rename }, tmp, file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async function has(): Promise<boolean> {
    return (await read()) !== null;
  }

  async function refresh(request: TeamStatusRequest): Promise<TeamStatusSnapshot | null> {
    try {
      const snapshot = await fetchTeamStatus(request, now());
      await write(snapshot);
      return snapshot;
    } catch {
      return null;
    }
  }

  return { file, write, read, has, refresh };
}
