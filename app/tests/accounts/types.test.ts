// @vitest-environment node
// S344b: multi-account shared types — path rules, id/label validation, stored-file normalization.
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_ID_PATTERN,
  ACCOUNTS_VERSION,
  DEFAULT_ACCOUNTS_ROOT,
  MAX_ACCOUNT_LABEL_LENGTH,
  defaultAccountsSettings,
  isAccountProvider,
  isValidAccountId,
  normalizeAccountLabel,
  normalizeAccountsRoot,
  normalizeAccountsSettings,
  parseAccountEntry,
  parseProviderAccounts,
  resolveDefaultAccountsRoot,
  type AccountsSettings,
} from '../../src/shared/accounts/types';

const NOW = 1797800000000;

function validSettings(): AccountsSettings {
  return {
    version: 1,
    root: 'D:\\Tellurion\\accounts',
    autoSwitch: false,
    providers: {
      claude: { activeId: 'work', accounts: [{ id: 'work', label: '工作', createdAt: NOW }] },
      codex: { activeId: null, accounts: [] },
    },
  };
}

describe('S344b accounts shared types', () => {
  it('knows the two supported providers', () => {
    expect(isAccountProvider('claude')).toBe(true);
    expect(isAccountProvider('codex')).toBe(true);
    for (const bad of ['gemini', 'deepseek', 'Claude', '', null, undefined, 1, {}]) {
      expect(isAccountProvider(bad), String(bad)).toBe(false);
    }
  });

  it('accepts lowercase directory ids and reserves "system" for 系统默认', () => {
    expect(ACCOUNT_ID_PATTERN.test('work')).toBe(true);
    for (const ok of ['a', '0', 'work', 'work-2', 'a-b-c', 'x'.repeat(32)]) {
      expect(isValidAccountId(ok), ok).toBe(true);
    }
    for (const bad of ['system', 'SYSTEM', 'Work', '工作', '-work', 'work-', 'work_2', 'work.2', 'a b', 'x'.repeat(33), '', null, 1]) {
      expect(isValidAccountId(bad), String(bad)).toBe(false);
    }
  });

  it('normalizes display labels (trim, 1..40 chars, no control chars)', () => {
    expect(normalizeAccountLabel(' 工作 ')).toBe('工作');
    expect(normalizeAccountLabel('x'.repeat(MAX_ACCOUNT_LABEL_LENGTH))).toBe('x'.repeat(40));
    for (const bad of ['', '   ', 'x'.repeat(41), 'a\nb', 'a\tb', 'a\u0000b', null, 1, {}]) {
      expect(normalizeAccountLabel(bad), String(bad)).toBeNull();
    }
  });

  it('normalizes the accounts root on the D drive and rejects unsafe paths', () => {
    expect(DEFAULT_ACCOUNTS_ROOT).toBe('D:\\Tellurion\\accounts');
    expect(normalizeAccountsRoot('D:\\Tellurion\\accounts')).toBe('D:\\Tellurion\\accounts');
    expect(normalizeAccountsRoot('D:/Tellurion/accounts')).toBe('D:\\Tellurion\\accounts');
    expect(normalizeAccountsRoot('d:\\Tellurion\\accounts\\')).toBe('D:\\Tellurion\\accounts');
    expect(normalizeAccountsRoot('\\\\nas\\share\\accounts\\claude')).toBe('\\\\nas\\share\\accounts\\claude');
    expect(normalizeAccountsRoot('E:\\a.b\\c-d')).toBe('E:\\a.b\\c-d');
    expect(normalizeAccountsRoot('D:\\Tellurion\\\\accounts')).toBe('D:\\Tellurion\\accounts');

    const bad = [
      '',
      'accounts',
      'relative\\path',
      'D:',
      'D:\\',
      'D:/',
      'D:\\Tellurion\\..\\accounts',
      'D:\\Tellurion\\.\\accounts',
      'D:\\Tellurion\\accounts ',
      ' D:\\Tellurion\\accounts',
      'D:\\Tellurion\\account.',
      'D:\\Tellurion\\ac:counts',
      'D:\\Tellurion\\acc?ounts',
      'D:\\con\\accounts',
      `D:\\${'x'.repeat(260)}`,
      'D:\\Tellurion\\accounts\n',
      '\\\\nas\\share',
      '\\\\nas\\share\\',
      '\\\\na<s\\share\\accounts',
      '/usr/local/accounts',
      null,
      undefined,
      1,
    ];
    for (const value of bad) {
      expect(normalizeAccountsRoot(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('parses one stored account entry strictly', () => {
    expect(parseAccountEntry({ id: 'work', label: ' 工作 ', createdAt: NOW })).toEqual({
      id: 'work',
      label: '工作',
      createdAt: NOW,
    });
    expect(parseAccountEntry({ id: 'work', label: '工作', createdAt: 0 })).not.toBeNull();
    const bad = [
      null,
      [],
      'work',
      { id: 'work', label: '工作' },
      { id: 'work', label: '工作', createdAt: NOW, extra: 1 },
      { id: 'Work', label: '工作', createdAt: NOW },
      { id: 'system', label: '系统', createdAt: NOW },
      { id: 'work', label: '', createdAt: NOW },
      { id: 'work', label: '工作', createdAt: -1 },
      { id: 'work', label: '工作', createdAt: 1.5 },
      { id: 'work', label: '工作', createdAt: '0' },
      { id: 'work', label: '工作', createdAt: Number.NaN },
    ];
    for (const value of bad) {
      expect(parseAccountEntry(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('normalizes one provider block: drops invalid/duplicate entries, falls back to 系统默认 for unknown activeId', () => {
    const raw = {
      activeId: 'gone',
      accounts: [
        { id: 'a', label: 'A', createdAt: NOW },
        { id: 'a', label: 'A again', createdAt: NOW + 1 },
        { id: 'B', label: 'bad id', createdAt: NOW },
        { id: 'c', label: 'C', createdAt: NOW },
        { id: 'd', label: '', createdAt: NOW },
      ],
    };
    expect(parseProviderAccounts(raw)).toEqual({
      activeId: null,
      accounts: [
        { id: 'a', label: 'A', createdAt: NOW },
        { id: 'c', label: 'C', createdAt: NOW },
      ],
    });
    expect(parseProviderAccounts({ activeId: 'c', accounts: [{ id: 'c', label: 'C', createdAt: NOW }] })?.activeId).toBe('c');

    const bad = [
      null,
      {},
      { activeId: null },
      { accounts: [] },
      { activeId: 1, accounts: [] },
      { activeId: null, accounts: 'nope' },
      { activeId: null, accounts: [], extra: true },
    ];
    for (const value of bad) {
      expect(parseProviderAccounts(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('normalizes a whole stored file and rejects structurally broken ones', () => {
    expect(normalizeAccountsSettings(validSettings())).toEqual(validSettings());

    const withDropped = {
      ...validSettings(),
      providers: {
        claude: {
          activeId: 'gone',
          accounts: [{ id: 'work', label: '工作', createdAt: NOW }, { id: 'WORK', label: 'x', createdAt: NOW }],
        },
        codex: { activeId: null, accounts: [] },
      },
    };
    expect(normalizeAccountsSettings(withDropped)?.providers.claude.activeId).toBeNull();

    const bad: unknown[] = [
      null,
      [],
      'json',
      {},
      { ...validSettings(), version: 2 },
      { ...validSettings(), version: ACCOUNTS_VERSION + 1 },
      { ...validSettings(), root: 'accounts' },
      { ...validSettings(), root: 'D:\\' },
      { ...validSettings(), autoSwitch: 'false' },
      { ...validSettings(), autoSwitch: 0 },
      { ...validSettings(), extra: 1 },
      { ...validSettings(), providers: { claude: validSettings().providers.claude } },
      { ...validSettings(), providers: { ...validSettings().providers, gemini: { activeId: null, accounts: [] } } },
      { ...validSettings(), providers: { ...validSettings().providers, codex: { activeId: null } } },
    ];
    for (const value of bad) {
      expect(normalizeAccountsSettings(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('defaults to empty lists with 系统默认 selected (activeId null) and auto-switch off', () => {
    const defaults = defaultAccountsSettings();
    expect(defaults).toEqual({
      version: 1,
      root: 'D:\\Tellurion\\accounts',
      autoSwitch: false,
      providers: {
        claude: { activeId: null, accounts: [] },
        codex: { activeId: null, accounts: [] },
      },
    });
    // Fresh objects on every call (no shared arrays between reads).
    const a = defaultAccountsSettings('d:/Other/Accounts/');
    const b = defaultAccountsSettings();
    expect(a.root).toBe('D:\\Other\\Accounts');
    a.providers.claude.accounts.push({ id: 'work', label: '工作', createdAt: NOW });
    expect(b.providers.claude.accounts).toEqual([]);
    // An invalid default root falls back to the documented D-drive root.
    expect(defaultAccountsSettings('relative').root).toBe('D:\\Tellurion\\accounts');
  });

  it('picks the default accounts root from whether this computer has a D drive', () => {
    // With a D drive nothing changes: still D:\Tellurion\accounts.
    expect(
      resolveDefaultAccountsRoot({
        hasDDrive: true,
        userDataAccountsRoot: 'C:\\Users\\you\\AppData\\Roaming\\Tellurion\\accounts',
      })
    ).toBe(DEFAULT_ACCOUNTS_ROOT);
    // Without a D drive: <userData>\accounts (normalized like any other root).
    expect(
      resolveDefaultAccountsRoot({
        hasDDrive: false,
        userDataAccountsRoot: 'c:/Users/you/AppData/Roaming/Tellurion/accounts/',
      })
    ).toBe('C:\\Users\\you\\AppData\\Roaming\\Tellurion\\accounts');
    // An invalid userData candidate falls back to the documented root.
    expect(resolveDefaultAccountsRoot({ hasDDrive: false, userDataAccountsRoot: 'relative' })).toBe(DEFAULT_ACCOUNTS_ROOT);
  });
});
