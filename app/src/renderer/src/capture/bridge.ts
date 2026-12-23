// Bridge for the hidden capture page (`?window=remote-capture`). The preload only reports
// started / stopped / error and listens for the main process's stop command; main checks the
// sender (senderIs) and every method's argument count (exactly). Absent in a plain browser.

export interface CaptureBridge {
  started(): Promise<unknown>;
  stopped(): Promise<unknown>;
  error(message: string): Promise<unknown>;
  onStop(cb: () => void): () => void;
  /** S407: absent in an older preload; then no pictures leave the page. */
  frame?(id: number, data: Uint8Array, width: number, height: number): Promise<unknown>;
  onGrab?(cb: (ask: { id: number; width: number }) => void): () => void;
}

export type CaptureSourceMode = 'screen' | 'synthetic';

let override: CaptureBridge | null | undefined;

/** Test / preview seam: install a fake bridge (`undefined` restores the preload bridge). */
export function setCaptureBridge(bridge: CaptureBridge | null | undefined): void {
  override = bridge;
}

export function captureBridge(): CaptureBridge | null {
  if (override !== undefined) return override;
  const raw = (window as unknown as { tellurion?: { remoteCapture?: Partial<CaptureBridge> } }).tellurion?.remoteCapture;
  if (
    !raw ||
    typeof raw.started !== 'function' ||
    typeof raw.stopped !== 'function' ||
    typeof raw.error !== 'function' ||
    typeof raw.onStop !== 'function'
  ) {
    return null;
  }
  return raw as CaptureBridge;
}

/**
 * `source` query: production is the real screen (main answers getDisplayMedia with the primary
 * display only); `synthetic` draws a local canvas and calls canvas.captureStream (offline checks).
 */
export function captureSourceMode(search?: string): CaptureSourceMode | null {
  const query = search ?? (typeof location === 'undefined' ? '' : location.search);
  const sources = new URLSearchParams(query).getAll('source');
  const mode = sources[0];
  return sources.length === 1 && (mode === 'synthetic' || mode === 'screen') ? mode : null;
}
