import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import type { Engine } from '../../shared/localModels';
import { engines, speech, turbo, type Asset } from './catalog';
import { extract } from './runtime';

export type Binaries = Partial<Record<Engine | 'speech' | 'turbo', string>>;
export type Install = { folder: string; stamps: string; };
const safe = /^bin-[A-Za-z0-9]{6}$/;

export async function discard(dir: string, install?: Install) {
  if (install && safe.test(install.folder)) {
    await rm(join(dir, install.folder), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

// The index lives in the app profile. Never take executable paths from it.
// Include every extracted DLL, reject unexpected additions, hard links and junctions.
async function inspect(dir: string, folder: string, files: Asset[], engine: Engine) {
  if (!safe.test(folder)) throw Error('STORAGE');
  const root = join(dir, folder);
  const entries: string[][] = [], binaries: Binaries = {};
  async function walk(path: string, depth: number) {
    const stat = await lstat(path, { bigint: true });
    if (stat.isSymbolicLink() || depth > 8 || entries.length > 1024) throw Error('STORAGE');
    if (stat.isDirectory()) {
      entries.push([relative(root, path)]);
      const children = await readdir(path);
      if (children.length > 1024) throw Error('STORAGE');
      for (const item of children.sort()) await walk(join(path, item), depth + 1);
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1n) throw Error('STORAGE');
    const name = relative(root, path);
    entries.push([name, String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs), String(stat.ino)]);
    const which = name.split(/[\\/]/)[0];
    if (which === 'speech' || which === 'turbo' || which === 'cpu' || which === engine) {
      if (basename(path) === (which === 'speech' || which === 'turbo' ? 'whisper-cli.exe' : 'llama-server.exe')) binaries[which] = path;
    }
  }
  for (const a of files) {
    const stat = await lstat(join(dir, a.file), { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(a.bytes)) throw Error('CHECKSUM');
    entries.push([a.file, a.sha, String(stat.mtimeNs), String(stat.ctimeNs), String(stat.ino)]);
  }
  await walk(root, 0);
  if (files.includes(turbo[0]) && !binaries.turbo) throw Error('ENGINE');
  if (!binaries.cpu || !binaries.speech || !binaries[engine]) throw Error('ENGINE');
  return { stamps: JSON.stringify(entries), binaries };
}

export async function checkInstall(dir: string, install: Install, files: Asset[], engine: Engine) {
  const result = await inspect(dir, install.folder, files, engine);
  if (install.stamps !== result.stamps) throw Error('CHECKSUM');
  return result.binaries;
}

export async function unpack(dir: string, files: Asset[], engine: Engine, signal: AbortSignal) {
  const root = await mkdtemp(join(dir, 'bin-'));
  try {
    await extract(dir, join(root, 'speech'), [speech[0]], 'whisper-cli.exe', signal);
    if (files.includes(turbo[0])) await extract(dir, join(root, 'turbo'), [turbo[0]], 'whisper-cli.exe', signal);
    for (const which of new Set<Engine>([engine, 'cpu'])) {
      await extract(dir, join(root, which), engines[which], 'llama-server.exe', signal);
    }
    const folder = basename(root);
    const { stamps } = await inspect(dir, folder, files, engine);
    return { folder, stamps };
  } catch (err) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
