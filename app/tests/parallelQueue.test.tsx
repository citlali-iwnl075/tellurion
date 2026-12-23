// S77: 「排队中 N」 chip opens the queue list; 「优先发送」 moves a queued message to the front.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });

/** Send a message to Codex's own thread; the mock puts it in that partner's queue. */
async function queueToCodex(requestId: string, text: string) {
  await act(async () => {
    await svc.send('d-tellurion-codex', requestId, text, null);
  });
}

const codexQueue = () => svc.directActivities.get('d-tellurion-codex')?.queue ?? [];

/** Rows of the open queue list, in order. */
function queueRows(col: HTMLElement) {
  const dialog = within(col).getByRole('dialog', { name: '排队中的消息' });
  return [...dialog.querySelectorAll('.pv-queue-item')].map((li) => ({
    text: li.querySelector('.pv-queue-text')!.textContent ?? '',
    next: li.querySelector('.pv-queue-next')?.textContent ?? null,
    button: li.querySelector('button') as HTMLButtonElement | null,
  }));
}

describe('parallel queue list and 优先发送 (S77)', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    svc.teamActivities.clear();
    setServiceBridge(svc);
  });

  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('老资料没有 queue：chip 仍是按钮但不能展开', async () => {
    ui();
    const claude = await waitFor(() => column('Claude'));
    // The demo seed has queued: 1 but no queue array (older data).
    const chip = await within(claude).findByRole('button', { name: '已排队 1 条' });
    expect((chip as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(chip);
    expect(within(claude).queryByRole('dialog')).toBeNull();
  });

  it('点 chip 展开清单：第一列标「下一个」没有按钮，其他列有「优先发送」；找不到讯息显示 #channelSeq；第一行太长会截断', async () => {
    const longFirst = '这是一行很长的讯息开头'.repeat(8);
    ui();
    const codex = await waitFor(() => column('Codex'));
    await queueToCodex('q-1', `${longFirst}\n第二行不该出现在清单里`);
    await queueToCodex('q-2', '第二则讯息');
    // A queue entry whose message never loaded into this column's history.
    await act(async () => {
      const cur = svc.directActivities.get('d-tellurion-codex')!;
      svc.setActivity('d-tellurion-codex', {
        queued: 3,
        queue: [...(cur.queue ?? []), { runId: 'run-ghost', messageId: 'no-such-message', channelSeq: 42 }],
      });
    });

    const chip = await within(codex).findByRole('button', { name: '已排队 3 条' });
    expect(chip.getAttribute('aria-haspopup')).toBe('dialog');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(chip);
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(within(codex).getByRole('dialog', { name: '排队中的消息' })).toBeTruthy();

    await waitFor(() => expect(queueRows(codex)).toHaveLength(3));
    const rows = queueRows(codex);
    // First row: first line only, cut short, marked 下一个, no button.
    expect(rows[0]!.text.startsWith('这是一行很长的讯息开头')).toBe(true);
    expect(rows[0]!.text).not.toContain('第二行');
    expect(rows[0]!.text.endsWith('…')).toBe(true);
    expect(rows[0]!.text.length).toBeLessThanOrEqual(61);
    expect(rows[0]!.next).toBe('下一个');
    expect(rows[0]!.button).toBeNull();
    // Second row: its first line + a 优先发送 button.
    expect(rows[1]!.text).toBe('第二则讯息');
    expect(rows[1]!.next).toBeNull();
    expect(rows[1]!.button!.textContent).toBe('优先发送');
    expect(rows[1]!.button!.disabled).toBe(false);
    // Missing message falls back to #channelSeq.
    expect(rows[2]!.text).toBe('#42');
    expect(rows[2]!.button!.textContent).toBe('优先发送');
  });

  it('按「优先发送」后清单按回传的 DirectActivity 重排；处理中按钮只禁用、文字不变', async () => {
    ui();
    const codex = await waitFor(() => column('Codex'));
    await queueToCodex('q-1', '第一则');
    await queueToCodex('q-2', '第二则');
    await queueToCodex('q-3', '第三则');
    const [first, second, third] = codexQueue();
    expect(codexQueue().map((q) => q.messageId)).toHaveLength(3);

    const chip = await within(codex).findByRole('button', { name: '已排队 3 条' });
    fireEvent.click(chip);
    await waitFor(() => expect(queueRows(codex).map((r) => r.text)).toEqual(['第一则', '第二则', '第三则']));

    // Hold the answer so the pending state is visible.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = svc.prioritizeRun.bind(svc);
    const spy = vi.fn(async (runId: string) => {
      await gate;
      return real(runId);
    });
    svc.prioritizeRun = spy;

    fireEvent.click(queueRows(codex)[2]!.button!);
    await waitFor(() => {
      const buttons = queueRows(codex).map((r) => r.button).filter(Boolean) as HTMLButtonElement[];
      expect(buttons.every((b) => b.disabled)).toBe(true);
    });
    expect(queueRows(codex).map((r) => r.button?.textContent ?? null)).toEqual([null, '优先发送', '优先发送']);
    expect(spy).toHaveBeenCalledWith(third!.runId);

    release();
    await waitFor(() => expect(queueRows(codex).map((r) => r.text)).toEqual(['第三则', '第一则', '第二则']));
    const rows = queueRows(codex);
    expect(rows[0]!.next).toBe('下一个');
    expect(rows[0]!.button).toBeNull();
    expect(rows[1]!.button!.textContent).toBe('优先发送');
    expect(rows[1]!.button!.disabled).toBe(false);
    expect(rows[2]!.button!.disabled).toBe(false);
    // The returned order also went into the store (first = next).
    expect(codexQueue().map((q) => q.runId)).toEqual([third!.runId, first!.runId, second!.runId]);
  });

  it('失败时在清单底部用白话说明：已经开始处理了 / 已经不在队列里了', async () => {
    ui();
    const codex = await waitFor(() => column('Codex'));
    await queueToCodex('q-1', '第一则');
    await queueToCodex('q-2', '第二则');
    const chip = await within(codex).findByRole('button', { name: '已排队 2 条' });
    fireEvent.click(chip);
    await waitFor(() => expect(queueRows(codex)).toHaveLength(2));

    svc.prioritizeRun = vi.fn(async () => ({ ok: false as const, code: 'REVISION_CONFLICT', status: 409 }));
    fireEvent.click(queueRows(codex)[1]!.button!);
    expect(await within(codex).findByText('这则已经开始处理了')).toBeTruthy();
    expect(within(codex).getByRole('alert').textContent).toBe('这则已经开始处理了');
    // Order did not change; buttons are usable again.
    expect(queueRows(codex).map((r) => r.text)).toEqual(['第一则', '第二则']);
    expect(queueRows(codex)[1]!.button!.disabled).toBe(false);

    svc.prioritizeRun = vi.fn(async () => ({ ok: false as const, code: 'NOT_FOUND', status: 404 }));
    fireEvent.click(queueRows(codex)[1]!.button!);
    expect(await within(codex).findByText('已经不在队列里了')).toBeTruthy();
    expect(within(codex).getByRole('alert').textContent).toBe('已经不在队列里了');

    // HTTP 409 without a known code is also treated as "already started".
    svc.prioritizeRun = vi.fn(async () => ({ ok: false as const, code: 'HTTP 409', status: 409 }));
    fireEvent.click(queueRows(codex)[1]!.button!);
    expect(await within(codex).findByText('这则已经开始处理了')).toBeTruthy();
  });

  it('Esc 和点外面都能关掉清单；Esc 后焦点回到 chip，aria 状态跟着变', async () => {
    ui();
    const codex = await waitFor(() => column('Codex'));
    await queueToCodex('q-1', '第一则');
    await queueToCodex('q-2', '第二则');
    const chip = await within(codex).findByRole('button', { name: '已排队 2 条' });
    fireEvent.click(chip);
    const dialog = within(codex).getByRole('dialog', { name: '排队中的消息' });
    expect(dialog.getAttribute('aria-modal')).toBeNull();
    expect(chip.getAttribute('aria-controls')).toBe(dialog.id);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(within(codex).queryByRole('dialog')).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(chip.getAttribute('aria-controls')).toBeNull();
    expect(document.activeElement).toBe(chip);

    fireEvent.click(chip);
    expect(within(codex).getByRole('dialog')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(within(codex).queryByRole('dialog')).toBeNull();

    // Clicking inside the list keeps it open.
    fireEvent.click(chip);
    fireEvent.mouseDown(within(codex).getByRole('dialog'));
    expect(within(codex).getByRole('dialog')).toBeTruthy();
  });

  it('mock 的 prioritizeRun：只对排队中的有效，提到最前，已经是第一个直接成功，其他回错误', async () => {
    expect(codexQueue()).toEqual([]);
    await svc.send('d-tellurion-codex', 'm-1', '甲', null);
    await svc.send('d-tellurion-codex', 'm-2', '乙', null);
    await svc.send('d-tellurion-codex', 'm-3', '丙', null);
    const [a, b, c] = codexQueue();
    expect(codexQueue().map((q) => q.runId)).toEqual([a!.runId, b!.runId, c!.runId]);
    expect(codexQueue().every((q) => typeof q.channelSeq === 'number' && q.channelSeq > 0)).toBe(true);

    const moved = await svc.prioritizeRun(c!.runId);
    expect(moved.ok).toBe(true);
    expect(codexQueue().map((q) => q.runId)).toEqual([c!.runId, a!.runId, b!.runId]);

    // Already first: succeeds without changing anything.
    const again = await svc.prioritizeRun(c!.runId);
    expect(again.ok).toBe(true);
    expect(codexQueue().map((q) => q.runId)).toEqual([c!.runId, a!.runId, b!.runId]);

    // A run that is currently going cannot be reordered.
    svc.setActivity('d-tellurion-codex', { phase: 'running', runId: 'run-live', busySince: Date.now() });
    expect(await svc.prioritizeRun('run-live')).toEqual({ ok: false, code: 'REVISION_CONFLICT', status: 409 });
    expect(await svc.prioritizeRun('run-nope')).toEqual({ ok: false, code: 'NOT_FOUND', status: 404 });
  });

  it('app.css 档尾有窄屏时让 .team-composer .spot-tools 靠右的规则，且没有动首页的 .spot-send', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/app.css'), 'utf8');
    expect(css).toMatch(/\.team-composer \.spot-tools\s*\{[^}]*margin-left:\s*auto/);
    expect(css).not.toMatch(/\.spot-send\s*\{[^}]*margin-left:\s*auto/);
    // The S77 block is at the tail of the stylesheet.
    const tail = css.slice(css.lastIndexOf('.team-composer .spot-tools'));
    expect(tail).toContain('.pv-queue-chip');
  });
});
