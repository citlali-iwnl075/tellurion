import * as fsp from 'node:fs/promises';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';
import type { KnowledgeFs } from '../../shared/knowledge/types';

/**
 * Path rules for the knowledge index (ported from the old app's
 * `process/knowledge/paths.ts`):
 *  - only local absolute paths (no UNC, no NUL byte);
 *  - a child must resolve strictly inside its root;
 *  - symlinks / junctions are never followed while resolving a child.
 */

export const nodeKnowledgeFs = fsp as unknown as KnowledgeFs;

/** Absolute local path: no network share and no embedded NUL. */
export function localPath(value: string): boolean {
  return isAbsolute(value) && !/^[/\\]{2}/.test(value) && !value.includes('\0');
}

/** Strictly inside `root` (the root itself is not inside). */
export function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/**
 * Resolve `relativePath` under `root` after normalizing the root with
 * `realpath`. Rejects `..`, drive/ADS colons, absolute paths, and any
 * component that is a symlink (including the final file).
 */
export async function existingChild(
  root: string,
  relativePath: string,
  fsImpl: KnowledgeFs = nodeKnowledgeFs
): Promise<string> {
  if (
    !localPath(root) ||
    !relativePath ||
    isAbsolute(relativePath) ||
    relativePath.includes(':') ||
    relativePath.split(/[\\/]/).includes('..')
  ) {
    throw new Error('Invalid project path');
  }
  const dir = await fsImpl.realpath(root);
  const parts = relativePath.split(/[\\/]/).filter((part) => part.length > 0 && part !== '.');
  if (!parts.length) throw new Error('Invalid project path');
  let cursor = dir;
  for (let i = 0; i < parts.length; i++) {
    cursor = resolve(cursor, parts[i]);
    if (!inside(dir, cursor)) throw new Error('File outside project');
    const stat = await fsImpl.lstat(cursor);
    if (stat.isSymbolicLink()) throw new Error('Symbolic link not allowed');
    if (i < parts.length - 1 && !stat.isDirectory()) throw new Error('Invalid project path');
  }
  return cursor;
}

/** Normalize a project root: local, not a drive root, and an existing directory. */
export async function rootPath(root: string, fsImpl: KnowledgeFs = nodeKnowledgeFs): Promise<string> {
  if (!localPath(root)) throw new Error('Local project required');
  const dir = await fsImpl.realpath(root);
  if (dir === parse(dir).root) throw new Error('Select a project folder');
  const stat = await fsImpl.lstat(dir);
  if (!stat.isDirectory()) throw new Error('Select a project folder');
  return dir;
}
