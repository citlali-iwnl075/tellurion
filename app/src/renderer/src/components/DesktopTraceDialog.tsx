import { useEffect, useState } from 'react';
import {
  manualSkillContentFromTrace,
  type DesktopTrace,
  type DesktopTraceStepReview,
} from '../../../shared/control/desktopTrace';
import { useFallbackText } from '@/lib/fallbackText';
import { desktopTaskBridge } from '@/lib/desktopTask';
import { SaveSkillDialog } from './SaveSkillDialog';

/**
 * S214 B2/B3: preview the desktop task trace kept in main-process memory before anything leaves
 * the app. The user can uncheck steps, delete a step's detail, mask a step's typed text, discard
 * the trace, or ask the partner to draft a skill from exactly the steps left visible here.
 */
export function DesktopTraceDialog({
  channelId,
  trace,
  onClose,
  onDiscarded,
}: {
  channelId: string;
  trace: DesktopTrace;
  onClose: () => void;
  onDiscarded: () => void;
}) {
  const tx = useFallbackText();
  const [choices, setChoices] = useState(() =>
    trace.steps.map(() => ({ excluded: false, detailDropped: false, inputMasked: false }))
  );
  const [busy, setBusy] = useState<'draft' | 'discard' | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [errorFallback, setErrorFallback] = useState('');
  const [save, setSave] = useState<{ name?: string; description?: string; content: string } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !save) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, save, onClose]);

  const kept: DesktopTraceStepReview[] = [];
  trace.steps.forEach((step, i) => {
    const c = choices[i];
    if (!c || c.excluded) return;
    const out: DesktopTraceStepReview = { tool: step.tool, ok: step.ok, summary: step.summary };
    if (!step.ok && step.code) out.code = step.code;
    if (step.detail && !c.detailDropped) out.detail = step.detail;
    if (step.input && !c.inputMasked) out.input = step.input;
    kept.push(out);
  });

  const patch = (i: number, change: Partial<{ excluded: boolean; detailDropped: boolean; inputMasked: boolean }>): void => {
    setChoices((prev) => prev.map((c, idx) => (idx === i ? { ...c, ...change } : c)));
  };

  const fail = (key: string, fallback: string): void => {
    setErrorKey(key);
    setErrorFallback(fallback);
  };

  const discard = async (): Promise<void> => {
    if (busy) return;
    const bridge = desktopTaskBridge();
    if (!bridge?.discardTrace) {
      onDiscarded();
      onClose();
      return;
    }
    setBusy('discard');
    setErrorKey(null);
    try {
      const res = await bridge.discardTrace(channelId);
      if (res?.ok) {
        onDiscarded();
        onClose();
      } else {
        fail('trace.discardFailed', '没能丢弃这次记录，请再试一次');
        setBusy(null);
      }
    } catch {
      fail('trace.discardFailed', '没能丢弃这次记录，请再试一次');
      setBusy(null);
    }
  };

  const draft = async (): Promise<void> => {
    if (busy) return;
    if (kept.length === 0) {
      fail('trace.empty', '至少要保留一步，或者丢弃这次记录');
      return;
    }
    const bridge = desktopTaskBridge();
    if (!bridge?.draftSkill) {
      fail('trace.errFailed', '整理没成功，可以直接手填');
      return;
    }
    setBusy('draft');
    setErrorKey(null);
    try {
      const res = await bridge.draftSkill(channelId, { steps: kept });
      if (res?.ok) {
        setSave({ name: res.data.name, description: res.data.description, content: res.data.content });
      } else {
        switch (res?.code) {
          case 'NO_TRACE':
            fail('trace.errNoTrace', '这次操作记录已经不在了');
            break;
          case 'NO_PROVIDER':
            fail('trace.errNoProvider', '没有可用的伙伴模型可整理（请先设定 API Key），可以直接手填');
            break;
          case 'UNPARSED':
            fail('trace.errUnparsed', '伙伴整理的结果格式不对，可以直接手填');
            break;
          default:
            fail('trace.errFailed', '整理没成功，可以直接手填');
        }
      }
    } catch {
      fail('trace.errFailed', '整理没成功，可以直接手填');
    } finally {
      setBusy(null);
    }
  };

  const manual = (): void => {
    if (busy) return;
    if (kept.length === 0) {
      fail('trace.empty', '至少要保留一步，或者丢弃这次记录');
      return;
    }
    setErrorKey(null);
    setSave({ content: manualSkillContentFromTrace(trace, { steps: kept }) });
  };

  if (save) {
    return <SaveSkillDialog text={save.content} initial={save} onClose={() => setSave(null)} />;
  }

  const meta = tx('trace.meta', '{{program}} · {{count}} 步 · 请求：{{text}}', {
    program: trace.targetProgram,
    count: String(trace.steps.length),
    text: trace.userText,
  });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal trace-dialog" role="dialog" aria-modal="true" aria-labelledby="trace-dialog-title">
        <h2 className="modal-title" id="trace-dialog-title">
          {tx('trace.title', '把这次操作存成技能')}
        </h2>
        <div className="modal-hint trace-meta">{meta}</div>
        <div className="modal-hint trace-privacy">
          {tx(
            'trace.privacy',
            '这里是这次电脑操作的步骤摘要（只放在主程序内存里，没截图、没读输入框的值）。送模型整理前请确认下面留下的内容。'
          )}
        </div>
        <div className="trace-steps">
          {trace.steps.map((step, i) => {
            const c = choices[i] ?? { excluded: false, detailDropped: false, inputMasked: false };
            return (
              <div key={i} className={`trace-step${c.excluded ? ' excluded' : ''}${step.ok ? '' : ' failed'}`}>
                <div className="trace-step-head">
                  <label className="trace-step-check">
                    <input
                      type="checkbox"
                      checked={!c.excluded}
                      aria-label={tx('trace.include', '保留这一步')}
                      onChange={(e) => patch(i, { excluded: !e.target.checked })}
                    />
                    <span className="trace-step-no">#{i + 1}</span>
                  </label>
                  <code className="trace-step-tool">{step.tool}</code>
                  <span className={`trace-step-ok${step.ok ? '' : ' bad'}`}>
                    {step.ok ? tx('trace.ok', '成功') : tx('trace.failed', '未成功')}
                    {!step.ok && step.code ? ` · ${step.code}` : ''}
                  </span>
                  <span className="trace-step-summary">{step.summary}</span>
                </div>
                {step.detail ? (
                  <div className="trace-step-detail">
                    <div className="trace-step-line">
                      <span className="trace-step-label">{tx('trace.detail', '详情')}</span>
                      {c.detailDropped ? (
                        <span className="trace-step-gone">{tx('trace.detailDropped', '详情已删除（不会送出）')}</span>
                      ) : (
                        <span className="trace-step-text">{step.detail}</span>
                      )}
                      {!c.excluded ? (
                        <button
                          type="button"
                          className="btn sm trace-step-btn"
                          disabled={busy !== null}
                          onClick={() => patch(i, { detailDropped: !c.detailDropped })}
                        >
                          {c.detailDropped
                            ? tx('trace.restoreDetail', '恢复详情')
                            : tx('trace.dropDetail', '删除详情')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {step.input ? (
                  <div className="trace-step-detail">
                    <div className="trace-step-line">
                      <span className="trace-step-label">{tx('trace.input', '输入文字')}</span>
                      {c.inputMasked ? (
                        <span className="trace-step-gone">{tx('trace.masked', '已打码（不会送出）')}</span>
                      ) : (
                        <span className="trace-step-text">{step.input}</span>
                      )}
                      {!c.excluded ? (
                        <button
                          type="button"
                          className="btn sm trace-step-btn"
                          disabled={busy !== null}
                          onClick={() => patch(i, { inputMasked: !c.inputMasked })}
                        >
                          {c.inputMasked ? tx('trace.unmaskInput', '恢复') : tx('trace.maskInput', '打码')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        {errorKey ? (
          <div className="save-skill-err trace-err" role="alert">
            {tx(errorKey, errorFallback)}
          </div>
        ) : null}
        <div className="modal-actions trace-actions">
          <button
            type="button"
            className="btn sm trace-discard"
            onClick={() => void discard()}
            disabled={busy !== null}
          >
            {tx('trace.discard', '丢弃这次记录')}
          </button>
          <span className="trace-actions-gap" />
          <button type="button" className="btn sm" onClick={onClose} disabled={busy !== null}>
            {tx('common.cancel', '取消')}
          </button>
          <button type="button" className="btn sm" onClick={manual} disabled={busy !== null || kept.length === 0}>
            {tx('trace.manual', '直接手填')}
          </button>
          <button
            type="button"
            className="btn sm primary"
            onClick={() => void draft()}
            disabled={busy !== null || kept.length === 0}
          >
            {busy === 'draft' ? tx('trace.drafting', '整理中…') : tx('trace.draft', '请伙伴整理成技能')}
          </button>
        </div>
      </div>
    </div>
  );
}
