/**
 * Knowledge index ("资料库问答") data types shared by the main-process index
 * and whatever eventually exposes it (IPC / MCP are not wired yet).
 *
 * The wire-shaped locator / hit / search-result types already live in
 * `../batch8/types/office/knowledge` (ported earlier from the old app); they
 * are re-exported here so the knowledge core has one import site.
 */
import type {
  KnowledgeFile,
  KnowledgeHit,
  KnowledgeLocator,
  KnowledgeSearchResult,
} from '../batch8/types/office/knowledge';

export type { KnowledgeFile, KnowledgeHit, KnowledgeLocator, KnowledgeSearchResult };

/** Why a supported file that was found under a root was not searchable. */
export type KnowledgeSkipReason =
  | 'no-text'
  | 'too-large'
  | 'unreadable'
  | 'pdf-encrypted'
  | 'pdf-corrupt'
  | 'pdf-no-text'
  | 'office-encrypted'
  | 'office-corrupt';

export type KnowledgeSkippedFile = KnowledgeFile & { reason: KnowledgeSkipReason };

/** One slice of extracted text with the place it came from. */
export type KnowledgeSection = { locator: KnowledgeLocator; text: string };

/** A folder the caller explicitly asked to index. Never discovered on its own. */
export type KnowledgeRoot = { pe_id: string; dir: string };

export type KnowledgeProgress = { done: number; total: number };

export type KnowledgeProgressCallback = (progress: KnowledgeProgress) => void;

/** Minimal stat surface (node:fs Stats satisfies it). */
export interface KnowledgeFsStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  size: number;
  mtimeMs: number;
}

/** Minimal dirent surface (node:fs Dirent satisfies it). */
export interface KnowledgeFsDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Narrow fs surface so tests can inject a wrapper or a fake. */
export interface KnowledgeFs {
  lstat(path: string): Promise<KnowledgeFsStat>;
  realpath(path: string): Promise<string>;
  readdir(path: string, options: { withFileTypes: true }): Promise<KnowledgeFsDirent[]>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, data: string, options?: { mode?: number; flag?: string }): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;
}

/** What the extractor needs from the fs (a `KnowledgeFs` satisfies it). */
export interface KnowledgeExtractFs {
  lstat(path: string): Promise<KnowledgeFsStat>;
  readFile(path: string): Promise<Buffer>;
}

export interface KnowledgeClock {
  now(): number;
}

export interface KnowledgeIndexOptions {
  /** Index files live in `<userDataPath>/knowledge/`. */
  userDataPath: string;
  fs?: KnowledgeFs;
  clock?: KnowledgeClock;
  /** Per-file limit; files above it are reported as `too-large`. */
  maxFileBytes?: number;
  /** Total bytes of supported files taken from the roots, in walk order. */
  maxTotalBytes?: number;
  /** Override the pdfjs-dist directory used for PDF extraction (default: auto-resolved). */
  pdfjsDir?: string;
}

/** One file under a knowledge root, as shown in the file list. */
export interface KnowledgeFileEntry {
  pe_id: string;
  relative_path: string;
  name: string;
  size: number;
  mtimeMs: number;
  /** True when the root's index cache has a searchable entry for this file. */
  indexed: boolean;
  /**
   * S426: why a file that is not indexed was skipped (encrypted PDF, damaged
   * PDF, PDF without a text layer, no-text, too-large, unreadable). Only set
   * when the index cache recorded a reason for this file.
   */
  reason?: KnowledgeSkipReason;
}

/** One page of `listFiles`. `total` counts every matching file under the root/folder. */
export interface KnowledgeFileList {
  items: KnowledgeFileEntry[];
  total: number;
  offset: number;
  limit: number;
}

/** One indexed file matched by filename. */
export interface KnowledgeNameHit {
  pe_id: string;
  relative_path: string;
  name: string;
  size: number;
  mtimeMs: number;
}

/** Result of filename search across indexed roots; `total` may exceed `items.length`. */
export interface KnowledgeNameSearch {
  items: KnowledgeNameHit[];
  total: number;
}

export interface KnowledgeIndex {
  /** `<userDataPath>/knowledge`, where per-root JSON indexes are written. */
  readonly cacheDir: string;
  search(
    roots: readonly KnowledgeRoot[],
    query: string,
    limit?: number,
    progress?: KnowledgeProgressCallback
  ): Promise<KnowledgeSearchResult>;
  readSection(root: string, file: string, locator: KnowledgeLocator): Promise<KnowledgeSection[]>;
}
