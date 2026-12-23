// @vitest-environment node
import https from 'node:https';
import { describe, expect, it, vi } from 'vitest';
import {
  createIcsFetcher,
  ICS_FETCH_TIMEOUT_MS,
  isBlockedAddress,
  MAX_ICS_BYTES,
  MAX_ICS_REDIRECTS,
  type DnsLookupResult,
  type IcsFetchResult,
  type IcsFetcherOptions,
} from '../../src/main/mailCalendar/icsFetch';

const PUBLIC_HOST = 'cal.example.com';
const PUBLIC_IP = '93.184.216.34';
const SECRET_URL = `https://${PUBLIC_HOST}/private/secret-token-abc123/calendar.ics`;

interface FetchCall {
  url: string;
  init: RequestInit;
}

function makeFetcher(options: {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  lookup?: (hostname: string) => Promise<DnsLookupResult[] | DnsLookupResult>;
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  lookups?: string[];
  calls?: FetchCall[];
}): ReturnType<typeof createIcsFetcher> {
  const fetcherOptions: IcsFetcherOptions = {
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      options.calls?.push({ url: String(url), init: init ?? {} });
      if (!options.fetch) throw new Error(`unexpected fetch ${String(url)}`);
      return options.fetch(String(url), init ?? {});
    }) as typeof fetch,
    lookup: async (hostname) => {
      options.lookups?.push(hostname);
      if (options.lookup) return options.lookup(hostname);
      return [{ address: PUBLIC_IP, family: 4 }];
    },
  };
  if (options.maxBytes !== undefined) fetcherOptions.maxBytes = options.maxBytes;
  if (options.maxRedirects !== undefined) fetcherOptions.maxRedirects = options.maxRedirects;
  if (options.timeoutMs !== undefined) fetcherOptions.timeoutMs = options.timeoutMs;
  return createIcsFetcher(fetcherOptions);
}

function okResponse(body: string | Uint8Array, status = 200): Response {
  return new Response(body as BodyInit, { status });
}

function redirectResponse(location: string | null, status = 302): Response {
  const headers = new Headers();
  if (location !== null) headers.set('location', location);
  return new Response(null, { status, headers });
}

/** A Response-like object that hangs until the request signal is aborted. */
function hangingFetch(onCall?: (init: RequestInit) => void): (url: string, init: RequestInit) => Promise<Response> {
  return (_url, init) => {
    onCall?.(init);
    return new Promise<Response>((_resolve, reject) => {
      const signal = init.signal;
      const abort = () => reject(new Error('The operation was aborted'));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
    });
  };
}

