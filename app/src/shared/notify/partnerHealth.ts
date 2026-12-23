/** S468. Evidence is local and passive. Unknown never means connected. */
export type PartnerHealthState = 'ok' | 'signedOut' | 'missing' | 'exhausted' | 'failed' | 'unknown';
export type PartnerHealthRow = {
  partnerId: string;
  name: string;
  state: PartnerHealthState;
  evidence: 'reply' | 'login' | 'program' | 'quota' | 'run' | 'none';
};
export type PartnerReportItem = {
  partnerId: string;
  name: string;
  kind: 'worse' | 'recovered' | 'finished' | 'stuck';
  state: PartnerHealthState;
  channelId?: string;
  channelName?: string;
};
export type PartnerReport = { id: string; at: number; text: string; items: PartnerReportItem[] };
export type PartnerHealth = { checkedAt: number; rows: PartnerHealthRow[] };
export interface PartnerHealthBridge {
  /** No network probes. Null when the local service is unavailable. */
  viewing?(channelId: string | null): void;
  check(): Promise<PartnerHealth | null>;
  onChange(cb: (health: PartnerHealth | null) => void): () => void;
  /** Live only, for the focused main window. Do not replay on mount. */
  onReport(cb: (report: PartnerReport) => void): () => void;
}
