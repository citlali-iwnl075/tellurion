// S344d: the `providers.accountEnv` hook wired in service.ts. Kept in its own tiny module so
// the 多账号 dispatch behaviour (active account → env, 系统默认 → null, bad file → null) can be
// tested against a real accounts store without booting the whole service.

import type { AccountsStore } from './store';

export type AccountEnvHook = (partnerId: string) => Promise<Record<string, string> | null>;

/**
 * Reads the currently selected account for `claude` / `codex` on every run (no caching), so a
 * switch made in the settings page takes effect on the very next partner run.
 * Returns null for 系统默认 (activeId === null), other partner ids, or any read failure.
 */
export function makeAccountEnvHook(store: Pick<AccountsStore, 'activeEnv'>): AccountEnvHook {
  return async (partnerId: string) => {
    if (partnerId !== 'claude' && partnerId !== 'codex') return null;
    try {
      const result = await store.activeEnv(partnerId);
      return result.ok ? result.data : null;
    } catch {
      return null;
    }
  };
}
