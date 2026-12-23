import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Locale } from '@/i18n';
import type { PhoneSection, PhoneSectionItems, PhoneSectionPage } from '../../../shared/phone/wire';
import './phoneSections.css';

// S453: task details, submissions, team memory and token use, read only. Nothing is asked for
// until the panel is open, and nothing is kept once it closes.

type Item<S extends PhoneSection> = PhoneSectionItems[S] & { clipped?: true };
/** null: something else took the connection first. Throws when the computer refused or is gone. */
export type LoadSection = <S extends PhoneSection>(section: S, cursor?: string) => Promise<PhoneSectionPage<S> | null>;

export const sectionWords = {
  'zh-CN': {
    tasks: '任务看板', submissions: '提交', memory: '记忆本', usage: '用量', close: '收起{{name}}',
    loading: '正在读取…', failed: '没读到，电脑可能刚断线。', retry: '重试', refresh: '刷新', more: '更多',
    noTasks: '看板上还没有任务。', noSubmissions: '还没有提交。', noMemory: '还没有记忆。', noUsage: '这周还没有用量。',
    clipped: '已截短，完整内容请在电脑上看。', waiting: '等这些先完成', version: '第 {{n}} 版', files: '文件',
    day: '今天', week: '本周', input: '输入', output: '输出', unknown: '没有记录',
    pending: '待处理', in_progress: '进行中', completed: '已完成',
  },
  'zh-TW': {
    tasks: '任務看板', submissions: '提交', memory: '記憶本', usage: '用量', close: '收起{{name}}',
    loading: '正在讀取…', failed: '沒讀到，電腦可能剛斷線。', retry: '重試', refresh: '重新整理', more: '更多',
    noTasks: '看板上還沒有任務。', noSubmissions: '還沒有提交。', noMemory: '還沒有記憶。', noUsage: '這週還沒有用量。',
    clipped: '內容已截短，請到電腦上看全文。', waiting: '等這些先完成', version: '第 {{n}} 版', files: '檔案',
    day: '今天', week: '本週', input: '輸入', output: '輸出', unknown: '沒有紀錄',
    pending: '待處理', in_progress: '進行中', completed: '已完成',
  },
  en: {
    tasks: 'Task board', submissions: 'Submissions', memory: 'Memory', usage: 'Usage', close: 'Close {{name}}',
    loading: 'Loading…', failed: 'Could not load. The computer may have disconnected.', retry: 'Retry', refresh: 'Refresh', more: 'More',
    noTasks: 'No tasks on the board.', noSubmissions: 'No submissions yet.', noMemory: 'No memories yet.', noUsage: 'No usage this week.',
    clipped: 'Shortened. Read the rest on your computer.', waiting: 'Waiting for', version: 'Version {{n}}', files: 'Files',
    day: 'Today', week: 'This week', input: 'Input', output: 'Output', unknown: 'Not recorded',
    pending: 'To do', in_progress: 'In progress', completed: 'Done',
  },
  ja: {
    tasks: 'タスクボード', submissions: '提出物', memory: 'メモリ', usage: '使用量', close: '{{name}}を閉じる',
    loading: '読み込み中…', failed: '読み込めませんでした。パソコンとの接続が切れた可能性があります。', retry: '再試行', refresh: '更新', more: 'さらに表示',
    noTasks: 'タスクはまだありません。', noSubmissions: '提出物はまだありません。', noMemory: 'まだメモリはありません。', noUsage: '今週の使用量はまだありません。',
    clipped: '省略されています。全文はパソコンで確認できます。', waiting: '先に終わるのを待っているもの', version: '第 {{n}} 版', files: 'ファイル',
    day: '今日', week: '今週', input: '入力', output: '出力', unknown: '記録なし',
    pending: '未着手', in_progress: '進行中', completed: '完了',
  },
};
type Words = typeof sectionWords['en'];
const EMPTY = { tasks: 'noTasks', submissions: 'noSubmissions', memory: 'noMemory', usage: 'noUsage' } as const;

function Time({ at, locale }: { at: number; locale: Locale }) {
  return <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>;
}

