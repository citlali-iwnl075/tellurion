import { useMemo } from 'react';
import { PARTNERS } from '@/mock/data';
import { useLedger } from '@/lib/usageData';
import { dayKey, summarize } from '@/lib/usage';

/** This month's subscription payback ratio, same maths as the Token page (null when nothing is paid). */
export function useMonthlyRatio(): number | null {
  const now = useMemo(() => new Date(), []);
  const { records, subscriptions, fx } = useLedger(now);
  return useMemo(() => {
    const prefix = dayKey(now).slice(0, 7);
    const month = records.filter((r) => r.day.startsWith(prefix));
    const api = new Set(PARTNERS.filter((p) => p.connection === 'api').map((p) => p.id));
    // The ratio does not depend on the display currency.
    return summarize(month, subscriptions, PARTNERS.map((p) => p.id), api, 'USD', fx,
      { records, today: dayKey(now), back: 0 }).ratio;
  }, [now, records, subscriptions, fx]);
}
