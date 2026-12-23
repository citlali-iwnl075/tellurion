// S294 (#108): Office file versions section inside the team drawer "提交" tab.
// Reads host().revisions; when the bridge is absent (web / phone) the whole
// section is not rendered.
import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import { host } from '@/lib/host';
import type {
  RevisionBridge,
  RevisionDiffLine,
  RevisionFile,
  RevisionMeta,
  RevisionSource,
} from '../../../../shared/revisions/types';

type T = ReturnType<typeof useI18n>['t'];

interface RevisionError {
  scope: 'head' | 'list' | 'diff';
  code: string;
}

type Notice = 'snapshotSame' | 'restored';

function errorText(t: T, code: string): string {
  switch (code) {
    case 'NO_WORKSPACE':
      return t('revision.error.NO_WORKSPACE');
    case 'FORBIDDEN':
      return t('revision.error.FORBIDDEN');
    case 'CHANGED':
      return t('revision.error.CHANGED');
    case 'BUSY':
      return t('revision.error.BUSY');
    case 'TOO_LARGE':
      return t('revision.error.TOO_LARGE');
    case 'NOT_FOUND':
      return t('revision.error.NOT_FOUND');
    case 'UNSUPPORTED':
      return t('revision.error.UNSUPPORTED');
    case 'OFFLINE':
      return t('revision.error.OFFLINE');
    default:
      return t('revision.error.other');
  }
}

function sourceText(t: T, source: RevisionSource): string {
  switch (source) {
    case 'agent':
      return t('revision.source.agent');
    case 'user':
      return t('revision.source.user');
    default:
      return t('revision.source.restore');
  }
}

