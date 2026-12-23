// S344d: process-wide accounts store shared by the service hooks (`providers.accountEnv`) and
// the `accounts:*` IPC. Both observe the same FIFO queue so a change made in the settings page
// (add / remove / setActive) is picked up by the very next partner run without a restart.

import { createAccountsStore, type AccountsStore, type AccountsStoreOptions } from './store';

let current: { userDataPath: string; store: AccountsStore } | null = null;

/** Returns the shared store for this userData folder (created lazily on first use). */
export function sharedAccountsStore(
  userDataPath: string,
  options: Omit<AccountsStoreOptions, 'userDataPath'> = {},
): AccountsStore {
  if (current && current.userDataPath === userDataPath) return current.store;
  const store = createAccountsStore({ ...options, userDataPath });
  current = { userDataPath, store };
  return store;
}

/** Test helper: forget the cached store. */
export function resetSharedAccountsStore(): void {
  current = null;
}
