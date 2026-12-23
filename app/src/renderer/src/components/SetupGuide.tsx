import { useEffect, useId, useRef, useState } from 'react';
import { useI18n, type Locale } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { NAME_MAX, initialOf, setProfile, squareAvatar, useProfile } from '@/lib/profile';
import { closeSetupGuide } from '@/lib/setupGuide';
import { HousematesImportCard } from './HousematesImport';
import { PartnerChoices } from './PartnerAccess';
import { PartnerSettingsList } from './PartnerSettings';
import { ProviderSettingsCard } from './ProviderSettings';

/** Setup assistant S3 "constellation sliders" (design in design/icons/). */
export function SetupMark({ size = 52 }: { size?: number }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg width={size} height={size} viewBox="0 0 80 80" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={`s3-${id}`} x1="6" y1="4" x2="74" y2="76" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6462E8" />
          <stop offset="100%" stopColor="#4340B8" />
        </linearGradient>
      </defs>
      <rect width="80" height="80" rx="18" fill={`url(#s3-${id})`} />
      <circle cx="40" cy="40" r="29" stroke="#FFFFFF" strokeOpacity="0.14" strokeWidth="1.5" />
      <polyline points="29,25 52,40 34,55" stroke="#FAF9F6" strokeOpacity="0.35" strokeWidth="1.6" strokeDasharray="3 3" strokeLinejoin="round" />
      <g stroke="#FAF9F6" strokeLinecap="round" strokeWidth="4">
        <line x1="18" y1="25" x2="62" y2="25" strokeOpacity="0.32" />
        <line x1="18" y1="25" x2="29" y2="25" />
        <line x1="18" y1="40" x2="62" y2="40" strokeOpacity="0.32" />
        <line x1="18" y1="40" x2="52" y2="40" />
        <line x1="18" y1="55" x2="62" y2="55" strokeOpacity="0.32" />
        <line x1="18" y1="55" x2="34" y2="55" />
      </g>
      <circle cx="29" cy="25" r="6" fill="#FAF9F6" />
      <circle cx="29" cy="25" r="2.7" fill="#D97757" />
      <circle cx="52" cy="40" r="6" fill="#FAF9F6" />
      <circle cx="52" cy="40" r="2.7" fill="#5856D6" />
      <circle cx="34" cy="55" r="6" fill="#FAF9F6" />
      <circle cx="34" cy="55" r="2.7" fill="#0B8CA0" />
    </svg>
  );
}

const STEPS = ['profile', 'connect', 'models', 'import', 'done'] as const;
type Step = (typeof STEPS)[number];

const LOCALES: { locale: Locale; labelKey: MessageKey }[] = [
  { locale: 'zh-CN', labelKey: 'settings.locale.zh-CN' },
  { locale: 'zh-TW', labelKey: 'settings.locale.zh-TW' },
  { locale: 'en', labelKey: 'settings.locale.en' },
  { locale: 'ja', labelKey: 'settings.locale.ja' },
];

