import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { PartnerChipBar } from '@/components/PartnerCard';
import { resetPartnerSettings, resolvePartner, usePartners } from '@/lib/partnerSettings';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';

/** The demo service with its own forgetPartner (or none). */
const withForget = (forgetPartner: ServiceBridge['forgetPartner']) => {
  const svc = createDemoService(Date.now()) as unknown as ServiceBridge;
  svc.forgetPartner = forgetPartner;
  setServiceBridge(svc);
};

/** Housemates layout: the "model · level" pill opens a menu; 模型 opens the list of models. */
function pickModel(card: HTMLElement, model: string) {
  fireEvent.click(card.querySelector('.pc-pill')!);
  fireEvent.click(within(card).getByRole('menuitem', { name: /^模型/ }));
  act(() => {
    fireEvent.click(within(card).getByRole('menuitemradio', { name: model }));
  });
}

function Bar({ teamId }: { teamId: string }) {
  const partners = usePartners(PARTNERS, teamId);
  return <PartnerChipBar partners={partners} teamId={teamId} />;
}

describe('PartnerChipBar', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(cleanup);

  it('opens the card from an avatar and changes the model for this team only', () => {
    render(
      <I18nProvider locale="zh-CN">
        <Bar teamId="team-a" />
      </I18nProvider>,
    );
    const deepseek = PARTNERS.find((p) => p.id === 'deepseek')!;
    fireEvent.click(screen.getByRole('button', { name: /DeepSeek/ }));
    const card = screen.getByRole('dialog', { name: 'DeepSeek' });
    pickModel(card, 'deepseek-v4-pro');
    // Picking closes the menu; the pill shows the new model.
    expect(within(card).queryByRole('menu')).toBeNull();
    expect(card.querySelector('.pc-pill')!.textContent).toContain('deepseek-v4-pro');

    expect(resolvePartner(deepseek, 'team-a').model).toBe('deepseek-v4-pro');
    // Another team and the partner default are untouched.
    expect(resolvePartner(deepseek, 'team-b').model).toBe('deepseek-flash');
    expect(resolvePartner(deepseek).model).toBe('deepseek-flash');
  });

  it('clicking the avatar again closes the card', () => {
    render(
      <I18nProvider locale="zh-CN">
        <Bar teamId="team-a" />
      </I18nProvider>,
    );
    const chip = screen.getByRole('button', { name: /Claude/ });
    fireEvent.click(chip);
    expect(screen.queryByRole('dialog')).toBeTruthy();
    fireEvent.mouseDown(chip);
    fireEvent.click(chip);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // 小明 12/17: the Housemates quota ring, so the quota left shows while chatting.
  it('each chip shows how much quota is left; pay-as-you-go partners have no ring', () => {
    render(
      <I18nProvider locale="zh-CN">
        <Bar teamId="team-a" />
      </I18nProvider>,
    );
    const claude = screen.getByRole('button', { name: /Claude/ });
    expect(within(claude).getByRole('img', { name: '5 小时额度已用 34%' })).toBeTruthy();
    const whale = screen.getByRole('button', { name: /DeepSeek/ });
    expect(within(whale).queryByRole('img')).toBeNull();
    // The card repeats it with the number inside.
    fireEvent.click(claude);
    expect(within(screen.getByRole('dialog')).getByRole('img', { name: '5 小时额度已用 34%' }).textContent).toBe('34%');
  });

  it('closes the card with Escape', () => {
    render(
      <I18nProvider locale="zh-CN">
        <Bar teamId="team-a" />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Claude/ }));
    expect(screen.queryByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

// 小明 12/17: 清空记忆 after each project, or to re-read PLAN.md when the team disagrees.
describe('Partner card: clear memory', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });
  const open = () => {
    render(
      <I18nProvider locale="zh-CN">
        <Bar teamId="team-a" />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Claude/ }));
    return screen.getByRole('dialog', { name: 'Claude' });
  };

  it('asks first, then clears this partner in this team only', async () => {
    const forgetPartner = vi.fn(async (teamId: string, partnerId: string) => ({
      ok: true as const,
      data: { teamId, partnerId, forgottenAt: 1, version: 1 },
    }));
    withForget(forgetPartner);
    const card = open();
    expect(within(card).getByText('聊天记录、任务和文件都会保留，只会忘掉之前的思考脉络。')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '清空记忆' }));
    const ask = within(card).getByRole('alertdialog');
    expect(ask.textContent).toContain('清空Claude在这个团队的记忆？');
    expect(forgetPartner).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(ask).getByRole('button', { name: '清空记忆' }));
    });
    expect(forgetPartner).toHaveBeenCalledWith('team-a', 'claude', expect.any(String));
    expect(within(card).getByRole('status').textContent).toBe('已清空Claude的记忆');
  });

  it('says to wait while the partner is replying (409)', async () => {
    withForget(async () => ({ ok: false, code: 'REVISION_CONFLICT', status: 409 }));
    const card = open();
    fireEvent.click(within(card).getByRole('button', { name: '清空记忆' }));
    await act(async () => {
      fireEvent.click(within(within(card).getByRole('alertdialog')).getByRole('button', { name: '清空记忆' }));
    });
    expect(within(card).getByRole('alert').textContent).toBe('Claude正在回复，等它说完再清空');
  });

  it('is off when the service cannot clear memory', () => {
    withForget(undefined);
    const card = open();
    expect((within(card).getByRole('button', { name: '清空记忆' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
