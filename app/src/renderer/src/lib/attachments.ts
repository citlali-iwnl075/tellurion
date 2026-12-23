// 附件（S61 画面元件用）。主进程模组见 app/src/main/attachments/attachmentIpc.ts（S60）：
//  - pick()             主进程自己开选择档案视窗（页面不碰路径），一次最多 5 个
//  - addFile(file)      拖放／贴上；preload 用 webUtils.getPathForFile 取真实路径再交给主进程
//  - discard(token)     从主进程的待送附件暂存删掉
// 页面只会拿到 { token, name, ext, size, kind }，拿不到 bytes、路径或全文。
// S96：清单加上 30 分钟 TTL（与主进程暂存同源）与每个 scope 的 localStorage 记录
//（只记 { name, ext, size, kind }，不记路径、不记 token）。

import { useRef, useSyncExternalStore } from 'react';
import type { Result } from '@/lib/service';
import { host } from '@/lib/host';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import {
  isOfficePreviewExt,
  type OfficePreviewData,
  type OfficePreviewExt,
} from '../../../shared/attachments/officePreview';
import type { TableImageRequest, TableImageResult } from '../../../shared/attachments/tableImage';

export { isOfficePreviewExt } from '../../../shared/attachments/officePreview';

export type AttachmentKind = 'text' | 'office' | 'image' | 'video' | 'pdf';

/** 与主进程 S60 的 AttachmentRef 同形。 */
export interface AttachmentRef {
  token: string;
  name: string;
  ext: string;
  size: number;
  kind: AttachmentKind;
}

export interface AttachmentBridge {
  saveCopy?(id: string): Promise<Result<boolean>>;
  /** 主进程开多选视窗；取消时回 { ok: false, code: 'CANCELLED' }。 */
  pick(): Promise<Result<AttachmentRef[]>>;
  /** 拖放／贴上的 File；路径只由 preload 取，页面造不出指向真实档案的 File。 */
  addFile(file: File): Promise<Result<AttachmentRef>>;
  /** 移除一个待送附件；重复移除回 { discarded: false }，不算错。 */
  discard(token: string): Promise<Result<{ discarded: boolean }>>;
  /** S482: 草稿箱里的附件还在等，把暂存时间往后延；少了任何一个就回 kept: false。 */
  keep?(tokens: string[]): Promise<Result<{ kept: boolean }>>;
  /** 读取讯息里图片附件的缩图 bytes（S72；手机端没有这个方法）；失败码可能是 INVALID/NOT_FOUND/NOT_IMAGE/TOO_LARGE/FORBIDDEN 等。 */
  image?(id: string): Promise<Result<{ mime: string; bytes: Uint8Array }>>;
  /** S250: 读取讯息里视频附件（mp4/webm/mov/m4v）的 bytes，走与 image 同一条附件读取路；失败码可能是 INVALID/NOT_FOUND/NOT_VIDEO/TOO_LARGE/FORBIDDEN/UNAVAILABLE。 */
  video?(id: string): Promise<Result<{ mime: string; bytes: Uint8Array }>>;
  /** 读取讯息里 HTML 附件的文字内容供沙箱 iframe 预览（S137；只放行 html/htm，失败一律 NOT_PREVIEW）。 */
  preview?(request: { id: string; ext: string }): Promise<Result<{ html: string }>>;
  /** 读取讯息里 Office 附件的纯文字分段（S155；只放行 docx/xlsx/pptx，失败一律 NOT_PREVIEW）。 */
  previewOffice?(request: { id: string; ext: string }): Promise<Result<OfficePreviewData>>;
  /** S169: 把一张工作表存成 PNG（主进程隐藏窗口渲染＋存盘对话框；取消回 CANCELLED）。 */
  tableImageSave?(request: TableImageRequest): Promise<TableImageResult>;
  /** S169: 把一张工作表画成 PNG 放进剪贴板。 */
  tableImageCopy?(request: TableImageRequest): Promise<TableImageResult>;
}

// In-memory override for demo / preview / tests (same pattern as lib/stt.ts).
let override: AttachmentBridge | null = null;

export function setAttachmentBridge(bridge: AttachmentBridge | null): void {
  override = bridge;
}

/** The preload bridge when running on desktop, else the override, else null. */
export function attachmentBridge(): AttachmentBridge | null {
  return override ?? (host() as { attachments?: AttachmentBridge } | undefined)?.attachments ?? null;
}

