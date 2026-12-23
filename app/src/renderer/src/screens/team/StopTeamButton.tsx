import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { serviceBridge, useTeamActivities } from '@/lib/service';
import { rememberUserStopped } from '@/lib/interruptedResend';
import type { DirectActivity } from '../../../../../../protocol/index';

/** S182 (#27): messages a stop is about to interrupt — the running one and the ones waiting. */
function stoppedMessageIds(a: DirectActivity | null | undefined): (string | null | undefined)[] {
  if (!a || !(a.phase === 'running' || a.phase === 'queued' || (a.queued ?? 0) > 0)) return [];
  return [a.messageId, ...(a.queue ?? []).map((q) => q.messageId)];
}

/**
 * S119: stop the whole team — a toolbar button plus a confirm dialog.
 * The button is only enabled while some partner in this room is replying or has messages waiting.
 * Stopping shows no toast: the partner status rows switch to "interrupted" on their own. A stop
 * that fails leaves one short sentence next to the button.
 *
 * S182 (#27): a run stopped here was stopped on purpose. Remember its message so reopening the
 * app never offers「可以重送」for it. `extraChannelIds` are the team's one-on-one lanes, which
 * stopTeam also interrupts but which this room's activity list does not show.
 */
export function StopTeamButton({ teamId, channelId, extraChannelIds = [] }: { teamId: string; channelId: string; extraChannelIds?: string[] }) {
  const { t } = useI18n();
  const activities = useTeamActivities(channelId);
  const busy = activities.some((a) => a.phase === 'running' || a.phase === 'queued' || (a.queued ?? 0) > 0);
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState(false);
  const openerRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  // Nothing left to stop (status moved on its own): drop the dialog.
  useEffect(() => {
    if (!busy) setOpen(false);
  }, [busy]);

  // Focus the confirm button while the dialog is up; Esc closes and hands focus back.
  useEffect(() => {
    if (!open) return;
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      openerRef.current?.focus();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open]);

  const close = () => {
    setOpen(false);
    openerRef.current?.focus();
  };

  const confirm = async () => {
    if (stopping) return;
    const bridge = serviceBridge();
    setFailed(false);
    if (!bridge?.stopTeam) {
      setOpen(false);
      setFailed(true);
      return;
    }
    setStopping(true);
    // S182 (#27): snapshot what is running/waiting right now (before the stop resolves).
    const stopped: (string | null | undefined)[] = activities.flatMap(stoppedMessageIds);
    const lanes = await Promise.all(
      extraChannelIds.map(async (id) => {
        try {
          const r = await bridge.activity?.(id);
          return r && r.ok ? r.data : null;
        } catch {
          return null;
        }
      }),
    );
    for (const lane of lanes) stopped.push(...stoppedMessageIds(lane));
    let ok = false;
    try {
      const r = await bridge.stopTeam(teamId);
      ok = r.ok;
    } catch {
      ok = false;
    }
    if (ok) rememberUserStopped(stopped);
    setStopping(false);
    setOpen(false);
    if (!ok) setFailed(true);
  };

  return (
    <span className="stop-team">
      <button
        ref={openerRef}
        type="button"
        className="btn danger-soft sm stop-team-btn"
        disabled={!busy || stopping}
        onClick={() => {
          setFailed(false);
          setOpen(true);
        }}
      >
        {t('team.stopAll')}
      </button>
      {failed ? (
        <span className="stop-team-err" role="alert">
          {t('team.stopFailed')}
        </span>
      ) : null}
      {open
        ? createPortal(
            <div
              className="modal-backdrop"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) close();
              }}
            >
              <div className="modal" role="dialog" aria-modal="true" aria-labelledby="stop-team-title">
                <h3 className="modal-title" id="stop-team-title">
                  {t('team.stopTitle')}
                </h3>
                <p className="stop-team-body">{t('team.stopBody')}</p>
                <div className="modal-actions">
                  <button type="button" className="btn ghost sm" onClick={close}>
                    {t('common.cancel')}
                  </button>
                  <button ref={confirmRef} type="button" className="btn danger sm" disabled={stopping} onClick={() => void confirm()}>
                    {t('team.stopAll')}
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
