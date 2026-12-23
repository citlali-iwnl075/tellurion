// S371: Settings → Partners, "More agents" (scope: everything AionUi supports, Tellurion supports).
// Lists the ACP catalog from the service (protocol/acpAgents.mjs, S369). Installing a CLI never
// adds a partner by itself: the user adds it here. The service re-checks PATH when it is added.
import { useEffect, useState } from 'react';
import type { AcpAgent } from '../../../../../protocol/acpAgents.mjs';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { AgentLogo, hasAgentLogo } from '@/components/AgentLogo';
import { ACP_LOOK, setPartnerAccess, usePartnerCatalog } from '@/lib/customPartners';
import { serviceBridge } from '@/lib/service';

export type AcpRowState = 'added' | 'paused' | 'ready' | 'notInstalled' | 'soon';

/** Pure for tests. `soon` wins: an agent without an adapter cannot be added even when installed. */
export function acpRowState(agent: Pick<AcpAgent, 'id' | 'enabled' | 'installed'>, active: string[], paused: string[]): AcpRowState {
  if (active.includes(agent.id)) return 'added';
  if (paused.includes(agent.id)) return 'paused';
  if (!agent.enabled) return 'soon';
  return agent.installed ? 'ready' : 'notInstalled';
}

const STATE_KEY: Record<AcpRowState, MessageKey> = {
  added: 'acp.state.added',
  paused: 'acp.state.paused',
  ready: 'acp.state.ready',
  notInstalled: 'acp.state.notInstalled',
  soon: 'acp.state.soon',
};

export function AcpAgents() {
  const { t } = useI18n();
  const catalog = usePartnerCatalog();
  const [agents, setAgents] = useState<AcpAgent[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<MessageKey | null>(null);
  const bridge = serviceBridge();

  useEffect(() => {
    let live = true;
    void bridge?.acpAgents?.().then(r => { if (live && r.ok) setAgents(r.data); }).catch(() => undefined);
    return () => { live = false; };
  }, [bridge]);

  if (!bridge?.acpAgents || !bridge.setPartnerAccess || !agents?.length || !catalog) return null;
  const active = catalog.items.map(p => p.id);
  const paused = (catalog.inactive ?? []).filter(row => row.state === 'paused').map(row => row.partner.id);

  const add = async (id: string) => {
    if (busy) return;
    setError(null);
    setBusy(id);
    try {
      const r = await setPartnerAccess(id, 'active', catalog.seq);
      if (!r.ok) setError(r.status === 409 ? 'partnerAccess.stale' : 'acp.addFailed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="acp-agents" aria-labelledby="acp-agents-title">
      <h4 id="acp-agents-title">{t('acp.title')}</h4>
      <ul>
        {agents.map(agent => {
          const state = acpRowState(agent, active, paused);
          const look = ACP_LOOK[agent.id];
          return (
            <li key={agent.id} className="acp-row" data-state={state}>
              <span className="acp-mark" aria-hidden="true" style={{ background: look?.color ?? 'var(--text-3)' }}>
                {hasAgentLogo(agent.id) ? <AgentLogo id={agent.id} /> : [...agent.name][0]}
              </span>
              <span className="acp-name">
                <strong>{agent.name}</strong>
                <small>{t(STATE_KEY[state])}</small>
              </span>
              {state === 'ready' ? (
                <button type="button" className="btn sm primary" disabled={busy !== null} onClick={() => void add(agent.id)}>
                  {t('acp.add')}
                </button>
              ) : null}
              {state === 'notInstalled' || state === 'soon' ? (
                <a className="acp-guide" href={agent.installUrl} target="_blank" rel="noreferrer">{t('acp.guide')}</a>
              ) : null}
            </li>
          );
        })}
      </ul>
      {error && <span className="composer-error" role="alert">{t(error)}</span>}
    </section>
  );
}