/** 一则讯息最多 5 个附件（与 limits.ts 的 MAX_ATTACHMENTS_PER_MESSAGE 一致）。 */
export const MAX_DRAFT_ATTACHMENTS = 5;

/** 主进程待送暂存的有效期（attachmentIpc.ts 的 PENDING_TTL_MS）：加入后 30 分钟，过时 token 会被清掉。 */
export const ATTACHMENT_TOKEN_TTL_MS = 30 * 60 * 1000;

/** 暂存里没有这个 token 时，svc:send 回的是固定码 UPLOAD_FAILED（不是 EXPIRED / INVALID）。 */
export const ATTACHMENT_EXPIRED_ERROR_CODE = 'UPLOAD_FAILED';

/** 输入框上的一颗附件：主进程给的 ref，加上本机的 TTL 记账。 */
export interface DraftAttachment extends AttachmentRef {
  /** 主进程的 30 分钟暂存已过（或送出被拒且时间已到）：这个 token 送不出去，只能重新选择。 */
  expired: boolean;
  /** 本机拿到这个 token 的时刻（与主进程 expiresAt 同一时基，只晚几毫秒）。 */
  addedAt: number;
}

/** localStorage 每个 scope 只记这些：没有 token，也没有路径。 */
export interface AttachmentRecord {
  name: string;
  ext: string;
  size: number;
  kind: AttachmentKind;
}

/* -------------------------------------------------------------------------- */
/* Small display helpers                                                      */
/* -------------------------------------------------------------------------- */

const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
// S250: the four video containers the Rust service and main-process whitelist accept.
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v']);
// S426: PDF is accepted; main-process reads its text via pdf.ts.
const PDF_EXTS = new Set(['pdf']);
const HTML_PREVIEW_EXTS = new Set(['html', 'htm']);

/** 可以打开沙箱预览的 HTML 附件（S137 只做 html/htm）。 */
export function isHtmlPreviewExt(ext: string): boolean {
  return HTML_PREVIEW_EXTS.has(ext.toLowerCase());
}

