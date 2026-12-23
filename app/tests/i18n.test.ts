// T4: 三个语言档（繁中、英文、日文）的键要和 zh-CN 完全一样，每个值里的 {{变数}} 也要一样。
import { describe, expect, it } from 'vitest';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en';
import ja from '@/i18n/locales/ja';

const base = zhCN as unknown as Record<string, string>;
const locales: Array<[string, Record<string, string>]> = [
  ['zh-TW', zhTW as unknown as Record<string, string>],
  ['en', en as unknown as Record<string, string>],
  ['ja', ja as unknown as Record<string, string>],
];

/** 抽出字串里的 {{变数}} 名称，排序后便于比较（重复的也保留次数）。 */
function placeholders(text: string): string[] {
  return [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
}

describe('i18n 语言档', () => {
  for (const [name, messages] of locales) {
    describe(name, () => {
      it('键与 zh-CN 完全一样', () => {
        expect(Object.keys(messages).sort()).toEqual(Object.keys(base).sort());
      });

      it('每个值里的 {{变数}} 与 zh-CN 一样', () => {
        for (const key of Object.keys(base)) {
          expect(placeholders(messages[key] ?? ''), `${name} ${key}`).toEqual(placeholders(base[key]));
        }
      });

      it('每个值都是非空字串', () => {
        for (const [key, value] of Object.entries(messages)) {
          expect(typeof value, `${name} ${key}`).toBe('string');
          expect(value.length, `${name} ${key}`).toBeGreaterThan(0);
        }
      });

      it('没有多出来的 {{变数}} 未定义在 zh-CN 里', () => {
        for (const key of Object.keys(base)) {
          const allowed = new Set(placeholders(base[key]));
          for (const name2 of placeholders(messages[key] ?? '')) {
            expect(allowed.has(name2), `${name} ${key}: {{${name2}}}`).toBe(true);
          }
        }
      });
    });
  }

  it('S425：zh-CN 不混用繁体用词，zh-TW 不混用简体字', () => {
    for (const [key, value] of Object.entries(base)) {
      for (const w of ['设定', '讯息', '档案', '载入']) {
        expect(value.includes(w), `zh-CN ${key} 混了「${w}」: ${value}`).toBe(false);
      }
    }
    const tw = locales[0][1];
    for (const [key, value] of Object.entries(tw)) {
      for (const w of ['简中', '保存依賴']) {
        expect(value.includes(w), `zh-TW ${key} 混了「${w}」: ${value}`).toBe(false);
      }
    }
  });
});
