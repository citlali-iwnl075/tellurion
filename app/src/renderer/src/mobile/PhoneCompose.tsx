import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Locale } from '@/i18n';
import type {
  PhonePartner,
  PhonePost,
  Progress,
} from '../../../shared/phone/wire';
import { validTask } from './link';
import { PhoneVoice } from './PhoneVoice';
import { MemberPill, PillSlot, type PillInfo } from './PhonePills';
import type { Clip } from './speechLink';
import { phoneTeamCopy, phoneTeamLabels } from './phoneTeamCopy';
import { TeamFaces } from './PhoneFace';
import { PhoneSheet, Tick } from './PhoneSheet';
import { PhoneDrafts, draftWords, type ChangeDrafts } from './PhoneDrafts';
import './phoneCompose.css';

export type { PhonePost, Progress, PhonePartner };
export type PhoneQuotaWindow = PhonePartner['windows'][number];
export type PhoneComposeSetup = NonNullable<Progress['compose']>;
export type PhoneChat = NonNullable<Progress['teams'][number]['chat']>;

type Props = {
  /** Partner tapped in the side panel; each new tap selects that one partner. */
  pick?: { partner: string; at: number };
  data: Progress;
  locale: Locale;
  disabled: boolean;
  team?: Progress['teams'][number];
  attachment?: PhonePost['upload'];
  fileControl?: ReactNode;
  submit: (input: PhonePost) => Promise<boolean>;
  /** S406: only given when the computer can turn a recording into text. */
  listen?: (clip: Clip) => Promise<string>;
  /** S485: changes the computer's draft box; used when the team's room lists drafts. */
  drafts?: ChangeDrafts;
};

const MAX_RECIPIENTS = 12;

