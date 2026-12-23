// S136 (#48): a partner status dot (with the waiting count next to it when waiting on the user).

import { useI18n } from '@/i18n';
import { partnerStatusView, statusText } from '@/lib/partnerStatus';
import type { PartnerStatus } from '@/mock/data';

export function PartnerStatusDot({
  status,
  waiting = 0,
  showText = false,
}: {
  status: PartnerStatus;
  waiting?: number;
  /** Also show「等你确认·N」next to the dot (other states keep the tooltip only). */
  showText?: boolean;
}) {
  const { t } = useI18n();
  const view = partnerStatusView(status, waiting);
  const text = statusText(view, t);
  return (
    <span className={`p-status p-status-${view.status}`} title={text}>
      <span className="sdot" data-status={view.status} aria-hidden="true" />
      {showText && view.status === 'waiting' ? <span className="p-status-text">{text}</span> : null}
    </span>
  );
}
