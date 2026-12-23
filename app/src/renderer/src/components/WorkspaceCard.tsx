// S148: settings card for the global working folder (main's workspace root). New teams without
// their own folder are created under it. The main process opens the picker and validates the
// folder; this card only shows the path in effect, 「更换」「恢复默认」 and one short error line.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { workspaceBridge, workspaceErrorKey, type WorkspaceRootInfo } from '@/lib/workspace';

export function WorkspaceCard() {
  const { t } = useI18n();
  const bridge = workspaceBridge();
  const [info, setInfo] = useState<WorkspaceRootInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    if (!bridge) return;
    try {
      const res = await bridge.info();
      if (!alive.current) return;
      if (res.ok) setInfo(res.data);
      else setError(res.code);
    } catch {
      if (alive.current) setError('FAILED');
    }
  }, [bridge]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  if (!bridge) return null;

  const change = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const picked = await bridge.pickFolder();
      if (!alive.current) return;
      if (!picked.ok) {
        setError(picked.code);
        return;
      }
      if (picked.data === null) return; // cancelled
      const res = await bridge.setRoot(picked.data);
      if (!alive.current) return;
      if (res.ok) setInfo(res.data);
      else setError(res.code);
    } catch {
      if (alive.current) setError('FAILED');
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const reset = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.setRoot(null);
      if (!alive.current) return;
      if (res.ok) setInfo(res.data);
      else setError(res.code);
    } catch {
      if (alive.current) setError('FAILED');
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <section className="card skills-card ws-card" aria-labelledby="settings-ws-title">
      <div className="s-card-head">
        <h2 className="s-card-title" id="settings-ws-title">
          {t('workspace.title')}
        </h2>
        <div className="ws-actions">
          <button type="button" className="btn sm" disabled={busy || !info} onClick={() => void change()}>
            {t('workspace.change')}
          </button>
          <button type="button" className="btn ghost sm" disabled={busy || !info || !info.custom} onClick={() => void reset()}>
            {t('workspace.reset')}
          </button>
        </div>
      </div>
      <p className="skills-hint">{t('workspace.hint')}</p>
      {info ? (
        <div className="ws-current">
          <div className="ws-path" title={info.path}>
            {info.path}
          </div>
          {info.fallback ? <div className="ws-fallback">{t('workspace.fallback')}</div> : null}
        </div>
      ) : null}
      {error ? (
        <div className="skills-status" role="alert">
          <span className="composer-error">{t(workspaceErrorKey(error))}</span>
        </div>
      ) : null}
    </section>
  );
}
