/**
 * S344d: renderer access to 多账号 (main/accounts/accountsIpc.ts).
 *
 * The bridge comes from `window.tellurion.accounts` (preload); tests can inject one with
 * `setAccountsBridge`. When no bridge exists (plain browser / phone shell) the settings card is
 * not offered. Also holds the pure id helpers used by the 「新增账号」 form.
 */
import { useCallback, useEffect, useState } from 'react';
import { host } from '@/lib/host';
import {
  ACCOUNT_ID_PATTERN,
  RESERVED_ACCOUNT_IDS,
  type AccountProvider,
  type AccountsBridge,
  type AccountsIpcResult,
  type AccountsSettings,
} from '../../../shared/accounts/types';

export type { AccountsBridge, AccountsIpcErrorCode, AccountsIpcResult } from '../../../shared/accounts/types';

const ID_MAX = 32;

let override: AccountsBridge | null = null;

/** S404: settings card and the quota notice show the same account; either one may change it. */
const watchers = new Set<(settings: AccountsSettings) => void>();
export function onAccountsChanged(fn: (settings: AccountsSettings) => void): () => void {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}
/** Tells every open view about the snapshot a change returned. */
export function announceAccounts(value: unknown): void {
  if (looksLikeSettings(value)) watchers.forEach((fn) => fn(value));
}

/** Test / story hook: inject a bridge instead of relying on `window.tellurion`. */
export function setAccountsBridge(bridge: AccountsBridge | null): void {
  override = bridge;
}

export function accountsBridge(): AccountsBridge | null {
  return override ?? host()?.accounts ?? null;
}

/**
 * Turns a display name into a lower-case ASCII slug usable as an account id.
 * Returns '' when nothing usable remains (e.g. a pure CJK name) or the slug is reserved.
 */
export function accountIdFromLabel(label: string): string {
  const slug = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, ID_MAX)
    .replace(/-+$/g, '');
  if (!slug || RESERVED_ACCOUNT_IDS.has(slug) || !ACCOUNT_ID_PATTERN.test(slug)) return '';
  return slug;
}

/**
 * Picks the id for a new account: the slug of its name when that is free, otherwise
 * `acc-<6 hex>` derived from `random` (injectable for deterministic tests).
 */
export function suggestAccountId(
  label: string,
  existing: readonly string[],
  random: () => number = Math.random,
): string {
  const taken = new Set(existing);
  const slug = accountIdFromLabel(label);
  if (slug && !taken.has(slug)) return slug;
  const start = Math.floor(random() * 0x1000000) & 0xffffff;
  for (let step = 0; step < 0x1000000; step++) {
    const candidate = `acc-${((start + step) & 0xffffff).toString(16).padStart(6, '0')}`;
    if (!taken.has(candidate)) return candidate;
  }
  return 'acc-000000';
}

function looksLikeSettings(value: unknown): value is AccountsSettings {
  return (
    !!value &&
    typeof value === 'object' &&
    'version' in value &&
    'root' in value &&
    'providers' in value
  );
}

export interface AccountsControl {
  /** True only when a bridge exists; the settings card is hidden otherwise. */
  available: boolean;
  /** Last known settings; `null` until the first successful read. */
  settings: AccountsSettings | null;
  add(provider: AccountProvider, input: { id: string; label: string }): Promise<AccountsIpcResult<AccountsSettings>>;
  remove(provider: AccountProvider, id: string): Promise<AccountsIpcResult<AccountsSettings>>;
  setLabel(provider: AccountProvider, id: string, label: string): Promise<AccountsIpcResult<AccountsSettings>>;
  setActive(provider: AccountProvider, id: string | null): Promise<AccountsIpcResult<AccountsSettings>>;
  login(provider: AccountProvider, id: string): Promise<AccountsIpcResult<null>>;
}

/** Reads the account settings once on mount; every mutation writes through the bridge and
 *  replaces the snapshot with the one the main process returns. */
export function useAccountsControl(): AccountsControl {
  const bridge = accountsBridge();
  const [settings, setSettings] = useState<AccountsSettings | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    const off = onAccountsChanged(setSettings);
    void bridge
      .read()
      .then((result) => {
        if (cancelled) return;
        if (result?.ok === true && looksLikeSettings(result.data)) setSettings(result.data);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      off();
    };
  }, [bridge]);

  const mutate = useCallback(
    async <T,>(call: (b: AccountsBridge) => Promise<AccountsIpcResult<T>>): Promise<AccountsIpcResult<T>> => {
      if (!bridge) return { ok: false, code: 'UNAVAILABLE' };
      try {
        const result = await call(bridge);
        if (result?.ok === true) announceAccounts(result.data);
        return result;
      } catch {
        return { ok: false, code: 'STORAGE' };
      }
    },
    [bridge],
  );

  const add = useCallback(
    (provider: AccountProvider, input: { id: string; label: string }) => mutate((b) => b.add(provider, input)),
    [mutate],
  );
  const remove = useCallback(
    (provider: AccountProvider, id: string) => mutate((b) => b.remove(provider, id)),
    [mutate],
  );
  const setLabel = useCallback(
    (provider: AccountProvider, id: string, label: string) => mutate((b) => b.setLabel(provider, id, label)),
    [mutate],
  );
  const setActive = useCallback(
    (provider: AccountProvider, id: string | null) => mutate((b) => b.setActive(provider, id)),
    [mutate],
  );
  const login = useCallback(
    (provider: AccountProvider, id: string) => mutate((b) => b.login(provider, id)),
    [mutate],
  );

  return { available: bridge !== null, settings, add, remove, setLabel, setActive, login };
}
