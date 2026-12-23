// S207: phone follow-ups after S205 —
//  (1) partner card gets a phone-only scrim that closes the card on tap,
//  (2) <=380px phones show one quota card per row,
//  (3) the team picker keeps room for ~8 CJK characters,
//  (4) EffortSlider buttons use stable class names instead of CSS Modules attribute selectors.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { PartnerCard } from '@/components/PartnerCard';
import { EffortSlider } from '@/components/effort/EffortSlider';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');
const s207Start = css.lastIndexOf('/*', css.indexOf('S207: phone follow-ups'));
const s208Start = css.lastIndexOf('/*', css.indexOf('S208: desktop / tablet'));
const block = s207Start >= 0 ? css.slice(s207Start, s208Start > s207Start ? s208Start : undefined) : '';
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const flat = stripComments(block).replace(/\s+/g, ' ');

const effortSrc = readFileSync(resolve(process.cwd(), 'src/renderer/src/components/effort/EffortSlider.tsx'), 'utf8');

describe('S207 CSS: scrim, <=380 single column, team picker width', () => {
  it('ships an S207 block whose rules are phone-scoped (plus the desktop hide for the scrim) and use tokens only', () => {
    expect(s207Start).toBeGreaterThan(0);
    // separate the <=380 media block from the top-level rules
    const rawNoComments = stripComments(block);
    expect(rawNoComments.match(/@media/g)?.length).toBe(1);
    const media = rawNoComments.match(/@media\s*\(max-width:\s*380px\)\s*\{[\s\S]*?\n\s*\}/);
    expect(media).toBeTruthy();
    expect(media![0]).toMatch(/\[data-device="phone"\] \.partner-grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
    expect(rawNoComments).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    const rules = [...rawNoComments.replace(media![0], '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    expect(rules.length).toBe(3);
    for (const [, sel, body] of rules) {
      for (const part of sel.split(',')) {
        const s = part.trim();
        if (!s) continue;
        expect(s === '.partner-card-scrim' || s.startsWith('[data-device="phone"]'), `unexpected selector: ${s}`).toBe(true);
      }
      expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    }
    expect(flat).toContain('.partner-card-scrim { display: none; }');
    expect(flat).toContain('[data-device="phone"] .partner-card-scrim { display: block; position: fixed; inset: 0; z-index: 55; background: var(--scrim); }');
    expect(flat).toContain('@media (max-width: 380px) { [data-device="phone"] .partner-grid { grid-template-columns: minmax(0, 1fr); } }');
    expect(flat).toContain('[data-device="phone"] .team-top label.team-picker { flex: 1 1 148px; min-width: 148px; }');
  });

  it('keeps the phone partner card above the scrim and scrolled within the viewport', () => {
    const rule = css.slice(s207Start, s208Start > s207Start ? s208Start : undefined);
    expect(rule).not.toMatch(/translateY\(-50%\)/);
    expect(css).toMatch(/\[data-device="phone"\] \.effort-chip-wrap \.partner-card,\s*\[data-device="phone"\] \.pv-card-anchor \.partner-card \{[^}]*top: 76px;[^}]*z-index: 60;/);
  });

  it('uses stable classes on EffortSlider buttons; no CSS Modules attribute selectors remain', () => {
    expect(effortSrc).toContain("cx(styles.model, 'es-model-btn')");
    expect(effortSrc).toContain("cx(styles.iconButton, 'es-icon-btn')");
    expect(css).not.toMatch(/class\*="_/);
  });
});

describe('S207 PartnerCard scrim', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    setServiceBridge(createDemoService(Date.now()) as unknown as ServiceBridge);
  });
  afterEach(cleanup);

  it('renders a scrim before the card and closes when the scrim is clicked', () => {
    const onClose = vi.fn();
    const deepseek = PARTNERS.find((p) => p.id === 'deepseek')!;
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <PartnerCard partner={deepseek} choices={PARTNERS} onClose={onClose} />
      </I18nProvider>,
    );
    const scrim = container.querySelector('.partner-card-scrim')!;
    expect(scrim).toBeTruthy();
    expect(scrim.getAttribute('aria-hidden')).toBe('true');
    const card = screen.getByRole('dialog', { name: deepseek.nickname });
    expect(card.contains(scrim)).toBe(false);
    expect(scrim.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(scrim);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('still closes via the existing outside mousedown path', () => {
    const onClose = vi.fn();
    const deepseek = PARTNERS.find((p) => p.id === 'deepseek')!;
    render(
      <I18nProvider locale="zh-CN">
        <PartnerCard partner={deepseek} choices={PARTNERS} onClose={onClose} />
      </I18nProvider>,
    );
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalled();
  });
});

describe('S207 EffortSlider stable classes', () => {
  afterEach(cleanup);

  it('puts es-model-btn on the model button and es-icon-btn on the reset button', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <EffortSlider
          brand="deepseek"
          modelLabel="deepseek-v4-pro"
          levels={[
            { value: 'none', label: 'none' },
            { value: 'low', label: 'low' },
            { value: 'high', label: 'high' },
            { value: 'max', label: 'max' },
          ]}
          value="low"
          defaultValue="high"
          onChange={() => {}}
          onModelClick={() => {}}
        />
      </I18nProvider>,
    );
    const modelBtns = container.querySelectorAll('button.es-model-btn');
    expect(modelBtns.length).toBe(1);
    expect(container.querySelectorAll('button.es-icon-btn').length).toBeGreaterThanOrEqual(1);
  });
});
