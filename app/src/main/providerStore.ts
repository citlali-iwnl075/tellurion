// Where each partner's program (or API key) lives, for the dispatcher in protocol/providers.mjs.
// No Electron imports: encryption is injected (safeStorage in the app, a fake in tests).
// The API key is stored encrypted and never leaves the main process; the renderer only learns
// whether one is saved.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { nativeCodexPath } from '../../../protocol/codexPath.mjs';
import type { Providers, ProviderSettings } from '../../../protocol/local.mjs';
import { apiEndpoint, customId, validKey, type CustomId } from '../../../protocol/apiEndpoint.mjs';

export type ProviderId = 'claude' | 'codex' | 'gemini' | 'deepseek';
export const PROVIDER_IDS: ProviderId[] = ['claude', 'codex', 'gemini', 'deepseek'];
const CLI_IDS: ProviderId[] = ['claude', 'codex', 'gemini'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'none'];
/** Levels the Codex CLI accepts; the Codex catalog reader (/codexCatalog.ts) filters to the same set (S145). */
export const CODEX_EFFORTS = [...EFFORTS, 'ultra', 'persistent'];
const CLAUDE_EFFORTS = [...EFFORTS, 'ultracode'];
/** Model slug shape shared by setDefaults and the Codex catalog reader. */
export const PROVIDER_MODEL = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,159}$/;
const API_KEY = /^[\x21-\x7e]{8,256}$/;

export type { Providers, ProviderSettings };

/** Safe to show in the renderer: no key, only whether one is saved. */
export interface ProviderView {
  id: ProviderId;
  kind: 'cli' | 'api';
  path: string | null;
  /** 'custom' = picked by the user; 'detected' = found on PATH / usual install places. */
  source: 'custom' | 'detected' | null;
  hasKey: boolean;
  billing: 'api' | 'subscription';
}

interface FastRule {
  model: string;
  teamId: string | null;
  enabled: boolean;
}

export function validFastScope(model: unknown, teamId: unknown): boolean {
  return typeof model === 'string' && PROVIDER_MODEL.test(model) &&
    (teamId === null || (typeof teamId === 'string' && /^[a-zA-Z0-9_:.~-]{1,160}$/.test(teamId)));
}

function validFastRule(raw: unknown): raw is FastRule {
  if (!raw || typeof raw !== 'object') return false;
  const rule = raw as Partial<FastRule>;
  return validFastScope(rule.model, rule.teamId) && typeof rule.enabled === 'boolean';
}

type StoredMap = { dispatchOnStart?: boolean; codexFast?: FastRule[] } & Partial<Record<ProviderId, Stored>> &
  Partial<Record<CustomId, { baseUrl: string; encrypted: string }>>;

interface Stored {
  path?: string;
  /** base64 of the encrypted key. */
  apiKey?: string;
  model?: string;
  effort?: string;
}

export interface Crypto {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
}

export interface ProviderStoreOptions {
  file: string;
  geminiCatalog?: ProviderSettings['geminiCatalog'];
  crypto: Crypto;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  read?: (path: string) => string;
}

/** The script an npm .cmd shim runs (`"%dp0%\node_modules\…\cli.js" %*`), or null. */
export function scriptFromShim(cmdPath: string, text: string): string | null {
  const m = /"%dp0%\\([^"]+?\.[cm]?js)"/i.exec(text);
  return m ? join(dirname(cmdPath), m[1]!) : null;
}

/** Only what the dispatcher can start: an absolute .exe or a JavaScript file (never .cmd/.bat/.ps1). */
export function usablePath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!isAbsolute(path) || /\.(cmd|bat|ps1)$/i.test(path)) return false;
  return platform !== 'win32' || /\.(exe|[cm]?js)$/i.test(path);
}

