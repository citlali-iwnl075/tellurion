import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useI18n } from '@/i18n';
import { providerBridge, type DispatchState } from '@/lib/providers';

type DispatchView = {
  state: DispatchState | null;
  failed: boolean;
  busy: boolean;
  save: (enabled: boolean) => Promise<void>;
  reload: () => void;
};

const DispatchContext = createContext<DispatchView | null>(null);

/** One snapshot for all screens. Changing the preference never changes the active service. */
export function DispatchScope({ children }: { children: ReactNode }) {
  const bridge = providerBridge();
  const read = bridge?.dispatchState;
  const change = bridge?.setDispatchNextStart;
  const [state, setState] = useState<DispatchState | null | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!read) return;
    let active = true;
    setFailed(false);
    void read().then((result) => {
      if (!active) return;
      if (result.ok) setState(result.data);
      else setFailed(true);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [read, revision]);
  const save = async (enabled: boolean) => {
    if (!state || busy || !change) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await change(enabled);
      if (result.ok && result.data) setState(result.data);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const view: DispatchView | null = read && state !== null
    ? { state: state ?? null, failed, busy, save, reload: () => setRevision(v => v + 1) }
    : null;
  return <DispatchContext.Provider value={view}>{children}</DispatchContext.Provider>;
}

export function useDispatchBlocked() {
  const view = useContext(DispatchContext);
  return view !== null && !view.state?.active;
}

export function useDispatchVisible() {
  return useContext(DispatchContext) !== null;
}

export function DispatchNotice({ open }: { open: () => void }) {
  const { t } = useI18n();
  const view = useContext(DispatchContext);
  if (!view || (!view.state && !view.failed) || (view.state?.active && view.state.next)) return null;
  const key = !view.state ? 'dispatch.error' : view.state.active ? 'dispatch.willStop'
    : view.state.next ? 'dispatch.willStart' : 'dispatch.off';
  return (
    <aside className="rb-wrap" aria-label={t('dispatch.title')}>
      <div className="rb-card rb-session">
        <span role="status" style={{ flex: 1, fontSize: 13 }}>{t(key)}</span>
        <button type="button" className="btn sm" onClick={open}>{t('nav.settings')}</button>
      </div>
    </aside>
  );
}

export function DispatchSettings() {
  const { t } = useI18n();
  const view = useContext(DispatchContext);
  const [confirm, setConfirm] = useState(false);
  if (!view || (!view.state && !view.failed)) return null;
  const { state, busy, failed, save, reload } = view;
  const toggle = () => {
    if (!state) return;
    if (!state.next && !confirm) { setConfirm(true); return; }
    setConfirm(false);
    void save(!state.next);
  };
  return (
    <section className="card s-card" aria-labelledby="dispatch-title">
      <h3 id="dispatch-title" className="s-card-title">{t('dispatch.title')}</h3>
      {state && <>
        <p className="prov-note" role="status">{t(state.active
          ? state.next ? 'dispatch.on' : 'dispatch.willStop'
          : state.next ? 'dispatch.willStart' : 'dispatch.off')}</p>
        <p className="prov-note">{t('dispatch.hint')}</p>
        <div className="prov-status">
          <button type="button" className={confirm ? 'btn primary sm' : 'btn sm'} disabled={busy} onClick={toggle}>
            {t(confirm ? 'dispatch.confirm' : state.next ? 'dispatch.disable' : 'dispatch.enable')}
          </button>
          {confirm && <button className="btn sm" type="button" onClick={() => setConfirm(false)}>{t('common.cancel')}</button>}
        </div>
      </>}
      {failed && <p role="alert" className="composer-error prov-error">{t(state ? 'dispatch.error' : 'dispatch.readError')}</p>}
      {!state && <button className="btn sm" type="button" onClick={reload}>{t('team.sync.retry')}</button>}
    </section>
  );
}
