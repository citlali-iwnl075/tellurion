import { useEffect } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { isOwnAuthor } from '@/lib/service';
import { useDisplayName } from '@/components/Profile';

// 引用回复的两张卡（S61）：
//  - QuoteBar       输入框上方：「回复 作者」＋一行截断的原文＋×，Esc 取消，点原文可跳回原讯息
//  - QuotedMessage  讯息里的引用卡：作者＋两行截断的原文，可点（跳回原讯息）

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export interface QuoteData {
  /** Author id of the quoted message; when it is the local owner the quote shows the same name as the feed (「我」/profile name). */
  authorId?: string;
  authorName: string;
  /** Original message text; may be empty when the quoted message only had attachments. */
  text: string;
  /** S384: only these words were quoted; shown instead of the whole text. */
  excerpt?: string;
  /** Optional: how many attachments the quoted message had (shows 「N 个附件」). */
  attachmentCount?: number;
}

/** Same rule as ChatFeed: own messages show the local display name, others keep authorName. */
function quoteAuthorName(quote: QuoteData, myName: string): string {
  return isOwnAuthor(quote.authorId) ? myName : quote.authorName;
}

/** One-line summary: whitespace collapsed, empty text becomes 「（没有文字）」, attachments appended. */
function quoteSummary(quote: QuoteData, t: Translate): string {
  if (quote.excerpt) return quote.excerpt;
  const body = quote.text.replace(/\s+/g, ' ').trim();
  const parts = [body || t('quote.emptyText')];
  if (quote.attachmentCount && quote.attachmentCount > 0) {
    parts.push(t('quote.attachmentsCount', { count: quote.attachmentCount }));
  }
  return parts.join(' · ');
}

export interface QuoteBarProps {
  quote: QuoteData;
  onCancel: () => void;
  /** When given, clicking the quoted text jumps to the original message. */
  onJump?: () => void;
}

export function QuoteBar({ quote, onCancel, onJump }: QuoteBarProps) {
  const { t } = useI18n();
  const myName = useDisplayName();

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const summary = quoteSummary(quote, t);
  return (
    <div className="quote-bar" role="group" aria-label={t('quote.bar')}>
      <span className="quote-bar-stripe" aria-hidden="true" />
      <div className="quote-bar-main">
        <span className="quote-bar-label">{t('quote.replyTo', { name: quoteAuthorName(quote, myName) })}</span>
        {onJump ? (
          <button type="button" className="quote-bar-text quote-bar-jump" title={summary} onClick={onJump}>
            {summary}
          </button>
        ) : (
          <span className="quote-bar-text" title={summary}>
            {summary}
          </span>
        )}
      </div>
      <button type="button" className="quote-bar-cancel" aria-label={t('quote.cancel')} onClick={onCancel}>
        ×
      </button>
    </div>
  );
}

export interface QuotedMessageProps {
  quote: QuoteData;
  /** When given the whole card is a button that jumps to the original message. */
  onJump?: () => void;
  className?: string;
}

export function QuotedMessage({ quote, onJump, className }: QuotedMessageProps) {
  const { t } = useI18n();
  const myName = useDisplayName();
  const summary = quoteSummary(quote, t);
  const classes = ['quote-card', onJump ? 'quote-card-clickable' : '', className ?? ''].filter(Boolean).join(' ');
  const inner = (
    <>
      <span className="quote-card-author">{quoteAuthorName(quote, myName)}</span>
      <span className="quote-card-text">{summary}</span>
    </>
  );
  if (onJump) {
    return (
      <button type="button" className={classes} onClick={onJump} title={summary}>
        {inner}
      </button>
    );
  }
  return <div className={classes}>{inner}</div>;
}
