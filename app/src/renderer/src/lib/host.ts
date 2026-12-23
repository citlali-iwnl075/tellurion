// What the Electron preload exposes. Absent in a plain browser (phone/tablet web view, screenshots, tests).

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Screen } from '@/components/Navigation';
import type { QuotaRow } from '../../../../../protocol/index';
import type { DesktopControlBridge } from '../../../shared/control/settings';
import type { NotifyBridge } from '../../../shared/notify/settings';
import type { ShareCardBridge } from '../../../shared/shareCard';
import type { ToolDeliveryBridge } from '../../../shared/toolDelivery/types';
import type { ClaudeUserSettingsBridge } from '../../../shared/claudeSettings/types';
import type { CodexHistoryBridge } from '../../../shared/codexHistory/types';
import type { MailCalendarBridge } from '../../../shared/mailCalendar/types';
import type { AboutMeBridge } from '../../../shared/aboutMe/types';
import type { AccountsBridge } from '../../../shared/accounts/types';
import type { SystemResourcesBridge } from '../../../shared/systemResources/types';
import type { RevisionBridge } from '../../../shared/revisions/types';
import type { DutyEnabledBridge } from '../../../shared/duty/types';
import type { DailyQuotaBridge } from '../../../shared/quota/dailyQuota';

import type { PetAsk, PetDock, Pulse as PetPulse } from '../../../shared/pet';

export interface Pulse extends Omit<PetPulse, 'quota'> {
  /** Observed subscription windows (older main processes send none). */
  quota?: QuotaRow[];
}

interface PetBridge {
  resize(width: number, height: number, capsule?: number): void;
  onDock?(cb: (dock: PetDock) => void): () => void;
  handle?(ref: PetAsk): void;
  onDecision?(cb: (ref: PetAsk) => void): () => void;
  drag(phase: 'start' | 'move' | 'end' | 'cancel'): void;
  open(screen: Screen): void;
  resetPosition?(reduced: boolean): void;
  setVisible(visible: boolean): void;
  isVisible(): Promise<boolean>;
  onVisibility(cb: (visible: boolean) => void): () => void;
}

interface HostBridge {
  voiceControl?: import('../../../shared/control/voiceControl').VoiceControlBridge;
  programUpdates?: import('../../../shared/programUpdates').ProgramBridge;
  updates?: import('../../../shared/updates').UpdateBridge;
  platform: string;
  isDesktop: boolean;
  onNavigate(cb: (screen: Screen) => void): () => void;
  /** Waiting-on-you count and working partner IDs, kept by main (no chat text). */
  pulse?(): Promise<Pulse | null>;
  onPulse?(cb: (pulse: Pulse) => void): () => void;
  pet: PetBridge;
  /** S485: a paired phone reads and changes the draft box through main. */
  draftBox?: import('../../../shared/phone/drafts').DraftBoxBridge;
  /** 电脑操控 settings kept by main (older preloads do not send it). */
  desktopControl?: DesktopControlBridge & Partial<import('./desktopTask').DesktopTaskBridge>;
  /** S154 (#113): progress notification switch + toast-click target (older preloads do not send it). */
  notify?: NotifyBridge;
  partnerHealth?: import('../../../shared/notify/partnerHealth').PartnerHealthBridge;
  /** Only in the remote strip window (`?window=remote-strip`); the main process checks the sender. */
  remoteStrip?: import('./remote').RemoteStripBridge;
  /** Only in the floating command bar window (`?window=command-bar`, S156 #100); main checks the sender. */
  commandBar?: import('./commandBar').CommandBarBridge;
  /** S162 (#42): share card save / copy bridge; the hidden render window (`?window=share-card`) also reads its payload. */
  shareCard?: ShareCardBridge;
  /** S192 (#124): per-partner tool delivery switches (older preloads / browser do not send it). */
  toolDelivery?: ToolDeliveryBridge;
  /** S221: "带上我自己的 Claude 设置" switch (older preloads / browser do not send it). */
  claudeUserSettings?: ClaudeUserSettingsBridge;
  /** S424: where Codex conversations are kept. */
  codexHistory?: CodexHistoryBridge;
  /** S424 (#115): mail and calendar. */
  mailCalendar?: MailCalendarBridge;
  /** S323「关于我」：自我介绍文字，只存在这台电脑 (older preloads / browser do not send it). */
  aboutMe?: AboutMeBridge;
  /** S344d 多账号：Claude / Codex 伙伴的 CLI 账号清单 (older preloads / browser do not send it). */
  accounts?: AccountsBridge;
  /** S348 系统资源：团队栏「系统资源」面板取数 (older preloads / browser do not send it). */
  systemResources?: SystemResourcesBridge;
  /** S239: "值班模型" master switch, default on (older preloads / browser do not send it). */
  dutyEnabled?: DutyEnabledBridge;
  /** S402: per-partner daily quota limit + today's usage (older preloads / browser do not send it). */
  dailyQuota?: DailyQuotaBridge;
  revisions?: RevisionBridge;
}

declare global {
  interface Window {
    tellurion?: HostBridge;
  }
}

export function host(): HostBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.tellurion;
}

/** Which window this page is: the main app, the desktop pet, the remote strip, the hidden capture page, the command bar or the hidden share-card renderer. */
export function windowKind(): 'main' | 'pet' | 'remote-strip' | 'remote-capture' | 'command-bar' | 'share-card' {
  const w = new URLSearchParams(location.search).get('window');
  return w === 'pet' || w === 'remote-strip' || w === 'remote-capture' || w === 'command-bar' || w === 'share-card' ? w : 'main';
}

const PET_KEY = 'tellurion.pet.visible';

/**
 * Pet on/off. On the desktop this drives the separate pet window; elsewhere the in-app floating pet.
 * Exposed for the Settings screen ("外观、头像与桌宠").
 */
export function usePetVisible(): [boolean, (visible: boolean) => void] {
  const bridge = host();
  const [visible, setState] = useState(() => (bridge ? true : localStorage.getItem(PET_KEY) !== 'false'));
  useEffect(() => {
    if (!bridge) return;
    void bridge.pet.isVisible().then(setState);
    return bridge.pet.onVisibility(setState);
  }, [bridge]);
  const set = (next: boolean) => {
    if (bridge) bridge.pet.setVisible(next);
    else localStorage.setItem(PET_KEY, String(next));
    setState(next);
  };
  return [visible, set];
}

// One listener for the whole window; every component reads the same pulse.
let pulse: Pulse | null = null;
let pulseStarted = false;
const pulseListeners = new Set<() => void>();
function subscribePulse(fn: () => void) {
  pulseListeners.add(fn);
  const bridge = host();
  if (!pulseStarted && bridge?.pulse && bridge.onPulse) {
    pulseStarted = true;
    const set = (p: Pulse) => {
      pulse = p;
      pulseListeners.forEach((l) => l());
    };
    bridge.onPulse(set);
    void bridge.pulse().then((p) => {
      if (p && !pulse) set(p);
    });
  }
  return () => pulseListeners.delete(fn);
}

/** What main counted (desktop app); null in a browser or before the first read. */
export function usePulse(): Pulse | null {
  return useSyncExternalStore(subscribePulse, () => pulse, () => null);
}
