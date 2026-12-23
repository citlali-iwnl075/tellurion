import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import { BottomNav, TopBar, type Screen } from '@/components/Navigation';
import { HomeSidebar, HomeSidebarToggle, useHomeSidebar } from '@/components/HomeSidebar';
import { DispatchNotice, DispatchScope } from '@/components/DispatchSettings';
import { SkillDraftNotice } from '@/components/SkillDraftNotice';
import { DraftBoxRunner } from '@/components/DraftBox';
import { ServiceNotice } from '@/components/ServiceNotice';
import { AccountSwitchNotice } from '@/components/AccountSwitchNotice';
import { RemoteBar } from '@/components/RemoteBar';
import { VoiceApprovalHost } from '@/components/VoiceApproval';
import { RemoteStripRoot } from '@/components/RemoteStripRoot';
import { CommandBarRoot } from '@/components/CommandBarRoot';
import { CaptureRoot } from '@/capture/CaptureRoot';
import { ShareCardRoot } from '@/components/ShareCardRoot';
import { useDevice, useSystemTheme } from '@/lib/useDevice';
import { TopBarTeamSlot } from '@/lib/topbarSlot';
import { useAllPartners } from '@/lib/customPartners';
import { HomeScreen } from '@/screens/HomeScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { UsageScreen } from '@/screens/UsageScreen';
import { DevicesScreen } from '@/screens/DevicesScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { openSettingsSection } from '@/lib/settingsNav';
import { PartnerReportNotice } from '@/components/PartnerReportNotice';
import { Gallery } from '@/screens/Gallery';
import { PetDecision, petRefs } from '@/components/PetDecision';
import type { PetAsk } from '../../shared/pet';
import { DesktopPet, PetWidget } from '@/components/Pet';
import { usePetInlineDrag } from '@/lib/petInlineDrag';
import { host, usePetVisible, windowKind } from '@/lib/host';
import { onNavigateRequest, openTeam, useTeams } from '@/lib/teams';
import { useAllCollab } from '@/lib/collaboration';
import { useSyncProviderDefaults } from '@/lib/providers';
import { useDailyBriefMigration } from '@/lib/useDailyBrief';
import { usePartners } from '@/lib/partnerSettings';
import { partnerStatusView, statusText, waitingByPartner } from '@/lib/partnerStatus';
import { SetupGuide } from '@/components/SetupGuide';
import { openSetupGuide, shouldAutoOpen, useSetupGuideOpen } from '@/lib/setupGuide';

const SCREENS: Record<Screen, (props: { isPhone: boolean; isTablet: boolean }) => React.JSX.Element> = {
  home: HomeScreen,
  team: TeamScreen,
  usage: UsageScreen,
  devices: DevicesScreen,
  settings: SettingsScreen,
};

/** `?screen=usage` opens a screen directly (used for screenshots). */
function initialScreen(): Screen {
  const s = new URLSearchParams(location.search).get('screen');
  return s && s in SCREENS ? (s as Screen) : 'home';
}

export function App() {
  const kind = windowKind();
  if (kind === 'remote-strip') return <RemoteStripRoot />;
  // S156 (#100): floating command bar window (main/commandBar.ts).
  if (kind === 'command-bar') return <CommandBarRoot />;
  // Hidden capture page: no UI, only the picture for the remote session (main/remoteCapture.ts).
  if (kind === 'remote-capture') return <CaptureRoot />;
  // S162 (#42): hidden renderer for the share-card poster (main/shareCard.ts captures it into a PNG).
  if (kind === 'share-card') return <ShareCardRoot />;
  return kind === 'pet' ? <PetRoot /> : <DispatchScope><MainApp /></DispatchScope>;
}

function PetRoot() {
  useSystemTheme();
  return <DesktopPet />;
}

