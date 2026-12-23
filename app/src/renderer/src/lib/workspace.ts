// S148 (#8 part 2): the global working folder and the per-team 「伙伴改文件」 permission.
// The main process keeps the root (workspace:info/pickFolder/setRoot); a team carries its own
// workspaceDir + filePolicy. The renderer reaches the bridge through the preload host; tests and
// the browser demo can replace it with setWorkspaceBridge / createDemoWorkspace.

import type { MessageKey } from '@/i18n/locales/zh-CN';
import { host } from '@/lib/host';

/** How partners may change files in a team's working folder: ask first, or edit directly (commands still ask). */
export type FilePolicy = 'ask' | 'auto-edit';

export interface WorkspaceRootInfo {
  /** The folder in effect now (custom root when valid, else the default; see fallback). */
  path: string;
  defaultPath: string;
  /** True when the user chose a custom root. */
  custom: boolean;
  /** True when the install folder can't be written and main fell back to another folder. */
  fallback: boolean;
}

export type WorkspaceResult<T> = { ok: true; data: T } | { ok: false; code: string };

export interface WorkspaceBridge {
  info(): Promise<WorkspaceResult<WorkspaceRootInfo>>;
  pickFolder(): Promise<WorkspaceResult<string | null>>;
  pickTeamFolder?(team: string | null, extra: boolean): Promise<WorkspaceResult<string | null>>;
  setRoot(dir: string | null): Promise<WorkspaceResult<WorkspaceRootInfo>>;
}

let override: WorkspaceBridge | null = null;

/** The main-process workspace bridge (preload `window.tellurion.workspace`); null in a plain browser. */
export function workspaceBridge(): WorkspaceBridge | null {
  if (override) return override;
  const ws = (host() as unknown as { workspace?: WorkspaceBridge } | undefined)?.workspace;
  return ws && typeof ws.info === 'function' ? ws : null;
}

/** Tests / browser preview: use this bridge instead of the preload one (null = back to the real one). */
export function setWorkspaceBridge(bridge: WorkspaceBridge | null): void {
  override = bridge;
}

/** A tiny in-memory bridge for the browser preview: same shapes as main, no disk access. */
export function createDemoWorkspace(options: { path?: string; defaultPath?: string; custom?: boolean; fallback?: boolean } = {}): WorkspaceBridge {
  const defaultPath = options.defaultPath ?? 'D:\\Tellurion\\workspace';
  let info: WorkspaceRootInfo = {
    path: options.path ?? defaultPath,
    defaultPath,
    custom: options.custom ?? (options.path !== undefined && options.path !== defaultPath),
    fallback: options.fallback ?? false,
  };
  return {
    info: async () => ({ ok: true, data: { ...info } }),
    pickFolder: async () => ({ ok: true, data: null }),
    setRoot: async (dir) => {
      if (dir === null || !dir.trim()) {
        info = { path: info.defaultPath, defaultPath: info.defaultPath, custom: false, fallback: false };
      } else {
        info = { path: dir, defaultPath: info.defaultPath, custom: dir !== info.defaultPath, fallback: false };
      }
      return { ok: true, data: { ...info } };
    },
  };
}

/** Codes main returns for a folder that can't be used (workspace:setRoot, svc:createTeam, svc:setTeamWorkspace). */
const WORKSPACE_ERROR_KEYS: Record<string, MessageKey> = {
  TEAM_BUSY: 'workspace.error.busy',
  WORKSPACE_DUPLICATE: 'workspace.error.duplicate',
  WORKSPACE_RESELECT: 'workspace.error.reselect',
  INVALID_DIR: 'workspace.error.invalid',
  INVALID: 'workspace.error.invalid',
  NOT_FOUND: 'workspace.error.notFound',
  NOT_DIR: 'workspace.error.notDir',
  SYSTEM_DIR: 'workspace.error.systemDir',
  NOT_WRITABLE: 'workspace.error.notWritable',
  STORAGE: 'workspace.error.storage',
};

/** One short line for a failed folder choice; unknown codes get the generic line. */
export function workspaceErrorKey(code: string): MessageKey {
  return WORKSPACE_ERROR_KEYS[code] ?? ('workspace.error.failed');
}

/** True when the failure was about the chosen folder (so the folder picker shows it, not a generic error). */
export function isWorkspaceErrorCode(code: string): boolean {
  return code in WORKSPACE_ERROR_KEYS;
}

/** Legacy conversations may have inherited a per-session scratch directory. */
export function isLegacyTempFolder(path: string): boolean {
  return /(?:^|[\\/])(?:claude|codex|gemini|aionui|antigravity|deepseek)-temp-[a-z0-9_-]+[\\/]?$/i.test(path) ||
    /[\\/]conversations[\\/]users[\\/].*[\\/](?:[a-z0-9_-]+-)?temp-[^\\/]+[\\/]?$/i.test(path);
}

/** Where a new team's folder is auto-created when nothing was picked; the root shows which separator this computer uses. */
export function autoFolderPath(root: string, teamName: string): string {
  return `${root.replace(/[\\/]+$/, '')}${root.startsWith('/') ? '/' : '\\'}${teamName}`;
}

/** The policy value a team carries (older services send nothing → 'ask'). */
export function teamFilePolicy(team: { filePolicy?: string } | null | undefined): FilePolicy {
  return team?.filePolicy === 'auto-edit' ? 'auto-edit' : 'ask';
}
