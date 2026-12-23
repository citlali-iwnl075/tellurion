import { describe, expect, it } from 'vitest';
import {
  clickReview,
  describeControls,
  fromScreen,
  isBlockedProgram,
  isSafeKeys,
  parseKeys,
  planOpen,
  toScreen,
  DESKTOP_ONLY_WHEN_ASKED,
  DESKTOP_SERVER_INSTRUCTIONS,
  desktopToolDescription,
} from '../../src/shared/control/desktopControlRules';

describe('desktop control rules', () => {
  it('parses key chords into virtual-key codes', () => {
    expect(parseKeys('ctrl+shift+t')).toEqual([0x11, 0x10, 0x54]);
    expect(parseKeys('Enter')).toEqual([0x0d]);
    expect(parseKeys('alt+left')).toEqual([0x12, 0x25]);
    expect(parseKeys('f12')).toEqual([0x7b]);
    expect(parseKeys('ctrl+1')).toEqual([0x11, 0x31]);
    expect(parseKeys('ctrl+plus')).toEqual([0x11, 0xbb]);
    expect(parseKeys('bogus')).toBeUndefined();
    expect(parseKeys('')).toBeUndefined();
    expect(parseKeys('a+b+c+d+e')).toBeUndefined();
  });

  it('lets navigation keys through and reviews everything else', () => {
    for (const keys of [
      'tab',
      'Shift+Tab',
      'esc',
      'pagedown',
      'ctrl+l',
      'ctrl+t',
      'ctrl+tab',
      'alt+left',
      'f5',
      'ctrl+3',
    ])
      expect(isSafeKeys(keys), keys).toBe(true);
    for (const keys of ['enter', 'ctrl+a', 'delete', 'alt+f4', 'ctrl+w', 'ctrl+s', 'win+r', 'ctrl+shift+t'])
      expect(isSafeKeys(keys), keys).toBe(false);
  });

  it('reviews clicks on unnamed or consequential targets only', () => {
    expect(clickReview({ role: 'tab', name: 'Settings' }, 'left', 1)).toBeUndefined();
    expect(clickReview({ role: 'link', name: 'Next page' }, 'left', 1)).toBeUndefined();
    expect(clickReview({ role: 'button', name: '下一页' }, 'right', 1)).toBeUndefined();
    expect(clickReview({ role: 'listitem', name: 'report.pdf' }, 'left', 2)).toBeUndefined();
    expect(clickReview(undefined, 'left', 1)).toBe('unnamed target');
    expect(clickReview({ role: 'button', name: '' }, 'left', 1)).toBe('unnamed target');
    for (const name of [
      'Delete',
      'Send now',
      'Buy',
      'Sign in',
      'OK',
      '删除',
      '发送',
      '立即付款',
      '确定',
      '同意并继续',
      '保存',
    ])
      expect(clickReview({ role: 'button', name }, 'left', 1), name).toBe('consequential control');
    expect(clickReview({ role: 'button', name: 'Open' }, 'left', 2)).toBe('double click');
    expect(clickReview({ role: 'button', name: 'Open' }, 'middle', 1)).toBe('middle click');
  });

  it('never touches this app or the UAC prompt', () => {
    expect(isBlockedProgram('Tellurion.exe')).toBe(true);
    expect(isBlockedProgram('housemates.exe')).toBe(true);
    expect(isBlockedProgram('AionUi Plus.exe')).toBe(true);
    expect(isBlockedProgram('consent.exe')).toBe(true);
    expect(isBlockedProgram('chrome.exe')).toBe(false);
    expect(isBlockedProgram(undefined)).toBe(false);
  });

  it('maps screenshot pixels to screen pixels and back', () => {
    const shot = { left: -1920, top: 0, width: 2560, height: 1600, outWidth: 1400, outHeight: 875 };
    expect(toScreen(shot, 0, 0)).toEqual({ x: -1920, y: 0 });
    expect(toScreen(shot, 700, 437.5)).toEqual({ x: -640, y: 800 });
    expect(toScreen(shot, 1401, 10)).toBeUndefined();
    expect(toScreen(shot, -1, 10)).toBeUndefined();
    expect(fromScreen(shot, -640, 800)).toEqual({ x: 700, y: 438 });
    expect(fromScreen(shot, 700, 800)).toBeUndefined();
  });

  it('refuses screen and screenshot points outside the picture', () => {
    const shot = { left: 100, top: 50, width: 1600, height: 900, outWidth: 800, outHeight: 450 };
    expect(toScreen(shot, 0, 0)).toEqual({ x: 100, y: 50 });
    expect(toScreen(shot, 800, 450)).toBeUndefined();
    expect(toScreen(shot, 799, 449)).toEqual({ x: 1698, y: 948 });
    expect(toScreen({ ...shot, width: 0 }, 0, 0)).toBeUndefined();
    expect(toScreen(shot, -0.1, 0)).toBeUndefined();
    expect(toScreen(shot, 799.99, 449.99)).toEqual({ x: 1699, y: 949 });
    expect(toScreen(shot, 801, 10)).toBeUndefined();
    expect(toScreen(shot, 10, 451)).toBeUndefined();
    expect(toScreen(shot, Number.NaN, 0)).toBeUndefined();
    expect(fromScreen(shot, 100, 50)).toEqual({ x: 0, y: 0 });
    expect(fromScreen(shot, 1700, 950)).toBeUndefined();
    expect(fromScreen(shot, 1699, 949)).toEqual({ x: 799, y: 449 });
    expect(fromScreen(shot, 99, 50)).toBeUndefined();
    expect(fromScreen(shot, 100, 49)).toBeUndefined();
    expect(fromScreen({ ...shot, left: -1600 }, -1601, 50)).toBeUndefined();
    expect(fromScreen(shot, 0, 50)).toBeUndefined();
    expect(fromScreen(shot, 100, 0)).toBeUndefined();
    expect(fromScreen(shot, 1801, 950)).toBeUndefined();
    expect(fromScreen(shot, 1700, 1000)).toBeUndefined();
  });

  it('lists controls as numbered lines with screenshot centers', () => {
    const shot = { left: 0, top: 0, width: 2000, height: 1000, outWidth: 1000, outHeight: 500 };
    const text = describeControls(
      [
        { role: 'button', name: 'Search', x: 100, y: 100, w: 40, h: 20 },
        { role: 'textbox', name: '', x: 3000, y: 0, w: 10, h: 10, password: true },
      ],
      shot
    );
    expect(text).toBe('1. button "Search" @60,55\n2. textbox (no name) [password]');
  });

  it('opens addresses, standard folders and program names; reviews full paths', () => {
    expect(planOpen('https://example.com/a?b=1')).toEqual({
      target: 'https://example.com/a?b=1',
      label: 'https://example.com/a?b=1',
      review: undefined,
    });
    expect(planOpen('http://example.com')?.review).toBe('plain http address');
    expect(planOpen('mailto:help@example.org')?.target).toBe('mailto:help@example.org');
    expect(planOpen('https://user:pass@example.org')).toBeUndefined();
    expect(planOpen('http://user@example.org')).toBeUndefined();
    expect(planOpen('Downloads')).toEqual({ target: 'explorer.exe', args: 'shell:Downloads', label: 'Downloads' });
    expect(planOpen('下载')?.args).toBe('shell:Downloads');
    expect(planOpen('chrome')).toEqual({ target: 'chrome', label: 'chrome', review: undefined });
    expect(planOpen('notepad.exe')?.review).toBeUndefined();
    expect(planOpen('logoff')?.review).toBe('program name');
    expect(planOpen('shutdown')?.review).toBe('program name');
    expect(planOpen('C:\\Windows\\notepad.exe')?.review).toBe('full path');
    for (const bad of [
      '',
      'run.bat',
      'x.ps1',
      'file:///C:/x',
      'javascript:alert(1)',
      'cmd /c del',
      'a"b',
      '..\\evil.exe',
      'C:\\a|b',
    ])
      expect(planOpen(bad), bad).toBeUndefined();
  });
});

