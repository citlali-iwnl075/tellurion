import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { renameWithRetry } from '../fsRetry';
import { join } from 'node:path';
import type { LocalClient } from '../../../../protocol/local.mjs';
import type { NotifyLocale } from '../../shared/notify/settings';
import type { PartnerHealth, PartnerReport, PartnerReportItem as Item } from '../../shared/notify/partnerHealth';
import { evaluate, type Checkpoint } from './health';
import { MERGE_WINDOW_MS } from './runNotifier';

const wording = {
  'zh-CN': ['未登录', '找不到程序', '额度用完', '最近一轮失败', '连接恢复', '工作已完成', '工作暂停或仍在等待', '伙伴动态'],
  'zh-TW': ['未登入', '找不到程式', '額度用盡', '最近一輪失敗', '連線恢復', '工作已完成', '工作暫停或仍在等待', '夥伴動態'],
  en: ['signed out', 'program missing', 'quota exhausted', 'last run failed', 'connection restored', 'work completed', 'work interrupted or still waiting', 'Partner update'],
  ja: ['未ログイン', 'プログラムが見つかりません', '利用上限に到達', '直近の処理に失敗', '接続が復旧', '作業が完了', '作業中断または待機中', 'パートナーの状況'],
};

export async function sentence(items: Item[], locale: NotifyLocale, polish: (text: string, signal: AbortSignal) => Promise<string>) {
  const w = wording[locale];
  const sentence = items.map(item => {
    const i = item.kind === 'finished' ? 5 : item.kind === 'recovered' ? 4 :
      ({ signedOut: 0, missing: 1, exhausted: 2, failed: 3, ok: 6, unknown: 6 })[item.state];
    const name = item.name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').slice(0, 48);
    const place = item.channelName?.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').slice(0, 64);
    if (place) {
      if (locale === 'en') return name + ' — ' + w[i] + ' (' + place + ').';
      if (locale === 'ja') return '「' + place + '」の' + name + '：' + w[i] + '。';
      return name + '在「' + place + '」' + (i === 5 ? '做完了' : w[i]) + '。';
    }
    return name + ' ' + w[i] + (locale === 'en' ? '.' : '。');
  }).join('\n');
  const other = w[7] + (locale === 'en' ? ': ' : '：') + sentence;
  if (items.length > 1 || sentence.length > 160) return sentence;
  try {
    const signal = AbortSignal.timeout(1800);
    const result = await polish(sentence + '\n' + other, signal);
    return !signal.aborted && result === other ? other : sentence;
  } catch { return sentence; }
}

interface Watch {
  nameItems(items: Item[]): Promise<Item[]>;
  dir: string;
  client: () => LocalClient | null;
  missing: (id: string) => boolean;
  enabled: () => boolean;
  now: () => number;
  locale: () => NotifyLocale;
  change: (value: PartnerHealth | null) => void;
  report: (value: PartnerReport) => void;
  polish: (text: string, signal: AbortSignal) => Promise<string>;
}

export function watchHealth(opt: Watch) {
  const folder = join(opt.dir, 'notify'), file = join(folder, 'health-v1.json');
  let prior: Checkpoint | null = null, loaded = false, disposed = false;
  let pending: Item[] = [], generation = 0;
  let inflight: Promise<PartnerHealth | null> | undefined;
  let flush: ReturnType<typeof setTimeout> | undefined, wake: ReturnType<typeof setTimeout> | undefined;
  async function persist(next: Checkpoint) {
    const tmp = file + '.' + randomUUID();
    await mkdir(folder, { recursive: true });
    try {
      await writeFile(tmp, JSON.stringify(next), { flag: 'wx' });
      await renameWithRetry({ rename }, tmp, file);
    } finally { await unlink(tmp).catch(() => { }); }
  }
  function drop() {
    generation++;
    pending = [];
    clearTimeout(flush);
    flush = undefined;
  }
  function queue(items: Item[]) {
    if (!opt.enabled() || !items.length) return;
    pending.push(...items);
    if (flush) return;
    const ticket = generation;
    flush = setTimeout(async () => {
      flush = undefined;
      const raw = pending;
      pending = [];
      if (disposed || !opt.enabled()) return;
      const batch = await opt.nameItems(raw).catch(() => raw);
      if (!batch.length || disposed || ticket !== generation || !opt.enabled()) return;
      const text = await sentence(batch, opt.locale(), opt.polish);
      if (!disposed && ticket === generation && opt.enabled())
        opt.report({ id: randomUUID(), at: opt.now(), text, items: batch });
    }, MERGE_WINDOW_MS);
  }
  async function sample(): Promise<PartnerHealth | null> {
    const client = opt.client();
    if (disposed || !client) return null;
    if (!loaded) {
      try {
        const saved = JSON.parse(await readFile(file, 'utf8'));
        if (Number.isSafeInteger(saved.seq) && saved.seq >= 0 &&
          [saved.states, saved.latest, saved.waiting, saved.seen].every(Array.isArray) &&
          saved.states.every((s: unknown) => Array.isArray(s) && typeof s[0] === 'string' &&
            ['unknown', 'ok', 'failed', 'missing', 'signedOut', 'exhausted'].includes(s[1])) &&
          [...saved.latest, ...saved.waiting].every(e => typeof e?.partnerId === 'string' && typeof e.runId === 'string' &&
            Number.isSafeInteger(e.seq) && e.seq <= saved.seq && Number.isSafeInteger(e.at))) prior = saved;
      } catch { /* first use or unreadable: establish a silent baseline */ }
      loaded = true;
    }
    const [list, quota, holds] = await Promise.all([client.request('/v1/partners'), client.request('/v1/quota'),
    client.request('/v1/internal/partner-limits')]);
    if (prior && prior.seq > list.seq) prior = null;
    const since = prior?.seq ?? 0;
    const { events, running } = await client.request(`/v1/internal/partner-health?after=${since}`);
    if (disposed || client !== opt.client()) return null;
    const now = opt.now();
    const missing = new Set(list.items.filter(p => opt.missing(p.id)).map(p => p.id));
    const { next, rows, items } = evaluate(prior, { partners: list.items, quota: quota.items, holds, events, running: new Set(running), now, missing });
    // Commit the receipt before notifying. A failed write must not produce
    // another toast on every retry, or replay a disabled notification.
    if (JSON.stringify(next) !== JSON.stringify(prior)) await persist(next);
    prior = next;
    if (disposed || client !== opt.client()) return null;
    queue(items);
    if (events.length === 256 && since > 0) schedule();
    return { checkedAt: now, rows };
  }
  function check() {
    if (!inflight) { clearTimeout(wake); wake = undefined; }
    return inflight ??= sample().catch(() => null).then(value => {
      if (!disposed) opt.change(value);
      return value;
    }).finally(() => { inflight = undefined; });
  }
  function schedule() {
    if (!wake && !disposed) wake = setTimeout(() => { wake = undefined; void check(); }, 1000);
  }
  const poll = setInterval(check, 30000);
  schedule();
  return { check, schedule, drop, dispose() { disposed = true; drop(); clearInterval(poll); clearTimeout(wake); } };
}
