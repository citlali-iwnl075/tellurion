import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Channel, SubmissionRow } from '../../protocol/index';
import { I18nProvider, useI18n, type Locale } from '@/i18n';
import { App } from '@/App';
import { PartnerCard, PartnerChipBar } from '@/components/PartnerCard';
import { ParallelView } from '@/screens/team/ParallelView';
import { partnerStatusView, statusText, waitingByPartner } from '@/lib/partnerStatus';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { PARTNERS, type Partner } from '@/mock/data';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import type { Ask } from '@/lib/collaboration';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
const channel: Channel = { id: 'tellurion', teamId: 'tellurion', kind: 'team', name: 'Tellurion', channelSeq: 0 };

let svc: MemoryService;

const wrap = (children: ReactNode) => <I18nProvider locale="zh-CN">{children}</I18nProvider>;

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  svc = createDemoService(NOW);
  setServiceBridge(svc);
});

afterEach(() => {
  cleanup();
  resetPartnerSettings();
});

describe('S136 partner status helpers', () => {
  it('counts approvals and questions by partner and unread summaries by their author', () => {
    const asks = [
      { kind: 'approval', channelId: 'tellurion', item: { partnerId: 'codex' } },
      { kind: 'question', channelId: 'tellurion', item: { partnerId: 'claude' } },
      { kind: 'question', channelId: 'other', item: { partnerId: 'claude' } },
      { kind: 'approval', channelId: 'other', item: { partnerId: 'codex' } },
      { kind: 'summary', channelId: 'tellurion', item: { authorPartnerId: 'gemini' }, text: '总结：好了' },
      { kind: 'summary', channelId: 'other', item: { authorPartnerId: null }, text: '总结：无作者' },
    ] as unknown as Ask[];
    expect(waitingByPartner(asks)).toEqual({ codex: 2, claude: 2, gemini: 1 });
    expect(waitingByPartner([])).toEqual({});
  });

  it('counts submissions waiting for review by partner; accepted and returned ones do not count', () => {
    const sub = (partnerId: string, state?: string) => ({ partnerId, state }) as unknown as SubmissionRow;
    const pending = [sub('deepseek', 'submitted'), sub('claude'), sub('claude', 'accepted'), sub('codex', 'returned'), sub('', 'submitted')];
    expect(waitingByPartner([], pending)).toEqual({ deepseek: 1, claude: 1 });
    expect(waitingByPartner([{ kind: 'question', channelId: 't', item: { partnerId: 'claude' } }] as unknown as Ask[], pending)).toEqual({
      deepseek: 1,
      claude: 2,
    });
  });

  it('waiting on you wins over working, idle and offline; no waiting keeps the base status', () => {
    expect(partnerStatusView('working', 2)).toEqual({ status: 'waiting', waiting: 2 });
    expect(partnerStatusView('idle', 1)).toEqual({ status: 'waiting', waiting: 1 });
    expect(partnerStatusView('offline', 1)).toEqual({ status: 'waiting', waiting: 1 });
    expect(partnerStatusView('working', 0)).toEqual({ status: 'working', waiting: 0 });
    expect(partnerStatusView('idle')).toEqual({ status: 'idle', waiting: 0 });
    expect(partnerStatusView('offline', 0)).toEqual({ status: 'offline', waiting: 0 });
  });
});

