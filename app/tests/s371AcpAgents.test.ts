import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acpRowState } from '@/components/AcpAgents';
import { hasAgentLogo } from '@/components/AgentLogo';
import { ACP_LOOK, isAcpPartnerId, isCustomPartnerId, toAcpPartner } from '@/lib/customPartners';
import { agentCatalog } from '../../protocol/acpAgents.mjs';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en';
import ja from '@/i18n/locales/ja';

describe('S371 ACP rows', () => {
  const qwen = { id: 'qwen', enabled: true, installed: true };
  it('added / paused come from the partner catalog, then adapter, then PATH', () => {
    expect(acpRowState(qwen, ['qwen'], [])).toBe('added');
    expect(acpRowState(qwen, [], ['qwen'])).toBe('paused');
    expect(acpRowState(qwen, [], [])).toBe('ready');
    expect(acpRowState({ ...qwen, installed: false }, [], [])).toBe('notInstalled');
    expect(acpRowState({ id: 'kimi', enabled: false, installed: true }, [], [])).toBe('soon');
  });

  it('every catalog agent has a brand look, and ACP ids never look like custom API partners', () => {
    for (const agent of agentCatalog('')) {
      expect(ACP_LOOK[agent.id]?.product, agent.id).toBe(agent.name);
      expect(ACP_LOOK[agent.id]?.color, agent.id).toMatch(/^#[0-9a-f]{6}$/i);
      expect(isAcpPartnerId(agent.id)).toBe(true);
      expect(isCustomPartnerId(agent.id)).toBe(false);
    }
    expect(isAcpPartnerId('claude')).toBe(false);
    expect(isAcpPartnerId('toString')).toBe(false);
  });

  it('S405: shows its own mark, except the two that publish none we can use', () => {
    const missing = agentCatalog('').map((agent) => agent.id).filter((id) => !hasAgentLogo(id));
    expect(missing).toEqual(['snow', 'aion-cli']);
  });

  it('maps the service row to a CLI partner with unknown usage', () => {
    const p = toAcpPartner({ id: 'qwen', name: 'Qwen Code' } as never);
    expect(p).toMatchObject({ id: 'qwen', nickname: 'Qwen Code', product: 'Qwen Code', provider: 'dashscope', connection: 'cli', quota: { kind: 'metered', usedPercent: null } });
  });

  it('copy exists in all four languages and the list is mounted in Settings', () => {
    const keys = ['acp.title', 'acp.add', 'acp.guide', 'acp.addFailed', 'acp.state.added', 'acp.state.paused', 'acp.state.ready', 'acp.state.notInstalled', 'acp.state.soon'];
    for (const dict of [zhCN, zhTW, en, ja] as Record<string, string>[]) {
      for (const k of keys) expect(dict[k], k).toBeTruthy();
    }
    const settings = readFileSync(resolve(__dirname, '../src/renderer/src/components/PartnerSettings.tsx'), 'utf8');
    expect(settings).toContain('{!given && <AcpAgents />}');
  });
});
