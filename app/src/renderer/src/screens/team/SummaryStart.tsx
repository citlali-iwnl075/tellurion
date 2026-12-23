// S103: 「请伙伴总结」 in a team chat (research/summary-design.md §5.4).
// A fixed-text button above the composer opens a small picker of the current team members
// (default: the member who spoke last in this channel; otherwise the first member). Confirming
// calls svc:requestSummary(channelId, new requestId, partnerId, redo) — redo=true when the latest
// summary already covers the newest message of the round. While the request is in flight the
// buttons are disabled but their text never changes. Plain-language failures sit beside the
// button: NOTHING_TO_SUMMARIZE / SUMMARY_BUSY / anything else. An older bridge without
// requestSummary (or a service that answers 404 for the route) disables the button with a fixed
// note instead of breaking.

import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { Channel, Message } from '../../../../../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { useI18n } from '@/i18n';
import { PartnerBadge } from '@/components/Partner';
import { serviceBridge } from '@/lib/service';
import { newRequestId } from '@/lib/summary';
import { responderStatus, teamDisplayName } from '@/lib/teams';
import { responderModelLabel } from '@/lib/responderLabel';
import type { ResponderCurrent } from '../../../../shared/responder';
import type { Partner } from '@/mock/data';

/** The member who wrote the newest message from the team (skips the owner, the system and summaries). */
export function defaultSummaryPartner(members: Partner[], messages: Message[]): string {
  if (members.length === 0) return '';
  const ids = new Set(members.map((p) => p.id));
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === 'summary' || m.kind === 'summary_request') continue;
    if (ids.has(m.authorId)) return m.authorId;
  }
  return members[0].id;
}

/** True when the newest summary already ends at (or after) the newest message → a redo. */
export function isSummaryRedo(
  messages: Pick<Message, 'channelSeq'>[],
  summaries: { rangeEndSeq?: number }[] | null | undefined,
): boolean {
  const newest = summaries && summaries.length > 0 ? summaries[0] : null;
  if (!newest || typeof newest.rangeEndSeq !== 'number') return false;
  let lastSeq = 0;
  for (const m of messages) if (typeof m.channelSeq === 'number' && m.channelSeq > lastSeq) lastSeq = m.channelSeq;
  return lastSeq > 0 && lastSeq <= newest.rangeEndSeq;
}

