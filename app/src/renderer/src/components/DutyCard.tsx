/**
 * S242: 设置页的「值班」开关（默认开）。
 * 桌面版开关存在主进程 `<userData>/duty-settings.json`，经由 preload 桥
 * `window.tellurion.dutyEnabled` 读写；没有这个桥（浏览器 / 手机壳 / 旧 preload）时不显示这张卡。
 */
import { useI18n } from '@/i18n';
import { useDutyEnabled } from '@/lib/dutyEnabled';

export function DutyCard() {
  const { t } = useI18n();
  const duty = useDutyEnabled();
  if (!duty.available) return null;

  return (
    <div className="card s-card" data-testid="duty-card">
      <div className="s-card-head">
        <span className="s-card-title">{t('settings.duty.title')}</span>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '10px 12px',
          borderRadius: 10,
          background: 'var(--bg-subtle)',
        }}
      >
        <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.5 }}>{t('settings.duty.desc')}</div>
        <button
          type="button"
          role="switch"
          aria-checked={duty.enabled}
          aria-label={t('settings.duty.title')}
          onClick={() => duty.setEnabled(!duty.enabled)}
          className={`dc-switch${duty.enabled ? ' on' : ''}`}
        >
          <span />
        </button>
      </div>
    </div>
  );
}
