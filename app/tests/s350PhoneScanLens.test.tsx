import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PhoneScan } from '@/mobile/PhoneScan';
import { chooseLens, pickMainRearLens, rearLensOptions, videoInputOptions } from '@/mobile/cameraLens';

// S350 手机扫码默认用主镜头：用假的 mediaDevices 证明会挑主镜头、排除长焦/广角、
// 用 deviceId exact 重新开流并关掉先前的流、支持「换镜头」轮换与 localStorage 记忆、zoom 压到最小。

const LENS_KEY = 'tellurion.phone.scanLens.v1';

const device = (deviceId: string, label: string) => ({ kind: 'videoinput', deviceId, label });

type ZoomCap = { min: number; max: number; step: number };

const sharp = { width: { ideal: 1920 }, height: { ideal: 1080 } };
function streamFor(deviceId: string, zoom?: ZoomCap) {
  const track = {
    stop: vi.fn(),
    applyConstraints: vi.fn(async () => {}),
    getCapabilities: () => (zoom ? { zoom } : {}),
    getSettings: () => ({ deviceId }),
  };
  return { deviceId, track, getTracks: () => [track], getVideoTracks: () => [track] };
}

function fakeMedia(
  devices: Array<{ kind?: string; deviceId: string; label: string }>,
  opts: { firstDevice?: string; zoom?: ZoomCap; failExact?: boolean } = {},
) {
  const streams: Array<ReturnType<typeof streamFor>> = [];
  const getUserMedia = vi.fn(async (constraints: { video?: { deviceId?: { exact?: string } } }) => {
    const exact = constraints?.video?.deviceId?.exact;
    if (exact && opts.failExact) throw new Error('OverconstrainedError');
    const deviceId = exact ?? opts.firstDevice ?? 'first';
    const stream = streamFor(deviceId, opts.zoom);
    streams.push(stream);
    return stream;
  });
  const enumerateDevices = vi.fn(async () => devices);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices } });
  return { getUserMedia, enumerateDevices, streams };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
  } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

async function startScan(locale: 'zh-CN' | 'en' = 'zh-CN') {
  render(<PhoneScan locale={locale} disabled={false} onRead={vi.fn()} />);
  await act(async () => { fireEvent.click(screen.getByText(locale === 'zh-CN' ? '扫描电脑上的二维码' : 'Scan QR code on computer')); });
}

describe('S350 cameraLens', () => {
  it('picks the main rear camera2 lens and ignores the front one', () => {
    const choice = chooseLens([
      device('front', 'camera2 0, facing front'),
      device('back2', 'camera2 2, facing back'),
      device('back1', 'camera2 1, facing back'),
      device('back0', 'camera2 0, facing back'),
    ]);
    expect(choice.lens?.deviceId).toBe('back0');
    expect(choice.rear.map(lens => lens.deviceId)).toEqual(['back2', 'back1', 'back0']);
  });

  it('excludes telephoto / ultra wide / zoom / macro labels', () => {
    const choice = chooseLens([
      device('tele', 'Back Telephoto Camera'),
      device('uw', 'Back Ultra Wide Camera'),
      device('zoom', 'Back Zoom Camera'),
      device('macro', 'Back Macro Camera'),
      device('main', 'Back Camera'),
    ]);
    expect(choice.lens?.deviceId).toBe('main');
  });

  it('understands Chinese rear labels and excludes 长焦/广角/微距', () => {
    const choice = chooseLens([
      device('t', '后置长焦镜头'),
      device('w', '背面广角镜头'),
      device('m', '背面微距镜头'),
      device('main', '背面主摄'),
      device('front', '前置摄像头'),
    ]);
    expect(choice.lens?.deviceId).toBe('main');
    expect(choice.rear.map(lens => lens.deviceId)).toEqual(['t', 'w', 'm', 'main']);
  });

  it('prefers ", facing back" when there is no camera2 number', () => {
    const choice = chooseLens([
      device('a', 'Back Camera A'),
      device('b', 'Back Camera, facing back'),
    ]);
    expect(choice.lens?.deviceId).toBe('b');
  });

  it('falls back to the first rear lens when nothing else decides', () => {
    expect(pickMainRearLens([{ deviceId: 'r1', label: 'Rear Camera One' }, { deviceId: 'r2', label: 'Rear Camera Two' }])?.deviceId).toBe('r1');
  });

  it('falls back to the first videoinput when every label is empty', () => {
    const choice = chooseLens([
      { kind: 'videoinput', deviceId: 'v1', label: '' },
      { kind: 'videoinput', deviceId: 'v2', label: '' },
    ]);
    expect(choice.lens?.deviceId).toBe('v1');
    expect(choice.rear).toEqual([]);
  });

  it('keeps a lone rear lens', () => {
    const choice = chooseLens([device('only', 'camera2 0, facing back'), device('front', 'camera2 1, facing front')]);
    expect(choice.lens?.deviceId).toBe('only');
    expect(choice.rear).toHaveLength(1);
  });

  it('falls back to the rear list when every rear label is excluded', () => {
    const choice = chooseLens([device('tele', 'Back Telephoto Camera'), device('uw', 'Back Ultra Wide Camera')]);
    expect(choice.lens?.deviceId).toBe('tele');
  });

  it('ignores non videoinput devices and missing deviceIds', () => {
    const all = videoInputOptions([
      { kind: 'audioinput', deviceId: 'mic', label: 'Mic' },
      { kind: 'videoinput', deviceId: '', label: 'back' },
      { kind: 'videoinput', deviceId: 'cam', label: 'cam' },
    ]);
    expect(all).toEqual([{ deviceId: 'cam', label: 'cam' }]);
    expect(rearLensOptions(all)).toEqual([]);
  });
});

