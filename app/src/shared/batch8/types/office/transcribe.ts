/**
 * Audio and video transcription ("录音和视频转文字"). See design/office-v1.md, section 2.
 * The main process splits the media with ffmpeg and sends each part to the configured
 * speech-to-text service through the backend's /api/stt.
 */

import type { ChatFileRef } from '../chatFile';

export type TranscribeStartRequest = {
  file: ChatFileRef;
  /** Required for project refs to resolve the authorized entry on the main side. */
  project_id?: string;
  /** When set, the composer of this conversation is pre-filled with the summary prompt afterwards. */
  conversation_id?: string;
  /**
   * Issued by `transcribe.prepare` after it looked at the file and the service.
   * Start refuses without it, or when the file or the service changed since.
   */
  token?: string;
};

/** Ask before uploading: the main process names the real destination and issues a short-lived token. */
export type TranscribePrepareResult =
  | {
      token: string;
      /** Where the audio will go, e.g. "OpenAI" or "Deepgram (stt.example.com)". */
      service: string;
    }
  | { error: TranscribeStartError };

export type TranscribeStartError =
  /** No speech-to-text service is set up in Settings > Voice input. */
  | 'no-stt'
  /** The file needs ffmpeg (video, or audio over the direct-upload limit) and none was found. */
  | 'need-ffmpeg'
  /** Not an audio or video file we can read. */
  | 'unsupported'
  /** No valid confirmation, or the file or service changed after the user confirmed. */
  | 'reconfirm';

export type TranscribeStartResult = { job_id: string } | { error: TranscribeStartError };

export type TranscribeStage = 'prepare' | 'transcribe' | 'write' | 'done' | 'error' | 'cancelled';

export type TranscribeProgress = {
  job_id: string;
  file: ChatFileRef;
  stage: TranscribeStage;
  /** Parts finished and total parts; both 0 before the split is known. */
  done: number;
  total: number;
  output?: ChatFileRef;
  /** Human-readable reason, set when stage is 'error'. */
  error?: string;
};

export type TranscribeFfmpegRequest = {
  /** Set to store a user-chosen ffmpeg path; omit to only look one up. Empty string clears it. */
  path?: string;
};

export type TranscribeFfmpegResult = {
  /** The ffmpeg that will be used, if any. */
  found?: string;
};
