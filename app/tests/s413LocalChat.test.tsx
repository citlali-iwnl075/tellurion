import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LocalChat } from '@/mobile/LocalChat';
import { MobileRoot } from '@/mobile/MobileRoot';
import { ask, cleanBase, historyFor, loadChats, saveChat, DEEPSEEK, type ApiBridge, type LocalMessage } from '@/mobile/localApi';

type Listener = (event: { id: string; data: string }) => void;
const listeners = new Set<Listener>();
const keys = new Map<string, string>();
let reply: (id: string, body: string | undefined, emit: (text: string | Uint8Array) => void) => Promise<number>;
const bridge = {
  key: vi.fn(), sign: vi.fn(), exchange: vi.fn(),
  apiKey: vi.fn(async ({ baseUrl, key }: { baseUrl: string; key?: string }) => {
    if (key) keys.set(baseUrl, key); else if (key === '') keys.delete(baseUrl);
    return { saved: keys.has(baseUrl) };
  }),
  apiStop: vi.fn(async () => {}),
  addListener: vi.fn(async (_: string, cb: Listener) => { listeners.add(cb); return { remove: () => { listeners.delete(cb); } }; }),
  apiRequest: vi.fn(async ({ id, body }: { id: string; baseUrl: string; body?: string }) => ({
    status: await reply(id, body, (part) => {
      const bytes = typeof part === 'string' ? new TextEncoder().encode(part) : part;
      for (const cb of listeners) cb({ id, data: btoa(String.fromCharCode(...bytes)) });
    }),
  })),
} as unknown as ApiBridge;
const delta = (text: string, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: finish }] })}\n\n`;
const said = (text: string): LocalMessage[] => [{ role: 'user', text, at: 1 }];

beforeEach(() => {
  localStorage.clear(); listeners.clear(); keys.clear(); vi.clearAllMocks();
  reply = async (_id, _body, emit) => { emit(delta('你好')); emit(delta('呀', 'stop') + 'data: [DONE]\n\n'); return 200; };
});
afterEach(cleanup);

it('streams text split inside a character and a line', async () => {
  const bytes = new TextEncoder().encode(delta('你好', 'stop'));
  reply = async (_id, _body, emit) => { for (let i = 0; i < bytes.length; i += 5) emit(bytes.slice(i, i + 5)); return 200; };
  const seen: string[] = [];
  await expect(ask(bridge, DEEPSEEK, said('hi'), new AbortController().signal, (t) => seen.push(t))).resolves.toBe('你好');
  expect(seen).toEqual(['你好']);
  expect(listeners.size).toBe(0);
});

it.each([[401, 'key'], [402, 'balance'], [429, 'busy'], [404, 'model'], [500, 'service'], [302, 'service']])('explains status %i', async (status, kind) => {
  reply = async () => status;
  await expect(ask(bridge, DEEPSEEK, said('hi'), new AbortController().signal, () => {})).rejects.toMatchObject({ kind });
});

it('an answer that ends early is not treated as complete', async () => {
  reply = async (_id, _body, emit) => { emit(delta('一半')); return 200; };
  await expect(ask(bridge, DEEPSEEK, said('hi'), new AbortController().signal, () => {})).rejects.toMatchObject({ kind: 'service' });
});

it('accepts only plain https addresses and trims long history from the front', () => {
  expect(cleanBase(' https://api.example.com/v1/ ')).toBe('https://api.example.com/v1');
  for (const bad of ['http://a.com', 'https://u:p@a.com', 'https://a.com?k=1', 'https://a.com/#x', 'javascript:1', '']) expect(cleanBase(bad)).toBeUndefined();
  const long = Array.from({ length: 9 }, (_, i): LocalMessage => ({ role: i % 2 ? 'assistant' : 'user', text: String(i).repeat(10_000), at: i }));
  const sent = historyFor(long);
  expect(sent[0].role).toBe('user');
  expect(sent[sent.length - 1].content[0]).toBe('8');
  expect(sent.length).toBeLessThan(9);
});

it('asks for a key first, never stores it in the page, then chats and keeps the conversation', async () => {
  render(<LocalChat bridge={bridge} locale="zh-CN" />);
  fireEvent.change(await screen.findByLabelText('API Key'), { target: { value: 'sk-secret' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  fireEvent.click(await screen.findByRole('button', { name: '新聊天' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '在吗' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(await screen.findByText('你好呀')).toBeTruthy();
  expect(loadChats()[0].messages.map((m) => m.text)).toEqual(['在吗', '你好呀']);
  expect(JSON.stringify({ ...localStorage })).not.toContain('sk-secret');
  expect(JSON.parse(vi.mocked(bridge.apiRequest).mock.calls[0][0].body!)).toMatchObject({ model: DEEPSEEK.model, messages: [{ role: 'user', content: '在吗' }] });
});

it('stop keeps the text so far; a failure can be tried again without repeating the question', async () => {
  keys.set(DEEPSEEK.baseUrl, 'k');
  let end: (status: number) => void = () => {};
  reply = (_id, _body, emit) => { emit(delta('写到一半')); return new Promise((resolve) => { end = resolve; }); };
  vi.mocked(bridge.apiStop).mockImplementation(async () => end(200));
  render(<LocalChat bridge={bridge} locale="zh-CN" />);
  fireEvent.click(await screen.findByRole('button', { name: '新聊天' }));
  const say = (text: string) => {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
  };
  say('写诗');
  await screen.findByText('写到一半');
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  expect(await screen.findByText('已停止')).toBeTruthy();
  reply = async () => 402;
  say('继续');
  expect((await screen.findByRole('alert')).textContent).toBe('服务余额不足。');
  reply = async (_id, _body, emit) => { emit(delta('写完了', 'stop')); return 200; };
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('写完了')).toBeTruthy();
  expect(loadChats()[0].messages.map((m) => m.text)).toEqual(['写诗', '写到一半', '继续', '写完了']);
});

it('deletes a chat only after a second press', async () => {
  keys.set(DEEPSEEK.baseUrl, 'k');
  saveChat({ id: 'a', at: 1, messages: said('旧聊天') });
  render(<LocalChat bridge={bridge} locale="zh-CN" />);
  fireEvent.click(await screen.findByRole('button', { name: '删除' }));
  expect(loadChats()).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  await waitFor(() => expect(loadChats()).toHaveLength(0));
});

it('opens from the mode page when the app has the native part', async () => {
  vi.stubGlobal('Capacitor', { Plugins: { TellurionPhone: bridge } });
  try {
    render(<MobileRoot locale="zh-CN" />);
    fireEvent.click(screen.getByRole('button', { name: /手机本机/ }));
    expect(await screen.findByLabelText('API Key')).toBeTruthy();
    expect(screen.queryByText('还没开放')).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
