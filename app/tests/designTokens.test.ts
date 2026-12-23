// S173 (#142, add-only pass): tellurion.css gained spacing / radius / typography / motion /
// z-index / focus-ring token families (and a few missing color tokens) in BOTH :root and
// [data-theme="dark"]. S178 finished #142: the rules region after the token blocks now uses
// those tokens instead of hard-coded literals (exact-value swaps only; no visual change except
// .focus-bar dark border, which now follows --warn-border's dark value). This test locks the
// token tables, the untouched original token values, and that the rules region has no color
// literals left; see research/design-tokens.md.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');
const appCss = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/app.css'), 'utf8');

function themeBlock(selector: ':root' | '[data-theme="dark"]'): Record<string, string> {
  const start = css.indexOf(selector);
  expect(start, `missing ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  const body = css.slice(open + 1, close);
  const out: Record<string, string> = {};
  for (const line of body.split('\n')) {
    const m = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/.exec(line);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const light = themeBlock(':root');
const dark = themeBlock('[data-theme="dark"]');

const ORIGINAL_LIGHT: Record<string, string> = {
  '--bg-canvas': '#F5F5F3',
  '--bg-surface': '#FFFFFF',
  '--bg-subtle': '#EDEDEA',
  '--bg-hover': '#E4E4E0',
  '--border': 'rgba(20, 20, 22, 0.085)',
  '--border-strong': 'rgba(20, 20, 22, 0.14)',
  '--text-1': '#141416',
  '--text-2': '#595A68',
  // S211: darkened from #8A8B9A so light secondary text clears 4.5:1 on surface / subtle / glass (see s211-manifest.md)
  '--text-3': '#646675',
  '--brand': '#1B1C1F',
  '--brand-hover': '#36383D',
  '--brand-soft': 'rgba(20, 20, 22, 0.07)',
  '--brand-border': 'rgba(20, 20, 22, 0.18)',
  '--claude': '#D97757',
  '--codex': '#0B8CA0',
  '--gemini': '#5856D6',
  '--deepseek': '#3651D4',
  '--ok': '#16A34A',
  '--ok-soft': 'rgba(22, 163, 74, 0.10)',
  '--warn': '#D97706',
  '--warn-soft': 'rgba(217, 119, 6, 0.12)',
  '--danger': '#DC2626',
  '--danger-soft': 'rgba(220, 38, 38, 0.10)',
  '--shadow-sm': '0 1px 3px rgba(20, 20, 22, 0.04), 0 1px 2px rgba(20, 20, 22, 0.03)',
  '--shadow-md': '0 6px 20px rgba(20, 20, 22, 0.06)',
  '--font-ui': '"Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", -apple-system, "PingFang SC", sans-serif',
  '--font-mono': '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
};

const ORIGINAL_DARK: Record<string, string> = {
  '--bg-canvas': '#111214',
  '--bg-surface': '#191B1E',
  '--bg-subtle': '#222428',
  '--bg-hover': '#2C2F34',
  '--border': 'rgba(255, 255, 255, 0.085)',
  '--border-strong': 'rgba(255, 255, 255, 0.15)',
  '--text-1': '#EDEDEA',
  '--text-2': '#A9ABB1',
  '--text-3': '#8F9198',
  '--brand': '#EDEDEA',
  '--brand-hover': '#FFFFFF',
  '--brand-soft': 'rgba(255, 255, 255, 0.09)',
  '--brand-border': 'rgba(255, 255, 255, 0.22)',
  '--ok': '#34D399',
  '--ok-soft': 'rgba(52, 211, 153, 0.14)',
  '--warn': '#FBBF24',
  '--warn-soft': 'rgba(251, 191, 36, 0.14)',
  '--danger': '#FF6961',
  '--danger-soft': 'rgba(255, 105, 97, 0.15)',
  '--shadow-sm': '0 2px 6px rgba(0, 0, 0, 0.25)',
  '--shadow-md': '0 10px 28px rgba(0, 0, 0, 0.42)',
};

describe('S173 design tokens (tellurion.css)', () => {
  it('浅色与深色主题的 token 键完全一致', () => {
    const lk = Object.keys(light).sort();
    const dk = Object.keys(dark).sort();
    expect(lk.length).toBeGreaterThan(90);
    expect(dk).toEqual(lk);
  });

  it('原有 token 的值一行没改（add-only）', () => {
    for (const [k, v] of Object.entries(ORIGINAL_LIGHT)) expect(light[k], `light ${k}`).toBe(v);
    for (const [k, v] of Object.entries(ORIGINAL_DARK)) expect(dark[k], `dark ${k}`).toBe(v);
    // dark block repeats the six inherited keys with the exact light values
    for (const k of ['--claude', '--codex', '--gemini', '--deepseek', '--font-ui', '--font-mono']) {
      expect(dark[k], `dark ${k}`).toBe(light[k]);
    }
  });

  it('间距 token 组（--space-*）齐全且两主题相同', () => {
    const keys = ['--space-2', '--space-4', '--space-6', '--space-8', '--space-10', '--space-12', '--space-14', '--space-16', '--space-18', '--space-20', '--space-24', '--space-32'];
    for (const k of keys) {
      expect(light[k], `light ${k}`).toMatch(/^\d+px$/);
      expect(dark[k], `dark ${k}`).toBe(light[k]);
      expect(light[k]).toBe(`${Number(k.replace('--space-', ''))}px`);
    }
    expect(Object.keys(light).filter((k) => k.startsWith('--space-')).sort()).toEqual([...keys].sort());
  });

  it('圆角 token 组（--radius-*）齐全且两主题相同', () => {
    const expectMap: Record<string, string> = {
      '--radius-xs': '4px',
      '--radius-sm': '6px',
      '--radius-md': '8px',
      '--radius-lg': '10px',
      '--radius-xl': '12px',
      '--radius-2xl': '16px',
      '--radius-pill': '999px',
      '--radius-circle': '50%',
    };
    for (const [k, v] of Object.entries(expectMap)) {
      expect(light[k], `light ${k}`).toBe(v);
      expect(dark[k], `dark ${k}`).toBe(v);
    }
    expect(Object.keys(light).filter((k) => k.startsWith('--radius-')).sort()).toEqual(Object.keys(expectMap).sort());
  });

  it('字号／行高／字重／字距 token 组齐全', () => {
    const sizes = ['--text-xs', '--text-sm', '--text-base', '--text-md', '--text-lg', '--text-xl', '--text-2xl', '--text-3xl'];
    for (const k of sizes) {
      expect(light[k], k).toMatch(/^\d+(\.\d+)?px$/);
      expect(dark[k], k).toBe(light[k]);
    }
    // ascending scale
    const nums = sizes.map((k) => parseFloat(light[k]));
    expect(nums).toEqual([...nums].sort((a, b) => a - b));
    for (const k of ['--leading-tight', '--leading-snug', '--leading-normal', '--leading-relaxed']) {
      expect(light[k], k).toMatch(/^\d+(\.\d+)?$/);
      expect(dark[k], k).toBe(light[k]);
    }
    for (const k of ['--weight-medium', '--weight-semibold', '--weight-bold', '--weight-extrabold']) {
      expect(light[k], k).toMatch(/^[5-8]00$/);
      expect(dark[k], k).toBe(light[k]);
    }
    for (const k of ['--tracking-tight', '--tracking-tighter', '--tracking-wide']) {
      expect(light[k], k).toMatch(/^-?\d+(\.\d+)?em$/);
      expect(dark[k], k).toBe(light[k]);
    }
  });

  it('动效 token 组（--dur-* / --ease-*）齐全', () => {
    for (const k of ['--dur-fast', '--dur-quick', '--dur-base', '--dur-slow', '--dur-slower', '--dur-orbit']) {
      expect(light[k], k).toMatch(/^\d*\.?\d+s$/);
      expect(dark[k], k).toBe(light[k]);
    }
    const eases = ['--ease-standard', '--ease-out', '--ease-linear'];
    for (const k of eases) {
      expect(light[k], k).toBeTruthy();
      expect(dark[k], k).toBe(light[k]);
    }
    expect(light['--ease-linear']).toBe('linear');
    expect(light['--ease-standard']).toMatch(/^cubic-bezier\(/);
    expect(light['--ease-out']).toMatch(/^cubic-bezier\(/);
  });

  it('z-index token 组齐全且由低到高', () => {
    const order = ['--z-base', '--z-raised', '--z-dropdown', '--z-popover', '--z-sticky', '--z-fixed', '--z-modal', '--z-fullscreen', '--z-overlay'];
    const vals = order.map((k) => {
      expect(light[k], k).toMatch(/^\d+$/);
      expect(dark[k], k).toBe(light[k]);
      return Number(light[k]);
    });
    for (let i = 1; i < vals.length; i++) expect(vals[i], order[i]).toBeGreaterThan(vals[i - 1]);
    // matches the numbers app.css uses today, so the later swap can be exact
    expect(vals).toEqual([0, 1, 30, 31, 40, 45, 60, 70, 1000]);
  });

  it('焦点圈 token 组：颜色分深浅，宽度/偏移两主题相同', () => {
    expect(light['--focus-ring-color']).toMatch(/^rgba\(/);
    expect(dark['--focus-ring-color']).toMatch(/^rgba\(/);
    expect(dark['--focus-ring-color']).not.toBe(light['--focus-ring-color']);
    for (const t of [light, dark]) {
      expect(t['--focus-ring-width']).toBe('2px');
      expect(t['--focus-ring-offset']).toBe('2px');
    }
  });

  it('新增颜色／阴影 token：两主题都有，on-brand 深浅不同', () => {
    const added = [
      '--on-brand', '--on-accent', '--on-brand-soft', '--warn-border', '--brand-overlay', '--brand-glow',
      '--surface-device', '--surface-device-deep', '--text-on-device', '--border-on-device', '--overlay-strong',
      '--scrim', '--gemini-from', '--gemini-to', '--avatar-user-from', '--avatar-user-to', '--avatar-user-text',
      '--shadow-lg',
    ];
    for (const k of added) {
      expect(light[k], `light ${k}`).toBeTruthy();
      expect(dark[k], `dark ${k}`).toBeTruthy();
    }
    expect(light['--on-brand']).toBe('#FFFFFF');
    expect(dark['--on-brand']).toBe('#111216');
    expect(light['--on-brand-soft']).not.toBe(dark['--on-brand-soft']);
    expect(light['--warn-border']).not.toBe(dark['--warn-border']);
    // device-mock / scrim colors are theme-independent by design
    expect(dark['--surface-device']).toBe(light['--surface-device']);
    expect(dark['--scrim']).toBe(light['--scrim']);
  });

  it('规则区没有写死颜色（颜色全部走 token）', () => {
    const afterTokens = css.slice(css.indexOf('* { box-sizing'));
    const hits = afterTokens.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g) ?? [];
    expect(hits).toEqual([]);
  });

  it('规则区已引用这批 token（颜色与各组非颜色 token）', () => {
    const afterTokens = css.slice(css.indexOf('* { box-sizing'));
    const used = [
      '--on-brand', '--on-accent', '--on-brand-soft', '--focus-bar-border', '--brand-overlay', '--brand-glow',
      '--claude', '--codex', '--deepseek', '--gemini-from', '--gemini-to',
      '--avatar-user-from', '--avatar-user-to', '--avatar-user-text',
      '--surface-device', '--surface-device-deep', '--text-on-device', '--border-on-device', '--overlay-strong', '--shadow-lg',
      '--radius-circle', '--radius-xs', '--radius-sm', '--radius-md', '--radius-lg', '--radius-xl', '--radius-2xl', '--radius-pill',
      '--text-xs', '--text-sm', '--text-base', '--text-md', '--text-lg', '--text-xl', '--text-2xl', '--text-3xl',
      '--weight-medium', '--weight-semibold', '--weight-bold', '--weight-extrabold',
      '--leading-tight', '--leading-snug', '--leading-normal', '--leading-relaxed',
      '--tracking-tight', '--tracking-tighter', '--tracking-wide',
      '--space-2', '--space-4', '--space-6', '--space-8', '--space-10', '--space-12', '--space-14', '--space-16', '--space-18', '--space-20', '--space-24',
      '--dur-quick', '--dur-orbit',
    ];
    for (const k of used) expect(afterTokens.includes(`var(${k})`), k).toBe(true);
  });

  it('品牌按钮与徽章用 --on-brand / --on-brand-soft 自动适配深浅，深色覆盖行已并入', () => {
    const afterTokens = css.slice(css.indexOf('* { box-sizing'));
    expect(afterTokens).toContain('.dock-btn.active { background: var(--brand); color: var(--on-brand); font-weight: var(--weight-semibold); }');
    expect(afterTokens).toContain('.btn.primary { background: var(--brand); border-color: var(--brand); color: var(--on-brand); font-weight: var(--weight-semibold); }');
    expect(afterTokens).toContain('.dock-btn.active .dock-badge { background: var(--on-brand-soft); color: var(--on-brand); }');
    expect(afterTokens).not.toMatch(/\[data-theme="dark"\] \.(dock-btn\.active|btn\.primary)\b/);
    expect(afterTokens).not.toMatch(/\[data-theme="dark"\] \.dock-btn\.active \.dock-badge\b/);
  });

  it('S185：.focus-bar 的暖色边框两主题都保持原值（专用 token --focus-bar-border，不随 --warn-border 深色变浅琥珀）', () => {
    const afterTokens = css.slice(css.indexOf('* { box-sizing'));
    expect(afterTokens).toContain('border: 1px solid var(--focus-bar-border);');
    expect(light['--focus-bar-border']).toBe('rgba(217, 119, 6, 0.25)');
    expect(dark['--focus-bar-border']).toBe('rgba(217, 119, 6, 0.25)');
    // --warn-border itself is untouched (light stays the same value, dark is the amber one)
    expect(light['--warn-border']).toBe('rgba(217, 119, 6, 0.25)');
    expect(dark['--warn-border']).toBe('rgba(251, 191, 36, 0.30)');
  });

  it('规则区引用的每个 var(--*) 都在 token 表里定义', () => {
    const afterTokens = css.slice(css.indexOf('* { box-sizing'));
    const defined = new Set([...Object.keys(light), ...Object.keys(dark)]);
    const used = new Set([...afterTokens.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(60);
    expect([...used].filter((k) => !defined.has(k))).toEqual([]);
  });

  it('S186：液态玻璃规则全部包在 html[data-glass="on"] 底下，没加这个属性时一条都不生效', () => {
    const glassStart = css.indexOf('/* ==== S186');
    expect(glassStart).toBeGreaterThan(0);
    // 玻璃块之前（token 之后）没有任何 glass 字样，说明原规则区没被动过
    const beforeGlass = css.slice(css.indexOf('* { box-sizing'), glassStart);
    expect(beforeGlass).not.toMatch(/glass/i);
    // S205: the phone-only rules appended after the glass block are not glass rules; cut the glass slice there.
    const s205Start = css.indexOf('/* ---------- S205:');
    const glass = css.slice(glassStart, s205Start > glassStart ? s205Start : undefined).replace(/\/\*[\s\S]*?\*\//g, '');
    // 抽取每条普通规则的选择器（`{` 之前、`}` 或文件头之后的一段，排除 @ 规则与 keyframes 的 from / to），
    // 拆开逗号后每一个都必须以 html[data-glass="on"] 开头
    const selectors: string[] = [];
    for (const m of glass.matchAll(/(?:^|\})\s*([^{}@]+?)\s*\{/g)) {
      const prelude = m[1].trim();
      if (!prelude || prelude === 'from' || prelude === 'to') continue;
      for (const sel of prelude.split(',')) selectors.push(sel.trim());
    }
    expect(selectors.length).toBeGreaterThanOrEqual(20);
    for (const sel of selectors) {
      expect(sel.startsWith('html[data-glass="on"]'), sel).toBe(true);
    }
    // 所有玻璃面板都覆盖到了
    for (const s of [
      '.app', '.topbar', '.bottom-nav', '.dock', '.card', '.s-card', '.t-card', '.p-card', '.profile-card',
      '.spotlight-box', '.pv-col', '.team-drawer', '.team-composer', '.composer-inner',
      '.summary-card', '.q-card', '.home-side', '.board-mini', '.track-strip', '.modal', '.sp-panel', '.modal-backdrop',
    ]) {
      expect(glass, s).toContain(`html[data-glass="on"] ${s}`);
    }
    // S200：团队工具栏并入标题栏后不再单独上玻璃；手机上的工具栏留在原位，只有它还有自己的玻璃底色
    expect(glass).toContain('html[data-glass="on"][data-device="phone"] .team-top');
    expect(glass).not.toContain('html[data-glass="on"] .team-top');
  });

  it('S186：液态玻璃 token 两主题齐全且键一致（只新增 --glass-*，原有 token 不动）', () => {
    const keys = [
      '--glass-aurora-1', '--glass-aurora-2', '--glass-aurora-3',
      '--glass-tint', '--glass-tint-strong', '--glass-solid',
      '--glass-line', '--glass-edge', '--glass-shadow', '--glass-scrim',
      '--glass-blur', '--glass-blur-thick',
      // S289：玻璃质感加强（顶部高光、细亮边、选中项紫粉光晕）
      '--glass-sheen', '--glass-sheen-strong', '--glass-rim', '--glass-rim-top', '--glass-rim-bottom',
      '--glass-glow-1', '--glass-glow-2', '--glass-active-1', '--glass-active-2',
    ];
    expect(Object.keys(light).filter((k) => k.startsWith('--glass-')).sort()).toEqual([...keys].sort());
    expect(Object.keys(dark).filter((k) => k.startsWith('--glass-')).sort()).toEqual([...keys].sort());
    for (const k of keys) {
      expect(light[k], `light ${k}`).toBeTruthy();
      expect(dark[k], `dark ${k}`).toBeTruthy();
      if (k.startsWith('--glass-blur')) {
        expect(light[k], k).toMatch(/^\d+px$/);
        expect(dark[k], k).toBe(light[k]);
      } else {
        expect(light[k], `light ${k}`).toMatch(/^rgba\(/);
        expect(dark[k], `dark ${k}`).toMatch(/^rgba\(/);
      }
    }
    // 颜色类两主题取值不同（深浅各一套），模糊半径一致
    expect(dark['--glass-tint']).not.toBe(light['--glass-tint']);
    expect(dark['--glass-solid']).not.toBe(light['--glass-solid']);
  });

  it('S186：不支持 backdrop-filter 时有 @supports not 回退（改用 --glass-solid），减少动态效果时极光停住', () => {
    const glass = css.slice(css.indexOf('/* ==== S186')).replace(/\/\*[\s\S]*?\*\//g, '');
    const sup = /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{([\s\S]*?)\n\}/.exec(glass);
    expect(sup).toBeTruthy();
    const supBody = sup![1];
    expect(supBody).toContain('background: var(--glass-solid);');
    expect(supBody.match(/html\[data-glass="on"\]/g)?.length).toBe(20);
    expect(supBody).not.toContain('backdrop-filter');
    const rm = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(glass);
    expect(rm).toBeTruthy();
    expect(rm![1]).toContain('html[data-glass="on"] .app');
    expect(rm![1]).toContain('animation: none;');
    // 极光动画只挂在 html[data-glass="on"] .app 上
    expect(glass).toContain('html[data-glass="on"] .app {');
    expect(glass).toContain('animation: glass-aurora-drift');
    expect(glass).toContain('@keyframes glass-aurora-drift');
  });

  it('S186：玻璃面板上的文字对比度达标（最坏情况：三层极光叠满在画布上，再叠一层玻璃底色）', () => {
    type Rgb = [number, number, number];
    const hexRgb = (v: string): Rgb => {
      const m = /^#([0-9a-fA-F]{6})$/.exec(v.trim());
      expect(m, v).toBeTruthy();
      return [parseInt(m![1].slice(0, 2), 16), parseInt(m![1].slice(2, 4), 16), parseInt(m![1].slice(4, 6), 16)];
    };
    const rgba = (v: string): [number, number, number, number] => {
      const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(v.trim());
      expect(m, v).toBeTruthy();
      return [Number(m![1]), Number(m![2]), Number(m![3]), Number(m![4])];
    };
    const blend = (fg: [number, number, number, number], bg: Rgb): Rgb => [
      fg[0] * fg[3] + bg[0] * (1 - fg[3]),
      fg[1] * fg[3] + bg[1] * (1 - fg[3]),
      fg[2] * fg[3] + bg[2] * (1 - fg[3]),
    ];
    const lum = (rgb: Rgb): number => {
      const f = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
    };
    const contrast = (a: Rgb, b: Rgb): number => {
      const la = lum(a), lb = lum(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    // S211：浅色 text-3 已从 #8A8B9A 压暗到 #646675，玻璃最坏情况也要求 AA 4.5（原先只要求 3.0）；
    // 三档文字专用状态色（--ok-text/--warn-text/--danger-text）同样按 4.5 算。text-1 另要求 AAA 7。
    const cases = [
      {
        name: 'light', t: light, canvas: '#FAF9F6',
        mins: { '--text-1': 7, '--text-2': 4.5, '--text-3': 4.5, '--ok-text': 4.5, '--warn-text': 4.5, '--danger-text': 4.5 },
      },
      {
        name: 'dark', t: dark, canvas: '#111216',
        mins: { '--text-1': 7, '--text-2': 4.5, '--text-3': 4.5, '--ok-text': 4.5, '--warn-text': 4.5, '--danger-text': 4.5 },
      },
    ];
    for (const c of cases) {
      let backdrop = hexRgb(c.canvas);
      for (const a of ['--glass-aurora-1', '--glass-aurora-2', '--glass-aurora-3']) backdrop = blend(rgba(c.t[a]), backdrop);
      for (const pane of ['--glass-tint', '--glass-tint-strong', '--glass-solid']) {
        const bg = blend(rgba(c.t[pane]), backdrop);
        for (const [textTok, min] of Object.entries(c.mins)) {
          const r = contrast(hexRgb(c.t[textTok]), bg);
          expect(r, `${c.name} ${textTok} on ${pane}: ${r.toFixed(2)}`).toBeGreaterThanOrEqual(min);
        }
      }
    }
  });

  it('S211：浅色文字专用状态色在面 / 柔底上都 ≥ 4.5；深色文字 token 等于原填色 token（深色不变）', () => {
    type Rgb = [number, number, number];
    const hexRgb = (v: string): Rgb => {
      const m = /^#([0-9a-fA-F]{6})$/.exec(v.trim());
      expect(m, v).toBeTruthy();
      return [parseInt(m![1].slice(0, 2), 16), parseInt(m![1].slice(2, 4), 16), parseInt(m![1].slice(4, 6), 16)];
    };
    const rgba = (v: string): [number, number, number, number] => {
      const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(v.trim());
      expect(m, v).toBeTruthy();
      return [Number(m![1]), Number(m![2]), Number(m![3]), Number(m![4])];
    };
    const blend = (fg: [number, number, number, number], bg: Rgb): Rgb => [
      fg[0] * fg[3] + bg[0] * (1 - fg[3]),
      fg[1] * fg[3] + bg[1] * (1 - fg[3]),
      fg[2] * fg[3] + bg[2] * (1 - fg[3]),
    ];
    const lum = (rgb: Rgb): number => {
      const f = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
    };
    const contrast = (a: Rgb, b: Rgb): number => {
      const la = lum(a), lb = lum(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    const surface = hexRgb(light['--bg-surface']);
    const subtle = hexRgb(light['--bg-subtle']);
    const bgsFor = (softTok: string): [string, Rgb][] => [
      ['surface', surface],
      ['subtle', subtle],
      ['soft/surface', blend(rgba(light[softTok]), surface)],
      ['soft/subtle', blend(rgba(light[softTok]), subtle)],
    ];
    for (const [textTok, softTok] of [['--ok-text', '--ok-soft'], ['--warn-text', '--warn-soft'], ['--danger-text', '--danger-soft']]) {
      for (const [name, bg] of bgsFor(softTok)) {
        const r = contrast(hexRgb(light[textTok]), bg);
        expect(r, `light ${textTok} on ${name}: ${r.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    // 浅色 --text-3 在面 / 柔和底 / 画布上都要 ≥ 4.5
    for (const [name, bg] of [['surface', surface], ['subtle', subtle], ['canvas', hexRgb(light['--bg-canvas'])]] as [string, Rgb][]) {
      const r = contrast(hexRgb(light['--text-3']), bg);
      expect(r, `light --text-3 on ${name}: ${r.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
    }
    // 填色 token 保持原值（进度条 / 圆点 / 边框不受影响）
    expect(light['--ok']).toBe('#16A34A');
    expect(light['--warn']).toBe('#D97706');
    expect(light['--danger']).toBe('#DC2626');
    // 深色文字 token 与原有填色 token 同值 → 深色渲染与 S208 完全一致
    expect(dark['--ok-text']).toBe(dark['--ok']);
    expect(dark['--warn-text']).toBe(dark['--warn']);
    expect(dark['--danger-text']).toBe(dark['--danger']);
  });

  it('S191：app.css 里与「两主题同值 token」同值的颜色字面量已换成 token（海报自订色板除外，防回退）', () => {
    // app.css 里约 4 成颜色字面量在 token 表里有完全相同（两主题同值）的对应项，
    // 这些已换成 var(--*)（见 research/design-tokens.md §5.2）；其余没有同值 token 的保留原样。
    // 这一条防止以后又有人把同值颜色写回字面量。
    const noComments = appCss.replace(/\/\*[\s\S]*?\*\//g, '');
    // .sc-card / .sc-stage 海报自带亮/暗两套配色、不跟 App 主题走（见 app.css 注释），是局部自订色板
    const scoped = noComments
      .replace(/\.sc-card,\s*\.sc-stage\s*\{[^}]*\}/g, '')
      .replace(/\.sc-card\[data-theme='dark'\],\s*\.sc-stage\[data-theme='dark'\]\s*\{[^}]*\}/g, '');
    const norm = (v: string): string =>
      v
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '')
        .replace(/#([0-9a-f])([0-9a-f])([0-9a-f])\b/g, '#$1$1$2$2$3$3');
    // 同一颜色在两主题下取值相同的 token（值越具体越不该再写字面量）
    const sameValueColors = new Map<string, string>();
    for (const k of Object.keys(light)) {
      const lv = light[k].trim();
      const dv = (dark[k] ?? light[k]).trim();
      if (!/^(#|rgba?\()/i.test(lv)) continue;
      if (norm(lv) === norm(dv)) sameValueColors.set(norm(lv), k);
    }
    expect(sameValueColors.size).toBeGreaterThanOrEqual(12);
    const literals = scoped.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g) ?? [];
    const hits = literals.filter((v) => sameValueColors.has(norm(v)));
    expect(hits).toEqual([]);
    // 这批同值 token 确实用在了 app.css（防有人把 token 改回字面量以外的写法）
    for (const k of ['--on-accent', '--on-brand', '--surface-device-deep', '--text-on-device']) {
      expect(scoped.includes(`var(${k})`), k).toBe(true);
    }
  });
});