/** One line at rest, everything on tap. Rows with nothing more to say are not buttons. */
function Fold({ title, meta, tag, children }: { title: string; meta: ReactNode; tag?: ReactNode; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const head = <><span className="ps-title"><b dir="auto">{title}</b>{tag}</span><span className="ps-meta">{meta}</span></>;
  return <li className="ps-row">
    {children ? <button type="button" className="ps-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{head}</button>
      : <div className="ps-head">{head}</div>}
    {open && children && <div className="ps-body">{children}</div>}
  </li>;
}

function Tasks({ items, w, locale }: { items: Item<'tasks'>[]; w: Words; locale: Locale }) {
  return <ul className="ps-list">{items.map((t) => {
    const status = t.status === 'pending' || t.status === 'in_progress' || t.status === 'completed' ? t.status : null;
    const more = !!(t.description || t.waitingFor?.length || t.clipped);
    return <Fold key={t.id} title={t.title} tag={<small className="ps-tag" data-status={status ?? undefined}>{status ? w[status] : '—'}</small>}
      meta={<>{t.owner && <bdi>{t.owner}</bdi>}<Time at={t.updatedAt} locale={locale} /></>}>
      {more && <>
        {t.description && <p dir="auto">{t.description}</p>}
        {!!t.waitingFor?.length && <><h4>{w.waiting}</h4><ul className="ps-names">{t.waitingFor.map((name, i) => <li key={i} dir="auto">{name}</li>)}</ul></>}
        {t.clipped && <small>{w.clipped}</small>}
      </>}
    </Fold>;
  })}</ul>;
}

function Submissions({ items, w, locale }: { items: Item<'submissions'>[]; w: Words; locale: Locale }) {
  return <ul className="ps-list">{items.map((s) => <Fold key={s.id} title={s.title}
    tag={s.version > 1 ? <small className="ps-tag">{w.version.replace('{{n}}', String(s.version))}</small> : undefined}
    meta={<><bdi>{s.partner}</bdi><Time at={s.createdAt} locale={locale} /></>}>
    {(s.summary || s.files.length > 0 || s.clipped) && <>
      {s.summary && <p dir="auto">{s.summary}</p>}
      {s.files.length > 0 && <><h4>{w.files}</h4><ul className="ps-names">{s.files.map((name, i) => <li key={i} dir="auto">{name}</li>)}</ul></>}
      {s.clipped && <small>{w.clipped}</small>}
    </>}
  </Fold>)}</ul>;
}

function Memory({ items, w, locale }: { items: Item<'memory'>[]; w: Words; locale: Locale }) {
  return <ul className="ps-list">{items.map((m) => <li key={m.id} className="ps-row ps-note">
    <p dir="auto">{m.text}</p>
    <span className="ps-meta">{m.author && <bdi>{m.author}</bdi>}<Time at={m.updatedAt} locale={locale} /></span>
    {m.clipped && <small>{w.clipped}</small>}
  </li>)}</ul>;
}

function Usage({ items, w, locale }: { items: Item<'usage'>[]; w: Words; locale: Locale }) {
  const count = (n: number | null) => n === null ? w.unknown : n.toLocaleString(locale);
  return <>{(['day', 'week'] as const).map((period) => {
    const rows = items.filter((u) => u.period === period);
    return rows.length > 0 && <section key={period} className="ps-usage">
      <h3>{w[period]}</h3>
      <ul className="ps-list">{rows.map((u, i) => <li key={i} className="ps-row ps-use">
        <span className="ps-title"><b dir="auto">{u.partner}</b>{u.model && <small dir="auto">{u.model}</small>}</span>
        <dl><div><dt>{w.input}</dt><dd>{count(u.inputTokens)}</dd></div><div><dt>{w.output}</dt><dd>{count(u.outputTokens)}</dd></div></dl>
      </li>)}</ul>
    </section>;
  })}</>;
}

export function PhoneSectionView<S extends PhoneSection>({ section, locale, disabled, load }: {
  section: S; locale: Locale; disabled: boolean; load: LoadSection;
}) {
  const w = sectionWords[locale];
  const [page, setPage] = useState<PhoneSectionPage | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const turn = useRef(0);
  const read = async (cursor?: string) => {
    const mine = ++turn.current;
    setState('loading');
    let next: PhoneSectionPage | null = null;
    try { next = await load<PhoneSection>(section, cursor); } catch { /* Shown as failed below. */ }
    if (mine !== turn.current) return;
    if (!next) { setState('failed'); return; }
    const got = next;
    // Rows can move between pages while the board changes; keep the first copy of each.
    setPage((old) => {
      if (!cursor || !old) return got;
      const seen = new Set(old.items.flatMap((x) => 'id' in x ? [x.id] : []));
      return { ...got, items: [...old.items, ...got.items.filter((x) => !('id' in x) || !seen.has(x.id))] } as PhoneSectionPage;
    });
    setState('ready');
  };
  const reading = useRef(read);
  reading.current = read;
  useEffect(() => {
    void reading.current();
    return () => { turn.current++; };
  }, [section]);
  const busy = state === 'loading';
  return <div className="ps-panel" aria-busy={busy}>
    {page && (page.items.length === 0 ? <p>{w[EMPTY[section]]}</p>
      : page.section === 'tasks' ? <Tasks items={page.items} w={w} locale={locale} />
        : page.section === 'submissions' ? <Submissions items={page.items} w={w} locale={locale} />
          : page.section === 'memory' ? <Memory items={page.items} w={w} locale={locale} />
            : <Usage items={page.items} w={w} locale={locale} />)}
    {!page && busy && <p role="status">{w.loading}</p>}
    {state === 'failed' && <p role="alert">{w.failed}</p>}
    {(page || !busy) && <div className="pt-page">
      {state !== 'failed' && page?.next && <button type="button" disabled={disabled || busy} onClick={() => void read(page.next)}>{w.more}</button>}
      <button type="button" disabled={disabled || busy} onClick={() => void read()}>{state === 'failed' ? w.retry : w.refresh}</button>
    </div>}
  </div>;
}
