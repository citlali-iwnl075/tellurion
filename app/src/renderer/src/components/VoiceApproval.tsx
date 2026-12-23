/**
 * S466: main-window side of voice control. One action, one decision: the frozen summary (and, for typing,
 * the exact text) is shown before it can be allowed. Nothing here talks to a cloud partner.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { VoiceApproval, VoiceControlBridge, VoiceOutcome } from '../../../shared/control/voiceControl';
import { useI18n } from '@/i18n';
import { useInputPreview } from '@/lib/inputPreview';
import { voiceControlBridge } from '@/lib/voiceTalk';
import '@/styles/voiceControl.css';

const DONE_MS = 4000;

function Card({ a, bridge, onClose }: { a: VoiceApproval; bridge: VoiceControlBridge; onClose: () => void }) {
  const { t } = useI18n();
  const titleId = useId();
  const deny = useRef<HTMLButtonElement>(null);
  const sent = useRef(false);
  const [busy, setBusy] = useState(false);
  const input = useInputPreview(a);
  const typing = a.operation === 'desktop_type';
  const mayAllow = !typing || input !== null;

  const act = async (allow: boolean) => {
    if (sent.current || (allow && (a.expiresAt <= Date.now() || (typing && !(input && input.until > Date.now()))))) return;
    sent.current = true;
    setBusy(true);
    // A refused receipt means the ticket is already gone; the outcome event says what happened.
    await bridge.decide(a.id, a.resourceVersion, allow).catch(() => false);
    onClose();
  };
  const actRef = useRef(act);
  actRef.current = act;
  useEffect(() => {
    // Enter right after speaking must not allow anything.
    deny.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      void actRef.current(false);
    };
    window.addEventListener('keydown', onKey);
    const timer = setTimeout(onClose, Math.max(0, a.expiresAt - Date.now()));
    return () => { window.removeEventListener('keydown', onKey); clearTimeout(timer); };
  }, [a, onClose]);

  return createPortal(
    <div className="modal-backdrop">
      <div className="modal voice-approval" role="alertdialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} className="modal-title">{t('voice.approval.title')}</h2>
        <span className="pill warn">{t(`team.asks.op.${a.operation}`)}</span>
        <p className="voice-summary">{a.summary}</p>
        {typing ? (input ? (
          <>
            <span className="voice-label">{t('team.asks.inputPreview')}</span>
            <pre className="voice-text"><bdi dir="auto">{input.text}</bdi></pre>
          </>
        ) : <span role="status" className="voice-label">{t('team.asks.noInputPreview')}</span>) : null}
        <div className="modal-actions">
          <button type="button" className="btn" ref={deny} disabled={busy} onClick={() => void act(false)}>{t('home.deny')}</button>
          <button type="button" className="btn primary" disabled={busy || !mayAllow} onClick={() => void act(true)}>{t('team.asks.allowOnce')}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function VoiceApprovalHost() {
  const { t } = useI18n();
  const bridge = voiceControlBridge();
  const [approval, setApproval] = useState<VoiceApproval | null>(null);
  const [outcome, setOutcome] = useState<VoiceOutcome | null>(null);
  const close = useRef(() => setApproval(null)).current;
  useEffect(() => {
    if (!bridge) return;
    const offs = [
      bridge.onApproval(next => {
        setApproval(next && next.expiresAt > Date.now() ? next : null);
        if (next) setOutcome(null);
      }),
      bridge.onOutcome(next => { setApproval(null); setOutcome(next); }),
    ];
    return () => offs.forEach(off => off());
  }, [bridge]);
  useEffect(() => {
    if (outcome !== 'done' && outcome !== 'cancelled') return;
    const timer = setTimeout(() => setOutcome(null), DONE_MS);
    return () => clearTimeout(timer);
  }, [outcome]);
  if (!bridge) return null;
  return (
    <>
      {approval ? <Card key={`${approval.id}:${approval.resourceVersion}`} a={approval} bridge={bridge} onClose={close} /> : null}
      {outcome ? (
        <aside className="rb-wrap">
          <div className="rb-card rb-session voice-outcome" role={outcome === 'unknown' ? 'alert' : 'status'} data-outcome={outcome}>
            <span>{t(`voice.outcome.${outcome}`)}</span>
            <button type="button" className="btn sm" onClick={() => setOutcome(null)}>{t('voice.outcome.close')}</button>
          </div>
        </aside>
      ) : null}
    </>
  );
}
