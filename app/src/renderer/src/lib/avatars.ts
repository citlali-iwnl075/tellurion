// Optional AI娘 pictures for partner avatars. The desktop main process downloads and stores them
// (src/main/avatarStore.ts); here we only read them. Without a bridge (browser preview, tests)
// everyone keeps the coloured initial.

import { useEffect, useState } from 'react';

export type AvatarStyle = 'brand' | 'character';
export type AvatarForm = 'chibi' | 'adult';

export interface AvatarCredit {
  partnerId: string;
  form: AvatarForm;
  creators: string[];
  licence: string | null;
  workUrl: string;
}
export interface AvatarState {
  prefs: { style: AvatarStyle; form: AvatarForm };
  credits: AvatarCredit[];
}

export interface AvatarBridge {
  state(): Promise<AvatarState | null>;
  faces(): Promise<Record<string, string>>;
  full(partnerId: string): Promise<{ url: string; credit: AvatarCredit } | null>;
  setPrefs(prefs: Partial<AvatarState['prefs']>): Promise<AvatarState | null>;
  download(): Promise<{ state: AvatarState; failed: string[] } | null>;
  remove(): Promise<AvatarState | null>;
  onChanged(cb: () => void): () => void;
}

export const AVATAR_REPO_URL = 'https://github.com/shuaizenge/ai-girls';

let override: AvatarBridge | null | undefined;
/** Tests and the browser preview can plug in their own bridge. */
export function setAvatarBridge(b: AvatarBridge | null | undefined) {
  override = b;
  faces = {};
  loaded = false;
  notify();
}
export function avatarBridge(): AvatarBridge | null {
  if (override !== undefined) return override;
  const w = typeof window === 'undefined' ? undefined : (window as { tellurion?: { avatars?: AvatarBridge } }).tellurion;
  return w?.avatars ?? null;
}

// One shared copy of the faces: every badge on screen reads the same map.
let faces: Record<string, string> = {};
let loaded = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

async function refresh() {
  const b = avatarBridge();
  faces = b ? ((await b.faces().catch(() => ({}))) ?? {}) : {};
  loaded = true;
  notify();
}

let watching: (() => void) | null = null;
function ensureLoaded() {
  const b = avatarBridge();
  if (!b) return;
  if (!watching) watching = b.onChanged(() => void refresh());
  if (!loaded) {
    loaded = true;
    void refresh();
  }
}

/** Partner id → round face picture (data: URL); empty when the user keeps brand marks. */
export function useAvatarFaces(): Record<string, string> {
  const [, setTick] = useState(0);
  useEffect(() => {
    const l = () => setTick((n) => n + 1);
    listeners.add(l);
    ensureLoaded();
    return () => {
      listeners.delete(l);
    };
  }, []);
  return faces;
}
