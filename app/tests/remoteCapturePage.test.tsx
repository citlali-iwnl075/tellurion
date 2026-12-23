import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { CaptureRoot } from '@/capture/CaptureRoot';
import { setCaptureBridge, type CaptureBridge } from '@/capture/bridge';

// The hidden capture page renders no UI: it only produces a track and reports started / stopped /
// error through the bridge. Screen capture is faked here; the synthetic source draws a canvas.

interface FakeTrack {
  stops: number;
  stop(): void;
  addEventListener(event: string, cb: () => void): void;
  emit(event: string): void;
}

function fakeTrack(): FakeTrack {
  const listeners = new Map<string, Array<() => void>>();
  return {
    stops: 0,
    stop() {
      this.stops += 1;
    },
    addEventListener(event, cb) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    },
    emit(event) {
      for (const cb of [...(listeners.get(event) ?? [])]) cb();
    },
  };
}

function fakeStream(track: FakeTrack | null = fakeTrack()): MediaStream {
  const tracks = track ? [track] : [];
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks,
  } as unknown as MediaStream;
}

function fakeBridge() {
  let stop: () => void = () => {};
  const bridge = {
    started: vi.fn(async () => ({ ok: true })),
    stopped: vi.fn(async () => ({ ok: true })),
    error: vi.fn(async (_message: string) => ({ ok: true })),
    onStop: vi.fn((cb: () => void) => {
      stop = cb;
      return () => {
        stop = () => {};
      };
    }),
  };
  setCaptureBridge(bridge as unknown as CaptureBridge);
  return { bridge, stop: () => act(() => stop()) };
}

const canvasCtx = { fillStyle: '', fillRect: vi.fn(), fillText: vi.fn() };
const originalCapture = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'captureStream');
const originalMedia = Object.getOwnPropertyDescriptor(Navigator.prototype, 'mediaDevices');

function installCanvas(capture: unknown): ReturnType<typeof vi.fn> {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(canvasCtx as unknown as CanvasRenderingContext2D);
  const spy = vi.fn(() => capture);
  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', { configurable: true, value: spy });
  return spy;
}

function installMedia(media: unknown): void {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: media });
}

