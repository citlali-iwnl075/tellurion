// S84: team member nicknames — the display-name helper, the mock's setTeamNickname rules,
// the new-team dialog's optional nickname inputs, the team settings rows (save / clear / errors /
// request-id reuse) and every place inside a team that should show the nickname.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest, teamDisplayName } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

let svc: MemoryService;
let offNav: () => void;

const home = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
const team = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);

const channelOf = (id: string) => svc.channelList.find((c) => c.id === id)!;
const nickOf = (id: string, partnerId: string) => channelOf(id).members?.find((m) => m.partnerId === partnerId)?.nickname ?? null;

/** The nickname row of one member inside the team settings dialog. */
function nickRow(dialog: HTMLElement, originalName: string): HTMLElement {
  return within(dialog).getByLabelText(`「${originalName}」的称呼`).closest('.team-nick-row') as HTMLElement;
}

async function openSettings(): Promise<HTMLElement> {
  team();
  await screen.findByText(/后端第一版已提交/);
  fireEvent.click(screen.getByRole('button', { name: '团队设置' }));
  return screen.getByRole('dialog', { name: '团队设置' });
}

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
  svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
  localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
  offNav = onNavigateRequest(() => {});
});

afterEach(() => {
  cleanup();
  offNav();
  setServiceBridge(undefined);
});

describe('teamDisplayName', () => {
  const partner = { id: 'gemini', nickname: '哈基米' };

  it('shows the team nickname when set and the partner name otherwise', () => {
    expect(teamDisplayName({ members: [{ partnerId: 'gemini', nickname: '阿米' }] }, partner)).toBe('阿米');
    expect(teamDisplayName({ members: [{ partnerId: 'gemini', nickname: null }] }, partner)).toBe('哈基米');
    expect(teamDisplayName({ members: [{ partnerId: 'gemini', nickname: '   ' }] }, partner)).toBe('哈基米');
    expect(teamDisplayName({ members: [] }, partner)).toBe('哈基米');
    expect(teamDisplayName({ members: [{ partnerId: 'claude', nickname: '老板' }] }, partner)).toBe('哈基米');
  });

  it('leaves the name alone outside a team (no channel, or a direct channel with no members)', () => {
    expect(teamDisplayName(null, partner)).toBe('哈基米');
    expect(teamDisplayName(undefined, partner)).toBe('哈基米');
    expect(teamDisplayName({} as { members?: undefined }, partner)).toBe('哈基米');
  });
});

