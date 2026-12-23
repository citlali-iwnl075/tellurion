import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Locale } from '@/i18n';
import { PhoneInbox } from './PhoneInbox';
import { ChatScroll } from './ChatScroll';
import { historyWords, toEndWords } from './PhoneHistory';
import type { InboxDecision, Progress, TeamDisplay } from '../../../shared/phone/wire';
import { fileWords } from './PhoneFiles';
import { partnerQuotaHint } from './PhoneCompose';
import { MemberPill, PillSlot, type PillInfo } from './PhonePills';
import { phoneTeamCopy } from './phoneTeamCopy';
import { PhoneRoomPanel, type PanelMode } from './PhoneRoomPanel';
import { PhoneSectionView, sectionWords, type LoadSection } from './PhoneSections';

export const memberPermissions = {
  'zh-CN': { ask: '每次都问', 'auto-edit': '自动改文件', 'full-auto': '全自动' },
  'zh-TW': { ask: '每次都問', 'auto-edit': '自動改檔案', 'full-auto': '全自動' },
  en: { ask: 'Always ask', 'auto-edit': 'Auto-edit', 'full-auto': 'Full auto' },
  ja: { ask: '毎回確認', 'auto-edit': '自動編集', 'full-auto': '全自動' },
};
const closeBoard = { 'zh-CN':'收起任务看板', 'zh-TW':'收起任務看板', en:'Close task board', ja:'タスクボードを閉じる' };

function boardMode(): PanelMode {
  if (window.innerWidth < 700 || window.innerHeight <= 540) return 'tab';
  return window.innerWidth < 1100 ? 'drawer' : 'side';
}

type Team = Progress['teams'][number];
type Props = {
  locale: Locale;
  team: Team;
  partners: Progress['partners'];
  truncated: boolean;
  approvalCount: number;
  approvals: ReactNode;
  active: number;
  board: ReactNode;
  channel: ReactNode;
  files: ReactNode;
  composer: ReactNode;
  saving: boolean;
  disabled?:boolean;
  decide?(input:InboxDecision):void;
  /** Set when the computer lets this phone open more than titles (S453). */
  load?: LoadSection;
};
type Tab = 'channel'|'board'|'files'|'submissions'|'memory'|'usage';

