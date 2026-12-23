import { useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { DirectActivity, Message } from '../../../../../protocol/index';
import { interruptReason, interruptedByPerson, type InterruptReason } from '@/lib/activity';
import { dismissResendNotice, interruptedSendOf, isResendDismissed, resentSendOf, wasUserStopped } from '@/lib/interruptedResend';
import type { Result } from '@/lib/service';
import { MAX_RECIPIENTS } from '../../../shared/recipientLimit';
import { ResendNotice } from './ResendNotice';

type Column = { direct: string; partner: string };
export interface InterruptedRun { runId: string; partnerId: string; messageId: string; reason: InterruptReason }

/** Runs nobody stopped on purpose whose starting message is still on screen. */
export function continuable(activities: readonly (DirectActivity | null | undefined)[], messages: readonly Message[], column?: Column): InterruptedRun[] {
  // Queued work dropped by the service is listed next to the run the lane shows.
  const stopped = activities.flatMap((a) => !a ? [] : [
    ...(a.queued > 0 ? [] : [a]),
    ...(a.interruptions ?? []).filter((x) => x.runId !== a.runId)
      .map((x): DirectActivity => ({ ...a, phase: 'interrupted', runId: x.runId, messageId: x.messageId, steps: x.steps })),
  ]);
  return stopped.flatMap((a) => {
    if (a.phase !== 'interrupted' || !a.runId || !a.messageId) return [];
    const reason = interruptReason(a);
    if (interruptedByPerson(reason) || (reason === 'unknown' && wasUserStopped(a.messageId))) return [];
    if (isResendDismissed('run:' + a.runId) || !messages.some((m) => m.id === a.messageId)) return [];
    // The user already sent the same words again.
    const own = interruptedSendOf(a, messages);
    if (own && resentSendOf(own, messages, column)) return [];
    return [{ runId: a.runId, partnerId: a.partnerId, messageId: a.messageId, reason }];
  }).slice(0, MAX_RECIPIENTS);
}

/**
 * S410: says why work stopped and lets the user carry on with one press. The press sends an
 * ordinary message to those partners; nothing restarts by itself, because the stopped run may
 * already have changed files. Falls back to the S182 notice when only the text can be put back.
 */
export function InterruptedNotice({ activities, messages, column, hidden, nameOf, send, resend, onPutBack }: {
  activities: readonly (DirectActivity | null | undefined)[];
  messages: readonly Message[];
  column?: Column;
  /** Something is typed or being sent: stay out of the way. */
  hidden: boolean;
  nameOf: (partnerId: string) => string;
  send: (text: string, requestId: string, recipientIds: string[], replyToId: string | null) => Promise<Result<unknown>>;
  resend: { dismiss(): void } | null;
  onPutBack: () => void;
}) {
  const { t } = useI18n();
  const [, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // Keep the request id when a send fails, so pressing again cannot start the work twice.
  const request = useRef({ key: '', id: '' });
  const runs = hidden ? [] : continuable(activities, messages, column);
  if (runs.length === 0) return resend ? <ResendNotice onResend={onPutBack} onClose={resend.dismiss} /> : null;

  const close = () => {
    // `resend` arrives a moment after the notice: close its message too, or that notice pops up next.
    for (const run of runs) {
      dismissResendNotice('run:' + run.runId);
      dismissResendNotice(run.messageId);
    }
    resend?.dismiss();
    setFailed(false);
    refresh((n) => n + 1);
  };
  const carryOn = async () => {
    if (busy) return;
    const key = runs.map((r) => r.runId).sort().join('|');
    if (request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
    const sameMessage = runs.every((r) => r.messageId === runs[0].messageId);
    setBusy(true);
    setFailed(false);
    const result = await send(t('interrupted.continueText'), request.current.id, [...new Set(runs.map((r) => r.partnerId))],
      sameMessage ? runs[0].messageId : null).catch(() => ({ ok: false as const }));
    setBusy(false);
    if (result.ok) close();
    else setFailed(true);
  };
  const reasons = new Set(runs.map((r) => r.reason));
  const who = reasons.size === 1
    ? t('interrupted.notice', { names: [...new Set(runs.map((r) => nameOf(r.partnerId)))].join(', '), why: t(`interrupted.why.${runs[0].reason}`) })
    : runs.map((r) => t('interrupted.notice', { names: nameOf(r.partnerId), why: t(`interrupted.why.${r.reason}`) })).join(' ');
  return (
    <div className="resend-notice" role="status">
      <span className="resend-notice-text">
        {who}
        {failed ? <span className="composer-error" role="alert"> {t('interrupted.continueFailed')}</span> : null}
      </span>
      <button type="button" className="btn primary sm" disabled={busy} onClick={() => void carryOn()}>{t('interrupted.continue')}</button>
      {resend ? <button type="button" className="btn sm resend-notice-btn" disabled={busy} onClick={onPutBack}>{t('team.resend')}</button> : null}
      <button type="button" className="btn ghost sm resend-notice-close" aria-label={t('team.resendClose')} onClick={close}>×</button>
    </div>
  );
}
