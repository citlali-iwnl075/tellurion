import type { ChildProcess } from 'node:child_process';

/**
 * S415: one persisted Codex session record (<userData>/codex-history/threads.json).
 * Fingerprints are sha256(role + NUL + text) of a history message — no plaintext is stored.
 *  - fingerprint: primary anchor, the user message of the last completed retained reply turn.
 *  - boundary: fallback anchor, the last history message known to be inside the session.
 *  - named: true once we have set the title (or the user already gave it one).
 */
export interface CodexHistoryRecord {
  threadId: string;
  fingerprint: string | null;
  answer?: string;
  boundary?: string | null;
  named?: boolean;
}
/**
 * S415: per-run plan built by the main process (cfg.codexHistory) for Codex retention modes ②/③.
 * acquire() is a synchronous in-flight guard: returns a release function, or null when another
 * round with the same key is already running (that round then falls back to ①).
 * read() fails closed: any storage problem returns { ok: false } and the round falls back to ①.
 */
export interface CodexHistoryPlan {
  mode: 'team' | 'task';
  name: string;
  acquire(): (() => void) | null;
  read(): Promise<{ ok: true; record: CodexHistoryRecord | null } | { ok: false }>;
  write(record: CodexHistoryRecord): Promise<unknown>;
}

/** Quote carried with a claimed job (Job.quote from the service); null/absent = plain message. */
export interface ProviderJobQuote {
  id: string;
  channelSeq: number;
  authorName: string;
  text: string;
  truncated?: boolean;
}

/** One attachment carried with a claimed job (Job.attachments from the service). */
export interface ProviderJobAttachment {
  /** S347: attachment row id (JobAttachment.id from the service); lets the main process fetch raw bytes. */
  id?: string;
  name: string;
  mime: string;
  bytes: number;
  kind: 'image' | 'file';
  /** Extracted text excerpt stored at upload time; null/absent for images and unreadable files. */
  text?: string | null;
  /** True when the stored excerpt is shorter than the original extracted text. */
  truncated?: boolean;
  /** Character count of the original extracted text (0 when there is none). */
  chars?: number;
  /** S347: base64 of the raw image bytes, attached by dispatch.mjs for Claude / Codex only. */
  data?: string;
}

export interface ProviderJob {
  /** 1b: claim job carries the run id / channel id (approvals, collisions, mid-turn insert). */
  runId?: string;
  channelId?: string;
  teamId?: string | null;
  partnerId: string;
  /** True when the message came from a team channel (S206: cross-team tool is team-channel only). */
  teamChannel?: boolean;
  /** S206 (#123) wire field filled by B2: source of a delivered cross-team message. */
  crossTeam?: { sourceTeamName: string; sourcePartnerName: string } | null;
  /** S223: run woken by a peer dispatch (kind 'dispatch') or by the automatic report (kind 'report'). */
  peer?: { kind: 'dispatch' | 'report'; fromPartnerId: string; fromPartnerName: string; chainId: string; depth: number } | null;
  /** Run kind from the service Job: 'reply' | 'summary' | 'goal_task' | 'goal_review'. S415 uses it to tell reply runs (their exchange becomes a history pair) from goal task runs (which do not). */
  kind?: string;
  /** S323「关于我」: main-process setting text attached by dispatch.mjs; blank = nothing attached. */
  aboutUser?: string;
  history: ReadonlyArray<readonly [string, string]>;
  text: string;
  effort?: string | null;
  model?: string | null;
  quote?: ProviderJobQuote | null;
  attachments?: ReadonlyArray<ProviderJobAttachment> | null;
  /** S148: team workspace folder. Claude and Codex run inside it instead of a temp cwd. */
  workspaceDir?: string | null;
  /** Explicit per-team grants. Only desktop CLI workspace runs may consume these. */
  workspaceExtraDirs?: readonly string[];
  /** S147: 'ask' | 'auto-edit' (used by the batch-b streaming runner). */
  filePolicy?: 'ask' | 'auto-edit' | null;
  /**
   * S159: complete message list for responder-model calls (progress answers and summaries).
   * When present, providers.mjs skips run instructions, history, attachments and tool delivery.
   */
  messages?: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }> | null;
}

/** Only the trusted dispatcher supplies the run and channel binding. A null
 * target list represents an explicitly approved, opaque command. */
export interface WorkspaceChange {
  cwd: string;
  targets: ReadonlyArray<{ raw: string; rel: string; abs: string }> | null;
  signal?: AbortSignal;
}
export interface WorkspaceChangeContext extends WorkspaceChange {
  runId: string;
  channelId: string;
  filePolicy: 'ask' | 'auto-edit';
}
export type WorkspaceCheckpoint = 'unchanged' | 'saved' | 'partial' | 'blocked';

export type WorkEvent =
  | { type: 'command' | 'file' | 'tool'; key: string; value: string }
  | { type: 'end'; key: string }
  | { type: 'close' };
