// S192 (#124): the per-partner tool delivery checkboxes in the partner settings page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { PartnerToolSwitches } from '@/components/PartnerToolSwitches';
import { setToolDeliveryBridge, type ToolDeliveryBridge } from '@/lib/toolDelivery';
import {
  DEFAULT_PARTNER_TOOL_SWITCHES,
  TOOL_DELIVERY_PARTNER_IDS,
  type PartnerToolSwitches as Switches,
  type ToolDeliveryResult,
} from '../src/shared/toolDelivery/types';

const allOn = (): Switches => ({ ...DEFAULT_PARTNER_TOOL_SWITCHES });

/** A fake bridge whose `setPartner` answers with the merged switches (like the main store does). */
function makeBridge(options: {
  initial?: Record<string, Partial<Switches>>;
  failSet?: boolean;
  rejectSet?: boolean;
  failState?: boolean;
  /** Mirrors `TELLURION_TOOL_DELIVERY` not being `'1'`: main answers `active: false`. */
  inactive?: boolean;
} = {}) {
  const active = options.inactive !== true;
  const partners: Record<string, Switches> = {};
  for (const id of TOOL_DELIVERY_PARTNER_IDS) partners[id] = { ...allOn(), ...(options.initial?.[id] ?? {}) };
  const state = vi.fn(async (): Promise<ToolDeliveryResult> => {
    if (options.failState) return { ok: false, code: 'STORAGE' };
    return { ok: true, data: { active, partners: structuredClone(partners) } };
  });
  const setPartner = vi.fn(async (partnerId: string, patch: Partial<Switches>): Promise<ToolDeliveryResult> => {
    if (options.rejectSet) throw new Error('ipc failed');
    if (options.failSet) return { ok: false, code: 'STORAGE' };
    partners[partnerId] = { ...(partners[partnerId] ?? allOn()), ...patch };
    return { ok: true, data: { active, partners: structuredClone(partners) } };
  });
  const bridge: ToolDeliveryBridge = { state, setPartner };
  return { bridge, state, setPartner, partners };
}

function open(partnerId = 'claude') {
  render(
    <I18nProvider locale="zh-CN">
      <PartnerToolSwitches partnerId={partnerId} />
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  setToolDeliveryBridge(null);
});

