// S195 (#56): launch description for the standalone `tellurion_image_gen` MCP stdio server
// and the delivery object `toolDelivery` asks before handing the server to a run.
//
// The child process env carries ONLY: ELECTRON_RUN_AS_NODE, the loopback broker URL and a
// random per-run token bound to the run's cwd. The API key stays in the main process.
import { join } from 'node:path';
import { ELECTRON_RUN_AS_NODE_ENV } from '../knowledge/mcpLaunch';
import { localPath } from '../knowledge/paths';
import { imageGenConfigFrom } from '../../shared/imageGen/config';
import { createImageGenBroker, type ImageGenBroker } from './broker';
import { createImageKeyStore, type ImageKeyStore } from './keyStore';
import { createImageSettingsStore, type ImageSettingsStore } from './settingsStore';
import { IMAGE_GEN_BROKER_ENV, IMAGE_GEN_TOKEN_ENV } from './mcpStdio';

// MCP server name lives in shared/imageGen/tool.ts (no electron import); re-exported here.
export { IMAGE_GEN_MCP_SERVER_NAME } from '../../shared/imageGen/tool';

/** Bundled script location, relative to appPath in development. */
export const IMAGE_GEN_DEV_SCRIPT_PATH = join('out', 'main', 'imageGenMcp.js');

/** Bundled script location, relative to resourcesPath when packaged (extraResources). */
export const IMAGE_GEN_PACKAGED_SCRIPT_PATH = join('mcp', 'imageGenMcp.js');

export interface ImageGenMcpLaunchOptions {
  isPackaged: boolean;
  /** Full path of Tellurion.exe (packaged) or electron.exe (development). */
  execPath: string;
  /** process.resourcesPath (packaged only). */
  resourcesPath: string;
  /** app.getAppPath() (development only). */
  appPath: string;
  /** Loopback broker base URL (`http://127.0.0.1:<port>`). */
  brokerUrl: string;
  /** Random per-run broker token (NOT the API key). */
  token: string;
}

export interface ImageGenMcpLaunchConfig {
  command: string;
  args: string[];
  /** Only these three variables; never the full process.env, never the API key. */
  env: {
    ELECTRON_RUN_AS_NODE: string;
    TELLURION_IMAGE_GEN_BROKER: string;
    TELLURION_IMAGE_GEN_TOKEN: string;
  };
}

const BROKER_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const TOKEN_RE = /^\S{16,256}$/;

export function imageGenMcpLaunch(options: ImageGenMcpLaunchOptions): ImageGenMcpLaunchConfig {
  if (typeof options !== 'object' || options === null) throw new TypeError('options must be an object');
  if (typeof options.execPath !== 'string' || options.execPath.length === 0) {
    throw new TypeError('execPath must be a non-empty string');
  }
  if (options.isPackaged) {
    if (typeof options.resourcesPath !== 'string' || options.resourcesPath.length === 0) {
      throw new TypeError('resourcesPath must be a non-empty string when packaged');
    }
  } else if (typeof options.appPath !== 'string' || options.appPath.length === 0) {
    throw new TypeError('appPath must be a non-empty string in development');
  }
  if (typeof options.brokerUrl !== 'string' || !BROKER_URL_RE.test(options.brokerUrl)) {
    throw new TypeError('brokerUrl must be a loopback http://127.0.0.1:<port> URL');
  }
  if (typeof options.token !== 'string' || !TOKEN_RE.test(options.token)) {
    throw new TypeError('token must be a non-empty opaque string');
  }

  const scriptPath = options.isPackaged
    ? join(options.resourcesPath, IMAGE_GEN_PACKAGED_SCRIPT_PATH)
    : join(options.appPath, IMAGE_GEN_DEV_SCRIPT_PATH);

  return {
    command: options.execPath,
    args: [scriptPath],
    env: {
      [ELECTRON_RUN_AS_NODE_ENV]: '1',
      [IMAGE_GEN_BROKER_ENV]: options.brokerUrl,
      [IMAGE_GEN_TOKEN_ENV]: options.token,
    },
  };
}

/** What `toolDelivery` needs from image generation (S195): one gated launch per run. */
export interface ImageGenMcpDelivery {
  /**
   * Resolve the run's MCP launch config only while image generation is enabled with
   * complete settings and a stored key; otherwise null (server is not delivered).
   */
  launch(cwd: string): Promise<ImageGenMcpLaunchConfig | null>;
  dispose(): Promise<void>;
}

export interface ImageGenMcpDeliveryOptions {
  userDataPath: string;
  isPackaged: boolean;
  execPath: string;
  resourcesPath: string;
  appPath: string;
  /** Defaults to a fresh broker for `userDataPath`. */
  broker?: Pick<ImageGenBroker, 'start' | 'issue' | 'dispose'>;
  /** Defaults to `createImageSettingsStore({ userDataPath })`. */
  settingsStore?: Pick<ImageSettingsStore, 'read'>;
  /** Defaults to `createImageKeyStore({ userDataPath })`. */
  keyStore?: Pick<ImageKeyStore, 'has'>;
}

export function createImageGenMcpDelivery(options: ImageGenMcpDeliveryOptions): ImageGenMcpDelivery {
  if (typeof options !== 'object' || options === null) throw new TypeError('options must be an object');
  if (typeof options.userDataPath !== 'string' || !localPath(options.userDataPath)) {
    throw new TypeError('userDataPath must be an absolute local path');
  }
  const broker = options.broker ?? createImageGenBroker({ userDataPath: options.userDataPath });
  const settings = options.settingsStore ?? createImageSettingsStore({ userDataPath: options.userDataPath });
  const keys = options.keyStore ?? createImageKeyStore({ userDataPath: options.userDataPath });

  return {
    async launch(cwd: string): Promise<ImageGenMcpLaunchConfig | null> {
      if (typeof cwd !== 'string' || !cwd.trim() || !localPath(cwd)) return null;
      let st: Awaited<ReturnType<ImageSettingsStore['read']>>;
      try {
        st = await settings.read();
      } catch {
        return null;
      }
      if (!st.ok || !st.data.enabled || !st.data.vendor || !st.data.model || !st.data.origin) return null;
      if (!imageGenConfigFrom(st.data, 'ready-check')) return null;
      let hasKey = false;
      try {
        hasKey = await keys.has(st.data.vendor);
      } catch {
        return null;
      }
      if (!hasKey) return null;

      let brokerUrl: string;
      try {
        brokerUrl = await broker.start();
      } catch {
        return null;
      }
      const token = broker.issue(cwd);
      return imageGenMcpLaunch({
        isPackaged: options.isPackaged,
        execPath: options.execPath,
        resourcesPath: options.resourcesPath,
        appPath: options.appPath,
        brokerUrl,
        token,
      });
    },
    async dispose(): Promise<void> {
      await broker.dispose();
    },
  };
}
