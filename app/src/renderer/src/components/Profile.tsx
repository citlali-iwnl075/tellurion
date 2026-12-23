import { useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { NAME_MAX, initialOf, setProfile, squareAvatar, useProfile } from '@/lib/profile';

/** The user's avatar: their picture, or the first character of their name on a dark tile. */
export function UserBadge({ className = '', style }: { className?: string; style?: React.CSSProperties }) {
  const { t } = useI18n();
  const { name, avatar } = useProfile();
  if (avatar) return <img className={`p-badge p-user p-face ${className}`} style={style} src={avatar} alt="" aria-hidden="true" draggable={false} />;
  return (
    <span className={`p-badge p-user ${className}`} style={style} aria-hidden="true">
      {initialOf(name, t('profile.you'))}
    </span>
  );
}

/** The name to show for the user's own messages. */
export function useDisplayName(): string {
  const { t } = useI18n();
  return useProfile().name || t('profile.you');
}

/** Inline editor for the user's name and avatar (Settings). */
export function ProfileEditor({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const current = useProfile();
  const [name, setName] = useState(current.name);
  const [avatar, setAvatar] = useState(current.avatar);
  const [bad, setBad] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setBad(false);
    try {
      setAvatar(await squareAvatar(f));
    } catch {
      setBad(true);
    }
  };

  return (
    <form
      className="profile-editor"
      onSubmit={(e) => {
        e.preventDefault();
        setProfile({ name, avatar });
        onDone();
      }}
    >
      <div className="profile-editor-row">
        {avatar ? (
          <img className="p-badge p-user p-face profile-preview" src={avatar} alt="" aria-hidden="true" />
        ) : (
          <span className="p-badge p-user profile-preview" aria-hidden="true">
            {initialOf(name.trim(), t('profile.you'))}
          </span>
        )}
        <label className="profile-name">
          <span>{t('profile.name')}</span>
          <input
            className="modal-input"
            value={name}
            maxLength={NAME_MAX}
            placeholder={t('profile.namePlaceholder')}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </div>
      <div className="profile-editor-row">
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => void pick(e.target.files?.[0])} />
        <button type="button" className="btn sm" onClick={() => file.current?.click()}>
          {t('profile.upload')}
        </button>
        {avatar ? (
          <button type="button" className="btn sm ghost" onClick={() => setAvatar(null)}>
            {t('profile.removeAvatar')}
          </button>
        ) : null}
        {bad ? (
          <span className="composer-error" role="alert">
            {t('profile.badImage')}
          </span>
        ) : null}
        <span style={{ flex: 1 }} />
        <button type="button" className="btn sm ghost" onClick={onDone}>
          {t('common.cancel')}
        </button>
        <button type="submit" className="btn sm primary">
          {t('profile.save')}
        </button>
      </div>
    </form>
  );
}
