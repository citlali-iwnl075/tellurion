import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Locale } from '@/i18n';
import { Markdown } from '@/components/Markdown';
import { ask, cleanBase, DEEPSEEK, deleteChat, loadChats, loadService, LocalChatError, models, saveChat, saveService,
  type ApiBridge, type ChatError, type LocalChat as Chat, type LocalMessage, type LocalService } from './localApi';
import './localRoom.css';

const zhCN = {
  chats: '聊天', fresh: '新聊天', settings: '服务设置', remove: '删除', removeAsk: '删除这个聊天？删了找不回来。', cancel: '取消',
  placeholder: '发消息', send: '发送', stop: '停止', retry: '重试', needKey: '填好服务和 API Key 就能开始。', cost: '用量由你填的服务直接计费。',
  service: '服务', deepseek: 'DeepSeek', custom: '自订服务', address: 'API 地址', model: '模型', loadModels: '读取模型清单',
  key: 'API Key', keySaved: '已保存，留空就不改', forget: '删除 API Key', save: '保存',
  badAddress: '地址要用 https:// 开头，不能带参数。', noStore: '没保存成功，手机空间可能不够。', keyFailed: 'API Key 没保存成功。',
  stopped: '已停止', back: '返回聊天',
  errors: { offline: '连不上服务。', key: 'API Key 不对，或没有权限。', balance: '服务余额不足。', busy: '服务太忙，或已到用量上限。', model: '服务不接受这个请求，检查一下模型名称。', service: '服务没有回完整。' } as Record<ChatError, string>,
};
const words: Record<Locale, typeof zhCN> = {
  'zh-CN': zhCN,
  'zh-TW': {
    chats: '聊天', fresh: '新聊天', settings: '服務設定', remove: '刪除', removeAsk: '刪除這個聊天？刪了找不回來。', cancel: '取消',
    placeholder: '傳訊息', send: '傳送', stop: '停止', retry: '重試', needKey: '填好服務和 API Key 就能開始。', cost: '用量由你填的服務直接計費。',
    service: '服務', deepseek: 'DeepSeek', custom: '自訂服務', address: 'API 位址', model: '模型', loadModels: '讀取模型清單',
    key: 'API Key', keySaved: '已儲存，留空就不改', forget: '刪除 API Key', save: '儲存',
    badAddress: '位址要用 https:// 開頭，不能帶參數。', noStore: '沒儲存成功，手機空間可能不夠。', keyFailed: 'API Key 沒儲存成功。',
    stopped: '已停止', back: '返回聊天',
    errors: { offline: '連不上服務。', key: 'API Key 不對，或沒有權限。', balance: '服務餘額不足。', busy: '服務太忙，或已到用量上限。', model: '服務不接受這個請求，檢查一下模型名稱。', service: '服務沒有回完整。' },
  },
  en: {
    chats: 'Chats', fresh: 'New chat', settings: 'Service settings', remove: 'Delete', removeAsk: 'Delete this chat? This can’t be undone.', cancel: 'Cancel',
    placeholder: 'Message', send: 'Send', stop: 'Stop', retry: 'Try again', needKey: 'Add a service and an API key to start.', cost: 'The service you enter bills you directly.',
    service: 'Service', deepseek: 'DeepSeek', custom: 'Custom', address: 'API address', model: 'Model', loadModels: 'Load models',
    key: 'API key', keySaved: 'Saved. Leave blank to keep it', forget: 'Delete API key', save: 'Save',
    badAddress: 'Use an https:// address without parameters.', noStore: 'Not saved. This device may be out of space.', keyFailed: 'The API key wasn’t saved.',
    stopped: 'Stopped', back: 'Back to chats',
    errors: { offline: 'Can’t reach the service.', key: 'The API key is wrong or has no access.', balance: 'The service balance is too low.', busy: 'The service is busy or a usage limit was reached.', model: 'The service refused this request. Check the model name.', service: 'The service didn’t finish its answer.' },
  },
  ja: {
    chats: 'チャット', fresh: '新しいチャット', settings: 'サービス設定', remove: '削除', removeAsk: 'このチャットを削除しますか？元に戻せません。', cancel: 'キャンセル',
    placeholder: 'メッセージ', send: '送信', stop: '停止', retry: '再試行', needKey: 'サービスと API キーを設定すると始められます。', cost: '料金は設定したサービスから直接請求されます。',
    service: 'サービス', deepseek: 'DeepSeek', custom: 'カスタム', address: 'API アドレス', model: 'モデル', loadModels: 'モデル一覧を取得',
    key: 'API キー', keySaved: '保存済み（変更しない場合は空欄）', forget: 'API キーを削除', save: '保存',
    badAddress: 'https:// で始まる、パラメーターなしのアドレスを入力してください。', noStore: '保存できませんでした。空き容量が不足している可能性があります。', keyFailed: 'API キーを保存できませんでした。',
    stopped: '停止しました', back: 'チャットに戻る',
    errors: { offline: 'サービスに接続できません。', key: 'API キーが正しくないか、権限がありません。', balance: 'サービスの残高が不足しています。', busy: 'サービスが混み合っているか、利用上限に達しました。', model: 'リクエストが拒否されました。モデル名を確認してください。', service: '回答が途中で終わりました。' },
  },
};
type Words = typeof zhCN;

