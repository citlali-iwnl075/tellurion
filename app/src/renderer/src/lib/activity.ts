// Reading a partner's run (DirectActivity) for people: step names and why a run stopped.
// The service only reports `provider.*` steps (protocol/README.md, "providers").

import type { DirectActivity, Message } from '../../../../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';

export type FailureReason =
  | 'notConfigured'
  | 'trustRequired'
  | 'badModel'
  | 'timeout'
  | 'ultracodeUnavailable'
  | 'workspaceMissing'
  | 'workspaceInvalid'
  | 'workspaceTimeout';
const REASONS: FailureReason[] = [
  'notConfigured',
  'trustRequired',
  'badModel',
  'timeout',
  'ultracodeUnavailable',
  'workspaceMissing',
  'workspaceInvalid',
  'workspaceTimeout',
];

const STEP_KEYS: Record<string, MessageKey> = {
  'provider.request': 'parallel.step.request',
  'provider.reply': 'parallel.step.reply',
  'provider.signedOut': 'parallel.step.failed',
  'provider.failed': 'parallel.step.failed',
  'provider.interrupted': 'parallel.step.interrupted',
  'interrupted.user': 'interrupted.why.user',
  'interrupted.team': 'interrupted.why.team',
  'interrupted.chain': 'interrupted.why.chain',
  'interrupted.restart': 'interrupted.why.restart',
  'interrupted.connection': 'interrupted.why.connection',
  'interrupted.removed': 'interrupted.why.removed',
  'provider.notConfigured': 'parallel.step.notConfigured',
  'provider.trustRequired': 'parallel.step.trustRequired',
  'provider.badModel': 'parallel.step.badModel',
  'provider.timeout': 'parallel.step.timeout',
  'provider.ultracodeUnavailable': 'parallel.step.ultracodeUnavailable',
  'provider.workspaceMissing': 'parallel.step.workspaceMissing',
  'provider.workspaceInvalid': 'parallel.step.workspaceInvalid',
  'provider.workspaceTimeout': 'parallel.step.workspaceTimeout',
  'provider.userNote': 'parallel.step.userNote',
  'revision.saved': 'parallel.step.revisionSaved',
  'revision.partial': 'parallel.step.revisionPartial',
  'revision.blocked': 'parallel.step.revisionBlocked',
};

/** S410: why an interrupted run stopped. The service writes it as the last `interrupted.*` step. */
export type InterruptReason = 'user' | 'team' | 'chain' | 'restart' | 'connection' | 'removed' | 'unknown';
const INTERRUPTS: InterruptReason[] = ['user', 'team', 'chain', 'restart', 'connection', 'removed'];

export function interruptReason(activity: Pick<DirectActivity, 'steps'>): InterruptReason {
  for (let i = activity.steps.length - 1; i >= 0; i -= 1) {
    const step = activity.steps[i];
    if (step.startsWith('interrupted.')) {
      const reason = step.slice('interrupted.'.length) as InterruptReason;
      return INTERRUPTS.includes(reason) ? reason : 'unknown';
    }
  }
  return 'unknown';
}

/** Someone chose to stop it (or removed the partner), so carrying on is not offered. */
export function interruptedByPerson(reason: InterruptReason): boolean {
  return reason === 'user' || reason === 'team' || reason === 'chain' || reason === 'removed';
}

/** i18n key for a failure reason; the three workspace reasons use snake_case keys. */
export function failureKey(reason: FailureReason): MessageKey {
  if (reason === 'workspaceMissing') return 'parallel.why.workspace_missing';
  if (reason === 'workspaceInvalid') return 'parallel.why.workspace_invalid';
  if (reason === 'workspaceTimeout') return 'parallel.why.workspace_timeout';
  return `parallel.why.${reason}` as MessageKey;
}

/** i18n key for a known step, or null to show the step as the service wrote it. */
export function stepKey(step: string): MessageKey | null {
  return STEP_KEYS[step] ?? null;
}

/** Why the last run failed, when the user can do something about it; null otherwise. */
export function failureReason(activity: DirectActivity | null): FailureReason | null {
  if (!activity || activity.phase !== 'failed') return null;
  const last = activity.steps[activity.steps.length - 1] ?? '';
  const reason = last.startsWith('provider.') ? last.slice('provider.'.length) : '';
  return (REASONS as string[]).includes(reason) ? (reason as FailureReason) : null;
}

/**
 * S160a (#16): the partial reply an interrupted run had already written, or null when it
 * produced no text. The service writes that reply right after the message that started the
 * run; when the start message is not in the loaded page the run counts as having written
 * nothing (so callers fall back to the neutral note).
 */
export function interruptedReplyOf(
  activity: DirectActivity | null | undefined,
  messages: Message[],
  authorId?: string,
): Message | null {
  if (!activity || activity.phase !== 'interrupted' || !activity.messageId) return null;
  const at = messages.findIndex((m) => m.id === activity.messageId);
  if (at < 0) return null;
  for (let i = at + 1; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.interrupted && (!authorId || m.authorId === authorId)) return m;
  }
  return null;
}
