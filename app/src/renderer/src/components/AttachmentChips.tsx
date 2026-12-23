import { useState } from 'react';
import { phoneFileName, PHONE_TRANSFER_BYTES } from '../../../shared/phone/files';
import { useI18n } from '@/i18n';
import { attachmentBridge, formatSize, isHtmlPreviewExt, isOfficePreviewExt, middleTruncate, type AttachmentKind, type AttachmentRef } from '@/lib/attachments';
import { AttachmentImage } from './AttachmentImage';
import { AttachmentVideo } from './AttachmentVideo';
import { AttachmentHtmlPreview } from './HtmlPreview';
import { AttachmentOfficePreview } from './OfficePreview';

// 输入框上方（以及讯息里只读）的附件列。图示是几个简单 SVG，按 kind 区分：
// text（文件＋文字行）、office（表格）、image（图片）、video（S250：播放三角）。不引入新图示套件。
// S96：token 过期的 chip（`expired: true`）把大小那行换成「已过期，重新选择」，点它重新开选择视窗。

function AttachmentTypeIcon({ kind }: { kind: AttachmentKind }) {
  if (kind === 'office') {
    return (
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.5" y="2.5" width="11" height="11" rx="1.6" />
        <path d="M2.5 6.2h11M2.5 9.9h11M6.3 2.5v11" />
      </svg>
    );
  }
  if (kind === 'image') {
    return (
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.6" />
        <circle cx="5.8" cy="6.6" r="1.1" />
        <path d="M3.4 11.9l3.2-3 2.2 1.9 1.8-1.5 2.9 2.5" />
      </svg>
    );
  }
  if (kind === 'video') {
    return (
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.6" />
        <path d="M6.6 6.1l3.6 1.9-3.6 1.9z" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2.4h5.2l2.8 2.8v8.4H4z" />
      <path d="M9 2.4v3h3" />
      <path d="M6 8.4h4M6 10.8h4" />
    </svg>
  );
}

/** A chip on the composer: AttachmentRef plus the optional S96 expired flag. */
export type AttachmentChipItem = AttachmentRef & { expired?: boolean };

export interface AttachmentChipsProps {
  items: readonly AttachmentChipItem[];
  /** When omitted the list is read-only (shown inside a message: no remove buttons). */
  onRemove?: (token: string) => void;
  /** S96: click on an expired chip's 「已过期，重新选择」 — re-open the picker for that chip. */
  onRepick?: (token: string) => void;
  className?: string;
}

function ChipContent({
  item,
  onRemove,
  onRepick,
}: {
  item: AttachmentChipItem;
  onRemove?: (token: string) => void;
  onRepick?: (token: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <span className="att-chip-icon" aria-hidden="true">
        <AttachmentTypeIcon kind={item.kind} />
      </span>
      <span className="att-chip-body">
        <span className="att-chip-name" title={item.name}>
          {middleTruncate(item.name, 26)}
        </span>
        {item.expired ? (
          onRepick ? (
            <button type="button" className="att-chip-expired-action" onClick={() => onRepick(item.token)}>
              {t('attach.expired')}
            </button>
          ) : (
            <span className="att-chip-expired-text">{t('attach.expired')}</span>
          )
        ) : (
          <span className="att-chip-size">{formatSize(item.size)}</span>
        )}
      </span>
      {onRemove ? (
        <button
          type="button"
          className="att-chip-remove"
          aria-label={t('attach.remove', { name: item.name })}
          onClick={() => onRemove(item.token)}
        >
          ×
        </button>
      ) : null}
    </>
  );
}

function SaveCopy({ item }: { item: AttachmentChipItem }) {
  const { t } = useI18n();
  const [state, setState] = useState<'idle' | 'saving' | 'failed' | 'done'>('idle');
  const copy = async () => {
    if (state === 'saving') return;
    setState('saving');
    try {
      const result = await attachmentBridge()?.saveCopy?.(item.token);
      setState(result?.ok ? result.data ? 'done' : 'idle' : 'failed');
    } catch { setState('failed'); }
  };
  return <span className="att-save">
    <button type="button" disabled={state === 'saving'} onClick={copy} aria-label={t('attach.copyName', { name: item.name })}>
      {t(state === 'saving' ? 'attach.saving' : state === 'done' ? 'attach.saved' : 'attach.copy')}
    </button>
    {state === 'failed' && <span role="alert">{t('attach.saveFailed')}</span>}
  </span>;
}

export function AttachmentChips({ items, onRemove, onRepick, className }: AttachmentChipsProps) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  const classes = ['att-chips', onRemove ? '' : 'att-chips-readonly', className ?? ''].filter(Boolean).join(' ');
  // 讯息里只读的图片附件：桥接有 image 方法就显示缩图，没有（例如手机）就照旧显示 chip。
  const canThumb = !onRemove && typeof attachmentBridge()?.image === 'function';
  // S250：讯息里只读的视频附件，桥接有 video 方法就显示播放图示卡片，没有就照旧显示 chip。
  const canVideoThumb = !onRemove && typeof attachmentBridge()?.video === 'function';
  // S137：讯息里只读的 html/htm 附件，桥接有 preview 方法才显示「预览」按钮。
  const canHtmlPreview = !onRemove && typeof attachmentBridge()?.preview === 'function';
  // S155 (#110)：讯息里只读的 docx/xlsx/pptx 附件，桥接有 previewOffice 方法才显示「预览」按钮。
  const canOfficePreview = !onRemove && typeof attachmentBridge()?.previewOffice === 'function';
  return (
    <ul className={classes} aria-label={t('attach.list')}>
      {items.map((item) => {
        const previewable = item.size <= 20 * 1024 * 1024;
        const save = !onRemove && !item.expired && item.size > 0 && item.size <= PHONE_TRANSFER_BYTES &&
          item.token.startsWith('att-') && attachmentBridge()?.saveCopy && phoneFileName(item.name)
          ? <SaveCopy item={item} /> : null;
        if (previewable && canThumb && item.kind === 'image' && !item.expired) {
          return (
            <li key={item.token} className="att-chip att-chip-thumb" data-kind={item.kind}>
              <AttachmentImage
                item={item}
                fallback={
                  <span className="att-chip-fallback">
                    <ChipContent item={item} />
                  </span>
                }
              />
              {save}
            </li>
          );
        }
        if (previewable && canVideoThumb && item.kind === 'video' && !item.expired) {
          return (
            <li key={item.token} className="att-chip att-chip-thumb" data-kind={item.kind}>
              <AttachmentVideo
                item={item}
                fallback={
                  <span className="att-chip-fallback">
                    <ChipContent item={item} />
                  </span>
                }
              />
              {save}
            </li>
          );
        }
        return (
          <li key={item.token} className={`att-chip${item.expired ? ' att-chip-expired' : ''}`} data-kind={item.kind} data-expired={item.expired ? 'true' : undefined}>
            <ChipContent item={item} onRemove={onRemove} onRepick={onRepick} />
            {save}
            {previewable && canHtmlPreview && !item.expired && isHtmlPreviewExt(item.ext) ? <AttachmentHtmlPreview item={item} /> : null}
            {previewable && canOfficePreview && !item.expired && isOfficePreviewExt(item.ext) ? <AttachmentOfficePreview item={item} /> : null}
          </li>
        );
      })}
    </ul>
  );
}
