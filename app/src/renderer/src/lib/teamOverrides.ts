// Team-only model / thinking-level overrides, stored in the local service so every device sees
// the same thing. Without a service (browser preview, tests) they stay in localStorage.

import { useEffect } from 'react';
import type { Effort } from '@/mock/data';
import { getTeamOverride, replaceTeamOverride, setTeamOverride, setTeamOverrideWriter, type PartnerOverride } from '@/lib/partnerSettings';
import { onServiceEvent, serviceBridge, withRetry } from '@/lib/service';

const revisions = new Map<string, number>();
const key = (teamId: string, partnerId: string) => `${teamId}/${partnerId}`;

/** Read the service's value into the local store. Returns false when the service has no such member. */
export async function pullOverride(teamId: string, partnerId: string): Promise<boolean> {
  const bridge = serviceBridge();
  if (!bridge) return false;
  const res = await bridge.override(teamId, partnerId);
  if (!res.ok) return false;
  revisions.set(key(teamId, partnerId), res.data.revision);
  replaceTeamOverride(teamId, partnerId, {
    model: res.data.model ?? undefined,
    effort: (res.data.effort as Effort | null) ?? undefined,
  });
  return true;
}

/** Apply locally at once, then write to the service; on a revision conflict take theirs and re-apply ours. */
export async function pushOverride(teamId: string, partnerId: string, patch: PartnerOverride): Promise<void> {
  setTeamOverride(teamId, partnerId, patch);
  const bridge = serviceBridge();
  if (!bridge) return;
  const k = key(teamId, partnerId);
  if (!revisions.has(k)) {
    const known = await pullOverride(teamId, partnerId);
    setTeamOverride(teamId, partnerId, patch); // the pull replaced our optimistic value
    if (!known) return; // not a team the service knows: keep it local
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const value = { ...getTeamOverride(teamId, partnerId), ...patch };
    const requestId = crypto.randomUUID();
    const rev = revisions.get(k) ?? 0;
    const res = await withRetry(() => bridge.setOverride(teamId, partnerId, requestId, value.model ?? null, value.effort ?? null, rev));
    if (res.ok) {
      revisions.set(k, res.data.version);
      return;
    }
    if (res.code !== 'REVISION_CONFLICT') return;
    await pullOverride(teamId, partnerId);
    setTeamOverride(teamId, partnerId, patch);
  }
}

setTeamOverrideWriter((teamId, partnerId, patch) => void pushOverride(teamId, partnerId, patch));

/** Keep a team's overrides in step with the service (other devices included). */
export function useTeamOverrideSync(teamId: string, partnerIds: string[]) {
  const ids = partnerIds.join(',');
  useEffect(() => {
    if (!serviceBridge()) return;
    const list = ids.split(',').filter(Boolean);
    const pullAll = () => list.forEach((id) => void pullOverride(teamId, id));
    pullAll();
    return onServiceEvent((e) => {
      if (e === 'reset') return pullAll();
      if (e.kind === 'overrideChanged' && e.entityId === teamId && e.partnerId && list.includes(e.partnerId)) {
        void pullOverride(teamId, e.partnerId);
      }
    });
  }, [teamId, ids]);
}