describe('S350 PhoneScan lens selection', () => {
  it('starts with facingMode, reopens the main rear lens with deviceId exact, stops the first stream and zooms out', async () => {
    // The smallest zoom is the ultra wide lens; scanning must start at 1x.
    const zoom = { min: 0.6, max: 8, step: 0.1 };
    const media = fakeMedia([
      device('front', 'camera2 1, facing front'),
      device('back-tele', 'camera2 2, facing back'),
      device('back-wide', 'Back Ultra Wide Camera'),
      device('back-main', 'camera2 0, facing back'),
    ], { firstDevice: 'back-tele', zoom });

    await startScan();

    expect(media.getUserMedia.mock.calls.map(([constraints]) => constraints)).toEqual([
      { video: { facingMode: { ideal: 'environment' }, ...sharp }, audio: false },
      { video: { deviceId: { exact: 'back-main' }, ...sharp }, audio: false },
    ]);
    expect(media.streams).toHaveLength(2);
    expect(media.streams[0]!.track.stop).toHaveBeenCalledOnce();
    expect(media.streams[1]!.track.stop).not.toHaveBeenCalled();
    const video = document.querySelector('video') as HTMLVideoElement;
    expect(video.srcObject).toBe(media.streams[1]);
    expect(media.streams[1]!.track.applyConstraints).toHaveBeenCalledWith({ advanced: [{ zoom: 1 }] });
    expect(screen.getByText('换镜头')).toBeTruthy();
  });

  it('does not reopen or show the switch button with a single rear lens, and skips zoom when the track has no zoom capability', async () => {
    const media = fakeMedia([
      device('back-0', 'camera2 0, facing back'),
      device('front', 'camera2 1, facing front'),
    ], { firstDevice: 'front-picked-by-browser' });

    await startScan();

    expect(media.getUserMedia.mock.calls.map(([constraints]) => constraints)).toEqual([
      { video: { facingMode: { ideal: 'environment' }, ...sharp }, audio: false },
      { video: { deviceId: { exact: 'back-0' }, ...sharp }, audio: false },
    ]);
    expect(media.streams[1]!.track.applyConstraints).not.toHaveBeenCalled();
    expect(screen.queryByText('换镜头')).toBeNull();
  });

  it('does not reopen when the first stream is already the main lens', async () => {
    const media = fakeMedia([
      device('back-main', 'camera2 0, facing back'),
      device('back-2', 'camera2 2, facing back'),
    ], { firstDevice: 'back-main' });

    await startScan();

    expect(media.getUserMedia).toHaveBeenCalledTimes(1);
    expect(media.streams).toHaveLength(1);
    expect(media.streams[0]!.track.stop).not.toHaveBeenCalled();
    expect((document.querySelector('video') as HTMLVideoElement).srcObject).toBe(media.streams[0]);
    expect(screen.getByText('换镜头')).toBeTruthy();
  });

  it('uses the first videoinput when every label is empty', async () => {
    const media = fakeMedia([
      { kind: 'videoinput', deviceId: 'cam-a', label: '' },
      { kind: 'videoinput', deviceId: 'cam-b', label: '' },
    ], { firstDevice: 'cam-b' });

    await startScan();

    expect(media.getUserMedia.mock.calls.map(([constraints]) => constraints)).toEqual([
      { video: { facingMode: { ideal: 'environment' }, ...sharp }, audio: false },
      { video: { deviceId: { exact: 'cam-a' }, ...sharp }, audio: false },
    ]);
    expect(screen.queryByText('换镜头')).toBeNull();
  });

  it('keeps the first stream if reopening the chosen lens fails', async () => {
    const media = fakeMedia([
      device('back-main', 'camera2 0, facing back'),
      device('back-tele', 'camera2 2, facing back'),
    ], { firstDevice: 'back-tele', failExact: true });

    await startScan();

    expect(media.getUserMedia).toHaveBeenCalledTimes(2);
    expect(media.streams).toHaveLength(1);
    expect(media.streams[0]!.track.stop).not.toHaveBeenCalled();
    expect((document.querySelector('video') as HTMLVideoElement).srcObject).toBe(media.streams[0]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cycles rear lenses with the switch button and remembers the chosen lens', async () => {
    const media = fakeMedia([
      device('front', 'camera2 3, facing front'),
      device('back-0', 'camera2 0, facing back'),
      device('back-1', 'camera2 1, facing back'),
      device('back-2', 'camera2 2, facing back'),
    ], { firstDevice: 'back-0' });

    await startScan();
    expect(media.getUserMedia).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LENS_KEY)).toBeNull();

    await act(async () => { fireEvent.click(screen.getByText('换镜头')); });
    expect(media.getUserMedia.mock.calls[1]![0]).toEqual({ video: { deviceId: { exact: 'back-1' }, ...sharp }, audio: false });
    expect(media.streams[0]!.track.stop).toHaveBeenCalledOnce();
    expect((document.querySelector('video') as HTMLVideoElement).srcObject).toBe(media.streams[1]);
    expect(localStorage.getItem(LENS_KEY)).toBe('back-1');

    await act(async () => { fireEvent.click(screen.getByText('换镜头')); });
    expect(media.getUserMedia.mock.calls[2]![0]).toEqual({ video: { deviceId: { exact: 'back-2' }, ...sharp }, audio: false });
    expect(localStorage.getItem(LENS_KEY)).toBe('back-2');

    await act(async () => { fireEvent.click(screen.getByText('换镜头')); });
    expect(media.getUserMedia.mock.calls[3]![0]).toEqual({ video: { deviceId: { exact: 'back-0' }, ...sharp }, audio: false });
    expect(localStorage.getItem(LENS_KEY)).toBe('back-0');

    // 轮换只会在后镜头之间，不会轮到前置摄像头。
    const exacts = media.getUserMedia.mock.calls.slice(1).map(([c]) => c?.video?.deviceId?.exact);
    expect(exacts).toEqual(['back-1', 'back-2', 'back-0']);
  });

  it('opens the lens remembered in localStorage instead of the default main lens', async () => {
    localStorage.setItem(LENS_KEY, 'back-2');
    const media = fakeMedia([
      device('back-0', 'camera2 0, facing back'),
      device('back-1', 'camera2 1, facing back'),
      device('back-2', 'camera2 2, facing back'),
    ], { firstDevice: 'back-0' });

    await startScan();

    expect(media.getUserMedia.mock.calls[1]![0]).toEqual({ video: { deviceId: { exact: 'back-2' }, ...sharp }, audio: false });
    expect(media.streams[0]!.track.stop).toHaveBeenCalledOnce();
  });

  it('ignores a stale remembered lens and falls back to the main lens', async () => {
    localStorage.setItem(LENS_KEY, 'gone');
    const media = fakeMedia([
      device('back-0', 'camera2 0, facing back'),
      device('back-1', 'camera2 1, facing back'),
    ], { firstDevice: 'back-1' });

    await startScan();

    expect(media.getUserMedia.mock.calls[1]![0]).toEqual({ video: { deviceId: { exact: 'back-0' }, ...sharp }, audio: false });
  });

  it('shows the switch button label in English locale', async () => {
    fakeMedia([
      device('back-0', 'camera2 0, facing back'),
      device('back-1', 'camera2 1, facing back'),
    ], { firstDevice: 'back-0' });

    await startScan('en');

    expect(screen.getByText('Switch camera')).toBeTruthy();
  });
});
