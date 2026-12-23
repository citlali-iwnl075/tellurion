import { readFileSync } from 'node:fs';
import type { BrowserWindow } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseExternalLink } from '../src/shared/externalLink';
import { openWindowLink } from '../src/main/externalLink';

const os = vi.hoisted(() => ({ openExternal: vi.fn(), showMessageBox: vi.fn() }));
vi.mock('electron', () => ({ app: { getLocale: () => 'zh-CN' }, shell: os, dialog: os }));
const win = { isDestroyed: () => false } as BrowserWindow;

describe('external links', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each([
    undefined, '', 'file:///C:/private', 'javascript:alert(1)', 'data:text/plain,test', 'tel:1',
    '//example.org', 'https:example.org', 'https:///example.org', 'https://', 'https://example.org:90000',
    'https://name@example.org', 'http://name:password@example.org/', 'https://:password@example.org',
    'https://@example.org', 'https://name%40example.org:secret@example.org', 'https://a\\@b', 'https://a\nb',
    'mailto:', 'mailto://user:password@example.org', 'mailto:a%3Ab@example.org', 'mailto:a@@b',
    'mailto:a@example.org?subject=x%0D%0ABcc:other@example.org',
  ])('rejects %s before an OS handler or prompt', async (value) => {
    expect(parseExternalLink(value)).toBeUndefined();
    await openWindowLink(win, value as string);
    expect(os.showMessageBox).not.toHaveBeenCalled();
    expect(os.openExternal).not.toHaveBeenCalled();
  });

  it('uses canonical URLs, preserves query data and routes mailto', async () => {
    await openWindowLink(win, 'HTTPS://EXAMPLE.ORG/a?email=a@b');
    await openWindowLink(win, 'mailto:help+docs@example.org?subject=Hello%20there');
    expect(os.openExternal.mock.calls).toEqual([['https://example.org/a?email=a@b'], ['mailto:help+docs@example.org?subject=Hello%20there']]);
    expect(os.showMessageBox).not.toHaveBeenCalled();
  });

  it('defaults to cancel for HTTP and only opens after explicit consent', async () => {
    os.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 });
    const raw = 'http://example.org:8888/a?private=yes';
    await openWindowLink(win, raw);
    expect(os.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({
      message: expect.stringContaining('HTTP'), detail: 'http://example.org:8888', defaultId: 0, cancelId: 0,
    }));
    expect(os.openExternal).not.toHaveBeenCalled();
    await openWindowLink(win, raw);
    expect(os.openExternal).toHaveBeenCalledExactlyOnceWith(raw);
  });

  it('handles open and dialog errors without echoing private data', async () => {
    os.openExternal.mockRejectedValue(new Error('private error'));
    os.showMessageBox.mockRejectedValue(new Error('closed'));
    await expect(openWindowLink(win, 'https://example.org/?private=yes')).resolves.toBeUndefined();
    expect(os.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({ type: 'error' }));
    expect(JSON.stringify(os.showMessageBox.mock.calls)).not.toContain('private');
  });
});

it('blocks remote images, frames, objects and form submissions, keeping local image and video sources', () => {
  const html = readFileSync('src/renderer/index.html', 'utf8');
  const content = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1];
  const directives = content?.split(';').map((rule) => rule.trim());
  expect(directives).toEqual(expect.arrayContaining([
    "default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-src 'none'", "form-action 'none'",
    "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'",
  ]));
});
