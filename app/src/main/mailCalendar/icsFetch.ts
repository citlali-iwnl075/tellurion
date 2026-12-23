/**
 * Fetching a private .ics subscription URL.
 *
 * Safety rules:
 * - https only; no plain http.
 * - Redirects are handled manually; only same-host https redirects are followed
 *   (at most 3 hops), anything else is refused before the second request.
 * - Before every request the host is resolved through DNS (injectable) and every
 *   resolved address is checked: loopback, private, link-local, CGNAT, multicast,
 *   documentation and other non-global ranges are refused.
 * - Response body is capped at 5 MB (Content-Length and streaming bytes).
 * - The URL itself is as sensitive as a password: it never appears in any error
 *   result or log line.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import { Readable } from 'node:stream';
import { isIP } from 'node:net';
import { decodeIcsBytes } from './ics';

export const MAX_ICS_BYTES = 5 * 1024 * 1024;
export const MAX_ICS_REDIRECTS = 3;
export const ICS_FETCH_TIMEOUT_MS = 20_000;

export type IcsFetchErrorCode =
  | 'INVALID_URL'
  | 'BLOCKED_ADDRESS'
  | 'DNS_FAILED'
  | 'REDIRECT_BLOCKED'
  | 'NETWORK'
  | 'TOO_LARGE'
  | 'STATUS'
  | 'TIMEOUT'
  | 'CANCELLED';

export type IcsFetchResult = { ok: true; data: { text: string } } | { ok: false; code: IcsFetchErrorCode };

export interface DnsLookupResult {
  address: string;
  family?: number;
}

export interface IcsFetcherOptions {
  fetch?: typeof fetch;
  lookup?: (hostname: string) => Promise<DnsLookupResult[] | DnsLookupResult>;
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
}

export interface IcsFetchOptions {
  signal?: AbortSignal;
}

export interface IcsFetcher {
  fetchIcs(url: string, options?: IcsFetchOptions): Promise<IcsFetchResult>;
}

// ---------------------------------------------------------------------------
// address classification

function isBlockedV4(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // "this" network
  if (a === 10) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // documentation
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true; // private
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // documentation
  if (a === 203 && b === 0 && c === 113) return true; // documentation
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function parseV6(address: string): number[] | null {
  let addr = address.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  if (addr.length === 0) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const groups: number[] = [];
    const tokens = part.split(':');
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.length === 0) return null;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const p = token.split('.');
        if (p.length !== 4) return null;
        const o = p.map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : Number.NaN));
        if (o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        groups.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };
  const doubleColon = addr.indexOf('::');
  if (doubleColon >= 0) {
    if (addr.indexOf('::', doubleColon + 2) >= 0) return null;
    const left = parseGroups(addr.slice(0, doubleColon));
    const right = parseGroups(addr.slice(doubleColon + 2));
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  const groups = parseGroups(addr);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

function isBlockedV6(address: string): boolean {
  const groups = parseV6(address);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5] = groups;
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-translated (::ffff:0:a.b.c.d): judge the embedded v4.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedV4(v4);
  }
  // Unspecified, loopback, IPv4-compatible, discard-only and other reserved blocks below 2000::/3.
  if ((g0 & 0xe000) !== 0x2000) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x2001 && g1 < 0x0200) return true;
  if (g0 === 0x2002 || g0 === 0x3fff) return true;
  return false;
}

/** True when the address is loopback/private/link-local/reserved (never fetch it). */
export function isBlockedAddress(address: string): boolean {
  if (typeof address !== 'string') return true;
  let addr = address.trim().toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  const family = isIP(addr);
  if (family === 4) return isBlockedV4(addr);
  if (family === 6) return isBlockedV6(addr);
  return true;
}

// ---------------------------------------------------------------------------
// fetcher

function hostOf(url: URL): string {
  let host = url.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host;
}

function parseHttpsUrl(input: string): URL | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  if (url.username || url.password) return null;
  return url;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

// Connect only to an approved literal IP. SNI, TLS verification and Host
// still identify the subscription origin. No shared sockets or second lookup.
function pinnedGet(url: URL, address: string, signal: AbortSignal): Promise<Response> {
  const host = hostOf(url);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: address, port: Number(url.port || 443), path: url.pathname + url.search,
      servername: isIP(host) ? '' : host, rejectUnauthorized: true, agent: false, signal,
      method: 'GET', headers: { host: url.host, accept: 'text/calendar, text/plain', 'accept-encoding': 'identity' },
    }, res => {
      const status = res.statusCode ?? 0;
      try {
        if (status < 200 || status >= 300 || status === 204 || status === 205) {
          res.destroy();
          resolve(new Response(null, { status, headers: { location: res.headers.location ?? '' } }));
          return;
        }
        if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') throw Error('NETWORK');
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
          status, headers: { 'content-length': res.headers['content-length'] ?? '' },
        }));
      } catch { res.destroy(); reject(Error('NETWORK')); }
    });
    req.on('error', reject);
    req.end();
  });
}

