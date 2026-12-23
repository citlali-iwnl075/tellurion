import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { sensitivePath } from '../commandRisk';
import { resolveWorkspacePath } from '../workspace';

export const FILE_BYTES = 16 * 1024;
export const RUN_BYTES = 64 * 1024;
const textFile = /\.(?:txt|md|mdx|rst|csv|json|ya?ml|toml|rs|go|java|kt|swift|py|rb|php|c|cc|cpp|h|hpp|cs|ts|tsx|js|jsx|mjs|cjs|css|scss|html|vue|svelte|sql|xml)$/i;
const ignored = /^(?:node_modules|vendor|target|__pycache__|dist|build|out|coverage|AppData|Library|ProgramData|Windows|proc|dev|sys|etc|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const privateName = /(?:api[-_]?key|service[-_]?account|access[-_]?key|google-services|keyring|keychain|kubeconfig|passphrase|密钥|密鑰|金钥|金鑰|密码|密碼|凭证|憑證|令牌|私钥|私鑰)/iu;
const secretText = /(?:-----BEGIN [^-\n]*(?:PRIVATE KEY|CERTIFICATE)|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|eyJ)[\w.-]{8,}|(?:password|passwd|passphrase|private[_ -]?key|api[_ -]?key|access[_ -]?key(?:[_ -]?id)?|secret|token|cookie|authorization|credential|密码|密碼|密钥|金鑰|私钥|令牌)["']?\s*[:=]|\bBearer\s+\S+|:\/\/[^/\s:]+:[^/\s]+@)/iu;
const unsafe = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufffd]/u;
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function requireSafe(value: unknown): asserts value {
  if (!value) throw Error('PROJECT_UNAVAILABLE');
}

function allowedName(name: string) {
  // No alternate streams, DOS aliases, hidden files, metadata or path lookalikes.
  return name.length <= 160 && /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_ .()@+-]*$/u.test(name) &&
    !/[ .]$/.test(name) && name === name.normalize('NFKC') &&
    !sensitivePath.test(name) && !privateName.test(name) && !ignored.test(name) && !secretText.test(name);
}

export function projectPath(input: unknown, directory = false): string {
  if (directory && input === '.') return '.';
  requireSafe(typeof input === 'string' && bytes(input) <= 512);
  const parts = input.split('/');
  requireSafe(parts.length <= 16 && parts.every(allowedName));
  requireSafe(directory || textFile.test(input));
  return input;
}

export function safeText(s: unknown, max = FILE_BYTES): asserts s is string {
  requireSafe(typeof s === 'string' && bytes(s) <= max && !unsafe.test(s) &&
    !secretText.test(s) && Buffer.from(s).toString() === s);
}

function identity(st: fs.BigIntStats) { return [st.dev, st.ino, st.birthtimeNs].join('/'); }
function version(st: fs.BigIntStats) {
  return [identity(st), st.size, st.mtimeNs, st.ctimeNs, st.nlink].join('/');
}

export function pinnedRoot(root: string) {
  const st = fs.lstatSync(root, { bigint: true });
  requireSafe(st.isDirectory() && !st.isSymbolicLink() && relative(root, fs.realpathSync.native(root)) === '');
  return identity(st);
}

function checked(root: string, path: string, dir: boolean) {
  const rel = projectPath(path, dir);
  if (rel === '.') {
    pinnedRoot(root);
    return { abs: root, st: fs.lstatSync(root,{bigint:true}) };
  }
  const resolved = resolveWorkspacePath(root, rel);
  requireSafe(resolved.ok && resolved.rel === rel);
  let abs = root;
  for (const part of rel.split('/')) {
    abs = join(abs, part);
    const st = fs.lstatSync(abs, { bigint:true });
    requireSafe(!st.isSymbolicLink() && relative(abs, fs.realpathSync.native(abs)) === '');
    if (abs !== resolved.abs) requireSafe(st.isDirectory());
  }
  const st = fs.lstatSync(abs, { bigint:true });
  requireSafe(dir ? st.isDirectory() : st.isFile() && st.nlink === 1n && st.size <= BigInt(FILE_BYTES));
  return { abs, st };
}

