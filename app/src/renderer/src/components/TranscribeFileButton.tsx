// 第 8 批 · 转写音档. Main opens the file picker and runs local Whisper over the whole file (S44);
// the page shows progress, lets the user stop, and then insert the text or save it as txt / srt.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { SttConsentDialog } from '@/components/VoiceButton';
import { clock, sttBridge, transcriptText, useSttStatus, type FileProgress, type FileTranscript, type SttBridge } from '@/lib/stt';
import { isMobileShell } from '@/lib/platform';

type Phase = { kind: 'idle' } | { kind: 'running'; progress: FileProgress | null } | { kind: 'done'; result: FileTranscript };

const ERRORS: Record<string, MessageKey> = {
  TOO_LARGE: 'transcribe.error.TOO_LARGE',
  INVALID: 'transcribe.error.INVALID',
  BUSY: 'transcribe.error.BUSY',
};
/** Outcomes the user caused and needs no words for. */
const QUIET = new Set(['CANCELLED']);

export function TranscribeFileButton({ onInsert, disabled }: { onInsert: (text: string) => void; disabled?: boolean }) {
  // S171 (#96): file transcription runs on the desktop's local Whisper; hidden in the phone shell.
  if (isMobileShell()) return null;
  const bridge = sttBridge();
  if (!bridge?.transcribeFile) return null;
  return <TranscribeFile bridge={bridge} onInsert={onInsert} disabled={disabled} />;
}

function TranscribeFile({ bridge, onInsert, disabled }: { bridge: SttBridge; onInsert: (text: string) => void; disabled?: boolean }) {
  const { t, locale } = useI18n();
  const { status, setStatus } = useSttStatus(bridge);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (phase.kind !== 'running' || !bridge.onFileProgress) return;
    return bridge.onFileProgress((progress) => setPhase((p) => (p.kind === 'running' ? { kind: 'running', progress } : p)));
  }, [bridge, phase.kind]);

  const start = async () => {
    setError(null);
    setSaved(null);
    if (!status || status.state !== 'ready' || status.modelFound === false) return setConsent(true);
    setPhase({ kind: 'running', progress: null });
    let r;
    try {
      r = await bridge.transcribeFile!(locale);
    } catch {
      r = { ok: false as const, code: 'ERROR' };
    }
    if (!alive.current) return;
    if (r.ok) return setPhase({ kind: 'done', result: r.data });
    setPhase({ kind: 'idle' });
    if (r.code === 'NOT_INSTALLED' || r.code === 'MODEL_MISSING') {
      // The status read earlier was stale; correct it so the dialog asks the right thing.
      if (status) setStatus(r.code === 'MODEL_MISSING' ? { ...status, modelFound: false } : { ...status, state: 'not-installed' });
      return setConsent(true);
    }
    if (!QUIET.has(r.code)) setError(t(ERRORS[r.code] ?? 'transcribe.error.other'));
  };

  const closeConsent = useCallback(() => setConsent(false), []);
  const close = useCallback(() => {
    setPhase({ kind: 'idle' });
    setSaved(null);
    setError(null);
  }, []);

  const save = async (format: 'txt' | 'srt') => {
    setError(null);
    setSaved(null);
    try {
      const r = await bridge.saveTranscript!(format);
      if (!alive.current) return;
      if (r.ok) setSaved(t('transcribe.saved', { path: r.data.path }));
      else if (!QUIET.has(r.code)) setError(t('transcribe.error.save'));
    } catch {
      if (alive.current) setError(t('transcribe.error.save'));
    }
  };

  return (
    <>
      <button
        type="button"
        className="btn ghost sm tf-open"
        disabled={disabled || !status || phase.kind === 'running'}
        onClick={() => void start()}
      >
        {t('transcribe.open')}
      </button>
      {error && phase.kind === 'idle' ? (
        <span className="composer-error tf-inline-error" role="alert">
          {error}
        </span>
      ) : null}
      {consent && status ? <SttConsentDialog bridge={bridge} status={status} onStatus={setStatus} onClose={closeConsent} /> : null}
      {phase.kind !== 'idle' ? (
        <TranscriptDialog
          phase={phase}
          error={error}
          saved={saved}
          onStop={() => void bridge.cancelFile?.().catch(() => undefined)}
          onSave={(f) => void save(f)}
          onInsert={(text) => {
            onInsert(text);
            close();
          }}
          onClose={close}
        />
      ) : null}
    </>
  );
}

function TranscriptDialog({
  phase,
  error,
  saved,
  onStop,
  onSave,
  onInsert,
  onClose,
}: {
  phase: Exclude<Phase, { kind: 'idle' }>;
  error: string | null;
  saved: string | null;
  onStop: () => void;
  onSave: (format: 'txt' | 'srt') => void;
  onInsert: (text: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const running = phase.kind === 'running';
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (running) onStop();
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [running, onStop, onClose]);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => !running && e.target === e.currentTarget && onClose()}>
      <div className="modal tf-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        {phase.kind === 'running' ? (
          <>
            <h2 id={titleId} className="modal-title">
              {t('transcribe.running')}
            </h2>
            <div className="stt-progress" role="status">
              <progress max={phase.progress?.total || 1} value={phase.progress?.done ?? 0} />
              <span>
                {phase.progress
                  ? t('transcribe.progress', { done: clock(phase.progress.done), total: clock(phase.progress.total) })
                  : t('transcribe.starting')}
              </span>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn" onClick={onStop}>
                {t('transcribe.stop')}
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id={titleId} className="modal-title">
              {phase.result.name}
            </h2>
            <p className="tf-meta">{t('transcribe.meta', { duration: clock(phase.result.durationSec), count: phase.result.segments.length })}</p>
            {phase.result.segments.length ? (
              <ol className="tf-lines">
                {phase.result.segments.map((s, i) => (
                  <li key={i}>
                    <span className="tf-time">{clock(s.start)}</span>
                    <span>{s.text.trim()}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="tf-meta">{t('transcribe.empty')}</p>
            )}
            {saved ? <p className="tf-ok tf-note">{saved}</p> : null}
            {error ? (
              <p className="composer-error tf-note" role="alert">
                {error}
              </p>
            ) : null}
            <div className="modal-actions tf-actions">
              {/* S86: two groups so narrow screens can put save buttons on row 1 (left) and close + insert on row 2 (right). */}
              <div className="tf-group tf-group-save">
                <button type="button" className="btn ghost sm" disabled={!phase.result.segments.length} onClick={() => onSave('txt')}>
                  {t('transcribe.saveTxt')}
                </button>
                <button type="button" className="btn ghost sm" disabled={!phase.result.segments.length} onClick={() => onSave('srt')}>
                  {t('transcribe.saveSrt')}
                </button>
              </div>
              <span className="tf-spacer" />
              <div className="tf-group tf-group-close">
                <button type="button" className="btn sm" onClick={onClose}>
                  {t('transcribe.close')}
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={!phase.result.segments.length}
                  onClick={() => onInsert(transcriptText(phase.result))}
                >
                  {t('transcribe.insert')}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
