// S125 (#37): prompt buttons next to the composer's attachments (old: right click → 「做成图表」).
// Clicking only fills the prompt into the composer; nothing is sent until the reader presses send.

import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { AttachmentChipItem } from './AttachmentChips';
import { chartPrompt, type TFunction } from '../../../shared/batch8/officePrompts';
import { isTabularName } from '@/lib/composerPrefill';

export interface AttachmentPromptActionsProps {
  items: readonly AttachmentChipItem[];
  disabled?: boolean;
  onPrompt: (prompt: string) => void;
}

export function AttachmentPromptActions({ items, disabled, onPrompt }: AttachmentPromptActionsProps) {
  const { t } = useI18n();
  const tables = items.filter((item) => !item.expired && isTabularName(item.name));
  if (tables.length === 0) return null;
  const tr: TFunction = (key, vars) => t(key as MessageKey, vars);
  return (
    <div className="att-prompts">
      {tables.map((item) => (
        <button
          key={item.token}
          type="button"
          className="btn ghost sm att-prompt-btn"
          disabled={disabled}
          title={item.name}
          onClick={() => onPrompt(chartPrompt(tr, item.name))}
        >
          {t('transcribe.makeChart')}
        </button>
      ))}
    </div>
  );
}
