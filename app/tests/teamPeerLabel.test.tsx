// S229 (D4a): a partner message that was dispatched across partners shows a small peer label
// after the speaker name — who it was sent to (single, several, or everyone) and who it reports back to.
// Names come from the channel nickname, the same way the speaker name is resolved. No peer → unchanged.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;

const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);

type Peer = { to: string[]; all: boolean; reportTo: string[]; chainId: string };

/** Write a partner reply into the team channel, attach its peer record, and return the message id. */
function writePeerMessage(id: string, text: string, peer?: Peer): string {
  const e = svc.writeMessage('tellurion', id, text, 'desktop', { id: 'claude', name: 'claude' });
  if (peer) e.message!.peer = peer;
  return e.message!.id;
}

const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-mid="${id}"]`)!;
const pillsOf = (id: string) => [...rowOf(id).querySelectorAll('.script-meta .pill')].map((el) => el.textContent ?? '');

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
  localStorage.setItem('tellurion.currentTeam', 'tellurion');
});

afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

describe('S229 peer dispatch label on partner messages', () => {
  it('to one partner: shows 「→ nickname」 after the speaker, before the model pill', async () => {
    const id = writePeerMessage('peer-one', '给龙娘的一份说明', { to: ['codex'], all: false, reportTo: [], chainId: 'chain-1' });
    ui();
    await screen.findByText('给龙娘的一份说明');
    const meta = rowOf(id).querySelector('.script-meta')!;
    const pills = [...meta.querySelectorAll('.pill')].map((el) => el.textContent ?? '');
    expect(pills[0]).toBe('→ Codex');
    expect(meta.querySelector('.script-speaker')!.textContent).toBe('Claude');
  });

  it('to several partners: joins the nicknames with 顿号', async () => {
    const id = writePeerMessage('peer-many', '给两位伙伴的说明', { to: ['claude', 'gemini'], all: false, reportTo: [], chainId: 'chain-2' });
    ui();
    await screen.findByText('给两位伙伴的说明');
    expect(pillsOf(id)[0]).toBe('→ Claude、Gemini');
  });

  it('to everyone: shows 「→ 全体」 regardless of any to list', async () => {
    const id = writePeerMessage('peer-all', '给全体的说明', { to: [], all: true, reportTo: [], chainId: 'chain-3' });
    ui();
    await screen.findByText('给全体的说明');
    const pills = pillsOf(id);
    expect(pills[0]).toBe('→ 全体');
    expect(pills.filter((p) => p.startsWith('→'))).toHaveLength(1);
  });

  it('with reportTo: also shows 「回报给 nickname」', async () => {
    const id = writePeerMessage('peer-report', '回报一份结果', { to: ['codex'], all: false, reportTo: ['claude'], chainId: 'chain-4' });
    ui();
    await screen.findByText('回报一份结果');
    const pills = pillsOf(id);
    expect(pills[0]).toBe('→ Codex');
    expect(pills[1]).toBe('回报给 Claude');
  });

  it('without peer: no peer label at all', async () => {
    const id = writePeerMessage('peer-none', '普通回复没有标签');
    ui();
    await screen.findByText('普通回复没有标签');
    const pills = pillsOf(id);
    expect(pills.some((p) => p.startsWith('→') || p.startsWith('回报给'))).toBe(false);
  });

  it('S233: peer labels carry the pill-peer modifier, the grey model pill does not', async () => {
    const id = writePeerMessage('peer-style', '派工标签样式', { to: ['codex'], all: false, reportTo: ['claude'], chainId: 'chain-5' });
    ui();
    await screen.findByText('派工标签样式');
    const pills = [...rowOf(id).querySelectorAll<HTMLElement>('.script-meta .pill')];
    const peer = pills.filter((el) => el.classList.contains('pill-peer'));
    expect(peer.map((el) => el.textContent)).toEqual(['→ Codex', '回报给 Claude']);
    const rest = pills.filter((el) => !el.classList.contains('pill-peer'));
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.some((el) => el.textContent?.includes('·'))).toBe(true);
  });
});
