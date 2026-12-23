import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { basename, join, parse, relative, resolve } from 'node:path';
import type { Channel } from '../../../../protocol/index';
import { PHONE_FILE_BYTES, PHONE_CHUNK, PHONE_TRANSFER_BYTES, PHONE_FILE_COUNT, phoneFileName, type PhoneFile } from '../../shared/phone/files';
import { existingChild, inside, localPath } from '../knowledge/paths';
import { resolveWorkspacePath, type Workspace } from '../workspace';

type Entry = { public: PhoneFile; rel: string; identity: string; digest?: string; parts?: string[] };
export type Selection = {
  channelId: string; teamId: string; root: string; policy: string; entries: Entry[];
};
type FilesContext = { validate: Workspace['validateDir']; userData: string };
const deny = (): never => { throw Error('FILE_UNAVAILABLE'); };

export function teamRoot(channel: Channel, ctx: FilesContext) {
  const root = channel.workspaceDir;
  if (channel.kind !== 'team' || !channel.teamId || !root || !localPath(root) ||
      !['ask','auto-edit'].includes(channel.filePolicy ?? '') || parse(root).root === root) return deny();
  const validated = ctx.validate(root);
  if (!validated.ok || relative(root, validated.path) || relative(ctx.userData,root) === '' ||
      inside(ctx.userData,root) || inside(root,ctx.userData)) return deny();
  return validated.path;
}

export function sameWorkspace(selection: Selection, channel: Channel) {
  return channel.kind === 'team' && channel.id === selection.channelId && channel.teamId === selection.teamId &&
    channel.workspaceDir === selection.root && channel.filePolicy === selection.policy;
}

function stamp(st: BigIntStats) {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.size < 0n ||
      st.size > BigInt(Number.MAX_SAFE_INTEGER)) return deny();
  return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/');
}

// Both the original OS picker and the later transfer go through the same fence.
// No caller-supplied path. Only whole, aligned pieces of the original selection are readable.
async function inspect(root: string, rel: string, expected?: Entry, at?: number) {
  if (rel.split(/[\\/]/).some(p => !p || p.startsWith('.') || p !== p.trim() || p.endsWith('.') ||
      /[:<>?"*|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(p) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*(?:\.|$)/i.test(p)) ||
      !phoneFileName(basename(rel))) return deny();
  async function verifyPath() {
    if (relative(root,await realpath(root))) return deny();
    const current = await existingChild(root,rel);
    if (relative(current,join(root,rel)) || relative(current,await realpath(current))) return deny();
    return stamp(await lstat(current,{bigint:true}));
  }
  const identity = await verifyPath();
  if (expected && identity !== expected.identity) return deny();
  const checked = resolveWorkspacePath(root,rel);
  if (!checked.ok || relative(checked.abs,join(root,rel))) return deny();
  const handle = await open(checked.abs,'r');
  try {
    const before = await handle.stat({bigint:true});
    if (stamp(before) !== identity) return deny();
    const bytes = Number(before.size);
    if (bytes > PHONE_TRANSFER_BYTES) {
      if (expected) return deny();
      return { identity, bytes };
    }
    const single = !!expected && at === undefined;
    if (single && bytes > PHONE_FILE_BYTES) return deny();
    if (at !== undefined && (!expected || !Number.isSafeInteger(at) || at < 0 || at >= bytes || at % PHONE_CHUNK)) return deny();
    const size = at == null ? bytes : Math.min(bytes - at, PHONE_CHUNK);
    const buffer = Buffer.alloc(single ? size : Math.min(size, PHONE_CHUNK));
    const hash = createHash('sha256');
    const parts: string[] = [];
    for (let read = 0; read < size;) {
      const dest = single ? read : 0;
      const want = Math.min(PHONE_CHUNK, size - read);
      let offset = 0;
      while (offset < want) {
        const { bytesRead } = await handle.read(buffer,dest+offset,want-offset,(at ?? 0)+read+offset);
        if (!bytesRead) return deny();
        offset += bytesRead;
      }
      const piece = buffer.subarray(dest,dest+want);
      hash.update(piece);
      if (!expected) parts.push(createHash('sha256').update(piece).digest('hex'));
      read += want;
    }
    if (stamp(await handle.stat({bigint:true})) !== identity || await verifyPath() !== identity) return deny();
    const digest = hash.digest('hex');
    if (expected && digest !== (at == null ? expected.digest : expected.parts?.[at/PHONE_CHUNK])) return deny();
    return { identity, bytes, digest, parts, data: expected ? buffer : undefined };
  } finally { await handle.close(); }
}

export async function prepareSelection(channel: Channel, ctx: FilesContext, paths: string[]): Promise<Selection> {
  const root = teamRoot(channel,ctx);
  if (!paths.length || paths.length > PHONE_FILE_COUNT) return deny();
  const entries: Entry[] = [];
  const names = new Set<string>();
  for (const path of paths) {
    if (!localPath(path) || !inside(root,path) || path !== resolve(path)) return deny();
    const name = basename(path);
    const key = name.normalize('NFC').toLowerCase();
    if (names.has(key)) return deny();
    names.add(key);
    const rel = relative(root,path);
    const {identity,bytes,digest,parts} = await inspect(root,rel);
    entries.push({ public:{ref:randomBytes(16).toString('hex'),name,bytes}, rel, identity, digest, parts });
  }
  return { channelId:channel.id, teamId:channel.teamId, root, policy:channel.filePolicy!, entries };
}

export async function readSelectedPart(selection: Selection, ref: string, at: number) {
  const entry = selection.entries.find(e=>e.public.ref === ref);
  if (!entry?.digest) return deny();
  const { data, digest } = await inspect(selection.root, entry.rel, entry, at);
  if (!data || !digest) return deny();
  return { offset:at, digest, content:data.toString('base64') };
}

export async function readSelected(selection: Selection, ref: string) {
  const entry = selection.entries.find(e=>e.public.ref === ref);
  if (!entry?.digest || entry.public.bytes > PHONE_FILE_BYTES) return deny();
  const {data,digest} = await inspect(selection.root,entry.rel,entry);
  if (!data || !digest) return deny();
  return { ref, digest, content:data.toString('base64') };
}
