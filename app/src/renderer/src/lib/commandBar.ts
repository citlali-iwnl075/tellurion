// S156 / #100: floating command bar window (`?window=command-bar`, main/commandBar.ts).
// Also hosts the settings-card hook that reads whether the global shortcut could be registered.

import { useEffect, useState } from 'react';
import type { BarSubmitResult, CommandBarState, CommandBarStateResult } from '../../../shared/control/commandBar';
import { host, windowKind } from './host';

export interface CommandBarBridge {
  /** Runs one bar line in the main process: "open / search" there, anything else goes to the current team. */
  submit(raw: string, channelId: string | null): Promise<BarSubmitResult>;
  hide(): Promise<{ ok: true; data: null } | { ok: false; code: string }>;
  /** Main sends this each time the shortcut shows the bar (clear the box and focus it again). */
  onOpened(listener: () => void): () => void;
}

/** Browser preview (`?window=command-bar` without Electron): a pretend bar for design review and screenshots. */
let previewBridge: CommandBarBridge | null = null;
export function setCommandBarBridge(bridge: CommandBarBridge | null): void {
  previewBridge = bridge;
}

export function commandBarBridge(): CommandBarBridge | undefined {
  const fromHost = host()?.commandBar;
  if (fromHost) return fromHost;
  return windowKind() === 'command-bar' ? previewBridge ?? undefined : undefined;
}

/**
 * Settings card: shortcut registration state of the floating command bar.
 * Re-read after every switch/shortcut change; null in a browser or when the preload is too old.
 */
export function useCommandBarState(enabled: boolean, shortcut: string): CommandBarState | null {
  const [state, setState] = useState<CommandBarState | null>(null);
  useEffect(() => {
    const bridge = host()?.desktopControl;
    if (!bridge?.commandBarState || !enabled) {
      setState(null);
      return;
    }
    let cancelled = false;
    const read = async () => {
      let result: CommandBarStateResult | null = null;
      try {
        result = await bridge.commandBarState!();
      } catch {
        result = null;
      }
      if (!cancelled) setState(result && result.ok ? result.data : null);
    };
    void read();
    return () => {
      cancelled = true;
    };
  }, [enabled, shortcut]);
  return state;
}
