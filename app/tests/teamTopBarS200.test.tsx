// S200 (was S188 part B): the team room's tools (pick team, +, edit, partner chips, stop team,
// chat/parallel switch) live inside the title bar (`.topbar.has-team > .tb-team`) instead of a bar
// of their own above the team room. TeamScreen portals its `.team-top` markup into the slot App
// hands down. Phones keep the old in-place bar (the title bar is too narrow there).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/i18n';
import { App } from '@/App';
import { resetDrafts } from '@/lib/drafts';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
const realWidth = window.innerWidth;

const setWidth = (width: number) => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
};

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
  setServiceBridge(createDemoService(NOW));
});

afterEach(() => {
  cleanup();
  setWidth(realWidth);
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
});

const wrap = (node: ReactNode) => <I18nProvider locale="zh-CN">{node}</I18nProvider>;

const navButton = (label: string) =>
  screen
    .getAllByRole('navigation')
    .flatMap((nav) => within(nav).getAllByRole('button'))
    .find((b) => b.textContent?.includes(label))!;

const openTeam = async () => {
  render(wrap(<App />));
  fireEvent.click(navButton('团队'));
  await waitFor(() => expect(document.querySelector('.topbar.has-team .tb-team .team-top')).toBeTruthy());
};

describe('S200 team room tools in the title bar', () => {
  it('renders the team tools in the top bar slot, not as a bar of its own above the room', async () => {
    await openTeam();
    const topbar = document.querySelector('.topbar.has-team') as HTMLElement;
    const slot = topbar.querySelector(':scope > .tb-team') as HTMLElement;
    const tools = slot.querySelector(':scope > .team-top') as HTMLElement;
    expect(tools).toBeTruthy();
    // The room itself has no top bar any more (it is only inside the title bar).
    expect(document.querySelector('.team-screen > .team-top')).toBeNull();
    // S332: desktop and tablet open a list instead of the phone picker.
    expect(tools.querySelector('.team-picker select')).toBeNull();
    expect(tools.querySelector('.tl-toggle')).toBeTruthy();
    expect(document.querySelector('.tl-new, .team-new')).toBeTruthy();
    expect(tools.querySelector('.partner-chip-bar')).toBeTruthy();
    expect(tools.querySelectorAll('.partner-chip').length).toBeGreaterThan(0);
    // S203: the model name stays in the DOM as the hover title, while the slot CSS hides its text
    // (so the tool row fits on one line at 1280).
    for (const chip of [...tools.querySelectorAll('.partner-chip')] as HTMLElement[]) {
      const model = chip.querySelector('.partner-chip-model') as HTMLElement;
      expect(model).toBeTruthy();
      expect(model.textContent).toBeTruthy();
      expect(chip.getAttribute('title')).toBe(model.textContent);
      expect(model.getAttribute('title')).toBe(model.textContent);
    }
    expect(tools.querySelector('.stop-team-btn')).toBeTruthy();
    expect(tools.querySelector('.view-toggle')).toBeTruthy();
  });

  it('keeps team dialogs in the page, not inside the (glass) title bar', async () => {
    await openTeam();
    fireEvent.click(document.querySelector('.tl-new, .tb-team .team-top .team-new[aria-label="新建团队"]') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.modal-backdrop')).toBeTruthy());
    // Inner glass clipping: a fixed-position modal inside the blurred title bar would be boxed in.
    expect(document.querySelector('.topbar .modal-backdrop')).toBeNull();
    expect(document.querySelector('.team-screen .modal-backdrop')).toBeTruthy();
  });

  it('drops the slot when leaving the team screen', async () => {
    await openTeam();
    fireEvent.click(navButton('大厅'));
    await waitFor(() => expect(document.querySelector('.topbar.has-team')).toBeNull());
    expect(document.querySelector('.tb-team')).toBeNull();
  });

  it('keeps the old in-place tools row on phones (no title bar slot)', async () => {
    setWidth(390);
    render(wrap(<App />));
    fireEvent.click(navButton('团队'));
    await waitFor(() => expect(document.querySelector('.team-screen > .team-top')).toBeTruthy());
    expect(document.documentElement.dataset.device).toBe('phone');
    expect(document.querySelector('.topbar.has-team')).toBeNull();
    expect(document.querySelector('.tb-team')).toBeNull();
    const tools = document.querySelector('.team-screen > .team-top') as HTMLElement;
    expect(tools.querySelector('.team-picker select')).toBeTruthy();
    expect(tools.querySelector('.view-toggle')).toBeTruthy();
  });
});
