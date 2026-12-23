// Starts the local Rust service and exposes a few named, validated operations to the MAIN window.
// The credential and the raw client stay in this process. The pet window never gets the event
// stream (it contains private chats) — see protocol/README.md.

import { basename, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { app, BrowserWindow, dialog, ipcMain, safeStorage, type IpcMainInvokeEvent } from 'electron';
import { senderIs } from './ipcGuard';
import { localReady } from './localModels/answer';
import type { FileAccess } from '../shared/phone/files';
import { validRoom, phoneScopes, type PhoneScope, type PhoneAccess } from '../shared/phone/wire';
import { listenPhone, roomRef } from './phone/gateway';
import { identity, phoneIdentityStatus, rebuildPhoneIdentity } from './phone/identity';
import { saveAttachmentCopy } from './attachments/saveCopy';
import { draftBoxLink, type Drafting } from './phone/drafts';
import { pickTeamFiles } from './phone/pickFiles';
import { privateNetwork } from './phone/tailscale';
import { diagnosticStatus, fixedErrorCode, fixedErrorStatus } from './errorCode';
import { createDesktopRun } from './control/desktopRun';
import { draftSkillFromTrace, type DemoSkillDraftCaller } from './control/traceDraft';
import { normalizeTraceReviewInput } from '../shared/control/desktopTrace';
import { MAX_RECIPIENTS, TOO_MANY_RECIPIENTS } from '../shared/recipientLimit';
import { nativeDesktop } from './control/nativeDesktop';
import type { ControlSettingsStore } from './control/settingsStore';
import { createPartnerAccess, validAccessChange } from './partnerAccess';
import { bindPartnerRegistry, cachedDeepseekBalance, dispatchEnabled, providerStore, refreshPartnerKeys } from './providers';
import { apiEndpoint } from '../../../protocol/apiEndpoint.mjs';
import { countAsks, createPulse, readRunning } from './petAsks';
import { samePetAsk } from '../shared/pet';
import { createTeamWork } from './teamWork';
import { notifySettled, runNotifyOnEvent } from './notify/runNotify';
import { telegramOnEvent, telegramOnWaiting } from './telegram/telegramIpc';
import type { TelegramSent } from './telegram/entry';
import { noteBalanceEvent } from './deepseekBalanceWatch';
import { petWindow } from './pet';
import { captureFrame, remoteCaptureCleanup, remoteInput } from './remoteCapture';
import { startBriefWorker, validBrief } from './briefs';
import type { BriefChange } from '../../../protocol/brief';
import { checkpointWorkspace } from './revisions/agentCheckpoint';
import { startLocal, type LocalClient } from '../../../protocol/local.mjs';
import { createSkillStore } from './skills/skillStore';
import { createKnowledgeRoots } from './knowledge/rootsStore';
import { createToolDelivery } from './toolDelivery';
import { createToolDeliverySettingsStore } from './toolDeliverySettings';
import { toolDeliveryEnabled, hasToolDeliverySwitches } from '../shared/toolDelivery/types';
import { createImageGenMcpDelivery } from './imageGen/mcpLaunch';
import { createVideoJobs, type VideoJobs } from './videoGen/jobs';
import { createVideoKeyStore } from './videoGen/keyStore';
import { createVideoToolsDelivery, type VideoToolsDelivery } from './videoGen/mcpLaunch';
import { createVideoSettingsStore } from './videoGen/settingsStore';
import { createMailToolsDelivery, type MailToolsDelivery } from './mailCalendar/mcpLaunch';
import { createMailReader } from './mailCalendar/reader';
import { createMailCalendarStore } from './mailCalendar/store';
import { localAvatarFaces } from './avatars';
import { createCrossTeamMcpDelivery, type CrossTeamMcpDelivery } from './crossTeam/mcpLaunch';
import { createServiceCrossTeamSend, type CrossTeamTeamCandidate } from './crossTeam/broker';
import { officeWriter } from './office/save';
import { createAppToolsDelivery, type AppToolsDelivery } from './appTools/mcpLaunch';
import { createDraftInbox } from './appTools/actions';
import { createTeamDispatchMcpDelivery, type TeamDispatchMcpDelivery } from './teamDispatch/mcpLaunch';
import {
  createServiceTeamDispatchGoal,
  createServiceTeamDispatchProposal,
  createServiceTeamDispatchReview,
  createServiceTeamDispatchSend,
  createServiceTeamDispatchTasks,
} from './teamDispatch/broker';
import { currentUiLocale } from './notify/runNotify';
import { notifyLocaleFromSystem } from '../shared/notify/settings';
import { createApiTeamTools } from './teamTools/apiTeamTools';
import { createClaudeUserSettingsStore } from './claudeUserSettings';
import { createAboutMeStore } from './aboutMe';
import { sharedAccountsStore } from './accounts/sharedStore';
import { makeAccountEnvHook } from './accounts/accountEnvHook';
import {
  createCodexHistoryContext,
  createCodexHistoryService,
  createCodexHistorySettingsStore,
  createCodexHistoryThreadsStore,
} from './codexHistory';
import { createDutyWatcher, type DutyAsk, type DutyWatcher } from './duty/dutyRunner';
import { createDutySettingsStore } from './duty/dutySettings';
import { createDailyQuotaHoldSync, type DailyQuotaHoldSync } from './duty/dailyQuotaHoldSync';
import { dailyQuotaStoreFor } from './duty/dailyQuotaIpc';
import {
  apiOnlyCandidates,
  createDutyListTeams,
  createDutyRequest,
  runDutyAsk,
  type DutyServiceCall,
} from './duty/dutyWiring';
import { createTeamStatusStore } from './teamStatus/snapshot';
import { checkTeamFolders, pinnedDirectory } from './workspaceGrants';
import { createWorkspace, resolveWorkspacePath, type FilePolicy, type Workspace } from './workspace';
import { memberPermission } from './memberPermission';
import { validPermission, workspaceAgent, type Duration, type PermissionChoice } from '../shared/memberPermission';
import { createCliApprovals, type CliApprovals } from './cliApprovals';
import { getAttachmentController, type AttachmentIpcController } from './attachments/attachmentIpc';
import type { ApiBrand, AttachmentUpload, Channel, DirectActivity, Event, ImportSelection, MessagePage, PatchCronJob, PatchPartner, ResponderSummaryStart, SendMessage } from '../../../protocol/index';
import { createCodexCatalogReader } from './codexCatalog';
import { codexFastEnabled } from './codexFast';
import {
  answerProgress,
  answerSummary,
  hasBusyPartner,
  progressRateLimited,
  type AnswerSummaryResult,
  type ResponderCall,
} from './responder';
import {
  isProgressQuestion,
  pickResponder,
  pickResponderCurrent,
  type CodexCatalogLike,
  type QuotaRowLike,
  type ResponderModel,
  type ResponderProviderView,
  type TeamResponder,
} from '../shared/responder';
import { speech } from './stt/sttIpc';
import { provide } from '../../../protocol/providers.mjs';
import { agentCatalog, findAgent, supportsAcp } from '../../../protocol/acpAgents.mjs';

export type ServiceStatus = { state: 'starting' } | { state: 'ready' } | { state: 'offline'; reason: string }
  | { state: 'reconnecting'; attempt: number } | { state: 'reconnect_failed'; reason: string };

type Result<T> = { ok: true; data: T } | { ok: false; code: string; status?: number };

let client: LocalClient | null = null;
const partnerAccess = createPartnerAccess(() => client);
let phone: Awaited<ReturnType<typeof listenPhone>> | undefined;
let phoneStarting: Promise<void> | undefined;
let phoneEpoch = 0;
let drafting: Drafting | undefined;
let phoneStopping = false;
let changingIdentity = false;
let checkIdentity: ReturnType<typeof setInterval> | undefined;
function notifyPhoneIdentity() {
  const win = getMain();
  if (win && !win.isDestroyed()) win.webContents.send('svc:phoneIdentityChanged');
}
async function refreshIdentity(c: LocalClient, expectedPin?: string) {
  if (changingIdentity || phoneStarting || phoneStopping || client !== c) throw Error('BUSY');
  const dir = app.getPath('userData');
  const active = !!phone;
  changingIdentity = true;
  try {
    if (expectedPin && (await phoneIdentityStatus(dir, safeStorage)).pin !== expectedPin) throw Error('REVISION_CONFLICT');
    if (client !== c || active !== !!phone) throw Error('OFFLINE');
    await stopPhone();
    const stopped = phoneEpoch;
    const rebuilt = expectedPin ? await rebuildPhoneIdentity(dir, safeStorage, expectedPin) : null;
    // The key is already committed. A bind failure must not invite a second rotation.
    const listener = active && client === c && stopped === phoneEpoch
      ? await phoneLink(c, 'start', true).catch(() => ({ enabled: false as const }))
      : { enabled: false as const };
    return { identity: rebuilt ?? await phoneIdentityStatus(dir, safeStorage), listener };
  } finally {
    changingIdentity = false;
    notifyPhoneIdentity();
  }
}
async function stopPhone() {
  clearInterval(checkIdentity);
  checkIdentity = undefined;
  const epoch = ++phoneEpoch;
  phoneStopping = true;
  const old = phone;
  phone = undefined;
  try {
    await old?.close();
    await phoneStarting?.catch(() => {});
  } finally {
    if (epoch === phoneEpoch) phoneStopping = false;
  }
}
function isFileAccess(value: PhoneAccess): value is FileAccess {
  return 'files' in value && value.files === true && 'room' in value && validRoom(value.room);
}
function isPhoneAccess(value: unknown): value is PhoneAccess {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort().join(',');
  if (keys !== 'all,allow,deviceId,generation' && keys !== 'allow,deviceId,generation' && keys !== 'allow,deviceId,generation,room' &&
      keys !== 'allow,deviceId,files,generation,room' && keys !== 'allow,deviceId,generation,room,scope') return false;
  if ('all' in value && value.all !== true) return false;
  if ('scope' in value && !phoneScopes.includes(value.scope as PhoneScope)) return false;
  if ('files' in value && value.files !== true) return false;
  const { deviceId, generation, allow } = value as PhoneAccess;
  return isId(deviceId) && isCursor(generation) && generation >= 1 && typeof allow === 'boolean'
    && (!('room' in value) || validRoom(value.room));
}
// In a packaged preview even queued jobs would be misleading. Local edits and
// reading progress stay available, but operations that start work are blocked.
function previewOnly() {
  return app.isPackaged && !dispatchEnabled();
}

async function phoneLink(c: LocalClient, op: unknown, renewing = false) {
  if (changingIdentity && !renewing && op !== 'stop') throw Error('BUSY');
  if (isPhoneAccess(op)) {
    if (!phone) throw Error('OFFLINE');
  }
  if (op === 'stop') await stopPhone();
  if (op === 'start' && !phone) {
    if (phoneStopping || c !== client) throw Error('OFFLINE');
    if (!phoneStarting) {
      const epoch = phoneEpoch;
      phoneStarting = (async () => {
        const network = await privateNetwork();
        const keys = await identity(app.getPath('userData'), safeStorage);
        if (epoch !== phoneEpoch || client !== c) return;
        const created = await listenPhone(c,network,keys,undefined,(runId,card)=>cliApprovals?.forPhone(runId,card),
          { local:join(app.getPath('userData'),'local'), dispatchEnabled, balance: cachedDeepseekBalance, faces: localAvatarFaces, listening: process.platform === 'darwin' ? undefined : speech, drafting,
            screening: { capture: captureFrame, ...(process.platform === 'win32' ? { pointer: remoteInput } : {}) } });
        if (epoch !== phoneEpoch || client !== c) await created.close();
        else {
          phone = created;
          checkIdentity = setInterval(() => {
            if (phone === created && keys.renewalDue()) void refreshIdentity(c).catch(() => undefined);
          }, 3600_000);
        }
      })().finally(() => {
        phoneStarting = undefined;
        // Opening an existing identity may also promote its successor.
        if (!renewing) notifyPhoneIdentity();
      });
    }
    await phoneStarting;
  }
  const listener = phone;
  if (!listener) return { enabled: false };
  // A withdrawal never waits for a channels read and never grants write access.
  if (isPhoneAccess(op) && (!op.allow || 'all' in op)) await listener.setAccess(op);
  const list = await c.request('/v1/channels').catch(() => null);
  const rooms = (list?.items ?? []).filter(ch => ch.kind === 'team')
    .map(ch => ({ ref: roomRef(ch.id, ch.incarnation), name: ch.name, canShareFiles: !!ch.workspaceDir }));
  if (phone !== listener) throw Error('OFFLINE');
  if (isPhoneAccess(op) && op.allow && !('all' in op)) {
    if ('room' in op && !rooms.some(r => r.ref === op.room)) throw Error('INVALID');
    if (isFileAccess(op)) {
      const win = getMain();
      if (!win || win.isDestroyed()) throw Error('OFFLINE');
      await listener.offerFiles(op,(team,device)=>pickTeamFiles(win,team,device,op.room,mainWorkspace()));
      if (phone !== listener) throw Error('OFFLINE');
    } else listener.setAccess(op);
  }
  return { ...listener.state, rooms };
}
let desktop: ReturnType<typeof createDesktopRun> | undefined;
export const voiceDesktop = () => desktop;
export const stopDesktopTask = () => desktop?.stop() ?? false;
let status: ServiceStatus = { state: 'starting' };
let stream: WebSocket | null = null;
let getMain: () => BrowserWindow | null = () => null;
/** The database the user picked for import (path stays in this process). */
let importSource: { token: string; path: string } | null = null;
/** S147: workspace root / team folder helper, created lazily once Electron paths are available. */
let workspaceStore: Workspace | null = null;
/** S147: pending generic CLI approval cards (waiting for svc:decide / timeout / cancel). */
let cliApprovals: CliApprovals | null = null;
let crossTeamDelivery: CrossTeamMcpDelivery | null = null;
/** S224 (#137): peer-dispatch tool delivery (`tellurion_team`, send_message); team-channel runs only. */
let appToolsDelivery: AppToolsDelivery | null = null;
let videoTools: VideoToolsDelivery | null = null;
let mailTools: MailToolsDelivery | null = null;
let videoJobs: VideoJobs | null = null;
const draftInbox = createDraftInbox(() => {
  const win = getMain();
  if (!win || win.isDestroyed()) throw Error('OFFLINE');
  win.webContents.send('skills:draftChanged');
});
let teamDispatchDelivery: TeamDispatchMcpDelivery | null = null;
/** S239: on-duty model watcher (`duty/dutyRunner.ts`); lives while the local service is up. */
let stopBriefWorker: (() => void) | undefined;
let dutyWatcher: DutyWatcher | null = null;
/** S402 step 2: daily-limit hold sync (`duty/dailyQuotaHoldSync.ts`); lives while the service is up. */
let dailyHoldSync: DailyQuotaHoldSync | null = null;

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TEXT_BYTES = 64 * 1024;

function executable(): string {
  const name = process.platform === 'win32' ? 'tellurion-service.exe' : 'tellurion-service';
  return app.isPackaged ? join(process.resourcesPath, name) : resolve(app.getAppPath(), '../service/target/debug', name);
}

/** S147: shared workspace helper (global 工作目录 + team folder validation/creation). */
export function mainWorkspace(): Workspace {
  if (!workspaceStore) {
    let documents: string;
    try {
      documents = app.getPath('documents');
    } catch {
      documents = join(app.getPath('home'), 'Documents');
    }
    workspaceStore = createWorkspace({
      isPackaged: app.isPackaged,
      execPath: app.getPath('exe'),
      userData: app.getPath('userData'),
      documents,
      home: app.getPath('home'),
    });
  }
  return workspaceStore;
}

const videoStores = () => ({
  settings: createVideoSettingsStore({ userDataPath: app.getPath('userData') }),
  keys: createVideoKeyStore({ userDataPath: app.getPath('userData') }),
});
const VIDEO_DONE = { 'zh-CN': '视频生成好了', 'zh-TW': '影片生成好了', en: 'Video ready', ja: '動画ができました' };
const VIDEO_FAILED = { 'zh-CN': '视频没生成成功', 'zh-TW': '影片沒生成成功', en: "Video wasn't generated", ja: '動画を生成できませんでした' };

/** S416 (#57): videos keep generating after a run ends and after a restart. */
export function getVideoJobs(): VideoJobs {
  return videoJobs ??= createVideoJobs({
    userDataPath: app.getPath('userData'),
    ...videoStores(),
    ask: question => getCliApprovals().ask(question),
    allowed: dir => pinnedDirectory(mainWorkspace(), dir).ok,
    settled: job => {
      if (job.state === 'done' || job.state === 'failed') {
        notifySettled(job.state === 'done' ? VIDEO_DONE : VIDEO_FAILED, job.prompt.slice(0, 120), job.channelId, job.partnerId);
      }
    },
  });
}

/** S147: waiting table for generic CLI approval cards; sends propose/cancel to the live service. */
function getCliApprovals(): CliApprovals {
  if (!cliApprovals) {
    cliApprovals = createCliApprovals({
      record: input => client?.request('/v1/internal/approvals/record', 'POST', input) ?? Promise.resolve(false),
      pinned: (root, path) => {
        if (!pinnedDirectory(mainWorkspace(), root).ok) return false;
        if (!path) return true;
        const p = resolveWorkspacePath(root, path);
        return p.ok && p.rel.replace(/\\/g, '/') === path;
      },
      changed: () => getMain()?.webContents.send('svc:commandChanged'),
      send: (p, m, body) => {
        const c = client;
        if (!c) return Promise.reject(new Error('OFFLINE'));
        return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(p, m, body);
      },
    });
  }
  return cliApprovals;
}

// ── S187 (#29): sanitized team status snapshot for the read-only team_system_status MCP tool ──
// Refreshed when the pulse changes and once a minute (so an idle team doesn't read as stale);
// single-flight and at most once per TEAM_STATUS_MIN_GAP_MS. refresh() swallows its own errors.
const TEAM_STATUS_MIN_GAP_MS = 5_000;
let teamStatusStore: ReturnType<typeof createTeamStatusStore> | null = null;
let teamStatusBusy = false;
let teamStatusLast = 0;
function refreshTeamStatus(): void {
  const c = client;
  // Only tool delivery hands the snapshot to a CLI; with the switch off nothing is written.
  if (!toolDeliveryEnabled(process.env, app.isPackaged) || !dispatchEnabled()) return;
  if (!c || teamStatusBusy || Date.now() - teamStatusLast < TEAM_STATUS_MIN_GAP_MS) return;
  teamStatusBusy = true;
  teamStatusLast = Date.now();
  teamStatusStore ??= createTeamStatusStore({ userDataPath: app.getPath('userData') });
  void teamStatusStore
    .refresh((path) => (c.request as (p: string) => Promise<unknown>)(path))
    .finally(() => {
      teamStatusBusy = false;
    });
}
setInterval(refreshTeamStatus, 60_000).unref();

const teamWork = createTeamWork();
/** Waiting-on-you count + working partners for the pet and the top bar (display metadata only, no message bodies). */
const pulse = createPulse({
  request: () => {
    const c = client;
    return c ? (path) => (c.request as (p: string) => Promise<unknown>)(path) : null;
  },
  send: (p) => {
    for (const w of [petWindow(), getMain()]) if (w && !w.isDestroyed()) w.webContents.send('app:pulse', p);
    refreshTeamStatus();
    telegramOnWaiting(p.asks, !getMain()?.isFocused());
  },
});
export const currentPulse = () => pulse.current();

// ── S159: responder model (progress questions + summaries) ─────────────────────────────────

const codexCatalogReader = createCodexCatalogReader();

/** One plain-text responder turn via protocol/providers.mjs — no tools, no workspace, no history. */
const responderCall: ResponderCall = (req) => partnerAccess.run(req.provider, async () => {
  if (!dispatchEnabled()) throw Error('DISPATCH_OFF');
  const cfg = (providerStore().providers as unknown as Record<string, unknown>)[req.provider];
  if (!cfg) throw new Error('NO_PROVIDER');
  const reply = await provide(
    { partnerId: req.provider, effort: req.effort, model: req.model, history: [], text: '', messages: req.messages },
    cfg as never,
    join(app.getPath('userData'), 'local'),
    req.signal,
    null,
    executable(),
  );
  return reply.text;
});

type ResponderSelection = {
  views: ResponderProviderView[];
  quota: QuotaRowLike[];
  codexCatalog: CodexCatalogLike;
};

/** Live inputs for pickResponder: configured providers, quota rows from pulse, codex catalog. */
async function responderSelection(): Promise<ResponderSelection> {
  // Missing registry data cannot authorize a background model call.
  const active = await partnerAccess.activeIds().catch(() => new Set<string>());
  const views = providerStore().views().filter(v => active.has(v.id)) as unknown as ResponderProviderView[];
  const quota = (pulse.current()?.quota ?? []) as unknown as QuotaRowLike[];
  let codexCatalog: CodexCatalogLike = null;
  try {
    if (active.has('codex')) codexCatalog = (await codexCatalogReader.read()) as CodexCatalogLike;
  } catch {
    codexCatalog = null;
  }
  return { views, quota, codexCatalog };
}

/** The model the user picked for gemini, if any (auto never picks gemini; explicit choice only). */
function geminiModel(): string | null {
  const gemini = (providerStore().providers as unknown as Record<string, { model?: string } | undefined>).gemini;
  return gemini?.model ?? null;
}

// ── S239: on-duty model watcher (research/partner-dispatch.md §2b) ──────────────────────────

/**
 * One duty wake model call. Same API-only candidate chain as the responder fallback around
 * `demoSkillDraftTargets` (pickResponder + responderCall): only API partner views are tried, in
 * plan order; the first non-blank reply wins; a failed / empty candidate falls through to the
 * next; the watcher's abort signal is forwarded to every call. Never throws — no answer → null.
 */
const dutyAsk: DutyAsk = async (messages, signal) => {
  try {
    const selection = await responderSelection();
    const plan = pickResponder({
      responder: 'auto',
      views: selection.views,
      quota: selection.quota,
      codexCatalog: selection.codexCatalog,
      geminiModel: geminiModel(),
    });
    const candidates = apiOnlyCandidates(selection.views, plan.candidates);
    return await runDutyAsk(
      candidates,
      async (candidate, callSignal) =>
        await responderCall({
          provider: candidate.provider,
          model: candidate.model,
          effort: candidate.effort,
          timeoutMs: 0,
          signal: callSignal,
          messages: messages.map((message) => ({ role: message.role, content: message.content })),
        }),
      signal
    );
  } catch {
    return null;
  }
};

/** Local-service call used by the duty hooks; rejects while the service is offline. */
const dutyServiceCall: DutyServiceCall = (path, method, body) => {
  const c = client;
  if (!c) return Promise.reject(new Error('OFFLINE'));
  return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(path, method, body);
};

/**
 * `request` hook for the watcher: POSTs only to `/v1/internal/duty/*` (createDutyRequest rejects
 * every other path before the client is touched).
 */
const dutyRequest = createDutyRequest(dutyServiceCall);

/** `listTeams` hook: every team id, re-read each tick from GET /v1/channels. */
const dutyListTeams = createDutyListTeams(dutyServiceCall);

/** Stop the duty watcher (App close / service stop / failed start); safe to call any time. */
function stopDutyWatcher(): void {
  const watcher = dutyWatcher;
  dutyWatcher = null;
  try {
    watcher?.stop();
  } catch {
    // stop() must never get in the way of service shutdown
  }
}

/**
 * S402 step 2: stop the daily-limit hold sync (service stop / failed start / new connection).
 * Safe to call any time; `dispose()` drops the store subscription and the midnight timer.
 */
function stopDailyHoldSync(): void {
  const sync = dailyHoldSync;
  dailyHoldSync = null;
  try {
    sync?.dispose();
  } catch {
    // dispose() must never get in the way of service shutdown
  }
}

// ── S214 B3: reviewed desktop trace -> skill draft ──────────────────────────────────────────
const DEMO_SKILL_DEEPSEEK_MODEL = 'deepseek-flash';

/**
 * Ordered model callers for a skill draft: first the partner that ran the desktop task (it has
 * the context), then the team responder model when that partner is unavailable. Only API
 * providers are called — CLI partners get no single-shot prompt here (research/demo-to-skill.md
 * §3.2). The same partner is never tried twice.
 */
async function demoSkillDraftTargets(c: LocalClient | null, channelId: string, partnerId: string): Promise<DemoSkillDraftCaller[]> {
  const targets: DemoSkillDraftCaller[] = [];
  const workspace = join(app.getPath('userData'), 'local');
  const builtin = (providerStore().providers as unknown as Record<string, { billing?: string; apiKey?: string; model?: string | null; effort?: string | null } | undefined>)[partnerId];
  if (builtin && builtin.billing === 'api' && builtin.apiKey) {
    const model = builtin.model ?? DEMO_SKILL_DEEPSEEK_MODEL;
    const effort = builtin.effort ?? 'low';
    targets.push({
      provider: partnerId,
      call: async (system, user, signal) => {
        const text = await responderCall({
          provider: partnerId as ResponderModel,
          model,
          effort,
          timeoutMs: 0,
          signal,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        });
        return { text, provider: partnerId };
      },
    });
  } else if (isCustomId(partnerId) && c) {
    try {
      const page = await c.request('/v1/partners');
      const items = Array.isArray(page?.items) ? page.items : [];
      const matches = items.filter((p) => p.id === partnerId);
      const partner = matches.length === 1 && matches[0].kind === 'api' ? matches[0] : null;
      if (partner) {
        const cfg = { partner, partnerKey: providerStore().partnerKey };
        targets.push({
          provider: partnerId,
          call: (system, user, signal) => partnerAccess.run(partnerId, async (live) => {
            if (!dispatchEnabled()) throw Error('DISPATCH_OFF');
            if (live.revision !== partner.revision || live.baseUrl !== partner.baseUrl) throw Error('STALE');
            const reply = await provide(
              {
                partnerId,
                history: [],
                text: '',
                messages: [
                  { role: 'system', content: system },
                  { role: 'user', content: user },
                ],
              },
              cfg as never,
              workspace,
              signal,
              null,
              executable(),
            );
            return { text: reply.text, provider: partnerId };
          }),
        });
      }
    } catch {
      /* custom partner registry unavailable: fall through to the team responder model */
    }
  }
  try {
    let responder: TeamResponder = 'auto';
    if (c) {
      try {
        const list = await c.request('/v1/channels');
        const channel = (Array.isArray(list?.items) ? list.items : []).find((ch) => ch.id === channelId);
        if (channel?.responder) responder = channel.responder;
      } catch {
        /* offline: treat as auto */
      }
    }
    if (responder !== 'off') {
      const selection = await responderSelection();
      const plan = pickResponder({
        responder,
        views: selection.views,
        quota: selection.quota,
        codexCatalog: selection.codexCatalog,
        geminiModel: geminiModel(),
      });
      const apiIds = new Set(selection.views.filter((v) => v.kind === 'api').map((v) => v.id));
      for (const candidate of plan.candidates) {
        if (!apiIds.has(candidate.provider) || candidate.provider === partnerId) continue;
        targets.push({
          provider: candidate.provider,
          call: async (system, user, signal) => {
            const text = await responderCall({
              provider: candidate.provider,
              model: candidate.model,
              effort: candidate.effort,
              timeoutMs: 0,
              signal,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
              ],
            });
            return { text, provider: candidate.provider };
          },
        });
      }
    }
  } catch {
    /* fallback unavailable */
  }
  return targets;
}