describe('mock setTeamNickname follows the service rules', () => {
  it('saves, trims and clears, and keeps members in partner order', async () => {
    const res = await svc.setTeamNickname('tellurion', 'gemini', 'r1', ' 阿米 ');
    expect(res.ok).toBe(true);
    expect(nickOf('tellurion', 'gemini')).toBe('阿米');
    expect(channelOf('tellurion').members!.map((m) => m.partnerId)).toEqual(['claude', 'codex', 'deepseek', 'gemini']);
    expect(res.ok && res.data.kind).toBe('channelsChanged');

    const clear = await svc.setTeamNickname('tellurion', 'gemini', 'r2', '   ');
    expect(clear.ok).toBe(true);
    expect(nickOf('tellurion', 'gemini')).toBeNull();
  });

  it('replays the same request id with the same content and answers 409 for other content or another target', async () => {
    const first = await svc.setTeamNickname('tellurion', 'claude', 'same', '老板');
    expect(first.ok).toBe(true);
    const again = await svc.setTeamNickname('tellurion', 'claude', 'same', '老板');
    expect(again.ok && first.ok && again.data.id === first.data.id).toBe(true);
    expect(nickOf('tellurion', 'claude')).toBe('老板');

    expect(await svc.setTeamNickname('tellurion', 'claude', 'same', '别的')).toMatchObject({ ok: false, status: 409, code: 'REQUEST_ID_REUSED' });
    expect(await svc.setTeamNickname('tellurion', 'gemini', 'same', '老板')).toMatchObject({ ok: false, status: 409, code: 'REQUEST_ID_REUSED' });
    expect(nickOf('tellurion', 'claude')).toBe('老板');
    expect(nickOf('tellurion', 'gemini')).toBeNull();
  });

  it('answers 404 for a partner not on the team or an unknown team, 400 for a bad nickname', async () => {
    expect(await svc.setTeamNickname('tellurion', 'nobody', 'r1', 'x')).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' });
    expect(await svc.setTeamNickname('nope', 'claude', 'r2', 'x')).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' });
    expect(await svc.setTeamNickname('tellurion', 'claude', 'r3', 'a'.repeat(41))).toMatchObject({ ok: false, status: 400, code: 'INVALID' });
    expect(await svc.setTeamNickname('tellurion', 'claude', 'r4', '老板\n新行')).toMatchObject({ ok: false, status: 400, code: 'INVALID' });
    expect(nickOf('tellurion', 'claude')).toBeNull();
    // A 40-character name is still fine (counted as characters, not UTF-16 units).
    expect((await svc.setTeamNickname('tellurion', 'claude', 'r5', '👍'.repeat(40))).ok).toBe(true);
    expect(nickOf('tellurion', 'claude')).toBe('👍'.repeat(40));
  });

  it('createTeam saves the nicknames it is given and refuses bad lists with 400', async () => {
    const ok = await svc.createTeam({
      requestId: 'c1',
      name: '测试队',
      memberIds: ['claude', 'gemini'],
      firstMessage: null,
      nicknames: [{ partnerId: 'claude', nickname: ' 老板 ' }],
    });
    expect(ok.ok).toBe(true);
    const created = svc.channelList.find((c) => c.name === '测试队')!;
    expect(created.members).toEqual([
      { partnerId: 'claude', nickname: '老板' },
      { partnerId: 'gemini', nickname: null },
    ]);

    const bad = await Promise.all([
      svc.createTeam({ requestId: 'c2', name: '重复', memberIds: ['claude'], firstMessage: null, nicknames: [{ partnerId: 'claude', nickname: 'a' }, { partnerId: 'claude', nickname: 'b' }] }),
      svc.createTeam({ requestId: 'c3', name: '外人', memberIds: ['claude'], firstMessage: null, nicknames: [{ partnerId: 'gemini', nickname: 'a' }] }),
      svc.createTeam({ requestId: 'c4', name: '太长', memberIds: ['claude'], firstMessage: null, nicknames: [{ partnerId: 'claude', nickname: 'a'.repeat(41) }] }),
      svc.createTeam({ requestId: 'c5', name: '空', memberIds: ['claude'], firstMessage: null, nicknames: [{ partnerId: 'claude', nickname: '   ' }] }),
    ]);
    for (const r of bad) expect(r).toMatchObject({ ok: false, status: 400, code: 'INVALID' });
    expect(svc.channelList.some((c) => ['重复', '外人', '太长', '空'].includes(c.name))).toBe(false);
  });
});

