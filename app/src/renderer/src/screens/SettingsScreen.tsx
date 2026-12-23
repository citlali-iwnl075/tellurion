import { useState } from 'react';
import { SettingsCategories, setting, type SettingsCards } from '@/components/SettingsCategories';
import { AvatarSettingsCard } from '@/components/AvatarSettings';
import { HousematesImportCard } from '@/components/HousematesImport';
import { useAllPartners } from '@/lib/customPartners';
import { usePartnerSearchTerms } from '@/lib/partnerSettings';
import { serviceBridge } from '@/lib/service';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { DispatchSettings, useDispatchVisible } from '@/components/DispatchSettings';
import { ProviderSettingsCard } from '@/components/ProviderSettings';
import { useI18n, type Locale } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { host, usePetVisible } from '@/lib/host';
import { resetPetPosition } from '@/lib/petInlineDrag';
import { PAIRED_DEVICES, SKILL_COUNT } from '@/mock/data';
import { ProfileEditor, UserBadge } from '@/components/Profile';
import { useProfile } from '@/lib/profile';
import { useSendKey } from '@/lib/sendKey';
import { useMotionReduce, useOsReducedMotion } from '@/lib/motion';
import { useGlass } from '@/lib/glass';
import { useThemeChoice, writeTheme } from '@/lib/theme';
import { useClaudeUserSettings } from '@/lib/claudeUserSettings';
import { useCodexHistory } from '@/lib/codexHistory';
import { CodexHistoryRow } from '@/components/CodexHistoryRow';
import { aboutMeBridge } from '@/lib/aboutMe';
import { UpdatesCard, updatesBridge } from '@/components/UpdatesCard';
import { SetupMark } from '@/components/SetupGuide';
import { isSetupDone, openSetupGuide, useSetupGuideOpen } from '@/lib/setupGuide';
import { DesktopControlCard } from '@/components/DesktopControlCard';
import { AboutMeCard } from '@/components/AboutMeCard';
import { AccountsCard } from '@/components/AccountsCard';
import { useAccountsControl } from '@/lib/accounts';
import { NotifyCard } from '@/components/NotifyCard';
import { DutyCard } from '@/components/DutyCard';
import { dutyEnabledBridge } from '@/lib/dutyEnabled';
import { SkillCatalogCard } from '@/components/SkillCatalogCard';
import { KnowledgeCard } from '@/components/KnowledgeCard';
import { WorkspaceCard } from '@/components/WorkspaceCard';
import { CronCard } from '@/components/CronCard';
import { TelegramCard } from '@/components/TelegramCard';
import { telegramBridge } from '@/lib/telegram';
import { mailCalendarBridge } from '@/lib/mailCalendar';
import { MailCalendarCard } from '@/components/MailCalendarCard';
import { VideoGenCard } from '@/components/VideoGenCard';
import { ImageGenCard } from '@/components/ImageGenCard';
import { VoiceModelCard } from '@/components/VoiceModelCard';
import { sttBridge } from '@/lib/stt';
import { LocalModelsCard } from '@/components/LocalModelsCard';
import { localModelsBridge } from '@/lib/localModels';
import { AboutDialog } from '@/components/AboutDialog';
import { ReportProblemDialog } from '@/components/ReportProblemDialog';
import { isMobileShell } from '@/lib/platform';

const LOCALE_OPTIONS: { locale: Locale; labelKey: MessageKey }[] = [
  { locale: 'zh-CN', labelKey: 'settings.locale.zh-CN' },
  { locale: 'zh-TW', labelKey: 'settings.locale.zh-TW' },
  { locale: 'en', labelKey: 'settings.locale.en' },
  { locale: 'ja', labelKey: 'settings.locale.ja' },
];

