// The user's own name and avatar, shown in the Home greeting and on their chat lines so their
// messages are easy to tell from the partners'. Kept on this computer (localStorage).

import { useSyncExternalStore } from 'react';
import { host } from '@/lib/host';
import { USER } from '@/mock/data';

export interface Profile {
  /** Empty = not set yet. */
  name: string;
  /** A small square picture (data: URL), or null for the initial on a dark tile. */
  avatar: string | null;
}

const KEY = 'tellurion.profile';
export const NAME_MAX = 20;
const listeners = new Set<() => void>();
let cache: Profile | null = null;

function clean(v: unknown): Profile | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { name?: unknown; avatar?: unknown };
  if (typeof o.name !== 'string') return null;
  const avatar = typeof o.avatar === 'string' && o.avatar.startsWith('data:image/') ? o.avatar : null;
  return { name: [...o.name.trim()].slice(0, NAME_MAX).join(''), avatar };
}

function read(): Profile {
  if (cache) return cache;
  try {
    const saved = clean(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
    if (saved) return (cache = saved);
  } catch {
    // Unreadable: start over.
  }
  // The browser preview keeps its sample person; the real app starts without a name.
  return (cache = host() ? { name: '', avatar: null } : { name: USER.name, avatar: null });
}

export function setProfile(p: Profile) {
  cache = clean(p) ?? { name: '', avatar: null };
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // Storage full (a large picture): it still applies until the app restarts.
  }
  listeners.forEach((fn) => fn());
}

/** Tests start from scratch. */
export function resetProfile() {
  cache = null;
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export function useProfile(): Profile {
  return useSyncExternalStore(subscribe, read);
}

/** First character of the name for the text avatar. */
export function initialOf(name: string, fallback: string): string {
  return [...(name || fallback)][0] ?? '?';
}

/** Shrinks a picture the user picked to a 128 px square (centre crop) as a JPEG data URL. */
export async function squareAvatar(file: File, size = 128): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('BAD_IMAGE'));
      el.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    if (!side) throw new Error('BAD_IMAGE');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('BAD_IMAGE');
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    URL.revokeObjectURL(url);
  }
}
