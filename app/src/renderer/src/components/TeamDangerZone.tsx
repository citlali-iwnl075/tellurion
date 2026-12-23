// S325: bottom of 团队设置 — archive a team (hidden, can be restored from the home sidebar) or
// delete it for good after a confirm step. Files in the working folder and the partners stay.

import { useRef, useState } from 'react';
import type { Channel, DeletedTeam } from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import { deleteTeam, setTeamArchived } from '@/lib/teams';
import { serviceBridge } from '@/lib/service';

/** Permanent delete is on since S325b (exact clean-up, kept de-dup receipts, events, wider busy checks). */
export const TEAM_DELETE_ENABLED = true;
/** The seed team can't be archived or deleted (the service refuses it too). */
export const PROTECTED_TEAM_IDS: readonly string[] = ['home'];

type Step = 'idle' | 'confirm' | 'busy' | 'done';
type Problem = 'busy' | 'conflict' | 'failed';

function problemOf(code: string): Problem {
  if (code === 'TEAM_BUSY') return 'busy';
  if (code === 'REVISION_CONFLICT') return 'conflict';
  return 'failed';
}

export function TeamDangerZone({
  team,
  onClose,
  allowDelete = TEAM_DELETE_ENABLED,
}: {
  team: Channel;
  onClose: () => void;
  allowDelete?: boolean;
}) {
  const { t } = useI18n();
  const [step, setStep] = useState<Step>('idle');
  const [problem, setProblem] = useState<Problem | null>(null);
  const [result, setResult] = useState<DeletedTeam | null>(null);
  // One request id per action and revision: a retry of the same request is applied once.
  const archiveReq = useRef<string | null>(null);
  const deleteReq = useRef<{ rev: number; id: string } | null>(null);
  // S325b: the data version shown when the confirm step opened; a change meanwhile needs a new confirm.
  const confirmRev = useRef<number | null>(null);
  // Re-read the team row first: new messages or drafts since the dialog opened change its revision.
  const openConfirm = async () => {
    deleteReq.current = null;
    setProblem(null);
    setStep('busy');
    const res = await serviceBridge()?.channels().catch(() => null);
    const row = res?.ok ? res.data.items.find((c) => c.kind === 'team' && c.teamId === team.teamId) : undefined;
    if (!row) {
      setProblem('failed');
      setStep('idle');
      return;
    }
    confirmRev.current = row.revision ?? 1;
    setStep('confirm');
  };

  const archive = async () => {
    setProblem(null);
    setStep('busy');
    archiveReq.current ??= crypto.randomUUID();
    const res = await setTeamArchived(team.teamId, archiveReq.current, true);
    if (res.ok) return onClose();
    archiveReq.current = null;
    setProblem(problemOf(res.code));
    setStep('idle');
  };

  const remove = async () => {
    const rev = confirmRev.current ?? team.revision ?? 1;
    if (!deleteReq.current || deleteReq.current.rev !== rev) deleteReq.current = { rev, id: crypto.randomUUID() };
    setProblem(null);
    setStep('busy');
    const res = await deleteTeam(team.teamId, deleteReq.current.id, rev);
    if (res.ok) {
      confirmRev.current = null;
      setResult(res.data);
      setStep('done');
      return;
    }
    deleteReq.current = null;
    const p = problemOf(res.code);
    setProblem(p);
    // The team changed after the confirm opened: back to the start so the next delete is confirmed again.
    if (p === 'conflict' || p === 'failed') {
      confirmRev.current = null;
      setStep('idle');
    } else setStep('confirm');
  };

  if (PROTECTED_TEAM_IDS.includes(team.teamId)) return null;

  if (step === 'done' && result) {
    return (
      <div className="team-danger" role="status">
        <p className="team-danger-done">
          {t('teamDanger.deleted', { name: team.name, messages: result.messages, tasks: result.tasks })}
        </p>
        <div className="team-danger-actions">
          <button type="button" className="btn sm" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>
    );
  }

  const busy = step === 'busy';
  const confirming = step === 'confirm' || (busy && confirmRev.current !== null);
  return (
    <div className="team-danger">
      <div className="modal-label">{t(allowDelete ? 'teamDanger.section' : 'teamDanger.sectionArchive')}</div>
      {confirming ? (
        <div className="team-danger-confirm" role="group" aria-label={t('teamDanger.confirmTitle', { name: team.name })}>
          <p className="team-danger-title">{t('teamDanger.confirmTitle', { name: team.name })}</p>
          <p className="modal-hint">{t('teamDanger.confirmBody')}</p>
          <div className="team-danger-actions">
            <button type="button" className="btn sm" disabled={busy} onClick={() => { confirmRev.current = null; setProblem(null); setStep('idle'); }}>
              {t('common.cancel')}
            </button>
            <button type="button" className="btn danger sm" disabled={busy} onClick={() => void remove()}>
              {t('teamDanger.delete')}
            </button>
          </div>
        </div>
      ) : (
        <>
        <p className="modal-hint">{t('teamDanger.archiveHint')}</p>
        <div className="team-danger-actions">
          <button type="button" className="btn sm" disabled={busy} onClick={() => void archive()}>
            {t('teamDanger.archive')}
          </button>
          {allowDelete ? (
            <button type="button" className="btn danger-soft sm" disabled={busy} onClick={() => void openConfirm()}>
              {t('teamDanger.delete')}
            </button>
          ) : null}
        </div>
        </>
      )}
      {problem ? (
        <span className="composer-error" role="alert">
          {t(`teamDanger.error.${problem}`)}
        </span>
      ) : null}
    </div>
  );
}
