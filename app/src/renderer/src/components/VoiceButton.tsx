// 第 8 批 · composer mic. First use asks before anything is downloaded (SttConsentDialog); after that a
// click records, a second click turns the recording into text on this computer and hands it back.

import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n, type Locale } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import {
  MicError,
  recorder,
  settle,
  sttBridge,
  useSttStatus,
  STT_MODEL_SIZE_MB,
  type Recording,
  type SttBridge,
  type SttStatus,
} from '@/lib/stt';
import { localDictation, localMic } from '@/lib/localDictation';
import { gb, isWorking, localModelsBridge } from '@/lib/localModels';
import { isMobileShell } from '@/lib/platform';
import { openSettingsSection } from '@/lib/settingsNav';
import type { LocalState } from '../../../shared/localModels';
import {
  ModelDownloadConfirm,
  ModelDownloadErrorText,
  ModelDownloadProgress,
  useModelDownloadFlow,
} from './VoiceModelDownload';

/** Long enough for a paragraph; a forgotten recording stops itself. */
export const MAX_RECORD_MS = 120_000;

const LANGUAGE: Record<Locale, string> = { 'zh-CN': 'zh', 'zh-TW': 'zh', en: 'en', ja: 'ja' };
const KNOWN_ERRORS = new Set(['MIC', 'EMPTY', 'NOT_IN_FOLDER', 'PYTHON_VERSION', 'MODEL_MISSING', 'NOT_INSTALLED', 'BUSY', 'STEP_FAILED', 'TIMEOUT']);
const errorKey = (code: string) => `voice.error.${KNOWN_ERRORS.has(code) ? code : 'other'}` as MessageKey;

type Phase = 'idle' | 'recording' | 'transcribing';

export interface VoiceButtonProps {
  onText: (text: string) => void;
  disabled?: boolean;
  /** S403: a window too small for the install dialog explains the missing setup itself. */
  onSetup?: () => void;
  /** S403: report an error (null = cleared) to the caller instead of showing it beside the button. */
  onError?: (key: MessageKey | null) => void;
}

export function VoiceButton(props: VoiceButtonProps) {
  // S171 (#96): local speech recognition is desktop-only; the phone shell has no mic button.
  if (isMobileShell()) return null;
  const bridge = sttBridge();
  if (!bridge) return null;
  return <VoiceControl bridge={bridge} {...props} />;
}

