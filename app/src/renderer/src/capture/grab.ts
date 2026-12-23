import { SCREEN_BYTES } from '../../../shared/phone/screen';
import type { CaptureBridge } from './bridge';

/** A screen full of small text does not fit at full size: lower the quality once, then the size. */
const STEPS = [[1, 0.62], [1, 0.45], [0.75, 0.5], [0.55, 0.45], [0.4, 0.4]] as const;
const READY_MS = 1000;

/** S407: draws the current screen into one JPEG when main asks. Nothing is drawn in between. */
export function grabber(bridge: CaptureBridge, stream: MediaStream) {
  if (!bridge.onGrab || !bridge.frame) return { stop() {} };
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = stream;
  void Promise.resolve(video.play()).catch(() => {});
  const canvas = document.createElement('canvas');
  let stopped = false;
  const off = bridge.onGrab(({ id, width }) => {
    void (async () => {
      if (!video.videoWidth) await new Promise((r) => {
        video.addEventListener('loadeddata', r, { once: true });
        setTimeout(r, READY_MS);
      });
      const { videoWidth: w, videoHeight: h } = video;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (stopped || !w || !h || !ctx) return;
      for (const [part, quality] of STEPS) {
        const scale = Math.min(1, width / w) * part;
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', quality));
        if (stopped || !blob) return;
        if (blob.size > SCREEN_BYTES) continue;
        await bridge.frame!(id, new Uint8Array(await blob.arrayBuffer()), canvas.width, canvas.height);
        return;
      }
    })().catch(() => {}); // no answer: main gives up on this picture and may ask again
  });
  return {
    stop() {
      stopped = true;
      off();
      video.srcObject = null;
      canvas.width = canvas.height = 0;
    },
  };
}
