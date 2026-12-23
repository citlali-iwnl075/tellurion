import type { LocalClient } from '../../../protocol/local.mjs';
import type { Partner, SetPartnerAccess } from '../../../protocol/index';
import { supportsAcp } from '../../../protocol/acpAgents.mjs';
import { customId } from '../../../protocol/apiEndpoint.mjs';

export function validAccessChange(value: unknown): value is SetPartnerAccess {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4) return false;
  const { partnerId, state, requestId, expectedSeq } = value as Record<string, unknown>;
  return typeof partnerId === 'string' && (['claude', 'codex', 'gemini', 'deepseek'].includes(partnerId) || supportsAcp(partnerId) || customId(partnerId)) &&
    (state === 'active' || state === 'paused' || state === 'removed') &&
    typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(requestId) &&
    typeof expectedSeq === 'number' && Number.isSafeInteger(expectedSeq) && expectedSeq >= 0;
}

/** Regular jobs are guarded in SQLite. Standalone calls (duty, brief, progress,
 * summary and skill drafts) have no run row, so also guard their lifetime here. */
export function createPartnerAccess(current: () => LocalClient | null) {
  const changing = new Set<string>();
  const calls = new Map<string, number>();
  return {
    async change(client: LocalClient, change: SetPartnerAccess) {
      const id = change.partnerId;
      if (changing.has(id) || calls.has(id)) throw Object.assign(new Error('PARTNER_BUSY'), { status: 409 });
      changing.add(id);
      try {
        return await client.request('/v1/partners/access', 'POST', change);
      } finally {
        changing.delete(id);
      }
    },
    async activeIds() {
      const c = current();
      if (!c) return new Set<string>();
      const page = await c.request('/v1/partners');
      if (current() !== c) return new Set<string>();
      return new Set(page.items.map(p => p.id).filter(id => !changing.has(id)));
    },
    async run<T>(id: string, invoke: (partner: Partner) => Promise<T>): Promise<T> {
      const c = current();
      if (!c || changing.has(id)) throw new Error('NO_PROVIDER');
      calls.set(id, (calls.get(id) ?? 0) + 1);
      try {
        const page = await c.request('/v1/partners');
        const partner = page.items.find(p => p.id === id);
        if (current() !== c || !partner) throw new Error('NO_PROVIDER');
        return await invoke(partner);
      } finally {
        const n = calls.get(id)! - 1;
        if (n) calls.set(id, n);
        else calls.delete(id);
      }
    },
  };
}
