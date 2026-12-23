// S97b: single place every service test asks for the built service executable.
// TELLURION_EXE overrides the default (service/target/debug/tellurion-service[.exe]).
// The first call prints which executable is actually used, when it was modified, and warns
// loudly (without failing) when it is older than any .rs file under service/src.
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const serviceDir = resolve(here, '..', '..');
const defaultExe = join(serviceDir, 'target', 'debug', 'tellurion-service' + (process.platform === 'win32' ? '.exe' : ''));
const fromEnv = (process.env.TELLURION_EXE || '').trim();
const exePath = fromEnv ? resolve(fromEnv) : defaultExe;

function newestRustSource(dir) {
  let newest = 0;
  let newestPath = '';
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { newest, newestPath };
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = newestRustSource(full);
      if (sub.newest > newest) {
        newest = sub.newest;
        newestPath = sub.newestPath;
      }
    } else if (entry.name.endsWith('.rs')) {
      try {
        const mtime = statSync(full).mtimeMs;
        if (mtime > newest) {
          newest = mtime;
          newestPath = full;
        }
      } catch {
        // Ignore files that vanish while scanning.
      }
    }
  }
  return { newest, newestPath };
}

let printed = false;
let cached = '';

export function serviceExe() {
  if (printed) return cached;
  printed = true;
  cached = exePath;
  const origin = fromEnv ? 'TELLURION_EXE' : 'default';
  let exeMtime = 0;
  try {
    exeMtime = statSync(exePath).mtimeMs;
    console.log(`[service exe] ${exePath} (modified ${new Date(exeMtime).toISOString()}) [${origin}]`);
  } catch {
    console.log(`[service exe] ${exePath} (missing) [${origin}]`);
  }
  const src = newestRustSource(join(serviceDir, 'src'));
  if (exeMtime && src.newest && exeMtime < src.newest) {
    console.log('[service exe] !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    console.log(`[service exe] 警告：exe 比原始码旧，结果可能不准 — exe=${new Date(exeMtime).toISOString()} < ${src.newestPath}=${new Date(src.newest).toISOString()}`);
    console.log('[service exe] 请重新 build，或用 TELLURION_EXE 指向新的 exe。');
    console.log('[service exe] !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
  }
  return cached;
}

export default serviceExe;