export function PhoneTeamRoom({ locale, team, partners, truncated, approvalCount, approvals, active, board, channel, files, composer, saving, disabled, decide, load }: Props) {
  const c = phoneTeamCopy[locale];
  const room = team.room!;
  const [tab,setTab] = useState<Tab>(!room.shared && room.fileCount ? 'files' : 'channel');
  const allowed = load ? room.sections ?? [] : [];
  const extra = (['submissions','memory','usage'] as const).filter(s=>allowed.includes(s));
  // A right taken back on the computer closes its panel on the next poll.
  const visible = (tab==='files' && !room.fileCount) || (tab!=='channel' && tab!=='board' && tab!=='files' && !extra.includes(tab))
    ? 'channel' : tab;
  const [mode, setMode] = useState(boardMode);
  const opener = useRef<HTMLButtonElement | null>(null);
  const panel = visible==='channel' || visible==='files' ? null : visible;
  const words = sectionWords[locale];
  const openPanel = (button: HTMLButtonElement, name: typeof extra[number] | 'board' = 'board') => {
    opener.current = button;
    // The row of tabs scrolls on a phone; a half-visible tab moves into view when chosen.
    button.scrollIntoView?.({block:'nearest',inline:'nearest'});
    setTab(name);
  };
  const close = () => {
    if (saving) return;
    // The modal must release the rest of the document before focus can return.
    setTab('channel');
    opener.current?.focus({preventScroll:true});
  };
  useLayoutEffect(()=>{
    const resize = () => setMode(boardMode());
    window.addEventListener('resize',resize);
    return () => window.removeEventListener('resize',resize);
  },[]);
  // S480: the chat runs under the glass above and below it, so its padding follows their real height.
  const page = useRef<HTMLElement>(null);
  const sizes = useRef<ResizeObserver | null>(null);
  useLayoutEffect(()=>{
    const el = page.current, pane = el?.querySelector<HTMLElement>(':scope > .pt-pane');
    if (!el || !pane) return;
    const measure = () => {
      if (!pane.offsetHeight) return;
      let above = pane.previousElementSibling;
      while (above && !above.getBoundingClientRect().height) above = above.previousElementSibling;
      const foot = pane.querySelector(':scope > :is(.pt-running, .pt-reply, .pt-no-members)');
      const head = above ? above.getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop : 0;
      const dock = foot ? pane.getBoundingClientRect().bottom - foot.getBoundingClientRect().top : 0;
      el.style.setProperty('--head',`${Math.round(head)}px`);
      el.style.setProperty('--dock',`${Math.round(dock)}px`);
    };
    measure();
    if (typeof ResizeObserver==='undefined') return;
    sizes.current?.disconnect();
    sizes.current = new ResizeObserver(measure);
    for (const child of [...el.children,...pane.children]) if (!child.matches('.pt-history, .pt-to-end')) sizes.current.observe(child);
  });
  useEffect(()=>()=>sizes.current?.disconnect(),[]);
  const members:TeamDisplay[] | undefined = room.members ?? team.chat?.members ?? team.lanes?.map(lane=>({id:lane.partnerId,name:lane.name}));
  const running = new Set(team.lanes?.filter(lane=>lane.runId).map(lane=>lane.partnerId));
  const quota = new Map(partners?.map(partner=>[partner.id,partner]));
  const [slot,setSlot] = useState<HTMLElement|null>(null);
  const info = new Map<string,PillInfo>(members?.map(member=>[member.id,{
    face:member,
    busy:member.state==='running' || running.has(member.id),
    status:member.state==='running' || running.has(member.id) ? c.busy :
      member.state==='idle' ? c.free : member.state==='queued' ? historyWords[locale][6] : '',
    hint:partnerQuotaHint(quota.get(member.id),locale),
  }]));
  const pills = useMemo(()=>({slot,info}),[slot,JSON.stringify([...info])]);
  return <PillSlot.Provider value={pills}><section className="pt-room" ref={page} data-board={panel ? mode : undefined} aria-label={team.name}>
    {/* The composer draws its recipient buttons into an element React never fills or reuses itself. */}
    {members?.length ? <div key="members" className="pt-members" role="list" aria-label={c.members}>
      {composer ? <div key="slot" role="presentation" className="pt-slot" ref={setSlot}/>
        : members.map(member=><div role="listitem" key={member.id}><MemberPill id={member.id} name={member.name} info={info.get(member.id)}/></div>)}
    </div> : <div key="none" className="pt-no-members">{team.chat || room.members ? c.noMembers : c.unavailable}</div>}
    <div className="pt-tabs-glass"><div className="pt-tabs">
      <button type="button" aria-pressed={visible==='channel'} disabled={saving} onClick={()=>setTab('channel')}>{c.channel}</button>
      <button type="button" aria-pressed={visible==='board'} disabled={saving} onClick={e=>openPanel(e.currentTarget)}>
        {c.board} <span>{truncated && !team.tasks.length ? '—' : team.tasks.length}</span>
      </button>
      {!!room.fileCount && <button type="button" aria-pressed={visible==='files'} disabled={saving}
        onClick={()=>setTab('files')}>{fileWords[locale][0]} <span>{room.fileCount}</span></button>}
      {extra.map(name=><button key={name} type="button" aria-pressed={visible===name} disabled={saving}
        onClick={e=>openPanel(e.currentTarget,name)}>{words[name]}</button>)}
    </div></div>
    {(room.inbox || !!team.lanes?.length) && <PhoneInbox key={room.ref} mode={visible==='channel' ? mode : 'tab'} locale={locale} view={room.inbox} room={room.ref} disabled={disabled} decide={decide}
      approvalCount={approvalCount} approvals={approvals} saving={saving} truncated={truncated}
      expired={team.lanes?.some(l=>l.approvals?.some(a=>a.expiresAt<=Date.now()))} />}
    <div className="pt-pane" hidden={visible==='files' || (!!panel && mode==='tab')}>
      <ChatScroll key={room.ref} page={room.history?.current ?? 'recent'} label={toEndWords[locale]}
        last={room.history ? room.history.lines[0]?.key ?? '' : String(room.recent?.at(-1)?.time ?? '')}
        own={!!(room.history ? room.history.lines[0]?.own : room.recent?.at(-1)?.own)}>{channel}</ChatScroll>
      {!!active && <button className="pt-running" type="button" disabled={saving} onClick={e=>openPanel(e.currentTarget)}>
        {c.work} {active} · {c.board}
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
      </button>}
      {composer ? <div className="pt-reply">{composer}</div>
        : !!team.lanes?.length && <div className="pt-no-members">{c.assign}</div>}
    </div>
    {panel && <PhoneRoomPanel mode={mode} title={panel==='board' ? c.board : words[panel]} saving={saving} close={close}
      label={panel==='board' ? closeBoard[locale] : words.close.replace('{{name}}',words[panel])}>
      {panel==='board' ? <>{board}{allowed.includes('tasks')
          ? <PhoneSectionView key="tasks" section="tasks" locale={locale} disabled={!!disabled} load={load!} />
          : !truncated && team.tasks.length===0 && <p>{c.noBoard}</p>}</>
        : <PhoneSectionView key={panel} section={panel} locale={locale} disabled={!!disabled} load={load!} />}
    </PhoneRoomPanel>}
    {visible==='files' && <div className="pt-work">{files}</div>}
  </section></PillSlot.Provider>;
}
