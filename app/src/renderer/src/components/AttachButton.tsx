import { useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent } from 'react';
import { useI18n } from '@/i18n';
import { attachmentBridge } from '@/lib/attachments';

// 「附件」按钮 + 输入框的拖放／贴上档案 hook（S61）。
// 按钮文字跟首页那颗一样（home.attach = 「附件」），不随状态改字；忙碌时只 disabled。

export interface AttachButtonProps {
  /** What the press does — normally `draft.pick` (which calls `bridge.pick()`). */
  onPick: () => void | Promise<void>;
  disabled?: boolean;
  className?: string;
}

export function AttachButton({ onPick, disabled, className }: AttachButtonProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const bridge = attachmentBridge();
  // No preload bridge (plain browser / phone web view): nothing to show.
  if (!bridge) return null;
  const press = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await onPick();
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      className={className ?? 'btn ghost sm att-button'}
      disabled={disabled === true || busy}
      onClick={() => void press()}
    >
      {t('home.attach')}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* useFileDrop                                                                */
/* -------------------------------------------------------------------------- */

export interface FileDropHandlers {
  onDragEnter: (event: ReactDragEvent<HTMLElement>) => void;
  onDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  onDragLeave: (event: ReactDragEvent<HTMLElement>) => void;
  onDrop: (event: ReactDragEvent<HTMLElement>) => void;
  onPaste: (event: ReactClipboardEvent<HTMLElement>) => void;
}

export interface FileDrop {
  /** True while files are dragged over the target (for a drop highlight). */
  dragging: boolean;
  /** Spread on the textarea / composer wrapper: `<div {...dropProps} className={dragging ? 'att-drop-over' : ''}>`. */
  dropProps: FileDropHandlers;
}

function dragHasFiles(event: ReactDragEvent<HTMLElement>): boolean {
  const transfer = event.dataTransfer;
  if (!transfer) return false;
  const types = transfer.types;
  if (types) {
    for (const type of Array.from(types)) {
      if (type === 'Files') return true;
    }
  }
  // Tests (jsdom) and some hosts hand over only `files`.
  return (transfer.files?.length ?? 0) > 0;
}

/**
 * Drag & drop and paste-to-attach for a composer. Only real files are picked
 * up: dropping text keeps the browser default, pasting text is untouched, and
 * only a paste that carries files (e.g. a screenshot) is intercepted.
 *
 * Usage:
 *   const draft = useAttachmentDraft();
 *   const { dragging, dropProps } = useFileDrop(draft.addFiles);
 *   <div className={dragging ? 'att-drop-over' : undefined} {...dropProps}> ... </div>
 */
export function useFileDrop(onFiles: (files: File[]) => void | Promise<void>): FileDrop {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const latest = useRef(onFiles);
  latest.current = onFiles;

  const deliver = (files: File[]): void => {
    if (files.length === 0) return;
    try {
      void Promise.resolve(latest.current(files)).catch(() => undefined);
    } catch {
      /* errors are reported by the draft hook, not here */
    }
  };

  const dropProps: FileDropHandlers = {
    onDragEnter: (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      try {
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      } catch {
        /* dropEffect is read-only in some environments */
      }
    },
    onDragLeave: (event) => {
      if (!dragHasFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    onDrop: (event) => {
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
      deliver(files);
    },
    onPaste: (event) => {
      const files = filesFromClipboard(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      deliver(files);
    },
  };

  return { dragging, dropProps };
}

/**
 * S348: Ctrl+V images. A Windows screenshot (or "copy image") lands in
 * `clipboardData.items` as kind 'file' and often leaves `clipboardData.files`
 * empty; reading `files` alone silently dropped the image and let the paste
 * fall through. Prefer `items` (kind 'file' → getAsFile) and fall back to
 * `files` when the environment only exposes that. Pure-text clipboards yield
 * no files, so the textarea keeps pasting text as before.
 */
export function filesFromClipboard(data: Pick<DataTransfer, 'items' | 'files'> | null | undefined): File[] {
  if (!data) return [];
  const out: File[] = [];
  const items = data.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || item.kind !== 'file') continue;
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (file) out.push(file);
    }
  }
  if (out.length === 0 && data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i += 1) {
      const file = data.files[i];
      if (file) out.push(file);
    }
  }
  return out;
}
