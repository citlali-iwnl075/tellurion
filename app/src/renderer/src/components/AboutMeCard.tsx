/**
 * S323「关于我」：设置页的自我介绍卡片。
 * 写一次，所有伙伴开工时都会看到（主进程以「关于使用者」段落附在提示词里，空白不附）。
 * 只存在这台电脑（`<userData>/about-me.json`），不写进 CLAUDE.md / AGENTS.md，也不碰 `~/.claude`、`~/.codex`。
 */
import { useState } from 'react';
import { useI18n } from '@/i18n';
import { ABOUT_ME_MAX_LENGTH, useAboutMe } from '@/lib/aboutMe';

export function AboutMeCard() {
  const { t } = useI18n();
  const { saved, loaded, available, save } = useAboutMe();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saved' | 'failed'>('idle');

  if (!available) return null;

  const value = draft ?? saved;
  const count = value.length;
  const tooLong = count > ABOUT_ME_MAX_LENGTH;
  const dirty = value !== saved;

  const onChange = (next: string) => {
    setDraft(next);
    setStatus('idle');
  };

  const onSave = async () => {
    if (busy || tooLong || !dirty) return;
    setBusy(true);
    const code = await save(value);
    setBusy(false);
    if (code === null) {
      setDraft(null);
      setStatus('saved');
    } else if (code !== 'TOO_LONG') {
      setStatus('failed');
    }
  };

  return (
    <div className="card s-card" data-testid="about-me-card">
      <div className="s-card-head">
        <span className="s-card-title">{t('settings.aboutMe.title')}</span>
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('settings.aboutMe.desc')}</div>
      <textarea
        aria-label={t('settings.aboutMe.title')}
        placeholder={t('settings.aboutMe.placeholder')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={5}
        spellCheck={false}
        style={{
          width: '100%',
          boxSizing: 'border-box',
          resize: 'vertical',
          minHeight: 96,
          padding: '10px 12px',
          borderRadius: 10,
          border: `1px solid ${tooLong ? 'var(--danger)' : 'var(--border)'}`,
          background: 'var(--bg-subtle)',
          color: 'var(--text)',
          fontSize: 13,
          lineHeight: 1.55,
          fontFamily: 'inherit',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <span
          data-testid="about-me-count"
          style={{ fontSize: 11.5, color: tooLong ? 'var(--danger)' : 'var(--text-2)' }}
        >
          {count} / {ABOUT_ME_MAX_LENGTH}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {tooLong ? (
            <span role="alert" style={{ fontSize: 11.5, color: 'var(--danger)' }}>
              {t('settings.aboutMe.tooLong')}
            </span>
          ) : status === 'saved' ? (
            <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{t('settings.aboutMe.saved')}</span>
          ) : status === 'failed' ? (
            <span role="alert" style={{ fontSize: 11.5, color: 'var(--danger)' }}>
              {t('settings.aboutMe.failed')}
            </span>
          ) : null}
          <button
            type="button"
            className="btn primary sm"
            disabled={!loaded || busy || tooLong || !dirty}
            onClick={() => void onSave()}
          >
            {t('settings.aboutMe.save')}
          </button>
        </div>
      </div>
    </div>
  );
}
