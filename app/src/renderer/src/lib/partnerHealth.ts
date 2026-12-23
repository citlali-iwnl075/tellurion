// S468: renderer side of the passive partner check (protocol/partner-health.md). Main judges the state
// from what already happened; nothing here sends a message or loads a model.
import { useEffect, useState } from 'react';
import type { PartnerHealth, PartnerHealthBridge } from '../../../shared/notify/partnerHealth';
import { host } from '@/lib/host';

let override: PartnerHealthBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setPartnerHealthBridge(b: PartnerHealthBridge | null) { override = b; }
export function partnerHealthBridge(): PartnerHealthBridge | null {
  return override ?? host()?.partnerHealth ?? null;
}

/** Null until the first answer, and again whenever the local service cannot be reached. */
export function usePartnerHealth(): PartnerHealth | null {
  const bridge = partnerHealthBridge();
  const [health, setHealth] = useState<PartnerHealth | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    // An event that lands while the first read is in flight is newer than that read.
    let heard = false;
    const off = bridge.onChange(next => { heard = true; setHealth(next); });
    void bridge.check().catch(() => null).then(next => { if (live && !heard) setHealth(next); });
    return () => { live = false; off(); };
  }, [bridge]);
  return bridge ? health : null;
}
