// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryService } from '../src/renderer/src/mock/memoryService';
import type { SearchPage } from '../../protocol/index';

const fake = vi.hoisted(() => ({
  exposed: {} as Record<string, any>,
  invoke: vi.fn(async (..._args: unknown[]) => ({ ok: true, data: null })),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => (fake.exposed[key] = api) },
  ipcRenderer: { invoke: fake.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
}));

beforeAll(async () => {
  await import('../src/preload/index');
});

beforeEach(() => fake.invoke.mockClear());

describe('search preload bridge', () => {
  it('forwards q/before/limit to svc:search', async () => {
    const service = fake.exposed['tellurion'].service;
    await service.search('关键字', null, 30);
    await service.search('word', '1000:m-1', 50);
    expect(fake.invoke.mock.calls).toEqual([
      ['svc:search', '关键字', null, 30],
      ['svc:search', 'word', '1000:m-1', 50],
    ]);
  });

  it('defaults before to null and limit to 30', async () => {
    await fake.exposed['tellurion'].service.search('hi');
    expect(fake.invoke).toHaveBeenCalledWith('svc:search', 'hi', null, 30);
  });
});

describe('MemoryService.search bridge', () => {
  function seeded(): MemoryService {
    const svc = new MemoryService();
    svc.channelList.push(
      { id: 'general', teamId: 'home', kind: 'team', name: '综合频道', channelSeq: 0 },
      { id: 'dm-1', teamId: 'home', kind: 'direct', name: '龙娘', channelSeq: 0, partnerId: 'p1' },
    );
    return svc;
  }
  const ok = (r: Awaited<ReturnType<MemoryService['search']>>): SearchPage => {
    if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
    return r.data;
  };

  it('rejects invalid q, limit and cursor with INVALID', async () => {
    const svc = seeded();
    for (const r of [
      await svc.search(''),
      await svc.search('   \t'),
      await svc.search('字'.repeat(101)),
      await svc.search('ok', null, 0),
      await svc.search('ok', null, 51),
      await svc.search('ok', null, 1.5),
      await svc.search('ok', 'nope'),
      await svc.search('ok', '12:'),
      await svc.search('ok', ':abc'),
      await svc.search('ok', '12:a:b'),
    ]) {
      expect(r).toEqual({ ok: false, code: 'INVALID', status: 400 });
    }
    expect((await svc.search('字'.repeat(100))).ok).toBe(true);
    expect((await svc.search('  你好  ')).ok).toBe(true);
  });

  it('finds hits across channels, case-insensitively and with Chinese substrings', async () => {
    const svc = seeded();
    svc.writeMessage('general', 'r1', 'Hello World 你好，人类！', 'desktop', { id: 'owner', name: 'You' }, 3000);
    svc.writeMessage('dm-1', 'r2', 'HELLO again', 'desktop', { id: 'p1', name: '龙娘' }, 2000);
    svc.writeMessage('general', 'r3', '完全没有关系的消息', 'desktop', { id: 'owner', name: 'You' }, 1000);
    const hello = ok(await svc.search('hello'));
    expect(hello.items.map((h) => h.messageId)).toEqual(['m-general-1', 'm-dm-1-1']);
    expect(hello.items[0]).toMatchObject({ channelId: 'general', channelName: '综合频道', authorId: 'owner', createdAt: 3000 });
    expect(hello.items[1]).toMatchObject({ channelId: 'dm-1', channelName: '龙娘', authorId: 'p1', createdAt: 2000 });
    expect(ok(await svc.search('WORLD')).items.map((h) => h.messageId)).toEqual(['m-general-1']);
    expect(ok(await svc.search('人类')).items.map((h) => h.messageId)).toEqual(['m-general-1']);
    const chinese = ok(await svc.search('没有关系')).items;
    expect(chinese.map((h) => h.messageId)).toEqual(['m-general-2']); // third message in general
    expect(chinese[0]!.channelSeq).toBe(2);
    expect(ok(await svc.search('不存在')).items).toEqual([]);
  });

  it('treats % _ and backslash literally (LIKE escaping)', async () => {
    const svc = seeded();
    svc.writeMessage('general', 'r1', '进度 100% 完成', 'desktop', undefined, 2000);
    svc.writeMessage('general', 'r2', '进度 1000 完成', 'desktop', undefined, 1000);
    svc.writeMessage('general', 'r3', 'name_a 完成', 'desktop', undefined, 3000);
    svc.writeMessage('general', 'r4', 'nameXa 完成', 'desktop', undefined, 4000);
    svc.writeMessage('general', 'r5', 'C:\\temp\\file 完成', 'desktop', undefined, 5000);
    const ids = async (q: string) => ok(await svc.search(q)).items.map((h) => h.messageId).sort();
    expect(await ids('%')).toEqual(['m-general-1']);
    expect(await ids('_')).toEqual(['m-general-3']);
    expect(await ids('\\')).toEqual(['m-general-5']);
    expect(await ids('100%')).toEqual(['m-general-1']);
    expect(await ids('name_a')).toEqual(['m-general-3']);
  });

  it('returns snippet text with UTF-16 start/len covering the match', async () => {
    const svc = seeded();
    const text = `${'前'.repeat(50)}关键词${'后'.repeat(50)}`;
    svc.writeMessage('general', 'r1', text, 'desktop', undefined, 1000);
    const hit = ok(await svc.search('关键词')).items[0]!;
    expect([...hit.snippet.text].length).toBe(40 + 3 + 40);
    expect(hit.snippet.start).toBe(40);
    expect(hit.snippet.len).toBe(3);
    expect(hit.snippet.text.slice(hit.snippet.start, hit.snippet.start + hit.snippet.len)).toBe('关键词');
    svc.writeMessage('general', 'r2', '😀😀 abc 尾巴', 'desktop', undefined, 2000);
    const emoji = ok(await svc.search('abc')).items[0]!;
    expect(emoji.snippet.text.slice(emoji.snippet.start, emoji.snippet.start + emoji.snippet.len)).toBe('abc');
  });

  it('orders newest first and pages stably by createdAt then messageId', async () => {
    const svc = seeded();
    svc.writeMessage('general', 'r1', '关键词 1', 'desktop', undefined, 1000);
    svc.writeMessage('dm-1', 'r2', '关键词 2', 'desktop', undefined, 2000);
    svc.writeMessage('general', 'r3', '关键词 3', 'desktop', undefined, 2000);
    svc.writeMessage('dm-1', 'r4', '关键词 4', 'desktop', undefined, 3000);
    svc.writeMessage('general', 'r5', '关键词 5', 'desktop', undefined, 4000);
    const seen: string[] = [];
    let before: string | null = null;
    let pages = 0;
    for (;;) {
      const page = ok(await svc.search('关键词', before, 2));
      pages++;
      seen.push(...page.items.map((h) => h.messageId));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
      if (pages > 10) throw new Error('paging did not terminate');
    }
    expect(pages).toBe(3);
    // Same createdAt=2000 ties (m-dm-1-1 vs m-general-2) are ordered by messageId descending.
    expect(seen.slice(0, 2)).toEqual(['m-general-3', 'm-dm-1-2']);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toHaveLength(5);
    const all = ok(await svc.search('关键词', null, 50));
    expect(all.nextBefore).toBeNull();
    expect(all.items.map((h) => h.messageId)).toEqual(seen);
  });

  it('defaults limit to 30', async () => {
    const svc = seeded();
    for (let i = 0; i < 60; i++) svc.writeMessage('general', `r${i}`, '共同关键字', 'desktop', undefined, 1000 + i);
    const page = ok(await svc.search('共同关键字'));
    expect(page.items).toHaveLength(30);
    expect(page.nextBefore).not.toBeNull();
  });
});