function Settings({ bridge, c, service, saved, onSaved, onBack }: {
  bridge: ApiBridge; c: Words; service: LocalService; saved: boolean; onSaved(service: LocalService, key: boolean): void; onBack?(): void;
}) {
  const [custom, setCustom] = useState(service.baseUrl !== DEEPSEEK.baseUrl);
  const [address, setAddress] = useState(custom ? service.baseUrl : '');
  const [model, setModel] = useState(service.model);
  const [key, setKey] = useState('');
  const [list, setList] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const base = custom ? cleanBase(address) : DEEPSEEK.baseUrl;
  // A saved key belongs to one address; another address needs its own.
  const hasKey = saved && base === service.baseUrl;

  async function store(): Promise<LocalService | null> {
    if (!base) { setError(c.badAddress); return null; }
    const next = { baseUrl: base, model: model.trim() };
    const reply = await bridge.apiKey({ baseUrl: base, ...(key.trim() ? { key: key.trim() } : {}) }).catch(() => ({ saved: false }));
    if (!reply.saved) { setError(c.keyFailed); return null; }
    setKey('');
    return next;
  }
  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await work(); } catch (e) { setError(e instanceof LocalChatError ? c.errors[e.kind] : c.noStore); } finally { setBusy(false); }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const next = await store();
      if (!next) return;
      saveService(next);
      onSaved(next, true);
    });
  };
  return (
    <form className="local-settings" onSubmit={submit}>
      <h2>{c.settings}</h2>
      {!saved && <p>{c.needKey}</p>}
      <div className="local-choice" role="group" aria-label={c.service}>
        {[false, true].map((v) => <button key={String(v)} type="button" aria-pressed={custom === v}
          onClick={() => { setCustom(v); setList([]); if (!v) setModel(DEEPSEEK.model); else if (custom !== v) setModel(''); }}>{v ? c.custom : c.deepseek}</button>)}
      </div>
      {custom && <label>{c.address}<input type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" value={address}
        placeholder="https://api.example.com/v1" onChange={(e) => setAddress(e.target.value)} /></label>}
      <label>{c.key}<input type="password" autoComplete="off" value={key} placeholder={hasKey ? c.keySaved : ''} onChange={(e) => setKey(e.target.value)} /></label>
      <label>{c.model}<input list="local-models" autoCapitalize="none" autoCorrect="off" value={model} onChange={(e) => setModel(e.target.value)} />
        <datalist id="local-models">{list.map((id) => <option key={id} value={id} />)}</datalist></label>
      {list.length > 0 && <div className="local-models">{list.slice(0, 12).map((id) => <button type="button" key={id} aria-pressed={id === model} onClick={() => setModel(id)}>{id}</button>)}</div>}
      <button type="button" className="local-quiet" disabled={busy || !base || (!hasKey && !key.trim())} onClick={() => void run(async () => {
        const next = await store();
        if (next) setList(await models(bridge, next));
      })}>{c.loadModels}</button>
      <p className="local-note">{c.cost}</p>
      {error && <p role="alert">{error}</p>}
      <div className="local-actions">
        <button type="submit" className="local-main" disabled={busy || !model.trim() || (!hasKey && !key.trim())}>{c.save}</button>
        {hasKey && <button type="button" className="local-quiet" disabled={busy} onClick={() => void run(async () => {
          await bridge.apiKey({ baseUrl: service.baseUrl, key: '' });
          onSaved(service, false);
        })}>{c.forget}</button>}
        {onBack && <button type="button" className="local-quiet" onClick={onBack}>{c.back}</button>}
      </div>
    </form>
  );
}