export function createProviderStore(opts: ProviderStoreOptions) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const read = opts.read ?? ((p: string) => readFileSync(p, 'utf8'));
  let stored = load();
  /** One object handed to startLocal and updated in place, so changes reach the dispatcher. */
  const live: Providers = { partnerKey };

  function load(): StoredMap {
    try {
      const raw = JSON.parse(read(opts.file)) as StoredMap;
      const out: StoredMap = {};
      if (raw.dispatchOnStart === true) out.dispatchOnStart = true;
      // Reject the whole list on malformed input. Dropping a team opt-out could enable a default.
      if (Array.isArray(raw.codexFast) && raw.codexFast.every(validFastRule)) out.codexFast = raw.codexFast;
      for (const id of PROVIDER_IDS) if (raw[id] && typeof raw[id] === 'object') out[id] = raw[id];
      for (const id of Object.keys(raw)) {
        if (!customId(id)) continue;
        const entry = raw[id];
        if (entry?.baseUrl && typeof entry.encrypted === 'string' && apiEndpoint(entry.baseUrl)?.baseUrl === entry.baseUrl) {
          out[id] = { baseUrl: entry.baseUrl, encrypted: entry.encrypted };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  function save(next: StoredMap = stored) {
    mkdirSync(dirname(opts.file), { recursive: true });
    const tmp = `${opts.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, opts.file);
    stored = next;
  }

  // Bind the identity *inside* the ciphertext as well. An edited JSON entry cannot redirect a key.
  function partnerKey(id: CustomId, baseUrl: string): string | null {
    const entry = stored[id];
    if (!entry || entry.baseUrl !== baseUrl) return null;
    try {
      if (!opts.crypto.available()) return null;
      const value = JSON.parse(opts.crypto.decrypt(Buffer.from(entry.encrypted, 'base64')));
      return value.id === id && value.baseUrl === baseUrl && validKey(value.key) ? value.key : null;
    } catch {
      return null;
    }
  }

  function setPartnerKey(id: CustomId, baseUrl: string, key: string | null) {
    if (!customId(id) || !baseUrl || apiEndpoint(baseUrl)?.baseUrl !== baseUrl) return 'BAD_URL';
    const next = { ...stored };
    if (key === null) delete next[id];
    else {
      if (!validKey(key)) return 'INVALID';
      try {
        if (!opts.crypto.available()) return 'NO_ENCRYPTION';
        const encrypted = opts.crypto.encrypt(JSON.stringify({ id, baseUrl, key })).toString('base64');
        next[id] = { baseUrl, encrypted };
      } catch {
        return 'NO_ENCRYPTION';
      }
    }
    try {
      save(next);
      return null;
    } catch {
      return 'INVALID';
    }
  }

  function prunePartnerKeys(registry: ReadonlyMap<CustomId, string>) {
    const next = { ...stored };
    let dirty = false;
    for (const id of Object.keys(next)) {
      if (customId(id) && registry.get(id) !== next[id]?.baseUrl) {
        delete next[id];
        dirty = true;
      }
    }
    if (dirty) save(next);
  }

  // Keep the partner ID for existing teams, but never reuse a saved Gemini CLI program.
  function launchPath(id: ProviderId, path: string): string | null {
    if (!usablePath(path, platform) || !exists(path)) return null;
    if (id === 'codex' && platform === 'win32') {
      const exe = nativeCodexPath(path, platform, process.arch, exists);
      return exe && /\.exe$/i.test(exe) ? exe : null;
    }
    if (id === 'gemini' && (platform === 'win32' ? basename(path).toLowerCase() !== 'agy.exe' : basename(path) !== 'agy')) return null;
    return path;
  }

  function detect(id: ProviderId): string | null {
    if (!CLI_IDS.includes(id)) return null;
    const home = env.USERPROFILE ?? env.HOME ?? '';
    const dirs = [...(env.PATH ?? env.Path ?? '').split(delimiter), join(home, '.local', 'bin'), env.APPDATA ? join(env.APPDATA, 'npm') : ''].filter(Boolean);
    if (id === 'gemini' && platform === 'win32') {
      const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
      dirs.unshift(join(local, 'agy', 'bin'));
    }
    for (const dir of dirs) {
      if (!isAbsolute(dir)) continue;
      if (id === 'gemini') {
        const agy = join(dir, platform === 'win32' ? 'agy.exe' : 'agy');
        if (exists(agy)) return agy;
        continue;
      }
      if (platform === 'win32') {
        const exe = join(dir, `${id}.exe`);
        if (exists(exe)) return exe;
        const cmd = join(dir, `${id}.cmd`);
        if (exists(cmd)) {
          try {
            const script = scriptFromShim(cmd, read(cmd));
            const program = script && launchPath(id, script);
            if (program) return program;
          } catch {
            /* unreadable shim: keep looking */
          }
        }
      } else {
        const bin = join(dir, id);
        if (exists(bin)) return bin;
      }
    }
    return null;
  }

  function apiKey(id: ProviderId): string | null {
    const enc = stored[id]?.apiKey;
    if (!enc || !opts.crypto.available()) return null;
    try {
      const value = opts.crypto.decrypt(Buffer.from(enc, 'base64'));
      return API_KEY.test(value) ? value : null;
    } catch {
      return null;
    }
  }

  function pathOf(id: ProviderId): { path: string | null; source: ProviderView['source'] } {
    const custom = stored[id]?.path;
    const program = custom && launchPath(id, custom);
    if (program) return { path: program, source: 'custom' };
    const found = detect(id);
    return found ? { path: found, source: 'detected' } : { path: null, source: null };
  }

  /** Rebuild the dispatcher's settings in place (same object reference). */
  function refresh(): Providers {
    for (const id of PROVIDER_IDS) {
      const s = stored[id] ?? {};
      const next: ProviderSettings = { billing: id === 'deepseek' ? 'api' : 'subscription' };
      if (id === 'deepseek') {
        const key = apiKey(id);
        if (key) next.apiKey = key;
      } else {
        const { path } = pathOf(id);
        if (path) next.path = path;
      }
      if (id === 'gemini' && opts.geminiCatalog) next.geminiCatalog = opts.geminiCatalog;
      if (s.model) next.model = s.model;
      if (s.effort) next.effort = s.effort;
      live[id] = next;
    }
    return live;
  }

  function views(): ProviderView[] {
    return PROVIDER_IDS.map((id) => {
      const { path, source } = id === 'deepseek' ? { path: null, source: null } : pathOf(id);
      return {
        id,
        kind: id === 'deepseek' ? 'api' : 'cli',
        path,
        source,
        hasKey: id === 'deepseek' ? apiKey(id) !== null : false,
        billing: id === 'deepseek' ? 'api' : 'subscription',
      };
    });
  }

  function update(id: ProviderId, patch: Partial<Stored>) {
    const next = { ...(stored[id] ?? {}), ...patch };
    for (const k of Object.keys(next) as (keyof Stored)[]) if (next[k] === undefined) delete next[k];
    stored = { ...stored, [id]: next };
    save();
    refresh();
  }

  refresh();

  return {
    /** Pass to startLocal({ providers }); kept current by the setters below. */
    providers: live,
    // The service owns one fixed set of workers for its entire lifetime. Only a new
    // process may pick up a changed preference, never a partial restart of a worker.
    dispatchAtStartup: stored.dispatchOnStart === true,
    dispatchNextStart: () => stored.dispatchOnStart === true,
    codexFast(model: string, teamId: string | null): boolean {
      if (!validFastScope(model, teamId)) return false;
      const rules = stored.codexFast ?? [];
      const value = (scope: string | null) => rules.find((r) => r.model === model && r.teamId === scope)?.enabled;
      return value(teamId) ?? value(null) ?? false;
    },
    setCodexFast(model: string, teamId: string | null, enabled: boolean): boolean {
      if (!validFastScope(model, teamId) || typeof enabled !== 'boolean') return false;
      const rules = (stored.codexFast ?? []).filter((r) => r.model !== model || r.teamId !== teamId);
      // Explicit team off must survive a later change to the default for this model.
      if (teamId !== null || enabled) rules.push({ model, teamId, enabled });
      try {
        save({ ...stored, codexFast: rules });
        return true;
      } catch {
        return false;
      }
    },
    setDispatchNextStart(enabled: boolean): boolean {
      if (typeof enabled !== 'boolean') return false;
      try {
        save({ ...stored, dispatchOnStart: enabled });
        return true;
      } catch {
        return false;
      }
    },
    partnerKey,
    /** Main-process only: decrypt a built-in provider's API key (DeepSeek balance check). */
    apiKey,
    setPartnerKey,
    prunePartnerKeys,
    views,
    detect,
    /** A program the user picked (a .cmd shim is resolved to its script). False if it can't be used. */
    setPath(id: ProviderId, path: string | null): boolean {
      if (!CLI_IDS.includes(id)) return false;
      if (path === null) {
        update(id, { path: undefined });
        return true;
      }
      let target = path;
      if (/\.cmd$/i.test(path)) {
        try {
          target = scriptFromShim(path, read(path)) ?? '';
        } catch {
          target = '';
        }
      }
      if (!target || !launchPath(id, target)) return false;
      // Store the selected entry so npm updates can move the native binary.
      update(id, { path: target });
      return true;
    },
    /** Save (or clear with null) the DeepSeek API key, encrypted. False when it can't be stored safely. */
    setApiKey(id: ProviderId, key: string | null): boolean {
      if (id !== 'deepseek') return false;
      if (key === null) {
        update(id, { apiKey: undefined });
        return true;
      }
      const k = key.trim();
      if (!API_KEY.test(k) || !opts.crypto.available()) return false;
      update(id, { apiKey: opts.crypto.encrypt(k).toString('base64') });
      return true;
    },
    /** Default model and effort from the partner page (team overrides travel with each run). */
    setDefaults(map: Partial<Record<ProviderId, { model?: string | null; effort?: string | null }>>): boolean {
      for (const [id, d] of Object.entries(map) as [ProviderId, { model?: string | null; effort?: string | null }][]) {
        if (!PROVIDER_IDS.includes(id) || !d) return false;
        if (d.model != null && !PROVIDER_MODEL.test(d.model)) return false;
        const allowed = id === 'codex' ? CODEX_EFFORTS : id === 'claude' ? CLAUDE_EFFORTS : EFFORTS;
        if (d.effort != null && !allowed.includes(d.effort)) return false;
      }
      let next = stored;
      for (const [id, d] of Object.entries(map) as [ProviderId, { model?: string | null; effort?: string | null }][]) {
        const cur = { ...(next[id] ?? {}) };
        if (d.model !== undefined) {
          if (d.model) cur.model = d.model;
          else delete cur.model;
        }
        if (d.effort !== undefined) {
          if (d.effort) cur.effort = d.effort;
          else delete cur.effort;
        }
        next = { ...next, [id]: cur };
      }
      stored = next;
      save();
      refresh();
      return true;
    },
  };
}

export type ProviderStore = ReturnType<typeof createProviderStore>;