// The responder has no run row. Guard desktop-only work (including
// the asynchronous progress answer) until the last in-flight operation
// settles. Rust independently guards runs, summaries, briefs and duty.
const responders = new Map<string, number>();
const pausing = new Set<string>();

async function withResponder<T>(team: string, action: () => Promise<T>): Promise<T> {
  if (pausing.has(team)) throw Error('TEAM_BUSY');
  responders.set(team, (responders.get(team) ?? 0) + 1);
  try {
    return await action();
  } finally {
    const left = responders.get(team)! - 1;
    if (left) responders.set(team, left);
    else responders.delete(team);
  }
}

async function withTeamPause<T>(team: string, action: () => Promise<T>): Promise<T> {
  if (pausing.has(team) || responders.has(team)) throw Error('TEAM_BUSY');
  pausing.add(team);
  try {
    return await action();
  } finally {
    pausing.delete(team);
  }
}

// S176: answerProgress shares one in-flight promise per channel between concurrent progress
// questions; remember which promises already have a post attached so one answer is posted once.
const answeredProgress = new WeakSet<Promise<unknown>>();

/**
 * S159: if `text` is a progress question in a team channel that has a responder model, a partner
 * is busy there and the channel is not rate limited, store the question WITHOUT recipient ids
 * (no partner run queued) and let the responder model answer asynchronously as a kind='responder'
 * message. Returns a callback to post the answer after storage, or null for the normal path —
 * in particular a rate-limited question is still delivered to the partner.
 */
async function progressQuestion(
  c: LocalClient,
  channelKey: string,
  text: string,
  recipientIds: unknown,
): Promise<(() => void) | null> {
  if (!Array.isArray(recipientIds) || recipientIds.length === 0) return null;
  if (!isProgressQuestion(text)) return null;
  let channel: Channel | undefined;
  let activities: DirectActivity[];
  try {
    const list = await c.request('/v1/channels');
    channel = list.items.find((ch) => ch.id === channelKey && ch.kind === 'team');
    if (!channel) return null;
    if (channel.responder === 'off') return null;
    activities = await c.request(`/v1/channels/${channelKey}/activities`);
  } catch {
    return null;
  }
  if (!hasBusyPartner(activities)) return null;
  const names: Record<string, string> = {};
  for (const m of channel.members ?? []) names[m.partnerId] = m.nickname || m.partnerId;
  const selection = await responderSelection();
  // Rate limited: the question must still reach the partner -> normal path (queued run / mid-turn insert).
  if (progressRateLimited(channelKey)) return null;
  // The roster and model reads above can outlive a pause or a reimport.
  // Recheck the room before starting the paid call, with no await between
  // the check, acquiring the progress slot and registering its busy guard.
  const team = channel.teamId;
  const incarnation = channel.incarnation;
  const sameRoom = (ch: Channel) => ch.id === channelKey && ch.teamId === team && ch.incarnation === incarnation;
  const fresh = await c.request('/v1/channels');
  if (pausing.has(team) || !fresh.items.some(sameRoom)) throw Error('TEAM_BUSY');
  const answering = answerProgress({
    channelId: channelKey,
    question: text,
    responder: channel.responder ?? 'auto',
    activities,
    names,
    views: selection.views,
    quota: selection.quota,
    codexCatalog: selection.codexCatalog,
    geminiModel: geminiModel(),
    call: responderCall,
  });
  // S176: a second progress question while the first answer is still running gets the very same
  // promise from answerProgress; only the first question posts the answer, the second is stored
  // without a duplicate reply.
  if (answeredProgress.has(answering)) return () => {};
  answeredProgress.add(answering);
  // Storage can fail or take longer than the model. Observe rejection immediately.
  const reply = withResponder(team, () => answering).catch(() => null);
  return () => {
    void withResponder(team, async () => {
      const result = await reply;
      if (!result || !result.text) return undefined;
      // The store-only send may have failed and retried much later.
      const current = await c.request('/v1/channels');
      if (!current.items.some(sameRoom)) return undefined;
      return c.request(`/v1/channels/${channelKey}/responder`, 'POST', {
        requestId: randomUUID(),
        text: result.text,
        model: result.model === 'off' ? 'steps' : result.model,
      });
    }).catch(() => undefined);
  };
}

