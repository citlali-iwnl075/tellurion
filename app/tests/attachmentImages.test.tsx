import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { AttachmentChips } from '@/components/AttachmentChips';
import {
  attachmentImageCacheSize,
  clearAttachmentImageCache,
  MAX_IMAGE_CACHE,
} from '@/components/AttachmentImage';
import { createDemoAttachments, setAttachmentBridge, type AttachmentRef } from '@/lib/attachments';
import type { Result } from '@/lib/service';

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

const imageRef = (id: string, name: string): AttachmentRef => ({
  token: id,
  name,
  ext: 'png',
  size: 12_345,
  kind: 'image',
});

const ui = (items: AttachmentRef[]) =>
  render(
    <I18nProvider locale="zh-CN">
      <AttachmentChips items={items} />
    </I18nProvider>,
  );

let stateSeq = 0;

beforeEach(() => {
  stateSeq = 0;
  clearAttachmentImageCache();
  setAttachmentBridge(null);
  (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = vi.fn(() => {
    stateSeq += 1;
    return `blob:test/${stateSeq}`;
  });
  (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  clearAttachmentImageCache();
  setAttachmentBridge(null);
  vi.restoreAllMocks();
});

describe('Image attachment thumbnails (S72)', () => {
  it('shows a fixed placeholder while loading, then a thumbnail for a successful image read', async () => {
    let resolveImage!: (v: Result<{ mime: string; bytes: Uint8Array }>) => void;
    const image = vi.fn(
      () =>
        new Promise<Result<{ mime: string; bytes: Uint8Array }>>((res) => {
          resolveImage = res;
        }),
    );
    setAttachmentBridge({ ...createDemoAttachments(), image });
    ui([imageRef('img-1', '设计稿 首页.png')]);

    expect(document.querySelector('.att-thumb-loading')).toBeTruthy();
    expect(document.querySelector('.att-thumb-btn')).toBeNull();
    expect(screen.queryByText('设计稿 首页.png')).toBeNull();

    resolveImage({ ok: true, data: { mime: 'image/png', bytes: PNG } });
    const img = await screen.findByAltText('设计稿 首页.png');
    expect(img.getAttribute('src')).toBe('blob:test/1');
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    const button = screen.getByRole('button', { name: '查看大图' });
    expect(button.querySelector('img')).toBe(img);
    expect(image).toHaveBeenCalledTimes(1);
    expect(image).toHaveBeenCalledWith('img-1');
  });

  it('falls back to the normal chip when the image read fails, with no error text', async () => {
    const image = vi.fn(async () => ({ ok: false as const, code: 'NOT_FOUND' }));
    setAttachmentBridge({ ...createDemoAttachments(), image });
    ui([imageRef('img-bad', '坏掉的图.png')]);

    expect(await screen.findByText('坏掉的图.png')).toBeTruthy();
    expect(document.querySelector('.att-chip-name')?.textContent).toBe('坏掉的图.png');
    expect(document.querySelector('.att-chip-size')).toBeTruthy();
    expect(document.querySelector('.att-thumb-btn')).toBeNull();
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    expect(screen.queryByRole('button', { name: '查看大图' })).toBeNull();
    expect(screen.queryByText(/NOT_FOUND|NOT_IMAGE|TOO_LARGE|FORBIDDEN/)).toBeNull();
  });

  it('falls back to the normal chip when the bridge has no image method (e.g. mobile)', async () => {
    const demo = createDemoAttachments();
    delete (demo as { image?: unknown }).image;
    setAttachmentBridge(demo);
    ui([imageRef('img-1', '设计稿 首页.png')]);

    expect(screen.getByText('设计稿 首页.png')).toBeTruthy();
    expect(document.querySelector('.att-chip-size')).toBeTruthy();
    expect(document.querySelector('.att-thumb-loading')).toBeNull();
    expect(document.querySelector('.att-thumb-btn')).toBeNull();
    expect(document.querySelector('img')).toBeNull();
  });

  it('keeps an unmounted id cached as idle and reuses it without reading again', async () => {
    const image = vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } }));
    setAttachmentBridge({ ...createDemoAttachments(), image });
    const first = ui([imageRef('img-1', '设计稿 首页.png')]);
    await screen.findByAltText('设计稿 首页.png');
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    first.unmount();
    // The entry turns idle: it stays cached and is not revoked.
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(attachmentImageCacheSize()).toBe(1);

    ui([imageRef('img-1', '设计稿 首页.png')]);
    const img = await screen.findByAltText('设计稿 首页.png');
    expect(img.getAttribute('src')).toBe('blob:test/1');
    expect(image).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('clearAttachmentImageCache revokes and drops every entry, idle or in use', async () => {
    setAttachmentBridge({
      ...createDemoAttachments(),
      image: vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } })),
    });
    const { rerender } = ui([imageRef('a', 'a.png'), imageRef('b', 'b.png')]);
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(2));
    rerender(
      <I18nProvider locale="zh-CN">
        <AttachmentChips items={[imageRef('b', 'b.png')]} />
      </I18nProvider>,
    );
    expect(attachmentImageCacheSize()).toBe(2);
    clearAttachmentImageCache();
    expect(attachmentImageCacheSize()).toBe(0);
    const revoked = (URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(revoked.sort()).toEqual(['blob:test/1', 'blob:test/2']);
  });

  it('reads the same id only once across two mounted thumbnails', async () => {
    const image = vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } }));
    setAttachmentBridge({ ...createDemoAttachments(), image });
    render(
      <I18nProvider locale="zh-CN">
        <AttachmentChips items={[imageRef('same', '同一张.png')]} />
        <AttachmentChips items={[imageRef('same', '同一张.png')]} />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.getAllByAltText('同一张.png')).toHaveLength(2));
    expect(image).toHaveBeenCalledTimes(1);
    expect(screen.getAllByAltText('同一张.png').map((el) => el.getAttribute('src'))).toEqual([
      'blob:test/1',
      'blob:test/1',
    ]);
  });

  it('never revokes mounted thumbnails and evicts the oldest idle ones first when over the cap', async () => {
    expect(MAX_IMAGE_CACHE).toBe(50);
    const image = vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } }));
    setAttachmentBridge({ ...createDemoAttachments(), image });
    const all = Array.from({ length: 60 }, (_, i) => imageRef(`img-${i}`, `img-${i}.png`));
    const { rerender } = ui(all);
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(60));
    // All 60 are in use: the cache may exceed the cap, and nothing is revoked.
    expect(attachmentImageCacheSize()).toBe(60);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    const srcs = Array.from(document.querySelectorAll('.att-thumb-img')).map((el) => el.getAttribute('src'));
    expect(srcs).toHaveLength(60);
    expect(new Set(srcs).size).toBe(60);
    expect(srcs.every((s) => typeof s === 'string' && s.startsWith('blob:test/'))).toBe(true);

    // Unmount the 10 oldest (img-0..img-9): they become idle and stay cached for now.
    const kept = all.slice(10);
    rerender(
      <I18nProvider locale="zh-CN">
        <AttachmentChips items={kept} />
      </I18nProvider>,
    );
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    // Mount 10 fresh ids: the 10 idle entries are evicted first; mounted ones are untouched.
    const fresh = Array.from({ length: 10 }, (_, i) => imageRef(`new-${i}`, `new-${i}.png`));
    rerender(
      <I18nProvider locale="zh-CN">
        <AttachmentChips items={[...kept, ...fresh]} />
      </I18nProvider>,
    );
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(70));
    const idleUrls = Array.from({ length: 10 }, (_, i) => `blob:test/${i + 1}`);
    const revoked = (URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(revoked.sort()).toEqual(idleUrls.slice().sort());
    expect(attachmentImageCacheSize()).toBe(60);
    const live = Array.from(document.querySelectorAll('.att-thumb-img')).map((el) => el.getAttribute('src'));
    expect(live).toHaveLength(60);
    expect(live.every((s) => typeof s === 'string' && s.startsWith('blob:test/') && !idleUrls.includes(s))).toBe(true);
    expect(image).toHaveBeenCalledTimes(70);
  });

  it('upscales a tiny image in the lightbox to at least 240px on its longest side (pixelated), keeping its ratio (S75)', async () => {
    setAttachmentBridge({
      ...createDemoAttachments(),
      image: vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } })),
    });
    ui([imageRef('img-small', '小图.png')]);
    const thumb = await screen.findByRole('button', { name: '查看大图' });
    fireEvent.click(thumb);
    const dialog = screen.getByRole('dialog');
    const lightboxImg = within(dialog).getByAltText('小图.png') as HTMLImageElement;

    // Before the natural size is known, the image keeps the normal max-width / max-height rule.
    expect(lightboxImg.className).toBe('att-lightbox-img');
    expect(lightboxImg.style.width).toBe('');

    Object.defineProperty(lightboxImg, 'naturalWidth', { configurable: true, value: 2 });
    Object.defineProperty(lightboxImg, 'naturalHeight', { configurable: true, value: 1 });
    fireEvent.load(lightboxImg);

    await waitFor(() => expect(lightboxImg.style.width).toBe('240px'));
    expect(lightboxImg.style.height).toBe('120px');
    expect(lightboxImg.className).toContain('att-lightbox-img-small');
  });

  it('leaves a normal-sized image (longest side ≥ 240px) at its own size in the lightbox, without pixelation (S75)', async () => {
    setAttachmentBridge({
      ...createDemoAttachments(),
      image: vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } })),
    });
    ui([imageRef('img-big', '大图.png')]);
    const thumb = await screen.findByRole('button', { name: '查看大图' });
    fireEvent.click(thumb);
    const lightboxImg = within(screen.getByRole('dialog')).getByAltText('大图.png') as HTMLImageElement;

    Object.defineProperty(lightboxImg, 'naturalWidth', { configurable: true, value: 240 });
    Object.defineProperty(lightboxImg, 'naturalHeight', { configurable: true, value: 240 });
    fireEvent.load(lightboxImg);

    await waitFor(() => expect(lightboxImg.className).toBe('att-lightbox-img'));
    expect(lightboxImg.style.width).toBe('');
    expect(lightboxImg.style.height).toBe('');
  });

  it('opens the lightbox in a portal; Esc and × close it and focus returns to the thumbnail', async () => {
    setAttachmentBridge({
      ...createDemoAttachments(),
      image: vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } })),
    });
    ui([imageRef('img-1', '设计稿 首页.png')]);
    const thumb = await screen.findByRole('button', { name: '查看大图' });

    fireEvent.click(thumb);
    const dialog = screen.getByRole('dialog');
    expect(dialog.parentElement).toBe(document.body);
    expect(within(dialog).getByAltText('设计稿 首页.png').getAttribute('src')).toBe('blob:test/1');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '关闭' }));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(thumb);

    fireEvent.click(thumb);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(thumb);
  });

  it('S86: the lightbox × anchors to the image frame (not the window corner); frame click and Esc still close it', async () => {
    setAttachmentBridge({
      ...createDemoAttachments(),
      image: vi.fn(async (): Promise<Result<{ mime: string; bytes: Uint8Array }>> => ({ ok: true, data: { mime: 'image/png', bytes: PNG } })),
    });
    ui([imageRef('img-frame', '设计稿 首页.png')]);
    const thumb = await screen.findByRole('button', { name: '查看大图' });
    fireEvent.click(thumb);
    const dialog = screen.getByRole('dialog');
    const frame = dialog.querySelector('.att-lightbox-frame') as HTMLElement;
    expect(frame).toBeTruthy();
    const close = within(dialog).getByRole('button', { name: '关闭' });
    const img = within(dialog).getByAltText('设计稿 首页.png');
    expect(frame.contains(close)).toBe(true);
    expect(frame.contains(img)).toBe(true);
    // The close button is a child of the frame, so CSS positions it relative to the image corners.
    expect(close.parentElement).toBe(frame);

    fireEvent.click(frame);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(thumb);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('demo attachments provide a tiny built-in PNG for image ids only', async () => {
    const demo = createDemoAttachments();
    expect(typeof demo.image).toBe('function');
    const ok = await demo.image!('demo-3');
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.mime).toBe('image/png');
      expect(Array.from(ok.data.bytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      expect(ok.data.bytes.length).toBeGreaterThan(20);
      expect(ok.data.bytes.length).toBeLessThan(200);
    }
    const notImage = await demo.image!('demo-1');
    expect(notImage).toEqual({ ok: false, code: 'NOT_IMAGE' });
  });
});
