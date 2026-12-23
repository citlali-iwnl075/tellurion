// S162 (#42): share preview dialog — poster preview, light/dark template, two toggles, and
// 「保存图片」「复制图片」「复制文字」 with an inline notice next to the buttons (no toast).

import { useCallback, useEffect, useRef, useState } from 'react';
import { ShareCard } from '@/components/ShareCard';
import { useI18n } from '@/i18n';
import { host } from '@/lib/host';
import type { ShareDialogContent } from '@/lib/shareCard';
import {
  SHARE_CARD_WIDTH,
  type ShareCardBridge,
  type ShareCardOptions,
  type ShareCardResult,
  type ShareCardTheme,
} from '../../../shared/shareCard';

export interface ShareDialogProps {
  content: ShareDialogContent;
  /** Template shown first: follows the app theme when the dialog opens. */
  initialTheme: ShareCardTheme;
  onClose: () => void;
}

type Busy = 'save' | 'copyImage' | 'copyText' | null;
type Notice = 'saved' | 'copied' | 'failed' | 'tooLong' | null;

const NOTICE_MS = 2200;
const PREVIEW_PAD = 24;

export function ShareDialog({ content, initialTheme, onClose }: ShareDialogProps) {
  const { t } = useI18n();
  const [theme, setTheme] = useState<ShareCardTheme>(initialTheme);
  const [showQuestion, setShowQuestion] = useState(true);
  const [showProcess, setShowProcess] = useState(true);
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const previewRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // The poster is always 390 CSS px wide; on narrow windows (phone width) the preview is scaled
  // down to fit instead of scrolling sideways.
  const [fit, setFit] = useState<{ scale: number; height: number }>({ scale: 1, height: 0 });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const measure = () => {
      const box = previewRef.current;
      const card = cardRef.current;
      const avail = box ? box.clientWidth - PREVIEW_PAD : 0;
      const scale = avail > 0 ? Math.min(1, avail / SHARE_CARD_WIDTH) : 1;
      const height = card ? card.offsetHeight : 0;
      setFit((prev) => (prev.scale === scale && prev.height === height ? prev : { scale, height }));
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro) {
      if (previewRef.current) ro.observe(previewRef.current);
      if (cardRef.current) ro.observe(cardRef.current);
    }
    window.addEventListener('resize', measure);
    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [theme, showQuestion, showProcess]);

  const flash = useCallback((kind: Exclude<Notice, null>) => {
    if (timer.current !== null) clearTimeout(timer.current);
    setNotice(kind);
    timer.current = setTimeout(() => {
      timer.current = null;
      if (alive.current) setNotice(null);
    }, NOTICE_MS);
  }, []);

  const options: ShareCardOptions = { theme, showQuestion, showProcess };

  const run = useCallback(
    async (
      kind: Exclude<Busy, null>,
      call: (bridge: ShareCardBridge) => Promise<ShareCardResult>,
      success: Exclude<Notice, null>,
    ) => {
      if (busy !== null) return;
      const bridge = host()?.shareCard;
      if (!bridge) {
        flash('failed');
        return;
      }
      setBusy(kind);
      let res: ShareCardResult;
      try {
        res = await call(bridge);
      } catch {
        res = { ok: false, code: 'FAILED' };
      }
      if (!alive.current) return;
      setBusy(null);
      if (res.ok) flash(success);
      else if (res.code === 'TOO_LARGE') flash('tooLong');
      else if (res.code !== 'CANCELLED') flash('failed');
    },
    [busy, flash],
  );

  const onSave = () => void run('save', (b) => b.save(content.payload, options, content.fileName), 'saved');
  const onCopyImage = () => void run('copyImage', (b) => b.copyImage(content.payload, options), 'copied');
  const onCopyText = () => void run('copyText', (b) => b.copyText(content.text), 'copied');

  const noticeText =
    notice === 'saved'
      ? t('share.saved')
      : notice === 'copied'
        ? t('share.copied')
        : notice === 'tooLong'
          ? t('share.tooLong')
          : notice === 'failed'
            ? t('share.failed')
            : '';

  return (
    <div
      className="share-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="share-dlg" role="dialog" aria-modal="true" aria-labelledby="share-dlg-title">
        <div className="share-head">
          <span className="share-title" id="share-dlg-title">
            {t('share.title')}
          </span>
          <button type="button" className="btn ghost sm share-x" aria-label={t('common.close')} onClick={onClose} autoFocus>
            ✕
          </button>
        </div>
        <div className="share-preview" ref={previewRef}>
          <div
            className="share-preview-fit"
            style={{
              width: SHARE_CARD_WIDTH * fit.scale,
              height: fit.height > 0 ? fit.height * fit.scale : undefined,
            }}
          >
            <div
              className="share-preview-card"
              ref={cardRef}
              style={{ width: SHARE_CARD_WIDTH, transform: fit.scale < 1 ? `scale(${fit.scale})` : undefined }}
            >
              <ShareCard payload={content.payload} theme={theme} showQuestion={showQuestion} showProcess={showProcess} />
            </div>
          </div>
        </div>
        <div className="share-opts">
          <div className="share-seg" role="group">
            <button
              type="button"
              className={`share-seg-btn${theme === 'light' ? ' on' : ''}`}
              aria-pressed={theme === 'light'}
              onClick={() => setTheme('light')}
            >
              {t('share.themeLight')}
            </button>
            <button
              type="button"
              className={`share-seg-btn${theme === 'dark' ? ' on' : ''}`}
              aria-pressed={theme === 'dark'}
              onClick={() => setTheme('dark')}
            >
              {t('share.themeDark')}
            </button>
          </div>
          <label className="share-check">
            <input type="checkbox" checked={showQuestion} onChange={(e) => setShowQuestion(e.target.checked)} />
            <span>{t('share.showQuestion')}</span>
          </label>
          <label className="share-check">
            <input type="checkbox" checked={showProcess} onChange={(e) => setShowProcess(e.target.checked)} />
            <span>{t('share.showProcess')}</span>
          </label>
        </div>
        <div className="share-actions">
          <button type="button" className="btn primary sm" onClick={onSave} disabled={busy !== null}>
            {t('share.save')}
          </button>
          <button type="button" className="btn sm" onClick={onCopyImage} disabled={busy !== null}>
            {t('share.copyImage')}
          </button>
          <button type="button" className="btn sm" onClick={onCopyText} disabled={busy !== null}>
            {t('share.copyText')}
          </button>
          <span className={`share-notice${notice === 'failed' || notice === 'tooLong' ? ' is-failed' : ''}`} role="status" aria-live="polite">
            {noticeText}
          </span>
        </div>
      </div>
    </div>
  );
}
