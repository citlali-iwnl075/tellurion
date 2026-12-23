import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { attachmentBridge, type AttachmentRef } from '@/lib/attachments';
import type { Result } from '@/lib/service';

// 讯息里视频附件的缩图（S250，照 AttachmentImage 的写法）。
// - 缩图位置不抽帧：只显示一个播放图示按钮。读取中先显示占位框；失败或桥接没有 video 方法：退回原本的 chip。
// - bytes 只从 `attachmentBridge().video(id)` 来（主进程 attachment:video → 服务端附件读取同一条路，不接受任意路径）。
// - 同一个 id 只读一次；卸载后留在 cache 里标成闲置（refs===0）可重用。
//   cache 超过 MAX_VIDEO_CACHE 项时从最旧的闲置项开始撤掉 objectURL；正在显示的（refs>0）永远不撤。
// - 点播放图示开弹窗，`<video controls>` 自己播放（不自动播放）；Esc / × 关闭，焦点回到缩图按钮。

export const MAX_VIDEO_CACHE = 8;

type VideoResult = { mime: string; bytes: Uint8Array };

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

/** While the cache has more than MAX_VIDEO_CACHE entries, evict the oldest idle ones (refs === 0). */
function trimIdle(): void {
  if (cache.size <= MAX_VIDEO_CACHE) return;
  for (const [key, entry] of cache) {
    if (cache.size <= MAX_VIDEO_CACHE) break;
    if (entry.refs > 0) continue;
    cache.delete(key);
    entry.evicted = true;
    revokeEntry(entry);
  }
}

function acquire(id: string, loader: (id: string) => Promise<Result<VideoResult>>): CacheEntry {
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
    let result: Result<VideoResult>;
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

/** Test helper: revoke and forget every cached video. */
export function clearAttachmentVideoCache(): void {
  for (const entry of cache.values()) {
    entry.evicted = true;
    revokeEntry(entry);
  }
  cache.clear();
}

/** Test helper: how many ids are currently cached. */
export function attachmentVideoCacheSize(): number {
  return cache.size;
}

export interface AttachmentVideoProps {
  item: AttachmentRef;
  /** Rendered when the video bytes cannot be read (failure); the normal chip content. */
  fallback: ReactNode;
}

export function AttachmentVideo({ item, fallback }: AttachmentVideoProps) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const bridge = attachmentBridge();
    const loader = bridge?.video?.bind(bridge);
    if (!loader) {
      setFailed(true);
      return;
    }
    let active = true;
    setFailed(false);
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

  if (failed) return <>{fallback}</>;
  if (!url) return <span className="att-thumb-loading" aria-hidden="true" />;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="att-video-btn"
        aria-label={t('attach.playVideo')}
        title={item.name}
        onClick={() => setOpen(true)}
      >
        <svg className="att-video-play" viewBox="0 0 48 48" width="44" height="44" aria-hidden="true">
          <circle cx="24" cy="24" r="22" fill="currentColor" opacity="0.22" />
          <path d="M19 14.5l16 9.5-16 9.5z" fill="currentColor" />
        </svg>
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
                {/* S250: user-controlled playback only — controls on, no autoPlay. */}
                <video className="att-lightbox-video" src={url} controls preload="metadata" />
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
