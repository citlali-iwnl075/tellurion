// S341 copy fix: while an upload is running the box must not show a disabled 「继续上传」 button —
// buttons only name actions; the progress bar already shows the state.
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PhoneUploadBox } from '@/mobile/PhoneUploadBox';
import type { UploadDraft } from '@/mobile/phoneTransfer';

const draft = {
  room: 'r1',
  version: 'v1',
  file: new File(['x'], 'clip.mp4'),
  handle: { token: 't', expiresAt: Date.now() + 60000 },
} as unknown as UploadDraft;

function box(busy: boolean) {
  return render(
    <PhoneUploadBox locale="zh-CN" draft={draft} allowed invalid={false} busy={busy}
      choose={vi.fn()} remove={vi.fn()} transfer={vi.fn()} percent={60} error="" />,
  );
}

describe('S341 phone upload box', () => {
  it('hides 继续上传 while the transfer is running', () => {
    box(true);
    expect(screen.queryByRole('button', { name: '继续上传' })).toBeNull();
  });

  it('offers 继续上传 again once the transfer stops', () => {
    box(false);
    expect(screen.getByRole('button', { name: '继续上传' })).toBeTruthy();
  });
});
