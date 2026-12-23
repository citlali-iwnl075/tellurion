// S88/S88b: a partner reply's finished run.
// Collapsed: a compact summary toggle in the reply's top row next to the time (「思考 7 秒 · 2 步」),
// which adds no line height. Expanded: the step card stays below the reply text.
// Nothing to show (no snapshot, empty steps, failed query, old service) → no button at all.

import type { KeyboardEvent } from 'react';
import type { RunSteps } from '../../../../../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { stepKey } from '@/lib/activity';
import { useI18n } from '@/i18n';

type TFn = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** What the toggle/panel need: a reply's snapshot, or any run-shaped live activity (S94 parallel view). */
export type StepsRun = Pick<RunSteps, 'replyId' | 'thinkingSeconds' | 'steps'>;

/** Stable id of the expanded card, referenced by the toggle's aria-controls. */
export function stepsPanelId(replyId: string): string {
  return `team-steps-${replyId}`;
}

export interface StepsSummary {
  /** Visible button text: 「思考 7 秒 · 2 步」; no thinking seconds → 「2 步」. */
  text: string;
  /** Accessible label: 「查看步骤：思考 7 秒，2 步」. */
  aria: string;
}

/** The collapsed button text depends only on the run data — never on expanded/collapsed state. */
export function stepsSummary(run: Pick<RunSteps, 'thinkingSeconds' | 'steps'>, t: TFn, locale: string): StepsSummary {
  const parts: string[] = [];
  if (run.thinkingSeconds > 0) parts.push(t('parallel.thinking', { seconds: run.thinkingSeconds }));
  if (run.steps.length > 0) parts.push(t('team.stepsCount', { count: run.steps.length }));
  const ariaSep = locale === 'en' ? ', ' : locale === 'ja' ? '、' : '，';
  return {
    text: parts.join(' · '),
    aria: t('team.stepsAria', { detail: parts.join(ariaSep) }),
  };
}

/** The toggle that sits in the message's top row next to the time. Empty steps → nothing. */
export function ReplyStepsToggle({ run, open, onToggle }: { run: StepsRun | null; open: boolean; onToggle: () => void }) {
  const { t, locale } = useI18n();
  if (!run || run.steps.length === 0) return null;
  const { text, aria } = stepsSummary(run, t, locale);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    // Enter/Space toggle here so it works the same in tests and stops the native click firing twice.
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onToggle();
  };
  return (
    <button
      type="button"
      className="team-steps-toggle"
      aria-expanded={open}
      aria-controls={stepsPanelId(run.replyId)}
      aria-label={aria}
      onClick={onToggle}
      onKeyDown={onKeyDown}
    >
      {text}
    </button>
  );
}

/** The expanded step card, rendered under the reply text. */
export function ReplyStepsPanel({ run, open }: { run: StepsRun | null; open: boolean }) {
  const { t } = useI18n();
  if (!run || !open || run.steps.length === 0) return null;
  return (
    <div className="team-steps-panel" id={stepsPanelId(run.replyId)}>
      {run.thinkingSeconds > 0 ? <div className="team-steps-thinking">{t('parallel.thinking', { seconds: run.thinkingSeconds })}</div> : null}
      <ol className="team-steps-list">
        {run.steps.map((step, i) => {
          const key = stepKey(step);
          const text = key ? t(key) : step;
          return (
            <li key={`${step}-${i}`} title={text}>
              {text}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
