import { useId } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { CodexHistoryControl, CodexHistoryMode } from '@/lib/codexHistory';

const MODES: readonly CodexHistoryMode[] = ['off', 'team', 'task'];

/** S424: where Codex conversations are kept. Sits in the partners card next to the Claude switch. */
export function CodexHistoryRow({ control }: { control: CodexHistoryControl }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="codex-history" data-testid="codex-history">
      <div id={`${id}-title`} className="codex-history-title">{t('settings.codexHistory.title')}</div>
      <div id={`${id}-desc`} className="codex-history-desc">{t('settings.codexHistory.desc')}</div>
      <div className="seg-group" role="radiogroup" aria-labelledby={`${id}-title`} aria-describedby={`${id}-desc`}>
        {MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={control.mode === mode}
            className={`seg${control.mode === mode ? ' active' : ''}`}
            disabled={control.saving}
            onClick={() => control.choose(mode)}
          >
            {t(`settings.codexHistory.${mode}` as MessageKey)}
          </button>
        ))}
      </div>
      {control.failed ? <div role="alert" className="codex-history-error">{t('settings.codexHistory.failed')}</div> : null}
    </div>
  );
}
