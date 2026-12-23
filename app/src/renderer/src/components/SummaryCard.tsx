// S103: one round-summary card (research/summary-design.md §5.1–5.2). Used in two places:
// - the chat room, where a message with kind === 'summary' is drawn as this card;
// -「给你的」drawer, where the latest unread summary is shown in full at the top.
// Header: author (teamDisplayName) + 「总结」 badge + always-shown version + localized short time;
// drawer cards also show the team name. Body: split into 结论 / 还没决定的事 / 下一步 (tolerant
// headings); no headings → whole body as Markdown. Cards longer than 4 lines start collapsed
// showing only the conclusion preview + a fixed「全文」toggle (aria-expanded / aria-controls).
// Footer:「看过了」 button (fixed text; disabled + gray when read or while marking) with a plain
// error beside it when marking failed; optionally the "N more unread" hint in the drawer.

import { useId, useMemo, useState } from 'react';
import type { SummaryRow } from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import { Markdown } from '@/components/Markdown';
import { responderModelLabel } from '@/lib/responderLabel';
import {
  SUMMARY_SECTION_KEYS,
  SUMMARY_SECTION_ORDER,
  isSummaryCollapsible,
  parseSummary,
  summaryCollapsedLines,
} from '@/lib/summary';

export interface SummaryCardProps {
  summary: Pick<SummaryRow, 'roundId' | 'version' | 'body' | 'createdAt' | 'readAt'>;
  /** Display name of the author (already resolved through teamDisplayName when the partner is known). */
  authorName: string;
  /** S159: provider id that wrote a responder summary (deepseek/claude/codex/gemini); null for partner summaries. */
  responder?: string | null;
  /** Drawer cards show which team this summary belongs to (channel.name). */
  teamName?: string | null;
  /** Number of earlier unread summaries that will be marked read together (drawer only). */
  unreadMore?: number;
  /** Mark-read in flight for this summary (button disabled, text unchanged). */
  marking?: boolean;
  /** Plain-language error shown beside the button when marking read failed. */
  readError?: string | null;
  /**
   * Called when「看过了」is pressed. Omit to render the card without a mark-read button (e.g. a
   * summary message whose collaboration row could not be matched) or, when `readOnlyFooter` is set,
   * as a non-interactive footer.
   */
  onMarkRead?: (roundId: string) => void;
  /** True when the card has no matching collaboration row: shows no mark-read button at all. */
  noReadAction?: boolean;
  variant?: 'feed' | 'drawer';
}

function when(at: number) {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export function SummaryCard({
  summary,
  authorName,
  responder = null,
  teamName,
  unreadMore = 0,
  marking = false,
  readError = null,
  onMarkRead,
  noReadAction = false,
  variant = 'feed',
}: SummaryCardProps) {
  const { t } = useI18n();
  const bodyId = useId();
  const parsed = useMemo(() => parseSummary(summary.body), [summary.body]);
  const collapsible = useMemo(() => isSummaryCollapsible(summary.body), [summary.body]);
  const preview = useMemo(() => summaryCollapsedLines(summary.body, 2), [summary.body]);
  const [expanded, setExpanded] = useState(false);
  const isRead = summary.readAt != null;
  const showCollapsed = collapsible && !expanded;

  const sections = parsed.hasSections ? (
    <>
      {parsed.preamble ? <Markdown className="summary-sec-body" text={parsed.preamble} /> : null}
      {SUMMARY_SECTION_ORDER.map((key) => {
        const sec = parsed.sections.find((s) => s.key === key);
        if (!sec) return null;
        return (
          <section key={key} className="summary-sec" data-section={key}>
            <h4 className="summary-sec-title">{t(SUMMARY_SECTION_KEYS[key])}</h4>
            {sec.body ? <Markdown className="summary-sec-body" text={sec.body} /> : null}
          </section>
        );
      })}
    </>
  ) : (
    <Markdown className="summary-sec-body" text={summary.body} />
  );

  const createdAt = typeof summary.createdAt === 'number' && summary.createdAt > 0 ? summary.createdAt : null;
  // S159: a responder-written summary names the model in its badge; unknown models fall back to the plain badge.
  const responderName = responderModelLabel(responder);

  // S103b:「全文／收起」sits on the same bottom row as「看过了」(left / right). Orphan cards without a
  // footer keep it as a standalone button.
  const toggle = collapsible ? (
    <button
      type="button"
      className="summary-toggle"
      aria-expanded={expanded}
      aria-controls={bodyId}
      onClick={() => setExpanded((v) => !v)}
      onKeyDown={(e) => {
        // Enter / Space toggle in every environment (jsdom does not synthesise the click).
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.repeat) return;
        e.preventDefault();
        setExpanded((v) => !v);
      }}
    >
      {expanded ? t('summary.collapse') : t('summary.fulltext')}
    </button>
  ) : null;

  return (
    <article
      className={`q-card summary-card${variant === 'drawer' ? ' summary-card-drawer' : ''}`}
      data-round={summary.roundId}
      data-read={isRead ? 'true' : 'false'}
      aria-label={t('summary.cardLabel', { author: authorName })}
    >
      <header className="summary-head">
        {teamName ? <span className="summary-team">{teamName}</span> : null}
        <span className="summary-author">{authorName}</span>
        <span className="summary-badge">
          {responderName ? t('summary.badgeResponder', { name: responderName }) : t('summary.badge')}
        </span>
        <span className="summary-version">{t('summary.version', { version: summary.version })}</span>
        {createdAt !== null ? (
          <time className="summary-time" dateTime={new Date(createdAt).toISOString()}>
            {when(createdAt)}
          </time>
        ) : null}
      </header>

      <div id={bodyId} className="summary-body">
        {showCollapsed ? (
          preview.length > 0 ? (
            <Markdown className="summary-preview" text={preview.join('\n')} />
          ) : null
        ) : (
          sections
        )}
      </div>

      {unreadMore > 0 ? (
        <div className="summary-unread-more">{t('summary.unreadMore', { count: unreadMore })}</div>
      ) : null}

      {!noReadAction || unreadMore > 0 ? (
        <footer className="summary-foot">
          <div className="summary-foot-left">{toggle}</div>
          {!noReadAction && onMarkRead ? (
            <span className="summary-read-wrap">
              {readError ? (
                <span className="summary-read-error" role="alert">
                  {readError}
                </span>
              ) : null}
              <button
                type="button"
                className={`btn sm summary-read${isRead ? ' is-read' : ''}`}
                disabled={isRead || marking}
                aria-busy={marking ? true : undefined}
                onClick={() => onMarkRead(summary.roundId)}
              >
                {t('summary.markRead')}
              </button>
            </span>
          ) : null}
        </footer>
      ) : (
        toggle
      )}
    </article>
  );
}
