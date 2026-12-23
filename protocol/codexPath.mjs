import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

// The npm entry starts a second, unhidden console process on Windows. Resolve
// only within the chosen installation; never run the shim to discover its path.
export function nativeCodexPath(entry, platform = process.platform, arch = process.arch, exists = existsSync) {
  if (platform !== 'win32' || basename(entry).toLowerCase() !== 'codex.js') return entry;
  if (!isAbsolute(entry) || basename(dirname(entry)).toLowerCase() !== 'bin') return null;
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : null;
  if (!cpu) return null;
  const root = dirname(dirname(entry));
  const pkg = 'codex-win32-' + arch;
  const roots = [join(root, 'node_modules', '@openai', pkg)];
  if (basename(dirname(root)).toLowerCase() === '@openai') roots.push(join(dirname(root), pkg));
  roots.push(root); // older installations bundle vendor directly
  for (const dir of roots) {
    for (const subdir of ['bin', 'codex']) {
      const exe = join(dir, 'vendor', cpu + '-pc-windows-msvc', subdir, 'codex.exe');
      if (exists(exe)) return exe;
    }
  }
  return null;
}
