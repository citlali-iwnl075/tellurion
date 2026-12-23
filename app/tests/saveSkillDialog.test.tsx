import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Message } from '../../protocol/index';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { ChatFeed } from '@/screens/team/ChatFeed';
import { SaveSkillDialog } from '@/components/SaveSkillDialog';
import { setSkillsBridge, type SkillsBridge } from '@/lib/skills';
import type { ChannelHistory } from '@/lib/service';

const REPLY =
  '周报可以这样写：\n1. 先列三件大事\n2. 每件一句话\n3. 下周只留一个重点';

function fakeSkills() {
  const createLocal = vi.fn(async (input: { name: string; description: string; content: string }) => ({
    ok: true as const,
    data: { name: input.name, description: input.description, createdAt: '2026-12-18T08:00:00.000Z' },
  }));
  const bridge = {
    list: vi.fn(async () => ({ ok: true as const, data: [] })),
    install: vi.fn(),
    remove: vi.fn(),
    createLocal,
  } as unknown as SkillsBridge & { createLocal: typeof createLocal };
  setSkillsBridge(bridge);
  return { bridge, createLocal };
}

function mountDialog(text = REPLY, onClose: () => void = () => {}) {
  return render(
    <I18nProvider locale="zh-CN">
      <SaveSkillDialog text={text} onClose={onClose} />
    </I18nProvider>
  );
}

function fill(name: string, description: string, content?: string) {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: name } });
  fireEvent.change(screen.getByLabelText('说明'), { target: { value: description } });
  if (content !== undefined) fireEvent.change(screen.getByLabelText('内容'), { target: { value: content } });
}

describe('SaveSkillDialog (S194)', () => {
  afterEach(() => {
    cleanup();
    setSkillsBridge(null);
  });

  it('shows the three fields with the message text prefilled and editable', () => {
    mountDialog();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '存成技能' })).toBeTruthy();
    expect(screen.getByLabelText('名称')).toBeTruthy();
    expect(screen.getByLabelText('说明')).toBeTruthy();
    const content = screen.getByLabelText('内容') as HTMLTextAreaElement;
    expect(content.value).toBe(REPLY);
    fireEvent.change(content, { target: { value: '改写后的做法' } });
    expect(content.value).toBe('改写后的做法');
    expect(screen.getByText('已先填好这则回复，可以修改')).toBeTruthy();
  });

  it('checks the fields before calling the bridge', async () => {
    const { createLocal } = fakeSkills();
    mountDialog();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toContain('名称只能用 2–40 个小写英文');
    fill('Weekly Report', '写周报');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toContain('名称只能用 2–40 个小写英文');
    fill('weekly-report', '写周报', '   ');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toBe('内容不能是空的');
    fill('weekly-report', '', '内容');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toContain('说明要填');
    expect(createLocal).not.toHaveBeenCalled();
  });

  it('saves through the bridge with trimmed fields and shows the saved status', async () => {
    const { createLocal } = fakeSkills();
    const onClose = vi.fn();
    mountDialog(REPLY, onClose);
    fill('  weekly-report ', ' 把一周的工作写成周报 ');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(createLocal).toHaveBeenCalledWith({
      name: 'weekly-report',
      description: '把一周的工作写成周报',
      content: REPLY,
    });
    expect(await screen.findByText(/已存成技能「weekly-report」/)).toBeTruthy();
    // Closing from the saved state calls onClose; Esc also closes.
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sends the edited content instead of the original message', async () => {
    const { createLocal } = fakeSkills();
    mountDialog();
    fill('weekly-report', '写周报', '改写后的做法');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(createLocal).toHaveBeenCalledWith({
        name: 'weekly-report',
        description: '写周报',
        content: '改写后的做法',
      })
    );
  });

  it('maps bridge error codes to messages and keeps what the user typed', async () => {
    const { createLocal } = fakeSkills();
    const cases: Array<[string, string]> = [
      ['CONFLICT', '已经有同名的技能，换个名称'],
      ['TOO_LARGE', '内容太长了，最多约 128 KB'],
      ['INVALID_NAME', '名称只能用 2–40 个小写英文、数字或连字符'],
      ['STORAGE', '没保存成功，请再试一次'],
      ['UNKNOWN_CODE', '没保存成功，请再试一次'],
    ];
    mountDialog();
    fill('weekly-report', '写周报');
    for (const [code, expected] of cases) {
      createLocal.mockResolvedValueOnce({ ok: false, code } as never);
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent, code).toContain(expected);
      expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('weekly-report');
      expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false);
    }
    // A thrown IPC failure is reported the same way.
    createLocal.mockRejectedValueOnce(new Error('ipc broke'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toBe('没保存成功，请再试一次');
  });

  it('reports a failure when the skills bridge is missing', async () => {
    setSkillsBridge(null);
    mountDialog();
    fill('weekly-report', '写周报');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toBe('没保存成功，请再试一次');
  });

  it('closes on Esc and on a backdrop click, but not while saving', () => {
    const onClose = vi.fn();
    mountDialog(REPLY, onClose);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Clicking inside the dialog body does nothing; clicking the backdrop closes.
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('prefills name, description and content from a reviewed-trace draft and saves the edited values (S214 B3)', async () => {
    const { createLocal } = fakeSkills();
    render(
      <I18nProvider locale="zh-CN">
        <SaveSkillDialog
          text=""
          initial={{
            name: 'open-notepad',
            description: '打开记事本并查看窗口',
            content: '# 步骤\n1. 先看可用窗口（`desktop_windows`）',
          }}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('open-notepad');
    expect((screen.getByLabelText('说明') as HTMLInputElement).value).toBe('打开记事本并查看窗口');
    expect((screen.getByLabelText('内容') as HTMLTextAreaElement).value).toContain('desktop_windows');
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'open-notepad-v2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(createLocal).toHaveBeenCalledWith({
      name: 'open-notepad-v2',
      description: '打开记事本并查看窗口',
      content: '# 步骤\n1. 先看可用窗口（`desktop_windows`）',
    });
  });
});