export interface WorkUpdate {
  runId: string;
  channelId: string;
  partnerId: string;
  event: WorkEvent;
}
export interface ProviderRunConfig {
  onWork?(event: WorkEvent): void;
  codexFast?: boolean;
  /** S415: per-run Codex retention plan (②③) attached by dispatch.mjs from providers.codexHistory. */
  codexHistory?: CodexHistoryPlan | null;
  geminiCatalog?(exe: string): Promise<{models: Array<{ id: string; efforts: string[] }>} | null>;
  checkpoint?(input: WorkspaceChange): Promise<boolean>;
  onRateLimit?(info: unknown): void;
  path?: string;
  model?: string | null;
  effort?: string | null;
  billing?: string | null;
  apiKey?: string;
  /**
   * Main-process tool delivery hook (claude/codex CLI runs only). Called after the
   * run cwd is ready and before the CLI is spawned; returned args are appended
   * after the existing arguments (before codex's final `-`).
   */
  prepareRun?(id: 'claude' | 'codex', cwd: string, job?: ProviderJob): Promise<PreparedRun | null>;
  /**
   * S148 main-process hook for runs with a team workspace folder (Claude and Codex). Called
   * before every workspace run: realpath + isDirectory + forbiddenDirReason (workspace.ts is the
   * single source). `{ ok: true, path }` carries the canonical realpath used as cwd;
   * `{ ok: false }` fails the run (never falls back to a temporary cwd).
   */
  workspaceCheck?(dir: string):
    | { ok: true; path: string }
    | { ok: false; code: 'INVALID_DIR' | 'NOT_FOUND' | 'NOT_DIR' | 'SYSTEM_DIR' };
  autoEdit?(): Promise<boolean>;
  /** S148 approval hook (batch-b Claude streaming runner calls it for each control_request). */
  approve?(input: {
    runId: string;
    callId?: string;
    operation: string;
    command?: string;
    cwd?: string;
    summary: string;
    ttlMs?: number;
    signal?: AbortSignal;
  }): Promise<'allowed' | 'denied' | 'timeout' | 'cancelled'>;
  /** 1b: realpath-confined workspace path check for file tools (main process workspace.ts). */
  workspaceResolve?(cwd: string, rawPath: string):
    | { ok: true; rel: string; abs: string }
    | { ok: false; code: 'OUTSIDE_WORKSPACE' | 'BAD_PATH' };
  /** 1b #20: file-edit ledger hooks (service.ts talks to /v1/internal/file-edits). */
  fileEdits?: {
    record(input: { runId: string; paths: string[] }): unknown;
    check?(input: { runId: string; paths: string[] }): unknown;
  };
  /** 1b A.8: accumulated assistant text so far (for interrupted updates). */
  onPartial?(text: string): void;
  /** 1b 4.2: live workspace session handle for mid-turn user lines. */
  onReady?(session: { runId: string; writeUser(text: string): boolean }): void;
  cancelApprovals?(runId: string): void;
  /** S344c: multi-account env for this run (dispatch.mjs sets it from providers.accountEnv hook). */
  accountEnv?: Readonly<Record<string, string>> | null;
  [key: string]: unknown;
}

export interface ProviderReply {
  text: string;
  model: string | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  billing?: string | null;
}

export function parseReply(
  id: string, raw: string, model?: string | null, effort?: string | null,
): ProviderReply;

/** Base CLI args before tool-delivery args (`prepareRun`) and codex's trailing `-`. */
export function providerArgs(
  id: string, effort?: string | null, model?: string | null, userSettings?: boolean, observeQuota?: boolean, codexFast?: boolean,
): string[];

/** stdin payload for a text run (system instruction wrapper + history + user text). */
export function providerInput(id: string, job: ProviderJob): string;

export function provide(
  job: ProviderJob, cfg: ProviderRunConfig | null | undefined, profile: string,
  signal?: AbortSignal, tools?: unknown, runner?: string,
): Promise<ProviderReply>;

export function spawnProvider(
  path: string, args: string[], cwd: string, signal: AbortSignal | undefined, id: string,
  runner?: string, extraEnv?: unknown,
): ChildProcess;

/** S344c: keep only the provider's own account env key (CLAUDE_CONFIG_DIR / CODEX_HOME) with an absolute path value. */
export function sanitizeAccountEnv(
  id: string | null | undefined, raw: unknown,
): { CLAUDE_CONFIG_DIR: string } | { CODEX_HOME: string } | null;

/**
 * 1b: flags for a Claude run inside the team workspace folder (stream-json + stdio approval tool).
 * `userSettings=false` (default) adds `--setting-sources project,local`; `true` omits it.
 */
export function workspaceClaudeArgs(
  effort?: string | null, model?: string | null, userSettings?: boolean,
): string[];

/** 1b: 'command' (Bash), 'file_edit' (Write/Edit/MultiEdit/NotebookEdit) or 'other'. */
export function toolOperation(toolName: string): 'command' | 'file_edit' | 'other';

export interface PreparedRun {
  args: string[];
  allowedTools?: string[];
  allowedSkills?: string[];
  skillRoot?: string;
  codexServers?: Record<string, { command: string; args: string[]; env: Readonly<Record<string, string>> }>;
  dispose?(): Promise<void>;
}
export function isAutoAllowedTool(toolName: string, input?: unknown, delivered?: PreparedRun | null): boolean;

/** 1b: Approval body (Bash is plain text and returns empty if not fully displayable). */
export function approvalSummary(
  toolName: string, input: unknown, ctx?: { cwd?: string; relPath?: string | null },
): string;

/** 1b: strip C0/C1 control characters (except newline/tab) from untrusted strings. */
export function stripControl(text: string): string;
export function truncateUtf8(text: string, max?: number): string;

/** 1b: stream-json Claude runner for workspace jobs. */
export function runClaudeWorkspace(
  job: ProviderJob, cfg: ProviderRunConfig, cwd: string, args: string[], input: string,
  model: string | null | undefined, signal: AbortSignal | undefined, runner?: string, delivered?: PreparedRun | null,
): Promise<ProviderReply>;
