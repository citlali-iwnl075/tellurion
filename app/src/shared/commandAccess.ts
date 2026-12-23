export interface CommandScope {
  runId: string;
  channelId: string;
  partnerId: string;
}
export interface CommandState {
  active: CommandScope[];
  eligible: { id: string; resourceVersion: string }[];
}