export function SummaryStart({
  channel,
  channelId,
  members,
  messages,
  summaries,
}: {
  channel: Channel;
  channelId: string;
  members: Partner[];
  messages: Message[];
  summaries: { rangeEndSeq?: number }[] | null | undefined;
}) {
  const { t } = useI18n();
  const panelId = useId();
  // S159: the team's responder model is the default summarizer (picked === null); when the team
  // has turned it off ('off') only the human-selectable partners remain.
  const responderOn = (channel.responder ?? 'auto') !== 'off';
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(() => (responderOn ? null : defaultSummaryPartner(members, messages)));
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  // S159: which model "auto" would pick right now (only used to label the responder option).
  const [autoNow, setAutoNow] = useState<ResponderCurrent | null>(null);

  useEffect(() => {
    let alive = true;
    void responderStatus('auto')
      .then((res) => {
        if (alive && res.ok) setAutoNow(res.data);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [channel.responder]);

  // Keep the highlighted member valid when the team's members change (or the default is stale).
  useEffect(() => {
    if (picked === null) {
      if (responderOn) return;
      setPicked(defaultSummaryPartner(members, messages));
      return;
    }
    if (members.some((p) => p.id === picked)) return;
    setPicked(responderOn ? null : defaultSummaryPartner(members, messages));
  }, [members, messages, picked, responderOn]);

  // A bridge without requestSummary is an older host: disable with the fixed note.
  const bridge = serviceBridge();
  const hostSupports = typeof bridge?.requestSummary === 'function';
  const disabled = useDispatchBlocked() || unavailable || !hostSupports || (members.length === 0 && !responderOn);
  const redo = useMemo(() => isSummaryRedo(messages, summaries), [messages, summaries]);
  const responderTargetLabel = useMemo(() => {
    const chosen = channel.responder ?? 'auto';
    if (chosen === 'auto') {
      const now = autoNow && autoNow !== 'off' ? autoNow : null;
      if (!now) return t('summary.target.responder');
      const name = now === 'steps' ? t('team.responder.stepsName') : (responderModelLabel(now) ?? now);
      return t('summary.target.responderAuto', { name });
    }
    return t('summary.target.responderManual', { name: responderModelLabel(chosen) ?? chosen });
  }, [autoNow, channel.responder, t]);

  const toggle = useCallback(() => {
    if (disabled || busy) return;
    setErrorKey(null);
    setOpen((v) => {
      if (!v) setPicked(responderOn ? null : defaultSummaryPartner(members, messages));
      return !v;
    });
  }, [disabled, busy, members, messages, responderOn]);

  const confirm = useCallback(async () => {
    if (busy || disabled) return;
    if (picked === null ? !responderOn : !picked) return;
    const b = serviceBridge();
    const fn = b?.requestSummary;
    if (!fn) return;
    setBusy(true);
    setErrorKey(null);
    let res: Awaited<ReturnType<NonNullable<typeof fn>>>;
    try {
      // Exactly 4 arguments — the preload bridge enforces the arity. The responder is addressed
      // with the literal sentinel 'responder' (a partner id is never that string).
      res = await fn.call(b, channelId, newRequestId(), picked === null ? 'responder' : picked, redo);
    } catch {
      res = { ok: false, code: 'UNKNOWN' };
    }
    setBusy(false);
    if (res.ok) {
      setOpen(false);
      setErrorKey(null);
      return;
    }
    const status = (res as { status?: number }).status;
    const code = res.code;
    // An older service has no summaries route: 404 on this POST means "can't summarize here".
    if (code === 'NOT_FOUND' && status === 404) {
      setUnavailable(true);
      setOpen(false);
      return;
    }
    if (code === 'NOTHING_TO_SUMMARIZE') setErrorKey('summary.start.nothing');
    else if (code === 'SUMMARY_BUSY') setErrorKey('summary.start.busyError');
    else setErrorKey('summary.start.failed');
  }, [busy, disabled, picked, channelId, redo, responderOn]);

  const panelOpen = open && !disabled;
  return (
    <div className="summary-start">
      {panelOpen ? (
        <div id={panelId} className="summary-start-panel" role="group" aria-label={t('summary.start.title')}>
          <div className="summary-start-title">{t('summary.target.label')}</div>
          <div className="summary-start-members" role="radiogroup" aria-label={t('summary.start.title')}>
            {responderOn ? (
              <button
                key="responder"
                type="button"
                role="radio"
                aria-checked={picked === null}
                className={`summary-start-member summary-start-responder${picked === null ? ' is-picked' : ''}`}
                disabled={busy}
                onClick={() => {
                  setPicked(null);
                  setErrorKey(null);
                }}
              >
                {responderTargetLabel}
              </button>
            ) : null}
            {members.map((p) => {
              const on = picked === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className={`summary-start-member${on ? ' is-picked' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setPicked(p.id);
                    setErrorKey(null);
                  }}
                >
                  <PartnerBadge partner={p} /> {teamDisplayName(channel, p)}
                </button>
              );
            })}
          </div>
          <div className="summary-start-actions">
            <button
              type="button"
              className="btn primary sm summary-start-confirm"
              disabled={busy || (picked === null ? !responderOn : !picked)}
              aria-busy={busy ? true : undefined}
              onClick={() => void confirm()}
            >
              {t('summary.start.confirm')}
            </button>
            <button type="button" className="btn ghost sm summary-start-cancel" disabled={busy} onClick={() => setOpen(false)}>
              {t('summary.start.cancel')}
            </button>
          </div>
          {errorKey ? (
            <span className="summary-start-error" role="alert">
              {t(errorKey)}
            </span>
          ) : null}
        </div>
      ) : (
        <div className="summary-start-bar">
          <button
            type="button"
            className="btn ghost sm summary-start-toggle"
            aria-haspopup="true"
            aria-expanded={false}
            aria-controls={panelId}
            disabled={disabled || busy}
            aria-busy={busy ? true : undefined}
            onClick={toggle}
          >
            {t('summary.start')}
          </button>
          {unavailable || !hostSupports ? (
            <span className="summary-start-note">{t('summary.start.unavailable')}</span>
          ) : null}
          {errorKey ? (
            <span className="summary-start-error" role="alert">
              {t(errorKey)}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}
