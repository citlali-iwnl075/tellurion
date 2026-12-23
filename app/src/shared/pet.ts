import type { ApiBrand, QuotaRow } from '../../../protocol/index';

/** Public presentation only. Never forward message, question, approval or tool payloads. */
export interface PetAsk {
  channelId: string;
  id: string;
  partnerId: string;
  kind: 'approval' | 'question';
  category?: 'task_change' | 'duty_note';
}

export function samePetAsk(a: PetAsk, b: unknown): boolean {
  if (!b || typeof b !== 'object') return false;
  const ref = b as Partial<PetAsk>;
  return ref.channelId === a.channelId && ref.id === a.id && ref.kind === a.kind && ref.partnerId === a.partnerId;
}

export interface PetWork {
  partnerId: string;
  stage: 'message' | 'reply' | 'task' | 'revision' | 'private';
  number?: string;
  queued: number;
}

export interface Pulse {
  asks: number;
  inactive?: string[];
  working: string[];
  quota: QuotaRow[];
  waiting?: PetAsk[];
  work?: PetWork[];
  custom?: { id: string; name: string; brand?: ApiBrand }[];
}

export type PetDock = { left: boolean; top: number };
