// 办公三件套 · 资料库 (settings). Folders the user adds here can be searched; the main process
// opens the folder picker, keeps the list and runs the search in a worker.

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import {
  knowledgeBridge,
  type KnowledgeBridge,
  type KnowledgeHit,
  type KnowledgeLocator,
  type KnowledgeNameHit,
  type KnowledgeRoot,
  type KnowledgeSkipReason,
} from '@/lib/knowledge';
import { KnowledgeFiles } from '@/components/KnowledgeFiles';

const ERRORS: Record<string, MessageKey> = {
  LIMIT: 'knowledge.error.LIMIT',
  INVALID_PATH: 'knowledge.error.INVALID_PATH',
  CORRUPT: 'knowledge.error.CORRUPT',
  TIMEOUT: 'knowledge.error.TIMEOUT',
};
/** Outcomes the user already knows about or that need no words. */
const QUIET = new Set(['CANCELLED']);

type Results = {
  query: string;
  hits: KnowledgeHit[];
  skipped: number;
  skippedReasons: Partial<Record<KnowledgeSkipReason, number>>;
} | null;

/** S426: short reason lines shown under the skipped-files note (order fixed here). */
const SKIP_REASON_KEYS: Array<[KnowledgeSkipReason, MessageKey]> = [
  ['pdf-encrypted', 'knowledge.skip.pdfEncrypted'],
  ['pdf-corrupt', 'knowledge.skip.pdfCorrupt'],
  ['pdf-no-text', 'knowledge.skip.pdfNoText'],
  ['office-encrypted', 'knowledge.skip.officeEncrypted'],
  ['office-corrupt', 'knowledge.skip.officeCorrupt'],
  ['no-text', 'knowledge.skip.noText'],
  ['too-large', 'knowledge.skip.tooLarge'],
  ['unreadable', 'knowledge.skip.unreadable'],
];

/** S105: filename search runs as you type; the content search still runs on submit. */
const NAME_ERRORS: Record<string, MessageKey> = {
  NO_ROOTS: 'knowledge.search.nameError.NO_ROOTS',
  INVALID: 'knowledge.search.nameError.INVALID',
};
export const NAME_SEARCH_LIMIT = 20;
export const NAME_SEARCH_DEBOUNCE_MS = 250;
type NameState =
  | { status: 'idle' }
  | { status: 'loading'; query: string }
  | { status: 'error'; query: string; message: string }
  | { status: 'done'; query: string; items: KnowledgeNameHit[]; total: number };

export function KnowledgeCard() {
  const bridge = knowledgeBridge();
  if (!bridge) return null;
  return <Knowledge bridge={bridge} />;
}

