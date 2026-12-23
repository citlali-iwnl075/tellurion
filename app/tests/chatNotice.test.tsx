import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Message } from '../../protocol/index';
import { I18nProvider } from '@/i18n';
import { setAvatarBridge } from '@/lib/avatars';
import { PARTNERS } from '@/mock/data';
import { ChatFeed } from '@/screens/team/ChatFeed';
import type { ChannelHistory } from '@/lib/service';

const notice = (over: Partial<Message>): Message => ({
  id: 'm1',
  channelId: 'team-a',
  channelSeq: 1,
  authorId: 'system',
  authorName: 'system',
  avatar: 'claude',
  deviceId: 'desktop',
  text: 'Claude的记忆已清空',
  createdAt: Date.UTC(2026, 11, 17, 1, 15),
  requestId: 'm1',
  ...over,
});

const feed = (messages: Message[], locale: 'zh-CN' | 'en' = 'zh-CN', team = false) => {
  const history: ChannelHistory = {
    messages,
    hasOlder: false,
    loading: false,
    error: null,
    loadOlder: async () => {},
    send: async () => ({ ok: false, code: 'OFFLINE' }),
  };
  render(
    <I18nProvider locale={locale}>
      <ChatFeed history={history} partners={PARTNERS} ownDevice={null} channel={team ? { id: 'team-a', teamId: 't', name:'本地', kind:'team', channelSeq: 2 } : null} />
    </I18nProvider>,
  );
};

afterEach(cleanup);

// 清空记忆 leaves a service notice in the team channel; it reads as a quiet line, not a speaker named "system".
describe('Chat feed: service notices', () => {
  it('shows 清空记忆 with the nickname, in the app language', () => {
    feed([notice({})]);
    expect(screen.getByRole('note').textContent).toContain('已清空Claude的记忆');
    expect(screen.queryByText('system')).toBeNull();
    cleanup();
    feed([notice({})], 'en');
    expect(screen.getByRole('note').textContent).toContain("Cleared Claude's memory");
  });

  it('other notices keep the service text', () => {
    feed([notice({ avatar: 'system', text: '团队已改名' })]);
    expect(screen.getByRole('note').textContent).toContain('团队已改名');
  });
});

it('keeps a former author and literal text without applying current settings or turning old blocks into actions', () => {
  const original = '导入保留\n【提问】继续吗？\n- 要\n- 不要\n【/提问】\n【记忆提议】旧约定【/记忆提议】';
  const current = PARTNERS.find(p => p.id === 'codex')!;
  const old = notice({ authorId: current.id, avatar: current.provider, authorName: '原团队小云', imported: true, text: original });
  const live = { ...old, id: 'm2', channelSeq: 2, imported: undefined, text: '新消息' };
  feed([old, live], 'zh-CN', true);
  const past = document.querySelector('[data-mid="m1"]')!;
  expect(past.querySelector('.script-speaker')?.textContent).toBe('原团队小云');
  expect(past.querySelector('.script-meta .pill')).toBeNull();
  expect(past.querySelector('.script-text')?.textContent).toContain('【提问】');
  expect(past.querySelector('.script-text')?.textContent).toContain('【记忆提议】');
  expect(past.querySelector('.msg-qhint')).toBeNull();
  const now = document.querySelector('[data-mid="m2"]')!;
  expect(now.querySelector('.script-speaker')?.textContent).toBe(current.nickname);
  expect(now.querySelector('.script-meta .pill')?.textContent).toContain(current.model);
});

describe('Housemates historical portraits', () => {
  afterEach(() => setAvatarBridge(undefined));

  it('uses local faces by provider even for unmapped seats, without current names or model labels', async () => {
    const builtins = PARTNERS.slice(0, 4);
    const faces = Object.fromEntries(builtins.map(p => [p.id, 'data:image/png;base64,' + p.id]));
    const unexpected = (): never => { throw new Error('Only local faces should be requested'); };
    setAvatarBridge({
      state: unexpected, full: unexpected, setPrefs: unexpected, download: unexpected, remove: unexpected,
      faces: async () => faces,
      onChanged: () => () => {},
    });
    feed(builtins.map((p, i) => notice({
      id: 'hist' + i, channelSeq: i + 1, authorId: 'hm-seat-' + i, authorName: '原名' + i,
      avatar: p.provider, imported: true, text: '旧消息',
    })), 'zh-CN', true);
    await waitFor(() => expect(document.querySelectorAll('.script-entry img.p-face')).toHaveLength(4));
    builtins.forEach((p, i) => {
      const row = document.querySelector('[data-mid="hist' + i + '"]')!;
      expect(row.querySelector('img.p-face')?.getAttribute('src')).toBe(faces[p.id]);
      expect(row.querySelector('.script-speaker')?.textContent).toBe('原名' + i);
      expect(row.querySelector('.script-meta .pill')).toBeNull();
    });
  });

  it('keeps a letter for an unknown imported provider, even if the name looks familiar', () => {
    feed([notice({ authorId: 'hm-unknown', avatar: 'legacy', imported: true, authorName: 'Codex CLI' })]);
    expect(document.querySelector('[data-mid="m1"] .p-other')?.textContent).toBe('C');
    expect(document.querySelector('[data-mid="m1"] img')).toBeNull();
  });

  it('uses the local brand mark if portraits are off', () => {
    setAvatarBridge(null);
    feed([notice({ authorId: 'hm-old', avatar: 'openai', imported: true, authorName: '旧伙伴' })]);
    expect(document.querySelector('[data-mid="m1"] .p-badge svg')).not.toBeNull();
    expect(document.querySelector('[data-mid="m1"] .script-speaker')?.textContent).toBe('旧伙伴');
  });
});