/** Step 1: name, avatar and interface language. Saved when the user moves on. */
function ProfileStep({ draft, setDraft }: { draft: Draft; setDraft: (d: Draft) => void }) {
  const { t, locale, setLocale } = useI18n();
  const [bad, setBad] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const nameId = useId();

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setBad(false);
    try {
      setDraft({ ...draft, avatar: await squareAvatar(f) });
    } catch {
      setBad(true);
    }
  };

  return (
    <div className="sg-profile">
      <div className="profile-editor-row">
        {draft.avatar ? (
          <img className="p-badge p-user p-face profile-preview" src={draft.avatar} alt="" aria-hidden="true" />
        ) : (
          <span className="p-badge p-user profile-preview" aria-hidden="true">
            {initialOf(draft.name.trim(), t('profile.you'))}
          </span>
        )}
        <label className="profile-name" htmlFor={nameId}>
          <span>{t('profile.name')}</span>
          <input
            id={nameId}
            className="modal-input"
            value={draft.name}
            maxLength={NAME_MAX}
            placeholder={t('profile.namePlaceholder')}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            autoFocus
          />
        </label>
      </div>
      <div className="profile-editor-row">
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => void pick(e.target.files?.[0])} />
        <button type="button" className="btn sm" onClick={() => file.current?.click()}>
          {t('profile.upload')}
        </button>
        {draft.avatar ? (
          <button type="button" className="btn sm ghost" onClick={() => setDraft({ ...draft, avatar: null })}>
            {t('profile.removeAvatar')}
          </button>
        ) : null}
        {bad ? (
          <span className="composer-error" role="alert">
            {t('profile.badImage')}
          </span>
        ) : null}
      </div>
      <div className="sg-field">
        <span className="modal-label">{t('setup.language')}</span>
        <div className="seg-group" role="group" aria-label={t('setup.language')}>
          {LOCALES.map((o) => (
            <button
              key={o.locale}
              type="button"
              className={`seg${locale === o.locale ? ' active' : ''}`}
              aria-pressed={locale === o.locale}
              onClick={() => setLocale(o.locale)}
            >
              {t(o.labelKey)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

type Draft = { name: string; avatar: string | null };

/**
 * First-run setup assistant: five short steps, each with the real controls right there.
 * Any way out (finish, skip, Esc) marks it done; Settings can open it again.
 */
export function SetupGuide() {
  const { t } = useI18n();
  const profile = useProfile();
  // `?guideStep=3` starts on that step (automated screenshots of the later steps).
  const [index, setIndex] = useState(() => {
    const n = Number(new URLSearchParams(location.search).get('guideStep'));
    return Number.isInteger(n) && n >= 1 && n <= STEPS.length ? n - 1 : 0;
  });
  const [draft, setDraft] = useState<Draft>({ name: profile.name, avatar: profile.avatar });
  const titleId = useId();
  const step: Step = STEPS[index]!;
  const [saving, setSaving] = useState(false);
  const last = index === STEPS.length - 1;

  const saveProfile = () => {
    if (draft.name !== profile.name || draft.avatar !== profile.avatar) setProfile({ name: draft.name.trim(), avatar: draft.avatar });
  };
  const close = () => {
    if (step === 'profile') saveProfile();
    closeSetupGuide();
  };
  const go = (next: number) => {
    if (step === 'profile') saveProfile();
    setIndex(next);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  return (
    <div className="modal-backdrop sg-backdrop">
      <div className="modal sg" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <ol className="sg-steps" aria-label={t('setup.stepOf', { n: index + 1, total: STEPS.length })}>
          {STEPS.map((s, i) => (
            <li key={s} className={i === index ? 'active' : i < index ? 'past' : undefined} aria-current={i === index ? 'step' : undefined}>
              {t(`setup.steps.${s}` as MessageKey)}
            </li>
          ))}
        </ol>

        <div className="sg-say">
          <SetupMark size={44} />
          <div>
            <h2 id={titleId} className="sg-name">
              {t('setup.title')}
            </h2>
            <p className="sg-bubble">{t(`setup.say.${step}` as MessageKey)}</p>
          </div>
        </div>

        <div className="sg-body">
          {step === 'profile' ? <ProfileStep draft={draft} setDraft={setDraft} /> : null}
          {step === 'connect' ? <><PartnerChoices onSaving={setSaving} /><ProviderSettingsCard /></> : null}
          {step === 'models' ? <PartnerSettingsList /> : null}
          {step === 'import' ? <HousematesImportCard /> : null}
        </div>

        <div className="modal-actions sg-actions">
          {!last ? (
            <button type="button" className="btn sm ghost sg-skip" disabled={saving} onClick={close}>
              {t('setup.skip')}
            </button>
          ) : null}
          {index > 0 ? (
            <button type="button" className="btn sm" disabled={saving} onClick={() => go(index - 1)}>
              {t('setup.back')}
            </button>
          ) : null}
          {last ? (
            <button type="button" className="btn sm primary" disabled={saving} onClick={close} autoFocus>
              {t('setup.finish')}
            </button>
          ) : (
            <button type="button" className="btn sm primary" disabled={saving} onClick={() => go(index + 1)}>
              {t('setup.next')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
