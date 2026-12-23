import { useState } from 'react';
import { useI18n } from '@/i18n';
import { middleTruncate, type AttachmentRecord } from '@/lib/attachments';

// S96（方案 B）：重开 App 后，这个输入框上次有附件没送出 —— 但 localStorage 只留了
// { name, ext, size, kind }，没有 token 也没有路径，所以只能「提示 + 让用户重新选择」。
// 不自动开对话框：两粒固定文字的按钮「重新选择」（开原生选择视窗）和「不用了」（清掉记录）。

const MAX_SHOWN_NAMES = 3;

export interface AttachmentUnsentNoticeProps {
  items: readonly AttachmentRecord[];
  /** 「重新选择」: open the native picker (matched by name + size, matched ones leave the notice). */
  onReselect: () => void | Promise<void>;
  /** 「不用了」: clear the stored records. */
  onDismiss: () => void;
}

export function AttachmentUnsentNotice({ items, onReselect, onDismiss }: AttachmentUnsentNoticeProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  if (items.length === 0) return null;
  const shown = items.slice(0, MAX_SHOWN_NAMES);
  const rest = items.length - shown.length;
  const reselect = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await onReselect();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="att-unsent" role="status">
      <div className="att-unsent-body">
        <span className="att-unsent-title">{t('attach.unsent', { count: items.length })}</span>
        <span className="att-unsent-names">
          {shown.map((item, index) => (
            <span key={`${item.name}-${item.size}-${index}`} className="att-unsent-item">
              {index > 0 ? (
                <span className="att-unsent-sep" aria-hidden="true">
                  {t('attach.nameSep')}
                </span>
              ) : null}
              <span className="att-unsent-name" title={item.name}>
                {middleTruncate(item.name, 26)}
              </span>
            </span>
          ))}
          {rest > 0 ? <span className="att-unsent-more">{t('attach.more', { count: rest })}</span> : null}
        </span>
      </div>
      <div className="att-unsent-actions">
        <button type="button" className="btn sm att-unsent-reselect" disabled={busy} onClick={() => void reselect()}>
          {t('attach.reselect')}
        </button>
        <button type="button" className="btn ghost sm att-unsent-dismiss" onClick={onDismiss}>
          {t('attach.dismiss')}
        </button>
      </div>
    </div>
  );
}
