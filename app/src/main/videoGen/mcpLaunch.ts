import { validId } from '../../shared/appTools/tool';
import { videoGenConfigFrom } from '../../shared/videoGen/config';
import { VideoGenError } from '../../shared/videoGen/core';
import { VIDEO_WAIT_MS, parseVideoAction } from '../../shared/videoGen/tool';
import { createRunBroker, type RunBrokerPaths, type ToolResult } from '../runBroker';
import type { VideoJobs, VideoRun } from './jobs';
import type { VideoKeyStore } from './keyStore';
import type { VideoSettingsStore } from './settingsStore';

export interface VideoToolsOptions extends RunBrokerPaths {
  jobs: Pick<VideoJobs, 'make' | 'status' | 'recent'>;
  settings: Pick<VideoSettingsStore, 'read'>;
  keys: Pick<VideoKeyStore, 'has'>;
  waitMs?: number;
}

export function createVideoToolsDelivery(options: VideoToolsOptions) {
  const broker = createRunBroker(options, 'videoGenMcp.js');
  const waitMs = options.waitMs ?? VIDEO_WAIT_MS;
  /** Only for runs in a team folder: a private chat's folder is deleted with the run. */
  async function launch(run: VideoRun, enabled: () => Promise<boolean>) {
    if (!validId(run.runId) || !validId(run.channelId) || !validId(run.partnerId)) return null;
    const settings = await options.settings.read();
    if (!settings.ok || !settings.data.vendor || !videoGenConfigFrom(settings.data, 'ready-check')) return null;
    if (!await options.keys.has(settings.data.vendor) || !await enabled()) return null;
    return broker.launch(run.cwd, over => async (name, args): Promise<ToolResult> => {
      const action = parseVideoAction(name, args);
      if (!action) return { ok: false, code: 'INVALID' };
      if (action.name === 'video_status') {
        if (!action.id) return { ok: true, data: { videos: await options.jobs.recent(run) } };
        const job = await options.jobs.status(run, action.id, waitMs, over);
        return job ? { ok: true, data: job } : { ok: false, code: 'NOT_FOUND' };
      }
      if (!await enabled()) return { ok: false, code: 'FORBIDDEN' };
      try {
        return { ok: true, data: await options.jobs.make(run, action.request, waitMs, over) };
      } catch (e) {
        // These texts are ours, never the provider's.
        if (e instanceof VideoGenError) return { ok: false, code: e.message };
        throw e;
      }
    });
  }
  return { launch, dispose: broker.dispose };
}

export type VideoToolsDelivery = ReturnType<typeof createVideoToolsDelivery>;
