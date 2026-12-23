import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { accountsBridge, announceAccounts, onAccountsChanged } from '@/lib/accounts';
import { onServiceEvent } from '@/lib/service';
import type { Partner } from '@/mock/data';
import type { AccountLimit } from '../../../shared/accounts/types';

/** S404: a partner ran out of quota and has another account. Always asks, never switches by itself. */
export function AccountSwitchNotice({ partners }: { partners: Partner[] }) {
  const { t, locale } = useI18n();
  const bridge = accountsBridge();
  const [limits, setLimits] = useState<AccountLimit[]>([]);
  const [waiting, setWaiting] = useState<string[]>([]);
  const [picked, setPicked] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    const read = bridge?.limits;
    if (!read) return;
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const current = ++seq;
      const result = await read().catch(() => null);
      if (current === seq && result?.ok) setLimits(result.data);
    };
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void load(), 200); };
    refresh.current = soon;
    // Running out posts a line in the channel, so nothing needs polling.
    const offEvents = onServiceEvent((e) => { if (e === 'reset' || e.kind === 'messageCreated') soon(); }, soon);
    const offAccounts = onAccountsChanged(soon);
    void load();
    return () => { ++seq; clearTimeout(timer); offEvents(); offAccounts(); };
  }, [bridge]);

  const now = Date.now();
  const limit = limits.find((l) => l.until > now && !waiting.includes(l.key));
  const until = limit?.until;
  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(() => setLimits((all) => all.filter((l) => l.until > Date.now())), Math.min(until - Date.now() + 50, 2_000_000_000));
    return () => clearTimeout(timer);
  }, [until]);

  if (!limit || !bridge) return null;
  const label = (o: AccountLimit['options'][number]) => (o.id === null ? t('settings.accounts.defaultAccount') : o.label);
  const value = (o: AccountLimit['options'][number]) => o.id ?? '';
  const choice = limit.options.find((o) => value(o) === picked) ?? limit.options[0]!;
  const reset = new Date(limit.until);
  const sameDay = reset.toDateString() === new Date(now).toDateString();
  const time = new Intl.DateTimeFormat(locale, {
    ...(sameDay ? {} : { month: 'numeric', day: 'numeric' }), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(reset);
  const title = t('accountLimit.title', { partner: partners.find((p) => p.id === limit.provider)?.nickname ?? limit.provider, time });
  const go = async () => {
    setBusy(true);
    setFailed(false);
    const result = await bridge.setActive(limit.provider, choice.id).catch(() => null);
    setBusy(false);
    if (!result?.ok) return setFailed(true);
    setPicked('');
    setLimits((all) => all.filter((l) => l.key !== limit.key));
    announceAccounts(result.data);
  };
  const one = limit.options.length === 1;
  return (
    <aside className="rb-wrap" aria-label={title}>
      <div className="rb-card rb-session account-limit">
        <span className="rb-title" role="status" title={title}>{title}</span>
        {!one && (
          <select className="cron-input account-limit-pick" aria-label={t('accountLimit.pick')} value={value(choice)} disabled={busy} onChange={(e) => setPicked(e.target.value)}>
            {limit.options.map((o) => <option key={value(o)} value={value(o)}>{label(o)}</option>)}
          </select>
        )}
        <button className="btn sm primary" type="button" disabled={busy} onClick={() => void go()}>
          {one ? t('accountLimit.use', { account: label(choice) }) : t('accountLimit.switch')}
        </button>
        <button className="btn sm" type="button" disabled={busy} onClick={() => { setFailed(false); setPicked(''); setWaiting((all) => [...all, limit.key]); }}>{t('accountLimit.wait')}</button>
      </div>
      {failed && <span className="rb-note" role="alert">{t('accountLimit.error')}</span>}
    </aside>
  );
}
