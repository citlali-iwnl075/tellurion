// @vitest-environment node
// S389: the preload and the main process are tested apart, so a renamed channel can pass both sides
// and still reach nobody. Every channel the page can call must have someone listening.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const read = (dir: string): string => readdirSync(dir, { withFileTypes: true })
  .map((f) => (f.isDirectory() ? read(join(dir, f.name)) : /\.ts$/.test(f.name) ? readFileSync(join(dir, f.name), 'utf8') : '')).join('\n');

it('every channel the preload sends on is handled in main', () => {
  const root = join(import.meta.dirname, '..', 'src');
  const main = read(join(root, 'main')) + read(join(root, 'shared')); // some names are shared constants
  const preload = read(join(root, 'preload'));
  const asked = [...preload.matchAll(/(?:ipcRenderer\s*\.(?:invoke|send|sendSync)|exactly)\(\s*'([\w-]+:[\w:-]+)'/g)].map((m) => m[1]!);
  expect(asked.length).toBeGreaterThan(100);
  const names = new Set([...main.matchAll(/'([\w-]+:[\w:-]+)'/g)].map((m) => m[1]!));
  // Groups registered in a loop: ipcMain.handle('prefix:' + action, …) or with a template.
  const prefixes = [...main.matchAll(/ipcMain\.(?:handle|on)\(\s*(?:'([\w-]+:)'\s*\+|`([\w-]+:)\$\{)/g)].map((m) => m[1] ?? m[2]!);
  const looped = (name: string) => prefixes.some((p) => name.startsWith(p) && main.includes(`'${name.slice(p.length)}'`));
  expect([...new Set(asked)].filter((name) => !names.has(name) && !looped(name))).toEqual([]);
});
