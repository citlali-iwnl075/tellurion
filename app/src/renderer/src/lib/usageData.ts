// Token page data from the local service (GET /v1/usage/daily), priced with data/prices.
// Without a service (browser preview) the page keeps its sample ledger.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { UsageRow } from '../../../../../protocol/index';
import { PARTNERS } from '@/mock/data';
import { onServiceEvent, serviceBridge, withRetry } from '@/lib/service';
import { recordsFromRows, type RowsToRecords } from '@/lib/usageRows';
import type { FxTable, Subscription, UsageRecord } from '@/lib/usage';
import { useSubscriptions } from '@/lib/subscriptions';
import { SAMPLE_FX, SAMPLE_SUBSCRIPTIONS, sampleUsage } from '@/mock/usage';

const PROVIDER_OF = new Map(PARTNERS.map((p) => [p.id, p.provider as string]));
export const providerOf = (partnerId: string) => PROVIDER_OF.get(partnerId) ?? null;

export type ServiceUsage =
  /** No service in this window: show the sample ledger. */
  | { live: false }
  /** data is null until the first read comes back; failed = the last read did not come back. */
  | { live: true; data: RowsToRecords | null; failed: boolean };

/** Usage recorded by the service, oldest day first. Re-read when a reply completes. */
export function useServiceUsage(fx: FxTable): ServiceUsage {
  const bridge = serviceBridge();
  const [rows, setRows] = useState<UsageRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  // Only the newest read may land: an older answer arriving late must not roll the numbers back.
  const gen = useRef(0);

  useEffect(() => {
    if (!bridge?.usage) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const mine = ++gen.current;
      void withRetry(() => bridge.usage!()).then((r) => {
        if (!alive || gen.current !== mine) return;
        // A failed read keeps what is shown; it never turns into zeros.
        if (r.ok) setRows(r.data.items);
        setFailed(!r.ok);
      });
    };
    // A finished run writes its usage; several often finish together, so read once after them.
    const off = onServiceEvent((e) => {
      if (e === 'reset' || (e.kind === 'activityChanged' && e.activity?.phase === 'completed')) {
        clearTimeout(timer);
        timer = setTimeout(load, 400);
      }
    });
    load();
    return () => {
      alive = false;
      clearTimeout(timer);
      off();
    };
  }, [bridge]);

  const data = useMemo(() => {
    if (!rows) return null;
    const sorted = [...rows].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    return recordsFromRows(sorted, providerOf, fx);
  }, [rows, fx]);

  return bridge?.usage ? { live: true, data, failed } : { live: false };
}

const NO_PLANS: Subscription[] = [];
const NO_ROWS: UsageRowRef[] = [];

export type UsageRowRef = RowsToRecords['unpricedRows'][number];

export interface Ledger {
  /** false in the browser preview (sample data). */
  live: boolean;
  /** Every recorded day, oldest first; empty while the first read is on its way. */
  records: UsageRecord[];
  /** Rows with tokens but no known price (the page filters them by month and partner). */
  unpricedRows: UsageRowRef[];
  /** DeepSeek rows the service could not place in peak or off-peak: priced off-peak for now. */
  estimatedRows: UsageRowRef[];
  /** The service did not answer the last read (what's shown may be old or empty). */
  failed: boolean;
  /** The user's plans; the real app starts with none picked. */
  subscriptions: Subscription[];
  /** What "back to default" returns to (the preview's sample plans; none in the real app). */
  defaults: Subscription[];
  fx: FxTable;
}

/** Usage records and subscriptions for the Token page and Home's payback ratio. */
export function useLedger(now: Date): Ledger {
  const usage = useServiceUsage(SAMPLE_FX);
  const sample = useMemo(() => (usage.live ? null : sampleUsage(now)), [usage.live, now]);
  const defaults = usage.live ? NO_PLANS : SAMPLE_SUBSCRIPTIONS;
  const subscriptions = useSubscriptions(defaults);
  return {
    live: usage.live,
    records: usage.live ? (usage.data?.records ?? []) : sample!,
    unpricedRows: usage.live ? (usage.data?.unpricedRows ?? NO_ROWS) : NO_ROWS,
    estimatedRows: usage.live ? (usage.data?.estimatedRows ?? NO_ROWS) : NO_ROWS,
    failed: usage.live && usage.failed,
    subscriptions,
    defaults,
    fx: SAMPLE_FX,
  };
}
