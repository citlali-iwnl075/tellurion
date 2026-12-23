// S77: 「排队中 N」 chip + queue list (first row is next, the rest can be sent first).
// S131: pulled out of ParallelView so the team room's 「排队 N 条」 opens the same list.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DirectActivity, Message, QueuedRun } from '../../../../../../protocol/index';
import { serviceBridge } from '@/lib/service';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';

const QUEUE_LINE_MAX = 60;

/** First line of a queued message, cut short so the queue list stays one line per item. */
function queueLine(text: string): string {
  const first = (text.split(/\r?\n/)[0] ?? '').trim();
  return first.length > QUEUE_LINE_MAX ? `${first.slice(0, QUEUE_LINE_MAX)}…` : first;
}

/** Plain-language reason a 「优先发送」 was refused. */
function queueErrorKey(res: { code?: string; status?: number }): MessageKey {
  if (res.code === 'NOT_FOUND' || res.status === 404) return 'queue.gone';
  if (res.status === 409 || (res.code ?? '').includes('REVISION') || (res.code ?? '').includes('409')) return 'queue.alreadyStarted';
  return 'queue.failed';
}

export function QueueBox({
  queue,
  messages,
  idPrefix,
  resetKey,
  label,
  chipClassName = 'pv-queue-chip',
  onPrioritized,
}: {
  /** Queued runs of one partner lane, in send order. */
  queue: QueuedRun[];
  /** Messages of the channel the queued runs point at, to show each message's first line. */
  messages: Message[];
  /** DOM id for the opened list (aria-controls). */
  idPrefix: string;
  /** Changing it closes the list and clears errors/「优先发送」 state (channel or partner switch). */
  resetKey: string;
  /** Text on the chip (already translated). */
  label: string;
  chipClassName?: string;
  /** Answers of a successful 「优先发送」 (the newer seq wins over live activity, same as SSE). */
  onPrioritized?: (activity: DirectActivity) => void;
}) {
  const { t } = useI18n();
  const [queueOpen, setQueueOpen] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [prioritizing, setPrioritizing] = useState<string | null>(null);
  const queueBox = useRef<HTMLDivElement>(null);
  const queueChip = useRef<HTMLButtonElement>(null);
  // Reset before the chip is interactive. A passive reset on mount could
  // run after the first click and immediately hide the newly opened list.
  useLayoutEffect(() => {
    setQueueOpen(false);
    setQueueError(null);
    setPrioritizing(null);
  }, [resetKey]);
  useEffect(() => {
    if (queueOpen && queue.length === 0) setQueueOpen(false);
  }, [queueOpen, queue.length]);
  // Layout effect: the Esc / outside-click listeners must be in place in the same commit that
  // shows the list (a tap right after it opens is never missed).
  useLayoutEffect(() => {
    if (!queueOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setQueueOpen(false);
      queueChip.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      if (queueBox.current && !queueBox.current.contains(e.target as Node)) setQueueOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [queueOpen]);
  const prioritize = async (runId: string) => {
    const bridge = serviceBridge();
    if (!bridge?.prioritizeRun || prioritizing !== null) return;
    setPrioritizing(runId);
    setQueueError(null);
    try {
      const res = await bridge.prioritizeRun(runId);
      if (res.ok) onPrioritized?.(res.data);
      else setQueueError(t(queueErrorKey(res)));
    } catch {
      setQueueError(t('queue.failed'));
    } finally {
      setPrioritizing(null);
    }
  };
  return (
    <div className="pv-queue" data-open={queueOpen ? '' : undefined} ref={queueBox}>
      <button
        ref={queueChip}
        type="button"
        className={chipClassName}
        aria-haspopup="dialog"
        aria-expanded={queueOpen}
        aria-controls={queueOpen ? idPrefix : undefined}
        disabled={queue.length === 0}
        onClick={() => {
          setQueueError(null);
          setQueueOpen((v) => !v);
        }}
      >
        {label}
      </button>
      {queueOpen ? (
        <div id={idPrefix} className="pv-queue-pop" role="dialog" aria-label={t('queue.listLabel')}>
          <ul className="pv-queue-list">
            {queue.map((item, index) => {
              const msg = messages.find((m) => m.id === item.messageId);
              const line = msg ? queueLine(msg.text) : '';
              const text = line || `#${item.channelSeq}`;
              return (
                <li key={item.runId} className="pv-queue-item">
                  <span className="pv-queue-text" title={text}>
                    {text}
                  </span>
                  {index === 0 ? (
                    <span className="pv-queue-next">{t('queue.next')}</span>
                  ) : (
                    <button
                      type="button"
                      className="btn ghost sm pv-queue-go"
                      disabled={prioritizing !== null}
                      onClick={() => void prioritize(item.runId)}
                    >
                      {t('queue.prioritize')}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {queue.length === 0 ? <p className="pv-queue-empty">{t('queue.empty')}</p> : null}
          {queueError ? (
            <p className="pv-queue-error" role="alert">
              {queueError}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
