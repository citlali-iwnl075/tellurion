/**
 * S192 (#124): renderer access to the per-partner tool delivery switches.
 * The bridge comes from `window.tellurion.toolDelivery` (preload); tests can inject one with
 * `setToolDeliveryBridge` because jsdom has no preload.
 */
import { host } from '@/lib/host';
import type { ToolDeliveryBridge } from '../../../shared/toolDelivery/types';

export type { ToolDeliveryBridge } from '../../../shared/toolDelivery/types';

let override: ToolDeliveryBridge | null = null;

/** Tests only: force a bridge (pass null to restore the real preload bridge). */
export function setToolDeliveryBridge(bridge: ToolDeliveryBridge | null): void {
  override = bridge;
}

/** The tool delivery bridge, or null in a plain browser / when the preload predates S192. */
export function toolDeliveryBridge(): ToolDeliveryBridge | null {
  return override ?? host()?.toolDelivery ?? null;
}
