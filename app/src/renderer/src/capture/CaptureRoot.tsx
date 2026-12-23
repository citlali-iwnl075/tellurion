// Hidden capture page (`?window=remote-capture`, main/remoteCapture.ts). It renders no UI: it only
// produces one video track and reports started / stopped / error to the main process, and stops
// when main sends the stop command (or when the track ends on its own).

import { useEffect } from 'react';
import { captureBridge, captureSourceMode } from './bridge';
import { grabber } from './grab';

const SYNTHETIC_WIDTH = 640;
const SYNTHETIC_HEIGHT = 360;
const SYNTHETIC_FPS = 10;
const SYNTHETIC_PAINT_MS = 250;
const MAX_ERROR_CHARS = 200;

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : 'CAPTURE_ERROR';
  const text = raw.trim() || 'CAPTURE_ERROR';
  return text.length > MAX_ERROR_CHARS ? text.slice(0, MAX_ERROR_CHARS) : text;
}

export function CaptureRoot(): null {
  useEffect(() => {
    const bridge = captureBridge();
    if (!bridge) return;

    let stopped = false;
    let stream: MediaStream | null = null;
    let paint: ReturnType<typeof setInterval> | null = null;
    let unsubscribe: () => void = () => {};
    let shots: ReturnType<typeof grabber> | null = null;

    const report = (call: () => Promise<unknown>): void => {
      try {
        const result = call();
        if (result && typeof result.then === 'function') result.then(undefined, () => {});
      } catch {
        /* main is gone; nothing else to report to */
      }
    };

    const releaseTracks = (held: MediaStream) => {
      for (const track of held.getTracks()) {
        try { track.stop(); } catch { /* still release all other tracks */ }
      }
    };
    const stopTracks = (): void => {
      if (paint !== null) {
        clearInterval(paint);
        paint = null;
      }
      shots?.stop();
      shots = null;
      const held = stream;
      stream = null;
      if (!held) return;
      try {
        releaseTracks(held);
      } catch {
        /* keep going */
      }
    };

    const finish = (outcome: 'stopped' | 'error', detail?: string): void => {
      if (stopped) return;
      stopped = true;
      stopTracks();
      try {
        unsubscribe();
      } catch {
        /* ignore */
      }
      if (outcome === 'error') report(() => bridge.error(detail ?? 'CAPTURE_ERROR'));
      else report(() => bridge.stopped());
    };

    try {
      unsubscribe = bridge.onStop(() => finish('stopped'));
      if (typeof unsubscribe !== 'function') throw Error('NO_STOP_LISTENER');
    } catch {
      finish('error', 'NO_STOP_LISTENER');
      return;
    }

    const adopt = (next: MediaStream): void => {
      if (stopped) {
        try {
          releaseTracks(next);
        } catch {
          /* ignore */
        }
        return;
      }
      stream = next;
      const track = next.getVideoTracks()[0];
      if (!track || track.readyState === 'ended') {
        finish('error', 'NO_VIDEO_TRACK');
        return;
      }
      try {
        track.addEventListener('ended', () => finish('stopped'));
      } catch {
        finish('error', 'NO_TRACK_LISTENER');
        return;
      }
      shots = grabber(bridge, next);
      void bridge.started().then((reply) => {
        if ((reply as {ok?: boolean} | null)?.ok !== true) finish('error', 'START_REFUSED');
      }).catch(() => finish('error', 'START_REFUSED'));
    };

    const startSynthetic = (): void => {
      const canvas = document.createElement('canvas');
      canvas.width = SYNTHETIC_WIDTH;
      canvas.height = SYNTHETIC_HEIGHT;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        finish('error', 'NO_CANVAS_CONTEXT');
        return;
      }
      let frame = 0;
      const draw = (): void => {
        frame += 1;
        ctx.fillStyle = '#101820';
        ctx.fillRect(0, 0, SYNTHETIC_WIDTH, SYNTHETIC_HEIGHT);
        ctx.fillStyle = '#5ad1ff';
        ctx.fillRect((frame * 16) % SYNTHETIC_WIDTH, 110, 140, 140);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(`synthetic ${frame}`, 16, 28);
      };
      draw();
      const capture = (canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream;
      if (typeof capture !== 'function') {
        finish('error', 'NO_CAPTURE_STREAM');
        return;
      }
      const captured = capture.call(canvas, SYNTHETIC_FPS);
      if (!captured || typeof captured.getVideoTracks !== 'function') {
        finish('error', 'NO_CAPTURE_STREAM');
        return;
      }
      paint = setInterval(draw, SYNTHETIC_PAINT_MS);
      adopt(captured);
    };

    const start = (): void => {
      if (stopped) return;
      try {
        const mode = captureSourceMode();
        if (mode === 'synthetic') {
          startSynthetic();
          return;
        }
        if (mode !== 'screen') return finish('error', 'INVALID_SOURCE');
        const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
        if (!media || typeof media.getDisplayMedia !== 'function') {
          finish('error', 'NO_DISPLAY_MEDIA');
          return;
        }
        media.getDisplayMedia({ video: true, audio: false }).then(adopt).catch((error: unknown) => finish('error', errorText(error)));
      } catch (error) {
        finish('error', errorText(error));
      }
    };

    // Deferred one tick so React StrictMode's dev double-mount only starts capture once.
    const timer = setTimeout(start, 0);

    return () => {
      clearTimeout(timer);
      stopped = true;
      stopTracks();
      try {
        unsubscribe();
      } catch {
        /* ignore */
      }
    };
  }, []);

  return null;
}