// A renderer retry can outlive the run (or find a new run for the same partner).
// Keep receipts for the lifetime of this service client, without the original message.
// The immutable recipient order is covered by the digest; each flag is one delivery result.
type SendReceipt = {
  digest: string;
  inFlight?: Promise<unknown>;
  route?: { kind: 'progress'; post?: () => void } | { kind: 'partners'; injected: boolean[] };
};
const sendReceipts = new WeakMap<LocalClient, Map<string, SendReceipt>>();

function sendPlain(c: LocalClient, channel: string, body: SendMessage): Promise<unknown> {
  let receipts = sendReceipts.get(c);
  if (!receipts) {
    receipts = new Map();
    sendReceipts.set(c, receipts);
  }
  const digest = createHash('sha256').update(JSON.stringify([channel, body])).digest('hex');
  const receipt: SendReceipt = receipts.get(body.requestId) ?? { digest };
  if (receipt.digest !== digest) throw Object.assign(new Error('REQUEST_ID_REUSED'), { status: 409 });
  if (receipt.inFlight) return receipt.inFlight;
  // Reserve before the first async lookup or write to a running partner.
  receipts.set(body.requestId, receipt);
  receipt.inFlight = deliverPlain(c, channel, body, receipt).finally(() => {
    delete receipt.inFlight;
  });
  return receipt.inFlight;
}

async function deliverPlain(c: LocalClient, channel: string, body: SendMessage, receipt: SendReceipt) {
  const path = `/v1/channels/${channel}/messages` as const;
  if (!receipt.route) {
    const post = await progressQuestion(c, channel, body.text, body.recipientIds).catch(error => {
      if (fixedErrorCode(error) === 'TEAM_BUSY') throw error;
      return null;
    });
    if (post) {
      receipt.route = { kind: 'progress', post };
    } else {
      const active = new Set(c.activePartners?.(channel) ?? []);
      const targets = body.recipientIds ?? [...active];
      const injected = targets.map((partner) => {
        if (!active.has(partner)) return false;
        try {
          return c.sendToRun(channel, partner, body.text).injected === true;
        } catch {
          return false;
        }
      });
      receipt.route = { kind: 'partners', injected };
    }
  }
  // Only repeat the idempotent service write, with exactly the same routing as before.
  const route = receipt.route;
  if (route.kind === 'progress') {
    // A responder answers instead of the addressed partners. Keep the audience for
    // their columns, but do not start any partner runs.
    const storeOnly = { ...body, note: true };
    const stored = await c.request(path, 'POST', storeOnly);
    route.post?.();
    delete route.post;
    return stored;
  }
  if (!route.injected.some(Boolean)) return c.request(path, 'POST', body);
  const remaining = body.recipientIds?.filter((_, i) => !route.injected[i]);
  return c.request(path, 'POST', remaining?.length
    ? { ...body, recipientIds: remaining, injectedIds: body.recipientIds?.filter((_, i) => route.injected[i]) }
    : { ...body, note: true });
}

/** S419: a message typed in Telegram takes the same road as the app's own composer. */
export async function sendFromTelegram(channel: string, text: string, recipientIds: string[]): Promise<TelegramSent> {
  if (previewOnly()) throw Error('DISPATCH_OFF');
  if (!client) throw Error('OFFLINE');
  if (!isId(channel) || !isText(text) || !isRecipientList(recipientIds) || recipientIds.length === 0 || tooManyRecipients(recipientIds)) throw Error('INVALID');
  const c = client;
  const requestId = randomUUID();
  const stored = (await sendPlain(c, channel, { requestId, text, draftRevision: null, recipientIds })) as Event;
  const route = sendReceipts.get(c)?.get(requestId)?.route;
  return {
    messageId: stored.message?.id ?? stored.entityId,
    progress: route?.kind === 'progress',
    injected: route?.kind === 'partners' ? recipientIds.filter((_, i) => route.injected[i]) : [],
  };
}

/** S159: write a responder summary once the service handed us a pending round + prompt. */
async function responderSummaryRound(
  c: LocalClient,
  channelKey: string,
  responder: TeamResponder,
  started: ResponderSummaryStart,
): Promise<unknown> {
  const selection = await responderSelection();
  const result: AnswerSummaryResult = await answerSummary({
    channelId: channelKey,
    prompt: started.prompt,
    responder,
    views: selection.views,
    quota: selection.quota,
    codexCatalog: selection.codexCatalog,
    geminiModel: geminiModel(),
    call: responderCall,
  });
  if (result.provider === 'steps' || !result.text.trim()) throw new Error('RESPONDER_FAILED');
  return c.request(`/v1/channels/${channelKey}/summaries/${started.roundId}/responder-complete`, 'POST', {
    version: started.version,
    body: result.text,
    provider: result.provider,
  });
}

function setStatus(next: ServiceStatus) {
  status = next;
  const win = getMain();
  if (win && !win.isDestroyed()) win.webContents.send('svc:status', status);
}

// Serialize teardown and creation, including an intentional quit during a retry.
let lifecycle = Promise.resolve();
let stopping = false;
let restorePhone = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const attempts: number[] = [];
function serial(action: () => Promise<void>) {
  const next = lifecycle.then(action);
  lifecycle = next.catch(() => undefined);
  return next;
}

function scheduleReconnect(manual = false) {
  if (stopping || retryTimer || client) return false;
  const now = Date.now();
  while (attempts.length && attempts[0] <= now - 600_000) attempts.shift();
  if (!manual && attempts.length >= 3) {
    setStatus({ state: 'reconnect_failed', reason: 'retry_limit' });
    return false;
  }
  const delay = manual ? 0 : [1000, 3000, 10000][attempts.length];
  setStatus({ state: 'reconnecting', attempt: manual ? 0 : attempts.length + 1 });
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void serial(async () => {
      if (stopping || client) return;
      if (!manual) attempts.push(Date.now());
      await connectService(true);
    });
  }, delay);
  return true;
}

export function startService(): Promise<void> {
  stopping = false;
  return serial(async () => { if (!client && !stopping) await connectService(false); });
}

