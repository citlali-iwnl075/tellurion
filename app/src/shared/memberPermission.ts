import { isApiToolPartner } from './toolDelivery/types';
import type { Channel, TeamMember } from '../../../protocol/index';
// Project approvals must render as plain text with the full destination visible.
export const PROJECT_SHARE = 'API · ';
export const PROJECT_EDIT = 'API ✎ ';
export const PROJECT_COMMAND = 'API ▸ ';
export const isProjectCard = (text:string) => text.startsWith(PROJECT_SHARE) || text.startsWith(PROJECT_EDIT) || text.startsWith(PROJECT_COMMAND);

export const permissionModes = ['ask','auto-edit','full-auto'] as const;
export type Permission = typeof permissionModes[number];
export type PermissionChoice = Permission | 'inherit';
export type Duration = 'none' | 'hour' | 'today' | 'always';

export function isPermission(value: unknown): value is Permission {
  return permissionModes.some(p => value === p);
}
export function validPermission(mode: unknown, duration: unknown): boolean {
  if (mode === 'full-auto') return duration === 'hour' || duration === 'today' || duration === 'always';
  return (mode === 'inherit' || mode === 'ask' || mode === 'auto-edit') && duration === 'none';
}
export function permissionFor(team: Pick<Channel,'filePolicy'>, member: TeamMember, now: number): Permission {
  if (member.permission == null) return team.filePolicy === 'auto-edit' ? 'auto-edit' : 'ask';
  if (member.permission === 'full-auto') {
    const expiry = member.permissionUntil;
    return expiry == null || (Number.isSafeInteger(expiry) && now < expiry) ? 'full-auto' : 'ask';
  }
  return member.permission === 'auto-edit' ? 'auto-edit' : 'ask';
}
export function workspaceAgent(id: string) {
  return id === 'claude' || id === 'codex' || isApiToolPartner(id);
}