function VoiceControl({ bridge, onText, disabled, onSetup, onError }: VoiceButtonProps & { bridge: SttBridge }) {
  const { t, locale } = useI18n();
  const { status, setStatus } = useSttStatus(bridge);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setOwnError] = useState<string | null>(null);
  const [consent, setOwnConsent] = useState(false);
  const setError = (code: string | null) => (onError ? onError(code ? errorKey(code) : null) : setOwnError(code));
  const [offer, setOffer] = useState<LocalState | null>(null);
  const setConsent = (open: boolean) => (open && onSetup ? onSetup() : setOwnConsent(open));
  const [seconds, setSeconds] = useState(0);
  const local = useRef<Awaited<ReturnType<typeof localMic>>>(undefined);
  const checking = useRef(false);
  const rec = useRef<Recording | null>(null);
  const alive = useRef(true);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const phaseRef = useRef<Phase>('idle');
  phaseRef.current = phase;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      rec.current?.discard();
      rec.current = null;
      // Unmounting mid-transcription: the main process can stop the worker.
      if (!local.current && phaseRef.current === 'transcribing') void settle(() => bridge.cancel());
    };
  }, [bridge]);

  const finish = async () => {
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    setPhase('transcribing');
    let clip: { audio: Uint8Array; mime: string };
    try {
      clip = await r.stop();
    } catch {
      if (alive.current) {
        setPhase('idle');
        setError('MIC');
      }
      return;
    }
    const model = local.current;
    const res = await settle(() => model
      ? localDictation(model, clip.audio, () => alive.current)
      : bridge.transcribe(clip.audio, clip.mime, LANGUAGE[locale], locale));
    if (!alive.current) return;
    setPhase('idle');
    if (!res.ok) {
      // The model moved or was deleted since the status was read: ask for the folder.
      if (res.code === 'MODEL_MISSING') {
        setStatus((s) => (s ? { ...s, modelFound: false } : s));
        setConsent(true);
      } else setError(res.code);
      return;
    }
    const text = res.data.text.trim();
    if (!text) return setError('EMPTY');
    onTextRef.current(text);
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;

  useEffect(() => {
    if (phase !== 'recording') return;
    const started = Date.now();
    setSeconds(0);
    const tick = setInterval(() => {
      const ms = Date.now() - started;
      setSeconds(Math.floor(ms / 1000));
      if (ms >= MAX_RECORD_MS) void finishRef.current();
    }, 250);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      rec.current?.discard();
      rec.current = null;
      phaseRef.current = 'idle';
      setPhase('idle');
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearInterval(tick);
      window.removeEventListener('keydown', onKey);
    };
  }, [phase]);


  const click = async () => {
    setError(null);
    if (phase === 'recording') return void finish();
    if (phase !== 'idle' || !status || checking.current) return;
    const probe = localMic(LANGUAGE[locale]);
    local.current = undefined;
    if (probe) {
      checking.current = true;
      try { local.current = await probe; }
      finally { checking.current = false; }
    }
    if (!alive.current) return;
    if (!local.current && (status.state !== 'ready' || status.modelFound === false)) {
      // Nothing can listen yet. The local model covers dictation with one download, so offer it first;
      // a separate voice install already under way keeps its own dialog.
      if (!onSetup && status.state === 'not-installed' && LANGUAGE[locale] === 'zh') {
        checking.current = true;
        const found = await localModelsBridge()?.status().catch(() => null);
        checking.current = false;
        if (!alive.current) return;
        if (found?.ok && found.data.error !== 'UNSUPPORTED') return setOffer(found.data);
      }
      return setConsent(true);
    }
    phaseRef.current = 'recording';
    setPhase('recording');
    try {
      const r = await recorder()();
      // Unmounted, or Esc pressed while the microphone was still opening.
      if (!alive.current || phaseRef.current !== 'recording') return r.discard();
      rec.current = r;
    } catch (e) {
      if (!alive.current) return;
      setPhase('idle');
      setError(e instanceof MicError ? 'MIC' : 'other');
    }
  };

  const recording = phase === 'recording';
  const label = recording ? t('voice.stop') : t('voice.start');
  return (
    <span className="voice">
      <button
        type="button"
        className={`btn ghost sm voice-btn${recording ? ' on' : ''}${phase === 'transcribing' ? ' busy' : ''}`}
        aria-label={label}
        title={label}
        aria-pressed={recording}
        aria-busy={phase === 'transcribing'}
        disabled={disabled || phase === 'transcribing' || !status}
        onClick={() => void click()}
      >
        {recording ? <StopIcon /> : <MicIcon />}
        {recording ? <span className="voice-time">{`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}</span> : null}
        {phase === 'transcribing' ? <span className="voice-time">{t('voice.transcribingShort')}</span> : null}
      </button>
      {error ? (
        <span className="voice-error composer-error" role="alert">
          {t(errorKey(error))}
        </span>
      ) : null}
      {offer ? (
        <LocalVoiceOffer
          state={offer}
          onClose={() => setOffer(null)}
          onVoiceOnly={() => { setOffer(null); setConsent(true); }}
        />
      ) : null}
      {consent && status ? (
        <SttConsentDialog bridge={bridge} status={status} onStatus={setStatus} onClose={() => setConsent(false)} />
      ) : null}
    </span>
  );
}

/** S470: Chinese dictation comes with the local model, so the first click leads there. */
function LocalVoiceOffer({ state, onClose, onVoiceOnly }: { state: LocalState; onClose: () => void; onVoiceOnly: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const model = state.models.find((m) => m.recommended);
  // Nothing left to download (an engine problem) also belongs on the model's own page.
  const started = isWorking(state) || state.phase === 'paused' || !model?.downloadBytes;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal stt-dialog" role="dialog" aria-modal="true" aria-labelledby={id}>
        <h2 id={id} className="modal-title">{t(started ? 'voice.local.waitTitle' : 'voice.local.title')}</h2>
        <p className="stt-body">
          {started ? t('voice.local.wait') : t('voice.local.body', { gb: gb(model.downloadBytes) })}
        </p>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t('voice.cancel')}</button>
          {started ? null : <button type="button" className="btn" onClick={onVoiceOnly}>{t('voice.local.only')}</button>}
          <button type="button" className="btn primary" autoFocus onClick={() => { onClose(); openSettingsSection('localModel'); }}>
            {t('voice.local.open')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function SttConsentDialog({
  bridge,
  status,
  onStatus,
  onClose,
}: {
  bridge: SttBridge;
  status: SttStatus;
  onStatus: (s: SttStatus) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const flow = useModelDownloadFlow(bridge);
  const needsModel = status.state === 'ready' && status.modelFound === false;

  // Installed (and the model found) while the dialog was open: nothing left to ask.
  useEffect(() => {
    if (status.state === 'ready' && status.modelFound !== false) onClose();
  }, [status.state, status.modelFound, onClose]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const install = async () => {
    setFailure(null);
    setAsking(true);
    const r = await settle(() => bridge.install(true));
    setAsking(false);
    if (r.ok) onStatus(r.data);
    else setFailure(r.code);
  };
  const pickModel = async () => {
    setFailure(null);
    setAsking(true);
    const r = await settle(() => bridge.pickModelDir());
    setAsking(false);
    if (r.ok) onStatus(r.data);
    else if (r.code !== 'CANCELLED') setFailure(r.code === 'MODEL_MISSING' ? 'NOT_IN_FOLDER' : r.code);
  };
  const cancelInstall = async () => {
    await settle(() => bridge.cancelInstall());
    const r = await settle(() => bridge.status());
    if (r.ok) onStatus(r.data);
  };

  const installing = status.state === 'installing';
  const code = failure ?? (status.state === 'error' ? (status.error ?? 'other') : null);
  const step = status.progress;
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal stt-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} className="modal-title">
          {needsModel ? t('voice.modelTitle') : installing ? t('voice.installingTitle') : t('voice.consentTitle')}
        </h2>
        <p className="stt-body">
          {needsModel
            ? t('voice.modelBody', { mb: STT_MODEL_SIZE_MB })
            : t('voice.consentBody', { mb: Math.round(status.manifest.totalMB), packages: status.manifest.packages })}
        </p>
        {!needsModel && status.modelFound === false ? <p className="stt-body stt-note">{t('voice.modelNote')}</p> : null}
        {needsModel && flow.downloading && flow.download ? <ModelDownloadProgress download={flow.download} /> : null}
        {installing && step ? (
          <div className="stt-progress" role="status">
            <span>{t('voice.step', { step: step.step, total: step.total, name: t(`voice.stepName.${step.name}` as MessageKey) })}</span>
            <progress value={step.step - 1} max={step.total} />
          </div>
        ) : null}
        {needsModel && flow.failed && !flow.downloading ? <ModelDownloadErrorText code={flow.failed} /> : null}
        {code && !installing ? (
          <p className="composer-error" role="alert">
            {t(errorKey(code))}
          </p>
        ) : null}
        <div className="modal-actions">
          {installing ? (
            <button type="button" className="btn" onClick={() => void cancelInstall()}>
              {t('voice.cancelInstall')}
            </button>
          ) : needsModel && flow.downloading ? (
            <button type="button" className="btn" disabled={flow.busy} onClick={flow.cancelDownload}>
              {t('voiceModel.cancelDownload')}
            </button>
          ) : (
            <>
              <button type="button" className="btn" onClick={onClose}>
                {t('voice.cancel')}
              </button>
              {needsModel ? (
                <>
                  <button type="button" className="btn" disabled={asking} onClick={() => void pickModel()}>
                    {t('voice.pickModel')}
                  </button>
                  {flow.failed ? (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={flow.busy || !bridge.downloadModel}
                      onClick={flow.start}
                    >
                      {t('voice.retry')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={asking || flow.busy || !bridge.downloadModel}
                      onClick={flow.ask}
                    >
                      {t('voiceModel.download')}
                    </button>
                  )}
                </>
              ) : (
                <button type="button" className="btn primary" disabled={asking} onClick={() => void install()}>
                  {code ? t('voice.retry') : t('voice.install')}
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {needsModel && flow.confirming ? <ModelDownloadConfirm onConfirm={flow.start} onClose={flow.closeConfirm} /> : null}
    </div>,
    document.body,
  );
}

function MicIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
    </svg>
  );
}
function StopIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" />
    </svg>
  );
}