describe('S136 partner status on screen', () => {
  it('home partner cards show「等你确认·N」for waiting partners and the dot state for the rest', async () => {
    render(wrap(<App />));
    await waitFor(() => expect(screen.getByText('待你拍板 · 2')).toBeTruthy());

    const cardOf = (name: string) => {
      const card = Array.from(document.querySelectorAll('.p-card')).find((el) => el.textContent?.includes(name));
      expect(card, `card for ${name}`).toBeTruthy();
      return card as HTMLElement;
    };

    for (const name of ['Claude', 'Codex', 'DeepSeek']) {
      const card = cardOf(name);
      expect(within(card).getByText('等你确认·1')).toBeTruthy();
      expect(card.querySelector('.p-status-waiting .sdot[data-status="waiting"]')).toBeTruthy();
    }
    // DeepSeek has a pending submission (待验收) waiting on the user, so it is not idle any more.
    const gemini = cardOf('Gemini');
    expect(within(gemini).queryByText(/等你确认/)).toBeNull();
    expect(gemini.querySelector('.p-status-idle .sdot[data-status="idle"]')).toBeTruthy();
  });

  it('top bar dots carry the waiting ring and the status title for every online partner', async () => {
    render(wrap(<App />));
    await waitFor(() => expect(document.querySelectorAll('.status-dots .sdot').length).toBe(PARTNERS.length));

    const dots = Array.from(document.querySelectorAll('.status-dots .sdot'));
    expect(dots.filter((d) => d.getAttribute('data-status') === 'waiting').length).toBe(3);
    expect(dots.filter((d) => d.getAttribute('title') === '等你确认·1').length).toBe(3);
    expect(dots.filter((d) => d.getAttribute('data-status') === 'idle').length).toBe(1);
    expect(dots.filter((d) => d.getAttribute('title') === '闲着').length).toBe(1);
  });

  it('team partner bar shows the waiting count on the chip and keeps the others quiet', async () => {
    render(wrap(<PartnerChipBar partners={PARTNERS} teamId="tellurion" channel={channel} />));

    const chipOf = (name: string) => {
      const chip = Array.from(document.querySelectorAll('.partner-chip')).find((el) => el.textContent?.includes(name));
      expect(chip, `chip for ${name}`).toBeTruthy();
      return chip as HTMLElement;
    };

    await waitFor(() => expect(within(chipOf('Codex')).getByText('等你确认·1')).toBeTruthy());
    expect(within(chipOf('Claude')).getByText('等你确认·1')).toBeTruthy();
    // Pending submission (待验收) from DeepSeek counts as waiting too.
    expect(within(chipOf('DeepSeek')).getByText('等你确认·1')).toBeTruthy();
    expect(chipOf('Codex').querySelector('.sdot[data-status="waiting"]')).toBeTruthy();
    expect(within(chipOf('Gemini')).queryByText(/等你确认/)).toBeNull();
    expect(chipOf('Gemini').querySelector('.sdot[data-status="idle"]')).toBeTruthy();
  });

  it('an unread round summary also counts as waiting for its author', async () => {
    svc.deliverSummary('tellurion', '## 结论\n做完了', { partnerId: 'gemini' });
    render(wrap(<PartnerChipBar partners={PARTNERS} teamId="tellurion" channel={channel} />));
    const chipOf = (name: string) =>
      Array.from(document.querySelectorAll('.partner-chip')).find((el) => el.textContent?.includes(name)) as HTMLElement;
    await waitFor(() => expect(within(chipOf('Gemini')).getByText('等你确认·1')).toBeTruthy());
  });

  it('parallel view column heads show「等你确认·N」while the others keep their own state', async () => {
    render(wrap(<ParallelView teamId="tellurion" channel={channel} />));

    const colOf = (name: string) => screen.getByRole('region', { name });
    await waitFor(() => expect(within(colOf('Codex')).getByText('等你确认·1')).toBeTruthy());
    expect(within(colOf('Claude')).getByText('等你确认·1')).toBeTruthy();
    expect(within(colOf('DeepSeek')).getByText('等你确认·1')).toBeTruthy();
    expect(within(colOf('Gemini')).getByText('闲着')).toBeTruthy();
    expect(colOf('Codex').querySelector('.pet-status.waiting')).toBeTruthy();
    expect(colOf('DeepSeek').querySelector('.pet-status.waiting')).toBeTruthy();
    expect(colOf('Gemini').querySelector('.pet-status.idle')).toBeTruthy();
  });

  it('partner card shows「没连上」when not connected, and「等你确认·N」above it when waiting', () => {
    const offline: Partner = { ...PARTNERS[0], status: 'offline' };
    const { rerender } = render(wrap(<PartnerCard partner={offline} teamId="tellurion" onClose={() => {}} />));
    const sub = () => document.querySelector('.p-sub') as HTMLElement;
    expect(sub().textContent).toContain('没连上');
    expect(sub().className).toContain('p-sub-offline');

    rerender(wrap(<PartnerCard partner={offline} teamId="tellurion" waiting={3} onClose={() => {}} />));
    expect(sub().textContent).toContain('等你确认·3');
    expect(sub().className).toContain('p-sub-waiting');
  });

  it('waiting label is localized (zh-CN / zh-TW / ja / en)', () => {
    const cases: [Locale, string][] = [
      ['zh-CN', '等你确认·2'],
      ['zh-TW', '等你確認·2'],
      ['ja', '確認待ち·2'],
      ['en', 'Waiting on you · 2'],
    ];
    for (const [locale, expected] of cases) {
      cleanup();
      render(
        <I18nProvider locale={locale}>
          <StatusLabelProbe />
        </I18nProvider>,
      );
      expect(screen.getByTestId('status-label').textContent).toBe(expected);
    }
  });
});

function StatusLabelProbe() {
  const { t } = useI18n();
  return <span data-testid="status-label">{statusText({ status: 'waiting', waiting: 2 }, t)}</span>;
}
