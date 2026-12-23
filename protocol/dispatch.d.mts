import type { Providers } from './local.mjs';

export type DispatchRequest = (path: string, method?: string, body?: unknown) => Promise<any>;

export interface DispatchEventStream {
  readonly readyState: number;
  addEventListener(type: string, listener: (event?: unknown) => void, options?: { once?: boolean }): void;
  close(): void;
}

export type DispatchSubscribe = (initialSeq: number, onEvent: (event: unknown) => void) => DispatchEventStream;

export function startDispatch(
  request: DispatchRequest,
  subscribe: DispatchSubscribe,
  profile: string,
  providers: Providers,
  initialSeq?: number,
  control?: ((job: unknown, signal: AbortSignal) => unknown) | null,
  runner?: string | null,
  hooks?: Record<string, unknown>,
): () => void;
