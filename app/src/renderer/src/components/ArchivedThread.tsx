import { useEffect, useRef, useState } from 'react';
import type { ArchivedDirect, MessagePage } from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import { serviceBridge } from '@/lib/service';
import './archivedThread.css';

const PAGE = 32;

/** A local, read-only history view. Never mount a composer, draft, attachment preview or live column.
 * Leave some room below a search hit. Fetch by its sequence even for very old conversations. */
export function ArchivedThread({ thread, label, target, onBack, onClose }: {
  thread: ArchivedDirect;
  label: string;
  target?: number;
  onBack: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [cursors, setCursors] = useState<(number | null)[]>(() => [
    target && target + 10 < thread.channelSeq ? target + 11 : null,
  ]);
  const before = cursors[cursors.length - 1]!;
  const [page, setPage] = useState<MessagePage | 'error' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const back = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLOListElement>(null);
  useEffect(() => { back.current?.focus(); }, []);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const result = await serviceBridge()?.messages(thread.id, before, PAGE);
        if (live) setPage(result?.ok ? result.data : 'error');
      } catch {
        if (live) setPage('error');
      }
    })();
    return () => { live = false; };
  }, [thread.id, before, attempt]);
  useEffect(() => {
    const list = body.current;
    if (!list) return;
    const hit = list.querySelector('[aria-current="true"]');
    if (hit) hit.scrollIntoView?.({ block: 'center' });
    else list.scrollTop = list.scrollHeight;
  }, [page]);
  const turn = (next: (number | null)[]) => {
    back.current?.focus();
    setPage(null);
    setCursors(next);
  };
  const when = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const older = page && page !== 'error' ? page.nextBefore : null;
  // A hit may open midway through a long thread. Continue from there without
  // skipping a page, or return to the exact page the reader came from.
  const newer = cursors.length > 1 ? cursors.slice(0, -1)
    : [before !== null && before + PAGE <= thread.channelSeq ? before + PAGE : null];
  return (
    <section className="sp-panel sp-archive" role="dialog" aria-modal="true" aria-label={t('search.archive')}
      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); onBack(); } }}>
      <header>
        <button type="button" className="btn ghost sm" onClick={onBack} ref={back}>{t('search.back')}</button>
        <div><strong title={label}>{label}</strong><small>{t('search.archive')}</small></div>
        <button type="button" className="btn ghost sm" onClick={onClose}>{t('common.close')}</button>
      </header>
      {!page ? <p className="sp-note" role="status">{t('search.reading')}</p> : page === 'error' ? (
        <p className="sp-note sp-error" role="alert">{t('search.readError')}
          <button type="button" className="link-btn" onClick={() => { setPage(null); setAttempt(n => n + 1); }}>{t('search.retry')}</button>
        </p>
      ) : (
        <ol ref={body} className="sp-list" tabIndex={0} aria-label={label}>
          {page.items.map(m => (
            <li key={m.id} aria-current={m.channelSeq === target ? 'true' : undefined}>
              <div className="sp-meta"><span className="sp-channel">{m.authorId === 'owner' && m.authorName === 'You' ? t('profile.you') : m.authorName}</span>
                {Number.isFinite(new Date(m.createdAt).getTime()) ? <time>{when.format(m.createdAt)}</time> : null}
              </div>
              <p dir="auto">{m.text}</p>
              {m.attachments?.map(a => <small key={a.id}>{a.name}</small>)}
            </li>
          ))}
        </ol>
      )}
      {page && page !== 'error' && (older !== null || before !== null) ? (
        <div className="sp-more">
          {older !== null ? <button type="button" className="btn ghost sm" onClick={() => turn([...cursors, older])}>{t('search.older')}</button> : null}
          {before !== null ? <button type="button" className="btn ghost sm" onClick={() => turn(newer)}>{t('search.newer')}</button> : null}
          {before !== null && newer[newer.length - 1] !== null ? (
            <button type="button" className="btn ghost sm" onClick={() => turn([null])}>{t('search.latest')}</button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
