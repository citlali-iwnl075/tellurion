import { isAbsolute, relative } from 'node:path';
import type { Workspace, WorkspaceDirResult } from './workspace';

type Check = Pick<Workspace, 'validateDir'>;
type Choice = { expires: number; request?: string };
const picks = new WeakMap<object, Map<string, Choice>>();
const pickKey = (team: string | null, extra: boolean, path: string) => JSON.stringify([team, extra, path]);

// Retargeting a junction after selection must never change the approved directory.
// Also reject bidi controls which could disguise a different path on an approval card.
export function pinnedDirectory(ws: Check, raw: unknown): WorkspaceDirResult {
  if (typeof raw !== 'string' || !isAbsolute(raw) || /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(raw)) {
    return { ok: false, code: 'INVALID_DIR' };
  }
  const result = ws.validateDir(raw);
  if (result.ok && relative(raw, result.path) !== '') return { ok: false, code: 'INVALID_DIR' };
  return result;
}

// Only the native team picker calls this. A global settings pick or path from
// a chat is never a grant. Scope to the window, team and purpose of the pick.
export function rememberTeamPick(sender: object, team: string | null, extra: boolean, path: string) {
  const now = Date.now();
  const choices = picks.get(sender) ?? new Map<string, Choice>();
  for (const [key, entry] of choices) if (entry.expires <= now) choices.delete(key);
  const key = pickKey(team, extra, path);
  choices.delete(key);
  if (choices.size >= 64) choices.delete(choices.keys().next().value!);
  choices.set(key, { expires: now + 30 * 60_000 });
  picks.set(sender, choices);
}

type Current = { workspaceDir?: string | null; workspaceExtraDirs?: string[] };

export function checkTeamFolders(ws: Check, sender: object, team: string | null, request: string,
  dir: unknown, extras: unknown, current?: Current): { dir: string | null; extraDirs: string[] } {
  if (!Array.isArray(extras) || extras.length > 8 || (dir === null && extras.length)) throw Error('INVALID_DIR');
  const reserved: Choice[] = [];
  const seen: string[] = [];
  const check = (raw: unknown, extra: boolean): string => {
    const result = pinnedDirectory(ws, raw);
    if (!result.ok) throw Error(result.code);
    const path = result.path;
    if (seen.some(prior => relative(prior, path) === '')) throw Error('WORKSPACE_DUPLICATE');
    seen.push(path);
    const retained = extra ? current?.workspaceExtraDirs?.includes(path) : current?.workspaceDir === path;
    if (!retained) {
      const choice = picks.get(sender)?.get(pickKey(team, extra, path));
      if (!choice || choice.expires <= Date.now() || (choice.request && choice.request !== request)) {
        throw Error('WORKSPACE_RESELECT');
      }
      reserved.push(choice);
    }
    return path;
  };
  const selection = {
    dir: dir === null ? null : check(dir, false),
    extraDirs: Array.from(extras, path => check(path, true)),
  };
  // Identical retries may continue. Other saves, including after removal, need a fresh pick.
  for (const choice of reserved) choice.request = request;
  return selection;
}