async function connectService(retrying: boolean): Promise<void> {
  const exe = executable();
  if (!existsSync(exe)) {
    setStatus({ state: retrying ? 'reconnect_failed' : 'offline', reason: 'missing' });
    return;
  }
  try {
    // Dev builds seed demo partners and channels on first run; packaged builds start empty.
    // providers: where each partner's program / API key is; updated in place when the user changes it.
    const userData = app.getPath('userData');
    if (dispatchEnabled()) {
      // The dispatch preference still controls all model calls, independently of tool delivery.
      // Attached to the live providers map (same object handed to startLocal below) so it
      // survives provider settings refreshes; protocol/providers.mjs calls it per CLI run.
      const providers = providerStore().providers;
      providers.onWork = teamWork.update;
      providers.resolveAcp = id => supportsAcp(id) ? findAgent(id) : null;
      // S206 (#123): cross-team messaging tool (`tellurion_cross_team`). Opt-in per partner
      // (crossTeam switch defaults to off); team-channel runs with complete run context only.
      // list_teams reads GET /v1/channels lazily through the module-level client (startLocal
      // assigns it after this block); the broker only sees {id, name, channelId} and strips it
      // to {id, name}, hiding the caller's own team by channelId.
      // S216 (#123 B2): the Rust route /v1/internal/cross-team/send exists now; send goes
      // through the local client's bearer session via createServiceCrossTeamSend (no more
      // NOT_IMPLEMENTED in production).
      const crossTeamSend = createServiceCrossTeamSend(async (path, method, body) => {
        const c = client;
        if (!c) throw new Error('OFFLINE');
        return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(
          path,
          method,
          body
        );
      });
      const crossTeamListTeams = async (): Promise<CrossTeamTeamCandidate[]> => {
        const c = client;
        if (!c) throw new Error('OFFLINE');
        const page = (await (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(
          '/v1/channels',
          'GET'
        )) as { items?: Channel[] } | null;
        const items = page && Array.isArray(page.items) ? page.items : [];
        return items
          .filter((ch): ch is Channel & { teamId: string } =>
            Boolean(ch && ch.kind === 'team' && typeof ch.teamId === 'string' && ch.teamId.length > 0)
          )
          .map((ch) => ({ id: ch.teamId, name: typeof ch.name === 'string' ? ch.name : '', channelId: ch.id }));
      };
      crossTeamDelivery = createCrossTeamMcpDelivery({
        userDataPath: userData,
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
        execPath: process.execPath,
        send: crossTeamSend,
        listTeams: crossTeamListTeams,
      });
      // S224 (#137): peer-dispatch tool (`tellurion_team` / send_message). On by default in
      // PartnerToolSwitches; team-channel runs with the complete run context only.
      const teamDispatchSend = createServiceTeamDispatchSend(async (path, method, body) => {
        const c = client;
        if (!c) throw new Error('OFFLINE');
        return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(
          path,
          method,
          body
        );
      });
      // S225: task-board tools on the same `tellurion_team` server -> POST /v1/internal/team/tasks.
      const teamDispatchTasks = createServiceTeamDispatchTasks(async (path, method, body) => {
        const c = client;
        if (!c) throw new Error('OFFLINE');
        return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(
          path,
          method,
          body
        );
      });
      // S234 (G2a): goal-board view on the same `tellurion_team` server -> POST /v1/internal/team/goal.
      const teamDispatchGoal = createServiceTeamDispatchGoal(async (path, method, body) => {
        const c = client;
        if (!c) throw new Error('OFFLINE');
        return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(
          path,
          method,
          body
        );
      });
      // S234b (G1b): task review + change proposal on the same server ->
      // POST /v1/internal/team/review and POST /v1/internal/team/proposal.
      const teamDispatchReview = createServiceTeamDispatchReview(async (path, method, body) => {
        const c = client;
        if (!c) throw new Error('OFFLINE');
        return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(
          path,
          method,
          body
        );
      });
      const teamDispatchProposal = createServiceTeamDispatchProposal(async (path, method, body) => {
        const c = client;
        if (!c) throw new Error('OFFLINE');
        return (c.request as (path: string, method: string, body?: unknown) => Promise<unknown>)(
          path,
          method,
          body
        );
      });
      teamDispatchDelivery = createTeamDispatchMcpDelivery({
        userDataPath: userData,
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
        execPath: process.execPath,
        send: teamDispatchSend,
        tasks: teamDispatchTasks,
        goal: teamDispatchGoal,
        review: teamDispatchReview,
        proposal: teamDispatchProposal,
      });
      // S219 (#29): API partners (DeepSeek / custom API) never get MCP servers. Their tool loop
      // (protocol/apiToolLoop.mjs via dispatch.mjs) asks this hook for in-process team tools,
      // reusing the same service list/send functions and the same PartnerToolSwitches.
      const toolSettings = createToolDeliverySettingsStore({ userDataPath: userData, isPackaged: app.isPackaged });
      providers.allowPeerMentions = async (partnerId) =>
        dispatchEnabled() && toolDeliveryEnabled(process.env, app.isPackaged) &&
        hasToolDeliverySwitches(partnerId) && (await toolSettings.partner(partnerId)).teamDispatch === true;
      const office = officeWriter({
        client: serviceClient, pinned: root => pinnedDirectory(mainWorkspace(),root).ok,
        locale: () => currentUiLocale() ?? notifyLocaleFromSystem(app.getLocale()),
        ask: (question,until) => getCliApprovals().ask(question,until),
      });
      const apiTeamTools = createApiTeamTools({
        appTools: { client: () => client, offer: draftInbox.offer, office },
        project: {
          userDataPath:userData, client:serviceClient, runner:exe,
          locale:()=>currentUiLocale() ?? notifyLocaleFromSystem(app.getLocale()),
          enabled:()=>dispatchEnabled() && toolDeliveryEnabled(process.env,app.isPackaged),
          pinned:root=>pinnedDirectory(mainWorkspace(),root).ok,
          ask:(question,until)=>getCliApprovals().ask(question,until),
          checkpoint:input=>checkpointWorkspace({userDataPath:userData,client:serviceClient,workspace:mainWorkspace},input),
        },
        userDataPath: userData,
        isPackaged: app.isPackaged,
        settings: toolSettings,
        listTeams: crossTeamListTeams,
        send: crossTeamSend,
        teamDispatchSend,
        teamDispatchTasks,
        teamDispatchGoal,
        teamDispatchReview,
        teamDispatchProposal,
      });
      providers.apiTeamTools = (job,signal) => apiTeamTools.forRun(job,signal);
      // S221: "带上我自己的 Claude 设置" switch (<userData>/claude-user-settings.json, default off).
      // dispatch.mjs calls this hook on every Claude CLI run, so a toggle in the settings page
      // takes effect on the next run without restarting. Only Claude CLI args change.
      const claudeUserSettings = createClaudeUserSettingsStore({ userDataPath: userData });
      providers.claudeUserSettings = () => claudeUserSettings.get();
      // S323「关于我」：自我介绍 (<userData>/about-me.json)。dispatch.mjs 每次伙伴 run 重读，以
      // 「关于使用者」段落附在提示词里（空白不附）；只存在这台电脑，不写 CLAUDE.md / AGENTS.md。
      const aboutMe = createAboutMeStore({ userDataPath: userData });
      providers.aboutUser = () => aboutMe.get();
      // S347 图片附件：dispatch.mjs 只在能看图的伙伴（Claude / Codex）run 前调用这个钩子，经本地服务的
      // 附件端点取回原图字节；离线或失败时 reject，协议层退回只给档名并提示「这张图你看不到」。
      providers.attachmentContent = (id) => (client ? client.attachmentContent(id) : Promise.reject(new Error('OFFLINE')));
      // S344d 多账号：dispatch.mjs 在每次 claude / codex 伙伴 run 前调用这个钩子，拿当前选中账号的
      // 环境变量（CLAUDE_CONFIG_DIR / CODEX_HOME）；选「系统默认」(activeId === null) 时回 null，不注入。
      // 与 accounts:* IPC 共用同一个 store，设置页换号后下一个 run 立刻生效，不用重启。
      providers.accountEnv = makeAccountEnvHook(sharedAccountsStore(userData));
      // S415 Codex 会话续接：设置（按伙伴存 mode，默认 off）+ 映射（<userData>/codex-history/threads.json，
      // 按账号分）+ 标题（团队名 / 团队名 · 任务名）。dispatch.mjs 每次 Codex 伙伴 run 前问一次；
      // 返回 null 就走原来的临时方式 ①，任何失败都只降级，不影响这一轮回答。
      const codexHistoryService = createCodexHistoryService({
        settings: createCodexHistorySettingsStore({ userDataPath: userData }),
        threads: createCodexHistoryThreadsStore({ userDataPath: userData }),
        context: createCodexHistoryContext({
          accounts: sharedAccountsStore(userData),
          request: (path, method) => {
            if (!client) return Promise.reject(new Error('OFFLINE'));
            const call = client.request as unknown as (p: string, m: string) => Promise<unknown>;
            return call(path, method);
          },
          partnerName: (partnerId) => {
            const providers = providerStore().providers as unknown as Record<
              string,
              { name?: unknown } | undefined
            >;
            const hit = providers?.[partnerId];
            return hit && typeof hit.name === 'string' ? hit.name : null;
          },
        }),
      });
      providers.codexHistory = (job, codexHome) => codexHistoryService.planFor({ ...job, codexHome });
      providers.codexFast = (model, teamId) =>
        dispatchEnabled() && codexFastEnabled(codexCatalogReader, providerStore(), model, teamId);
      appToolsDelivery = createAppToolsDelivery({
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        client: () => client,
        offer: draftInbox.offer, office,
      });
      videoTools = createVideoToolsDelivery({
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        jobs: getVideoJobs(),
        ...videoStores(),
      });
      const mailStore = createMailCalendarStore({ userDataPath: userData, safeStorage });
      mailTools = createMailToolsDelivery({
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        store: mailStore,
        reader: createMailReader({ store: mailStore }),
      });
      providers.prepareRun = createToolDelivery({
        settingsStore: toolSettings,
        appTools: appToolsDelivery,
        videoGen: videoTools,
        mail: mailTools,
        userDataPath: userData,
        skillStore: createSkillStore({ userDataPath: userData }),
        rootsStore: createKnowledgeRoots({ userDataPath: userData }),
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        // S195 (#56): image generation tool (`tellurion_image_gen`); delivered only while
        // image generation is enabled with complete settings + a stored key. The child gets a
        // loopback broker URL + per-run token; the API key stays in this (main) process.
        imageGen: createImageGenMcpDelivery({
          userDataPath: userData,
          isPackaged: app.isPackaged,
          execPath: process.execPath,
          resourcesPath: process.resourcesPath,
          appPath: app.getAppPath(),
        }),
        crossTeam: crossTeamDelivery,
        teamDispatch: teamDispatchDelivery,
      }).prepareRun;
      // S147: workspace CLI runs ask for permission through this table (batch b runner calls approve()).
      const approvals = getCliApprovals();
      providers.autoEdit = async scope => (await memberPermission(serviceClient, scope)).edit;
      providers.approve = async input => {
        const until = input.scope ? (await memberPermission(serviceClient, input.scope)).until : 0;
        return approvals.ask(input, until);
      };
      providers.onCommandEnd = runId => approvals.cancelRun(runId);
      providers.onCommandDisconnect = () => approvals.revoke();
      // S148: runs that name a team workspace folder are re-checked before every run
      // (realpath + isDirectory + forbiddenDirReason; workspace.ts stays the single source).
      providers.workspaceCheck = (dir: string) => pinnedDirectory(mainWorkspace(), dir);
      // 1b #20: file edits inside the team workspace are resolved against its realpath before
      // approval cards, and remembered in the service's collision ledger (#20 撞档).
      providers.workspaceResolve = (cwd: string, rawPath: string) => resolveWorkspacePath(cwd, rawPath);
      providers.checkpoint = (input) => checkpointWorkspace({
        userDataPath: userData, client: serviceClient, workspace: mainWorkspace,
      }, input);
      providers.fileEdits = {
        record: (input: { runId: string; paths: string[] }) =>
          client ? client.request('/v1/internal/file-edits', 'POST', input) : Promise.reject(new Error('OFFLINE')),
        check: (input: { runId: string; paths: string[] }) =>
          client ? client.request('/v1/internal/file-edits/check', 'POST', input) : Promise.reject(new Error('OFFLINE')),
      };
    }
    client = await startLocal(exe, join(userData, 'local'), {
      demo: !app.isPackaged,
      ...(dispatchEnabled() ? { providers: providerStore().providers, control: desktop?.begin }
        : app.isPackaged ? { quotaOnly: Object.assign(providerStore().providers, { accountEnv: makeAccountEnvHook(sharedAccountsStore(userData)) }) } : {}),
      // Clear stale strip prompts and shut down capture before acknowledging remote cleanup.
      remoteCleanup: remoteCaptureCleanup,
    });
    // Custom partners' keys are checked against the service's registry (id + exact address).
    bindPartnerRegistry(client);
    if (stopping) return;
    void getVideoJobs().ready; // paid videos from the last session
    pulse.schedule(0);
    // S279: only the dispatch-enabled session may consume responder brief claims.
    stopBriefWorker?.();
    const session = client;
    void session.closed?.then(() => {
      // Intentional stops detach the client before closing it. A late
      // exit from an older session must not take its replacement offline.
      if (client !== session || stopping) return;
      restorePhone = !!(phone || phoneStarting);
      void serial(async () => {
        if (client !== session || stopping) return;
        const closing = disconnectService();
        scheduleReconnect();
        await closing.catch(() => undefined);
      });
    });
    stopBriefWorker = dispatchEnabled() ? startBriefWorker({
      client: session,
      enabled: () => client === session && dispatchEnabled(),
      selection: async () => ({ ...await responderSelection(), geminiModel: geminiModel() }),
      call: responderCall,
    }) : undefined;
    // S402 step 2: tell the service which partners reached today's daily limit — automatic dispatch
    // skips them until the next local 00:00. Session-bound like the brief worker: a new connection
    // or stop tears the old sync down, and every fresh connection receives the full list again.
    stopDailyHoldSync();
    dailyHoldSync = createDailyQuotaHoldSync({ store: dailyQuotaStoreFor(userData) });
    dailyHoldSync.connect(session);
    // S239: on-duty model watcher (research/partner-dispatch.md §2b). The service owns the duty
    // triggers and actions; this process polls its internal duty routes once a minute, asks the
    // API responder model only when the service says to wake, and runs the returned actions
    // through the same routes. `enabled` re-reads <userData>/duty-settings.json every tick, so
    // toggling `dutyEnabled` through the settings IPC takes effect without a restart.
    const dutySettings = createDutySettingsStore({ userDataPath: userData });
    stopDutyWatcher();
    dutyWatcher = createDutyWatcher({
      request: dutyRequest,
      ask: dutyAsk,
      listTeams: dutyListTeams,
      // Wakes spend API tokens: dev / screenshot runs stay silent unless dispatch is enabled.
      enabled: async () => dispatchEnabled() && (await dutySettings.get()),
    });
    if (restorePhone) {
      // Reopen the listener only. Temporary file/command grants expire with the old listener.
      await phoneLink(session, 'start').catch(() => undefined);
      if (client !== session || stopping) return;
      restorePhone = false;
    }
    if (!stopping) setStatus({ state: 'ready' });
  } catch (error) {
    await disconnectService().catch(() => undefined);
    if (stopping) return;
    const blocked = error instanceof Error && ['Profile unavailable', 'Incompatible service'].includes(error.message);
    if (retrying && !blocked) scheduleReconnect();
    else setStatus({ state: retrying ? 'reconnect_failed' : 'offline', reason: blocked ? 'incompatible_or_locked' : 'start_failed' });
  }
}

export function stopService(): Promise<void> {
  stopping = true;
  restorePhone = false;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
  return serial(disconnectService);
}

async function disconnectService(): Promise<void> {
  const closingPhone = stopPhone();
  const c = client;
  client = null;
  stopBriefWorker?.();
  stopBriefWorker = undefined;
  stopDutyWatcher();
  stopDailyHoldSync();
  stopDesktopTask();
  cliApprovals?.dispose();
  cliApprovals = null;
  const jobs = videoJobs;
  videoJobs = null;
  appToolsDelivery?.dispose();
  videoTools?.dispose();
  videoTools = null;
  mailTools?.dispose();
  mailTools = null;
  appToolsDelivery = null;
  const ct = crossTeamDelivery;
  crossTeamDelivery = null;
  await ct?.dispose().catch(() => undefined);
  const td = teamDispatchDelivery;
  teamDispatchDelivery = null;
  await td?.dispose().catch(() => undefined);
  pulse.stop();
  teamWork.clear();
  stream?.close();
  stream = null;
  bindPartnerRegistry(null);
  await jobs?.dispose();
  await closingPhone;
  await c?.stop();
}

// ── Validation ──

const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const isCursor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isText = (v: unknown): v is string => typeof v === 'string' && Buffer.byteLength(v, 'utf8') <= MAX_TEXT_BYTES;
const isEffortOrNull = (v: unknown) => v === null || (typeof v === 'string' && v.length <= 32);
const isModelOrNull = (v: unknown) => v === null || (typeof v === 'string' && v.length <= 128);
const BRANDS: readonly ApiBrand[] = ['moonshot', 'dashscope', 'minimax', 'zhipu', 'openrouter', 'custom'];
const isBrand = (v: unknown): v is ApiBrand => typeof v === 'string' && (BRANDS as readonly string[]).includes(v);
const isCustomId = (v: unknown): v is string => isId(v) && v.startsWith('custom-');
const isRevision = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const isPartnerName = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 100 && !CONTROL.test(v);
// S83: team member nickname, 1-40 characters after trimming, no control characters.
const isNickname = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0 && Array.from(v.trim()).length <= 40 && !CONTROL.test(v);
const isNicknameInput = (v: unknown): boolean =>
  v === null || (typeof v === 'string' && Array.from(v.trim()).length <= 40 && !CONTROL.test(v));
// Same address rules as main's key store and connection test (https, or http on this computer;
// no credentials, query or fragment).
const isUrl = (v: unknown) => apiEndpoint(v) !== undefined;
const isList = (v: unknown, min: number, max: number, maxBytes: number) =>
  Array.isArray(v) &&
  v.length >= min &&
  v.length <= max &&
  new Set(v).size === v.length &&
  v.every((x) => typeof x === 'string' && x.trim() === x && x.length > 0 && Buffer.byteLength(x, 'utf8') <= maxBytes && !CONTROL.test(x));
// S256: recipient id list shape (unique ids; empty is allowed — cron uses it for every active member).
// The count cap is checked separately so callers can answer TOO_MANY_RECIPIENTS instead of INVALID.
function validImportSelection(value: unknown): value is ImportSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (!keys.includes('previewId') || !keys.includes('teamIds')) return false;
  const { previewId, teamIds, memberPolicy } = value as Partial<ImportSelection>;
  if (keys.includes('memberPolicy')) {
    if (keys.length !== 3 || (memberPolicy !== 'manual' && memberPolicy !== 'match')) return false;
  } else if (keys.length !== 2 || memberPolicy !== undefined) return false;
  if (!isId(previewId) || !Array.isArray(teamIds) || teamIds.length === 0 || teamIds.length > 4096) return false;
  return new Set(teamIds).size === teamIds.length && Array.from(teamIds).every(id => typeof id === 'string' && /^hm-[a-f0-9]{64}$/.test(id));
}

const isRecipientList = (v: unknown): v is string[] =>
  Array.isArray(v) && new Set(v).size === v.length && v.every(isId);
const tooManyRecipients = (v: unknown): boolean => isRecipientList(v) && v.length > MAX_RECIPIENTS;

async function call<T>(event: IpcMainInvokeEvent, valid: boolean, run: (c: LocalClient) => Promise<T>, staleCode = 'OFFLINE'): Promise<Result<T>> {
  // Only the main window: the pet and any future window must not read chats.
  if (!senderIs(event, getMain())) return { ok: false, code: 'FORBIDDEN' };
  if (!valid) return { ok: false, code: 'INVALID' };
  if (!client) return { ok: false, code: 'OFFLINE' };
  try {
    const session = client;
    const data = await run(session);
    if (session !== client) return { ok: false, code: staleCode };
    return { ok: true, data };
  } catch (error) {
    // S257 (review-0220-pack 中 7): fixed error code only — never forward `error.message`
    // (it can carry local paths, request URLs or request details).
    return { ok: false, code: fixedErrorCode(error), status: fixedErrorStatus(error) };
  }
}

/**
 * Like call(), but for main-process-only operations (desktop trace memory, skill drafts) that do
 * not need the local service connection at all. Still main-window only and argument-validated.
 */
async function localCall<T>(event: IpcMainInvokeEvent, valid: boolean, run: () => T | Promise<T>): Promise<Result<T>> {
  if (!senderIs(event, getMain())) return { ok: false, code: 'FORBIDDEN' };
  if (!valid) return { ok: false, code: 'INVALID' };
  try {
    return { ok: true, data: await run() };
  } catch (error) {
    // S257: fixed error code only — never forward `error.message`.
    return { ok: false, code: fixedErrorCode(error), status: fixedErrorStatus(error) };
  }
}

/** Main-process reader for the remote strip window (main/remoteStrip.ts): the live client, or null while offline. */
export function serviceClient(): LocalClient | null {
  return client;
}

const MAX_ATTACHMENT_TOKENS = 5;
const UPLOAD_FAILED = 'UPLOAD_FAILED';

const isAttachmentToken = (v: unknown): v is string => typeof v === 'string' && ID.test(v);

/** The controller plus the token list whose removal is still pending, and the uploaded ids. */
interface PreparedUpload {
  controller: AttachmentIpcController;
  ids: string[];
}

/**
 * Reads the pending attachments for `tokens` (all-or-nothing via `peek`, which does NOT remove
 * them) and uploads them one by one, in token order: POST /v1/attachments (metadata) then PUT the
 * raw bytes. Any failure — no controller, peek refusal, metadata or blob error — surfaces as the
 * fixed UPLOAD_FAILED code (never a path, a file name or a transport message). The tokens stay in
 * the stash until the message is sent (see svc:send), so the renderer can retry with the same
 * requestId and tokens; svc:send reuses the ids uploaded for that exact retry, while uploads whose
 * send is refused are left for the service's 24-hour orphan sweep.
 */
async function uploadAttachments(c: LocalClient, tokens: readonly string[]): Promise<PreparedUpload> {
  const controller = getAttachmentController();
  if (!controller) throw Error(UPLOAD_FAILED);
  const peeked = controller.peek(tokens);
  if (!peeked.ok) throw Error(UPLOAD_FAILED);
  const ids: string[] = [];
  for (const attachment of peeked.data) {
    try {
      const meta: AttachmentUpload = {
        name: attachment.meta.name,
        mime: attachment.meta.mime,
        bytes: attachment.meta.size,
        sha256: attachment.meta.sha256,
        // Images never carry an excerpt (the service refuses an image upload with one).
        ...(attachment.meta.kind === 'image' ? {} : { textExcerpt: attachment.excerpt.text, excerptChars: attachment.excerpt.chars }),
      };
      const created = await c.request('/v1/attachments', 'POST', meta);
      await c.uploadBlob(`/v1/attachments/${created.id}/blob`, attachment.bytes);
      ids.push(created.id);
    } catch {
      throw Error(UPLOAD_FAILED);
    }
  }
  return { controller, ids };
}

// S87: a retry of the same send (same requestId, text, recipients, draftRevision and tokens) must
// send the same attachment ids. The service fingerprints the whole SendMessage, attachment ids
// included, per requestId, so uploading again on a retry after a lost reply would look like a
// reused requestId with a different body (REQUEST_ID_REUSED). Remember the uploaded ids while a
// failed attempt can still be retried; drop them once the service answers or refuses, or when the
// payload changes. Bounded so abandoned drafts cannot grow it.
const RETRY_UPLOADS_MAX = 16;
const retryUploads = new Map<string, { signature: string; ids: string[]; tokens: string[] }>();

function sendSignature(
  channelId: string,
  requestId: string,
  text: string,
  draftRevision: number | null,
  recipientIds: unknown,
  replyToId: unknown,
  tokens: readonly string[],
  replyExcerpt?: string,
): string {
  return JSON.stringify([
    channelId,
    requestId,
    text,
    draftRevision,
    Array.isArray(recipientIds) ? recipientIds : null,
    typeof replyToId === 'string' ? replyToId : null,
    tokens, replyExcerpt ?? null,
  ]);
}

