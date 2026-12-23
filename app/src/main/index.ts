import { registerVoice } from './control/voiceIpc';
import { isAbsolute, join } from 'node:path';
import { app, BrowserWindow, nativeImage, powerMonitor } from 'electron';
import { registerLocalModels, closeLocalModels, voiceRuntime } from './localModels/ipc';
import { registerProgramUpdates } from './programIpc';
import { registerUpdates } from './updateIpc';
import { openWindowLink } from './externalLink';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { checkTrialFlows } from './trialSmoke';
import { registerAvatarIpc, runAvatarSmoke } from './avatars';
import { registerProviderIpc, currentCliPath } from './providers';
import { findAgent, supportsAcp } from '../../../protocol/acpAgents.mjs';
import { createPet, destroyPet, petWindow, registerPetIpc } from './pet';
import { createRemoteStrip, destroyRemoteStrip, registerRemoteStripIpc, stopRemoteSession } from './remoteStrip';
import { createRemoteCapture, destroyRemoteCapture, registerRemoteCaptureIpc } from './remoteCapture';
import { applyCommandBarSettings, commandBarWindow, createCommandBar, destroyCommandBar, registerCommandBarIpc } from './commandBar';
import { destroySttIpc, registerSttIpc } from './stt/sttIpc';
import { registerSkillsIpc } from './skills/skillsIpc';
import { destroyKnowledgeIpc, registerKnowledgeIpc } from './knowledge/knowledgeIpc';
import { destroyTelegramIpc, registerTelegramIpc, telegramRelay, telegramRelaying } from './telegram/telegramIpc';
import { destroyVideoGenIpc, registerVideoGenIpc } from './videoGen/videoGenIpc';
import { destroyImageGenIpc, registerImageGenIpc } from './imageGen/imageGenIpc';
import { destroyUpdreamIpc, registerUpdreamIpc } from './updream/updreamIpc';
import { destroyUsageLocalIpc, registerUsageLocalIpc } from './usage/usageLocalIpc';
import { destroyAttachmentIpc, registerAttachmentIpc } from './attachments/attachmentIpc';
import { destroyRunNotify, registerRunNotifyIpc } from './notify/runNotify';
import { currentPulse, getVideoJobs, mainWorkspace, registerServiceIpc, runImportSmoke, runSmoke, sendFromTelegram, serviceClient, startService, stopDesktopTask, stopService } from './service';
import { registerControlSettingsIpc } from './control/settingsIpc';
import { registerShareCardIpc, type ShareCardController } from './shareCard';
import { registerTableImageIpc, type TableImageController } from './attachments/tableImage';
import { registerRevisionIpc } from './revisions/revisionIpc';
import { registerWorkspaceIpc } from './workspaceIpc';
import { applyProfileIdentity } from './profileIdentity';
import { registerToolDeliveryIpc } from './toolDeliveryIpc';
import { registerClaudeUserSettingsIpc } from './claudeUserSettingsIpc';
import { registerCodexHistoryIpc } from './codexHistory/ipc';
import { registerMailCalendarIpc } from './mailCalendar/ipc';
import { registerAboutMeIpc } from './aboutMeIpc';
import { registerAccountsIpc } from './accounts/accountsIpc';
import { registerSystemResourcesIpc } from './systemResourcesIpc';
import { registerDutySettingsIpc } from './duty/dutySettingsIpc';
import { registerDailyQuotaIpc } from './duty/dailyQuotaIpc';
import { registerCustomModelsIpc } from './customModelsIpc';

const PRELOAD = join(__dirname, '../preload/index.js');
const ICON = app.isPackaged ? join(process.resourcesPath, process.platform === 'darwin' ? 'app.png' : 'app.ico') :
  join(app.getAppPath(), 'resources', 'brand', process.platform === 'win32' ? 'app.ico' : 'app.png');
// Finder does not inherit the login shell's PATH. Include standard CLI and Node locations.
if (process.platform === 'darwin') {
  const dirs = (process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':').filter(Boolean);
  process.env.PATH = [...new Set([...dirs, '/opt/homebrew/bin', '/usr/local/bin', join(app.getPath('home'), '.local', 'bin')])].join(':');
}
if (process.platform === 'win32') app.setAppUserModelId('app.tellurion.desktop');

