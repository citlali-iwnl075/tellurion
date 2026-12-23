/** S424: renderer access to the Codex history choice (`window.tellurion.codexHistory`). */
import { useEffect, useRef, useState } from 'react';
import { host } from '@/lib/host';
import type { CodexHistoryBridge, CodexHistoryMode } from '../../../shared/codexHistory/types';

export type { CodexHistoryBridge, CodexHistoryMode } from '../../../shared/codexHistory/types';

let override: CodexHistoryBridge | null = null;

/** Test hook: inject a bridge instead of relying on `window.tellurion`. */
export function setCodexHistoryBridge(bridge: CodexHistoryBridge | null): void {
  override = bridge;
}

export function codexHistoryBridge(): CodexHistoryBridge | null {
  return override ?? host()?.codexHistory ?? null;
}

export interface CodexHistoryControl {
  /** `null` until the stored choice is known, so no option is shown as chosen by mistake. */
  mode: CodexHistoryMode | null;
  available: boolean;
  saving: boolean;
  failed: boolean;
  choose(next: CodexHistoryMode): void;
}

export function useCodexHistory(): CodexHistoryControl {
  const bridge = codexHistoryBridge();
  const [mode, setMode] = useState<CodexHistoryMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let current = true;
    void bridge
      .get()
      .then((result) => {
        if (current && result?.ok === true) setMode(result.mode);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [bridge]);

  const choose = (next: CodexHistoryMode): void => {
    if (!bridge || saving || next === mode) return;
    const before = mode;
    setMode(next);
    setSaving(true);
    setFailed(false);
    void bridge
      .set(next)
      .catch(() => null)
      .then((result) => {
        if (!alive.current) return;
        setSaving(false);
        if (result?.ok === true) setMode(result.mode);
        else {
          setMode(before);
          setFailed(true);
        }
      });
  };

  return { mode, available: bridge !== null, saving, failed, choose };
}
