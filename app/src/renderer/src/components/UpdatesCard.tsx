// S375: Settings → Other → Software update. Front end for the S373 updater (main/updateFlow.ts).
// The app itself never installs without a click: "Restart and update" is the only path.
// Partner programs (S379, below) do update on their own while the switch is on.
import { programs, type ProgramState } from '../../../shared/programUpdates';
import { useEffect, useState } from 'react';
import type { UpdateBridge, UpdateIssue, UpdateState } from '../../../shared/updates';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { host } from '@/lib/host';
import { openSettingsSection } from '@/lib/settingsNav';

export function updatesBridge(): UpdateBridge | null {
  return host()?.updates ?? null;
}

const ISSUE_KEY: Record<UpdateIssue, MessageKey> = {
  network: 'updates.issue.network',
  rate: 'updates.issue.rate',
  release: 'updates.issue.release',
  missing: 'updates.issue.missing',
  integrity: 'updates.issue.integrity',
  space: 'updates.issue.space',
  settings: 'updates.issue.settings',
  install: 'updates.issue.install',
  unknown: 'updates.issue.unknown',
};

/** Which action button fits the state. Pure for tests. */
export function updateAction(state: UpdateState): 'check' | 'download' | 'install' | null {
  switch (state.phase) {
    case 'idle':
    case 'current':
    case 'failed':
      return 'check';
    case 'available':
      return 'download';
    case 'ready':
      return 'install';
    default:
      return null;
  }
}

function useUpdateState(bridge: UpdateBridge | null) {
  const [state, setState] = useState<UpdateState | null>(null);
  // S427: reading the state can fail; say so (and allow a retry) instead of vanishing silently.
  const [failed, setFailed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    if (!bridge) return;
    let live = true, changed = false;
    setFailed(false);
    const off = bridge.onChange(s => {
      changed = true;
      if (live) {
        setFailed(false);
        setState(s);
      }
    });
    void bridge.state()
      .then(s => {
        if (!live || changed) return;
        if (s) setState(s);
        else setFailed(true);
      })
      .catch(() => { if (live && !changed) setFailed(true); });
    return () => { live = false; off(); };
  }, [bridge, epoch]);
  return { state, setState, failed, retry: () => setEpoch(n => n + 1) };
}

export function UpdateNotice() {
  const { t } = useI18n();
  const { state } = useUpdateState(updatesBridge());
  if (!state?.version || state.ignored || (state.phase !== 'available' && state.phase !== 'ready')) return null;
  const label = t('updates.noticeLabel', { version: state.version });
  return (
    <button type="button" className="update-notice" aria-label={label} title={label}
      onClick={() => openSettingsSection('updates')}>
      <span>{t('updates.notice')}</span>
    </button>
  );
}