export type ProjectText = { path:string; abs:string; content:string; version:string; mode:number };

// Never read by path after validating a different handle. Recheck both ends of
// every read, cap the actual read, and reject binary, malformed or secret text.
export function readText(root: string, path: string, charge?: (n: number) => void): ProjectText {
  const { abs, st } = checked(root, path, false);
  const stamp = version(st);
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    requireSafe(version(fs.fstatSync(fd,{bigint:true})) === stamp);
    charge?.(Number(st.size));
    const buf = Buffer.alloc(Number(st.size));
    requireSafe(fs.readSync(fd, buf, 0, buf.length, 0) === buf.length &&
      version(fs.fstatSync(fd,{bigint:true})) === stamp && version(checked(root,path,false).st) === stamp);
    const content = buf.toString('utf8');
    safeText(content);
    return { path, abs, content, version:stamp, mode:Number(st.mode & 0o777n) };
  } finally { fs.closeSync(fd); }
}

export async function children(root:string, rel:string, count:()=>boolean) {
  const { abs, st } = checked(root, rel, true);
  const result: {path:string;directory:boolean}[] = [];
  const dir = await fs.promises.opendir(abs);
  for await (const item of dir) {
    if (!count()) break;
    const path = rel === '.' ? item.name : rel + '/' + item.name;
    if (!allowedName(item.name) || item.isSymbolicLink() || !(item.isDirectory() || item.isFile())) continue;
    const directory = item.isDirectory();
    if (!directory && !textFile.test(item.name)) continue;
    try {
      checked(root, path, directory);
      result.push({path,directory});
    } catch { /* never list inaccessible, linked or oversized entries */ }
  }
  requireSafe(identity(checked(root,rel,true).st) === identity(st));
  return result;
}

export function verifyText(root:string, before:ProjectText) {
  const current = readText(root,before.path);
  requireSafe(current.version === before.version && current.content === before.content);
}

// Office checkpoints do not store UTF-8 project text. Keep the exact old bytes
// locally under a stable per-file directory, independent of generated answers.
function backup(userData:string, root:string, before:ProjectText) {
  const home = join(userData,'revisions','project-text',digest(JSON.stringify([root,before.path])));
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  pinnedRoot(home);
  const file = join(home,digest(before.content) + '.bak');
  try { fs.writeFileSync(file,before.content,{flag:'wx',mode:0o600,flush:true}); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  const st = fs.lstatSync(file);
  requireSafe(st.isFile() && st.nlink === 1 && st.size === bytes(before.content) &&
    fs.readFileSync(file,'utf8') === before.content);
  const meta = join(home,'file.json');
  if (!fs.existsSync(meta)) fs.writeFileSync(meta, JSON.stringify({root,path:before.path}),{flag:'wx',mode:0o600});
}

// No await between final preimage check and replace. The old file is never
// opened for write, and the temporary sibling is not visible to project tools.
export function replaceText(userData:string, root:string, before:ProjectText, after:string) {
  safeText(after);
  requireSafe((before.mode & 0o200) && after.length && after !== before.content);
  verifyText(root,before);
  backup(userData,root,before);
  const temp = join(dirname(before.abs),'.tellurion-' + randomUUID());
  let created = false;
  try {
    const fd = fs.openSync(temp,'wx',0o600);
    created = true;
    try {
      fs.writeFileSync(fd,after);
      fs.fchmodSync(fd,before.mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    verifyText(root,before);
    requireSafe(fs.lstatSync(temp).isFile() && fs.readFileSync(temp,'utf8') === after);
    fs.renameSync(temp,before.abs);
    created = false;
  } finally {
    if (created) try { fs.unlinkSync(temp); } catch { /* no other cleanup targets */ }
  }
}
