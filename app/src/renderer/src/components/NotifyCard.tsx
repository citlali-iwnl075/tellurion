/**
 * S154 (#113): 设置页的「进度通知」开关（默认开）。
 * 桌面版的开关存在主进程 `<userData>/notify/settings.json`；没有桌面桥时只在本机浏览器里模拟。
 */
import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import { host } from '@/lib/host';
import { DEFAULT_NOTIFY_SETTINGS } from '../../../shared/notify/settings';

const LOCAL_KEY = 'tellurion.notify.enabled';

export function NotifyCard() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState<boolean>(DEFAULT_NOTIFY_SETTINGS.enabled);
  const bridge = host()?.notify;

  useEffect(() => {
    let alive = true;
    if (!bridge) {
      try {
        setEnabled(localStorage.getItem(LOCAL_KEY) !== 'false');
      } catch {
        /* default on */
      }
      return () => {
        alive = false;
      };
    }
    void bridge
      .get()
      .then((result) => {
        if (alive && result.ok) setEnabled(result.data.enabled);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  const toggle = () => {
    const next = !enabled;
    if (!bridge) {
      setEnabled(next);
      try {
        localStorage.setItem(LOCAL_KEY, String(next));
      } catch {
        /* ignore */
      }
      return;
    }
    // Only flip the switch once main confirms the write; a failed write keeps the old value.
    void bridge
      .patch({ enabled: next })
      .then((result) => {
        if (result.ok) setEnabled(result.data.enabled);
      })
      .catch(() => undefined);
  };

  return (
    <div className="card s-card" data-testid="notify-card">
      <div className="s-card-head">
        <span className="s-card-title">{t('settings.notify.title')}</span>
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('settings.notify.desc')}</div>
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
        <div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{t('settings.notify.enable')}</div>
          <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{t('settings.notify.hint')}</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t('settings.notify.enable')}
          onClick={toggle}
          className={`dc-switch${enabled ? ' on' : ''}`}
        >
          <span />
        </button>
      </div>
    </div>
  );
}
