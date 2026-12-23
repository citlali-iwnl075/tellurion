import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DemoSkillDraft, DesktopTrace } from '../src/shared/control/desktopTrace';
import { I18nProvider } from '@/i18n';
import { DesktopTraceDialog } from '@/components/DesktopTraceDialog';
import { setDesktopTaskBridge, type DesktopTaskBridge } from '@/lib/desktopTask';
import { setSkillsBridge, type SkillsBridge } from '@/lib/skills';

const TRACE: DesktopTrace = {
  version: 1,
  userText: '在记事本里输入周报',
  partnerId: 'deepseek',
  targetProgram: 'notepad.exe',
  startedAt: 1000,
  durationMs: 2300,
  truncated: false,
  steps: [
    { index: 0, atMs: 0, tool: 'desktop_windows', ok: true, summary: '查看可用窗口', detail: '可用窗口：记事本' },
    { index: 1, atMs: 100, tool: 'desktop_look', ok: true, summary: '查看窗口控件', detail: '控件 2 个：button「保存」、edit「文件名」' },
    { index: 2, atMs: 200, tool: 'desktop_type', ok: true, summary: '在窗口里输入文字', input: '机密文字' },
    { index: 3, atMs: 300, tool: 'desktop_focus', ok: true, summary: '把目标窗口切到前台' },
  ],
};

const DRAFT: DemoSkillDraft = {
  name: 'type-in-notepad',
  description: '在记事本里输入周报',
  content: '# 步骤\n1. 查看可用窗口（`desktop_windows`）\n2. 输入文字（`desktop_type`）',
  provider: 'deepseek',
  valid: true,
};

function fakeBridge(over: Partial<DesktopTaskBridge> = {}) {
  const discardTrace = vi.fn(async () => ({ ok: true as const, data: true }));
  const draftSkill = vi.fn(async () => ({ ok: true as const, data: DRAFT }));
  const lastTrace = vi.fn(async () => ({ ok: true as const, data: TRACE }));
  const bridge = {
    send: vi.fn(),
    stop: vi.fn(async () => true),
    lastTrace,
    discardTrace,
    draftSkill,
    ...over,
  } as unknown as DesktopTaskBridge;
  setDesktopTaskBridge(bridge);
  return { bridge, discardTrace, draftSkill, lastTrace };
}

function fakeSkills() {
  const createLocal = vi.fn(async (input: { name: string; description: string; content: string }) => ({
    ok: true as const,
    data: { name: input.name, description: input.description, createdAt: '2026-12-19T08:00:00.000Z' },
  }));
  setSkillsBridge({ list: vi.fn(), install: vi.fn(), remove: vi.fn(), createLocal } as unknown as SkillsBridge);
  return { createLocal };
}

function mount(
  props: Partial<{ channelId: string; trace: DesktopTrace; onClose: () => void; onDiscarded: () => void }> = {}
) {
  const onClose = vi.fn();
  const onDiscarded = vi.fn();
  render(
    <I18nProvider locale="zh-CN">
      <DesktopTraceDialog channelId="d-1" trace={TRACE} onClose={onClose} onDiscarded={onDiscarded} {...props} />
    </I18nProvider>
  );
  return { onClose, onDiscarded };
}

afterEach(() => {
  cleanup();
  setDesktopTaskBridge(undefined);
  setSkillsBridge(null);
});

