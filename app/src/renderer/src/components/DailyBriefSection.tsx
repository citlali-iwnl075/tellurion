import { useCallback, useEffect, useRef, useState } from 'react';
import type { Channel } from '../../../../../protocol/index';
import type { BriefChange, DailyBrief } from '../../../../../protocol/brief';
import { useI18n } from '@/i18n';
import { BRIEF_DEFAULT_TIME, DAILY_BRIEF_UPDATED, briefNextAt, parseBriefTime } from '@/lib/dailyBrief';
import { formatCronWhen } from '@/lib/cronExpr';
import { serviceBridge } from '@/lib/service';

type Save = (change: BriefChange) => void;

function BriefEditor({ channelId, row, busy, save }: {
  channelId: string; row?: DailyBrief; busy: boolean; save: Save;
}) {
  const { t } = useI18n();
  const [time, setTime] = useState(row?.time ?? BRIEF_DEFAULT_TIME);
  const [template, setTemplate] = useState(row?.template ?? '');
  return <>
    <label className="cron-field cron-brief-time-field">
      <span className="cron-label">{t('cron.brief.time')}</span>
      <input type="time" className="cron-input cron-brief-time-input" value={time}
        disabled={busy} onChange={e=>setTime(e.target.value)} />
    </label>
    <label className="cron-field" style={{ flexBasis:'100%' }}>
      <span className="cron-label">{t('cron.brief.template')}</span>
      <textarea className="cron-input cron-textarea" rows={3} value={template} maxLength={1000}
        placeholder={t('cron.brief.placeholder')} disabled={busy} onChange={e=>setTemplate(e.target.value)} />
    </label>
    <button type="button" className="btn primary sm cron-brief-add"
      disabled={busy || !channelId || !parseBriefTime(time) || Array.from(template).length > 1000}
      onClick={()=>save({ channelId, time, template:template.trim(), enabled:row?.enabled ?? true,
        remove:false, revision:row?.revision ?? null })}>
      {t(row ? 'cron.brief.update' : 'cron.brief.add')}
    </button>
  </>;
}

