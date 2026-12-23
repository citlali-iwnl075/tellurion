// S162 (#42): share dialog + poster (component level, offline).
// Covers the poster content and toggles, the two templates, the three buttons and the inline
// 「已保存」/「已复制」 notice (no toast), plus the error / cancel paths.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ShareCard } from '@/components/ShareCard';
import { ShareDialog } from '@/components/ShareDialog';
import type { ShareDialogContent } from '@/lib/shareCard';
import type { ShareCardBridge, ShareCardPayload, ShareCardResult } from '../src/shared/shareCard';

const payload: ShareCardPayload = {
  version: 1,
  title: '帮我做一张分享卡',
  speaker: '小明',
  dateLabel: '2026年12月18日',
  meta: 'claude-sonnet-4 · 思考',
  question: '帮我做一张分享卡，要好看',
  questionNote: '附件 1 个',
  answer: '## 小节\n\n**粗体** 回答内容',
  process: {
    title: '做了什么',
    chips: [
      { text: '思考 7 秒', count: 0 },
      { text: '发给伙伴', count: 2 },
    ],
  },
};

const content: ShareDialogContent = {
  payload,
  text: '> 帮我做一张分享卡，要好看\n>\n> 附件 1 个\n\n## 小节\n\n**粗体** 回答内容',
  fileName: '分享卡-20261218-1530.png',
};

const ok: ShareCardResult = { ok: true, data: null };

function makeBridge(overrides: Partial<ShareCardBridge> = {}): ShareCardBridge {
  return {
    save: vi.fn(async () => ok),
    copyImage: vi.fn(async () => ok),
    copyText: vi.fn(async () => ok),
    payload: vi.fn(async () => ({ ok: false as const, code: 'FORBIDDEN' as const })),
    ready: vi.fn(async () => ok),
    ...overrides,
  };
}

function install(bridge: ShareCardBridge | undefined) {
  (window as unknown as { tellurion?: unknown }).tellurion = bridge ? { shareCard: bridge } : undefined;
}

function ui(onClose: () => void = () => {}, theme: 'light' | 'dark' = 'light') {
  return render(
    <I18nProvider locale="zh-CN">
      <ShareDialog content={content} initialTheme={theme} onClose={onClose} />
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  install(undefined);
});
afterEach(() => {
  cleanup();
  install(undefined);
});

describe('S162 ShareCard poster', () => {
  it('draws title, byline, model pill, process chips, question bubble, note, Markdown answer and brand footer', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <ShareCard payload={payload} theme="light" showQuestion showProcess />
      </I18nProvider>,
    );
    const card = container.querySelector('.sc-card')!;
    expect(card.getAttribute('data-theme')).toBe('light');
    expect(card.querySelector('.sc-title')!.textContent).toBe('帮我做一张分享卡');
    expect(card.querySelector('.sc-speaker')!.textContent).toBe('小明');
    expect(card.querySelector('.sc-date')!.textContent).toBe('2026年12月18日');
    expect(card.querySelector('.sc-model')!.textContent).toBe('claude-sonnet-4 · 思考');
    const chips = [...card.querySelectorAll('.sc-chip')].map((c) => c.textContent);
    expect(chips).toEqual(['思考 7 秒', '发给伙伴2']);
    expect(card.querySelector('.sc-question-text')!.textContent).toBe('帮我做一张分享卡，要好看');
    expect(card.querySelector('.sc-question-note')!.textContent).toBe('附件 1 个');
    // Markdown is rendered (heading + bold), not dumped as raw text
    // Markdown maps headings to h(level + 2)
    expect(card.querySelector('.sc-answer h4')!.textContent).toBe('小节');
    expect(card.querySelector('.sc-answer strong')!.textContent).toBe('粗体');
    // footer: only the mark + "Tellurion", no slogan
    const foot = card.querySelector('.sc-foot')!;
    expect(foot.textContent).toBe('Tellurion');
  });

  it('hides the question and the model/process row when the toggles are off', () => {
    const { container, rerender } = render(
      <I18nProvider locale="zh-CN">
        <ShareCard payload={payload} theme="dark" showQuestion={false} showProcess={false} />
      </I18nProvider>,
    );
    const card = container.querySelector('.sc-card')!;
    expect(card.getAttribute('data-theme')).toBe('dark');
    expect(card.querySelector('.sc-question')).toBeNull();
    expect(card.querySelector('.sc-model')).toBeNull();
    expect(card.querySelector('.sc-process')).toBeNull();
    expect(card.querySelector('.sc-answer')).not.toBeNull();

    rerender(
      <I18nProvider locale="zh-CN">
        <ShareCard payload={{ ...payload, question: null, process: null }} theme="light" showQuestion showProcess />
      </I18nProvider>,
    );
    const card2 = container.querySelector('.sc-card')!;
    expect(card2.querySelector('.sc-question')).toBeNull();
    expect(card2.querySelector('.sc-process')).toBeNull();
    // no-only-question note: a note without a question is never drawn
    rerender(
      <I18nProvider locale="zh-CN">
        <ShareCard payload={{ ...payload, question: null }} theme="light" showQuestion showProcess />
      </I18nProvider>,
    );
    expect(container.querySelector('.sc-question-note')).toBeNull();
  });
});