export function UpdatesCard({ bridge = updatesBridge() }: { bridge?: UpdateBridge | null }) {
  const { t } = useI18n();
  const { state, setState, failed, retry } = useUpdateState(bridge);
  const [busy, setBusy] = useState(false);
  if (!bridge) return null;
  if (!state) {
    // S427: the card stays put when the state cannot be read, says so, and offers a retry.
    if (!failed) return null;
    return (
      <div className="card s-card updates-card">
        <div className="s-card-head">
          <span id="settings-updates-title" className="s-card-title">{t('updates.title')}</span>
        </div>
        <div className="updates-row">
          <span role="alert" className="updates-status">{t('updates.unreadable')}</span>
          <div className="updates-actions">
            <button type="button" className="btn" onClick={retry}>{t('updates.retry')}</button>
          </div>
        </div>
      </div>
    );
  }

  const run = async (fn: () => Promise<UpdateState>) => {
    if (busy) return;
    setBusy(true);
    try {
      setState(await fn());
    } catch {
      setState(s => (s ? { ...s, phase: 'failed', issue: 'unknown' } : s));
    } finally {
      setBusy(false);
    }
  };

  const offline = state.phase === 'unconfigured' || state.phase === 'unsupported';
  const status = (() => {
    switch (state.phase) {
      case 'unconfigured': return t('updates.phase.unconfigured');
      case 'unsupported': return t('updates.phase.unsupported');
      case 'checking': return t('updates.phase.checking');
      case 'available': return t('updates.phase.available', { version: state.version ?? '' });
      case 'current': return t('updates.phase.current');
      case 'downloading': return t('updates.phase.downloading', { percent: String(Math.round(state.percent ?? 0)) });
      case 'ready': return t('updates.phase.ready', { version: state.version ?? '' });
      case 'installing': return t('updates.phase.installing');
      case 'failed': return t(ISSUE_KEY[state.issue ?? 'unknown']);
      default: return '';
    }
  })();
  const action = updateAction(state);

  return (
    <div className="card s-card updates-card">
      <div className="s-card-head">
        <span id="settings-updates-title" className="s-card-title">{t('updates.title')}</span>
      </div>
      <div className="updates-row">
        <span>{t('updates.automatic')}</span>
        <button type="button" role="switch" aria-checked={state.automatic} aria-label={t('updates.automatic')}
          className={`dc-switch${state.automatic ? ' on' : ''}`} disabled={busy || offline}
          onClick={() => void run(() => bridge.setAutomatic(!state.automatic))}><span /></button>
      </div>
      <div className="updates-row">
        <span role="status" className="updates-status" data-phase={state.phase}>{status}</span>
        {action && <div className="updates-actions">
          {state.version && (action === 'download' || action === 'install') && !state.ignored && (
            <button type="button" className="btn sm ghost" disabled={busy}
              onClick={() => void run(() => bridge.ignore(state.version!))}>
              {t('updates.ignore')}
            </button>
          )}
          {(action === 'check' || action === 'download') && (
            <button type="button" className="btn sm" disabled={busy} onClick={() => void run(() => bridge.check())}>
              {t(state.phase === 'failed' ? 'updates.retry' : 'updates.check')}
            </button>
          )}
          {action === 'download' && (
            <button type="button" className="btn sm primary" disabled={busy} onClick={() => void run(() => bridge.download())}>
              {t(state.portable ? 'updates.visit' : 'updates.download')}
            </button>
          )}
          {action === 'install' && (
            <button type="button" className="btn sm primary" disabled={busy} onClick={() => void run(() => bridge.install())}>
              {t('updates.install')}
            </button>
          )}
        </div>}
      </div>
      {state.issue === 'settings' && state.phase !== 'failed' && <span role="alert">{t(ISSUE_KEY.settings)}</span>}
      {state.phase === 'downloading' && (
        <progress className="updates-progress" max={100} value={Math.round(state.percent ?? 0)} aria-label={t('updates.title')} />
      )}
      <ProgramUpdates />
    </div>
  );
}

function ProgramUpdates() {
  const { t } = useI18n();
  const api = host()?.programUpdates;
  const [state,setState] = useState<ProgramState | null>(null);
  const [error,setError] = useState(false);
  useEffect(() => {
    if (!api) return;
    let live = true;
    void api.state()
      .then(s => { if (!live) return; if (s) setState(old => old ?? s); else setError(true); })
      .catch(() => { if (live) setError(true); });
    const off = api.onChange(setState);
    return () => { live = false; off(); };
  }, [api]);
  if (!api) return null;
  if (!state) return error ? <span role="alert">{t('program.failed')}</span> : null;
  const run = async (operation: Promise<ProgramState | null>) => {
    setError(false);
    if (!await operation.catch(() => null)) setError(true);
  };
  return <>
    <div className="updates-row">
      <span>{t('program.auto')}</span>
      <button type="button" role="switch" aria-checked={state.automatic} aria-label={t('program.auto')}
        className={'dc-switch'+(state.automatic ? ' on' : '')}
        onClick={() => void run(api.setAutomatic(!state.automatic))}><span /></button>
    </div>
    {error && <span role="alert">{t('program.failed')}</span>}
    {[...programs, ...Object.keys(state.rows).filter(id => !(programs as readonly string[]).includes(id))].map(id => {
      const row = state.rows[id];
      if (!row) return null;
      const name = { claude:'Claude Code',codex:'Codex',gemini:'Antigravity CLI' }[id] ?? row.name ?? id;
      return <div className="updates-row" key={id}>
        <div style={{ flex:'1 1 180px',minWidth:0,overflowWrap:'anywhere' }}>
          <strong>{name} · {row.version ?? '—'}</strong>
          <div role="status">{t(`program.${row.phase}` as MessageKey)}</div>
          <small>{t('program.checked')} {row.checked ? new Date(row.checked).toLocaleString() : '—'}</small>
        </div>
        {row.phase === 'manual' && row.url && <a className="acp-guide" href={row.url} target="_blank" rel="noreferrer"
          aria-label={name+' '+t('acp.guide')}>{t('acp.guide')}</a>}
        {row.phase !== 'self' && <button type="button" className="btn sm" aria-label={name+' '+t('program.check')}
          disabled={row.phase === 'checking' || row.phase === 'updating'}
          onClick={() => void run(api.check(id))}>{t('program.check')}</button>}
      </div>;
    })}
  </>;
}
