import type { DirectActivity } from '../../../protocol/index';

/** Session-only additions to the desktop activity snapshot. Never part of the stored event. */
export interface WorkNote {
  at: number;
  type: 'file' | 'command' | 'tool';
  label: string;
  ended?: number;
}
export type TeamActivity = DirectActivity & { work?: WorkNote[] };
