/**
 * S181 (#20): remember which file-collision groups have already been announced, per channel,
 * so the notice above the feed is shown once per group and a dismissed one never comes back.
 * Stored locally only; nothing here leaves the machine.
 */

const KEY = 'tellurion.collisionSeen';
const MAX_PER_TEAM = 100;

export const COLLISION_SEEN_KEY = KEY;

export interface CollisionLike {
  path: string;
  partnerIds: string[];
}

/** Same file + same partners = one group; partner order does not matter. */
export function collisionGroupKey(c: CollisionLike): string {
  return `${c.path}|${[...(c.partnerIds ?? [])].sort().join(',')}`;
}

type Store = Record<string, string[]>;

function read(): Store {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Store = {};
    for (const [teamId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(value)) out[teamId] = value.filter((x): x is string => typeof x === 'string');
    }
    return out;
  } catch {
    return {};
  }
}

export function loadSeenCollisions(teamId: string): Set<string> {
  return new Set(read()[teamId] ?? []);
}

export function rememberSeenCollisions(teamId: string, keys: Iterable<string>): void {
  const added = [...keys];
  if (added.length === 0) return;
  try {
    const all = read();
    const cur = new Set(all[teamId] ?? []);
    let changed = false;
    for (const k of added) {
      if (!cur.has(k)) {
        cur.add(k);
        changed = true;
      }
    }
    if (!changed) return;
    all[teamId] = [...cur].slice(-MAX_PER_TEAM);
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage unavailable (quota / privacy mode): the in-memory ref still prevents repeats this session.
  }
}
