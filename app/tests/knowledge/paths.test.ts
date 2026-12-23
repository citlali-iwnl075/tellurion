// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { existingChild, inside, localPath, rootPath } from '../../src/main/knowledge/paths';

const created: string[] = [];

async function makeTemp(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-kp-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('knowledge paths', () => {
  it('localPath accepts local absolute paths and rejects relative/UNC/NUL', async () => {
    const dir = await makeTemp();
    expect(localPath(dir)).toBe(true);
    expect(localPath('relative/path')).toBe(false);
    expect(localPath('')).toBe(false);
    expect(localPath('//server/share/file')).toBe(false);
    expect(localPath('\\\\server\\share\\file')).toBe(false);
    expect(localPath(dir + '\0x')).toBe(false);
  });

  it('inside is strict: the root itself and siblings are outside', async () => {
    const dir = await makeTemp();
    expect(inside(dir, join(dir, 'a', 'b.txt'))).toBe(true);
    expect(inside(dir, dir)).toBe(false);
    expect(inside(dir, dir + '-other')).toBe(false);
    expect(inside(dir, join(dir, '..', 'elsewhere.txt'))).toBe(false);
  });

  it('rootPath normalizes real paths and rejects relative paths, drive roots and files', async () => {
    const dir = await makeTemp();
    expect(await rootPath(dir)).toBe(await fsp.realpath(dir));
    await expect(rootPath('relative/dir')).rejects.toThrow('Local project required');
    await expect(rootPath(parse(dir).root)).rejects.toThrow('Select a project folder');
    const file = join(dir, 'f.txt');
    await fsp.writeFile(file, 'x');
    await expect(rootPath(file)).rejects.toThrow('Select a project folder');
  });

  it('existingChild resolves normalized children and rejects traversal/absolute/colon paths', async () => {
    const dir = await makeTemp();
    await fsp.mkdir(join(dir, 'sub'));
    await fsp.writeFile(join(dir, 'sub', 'file.txt'), 'ok');
    expect(await existingChild(dir, 'sub/file.txt')).toBe(join(await fsp.realpath(dir), 'sub', 'file.txt'));
    await expect(existingChild(dir, '../outside.txt')).rejects.toThrow('Invalid project path');
    await expect(existingChild(dir, 'sub/../../outside.txt')).rejects.toThrow('Invalid project path');
    await expect(existingChild(dir, join(dir, 'sub', 'file.txt'))).rejects.toThrow('Invalid project path');
    await expect(existingChild(dir, 'sub/file.txt:stream')).rejects.toThrow('Invalid project path');
    await expect(existingChild(dir, 'missing.txt')).rejects.toThrow();
  });

  it('existingChild refuses symlinked directories and files', async () => {
    const dir = await makeTemp();
    const outside = await makeTemp();
    await fsp.writeFile(join(outside, 'secret.txt'), 'secret');
    await fsp.symlink(outside, join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(existingChild(dir, 'link/secret.txt')).rejects.toThrow('Symbolic link not allowed');
  });
});
