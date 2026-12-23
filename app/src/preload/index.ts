import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { ImportSelection, RemoteState } from '../../../protocol/index';
import type { DesktopControlSettings } from '../shared/control/settings';
import type { PetAsk, PetDock, Pulse } from '../shared/pet';
import type { NotifyOpenTarget } from '../shared/notify/settings';

// The main process owns the connection to the local Rust service (protocol/README.md). The preload
// only exposes facts about the host and named, validated operations; never a generic IPC or Node handle.
type Screen = 'home' | 'team' | 'usage' | 'devices' | 'settings';

function listen<T>(channel: string, cb: (value: T) => void): () => void {
  const handler = (_: unknown, value: T) => cb(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

/** Forwards only calls with an allowed argument count; others answer INVALID without IPC. */
function exactly(channel: string, count: number | readonly number[]) {
  const allowed = Array.isArray(count) ? count : [count];
  return (...args: unknown[]) =>
    allowed.includes(args.length) ? ipcRenderer.invoke(channel, ...args) : Promise.resolve({ ok: false, code: 'INVALID' });
}

// S348: clipboard images pasted with Ctrl+V (e.g. a screenshot) exist only in memory,
// so webUtils.getPathForFile() gives ''. Read the bytes here and send them to main,
// which spills them to a throwaway temp file, runs the normal attachment checks
// (same 20 MiB limit as main/attachments/limits.ts MAX_ATTACHMENT_BYTES) and deletes it.
const CLIPBOARD_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const CLIPBOARD_IMAGE_MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
};
const CLIPBOARD_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);