/** Lower-case extension without the dot, or '' when there is none. */
export function fileNameExt(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/** 文字／Office／图片／视频／PDF（图示用；真正的白名单在主进程）。 */
export function attachmentKindOf(name: string): AttachmentKind {
  const ext = fileNameExt(name);
  if (OFFICE_EXTS.has(ext)) return 'office';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (PDF_EXTS.has(ext)) return 'pdf';
  return 'text';
}

/** Human size: `820 B`, `3.4 KB`, `47 KB`, `1.5 MB`, `20 MB`. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? trimZero(kb.toFixed(1)) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? trimZero(mb.toFixed(1)) : Math.round(mb)} MB`;
}

function trimZero(value: string): string {
  return value.replace(/\.0$/, '');
}

/**
 * Shorten a long file name in the middle, keeping the extension at the end
 * (`季度报告（终稿）…版2026.docx`). Never longer than `max` characters.
 */
export function middleTruncate(name: string, max = 26): string {
  const chars = Array.from(name);
  if (!(max >= 5) || chars.length <= max) return name;
  const keep = max - 1; // room for the ellipsis
  const ext = fileNameExt(name);
  const extLen = ext ? ext.length + 1 : 0;
  const tail = Math.min(keep - 1, Math.max(Math.floor(keep * 0.45), extLen));
  const head = keep - tail;
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`;
}

/* -------------------------------------------------------------------------- */
/* Error copy                                                                 */
/* -------------------------------------------------------------------------- */

const ERROR_KEYS: Record<string, MessageKey> = {
  TOO_MANY_ATTACHMENTS: 'attach.error.TOO_MANY_ATTACHMENTS',
  TOO_LARGE: 'attach.error.TOO_LARGE',
  TOTAL_LARGE: 'attach.error.TOTAL_LARGE',
  UNSUPPORTED_TYPE: 'attach.error.UNSUPPORTED_TYPE',
  CONTENT_MISMATCH: 'attach.error.CONTENT_MISMATCH',
  SYMLINK: 'attach.error.SYMLINK',
  NOT_FOUND: 'attach.error.NOT_FOUND',
  NOT_FILE: 'attach.error.NOT_FILE',
  UNREADABLE: 'attach.error.UNREADABLE',
  /** S426: PDFs that cannot be turned into text are reported before sending. */
  PDF_ENCRYPTED: 'attach.error.PDF_ENCRYPTED',
  PDF_CORRUPT: 'attach.error.PDF_CORRUPT',
  PDF_NO_TEXT: 'attach.error.PDF_NO_TEXT',
  /** S433: Office files (docx/xlsx/pptx) follow the same path as PDF. */
  OFFICE_ENCRYPTED: 'attach.error.OFFICE_ENCRYPTED',
  OFFICE_CORRUPT: 'attach.error.OFFICE_CORRUPT',
  OFFICE_NO_TEXT: 'attach.error.OFFICE_NO_TEXT',
  NAME_TOO_LONG: 'attach.error.NAME_TOO_LONG',
  PENDING_FULL: 'attach.error.PENDING_FULL',
  INVALID: 'attach.error.INVALID',
  FORBIDDEN: 'attach.error.FORBIDDEN',
  DIALOG_FAILED: 'attach.error.DIALOG_FAILED',
  DISPOSED: 'attach.error.DISPOSED',
  /** S96: a token's 30-minute stash TTL ran out mid-send; the chip flips to 「已过期，重新选择」. */
  EXPIRED: 'attach.expired',
};

/** Message key with plain-language copy for a main-process error code. */
export function attachmentErrorKey(code: string | null | undefined): MessageKey {
  if (!code) return 'attach.error.other';
  return Object.hasOwn(ERROR_KEYS, code) ? (ERROR_KEYS[code] ?? 'attach.error.other') : 'attach.error.other';
}

/* -------------------------------------------------------------------------- */
/* Attachments on messages (server payload -> chip shape)                     */
/* -------------------------------------------------------------------------- */

/** The fields of a server Attachment the chips need (protocol's Attachment fits). */
export interface AttachmentLike {
  id: string;
  name: string;
  bytes: number;
  kind: 'image' | 'file';
}

/** Convert a stored Attachment (message.attachments) to what AttachmentChips renders: ext from the name. */
export function attachmentToRef(attachment: AttachmentLike): AttachmentRef {
  return {
    token: attachment.id,
    name: attachment.name,
    ext: fileNameExt(attachment.name),
    size: attachment.bytes,
    kind: attachment.kind === 'image' ? 'image' : attachmentKindOf(attachment.name),
  };
}

/* -------------------------------------------------------------------------- */
/* Demo bridge (preview / tests)                                              */
/* -------------------------------------------------------------------------- */

const DEMO_FILES: Array<{ name: string; size: number }> = [
  { name: '会议记录 2026-12-17.docx', size: 48_320 },
  { name: '第三季预算表.xlsx', size: 1_572_864 },
  { name: '设计稿 首页.png', size: 2_310_000 },
  { name: '笔记.md', size: 3_480 },
  { name: '上线公告.html', size: 1_820 },
  // S250: 演示视频附件（demo-6 起循环取到），让演示对话也能看到播放图示。
  { name: '演示 录屏.mp4', size: 2_345_678 },
  // S426: 演示 PDF 附件（排在最后，不移动前面 token 对应的文件）。
  { name: '年度报告.pdf', size: 880_000 },
];

/** The demo file a `demo-N` token stands for (the mock service fakes message attachments with it). */
export function demoFileForToken(token: string): { name: string; size: number } {
  const match = /^demo-(\d+)$/.exec(token);
  const index = match ? Number(match[1]) : 0;
  const file = index > 0 ? DEMO_FILES[(index - 1) % DEMO_FILES.length] : undefined;
  return file ? { ...file } : { name: token, size: 1024 };
}

/** A 1×1 PNG (68 bytes) so demo image attachments can show a real thumbnail. */
const DEMO_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function demoImageBytes(): Uint8Array {
  const binary = atob(DEMO_PNG_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 自足的单页 HTML（无外部请求），demo 预览与测试用。 */
const DEMO_HTML_PREVIEW = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>上线公告</title>
<style>
  body { margin: 0; padding: 28px 32px; font: 15px/1.7 system-ui, "Segoe UI", sans-serif; color: #1f2937; background: #fff; }
  .tag { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #e0f2fe; color: #0369a1; font-size: 12px; font-weight: 600; }
  h1 { margin: 12px 0 8px; font-size: 22px; }
  p { margin: 0 0 10px; color: #374151; }
  ul { margin: 0; padding-left: 20px; color: #4b5563; }
</style>
</head>
<body>
  <span class="tag">版本 0.1.0</span>
  <h1>上线公告</h1>
  <p>这一版把「等你确认」的状态点带到了主画面、团队房和顶部栏，有需要你动手的审批、提问与待验收提交时，伙伴会显示等待状态。</p>
  <ul>
    <li>审批与提问照旧会出现在收件匣。</li>
    <li>待验收的提交计入等待数量。</li>
    <li>未连上的伙伴有等待时也会留在顶部栏。</li>
  </ul>
</body>
</html>
`;

/** Demo Office text (S155): matches the demo docx / xlsx files by extension. */
export function demoOfficePreview(ext: OfficePreviewExt): OfficePreviewData {
  if (ext === 'xlsx') {
    return {
      ext,
      sections: [
        {
          locator: { sheet: '总表' },
          rows: [
            ['科目', '预算（元）', '实际（元）', '差额'],
            ['人力', '320000', '308500', '-11500'],
            ['行销', '150000', '163200', '13200'],
            ['设备', '90000', '87400', '-2600'],
          ],
          truncated: false,
        },
        {
          locator: { sheet: '明细' },
          rows: [
            ['日期', '项目', '金额（元）'],
            ['2026-07-04', '云端主机', '12800'],
            ['2026-08-19', '设计外包', '24000'],
            ['2026-09-02', '展览摊位', '31500'],
          ],
          truncated: false,
        },
      ],
    };
  }
  if (ext === 'pptx') {
    return {
      ext,
      sections: [
        { locator: { slide: 1 }, text: '第三季回顾\n产品与工程团队\n2026 年 10 月' },
        { locator: { slide: 2 }, text: '重点成果\n- 等待状态点上线\n- 附件预览支援 Office\n- 手机端配对完成' },
      ],
    };
  }
  return {
    ext,
    sections: [
      {
        locator: { line: 1 },
        text: '会议记录 2026-12-17\n\n与会：产品、设计、工程\n\n一、上周进度\n- 等待状态点已上线，收件匣与顶部栏同步显示。\n- 手机端配对流程完成第一版。\n\n二、待决定\n- Office 附件预览先显示纯文字，不还原版面。\n- 进度通知只在主视窗不在前台时提醒。',
      },
    ],
  };
}

/** A browser-side stand-in for the preload bridge, for previews and tests. */
export function createDemoAttachments(): AttachmentBridge {
  let seq = 0;
  let next = 0;
  const makeRef = (name: string, size: number): AttachmentRef => ({
    token: `demo-${(seq += 1)}`,
    name,
    ext: fileNameExt(name),
    size,
    kind: attachmentKindOf(name),
  });
  return {
    async pick() {
      const sample = DEMO_FILES[next % DEMO_FILES.length] ?? { name: '笔记.md', size: 3_480 };
      next += 1;
      return { ok: true, data: [makeRef(sample.name, sample.size)] };
    },
    async addFile(file: File) {
      const name = file.name || '未命名.txt';
      return { ok: true, data: makeRef(name, typeof file.size === 'number' ? file.size : 0) };
    },
    async discard() {
      return { ok: true, data: { discarded: true } };
    },
    async image(id: string) {
      const file = demoFileForToken(id);
      if (attachmentKindOf(file.name) !== 'image') return { ok: false, code: 'NOT_IMAGE' };
      return { ok: true, data: { mime: 'image/png', bytes: demoImageBytes() } };
    },
    // S250: demo video bytes are a minimal ISO BMFF header (ftyp/isom) — enough for the preview
    // path in browser previews; it is not a decodable movie.
    async video(id: string) {
      const file = demoFileForToken(id);
      if (attachmentKindOf(file.name) !== 'video') return { ok: false, code: 'NOT_VIDEO' };
      const bytes = new Uint8Array(16);
      bytes.set([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00]);
      return { ok: true, data: { mime: 'video/mp4', bytes } };
    },
    async preview(request: { id: string; ext: string }) {
      if (!isHtmlPreviewExt(request.ext)) return { ok: false, code: 'NOT_PREVIEW' };
      return { ok: true, data: { html: DEMO_HTML_PREVIEW } };
    },
    async previewOffice(request: { id: string; ext: string }) {
      const ext = request.ext.toLowerCase();
      if (!isOfficePreviewExt(ext)) return { ok: false, code: 'NOT_PREVIEW' };
      return { ok: true, data: demoOfficePreview(ext) };
    },
    // S169: 浏览器 preview 没有主进程，假装存好了／复制好了，让画面流程走得通。
    async tableImageSave() {
      return { ok: true, data: null };
    },
    async tableImageCopy() {
      return { ok: true, data: null };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Per-scope localStorage records (S96, plan B)                               */
/* -------------------------------------------------------------------------- */

const RECORD_PREFIX = 'tellurion.attach.';
const RECORD_KINDS: readonly AttachmentKind[] = ['text', 'office', 'image', 'video'];

/** `home` / `ch-<channelId>` / `team-<teamId>-<partnerId>` — same keys as the text drafts. */
export function attachmentRecordKey(scope: string): string {
  return `${RECORD_PREFIX}${scope}`;
}

function isRecord(value: unknown): value is AttachmentRecord {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.name === 'string' &&
    v.name.length > 0 &&
    typeof v.ext === 'string' &&
    typeof v.size === 'number' &&
    Number.isFinite(v.size) &&
    v.size >= 0 &&
    typeof v.kind === 'string' &&
    (RECORD_KINDS as readonly string[]).includes(v.kind)
  );
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readRecords(storage: Storage | null, key: string | null): AttachmentRecord[] {
  if (!storage || !key) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecord).map((r) => ({ name: r.name, ext: r.ext, size: r.size, kind: r.kind }));
  } catch {
    return [];
  }
}

function writeRecords(storage: Storage | null, key: string | null, records: readonly AttachmentRecord[]): void {
  if (!storage || !key) return;
  try {
    if (records.length === 0) {
      storage.removeItem(key);
      return;
    }
    // Only the four metadata fields ever reach localStorage — never token, path or bytes.
    storage.setItem(
      key,
      JSON.stringify(records.map((r) => ({ name: r.name, ext: r.ext, size: r.size, kind: r.kind }))),
    );
  } catch {
    /* storage may be full or blocked: the in-memory list keeps working */
  }
}

function recordOf(item: AttachmentRef): AttachmentRecord {
  return { name: item.name, ext: item.ext, size: item.size, kind: item.kind };
}

/* -------------------------------------------------------------------------- */
/* Draft hook                                                                 */
/* -------------------------------------------------------------------------- */

export interface AttachmentDraft {
  /** Attachments currently hanging on the composer, in the order they were added. */
  items: DraftAttachment[];
  /** Last error code (map with attachmentErrorKey) or null. */
  error: string | null;
  /** Records from a previous run that have no chip yet (the 「上次有 N 个附件没送出」 notice). */
  unsent: AttachmentRecord[];
  /** Open the main-process picker (what the 附件 button calls). */
  pick(): Promise<void>;
  /** Add dropped / pasted files; anything past 5 is skipped with TOO_MANY_ATTACHMENTS. */
  addFiles(files: ArrayLike<File>): Promise<void>;
  /** Remove one attachment and tell main to discard its token. */
  remove(token: string): void;
  /** Remove everything and tell main to discard every token. */
  clear(): void;
  dismissError(): void;
  /** S96: re-open the native picker for an expired chip (drops its dead token first). */
  repick(token: string): Promise<void>;
  /** S96: clear the 「上次有 N 个附件没送出」 notice (「不用了」). */
  dismissUnsent(): void;
  /** S96: mark chips whose 30-minute token TTL is over as expired (also runs on a timer). */
  refreshExpiry(): void;
  /** S96: react to a failed send; true when the failure is a token that expired (chips flipped, error set). */
  handleSendFailure(code: string | null | undefined): boolean;
}

function discardQuietly(bridge: AttachmentBridge | null, tokens: string[]): void {
  if (!bridge || tokens.length === 0) return;
  for (const token of tokens) {
    try {
      void Promise.resolve(bridge.discard(token)).catch(() => undefined);
    } catch {
      /* a broken bridge must not break removing from the list */
    }
  }
}

export interface AttachmentDraftState {
  items: DraftAttachment[];
  error: string | null;
  unsent: AttachmentRecord[];
}

export interface AttachmentDraftOptions {
  /** Persistence key shared with the text draft (`home`, `ch-<channelId>`, `team-<teamId>-<partnerId>`). */
  scope?: string;
  /** Defaults to `window.localStorage` when available; tests can inject a fake. */
  storage?: Storage | null;
  /** Clock (ms); defaults to `Date.now`. */
  now?: () => number;
  /** Override the token TTL (tests); defaults to 30 minutes like main's stash. */
  ttlMs?: number;
}

/** One composer's attachment list, kept outside React so hidden screens and views keep it. */
export interface AttachmentDraftController extends AttachmentDraft {
  /** Clear the sent attachments after a successful send without calling discard (main already took the tokens). */
  take(): string[];
  subscribe(listener: () => void): () => void;
  getSnapshot(): AttachmentDraftState;
  /** Stop the expiry timer and drop listeners (test helper / scope store reset). */
  dispose(): void;
}

/** Send failures that can mean "main no longer knows this token" (S96: expired tokens come back as UPLOAD_FAILED). */
const EXPIRY_CODES = new Set(['UPLOAD_FAILED', 'EXPIRED', 'UNKNOWN_TOKEN', 'INVALID']);

/** Our addedAt is read a few ms after main's expiresAt, so a refusal within this window still counts as expired. */
const EXPIRY_SLOP_MS = 2_000;

/**
 * Creates the attachment state for one composer: at most 5, removing calls
 * the bridge's discard, errors are kept as main-process codes. Works with
 * whichever bridge `attachmentBridge()` returns at call time (override or
 * preload), so tests and previews only need `setAttachmentBridge`.
 */
export function createAttachmentDraftController(options: AttachmentDraftOptions = {}): AttachmentDraftController {
  const scope = options.scope ?? null;
  const storageKey = scope !== null ? attachmentRecordKey(scope) : null;
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? ATTACHMENT_TOKEN_TTL_MS;
  const listeners = new Set<() => void>();
  let state: AttachmentDraftState = { items: [], error: null, unsent: readRecords(storage, storageKey) };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const emit = (): void => {
    for (const listener of listeners) listener();
  };

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const persist = (): void => {
    if (!storageKey) return;
    // Unmatched old records plus the chips still on the composer: everything not yet sent.
    writeRecords(storage, storageKey, [...state.unsent, ...state.items.map(recordOf)]);
  };

  // Runs the timer at the earliest moment one of the chips reaches its TTL.
  const scheduleTimer = (): void => {
    clearTimer();
    let earliest = Infinity;
    for (const item of state.items) {
      if (!item.expired) earliest = Math.min(earliest, item.addedAt + ttlMs);
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.min(Math.max(0, earliest - now()), 2_147_000_000);
    timer = setTimeout(() => {
      timer = null;
      expireDue(0);
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  const commit = (next: DraftAttachment[], unsent: AttachmentRecord[] = state.unsent): void => {
    state = { ...state, items: next, unsent };
    persist();
    scheduleTimer();
    emit();
  };

  const setError = (next: string | null): void => {
    if (state.error === next) return;
    state = { ...state, error: next };
    emit();
  };

  // Chips whose 30-minute token TTL is over become `expired` (once, then they stay that way).
  const expireDue = (slopMs: number): boolean => {
    const at = now();
    let changed = false;
    const next = state.items.map((item) => {
      if (item.expired || at + slopMs < item.addedAt + ttlMs) return item;
      changed = true;
      return { ...item, expired: true };
    });
    if (!changed) return false;
    state = { ...state, items: next };
    scheduleTimer();
    emit();
    return true;
  };

  const refreshExpiry = (): void => {
    expireDue(0);
  };

  // New chips that match an older unattached record (by name + size) take its place in the notice.
  const dropMatched = (unsent: AttachmentRecord[], added: readonly AttachmentRef[]): AttachmentRecord[] => {
    const rest = [...unsent];
    for (const ref of added) {
      const at = rest.findIndex((r) => r.name === ref.name && r.size === ref.size);
      if (at >= 0) rest.splice(at, 1);
    }
    return rest;
  };

  const toDraft = (ref: AttachmentRef): DraftAttachment => ({ ...ref, addedAt: now(), expired: false });

  const addFiles = async (files: ArrayLike<File>): Promise<void> => {
    const bridge = attachmentBridge();
    const list = Array.from(files);
    if (!bridge || list.length === 0) return;
    let firstError: string | null = null;
    for (const file of list) {
      if (state.items.length >= MAX_DRAFT_ATTACHMENTS) {
        firstError ??= 'TOO_MANY_ATTACHMENTS';
        continue;
      }
      let result: Result<AttachmentRef>;
      try {
        result = await bridge.addFile(file);
      } catch {
        result = { ok: false, code: 'ERROR' };
      }
      if (result.ok) {
        const item = toDraft(result.data);
        commit([...state.items, item], dropMatched(state.unsent, [item]));
      } else {
        firstError ??= result.code;
      }
    }
    setError(firstError);
  };

  const pick = async (): Promise<void> => {
    const bridge = attachmentBridge();
    if (!bridge) return;
    let result: Result<AttachmentRef[]>;
    try {
      result = await bridge.pick();
    } catch {
      result = { ok: false, code: 'ERROR' };
    }
    if (!result.ok) {
      setError(result.code === 'CANCELLED' ? null : result.code);
      return;
    }
    const room = Math.max(0, MAX_DRAFT_ATTACHMENTS - state.items.length);
    const accepted = result.data.slice(0, room).map(toDraft);
    const overflow = result.data.slice(room);
    if (accepted.length > 0) commit([...state.items, ...accepted], dropMatched(state.unsent, accepted));
    if (overflow.length > 0) discardQuietly(bridge, overflow.map((ref) => ref.token));
    setError(overflow.length > 0 ? 'TOO_MANY_ATTACHMENTS' : null);
  };

  const remove = (token: string): void => {
    if (!state.items.some((item) => item.token === token)) return;
    commit(state.items.filter((item) => item.token !== token));
    discardQuietly(attachmentBridge(), [token]);
  };

  const clear = (): void => {
    const tokens = state.items.map((item) => item.token);
    commit([]);
    discardQuietly(attachmentBridge(), tokens);
  };

  const take = (): string[] => {
    // Only the live chips were sent; expired ones were left out and stay on screen to be re-picked.
    const sent = state.items.filter((item) => !item.expired);
    const remaining = state.items.filter((item) => item.expired);
    if (sent.length > 0 || state.error !== null) {
      state = { ...state, items: remaining, error: null };
      persist();
      scheduleTimer();
      emit();
    }
    return sent.map((item) => item.token);
  };

  const dismissError = (): void => setError(null);

  const repick = async (token: string): Promise<void> => {
    if (!state.items.some((item) => item.token === token)) return;
    commit(state.items.filter((item) => item.token !== token));
    discardQuietly(attachmentBridge(), [token]);
    setError(null);
    await pick();
  };

  const dismissUnsent = (): void => {
    if (state.unsent.length === 0) return;
    state = { ...state, unsent: [] };
    persist();
    emit();
  };

  const handleSendFailure = (code: string | null | undefined): boolean => {
    if (!code || !EXPIRY_CODES.has(code)) return false;
    // Main's stash is pruned at 30 minutes; a token refusal right at/after that mark means expiry.
    if (!expireDue(EXPIRY_SLOP_MS)) return false;
    setError('EXPIRED');
    return true;
  };

  const dispose = (): void => {
    clearTimer();
    listeners.clear();
  };

  scheduleTimer();

  return {
    get items() {
      return state.items;
    },
    get error() {
      return state.error;
    },
    get unsent() {
      return state.unsent;
    },
    pick,
    addFiles,
    remove,
    clear,
    dismissError,
    repick,
    dismissUnsent,
    refreshExpiry,
    handleSendFailure,
    take,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return state;
    },
    dispose,
  };
}

/**
 * Hook around one controller. Without an argument the component owns its
 * controller; passing one (the shared per-scope controller from
 * lib/attachmentScopes) lets the list survive screen / view switches.
 */
export function useAttachmentDraft(controller?: AttachmentDraftController): AttachmentDraftController {
  const own = useRef<AttachmentDraftController | null>(null);
  if (!controller && own.current === null) own.current = createAttachmentDraftController();
  const active = controller ?? own.current!;
  useSyncExternalStore(active.subscribe, active.getSnapshot, active.getSnapshot);
  return active;
}