function MainApp() {
  const { t } = useI18n();
  const device = useDevice();
  useSystemTheme();
  const [screen, setScreen] = useState<Screen>(initialScreen);
  // S188/S200: on the team screen the room tools move into the title bar (`.tb-team`). On phones the
  // title bar is too narrow, so the team room keeps its own tools row in place, exactly as before.
  const [teamSlot, setTeamSlot] = useState<HTMLElement | null>(null);
  const sidebar = useHomeSidebar();
  const homeSide = screen === 'home' && device !== 'phone';
  const teamInTopBar = screen === 'team' && device !== 'phone';
  const [petVisible, setPetVisible] = usePetVisible();
  const petAnchor = usePetInlineDrag();
  const [decision, setDecision] = useState<PetAsk | null>(null);
  useEffect(() => host()?.pet.onDecision?.(setDecision), []);
  // The desktop pet asks the main window to show a screen.
  useEffect(() => host()?.onNavigate(setScreen), []);
  // Screens can ask to switch too (Home team cards).
  useEffect(() => onNavigateRequest(setScreen), []);
  // S154 (#113): clicking a Windows progress toast opens that team (or the partner's private chat).
  useEffect(() => {
    const notify = host()?.notify;
    if (!notify?.onOpen) return undefined;
    return notify.onOpen((target) => {
      if (target.direct) openTeam(target.teamId, { view: 'parallel', teamId: target.teamId });
      else openTeam(target.channelId);
    });
  }, []);
  useSyncProviderDefaults();
  // S279: import S189 schedules once. The service owns firing.
  useDailyBriefMigration();
  // First launch of the real app: the setup assistant walks the user through the basics once.
  useEffect(() => {
    if (shouldAutoOpen(!!host(), location.search)) openSetupGuide();
  }, []);
  // S168 (#140): the first screen is up — let the launch mark fade out.
  useEffect(() => {
    window.__tellurionSplash?.();
  }, []);
  const guideOpen = useSetupGuideOpen();
  // Badge on "Team": approvals and questions waiting on the user, across all teams.
  const { teams } = useTeams();
  const { asks, submissions } = useAllCollab(teams?.map((c) => c.id) ?? []);
  const partnersNow = usePartners(useAllPartners());
  // S136 (#48): per-partner waiting counts (asks + submissions waiting for review) decide who shows
  //「等你确认·N」in the top bar.
  const partnerWaiting = useMemo(() => waitingByPartner(asks, submissions), [asks, submissions]);
  if (!host() && new URLSearchParams(location.search).get('screen') === 'gallery') return <Gallery />;
  const Current = SCREENS[screen];
  const crumb = screen === 'team' ? t('nav.team') : t(`crumb.${screen}`);
  // Top-bar dots follow the same partners as the count (custom partners included, offline ones left out
  // unless something is waiting on the user).
  const onlineNow = partnersNow.filter((p) => p.status !== 'offline');
  const partnerDots = partnersNow
    .filter((p) => p.status !== 'offline' || (partnerWaiting[p.id] ?? 0) > 0)
    .map((p) => {
      const view = partnerStatusView(p.status, partnerWaiting[p.id] ?? 0);
      return { color: p.color, status: view.status, label: statusText(view, t) };
    });
  const nav = { screen, onNavigate: setScreen, teamBadge: asks.length };

  // The notices belong to the content column so they never interrupt the sidebar.
  const content = (
    <>
      {(screen === 'home' || screen === 'team') && <DispatchNotice open={() => openSettingsSection('dispatch')} />}
      <ServiceNotice />
      <RemoteBar />
      <VoiceApprovalHost />
      <SkillDraftNotice />
      <AccountSwitchNotice partners={partnersNow} />
      <PartnerReportNotice />
      <main className="main">
        <section className="screen active" aria-label={crumb}>
          <TopBarTeamSlot.Provider value={teamInTopBar ? teamSlot : null}>
            <Current isPhone={device === 'phone'} isTablet={device === 'tablet'} />
          </TopBarTeamSlot.Provider>
        </section>
      </main>
    </>
  );

  return (
    <div className="app" data-screen={screen}>
      <TopBar
        {...nav}
        crumb={crumb}
        online={onlineNow.length}
        partnerDots={partnerDots}
        sidebarToggle={homeSide ? <HomeSidebarToggle {...sidebar} /> : undefined}
        teamSlot={teamInTopBar ? setTeamSlot : undefined}
      />
      {homeSide ? (
        <div className="home-shell">
          <HomeSidebar collapsed={sidebar.collapsed} partners={partnersNow} waiting={partnerWaiting} />
          <div className="home-content">{content}</div>
        </div>
      ) : content}
      <BottomNav {...nav} />
      <DraftBoxRunner />
      {guideOpen ? <SetupGuide /> : null}
      {decision && <PetDecision target={decision} teams={teams ?? []} partners={partnersNow} asks={asks} close={() => setDecision(null)} />}
      {/* On the desktop the pet is its own window; elsewhere it floats inside the app. */}
      {!host() && petVisible ? (
        <div className="pet-inline-anchor" ref={petAnchor}>
          <PetWidget mode="inline" onOpen={setScreen} onHide={() => setPetVisible(false)} waiting={petRefs(asks)} onDecision={setDecision} roster={partnersNow} />
        </div>
      ) : null}
    </div>
  );
}
