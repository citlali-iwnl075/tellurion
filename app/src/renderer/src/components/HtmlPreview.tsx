import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { attachmentBridge, type AttachmentRef } from '@/lib/attachments';

// 讯息里 HTML 附件的沙箱预览（S137）。
// - 只有 html/htm 附件、而且桥接有 preview 方法（桌面版）时才出现「预览」按钮。
// - 弹窗走 portal；标题是文件名；内容用 iframe srcDoc 显示，sandbox 只给
//   allow-scripts（不给 same-origin / popups / top-navigation / forms），
//   referrerPolicy="no-referrer"。
// - Esc / 点背景 / × 关闭，焦点回到「预览」按钮。
// - 读取中不显示内容；失败只留一行「打不开这个文件」，不加说明句。

type Phase = { kind: 'loading' } | { kind: 'ready'; html: string } | { kind: 'error' };

export function AttachmentHtmlPreview({ item }: { item: AttachmentRef }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const ticketRef = useRef(0);

  const close = useCallback(() => {
    ticketRef.current += 1;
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

  const start = () => {
    const bridge = attachmentBridge();
    const loader = bridge?.preview?.bind(bridge);
    if (!loader) return;
    const ticket = ticketRef.current + 1;
    ticketRef.current = ticket;
    setPhase({ kind: 'loading' });
    setOpen(true);
    void loader({ id: item.token, ext: item.ext })
      .then((result) => {
        if (ticketRef.current !== ticket) return;
        if (result.ok && result.data && typeof result.data.html === 'string') {
          setPhase({ kind: 'ready', html: result.data.html });
        } else {
          setPhase({ kind: 'error' });
        }
      })
      .catch(() => {
        if (ticketRef.current !== ticket) return;
        setPhase({ kind: 'error' });
      });
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="att-chip-preview"
        aria-label={`${t('attach.preview')} ${item.name}`}
        onClick={start}
      >
        {t('attach.preview')}
      </button>
      {open
        ? createPortal(
            <div
              className="html-preview"
              role="dialog"
              aria-modal="true"
              aria-label={item.name}
              onClick={(e) => {
                if (e.target === e.currentTarget) close();
              }}
            >
              <div className="html-preview-box">
                <div className="html-preview-head">
                  <span className="html-preview-title" title={item.name}>
                    {item.name}
                  </span>
                  <button
                    ref={closeRef}
                    type="button"
                    className="html-preview-close"
                    aria-label={t('common.close')}
                    onClick={close}
                  >
                    ×
                  </button>
                </div>
                <div className="html-preview-body">
                  {phase.kind === 'error' ? (
                    <p className="html-preview-error" role="alert">
                      {t('attach.previewFailed')}
                    </p>
                  ) : phase.kind === 'ready' ? (
                    <iframe
                      className="html-preview-src"
                      title={item.name}
                      sandbox="allow-scripts"
                      referrerPolicy="no-referrer"
                      srcDoc={phase.html}
                    />
                  ) : null}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
