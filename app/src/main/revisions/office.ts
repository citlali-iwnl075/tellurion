import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { LocalClient } from '../../../../protocol/local.mjs';
import type { RevisionResult } from '../../shared/revisions/types';
import { errnoCode } from '../fsRetry';
import { MAX_FILE_BYTES } from '../knowledge/extract';
import { existingChild, inside } from '../knowledge/paths';
import { resolveWorkspacePath, type Workspace } from '../workspace';
import { createRevisionQueue } from './queue';
import { createRevisionStore } from './store';

// All windows and workspace providers in this main process share one queue.
const queue = createRevisionQueue();
const channelPattern = /^[A-Za-z0-9_-]{1,128}$/;
const unsafe = /[<>:"|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export type RevisionContext = {
  userDataPath: string;
  client: () => Pick<LocalClient, 'request'> | null;
  workspace: () => Pick<Workspace, 'validateDir'>;
};

export function officePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || Buffer.byteLength(raw) > 4096 ||
      unsafe.test(raw) || !/\.(?:docx|xlsx|pptx)$/i.test(raw)) return null;
  const parts = raw.split(/[\\/]/);
  if (parts.some(p => !p || p !== p.trim() || p.endsWith('.') || reserved.test(p)) ||
      parts.at(-1)!.startsWith('~$')) return null;
  return parts.join('/');
}

// The interactive revision browser stays on the primary folder. Agent
// checkpoints may additionally name a currently authorized team root.
export async function officeWorkspace(ctx: RevisionContext, channelId: unknown, checkpointRoot?: string) {
  if (typeof channelId !== 'string' || !channelPattern.test(channelId)) return null;
  const service = ctx.client();
  if (!service) return null;
  const lookup = async () => {
    if (ctx.client() !== service) return null;
    const { items } = await service.request('/v1/channels');
    if (ctx.client() !== service) return null;
    // A parallel workspace run has a direct channel. Only checkpoint callers
    // supply a root. Resolve the parent from the current service roster, never
    // from the request, and keep manual Office operations team-only.
    const source = items.find(c => c.id === channelId);
    const ch = checkpointRoot && source?.kind === 'direct' && source.partnerId
      ? items.find(c => c.kind === 'team' && c.teamId === source.teamId && c.memberIds?.includes(source.partnerId!))
      : source?.kind === 'team' ? source : undefined;
    if (!ch?.workspaceDir || (ch.filePolicy !== 'ask' && ch.filePolicy !== 'auto-edit')) return null;
    const chosen = checkpointRoot ?? ch.workspaceDir;
    if (relative(ch.workspaceDir, chosen) !== '' && !ch.workspaceExtraDirs?.includes(chosen)) return null;
    const validated = ctx.workspace().validateDir(chosen);
    if (!validated.ok || relative(chosen, validated.path) !== '' ||
        relative(ctx.userDataPath, validated.path) === '' || inside(ctx.userDataPath, validated.path)) return null;
    return { root: validated.path, policy: ch.filePolicy, team: ch.teamId };
  };
  const first = await lookup();
  if (!first) return null;
  const { root } = first;
  const current = async () => {
    const now = await lookup();
    return !!now && now.root === root && now.team === first.team && now.policy === first.policy;
  };
  const store = createRevisionStore({ userDataPath: ctx.userDataPath, channelId, queue });
  return { root, policy: first.policy, current, store };
}

export type OfficeWorkspace = NonNullable<Awaited<ReturnType<typeof officeWorkspace>>>;

/** Resolve paths using the same fence as edit approval, then reject aliases and links. */
export async function officeTarget(root: string, raw: unknown): Promise<RevisionResult<string>> {
  const rel = officePath(raw);
  if (!rel) return { ok: false, code: 'INVALID_PATH' };
  const checked = resolveWorkspacePath(root, rel);
  if (!checked.ok || relative(join(root, rel), checked.abs) !== '') return { ok: false, code: 'INVALID_PATH' };
  try {
    const target = await existingChild(root, rel);
    const st = await lstat(target);
    if (!st.isFile() || st.nlink !== 1 || st.isSymbolicLink() || relative(await realpath(target), checked.abs) !== '') {
      return { ok: false, code: 'INVALID_PATH' };
    }
    return { ok: true, data: target };
  } catch (err) {
    return { ok: false, code: errnoCode(err) === 'ENOENT' ? 'NOT_FOUND' : 'INVALID_PATH' };
  }
}

/** Keep a handle-based fingerprint across native confirmation, without saving a version on cancel. */
export async function officeFingerprint(root: string, rel: string) {
  const target = await officeTarget(root, rel);
  if (!target.ok) return target;
  const fd = await open(target.data, 'r');
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return { ok: false, code: 'INVALID_PATH' } as const;
    if (before.size > MAX_FILE_BYTES) return { ok: false, code: 'TOO_LARGE' } as const;
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await fd.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > MAX_FILE_BYTES) return { ok: false, code: 'TOO_LARGE' } as const;
      hash.update(buf.subarray(0, bytesRead));
    }
    const after = await lstat(target.data, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
        before.size !== BigInt(bytes) || after.isSymbolicLink() || after.nlink !== 1n) {
      return { ok: false, code: 'CHANGED' } as const;
    }
    return { ok: true, data: hash.digest('hex') + ':' + before.dev + ':' + before.ino + ':' + before.ctimeNs } as const;
  } finally { await fd.close(); }
}