describe('PartnerToolSwitches (S192)', () => {
  it('renders four checked switches, one unchecked cross-team switch and one checked team-dispatch switch for claude once the bridge answers', async () => {
    const { bridge, state } = makeBridge();
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    expect(boxes).toHaveLength(7);
    for (const box of boxes) {
      expect(box.disabled).toBe(false);
    }
    for (let i = 0; i < 4; i += 1) expect(boxes[i].checked).toBe(true);
    // S206 (#123): cross-team messaging is opt-in, so it starts unchecked.
    expect(boxes[4].checked).toBe(false);
    // S224 (#137): peer dispatch (teamDispatch) is on by default.
    expect(boxes[5].checked).toBe(true);
    expect(boxes[6].checked).toBe(false);
    expect(boxes[6].closest('label')?.textContent).toBe('定时任务和提议');
    // Order is skills / knowledge / teamStatus / imageGen (S195) / crossTeam (S206) / teamDispatch (S224) and each has its own plain-language label.
    expect(boxes[0].closest('label')?.textContent).toBe('技能');
    expect(boxes[1].closest('label')?.textContent).toBe('知识库');
    expect(boxes[2].closest('label')?.textContent).toBe('团队状态');
    expect(boxes[3].closest('label')?.textContent).toBe('图片和视频生成');
    expect(boxes[4].closest('label')?.textContent).toBe('跨团队发消息');
    expect(boxes[5].closest('label')?.textContent).toBe('互相派工');
    expect(screen.getByText('可用的工具')).toBeTruthy();
    expect(screen.getByText('关掉的工具不会给这位伙伴用。')).toBeTruthy();
    expect(screen.queryByText(/MCP/)).toBeNull();
    expect(state).toHaveBeenCalledTimes(1);
  });

  it('requires an explicit opt-in to deliver app tools', async () => {
    const { bridge, setPartner } = makeBridge();
    setToolDeliveryBridge(bridge);
    open('codex');
    const box = await screen.findByRole('checkbox', { name: '定时任务和提议' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('codex', { appTools: true }));
    await waitFor(() => expect(box.checked).toBe(true));
  });

  it('saves a toggle through setPartner and shows the state main answers with', async () => {
    const { bridge, setPartner } = makeBridge();
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    fireEvent.click(boxes[0]);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('claude', { skills: false }));
    await waitFor(() => expect(boxes[0].checked).toBe(false));
    expect(boxes[1].checked).toBe(true);
    expect(boxes[2].checked).toBe(true);
    expect(setPartner).toHaveBeenCalledTimes(1);
  });

  it('turns a switch back on the same way', async () => {
    const { bridge, setPartner } = makeBridge({ initial: { claude: { knowledge: false } } });
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    expect(boxes[1].checked).toBe(false);
    fireEvent.click(boxes[1]);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('claude', { knowledge: true }));
    await waitFor(() => expect(boxes[1].checked).toBe(true));
  });

  it('keeps the old value and shows an alert when saving fails, then recovers', async () => {
    const { bridge, setPartner } = makeBridge({ failSet: true });
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    fireEvent.click(boxes[0]);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('没保存成功，请再试一次');
    expect(boxes[0].checked).toBe(true);
    expect(boxes[0].disabled).toBe(false);

    // Main recovers: the next click saves and clears the alert.
    setPartner.mockImplementation(async (partnerId: string, patch: Partial<Switches>) => ({
      ok: true as const,
      data: {
        active: true,
        partners: { ...{ claude: allOn(), codex: allOn() }, [partnerId]: { ...allOn(), ...patch } },
      },
    }));
    fireEvent.click(boxes[0]);
    await waitFor(() => expect(boxes[0].checked).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reports a rejected setPartner and re-enables the switches', async () => {
    const { bridge } = makeBridge({ rejectSet: true });
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    fireEvent.click(boxes[2]);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(boxes[2].checked).toBe(true);
    await waitFor(() => expect(boxes[2].disabled).toBe(false));
  });

  it('shows an alert when loading the state fails, keeping the defaults (four + teamDispatch on, cross-team off)', async () => {
    const { bridge } = makeBridge({ failState: true });
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    expect(await screen.findByRole('alert')).toBeTruthy();
    for (let i = 0; i < 4; i += 1) expect(boxes[i].checked).toBe(true);
    expect(boxes[4].checked).toBe(false);
    expect(boxes[5].checked).toBe(true);
  });

  it('defaults a partner missing from the state to the defaults (four + teamDispatch on, cross-team off)', async () => {
    const { bridge } = makeBridge({ initial: { codex: { skills: false, knowledge: false, teamStatus: false } } });
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    for (let i = 0; i < 4; i += 1) expect(boxes[i].checked).toBe(true);
    expect(boxes[4].checked).toBe(false);
    expect(boxes[5].checked).toBe(true);
  });

  it('toggles team dispatch through setPartner (S224)', async () => {
    const { bridge, setPartner } = makeBridge();
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    expect(boxes[5].checked).toBe(true);
    fireEvent.click(boxes[5]);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('claude', { teamDispatch: false }));
    await waitFor(() => expect(boxes[5].checked).toBe(false));
    fireEvent.click(boxes[5]);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('claude', { teamDispatch: true }));
    await waitFor(() => expect(boxes[5].checked).toBe(true));
  });

  it('toggles cross-team messaging through setPartner (opt-in)', async () => {
    const { bridge, setPartner } = makeBridge();
    setToolDeliveryBridge(bridge);
    open('claude');
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    expect(boxes[4].checked).toBe(false);
    fireEvent.click(boxes[4]);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('claude', { crossTeam: true }));
    await waitFor(() => expect(boxes[4].checked).toBe(true));
    expect(boxes[0].checked).toBe(true);
    fireEvent.click(boxes[4]);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('claude', { crossTeam: false }));
    await waitFor(() => expect(boxes[4].checked).toBe(false));
  });

  it('shows only the 管理技能 link when the delivery gate is off (active: false)', async () => {
    const { bridge, state, setPartner } = makeBridge({ inactive: true });
    setToolDeliveryBridge(bridge);
    const view = render(
      <I18nProvider locale="zh-CN">
        <PartnerToolSwitches partnerId="claude" />
      </I18nProvider>,
    );
    // Let `state()` resolve; main said active: false, so the whole block stays hidden and only the
    // S197 (#120) skills entry stays at the bottom of the partner settings card.
    const link = await screen.findByRole('button', { name: '管理技能' });
    expect(link.className).toContain('link-btn');
    expect(state).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('.ps-tools-manage[data-partner="claude"]')).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByText('可用的工具')).toBeNull();
    expect(setPartner).not.toHaveBeenCalled();
  });

  it('switches to Settings and scrolls to the skills card from the 管理技能 link (S197 #120)', async () => {
    const { bridge } = makeBridge();
    setToolDeliveryBridge(bridge);
    const screens: string[] = [];
    const onNav = (e: Event) => screens.push((e as CustomEvent<string>).detail);
    window.addEventListener('tellurion:navigate', onNav);
    const card = document.createElement('section');
    card.className = 'card skills-card';
    card.innerHTML = '<h2 class="s-card-title" id="settings-skills-title">技能</h2>';
    const scroll = vi.fn();
    card.scrollIntoView = scroll;
    document.body.appendChild(card);
    try {
      open('claude');
      const link = await screen.findByRole('button', { name: '管理技能' });
      expect(link.className).toContain('link-btn');
      fireEvent.click(link);
      expect(screens).toEqual(['settings']);
      await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
    } finally {
      window.removeEventListener('tellurion:navigate', onNav);
      card.remove();
    }
  });

  it('keeps the 管理技能 link inside the switches block when the gate is open', async () => {
    const { bridge } = makeBridge();
    setToolDeliveryBridge(bridge);
    open('claude');
    await screen.findAllByRole('checkbox');
    expect(screen.getByRole('button', { name: '管理技能' })).toBeTruthy();
    expect(document.querySelector('.ps-tools-manage')).toBeNull();
  });

  it('renders nothing for unknown partner ids', async () => {
    const { bridge, state, setPartner } = makeBridge();
    setToolDeliveryBridge(bridge);
    const view = render(
      <I18nProvider locale="zh-CN">
        <PartnerToolSwitches partnerId="unknown" />
      </I18nProvider>,
    );
    expect(view.container.innerHTML).toBe('');
    expect(state).not.toHaveBeenCalled();
    expect(setPartner).not.toHaveBeenCalled();
  });

  it('shows only the four applicable switches for API partners (deepseek / custom-*) (S219, S224)', async () => {
    const { bridge, setPartner } = makeBridge();
    setToolDeliveryBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <PartnerToolSwitches partnerId="deepseek" />
        <PartnerToolSwitches partnerId="custom-abc" />
      </I18nProvider>,
    );
    const boxes = (await screen.findAllByRole('checkbox')) as HTMLInputElement[];
    // deepseek + custom-abc: teamStatus (default on), crossTeam (opt-in, default off) and teamDispatch (default on), appTools (S418, opt-in) each.
    expect(boxes.map((b) => b.checked)).toEqual([true, false, true, false, true, false, true, false]);
    expect([...document.querySelectorAll('[data-partner="deepseek"] label')].map((el) => el.textContent)).toEqual([
      '团队状态',
      '跨团队发消息',
      '互相派工',
      '定时任务和提议',
    ]);
    // API partners never get the skills delivery, so the skills entry stays hidden.
    expect(screen.queryByRole('button', { name: '管理技能' })).toBeNull();

    fireEvent.click(boxes[1]);
    await waitFor(() => expect(setPartner).toHaveBeenCalledWith('deepseek', { crossTeam: true }));
    expect(setPartner).toHaveBeenCalledTimes(1);
  });

  it('renders nothing in a browser without the preload bridge', () => {
    setToolDeliveryBridge(null);
    const view = render(
      <I18nProvider locale="zh-CN">
        <PartnerToolSwitches partnerId="claude" />
      </I18nProvider>,
    );
    expect(view.container.innerHTML).toBe('');
  });

  it('is wired into PartnerSettingsList for claude, codex and deepseek (S219)', async () => {
    const { bridge, state } = makeBridge();
    setToolDeliveryBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <PartnerSettingsList />
      </I18nProvider>,
    );
    const claudeCard = screen.getByRole('button', { name: '改Claude的昵称' }).closest('.ps-item') as HTMLElement;
    const codexCard = screen.getByRole('button', { name: '改Codex的昵称' }).closest('.ps-item') as HTMLElement;
    const geminiCard = screen.getByRole('button', { name: '改Gemini的昵称' }).closest('.ps-item') as HTMLElement;
    const deepseekCard = screen.getByRole('button', { name: '改DeepSeek的昵称' }).closest('.ps-item') as HTMLElement;

    await waitFor(() => expect(within(claudeCard).getAllByRole('checkbox')).toHaveLength(7));
    expect(within(codexCard).getAllByRole('checkbox')).toHaveLength(7);
    await waitFor(() => expect(within(geminiCard).getAllByRole('checkbox')).toHaveLength(1));
    expect((within(geminiCard).getByRole('checkbox', { name: '互相派工' }) as HTMLInputElement).checked).toBe(true);
    // S219/S224: deepseek is an API partner, so only the team and app tool switches apply to it.
    await waitFor(() => expect(within(deepseekCard).getAllByRole('checkbox')).toHaveLength(4));
    // Gemini can dispatch via a leading @mention, without CLI tool injection.
    expect(state).toHaveBeenCalledTimes(4);

    // Toggling in the card goes to that partner only.
    const skills = within(codexCard).getAllByRole('checkbox')[0];
    fireEvent.click(skills);
    await waitFor(() => expect(bridge.setPartner).toHaveBeenCalledWith('codex', { skills: false }));

    const crossTeam = within(deepseekCard).getAllByRole('checkbox')[1];
    fireEvent.click(crossTeam);
    await waitFor(() => expect(bridge.setPartner).toHaveBeenCalledWith('deepseek', { crossTeam: true }));
  });
});
