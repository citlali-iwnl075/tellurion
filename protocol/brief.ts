import type { ResponderProvider, TeamResponder } from './index';

export type BriefHistory = {
  lastDate: string | null;
  lastAt: number | null;
  lastOutcome: 'ok' | 'empty' | 'failed' | null;
};
export type BriefConfig = { channelId: string; time: string; template: string; enabled: boolean };
export type DailyBrief = BriefConfig & Omit<BriefHistory,'lastOutcome'> & {
  revision: string;
  lastOutcome: BriefHistory['lastOutcome'] | 'running';
};
export type BriefChange = BriefConfig & {
  revision: string | null;
  remove: boolean;
  legacy?: BriefHistory;
};

// Dispatch-only. Neither the discussion nor the claim token is exposed over IPC.
export type BriefWork = {
  channelId: string;
  claimId: string;
  responder: TeamResponder;
  prompt: string;
  custom: boolean;
};
export type BriefFinish = { claimId: string; result: { provider: ResponderProvider; body: string } | null };
