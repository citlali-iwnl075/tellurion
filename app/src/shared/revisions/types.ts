import type { KnowledgeFs, KnowledgeLocator } from '../knowledge/types';

/** Where a revision snapshot came from. */
export type RevisionSource = 'agent' | 'user' | 'restore';

/** One entry of the per-file revision log (`meta.json`). */
export interface RevisionMeta {
  id: string;
  /** Clock time (ms) when the snapshot was taken. */
  time: number;
  /** Content size in bytes. */
  size: number;
  /** Content sha256 (hex); also the blob file name. */
  sha256: string;
  source: RevisionSource;
  note?: string;
}

export type RevisionDiffType = 'same' | 'add' | 'del';

/** One line of a line-level diff. */
export interface RevisionDiffLine {
  type: RevisionDiffType;
  text: string;
  /**
   * Which extracted section the line came from: `{ sheet }` for workbooks,
   * `{ slide }` for decks, `{ line: 1 }` for docx. Absent for plain text
   * files, which are compared directly without sections.
   */
  section?: KnowledgeLocator;
}

export type RevisionErrorCode =
  | 'FORBIDDEN'
  | 'OFFLINE'
  | 'NO_WORKSPACE'
  | 'CHANGED'
  | 'CANCELLED'
  | 'BUSY'
  | 'INVALID'
  | 'INVALID_PATH'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'TOO_LARGE'
  | 'CORRUPT'
  | 'UNSUPPORTED'
  | 'STORAGE';

export type RevisionResult<T> = { ok: true; data: T } | { ok: false; code: RevisionErrorCode };

export interface RevisionSnapshotData {
  /** The new entry, or the latest entry when the content did not change. */
  entry: RevisionMeta;
  /** True when a new revision entry was added. */
  created: boolean;
}

export interface RevisionRestoreData {
  /**
   * Snapshot of the content as it was just before restoring (source 'user').
   * When that content already matches the latest entry, that entry is reused.
   */
  before: RevisionMeta;
  /**
   * The revision entry for the restored content (source 'restore'). When the
   * restored bytes already match the latest entry, that entry is reused.
   */
  restored: RevisionMeta;
}

/** Same surface the knowledge core injects (writeFile also accepts Buffer). */
export type RevisionFs = Omit<KnowledgeFs, 'writeFile'> & {
  writeFile(path: string, data: string | Buffer, options?: { mode?: number; flag?: string }): Promise<void>;
};

export interface RevisionClock {
  now(): number;
}

/**
 * In-process per-key FIFO queue used to serialise all operations on the same
 * file's store folder. Injected in tests to observe its size; the store
 * creates its own by default.
 */
export interface RevisionQueue {
  /** Runs `task` after every earlier task for `key` has settled. */
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Number of keys with a task running or waiting (0 once everything settled). */
  size(): number;
}

/** Only paths with revision history in this channel and its current folder. */
export interface RevisionFile {
  relativePath: string;
  count: number;
  latest: RevisionMeta;
}

/** Main-window operations. Roots, absolute paths and binary content stay in main. */
export interface RevisionBridge {
  files(channelId: string): Promise<RevisionResult<RevisionFile[]>>;
  pick(channelId: string): Promise<RevisionResult<string | null>>;
  list(channelId: string, relativePath: string): Promise<RevisionResult<RevisionMeta[]>>;
  snapshot(channelId: string, relativePath: string): Promise<RevisionResult<RevisionSnapshotData>>;
  /** null on the right compares the saved version to the current file without saving it. */
  diff(channelId: string, relativePath: string, idA: string, idB: string | null): Promise<RevisionResult<RevisionDiffLine[]>>;
  /** Always prompts in main. A dismissed prompt yields CANCELLED. */
  restore(channelId: string, relativePath: string, id: string): Promise<RevisionResult<RevisionRestoreData>>;
}

export interface RevisionStoreOptions {
  /** Revisions live in `<userDataPath>/revisions/`. */
  userDataPath: string;
  /** Optional isolation for separate team channels using the same working directory. */
  channelId?: string;
  fs?: RevisionFs;
  clock?: RevisionClock;
  /** Per-file operation queue; defaults to a fresh in-process queue. */
  queue?: RevisionQueue;
  /** Default 50 */
  maxPerFile?: number;
  /** Default 200 MiB */
  maxBytesPerFile?: number;
  /** Default 50 MiB */
  maxFileBytes?: number;
}

export interface RevisionStore {
  files(root: string, maxDocuments?: number): Promise<RevisionResult<RevisionFile[]>>;
  snapshot(
    root: string,
    relativePath: string,
    source: RevisionSource,
    note?: string
  ): Promise<RevisionResult<RevisionSnapshotData>>;
  list(root: string, relativePath: string): Promise<RevisionResult<RevisionMeta[]>>;
  read(root: string, relativePath: string, id: string): Promise<RevisionResult<Buffer>>;
  restore(
    root: string,
    relativePath: string,
    id: string,
    /** Reconfirm authorization and the live content just before replacing the target. */
    beforeReplace?: (before: RevisionMeta) => Promise<boolean>
  ): Promise<RevisionResult<RevisionRestoreData>>;
  diff(
    root: string,
    relativePath: string,
    idA: string,
    idB: string | null
  ): Promise<RevisionResult<RevisionDiffLine[]>>;
}