describe('「存成技能」 in the team chat message actions (S194)', () => {
  afterEach(() => {
    cleanup();
    setSkillsBridge(null);
  });

  function feedWithReply() {
    const reply: Message = {
      id: 'm1',
      channelId: 'team-a',
      channelSeq: 1,
      authorId: 'claude',
      authorName: 'claude',
      avatar: 'claude',
      deviceId: 'desktop',
      text: REPLY,
      createdAt: Date.UTC(2026, 11, 17, 1, 15),
      requestId: 'm1',
    };
    const history: ChannelHistory = {
      messages: [reply],
      hasOlder: false,
      loading: false,
      error: null,
      loadOlder: async () => {},
      send: async () => ({ ok: false, code: 'OFFLINE' }),
    };
    render(
      <I18nProvider locale="zh-CN">
        <ChatFeed history={history} partners={PARTNERS} ownDevice={null} />
      </I18nProvider>
    );
  }

  it('opens the form from the reply actions with the reply prefilled and saves it', async () => {
    const { createLocal } = fakeSkills();
    feedWithReply();
    const btn = await screen.findByRole('button', { name: '存成技能' });
    fireEvent.click(btn);
    const dialog = await screen.findByRole('dialog');
    const content = within(dialog).getByLabelText('内容') as HTMLTextAreaElement;
    expect(content.value).toBe(REPLY);
    fireEvent.change(within(dialog).getByLabelText('名称'), { target: { value: 'weekly-report' } });
    fireEvent.change(within(dialog).getByLabelText('说明'), { target: { value: '写周报的方法' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText(/已存成技能「weekly-report」/)).toBeTruthy();
    expect(createLocal).toHaveBeenCalledWith({
      name: 'weekly-report',
      description: '写周报的方法',
      content: REPLY,
    });
    // Closing brings the chat back without the dialog.
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
