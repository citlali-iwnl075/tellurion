import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { attachmentBridge, type AttachmentRef } from '@/lib/attachments';
import type { Result } from '@/lib/service';

// 讯息里图片附件的缩图（S72）。
// - 读取中：固定 160×120 的占位框；失败或桥接没有 image 方法：退回原本的 chip。
// - 同一个 id 只读一次；卸载后留在 cache 里标成闲置（refs===0）可重用。
//   cache 超过 50 项时从最旧的闲置项开始撤掉 objectURL；正在显示的（refs>0）永远不撤。
// - 点缩图开大图弹窗（portal），Esc / × 关闭，焦点回到缩图按钮。

export const MAX_IMAGE_CACHE = 50;

/** Natural-size images smaller than this are upscaled in the lightbox (pixelated) so they stay visible. */
export const LIGHTBOX_MIN_SIZE = 240;

type ImageResult = { mime: string; bytes: Uint8Array };

interface CacheEntry {
  url: string | null;
  promise: Promise<string | null>;
  refs: number;
  evicted: boolean;
}

const cache = new Map<string, CacheEntry>();

function revokeEntry(entry: CacheEntry): void {
  if (!entry.url) return;
  const url = entry.url;
  entry.url = null;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
}

function bytesToUrl(mime: string, bytes: Uint8Array): string {
  const copy = new Uint8Array(bytes);
  const blob = new Blob([copy.buffer as ArrayBuffer], { type: mime });
  return URL.createObjectURL(blob);
}

/** While the cache has more than MAX_IMAGE_CACHE entries, evict the oldest idle ones (refs === 0). */
function trimIdle(): void {
  if (cache.size <= MAX_IMAGE_CACHE) return;
  for (const [key, entry] of cache) {
    if (cache.size <= MAX_IMAGE_CACHE) break;
    if (entry.refs > 0) continue;
    cache.delete(key);
    entry.evicted = true;
    revokeEntry(entry);
  }
}

function acquire(id: string, loader: (id: string) => Promise<Result<ImageResult>>): CacheEntry {
  const existing = cache.get(id);
  if (existing) {
    existing.refs += 1;
    // Reusing an (idle) entry makes it the newest so "oldest idle" stays in true LRU order.
    cache.delete(id);
    cache.set(id, existing);
    return existing;
  }
  const entry: CacheEntry = { url: null, promise: Promise.resolve(null), refs: 1, evicted: false };
  entry.promise = (async () => {
    let result: Result<ImageResult>;
    try {
      result = await loader(id);
    } catch {
      result = { ok: false, code: 'ERROR' };
    }
    if (!result.ok || entry.evicted) return null;
    try {
      entry.url = bytesToUrl(result.data.mime, result.data.bytes);
    } catch {
      return null;
    }
    return entry.url;
  })();
  cache.set(id, entry);
  trimIdle();
  return entry;
}

function release(entry: CacheEntry): void {
  // Keep the entry cached (idle) so the same id can be reused without reloading.
  // Only idle entries are ever evicted, by trimIdle() when the cache is over its cap.
  if (entry.refs > 0) entry.refs -= 1;
}

/** Test helper: revoke and forget every cached thumbnail. */
export function clearAttachmentImageCache(): void {
  for (const entry of cache.values()) {
    entry.evicted = true;
    revokeEntry(entry);
  }
  cache.clear();
}

/** Test helper: how many ids are currently cached. */
export function attachmentImageCacheSize(): number {
  return cache.size;
}

export interface AttachmentImageProps {
  item: AttachmentRef;
  /** Rendered when the thumbnail cannot be shown (failure); the normal chip content. */
  fallback: ReactNode;
}

export function AttachmentImage({ item, fallback }: AttachmentImageProps) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const bridge = attachmentBridge();
    const loader = bridge?.image?.bind(bridge);
    if (!loader) {
      setFailed(true);
      return;
    }
    let active = true;
    setFailed(false);
    setNatural(null);
    const entry = acquire(item.token, loader);
    if (entry.url) {
      setUrl(entry.url);
    } else {
      setUrl(null);
      void entry.promise.then((next) => {
        if (!active) return;
        if (next) {
          setUrl(next);
        } else {
          setFailed(true);
        }
      });
    }
    return () => {
      active = false;
      release(entry);
    };
  }, [item.token]);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  if (failed || !url) {
    if (failed) return <>{fallback}</>;
    return <span className="att-thumb-loading" aria-hidden="true" />;
  }

  // Small images would show at their tiny natural size in the lightbox; upscale the longest side
  // to LIGHTBOX_MIN_SIZE (keeping the aspect ratio) and let CSS max-width/max-height clamp it.
  const longest = natural ? Math.max(natural.w, natural.h) : 0;
  const scale = longest > 0 && longest < LIGHTBOX_MIN_SIZE ? LIGHTBOX_MIN_SIZE / longest : 0;
  const lightboxStyle =
    scale > 0 && natural ? { width: Math.round(natural.w * scale), height: Math.round(natural.h * scale) } : undefined;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="att-thumb-btn"
        aria-label={t('attach.viewImage')}
        onClick={() => setOpen(true)}
      >
        <img className="att-thumb-img" src={url} alt={item.name} />
      </button>
      {open
        ? createPortal(
            <div
              className="att-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label={item.name}
              onClick={(e) => {
                if (e.target === e.currentTarget) close();
              }}
            >
              {/* S86: the close button is anchored to the image frame's top-right corner, not the window corner. */}
              <div
                className="att-lightbox-frame"
                onClick={(e) => {
                  if (e.target === e.currentTarget) close();
                }}
              >
                <button
                  ref={closeRef}
                  type="button"
                  className="att-lightbox-close"
                  aria-label={t('common.close')}
                  onClick={close}
                >
                  ×
                </button>
                <img
                  className={`att-lightbox-img${lightboxStyle ? ' att-lightbox-img-small' : ''}`}
                  src={url}
                  alt={item.name}
                  style={lightboxStyle}
                  onLoad={(e) => {
                    const el = e.currentTarget;
                    if (el.naturalWidth > 0 && el.naturalHeight > 0) setNatural({ w: el.naturalWidth, h: el.naturalHeight });
                  }}
                />
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
