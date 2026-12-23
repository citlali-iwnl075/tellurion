// S349: what a pay-as-you-go partner shows instead of quota bars.
// DeepSeek with a readable balance → "余额 ¥409.57"; anything else → "按量计费".
import { useI18n } from '@/i18n';
import { useDeepseekBalance } from '@/lib/deepseekBalance';

export function MeteredLabel({ provider }: { provider?: string }) {
  const { t } = useI18n();
  const balance = useDeepseekBalance(provider === 'deepseek');
  if (!balance) return <>{t('home.noLimit')}</>;
  return (
    <span data-testid="metered-balance" title={new Date(balance.checkedAt).toLocaleString()}>
      {t('providers.balanceValue', { value: balance.text })}
    </span>
  );
}