const composeCopy = {
  'zh-CN': {
    quota: '额度',
    noQuota: '还没有额度资料',
    stale: '资料较旧',
    used: '已用 {{p}}%',
    reset: '{{t}} 重置',
    balance: '余额 {{text}}',
    justNow: '刚刚',
    minutesAgo: '{{n}} 分钟前',
    hoursAgo: '{{n}} 小时前',
    daysAgo: '{{n}} 天前',
    hour: '{{n}} 小时',
    day: '{{n}} 天',
    newChat: '新会话',
    all: '全体',
    placeholderNew: '想让伙伴做什么？',
    sendTo: '发到',
    newTeam: '新团队',
    send: '发送',
    placeholderTeam: '先点上面的伙伴，再发消息',
    messageTo: '发消息给 {{name}}',
    choose: '点一下名字，选要发给谁。',
    ideas: ['看看现在各队做到哪了，用几句话告诉我', '帮我把今天要做的事排个顺序', '查一个主题，整理成重点给我'],
    tooLong: '太长了，中文最多约 250 字。',
    tooMany: '一次最多点名 12 位伙伴',
    dispatchOff: '电脑上的伙伴调用关着，消息会送到，伙伴不会开工。',
  },
  'zh-TW': {
    quota: '額度',
    noQuota: '還沒有額度資料',
    stale: '資料較舊',
    used: '已用 {{p}}%',
    reset: '{{t}} 重置',
    balance: '餘額 {{text}}',
    justNow: '剛剛',
    minutesAgo: '{{n}} 分鐘前',
    hoursAgo: '{{n}} 小時前',
    daysAgo: '{{n}} 天前',
    hour: '{{n}} 小時',
    day: '{{n}} 天',
    newChat: '新會話',
    all: '全體',
    placeholderNew: '想讓夥伴做什麼？',
    sendTo: '發到',
    newTeam: '新團隊',
    send: '傳送',
    placeholderTeam: '先點上面的夥伴，再傳訊息',
    messageTo: '傳訊息給 {{name}}',
    choose: '點一下名字，選要傳給誰。',
    ideas: ['看看現在各隊做到哪了，用幾句話告訴我', '幫我把今天要做的事排個順序', '查一個主題，整理成重點給我'],
    tooLong: '太長了，中文最多約 250 字。',
    tooMany: '一次最多點名 12 位夥伴',
    dispatchOff: '電腦上的夥伴呼叫關著，訊息會送到，夥伴不會開工。',
  },
  en: {
    quota: 'Quota',
    noQuota: 'No quota data yet',
    stale: 'Stale data',
    used: '{{p}}% used',
    reset: 'resets {{t}}',
    balance: 'Balance {{text}}',
    justNow: 'just now',
    minutesAgo: '{{n}} min ago',
    hoursAgo: '{{n}} h ago',
    daysAgo: '{{n}} d ago',
    hour: '{{n}} hours',
    day: '{{n}} days',
    newChat: 'New conversation',
    all: 'Everyone',
    placeholderNew: 'What should the partners work on?',
    sendTo: 'Send to',
    newTeam: 'New team',
    send: 'Send',
    placeholderTeam: 'Pick a partner above',
    messageTo: 'Message {{name}}',
    choose: 'Tap a name to choose who gets this.',
    ideas: ['Tell me in a few lines how each team is doing', 'Put today’s to-dos in a sensible order', 'Look into a topic and give me the key points'],
    tooLong: 'Too long. Keep it under about 760 English characters.',
    tooMany: 'You can mention up to 12 partners at a time.',
    dispatchOff: 'Partner runs are off on the computer. The message will arrive, but partners will not start.',
  },
  ja: {
    quota: '割当',
    noQuota: '割当データはまだありません',
    stale: 'データが古い',
    used: '{{p}}% 使用済み',
    reset: '{{t}} にリセット',
    balance: '残高 {{text}}',
    justNow: 'たった今',
    minutesAgo: '{{n}} 分前',
    hoursAgo: '{{n}} 時間前',
    daysAgo: '{{n}} 日前',
    hour: '{{n}} 時間',
    day: '{{n}} 日',
    newChat: '新しい会話',
    all: '全員',
    placeholderNew: 'メンバーに何を頼みますか？',
    sendTo: '送信先',
    newTeam: '新しいチーム',
    send: '送信',
    placeholderTeam: '上で宛先を選んでください',
    messageTo: '{{name}} にメッセージ',
    choose: '名前をタップして宛先を選んでください。',
    ideas: ['各チームの進み具合を短くまとめて', '今日やることを順番に並べて', 'あるテーマを調べて要点をまとめて'],
    tooLong: '長すぎます。日本語は約 250 文字までです。',
    tooMany: '一度に指名できるメンバーは 12 人までです',
    dispatchOff: 'パソコンでのメンバーの実行がオフです。メッセージは届きますが、メンバーは動きません。',
  },
} as const;

type Copy = (typeof composeCopy)[Locale];

function fill(template: string, vars: Record<string, string | number>) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(vars[key] ?? ''));
}