export function registerServiceIpc(mainWindow: () => BrowserWindow | null, settings: ControlSettingsStore) {
  getMain = mainWindow;
  ipcMain.handle('skills:pendingDraft', (e, ...args: unknown[]) =>
    localCall(e, args.length === 0, draftInbox.current));
  ipcMain.handle('skills:dismissDraft', (e, ...args: unknown[]) =>
    localCall(e, args.length === 1 && isId(args[0]), () => draftInbox.dismiss(args[0] as string)));
  desktop = process.platform === 'darwin' ? undefined : createDesktopRun(settings, nativeDesktop(mainWindow));
  ipcMain.handle('control:stop', (e,...args) => senderIs(e,getMain()) && args.length === 0 && stopDesktopTask());
  // The typed literal is short-lived and visible only on the local main approval card.
  ipcMain.handle('control:pendingInput', (e,...args:unknown[]) => {
    const [id,version]=args;
    if (!senderIs(e,getMain()) || args.length!==2 ||
        typeof id!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ||
        typeof version!=='string' || !/^[0-9a-f]{64}$/.test(version)) return null;
    return desktop?.pendingInput(id,version) ?? null;
  });
  ipcMain.handle('control:send', (e,...args: unknown[]) => {
    const [channel,key,text,rev]=args;
    const valid=args.length===4 && isId(channel) && isId(key) && isText(text) && !!text.trim() && (rev===null || isCursor(rev));
    return call(e,valid,async c=>{
      if (!desktop || process.platform!=='win32' || !dispatchEnabled()) throw Error('DENIED');
      try {
        return await desktop.send(c,channel as string,key as string,text as string,rev as number|null);
      } catch(error) {
        if (error instanceof Error && /^(BUSY|DENIED|STALE|CANCELLED|UNAVAILABLE|REVISION_CONFLICT|REQUEST_ID_REUSED)$/.test(error.message)) throw error;
        throw Error('UNAVAILABLE');
      }
    });
  });

  // S214 B2/B3: desktop trace preview, discard and skill draft. The trace lives only in
  // main-process memory (desktopRun.ts), is never written to disk or logged, and draftSkill only
  // sends the steps the user reviewed and kept (normalizeTraceReviewInput drops everything else).
  ipcMain.handle('control:lastTrace', (e, ...args: unknown[]) => {
    const [channelId] = args;
    return localCall(e, args.length === 1 && isId(channelId), () => desktop?.lastTrace(channelId as string) ?? null);
  });
  ipcMain.handle('control:discardTrace', (e, ...args: unknown[]) => {
    const [channelId] = args;
    return localCall(e, args.length === 1 && isId(channelId), () => desktop?.discardTrace(channelId as string) ?? false);
  });
  ipcMain.handle('control:draftSkill', (e, ...args: unknown[]) => {
    const [channelId, rawReview] = args;
    const review = normalizeTraceReviewInput(rawReview);
    if (!review) return localCall(e, false, () => null);
    const checked = review;
    return localCall(e, args.length === 2 && isId(channelId), async () => {
      if (!dispatchEnabled()) throw Error('DISPATCH_OFF');
      const trace = desktop?.lastTrace(channelId as string) ?? null;
      if (!trace) throw Error('NO_TRACE');
      const targets = await demoSkillDraftTargets(client, channelId as string, trace.partnerId);
      const outcome = await draftSkillFromTrace(trace, checked, targets);
      if (!outcome.ok) throw Error(outcome.code);
      return outcome.draft;
    });
  });

  drafting = draftBoxLink(getMain);
  ipcMain.handle('svc:reconnect', (event) => senderIs(event, getMain())
    && (status.state === 'reconnect_failed' || status.state === 'offline') && scheduleReconnect(true));
  ipcMain.handle('svc:status', (event) => (senderIs(event, getMain()) ? status : { state: 'offline', reason: 'forbidden' }));

  ipcMain.handle('svc:health', (e) => call(e, true, (c) => c.request('/v1/health')));
  ipcMain.handle('svc:acpAgents', (e, ...args: unknown[]) => call(e, args.length === 0, async () => agentCatalog()));
  ipcMain.handle('svc:partners', (e) => call(e, true, (c) => c.request('/v1/partners')));
  ipcMain.handle('svc:setPartnerAccess', (e, ...args: unknown[]) => {
    const [change] = args;
    if (args.length !== 1 || !validAccessChange(change)) return call(e, false, async () => null);
    return call(e, true, async c => {
      if (supportsAcp(change.partnerId) && change.state === 'active' && !findAgent(change.partnerId)) {
        throw Error('NOT_CONFIGURED');
      }
      return partnerAccess.change(c, change);
    });
  });
  ipcMain.handle('svc:channels', (e) => call(e, true, (c) => c.request('/v1/channels')));

  ipcMain.handle('svc:sentMessage', (e, channel: unknown, request: unknown) =>
    call(e, isId(channel) && isId(request), async (c) => {
      const key = request as string;
      const inflight = sendReceipts.get(c)?.get(key)?.inFlight;
      if (inflight) await inflight.catch(() => undefined);
      const event = await c.request(`/v1/channels/${channel as string}/messages/by-request/${key}`);
      if (event) {
        const pending = retryUploads.get(key);
        if (pending) {
          retryUploads.delete(key);
          try { getAttachmentController()?.take(pending.tokens); } catch { /* already consumed */ }
        }
      }
      return event;
    }));

  ipcMain.handle('svc:messages', (e, channelId: unknown, before: unknown, limit: unknown) =>
    call(
      e,
      isId(channelId) && (before === null || isCursor(before)) && typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 100,
      (c) => {
        const q = new URLSearchParams({ limit: String(limit) });
        if (before !== null) q.set('before', String(before));
        return c.request(`/v1/channels/${channelId as string}/messages?${q.toString()}`);
      },
    ),
  );

  ipcMain.handle('svc:search', (e, q: unknown, before: unknown, limit: unknown) => {
    const text = typeof q === 'string' ? q.trim() : '';
    const chars = [...text].length;
    const valid =
      typeof q === 'string' &&
      chars >= 1 &&
      chars <= 100 &&
      (before === null || (typeof before === 'string' && before.length > 0 && before.length <= 160)) &&
      typeof limit === 'number' &&
      Number.isInteger(limit) &&
      limit >= 1 &&
      limit <= 50;
    return call(e, valid, (c) => {
      const p = new URLSearchParams({ q: text, limit: String(limit) });
      if (before !== null) p.set('before', before as string);
      return c.request(`/v1/search?${p.toString()}`);
    });
  });

  ipcMain.handle('svc:saveAttachmentCopy', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && isId(args[0]), async c =>
      saveAttachmentCopy(c, args[0] as string, async name => {
        const win = getMain();
        if (!win || win.isDestroyed()) return;
        const pick = await dialog.showSaveDialog(win, { defaultPath: name });
        if (pick.canceled || !senderIs(e, getMain())) return;
        return pick.filePath;
      })));

  ipcMain.handle('svc:send', (e, channelId: unknown, requestId: unknown, text: unknown, draftRevision: unknown, recipientIds: unknown, replyToId: unknown, attachmentTokens: unknown, replyExcerpt?: unknown) => {
    // S256: the service caps first-round recipients at 12 (activity::route / cron MAX_RECIPIENTS).
    // Refuse here, before anything else runs: a progress question, a mid-turn interjection or an
    // attachment upload is a side effect the later service refusal cannot take back.
    if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
    if (previewOnly()) return { ok: false, code: 'DISPATCH_OFF' };
    if (tooManyRecipients(recipientIds)) return { ok: false, code: TOO_MANY_RECIPIENTS };
    // Team channels: explicit recipients (everyone = every member ID). Absent = direct channel.
    const recipientsOk =
      recipientIds === undefined || recipientIds === null ||
      (isRecipientList(recipientIds) && recipientIds.length > 0 && recipientIds.length <= MAX_RECIPIENTS);
    // Quote replies: absent/null = plain message. Same-channel and existence are checked by the service.
    const replyOk = replyToId == null || (isId(replyToId) && (replyExcerpt == null || typeof replyExcerpt === 'string'));
    const excerpt = typeof replyToId === 'string' && typeof replyExcerpt === 'string'
      ? Array.from(replyExcerpt.replace(/\p{Cc}/gu, '').trim()).slice(0, 200).join('').trimEnd()
      : '';
    // Attachments: absent/null/[] = plain message (same request as before). Otherwise at most 5
    // unique tokens in the pending-stash token format; the stash itself is consulted in call().
    const tokens: unknown[] = attachmentTokens === undefined || attachmentTokens === null ? [] : (attachmentTokens as unknown[]);
    const tokensOk =
      Array.isArray(tokens) && tokens.length <= MAX_ATTACHMENT_TOKENS && tokens.every(isAttachmentToken) && new Set(tokens).size === tokens.length;
    return call(
      e,
      isId(channelId) && isId(requestId) && isText(text) && (draftRevision === null || isCursor(draftRevision)) &&
        recipientsOk && replyOk && tokensOk && (tokens.length > 0 || !!text.trim()),
      async (c) => {
        const body = {
          requestId: requestId as string,
          text: text as string,
          draftRevision: draftRevision as number | null,
          ...(Array.isArray(recipientIds) ? { recipientIds: recipientIds as string[] } : {}),
          ...(typeof replyToId === 'string' ? { replyToId } : {}),
          ...(excerpt ? { replyExcerpt: excerpt } : {}),
        };
        if (tokens.length === 0) return sendPlain(c, channelId as string, body);
        const key = requestId as string;
        const signature = sendSignature(
          channelId as string,
          key,
          text as string,
          draftRevision as number | null,
          recipientIds,
          replyToId,
          tokens as string[],
          excerpt || undefined,
        );
        const remembered = retryUploads.get(key);
        let controller: AttachmentIpcController | null = null;
        let ids: string[];
        if (remembered && remembered.signature === signature) {
          ids = remembered.ids;
        } else {
          const uploaded = await uploadAttachments(c, tokens as string[]);
          controller = uploaded.controller;
          ids = uploaded.ids;
          retryUploads.delete(key);
          if (ids.length > 0) {
            retryUploads.set(key, { signature, ids, tokens: tokens as string[] });
            while (retryUploads.size > RETRY_UPLOADS_MAX) {
              const oldest = retryUploads.keys().next().value;
              if (oldest === undefined) break;
              retryUploads.delete(oldest);
            }
          }
        }
        let sent;
        try {
          sent = await c.request(`/v1/channels/${channelId as string}/messages`, 'POST', { ...body, attachments: ids });
        } catch (error) {
          // A definite answer from the service (HTTP status) means these uploads are no longer
          // useful; a transport failure keeps the entry so the next retry sends the same ids.
          if (typeof (error as { status?: unknown } | null)?.status === 'number') retryUploads.delete(key);
          throw error;
        }
        retryUploads.delete(key);
        // The service accepted the message (it is idempotent per requestId + payload, so a retry
        // after a lost reply still counts as success): only now are the pending tokens really
        // removed. A refusal here (e.g. the token expired mid-flight) is ignored — the message is
        // sent.
        try {
          (controller ?? getAttachmentController())?.take(tokens as string[]);
        } catch {
          /* ignore */
        }
        return sent;
      },
      'SEND_UNKNOWN',
    );
  });

  ipcMain.handle('svc:createTeam', (e, req: unknown) => {
    if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
    const r = req as {
      requestId?: unknown;
      name?: unknown;
      memberIds?: unknown;
      firstMessage?: unknown;
      nicknames?: unknown;
      workspaceDir?: unknown;
      workspaceExtraDirs?: unknown;
      filePolicy?: unknown;
    } | null;
    const first = r?.firstMessage as { text?: unknown; recipientIds?: unknown } | null | undefined;
    const addressed = first?.recipientIds;
    const nicks = r?.nicknames as { partnerId?: unknown; nickname?: unknown }[] | null | undefined;
    const members = Array.isArray(r?.memberIds) ? (r.memberIds as unknown[]) : [];
    const nicksOk =
      nicks === null ||
      nicks === undefined ||
      (Array.isArray(nicks) &&
        nicks.length <= 64 &&
        nicks.every(
          (n, i) =>
            !!n &&
            isId(n.partnerId) &&
            members.includes(n.partnerId) &&
            isNickname(n.nickname) &&
            nicks.findIndex((x) => x?.partnerId === n.partnerId) === i,
        ));
    // S147: optional picked folder (validated here + realpath) and permission mode.
    const policy: FilePolicy = r?.filePolicy === 'auto-edit' ? 'auto-edit' : 'ask';
    const policyOk = r?.filePolicy === undefined || r?.filePolicy === 'ask' || r?.filePolicy === 'auto-edit';
    const dirOk = r?.workspaceDir === undefined || r?.workspaceDir === null || typeof r?.workspaceDir === 'string';
    const ok =
      !!r &&
      isId(r.requestId) &&
      (r.name === null || (typeof r.name === 'string' && r.name.trim().length > 0 && r.name.length <= 60)) &&
      Array.isArray(r.memberIds) &&
      r.memberIds.length > 0 &&
      r.memberIds.length <= 16 &&
      r.memberIds.every(isId) &&
      (first === null || (!!first && isText(first.text) && (first.text as string).trim().length > 0)) &&
      (addressed === undefined || (isRecipientList(addressed) && addressed.length > 0 &&
        addressed.length <= MAX_RECIPIENTS && addressed.every(id => members.includes(id)))) &&
      nicksOk &&
      policyOk &&
      dirOk;
    return call(e, ok, async (c) => {
      if (first && previewOnly()) throw Error('DISPATCH_OFF');
      const selected = checkTeamFolders(mainWorkspace(), e.sender, null, r!.requestId as string,
        r!.workspaceDir ?? null, r!.workspaceExtraDirs ?? []);
      const result = await c.request('/v1/teams', 'POST', {
        requestId: r!.requestId as string,
        name: r!.name as string | null,
        memberIds: r!.memberIds as string[],
        firstMessage: first ? {
          text: first.text as string,
          ...(isRecipientList(addressed) ? { recipientIds: addressed } : {}),
        } : null,
        nicknames: nicks && nicks.length ? nicks.map((n) => ({ partnerId: n.partnerId as string, nickname: n.nickname as string })) : null,
      });
      if (result.team.workspaceDir) return result;
      let folder: string | null = selected.dir;
      let warning: string | null = null;
      if (!folder) {
        // The create receipt predates folder setup. On retry, reuse the live
        // team instead of creating another default directory or replacing a pick.
        const live = (await c.request('/v1/channels')).items.find(ch =>
          ch.kind === 'team' && ch.teamId === result.team.teamId);
        if (!live) throw Error('NOT_FOUND');
        if (live.workspaceDir) return { ...result, team: live };
        try {
          folder = mainWorkspace().createTeamFolder(result.team.name);
        } catch {
          warning = 'WORKSPACE_FOLDER_FAILED';
        }
      }
      if (!folder && policy === 'ask') {
        return warning ? { ...result, workspaceWarning: warning } : result;
      }
      try {
        const updated = await c.request(`/v1/teams/${result.team.teamId}/workspace`, 'PUT', {
          // A retried create replays its original (pre-workspace) receipt. Give
          // the follow-up the same key too, so it cannot re-grant revoked paths.
          requestId: createHash('sha256').update('team-folder:' + r!.requestId).digest('hex'),
          dir: folder,
          ...(selected.extraDirs.length ? { extraDirs: selected.extraDirs } : {}),
          mode: policy,
        });
        return warning ? { ...updated, workspaceWarning: warning } : updated;
      } catch (err) {
        if (warning) return { ...result, workspaceWarning: warning };
        throw err;
      }
    });
  });

  // S147: change a team's workspace folder (dir string -> canonical path, null -> clear)
  // and/or its permission mode ('ask' | 'auto-edit'). Team selections come from workspace:pickTeamFolder.
  ipcMain.handle('svc:setTeamWorkspace', (e, teamId: unknown, requestId: unknown, dir: unknown, mode: unknown) => {
    if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
    if (!isId(teamId) || !isId(requestId) || (mode !== 'ask' && mode !== 'auto-edit')) {
      return { ok: false, code: 'INVALID' };
    }
    // Keep the four-argument IPC and old request digest for a single folder.
    const selection = dir && typeof dir === 'object' ? dir as { dir?: unknown; extraDirs?: unknown } : null;
    const primary = selection ? selection.dir : dir;
    if ((primary !== null && typeof primary !== 'string') || (selection && !Array.isArray(selection.extraDirs))) {
      return { ok: false, code: 'INVALID' };
    }
    return call(e, true, async (c) => {
      const channels = await c.request('/v1/channels');
      const current = channels.items.find(ch => ch.kind === 'team' && ch.teamId === teamId);
      if (!current) throw Error('NOT_FOUND');
      const extras = selection ? selection.extraDirs :
        (primary && primary === current.workspaceDir ? current.workspaceExtraDirs ?? [] : []);
      const selected = checkTeamFolders(mainWorkspace(), e.sender, teamId, requestId, primary, extras, current);
      return c.request(`/v1/teams/${teamId}/workspace`, 'PUT', {
        requestId, dir: selected.dir, ...(selection ? { extraDirs: selected.extraDirs } : {}), mode,
      });
    });
  });

  // Desktop-only changes invalidate earlier run grants for this team member.
  ipcMain.handle('svc:setMemberPermission', (e, ...args: unknown[]) => {
    const [team, request, partner, mode, duration, revision] = args;
    return call(e, args.length === 6 && isId(team) && isId(request) && isId(partner) &&
      workspaceAgent(partner) && validPermission(mode, duration) && isCursor(revision), async c => {
      const result = await c.request(`/v1/teams/${team as string}/member-permission`, 'PUT', {
        requestId: request as string, partnerId: partner as string, mode: mode as PermissionChoice,
        duration: duration as Duration, expectedRevision: revision as number,
      });
      cliApprovals?.permissionChanged(partner as string, [result.team.id, ...result.directs.map(d => d.id)]);
      return result;
    });
  });
  // S159: per-team responder model setting ('auto' | 'off' | provider id).
  ipcMain.handle('svc:setTeamResponder', (e, teamId: unknown, requestId: unknown, responder: unknown) => {
    const ok =
      isId(teamId) &&
      isId(requestId) &&
      (responder === 'auto' || responder === 'off' || responder === 'deepseek' || responder === 'claude' || responder === 'codex' || responder === 'gemini');
    return call(e, ok, (c) =>
      c.request(`/v1/teams/${teamId as string}/responder`, 'PUT', {
        requestId: requestId as string,
        responder: responder as TeamResponder,
      }),
    );
  });

  // S159: which provider the responder model would pick right now (for the "auto (currently X)" hint).
  // Pure: never calls a model, never touches the network. Explicit choice unavailable -> auto chain.
  ipcMain.handle('svc:responderStatus', (e, responder: unknown) => {
    const wanted: TeamResponder =
      responder === 'off' || responder === 'deepseek' || responder === 'claude' || responder === 'codex' || responder === 'gemini' ? responder : 'auto';
    return call(e, true, async () => {
      if (wanted === 'auto' && localReady()) return 'local';
      const selection = await responderSelection();
      const plan = pickResponder({
        responder: wanted,
        views: selection.views,
        quota: selection.quota,
        codexCatalog: selection.codexCatalog,
        geminiModel: geminiModel(),
        now: Date.now(),
      });
      return pickResponderCurrent(plan);
    });
  });

  ipcMain.handle('svc:patchTeam', (e, teamId: unknown, req: unknown) => {
    const r = req as { requestId?: unknown; name?: unknown; memberIds?: unknown; archived?: unknown } | null;
    const ok =
      isId(teamId) &&
      !!r &&
      isId(r.requestId) &&
      (r.name === undefined || (typeof r.name === 'string' && r.name.trim().length > 0 && r.name.length <= 60)) &&
      (r.memberIds === undefined ||
        (Array.isArray(r.memberIds) && r.memberIds.length > 0 && r.memberIds.length <= 16 && r.memberIds.every(isId))) &&
      (r.archived === undefined || typeof r.archived === 'boolean') &&
      (r.name !== undefined || r.memberIds !== undefined || r.archived !== undefined);
    return call(e, ok, (c) => {
      const update = () => c.request(`/v1/teams/${teamId as string}`, 'PATCH', {
        requestId: r!.requestId as string,
        ...(r!.name !== undefined ? { name: (r!.name as string).trim() } : {}),
        ...(r!.memberIds !== undefined ? { memberIds: r!.memberIds as string[] } : {}),
        ...(r!.archived !== undefined ? { archived: r!.archived as boolean } : {}),
      });
      return r!.archived === true ? withTeamPause(teamId as string, update) : update();
    });
  });

  // S325: delete a team for good (chat, tasks, cards, memory book); files and partners stay.
  ipcMain.handle('svc:deleteTeam', (e, teamId: unknown, requestId: unknown, expectedRevision: unknown) =>
    call(e, isId(teamId) && isId(requestId) && isRevision(expectedRevision), (c) =>
      withTeamPause(teamId as string, async () => {
        const removed = await c.request(`/v1/teams/${teamId as string}`, 'DELETE', {
          requestId: requestId as string,
          expectedRevision: expectedRevision as number,
        });
        // A retried DELETE returns the removed lifetime, never the new room.
        if (removed.channelId) phone?.forgetRoom(roomRef(removed.channelId, removed.incarnation));
        return removed;
      }),
    ),
  );

  // S325: archived teams (their team channel rows), for the restore list.
  ipcMain.handle('svc:archivedTeams', (e) => call(e, true, (c) => c.request('/v1/channels?archived=true')));

  // Custom API partners (protocol/README.md「自订 API 伙伴」). Keys never pass through here.
  ipcMain.handle('svc:createPartner', (e, req: unknown) => {
    const r = req as Record<string, unknown> | null;
    const ok =
      !!r &&
      isId(r['requestId']) &&
      isPartnerName(r['name']) &&
      isBrand(r['brand']) &&
      isUrl(r['baseUrl']) &&
      isList(r['models'], 1, 256, 256) &&
      typeof r['defaultModel'] === 'string' &&
      (r['models'] as string[]).includes(r['defaultModel']) &&
      isList(r['efforts'], 0, 32, 32) &&
      (r['defaultEffort'] === undefined ||
        r['defaultEffort'] === null ||
        (typeof r['defaultEffort'] === 'string' && (r['efforts'] as string[]).includes(r['defaultEffort'])));
    return call(e, ok, (c) =>
      c.request('/v1/partners', 'POST', {
        requestId: r!['requestId'] as string,
        name: (r!['name'] as string).trim(),
        brand: r!['brand'] as ApiBrand,
        baseUrl: r!['baseUrl'] as string,
        models: r!['models'] as string[],
        defaultModel: r!['defaultModel'] as string,
        efforts: r!['efforts'] as string[],
        ...(r!['defaultEffort'] !== undefined ? { defaultEffort: r!['defaultEffort'] as string | null } : {}),
      }),
    );
  });

  ipcMain.handle('svc:patchPartner', (e, partnerId: unknown, req: unknown) => {
    const r = req as Record<string, unknown> | null;
    const opt = (k: string, valid: (v: unknown) => boolean) => r![k] === undefined || r![k] === null || valid(r![k]);
    const ok =
      isCustomId(partnerId) &&
      !!r &&
      isId(r['requestId']) &&
      isRevision(r['expectedRevision']) &&
      opt('name', isPartnerName) &&
      opt('brand', isBrand) &&
      opt('baseUrl', isUrl) &&
      opt('models', (v) => isList(v, 1, 256, 256)) &&
      opt('defaultModel', (v) => typeof v === 'string' && v.length > 0 && v.length <= 256) &&
      opt('efforts', (v) => isList(v, 0, 32, 32)) &&
      opt('defaultEffort', isEffortOrNull);
    const body: PatchPartner = { requestId: r?.['requestId'] as string, expectedRevision: r?.['expectedRevision'] as number };
    let changes = 0;
    if (ok) {
      for (const k of ['name', 'brand', 'baseUrl', 'models', 'defaultModel', 'efforts', 'defaultEffort'] as const) {
        const v = r![k];
        if (v === undefined || v === null) continue;
        (body as unknown as Record<string, unknown>)[k] = k === 'name' ? (v as string).trim() : v;
        changes++;
      }
    }
    // When both a list and its default come in, the default must be on the list (the service checks
    // the stored list otherwise).
    const fits =
      (!body.models || !body.defaultModel || body.models.includes(body.defaultModel)) &&
      (!body.efforts || !body.defaultEffort || body.efforts.includes(body.defaultEffort));
    // A new address drops the old key: let main re-check its bindings once the service agrees.
    return call(e, ok && changes > 0 && fits, async (c) => {
      const saved = await c.request(`/v1/partners/${partnerId as string}`, 'PATCH', body);
      await refreshPartnerKeys();
      return saved;
    });
  });

  ipcMain.handle('svc:deletePartner', (e, partnerId: unknown, requestId: unknown, expectedRevision: unknown) =>
    call(e, isCustomId(partnerId) && isId(requestId) && isRevision(expectedRevision), async (c) => {
      const deleted = await c.request(`/v1/partners/${partnerId as string}`, 'DELETE', {
        requestId: requestId as string,
        expectedRevision: expectedRevision as number,
      });
      // The deleted partner's key is cleared by main (no setPartnerKey needed).
      await refreshPartnerKeys();
      return deleted;
    }),
  );

  // 清空记忆: the partner forgets earlier context in this team only; chat, tasks and files stay.
  ipcMain.handle('svc:forgetPartner', (e, teamId: unknown, partnerId: unknown, requestId: unknown) =>
    call(e, isId(teamId) && isId(partnerId) && isId(requestId), (c) =>
      c.request(`/v1/teams/${teamId as string}/members/${partnerId as string}/forget`, 'POST', { requestId: requestId as string }),
    ),
  );
  // S83: per-team partner nickname; null or a blank string clears it.
  ipcMain.handle('svc:setTeamNickname', (e, teamId: unknown, partnerId: unknown, requestId: unknown, nickname: unknown) =>
    call(e, isId(teamId) && isId(partnerId) && isId(requestId) && isNicknameInput(nickname), (c) =>
      c.request(`/v1/teams/${teamId as string}/members/${partnerId as string}/nickname`, 'PUT', {
        requestId: requestId as string,
        nickname: nickname as string | null,
      }),
    ),
  );

  // S104: cron jobs (service/src/cron.rs). Validation mirrors the service: name <= 80 chars,
  // expr <= 128 chars, text <= 64 KiB, onMissed skip|run_once, recipients 0-12 unique ids (S256).
  // v1 has no cron events: the renderer reads the list on open and reloads after every change.
  const isCronName = (v: unknown): v is string =>
    typeof v === 'string' && v.trim().length > 0 && Array.from(v.trim()).length <= 80 && !CONTROL.test(v);
  const isCronExpr = (v: unknown): v is string =>
    typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 128 && !CONTROL.test(v);
  const isCronText = (v: unknown): v is string =>
    typeof v === 'string' && v.trim().length > 0 && Buffer.byteLength(v, 'utf8') <= MAX_TEXT_BYTES && !v.includes('\u0000');
  const isOnMissed = (v: unknown) => v === 'skip' || v === 'run_once';
  // S113: [] on a team channel = every active member when the job fires (S110); the service rejects it on direct channels.
  const isRecipientIds = (v: unknown): v is string[] => isRecipientList(v) && v.length <= MAX_RECIPIENTS;

  // S279: only list and configuration are exposed to the main renderer.
  ipcMain.handle('svc:briefs', (e, ...args: unknown[]) =>
    call(e, args.length === 0, c => c.request('/v1/cron/briefs')));
  ipcMain.handle('svc:saveBrief', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && validBrief(args[0]), c =>
      c.request('/v1/cron/briefs', 'POST', args[0] as BriefChange)));
  ipcMain.handle('svc:cronJobs', (e, ...args: unknown[]) => call(e, args.length === 0, (c) => c.request('/v1/cron/jobs')));
  ipcMain.handle('svc:createCronJob', (e, req: unknown) => {
    // S256: cap first-round recipients at 12 (service/src/cron.rs MAX_RECIPIENTS) with a fixed code.
    if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
    if (tooManyRecipients((req as { recipientIds?: unknown } | null)?.recipientIds)) {
      return { ok: false, code: TOO_MANY_RECIPIENTS };
    }
    const r = req as Record<string, unknown> | null;
    const ok =
      !!r &&
      isId(r['requestId']) &&
      isCronName(r['name']) &&
      isCronExpr(r['expr']) &&
      isId(r['channelId']) &&
      (r['recipientIds'] === undefined || r['recipientIds'] === null || isRecipientIds(r['recipientIds'])) &&
      isCronText(r['text']) &&
      (r['enabled'] === undefined || typeof r['enabled'] === 'boolean') &&
      (r['onMissed'] === undefined || isOnMissed(r['onMissed']));
    return call(e, ok, (c) =>
      c.request('/v1/cron/jobs', 'POST', {
        requestId: r!['requestId'] as string,
        name: (r!['name'] as string).trim(),
        expr: (r!['expr'] as string).trim(),
        channelId: r!['channelId'] as string,
        ...(r!['recipientIds'] !== undefined && r!['recipientIds'] !== null
          ? { recipientIds: r!['recipientIds'] as string[] }
          : {}),
        text: r!['text'] as string,
        ...(r!['enabled'] !== undefined ? { enabled: r!['enabled'] as boolean } : {}),
        ...(r!['onMissed'] !== undefined ? { onMissed: r!['onMissed'] as string } : {}),
      }),
    );
  });
  ipcMain.handle('svc:updateCronJob', (e, id: unknown, req: unknown) => {
    // S256: same fixed code when an update would leave more than 12 first-round recipients.
    if (!senderIs(e, getMain())) return { ok: false, code: 'FORBIDDEN' };
    if (tooManyRecipients((req as { recipientIds?: unknown } | null)?.recipientIds)) {
      return { ok: false, code: TOO_MANY_RECIPIENTS };
    }
    const r = req as Record<string, unknown> | null;
    const opt = (k: string, valid: (v: unknown) => boolean) => r![k] === undefined || r![k] === null || valid(r![k]);
    const ok =
      isId(id) &&
      !!r &&
      isId(r['requestId']) &&
      isCursor(r['expectedUpdatedAt']) &&
      opt('name', isCronName) &&
      opt('expr', isCronExpr) &&
      opt('channelId', isId) &&
      opt('recipientIds', isRecipientIds) &&
      opt('text', isCronText) &&
      opt('enabled', (v) => typeof v === 'boolean') &&
      opt('onMissed', isOnMissed);
    const body: Record<string, unknown> = {
      requestId: r?.['requestId'] as string,
      expectedUpdatedAt: r?.['expectedUpdatedAt'] as number,
    };
    let changes = 0;
    if (ok) {
      for (const k of ['name', 'expr', 'channelId', 'recipientIds', 'text', 'enabled', 'onMissed'] as const) {
        const v = r![k];
        if (v === undefined || v === null) continue;
        body[k] = k === 'name' || k === 'expr' ? (v as string).trim() : v;
        changes++;
      }
    }
    return call(e, ok && changes > 0, (c) =>
      c.request(`/v1/cron/jobs/${id as string}`, 'PATCH', body as unknown as PatchCronJob),
    );
  });
  ipcMain.handle('svc:deleteCronJob', (e, id: unknown, requestId: unknown) =>
    call(e, isId(id) && isId(requestId), (c) =>
      c.request(`/v1/cron/jobs/${id as string}`, 'DELETE', { requestId: requestId as string }),
    ),
  );
  ipcMain.handle('svc:runCronJob', (e, id: unknown, requestId: unknown) =>
    call(e, isId(id) && isId(requestId), (c) => {
      if (previewOnly()) throw Error('DISPATCH_OFF');
      return c.request(`/v1/cron/jobs/${id as string}/run`, 'POST', { requestId: requestId as string });
    }),
  );

  // S112: team memory book (service/src/memory.rs): list, add, edit, delete. Team channels only.
  // Text rule mirrors memory::clean (1-200 chars after collapsing plain whitespace; other controls rejected).
  const isMemoryText = (v: unknown): v is string => {
    if (typeof v !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return false;
    const collapsed = v.replace(/[ \n\r\t]+/g, ' ').trim();
    return collapsed.length > 0 && Array.from(collapsed).length <= 200;
  };
  ipcMain.handle('svc:teamMemories', (e, teamId: unknown) =>
    call(e, isId(teamId), (c) => c.request(`/v1/teams/${teamId as string}/memories`)),
  );
  // S118: stop a whole team (team channel plus the team's direct channels) via POST /v1/teams/{team}/stop.
  ipcMain.handle('svc:stopTeam', (e, teamId: unknown) =>
    call(e, isId(teamId), (c) => c.request(`/v1/teams/${teamId as string}/stop`, 'POST')),
  );
  ipcMain.handle('svc:addTeamMemory', (e, teamId: unknown, req: unknown) => {
    const r = req as Record<string, unknown> | null;
    const ok =
      isId(teamId) &&
      !!r &&
      isId(r['requestId']) &&
      isMemoryText(r['text']) &&
      (r['sourceMessageId'] === undefined || r['sourceMessageId'] === null || isId(r['sourceMessageId']));
    return call(e, ok, (c) =>
      c.request(`/v1/teams/${teamId as string}/memories`, 'POST', {
        requestId: r!['requestId'] as string,
        text: r!['text'] as string,
        ...(typeof r!['sourceMessageId'] === 'string' ? { sourceMessageId: r!['sourceMessageId'] as string } : {}),
      }),
    );
  });
  ipcMain.handle('svc:patchTeamMemory', (e, teamId: unknown, id: unknown, req: unknown) => {
    const r = req as Record<string, unknown> | null;
    const ok =
      isId(teamId) &&
      isId(id) &&
      !!r &&
      isId(r['requestId']) &&
      isMemoryText(r['text']) &&
      isRevision(r['expectedRevision']);
    return call(e, ok, (c) =>
      c.request(`/v1/teams/${teamId as string}/memories/${id as string}`, 'PATCH', {
        requestId: r!['requestId'] as string,
        text: r!['text'] as string,
        expectedRevision: r!['expectedRevision'] as number,
      }),
    );
  });
  ipcMain.handle('svc:deleteTeamMemory', (e, teamId: unknown, id: unknown, requestId: unknown, expectedRevision: unknown) =>
    call(e, isId(teamId) && isId(id) && isId(requestId) && isRevision(expectedRevision), (c) =>
      c.request(`/v1/teams/${teamId as string}/memories/${id as string}`, 'DELETE', {
        requestId: requestId as string,
        expectedRevision: expectedRevision as number,
      }),
    ),
  );

  // ── Batch 6: device pairing (protocol/device-pairing.md), the computer side only ──
  // The device-side calls (/v1/device/*) stay for the trusted transport; the renderer never gets them.
  const isFingerprint = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  ipcMain.handle('svc:phoneIdentity', (e, ...args: unknown[]) =>
    call(e, args.length === 0, () => phoneIdentityStatus(app.getPath('userData'), safeStorage)));
  ipcMain.handle('svc:rebuildPhoneIdentity', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && typeof args[0] === 'string' && /^[a-f0-9]{32}$/.test(args[0]),
      c => refreshIdentity(c, args[0] as string)));
  ipcMain.handle('svc:phoneLink', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && (isPhoneAccess(args[0]) || ['start','stop','read'].some(op => op === args[0])), c => phoneLink(c,args[0])));
  ipcMain.handle('svc:devices', (e, ...args: unknown[]) => call(e, args.length === 0, (c) => c.request('/v1/devices')));
  ipcMain.handle('svc:createPairing', (e, ...args: unknown[]) => call(e, args.length === 0, (c) => {
    if (!phone || phoneStopping) throw Error('OFFLINE');
    return c.request('/v1/pairings', 'POST', {});
  }));
  ipcMain.handle('svc:decidePairing', (e, ...args: unknown[]) => {
    const [inviteId, allow, fingerprint, allowWrite] = args;
    const valid = (args.length === 3 || (args.length === 4 && allow === true && typeof allowWrite === 'boolean'))
      && isId(inviteId) && ((allow === true && isFingerprint(fingerprint)) || (allow === false && fingerprint === null));
    return call(e, valid, async (c) => {
      const listener = phone;
      const reply = await c.request(`/v1/pairings/${inviteId as string}/decision`, 'POST',
        allow === true ? { allow: true, fingerprint: fingerprint as string } : { allow: false, fingerprint: null });
      await listener?.decided(inviteId as string, reply.device, allow === true && allowWrite === true);
      return reply;
    });
  });
  ipcMain.handle('svc:revokeDevice', (e, ...args: unknown[]) => {
    const [id, expectedGeneration] = args;
    const valid = args.length === 2 && isId(id) && isCursor(expectedGeneration) && expectedGeneration >= 1;
    return call(e, valid, async (c) => {
      const result = await c.request(`/v1/devices/${id as string}/revoke`, 'POST', { expectedGeneration: expectedGeneration as number });
      await phone?.revoked(id as string);
      return result;
    });
  });

  // 第 6 批 · 远程会话, computer side (protocol/remote-session.md): read, decide, take back, stop.
  // Every answer is the whole RemoteState; the phone-side endpoints are never offered here.
  ipcMain.handle('svc:remote', (e, ...args: unknown[]) => call(e, args.length === 0, (c) => c.request('/v1/remote')));
  ipcMain.handle('svc:decideRemote', (e, ...args: unknown[]) => {
    const [requestId, allow] = args;
    const valid = args.length === 2 && isId(requestId) && typeof allow === 'boolean';
    return call(e, valid, (c) => c.request(`/v1/remote/requests/${requestId as string}/decision`, 'POST', { allow: allow as boolean }));
  });
  ipcMain.handle('svc:takeBackRemote', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && isId(args[0]), (c) => c.request(`/v1/remote/sessions/${args[0] as string}/take-back`, 'POST', {})),
  );
  ipcMain.handle('svc:stopRemote', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && isId(args[0]), (c) => c.request(`/v1/remote/sessions/${args[0] as string}/stop`, 'POST', {})),
  );

  ipcMain.handle('svc:activity', (e, channelId: unknown) =>
    call(e, isId(channelId), (c) => c.request(`/v1/channels/${channelId as string}/activity`)),
  );
  ipcMain.handle('svc:activities', (e, channelId: unknown) =>
    call(e, isId(channelId), async (c) => (await c.request(`/v1/channels/${channelId as string}/activities`)).map(teamWork.attach)),
  );
  ipcMain.handle('svc:runSteps', (e, channelId: unknown, replyIds: unknown) =>
    call(e, isId(channelId) && isList(replyIds, 1, 100, 64), (c) =>
      c.request(
        `/v1/channels/${channelId as string}/steps?replyIds=${(replyIds as string[]).map((id) => encodeURIComponent(id)).join(',')}`,
      ),
    ),
  );

  // S230 (D4b): dispatch chains running in a channel (S228 route — a 404 just hides the bar) and
  // stopping one (S223: POST /v1/channels/{c}/chains/{id}/stop → {chainId, interrupted, voided}).
  ipcMain.handle('svc:channelChains', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && isId(args[0]), (c) => c.request(`/v1/channels/${args[0] as string}/chains/active`)),
  );
  ipcMain.handle('svc:stopChain', (e, ...args: unknown[]) =>
    call(e, args.length === 2 && isId(args[0]) && isId(args[1]), (c) =>
      c.request(`/v1/channels/${args[0] as string}/chains/${args[1] as string}/stop`, 'POST', {}),
    ),
  );

  // ── Batch 3: collaboration panel, answers, approvals, interrupt, usage ──
  const isRef = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(v);
  const ref = (v: unknown) => encodeURIComponent(v as string);
  ipcMain.handle('svc:collaboration', (e, channelId: unknown, afterTask: unknown, beforeSummary: unknown) =>
    call(
      e,
      isId(channelId) &&
        (afterTask === null || isRef(afterTask)) &&
        (beforeSummary === undefined || beforeSummary === null || isRef(beforeSummary)),
      (c) => {
        const id = channelId as string;
        const hasAfter = afterTask !== null;
        const hasBefore = beforeSummary !== undefined && beforeSummary !== null;
        if (hasAfter && hasBefore)
          return c.request(`/v1/channels/${id}/collaboration?afterTask=${ref(afterTask)}&beforeSummary=${ref(beforeSummary)}`);
        if (hasAfter) return c.request(`/v1/channels/${id}/collaboration?afterTask=${ref(afterTask)}`);
        if (hasBefore) return c.request(`/v1/channels/${id}/collaboration?beforeSummary=${ref(beforeSummary)}`);
        return c.request(`/v1/channels/${id}/collaboration`);
      },
    ),
  );
  ipcMain.handle('svc:answer', (e, questionId: unknown, requestId: unknown, reply: unknown, choice: unknown) =>
    call(
      e,
      isRef(questionId) &&
        isId(requestId) &&
        (reply === null || (isText(reply) && (reply as string).trim().length > 0)) &&
        // S245: only a task_change proposal takes a choice; anything else is rejected before the service.
        (choice === undefined || choice === 'approve' || choice === 'reject'),
      (c) =>
        c.request(`/v1/questions/${ref(questionId)}/answer`, 'POST', {
          requestId: requestId as string,
          reply: reply as string | null,
          ...(choice === undefined ? {} : { choice: choice as 'approve' | 'reject' }),
        }),
    ),
  );
  ipcMain.handle('svc:reviewSubmission', (e, submissionId: unknown, requestId: unknown, decision: unknown, reply: unknown) =>
    call(
      e,
      isRef(submissionId) &&
        isId(requestId) &&
        (decision === 'accept' || decision === 'return') &&
        (decision === 'accept'
          ? reply === null || reply === undefined
          : isText(reply) && (reply as string).trim().length > 0),
      (c) =>
        c.request(`/v1/submissions/${ref(submissionId)}/review`, 'POST', {
          requestId: requestId as string,
          decision: decision as string,
          reply: decision === 'accept' ? null : (reply as string),
        }),
    ),
  );
  // Only this local desktop route may turn an exact pending command into a run grant.
  // The existing per-action decision and signed phone routes cannot request this.
  ipcMain.handle('svc:allowRunCommands', (e, ...args: unknown[]) => {
    const [id, requestId, version] = args;
    return call(e, args.length === 3 && isId(id) && isId(requestId) && typeof version === 'string' &&
      /^[a-f0-9]{64}$/.test(version), async c => {
      const finish = cliApprovals?.grantAfterDecision(id as string, version as string);
      if (!finish) throw Error('REVISION_CONFLICT');
      const result = await c.request(`/v1/approvals/${ref(id)}/decision`, 'POST', {
        requestId: requestId as string, allowed: true, resourceVersion: version as string,
      });
      finish();
      return result;
    });
  });
  ipcMain.handle('svc:commandState', (e, ...args: unknown[]) =>
    call(e, args.length === 0, async () => getCliApprovals().commandState()));
  ipcMain.handle('svc:revokeCommands', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && isId(args[0]), async () => {
      cliApprovals?.revoke(args[0] as string);
      return true;
    }));
  ipcMain.handle('svc:commandRecords', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && isId(args[0]), c => c.request(`/v1/channels/${ref(args[0])}/command-records`)));
  ipcMain.handle('svc:decide', (e, approvalId: unknown, requestId: unknown, allowed: unknown, resourceVersion: unknown) =>
    call(e, isRef(approvalId) && isId(requestId) && typeof allowed === 'boolean' && typeof resourceVersion === 'string' && resourceVersion.length <= 256, (c) =>
      c.request(`/v1/approvals/${ref(approvalId)}/decision`, 'POST', {
        requestId: requestId as string,
        allowed: allowed as boolean,
        resourceVersion: resourceVersion as string,
      }).then(result=>{
        desktop?.decided(approvalId as string,resourceVersion as string,allowed as boolean);
        // S147: wake a waiting workspace CLI approval (no-op for desktop control cards).
        getCliApprovals().decided(approvalId as string, allowed as boolean);
        return result;
      }),
    ),
  );
  // Board actions (S79): title/description/dependency/owner validation mirrors the service.
  const isStamp = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const isTaskTitle = (v: unknown): v is string =>
    isText(v) && v.trim().length > 0 && v.trim().length <= 200 && !CONTROL.test(v);
  const isTaskDescription = (v: unknown): boolean =>
    v === null || v === undefined || (isText(v) && v.trim().length <= 4000 && !v.includes('\0'));
  const isDeps = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 50 && v.every((id) => isRef(id));
  const TASK_STATUSES = ['pending', 'in_progress', 'completed'] as const;
  const isTaskStatus = (v: unknown): v is string =>
    typeof v === 'string' && (TASK_STATUSES as readonly string[]).includes(v);
  const isOwner = (v: unknown): boolean => v === null || v === undefined || isRef(v);
  ipcMain.handle('svc:createTask', (e, channelId: unknown, requestId: unknown, title: unknown, description: unknown, blockedBy: unknown, ownerId: unknown) =>
    call(
      e,
      isId(channelId) && isId(requestId) && isTaskTitle(title) && isTaskDescription(description) &&
        (blockedBy === null || blockedBy === undefined || isDeps(blockedBy)) && isOwner(ownerId),
      (c) =>
        c.request(`/v1/channels/${channelId as string}/tasks`, 'POST', {
          requestId: requestId as string,
          title: title as string,
          description: description === null || description === undefined ? null : (description as string),
          blockedBy: blockedBy === null || blockedBy === undefined ? [] : (blockedBy as string[]),
          ownerId: ownerId === null || ownerId === undefined ? null : (ownerId as string),
        }),
    ),
  );
  ipcMain.handle('svc:setTaskStatus', (e, taskId: unknown, requestId: unknown, status: unknown, expectedUpdatedAt: unknown) =>
    call(
      e,
      isRef(taskId) && isId(requestId) && isTaskStatus(status) && isStamp(expectedUpdatedAt),
      (c) =>
        c.request(`/v1/tasks/${ref(taskId)}/status`, 'POST', {
          requestId: requestId as string,
          status: status as string,
          expectedUpdatedAt: expectedUpdatedAt as number,
        }),
    ),
  );
  ipcMain.handle('svc:setTaskBlockedBy', (e, taskId: unknown, requestId: unknown, blockedBy: unknown, expectedUpdatedAt: unknown) =>
    call(
      e,
      isRef(taskId) && isId(requestId) && isDeps(blockedBy) && isStamp(expectedUpdatedAt),
      (c) =>
        c.request(`/v1/tasks/${ref(taskId)}/blocked-by`, 'POST', {
          requestId: requestId as string,
          blockedBy: blockedBy as string[],
          expectedUpdatedAt: expectedUpdatedAt as number,
        }),
    ),
  );
  ipcMain.handle('svc:assignTask', (e, taskId: unknown, requestId: unknown, partnerId: unknown, expectedUpdatedAt: unknown) =>
    call(
      e,
      isRef(taskId) && isId(requestId) && (partnerId === null || isRef(partnerId)) && isStamp(expectedUpdatedAt),
      (c) =>
        c.request(`/v1/tasks/${ref(taskId)}/assign`, 'POST', {
          requestId: requestId as string,
          partnerId: partnerId as string | null,
          expectedUpdatedAt: expectedUpdatedAt as number,
        }),
    ),
  );

  ipcMain.handle('svc:deleteTask', (e, taskId: unknown, requestId: unknown, expectedUpdatedAt: unknown) =>
    call(e, isRef(taskId) && isId(requestId) && isStamp(expectedUpdatedAt), (c) =>
      c.request(`/v1/tasks/${ref(taskId)}/delete`, 'POST', {
        requestId: requestId as string,
        expectedUpdatedAt: expectedUpdatedAt as number,
      }),
    ),
  );
  ipcMain.handle('svc:reorderTask', (e, taskId: unknown, requestId: unknown, beforeId: unknown, expectedUpdatedAt: unknown) =>
    call(e, isRef(taskId) && isId(requestId) && (beforeId === null || isRef(beforeId)) && isStamp(expectedUpdatedAt), (c) =>
      c.request(`/v1/tasks/${ref(taskId)}/reorder`, 'POST', {
        requestId: requestId as string,
        beforeId: beforeId as string | null,
        expectedUpdatedAt: expectedUpdatedAt as number,
      }),
    ),
  );

  // S410: only a goal task paused by a restart can be resumed; the service checks the version and members again.
  ipcMain.handle('svc:resumeTask', (e, taskId: unknown, requestId: unknown, expectedUpdatedAt: unknown) =>
    call(e, isRef(taskId) && isId(requestId) && isStamp(expectedUpdatedAt), (c) =>
      c.request(`/v1/tasks/${ref(taskId)}/resume`, 'POST', {
        requestId: requestId as string,
        expectedUpdatedAt: expectedUpdatedAt as number,
      }),
    ),
  );

  // S237 (G3a): goal board for a team channel (GET / POST /v1/channels/{c}/goal → GoalView) and the
  // per-task "needs review" switch (POST /v1/tasks/{id}/needs-review → Event). A failed goal read just
  // hides the panel on the renderer side — no error surface.
  // protocol/local.d.mts has no overloads for the goal board routes yet, so call them untyped here.
  const goalRequest = (c: LocalClient) =>
    c.request as unknown as (path: string, method?: string, body?: unknown) => Promise<unknown>;
  const isGoalTitlePatch = (v: unknown): boolean =>
    typeof v === 'string' && isText(v) && v.trim().length <= 200 && !CONTROL.test(v);
  const isGoalPatch = (v: unknown): v is Record<string, unknown> => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    const keys = Object.keys(r);
    if (keys.some((k) => k !== 'goalTitle' && k !== 'autopilot')) return false;
    const hasTitle = r.goalTitle !== undefined && r.goalTitle !== null;
    const hasAuto = r.autopilot !== undefined && r.autopilot !== null;
    if (!hasTitle && !hasAuto) return false;
    if (hasTitle && !isGoalTitlePatch(r.goalTitle)) return false;
    if (hasAuto && typeof r.autopilot !== 'boolean') return false;
    return true;
  };
  const isSetNeedsReview = (v: unknown): v is { requestId: string; needsReview: boolean; expectedUpdatedAt: number } => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    const keys = Object.keys(r);
    return (
      keys.length === 3 &&
      keys.every((k) => k === 'requestId' || k === 'needsReview' || k === 'expectedUpdatedAt') &&
      isId(r.requestId) &&
      typeof r.needsReview === 'boolean' &&
      isStamp(r.expectedUpdatedAt)
    );
  };
  ipcMain.handle('svc:channelGoal', (e, ...args: unknown[]) =>
    call(e, args.length === 1 && isId(args[0]), (c) => goalRequest(c)(`/v1/channels/${args[0] as string}/goal`)),
  );
  ipcMain.handle('svc:patchChannelGoal', (e, ...args: unknown[]) =>
    call(e, args.length === 2 && isId(args[0]) && isGoalPatch(args[1]), (c) => {
      const patch = args[1] as Record<string, unknown>;
      const body: Record<string, unknown> = {};
      if (typeof patch.goalTitle === 'string') body.goalTitle = patch.goalTitle;
      if (patch.autopilot === true && previewOnly()) throw Error('DISPATCH_OFF');
      if (typeof patch.autopilot === 'boolean') body.autopilot = patch.autopilot;
      return goalRequest(c)(`/v1/channels/${args[0] as string}/goal`, 'POST', body);
    }),
  );
  ipcMain.handle('svc:setTaskNeedsReview', (e, ...args: unknown[]) =>
    call(
      e,
      args.length === 2 && isRef(args[0]) && isSetNeedsReview(args[1]),
      (c) =>
        goalRequest(c)(`/v1/tasks/${ref(args[0] as string)}/needs-review`, 'POST', {
          requestId: (args[1] as { requestId: string }).requestId,
          needsReview: (args[1] as { needsReview: boolean }).needsReview,
          expectedUpdatedAt: (args[1] as { expectedUpdatedAt: number }).expectedUpdatedAt,
        }),
    ),
  );
  ipcMain.handle('svc:interrupt', (e, runId: unknown) =>
    call(e, isRef(runId), async (c) => {
      const result = await c.request(`/v1/runs/${ref(runId)}/interrupt`, 'POST');
      // 1b: stop waiting on this run's approval card right away (the runner would otherwise
      // keep the card open until the service answers or the timeout fires).
      getCliApprovals().cancelRun(runId as string);
      return result;
    }),
  );
  ipcMain.handle('svc:prioritizeRun', (e, runId: unknown) => call(e, isRef(runId), (c) => c.request(`/v1/runs/${ref(runId)}/prioritize`, 'POST')));
  // Summaries (S93): ask one team member — or the team's responder model (S159, partnerId 'responder') —
  // to summarize, or mark a summary (and older unread ones) read.
  ipcMain.handle('svc:requestSummary', (e, channelId: unknown, requestId: unknown, partnerId: unknown, redo: unknown) =>
    call(
      e,
      isId(channelId) && isId(requestId) && isRef(partnerId) && (redo === undefined || redo === null || typeof redo === 'boolean'),
      async (c) => {
        const cid = channelId as string;
        const rid = requestId as string;
        if (previewOnly()) throw Error('DISPATCH_OFF');
        const wantRedo = redo === true;
        if (partnerId !== 'responder') {
          return c.request(`/v1/channels/${cid}/summaries`, 'POST', {
            requestId: rid,
            partnerId: partnerId as string,
            ...(wantRedo ? { redo: true } : {}),
          });
        }
        // S159: the responder model writes the summary. The service stores the summary_request
        // message + a pending responder_summary row and hands back the prompt for the model.
        const list = await c.request('/v1/channels');
        const channel = list.items.find((ch) => ch.id === cid && ch.kind === 'team');
        if (!channel) throw new Error('INVALID');
        return withResponder(channel.teamId, async () => {
          const started = await c.request(`/v1/channels/${cid}/summaries/responder`, 'POST', {
            requestId: rid,
            ...(wantRedo ? { redo: true } : {}),
          });
          return responderSummaryRound(c, cid, channel.responder ?? 'auto', started);
        });
      },
    ),
  );
  ipcMain.handle('svc:markSummaryRead', (e, channelId: unknown, roundId: unknown, requestId: unknown) =>
    call(e, isId(channelId) && isRef(roundId) && isId(requestId), (c) =>
      c.request(`/v1/channels/${channelId as string}/summaries/${ref(roundId)}/read`, 'POST', {
        requestId: requestId as string,
      }),
    ),
  );
  ipcMain.handle('svc:usage', (e) => call(e, true, (c) => c.request('/v1/usage/daily')));
  ipcMain.handle('svc:draft', (e, channelId: unknown) => call(e, isId(channelId), (c) => c.request(`/v1/channels/${channelId as string}/draft`)));

  ipcMain.handle('svc:saveDraft', (e, channelId: unknown, requestId: unknown, text: unknown, expectedRevision: unknown) =>
    call(e, isId(channelId) && isId(requestId) && isText(text) && isCursor(expectedRevision), (c) =>
      c.request(`/v1/channels/${channelId as string}/draft`, 'PUT', {
        requestId: requestId as string,
        text: text as string,
        expectedRevision: expectedRevision as number,
      }),
    ),
  );

  ipcMain.handle('svc:override', (e, teamId: unknown, partnerId: unknown) =>
    call(e, isId(teamId) && isId(partnerId), (c) => c.request(`/v1/teams/${teamId as string}/overrides/${partnerId as string}`)),
  );

  ipcMain.handle(
    'svc:setOverride',
    (e, teamId: unknown, partnerId: unknown, requestId: unknown, model: unknown, effort: unknown, expectedRevision: unknown) =>
      call(e, isId(teamId) && isId(partnerId) && isId(requestId) && isModelOrNull(model) && isEffortOrNull(effort) && isCursor(expectedRevision), (c) =>
        c.request(`/v1/teams/${teamId as string}/overrides/${partnerId as string}`, 'PUT', {
          requestId: requestId as string,
          model: model as string | null,
          effort: effort as string | null,
          expectedRevision: expectedRevision as number,
        }),
      ),
  );

  // Housemates import. The renderer never names a path: the main process asks with a file picker,
  // keeps the path, and hands out a one-time token plus the file name to show.
  ipcMain.handle('svc:importPick', async (e) => {
    const win = getMain();
    if (!win || !senderIs(e, win)) return { ok: false, code: 'FORBIDDEN' };
    const picked = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Housemates', extensions: ['db'] }],
    });
    const path = picked.filePaths[0];
    if (picked.canceled || !path) return { ok: false, code: 'CANCELLED' };
    importSource = { token: randomUUID(), path };
    return { ok: true, data: { token: importSource.token, name: basename(path) } };
  });
  ipcMain.handle('svc:importStart', (e, token: unknown, requestId: unknown, preview: unknown, selection?: unknown) => {
    const source = importSource;
    if (!source || token !== source.token || !isId(requestId) || typeof preview !== 'boolean') {
      return call(e, false, async () => null);
    }
    const base = { requestId, sourcePath: source.path, preview };
    // Even “all” is an explicit set from the preview. A missing/invalid selection never widens it.
    if (preview) return call(e, selection === undefined, c => c.request('/v1/imports/housemates', 'POST', base));
    return call(e, validImportSelection(selection), c =>
      c.request('/v1/imports/housemates', 'POST', { ...base, selection: selection as ImportSelection }),
    );
  });
  ipcMain.handle('svc:importProgress', (e, requestId: unknown) =>
    call(e, isId(requestId), (c) => c.request(`/v1/imports/housemates/${requestId as string}`)),
  );

  // The pet can open one existing decision in the trusted window, never decide it.
  ipcMain.handle('pet:handle', (event, ref: unknown) => {
    if (!senderIs(event, petWindow())) return;
    const item = pulse.current()?.waiting?.find(a => samePetAsk(a, ref));
    const main = getMain();
    if (!item || !main || main.isDestroyed()) return;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    main.webContents.send('pet:decision', item);
  });
  ipcMain.handle('app:pulse', (e) => (senderIs(e, petWindow()) || senderIs(e, getMain()) ? pulse.current() : null));

  // One live stream for the main window, resumed from the last applied global seq.
  ipcMain.handle('svc:subscribe', (e, after: unknown) =>
    call(e, isCursor(after), async (c) => {
      stream?.close();
      const ws = c.subscribe(after as number, (ev: Event) => {
        if (client !== c || stream !== ws) return;
        getMain()?.webContents.send('svc:event', ev.activity ? { ...ev, activity: teamWork.attach(ev.activity) } : ev);
        pulse.onEvent(ev);
        telegramOnEvent(ev);
        runNotifyOnEvent(ev);
        noteBalanceEvent(ev);
      });
      // A (re)connected stream may have missed changes: count again.
      pulse.schedule();
      ws.addEventListener('close', (closeEvent) => {
        if (client === c && stream === ws) {
          stopDesktopTask();
          cliApprovals?.revoke();
          stream = null;
          getMain()?.webContents.send('svc:streamClosed', (closeEvent as CloseEvent).code);
        }
      });
      stream = ws;
      return true;
    }),
  );
}

