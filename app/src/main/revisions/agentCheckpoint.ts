import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { WorkspaceChangeContext, WorkspaceCheckpoint } from '../../../../protocol/providers.mjs';
import { MAX_FILE_BYTES } from '../knowledge/extract';
import { officePath, officeTarget, officeWorkspace, type RevisionContext } from './office';

const COMMAND_DOCUMENTS = 50;
const COMMAND_BYTES = 64 * 1024 * 1024;
const COMMAND_MS = 2000;
const officeExtension = /\.(?:docx|xlsx|pptx)[ .]*$/i;

// Shell commands are opaque. Only files the user or an earlier structured
// edit has already registered are eligible for best-effort protection.
function structuredPaths(input: WorkspaceChangeContext): string[] | null {
  if (!input.targets || !input.targets.length || input.targets.length > 32) return null;
  const paths = new Set<string>();
  for (const t of input.targets) {
    if (!t || ![t.raw, t.rel, t.abs].every(x => typeof x === 'string' && x.length)) return null;
    if (![t.raw, t.rel, t.abs].some(x => officeExtension.test(x))) continue;
    const path = officePath(t.rel);
    if (!path || !isAbsolute(t.abs) || relative(resolve(input.cwd, path), t.abs) !== '' ||
      relative(resolve(input.cwd, t.raw), t.abs) !== '') return null;
    paths.add(path);
  }
  return [...paths];
}

type LiveFile = { size: number; identity: string };

async function inspect(root: string, path: string): Promise<LiveFile | null> {
  const doc = await officeTarget(root, path);
  if (!doc.ok) {
    if (doc.code === 'NOT_FOUND') return null;
    throw Error('INVALID_PATH');
  }
  const st = await lstat(doc.data, { bigint: true });
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.size > MAX_FILE_BYTES) throw Error('INVALID_PATH');
  return { size: Number(st.size), identity: [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(':') };
}

/**
 * The provider owns the pending approval and revalidates its target list once
 * more after this call. Never interpret command text or enumerate a workspace.
 * 'partial' is meaningful solely for opaque commands already approved by the user.
 */
export async function checkpointWorkspace(ctx: RevisionContext, input: WorkspaceChangeContext): Promise<WorkspaceCheckpoint> {
  const { channelId, runId, signal, cwd } = input;
  const command = input.targets === null;
  const deadline = performance.now() + COMMAND_MS;
  const client = ctx.client();
  const live = () => !signal?.aborted && ctx.client() === client;
  try {
    if (!client || !live() || !isAbsolute(cwd) || !runId) return 'blocked';
    const paths = command ? [] : structuredPaths(input);
    if (!paths) return 'blocked';
    if (!command && !paths.length) return 'unchanged';
    const ws = await officeWorkspace(ctx, channelId, cwd);
    if (!ws || !live() || relative(ws.root, cwd) !== '' || ws.policy !== input.filePolicy) return 'blocked';
    if (command) {
      const known = await ws.store.files(ws.root, COMMAND_DOCUMENTS);
      if (!live()) return 'blocked';
      if (!known.ok) return await ws.current() && live() ? 'partial' : 'blocked';
      for (const doc of known.data) {
        if (officePath(doc.relativePath) === doc.relativePath) paths.push(doc.relativePath);
      }
      if (!paths.length) return await ws.current() && live() ? 'unchanged' : 'blocked';
    }
    // The existing read-only ledger check binds the running job to this
    // desktop. The dispatcher supplied both the channel ID and run ID.
    const authorized = async () => {
      if (!live() || !await ws.current() || !live()) return false;
      await client.request('/v1/internal/file-edits/check', 'POST', { runId, paths: [paths[0]] });
      return live();
    };
    if (!await authorized()) return 'blocked';
    let bytes = 0;
    const initial = new Map<string, LiveFile | null>();
    let incomplete = false;
    for (const path of paths) {
      if (!live()) return 'blocked';
      if (command && performance.now() >= deadline) { incomplete = true; break; }
      try {
        const file = await inspect(ws.root, path);
        if (command && file && bytes + file.size > COMMAND_BYTES) {
          return await authorized() ? 'partial' : 'blocked';
        }
        initial.set(path, file);
        bytes += file?.size ?? 0;
      } catch {
        if (!command) return 'blocked';
        incomplete = true;
      }
    }
    let saved = false;
    for (const [path, file] of initial) {
      if (!live()) return 'blocked';
      if (!file) continue; // A new file has no pre-image. Do not create a placeholder.
      if (command && performance.now() >= deadline) { incomplete = true; break; }
      const snapshot = await ws.store.snapshot(ws.root, path, 'agent');
      if (!snapshot.ok) {
        if (!command) return 'blocked';
        incomplete = true;
      } else if (snapshot.data.created) saved = true;
    }
    if (!await authorized()) return 'blocked';
    // Catch replacements while waiting on another document or the per-file
    // queue, including a suddenly existing destination of a move.
    for (const [path, original] of initial) {
      if (!live()) return 'blocked';
      if (command && performance.now() >= deadline) { incomplete = true; break; }
      try {
        const current = await inspect(ws.root, path);
        if (current?.identity !== original?.identity) {
          if (!command) return 'blocked';
          incomplete = true;
        }
      } catch {
        if (!command) return 'blocked';
        incomplete = true;
      }
    }
    if (!live()) return 'blocked';
    return incomplete ? 'partial' : saved ? 'saved' : 'unchanged';
  } catch {
    return 'blocked';
  }
}
