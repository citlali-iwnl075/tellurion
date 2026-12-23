// S86: style / copy assertions for the screenshot-review polish pass.
// Layout-only fixes are asserted here through the stylesheet rules they rely on;
// the final look still needs a screenshot check.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en';
import ja from '@/i18n/locales/ja';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/app.css'), 'utf8');

/** Body of the last rule whose selector list starts at a line with `selector`. */
function rule(selector: string): string {
  const needle = `\n${selector} {`;
  const idx = css.lastIndexOf(needle);
  expect(idx, `missing rule for ${selector}`).toBeGreaterThanOrEqual(0);
  const start = idx + 1;
  return css.slice(start, css.indexOf('}', start) + 1);
}

describe('S86 screenshot-review polish', () => {
  it('item 1: team composer tools stay right-aligned on phones; the phone team picker shrinks so 「视图」 stays on row 1', () => {
    expect(rule('.team-composer .spot-tools')).toMatch(/margin-left:\s*auto/);
    expect(rule('.team-composer .spot-tools')).not.toMatch(/margin-left:\s*0/);
    expect(rule('[data-device="phone"] .team-top .view-toggle')).toMatch(/margin-left:\s*auto/);
    expect(rule('[data-device="phone"] .team-top .view-toggle')).toMatch(/order:\s*1/);
    expect(rule('[data-device="phone"] .team-top .team-picker')).toMatch(/flex:\s*1 1 0/);
    expect(rule('[data-device="phone"] .team-top .team-picker')).toMatch(/min-width:\s*0/);
    expect(rule('[data-device="phone"] .team-top .team-picker select')).toMatch(/width:\s*100%/);
    // The rule block is at the tail (new rules only appended there).
    expect(css.indexOf('.team-composer .spot-tools')).toBeLessThan(css.indexOf('[data-device="phone"] .team-top .team-picker'));
  });

  it('item 2: narrow transcribe result dialog wraps into two rows: save left on row 1, close + insert right on row 2', () => {
    expect(rule('.tf-group')).toMatch(/display:\s*inline-flex/);
    expect(css).toMatch(/@media \(max-width: 480px\) \{[^@]*\.tf-actions \{ flex-wrap: wrap; row-gap: 8px; \}/);
    expect(css).toMatch(/@media \(max-width: 480px\) \{[^@]*\.tf-actions \.tf-spacer \{ display: none; \}/);
    expect(css).toMatch(/@media \(max-width: 480px\) \{[^@]*\.tf-actions \.tf-group-save \{ flex: 0 0 100%; \}/);
    expect(css).toMatch(/@media \(max-width: 480px\) \{[^@]*\.tf-actions \.tf-group-close \{ margin-left: auto; \}/);
  });

  it('item 3: the video-gen provider segmented control only takes its content width', () => {
    const r = rule('.vg-grid .seg-group');
    expect(r).toMatch(/width:\s*fit-content/);
    expect(r).toMatch(/max-width:\s*100%/);
    expect(r).not.toMatch(/(?<!-)width:\s*100%/);
  });

  it('item 4: attachment thumbs hug the image aspect ratio (no letterbox) while capping at 160×120', () => {
    const btn = rule('.att-thumb-btn');
    expect(btn).toMatch(/width:\s*fit-content/);
    expect(btn).toMatch(/height:\s*fit-content/);
    expect(btn).toMatch(/max-width:\s*160px/);
    expect(btn).toMatch(/max-height:\s*120px/);
    expect(btn).not.toMatch(/aspect-ratio:\s*4\s*\/\s*3/);
    const img = rule('.att-thumb-img');
    expect(img).toMatch(/width:\s*auto/);
    expect(img).toMatch(/height:\s*auto/);
    expect(img).toMatch(/max-width:\s*calc\(160px - 2px\)/);
    expect(img).toMatch(/max-height:\s*calc\(120px - 2px\)/);
    expect(img).toMatch(/object-fit:\s*contain/);
    expect(img).not.toMatch(/width:\s*100%/);
    expect(img).not.toMatch(/height:\s*100%/);
  });

  it('item 5: the quote button is positioned against the message card (script-entry / script-user / pv-line), not the whole row', () => {
    expect(css).toMatch(/\.msg-row > \.script-entry, \.msg-row > \.script-user \{ position: relative; \}/);
    expect(rule('.pv-line')).toMatch(/position:\s*relative/);
    const act = rule('.msg-act');
    expect(act).toMatch(/position:\s*absolute/);
    expect(act).toMatch(/top:\s*4px/);
    expect(act).toMatch(/right:\s*6px/);
  });

  it('item 7: the lightbox × is anchored to the image frame, not the viewport corner', () => {
    expect(rule('.att-lightbox-frame')).toMatch(/position:\s*relative/);
    const close = rule('.att-lightbox-close');
    expect(close).toMatch(/position:\s*absolute/);
    expect(close).toMatch(/top:\s*-12px/);
    expect(close).toMatch(/right:\s*-12px/);
    // The close button is a child of the frame in the component (see attachmentImages.test.tsx),
    // so top/right resolve against the image box rather than the 1440px-wide overlay.
  });

  it('item 9: the search field reserves room for the clear × on the right', () => {
    expect(rule('.sp-field')).toMatch(/position:\s*relative/);
    expect(rule('.sp-field .sp-input')).toMatch(/flex:\s*1 1 auto/);
    expect(rule('.sp-input')).toMatch(/padding:\s*0 40px 0 16px/);
    const clear = rule('.sp-clear');
    expect(clear).toMatch(/position:\s*absolute/);
    expect(clear).toMatch(/right:\s*8px/);
    expect(css).toMatch(/\.sp-input::-webkit-search-cancel-button \{[^}]*display:\s*none/);
  });

  it('item 10: the consent dialog title says speech-to-text in all four locales (no old wording left)', () => {
    expect(zhCN['voice.consentTitle']).toBe('开启语音转文字？');
    expect(zhTW['voice.consentTitle']).toBe('開啟語音轉文字？');
    expect(en['voice.consentTitle']).toBe('Turn on speech to text?');
    expect(ja['voice.consentTitle']).toBe('音声文字起こしをオンにしますか？');
    for (const msg of [zhCN['voice.consentTitle'], zhTW['voice.consentTitle'], en['voice.consentTitle'], ja['voice.consentTitle']]) {
      expect(msg).not.toMatch(/语音输入|語音輸入|voice input|音声入力/);
    }
    // Search clear label added with the clear × (item 9).
    expect(zhCN['search.clear']).toBe('清空');
    expect(zhTW['search.clear']).toBe('清空');
    expect(en['search.clear']).toBe('Clear');
  });

  it('item 11: knowledge folder rows keep path + 移除 on one line on phones', () => {
    const row = rule('.kb-card .kb-row');
    expect(row).toMatch(/flex-direction:\s*row/);
    expect(row).toMatch(/align-items:\s*center/);
    const main = rule('.kb-card .kb-row-main');
    expect(main).toMatch(/flex:\s*1 1 0/);
    expect(main).toMatch(/min-width:\s*0/);
    // Appended after the phone media block so it overrides the stacked .skills-row rule.
    expect(css.indexOf('.kb-card .kb-row')).toBeGreaterThan(css.lastIndexOf('@media (max-width: 480px)'));
  });

  it('item 12: the disabled off switch gets a visible outline instead of the faint border-strong track', () => {
    const r = rule('.dc-switch:disabled:not(.on)');
    expect(r).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--text-3\)/);
    expect(r).toMatch(/background:\s*var\(--bg-hover\)/);
  });
});