describe('isBlockedAddress', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:192.168.0.1',
    '::ffff:169.254.169.254',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '2001:db8::1',
    '2001::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
    'not-an-ip',
    '',
    '999.1.1.1',
    '1.2.3',
  ];

  const allowed = [
    '1.1.1.1',
    '8.8.8.8',
    '8.8.4.4',
    '11.0.0.1',
    '93.184.216.34',
    '100.63.255.255',
    '100.128.0.0',
    '169.255.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.169.0.1',
    '198.20.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '2a00:1450:4001:81b::200e',
    '::ffff:8.8.8.8',
    '[2606:4700:4700::1111]',
    '2404:6800:4008:c07::200e',
  ];

  it.each(blocked)('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(allowed)('allows %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe('fetchIcs URL and host safety', () => {
  const fixedConstants = () => {
    expect(MAX_ICS_BYTES).toBe(5 * 1024 * 1024);
    expect(MAX_ICS_REDIRECTS).toBe(3);
    expect(ICS_FETCH_TIMEOUT_MS).toBe(20_000);
  };

  it('exposes the documented caps', () => {
    fixedConstants();
  });

  it('only accepts https URLs without embedded credentials', async () => {
    const calls: FetchCall[] = [];
    const fetcher = makeFetcher({ calls });
    const badUrls = [
      'http://cal.example.com/x.ics',
      'ftp://cal.example.com/x.ics',
      'file:///etc/passwd',
      'https://user:pass@cal.example.com/x.ics',
      'https://user@cal.example.com/x.ics',
      'not a url',
      '',
      `https://cal.example.com/${'a'.repeat(4100)}.ics`,
    ];
    for (const url of badUrls) {
      const res = await fetcher.fetchIcs(url);
      expect(res).toEqual({ ok: false, code: 'INVALID_URL' });
    }
    expect(calls).toHaveLength(0);
  });

  it('blocks localhost and literal private/loopback IPs before any DNS or fetch', async () => {
    const calls: FetchCall[] = [];
    const lookups: string[] = [];
    const fetcher = makeFetcher({ calls, lookups });
    const urls = [
      'https://localhost/x.ics',
      'https://sub.localhost/x.ics',
      'https://127.0.0.1/x.ics',
      'https://10.0.0.5/x.ics',
      'https://172.16.3.4/x.ics',
      'https://192.168.1.1/x.ics',
      'https://169.254.169.254/latest/meta-data/x.ics',
      'https://[::1]/x.ics',
      'https://[fe80::1]/x.ics',
      'https://[fc00::1]/x.ics',
      'https://[::ffff:127.0.0.1]/x.ics',
    ];
    for (const url of urls) {
      expect(await fetcher.fetchIcs(url)).toEqual({ ok: false, code: 'BLOCKED_ADDRESS' });
    }
    expect(calls).toHaveLength(0);
    expect(lookups).toHaveLength(0);
  });

  it('checks every resolved address and refuses if any is private', async () => {
    const calls: FetchCall[] = [];
    const privateAnswers: DnsLookupResult[][] = [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '10.1.2.3', family: 4 }],
      [{ address: '172.20.0.1', family: 4 }],
      [{ address: '192.168.0.10', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [{ address: '100.64.0.1', family: 4 }],
      [{ address: '::1', family: 6 }],
      [{ address: 'fe80::1', family: 6 }],
      [{ address: 'fc00::1', family: 6 }],
      [{ address: '::ffff:10.0.0.1', family: 6 }],
      [
        { address: PUBLIC_IP, family: 4 },
        { address: '10.0.0.8', family: 4 },
      ],
    ];
    for (const answer of privateAnswers) {
      const fetcher = makeFetcher({ calls, lookup: async () => answer });
      const res = await fetcher.fetchIcs(SECRET_URL);
      expect(res).toEqual({ ok: false, code: 'BLOCKED_ADDRESS' });
    }
    expect(calls).toHaveLength(0);
  });

  it('reports DNS failures without fetching', async () => {
    const calls: FetchCall[] = [];
    for (const lookup of [
      async (): Promise<DnsLookupResult[]> => {
        throw new Error(`getaddrinfo ENOTFOUND ${PUBLIC_HOST}`);
      },
      async (): Promise<DnsLookupResult[]> => [],
      async (): Promise<DnsLookupResult[]> => [{ address: '' }],
    ]) {
      const fetcher = makeFetcher({ calls, lookup });
      const res = await fetcher.fetchIcs(SECRET_URL);
      expect(res).toEqual({ ok: false, code: 'DNS_FAILED' });
      expect(JSON.stringify(res)).not.toContain(PUBLIC_HOST);
      expect(JSON.stringify(res)).not.toContain('secret-token');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('fetchIcs happy path and response limits', () => {
  it('fetches with GET, manual redirects and decodes UTF-8 (stripping BOM)', async () => {
    const calls: FetchCall[] = [];
    const lookups: string[] = [];
    const bytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode('BEGIN:VCALENDAR\r\nSUMMARY:行程\r\nEND:VCALENDAR\r\n'),
    ]);
    const fetcher = makeFetcher({
      calls,
      lookups,
      fetch: async () => okResponse(bytes),
    });
    const res = await fetcher.fetchIcs(SECRET_URL);
    expect(res).toEqual({
      ok: true,
      data: { text: 'BEGIN:VCALENDAR\r\nSUMMARY:行程\r\nEND:VCALENDAR\r\n' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(SECRET_URL);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.redirect).toBe('manual');
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.accept).toContain('text/calendar');
    expect(lookups).toEqual([PUBLIC_HOST]);
  });

  it('accepts a single lookup result object and lower-cases the host', async () => {
    const calls: FetchCall[] = [];
    const lookups: string[] = [];
    const fetcher = makeFetcher({
      calls,
      lookups,
      lookup: async () => ({ address: PUBLIC_IP, family: 4 }),
      fetch: async () => okResponse('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'),
    });
    const res = await fetcher.fetchIcs(`HTTPS://${PUBLIC_HOST.toUpperCase()}/cal.ics`);
    expect(res.ok).toBe(true);
    expect(lookups).toEqual([PUBLIC_HOST]);
    expect(calls).toHaveLength(1);
  });

  it('supports responses without a readable stream', async () => {
    const plain = {
      status: 200,
      headers: { get: () => null },
      body: null,
      text: async () => 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
    } as unknown as Response;
    const fetcher = makeFetcher({ fetch: async () => plain });
    const res = await fetcher.fetchIcs(SECRET_URL);
    expect(res).toEqual({ ok: true, data: { text: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' } });
  });

  it('returns STATUS for non-2xx responses and leaks nothing', async () => {
    for (const status of [400, 401, 403, 404, 429, 500, 503]) {
      const fetcher = makeFetcher({ fetch: async () => new Response('secret backend detail', { status }) });
      const res = await fetcher.fetchIcs(SECRET_URL);
      expect(res).toEqual({ ok: false, code: 'STATUS' });
      expect(JSON.stringify(res)).not.toContain(PUBLIC_HOST);
      expect(JSON.stringify(res)).not.toContain('secret');
      expect(JSON.stringify(res)).not.toContain('backend');
    }
  });

  it('rejects oversized Content-Length before reading the body', async () => {
    const fetcher = makeFetcher({
      maxBytes: 100,
      fetch: async () => {
        const res = new Response('x'.repeat(50));
        res.headers.set('content-length', '101');
        return res;
      },
    });
    expect(await fetcher.fetchIcs(SECRET_URL)).toEqual({ ok: false, code: 'TOO_LARGE' });
  });

  it('rejects an oversized streamed body and cancels the reader', async () => {
    let cancelled = false;
    const chunk = new Uint8Array(40).fill(0x41);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = makeFetcher({
      maxBytes: 100,
      fetch: async () => new Response(stream, { status: 200 }),
    });
    expect(await fetcher.fetchIcs(SECRET_URL)).toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(cancelled).toBe(true);
  });

  it('accepts a body exactly at the size limit', async () => {
    const body = 'A'.repeat(100);
    const fetcher = makeFetcher({ maxBytes: 100, fetch: async () => okResponse(body) });
    expect(await fetcher.fetchIcs(SECRET_URL)).toEqual({ ok: true, data: { text: body } });
  });

  it('maps fetch rejection and stream errors to NETWORK without details', async () => {
    const throwFetch = makeFetcher({
      fetch: async () => {
        throw new Error(`connect ECONNREFUSED ${PUBLIC_IP} for ${SECRET_URL}`);
      },
    });
    const res = await throwFetch.fetchIcs(SECRET_URL);
    expect(res).toEqual({ ok: false, code: 'NETWORK' });
    expect(JSON.stringify(res)).not.toContain('ECONNREFUSED');
    expect(JSON.stringify(res)).not.toContain(PUBLIC_HOST);

    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('stream exploded'));
      },
    });
    const streamFetch = makeFetcher({ fetch: async () => new Response(brokenStream, { status: 200 }) });
    expect(await streamFetch.fetchIcs(SECRET_URL)).toEqual({ ok: false, code: 'NETWORK' });
  });
});

describe('fetchIcs redirects', () => {
  it('follows a same-host https redirect and re-checks DNS on the new hop', async () => {
    const calls: FetchCall[] = [];
    const lookups: string[] = [];
    const fetcher = makeFetcher({
      calls,
      lookups,
      fetch: async (url) => {
        if (url === SECRET_URL) return redirectResponse('/moved/other.ics');
        return okResponse('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
      },
    });
    const res = await fetcher.fetchIcs(SECRET_URL);
    expect(res).toEqual({ ok: true, data: { text: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' } });
    expect(calls.map((c) => c.url)).toEqual([SECRET_URL, `https://${PUBLIC_HOST}/moved/other.ics`]);
    expect(lookups).toEqual([PUBLIC_HOST, PUBLIC_HOST]);
  });

  it('follows up to 3 redirects but refuses the 4th', async () => {
    const calls: FetchCall[] = [];
    const fetcher = makeFetcher({
      calls,
      fetch: async (url) => {
        if (url === SECRET_URL) return redirectResponse('/hop1');
        return okResponse('OK');
      },
    });
    expect(await fetcher.fetchIcs(SECRET_URL)).toEqual({ ok: true, data: { text: 'OK' } });

    const chainCalls: FetchCall[] = [];
    const chain = makeFetcher({
      calls: chainCalls,
      fetch: async (url) => {
        const n = Number(/hop(\d+)$/.exec(url)?.[1] ?? 0);
        return redirectResponse(`/hop${n + 1}`, 307);
      },
    });
    const res = await chain.fetchIcs(SECRET_URL);
    expect(res).toEqual({ ok: false, code: 'REDIRECT_BLOCKED' });
    // initial + 3 followed hops = 4 requests, the 4th redirect is refused
    expect(chainCalls).toHaveLength(1 + MAX_ICS_REDIRECTS);
  });

  it('refuses redirects to another host, to http, or with credentials', async () => {
    const targets = [
      'https://evil.example.net/cal.ics',
      'https://evil.example.net:8443/cal.ics',
      'http://cal.example.com/cal.ics',
      'https://user:pass@cal.example.com/cal.ics',
      'ftp://cal.example.com/cal.ics',
      'javascript:alert(1)',
    ];
    for (const location of targets) {
      const calls: FetchCall[] = [];
      const fetcher = makeFetcher({ calls, fetch: async () => redirectResponse(location) });
      const res = await fetcher.fetchIcs(SECRET_URL);
      expect(res).toEqual({ ok: false, code: 'REDIRECT_BLOCKED' });
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(res)).not.toContain('evil');
    }
  });

  it('refuses a redirect without a Location header', async () => {
    const calls: FetchCall[] = [];
    const fetcher = makeFetcher({ calls, fetch: async () => redirectResponse(null) });
    expect(await fetcher.fetchIcs(SECRET_URL)).toEqual({ ok: false, code: 'REDIRECT_BLOCKED' });
    expect(calls).toHaveLength(1);
  });

  it('blocks a same-host redirect chain that resolves to a private address on the next hop', async () => {
    const calls: FetchCall[] = [];
    let lookupCount = 0;
    const fetcher = makeFetcher({
      calls,
      lookup: async () => {
        lookupCount += 1;
        return lookupCount === 1 ? [{ address: PUBLIC_IP }] : [{ address: '10.0.0.1' }];
      },
      fetch: async () => redirectResponse('/next.ics'),
    });
    expect(await fetcher.fetchIcs(SECRET_URL)).toEqual({ ok: false, code: 'BLOCKED_ADDRESS' });
    expect(calls).toHaveLength(1);
    expect(lookupCount).toBe(2);
  });
});

describe('fetchIcs timeout and cancellation', () => {
  it('times out a hanging request', async () => {
    const fetcher = makeFetcher({ timeoutMs: 60, fetch: hangingFetch() });
    const started = Date.now();
    const res: IcsFetchResult = await fetcher.fetchIcs(SECRET_URL);
    expect(res).toEqual({ ok: false, code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('reports CANCELLED when the caller aborts in flight or beforehand', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const fetcher = makeFetcher({
      timeoutMs: 5000,
      fetch: hangingFetch((init) => {
        seenSignal = init.signal ?? undefined;
        setTimeout(() => controller.abort(), 20);
      }),
    });
    expect(await fetcher.fetchIcs(SECRET_URL, { signal: controller.signal })).toEqual({ ok: false, code: 'CANCELLED' });
    expect(seenSignal?.aborted).toBe(true);

    const pre = new AbortController();
    pre.abort();
    const fetcher2 = makeFetcher({ timeoutMs: 5000, fetch: hangingFetch() });
    expect(await fetcher2.fetchIcs(SECRET_URL, { signal: pre.signal })).toEqual({ ok: false, code: 'CANCELLED' });
  });
});

describe('S421 pinned calendar connection', () => {
  it('uses a checked literal address with the original TLS and HTTP identity', async () => {
    const lookup = vi.fn(async () => [{address: PUBLIC_IP}]);
    const request = vi.spyOn(https, 'request').mockImplementation(() => { throw Error(SECRET_URL); });
    try {
      expect(await createIcsFetcher({lookup}).fetchIcs(SECRET_URL)).toEqual({ok:false,code:'NETWORK'});
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        hostname: PUBLIC_IP, servername: PUBLIC_HOST, agent: false, rejectUnauthorized: true,
        headers: expect.objectContaining({ host: PUBLIC_HOST }),
      }), expect.any(Function));
    } finally { request.mockRestore(); }
  });

  it('bounds DNS and streaming time, including after response headers', async () => {
    const pending = makeFetcher({timeoutMs:40,lookup:()=>new Promise(()=>{})});
    expect(await pending.fetchIcs(SECRET_URL)).toEqual({ok:false,code:'TIMEOUT'});
    const cancel = vi.fn();
    const body = makeFetcher({timeoutMs:40,fetch:async()=>new Response(new ReadableStream({cancel}))});
    expect(await body.fetchIcs(SECRET_URL)).toEqual({ok:false,code:'TIMEOUT'});
    expect(cancel).toHaveBeenCalled();
  });

  it('blocks redirects to a different port of the same host', async () => {
    const f=makeFetcher({fetch:async()=>Response.redirect('https://cal.example.com:8443/next')});
    expect(await f.fetchIcs(SECRET_URL)).toEqual({ok:false,code:'REDIRECT_BLOCKED'});
  });
});