/** `TELLURION_SMOKE=1 electron .` — start the service, read a little, print JSON, quit. No windows. */
export async function runSmoke(): Promise<number> {
  await startService();
  if (!client) {
    // S257: diagnostic projection — only known status fields leave the main process.
    console.log(JSON.stringify({ ok: false, status: diagnosticStatus(status) }));
    return 1;
  }
  try {
    const health = await client.request('/v1/health');
    const partners = await client.request('/v1/partners');
    const channels = await client.request('/v1/channels');
    const first = channels.items[0];
    const page = first ? await client.request(`/v1/channels/${first.id}/messages?limit=5`) : null;
    const c = client;
    const req = (path: string) => (c.request as (p: string) => Promise<unknown>)(path);
    const asks = await countAsks(req);
    const working = [...new Set((await readRunning(req)).values())];
    console.log(
      JSON.stringify({
        ok: true,
        protocol: health.protocol,
        seq: health.seq,
        partners: partners.items.length,
        channels: channels.items.length,
        firstChannelMessages: page?.items.length ?? 0,
        asks: asks.total,
        working,
      }),
    );
    return 0;
  } catch (error) {
    // S257: fixed error code only — no raw error text in the smoke report.
    console.log(JSON.stringify({ ok: false, code: fixedErrorCode(error) }));
    return 1;
  } finally {
    await stopService();
  }
}

