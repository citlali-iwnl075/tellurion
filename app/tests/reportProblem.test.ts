import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDiagnostics,
  buildReportText,
  collectReportEnv,
  copyToClipboard,
  getReportDetail,
  setReportDetail,
  type ReportEnv,
} from '@/lib/reportProblem';

const baseEnv: ReportEnv = {
  version: '0.1.0',
  appLocale: 'zh-CN',
  platform: 'win32',
  isDesktop: true,
  theme: 'dark',
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Tellurion/0.1.0 Chrome/131.0.6778.86 Electron/33.2.1 Safari/537.36',
};

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true });
}

describe('reportProblem helpers', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '0.1.0');
    document.documentElement.dataset.theme = 'dark';
  });
  afterEach(() => {
    delete window.tellurion;
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  describe('collectReportEnv', () => {
    it('reads version, host platform, theme, locale and user agent', () => {
      window.tellurion = { platform: 'win32', isDesktop: true } as unknown as NonNullable<Window['tellurion']>;
      const env = collectReportEnv('zh-CN');
      expect(env.version).toBe('0.1.0');
      expect(env.appLocale).toBe('zh-CN');
      expect(env.platform).toBe('win32');
      expect(env.isDesktop).toBe(true);
      expect(env.theme).toBe('dark');
      expect(env.userAgent).toBe(navigator.userAgent);
    });

    it('does not throw when the host bridge, theme and version are missing', () => {
      vi.stubGlobal('__APP_VERSION__', undefined);
      delete document.documentElement.dataset.theme;
      const env = collectReportEnv();
      expect(env.version).toBe('');
      expect(env.appLocale).toBe('');
      expect(env.isDesktop).toBe(false);
      expect(env.theme).toBe('');
      expect(typeof env.platform).toBe('string');
      expect(env.platform).not.toContain('.'); // normalised to darwin / win32 / linux (or empty)
    });
  });

  describe('buildDiagnostics', () => {
    it('writes fixed key/value lines and pulls Chrome and Electron versions from the user agent', () => {
      const text = buildDiagnostics(baseEnv);
      expect(text.split('\n')).toEqual([
        'App: Tellurion 0.1.0',
        'Platform: win32 (desktop)',
        'App language: zh-CN',
        'Theme: dark',
        'Chrome: 131.0.6778.86',
        'Electron: 33.2.1',
        'User agent: ' + baseEnv.userAgent,
      ]);
    });

    it('keeps only the lines that have data', () => {
      const empty: ReportEnv = { version: '', appLocale: '', platform: '', isDesktop: false, theme: '', userAgent: '' };
      expect(buildDiagnostics(empty)).toBe('App: Tellurion (unknown)');
    });

    it('labels the browser build and omits version lines the user agent does not carry', () => {
      const text = buildDiagnostics({
        version: '1.0.0',
        appLocale: 'en',
        platform: 'linux',
        isDesktop: false,
        theme: '',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
      });
      expect(text.split('\n')).toEqual([
        'App: Tellurion 1.0.0',
        'Platform: linux (browser)',
        'App language: en',
        'User agent: Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
      ]);
    });

    it('only ever emits the fixed keys and never carries keys, user paths or chat text', () => {
      const allowed = /^(App: |Platform: |App language: |Theme: |Detail: |Chrome: |Electron: |User agent: )/;
      const text = buildDiagnostics(baseEnv);
      const lines = text.split('\n');
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).toMatch(allowed);
      // The only free-form field is the user agent; everything else is a version, a
      // platform name, a language tag or a theme name.
      expect(text).not.toMatch(/C:\\Users|\/Users\/|\/home\/|file:\/\//i);
      expect(text).not.toMatch(/api[_-]?key|token|bearer|secret|password/i);
      const withoutUa = lines.filter((l) => !l.startsWith('User agent: ')).join('\n');
      expect(withoutUa).not.toContain(baseEnv.userAgent);
    });

    it('adds a recorded technical detail (error code) to diagnostics, and drops it when cleared', () => {
      setReportDetail('Import failed: SOURCE_LOCKED');
      expect(getReportDetail()).toBe('Import failed: SOURCE_LOCKED');
      expect(buildDiagnostics(baseEnv).split('\n')).toContain('Detail: Import failed: SOURCE_LOCKED');
      expect(buildReportText('说明', baseEnv)).toContain('Detail: Import failed: SOURCE_LOCKED');
      setReportDetail('   ');
      expect(getReportDetail()).toBeNull();
      expect(buildDiagnostics(baseEnv)).not.toContain('Detail:');
      expect(buildDiagnostics(baseEnv, 'Explicit: X').split('\n')).toContain('Detail: Explicit: X');
    });
  });

  describe('buildReportText', () => {
    it('puts the trimmed description above the diagnostics block', () => {
      const text = buildReportText('  点了设置就黑屏  \n', baseEnv);
      expect(text.startsWith('点了设置就黑屏\n\n--- environment ---\nApp: Tellurion 0.1.0')).toBe(true);
      expect(text).toContain('Platform: win32 (desktop)');
    });

    it('shows the diagnostics block alone while the description is empty', () => {
      const text = buildReportText('   ', baseEnv);
      expect(text.startsWith('--- environment ---\nApp: Tellurion 0.1.0')).toBe(true);
    });
  });

  describe('copyToClipboard', () => {
    it('uses navigator.clipboard.writeText when available', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      setClipboard({ writeText });
      await copyToClipboard('hello');
      expect(writeText).toHaveBeenCalledWith('hello');
    });

    it('falls back to execCommand and cleans up the temporary textarea', async () => {
      setClipboard(undefined);
      const execCommand = vi.fn().mockReturnValue(true);
      (document as unknown as { execCommand: typeof execCommand }).execCommand = execCommand;
      try {
        await copyToClipboard('fallback text');
        expect(execCommand).toHaveBeenCalledWith('copy');
        expect(document.querySelectorAll('textarea')).toHaveLength(0);
      } finally {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    });

    it('rejects when the fallback copy is refused', async () => {
      setClipboard(undefined);
      const execCommand = vi.fn().mockReturnValue(false);
      (document as unknown as { execCommand: typeof execCommand }).execCommand = execCommand;
      try {
        await expect(copyToClipboard('nope')).rejects.toThrow();
        expect(document.querySelectorAll('textarea')).toHaveLength(0);
      } finally {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    });

    it('falls back to execCommand when the clipboard API rejects', async () => {
      setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
      const execCommand = vi.fn().mockReturnValue(true);
      (document as unknown as { execCommand: typeof execCommand }).execCommand = execCommand;
      try {
        await copyToClipboard('still copied');
        expect(execCommand).toHaveBeenCalledWith('copy');
        expect(document.querySelectorAll('textarea')).toHaveLength(0);
      } finally {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    });

    it('rethrows the clipboard error when no fallback copy is possible', async () => {
      setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
      await expect(copyToClipboard('denied')).rejects.toThrow('denied');
    });
  });
});
