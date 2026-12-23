import { describe, expect, it } from 'vitest';
import {
  isSttPromptLocale,
  STT_PROMPT_LOCALES,
  STT_TRANSCRIBE_PROMPTS,
  transcribePromptForLocale,
} from '../../src/main/stt/transcribePrompt';

const TRAD_ONLY = [...'這個們麼說時間為與來對開關進實現學體節點設備錄音轉寫應該給歡迎謝聽見還會讓從過後裡樣號話語務員興趣處報種當經歷練習題貼畫圖數據書記檔資料夾標準確認開啟閉離網路連線電螢幕麥克風聲製講時候問題發現傳訊團隊夥伴選單'];
const SIMP_ONLY = [...'这个们么说时间为与来对开关进实现学体节点设备录转写应该给欢迎谢听见还会让从过后里样号话语务员兴趣处报种当经历练习题贴画图数据书记档资料夹标准确认开启闭离网络连线电荧屏幕麦克风声制讲时候问题发现传讯团队伙伴选单'];

describe('stt prompt selection', () => {
  it('accepts only the four UI locales', () => {
    expect([...STT_PROMPT_LOCALES]).toEqual(['zh-CN', 'zh-TW', 'en', 'ja']);
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja']) expect(isSttPromptLocale(locale)).toBe(true);
    for (const bad of [
      'zh-cn',
      'zh-tw',
      'zh',
      'ZH-CN',
      ' zh-CN',
      'zh-CN ',
      'zh-Hans',
      'fr',
      '',
      null,
      undefined,
      0,
      1,
      {},
      ['zh-CN'],
    ]) {
      expect(isSttPromptLocale(bad)).toBe(false);
    }
  });

  it('maps zh-CN to a Simplified prompt and zh-TW to a Traditional prompt', () => {
    const simplified = transcribePromptForLocale('zh-CN');
    const traditional = transcribePromptForLocale('zh-TW');
    expect(simplified).toBe(STT_TRANSCRIBE_PROMPTS['zh-CN']);
    expect(traditional).toBe(STT_TRANSCRIBE_PROMPTS['zh-TW']);
    expect(simplified).toBe('以下是普通话的句子，请使用简体中文。');
    expect(traditional).toBe('以下是普通話的句子，請使用繁體中文。');
    expect(simplified).not.toBe(traditional);
    // Each prompt is written in its own script.
    expect([...simplified!].some((ch) => TRAD_ONLY.includes(ch))).toBe(false);
    expect([...traditional!].some((ch) => SIMP_ONLY.includes(ch))).toBe(false);
  });

  it('keeps other UI locales and unknown values prompt-free', () => {
    expect(transcribePromptForLocale('en')).toBeNull();
    expect(transcribePromptForLocale('ja')).toBeNull();
    expect(transcribePromptForLocale('fr')).toBeNull();
    expect(transcribePromptForLocale('zh-cn')).toBeNull();
    expect(transcribePromptForLocale(undefined)).toBeNull();
    expect(transcribePromptForLocale(null)).toBeNull();
    expect(transcribePromptForLocale(42)).toBeNull();
  });
});
