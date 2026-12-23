// S326: team covers show member badges (brand logo or the chosen AI娘 face), glyph when empty.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { TeamCover, TEAM_COVER_MAX } from '@/components/HomeSidebar';
import { setAvatarBridge, type AvatarBridge } from '@/lib/avatars';
import type { Partner } from '@/mock/data';

const mk = (id: string, provider: string): Partner =>
  ({ id, nickname: id, provider, color: '#888', initial: id[0].toUpperCase() }) as unknown as Partner;

afterEach(() => {
  cleanup();
  setAvatarBridge(undefined);
});

describe('S326 TeamCover', () => {
  it('keeps the first-character glyph when the team has no members', () => {
    const { container } = render(<TeamCover name="试搬" members={[]} />);
    expect(container.querySelector('.hs-ico-team')?.textContent).toBe('试');
    expect(container.querySelector('.p-badge')).toBeNull();
  });

  it(`stacks at most ${TEAM_COVER_MAX} member badges with brand logos`, () => {
    setAvatarBridge(null);
    const { container } = render(
      <TeamCover name="x" members={[mk('a', 'claude'), mk('b', 'codex'), mk('c', 'gemini')]} />,
    );
    const cover = container.querySelector('.hs-ico-cover')!;
    expect(cover.classList.contains('n2')).toBe(true);
    expect(cover.querySelectorAll('.p-badge')).toHaveLength(2);
    expect(container.querySelector('.hs-ico-team')).toBeNull();
  });

  it('uses the AI娘 face when the user chose character avatars', async () => {
    const bridge = {
      faces: async () => ({ a: 'data:image/png;base64,AAAA' }),
      onChanged: () => () => {},
    } as unknown as AvatarBridge;
    setAvatarBridge(bridge);
    const { container } = render(<TeamCover name="x" members={[mk('a', 'claude')]} />);
    await waitFor(() => expect(container.querySelector('img.p-face')).toBeTruthy());
    expect(container.querySelector('.hs-ico-cover.n1')).toBeTruthy();
  });
});
