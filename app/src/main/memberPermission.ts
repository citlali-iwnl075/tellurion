import type { LocalClient } from '../../../protocol/local.mjs';
import { permissionFor, workspaceAgent } from '../shared/memberPermission';

interface Scope { channelId: string; root: string; partnerId: string }
const ask = { edit: false, until: 0 };

// Re-read for each action, even on a long-running CLI. A model, job payload or
// renderer-supplied time cannot raise the mode. Do not cache on error or expiry.
export async function memberPermission(client: () => Pick<LocalClient,'request'> | null, scope: Scope) {
  const c = client();
  if (!c || !scope.root || !workspaceAgent(scope.partnerId)) return ask;
  try {
    const { items } = await c.request('/v1/channels');
    const ch = items.find(m => m.id === scope.channelId);
    if (!ch || c !== client() || ch.archived || ch.workspaceDir !== scope.root ||
        (ch.kind === 'direct' && ch.partnerId !== scope.partnerId)) return ask;
    const member = ch.members?.find(m => m.partnerId === scope.partnerId);
    if (!member) return ask;
    const mode = permissionFor(ch, member, Date.now());
    return {
      edit: mode !== 'ask',
      until: mode === 'full-auto' ? member.permissionUntil ?? Number.MAX_SAFE_INTEGER : 0,
    };
  } catch {
    return ask;
  }
}
