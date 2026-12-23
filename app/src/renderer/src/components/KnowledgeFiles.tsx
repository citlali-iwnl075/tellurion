// S105: 资料库「档案」清单 — browse the files under each library root by folder.
// The main process only lists files (recursively under the chosen folder, relative_path from the
// root), so child folders are derived from the relative paths on the current page.

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { KnowledgeBridge, KnowledgeFileEntry, KnowledgeRoot, KnowledgeSkipReason } from '@/lib/knowledge';

/** S426: short badge line for a file that is listed but cannot be searched, by recorded reason. */
export const SKIP_BADGE_KEYS: Record<KnowledgeSkipReason, MessageKey> = {
  'pdf-encrypted': 'knowledge.files.skip.pdfEncrypted',
  'pdf-corrupt': 'knowledge.files.skip.pdfCorrupt',
  'pdf-no-text': 'knowledge.files.skip.pdfNoText',
  'office-encrypted': 'knowledge.files.skip.officeEncrypted',
  'office-corrupt': 'knowledge.files.skip.officeCorrupt',
  'no-text': 'knowledge.files.skip.noText',
  'too-large': 'knowledge.files.skip.tooLarge',
  unreadable: 'knowledge.files.skip.unreadable',
};

/** Page size for listFiles (main process accepts 1..100). */
export const FILES_PAGE_SIZE = 20;

const LIST_ERRORS: Record<string, MessageKey> = {
  NOT_FOUND: 'knowledge.files.error.NOT_FOUND',
  OUTSIDE_ROOT: 'knowledge.files.error.OUTSIDE_ROOT',
  INVALID: 'knowledge.files.error.INVALID',
};

type ListState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'done'; items: KnowledgeFileEntry[]; total: number; offset: number; limit: number };

/** Split one page's recursive file list into child folders + files directly inside `dir`. */
export function deriveEntries(items: readonly KnowledgeFileEntry[], dir: string): { folders: string[]; files: KnowledgeFileEntry[] } {
  const prefix = dir ? `${dir}/` : '';
  const folders: string[] = [];
  const seen = new Set<string>();
  const files: KnowledgeFileEntry[] = [];
  for (const item of items) {
    const rel = String(item.relative_path ?? '');
    if (prefix && !rel.startsWith(prefix)) continue;
    const rest = rel.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      const child = rest.slice(0, slash);
      if (child && !seen.has(child)) {
        seen.add(child);
        folders.push(child);
      }
    } else {
      files.push(item);
    }
  }
  folders.sort((a, b) => a.localeCompare(b));
  return { folders, files };
}

/** Parent folder of a relative directory path ('' for the root). */
export function parentDir(dir: string): string {
  const i = dir.lastIndexOf('/');
  return i < 0 ? '' : dir.slice(0, i);
}

function formatSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function KnowledgeFiles({ bridge, roots, locked = false }: { bridge: KnowledgeBridge; roots: KnowledgeRoot[]; locked?: boolean }) {
  const { t } = useI18n();
  const canList = typeof bridge.listFiles === 'function';
  const [rootId, setRootId] = useState(() => roots[0]?.id ?? '');
  const [dir, setDir] = useState('');
  const [offset, setOffset] = useState(0);
  const [state, setState] = useState<ListState>({ status: 'loading' });
  const seq = useRef(0);
  const alive = useRef(true);

  // Keep the chosen root valid when roots change (added / removed).
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!roots.length) {
      if (rootId !== '') setRootId('');
      return;
    }
    if (!roots.some((r) => r.id === rootId)) {
      setRootId(roots[0]!.id);
      setDir('');
      setOffset(0);
    }
  }, [roots, rootId]);

  useEffect(() => {
    if (!canList || !rootId) {
      setState({ status: 'loading' });
      return;
    }
    const my = ++seq.current;
    setState({ status: 'loading' });
    void (async () => {
      try {
        const r = await bridge.listFiles!(rootId, dir, offset, FILES_PAGE_SIZE);
        if (!alive.current || my !== seq.current) return;
        if (!r.ok) {
          setState({ status: 'error', message: t(LIST_ERRORS[r.code] ?? 'knowledge.files.error.generic') });
          return;
        }
        const d = r.data;
        if (d.items.length === 0 && d.total > 0 && offset > 0) {
          // The folder shrank between pages: jump back to the first page.
          setOffset(0);
          return;
        }
        setState({ status: 'done', items: d.items, total: d.total, offset: d.offset, limit: d.limit });
      } catch {
        if (!alive.current || my !== seq.current) return;
        setState({ status: 'error', message: t('knowledge.files.error.generic') });
      }
    })();
  }, [bridge, canList, rootId, dir, offset, t, roots]);

  const root = roots.find((r) => r.id === rootId) ?? roots[0] ?? null;
  const enter = (name: string) => {
    setDir((d) => (d ? `${d}/${name}` : name));
    setOffset(0);
  };
  const up = () => {
    setDir((d) => parentDir(d));
    setOffset(0);
  };
  const switchRoot = (id: string) => {
    setRootId(id);
    setDir('');
    setOffset(0);
  };

  return (
    <section className="kb-files" aria-label={t('knowledge.files.title')}>
      <div className="kb-files-head">
        <h3 className="kb-files-title">{t('knowledge.files.title')}</h3>
        {roots.length > 1 ? (
          <select
            className="kb-root-select"
            aria-label={t('knowledge.files.rootLabel')}
            value={rootId}
            disabled={locked}
            onChange={(e) => switchRoot(e.target.value)}
          >
            {roots.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        ) : null}
      </div>

      {roots.length === 0 || !root ? (
        <p className="kb-note kb-files-empty">{t('knowledge.files.emptyLibrary')}</p>
      ) : (
        <>
          <div className="kb-files-nav">
            <span className="kb-crumb" title={dir ? `${root.name}/${dir}` : root.name}>
              {dir ? `${root.name} / ${dir.split('/').join(' / ')}` : t('knowledge.files.rootPath')}
            </span>
            <button type="button" className="btn ghost sm kb-up" disabled={!dir || locked} onClick={up}>
              {t('knowledge.files.up')}
            </button>
          </div>

          {state.status === 'loading' ? <p className="kb-note kb-files-loading">{t('knowledge.files.loading')}</p> : null}
          {state.status === 'error' ? (
            <p className="kb-note kb-files-error" role="alert">
              {state.message}
            </p>
          ) : null}
          {state.status === 'done'
            ? (() => {
                const { folders, files } = deriveEntries(state.items, dir);
                const singlePage = state.total <= state.limit;
                if (!folders.length && !files.length) {
                  return <p className="kb-note kb-files-empty">{t('knowledge.files.empty')}</p>;
                }
                return (
                  <>
                    <ul className="kb-file-list">
                      {folders.map((name) => (
                        <li key={`d:${name}`} className="kb-file-row is-folder">
                          <button
                            type="button"
                            className="kb-folder-btn"
                            aria-label={t('knowledge.files.folder', { name })}
                            disabled={locked}
                            onClick={() => enter(name)}
                          >
                            <span className="kb-folder-icon" aria-hidden="true">
                              📁
                            </span>
                            <span className="kb-file-name">{name}</span>
                            <span className="kb-folder-arrow" aria-hidden="true">
                              ›
                            </span>
                          </button>
                        </li>
                      ))}
                      {files.map((f) => (
                        <li key={`f:${f.pe_id}:${f.relative_path}`} className="kb-file-row">
                          <div className="kb-file-main">
                            <span className="kb-file-name">{f.name}</span>
                            <span className="kb-file-size">{formatSize(f.size)}</span>
                            {f.indexed === false ? (
                              <span
                                className="kb-badge-unindexed"
                                data-reason={f.reason ?? undefined}
                                title={f.reason ? t(SKIP_BADGE_KEYS[f.reason]) : undefined}
                              >
                                {f.reason ? t(SKIP_BADGE_KEYS[f.reason]) : t('knowledge.files.unindexed')}
                              </span>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                    <div className="kb-files-pager">
                      {singlePage ? null : (
                        <button
                          type="button"
                          className="btn ghost sm kb-prev"
                          disabled={state.offset <= 0 || locked}
                          onClick={() => setOffset(Math.max(0, state.offset - state.limit))}
                        >
                          {t('knowledge.files.prev')}
                        </button>
                      )}
                      <span className="kb-range">
                        {singlePage
                          ? t('knowledge.files.count', { total: String(state.total) })
                          : t('knowledge.files.range', {
                              from: String(state.offset + 1),
                              to: String(state.offset + state.items.length),
                              total: String(state.total),
                            })}
                      </span>
                      {singlePage ? null : (
                        <button
                          type="button"
                          className="btn ghost sm kb-next"
                          disabled={state.offset + state.limit >= state.total || locked}
                          onClick={() => setOffset(state.offset + state.limit)}
                        >
                          {t('knowledge.files.next')}
                        </button>
                      )}
                    </div>
                  </>
                );
              })()
            : null}
        </>
      )}
    </section>
  );
}