describe('desktop control only-when-asked rule (S166 #101)', () => {
  it('asks for an explicit request on the computer and no longer counts the command bar as one', () => {
    expect(DESKTOP_ONLY_WHEN_ASKED).toContain('explicitly asked');
    expect(DESKTOP_ONLY_WHEN_ASKED).toContain('帮我用电脑');
    expect(DESKTOP_ONLY_WHEN_ASKED).not.toMatch(/command bar/i);
    expect(DESKTOP_ONLY_WHEN_ASKED).toContain('phone');
  });

  it('appends the rule to desktop_look and desktop_open descriptions only', () => {
    expect(desktopToolDescription('desktop_look', 'Inspect.')).toBe(`Inspect. ${DESKTOP_ONLY_WHEN_ASKED}`);
    expect(desktopToolDescription('desktop_open', 'Open.')).toBe(`Open. ${DESKTOP_ONLY_WHEN_ASKED}`);
    for (const name of ['desktop_windows', 'desktop_focus', 'desktop_click', 'desktop_type', 'desktop_keys', 'desktop_scroll']) {
      expect(desktopToolDescription(name, 'x'), name).toBe('x');
    }
  });

  it('gives MCP clients a server note that starts with what the computer is', () => {
    expect(DESKTOP_SERVER_INSTRUCTIONS).toBe(`Operates this Windows computer. ${DESKTOP_ONLY_WHEN_ASKED}`);
  });
});
