// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const button = () => screen.queryByText('引用这段');

function select(el: HTMLElement, start: number, end: number) {
  const range = document.createRange();
  range.setStart(el.firstChild!, start);
  range.setEnd(el.firstChild!, end);
  const s = window.getSelection()!;
  s.removeAllRanges();
  s.addRange(range);
  act(() => void document.dispatchEvent(new Event('selectionchange')));
}

describe('S384 quoting one sentence', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    svc.teamActivities.clear();
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    window.getSelection()?.removeAllRanges();
    setServiceBridge(undefined);
  });

  for (const view of ['聊天室', '并排']) {
    it(`sends only the selected words with the quote (${view})`, async () => {
      if (view === '并排') localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
      const id = svc.writeMessage('tellurion', 'src', '开头的话。只要这句。后面还有。', 'desktop', { id: 'codex', name: 'Codex' }).message!.id;
      const send = vi.spyOn(svc, 'send');
      render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
      const scope = view === '并排' ? within(await waitFor(() => screen.getByRole('region', { name: 'Codex' }))) : screen;
      select(await scope.findByText('开头的话。只要这句。后面还有。'), 5, 10);
      fireEvent.click(await screen.findByText('引用这段'));
      const bar = await scope.findByLabelText('引用回复');
      expect(bar.querySelector('.quote-bar-text')!.textContent).toBe('只要这句。');
      const box = scope.getAllByRole('textbox').at(-1)!;
      fireEvent.change(box, { target: { value: '同意这句' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      const sent = (await scope.findByText(/同意这句/, { selector: '[data-mid] *' })).closest<HTMLElement>('[data-mid]')!;
      expect(sent.querySelector('.quote-card-text')!.textContent).toBe('只要这句。');
      const args = send.mock.calls[0]!;
      expect(args[5]).toBe(id);
      expect(args[7]).toBe('只要这句。');
    });

    it(`does not offer it on read-only private history (${view})`, async () => {
      if (view === '并排') localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
      svc.writeMessage('d-tellurion-codex', 'old', '旧私聊内容', 'desktop', { id: 'codex', name: 'Codex' });
      render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
      select(await screen.findByText('旧私聊内容'), 0, 3);
      await new Promise((r) => setTimeout(r, 250));
      expect(button()).toBeNull();
    });
  }
});