function Knowledge({ bridge }: { bridge: KnowledgeBridge }) {
  const { t } = useI18n();
  const [roots, setRoots] = useState<KnowledgeRoot[] | null>(null);
  const [busy, setBusy] = useState<null | 'add' | string>(null);
  const [refreshError, setRefreshError] = useState<MessageKey | null>(null);
  const refreshId = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<Results>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const say = useCallback((code: string) => {
    if (!QUIET.has(code)) setError(t(ERRORS[code] ?? 'knowledge.failed'));
  }, [t]);

  const reload = useCallback(async () => {
    // A list retry never repeats an action or dismisses its error.
    const id = ++refreshId.current;
    try {
      const r = await bridge.roots();
      if (!alive.current || id !== refreshId.current) return;
      if (r.ok) {
        setRoots(r.data);
        setRefreshError(null);
      } else if (!QUIET.has(r.code)) {
        setRefreshError(ERRORS[r.code] ?? 'knowledge.refreshFailed');
      }
    } catch {
      if (alive.current && id === refreshId.current) setRefreshError('knowledge.refreshFailed');
    }
  }, [bridge]);
  useEffect(() => void reload(), [reload]);

  const act = async (key: 'add' | string, run: () => Promise<{ ok: boolean; code?: string }>) => {
    setBusy(key);
    setError(null);
    try {
      const r = await run();
      if (alive.current && !r.ok) say(r.code ?? 'ERROR');
    } catch {
      if (alive.current) say('ERROR');
    }
    if (!alive.current) return;
    setBusy(null);
    setResults(null);
    await reload();
  };

  const search = async (e: FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q || searching) return;
    setSearching(true);
    setError(null);
    setResults(null);
    try {
      const r = await bridge.search(q.slice(0, 512), 10);
      if (!alive.current) return;
      if (r.ok) {
        setResults({
          query: q,
          hits: r.data.hits,
          skipped: r.data.skipped,
          skippedReasons: r.data.skippedReasons ?? {},
        });
      }
      else say(r.code);
    } catch {
      if (alive.current) say('ERROR');
    }
    if (alive.current) setSearching(false);
  };

  const stop = () => void bridge.cancelSearch().catch(() => undefined);

  // S105: filename search filters as you type (debounced); results render in their own 「档名」 group.
  const canFindNames = typeof bridge.searchFiles === 'function';
  const canBrowse = typeof bridge.listFiles === 'function';
  const [nameState, setNameState] = useState<NameState>({ status: 'idle' });
  const nameSeq = useRef(0);
  useEffect(() => {
    const q = query.trim();
    if (!canFindNames || !q || !roots || !roots.length) {
      nameSeq.current += 1;
      setNameState({ status: 'idle' });
      return;
    }
    const my = ++nameSeq.current;
    setNameState({ status: 'loading', query: q });
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const r = await bridge.searchFiles!(q.slice(0, 512), NAME_SEARCH_LIMIT);
          if (!alive.current || my !== nameSeq.current) return;
          if (r.ok) setNameState({ status: 'done', query: q, items: r.data.items, total: r.data.total });
          else setNameState({ status: 'error', query: q, message: t(NAME_ERRORS[r.code] ?? 'knowledge.search.nameFailed') });
        } catch {
          if (!alive.current || my !== nameSeq.current) return;
          setNameState({ status: 'error', query: q, message: t('knowledge.search.nameFailed') });
        }
      })();
    }, NAME_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, bridge, canFindNames, roots, t]);

  const where = (loc: KnowledgeLocator): string | null => {
    if (loc.sheet !== undefined) return t('knowledge.loc.sheet', { name: loc.sheet });
    if (loc.slide !== undefined) return t('knowledge.loc.slide', { n: String(loc.slide) });
    if (loc.page !== undefined) return t('knowledge.loc.page', { n: String(loc.page) });
    if (loc.line !== undefined) return t('knowledge.loc.line', { n: String(loc.line) });
    return null;
  };
  const folderName = (id: string) => roots?.find((r) => r.id === id)?.name ?? '';
  const locked = busy !== null || roots === null;

  return (
    <section className="card skills-card kb-card" aria-labelledby="settings-kb-title">
      <div className="s-card-head">
        <h2 className="s-card-title" id="settings-kb-title">
          {t('knowledge.title')}
        </h2>
        <button type="button" className="btn sm" disabled={locked} onClick={() => void act('add', () => bridge.addRoot())}>
          {t('knowledge.add')}
        </button>
      </div>
      <p className="skills-hint">{t('knowledge.hint')}</p>
      <p className="skills-hint kb-legacy-hint">{t('knowledge.legacyHint')}</p>
      {error ? (
        <div className="skills-status" role="alert">
          <span className="composer-error">{error}</span>
        </div>
      ) : null}
      {refreshError ? (
        <div className="skills-status" role="alert">
          <span className="composer-error">{t(refreshError)}</span>{' '}
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy !== null}
            onClick={() => void reload()}
          >
            {t('knowledge.retry')}
          </button>
        </div>
      ) : null}
      {roots && roots.length ? (
        <ul className="skills-list">
          {roots.map((root) => (
            <li key={root.id} className="skills-row kb-row">
              <div className="skills-body kb-row-main">
                <div className="skills-name">{root.name}</div>
                <div className="kb-dir" title={root.dir}>
                  {root.dir}
                </div>
              </div>
              <div className="skills-action">
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={t('knowledge.removeNamed', { name: root.name })}
                  disabled={locked || searching}
                  onClick={() => void act(root.id, () => bridge.removeRoot(root.id))}
                >
                  {t('knowledge.remove')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {roots && roots.length ? (
        <form className="kb-search" role="search" onSubmit={(e) => void search(e)}>
          <input
            className="kb-input"
            type="search"
            value={query}
            maxLength={512}
            aria-label={t('knowledge.searchLabel')}
            placeholder={t('knowledge.searchPlaceholder')}
            onChange={(e) => setQuery(e.target.value)}
          />
          {searching ? (
            <button type="button" className="btn sm" onClick={stop}>
              {t('knowledge.stop')}
            </button>
          ) : (
            <button type="submit" className="btn sm" disabled={!query.trim() || locked}>
              {t('knowledge.search')}
            </button>
          )}
        </form>
      ) : null}
      <div className="kb-results" role="status" aria-live="polite">
        {nameState.status !== 'idle' ? (
          <section className="kb-group kb-group-names" aria-label={t('knowledge.search.groupFiles')}>
            <h3 className="kb-group-title">{t('knowledge.search.groupFiles')}</h3>
            {nameState.status === 'loading' ? <p className="kb-note">{t('knowledge.search.nameLoading')}</p> : null}
            {nameState.status === 'error' ? (
              <p className="kb-note kb-group-error" role="alert">
                {nameState.message}
              </p>
            ) : null}
            {nameState.status === 'done' ? (
              nameState.items.length ? (
                <>
                  <ul className="kb-hits kb-name-hits">
                    {nameState.items.map((hit, i) => (
                      <li key={`${hit.pe_id}/${hit.relative_path}/${i}`} className="kb-hit kb-hit-name">
                        <div className="kb-hit-path">
                          <span className="kb-hit-folder">{folderName(hit.pe_id)}</span>
                          <span className="kb-name-file">{hit.name}</span>
                          <span className="kb-name-rel">{hit.relative_path}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                  {nameState.total > nameState.items.length ? (
                    <p className="kb-note">
                      {t('knowledge.search.nameMore', {
                        total: String(nameState.total),
                        shown: String(nameState.items.length),
                      })}
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="kb-note">{t('knowledge.search.nameNoHits')}</p>
              )
            ) : null}
          </section>
        ) : null}
        {searching ? (
          <section className="kb-group kb-group-content" aria-label={t('knowledge.search.groupContent')}>
            <h3 className="kb-group-title">{t('knowledge.search.groupContent')}</h3>
            <p className="kb-note">{t('knowledge.searching')}</p>
          </section>
        ) : results ? (
          <section className="kb-group kb-group-content" aria-label={t('knowledge.search.groupContent')}>
            <h3 className="kb-group-title">{t('knowledge.search.groupContent')}</h3>
            {results.hits.length ? (
              <ul className="kb-hits">
                {results.hits.map((hit, i) => {
                  const loc = where(hit.locator);
                  return (
                    <li key={`${hit.pe_id}/${hit.relative_path}/${i}`} className="kb-hit">
                      <div className="kb-hit-path">
                        <span className="kb-hit-folder">{folderName(hit.pe_id)}</span>
                        <span>{hit.relative_path}</span>
                        {loc ? <span className="kb-hit-loc">{loc}</span> : null}
                      </div>
                      <p className="kb-hit-snippet">{hit.snippet}</p>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="kb-note">{t('knowledge.noHits')}</p>
            )}
            {results.skipped ? (
              <>
                <p className="kb-note">{t('knowledge.skipped', { count: String(results.skipped) })}</p>
                {SKIP_REASON_KEYS.filter(([reason]) => (results.skippedReasons[reason] ?? 0) > 0).length ? (
                  <ul className="kb-note kb-skip-reasons">
                    {SKIP_REASON_KEYS.map(([reason, key]) => {
                      const count = results.skippedReasons[reason] ?? 0;
                      return count > 0 ? (
                        <li key={reason} className="kb-skip-reason" data-reason={reason}>
                          {t(key, { count: String(count) })}
                        </li>
                      ) : null;
                    })}
                  </ul>
                ) : null}
              </>
            ) : null}
          </section>
        ) : null}
      </div>
      {roots && canBrowse ? <KnowledgeFiles bridge={bridge} roots={roots} locked={busy !== null} /> : null}
    </section>
  );
}
