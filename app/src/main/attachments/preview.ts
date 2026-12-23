/**
 * HTML preview check (S137): `attachment:preview` only hands back the text of
 * html / htm attachments. The raw bytes must be valid UTF-8, contain no NUL
 * byte and be at most MAX_PREVIEW_BYTES (20 MiB); everything else is
 * NOT_PREVIEW. Purely a content check: the renderer only ever receives the
 * decoded string and puts it into a sandboxed iframe (no same-origin).
 */
import { MAX_ATTACHMENT_BYTES } from './limits';

export const MAX_PREVIEW_BYTES = MAX_ATTACHMENT_BYTES;

export const PREVIEW_EXTS: readonly string[] = Object.freeze(['html', 'htm']);

export interface HtmlPreviewData {
  html: string;
}

export type HtmlPreviewResult = { ok: true; data: HtmlPreviewData } | { ok: false; code: 'NOT_PREVIEW' };

export function normalizePreviewExt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/^\./, '');
  if (normalized.length === 0 || normalized.length > 16) return null;
  return normalized;
}

/**
 * Lower-case extension without the dot of a service-side attachment name, or
 * '' when the name has none. Mirrors the renderer's `fileNameExt` (same
 * last-dot rule); used so the service name is authoritative for `attachment:preview`.
 */
export function fileNameExt(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

export function isPreviewExt(value: unknown): boolean {
  const ext = normalizePreviewExt(value);
  return ext !== null && PREVIEW_EXTS.includes(ext);
}

function isBytes(value: unknown): value is Uint8Array {
  // Cross-realm safe (jsdom tests hand over TextEncoder bytes from another realm).
  return value instanceof Uint8Array || Object.prototype.toString.call(value) === '[object Uint8Array]';
}

export function checkHtmlPreview(ext: unknown, raw: unknown): HtmlPreviewResult {
  const fail: HtmlPreviewResult = { ok: false, code: 'NOT_PREVIEW' };
  if (!isPreviewExt(ext)) return fail;
  if (!isBytes(raw)) return fail;
  if (raw.byteLength > MAX_PREVIEW_BYTES) return fail;
  for (let i = 0; i < raw.byteLength; i += 1) {
    if (raw[i] === 0) return fail;
  }
  let html: string;
  try {
    html = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return fail;
  }
  return { ok: true, data: { html } };
}