describe('DesktopTraceDialog preview (S214 B2)', () => {
  it('lists every step with tool, status, summary, detail and typed text', () => {
    fakeBridge();
    mount();
    expect(screen.getByRole('heading', { name: '把这次操作存成技能' })).toBeTruthy();
    expect(screen.getByText(/notepad\.exe · 4 步/)).toBeTruthy();
    expect(screen.getByText('在记事本里输入周报', { exact: false })).toBeTruthy();
    expect(screen.getByText('desktop_windows')).toBeTruthy();
    expect(screen.getByText('desktop_type')).toBeTruthy();
    expect(screen.getByText('可用窗口：记事本')).toBeTruthy();
    expect(screen.getByText('控件 2 个：button「保存」、edit「文件名」')).toBeTruthy();
    expect(screen.getByText('机密文字')).toBeTruthy();
    expect(screen.getByText(/只放在主程序内存里，没截图、没读输入框的值/)).toBeTruthy();
  });

  it('lets the user delete a step detail and mask typed text, and restore them', () => {
    fakeBridge();
    mount();
    const dropButtons = screen.getAllByRole('button', { name: '删除详情' });
    fireEvent.click(dropButtons[0]);
    expect(screen.queryByText('可用窗口：记事本')).toBeNull();
    expect(screen.getByText('详情已删除（不会送出）')).toBeTruthy();
    expect(screen.getByRole('button', { name: '恢复详情' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复详情' }));
    expect(screen.getByText('可用窗口：记事本')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '打码' }));
    expect(screen.queryByText('机密文字')).toBeNull();
    expect(screen.getByText('已打码（不会送出）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    expect(screen.getByText('机密文字')).toBeTruthy();
  });

  it('unchecks a step so it is left out of the review', () => {
    fakeBridge();
    mount();
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.every((b) => b.checked)).toBe(true);
    fireEvent.click(boxes[1]);
    expect(boxes[1].checked).toBe(false);
    expect((screen.getByRole('button', { name: '请伙伴整理成技能' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('disables drafting and manual fill when no step is kept', () => {
    fakeBridge();
    mount();
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    expect((screen.getByRole('button', { name: '请伙伴整理成技能' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '直接手填' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '丢弃这次记录' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('closes on cancel, on Esc and on a backdrop click without calling any model', () => {
    const { draftSkill } = fakeBridge();
    const { onClose } = mount();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement!);
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(draftSkill).not.toHaveBeenCalled();
  });
});

describe('DesktopTraceDialog discard (S214 B2)', () => {
  it('discards the trace in main memory and closes', async () => {
    const { discardTrace } = fakeBridge();
    const { onClose, onDiscarded } = mount();
    fireEvent.click(screen.getByRole('button', { name: '丢弃这次记录' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(discardTrace).toHaveBeenCalledWith('d-1');
    expect(onDiscarded).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open with an error when discarding fails', async () => {
    fakeBridge({ discardTrace: vi.fn(async () => ({ ok: false as const, code: 'FAILED' })) });
    const { onClose } = mount();
    fireEvent.click(screen.getByRole('button', { name: '丢弃这次记录' }));
    expect((await screen.findByRole('alert')).textContent).toBe('没能丢弃这次记录，请再试一次');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('still closes when the bridge has no discardTrace (older preload)', () => {
    fakeBridge({ discardTrace: undefined });
    const { onClose, onDiscarded } = mount();
    fireEvent.click(screen.getByRole('button', { name: '丢弃这次记录' }));
    expect(onClosed(onClose, onDiscarded)).toBe(true);
  });
});

function onClosed(onClose: ReturnType<typeof vi.fn>, onDiscarded: ReturnType<typeof vi.fn>): boolean {
  return onClose.mock.calls.length === 1 && onDiscarded.mock.calls.length === 1;
}

describe('DesktopTraceDialog draft flow (S214 B3)', () => {
  it('sends only the reviewed steps to the partner and prefills SaveSkillDialog with the draft', async () => {
    const { draftSkill } = fakeBridge();
    fakeSkills();
    mount();

    // Drop step 0's detail, uncheck step 1, mask step 2's typed text.
    fireEvent.click(screen.getAllByRole('button', { name: '删除详情' })[0]);
    fireEvent.click(screen.getAllByRole('checkbox')[1]);
    fireEvent.click(screen.getByRole('button', { name: '打码' }));
    fireEvent.click(screen.getByRole('button', { name: '请伙伴整理成技能' }));

    await waitFor(() => expect(draftSkill).toHaveBeenCalledTimes(1));
    expect(draftSkill).toHaveBeenCalledWith('d-1', {
      steps: [
        { tool: 'desktop_windows', ok: true, summary: '查看可用窗口' },
        { tool: 'desktop_type', ok: true, summary: '在窗口里输入文字' },
        { tool: 'desktop_focus', ok: true, summary: '把目标窗口切到前台' },
      ],
    });

    // SaveSkillDialog opens prefilled with the draft.
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: '存成技能' })).toBeTruthy();
    expect((within(dialog).getByLabelText('名称') as HTMLInputElement).value).toBe('type-in-notepad');
    expect((within(dialog).getByLabelText('说明') as HTMLInputElement).value).toBe('在记事本里输入周报');
    expect((within(dialog).getByLabelText('内容') as HTMLTextAreaElement).value).toContain('desktop_windows');
  });

  it('shows a drafting state and ignores Esc while the model is being called', async () => {
    let resolve: ((v: { ok: true; data: DemoSkillDraft }) => void) | null = null;
    const draftSkill = vi.fn(
      () =>
        new Promise<{ ok: true; data: DemoSkillDraft }>((r) => {
          resolve = r;
        })
    );
    fakeBridge({ draftSkill });
    const { onClose } = mount();
    fireEvent.click(screen.getByRole('button', { name: '请伙伴整理成技能' }));
    expect(screen.getByRole('button', { name: '整理中…' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onClose).not.toHaveBeenCalled();
    resolve!({ ok: true, data: DRAFT });
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('shows a readable error and offers manual fill when drafting fails', async () => {
    const cases: Array<[string, string]> = [
      ['UNPARSED', '伙伴整理的结果格式不对，可以直接手填'],
      ['NO_PROVIDER', '没有可用的伙伴模型可整理（请先到设置填 API Key），可以直接手填'],
      ['FAILED', '整理没成功，可以直接手填'],
      ['NO_TRACE', '这次操作记录已经不在了'],
    ];
    for (const [code, expected] of cases) {
      cleanup();
      fakeBridge({ draftSkill: vi.fn(async () => ({ ok: false as const, code })) });
      fakeSkills();
      mount();
      fireEvent.click(screen.getByRole('button', { name: '请伙伴整理成技能' }));
      expect((await screen.findByRole('alert')).textContent).toBe(expected);
      // The dialog is still open and manual fill becomes a prefilled SaveSkillDialog.
      fireEvent.click(screen.getByRole('button', { name: '直接手填' }));
      expect(within(await screen.findByRole('dialog')).getByRole('heading', { name: '存成技能' })).toBeTruthy();
    }
  });

  it('manual fill builds the draft locally from the reviewed steps only (no model call)', async () => {
    const { draftSkill } = fakeBridge();
    fakeSkills();
    mount();
    fireEvent.click(screen.getAllByRole('checkbox')[0]); // exclude step 0
    fireEvent.click(screen.getByRole('button', { name: '打码' })); // mask step 2's input
    fireEvent.click(screen.getByRole('button', { name: '直接手填' }));
    expect(draftSkill).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    const content = (within(dialog).getByLabelText('内容') as HTMLTextAreaElement).value;
    expect(content).toContain('# 电脑操作技能草稿');
    expect(content).toContain('控件 2 个：button「保存」、edit「文件名」');
    expect(content).toContain('在窗口里输入文字（桌面工具 `desktop_type`）');
    expect(content).not.toContain('机密文字');
    expect(content).not.toContain('desktop_windows');
    expect(content).not.toContain('可用窗口：记事本');
  });
});
