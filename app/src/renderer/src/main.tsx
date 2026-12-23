import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '@/i18n';
import { App } from '@/App';
import { setServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';
import { sampleUsageRows } from '@/mock/usage';
import { remoteAsked, remoteState } from '@/lib/remote';
import { setAccountsBridge } from '@/lib/accounts';
import { defaultAccountsSettings } from '../../shared/accounts/types';
import { setPartnerHealthBridge } from '@/lib/partnerHealth';
import { createDemoPartnerHealth } from '@/mock/partnerHealth';
import { createDemoStt, demoRecorder, setRecorder, setSttBridge } from '@/lib/stt';
import { createDemoSkills, setSkillsBridge } from '@/lib/skills';
import { createDemoKnowledge, setKnowledgeBridge } from '@/lib/knowledge';
import { createDemoTelegram, setTelegramBridge } from '@/lib/telegram';
import { createDemoVideoGen, setVideoGenBridge } from '@/lib/videoGen';
import { createDemoImageGen, setImageGenBridge } from '@/lib/imageGen';
import { createDemoUpdream, setUpdreamBridge } from '@/lib/updream';
import { setLocalUsageBridge } from '@/lib/localUsage';
import { createDemoAttachments, setAttachmentBridge } from '@/lib/attachments';
import { createDemoWorkspace, setWorkspaceBridge } from '@/lib/workspace';
import { sampleLocalUsage } from '@/mock/localUsage';
import { SKILL_CATALOG } from '../../shared/batch8/skillCatalog';
import { parseBarCommand } from '../../shared/control/commandBar';
import { setCommandBarBridge } from '@/lib/commandBar';
import { applyMotion } from '@/lib/motion';
import { applyGlass } from '@/lib/glass';
import { applyTheme } from '@/lib/theme';
import { migrateLegacyNicknames } from '@/lib/partnerSettings';
import { startDailyQuota } from '@/lib/dailyQuota';
import { installAuroraPause } from '@/lib/auroraPause';
import { installRefraction } from '@/lib/refraction';
import { installFluid } from '@/lib/fluid';
import { installSplash } from '@/lib/splash';
import { setLocalModelsBridge } from '@/lib/localModels';
import { createDemoLocalModels } from '@/mock/localModels';
import { startVoiceDemo } from '@/mock/voiceControl';
import '@/styles/tellurion.css';
import '@/styles/app.css';
import '@/styles/pressFeedback.css';
import '@/styles/refraction.css';
import '@/styles/calm.css';
import '@/styles/fluid.css';
import '@/styles/dialogs.css';
import '@/styles/draftBox.css';
import '@/styles/resourcePill.css';

// Browser preview (no Electron): run every screen against an in-memory service with demo data.
if (!(window as { tellurion?: unknown }).tellurion) {
  // S103: ?summaryDemo=1 adds two unread round summaries to the demo team so the summary UI can be reviewed.
  // S108: ?cronDemo=1 adds demo scheduled tasks (one per last-result state) to the settings card.
  const demoQuery = new URLSearchParams(location.search);
  // S404: ?accountLimitDemo=1 (or 2 accounts) shows the notice for a partner that ran out of quota.
  const limitDemo = Number(demoQuery.get('accountLimitDemo'));
  if (limitDemo) {
    const options = [{ id: 'work', label: '工作' }, { id: 'home', label: '家里' }].slice(0, limitDemo);
    const until = Date.now() + 2 * 3_600_000;
    const settings = defaultAccountsSettings();
    settings.providers.claude.accounts = options.map((o) => ({ ...o, createdAt: 0 }));
    const ok = async () => ({ ok: true as const, data: settings });
    setAccountsBridge({ read: ok, add: ok, remove: ok, setLabel: ok, setActive: ok, login: async () => ({ ok: true, data: null }),
      limits: async () => ({ ok: true, data: [{ provider: 'claude', until, key: 'demo', options }] }) });
  }
  if (demoQuery.get('stressDemo') === '1') {
    // S439: 20-character partner nicknames (the default partners in the stress demo).
    try {
      localStorage.setItem('tellurion.partnerDefaults', JSON.stringify({
        codex: { nickname: '超长昵称版面测试专用甲乙丙丁戊己庚辛壬' },
        gemini: { nickname: '超长昵称版面测试专用子丑寅卯辰巳午未申' },
        deepseek: { nickname: '超长昵称版面测试专用东南西北春夏秋冬风' },
      }));
    } catch {
      /* ignore */
    }
  }
  const demo = createDemoService(Date.now(), {
    summaries: demoQuery.get('summaryDemo') === '1',
    cron: demoQuery.get('cronDemo') === '1',
    long: demoQuery.get('longDemo') === '1',
    // S114: ?memoryDemo=1 seeds the team memory book and adds a partner reply with a 【记忆提议】 block.
    memory: demoQuery.get('memoryDemo') === '1',
    // S127: ?questionDemo=1 adds a partner reply with a 【提问】 block (and links it to the seeded question).
    questions: demoQuery.get('questionDemo') === '1',
    // S160a (#16): ?interruptDemo=1 shows an interrupted run whose partial reply was kept.
    interrupted: demoQuery.get('interruptDemo') === '1',
    // S213 (#123 B4): ?crossTeamDemo=1 adds two cross-team messages (card with / without a mention).
    crossTeam: demoQuery.get('crossTeamDemo') === '1',
    // S232: ?peerDemo=1 adds four partner messages with peer dispatch labels and two running chains.
    peerDemo: demoQuery.get('peerDemo') === '1',
    // S439: ?stressDemo=1 adds long content for the desktop layout check (see memoryService).
    stress: demoQuery.get('stressDemo') === '1',
  });
  demo.usageRows = sampleUsageRows(new Date());
  setServiceBridge(demo);
  setSkillsBridge(createDemoSkills(SKILL_CATALOG.map((e) => e.id)));
  setKnowledgeBridge(createDemoKnowledge());
  setVideoGenBridge(createDemoVideoGen());
  setTelegramBridge(createDemoTelegram());
  // S193 (#56): browser preview gets the demo image-generation bridge (settings card).
  setImageGenBridge(createDemoImageGen());
  // S184 (#58): browser preview gets the demo Updream bridge (credits section inside the video-generation card).
  setUpdreamBridge(createDemoUpdream());
  // S155: browser preview gets the demo attachment bridge so html / Office preview buttons work without Electron.
  setAttachmentBridge(createDemoAttachments());
  // S148: browser preview gets a pretend working folder (settings card + new/edit team folder picker).
  setWorkspaceBridge(createDemoWorkspace());
  // S156: browser preview of the floating command bar (?window=command-bar): a pretend bar, nothing sent.
  setCommandBarBridge({
    submit: async (raw) => {
      const command = parseBarCommand(raw);
      if (!command) return { ok: false, code: 'INVALID' };
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (command.kind === 'send') return { ok: true, data: { kind: 'sent' } };
      if (command.kind === 'stop') return { ok: true, data: { kind: 'idle' } };
      return { ok: true, data: { kind: command.kind === 'search' ? 'searched' : 'opened' } };
    },
    hide: async () => ({ ok: true, data: null }),
    onOpened: () => () => undefined,
  });
  // S153: ?localDemo=1 (or localDemo=scanning) feeds the Token page a pretend local CLI usage read.
  const localDemo = demoQuery.get('localDemo');
  if (localDemo) {
    const localData = sampleLocalUsage(new Date(), localDemo === 'scanning');
    setLocalUsageBridge({ usageLocal: async () => ({ ok: true, data: localData }) });
  }
  // ?remoteDemo=1: a pretend phone asks to see, then to control (design review of the remote strip).
  if (new URLSearchParams(location.search).get('remoteDemo') === '1') {
    setTimeout(() => remoteAsked('device-demo', 'Pixel 8', 'view'), 1500);
    // Once it sees the screen, it asks for control once.
    let asked = false;
    setInterval(() => {
      const { session } = remoteState();
      if (!asked && session && !session.control) asked = !!remoteAsked(session.deviceId, session.deviceName, 'control');
    }, 2000);
  }
}

// Voice input in the browser preview, or ?sttDemo=1 (=nomodel: no speech model yet) for a design review
// in the app: a pretend install and a pretend transcript, no microphone and no download.
const sttDemo = new URLSearchParams(location.search).get('sttDemo');
if (!(window as { tellurion?: unknown }).tellurion || sttDemo === '1' || sttDemo === 'nomodel') {
  setSttBridge(createDemoStt(undefined, sttDemo !== 'nomodel'));
  setRecorder(demoRecorder);
}

// S466: ?voiceDemo=<phase|click|type|outcome> shows push-to-talk without keys, a microphone or a model.
const voiceDemo = new URLSearchParams(location.search).get('voiceDemo');
if (voiceDemo) startVoiceDemo(voiceDemo);

// S464: ?localModelDemo=<phase> shows the local model page without a real download (design review).
const localModelDemo = new URLSearchParams(location.search).get('localModelDemo');
if (localModelDemo) setLocalModelsBridge(createDemoLocalModels(localModelDemo));

// S468: ?healthDemo=<finished|trouble|states> shows connection states and one report (design review).
const healthDemo = new URLSearchParams(location.search).get('healthDemo');
if (healthDemo) setPartnerHealthBridge(createDemoPartnerHealth(healthDemo));

// S361: old installs keep the old default partner nicknames once; fresh installs get the product names.
migrateLegacyNicknames();
// S402: report weekly quota readings to main and keep today's used / limit fresh (no-op in a plain browser).
startDailyQuota();
// S168 (#140): launch animation — the Tellurion mark fades out as soon as the first screen is up.
installSplash();
// S158 (#127): apply the saved "reduce motion" switch on <html> before the first paint.
applyMotion();
// S188 (#143): apply the saved "liquid glass" switch on <html> before the first paint.
applyGlass();
applyTheme();
// S215: pause the glass aurora animation while the window is unfocused or hidden (battery / GPU).
installAuroraPause();
// S366: edge refraction filter for the glass panels (Chromium only; CSS gates glass/motion).
installRefraction();
// S385: sliding lens, throwable switches, elastic buttons and dialogs.
installFluid();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