function clockText(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Relative wording shared with the home screen; falls back to HH:mm for odd values. */
function whenText(t: T, at: number, now: number): string {
  if (!Number.isFinite(at)) return '—';
  const mins = Math.max(0, Math.floor((now - at) / 60000));
  if (mins < 1) return t('home.justNow');
  if (mins < 60) return t('home.minutesAgo', { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('home.hoursAgo', { n: hours });
  const days = Math.floor(hours / 24);
  if (Number.isFinite(days)) return t('home.daysAgo', { n: days });
  return clockText(at);
}

/** Absolute stamp for version rows: several versions are often "just now", so show the clock. */
function versionStamp(at: number, locale: string, now: number): string {
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  const today = new Date(now).toDateString() === d.toDateString();
  const opts: Intl.DateTimeFormatOptions = today
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
  try {
    return new Intl.DateTimeFormat(locale, opts).format(d);
  } catch {
    return clockText(at);
  }
}

function sectionKey(line: RevisionDiffLine): string {
  const s = line.section;
  if (!s) return '';
  if (typeof s.sheet === 'string') return `sheet:${s.sheet}`;
  if (typeof s.slide === 'number') return `slide:${s.slide}`;
  return '';
}

function sectionLabel(t: T, line: RevisionDiffLine): string {
  const s = line.section;
  if (!s) return '';
  if (typeof s.sheet === 'string') return t('revision.sheet', { name: s.sheet });
  if (typeof s.slide === 'number') return t('revision.slide', { n: s.slide });
  return '';
}

type DiffItem =
  | { kind: 'marker'; key: string; label: string }
  | { kind: 'line'; key: string; line: RevisionDiffLine }
  | { kind: 'fold'; key: string; lines: RevisionDiffLine[]; count: number };

const FOLD_OVER = 3;

/** Groups diff lines into markers, single lines and folded runs of unchanged (> 3) lines. */
function buildDiffItems(diff: RevisionDiffLine[], t: T): DiffItem[] {
  const items: DiffItem[] = [];
  let i = 0;
  let lastSec = '';
  while (i < diff.length) {
    const line = diff[i];
    const sec = sectionKey(line);
    if (sec && sec !== lastSec) {
      items.push({ kind: 'marker', key: `m:${i}:${sec}`, label: sectionLabel(t, line) });
      lastSec = sec;
    } else if (sec) {
      lastSec = sec;
    }
    if (line.type === 'same') {
      let j = i + 1;
      while (j < diff.length && diff[j].type === 'same' && sectionKey(diff[j]) === sec) j++;
      const count = j - i;
      if (count > FOLD_OVER) {
        items.push({ kind: 'fold', key: `f:${i}`, lines: diff.slice(i, j), count });
      } else {
        for (let k = i; k < j; k++) items.push({ kind: 'line', key: `l:${k}`, line: diff[k] });
      }
      i = j;
      continue;
    }
    items.push({ kind: 'line', key: `l:${i}`, line });
    i++;
  }
  return items;
}

/** Outer wrapper: hooks live inside so the section can disappear cleanly without the bridge. */
export function RevisionSection({ channelId }: { channelId: string }) {
  const bridge = host()?.revisions;
  if (!bridge) return null;
  // Unmount outstanding requests with their channel, even when the drawer stays open.
  return <RevisionSectionInner key={channelId} channelId={channelId} bridge={bridge} />;
}

function RevisionSectionInner({ channelId, bridge }: { channelId: string; bridge: RevisionBridge }) {
  const { t, locale } = useI18n();
  const [files, setFiles] = useState<RevisionFile[] | null>(null);
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [versions, setVersions] = useState<RevisionMeta[] | null>(null);
  const [diff, setDiff] = useState<RevisionDiffLine[] | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<RevisionError | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const loadFiles = useCallback(
    async (quiet = false) => {
      if (!quiet) {
        setBusy('files');
        setError(null);
      }
      const r = await bridge.files(channelId);
      if (!quiet) {
        setBusy(null);
        if (r.ok) setFiles(r.data);
        else {
          setFiles([]);
          setError({ scope: 'head', code: r.code });
        }
        return;
      }
      if (r.ok) setFiles(r.data);
    },
    [bridge, channelId]
  );

  useEffect(() => {
    setFiles(null);
    setOpenFile(null);
    setVersions(null);
    setDiff(null);
    setExpanded({});
    setError(null);
    setNotice(null);
    setBusy(null);
    void loadFiles();
  }, [loadFiles]);

  const loadVersions = useCallback(
    async (path: string) => {
      setBusy('list');
      const r = await bridge.list(channelId, path);
      setBusy(null);
      if (r.ok) setVersions([...r.data].sort((a, b) => b.time - a.time));
      else {
        setVersions([]);
        setError({ scope: 'list', code: r.code });
      }
    },
    [bridge, channelId]
  );

  const openPath = useCallback(
    async (path: string) => {
      setOpenFile(path);
      setVersions(null);
      setDiff(null);
      setExpanded({});
      setError(null);
      setNotice(null);
      await loadVersions(path);
    },
    [loadVersions]
  );

  const onPick = async () => {
    setBusy('pick');
    setError(null);
    setNotice(null);
    const r = await bridge.pick(channelId);
    setBusy(null);
    if (!r.ok) {
      setError({ scope: 'head', code: r.code });
      return;
    }
    if (r.data === null) return; // user cancelled the file picker
    await openPath(r.data);
  };

  // A comparison is against the live file at the time it was read.
  const clearComparison = () => {
    setDiff(null);
    setExpanded({});
  };

  const onSnapshot = async (path: string) => {
    clearComparison();
    setBusy('snapshot');
    setError(null);
    setNotice(null);
    const r = await bridge.snapshot(channelId, path);
    if (!r.ok) {
      setBusy(null);
      setError({ scope: 'list', code: r.code });
      return;
    }
    if (!r.data.created) {
      setBusy(null);
      setNotice('snapshotSame');
      return;
    }
    await loadVersions(path);
    void loadFiles(true);
  };

  const onDiff = async (path: string, id: string) => {
    clearComparison();
    setBusy(`diff:${id}`);
    setError(null);
    setNotice(null);
    const r = await bridge.diff(channelId, path, id, null);
    setBusy(null);
    if (r.ok) {
      setDiff(r.data);
    } else {
      setError({ scope: 'diff', code: r.code });
    }
  };

  const onRestore = async (path: string, id: string) => {
    setBusy(`restore:${id}`);
    setError(null);
    setNotice(null);
    const r = await bridge.restore(channelId, path, id);
    if (r.ok || r.code !== 'CANCELLED') clearComparison();
    if (!r.ok) {
      setBusy(null);
      if (r.code === 'CANCELLED') return; // dismissed the system prompt in main
      setError({ scope: 'list', code: r.code });
      return;
    }
    setNotice('restored');
    await loadVersions(path);
    void loadFiles(true);
  };

  const now = Date.now();
  const disabled = busy !== null;

  return (
    <section className="rev-section" data-testid="revision-section">
      <div className="rev-head">
        <h4 className="rev-title">{t('revision.title')}</h4>
        <button type="button" className="rev-btn rev-pick" disabled={disabled} onClick={() => void onPick()}>
          {t('revision.pick')}
        </button>
      </div>

      {files === null ? null : files.length === 0 ? (
        <p className="rev-empty">{t('revision.empty')}</p>
      ) : (
        <ul className="rev-files">
          {files.map((f) => (
            <li key={f.relativePath}>
              <button
                type="button"
                className={`rev-file${openFile === f.relativePath ? ' is-open' : ''}`}
                disabled={disabled}
                onClick={() => void openPath(f.relativePath)}
              >
                <span className="rev-file-name">{f.relativePath}</span>
                <span className="rev-file-meta">
                  {t('revision.count', { count: f.count })}
                  {f.latest ? ` · ${whenText(t, f.latest.time, now)}` : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {error && error.scope === 'head' ? (
        <p className="rev-error" role="alert">
          {errorText(t, error.code)}
        </p>
      ) : null}

      {openFile ? (
        <div className="rev-panel" data-testid="revision-panel">
          <div className="rev-panel-head">
            <span className="rev-panel-name">{openFile}</span>
            <button
              type="button"
              className="rev-btn rev-snapshot"
              disabled={disabled}
              onClick={() => void onSnapshot(openFile)}
            >
              {t('revision.saveCurrent')}
            </button>
          </div>

          {notice === 'snapshotSame' ? <p className="rev-notice">{t('revision.snapshotSame')}</p> : null}
          {notice === 'restored' ? <p className="rev-notice">{t('revision.restored')}</p> : null}
          {error && error.scope === 'list' ? (
            <p className="rev-error" role="alert">
              {errorText(t, error.code)}
            </p>
          ) : null}

          {versions && versions.length > 0 ? (
            <ul className="rev-versions">
              {versions.map((v) => (
                <li key={v.id} className="rev-version">
                  <div className="rev-version-info">
                    <span className="rev-version-time" title={new Date(v.time).toLocaleString(locale)}>{versionStamp(v.time, locale, now)}</span>
                    <span className="rev-version-source">
                      {sourceText(t, v.source)}
                      {v.note ? ` · ${v.note}` : ''}
                    </span>
                  </div>
                  <div className="rev-version-actions">
                    <button
                      type="button"
                      className="rev-btn rev-compare"
                      disabled={disabled}
                      onClick={() => void onDiff(openFile, v.id)}
                    >
                      {t('revision.compareNow')}
                    </button>
                    <button
                      type="button"
                      className="rev-btn rev-restore"
                      disabled={disabled}
                      onClick={() => void onRestore(openFile, v.id)}
                    >
                      {t('revision.restoreThis')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          {error && error.scope === 'diff' ? (
            <p className="rev-error" role="alert">
              {errorText(t, error.code)}
            </p>
          ) : null}

          {diff ? <DiffView diff={diff} t={t} expanded={expanded} setExpanded={setExpanded} /> : null}
        </div>
      ) : null}
    </section>
  );
}

function DiffView({
  diff,
  t,
  expanded,
  setExpanded,
}: {
  diff: RevisionDiffLine[];
  t: T;
  expanded: Record<string, boolean>;
  setExpanded: (update: (prev: Record<string, boolean>) => Record<string, boolean>) => void;
}) {
  const hasChanges = diff.some((l) => l.type !== 'same');
  if (!hasChanges) return <p className="rev-same">{t('revision.sameAsNow')}</p>;
  const items = buildDiffItems(diff, t);
  return (
    <div className="rev-diff" data-testid="revision-diff">
      {items.map((item) => {
        if (item.kind === 'marker') {
          return (
            <div key={item.key} className="rev-marker">
              {item.label}
            </div>
          );
        }
        if (item.kind === 'fold') {
          const open = !!expanded[item.key];
          if (!open) {
            return (
              <button
                key={item.key}
                type="button"
                className="rev-fold"
                onClick={() => setExpanded((prev) => ({ ...prev, [item.key]: true }))}
              >
                {t('revision.unchangedFold', { count: item.count })}
              </button>
            );
          }
          return (
            <div key={item.key} className="rev-fold-open">
              {item.lines.map((l, i) => (
                <DiffLine key={`${item.key}:${i}`} line={l} />
              ))}
            </div>
          );
        }
        return <DiffLine key={item.key} line={item.line} />;
      })}
    </div>
  );
}

function DiffLine({ line }: { line: RevisionDiffLine }) {
  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
  return (
    <div className={`rev-line rev-line-${line.type}`}>
      <span className="rev-sign">{sign}</span>
      <span className="rev-text">{line.text}</span>
    </div>
  );
}
