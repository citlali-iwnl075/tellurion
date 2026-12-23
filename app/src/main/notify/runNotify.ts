/**
 * S154 (#113): Electron side of the progress notifications.
 *
 * Wires `createRunNotifier` to:
 * - the service event stream (`runNotifyOnEvent`, called from service.ts),
 * - the settings file + `notify:get` / `notify:patch` / `notify:setLocale` IPC,
 * - Windows toasts (Electron `Notification`, injectable for tests),
 * - `notify:open` → renderer switches to the team / private chat.
 *
 * Names (partner + chat) come from the local service (`/v1/channels`, `/v1/partners`),
 * cached and invalidated on `channelsChanged` / `partnersChanged`.
 */
import { app, ipcMain, Notification, type BrowserWindow, type IpcMainEvent } from 'electron';
import { watchHealth } from './healthWatch';
import { senderIs } from '../ipcGuard';
import { createNotifyStore } from './notifyStore';
import { createRunNotifier, type RunNames, type RunNotifier, type RunToast } from './runNotifier';
import {
  notifyLocaleFromSystem,
  parseNotifyLocale,
  parseNotifyPatch,
  type NotifyLocale,
  type NotifyOpenTarget,
  type NotifySettingsResult,
} from '../../shared/notify/settings';
import type { Channel, ChannelList, Event as WireEvent, Partner, PartnerList } from '../../../../protocol/index';

export interface NotifyToastHandle {
  on(event: 'click' | 'close' | 'failed', cb: () => void): void;
  show(): void;
  close?(): void;
}

export interface RunNotifyOptions {
  health?: Pick<Parameters<typeof watchHealth>[0], 'client' | 'missing' | 'polish'>;
  /** Directory that holds `notify/settings.json`; defaults to app.getPath('userData'). */
  userDataPath?: string;
  /** GET a JSON path from the local service; null while the service is offline. */
  request?: () => ((path: string) => Promise<unknown>) | null;
  /** Test seam; defaults to Electron `Notification`. */
  createNotification?: (options: { title: string; body: string }) => NotifyToastHandle;
  now?: () => number;
  /** Locale tag used before the renderer reports the app language (defaults to app.getLocale()). */
  systemLocale?: () => string;
  /** S419: a second place that gets the same short notices, whatever the desktop switch says. */
  relay?: { active(): boolean; send(toast: RunToast): void };
}

interface ActiveRunNotify {
  announce(text: Record<NotifyLocale, string>, body: string, channelId: string, partnerId: string): void;
  notifier: RunNotifier;
  health?: ReturnType<typeof watchHealth>;
  invalidateChannels(): void;
  invalidatePartners(): void;
  dispose(): void;
}

let active: ActiveRunNotify | null = null;
/** UI language last reported by the renderer (`notify:setLocale`); null until it reports. */
let uiLocale: NotifyLocale | null = null;

/**
 * UI language currently shown by the renderer, or null when the renderer has not reported yet
 * (or notify IPC is not registered). Main-process callers fall back to English on null.
 */
export function currentUiLocale(): NotifyLocale | null {
  return active ? uiLocale : null;
}

const FORBIDDEN: NotifySettingsResult = { ok: false, code: 'FORBIDDEN' };
const INVALID: NotifySettingsResult = { ok: false, code: 'INVALID' };

function defaultNotification(options: { title: string; body: string }): NotifyToastHandle {
  const n = new Notification({ title: options.title, body: options.body });
  return {
    on: (event, cb) => {
      if (event === 'click') n.on('click', () => cb());
      else if (event === 'close') n.on('close', () => cb());
      else n.on('failed', () => cb());
    },
    show: () => n.show(),
    close: () => n.close(),
  };
}

