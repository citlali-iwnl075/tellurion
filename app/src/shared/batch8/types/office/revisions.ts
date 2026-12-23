/**
 * File revision snapshots, text-level diffing, restore, and export ("改文件看前后对比").
 * See design/office-v1.md, section 3.
 */

import type { ChatFileRef } from '../chatFile';

export type RevisionFileType = 'docx' | 'xlsx' | 'pptx' | 'md';

/**
 * Identifies a target file for revision operations.
 * Either `fileRef` (preferred for Explorer/project files so renderer/WebUI never handles
 * absolute paths) or `filePath` (local absolute path) must be provided.
 */
export interface RevisionTarget {
  filePath?: string;
  fileRef?: ChatFileRef;
  /** Required when `fileRef.kind === 'project'` to resolve authorized project roots on main. */
  project_id?: string;
}

export interface RevisionEntry {
  /** Unique snapshot identifier, e.g. "20261216-213012-123-a1b2c3". */
  id: string;
  /** Snapshot timestamp in epoch milliseconds. */
  createdAt: number;
  /** File byte size at snapshot time. */
  size: number;
  /** Content SHA-256 hex digest for deduplication. */
  sha256: string;
  /** File extension without leading dot. */
  ext: RevisionFileType;
  /** Optional origin tag ("auto" | "before-restore"). */
  label?: string;
}

export interface RevisionSnapshotRequest extends RevisionTarget {
  label?: string;
}

export interface RevisionSnapshotResult {
  saved: boolean;
  entry?: RevisionEntry;
  totalCount: number;
  reason?: 'unsupported' | 'missing' | 'unchanged' | 'too-large' | 'error';
  error?: string;
}

export type RevisionListRequest = RevisionTarget;

export interface RevisionListResult {
  supported: boolean;
  revisions: RevisionEntry[];
}

export interface RevisionDiffRequest extends RevisionTarget {
  /** Snapshot id to compare against the current file on disk. */
  revisionId: string;
}

export interface RevisionDiffResult {
  success: boolean;
  /** Unified diff string suitable for diff2html. */
  unifiedDiff?: string;
  oldText?: string;
  newText?: string;
  hasChanges?: boolean;
  revision?: RevisionEntry;
  error?: string;
}

export interface RevisionRestoreRequest extends RevisionTarget {
  revisionId: string;
}

export interface RevisionRestoreResult {
  success: boolean;
  /** Backup snapshot of the file right before restoring so the user can undo. */
  backupEntry?: RevisionEntry;
  error?: string;
}

export interface RevisionExportRequest extends RevisionTarget {
  mode: 'copy' | 'pdf';
}

export interface RevisionExportResult {
  success: boolean;
  cancelled?: boolean;
  outputPath?: string;
  /** False when PDF export is unavailable for this format/environment (UI falls back to Save Copy). */
  pdfSupported?: boolean;
  error?: string;
}

export type RevisionWatchRequest = RevisionTarget;