function fileBaseName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return (name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function fileExtOf(base: string): string {
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function clipboardImageFileName(file: File, ext: string): string {
  const base = fileBaseName(file.name);
  if (base && CLIPBOARD_IMAGE_EXTS.has(fileExtOf(base))) {
    return base.length <= 120 ? base : base.slice(base.length - 120);
  }
  return `pasted-image.${ext}`;
}

function addInMemoryAttachment(file: File): Promise<unknown> {
  const type = typeof file?.type === 'string' ? file.type.toLowerCase() : '';
  const base = fileBaseName(file?.name);
  const ext =
    CLIPBOARD_IMAGE_MIME_EXT[type] ?? (CLIPBOARD_IMAGE_EXTS.has(fileExtOf(base)) ? fileExtOf(base) : '');
  if (!ext || typeof file.arrayBuffer !== 'function') return Promise.resolve({ ok: false, code: 'INVALID' });
  if (typeof file.size === 'number' && file.size > CLIPBOARD_IMAGE_MAX_BYTES) {
    return Promise.resolve({ ok: false, code: 'TOO_LARGE' });
  }
  const name = clipboardImageFileName(file, ext);
  return file
    .arrayBuffer()
    .then((buffer) => {
      const bytes = new Uint8Array(buffer);
      if (bytes.byteLength === 0) return { ok: false, code: 'INVALID' };
      if (bytes.byteLength > CLIPBOARD_IMAGE_MAX_BYTES) return { ok: false, code: 'TOO_LARGE' };
      return ipcRenderer.invoke('attachment:addBytes', { name, bytes });
    })
    .catch(() => ({ ok: false, code: 'UNREADABLE' }));
}

contextBridge.exposeInMainWorld('tellurion', {
  programUpdates: process.platform === 'darwin' ? undefined : {
    state: exactly('programUpdates:state', 0),
    check: exactly('programUpdates:check', 1),
    setAutomatic: exactly('programUpdates:setAutomatic', 1),
    onChange: (cb: (s: import('../shared/programUpdates').ProgramState) => void) => listen('programUpdates:changed', cb),
    onCatalog: (cb: () => void) => listen('programUpdates:catalog', cb),
  },
  updates: {
    state: exactly('updates:state', 0),
    check: exactly('updates:check', 0),
    ignore: exactly('updates:ignore', 1),
    download: exactly('updates:download', 0),
    install: exactly('updates:install', 0),
    setAutomatic: exactly('updates:setAutomatic', 1),
    onChange: (cb: (s: import('../shared/updates').UpdateState) => void) => listen('updates:changed', cb),
  },
  platform: process.platform,
  isDesktop: true,
  /** Main window: the pet asked to show a screen. */
  onNavigate: (cb: (screen: Screen) => void) => listen('app:navigate', cb),
  /** Waiting-on-you count and working partner IDs, kept by main (no chat text). null until first read. */
  pulse: (): Promise<Pulse | null> => ipcRenderer.invoke('app:pulse'),
  onPulse: (cb: (pulse: Pulse) => void) => listen('app:pulse', cb),
  /** Local service: named operations only. Results are { ok, data } or { ok: false, code }. */
  service: {
    reconnect: () => ipcRenderer.invoke('svc:reconnect'),
    status: () => ipcRenderer.invoke('svc:status'),
    onStatus: (cb: (status: unknown) => void) => listen('svc:status', cb),
    health: () => ipcRenderer.invoke('svc:health'),
    partners: () => ipcRenderer.invoke('svc:partners'),
    acpAgents: exactly('svc:acpAgents', 0),
    channels: () => ipcRenderer.invoke('svc:channels'),
    sentMessage: (channelId: string, requestId: string) => ipcRenderer.invoke('svc:sentMessage', channelId, requestId),
    messages: (channelId: string, before: number | null, limit: number) => ipcRenderer.invoke('svc:messages', channelId, before, limit),
    search: (q: string, before: string | null = null, limit = 30) => ipcRenderer.invoke('svc:search', q, before, limit),
    send: (channelId: string, requestId: string, text: string, draftRevision: number | null, recipientIds?: string[] | null, replyToId?: string | null, attachmentTokens?: string[] | null, replyExcerpt?: string | null) =>
      ipcRenderer.invoke('svc:send', channelId, requestId, text, draftRevision, recipientIds ?? null, replyToId ?? null, attachmentTokens ?? null, ...(replyExcerpt == null ? [] : [replyExcerpt])),
    draft: (channelId: string) => ipcRenderer.invoke('svc:draft', channelId),
    activity: (channelId: string) => ipcRenderer.invoke('svc:activity', channelId),
    activities: exactly('svc:activities', 1),
    runSteps: exactly('svc:runSteps', 2),
    saveDraft: (channelId: string, requestId: string, text: string, expectedRevision: number) =>
      ipcRenderer.invoke('svc:saveDraft', channelId, requestId, text, expectedRevision),
    override: (teamId: string, partnerId: string) => ipcRenderer.invoke('svc:override', teamId, partnerId),
    setOverride: (teamId: string, partnerId: string, requestId: string, model: string | null, effort: string | null, expectedRevision: number) =>
      ipcRenderer.invoke('svc:setOverride', teamId, partnerId, requestId, model, effort, expectedRevision),
    subscribe: (after: number) => ipcRenderer.invoke('svc:subscribe', after),
    /** Housemates import: pick a .db in a system dialog (path stays in the main process). */
    importPick: () => ipcRenderer.invoke('svc:importPick'),
    importStart: (token: string, requestId: string, preview: boolean, selection?: ImportSelection) => ipcRenderer.invoke('svc:importStart', token, requestId, preview, selection),
    importProgress: (requestId: string) => ipcRenderer.invoke('svc:importProgress', requestId),
    createTeam: (req: unknown) => ipcRenderer.invoke('svc:createTeam', req),
    patchTeam: (teamId: unknown, req: unknown) => ipcRenderer.invoke('svc:patchTeam', teamId, req),
    deleteTeam: (teamId: string, requestId: string, expectedRevision: number) =>
      ipcRenderer.invoke('svc:deleteTeam', teamId, requestId, expectedRevision),
    archivedTeams: () => ipcRenderer.invoke('svc:archivedTeams'),
    // S147: team workspace folder + file permission mode ('ask'|'auto-edit'); dir=null clears it.
    setTeamWorkspace: exactly('svc:setTeamWorkspace', 4),
    // S159: per-team responder model ('auto'|'off'|'deepseek'|'claude'|'codex'|'gemini').
    setMemberPermission: exactly('svc:setMemberPermission', 6),
    setTeamResponder: exactly('svc:setTeamResponder', 3),
    responderStatus: exactly('svc:responderStatus', 1),
    setPartnerAccess: exactly('svc:setPartnerAccess', 1),
    createPartner: (req: unknown) => ipcRenderer.invoke('svc:createPartner', req),
    patchPartner: (partnerId: string, req: unknown) => ipcRenderer.invoke('svc:patchPartner', partnerId, req),
    deletePartner: (partnerId: string, requestId: string, expectedRevision: number) =>
      ipcRenderer.invoke('svc:deletePartner', partnerId, requestId, expectedRevision),
    forgetPartner: (teamId: string, partnerId: string, requestId: string) =>
      ipcRenderer.invoke('svc:forgetPartner', teamId, partnerId, requestId),
    setTeamNickname: exactly('svc:setTeamNickname', 4),
    // S104: cron jobs (list / create / update / delete / run now). The wrong argument count
    // never reaches main.
    briefs: exactly('svc:briefs', 0),
    saveBrief: exactly('svc:saveBrief', 1),
    cronJobs: exactly('svc:cronJobs', 0),
    createCronJob: exactly('svc:createCronJob', 1),
    updateCronJob: exactly('svc:updateCronJob', 2),
    deleteCronJob: exactly('svc:deleteCronJob', 2),
    runCronJob: exactly('svc:runCronJob', 2),
    // S112: team memory book (team channels only). A call with the wrong argument count
    // never reaches main.
    teamMemories: exactly('svc:teamMemories', 1),
    addTeamMemory: exactly('svc:addTeamMemory', 2),
    patchTeamMemory: exactly('svc:patchTeamMemory', 3),
    deleteTeamMemory: exactly('svc:deleteTeamMemory', 4),
    // S118: stop a whole team. The wrong argument count never reaches main.
    stopTeam: exactly('svc:stopTeam', 1),
    // S230 (D4b): dispatch chains running in a channel (404 = none / not landed yet) + stop one chain.
    channelChains: exactly('svc:channelChains', 1),
    stopChain: exactly('svc:stopChain', 2),
    // S237 (G3a): goal board of a team channel (GET/POST /v1/channels/{c}/goal → GoalView) and the
    // per-task needs-review switch (POST /v1/tasks/{id}/needs-review → Event).
    channelGoal: exactly('svc:channelGoal', 1),
    patchChannelGoal: exactly('svc:patchChannelGoal', 2),
    setTaskNeedsReview: exactly('svc:setTaskNeedsReview', 2),
    // 设备配对 (computer side): read, new code, decide, revoke. A call with the wrong number of
    // arguments never reaches main (extra ones would otherwise be dropped and the call go through).
    onPhoneIdentity: (cb: () => void) => listen('svc:phoneIdentityChanged', cb),
    phoneIdentity: exactly('svc:phoneIdentity', 0),
    rebuildPhoneIdentity: async (...args: unknown[]) => {
      const result = await exactly('svc:rebuildPhoneIdentity', 1)(...args);
      // S438 reads data.state directly. Keep that renderer working during the UI transition.
      return result.ok && result.data?.identity
        ? { ...result, data: { ...result.data.identity, ...result.data } }
        : result;
    },
    phoneLink: exactly('svc:phoneLink', 1),
    devices: exactly('svc:devices', 0),
    createPairing: exactly('svc:createPairing', 0),
    decidePairing: (...args: unknown[]) => args.length === 4 && (args[1] !== true || typeof args[3] !== 'boolean')
      ? Promise.resolve({ ok: false, code: 'INVALID' }) : exactly('svc:decidePairing', [3, 4])(...args),
    revokeDevice: exactly('svc:revokeDevice', 2),
    remote: exactly('svc:remote', 0),
    decideRemote: exactly('svc:decideRemote', 2),
    takeBackRemote: exactly('svc:takeBackRemote', 1),
    stopRemote: exactly('svc:stopRemote', 1),
    // S121: beforeSummary is the nextSummary cursor of the previous page; omit it for the first page.
    collaboration: (channelId: string, afterTask: string | null, beforeSummary: string | null = null) =>
      ipcRenderer.invoke('svc:collaboration', channelId, afterTask, beforeSummary),
    // S245: 3 arguments (questionId, requestId, reply) as before, or 4 with choice 'approve' | 'reject'
    // for a task_change proposal. Main validates the choice; any other count never reaches main.
    answer: exactly('svc:answer', [3, 4]),
    // S129: decision is 'accept' (reply must be null) or 'return' (reply is the required reason).
    reviewSubmission: exactly('svc:reviewSubmission', 4),
    decide: (approvalId: string, requestId: string, allowed: boolean, resourceVersion: string) =>
      ipcRenderer.invoke('svc:decide', approvalId, requestId, allowed, resourceVersion),
    allowRunCommands: exactly('svc:allowRunCommands', 3),
    commandState: exactly('svc:commandState', 0),
    revokeCommands: exactly('svc:revokeCommands', 1),
    commandRecords: exactly('svc:commandRecords', 1),
    onCommandChanged: (cb: () => void) => listen('svc:commandChanged', cb),
    createTask: exactly('svc:createTask', 6),
    setTaskStatus: exactly('svc:setTaskStatus', 4),
    setTaskBlockedBy: exactly('svc:setTaskBlockedBy', 4),
    assignTask: exactly('svc:assignTask', 4),
    resumeTask: exactly('svc:resumeTask', 3),
    deleteTask: exactly('svc:deleteTask', 3),
    reorderTask: exactly('svc:reorderTask', 4),
    interrupt: (runId: string) => ipcRenderer.invoke('svc:interrupt', runId),
    prioritizeRun: exactly('svc:prioritizeRun', 1),
    requestSummary: exactly('svc:requestSummary', 4),
    markSummaryRead: exactly('svc:markSummaryRead', 3),
    usage: () => ipcRenderer.invoke('svc:usage'),
    onEvent: (cb: (event: unknown) => void) => listen('svc:event', cb),
    onStreamClosed: (cb: (code: number) => void) => listen('svc:streamClosed', cb),
  },
  revisions: {
    files: exactly('revisions:files', 1),
    pick: exactly('revisions:pick', 1),
    list: exactly('revisions:list', 2),
    snapshot: exactly('revisions:snapshot', 2),
    diff: exactly('revisions:diff', 4),
    restore: exactly('revisions:restore', 3),
  },
  /** S147: app-wide workspace root ("工作目录") + folder picker for new-team / team workspace. */
  workspace: {
    info: exactly('workspace:info', 0),
    pickFolder: exactly('workspace:pickFolder', 0),
    pickTeamFolder: exactly('workspace:pickTeamFolder', 2),
    setRoot: exactly('workspace:setRoot', 1),
  },
  /** Where each partner's program / API key is (main/providerStore.ts). Keys go in, never come back. */
  providers: {
    state: () => ipcRenderer.invoke('providers:state'),
    geminiCatalog: exactly('providers:geminiCatalog', 0),
    claudeCatalog: exactly('providers:claudeCatalog', 0),
    dispatchState: exactly('providers:dispatchState', 0),
    setDispatchNextStart: exactly('providers:setDispatchNextStart', 1),
    codexFast: exactly('providers:codexFast', 2),
    setCodexFast: exactly('providers:setCodexFast', 3),
    pickPath: (id: string) => ipcRenderer.invoke('providers:pickPath', id),
    clearPath: (id: string) => ipcRenderer.invoke('providers:clearPath', id),
    setKey: (key: string | null) => ipcRenderer.invoke('providers:setKey', key),
    setDefaults: (map: Record<string, { model?: string | null; effort?: string | null }>) => ipcRenderer.invoke('providers:setDefaults', map),
    /** Custom API partners: the key is bound to this partner and this exact address (main/providers.ts). */
    setPartnerKey: (partnerId: string, baseUrl: string, key: string | null) =>
      ipcRenderer.invoke('providers:setPartnerKey', partnerId, baseUrl, key),
    /** Only on the user's click. GET /models first; a short chat only when the protocol allows it. */
    testConnection: (req: { partnerId?: string; baseUrl: string; model?: string; apiKey?: string }) =>
      ipcRenderer.invoke('providers:testConnection', req),
    /** Only on the user's click; main decrypts the saved key and asks DeepSeek (main/providers.ts). */
    deepseekBalance: exactly('providers:deepseekBalance', 0),
    /** S401: DeepSeek balance snapshots (time, currency, total only) for reconciliation. */
    balanceHistory: exactly('providers:balanceHistory', 0),
  },
  /** Optional partner pictures (downloaded on request; see main/avatarStore.ts). */
  avatars: {
    state: () => ipcRenderer.invoke('avatars:state'),
    faces: () => ipcRenderer.invoke('avatars:faces'),
    full: (partnerId: string) => ipcRenderer.invoke('avatars:full', partnerId),
    setPrefs: (prefs: { style?: 'brand' | 'character'; form?: 'chibi' | 'adult' }) => ipcRenderer.invoke('avatars:setPrefs', prefs),
    download: () => ipcRenderer.invoke('avatars:download'),
    remove: () => ipcRenderer.invoke('avatars:remove'),
    onChanged: (cb: () => void) => listen('avatars:changed', () => cb()),
  },
  /** 电脑操控 settings kept by main (main/control/settingsIpc.ts): two named calls only. */
  desktopControl: process.platform === 'darwin' ? undefined : {
    get: () => ipcRenderer.invoke('control:getSettings'),
    patch: (patch: Partial<DesktopControlSettings>) => ipcRenderer.invoke('control:patchSettings', patch),
    send: (channelId:string, requestId:string, text:string, draftRevision:number|null) =>
      ipcRenderer.invoke('control:send', channelId, requestId, text, draftRevision),
    stop: () => ipcRenderer.invoke('control:stop'),
    pendingInput: exactly('control:pendingInput', 2),
    /** S156: command bar shortcut registration state (shortcutOk false => ask the user to pick another shortcut). */
    commandBarState: exactly('control:commandBarState', 0),
    /** S214 B2/B3: reviewed desktop trace in main-process memory -> skill draft. */
    lastTrace: exactly('control:lastTrace', 1),
    discardTrace: exactly('control:discardTrace', 1),
    draftSkill: exactly('control:draftSkill', 2),
  },
  /**
   * S156 (#100): floating command bar window (`?window=command-bar`, main/commandBar.ts): main checks the sender.
   * `submit(raw, channelId)` runs one line: "open / search" run in main, anything else goes to the current
   * team through the same channel message endpoint as svc:send.
   */
  voiceControl: process.platform === 'darwin' ? undefined : {
    onState: (cb: (state: import('../shared/control/voiceControl').VoiceState) => void) => listen('voice:state', cb),
    audio: exactly('voice:audio', 2),
    heard: exactly('voice:heard', 1),
    cancel: exactly('voice:cancel', 1),
    onApproval: (cb: (card: import('../shared/control/voiceControl').VoiceApproval | null) => void) => listen('voice:approval', cb),
    decide: exactly('voice:decide', 3),
    onOutcome: (cb: (result: import('../shared/control/voiceControl').VoiceOutcome) => void) => listen('voice:outcome', cb),
  },
  commandBar: process.platform === 'darwin' ? undefined : {
    submit: exactly('commandBar:submit', 2),
    hide: exactly('commandBar:hide', 0),
    onOpened: (cb: () => void) => listen('commandBar:opened', () => cb()),
  },
  partnerHealth: {
    viewing: (id: string | null) => ipcRenderer.send('partnerHealth:viewing', id),
    check: exactly('partnerHealth:check', 0),
    onChange: (cb: (v: import('../shared/notify/partnerHealth').PartnerHealth | null) => void) => listen('partnerHealth:change', cb),
    onReport: (cb: (v: import('../shared/notify/partnerHealth').PartnerReport) => void) => listen('partnerHealth:report', cb),
  },
  /**
   * S154 (#113): progress notifications. The switch lives in main (`<userData>/notify/settings.json`),
   * default ON; `onOpen` fires with the chat to switch to when a toast is clicked.
   */
  notify: {
    get: exactly('notify:get', 0),
    patch: exactly('notify:patch', 1),
    setLocale: (locale: string) => ipcRenderer.send('notify:setLocale', locale),
    onOpen: (cb: (target: NotifyOpenTarget) => void) =>
      listen('notify:open', (target: unknown) => {
        if (!target || typeof target !== 'object') return;
        const t = target as Partial<NotifyOpenTarget>;
        if (typeof t.channelId !== 'string' || typeof t.teamId !== 'string' || typeof t.direct !== 'boolean') return;
        cb({ channelId: t.channelId, teamId: t.teamId, direct: t.direct });
      }),
  },
  /** Remote strip window (`?window=remote-strip`, main/remoteStrip.ts): main checks the sender. */
  remoteStrip: {
    state: exactly('remoteStrip:state', 0),
    decide: exactly('remoteStrip:decide', 2),
    takeBack: exactly('remoteStrip:takeBack', 1),
    stop: exactly('remoteStrip:stop', 1),
    setHeight: exactly('remoteStrip:height', 1),
    onChanged: (cb: (state: RemoteState) => void) => listen('remoteStrip:changed', cb),
  },
  /** Hidden capture page (`?window=remote-capture`, main/remoteCapture.ts): reports only. */
  remoteCapture: {
    started: exactly('remoteCapture:started', 0),
    stopped: exactly('remoteCapture:stopped', 0),
    error: exactly('remoteCapture:error', 1),
    onStop: (cb: () => void) => listen('remoteCapture:stop', () => cb()),
    /** S407: main asks for one picture at a time; `frame` answers with that id. */
    frame: exactly('remoteCapture:frame', 4),
    onGrab: (cb: (ask: { id: number; width: number }) => void) => listen('remoteCapture:grab', cb),
  },
  /**
   * S162 (#42) share card (main/shareCard.ts): `save` / `copyImage` / `copyText` come from the main
   * window; `payload` / `ready` only from the hidden `?window=share-card` renderer. Main checks the sender.
   */
  shareCard: {
    save: exactly('shareCard:save', 3),
    copyImage: exactly('shareCard:copyImage', 2),
    copyText: exactly('shareCard:copyText', 1),
    payload: exactly('shareCard:payload', 0),
    ready: exactly('shareCard:ready', 1),
  },
  localModels: process.platform === 'darwin' ? undefined : {
    status: exactly('localModels:status', 0),
    download: exactly('localModels:download', 1),
    cancel: exactly('localModels:cancel', 0),
    remove: exactly('localModels:remove', 1),
    pickDirectory: exactly('localModels:pickDirectory', 0),
    transcribe: exactly('localModels:transcribe', 1),
    onChange: (cb: (state: import('../shared/localModels').LocalState) => void) => listen('localModels:change', cb),
  },
  /** Voice input (main/stt/sttIpc.ts): Whisper runs in main; results are { ok, data } or { ok: false, code }. */
  stt: process.platform === 'darwin' ? undefined : {
    status: exactly('stt:status', 0),
    install: exactly('stt:install', 1),
    cancelInstall: exactly('stt:cancelInstall', 0),
    transcribe: exactly('stt:transcribe', 4),
    cancel: exactly('stt:cancel', 0),
    pickModelDir: exactly('stt:pickModelDir', 0),
    transcribeFile: exactly('stt:transcribeFile', 1),
    cancelFile: exactly('stt:cancelFile', 0),
    saveTranscript: exactly('stt:saveTranscript', 1),
    lastTranscript: exactly('stt:lastTranscript', 0),
    // S270 (#107): Whisper model download into the app's own folder (main/stt/sttIpc.ts).
    modelStatus: exactly('stt:modelStatus', 0),
    downloadModel: exactly('stt:downloadModel', 0),
    cancelDownloadModel: exactly('stt:cancelDownloadModel', 0),
    onModelProgress: (
      cb: (status: {
        state: 'idle' | 'downloading' | 'error' | 'done';
        bytes: number;
        totalBytes: number;
        file: string | null;
        error: string | null;
        dir: string | null;
      }) => void
    ) => listen('stt:modelProgress', cb),
    onFileProgress: (cb: (progress: { done: number; total: number; segments: number }) => void) =>
      listen('stt:fileProgress', cb),
    onProgress: (
      cb: (status: {
        state: 'not-installed' | 'installing' | 'ready' | 'error';
        progress?: { step: number; total: number; name: 'python' | 'venv' | 'install' | 'verify' };
        error?: string;
        modelFound: boolean;
        model: string;
        manifest: { packages: number; totalMB: number };
      }) => void
    ) => listen('stt:progress', cb),
  },
  /**
   * Composer attachments (main/attachments/attachmentIpc.ts): main picks, validates and holds the files;
   * the page only ever gets { token, name, ext, size, kind }. Dropped/pasted files go through
   * webUtils.getPathForFile here, so the page can never hand main an arbitrary path string.
   */
  attachments: {
    pick: exactly('attachment:pick', 0),
    addFile: (...args: unknown[]) => {
      if (args.length !== 1) return Promise.resolve({ ok: false, code: 'INVALID' });
      let path = '';
      try {
        path = webUtils.getPathForFile(args[0] as File);
      } catch {
        path = '';
      }
      // S348: in-memory clipboard images (e.g. a pasted screenshot) have no path yet;
      // send their bytes instead. Text/non-image in-memory files still answer INVALID.
      if (!path) return addInMemoryAttachment(args[0] as File);
      return ipcRenderer.invoke('attachment:addPath', path);
    },
    discard: exactly('attachment:discard', 1),
    keep: exactly('attachment:keep', 1),
    image: exactly('attachment:image', 1),
    // S250: same read path as image (service content by id); main returns { mime, bytes } for mp4/webm/mov/m4v only.
    video: exactly('attachment:video', 1),
    preview: exactly('attachment:preview', 1),
    previewOffice: exactly('attachment:previewOffice', 1),
    saveCopy: exactly('svc:saveAttachmentCopy', 1),
    tableImageSave: exactly('attachment:tableImageSave', 1),
    tableImageCopy: exactly('attachment:tableImageCopy', 1),
  },
  /** S485: the draft box as a paired phone sees it (main/phone/drafts.ts). */
  draftBox: {
    publish: (all: unknown) => ipcRenderer.invoke('box:publish', all),
    onAsk: (cb: (ask: unknown) => void) => listen('box:ask', cb),
    answer: (n: number, ok: boolean) => ipcRenderer.invoke('box:answer', n, ok),
  },
  /** Skill library (main/skills/skillsIpc.ts): main owns the pinned catalogue and downloads; results are { ok, data } or { ok: false, code }. */
  skills: {
    list: exactly('skills:list', 0),
    install: exactly('skills:install', 1),
    remove: exactly('skills:remove', 1),
    // S194 (#122): save a message as a local custom skill (arg: { name, description, content }).
    createLocal: exactly('skills:createLocal', 1),
    pendingDraft: exactly('skills:pendingDraft', 0),
    dismissDraft: exactly('skills:dismissDraft', 1),
    onDraftChanged: (cb: () => void) => listen('skills:draftChanged', cb),
  },
  /** Knowledge library (main/knowledge/knowledgeIpc.ts): the main process opens the folder picker and runs search in a worker; results are { ok, data } or { ok: false, code }. */
  knowledge: {
    roots: exactly('knowledge:roots', 0),
    addRoot: exactly('knowledge:addRoot', 0),
    removeRoot: exactly('knowledge:removeRoot', 1),
    search: exactly('knowledge:search', 2),
    cancelSearch: exactly('knowledge:cancelSearch', 0),
    searchFiles: exactly('knowledge:searchFiles', 2),
    listFiles: exactly('knowledge:listFiles', 4),
  },
  /** S419: Telegram backup entry (main/telegram/telegramIpc.ts). The token only goes in; status returns it masked. */
  telegram: {
    status: exactly('telegram:status', 0),
    patch: exactly('telegram:patch', 1),
    setToken: exactly('telegram:setToken', 1),
    removeToken: exactly('telegram:removeToken', 0),
    beginPairing: exactly('telegram:beginPairing', 0),
    cancelPairing: exactly('telegram:cancelPairing', 0),
    unpair: exactly('telegram:unpair', 0),
  },
  /** Video generation (main/videoGen/videoGenIpc.ts): keys only go in; status and setKey return the masked form only. Results are { ok, data } or { ok: false, code }. */
  videoGen: {
    status: exactly('videoGen:status', 0),
    patch: exactly('videoGen:patch', 1),
    setKey: exactly('videoGen:setKey', 2),
    removeKey: exactly('videoGen:removeKey', 1),
    jobs: exactly('videoGen:jobs', 0),
    showJob: exactly('videoGen:showJob', 1),
  },
  /** S190: image generation settings and API keys (main/imageGen/imageGenIpc.ts): keys only go in; status and setKey return the masked form only. Results are { ok, data } or { ok: false, code }. */
  imageGen: {
    status: exactly('imageGen:status', 0),
    patch: exactly('imageGen:patch', 1),
    setKey: exactly('imageGen:setKey', 2),
    removeKey: exactly('imageGen:removeKey', 1),
  },
  /** S183: Updream CLI settings and video credits (main/updream/updreamIpc.ts): the key only goes in; state returns hasKey and a short hint only. Results are { ok, data } or { ok: false, code }. */
  updream: {
    state: exactly('updream:state', 0),
    set: exactly('updream:set', 1),
    setKey: exactly('updream:setKey', 1),
    check: exactly('updream:check', 0),
    credits: exactly('updream:credits', 0),
  },
  /** S151: local CLI usage summary (main/usage/usageLocal.ts): numbers only, no chat text. Results are { ok, data } or { ok: false, code }. */
  usageLocal: exactly('usage:local', 0),
  /** S192 (#124): per-partner tool delivery switches (main/toolDeliveryIpc.ts). Results are { ok, data } or { ok: false, code }. */
  toolDelivery: {
    state: exactly('toolDelivery:state', 0),
    setPartner: exactly('toolDelivery:setPartner', 2),
  },
  /** S198 (#135): per-partner custom model ids (main/customModelsIpc.ts). Results are { ok, data } or { ok: false, code }. */
  customModels: {
    get: exactly('customModels:get', 0),
    setPartner: exactly('customModels:setPartner', 2),
  },
  /** S221: "带上我自己的 Claude 设置" switch (main/claudeUserSettingsIpc.ts). Results are { ok, data: { enabled } } or { ok: false, code }. */
  claudeUserSettings: {
    get: exactly('claudeUserSettings:get', 0),
    set: exactly('claudeUserSettings:set', 1),
  },
  /** S424: where Codex conversations are kept (main/codexHistory/ipc.ts). */
  codexHistory: {
    get: exactly('codexHistory:get', 0),
    set: exactly('codexHistory:set', 1),
  },
  /** S424 (#115): mail and calendar (main/mailCalendar/ipc.ts). Secrets only go in. */
  mailCalendar: {
    status: exactly('mailCalendar:status', 0),
    setEnabled: exactly('mailCalendar:setEnabled', 1),
    setMail: exactly('mailCalendar:setMail', 1),
    setCalendar: exactly('mailCalendar:setCalendar', 1),
    remove: exactly('mailCalendar:remove', 1),
    check: exactly('mailCalendar:check', 1),
    reset: exactly('mailCalendar:reset', 0),
  },
  /** S323「关于我」：自我介绍文字 (main/aboutMeIpc.ts). Results are { ok, data: { text } } or { ok: false, code }. */
  aboutMe: {
    get: exactly('aboutMe:get', 0),
    set: exactly('aboutMe:set', 1),
  },
  /** S344d 多账号：Claude / Codex 伙伴的 CLI 账号清单 (main/accounts/accountsIpc.ts). Results are { ok, data: AccountSettings } or { ok: false, code }. */
  accounts: {
    read: exactly('accounts:read', 0),
    add: exactly('accounts:add', 2),
    remove: exactly('accounts:remove', 2),
    setLabel: exactly('accounts:setLabel', 3),
    setActive: exactly('accounts:setActive', 2),
    login: exactly('accounts:login', 2),
    limits: exactly('accounts:limits', 0),
  },
  /** S348 系统资源：团队栏「系统资源」面板取数 (main/systemResourcesIpc.ts). Results are { ok, data: SystemResourcesSnapshot } or { ok: false, code }. */
  systemResources: {
    read: exactly('systemResources:read', 0),
    details: exactly('systemResources:details', 0),
  },
  /** S239: "值班模型" master switch (main/duty/dutySettingsIpc.ts), default on. Results are { ok, data: { enabled } } or { ok: false, code }. */
  dutyEnabled: {
    get: exactly('dutyEnabled:get', 0),
    set: exactly('dutyEnabled:set', 1),
  },
  /** S402 每位伙伴的每日额度上限 (main/duty/dailyQuotaIpc.ts). Results are { ok, data } or { ok: false, code }. */
  dailyQuota: {
    read: exactly('dailyQuota:read', 0),
    observe: exactly('dailyQuota:observe', 1),
    setLimit: exactly('dailyQuota:setLimit', 2),
  },
  pet: {
    resize: (width: number, height: number, capsule?: number) => ipcRenderer.send('pet:resize', { width, height, capsule }),
    onDock: (cb: (dock: PetDock) => void) => listen('pet:dock', cb),
    handle: (ref: PetAsk) => { void ipcRenderer.invoke('pet:handle', ref).catch(() => {}); },
    onDecision: (cb: (ref: PetAsk) => void) => listen('pet:decision', cb),
    drag: (phase: 'start' | 'move' | 'end' | 'cancel') => ipcRenderer.send('pet:drag', phase),
    open: (screen: Screen) => ipcRenderer.send('pet:open', screen),
    resetPosition: (reduced: boolean) => ipcRenderer.send('pet:resetPosition', reduced),
    setVisible: (visible: boolean) => ipcRenderer.send('pet:setVisible', visible),
    isVisible: (): Promise<boolean> => ipcRenderer.invoke('pet:isVisible'),
    onVisibility: (cb: (visible: boolean) => void) => listen('pet:visibility', cb),
  },
});