function Room({ bridge, c, service, chat, onChange, onClose, onSettings }: {
  bridge: ApiBridge; c: Words; service: LocalService; chat: Chat; onChange(chat: Chat): void; onClose(): void; onSettings(): void;
}) {
  const [draft, setDraft] = useState('');
  const [live, setLive] = useState<string | null>(null);
  const [error, setError] = useState('');
  const run = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; run.current?.abort(); }; }, []);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }); }, [chat.messages.length, live]);

  const keep = (next: Chat) => {
    // The screen follows what was said even when the device could not store it.
    try { saveChat(next); } catch { if (alive.current) setError(c.noStore); }
    onChange(next);
  };
  async function answer(from: Chat) {
    const control = new AbortController();
    run.current = control;
    setLive('');
    setError('');
    let text = '', cut: LocalMessage['cut'], problem = '';
    try {
      text = await ask(bridge, service, from.messages, control.signal, (all) => { text = all; if (alive.current) setLive(all); });
    } catch (e) {
      cut = control.signal.aborted ? 'stopped' : 'failed';
      if (cut === 'failed') problem = c.errors[e instanceof LocalChatError ? e.kind : 'offline'];
    }
    run.current = null;
    if (text) keep({ ...from, at: Date.now(), messages: [...from.messages, { role: 'assistant', text, at: Date.now(), ...(cut ? { cut } : {}) }] });
    if (!alive.current) return;
    setLive(null);
    if (problem) setError(problem);
  }
  const send = () => {
    const text = draft.trim();
    if (!text || live !== null) return;
    setDraft('');
    const next = { ...chat, at: Date.now(), messages: [...chat.messages, { role: 'user' as const, text, at: Date.now() }] };
    keep(next);
    void answer(next);
  };
  const last = chat.messages[chat.messages.length - 1];
  const retry = live === null && last && (last.role === 'user' || last.cut === 'failed');
  return (
    <div className="local-room">
      <header>
        <button type="button" className="local-quiet" onClick={onClose}>‹ {c.chats}</button>
        <button type="button" className="local-quiet local-model" onClick={onSettings}>{service.model}</button>
      </header>
      <div className="local-feed">
        {chat.messages.map((m, i) => <div key={i} className="local-message" data-role={m.role}>
          {m.role === 'user' ? m.text : <Markdown text={m.text} />}
          {m.cut === 'stopped' && <small>{c.stopped}</small>}
        </div>)}
        {live !== null && <div className="local-message" data-role="assistant" aria-busy="true">{live ? <Markdown text={live} /> : <span className="local-wait" />}</div>}
        {error && <p role="alert">{error}</p>}
        {retry && <button type="button" className="local-quiet" onClick={() => {
          const messages = last.role === 'assistant' ? chat.messages.slice(0, -1) : chat.messages;
          void answer({ ...chat, messages });
        }}>{c.retry}</button>}
        <div ref={end} />
      </div>
      <form className="local-compose" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <textarea rows={1} value={draft} placeholder={c.placeholder} aria-label={c.placeholder} onChange={(e) => setDraft(e.target.value)} />
        {live === null ? <button type="submit" className="local-main" disabled={!draft.trim()}>{c.send}</button>
          : <button type="button" className="local-main" onClick={() => run.current?.abort()}>{c.stop}</button>}
      </form>
    </div>
  );
}

export function LocalChat({ bridge, locale }: { bridge: ApiBridge; locale: Locale }) {
  const c = words[locale];
  const [service, setService] = useState(loadService);
  const [keySaved, setKeySaved] = useState<boolean | null>(null);
  const [chats, setChats] = useState(loadChats);
  const [open, setOpen] = useState<Chat | null>(null);
  const [settings, setSettings] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void bridge.apiKey({ baseUrl: service.baseUrl }).catch(() => ({ saved: false })).then((r) => alive && setKeySaved(r.saved));
    return () => { alive = false; };
  }, [bridge, service.baseUrl]);
  if (keySaved === null) return null;
  if (settings || !keySaved) {
    return <Settings key={service.baseUrl + keySaved} bridge={bridge} c={c} service={service} saved={keySaved}
      onSaved={(next, saved) => { setService(next); setKeySaved(saved); setSettings(false); }}
      onBack={keySaved ? () => setSettings(false) : undefined} />;
  }
  if (open) {
    return <Room bridge={bridge} c={c} service={service} chat={open} onSettings={() => setSettings(true)}
      onClose={() => { setChats(loadChats()); setOpen(null); }}
      onChange={(next) => setOpen((cur) => cur?.id === next.id ? next : cur)} />;
  }
  return (
    <div className="local-list">
      <div className="local-actions">
        <button type="button" className="local-main" onClick={() => setOpen({ id: crypto.randomUUID(), at: Date.now(), messages: [] })}>{c.fresh}</button>
        <button type="button" className="local-quiet" onClick={() => setSettings(true)}>{c.settings}</button>
      </div>
      {chats.map((chat) => <div className="local-row" key={chat.id}>
        {removing === chat.id ? <>
          <span>{c.removeAsk}</span>
          <button type="button" className="local-quiet local-danger" onClick={() => { deleteChat(chat.id); setChats(loadChats()); setRemoving(null); }}>{c.remove}</button>
          <button type="button" className="local-quiet" onClick={() => setRemoving(null)}>{c.cancel}</button>
        </> : <>
          <button type="button" className="local-open" onClick={() => setOpen(chat)}>
            <strong title={chat.messages[0].text}>{chat.messages[0].text}</strong>
            <time>{new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(chat.at)}</time>
          </button>
          <button type="button" className="local-quiet" aria-label={c.remove} onClick={() => setRemoving(chat.id)}>×</button>
        </>}
      </div>)}
    </div>
  );
}