function clockTime(at: number) {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// 300 minutes -> 5 hours, 10080 -> 7 days; anything else rounds to hours or days.
function windowUnit(minutes: number): { n: number; unit: 'hour' | 'day' } {
  if (minutes === 300) return { n: 5, unit: 'hour' };
  if (minutes === 10080) return { n: 7, unit: 'day' };
  if (minutes >= 1440) return { n: Math.max(1, Math.round(minutes / 1440)), unit: 'day' };
  return { n: Math.max(1, Math.round(minutes / 60)), unit: 'hour' };
}

function windowText(win: PhoneQuotaWindow, c: Copy) {
  const { n, unit } = windowUnit(win.windowMinutes);
  const span = fill(c[unit], { n });
  // Same count as the computer: what is used, never above 100.
  const used = Math.min(100, Math.round(win.usedPercent));
  const shown = fill(c.used, { p: used });
  const reset = win.resetsAt === null ? '' : ` · ${fill(c.reset, { t: clockTime(win.resetsAt) })}`;
  const stale = win.fresh ? '' : ` · ${c.stale}`;
  return `${span} ${shown}${reset}${stale}`;
}

// The team roster supplies the nickname. Only match the quota by partner ID.
export function partnerQuotaHint(partner: PhonePartner | undefined, locale: Locale) {
  if (!partner) return '';
  const c = composeCopy[locale];
  if (partner.balance) return fill(c.balance, { text: partner.balance.text });
  const fresh = partner.windows.filter(win=>win.fresh);
  if (!fresh.length) return partner.windows.length ? c.stale : '';
  const used = Math.max(...fresh.map(win=>win.usedPercent));
  return fill(c.used, { p: Math.min(100, Math.round(used)) });
}

function checkedAgo(checkedAt: number, c: Copy) {
  const diff = Math.max(0, Date.now() - checkedAt);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return c.justNow;
  if (minutes < 60) return fill(c.minutesAgo, { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return fill(c.hoursAgo, { n: hours });
  return fill(c.daysAgo, { n: Math.floor(hours / 24) });
}

export function PhoneQuota({ partners, locale }: { partners: PhonePartner[]; locale: Locale }) {
  const c = composeCopy[locale];
  return (
    <section className="phone-compose-quota" aria-label={c.quota}>
      <h3 className="phone-compose-title">{c.quota}</h3>
      <ul className="phone-compose-quota-list">
        {partners.map((partner) => (
          <li key={partner.id} className="phone-compose-quota-row" data-partner-id={partner.id}>
            <strong className="phone-compose-name">{partner.name}</strong>
            {partner.balance && (
              <>
                <span className="phone-compose-balance">{fill(c.balance, { text: partner.balance.text })}</span>
                <span className="phone-compose-checked">{checkedAgo(partner.balance.checkedAt, c)}</span>
              </>
            )}
            {partner.windows.length === 0 ? (partner.balance ? null : (
              <span className="phone-compose-win phone-compose-none">{c.noQuota}</span>
            )) : (
              partner.windows.map((win, i) => (
                <span key={i} className="phone-compose-win">
                  {windowText(win, c)}
                </span>
              ))
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

type Choice = { all: boolean; ids: string[] };
const EMPTY_CHOICE: Choice = { all: false, ids: [] };

function recipientsFor(choice: Choice, members: { id: string }[]) {
  if (choice.all) return members.map((m) => m.id);
  return members.filter((m) => choice.ids.includes(m.id)).map((m) => m.id);
}

function Recipients({
  members,
  choice,
  onChange,
  disabled,
  c,
  label,
  info,
}: {
  members: { id: string; name: string }[];
  choice: Choice;
  onChange: (next: Choice) => void;
  disabled: boolean;
  c: Copy;
  label: string;
  info?: Map<string, PillInfo>;
}) {
  const slot = useContext(PillSlot);
  function toggle(id: string) {
    if (choice.all) {
      onChange({ all: false, ids: [id] });
      return;
    }
    const ids = choice.ids.includes(id) ? choice.ids.filter((x) => x !== id) : [...choice.ids, id];
    onChange({ all: false, ids });
  }
  const details = slot?.info ?? info;
  const all = <button
        type="button"
        className="phone-compose-chip phone-compose-all"
        aria-pressed={choice.all}
        disabled={disabled}
        onClick={() => onChange(choice.all ? EMPTY_CHOICE : { all: true, ids: [] })}
      >
        {c.all}
      </button>;
  const pill = (member: { id: string; name: string }) => <MemberPill key={member.id} id={member.id} name={member.name}
    info={details?.get(member.id)} pressed={!choice.all && choice.ids.includes(member.id)} disabled={disabled} onToggle={() => toggle(member.id)} />;
  // In a team the row of partners at the top is the recipient picker, so the names appear once.
  if (slot) return slot.slot && createPortal(<>
    {members.map((member) => <div role="listitem" key={member.id}>{pill(member)}</div>)}
    {members.length > 1 && <div role="listitem">{all}</div>}
  </>, slot.slot);
  return (
    <div className="phone-compose-pick" role="group" aria-label={label}>
      {members.map(pill)}
      {all}
    </div>
  );
}

// Shared draft + send state for the list-page "new conversation" box and the team box.
function useComposer(
  members: { id: string; name: string }[],
  scope: string,
  locale: Locale,
  disabled: boolean,
  submit: (input: PhonePost) => Promise<boolean>,
  attachment?: PhonePost['upload'],
  listen?: (clip: Clip) => Promise<string>,
  keep = false,
) {
  const c = composeCopy[locale];
  // Preserve draft text while polling. Never carry recipients into a new roster or dispatch mode.
  const [selection, setSelection] = useState({ scope, choice: EMPTY_CHOICE });
  // Forget the old selection even if a later poll restores its previous scope.
  if (selection.scope !== scope) setSelection({ scope, choice: EMPTY_CHOICE });
  const choice = selection.scope === scope ? selection.choice : EMPTY_CHOICE;
  const setChoice = (next: Choice) => setSelection({scope, choice: next});
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const recipients = recipientsFor(choice, members);
  const count = recipients.length;
  const tooMany = count > MAX_RECIPIENTS;
  const tooLong = text.trim() !== '' && !validTask(text);
  const busy = disabled || sending;
  const canSend = !busy && count >= 1 && !tooMany && (validTask(text) || (!!attachment && text===''));

  async function send(channelId: string | null, version: string, via = submit) {
    if (!canSend) return;
    setSending(true);
    let ok = false;
    try {
      ok = await via({ channelId, version, recipientIds: recipients, text, ...(attachment ? {upload:attachment} : {}) });
    } catch {
      ok = false;
    }
    setSending(false);
    if (ok) {
      setText('');
      // In a team the next line usually goes to the same partner. "Everyone" is always chosen again.
      if (!keep || choice.all) setChoice(EMPTY_CHOICE);
    }
  }

  function notice(dispatchEnabled: boolean) {
    return (
      <>
        {tooMany && <p className="phone-compose-warn" role="alert">{c.tooMany}</p>}
        {tooLong && <p className="phone-compose-warn" role="alert">{c.tooLong}</p>}
        {!!text.trim() && count === 0 && <p className="phone-compose-hint">{c.choose}</p>}
        {!dispatchEnabled && <p className="phone-compose-note">{c.dispatchOff}</p>}
      </>
    );
  }

  const voice = listen && <PhoneVoice locale={locale} disabled={busy} listen={listen}
    onText={(said) => setText((old) => (old.trim() ? old.trimEnd() + ' ' : '') + said)} />;

  const names = choice.all ? c.all : members.filter((m) => choice.ids.includes(m.id)).map((m) => m.name).join('、');
  return { c, choice, setChoice, text, setText, sending, busy, canSend, send, notice, voice, names, recipients,
    select: (next: string, picked: Choice) => setSelection({ scope: next, choice: picked }) };
}

function SendButton({ label, disabled, onClick, hold }: { label: string; disabled: boolean; onClick: () => void; hold?: boolean }) {
  return (
    <button type="button" className="phone-compose-send" aria-label={label} disabled={disabled} onClick={onClick}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={hold ? 'M12 7v5l3.5 2M12 4a8 8 0 1 1 0 16 8 8 0 0 1 0-16' : 'M12 19V5m-6.5 6.5L12 5l6.5 6.5'} /></svg>
    </button>
  );
}

function NewChat({
  pick,
  partners,
  teams,
  compose,
  locale,
  disabled,
  submit,
  listen,
}: {
  pick?: Props['pick'];
  partners: PhonePartner[];
  teams: (Progress['teams'][number] & { chat: PhoneChat })[];
  compose: PhoneComposeSetup;
  locale: Locale;
  disabled: boolean;
  submit: (input: PhonePost) => Promise<boolean>;
  listen?: Props['listen'];
}) {
  const [dest, setDest] = useState('');
  const [sheet, setSheet] = useState(false);
  const picked = teams.find(t => t.chat.channelId === dest);
  const missing = !!dest && !picked;
  const members = picked ? picked.chat.members : missing ? [] : partners;
  const version = picked ? picked.chat.version : compose.createVersion;
  const scopeOf = (d: string, v: string) => JSON.stringify([d,v,compose.dispatchEnabled]);
  const box = useComposer(members, scopeOf(dest,version), locale, disabled, submit, undefined, listen);
  const { c } = box;
  // A tap on a partner in the side panel starts a new conversation with exactly that partner.
  useEffect(() => {
    if (!pick || !partners.some(p => p.id === pick.partner)) return;
    setDest('');
    box.select(scopeOf('',compose.createVersion), { all: false, ids: [pick.partner] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick?.at]);
  const info = new Map<string, PillInfo>(partners.map(p => [p.id, { face: p }]));
  function sendTo(next: string) {
    setSheet(false);
    if (next === dest) return;
    setDest(next);
    box.setChoice(EMPTY_CHOICE);
  }

  return (
    <section className="phone-compose-new" aria-label={c.newChat}>
      <Recipients members={members} choice={box.choice} onChange={box.setChoice} disabled={box.busy}
        c={c} label={phoneTeamCopy[locale].to} info={info} />
      <div className="phone-compose-card">
        <div className="phone-compose-box">
          <textarea
            className="phone-compose-text"
            rows={3}
            autoComplete="off"
            maxLength={768}
            aria-label={c.placeholderNew}
            placeholder={c.placeholderNew}
            value={box.text}
            disabled={box.sending}
            onChange={(e) => box.setText(e.target.value)}
          />
          {box.voice}
          <SendButton label={c.send} disabled={!box.canSend || missing}
            onClick={() => !missing && box.send(dest || null, version)} />
        </div>
        <button type="button" className="phone-compose-to" aria-haspopup="dialog" aria-expanded={sheet} disabled={box.busy} onClick={() => setSheet(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 9.7v7.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" /></svg>
          <span>{c.sendTo}</span>
          <b>{missing ? '—' : picked?.name ?? c.newTeam}</b>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </button>
      </div>
      {sheet && <PhoneSheet title={c.sendTo} onClose={() => setSheet(false)}>
        <div className="pt-list">
          <button type="button" className="pt-entry" aria-current={dest ? undefined : 'true'} onClick={() => sendTo('')}>
            <span className="pt-plus"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg></span>
            <span className="pt-team"><span className="pt-name"><bdi>{c.newTeam}</bdi></span></span>
            {!dest && <Tick />}
          </button>
          {teams.map(team => <button type="button" className="pt-entry" key={team.chat.channelId} aria-current={dest === team.chat.channelId ? 'true' : undefined}
            onClick={() => sendTo(team.chat.channelId)}>
            <TeamFaces team={team} name={team.name} />
            <span className="pt-team"><span className="pt-name"><bdi>{team.name}</bdi></span></span>
            {dest === team.chat.channelId && <Tick />}
          </button>)}
        </div>
      </PhoneSheet>}
      {box.notice(compose.dispatchEnabled)}
      {!box.text && <ul className="phone-compose-ideas">
        {c.ideas.map(idea => <li key={idea}><button type="button" disabled={box.busy} onClick={() => box.setText(idea)}>{idea}</button></li>)}
      </ul>}
    </section>
  );
}

function TeamBox({
  attachment, fileControl,
  team,
  compose,
  locale,
  disabled,
  submit,
  listen,
  drafts: change,
}: {
  team: Progress['teams'][number] & { chat: PhoneChat };
  drafts?: ChangeDrafts;
  attachment?: PhonePost['upload'];
  fileControl?: ReactNode;
  compose: PhoneComposeSetup;
  locale: Locale;
  disabled: boolean;
  submit: (input: PhonePost) => Promise<boolean>;
  listen?: Props['listen'];
}) {
  const scope = JSON.stringify([team.chat.channelId,team.chat.version,compose.dispatchEnabled]);
  const box = useComposer(team.chat.members, scope, locale, disabled, submit, attachment, listen, true);
  const { c } = box;
  const w = draftWords[locale];
  const drafts = change && team.room?.drafts;
  const active = new Set([...(team.lanes ?? []).filter(l => l.runId).map(l => l.partnerId),
    ...(team.room?.members ?? []).filter(m => m.state === 'running' || m.state === 'queued').map(m => m.id)]);
  // A file from the phone is only good for a direct message, so it is never held.
  const hold = !!drafts && !attachment && box.recipients.some(id => active.has(id));
  const written = hold && !!box.text.trim();
  // The same message keeps its id until it is known to be in the box.
  const holding = useRef({ key: '', id: '' });
  async function toBox({ recipientIds, text, version }: PhonePost) {
    const key = JSON.stringify([version, recipientIds, text]);
    if (holding.current.key !== key) holding.current = { key, id: crypto.randomUUID() };
    const ok = await change!({ act: 'hold', id: holding.current.id, text, to: recipientIds, version });
    if (ok) holding.current = { key: '', id: '' };
    return ok;
  }
  const { channelId, version } = team.chat;
  return (
    <section className="phone-compose-team" aria-label={team.name}>
      <Recipients members={team.chat.members} choice={box.choice} onChange={box.setChoice} disabled={box.busy}
        c={c} label={phoneTeamCopy[locale].to} />
      {box.notice(compose.dispatchEnabled)}
      {drafts && (drafts.length > 0 || written) && <div className="pt-hold">
        <PhoneDrafts drafts={drafts} members={team.chat.members} locale={locale} disabled={box.busy} change={change!} />
        <span>{written && w.busy}</span>
        {written && <button type="button" disabled={!box.canSend} onClick={() => box.send(channelId, version)}>{w.now}</button>}
      </div>}
      <div className="phone-compose-bar">
        {fileControl}
        {box.voice}
        <textarea
          className="phone-compose-text"
          rows={1}
          autoComplete="off"
          maxLength={768}
          placeholder={box.names ? fill(c.messageTo, { name: box.names }) : c.placeholderTeam}
          value={box.text}
          disabled={box.sending}
          onChange={(e) => box.setText(e.target.value)}
        />
        <SendButton label={hold ? w.hold : c.send} hold={hold} disabled={!box.canSend}
          onClick={() => box.send(channelId, version, hold ? toBox : submit)} />
      </div>
    </section>
  );
}

export function PhoneCompose({ pick, data, locale, disabled, team, submit, attachment, fileControl, listen: hear, drafts }: Props) {
  const listen = data.compose?.voice ? hear : undefined;
  if (team) {
    if (!data.compose || !team.chat) return null;
    return (
      <div className="phone-compose">
        <TeamBox fileControl={fileControl} attachment={attachment} key={team.chat.channelId} team={team as Progress['teams'][number] & { chat: PhoneChat }} compose={data.compose} locale={locale} disabled={disabled} submit={submit} listen={listen} drafts={drafts} />
      </div>
    );
  }
  const partners = data.partners ?? [];
  if (!data.compose) return null;
  const teamsWithChat = phoneTeamLabels(data.teams,locale).flatMap(({team,label,ambiguous}) =>
    team.chat && !ambiguous ? [{ ...team, name:label, chat:team.chat }] : []);
  return (
    <div className="phone-compose">
      <NewChat
          pick={pick}
          partners={partners}
          teams={teamsWithChat}
          compose={data.compose}
          locale={locale}
          disabled={disabled}
          submit={submit}
          listen={listen}
      />
    </div>
  );
}
