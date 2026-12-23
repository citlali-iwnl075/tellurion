import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { AttachmentChips } from '@/components/AttachmentChips';
import {
  attachmentVideoCacheSize,
  clearAttachmentVideoCache,
  MAX_VIDEO_CACHE,
} from '@/components/AttachmentVideo';
import {
  attachmentKindOf,
  createDemoAttachments,
  setAttachmentBridge,
  type AttachmentRef,
} from '@/lib/attachments';
import type { Result } from '@/lib/service';

const MP4 = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

const videoRef = (id: string, name: string, ext = 'mp4'): AttachmentRef => ({
  token: id,
  name,
  ext,
  size: 2_345_678,
  kind: 'video',
});

const ui = (items: AttachmentRef[], onRemove?: (token: string) => void) =>
  render(
    <I18nProvider locale="zh-CN">
      <AttachmentChips items={items} onRemove={onRemove} />
    </I18nProvider>,
  );

const okVideo = (bytes = MP4, mime = 'video/mp4') =>
  vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({
    ok: true,
    data: { mime, bytes },
  }));

let stateSeq = 0;

beforeEach(() => {
  stateSeq = 0;
  clearAttachmentVideoCache();
  setAttachmentBridge(null);
  (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = vi.fn(() => {
    stateSeq += 1;
    return `blob:test/${stateSeq}`;
  });
  (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  clearAttachmentVideoCache();
  setAttachmentBridge(null);
  vi.restoreAllMocks();
});

describe('Video attachment previews (S250)', () => {
  it('shows a play icon placeholder once read, and never renders a <video> before clicking', async () => {
    const video = okVideo();
    setAttachmentBridge({ ...createDemoAttachments(), video });
    ui([videoRef('vid-1', '演示 录屏.mp4')]);

    const button = await screen.findByRole('button', { name: '播放视频' });
    expect(button.className).toBe('att-video-btn');
    expect(button.querySelector('.att-video-play')).toBeTruthy();
    expect(video).toHaveBeenCalledTimes(1);
    expect(video).toHaveBeenCalledWith('vid-1');
    expect(document.querySelector('video')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('.att-chip-name')).toBeNull();
  });

  it('shows the loading placeholder while the read is pending, then the play button', async () => {
    let resolveVideo!: (v: Result<{ mime: string; bytes: Uint8Array }>) => void;
    const video = vi.fn(
      () =>
        new Promise<Result<{ mime: string; bytes: Uint8Array }>>((res) => {
          resolveVideo = res;
        }),
    );
    setAttachmentBridge({ ...createDemoAttachments(), video });
    ui([videoRef('vid-1', '演示 录屏.mp4')]);

    expect(document.querySelector('.att-thumb-loading')).toBeTruthy();
    expect(document.querySelector('.att-video-btn')).toBeNull();
    expect(screen.queryByText('演示 录屏.mp4')).toBeNull();

    resolveVideo({ ok: true, data: { mime: 'video/mp4', bytes: MP4 } });
    const button = await screen.findByRole('button', { name: '播放视频' });
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    expect(button).toBeTruthy();
  });

  it('opens a portal lightbox with <video controls> (no autoplay), and closes via Esc, × and backdrop', async () => {
    const play = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    setAttachmentBridge({ ...createDemoAttachments(), video: okVideo() });
    ui([videoRef('vid-1', '演示 录屏.mp4')]);
    const button = await screen.findByRole('button', { name: '播放视频' });
    expect(play).not.toHaveBeenCalled();

    fireEvent.click(button);
    const dialog = screen.getByRole('dialog');
    expect(dialog.parentElement).toBe(document.body);
    const video = dialog.querySelector('video') as HTMLVideoElement;
    expect(video).toBeTruthy();
    expect(video.className).toBe('att-lightbox-video');
    expect(video.getAttribute('src')).toBe('blob:test/1');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.hasAttribute('autoplay')).toBe(false);
    expect(video.autoplay).toBe(false);
    expect(video.getAttribute('preload')).toBe('metadata');
    expect(play).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '关闭' }));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    fireEvent.click(screen.getByRole('dialog'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('only reads through the attachment bridge id, never a path or other source', async () => {
    const video = okVideo();
    setAttachmentBridge({ ...createDemoAttachments(), video });
    ui([videoRef('vid-42', 'C:\\Users\\a\\录屏.mp4')]);
    const button = await screen.findByRole('button', { name: '播放视频' });
    fireEvent.click(button);
    const el = document.querySelector('video') as HTMLVideoElement;
    expect(el.getAttribute('src')).toBe('blob:test/1');
    expect(el.getAttribute('src')).not.toContain('录屏');
    expect(video.mock.calls).toEqual([['vid-42']]);
  });

  it('falls back to the normal chip when the video read fails, with no error text', async () => {
    const video = vi.fn(async () => ({ ok: false as const, code: 'NOT_VIDEO' }));
    setAttachmentBridge({ ...createDemoAttachments(), video });
    ui([videoRef('vid-bad', '坏掉的片.mp4')]);

    expect(await screen.findByText('坏掉的片.mp4')).toBeTruthy();
    expect(document.querySelector('.att-chip-name')?.textContent).toBe('坏掉的片.mp4');
    expect(document.querySelector('.att-chip-size')).toBeTruthy();
    expect(document.querySelector('.att-video-btn')).toBeNull();
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    expect(screen.queryByRole('button', { name: '播放视频' })).toBeNull();
    expect(screen.queryByText(/NOT_VIDEO|NOT_FOUND|TOO_LARGE|FORBIDDEN/)).toBeNull();
  });

  it('shows only the file name when the video is over the 20 MiB preview cap (TOO_LARGE)', async () => {
    const video = vi.fn(async () => ({ ok: false as const, code: 'TOO_LARGE' }));
    setAttachmentBridge({ ...createDemoAttachments(), video });
    ui([videoRef('vid-big', '超大 录屏.mp4')]);

    expect(await screen.findByText('超大 录屏.mp4')).toBeTruthy();
    expect(document.querySelector('.att-chip-size')).toBeTruthy();
    expect(document.querySelector('.att-video-btn')).toBeNull();
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    expect(screen.queryByRole('button', { name: '播放视频' })).toBeNull();
    expect(document.querySelector('video')).toBeNull();
    expect(screen.queryByText(/TOO_LARGE/)).toBeNull();
  });

  it('falls back to the normal chip when the bridge has no video method (e.g. mobile)', async () => {
    const demo = createDemoAttachments();
    delete (demo as { video?: unknown }).video;
    setAttachmentBridge(demo);
    ui([videoRef('vid-1', '演示 录屏.mp4')]);

    expect(screen.getByText('演示 录屏.mp4')).toBeTruthy();
    expect(document.querySelector('.att-chip-size')).toBeTruthy();
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    expect(document.querySelector('.att-video-btn')).toBeNull();
    expect(document.querySelector('video')).toBeNull();
  });

  it('keeps the removable compose chip (onRemove) without a video preview', async () => {
    const video = okVideo();
    setAttachmentBridge({ ...createDemoAttachments(), video });
    ui([videoRef('vid-1', '演示 录屏.mp4')], vi.fn());

    expect(screen.getByText('演示 录屏.mp4')).toBeTruthy();
    expect(document.querySelector('.att-video-btn')).toBeNull();
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    expect(video).not.toHaveBeenCalled();
  });

  it('caches by id, reuses without reading again, and clearAttachmentVideoCache revokes every url', async () => {
    const video = okVideo();
    setAttachmentBridge({ ...createDemoAttachments(), video });
    const first = ui([videoRef('vid-1', '演示 录屏.mp4')]);
    await screen.findByRole('button', { name: '播放视频' });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    first.unmount();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(attachmentVideoCacheSize()).toBe(1);

    ui([videoRef('vid-1', '演示 录屏.mp4')]);
    const button = await screen.findByRole('button', { name: '播放视频' });
    expect(video).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    fireEvent.click(button);
    expect(document.querySelector('video')?.getAttribute('src')).toBe('blob:test/1');

    clearAttachmentVideoCache();
    expect(attachmentVideoCacheSize()).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test/1');
  });

  it('reads the same id only once across two mounted previews', async () => {
    const video = okVideo();
    setAttachmentBridge({ ...createDemoAttachments(), video });
    render(
      <I18nProvider locale="zh-CN">
        <AttachmentChips items={[videoRef('same', '同一段.mp4')]} />
        <AttachmentChips items={[videoRef('same', '同一段.mp4')]} />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.getAllByRole('button', { name: '播放视频' })).toHaveLength(2));
    expect(video).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('evicts the oldest idle entries first when over the cap, never revoking mounted ones', async () => {
    expect(MAX_VIDEO_CACHE).toBe(8);
    const video = okVideo();
    setAttachmentBridge({ ...createDemoAttachments(), video });
    const all = Array.from({ length: 10 }, (_, i) => videoRef(`vid-${i}`, `v${i}.mp4`));
    const { rerender } = ui(all);
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(10));
    expect(attachmentVideoCacheSize()).toBe(10);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    const kept = all.slice(2);
    rerender(
      <I18nProvider locale="zh-CN">
        <AttachmentChips items={kept} />
      </I18nProvider>,
    );
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    const fresh = [videoRef('new-0', 'n0.mp4'), videoRef('new-1', 'n1.mp4')];
    rerender(
      <I18nProvider locale="zh-CN">
        <AttachmentChips items={[...kept, ...fresh]} />
      </I18nProvider>,
    );
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(12));
    const revoked = (URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(revoked.sort()).toEqual(['blob:test/1', 'blob:test/2']);
    expect(attachmentVideoCacheSize()).toBe(10);
    expect(document.querySelectorAll('.att-video-btn')).toHaveLength(10);
  });

  it('demo attachments provide a tiny built-in MP4 for video ids only', async () => {
    const demo = createDemoAttachments();
    expect(typeof demo.video).toBe('function');
    // demo-6 is the demo video attachment.
    const ok = await demo.video!('demo-6');
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.mime).toBe('video/mp4');
      expect(Array.from(ok.data.bytes.slice(4, 8))).toEqual([0x66, 0x74, 0x79, 0x70]);
    }
    const notVideo = await demo.video!('demo-1');
    expect(notVideo).toEqual({ ok: false, code: 'NOT_VIDEO' });
  });

  it('attachmentKindOf classifies the four video extensions as video', () => {
    expect(attachmentKindOf('a.mp4')).toBe('video');
    expect(attachmentKindOf('A.WEBM')).toBe('video');
    expect(attachmentKindOf('b.mov')).toBe('video');
    expect(attachmentKindOf('c.m4v')).toBe('video');
    expect(attachmentKindOf('d.mkv')).not.toBe('video');
    expect(attachmentKindOf('e.avi')).not.toBe('video');
  });
});