export function createIcsFetcher(options: IcsFetcherOptions = {}): IcsFetcher {
  const fetchImpl = options.fetch; // mock transport only
  const lookup =
    options.lookup ??
    ((hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }) as Promise<DnsLookupResult[]>);
  const maxBytes = options.maxBytes ?? MAX_ICS_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_ICS_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? ICS_FETCH_TIMEOUT_MS;

  async function checkHost(host: string): Promise<IcsFetchErrorCode | { address: string }> {
    if (!host) return 'INVALID_URL';
    if (host === 'localhost' || host.endsWith('.localhost')) return 'BLOCKED_ADDRESS';
    let addresses: string[];
    if (isIP(host) !== 0) {
      addresses = [host];
    } else {
      try {
        const resolved = await lookup(host);
        const list = Array.isArray(resolved) ? resolved : [resolved];
        addresses = list.map((entry) => (typeof entry === 'string' ? entry : entry?.address ?? ''));
      } catch {
        return 'DNS_FAILED';
      }
      if (addresses.length === 0 || addresses.some((a) => typeof a !== 'string' || a.length === 0)) {
        return 'DNS_FAILED';
      }
    }
    for (const address of addresses) {
      if (!isIP(address) || address.includes('%') || isBlockedAddress(address)) return 'BLOCKED_ADDRESS';
    }
    return { address: addresses[0] };
  }

  async function readLimitedText(res: Response, signal: AbortSignal): Promise<{ ok: true; text: string } | { ok: false; code: IcsFetchErrorCode }> {

    const lengthHeader = res.headers?.get?.('content-length');
    if (lengthHeader) {
      const declared = Number(lengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        try {
          await res.body?.cancel?.();
        } catch {
          /* ignore */
        }
        return { ok: false, code: 'TOO_LARGE' };
      }
    }
    const body = res.body;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      const merged = new Uint8Array(maxBytes);
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              /* ignore */
            }
            return { ok: false, code: 'TOO_LARGE' };
          }
          merged.set(value, total - value.byteLength);
        }
      } catch {
        return { ok: false, code: 'NETWORK' };
      } finally {
        signal.removeEventListener('abort', cancel);
      }
      return { ok: true, text: decodeIcsBytes(merged.subarray(0, total)) };
    }
    let text: string;
    try {
      if (typeof res.arrayBuffer === 'function') {
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (bytes.byteLength > maxBytes) return { ok: false, code: 'TOO_LARGE' };
        return { ok: true, text: decodeIcsBytes(bytes) };
      }
      text = await res.text();
    } catch {
      return { ok: false, code: 'NETWORK' };
    }
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > maxBytes) return { ok: false, code: 'TOO_LARGE' };
    return { ok: true, text: decodeIcsBytes(bytes) };
  }

  return {
    async fetchIcs(input, { signal } = {}) {
      if (signal?.aborted) return { ok: false, code: 'CANCELLED' };
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const deadline = new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(Error('ABORTED')), { once: true });
        });
        return await Promise.race([download(input, controller.signal), deadline]);
      } catch {
        return { ok: false, code: signal?.aborted ? 'CANCELLED' : controller.signal.aborted ? 'TIMEOUT' : 'NETWORK' };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
    },
  };

  async function download(input: string, signal: AbortSignal): Promise<IcsFetchResult> {
    let current = parseHttpsUrl(input);
    if (!current) return { ok: false, code: 'INVALID_URL' };
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const checked = await checkHost(hostOf(current));
      signal.throwIfAborted();
      if (typeof checked === 'string') return { ok: false, code: checked };
      const res = fetchImpl ? await fetchImpl(current.href, {
        method: 'GET', redirect: 'manual', headers: { accept: 'text/calendar, text/plain' }, signal,
      }) : await pinnedGet(current, checked.address, signal);
      if (signal.aborted || res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => {});
        signal.throwIfAborted();
        if (!isRedirectStatus(res.status)) return { ok: false, code: 'STATUS' };
        const location = res.headers.get('location');
        if (location && hop < maxRedirects) {
          try {
            const next = parseHttpsUrl(new URL(location, current).href);
            if (next && next.origin === current.origin) {
              current = next;
              continue;
            }
          } catch { /* never include a private URL in an error */ }
        }
        return { ok: false, code: 'REDIRECT_BLOCKED' };
      }
      const result = await readLimitedText(res, signal);
      return result.ok ? { ok: true, data: { text: result.text } } : result;
    }
    return { ok: false, code: 'REDIRECT_BLOCKED' };
  }
}