describe('S162 ShareDialog', () => {
  it('opens as a dialog titled 分享 with the three buttons and the two toggles on by default', () => {
    ui();
    const dlg = screen.getByRole('dialog', { name: '分享' });
    const save = within(dlg).getByRole('button', { name: '保存图片' });
    expect(save.className.split(' ')).toContain('primary');
    expect(within(dlg).getByRole('button', { name: '复制图片' }).className).not.toContain('primary');
    expect(within(dlg).getByRole('button', { name: '复制文字' }).className).not.toContain('primary');
    expect(within(dlg).getByRole('button', { name: '复制图片' })).toBeTruthy();
    expect(within(dlg).getByRole('button', { name: '复制文字' })).toBeTruthy();
    expect((within(dlg).getByLabelText('显示提问') as HTMLInputElement).checked).toBe(true);
    expect((within(dlg).getByLabelText('显示模型与过程') as HTMLInputElement).checked).toBe(true);
    expect(within(dlg).getByRole('button', { name: '亮色' }).getAttribute('aria-pressed')).toBe('true');
    expect(dlg.querySelector('.sc-card')!.getAttribute('data-theme')).toBe('light');
    // nothing in the notice area yet
    expect(dlg.querySelector('.share-notice')!.textContent).toBe('');
  });

  it('theme toggle and the two switches change the preview only', () => {
    ui();
    const dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.click(within(dlg).getByRole('button', { name: '暗色' }));
    expect(dlg.querySelector('.sc-card')!.getAttribute('data-theme')).toBe('dark');
    expect(within(dlg).getByRole('button', { name: '暗色' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(dlg).getByRole('button', { name: '亮色' }).getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(within(dlg).getByLabelText('显示提问'));
    expect(dlg.querySelector('.sc-question')).toBeNull();
    fireEvent.click(within(dlg).getByLabelText('显示模型与过程'));
    expect(dlg.querySelector('.sc-process')).toBeNull();
    expect(dlg.querySelector('.sc-model')).toBeNull();
    // answer stays
    expect(dlg.querySelector('.sc-answer')).not.toBeNull();
    fireEvent.click(within(dlg).getByLabelText('显示提问'));
    expect(dlg.querySelector('.sc-question')).not.toBeNull();
  });

  it('保存图片 sends the payload, the current options and the suggested file name, then shows 已保存', async () => {
    const bridge = makeBridge();
    install(bridge);
    ui();
    const dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.click(within(dlg).getByRole('button', { name: '暗色' }));
    fireEvent.click(within(dlg).getByLabelText('显示提问'));
    fireEvent.click(within(dlg).getByRole('button', { name: '保存图片' }));
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe('已保存'));
    expect(bridge.save).toHaveBeenCalledTimes(1);
    expect(bridge.save).toHaveBeenCalledWith(payload, { theme: 'dark', showQuestion: false, showProcess: true }, content.fileName);
    expect(bridge.copyImage).not.toHaveBeenCalled();
    expect(bridge.copyText).not.toHaveBeenCalled();
    // the notice is the only feedback: no toast, no new role
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('复制图片 and 复制文字 call their bridge methods and show 已复制', async () => {
    const bridge = makeBridge();
    install(bridge);
    ui();
    const dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.click(within(dlg).getByRole('button', { name: '复制图片' }));
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe('已复制'));
    expect(bridge.copyImage).toHaveBeenCalledWith(payload, { theme: 'light', showQuestion: true, showProcess: true });

    fireEvent.click(within(dlg).getByRole('button', { name: '复制文字' }));
    await waitFor(() => expect(bridge.copyText).toHaveBeenCalledWith(content.text));
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe('已复制'));
  });

  it('disables the buttons while a request is running, then clears the notice after a moment', async () => {
    let release: ((v: ShareCardResult) => void) | null = null;
    const bridge = makeBridge({
      save: vi.fn(() => new Promise<ShareCardResult>((resolve) => (release = resolve))),
    });
    install(bridge);
    ui();
    const dlg = screen.getByRole('dialog', { name: '分享' });
    const save = within(dlg).getByRole('button', { name: '保存图片' }) as HTMLButtonElement;
    fireEvent.click(save);
    await waitFor(() => expect(save.disabled).toBe(true));
    expect((within(dlg).getByRole('button', { name: '复制文字' }) as HTMLButtonElement).disabled).toBe(true);
    // a second click while busy is ignored
    fireEvent.click(save);
    release!(ok);
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe('已保存'));
    expect(bridge.save).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe(''), { timeout: 3500 });
  });

  it('shows no notice when the save dialog was cancelled, and 没成功 (not a toast) on failure or a missing bridge', async () => {
    const cancelled = makeBridge({ save: vi.fn(async () => ({ ok: false as const, code: 'CANCELLED' as const })) });
    install(cancelled);
    ui();
    let dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.click(within(dlg).getByRole('button', { name: '保存图片' }));
    await waitFor(() => expect(cancelled.save).toHaveBeenCalled());
    await waitFor(() => expect((within(dlg).getByRole('button', { name: '保存图片' }) as HTMLButtonElement).disabled).toBe(false));
    expect(dlg.querySelector('.share-notice')!.textContent).toBe('');
    cleanup();

    const failing = makeBridge({ save: vi.fn(async () => ({ ok: false as const, code: 'FAILED' as const })), copyImage: vi.fn(async () => { throw new Error('boom'); }) });
    install(failing);
    ui();
    dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.click(within(dlg).getByRole('button', { name: '保存图片' }));
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe('没成功，可以再试一次'));
    expect(dlg.querySelector('.share-notice')!.className).toContain('is-failed');
    fireEvent.click(within(dlg).getByRole('button', { name: '复制图片' }));
    await waitFor(() => expect(failing.copyImage).toHaveBeenCalled());
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe('没成功，可以再试一次'));
    cleanup();

    install(undefined);
    ui();
    dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.click(within(dlg).getByRole('button', { name: '复制文字' }));
    await waitFor(() => expect(dlg.querySelector('.share-notice')!.textContent).toBe('没成功，可以再试一次'));
  });

  it('starts on the template it was given', () => {
    ui(() => {}, 'dark');
    const dlg = screen.getByRole('dialog', { name: '分享' });
    expect(dlg.querySelector('.sc-card')!.getAttribute('data-theme')).toBe('dark');
    expect(within(dlg).getByRole('button', { name: '暗色' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('closes on Escape, on the close button and on a click on the backdrop, but not on a click inside', () => {
    const onClose = vi.fn();
    ui(onClose);
    const dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.mouseDown(dlg);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(dlg.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(within(dlg).getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('other keys do not close the dialog', () => {
    const onClose = vi.fn();
    ui(onClose);
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'a' });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('S162 self-review (a): too-long poster hint', () => {
  it('shows the dedicated too-long hint (not the generic failure) for save and copy image', async () => {
    const tooLong = makeBridge({
      save: vi.fn(async () => ({ ok: false as const, code: 'TOO_LARGE' as const })),
      copyImage: vi.fn(async () => ({ ok: false as const, code: 'TOO_LARGE' as const })),
    });
    install(tooLong);
    ui();
    const dlg = screen.getByRole('dialog', { name: '分享' });
    fireEvent.click(within(dlg).getByRole('button', { name: '保存图片' }));
    await waitFor(() =>
      expect(dlg.querySelector('.share-notice')!.textContent).toBe('内容太长，存不成图片，可以改用『复制文字』'),
    );
    expect(dlg.querySelector('.share-notice')!.className).toContain('is-failed');
    await waitFor(() => expect((within(dlg).getByRole('button', { name: '复制图片' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dlg).getByRole('button', { name: '复制图片' }));
    await waitFor(() => expect(tooLong.copyImage).toHaveBeenCalled());
    await waitFor(() => expect((within(dlg).getByRole('button', { name: '复制图片' }) as HTMLButtonElement).disabled).toBe(false));
    expect(dlg.querySelector('.share-notice')!.textContent).toBe('内容太长，存不成图片，可以改用『复制文字』');
  });
});