// S175: display name "Tellurion", userData pinned to %APPDATA%\tellurion-app (never the old fork's
// %APPDATA%\Tellurion). Dev and tests can still keep app data elsewhere: TELLURION_USERDATA=D:/somewhere.
const userData = process.env['TELLURION_USERDATA'];
applyProfileIdentity(app);
let mainWindow: BrowserWindow | null = null;
let controlSettings: ReturnType<typeof registerControlSettingsIpc> | null = null;
let shareCardController: ShareCardController | null = null;
let tableImageController: TableImageController | null = null;
let shooting = false;

/** Load the renderer page, with `?window=pet` etc. for secondary windows. */
function loadPage(win: BrowserWindow, query: Record<string, string> = {}) {
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!app.isPackaged && devUrl) {
    const url = new URL(devUrl);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), { query });
  }
}

function createWindow(): void {
  const win = new BrowserWindow({
    icon: ICON,
    width: 1360,
    height: 880,
    minWidth: 360,
    minHeight: 560,
    show: false,
    backgroundColor: '#FAF9F6',
    title: 'Tellurion',
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // Links to the outside world open in the user's browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openWindowLink(win, url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });

  mainWindow = win;
  win.webContents.on('did-start-loading', stopDesktopTask);
  win.webContents.on('render-process-gone', stopDesktopTask);
  // On Mac the Dock can reopen a window. App-wide IPC lives until before-quit.
  win.on('closed', () => {
    stopDesktopTask();
    mainWindow = null;
    destroyPet();
    destroyRemoteStrip();
    destroyRemoteCapture();
    destroyCommandBar();
    if (process.platform === 'darwin') {
      shareCardController?.cancel();
      tableImageController?.cancel();
      return;
    }
    destroySttIpc();
    destroyKnowledgeIpc();
    destroyVideoGenIpc();
    destroyTelegramIpc();
    destroyImageGenIpc();
    destroyUpdreamIpc();
    destroyUsageLocalIpc();
    destroyAttachmentIpc();
    destroyRunNotify();
    shareCardController?.cancel();
    tableImageController?.cancel();
  });
  loadPage(win);
}

const single = app.requestSingleInstanceLock();
if (!single) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = mainWindow;
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  void app.whenReady().then(async () => {
    const importSource = process.env['TELLURION_IMPORT_SOURCE'];
    if (process.env['TELLURION_SMOKE'] === 'import' && importSource && isAbsolute(importSource)) {
      app.exit(await runImportSmoke(importSource));
      return;
    }
    const shotsDir = process.env['TELLURION_SHOTS'];
    if (process.env['TELLURION_SMOKE'] === 'shots' && shotsDir && isAbsolute(shotsDir) && !app.isPackaged) {
      app.exit(await runShots(shotsDir));
      return;
    }
    if (process.env['TELLURION_SMOKE'] === 'avatars') {
      app.exit(await runAvatarSmoke());
      return;
    }
    if (process.env['TELLURION_SMOKE'] === '1') {
      app.exit(await runSmoke());
      return;
    }
    // The optional click-through smoke creates a team. Refuse reused or default profiles.
    if (app.isPackaged && process.env['TELLURION_SMOKE'] === 'package' && process.env['TELLURION_CHECK_FLOWS'] === '1'
        && (!userData || !isAbsolute(userData) || existsSync(join(userData, 'local')))) {
      app.exit(1);
      return;
    }
    registerWindowIpc();
    // Don't race the first health/channels requests against the service handshake.
    await startService();
    if (app.isPackaged && process.env['TELLURION_SMOKE'] === 'package' && userData && isAbsolute(userData)) {
      shooting = true;
      const code = await checkPackage().catch(() => 1);
      await stopService();
      app.exit(code);
      return;
    }
    registerUpdates(() => mainWindow);
    if (process.platform !== 'darwin') registerProgramUpdates(() => mainWindow);
    createWindow();
    createPet(loadPage, PRELOAD, ICON);
    createRemoteStrip(loadPage, PRELOAD, ICON);
    createRemoteCapture(loadPage, PRELOAD, ICON);
    if (process.platform !== 'darwin') {
      createCommandBar(loadPage, PRELOAD, ICON);
      void syncCommandBar();
    }
    powerMonitor.on('lock-screen', stopRemoteSession);
    powerMonitor.on('suspend', stopRemoteSession);

    app.on('activate', () => {
      if (!mainWindow) {
        createWindow();
        createPet(loadPage, PRELOAD, ICON);
        createRemoteStrip(loadPage, PRELOAD, ICON);
        createRemoteCapture(loadPage, PRELOAD, ICON);
        if (process.platform !== 'darwin') {
          createCommandBar(loadPage, PRELOAD, ICON);
          void syncCommandBar();
        }
      }
    });
  });
  app.on('window-all-closed', () => {
    if (shooting) return; // screenshot mode closes its windows one by one
    if (process.platform !== 'darwin') app.quit();
  });
  // Let the service finish queued writes (drafts) before the process goes away.
  let stopping = false;
  app.on('before-quit', (event) => {
    if (stopping) return;
    stopping = true;
    event.preventDefault();
    destroyCommandBar();
    destroyRemoteCapture();
    destroyRemoteStrip();
    destroySttIpc();
    destroyKnowledgeIpc();
    destroyVideoGenIpc();
    destroyTelegramIpc();
    destroyImageGenIpc();
    destroyUpdreamIpc();
    destroyUsageLocalIpc();
    destroyAttachmentIpc();
    destroyRunNotify();
    shareCardController?.cancel();
    tableImageController?.cancel();
    void Promise.allSettled([stopService(),closeLocalModels()]).finally(() => app.quit());
  });
}

/** Read the saved 电脑操控 settings once and hand them to the command bar (shortcut registration). */
async function syncCommandBar(): Promise<void> {
  const store = controlSettings;
  if (!store) return;
  const result = await store.read();
  if (result.ok) applyCommandBarSettings(result.data);
}

function registerWindowIpc() {
  registerPetIpc(() => mainWindow);
  registerRemoteStripIpc();
  registerRemoteCaptureIpc();
  controlSettings = registerControlSettingsIpc(() => mainWindow, process.platform === 'darwin' ? {} : { onChange: applyCommandBarSettings });
  registerServiceIpc(() => mainWindow, controlSettings);
  if (process.platform !== 'darwin') registerCommandBarIpc(() => mainWindow);
  registerRunNotifyIpc(() => mainWindow, {
    health: {
      client: serviceClient,
      missing(id) {
        if (supportsAcp(id)) return !findAgent(id);
        if (id !== 'claude' && id !== 'codex' && id !== 'gemini') return false;
        const path = currentCliPath(id);
        return path !== undefined && (!path || !existsSync(path));
      },
      async polish(text, signal) {
        const session = await voiceRuntime();
        return session?.polish(text, signal) ?? '';
      },
    },
    request: () => {
      const client = serviceClient();
      return client ? (path: string) => (client.request as (p: string) => Promise<unknown>)(path) : null;
    },
    relay: { active: telegramRelaying, send: telegramRelay },
  });
  registerTelegramIpc(() => mainWindow, {
    request: () => {
      const client = serviceClient();
      return client ? (path: string) => (client.request as (p: string) => Promise<unknown>)(path) : null;
    },
    send: sendFromTelegram,
    pulse: currentPulse,
  });
  registerWorkspaceIpc(() => mainWindow);
  registerRevisionIpc(() => mainWindow, { userDataPath: app.getPath('userData'), client: serviceClient, workspace: mainWorkspace });
  registerAvatarIpc(() => mainWindow, petWindow);
  registerProviderIpc(() => mainWindow);
  if (process.platform !== 'darwin') {
    registerLocalModels(() => mainWindow);
    registerVoice(() => mainWindow);
    registerSttIpc(() => mainWindow, { getSpeechWindow: commandBarWindow });
  }
  registerSkillsIpc(() => mainWindow);
  registerKnowledgeIpc(() => mainWindow);
  registerVideoGenIpc(() => mainWindow, { jobs: getVideoJobs });
  registerImageGenIpc(() => mainWindow);
  registerUpdreamIpc(() => mainWindow);
  registerUsageLocalIpc(() => mainWindow);
  registerToolDeliveryIpc(() => mainWindow); // S192 (#124): per-partner tool delivery switches
  registerClaudeUserSettingsIpc(() => mainWindow); // S221: "带上我自己的 Claude 设置" switch
  registerCodexHistoryIpc(() => mainWindow); // S424: where Codex conversations are kept
  registerMailCalendarIpc(() => mainWindow); // S424 (#115): mail and calendar, off by default
  registerAboutMeIpc(() => mainWindow); // S323: "关于我" self-introduction shown to every partner
  registerAccountsIpc(() => mainWindow, { userDataPath: app.getPath('userData'), service: serviceClient }); // S344d: per-partner CLI accounts (Claude / Codex)
  registerSystemResourcesIpc(() => mainWindow); // S348: team sidebar「系统资源」panel (memory / CPU / GPU / VRAM / C: free)
  registerDutySettingsIpc(() => mainWindow); // S239: "值班模型" master switch, default on
  registerDailyQuotaIpc(() => mainWindow, { userDataPath: app.getPath('userData') }); // S402: per-partner daily quota limit
  registerCustomModelsIpc(() => mainWindow); // S198 (#135): per-partner custom model ids
  shareCardController = registerShareCardIpc({ getMainWindow: () => mainWindow, loadPage, preload: PRELOAD });
  registerAttachmentIpc(() => mainWindow, {
    // S348: Ctrl+V pasted images are spilled here briefly instead of the C: temp dir.
    tempRoot: join(app.getPath('userData'), 'attachments', 'paste-tmp'),
    loadContent: (id) => {
      const client = serviceClient();
      if (!client) return Promise.reject(Object.assign(new Error('UNAVAILABLE'), { status: 0 }));
      return client.attachmentContent(id);
    },
    loadMeta: (id) => {
      const client = serviceClient();
      if (!client) return Promise.reject(Object.assign(new Error('UNAVAILABLE'), { status: 0 }));
      return client.attachmentMeta(id);
    },
  });
  tableImageController = registerTableImageIpc({ getMainWindow: () => mainWindow });
}

/** Exercise the packaged renderer and preload without sending a message or starting a model. */
async function checkPackage(): Promise<number> {
  if (nativeImage.createFromPath(ICON).isEmpty()) throw Error('Missing window icon');
  const win = new BrowserWindow({
    icon: ICON,
    width: 1360,
    height: 880,
    show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false },
  });
  mainWindow = win;
  try {
    await win.loadFile(join(__dirname, '../renderer/index.html'), { query: { guide: 'off' } });
    const ok = await win.webContents.executeJavaScript(`(async () => {
      const api = window.tellurion.service;
      const results = await Promise.all([api.health(), api.channels(), api.partners()]);
      return results.every(r => r.ok) && results[0].data.protocol === 1 &&
        results[1].data.items.some(c => c.kind === 'team') &&
        results[2].data.items.length >= 4 && !!document.querySelector('.home-wrap') && !document.querySelector('.sg-backdrop');
    })()`);
    console.log(JSON.stringify({ packaged: true, rendererAndService: ok }));
    if (ok && process.env['TELLURION_CHECK_QUOTA'] === '1') {
      // Opt-in smoke for a fresh profile. Only capture the one card, never the whole desktop.
      const bounds = await win.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 18000;
        while (Date.now() < deadline) {
          const pulse = await window.tellurion.pulse();
          const rows = pulse?.quota?.filter(q => q.partnerId === 'codex' && q.limitId === 'codex' &&
            (q.resetsAt == null || q.resetsAt > Date.now())) ?? [];
          const row = rows.find(q => q.windowMinutes === 300) ?? rows.find(q => q.windowMinutes === 10080);
          const card = document.querySelector('.p-card[data-partner-id="codex"]');
          const matches = q => {
            const key = q.windowMinutes === 300 ? 'h5' : 'week';
            const label = card.querySelector('.p-quota-row[data-window="' + key + '"] .num')?.textContent;
            return label?.split(' · ')[0] === Math.round(q.usedPercent) + '%';
          };
          if (card && row && rows.filter(q => [300, 10080].includes(q.windowMinutes)).every(matches) &&
              card.querySelector('.bar-fill')?.style.width === Math.round(row.usedPercent) + '%') {
            const {x,y,width,height} = card.getBoundingClientRect();
            return {x:Math.floor(x), y:Math.floor(y), width:Math.ceil(width), height:Math.ceil(height)};
          }
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        return null;
      })()`);
      if (!bounds) return 1;
      // The offscreen compositor can still hold the empty card when React commits the new DOM.
      await win.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
      win.webContents.invalidate();
      await new Promise(resolve => setTimeout(resolve, 350));
      const shot = await win.webContents.capturePage(bounds);
      if (shot.isEmpty()) return 1;
      writeFileSync(join(app.getPath('userData'), 'quota-card.png'), shot.toPNG(), { flag: 'wx' });
      console.log(JSON.stringify({ codexQuotaMatches: true }));
    }
    if (ok && process.env['TELLURION_CHECK_FLOWS'] === '1') await checkTrialFlows(win, app.getPath('userData'));
    if (ok && process.env['TELLURION_CHECK_PAGES'] === '1') await checkTrialPages(win);
    if (ok && process.env['TELLURION_CHECK_GUIDE'] === '1') await checkTrialGuide(win);
    return ok ? 0 : 1;
  } finally {
    mainWindow = null;
    win.destroy();
  }
}

/** Opt-in packaged smoke, for an empty Simplified Chinese test profile only. */
async function checkTrialPages(win: BrowserWindow): Promise<void> {
  for (const screen of ['settings', 'devices', 'gallery'] as const) {
    await win.loadFile(join(__dirname, '../renderer/index.html'), { query: { screen, guide: 'off' } });
    const match = await win.webContents.executeJavaScript(`(async () => {
      const page = '${screen}';
      const providers = await window.tellurion.providers.state();
      if (!providers.ok || document.querySelector('.sg-backdrop')) return null;
      const count = providers.data.filter(v => v.kind === 'api' ? v.hasKey : !!v.path).length;
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        const text = document.querySelector('.screen.active')?.innerText ?? '';
        if (page === 'gallery' && document.querySelector('.app[data-screen="home"] .home-wrap')) return { count };
        if (page === 'devices' && document.querySelector('.dp-live .dp-note button:enabled') &&
            document.querySelector('.dp-live .sec-row button:enabled') && text.includes('开启手机连接') &&
            !document.querySelector('.dp-live .dp-row') && !/MY-PC|RTX 4080|Tailscale|60fps/.test(text)) {
          const api = window.tellurion.service;
          const [phone, devices] = await Promise.all([api.phoneLink('read'), api.devices()]);
          if (!phone.ok || phone.data.enabled !== false || phone.data.writers?.length || !devices.ok ||
              devices.data.items.length || devices.data.invitation || devices.data.pending) return null;
          return { count };
        }
        const list = document.querySelector('.ps-list');
        const controls = [...document.querySelectorAll('.ps-list .ps-item')];
        if (page === 'settings' && list && controls.length === providers.data.length &&
            controls.every(c => c.querySelector('select.ps-model')?.value &&
              c.querySelector('.ps-slider [role="slider"]')?.getAttribute('aria-valuetext')) &&
            list.innerText.includes('Antigravity CLI') &&
            !/14 技能|2 台已配对|Whisper 就绪/.test(text)) {
          const section = list.closest('section');
          section.scrollIntoView({ block: 'start', behavior: 'instant' });
          const rect = section.getBoundingClientRect();
          const bounds = { x: Math.floor(rect.x), y: Math.floor(rect.y),
            width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
          return { count, bounds };
        }
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      return null;
    })()`);
    if (!match) throw Error('Trial screen failed: ' + screen);
    if (screen !== 'gallery') {
      await new Promise(resolve => setTimeout(resolve, 600));
      const shot = await win.webContents.capturePage(match.bounds);
      if (shot.isEmpty()) throw Error('Empty screenshot');
      writeFileSync(join(app.getPath('userData'), screen + '.png'), shot.toPNG(), { flag: 'wx' });
    }
    console.log(JSON.stringify({ screen, verified: true, available: match.count }));
  }
}

/** Check the visible step, including the four actual model controls on step three. */
async function expectGuide(win: BrowserWindow, step: 0 | 1 | 3) {
  const matched = await win.webContents.executeJavaScript(`(async () => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const guide = document.querySelector('.sg[role="dialog"]');
      const steps = [...document.querySelectorAll('.sg-steps li')];
      // The setup dialog mounts underneath the first-start animation.
      // Check actual visibility before capturing or sending an Escape key.
      const rect = guide?.getBoundingClientRect();
      const visible = rect && guide.contains(document.elementFromPoint(
        rect.left + rect.width / 2, rect.top + rect.height / 2));
      if (!document.getElementById('tellurion-splash') && (${step} === 0 ? !guide && !!document.querySelector('.app') :
          visible && steps.length === 5 && steps[${step} - 1].classList.contains('active') &&
          (${step} !== 3 || guide.querySelectorAll('.ps-slider [role="slider"]').length >= 4))) return true;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return false;
  })()`);
  if (!matched) throw Error('Unexpected setup step, expected ' + step);
}

/** Explicitly opt in on a fresh smoke profile. Only this check dismisses the guide. */
async function checkTrialGuide(win: BrowserWindow) {
  const page = join(__dirname, '../renderer/index.html');
  const capture = async (name: string) => {
    await new Promise(resolve => setTimeout(resolve, 600));
    const image = await win.webContents.capturePage();
    if (image.isEmpty()) throw Error('Empty guide screenshot');
    writeFileSync(join(app.getPath('userData'), name + '.png'), image.toPNG(), { flag: 'wx' });
  };
  await win.loadFile(page);
  await expectGuide(win, 1);
  await capture('real-guide');
  await win.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))");
  await expectGuide(win, 0);
  await win.loadFile(page, { query: { screen: 'settings' } });
  // Give the first-run effect a chance to run before checking that it stayed closed.
  await new Promise(resolve => setTimeout(resolve, 500));
  await expectGuide(win, 0);
  await win.webContents.executeJavaScript("document.querySelector('.set-assistant-banner button').click()");
  await expectGuide(win, 1);
  await win.loadFile(page, { query: { guide: 'open', guideStep: '3' } });
  await expectGuide(win, 3);
  await capture('real-guide-models');
  console.log(JSON.stringify({ setupGuide: true }));
}

/**
 * Dev only: `TELLURION_SMOKE=shots TELLURION_SHOTS=<dir> electron .` renders the real app (real
 * service, real preload/IPC) in an invisible offscreen window and saves screenshots. No window
 * ever appears on screen.
 */
async function runShots(dir: string): Promise<number> {
  shooting = true;
  registerWindowIpc();
  await startService();
  mkdirSync(dir, { recursive: true });
  const pages: Array<[string, Record<string, string>, number, number]> = [
    ['real-home', {}, 1440, 900],
    ['real-team', { screen: 'team' }, 1440, 900],
    ['real-parallel', { screen: 'team', view: 'parallel' }, 1440, 900],
    ['real-usage', { screen: 'usage' }, 1440, 900],
    ['real-settings', { screen: 'settings' }, 1440, 1500],
    ['real-team-phone', { screen: 'team' }, 585, 1266],
    ['real-guide', { guide: 'open' }, 1440, 900],
    ['real-guide-models', { guide: 'open', guideStep: '3' }, 1440, 900],
  ];
  try {
    for (const [name, query, width, height] of pages) {
      const win = new BrowserWindow({
        icon: ICON,
        width,
        height,
        show: false,
        webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false, offscreen: true },
      });
      mainWindow = win;
      loadPage(win, { guide: 'off', ...query });
      await new Promise((r) => win.webContents.once('did-finish-load', () => r(null)));
      await new Promise((r) => setTimeout(r, 3500));
      await expectGuide(win, query.guide === 'open' ? (query.guideStep === '3' ? 3 : 1) : 0);
      const image = await win.webContents.capturePage();
      writeFileSync(join(dir, `${name}.png`), image.toPNG());
      win.destroy();
    }
    mainWindow = null;
    console.log(JSON.stringify({ ok: true, shots: pages.map((p) => p[0]) }));
    return 0;
  } catch {
    // S257 (review-0220-pack 中 7): fixed code only; raw error text can carry local paths/request details.
    console.log(JSON.stringify({ ok: false, code: 'SHOTS_FAILED' }));
    return 1;
  } finally {
    await stopService();
  }
}
