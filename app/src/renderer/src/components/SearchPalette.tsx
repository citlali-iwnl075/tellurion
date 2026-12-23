// Ctrl+K · search every team's and partner's messages, then jump to where a hit was said.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { useDisplayName } from '@/components/Profile';
import { useAllPartners } from '@/lib/customPartners';
import { MAX_QUERY, openHit, snippetText, useMessageSearch, type SearchHit } from '@/lib/search';
import { useTeams } from '@/lib/teams';
import { ArchivedThread } from './ArchivedThread';

/** Ctrl+K / Cmd+K anywhere opens the palette; returns [open, setOpen]. */
export function useSearchShortcut(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return [open, setOpen];
}

export function SearchPalette({ onClose }: { onClose: () => void }) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const { state, retry, more } = useMessageSearch(query);
  const { teams, directs, archivedDirects } = useTeams();
  const [reading, setReading] = useState<{ id: string; target?: number } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const archives = useMemo(() => {
    const teamNames = new Map(teams?.map(team => [team.teamId, team.name]));
    const seen = new Map<string, number>();
    return (archivedDirects ?? []).map(thread => {
      const label = [teamNames.get(thread.teamId), thread.name].filter(Boolean).join(' · ');
      const count = (seen.get(label) ?? 0) + 1;
      seen.set(label, count);
      return { thread, label: count > 1 ? label + ' (' + count + ')' : label };
    });
  }, [teams, archivedDirects]);
  const byChannel = useMemo(() => new Map(archives.map(a => [a.thread.id, a])), [archives]);
  const selected = reading ? byChannel.get(reading.id) : undefined;
  const channels = useMemo(() => [...(teams ?? []), ...directs], [teams, directs]);
  const partners = useAllPartners();
  const me = useDisplayName();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const items = state.kind === 'done' ? state.items : [];

  useEffect(() => setActive(0), [query]);
  useEffect(() => input.current?.focus(), [selected?.thread.id]);
  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, listId, selected?.thread.id]);

  const when = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    [locale],
  );
  const author = (id: string, saved?: string | null) => {
    if (id === 'owner') return me;
    if (id === 'system') return null;
    if (saved != null) return saved;
    return partners.find((p) => p.id === id)?.nickname ?? null;
  };
  const go = (hit: SearchHit) => {
    if (byChannel.has(hit.channelId)) {
      setReading({ id: hit.channelId, target: hit.channelSeq });
    } else if (openHit(hit, channels)) onClose();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown' && items.length) {
      e.preventDefault();
      setActive((i) => Math.min(items.length - 1, i + 1));
    } else if (e.key === 'ArrowUp' && items.length) {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing && items[active]) {
      e.preventDefault();
      go(items[active]!);
    }
  };

  if (selected) return createPortal(
    <div className="modal-backdrop sp-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <ArchivedThread key={selected.thread.id} {...selected} target={reading?.target} onBack={() => setReading(null)} onClose={onClose} />
    </div>,
    document.body,
  );
  const q = query.trim();
  return createPortal(
    <div className="modal-backdrop sp-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sp-panel" role="dialog" aria-modal="true" aria-label={t('search.title')} onKeyDown={onKeyDown}>
        <div className="sp-field">
          <input
            ref={input}
            className="sp-input"
            type="search"
            value={query}
            maxLength={MAX_QUERY}
            placeholder={t('search.placeholder')}
            aria-label={t('search.title')}
            role="combobox"
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-activedescendant={items.length ? `${listId}-${active}` : undefined}
            onChange={(e) => setQuery(e.target.value)}
          />
          {/* S86: a clear × on the right of the search box, shown only while there is text. */}
          {query ? (
            <button
              type="button"
              className="sp-clear"
              aria-label={t('search.clear')}
              title={t('search.clear')}
              onClick={() => {
                setQuery('');
                input.current?.focus();
              }}
            >
              ×
            </button>
          ) : null}
        </div>
        {!q && archives.length ? (
          <details className="sp-archives" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
            <summary>{t('search.archive')} · {archives.length}</summary>
            {archives.map(({ thread, label }) => (
              <button key={thread.id} type="button" onClick={() => setReading({ id: thread.id })}>{label}</button>
            ))}
          </details>
        ) : null}
        {state.kind === 'offline' ? <p className="sp-note">{t('search.offline')}</p> : null}
        {state.kind === 'loading' ? (
          <p className="sp-note" role="status">
            {t('search.searching')}
          </p>
        ) : null}
        {state.kind === 'error' ? (
          <p className="sp-note sp-error" role="alert">
            {t('search.failed')}
            <button type="button" className="link-btn" onClick={retry}>
              {t('search.retry')}
            </button>
          </p>
        ) : null}
        {state.kind === 'done' && !items.length ? <p className="sp-note">{t('search.empty', { q })}</p> : null}
        {items.length ? (
          <ul className="sp-list" id={listId} role="listbox" aria-label={t('search.results')}>
            {items.map((hit, i) => {
              const { before, match, after } = snippetText(hit.snippet);
              const archived = byChannel.get(hit.channelId);
              const who = archived ? null : author(hit.authorId, hit.importedAuthorName);
              return (
                <li
                  key={hit.messageId}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className={`sp-item${i === active ? ' active' : ''}`}
                  onMouseMove={() => setActive(i)}
                  onClick={() => go(hit)}
                >
                  <span className="sp-meta">
                    <span className="sp-channel">{archived?.label ?? hit.channelName}</span>
                    {archived ? <span>{t('search.archive')}</span> : null}
                    {who ? <span>{who}</span> : null}
                    <time dateTime={new Date(hit.createdAt).toISOString()}>{when.format(hit.createdAt)}</time>
                  </span>
                  <span className="sp-snippet">
                    {before}
                    <mark>{match}</mark>
                    {after}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
        {state.kind === 'done' && state.nextBefore ? (
          <div className="sp-more">
            {state.moreFailed ? <span className="sp-error">{t('search.moreFailed')}</span> : null}
            <button type="button" className="btn ghost sm" disabled={state.loadingMore} onClick={() => void more()}>
              {t('search.more')}
            </button>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
