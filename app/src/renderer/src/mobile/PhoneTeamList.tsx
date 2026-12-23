import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { Locale } from '@/i18n';
import { rubberBand } from '@/lib/fluid/physics';
import { haptic } from '@/lib/haptics';
import type { Progress } from '../../../shared/phone/wire';
import { classify } from '../lib/useDevice';
import { memberPermissions } from './PhoneTeamRoom';
import { PhoneFace } from './PhoneFace';
import { slideAway } from './phoneGlass';
import { PhoneSheet } from './PhoneSheet';
import { PhoneSidebar, SideIcon, TeamRows } from './PhoneSidebar';
import { phoneTeamCopy, phoneTeamLabels } from './phoneTeamCopy';

type Team = Progress['teams'][number];
export type PartnerPick = { partner: string; at: number };
type Props = {
  data: Progress;
  locale: Locale;
  opened: string | null;
  saving: boolean;
  onOpen(ref: string): void;
  home(pick?: PartnerPick): ReactNode;
  /** One short line under the title: is this phone connected, and may it send? */
  status: ReactNode;
  /** Transfers, the result of the last action and trimmed data. */
  notice: ReactNode;
  watch?(): void;
  watchLabel: string;
  leave?(): void;
  leaveLabel?: string;
  help: ReactNode;
  children(team: Team): ReactNode;
};

// A phone, or a short landscape tablet, slides the side panel over the page.
function directoryLayout() {
  const device = classify(window.innerWidth);
  return device === 'phone' || (device === 'tablet' && window.innerHeight <= 540) ? 'drawer' : 'rail';
}