export function SettingsScreen({ isPhone = false }: { isPhone?: boolean } = {}) {
  const { t, locale, setLocale } = useI18n();
  const [petVisible, setPetVisible] = usePetVisible();
  const [editingProfile, setEditingProfile] = useState(false);
  const profile = useProfile();
  const isHost = !!host();
  // S171 (#96): desktop-only entries never render in the phone shell (mobile/scripts/build.mjs defines
  // import.meta.env.VITE_TELLURION_SHELL). Width does not matter: a narrow desktop window keeps everything.
  const desktop = !isMobileShell();
  // Re-read after the guide closes so the button says "run again".
  const guideOpen = useSetupGuideOpen();
  const guideSeen = !guideOpen && isSetupDone();

  const [sendKey, setSendKey] = useSendKey();
  // S158 (#127): the switch shows as on and disabled while the OS already asks for reduced motion.
  const [motionReduce, setMotionReduce] = useMotionReduce();
  const osReduce = useOsReducedMotion();
  const motionOn = osReduce || motionReduce;
  // S188 (#143): liquid glass switch (off by default, no OS override).
  const [glassOn, setGlass] = useGlass();
  const theme = useThemeChoice();
  // S221: "带上我自己的 Claude 设置" switch (main-process store; only offered when the desktop
  // preload bridge exists — browser / phone shells do not have it).
  const claudeOwn = useClaudeUserSettings();
  const codexHistory = useCodexHistory();
  const activePartners = useAllPartners();
  const partnerNames = usePartnerSearchTerms(useAllPartners(true));
  const hasClaudeSettings = desktop && claudeOwn.available && activePartners.some(p => p.id === 'claude');
  const hasCodexHistory = desktop && codexHistory.available && activePartners.some(p => p.id === 'codex');
  // S344d: per-partner CLI accounts (Claude / Codex); only available when the desktop preload has the bridge.
  const accounts = useAccountsControl();
  const dispatchVisible = useDispatchVisible();
  const [aboutOpen, setAboutOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  // Keep the availability check, searchable labels and rendered control together.
  const cards: SettingsCards = {
    dispatch: desktop && dispatchVisible && setting(['dispatch.title', 'dispatch.hint'], <DispatchSettings />),
    assistant: desktop && setting(
      ['settings.assistant.title', 'settings.assistant.desc', guideSeen ? 'settings.assistant.again' : 'settings.assistant.action'],
      <div className="set-assistant-banner">
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <SetupMark size={52} />
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>{t('settings.assistant.title')}</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('settings.assistant.desc')}</div>
          </div>
        </div>
        <button type="button" className="btn primary" onClick={openSetupGuide}>
          {guideSeen ? t('settings.assistant.again') : t('settings.assistant.action')}
        </button>
      </div>,
    ),
    partners: setting(
      [
        'settings.partnerList.title',
        'settings.partnerList.hint',
        ...(serviceBridge()?.createPartner ? ['settings.partnerList.add'] as const : []),
        'partnerAccess.manage',
        'partner.tools.manageSkills',
        'partner.tools.title',
        'customPartner.edit',
        'partnerAccess.pause',
        'partnerAccess.remove',
        'partnerAccess.restore',
        'customPartner.delete',
        ...(hasClaudeSettings ? ['settings.claudeSettings.title', 'settings.claudeSettings.desc'] as const : []),
        ...(hasCodexHistory ? ['settings.codexHistory.title', 'settings.codexHistory.desc'] as const : []),
      ],
      <section
        className="card"
        style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}
        aria-labelledby="settings-partners-title"
      >
        {/* S172: long hint must not squeeze the title into a vertical two-line stack on 390px. */}
        <div className="s-card-head" style={{ flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 10px' }}>
          <span
            className="s-card-title"
            id="settings-partners-title"
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
          >
            {t('settings.partnerList.title')}
          </span>
          <span
            style={{
              fontSize: 11.5,
              color: 'var(--text-2)',
              flex: '1 1 160px',
              minWidth: 0,
              textAlign: 'right',
            }}
          >
            {t('settings.partnerList.hint')}
          </span>
        </div>
        <PartnerSettingsList note={false} />
        {/* S221: global Claude CLI switch, inside the partners card (not a new page). */}
        {hasClaudeSettings ? (
          <div
            data-testid="claude-user-settings"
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
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.claudeSettings.title')}</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-2)', lineHeight: 1.5 }}>
                {t('settings.claudeSettings.desc')}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={claudeOwn.enabled}
              aria-label={t('settings.claudeSettings.title')}
              onClick={() => claudeOwn.setEnabled(!claudeOwn.enabled)}
              className={`dc-switch${claudeOwn.enabled ? ' on' : ''}`}
            >
              <span />
            </button>
          </div>
        ) : null}
        {hasCodexHistory ? <CodexHistoryRow control={codexHistory} /> : null}
      </section>,
      partnerNames,
    ),
    accounts: desktop && accounts.available && accounts.settings && setting(
      [
        'settings.accounts.title',
        'settings.accounts.desc',
        'settings.accounts.add',
        'settings.accounts.defaultAccount',
        ...(host()?.platform === 'darwin' ? [] : ['settings.accounts.login'] as const),
        'settings.accounts.setActive',
        'settings.accounts.rename',
        'settings.accounts.remove',
        'settings.accounts.addSubmit',
      ],
      <AccountsCard
        settings={accounts.settings}
        onAdd={accounts.add}
        canLogin={host()?.platform !== 'darwin'}
        onLogin={accounts.login}
        onRename={accounts.setLabel}
        onRemove={accounts.remove}
        onSetActive={accounts.setActive}
      />,
    ),
    providers: desktop && setting(
      [
        'providers.title', 'customModels.title', 'customModels.hint', 'customModels.add',
        'customModels.remove', 'providers.balanceCheck', 'providers.change', 'providers.saveKey',
        'providers.removeKey',
      ],
      <ProviderSettingsCard />,
    ),
    localModel: desktop && localModelsBridge() !== null && setting(
      ['localModel.title', 'localModel.intro', 'localModel.download', 'localModel.folder'],
      <LocalModelsCard />,
      ['Gemma'],
    ),
    skills: desktop && setting(
      [
        'skills.title', 'skills.hint', 'skills.download', 'skills.remove',
        'skills.source',
      ],
      <SkillCatalogCard />,
    ),
    knowledge: desktop && setting(
      [
        'knowledge.title', 'knowledge.hint', 'knowledge.add', 'knowledge.remove',
        'knowledge.search', 'knowledge.files.up',
      ],
      <KnowledgeCard />,
    ),
    tools: desktop && setting(
      ['settings.tools.title', 'settings.tools.desc'],
      <div className="card s-card">
        <div className="s-card-head">
          <span className="s-card-title">{t('settings.tools.title')}</span>
          {!isHost ? <span className="pill">{t('settings.tools.badge', { count: SKILL_COUNT })}</span> : null}
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('settings.tools.desc')}</div>
        <div className="connect-pills">
          {!isHost ? <span className="pill ok">{t('settings.tools.whisper')}</span> : null}
          <span className="pill">{t('settings.tools.video')}</span>
        </div>
      </div>,
    ),
    image: desktop && setting(
      [
        'imageGen.title', 'imageGen.hint', 'imageGen.enable', 'imageGen.saveKey',
        'imageGen.replaceKey', 'imageGen.removeKey',
      ],
      <ImageGenCard />,
    ),
    video: desktop && setting(
      [
        'videoGen.title', 'videoGen.hint', 'videoGen.enable', 'videoGen.saveKey',
        'videoGen.replaceKey', 'videoGen.removeKey', 'updream.title', 'updream.enable',
        'updream.refresh', 'updream.check',
      ],
      <VideoGenCard />,
    ),
    voiceModel: desktop && sttBridge() !== null && setting(
      [
        'voiceModel.title',
        'voiceModel.desc',
        'voiceModel.modelName',
        'voiceModel.download',
        'voiceModel.found',
        'voiceModel.missing',
      ],
      <VoiceModelCard />,
    ),
    cron: desktop && setting(
      [
        'cron.title', 'cron.hint', 'cron.brief.title', 'cron.brief.template',
        'cron.brief.add', 'cron.add', 'cron.action.edit', 'cron.action.run',
        'cron.action.delete',
      ],
      <CronCard />,
    ),
    profile: setting(
      [
        'settings.profile.title',
        'settings.profile.unset',
        'settings.profile.desc',
        'settings.profile.edit',
        'settings.language',
        ...LOCALE_OPTIONS.map(opt => opt.labelKey),
        'profile.name',
        'profile.namePlaceholder',
        'profile.save',
        'profile.upload',
        'profile.removeAvatar',
      ],
      <>
        <div className="card profile-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <UserBadge style={{ width: 48, height: 48, borderRadius: 14, fontSize: 18 }} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14.5 }}>{profile.name ? t('settings.profile.title', { name: profile.name }) : t('settings.profile.unset')}</div>
              <div style={{ fontSize: 12, color: 'var(--text-2)' }}>{t('settings.profile.desc')}</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn sm" aria-expanded={editingProfile} onClick={() => setEditingProfile((v) => !v)}>
              {t('settings.profile.edit')}
            </button>
            <div className="seg-group" role="group" aria-label={t('settings.language')}>
              {LOCALE_OPTIONS.map((opt) => (
                <button
                  key={opt.locale}
                  type="button"
                  className={`seg${locale === opt.locale ? ' active' : ''}`}
                  aria-pressed={locale === opt.locale}
                  onClick={() => setLocale(opt.locale)}
                >
                  {t(opt.labelKey)}
                </button>
              ))}
            </div>
          </div>
        </div>
        {editingProfile ? (
          <div className="card">
            <ProfileEditor onDone={() => setEditingProfile(false)} />
          </div>
        ) : null}
      </>,
    ),
    aboutMe: desktop && aboutMeBridge() !== null && setting(['settings.aboutMe.title', 'settings.aboutMe.desc', 'settings.aboutMe.save'], <AboutMeCard />),
    sendKey: setting(
      [
        'settings.sendKey.title',
        'settings.sendKey.desc',
        'settings.sendKey.enter',
        'settings.sendKey.ctrlEnter',
        'settings.sendKey.enterNote',
        'settings.sendKey.ctrlNote',
      ],
      <div className="card s-card">
        <div className="s-card-head">
          <span className="s-card-title">{t('settings.sendKey.title')}</span>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('settings.sendKey.desc')}</div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--bg-subtle)',
            flexWrap: 'wrap',
          }}
        >
          <div className="seg-group" role="group" aria-label={t('settings.sendKey.title')}>
            <button
              type="button"
              className={`seg${sendKey === 'enter' ? ' active' : ''}`}
              aria-pressed={sendKey === 'enter'}
              onClick={() => setSendKey('enter')}
            >
              {t('settings.sendKey.enter')}
            </button>
            <button
              type="button"
              className={`seg${sendKey === 'ctrl-enter' ? ' active' : ''}`}
              aria-pressed={sendKey === 'ctrl-enter'}
              onClick={() => setSendKey('ctrl-enter')}
            >
              {t('settings.sendKey.ctrlEnter')}
            </button>
          </div>
          <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
            {sendKey === 'enter' ? t('settings.sendKey.enterNote') : t('settings.sendKey.ctrlNote')}
          </span>
        </div>
      </div>,
    ),
    workspace: desktop && setting(
      ['workspace.title', 'workspace.hint', 'workspace.change', 'workspace.reset', 'workspace.fallback'],
      <WorkspaceCard />,
    ),
    devices: desktop && setting(
      ['settings.devices.title', 'settings.devices.desc'],
      <div className="card s-card">
        <div className="s-card-head">
          <span className="s-card-title">{t('settings.devices.title')}</span>
          {!isHost ? (
            <span className="pill ok">{t('settings.devices.paired', { count: PAIRED_DEVICES.length })}</span>
          ) : null}
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('settings.devices.desc')}</div>
      </div>,
    ),
    control: desktop && host()?.platform !== 'darwin' && setting(
      [
        'settings.control.title',
        'settings.control.enable',
        'settings.control.enableHint',
        'settings.control.scope',
        'settings.control.bar',
        'settings.control.barHint',
      ],
      <DesktopControlCard />,
    ),
    notify: desktop && setting(
      ['settings.notify.title', 'settings.notify.desc', 'settings.notify.enable', 'settings.notify.hint'],
      <NotifyCard />,
    ),
    telegram: desktop && telegramBridge() !== null && setting(['telegram.title', 'telegram.hint', 'telegram.token', 'telegram.pair'], <TelegramCard />),
    mail: desktop && mailCalendarBridge() !== null && setting(['mailCal.title', 'mailCal.hint', 'mailCal.mail', 'mailCal.calendar'], <MailCalendarCard />),
    duty: desktop && dutyEnabledBridge() !== null && setting(['settings.duty.title', 'settings.duty.desc'], <DutyCard />),
    appearance: setting(
      [
        'settings.appearance.title',
        'settings.appearance.desc',
        'settings.theme.title',
        'settings.theme.system',
        'settings.theme.light',
        'settings.theme.dark',
        'settings.motion.show',
        'settings.motion.hint',
        'settings.glass.show',
        'settings.glass.hint',
        ...(desktop ? ['settings.pet.show', 'settings.pet.hint', 'pet.resetPosition'] as const : []),
      ],
      <div className="card s-card">
        <div className="s-card-head">
          <span className="s-card-title">{t('settings.appearance.title')}</span>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('settings.appearance.desc')}</div>
        <div className="theme-row">
          <span>{t('settings.theme.title')}</span>
          <div className="seg-group" role="radiogroup" aria-label={t('settings.theme.title')}>
            {(['system', 'light', 'dark'] as const).map((value) => (
              <button key={value} type="button" role="radio" aria-checked={theme === value}
                className={`seg${theme === value ? ' active' : ''}`} onClick={() => writeTheme(value)}>
                {t(`settings.theme.${value}`)}
              </button>
            ))}
          </div>
        </div>
        {desktop ? (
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
              <div style={{ fontWeight: 600, fontSize: 13 }}>{t('settings.pet.show')}</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{t('settings.pet.hint')}</div>
              <button type="button" className="btn sm" style={{ marginTop: 8 }} onClick={resetPetPosition}>
                {t('pet.resetPosition')}
              </button>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={petVisible}
              aria-label={t('settings.pet.show')}
              onClick={() => setPetVisible(!petVisible)}
              className={`dc-switch${petVisible ? ' on' : ''}`}
            >
              <span />
            </button>
          </div>
        ) : null}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--bg-subtle)',
            marginTop: desktop ? 8 : 0,
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{t('settings.motion.show')}</div>
            <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{t('settings.motion.hint')}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={motionOn}
            aria-label={t('settings.motion.show')}
            aria-disabled={osReduce || undefined}
            onClick={() => {
              if (!osReduce) setMotionReduce(!motionReduce);
            }}
            className={`dc-switch${motionOn ? ' on' : ''}`}
          >
            <span />
          </button>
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
            marginTop: 8,
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{t('settings.glass.show')}</div>
            <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{t('settings.glass.hint')}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={glassOn}
            aria-label={t('settings.glass.show')}
            onClick={() => setGlass(!glassOn)}
            className={`dc-switch${glassOn ? ' on' : ''}`}
          >
            <span />
          </button>
        </div>
      </div>,
    ),
    avatars: setting(
      [
        'avatars.title', 'avatars.style.brand', 'avatars.style.character', 'avatars.download',
        'avatars.remove', 'avatars.redownload',
      ],
      <AvatarSettingsCard />,
    ),
    import: desktop && setting(
      [
        'import.title', 'import.intro', 'import.pick', 'import.pickOther',
        'import.start', 'import.openTeams',
      ],
      <HousematesImportCard />,
    ),
    updates: desktop && updatesBridge() !== null && setting(
      [
        'updates.title', 'updates.automatic', 'updates.check', 'updates.download',
        'updates.install', 'updates.ignore', 'updates.visit', ...(host()?.platform === 'darwin' ? [] : ['program.auto', 'program.check'] as const),
      ],
      <UpdatesCard />,
    ),
    general: setting(
      [
        'settings.general.title',
        'settings.general.limits',
        'settings.general.privacy',
        'settings.general.about',
        'settings.general.report',
      ],
      <div
        className="card"
        style={{
          padding: '12px 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 13 }}>
          <strong>{t('settings.general.title')}</strong>
          <span style={{ color: 'var(--text-2)' }}>{t('settings.general.limits')}</span>
          <span style={{ color: 'var(--text-3)' }}>·</span>
          <span style={{ color: 'var(--text-2)' }}>{t('settings.general.privacy')}</span>
          <span style={{ color: 'var(--text-3)' }}>·</span>
          <button type="button" className="link-btn" onClick={() => setAboutOpen(true)}>
            {t('settings.general.about')}
          </button>
          <span style={{ color: 'var(--text-3)' }}>·</span>
          <button type="button" className="link-btn" onClick={() => setReportOpen(true)}>
            {t('settings.general.report')}
          </button>
        </div>
      </div>,
    ),
  };

  return (
    <>
      <SettingsCategories cards={cards} isPhone={isPhone} />
      {aboutOpen ? <AboutDialog onClose={() => setAboutOpen(false)} /> : null}
      {reportOpen ? <ReportProblemDialog onClose={() => setReportOpen(false)} /> : null}
    </>
  );
}
