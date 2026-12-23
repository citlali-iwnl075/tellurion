export type VoiceState = { id: string } & (
  | { phase: 'recording' | 'released' | 'transcribing' | 'cancelled' | 'unavailable' }
  | { phase: 'heard' | 'thinking' | 'draft' | 'disabled' | 'clarify' | 'stopped' | 'handoff'; text: string }
);
export interface VoiceApproval {
  id: string;
  resourceVersion: string;
  operation: 'desktop_click' | 'desktop_type';
  summary: string;
  expiresAt: number;
}
export type VoiceOutcome = 'done' | 'cancelled' | 'clarify' | 'unknown';
export interface VoiceControlBridge {
  /** Command bar only. */
  onState(cb: (state: VoiceState) => void): () => void;
  audio(id: string, wav: ArrayBuffer): Promise<boolean>;
  heard(id: string): Promise<boolean>;
  cancel(id: string): Promise<boolean>;
  /** Main window only. Fetch the frozen desktop_type preview via desktopControl.pendingInput. */
  onApproval(cb: (approval: VoiceApproval | null) => void): () => void;
  decide(id: string, resourceVersion: string, allow: boolean): Promise<boolean>;
  onOutcome(cb: (outcome: VoiceOutcome) => void): () => void;
}