/**
 * Dev only: `TELLURION_SMOKE=import TELLURION_IMPORT_SOURCE=<copy of a Housemates .db> electron .`
 * Dry run, import, then a second dry run (should add nothing). Prints JSON, no windows.
 */
export async function runImportSmoke(sourcePath: string): Promise<number> {
  if (app.isPackaged) return 1;
  await startService();
  if (!client) {
    // S257: diagnostic projection — only known status fields leave the main process.
    console.log(JSON.stringify({ ok: false, status: diagnosticStatus(status) }));
    return 1;
  }
  const c = client;
  const follow = async (preview: boolean) => {
    const requestId = randomUUID();
    let p = await c.request('/v1/imports/housemates', 'POST', { requestId, sourcePath, preview });
    while (p.state === 'running') {
      await new Promise((r) => setTimeout(r, 300));
      p = await c.request(`/v1/imports/housemates/${requestId}`);
    }
    const sum = (k: 'messages' | 'added' | 'phoneSends' | 'mailbox' | 'tasks' | 'cards') => p.teams.reduce((n, t) => n + t[k], 0);
    const summary = { state: p.state, error: p.error ? fixedErrorCode(p.error) : null, teams: p.teams.length, messages: sum('messages'), added: sum('added'), phone: sum('phoneSends'), mailbox: sum('mailbox'), tasks: sum('tasks'), cards: sum('cards') };
    return { summary, teamRows: p.teams };
  };
  try {
    const preview = (await follow(true)).summary;
    const importedRun = await follow(false);
    const imported = importedRun.summary;
    const again = (await follow(true)).summary;
    const channels = await c.request('/v1/channels');
    const teams = channels.items.filter((x) => x.kind === 'team');
    // Read one imported team back through the normal paging API, oldest page included.
    // Picks the imported team with the most messages, or TELLURION_IMPORT_SMOKE_TEAM (name or channel id).
    const wanted = (process.env['TELLURION_IMPORT_SMOKE_TEAM'] ?? '').trim();
    const rows = importedRun.teamRows;
    const target = wanted
      ? rows.find((x) => x.name === wanted || x.channelId === wanted)
      : rows.reduce<(typeof rows)[number] | null>((best, x) => (best === null || x.messages > best.messages ? x : best), null);
    const big = target
      ? teams.find((x) => x.id === target.channelId) ?? teams.find((x) => x.name === target.name)
      : undefined;
    let paged = 0;
    let before: number | null = null;
    if (big) {
      do {
        const q: string = before === null ? 'limit=100' : `limit=100&before=${before}`;
        const page: MessagePage = await c.request(`/v1/channels/${big.id}/messages?${q}`);
        paged += page.items.length;
        before = page.nextBefore;
      } while (before !== null);
    }
    console.log(JSON.stringify({ ok: imported.state === 'done', preview, imported, again, teamChannels: teams.length, directChannels: channels.items.length - teams.length, bigTeamPaged: paged }));
    return imported.state === 'done' ? 0 : 1;
  } catch (error) {
    // S257: fixed error code only — no raw error text in the smoke report.
    console.log(JSON.stringify({ ok: false, code: fixedErrorCode(error) }));
    return 1;
  } finally {
    await stopService();
  }
}
