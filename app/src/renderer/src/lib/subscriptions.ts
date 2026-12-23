// What the user actually pays per subscription, editable on the Token page.
// Stored locally until the service owns it (batch 4).

import { useSyncExternalStore } from 'react';
import { validDay, type Money, type Subscription } from '@/lib/usage';

const KEY = 'tellurion.subscriptionPaid';

/** What the user picked for one partner. Older saves held only the Money. */
interface Choice {
  plan?: string;
  paid: Money;
  since?: string;
}
type Choices = Record<string, Choice>;

const listeners = new Set<() => void>();
let cache: { raw: string | null; value: Choices } = { raw: null, value: {} };

function isMoney(v: unknown): v is Money {
  return !!v && typeof (v as Money).amount === 'number' && typeof (v as Money).currency === 'string';
}

function read(): Choices {
  const raw = localStorage.getItem(KEY);
  if (raw !== cache.raw) {
    const value: Choices = {};
    try {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      for (const [id, v] of Object.entries(parsed)) {
        if (isMoney(v)) value[id] = { paid: v };
        else if (v && isMoney((v as Choice).paid)) {
          const plan = (v as Choice).plan;
          const since = (v as Choice).since;
          value[id] = {
            ...(typeof plan === 'string' && plan ? { plan } : {}),
            paid: (v as Choice).paid,
            ...(validDay(since) ? { since } : {}),
          };
        }
      }
    } catch {
      // A broken save means nothing was picked.
    }
    cache = { raw, value };
  }
  return cache.value;
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  // Other windows (the desktop pet) write the same localStorage; the 'storage' event tells us.
  window.addEventListener('storage', fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener('storage', fn);
  };
}

/** Save a partner's plan and monthly fee; null forgets it (back to the default, or no plan). */
export function setSubscription(partnerId: string, choice: Choice | null) {
  const next = { ...read() };
  if (choice) next[partnerId] = choice;
  else delete next[partnerId];
  localStorage.setItem(KEY, JSON.stringify(next));
  listeners.forEach((fn) => fn());
}

/** Change only the fee, keeping the plan. */
export function setPaid(partnerId: string, paid: Money | null) {
  const cur = read()[partnerId];
  setSubscription(partnerId, paid ? { ...(cur?.plan ? { plan: cur.plan } : {}), paid, ...(cur?.since ? { since: cur.since } : {}) } : null);
}

/**
 * Subscriptions after the user's own picks: defaults (the preview's sample; none in the real
 * app) overridden per partner, plus partners the user set up who have no default.
 */
export function useSubscriptions(defaults: Subscription[]): Subscription[] {
  const choices = useSyncExternalStore(subscribe, read, read);
  // Entering 0 means "I don't pay for this one" (family plan, gift): value only, no ratio.
  const apply = (base: Subscription | undefined, partnerId: string, c: Choice): Subscription => ({
    partnerId,
    plan: c.plan ?? base?.plan ?? '',
    paid: c.paid,
    shared: c.paid.amount === 0,
    ...(c.since ? { since: c.since } : {}),
  });
  const out = defaults.map((s) => (choices[s.partnerId] ? apply(s, s.partnerId, choices[s.partnerId]!) : s));
  for (const [id, c] of Object.entries(choices)) if (!defaults.some((d) => d.partnerId === id)) out.push(apply(undefined, id, c));
  return out;
}
