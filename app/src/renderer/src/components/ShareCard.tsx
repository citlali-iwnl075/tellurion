// S162 (#42): the "分享卡" poster. Rendered both in the preview dialog and in the hidden
// `?window=share-card` window that main captures into a PNG, so it must stay self-contained
// (only the card's own classes, no app layout dependencies).

import { BrandMark } from '@/components/Brand';
import { Markdown } from '@/components/Markdown';
import { SHARE_CARD_WIDTH, type ShareCardOptions, type ShareCardPayload } from '../../../shared/shareCard';

export interface ShareCardProps extends ShareCardOptions {
  payload: ShareCardPayload;
}

export function ShareCard({ payload, theme, showQuestion, showProcess }: ShareCardProps) {
  const question = showQuestion ? payload.question : null;
  const meta = showProcess ? payload.meta : null;
  const process = showProcess ? payload.process : null;
  const chips = process ? process.chips : [];
  const showProcessRow = showProcess && process !== null && chips.length > 0;
  const hasAnswer = payload.answer.trim().length > 0;
  return (
    <div className="sc-card" data-theme={theme} data-share-card="" style={{ width: SHARE_CARD_WIDTH }}>
      <div className="sc-head">
        <div className="sc-title">{payload.title}</div>
        <div className="sc-byline">
          <span className="sc-speaker">{payload.speaker}</span>
          <span className="sc-sep" aria-hidden="true">·</span>
          <span className="sc-date">{payload.dateLabel}</span>
          {meta ? <span className="sc-model">{meta}</span> : null}
        </div>
      </div>
      {showProcessRow && process ? (
        <div className="sc-process">
          <span className="sc-process-label">{process.title}</span>
          <span className="sc-chips">
            {chips.map((c, i) => (
              <span className="sc-chip" key={`${c.text}-${i}`}>
                <span className="sc-chip-text">{c.text}</span>
                {c.count > 0 ? <span className="sc-chip-n">{c.count}</span> : null}
              </span>
            ))}
          </span>
        </div>
      ) : null}
      {question ? (
        <div className="sc-question">
          <div className="sc-question-text">{question}</div>
          {payload.questionNote ? <div className="sc-question-note">{payload.questionNote}</div> : null}
        </div>
      ) : null}
      {hasAnswer ? <Markdown className="sc-answer" text={payload.answer} /> : null}
      <div className="sc-foot">
        <BrandMark size={18} />
        <span className="sc-brand">Tellurion</span>
      </div>
    </div>
  );
}
