import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';
import { PARTNERS } from '@/mock/data';
import { resetPartnerSettings, resolvePartner } from '@/lib/partnerSettings';

const ui = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
/** Housemates layout: the "model · level" pill opens a menu; 模型 opens the list of models. */
function pickModel(card: HTMLElement, model: string) {
  fireEvent.click(card.querySelector('.pc-pill')!);
  fireEvent.click(within(card).getByRole('menuitem', { name: /^模型/ }));
  act(() => {
    fireEvent.click(within(card).getByRole('menuitemradio', { name: model }));
  });
}
const partner = (id: string) => PARTNERS.find((p) => p.id === id)!;

// The model chip under the home composer opens model and thinking level, for every partner.
describe('Home model chip', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    setServiceBridge(createDemoService(Date.now()));
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('for a new team it changes the partner default, and the avatar row switches partner', async () => {
    ui();
    fireEvent.click(screen.getByRole('button', { name: 'Claude：改模型和思考强度' }));
    const card = screen.getByRole('dialog', { name: 'Claude' });
    expect(within(card).getByText('改的是伙伴默认值，新团队都从这里开始')).toBeTruthy();
    pickModel(card, 'sonnet');
    expect(resolvePartner(partner('claude')).model).toBe('sonnet');
    expect(screen.getByRole('button', { name: 'Claude：改模型和思考强度' }).textContent).toContain('sonnet');

    fireEvent.click(within(card).getByRole('tab', { name: /Codex/ }));
    const codex = screen.getByRole('dialog', { name: 'Codex' });
    fireEvent.click(codex.querySelector('.pc-pill')!);
    fireEvent.click(within(codex).getByRole('menuitem', { name: /^思考强度/ }));
    expect(within(codex).getByTestId('effort-slider')).toBeTruthy();
    // No team chosen: nothing to clear memory in.
    expect(within(codex).queryByRole('button', { name: '清空记忆' })).toBeNull();
  });

  it('keeps the home page stationary when a pointer crosses between the two submenus', () => {
    const oldScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    const scroll = vi.fn();
    const media = window.matchMedia;
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll });
    window.matchMedia = vi.fn((q: string) => q === '(hover: hover)'
      ? { matches: true } as MediaQueryList
      : media?.(q));
    try {
      ui();
      fireEvent.click(screen.getByRole('button', { name: 'Claude：改模型和思考强度' }));
      const card = screen.getByRole('dialog');
      fireEvent.click(within(card).getByRole('tab', { name: /Codex/ }));
      fireEvent.click(card.querySelector('.pc-pill')!);
      const [model, effort] = within(card).getAllByRole('menuitem');
      scroll.mockClear();
      for (let i = 0; i < 3; i++) {
        fireEvent.mouseEnter(model);
        expect(card.querySelector('.pc-sub-models')).toBeTruthy();
        fireEvent.click(model, { detail: 1 });
        expect(card.querySelector('.pc-sub-models')).toBeTruthy();
        fireEvent.mouseEnter(effort);
        expect(card.querySelector('.pc-sub-effort')).toBeTruthy();
      }
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      window.matchMedia = media;
      if (oldScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', oldScroll);
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('fits a tall submenu to the pane and keeps the same trigger when the window shrinks', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('.home-wrap')) return new DOMRect(0, 60, 1000, paneHeight);
      if (this.matches('.effort-chip-wrap')) return new DOMRect(20, 340, 120, 32);
      if (this.matches('.partner-card')) return new DOMRect(20, 380, 340, 205);
      if (this.matches('.pc-menu-wrap')) return new DOMRect(34, 510, 310, 30);
      if (this.matches('.pc-menu')) return new DOMRect(34, 544, 310, 80);
      if (this.matches('.pc-sub')) return new DOMRect(344, 544, 240, 320);
      return new DOMRect();
    });
    const style = document.createElement('style');
    style.textContent = '.pc-sub { position: absolute; }';
    document.head.appendChild(style);
    let paneHeight = 660;
    try {
      ui();
      fireEvent.click(screen.getByRole('button', { name: 'Claude：改模型和思考强度' }));
      const card = screen.getByRole('dialog');
      fireEvent.click(within(card).getByRole('tab', { name: /Codex/ }));
      fireEvent.click(card.querySelector('.pc-pill')!);
      fireEvent.click(within(card).getAllByRole('menuitem')[0]);
      expect(card.style.getPropertyValue('--picker-top')).toBe('40px');
      expect(card.querySelector<HTMLElement>('.pc-sub')?.style.top).toBe('-152px');
      expect(document.activeElement).toBe(card.querySelector('.pc-search'));
      paneHeight = 440;
      fireEvent(window, new Event('resize'));
      expect(card.style.getPropertyValue('--picker-top')).toBe('-213px');
      expect(card.querySelector('.pc-menu')?.classList.contains('opens-up')).toBe(true);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(card.querySelector('.pc-sub')).toBeNull();
      expect(card.querySelector('.pc-menu')).toBeTruthy();
    } finally {
      rect.mockRestore();
      style.remove();
    }
  });

  it.each([false, true])('changes the selected team only (different channel id: %s)', async distinct => {
    const svc = createDemoService(Date.now());
    if (distinct) svc.channelList = svc.channelList.map(c => ({ ...c, teamId: 'hm-' + c.teamId }));
    setServiceBridge(svc);
    ui();
    const select = document.querySelector('.dest-pick select') as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));
    const channelId = select.options[1]!.value;
    const teamId = svc.channelList.find(c => c.id === channelId)!.teamId;
    fireEvent.change(select, { target: { value: channelId } });

    const chip = document.querySelector('button.effort-chip') as HTMLButtonElement;
    fireEvent.click(chip);
    const card = screen.getByRole('dialog');
    expect(within(card).getByText('只改这个团队，伙伴页的默认值不变')).toBeTruthy();
    const id = PARTNERS.find((p) => p.nickname === card.getAttribute('aria-label'))!.id;
    const other = partner(id).models.find((m) => m !== partner(id).model)!;
    pickModel(card, other);
    expect(resolvePartner(partner(id), teamId).model).toBe(other);
    expect(resolvePartner(partner(id)).model).toBe(partner(id).model);
  });
});
