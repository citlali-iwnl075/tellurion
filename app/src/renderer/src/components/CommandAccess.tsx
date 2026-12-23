import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import { serviceBridge } from '@/lib/service';
import { teamDisplayName } from '@/lib/teams';
import type { Partner } from '@/mock/data';
import { isApiToolPartner } from '../../../shared/toolDelivery/types';
import type { CommandState } from '../../../shared/commandAccess';
import type { Channel, CommandRecord, PendingApproval } from '../../../../../protocol/index';

function useCommands() {
  const [state, set] = useState<CommandState>();
  useEffect(() => {
    const api = serviceBridge();
    if (!api?.commandState) return;
    let version = 0;
    const refresh = () => {
      const token = ++version;
      void api.commandState!().then(r => {
        if (token === version) set(r.ok ? r.data : undefined);
      }).catch(() => { if (token === version) set(undefined); });
    };
    const off = api.onCommandChanged?.(refresh);
    refresh();
    return () => { version++; off?.(); };
  }, []);
  return state;
}

// A forged command heading (including on ACP/desktop cards) is not authority.
export function AllowRunButton({ card, disabled, onClick }: {
  card: PendingApproval; disabled: boolean; onClick: () => void;
}) {
  const { t } = useI18n();
  const state = useCommands();
  if (!state?.eligible.some(x => x.id === card.id && x.resourceVersion === card.resourceVersion)) return null;
  const git = isApiToolPartner(card.partnerId);
  return <button type="button" className="btn ghost sm run-permit" disabled={disabled}
    onClick={onClick} title={t(git ? 'commands.gitLimit' : 'commands.limit')}>{t(git ? 'commands.allowGit' : 'commands.allowRun')}</button>;
}

export function CommandAccess({ partners, team, threads = [] }: {
  partners: Partner[]; team?: Channel; threads?: Pick<Channel, 'id'>[];
}) {
  const { t } = useI18n();
  const state = useCommands();
  const [error, setError] = useState(false);
  const channel = team?.id;
  const grants = state?.active.filter(g => !channel || g.channelId === channel || threads.some(d => d.id === g.channelId)) ?? [];
  const name = (id: string) => {
    const partner = partners.find(p => p.id === id);
    return partner ? teamDisplayName(team, partner) : id;
  };
  if (!grants.length) return null;
  const revoke = async (id: string) => {
    try { setError(!(await serviceBridge()?.revokeCommands?.(id))?.ok); }
    catch { setError(true); }
  };
  return <div className="command-access">
    {grants.map(g => <div className="command-active" key={g.runId}>
      <strong>{name(g.partnerId)}</strong>
      <span role="status">{t(isApiToolPartner(g.partnerId) ? 'commands.gitActive' : 'commands.active')}</span>
      <button className="btn ghost sm" onClick={() => void revoke(g.runId)}>{t('commands.revoke')}</button>
      <small>{t(isApiToolPartner(g.partnerId) ? 'commands.gitLimit' : 'commands.limit')}</small>
    </div>)}
    {error && <span role="alert">{t('team.asks.failed')}</span>}
  </div>;
}

export function CommandHistory({ team, partners }: { team: Channel; partners: Partner[] }) {
  const { t } = useI18n();
  const state = useCommands();
  const [records, set] = useState<CommandRecord[]>([]);
  useEffect(() => {
    let stale = false;
    const api = serviceBridge();
    if (!api?.commandRecords) return;
    void api.commandRecords(team.id).then(res => {
      if (!stale) set(res.ok ? res.data : []);
    }).catch(() => { if (!stale) set([]); });
    return () => { stale = true; };
  }, [state, team.id]);
  const name = (id: string) => {
    const p = partners.find(p => p.id === id);
    return p ? teamDisplayName(team, p) : id;
  };
  if (!records.length) return null;
  return <div className="permission-history"><details>
      <summary>{t('commands.log', { count: records.length })}</summary>
      {records.map((r,i) => <div className="command-item" key={r.runId + '-' + i}>
        <time>{new Date(r.allowedAt).toLocaleString()}</time> · {name(r.partnerId)}
        <code>{r.command}</code>
      </div>)}
    </details>
  </div>;
}
