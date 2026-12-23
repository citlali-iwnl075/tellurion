import { afterEach, expect, it, vi } from 'vitest';
import { grabber } from '@/capture/grab';
import { SCREEN_BYTES } from '../src/shared/phone/screen';

afterEach(() => vi.restoreAllMocks());

function page(sizeOf: (width: number, quality: number) => number) {
  let ask: (q: { id: number; width: number }) => void = () => {};
  const off = vi.fn();
  const frame = vi.fn(async () => ({ ok: true }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(3200);
  vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(2000);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb, _type, quality) {
    const size = sizeOf(this.width, quality as number);
    cb({ size, arrayBuffer: async () => new ArrayBuffer(8) } as Blob);
  });
  const shots = grabber({ onGrab: (cb: typeof ask) => { ask = cb; return off; }, frame } as never, {} as MediaStream);
  return { shots, frame, off, ask: async (id: number, width: number) => { ask({ id, width }); await new Promise(r => { setTimeout(r, 0); }); } };
}

it('S407: scales to the width the phone wants and shrinks a picture that would not fit', async () => {
  const p = page(() => 1000);
  await p.ask(1, 800);
  expect(p.frame).toHaveBeenLastCalledWith(1, expect.any(Uint8Array), 800, 500);
  vi.restoreAllMocks();
  const dense = page((width) => (width > 1200 ? SCREEN_BYTES + 1 : SCREEN_BYTES));
  await dense.ask(2, 1600);
  expect(dense.frame).toHaveBeenCalledTimes(1);
  expect(dense.frame).toHaveBeenLastCalledWith(2, expect.any(Uint8Array), 1200, 750);
});

it('S407: draws nothing after it stopped', async () => {
  const p = page(() => 1000);
  p.shots.stop();
  await p.ask(1, 800);
  expect(p.frame).not.toHaveBeenCalled();
  expect(p.off).toHaveBeenCalledTimes(1);
});
