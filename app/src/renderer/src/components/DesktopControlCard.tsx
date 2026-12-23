import { useId } from 'react';
import { useI18n } from '@/i18n';
import { useCommandBarState } from '@/lib/commandBar';
import { voiceControlBridge } from '@/lib/voiceTalk';
import '@/styles/voiceControl.css';
import { SHORTCUTS, setDesktopControl, useDesktopControl, type DesktopScope } from '@/lib/desktopControl';

function Switch({ on, label, onToggle }: { on: boolean; label: string; onToggle: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className={`dc-switch${on ? ' on' : ''}`} onClick={onToggle}>
      <span />
    </button>
  );
}

/** Settings → 电脑操控: whether partners may ask to use this computer, how far, and the floating command bar. */
export function DesktopControlCard() {
  const { t } = useI18n();
  const s = useDesktopControl();
  const scopeId = useId();
  const keyId = useId();
  // S156 (#100): whether the floating command bar's global shortcut could be registered.
  const barState = useCommandBarState(s.commandBarEnabled, s.shortcut);

  return (
    <div className="card s-card dc-card">
      <div className="s-card-head">
        <span className="s-card-title">{t('settings.control.title')}</span>
        <span className={`pill${s.enabled ? ' ok' : ''}`}>{t(s.enabled ? 'settings.control.on' : 'settings.control.off')}</span>
      </div>

      <div className="dc-row">
        <div>
          <div className="dc-name">{t('settings.control.enable')}</div>
          <div className="dc-hint">{t('settings.control.enableHint')}</div>
        </div>
        <Switch on={s.enabled} label={t('settings.control.enable')} onToggle={() => setDesktopControl({ enabled: !s.enabled })} />
      </div>

      {s.enabled ? (
        <div className="dc-field">
          <span className="dc-label" id={scopeId}>
            {t('settings.control.scope')}
          </span>
          <div className="seg-group" role="radiogroup" aria-labelledby={scopeId}>
            {(['desktop', 'window'] as DesktopScope[]).map((v) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={s.scope === v}
                className={`seg${s.scope === v ? ' active' : ''}`}
                onClick={() => setDesktopControl({ scope: v })}
              >
                {t(v === 'desktop' ? 'settings.control.scopeDesktop' : 'settings.control.scopeWindow')}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="dc-row">
        <div>
          <div className="dc-name">{t('settings.control.bar')}</div>
          <div className="dc-hint">{t('settings.control.barHint')}</div>
        </div>
        <Switch on={s.commandBarEnabled} label={t('settings.control.bar')} onToggle={() => setDesktopControl({ commandBarEnabled: !s.commandBarEnabled })} />
      </div>

      {s.commandBarEnabled ? (
        <div className="dc-field">
          <label className="dc-label" htmlFor={keyId}>
            {t('settings.control.shortcut')}
          </label>
          <select id={keyId} className="ps-model" value={s.shortcut} onChange={(e) => setDesktopControl({ shortcut: e.target.value })}>
            {SHORTCUTS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          {voiceControlBridge() ? <p className="dc-hint dc-hold">{t('voice.settings.hold')}</p> : null}
          {barState && !barState.shortcutOk ? (
            <p className="dc-warn" role="alert">
              {t('settings.control.shortcutTaken')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
