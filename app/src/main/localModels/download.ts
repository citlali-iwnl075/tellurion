import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Asset } from './catalog';

export async function size(file: string) {
  const stat = await lstat(file).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!stat) return 0;
  if (!stat.isFile() || stat.nlink !== 1) throw Error('STORAGE');
  return stat.size;
}
export async function valid(file: string, a: Asset, signal: AbortSignal) {
  if (await size(file) !== a.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest('hex') === a.sha;
}
async function transfer(file: string, a: Asset, signal: AbortSignal, progress: (n: number) => void, get: typeof fetch) {
  let offset = await size(file);
  if (offset === a.bytes) return;
  if (offset > a.bytes) { await unlink(file); offset = 0; }
  const controller = new AbortController();
  const timeout = () => controller.abort();
  const timer = setTimeout(timeout, 60000);
  try {
    let url = new URL(a.url);
    let res: Response;
    for (let hops = 0; ; hops++) {
      if (url.protocol !== 'https:' || url.username || url.password || url.port || hops > 6) throw Error('NETWORK');
      if (hops && !/(^|\.)(githubusercontent\.com|github\.com|hf\.co|huggingface\.co)$/.test(url.hostname)) throw Error('NETWORK');
      res = await get(url.href, {
        redirect: 'manual',
        headers: { 'Accept-Encoding': 'identity', ...(offset ? { Range: 'bytes=' + offset + '-' } : {}) },
        signal: AbortSignal.any([signal, controller.signal])
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      await res.body?.cancel();
      const location = res.headers.get('location');
      if (!location) throw Error('NETWORK');
      url = new URL(location, url);
    }
    if (!res.body || !res.ok || res.url && !res.url.startsWith('https:')) throw Error('NETWORK');
    if (res.status === 200) offset = 0;
    else if (res.status !== 206 || res.headers.get('content-range') !== 'bytes ' + offset + '-' + (a.bytes - 1) + '/' + a.bytes) throw Error('NETWORK');
    const length = res.headers.get('content-length');
    if (length !== null && Number(length) !== a.bytes - offset) throw Error('NETWORK');
    const handle = await open(file, offset ? 'a' : 'w', 0o600);
    try {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        signal.throwIfAborted(); timer.refresh();
        if (offset + value.length > a.bytes) throw Error('NETWORK');
        await handle.writeFile(value);
        offset += value.length; progress(offset);
      }
      if (offset !== a.bytes) throw Error('NETWORK');
      await handle.sync();
    } finally { await handle.close(); }
  } finally { clearTimeout(timer); controller.abort(); }
}

export async function acquire(dir: string, a: Asset, signal: AbortSignal, report: (n: number, checking: boolean) => void,
  online = true, get: typeof fetch = fetch) {
  const file = join(dir, a.file), part = file + '.part';
  if (await size(file)) {
    report(a.bytes, true);
    if (await valid(file, a, signal)) return;
    if (!online) throw Error('CHECKSUM');
    await unlink(file);
  }
  if (!online) throw Error('STORAGE');
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    try { await transfer(part, a, signal, n => report(n, false), get); break; }
    catch (e) {
      signal.throwIfAborted();
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC') throw Error('SPACE');
      if (i >= 2) throw Error('NETWORK');
      await delay(1000 * (i + 1), undefined, { signal });
    }
  }
  report(a.bytes, true);
  if (!await valid(part, a, signal)) { await unlink(part); throw Error('CHECKSUM'); }
  signal.throwIfAborted();
  await rename(part, file);
}
