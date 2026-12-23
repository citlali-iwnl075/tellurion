import { useEffect, useRef } from 'react';
import type { Channel } from '../../../../../protocol/index';
import { samePetAsk, type PetAsk } from '../../../shared/pet';
import { useI18n } from '@/i18n';
import type { Partner } from '@/mock/data';
import type { Ask } from '@/lib/collaboration';
import { ApprovalCard, PendingQuestion } from '@/screens/team/TeamDrawer';

export function petRefs(asks: Ask[]): PetAsk[] {
  return asks.flatMap<PetAsk>(a => a.kind === 'summary' ? [] : [{
    kind: a.kind, channelId: a.channelId, id: a.item.id, partnerId: a.item.partnerId,
    ...(a.kind === 'question' && (a.item.kind === 'task_change' || a.item.kind === 'duty_note') ? { category: a.item.kind } : {}),
  }]);
}

/** Executed only in the main app. Resolve the reference against its current live cards. */
export function PetDecision({ target, teams, partners, asks, close }: {
  target: PetAsk; teams: Channel[]; partners: Partner[]; asks: Ask[]; close: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const channel = teams.find(c => c.kind === 'team' && c.id === target.channelId);
  const ask = channel && asks.find(a => a.kind !== 'summary' && samePetAsk(target, {
    channelId: a.channelId, id: a.item.id, kind: a.kind, partnerId: a.item.partnerId,
  }));
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog ref={dialog} className="pet-decision" aria-labelledby="pet-decision-title" onCancel={close}>
      <div className="pet-panel-head">
        <strong id="pet-decision-title" className="pet-title">{channel?.name ?? t('pet.waiting')}</strong>
        <button type="button" className="btn sm" autoFocus onClick={close}>{t('common.close')}</button>
      </div>
      {ask?.kind === 'approval' ? (
        <ApprovalCard key={JSON.stringify([ask.channelId, ask.item.id, ask.item.resourceVersion])} a={ask.item} partners={partners} channel={channel} />
      ) : ask?.kind === 'question' ? (
        <PendingQuestion key={JSON.stringify([ask.channelId, ask.item.id])} q={ask.item} partners={partners} channel={channel} />
      ) : <p role="status">{t('team.asks.stale')}</p>}
    </dialog>
  );
}
