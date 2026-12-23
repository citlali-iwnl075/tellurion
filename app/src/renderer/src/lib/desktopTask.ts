// One-off "电脑任务": a message sent through main's desktop-control path instead of the normal send.
// Main asks the user before each action; a refusal, cancel or expiry fails the send and never falls
// back to a normal message. First stage: Windows, private columns of DeepSeek and custom API partners.

import type { Event } from '../../../../../protocol/index';
import type { Result } from '@/lib/service';
import type { DesktopControlSettings } from '@/lib/desktopControl';
import type { DemoSkillDraft, DesktopTrace, DesktopTraceReviewInput } from '../../../shared/control/desktopTrace';
import { isCustomPartnerId } from '@/lib/customPartners';
import { host } from '@/lib/host';

/** S214 B2/B3: the reviewed desktop trace kept in main-process memory and the skill draft made from it. */
export interface DesktopTraceBridge {
  lastTrace(channelId: string): Promise<Result<DesktopTrace | null>>;
  discardTrace(channelId: string): Promise<Result<boolean>>;
  draftSkill(channelId: string, review: DesktopTraceReviewInput): Promise<Result<DemoSkillDraft>>;
}

export interface DesktopTaskBridge extends Partial<DesktopTraceBridge> {
  send(channelId: string, requestId: string, text: string, draftRevision: number | null): Promise<Result<Event>>;
  /** Emergency stop for whatever the partners are doing on this computer; true when it stopped. */
  stop(): Promise<boolean>;
  pendingInput?(id: string, resourceVersion: string): Promise<{ text: string; expiresAt: number } | null>;
}

let override: DesktopTaskBridge | null | undefined;
let platformOverride: string | undefined;
/** Tests inject a fake (null = no bridge) and a platform; undefined goes back to the preload's. */
export function setDesktopTaskBridge(b: DesktopTaskBridge | null | undefined, platform?: string) {
  override = b;
  platformOverride = platform;
}

export function desktopTaskBridge(): DesktopTaskBridge | null {
  if (override !== undefined) return override;
  const b = host()?.desktopControl;
  if (!b || typeof b.send !== 'function' || typeof b.stop !== 'function') return null;
  return {
    send: b.send,
    stop: b.stop,
    ...(typeof b.pendingInput === 'function' ? { pendingInput: b.pendingInput } : {}),
    ...(typeof b.lastTrace === 'function' ? { lastTrace: b.lastTrace } : {}),
    ...(typeof b.discardTrace === 'function' ? { discardTrace: b.discardTrace } : {}),
    ...(typeof b.draftSkill === 'function' ? { draftSkill: b.draftSkill } : {}),
  };
}

/** API partners only for now: CLI partners and real mouse/keyboard input stay off until their own review. */
export const desktopTaskPartner = (partnerId: string) => partnerId === 'deepseek' || isCustomPartnerId(partnerId);

export function canSendDesktopTask(partnerId: string, settings: DesktopControlSettings, platform = platformOverride ?? host()?.platform): boolean {
  return settings.enabled && platform === 'win32' && desktopTaskPartner(partnerId) && desktopTaskBridge() !== null;
}