// Keep names for presentation only. The full room reference also distinguishes
// a deleted team from a new team with the same display name.
export function PhoneTeamList({ data, locale, opened, saving, onOpen, home, status, notice, watch, watchLabel, leave, leaveLabel, help, children }: Props) {
  const c = phoneTeamCopy[locale];
  const [query,setQuery] = useState('');
  const [info,setInfo] = useState(false);
  const [hideList,setHideList] = useState(false);
  const [drawer,setDrawer] = useState(false);
  const [sheet,setSheet] = useState(false);
  const [find,setFind] = useState('');
  const [pick,setPick] = useState<PartnerPick>();
  const [layout,setLayout] = useState(directoryLayout);
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const resized = ()=>setLayout(directoryLayout());
    window.addEventListener('resize', resized);
    return ()=>window.removeEventListener('resize', resized);
  },[]);
  const rows = phoneTeamLabels(data.teams,locale).flatMap(row=>row.team.room ? [{...row,room:row.team.room}] : []);
  const selected = rows.find(row=>row.room.ref===opened && !row.ambiguous);
  const current = selected?.room.ref;
  // The sheet searches on its own and leaves the side panel's search as it was.
  const filter = (sheet ? find : query).trim().toLocaleLowerCase(locale);

  // Only one timer for all directory badges, including entries outside the viewport.
  const [,refresh] = useState(0);
  const now = Date.now();
  let nearest = Infinity;
  const rail = layout==='rail' && !hideList;
  // Without permission to send, the home page has nothing to write in, so it lists the teams.
  const listHome = !selected && !data.compose && !rail && rows.length>0;
  const entries = (rail || drawer || listHome || sheet ? rows.filter(t=>t.label.toLocaleLowerCase(locale).includes(filter)) : []).map(row => {
    let pending = 0, running = 0;
    for (const lane of row.team.lanes ?? []) {
      if (lane.runId) running++;
      for (const card of lane.approvals ?? []) {
        if (card.expiresAt > now) {
          pending++;
          nearest = Math.min(nearest,card.expiresAt);
        }
      }
    }
    if (!row.team.lanes && row.room.summary) {
      pending=row.room.summary.approvals ?? 0;
      running=row.room.summary.running ?? 0;
    }
    return {...row,pending,running};
  });
  useEffect(()=>{
    if (!Number.isFinite(nearest)) return;
    const timer = setTimeout(()=>refresh(n=>n+1), Math.min(2147483647, Math.max(0,nearest-Date.now())));
    return ()=>clearTimeout(timer);
  },[nearest]);

  const open = drawer && layout==='drawer';
  useLayoutEffect(()=>{
    if (layout!=='drawer') setDrawer(false);
    else if (drawer && !dialog.current?.open) dialog.current?.showModal?.();
  },[drawer,layout]);
  useLayoutEffect(()=>{
    if (current && (rail || open)) scroll.current?.querySelector('[aria-current]')?.scrollIntoView?.({block:'nearest'});
  },[current,rail,open]);
  const last = useRef(current);
  useLayoutEffect(()=>{
    if (current && current!==last.current) picker.current?.focus({preventScroll:true});
    else if (!current && last.current) opener.current?.focus({preventScroll:true});
    last.current = current;
  },[current]);

  function hide() {
    if (layout==='drawer') setDrawer(false);
    else setHideList(true);
  }
  function choose(ref:string) {
    if (saving) return;
    setPick(undefined);
    setInfo(false);
    setDrawer(false);
    setSheet(false);
    onOpen(ref);
  }
  function goHome(partner?:string) {
    if (saving) return;
    if (current) choose(current);
    else setDrawer(false);
    setPick(partner ? {partner, at:Date.now()} : undefined);
  }
  const side = (rail || open) && <PhoneSidebar data={data} locale={locale} saving={saving} entries={entries} total={rows.length}
    current={current} query={query} setQuery={setQuery} choose={choose} close={hide} home={()=>goHome()}
    pick={data.compose && goHome} watch={watch} watchLabel={watchLabel} leave={leave} leaveLabel={leaveLabel} scroll={scroll}/>;
  // Swipe left on the open panel to put it away.
  const swipe = useRef<{x:number;y:number;at:number;on:boolean}|null>(null);
  const putAway = () => slideAway(dialog.current,'-110% 0',()=>setDrawer(false));
  function swipeEnd(e:PointerEvent, cancelled=false) {
    const from = swipe.current;
    swipe.current = null;
    if (!from?.on) return;
    const el = dialog.current!;
    delete el.dataset['drag'];
    const x = e.clientX-from.x;
    if (!cancelled && (x<-90 || (x<-24 && x/Math.max(1,e.timeStamp-from.at)<-.5))) { haptic('snap'); putAway(); }
    else el.style.translate = '';
  }
  const members = selected?.room.members;
  return <div className="phone-hub" data-selected={!!selected} data-sidebar={rail} data-layout={layout}>
    <header className="pt-top">
      {!rail ? <button type="button" ref={opener} className="pt-icon" aria-label={c.showTeams} aria-expanded={open}
        onClick={()=>layout==='drawer' ? setDrawer(true) : setHideList(false)}><SideIcon/></button> : <span/>}
      <div className="pt-title">
        {selected ? <button type="button" ref={picker} className="pt-switch" aria-label={`${c.switchTeam} · ${selected.name}`} aria-haspopup="dialog"
          aria-expanded={sheet} disabled={saving} onClick={()=>{ setFind(''); setSheet(true); }}>
          <bdi>{selected.name}</bdi>
          {selected.tag && <small>{selected.tag}</small>}
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </button> : <h1>Tellurion</h1>}
        {status}
      </div>
      <button type="button" className="pt-icon" aria-label={c.help} aria-expanded={info} onClick={()=>setInfo(v=>!v)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.4 9a2.65 2.65 0 1 1 4.1 2.3Q12 12 12 13.7M12 17h.01"/></svg>
      </button>
    </header>
    {info && <div className="pt-help">
      {members?.some(m=>m.permission || m.model) && <ul className="pt-roster">
        {members.map(m=><li key={m.id}><PhoneFace face={m}/><span><bdi>{m.name}</bdi>
          <small>{m.permission && <bdi>{memberPermissions[locale][m.permission]}</bdi>}{m.model && <bdi>{m.model}</bdi>}</small></span></li>)}
      </ul>}
      <p>{c.helpText}</p>
      {help}
    </div>}
    {notice}
    <div className="pt-layout">
      {rail && <aside className="pt-rail" aria-label={c.list}>{side}</aside>}
      {selected ? children(selected.team) : <div className="pt-welcome" key="welcome">
        {data.compose && <h2>{c.hello}</h2>}
        {home(pick)}
        {listHome && <TeamRows entries={entries} locale={locale} saving={saving} truncated={data.truncated} choose={choose}/>}
      </div>}
    </div>
    {sheet && selected && <PhoneSheet title={c.switchTeam} onClose={()=>setSheet(false)}>
      {rows.length>7 && <label className="pt-find">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.5 4.5"/></svg>
        <input type="search" aria-label={c.search} placeholder={c.search} maxLength={128} autoComplete="off" value={find} onChange={e=>setFind(e.target.value)}/>
      </label>}
      <TeamRows entries={entries} current={current} locale={locale} saving={saving} truncated={data.truncated} choose={choose} same={()=>setSheet(false)} tick/>
    </PhoneSheet>}
    {open && <dialog className="pt-drawer" ref={dialog} aria-label={c.list} onClose={()=>setDrawer(false)}
      onClick={event=>{ if (event.target===dialog.current) putAway(); }}
      onPointerDown={e=>{
        // The quota strip scrolls sideways itself.
        if (!(e.target as Element).closest('.phone-compose-quota-list, input')) swipe.current={x:e.clientX,y:e.clientY,at:e.timeStamp,on:false};
      }}
      onPointerMove={e=>{
        const from=swipe.current;
        if (!from) return;
        const x=e.clientX-from.x, y=e.clientY-from.y;
        if (!from.on) {
          if (Math.abs(y)>10 && Math.abs(y)>Math.abs(x)) { swipe.current=null; return; }
          if (Math.abs(x)<10) return;
          from.on=true;
          dialog.current!.dataset['drag']='';
        }
        dialog.current!.style.translate=`${x>0 ? rubberBand(x,60) : x}px 0`;
      }} onPointerUp={e=>swipeEnd(e)} onPointerCancel={e=>swipeEnd(e,true)}>
      {side}
    </dialog>}
  </div>;
}
