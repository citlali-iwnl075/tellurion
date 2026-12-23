import type { ProviderJob } from './providers.mjs';

/** In-process tool set handed to the API tool loop (same shape as desktop control leases). */
export interface ApiToolSet {
  readonly stopped: boolean;
  tools(): readonly unknown[];
  run(calls: readonly unknown[], signal?: AbortSignal): Promise<unknown[]>;
  stop(): void;
}

/** Optional interjection queue drained before every round (mid-turn user lines). */
export interface ToolLoopSteer {
  accepting: boolean;
  drain(): string[];
}

export interface ToolLoopInput {
  job: ProviderJob;
  baseUrl: string;
  key?: string | null;
  model?: string | null;
  effort?: string | null;
  signal?: AbortSignal;
  tools: ApiToolSet;
  steer?: ToolLoopSteer | null;
  onPartial?: ((text: string) => void) | null;
}

export interface ToolLoopResult {
  text: string;
  model?: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
}

export const TOOL_INSTRUCTION: string;
export const MAX_TOOL_ROUNDS: number;
export const MAX_TOOL_CALLS: number;
export function userContent(job: ProviderJob): string;
export function runToolLoop(input: ToolLoopInput): Promise<ToolLoopResult>;