export function DailyBriefSection({ channels }: { channels: Channel[] | null }) {
  const { t } = useI18n();
  const bridge = serviceBridge();
  const [briefs,setBriefs] = useState<DailyBrief[] | null>(null);
  const [channelId, setChannelId] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState<'error'|'stale'|null>(null);
  const version = useRef(0);
  const saving = useRef(false);
  const refresh = useCallback(async (manual=false) => {
    if (!bridge?.briefs || saving.current) return;
    const mine = ++version.current;
    const res = await bridge.briefs().catch(()=>null);
    if (mine !== version.current) return;
    if (!res?.ok) { setError('error'); return; }
    if (manual) setError(null);
    setBriefs(res.data);
  },[bridge]);

  // Refresh display only. Never fire a brief from the renderer.
  useEffect(()=>{
    const read = () => { void refresh(); };
    read();
    const timer = window.setInterval(read, 30_000);
    window.addEventListener(DAILY_BRIEF_UPDATED,read);
    return ()=>{
      version.current++;
      window.clearInterval(timer);
      window.removeEventListener(DAILY_BRIEF_UPDATED,read);
    };
  },[refresh]);

  if (!bridge?.briefs || !bridge.saveBrief) return null;
  const teams = (channels ?? []).filter(c=>c.kind==='team');
  const usable = teams.filter(c=>c.responder!=='off');
  const selected = usable.find(c=>c.id===channelId) ?? usable[0];
  const chosen = briefs?.find(b=>b.channelId===selected?.id);
  const save: Save = async input => {
    if (saving.current) return;
    saving.current = true;
    version.current++;
    setBusy(true);
    setError(null);
    const response = await bridge.saveBrief!(input).catch(()=>null);
    saving.current = false;
    setBusy(false);
    if (response?.ok) setBriefs(response.data);
    else {
      setError(response?.status===409 ? 'stale' : 'error');
      void refresh();
    }
  };
  function statusText(b: DailyBrief) {
    if (b.lastOutcome==='running') return t('cron.brief.running');
    const next = briefNextAt(b,Date.now());
    const parts = next===null ? [] : [t('cron.brief.next',{when:formatCronWhen(next)})];
    if (b.lastOutcome && b.lastAt) {
      const key = b.lastOutcome==='ok' ? 'cron.brief.lastOk' :
        b.lastOutcome==='empty' ? 'cron.brief.lastEmpty' : 'cron.brief.lastFailed';
      parts.push(t(key,{when:formatCronWhen(b.lastAt)}));
    }
    return parts.join(' · ');
  }
  return (
    <div className="cron-brief" aria-labelledby="cron-brief-title">
      <div className="cron-brief-head">
        <h3 id="cron-brief-title" className="cron-brief-title">{t('cron.brief.title')}</h3>
        <p className="cron-hint">{t('cron.brief.hint')}</p>
      </div>
      {error && <div role="alert">
        {t(error==='stale' ? 'cron.brief.stale' : 'cron.brief.error')}
        <button className="btn ghost sm" type="button" onClick={()=>void refresh(true)}>{t('cron.brief.refresh')}</button>
      </div>}
      {briefs && (briefs.length ? (
        <ul className="skills-list cron-list cron-brief-list" aria-label={t('cron.brief.title')}>
          {briefs.map(b=>{
            const team = teams.find(c=>c.id===b.channelId);
            const name = team?.name || (channels ? t('cron.brief.gone') : b.channelId);
            const { channelId,time,template,enabled,revision } = b;
            const config = { channelId,time,template,enabled,revision };
            return <li key={channelId} className={'skills-row cron-row cron-brief-row'+(enabled?'':' is-off')}>
              <div className="cron-row-main">
                <div className="cron-row-head">
                  <span className="skills-name cron-name cron-brief-name">{name}</span>
                  <button type="button" role="switch" aria-checked={enabled} disabled={busy || (!enabled && (!team || team.responder==='off'))}
                    aria-label={t('cron.brief.toggleLabel',{name})} className={'dc-switch'+(enabled?' on':'')}
                    onClick={()=>save({...config,enabled:!enabled,remove:false})}><span /></button>
                </div>
                <p className="cron-text cron-brief-time">{t('cron.brief.at',{time})}</p>
                <p className="cron-hint cron-brief-state">{team?.responder==='off'?t('cron.brief.responderOff'):statusText(b)}</p>
              </div>
              <div className="cron-actions">
                <button type="button" className="btn ghost sm cron-brief-remove" disabled={busy}
                  onClick={()=>save({...config,remove:true})}>{t('cron.brief.remove')}</button>
              </div>
            </li>;
          })}
        </ul>
      ) : <p className="kb-note cron-empty cron-brief-empty">{t('cron.brief.empty')}</p>)}
      <div className="cron-brief-add-row">
        <label className="cron-field cron-brief-channel-field">
          <span className="cron-label">{t('cron.brief.channel')}</span>
          <select className="cron-input cron-brief-channel" value={selected?.id ?? ''}
            disabled={busy || !usable.length} onChange={e=>setChannelId(e.target.value)}>
            {!usable.length && <option value="">{t('cron.brief.noChannels')}</option>}
            {usable.map(c=><option key={c.id} value={c.id}>{c.name?.trim() || c.id}</option>)}
          </select>
        </label>
        <BriefEditor key={(selected?.id ?? '')+':'+(chosen?.revision ?? '')} channelId={selected?.id ?? ''}
          row={chosen} busy={busy || !briefs || !selected} save={save} />
      </div>
      {!usable.length && teams.length>0 && <p className="cron-hint cron-brief-off">{t('cron.brief.responderOff')}</p>}
    </div>
  );
}
