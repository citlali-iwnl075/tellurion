import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PARTNERS } from '@/mock/data';
import { migrateLegacyNicknames, resetPartnerSettings, resolvePartner, setPartnerDefaults } from '@/lib/partnerSettings';

const MARKER = 'tellurion.nicknameMigration.v1';
const DEFAULTS_KEY = 'tellurion.partnerDefaults';

function partnerOf(id: string) {
  return PARTNERS.find((p) => p.id === id)!;
}

function cleanupStorage() {
  localStorage.clear();
  resetPartnerSettings(); // clears the in-memory store
  localStorage.clear(); // resetPartnerSettings writes empty defaults/overrides back
}

beforeEach(() => {
  cleanupStorage();
});

describe('S361 default partner nicknames', () => {
  it('ships product names as the built-in defaults', () => {
    expect(PARTNERS.map((p) => [p.id, p.nickname])).toEqual([
      ['claude', 'Claude'],
      ['codex', 'Codex'],
      ['gemini', 'Gemini'],
      ['deepseek', 'DeepSeek'],
    ]);
  });

  it('fresh install: keeps product names and only writes the marker', () => {
    const changed = migrateLegacyNicknames();
    expect(changed).toBe(false);
    expect(localStorage.getItem(MARKER)).toBe('1');
    expect(localStorage.getItem(DEFAULTS_KEY)).toBeNull();
    expect(resolvePartner(partnerOf('claude')).nickname).toBe('Claude');
    expect(resolvePartner(partnerOf('codex')).nickname).toBe('Codex');
    expect(resolvePartner(partnerOf('gemini')).nickname).toBe('Gemini');
    expect(resolvePartner(partnerOf('deepseek')).nickname).toBe('DeepSeek');
  });

  it('fresh install: a later launch with tellurion.* keys does not migrate (marker already set)', () => {
    migrateLegacyNicknames();
    localStorage.setItem('tellurion.setupDone', '1');
    expect(migrateLegacyNicknames()).toBe(false);
    expect(localStorage.getItem(DEFAULTS_KEY)).toBeNull();
    expect(resolvePartner(partnerOf('claude')).nickname).toBe('Claude');
  });

  it('old install (setup done): pins the old nicknames for every partner', () => {
    localStorage.setItem('tellurion.setupDone', '1');
    const changed = migrateLegacyNicknames();
    expect(changed).toBe(true);
    expect(localStorage.getItem(MARKER)).toBe('1');
    expect(JSON.parse(localStorage.getItem(DEFAULTS_KEY)!)).toEqual({
      claude: { nickname: '小克' },
      codex: { nickname: '龙娘' },
      gemini: { nickname: '哈基米' },
      deepseek: { nickname: '小鲸鱼' },
    });
    expect(resolvePartner(partnerOf('claude')).nickname).toBe('小克');
    expect(resolvePartner(partnerOf('codex')).nickname).toBe('龙娘');
    expect(resolvePartner(partnerOf('gemini')).nickname).toBe('哈基米');
    expect(resolvePartner(partnerOf('deepseek')).nickname).toBe('小鲸鱼');
  });

  it('old install (any other tellurion.* setting): also migrates', () => {
    localStorage.setItem('tellurion.locale', 'zh-TW');
    expect(migrateLegacyNicknames()).toBe(true);
    expect(resolvePartner(partnerOf('claude')).nickname).toBe('小克');
    expect(resolvePartner(partnerOf('deepseek')).nickname).toBe('小鲸鱼');
  });

  it('never overwrites a nickname the user chose, and keeps other saved fields', () => {
    localStorage.setItem('tellurion.setupDone', '1');
    localStorage.setItem(
      DEFAULTS_KEY,
      JSON.stringify({
        claude: { nickname: '阿明', model: 'sonnet' },
        codex: { model: 'gpt-5' },
      }),
    );
    expect(migrateLegacyNicknames()).toBe(true);
    expect(JSON.parse(localStorage.getItem(DEFAULTS_KEY)!)).toEqual({
      claude: { nickname: '阿明', model: 'sonnet' },
      codex: { nickname: '龙娘', model: 'gpt-5' },
      gemini: { nickname: '哈基米' },
      deepseek: { nickname: '小鲸鱼' },
    });
    expect(resolvePartner(partnerOf('claude')).nickname).toBe('阿明');
    expect(resolvePartner(partnerOf('claude')).model).toBe('sonnet');
    expect(resolvePartner(partnerOf('codex')).nickname).toBe('龙娘');
  });

  it('treats a blank nickname as not set', () => {
    localStorage.setItem('tellurion.setupDone', '1');
    localStorage.setItem(DEFAULTS_KEY, JSON.stringify({ claude: { nickname: '   ', model: 'opus' } }));
    expect(migrateLegacyNicknames()).toBe(true);
    const saved = JSON.parse(localStorage.getItem(DEFAULTS_KEY)!);
    expect(saved.claude).toEqual({ nickname: '小克', model: 'opus' });
  });

  it('runs only once: later calls neither re-run nor overwrite a later rename', () => {
    localStorage.setItem('tellurion.setupDone', '1');
    expect(migrateLegacyNicknames()).toBe(true);
    setPartnerDefaults('claude', { nickname: '小明' });
    expect(migrateLegacyNicknames()).toBe(false);
    expect(migrateLegacyNicknames()).toBe(false);
    expect(resolvePartner(partnerOf('claude')).nickname).toBe('小明');
    expect(resolvePartner(partnerOf('codex')).nickname).toBe('龙娘');
    expect(localStorage.getItem(MARKER)).toBe('1');
  });

  it('second window (desktop pet) finds the marker and writes nothing', () => {
    localStorage.setItem('tellurion.setupDone', '1');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    try {
      expect(migrateLegacyNicknames()).toBe(true);
      expect(setItem.mock.calls.map((c) => c[0])).toEqual([DEFAULTS_KEY, MARKER]);
      setItem.mockClear();
      // A second window starting afterwards shares the same localStorage.
      expect(migrateLegacyNicknames()).toBe(false);
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
  });

  it('recovers from corrupt saved defaults instead of throwing', () => {
    localStorage.setItem('tellurion.setupDone', '1');
    localStorage.setItem(DEFAULTS_KEY, '{not json');
    expect(migrateLegacyNicknames()).toBe(true);
    expect(JSON.parse(localStorage.getItem(DEFAULTS_KEY)!)).toEqual({
      claude: { nickname: '小克' },
      codex: { nickname: '龙娘' },
      gemini: { nickname: '哈基米' },
      deepseek: { nickname: '小鲸鱼' },
    });
  });

  it('does nothing when localStorage is unavailable', () => {
    expect(migrateLegacyNicknames(undefined)).toBe(false);
  });
});
