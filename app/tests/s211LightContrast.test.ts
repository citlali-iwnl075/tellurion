// S211: light-theme contrast fixes —
//  (1) light --text-3 darkened; text-only tokens --ok-text/--warn-text/--danger-text (light darkened, dark == old fill tokens),
//  (2) `color:` usages of --ok/--warn/--danger moved to the -text tokens; fills (background/border/stroke) keep the original tokens,
//  (3) light active dock badge ink, avatar "来源" inline link hit area (padding + negative margin, no layout), pet panel icon 28px.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.cwd(), 'src/renderer/src/styles');
const tell = readFileSync(resolve(root, 'tellurion.css'), 'utf8');
const app = readFileSync(resolve(root, 'app.css'), 'utf8');
const s211Marker = 'S211: light-theme contrast fixes';
const s211Start = tell.lastIndexOf('/*', tell.indexOf(s211Marker));
const block = s211Start > 0 ? tell.slice(s211Start) : '';
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const flat = stripComments(block).replace(/\s+/g, ' ').trim();

const lightBlock = tell.slice(0, tell.indexOf('[data-theme="dark"]'));
const darkBlock = tell.slice(tell.indexOf('[data-theme="dark"]'));
const token = (src: string, name: string): string | undefined => {
  const m = new RegExp('^\\s*' + name.replace(/-/g, '\\-') + '\\s*:\\s*([^;]+);', 'm').exec(src);
  return m ? m[1].trim() : undefined;
};

describe('S211 tokens: light contrast tokens', () => {
  it('darkens light --text-3 and adds -text status tokens to both themes (dark == old fill tokens)', () => {
    expect(token(lightBlock, '--text-3')).toBe('#646675');
    expect(token(lightBlock, '--ok-text')).toBe('#0F7034');
    expect(token(lightBlock, '--warn-text')).toBe('#8A4B00');
    expect(token(lightBlock, '--danger-text')).toBe('#B91C1C');
    // 填色 token 保持原值
    expect(token(lightBlock, '--ok')).toBe('#16A34A');
    expect(token(lightBlock, '--warn')).toBe('#D97706');
    expect(token(lightBlock, '--danger')).toBe('#DC2626');
    // 深色文字 token 与现有填色 token 完全同值 → 深色渲染与 S208 相比零变化
    expect(token(darkBlock, '--ok-text')).toBe(token(darkBlock, '--ok'));
    expect(token(darkBlock, '--warn-text')).toBe(token(darkBlock, '--warn'));
    expect(token(darkBlock, '--danger-text')).toBe(token(darkBlock, '--danger'));
    // S383 改成中性灰
    expect(token(darkBlock, '--text-3')).toBe('#8F9198');
  });

  it('moves every `color:` usage of --ok/--warn/--danger to the -text tokens (fills untouched)', () => {
    for (const [src, name] of [[tell, 'tellurion.css'], [app, 'app.css']] as const) {
      const noComments = stripComments(src);
      for (const t of ['ok', 'warn', 'danger']) {
        const oldColor = new RegExp('(?<![\\w-])color:\\s*[^;]*var\\(--' + t + '(?![\\w-])', 'g');
        const leftovers = [...noComments.matchAll(oldColor)].map(m => m[0]);
        // 唯一允许：tellurion.css 末尾 S208 深色 danger-soft 的 color-mix（保持深色与 S208 完全一致）
        expect(leftovers, name + ' color var(--' + t + ')').toEqual(
          t === 'danger' && name === 'tellurion.css' ? ['color: color-mix(in srgb, var(--danger'] : [],
        );
        const used = new RegExp('(?<![\\w-])color:\\s*var\\(--' + t + '-text[,)]', 'g');
        expect([...noComments.matchAll(used)].length, name + ' color var(--' + t + '-text)').toBeGreaterThan(0);
      }
      // -text token 只出现在 color: 声明、token 定义行与注释里（绝不当填色用）
      for (const t of ['ok-text', 'warn-text', 'danger-text']) {
        for (const m of noComments.matchAll(new RegExp('var\\(--' + t + '(?![\\w-])', 'g'))) {
          const before = noComments.slice(Math.max(0, m.index! - 30), m.index!);
          expect(/(?<![\w-])color:\s*$/.test(before), `${name}: var(--${t}) must only be used in color:`).toBe(true);
        }
      }
    }
    // 替换数量（61 处：tellurion 7 + app 54；S214 新增 1 处 .trace-step-ok.bad；S244 新增 2 处 .team-quota-item mid/low；S277b 新增 4 处 .team-quota-row low/stop；S294 新增 4 处 .rev-error/.rev-notice/.rev-line-add/.rev-line-del；S325 tellurion 新增 1 处 .team-danger-title；S348 tellurion 新增 1 处 .tl-resources 高占用警告）
    const count = (s: string) => ['ok', 'warn', 'danger'].reduce((n, t) => n + [...stripComments(s).matchAll(new RegExp('(?<![\\w-])color:\\s*var\\(--' + t + '-text[,)]', 'g'))].length, 0);
    expect(count(tell)).toBe(9); // S332: team sidebar high usage; S493 moved the resource rows out
    // S337 adds the download error text. Keep the fill checks above and verify its selector.
    expect(stripComments(app)).toMatch(/\.att-save\s+\[role="alert"\]\s*\{[^}]*color:\s*var\(--danger-text\)/);
    expect(count(app)).toBe(67); // S402: daily limit near / reached; S436: board delete hover
  });
});

describe('S211 CSS: appended block', () => {
  it('is appended after S208 with light-only badge ink, non-phone link hit area and non-phone pet icon; no colour literals', () => {
    expect(s211Start).toBeGreaterThan(0);
    expect(block).not.toMatch(/@media/);
    expect(stripComments(block)).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    expect(flat).toContain(':root:not([data-theme="dark"]) .dock-btn.active .dock-badge { color: var(--text-1); }');
    expect(flat).toContain('html:not([data-device="phone"]) .skills-meta a { padding: 4px 3px; margin: -4px -3px; }');
    expect(flat).toContain('html:not([data-device="phone"]) .avatar-settings-note a, html:not([data-device="phone"]) .avatar-viewer a { padding: 6px 3px; margin: -6px -3px; }');
    expect(flat).toContain('html:not([data-device="phone"]) .pet-icon { width: 28px; height: 28px; }');
    const rules = [...stripComments(block).matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    expect(rules.length).toBe(4);
    for (const [, sel, body] of rules) {
      for (const part of sel.split(',')) {
        const s = part.trim();
        if (!s) continue;
        const ok = s.startsWith(':root:not([data-theme="dark"])') || s.startsWith('html:not([data-device="phone"])');
        expect(ok, `unexpected selector: ${s}`).toBe(true);
      }
      // 不改 display（行内链接保持行内，padding + 负 margin 不改变行距）
      expect(body).not.toMatch(/\bdisplay\s*:/);
    }
  });
});
