import { useI18n } from '@/i18n';

// S182 (#27): 「重开时检查未送达讯息」——重开后输入框空着，而上一轮送出被中断时，
// 在输入框上方提示「上次发送被中断了，可以重送」。按「放回输入框」只把原文放回输入框并聚焦，
// 不自动送出（中断后 CLI 可能已改过档，让用户确认后再按发送）。
// 关掉（×）就永远不再为这条消息提示；用户自己按「中断／全部停下」的轮次不会出现。
export interface ResendNoticeProps {
  onResend: () => void;
  onClose: () => void;
}

export function ResendNotice({ onResend, onClose }: ResendNoticeProps) {
  const { t } = useI18n();
  return (
    <div className="resend-notice" role="status">
      <span className="resend-notice-text">{t('team.resendHint')}</span>
      <button type="button" className="btn sm resend-notice-btn" onClick={onResend}>
        {t('team.resend')}
      </button>
      <button type="button" className="btn ghost sm resend-notice-close" aria-label={t('team.resendClose')} onClick={onClose}>
        ×
      </button>
    </div>
  );
}
