// S457: the phone's side panel. One column answers "who, which team, how much is left";
// a phone slides it in from the left, a tablet keeps it open.
import type { ReactNode, Ref } from 'react';
import type { Locale } from '@/i18n';
import mark from '../../../../resources/brand/tellurion-app-ivory.svg';
import type { Progress } from '../../../shared/phone/wire';
import { PhoneLanguage } from './PhoneLanguage';
import { PhoneFace, TeamFaces } from './PhoneFace';
import { Tick } from './PhoneSheet';
import { PhoneQuota } from './PhoneCompose';
import { fileWords } from './PhoneFiles';
import { phoneTeamCopy } from './phoneTeamCopy';

type Team = Progress['teams'][number];
export type SidebarTeam = {
  team: Team; room: NonNullable<Team['room']>; name: string; tag?: string; ambiguous: boolean;
  pending: number; running: number;
};

export const SideIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg>;

export function TeamRows({ entries, current, locale, saving, truncated, choose, same, tick }: {
  entries: SidebarTeam[]; current?: string; locale: Locale; saving: boolean; truncated: boolean;
  choose(ref: string): void; same?(): void; tick?: boolean;
}) {
  const c = phoneTeamCopy[locale];
  return <nav aria-label={c.list} className="pt-list">
    {entries.map(({team,room,name,tag,ambiguous,pending,running},i)=>{
      const people = room.members ?? team.chat?.members ?? [];
      const tasks = room.summary ? room.summary.taskCount : truncated && !team.tasks.length ? undefined : team.tasks.length;
      return <button type="button" className="pt-entry" key={ambiguous ? room.ref+i : room.ref}
        data-room={room.ref} aria-current={room.ref===current ? 'page' : undefined}
        disabled={saving || ambiguous} onClick={()=>room.ref===current ? same?.() : choose(room.ref)}>
        <TeamFaces team={team} name={name}/>
        <span className="pt-team">
          <span className="pt-name"><bdi>{name}</bdi>{tag && <small>{tag}</small>}</span>
          <span className="pt-meta">
            {ambiguous ? c.unselectable : <>
              {pending>0 && <b>{c.approvals} {pending}</b>}
              {running>0 ? <span className="pt-busy">{c.busy}</span>
                : people.length>0 ? <span>{c.count.replace('{{n}}',String(people.length))}</span>
                : tasks!==undefined && <span>{c.tasks} {tasks}</span>}
              {!room.shared && (room.fileCount ? <span>{fileWords[locale][0]} {room.fileCount}</span> : <span>{c.locked}</span>)}
            </>}
          </span>
        </span>
        {tick && room.ref===current && <Tick/>}
      </button>;
    })}
    {!entries.length && <p role="status">{c.noMatch}</p>}
  </nav>;
}

export function PhoneSidebar({ data, locale, saving, entries, total, current, query, setQuery, choose, close, home, pick, watch, watchLabel, leave, leaveLabel, scroll }: {
  data: Progress; locale: Locale; saving: boolean; entries: SidebarTeam[]; total: number; current?: string;
  query: string; setQuery(text: string): void; choose(ref: string): void; close(): void;
  home(): void; pick?(partner: string): void; watch?(): void; watchLabel: string;
  leave?(): void; leaveLabel?: string; scroll: Ref<HTMLDivElement>;
}): ReactNode {
  const c = phoneTeamCopy[locale];
  const partners = data.partners ?? [];
  const working = new Set(data.teams.flatMap(t=>t.lanes?.filter(l=>l.runId).map(l=>l.partnerId) ?? []));
  // "Free" is only said when every team reported who is working.
  const known = data.teams.every(t=>t.lanes || t.room?.summary?.running===0);
  return <div className="pt-side">
    <div className="pt-side-head">
      <img src={mark} alt="" width="34" height="34"/>
      <strong>Tellurion</strong>
      <button type="button" className="pt-icon" aria-label={c.hideTeams} onClick={close}><SideIcon/></button>
    </div>
    {data.compose && <button type="button" className="pt-side-row pt-side-new" disabled={saving} aria-current={current ? undefined : 'page'} onClick={home}>
      <i><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></i>{c.newChat}
    </button>}
    {!data.compose && current && <button type="button" className="pt-side-row" disabled={saving} onClick={home}>{c.back}</button>}
    {(total>0 || !!query) && <label className="pt-side-row pt-find">
      <i><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.5 4.5"/></svg></i>
      <input type="search" aria-label={c.search} placeholder={c.search} maxLength={128} autoComplete="off" value={query}
        onChange={e=>setQuery(e.target.value)}/>
    </label>}
    <div className="pt-side-scroll" ref={scroll}>
      {!query && partners.length>0 && <section aria-label={c.members}>
        <h2>{c.members}</h2>
        {partners.map(p=>{
          const busy = working.has(p.id);
          return <button type="button" className="pt-entry pt-partner" key={p.id} data-partner={p.id} aria-label={c.newChat+" · "+p.name} disabled={saving || !pick} onClick={()=>pick?.(p.id)}>
            <PhoneFace face={p} busy={busy}/>
            <span className="pt-team">
              <span className="pt-name"><bdi>{p.name}</bdi></span>
              {(busy || known) && <span className="pt-meta"><span className={busy ? 'pt-busy' : undefined}>{busy ? c.busy : c.free}</span></span>}
            </span>
          </button>;
        })}
      </section>}
      {total>0 && <section>
        <h2>{c.teams} <span>{query.trim() ? entries.length+' / ' : ''}{total}</span></h2>
        <TeamRows entries={entries} current={current} locale={locale} saving={saving} truncated={data.truncated} choose={choose} same={close}/>
      </section>}
    </div>
    {partners.length>0 && <PhoneQuota partners={partners} locale={locale}/>}
    <div className="pt-side-foot">
      <PhoneLanguage locale={locale} disabled={saving}/>
      {watch && <button type="button" className="phone-screen-open" disabled={saving} onClick={watch}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4m-4 0h8"/></svg>{watchLabel}</button>}
      {leave && <button type="button" className="pt-icon" aria-label={leaveLabel} title={leaveLabel} disabled={saving} onClick={leave}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h13m-4-4 4 4-4 4M20 16H7m4-4-4 4 4 4"/></svg></button>}
    </div>
  </div>;
}
