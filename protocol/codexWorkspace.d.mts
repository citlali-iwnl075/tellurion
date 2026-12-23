export const codexWorkspaceArgs: readonly string[];

export function codexHistoryFingerprint(role: string, text: string): string;
export function codexHistoryMessages(
  history: unknown
): Array<{ role: 'user' | 'assistant'; text: string }>;
export function codexHistoryInjections(
  messages: Array<{ role: 'user' | 'assistant'; text: string }>,
  fingerprint: string | null,
  boundary: string | null,
  answer?: string
): Array<{ role: 'user' | 'assistant'; text: string }>;

export function runCodexWorkspace(args: Record<string, unknown>): Promise<unknown>;
export function runCodexRetained(args: Record<string, unknown>): Promise<unknown>;