const advance = async (ms = 1): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe('远程采集页 (S22)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    canvasCtx.fillRect.mockClear();
    canvasCtx.fillText.mockClear();
    history.replaceState(null, '', '/?window=remote-capture&source=synthetic');
  });

  afterEach(() => {
    cleanup();
    setCaptureBridge(undefined);
    vi.restoreAllMocks();
    if (originalCapture) Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', originalCapture);
    else delete (HTMLCanvasElement.prototype as unknown as { captureStream?: unknown }).captureStream;
    if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia);
    else delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
    vi.useRealTimers();
  });

  it('never falls back to a screen for an invalid source',async()=>{
    history.replaceState(null,'','/?window=remote-capture&source=bad');
    const getDisplayMedia = vi.fn();
    installMedia({getDisplayMedia});
    const {bridge}=fakeBridge();
    render(<CaptureRoot />);
    await advance();
    expect(bridge.error).toHaveBeenCalledWith('INVALID_SOURCE');
    expect(getDisplayMedia).not.toHaveBeenCalled();
  });

  it('stops when main refuses to acknowledge the new stream', async () => {
    const track = fakeTrack();
    installCanvas(fakeStream(track));
    const {bridge} = fakeBridge();
    bridge.started.mockResolvedValue({ok:false});
    render(<CaptureRoot />);
    await advance();
    expect(track.stops).toBe(1);
    expect(bridge.error).toHaveBeenCalled();
  });

  it('does not begin when the stop listener cannot be installed', async () => {
    const capture = installCanvas(fakeStream());
    const {bridge} = fakeBridge();
    bridge.onStop.mockImplementation(()=>{throw Error('offline');});
    render(<CaptureRoot />);
    await advance();
    expect(capture).not.toHaveBeenCalled();
    expect(bridge.error).toHaveBeenCalled();
  });

  it('synthetic source: one canvas stream, reports started, stops tracks on the stop command exactly once', async () => {
    const track = fakeTrack();
    const capture = installCanvas(fakeStream(track));
    const { bridge, stop } = fakeBridge();
    render(<CaptureRoot />);
    await advance();

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(10);
    expect(bridge.started).toHaveBeenCalledTimes(1);
    expect(bridge.onStop).toHaveBeenCalledTimes(1);
    expect(track.stops).toBe(0);
    // No UI at all.
    expect(document.body.textContent).toBe('');

    // The page keeps painting the synthetic canvas frames while capturing.
    const painted = canvasCtx.fillRect.mock.calls.length;
    await advance(500);
    expect(canvasCtx.fillRect.mock.calls.length).toBeGreaterThan(painted);

    stop();
    await advance(0);
    expect(track.stops).toBe(1);
    expect(bridge.stopped).toHaveBeenCalledTimes(1);
    expect(bridge.error).not.toHaveBeenCalled();

    // Repeated stop / ended events change nothing.
    stop();
    await advance(0);
    expect(bridge.stopped).toHaveBeenCalledTimes(1);
    // The paint timer is cleared with the capture.
    const afterStop = canvasCtx.fillRect.mock.calls.length;
    await advance(1000);
    expect(canvasCtx.fillRect.mock.calls.length).toBe(afterStop);
  });

  it('synthetic source: the track ending on its own reports stopped and stops the tracks', async () => {
    const track = fakeTrack();
    installCanvas(fakeStream(track));
    const { bridge } = fakeBridge();
    render(<CaptureRoot />);
    await advance();
    expect(bridge.started).toHaveBeenCalledTimes(1);

    track.emit('ended');
    await advance(0);
    expect(track.stops).toBe(1);
    expect(bridge.stopped).toHaveBeenCalledTimes(1);
  });

  it('synthetic source: missing captureStream / missing context / missing video track report an error', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(canvasCtx as unknown as CanvasRenderingContext2D);
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', { configurable: true, value: undefined });
    let { bridge } = fakeBridge();
    const first = render(<CaptureRoot />);
    await advance();
    expect(bridge.error).toHaveBeenCalledWith('NO_CAPTURE_STREAM');
    expect(bridge.started).not.toHaveBeenCalled();
    first.unmount();
    vi.restoreAllMocks();

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    bridge = fakeBridge().bridge;
    const second = render(<CaptureRoot />);
    await advance();
    expect(bridge.error).toHaveBeenCalledWith('NO_CANVAS_CONTEXT');
    second.unmount();
    vi.restoreAllMocks();

    installCanvas(fakeStream(null));
    bridge = fakeBridge().bridge;
    render(<CaptureRoot />);
    await advance();
    expect(bridge.error).toHaveBeenCalledWith('NO_VIDEO_TRACK');
    expect(bridge.started).not.toHaveBeenCalled();
  });

  it('screen source: getDisplayMedia gives the track, reports started, and a stop stops it', async () => {
    history.replaceState(null, '', '/?window=remote-capture&source=screen');
    const track = fakeTrack();
    const getDisplayMedia = vi.fn(async () => fakeStream(track));
    installMedia({ getDisplayMedia });
    const { bridge, stop } = fakeBridge();
    render(<CaptureRoot />);
    await advance();

    expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false });
    expect(bridge.started).toHaveBeenCalledTimes(1);
    expect(track.stops).toBe(0);

    stop();
    await advance(0);
    expect(track.stops).toBe(1);
    expect(bridge.stopped).toHaveBeenCalledTimes(1);
  });

  it('screen source: a refused getDisplayMedia reports the error message', async () => {
    history.replaceState(null, '', '/?window=remote-capture&source=screen');
    installMedia({ getDisplayMedia: vi.fn(async () => Promise.reject(new Error('Permission denied'))) });
    const { bridge } = fakeBridge();
    render(<CaptureRoot />);
    await advance();
    expect(bridge.error).toHaveBeenCalledWith('Permission denied');
    expect(bridge.started).not.toHaveBeenCalled();
    expect(bridge.stopped).not.toHaveBeenCalled();
  });

  it('screen source: a stop while getDisplayMedia is pending stops the late stream without reporting started', async () => {
    history.replaceState(null, '', '/?window=remote-capture&source=screen');
    let resolveStream: (stream: MediaStream) => void = () => {};
    const pending = new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    });
    installMedia({ getDisplayMedia: vi.fn(() => pending) });
    const track = fakeTrack();
    const { bridge, stop } = fakeBridge();
    render(<CaptureRoot />);
    await advance();
    stop();
    await advance(0);
    expect(bridge.stopped).toHaveBeenCalledTimes(1);

    resolveStream(fakeStream(track));
    await advance(0);
    expect(track.stops).toBe(1);
    expect(bridge.started).not.toHaveBeenCalled();
    expect(bridge.error).not.toHaveBeenCalled();
  });

  it('screen source: no mediaDevices is reported as an error', async () => {
    history.replaceState(null, '', '/?window=remote-capture&source=screen');
    installMedia(undefined);
    const { bridge } = fakeBridge();
    render(<CaptureRoot />);
    await advance();
    expect(bridge.error).toHaveBeenCalledWith('NO_DISPLAY_MEDIA');
  });

  it('no bridge: renders nothing, starts nothing, never throws', async () => {
    setCaptureBridge(null);
    const capture = installCanvas(fakeStream(fakeTrack()));
    render(<CaptureRoot />);
    await advance(100);
    expect(capture).not.toHaveBeenCalled();
    expect(document.body.textContent).toBe('');
  });

  it('StrictMode double mount starts capture only once', async () => {
    const capture = installCanvas(fakeStream(fakeTrack()));
    const { bridge } = fakeBridge();
    render(
      <StrictMode>
        <CaptureRoot />
      </StrictMode>,
    );
    await advance();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(bridge.started).toHaveBeenCalledTimes(1);
  });

  it('unmounting stops the tracks without reporting stopped', async () => {
    const track = fakeTrack();
    installCanvas(fakeStream(track));
    const { bridge } = fakeBridge();
    const view = render(<CaptureRoot />);
    await advance();
    expect(bridge.started).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(track.stops).toBe(1);
    expect(bridge.stopped).not.toHaveBeenCalled();
    expect(bridge.error).not.toHaveBeenCalled();
  });
});