describe('new team dialog: optional nicknames', () => {
  it('sends only the non-blank nicknames with createTeam and stores them on the team', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    fireEvent.click(screen.getByRole('button', { name: '+ 新建团队' }));
    const dialog = screen.getByRole('dialog', { name: '新建团队' });
    fireEvent.change(within(dialog).getByLabelText('团队名称'), { target: { value: '网站改版' } });

    const claudeInput = within(dialog).getByLabelText('Claude 在团队里的称呼') as HTMLInputElement;
    expect(claudeInput.placeholder).toBe('Claude');
    expect(claudeInput.maxLength).toBe(40);
    fireEvent.change(claudeInput, { target: { value: ' 老板 ' } });
    // A blank field is not sent at all.
    fireEvent.change(within(dialog).getByLabelText('Gemini 在团队里的称呼'), { target: { value: '   ' } });
    // Only picked partners show an input: unpick Codex and her field disappears.
    fireEvent.click(within(dialog).getByRole('button', { name: /Codex/ }));
    expect(within(dialog).queryByLabelText('Codex 在团队里的称呼')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    await waitFor(() => expect(svc.createTeamRequests).toHaveLength(1));
    const req = svc.createTeamRequests[0]!;
    expect(req.memberIds).toEqual(['claude', 'gemini', 'deepseek']);
    expect(req.nicknames).toEqual([{ partnerId: 'claude', nickname: '老板' }]);
    const created = svc.channelList.find((c) => c.name === '网站改版')!;
    expect(created.members?.find((m) => m.partnerId === 'claude')?.nickname).toBe('老板');
    expect(created.members?.find((m) => m.partnerId === 'gemini')?.nickname).toBeNull();
  });

  it('without any nickname the request carries no nicknames field', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    fireEvent.click(screen.getByRole('button', { name: '+ 新建团队' }));
    const dialog = screen.getByRole('dialog', { name: '新建团队' });
    fireEvent.change(within(dialog).getByLabelText('团队名称'), { target: { value: '没称呼' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    await waitFor(() => expect(svc.createTeamRequests).toHaveLength(1));
    expect(svc.createTeamRequests[0]!.nicknames).toBeUndefined();
  });

  it('a nickname longer than 40 characters is refused with a plain message and nothing is sent', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    fireEvent.click(screen.getByRole('button', { name: '+ 新建团队' }));
    const dialog = screen.getByRole('dialog', { name: '新建团队' });
    fireEvent.change(within(dialog).getByLabelText('Claude 在团队里的称呼'), { target: { value: 'a'.repeat(41) } });
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', '称呼最多 40 字');
    expect(svc.createTeamRequests).toHaveLength(0);
  });
});

describe('team settings: change and clear a member nickname', () => {
  it.each(['tellurion', 'legacy-id'])('saves a nickname for a member of team %s and displays it', async teamId => {
    svc.channelList = svc.channelList.map(c => c.teamId === 'tellurion' ? { ...c, teamId } : c);
    const dialog = await openSettings();
    const row = nickRow(dialog, 'Gemini');
    const input = within(row).getByLabelText('「Gemini」的称呼') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('Gemini');
    // No nickname yet: 清除称呼 has nothing to clear.
    expect((within(row).getByRole('button', { name: '清除称呼' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(input, { target: { value: ' 阿米 ' } });
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    await waitFor(() => expect(nickOf('tellurion', 'gemini')).toBe('阿米'));
    expect(svc.setNicknameRequests).toHaveLength(1);
    // The value is trimmed before it is sent.
    expect(svc.setNicknameRequests[0]).toMatchObject({ teamId, partnerId: 'gemini', nickname: '阿米' });
    await waitFor(() => expect(input.value).toBe('阿米'));
    // The team reloads on channelsChanged, so 清除称呼 now has something to clear.
    await waitFor(() => expect((within(row).getByRole('button', { name: '清除称呼' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('clears a nickname with 清除称呼 and the partner name comes back', async () => {
    await svc.setTeamNickname('tellurion', 'gemini', 'seed', '阿米');
    const dialog = await openSettings();
    const row = nickRow(dialog, 'Gemini');
    const input = within(row).getByLabelText('「Gemini」的称呼') as HTMLInputElement;
    expect(input.value).toBe('阿米');

    fireEvent.click(within(row).getByRole('button', { name: '清除称呼' }));
    await waitFor(() => expect(nickOf('tellurion', 'gemini')).toBeNull());
    expect(svc.setNicknameRequests.at(-1)).toMatchObject({ teamId: 'tellurion', partnerId: 'gemini', nickname: null });
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('only disables the row buttons while the request is in flight and keeps the button text', async () => {
    const dialog = await openSettings();
    const row = nickRow(dialog, 'Gemini');
    const input = within(row).getByLabelText('「Gemini」的称呼');
    let release!: () => void;
    const orig = svc.setTeamNickname.bind(svc);
    svc.setTeamNickname = (teamId, partnerId, requestId, nickname) =>
      new Promise((resolve) => {
        release = () => resolve(orig(teamId, partnerId, requestId, nickname));
      });
    fireEvent.change(input, { target: { value: '阿米' } });
    const save = within(row).getByRole('button', { name: '保存称呼' }) as HTMLButtonElement;
    fireEvent.click(save);
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(save.textContent).toBe('保存称呼');
    expect((within(row).getByRole('button', { name: '清除称呼' }) as HTMLButtonElement).disabled).toBe(true);
    release();
    await waitFor(() => expect(nickOf('tellurion', 'gemini')).toBe('阿米'));
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(save.textContent).toBe('保存称呼');
  });

  it('retries a failed save with the same request id', async () => {
    const dialog = await openSettings();
    const row = nickRow(dialog, 'Gemini');
    const orig = svc.setTeamNickname.bind(svc);
    let fail = true;
    const ids: string[] = [];
    svc.setTeamNickname = async (teamId, partnerId, requestId, nickname) => {
      ids.push(requestId);
      if (fail) return { ok: false, code: 'UNKNOWN', status: 500 };
      return orig(teamId, partnerId, requestId, nickname);
    };
    fireEvent.change(within(row).getByLabelText('「Gemini」的称呼'), { target: { value: '阿米' } });
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    expect(await within(row).findByRole('alert')).toHaveProperty('textContent', '没保存成功，再试一次');
    expect(nickOf('tellurion', 'gemini')).toBeNull();

    fail = false;
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    await waitFor(() => expect(nickOf('tellurion', 'gemini')).toBe('阿米'));
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    // A different value afterwards gets a fresh request id.
    fireEvent.change(within(row).getByLabelText('「Gemini」的称呼'), { target: { value: '小米' } });
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    await waitFor(() => expect(nickOf('tellurion', 'gemini')).toBe('小米'));
    expect(ids).toHaveLength(3);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('explains 409, 400 and 404 in plain language', async () => {
    const dialog = await openSettings();
    const row = nickRow(dialog, 'Gemini');
    const input = within(row).getByLabelText('「Gemini」的称呼');
    const origin = svc.setTeamNickname.bind(svc);

    svc.setTeamNickname = async () => ({ ok: false, code: 'REQUEST_ID_REUSED', status: 409 });
    fireEvent.change(input, { target: { value: '阿米' } });
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    expect(await within(row).findByRole('alert')).toHaveProperty('textContent', '这个称呼刚被改过，已经更新，再操作一次');

    svc.setTeamNickname = async () => ({ ok: false, code: 'INVALID', status: 400 });
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    expect(await within(row).findByRole('alert')).toHaveProperty('textContent', '称呼最多 40 字，不能有换行或特殊符号');

    svc.setTeamNickname = async () => ({ ok: false, code: 'NOT_FOUND', status: 404 });
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    expect(await within(row).findByRole('alert')).toHaveProperty('textContent', '这位伙伴已经不在这个团队里了');

    // Typing 41 characters never reaches the service; the message is the same plain 40-character limit.
    svc.setTeamNickname = origin;
    fireEvent.change(input, { target: { value: 'a'.repeat(41) } });
    fireEvent.click(within(row).getByRole('button', { name: '保存称呼' }));
    expect(await within(row).findByRole('alert')).toHaveProperty('textContent', '称呼最多 40 字');
    expect(nickOf('tellurion', 'gemini')).toBeNull();
  });

  it('Enter in a nickname field saves that nickname and keeps the dialog open', async () => {
    const dialog = await openSettings();
    const row = nickRow(dialog, 'Gemini');
    const input = within(row).getByLabelText('「Gemini」的称呼');
    fireEvent.change(input, { target: { value: '阿米' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(nickOf('tellurion', 'gemini')).toBe('阿米'));
    expect(screen.getByRole('dialog', { name: '团队设置' })).toBeTruthy();
    expect(svc.patchTeamRequests).toHaveLength(0);
  });
});

describe('inside a team, the nickname is shown everywhere the partner appears', () => {
  beforeEach(async () => {
    await svc.setTeamNickname('tellurion', 'claude', 'n1', '老板');
    await svc.setTeamNickname('tellurion', 'gemini', 'n2', '阿米');
  });

  it('avatar bar, chat author names, @ picker chips and the @ prefix', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);

    // Avatar bar. Scoped on purpose: a screen-wide getByRole with an accessible name walks every button in
    // the feed (~0.3 s per call in jsdom, measured), which alone pushed this test near vitest's 5 s timeout.
    expect([...document.querySelectorAll('.partner-chip-name')].map((el) => el.textContent)).toEqual(['老板', 'Codex', '阿米', 'DeepSeek']);
    const chips = within(document.querySelector('.partner-chip-bar') as HTMLElement);
    expect(chips.getByRole('button', { name: '老板：改模型和思考强度' })).toBeTruthy();

    // Chat feed author names.
    const speakers = [...document.querySelectorAll('.script-speaker')].map((el) => el.textContent ?? '');
    expect(speakers).toContain('老板');
    expect(speakers).toContain('阿米');
    expect(speakers).not.toContain('Claude');
    expect(speakers).not.toContain('Gemini');

    // Bottom-row「发给」dropdown: defaults to everyone and lists members with their team nicknames.
    const picker = screen.getByRole('group', { name: '发给' });
    expect(within(picker).getByRole('button', { name: /发给 全体/ })).toBeTruthy();
    fireEvent.click(within(picker).getByRole('button', { name: /发给 全体/ }));
    expect(within(picker).getByRole('menuitemcheckbox', { name: /老板/ })).toBeTruthy();
    expect(within(picker).getByRole('menuitemcheckbox', { name: /阿米/ })).toBeTruthy();

    // Picking 老板 prefixes @老板 and routes to claude.
    fireEvent.click(within(picker).getByRole('menuitemcheckbox', { name: /老板/ }));
    fireEvent.change(screen.getByRole('textbox', { name: /对伙伴说点什么/ }), { target: { value: '看一下' } });
    fireEvent.click(within(document.querySelector('.team-composer') as HTMLElement).getByRole('button', { name: '发送' }));
    await waitFor(async () => {
      const page = await svc.messages('tellurion', null, 1);
      expect(page.ok && page.data.items[0]!.text).toBe('@老板 看一下');
    });
    expect([...svc.sentRecipients.values()]).toEqual([['claude']]);
  });

  it('parallel view column titles and headings', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    team();
    await waitFor(() => expect(document.querySelectorAll('.pv-head-name').length).toBe(4));
    expect([...document.querySelectorAll('.pv-head-name')].map((el) => el.textContent)).toEqual(['老板', 'Codex', '阿米', 'DeepSeek']);
    expect(document.querySelector('.pv-col[aria-label="老板"]')).toBeTruthy();
    expect(document.querySelector('.pv-col[aria-label="阿米"]')).toBeTruthy();
  });

  it('board assign dropdown and the 负责 line', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    fireEvent.click(within(drawer).getByRole('tab', { name: '看板' }));
    await waitFor(() => expect(document.querySelector('.board-bar')).toBeTruthy());

    // task-2 is already assigned to claude → 老板 认领.
    const titles = [...document.querySelectorAll('.board-title')] as HTMLElement[];
    const task2 = titles.find((el) => el.textContent === '团队频道接上本机服务')!.closest('.board-mini') as HTMLElement;
    expect(within(task2).getByText('老板 认领')).toBeTruthy();

    const select = within(task2).getByLabelText('「团队频道接上本机服务」指派给') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['不指派', '老板', 'Codex', '阿米', 'DeepSeek']);
    expect(select.value).toBe('claude');

    // Assign gemini → the card says 阿米 认领.
    fireEvent.change(select, { target: { value: 'gemini' } });
    await waitFor(() => expect(within(task2).getByText('阿米 认领')).toBeTruthy());
  });

  it('other teams and the partner page are not affected', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    expect([...document.querySelectorAll('.partner-chip-name')].map((el) => el.textContent)).toEqual(['老板', 'Codex', '阿米', 'DeepSeek']);
    // Switching to 示例团队 (no nicknames of its own): original names.
    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="physics"]')!);
    await waitFor(() => expect([...document.querySelectorAll('.partner-chip-name')].map((el) => el.textContent)).toEqual(['Claude', 'Gemini']));
  });
});
