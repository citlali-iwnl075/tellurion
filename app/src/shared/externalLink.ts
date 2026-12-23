/** Only absolute web links and mail composer links may reach the OS handler. */
export function parseExternalLink(value: unknown): URL | undefined {
  if (typeof value !== 'string' || /[\s\p{Cc}\\"]|%0[ad]|%00/iu.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'mailto:') {
      // A recipient is a mailbox, never a URL authority. Reject hidden header breaks.
      const recipients = decodeURIComponent(url.pathname).split(',');
      if (url.hash || recipients.some((s) => !/^[^@:/\\?#\s\p{Cc}]+@[^@:/\\?#\s\p{Cc}]+$/u.test(s))) return undefined;
      return url;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    // Inspect the original authority too: URL normalizes away empty userinfo and extra slashes.
    const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
    if (!authority || authority.includes('@') || !url.hostname || url.username || url.password) return undefined;
    return url;
  } catch {
    return undefined;
  }
}