export function registerRunNotifyIpc(getMain: () => BrowserWindow | null, options: RunNotifyOptions = {}): void {
  destroyRunNotify();

  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store = createNotifyStore({ userDataPath });
  const now = options.now ?? (() => Date.now());

  const systemTag = options.systemLocale ? options.systemLocale() : app.getLocale();
  let locale: NotifyLocale = parseNotifyLocale(systemTag) ?? notifyLocaleFromSystem(systemTag);
  let enabled = true;
  let loaded = false;
  void store
    .read()
    .then((result) => {
      if (result.ok && !loaded) {
        enabled = result.data.enabled;
        loaded = true;
      }
    })
    .catch(() => undefined);

  // Name caches, dropped on channelsChanged / partnersChanged.
  let channels: Channel[] | null = null;
  let partners: Partner[] | null = null;
  const request = options.request ?? (() => null);

  const loadLists = async (): Promise<{ channels: Channel[]; partners: Partner[] } | null> => {
    const call = request();
    if (!call) return null;
    try {
      if (!channels) {
        const res = (await call('/v1/channels')) as ChannelList | null;
        channels = Array.isArray(res?.items) ? res.items : [];
      }
      if (!partners) {
        const res = (await call('/v1/partners')) as PartnerList | null;
        partners = Array.isArray(res?.items) ? res.items : [];
      }
      return { channels, partners };
    } catch {
      return null;
    }
  };

  const resolveNames = async (channelId: string, partnerId: string): Promise<RunNames | null> => {
    const lists = await loadLists();
    if (!lists) return null;
    const channel = lists.channels.find((c) => c.id === channelId);
    if (!channel) return null;
    const member = channel.members?.find((m) => m.partnerId === partnerId);
    const partner = lists.partners.find((p) => p.id === partnerId);
    const partnerName =
      (member?.nickname && member.nickname.trim()) ||
      (partner?.name && partner.name.trim()) ||
      (channel.kind === 'direct' && channel.name ? channel.name : partnerId);
    return {
      partnerName,
      channelName: channel.name || partnerName,
      direct: channel.kind === 'direct',
      teamId: channel.teamId || channel.id,
    };
  };

  const activeToasts = new Set<NotifyToastHandle>();
  const createNotification = options.createNotification ?? defaultNotification;

  const show = (toast: RunToast, onClick: () => void, relayBody = toast.body, localOnly = false): void => {
    if (!localOnly && options.relay?.active()) options.relay.send({ ...toast, body: relayBody });
    if (!enabled) return;
    let handle: NotifyToastHandle;
    try {
      handle = createNotification({ title: toast.title, body: toast.body });
    } catch {
      return;
    }
    const drop = (): void => {
      activeToasts.delete(handle);
    };
    handle.on('click', () => {
      drop();
      onClick();
    });
    handle.on('close', drop);
    handle.on('failed', drop);
    activeToasts.add(handle);
    try {
      handle.show();
    } catch {
      drop();
    }
  };

  const openTarget = (target: NotifyOpenTarget): void => {
    const win = getMain();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send('notify:open', target);
  };

  // Health reports stay local. Existing Telegram delivery keeps its own
  // switch and eligibility rules, but never receives assistant text.
  let viewing: string | null = null;
  const onViewing = (event: IpcMainEvent, value: unknown) => {
    if (senderIs(event, getMain()) && (value === null || (typeof value === 'string' && value.length <= 256))) viewing = value;
  };
  if (options.health) ipcMain.on('partnerHealth:viewing', onViewing);
  const health = options.health && watchHealth({
    ...options.health, dir: userDataPath, now, locale: () => locale, enabled: () => loaded && enabled,
    async nameItems(items) {
      const lists = await loadLists();
      const visible = getMain()?.isFocused() ? viewing : null;
      return items.filter(item => !visible || visible !== item.channelId ||
        (item.kind !== 'finished' && item.kind !== 'stuck')).map(item => {
        if (!lists) return item;
        const channel = lists.channels.find(c => c.id === item.channelId);
        const nickname = channel?.members?.find(m => m.partnerId === item.partnerId)?.nickname?.trim();
        return { ...item, name: nickname || item.name, channelName: channel?.name };
      });
    },
    change(value) {
      const win = getMain();
      if (win && !win.isDestroyed()) win.webContents.send('partnerHealth:change', value);
    },
    report(report) {
      const win = getMain();
      if (!win || win.isDestroyed() || !enabled) return;
      if (win.isFocused()) return win.webContents.send('partnerHealth:report', report);
      const first = report.items[0];
      show({ title: 'Tellurion', body: report.text, channelId: first.channelId ?? '', partnerIds: [] }, () => {
        if (win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        if (first.channelId && report.items.every(i => i.channelId === first.channelId)) {
          const channelId = first.channelId;
          void resolveNames(channelId, first.partnerId).then(names => {
            if (names && getMain() === win) openTarget({ channelId, teamId: names.teamId, direct: names.direct });
          });
        }
      }, '', true);
    },
  });
  if (health) ipcMain.handle('partnerHealth:check', (event, ...args: unknown[]) =>
    senderIs(event, getMain()) && !args.length ? health.check() : null);

  const notifier = createRunNotifier({
    now,
    locale: () => locale,
    shouldNotify: () => {
      if ((health || !enabled) && !options.relay?.active()) return false;
      const win = getMain();
      if (!win || win.isDestroyed()) return false;
      return !win.isFocused();
    },
    resolveNames,
    show: health ? toast => { if (options.relay?.active()) options.relay.send(toast); } : show,
    open: openTarget,
  });

  ipcMain.handle('notify:get', async (event, ...args: unknown[]) => {
    if (!senderIs(event, getMain())) return FORBIDDEN;
    if (args.length !== 0) return INVALID;
    return store.read();
  });

  ipcMain.handle('notify:patch', async (event, ...args: unknown[]) => {
    if (!senderIs(event, getMain())) return FORBIDDEN;
    if (args.length !== 1) return INVALID;
    const clean = parseNotifyPatch(args[0]);
    if (!clean) return INVALID;
    const result = await store.patch(clean);
    if (result.ok) {
      enabled = result.data.enabled;
      if (!enabled) health?.drop();
      loaded = true;
    }
    return result;
  });

  const onLocale = (event: IpcMainEvent, value: unknown): void => {
    if (!senderIs(event, getMain())) return;
    const next = parseNotifyLocale(value);
    if (next) {
      locale = next;
      uiLocale = next;
    }
  };
  ipcMain.on('notify:setLocale', onLocale);

  active = {
    announce: (text, body, channelId, partnerId) => {
      const win = getMain();
      if ((!enabled && !options.relay?.active()) || !win || win.isDestroyed() || win.isFocused()) return;
      void resolveNames(channelId, partnerId).then((names) => {
        if (active) show({ title: text[locale], body, channelId, partnerIds: [] }, () => {
          if (names) openTarget({ channelId, teamId: names.teamId, direct: names.direct });
          // The body is the user's own prompt here: only say who and where outside this computer.
        }, names ? [names.partnerName, names.direct ? '' : names.channelName].filter(Boolean).join(' · ') : '');
      });
    },
    notifier, health,
    invalidateChannels: () => {
      channels = null;
    },
    invalidatePartners: () => {
      partners = null;
    },
    dispose: () => {
      uiLocale = null;
      notifier.dispose();
      health?.dispose();
      if (health) ipcMain.removeListener('partnerHealth:viewing', onViewing);
      if (health) ipcMain.removeHandler('partnerHealth:check');
      ipcMain.removeHandler('notify:get');
      ipcMain.removeHandler('notify:patch');
      ipcMain.removeListener('notify:setLocale', onLocale);
      for (const handle of activeToasts) {
        try {
          handle.close?.();
        } catch {
          /* best effort */
        }
      }
      activeToasts.clear();
    },
  };
}

/** Feed one service event (called from the `svc:subscribe` stream in service.ts). */
export function runNotifyOnEvent(event: WireEvent): void {
  if (!active) return;
  if (event.kind === 'partnersChanged' || event.kind === 'quotaChanged' ||
      (event.kind === 'activityChanged' && event.activity?.phase !== 'running')) active.health?.schedule();
  if (event.kind === 'channelsChanged') {
    active.invalidateChannels();
    return;
  }
  if (event.kind === 'partnersChanged') {
    active.invalidatePartners();
    return;
  }
  active.notifier.onEvent(event);
}

/** Work that outlives a run (S416: videos). Follows the same switch; silent while the app is in front. */
export function notifySettled(text: Record<NotifyLocale, string>, body: string, channelId: string, partnerId: string): void {
  active?.announce(text, body, channelId, partnerId);
}

/** Remove IPC handlers, cancel pending merge timers and close open toasts. Idempotent. */
export function destroyRunNotify(): void {
  const current = active;
  active = null;
  current?.dispose();
}
