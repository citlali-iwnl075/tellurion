import { PhoneScreen, screenCopy } from './PhoneScreen';
import { screenLink, type ScreenLink } from './screenLink';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { fingerprintGroups } from '../../../shared/pairing/devicePairing';
import { validRoom, type InboxDecision, type Progress } from '../../../shared/phone/wire';
import type { Locale } from '@/i18n';
import { previewText, phoneFileName, PHONE_FILE_TYPES, PHONE_FILE_BYTES, PHONE_TRANSFER_BYTES } from '../../../shared/phone/files';
import { downloadParts, uploadParts, type DownloadDraft, type UploadDraft } from './phoneTransfer';
import { speechToText, VoiceError, type Clip } from './speechLink';
import { PhoneUploadBox, uploadWords } from './PhoneUploadBox';
import { PhoneFiles, fileWords, type GetFile } from './PhoneFiles';
import { PhoneTeamList, type PartnerPick } from './PhoneTeamList';
import { PhoneHistory, type Navigation } from './PhoneHistory';
import { inboxFeedback } from './PhoneInbox';
import { PhoneTeamRoom } from './PhoneTeamRoom';
import type { LoadSection } from './PhoneSections';
import { PhoneCapsule } from './PhoneCapsule';
import { PhoneScan } from './PhoneScan';
import type { PairTicket } from '../../../shared/phone/ticket';
import { mobileCopy } from './copy';
import { AuthorFace } from './PhonePills';
import { lineText } from './LineText';
import { FaceSource } from './PhoneFace';
import { changeDrafts } from './draftLink';
import { draftWords } from './PhoneDrafts';
import type { DraftAct } from '../../../shared/phone/drafts';
import { PhoneCompose, PhoneQuota, type PhonePost } from './PhoneCompose';
import { PhoneActions, actionCopy } from './PhoneActions';
import { PhoneApprovalCard, decisionCopy } from './PhoneApprovalCard';
import type { PhoneLane, PhoneApproval } from '../../../../../protocol/index';
import { failureCode, inboxIntent, intentFor, postIntent, type Intent, writeOnce, NotSubmitted, pair, readProgress, readPhoneFile, readAvatar, readSection, remember, remembered, validComputer, type Binding, type Waiting, type PhoneBridge } from './link';

const scannedCopy = {
  'zh-CN': '已填好配对资料。核对电脑指纹后，点「申请配对」。',
  'zh-TW': '已填入配對資料。核對電腦指紋後，點「申請配對」。',
  en: 'Details filled in. Check the computer fingerprint before requesting pairing.',
  ja: '入力が完了しました。パソコンの指紋を確認してからペアリングを申請してください。',
};

const postCopy = {
  'zh-CN':['电脑上的伙伴调用关着，消息已送到，伙伴不会开工。','消息已送到电脑。','新会话和消息已保存到电脑。','已连接 · 可发消息'],
  'zh-TW':['電腦上的夥伴呼叫已關閉，訊息已送達，夥伴不會開工。','訊息已送達電腦。','新對話和訊息已儲存到電腦。','已連線 · 可傳訊息'],
  en:['Message saved. Model calls are off on this computer. No task was started.','Message delivered to the computer.','New conversation and message saved on the computer.','Connected · Messaging'],
  ja:['パソコンにメッセージを保存しました。モデル呼び出しはオフのため、作業は開始しません。','パソコンにメッセージを送信しました。','パソコンに会話とメッセージを保存しました。','接続中 · 送信可能'],
};

const strings = {
  'zh-CN': ['电脑指纹（32 位）','配对码（8 位）','申请配对','请在电脑核对以下手机指纹，确认一致后允许配对。','配对失败，请检查地址、指纹或生成新码。','已连接 · 只读','已断开，正在重连。请检查私网连接和电脑授权。如果电脑已更换凭证且仍连不上，请重新配对。','忘记这台电脑','还没有任务','仅显示部分任务','待办','进行中','已完成','已离线。重新配对前，请先在电脑上撤销旧设备。','忘记后要重新配对才能连回这台电脑。','忘记','取消'],
  'zh-TW': ['電腦指紋（32 位）','配對碼（8 位）','申請配對','請在電腦核對以下手機指紋，確認一致後允許配對。','配對失敗，請檢查位址、指紋或產生新碼。','已連線 · 唯讀','已斷線，正在重連。請檢查私人網路和電腦授權。如果電腦已更換憑證且仍連不上，請重新配對。','忘記這台電腦','還沒有任務','只顯示部分任務','待辦','進行中','已完成','已離線。重新配對前，請先在電腦撤銷舊裝置。','忘記後要重新配對才能連回這台電腦。','忘記','取消'],
  en: ['Computer fingerprint (32 digits)','Pairing code (8 digits)','Request pairing','Compare this phone fingerprint on the computer before approving.','Pairing failed. Check the address and fingerprint or generate a new code.','Connected · read only','Reconnecting. Check the private network and device access. If the computer certificate changed and reconnection fails, pair again.','Forget computer','No tasks','Showing some tasks only','Pending','In progress','Completed','Offline. Revoke the previous device on the computer before pairing again.',"You'll need to pair again to reconnect to this computer.",'Forget','Cancel'],
  ja: ['パソコンの指紋（32 桁）','ペアリングコード（8 桁）','ペアリングを申請','パソコンでこの端末の指紋を照合してから許可してください。','ペアリング失敗。アドレスと指紋を確認するか、コードを再発行してください。','接続中 · 閲覧のみ','再接続中。ネットワークと端末の許可を確認してください。証明書の更新後も接続できない場合は再度ペアリングしてください。','パソコンの登録を解除','タスクなし','一部のタスクのみ表示','未着手','進行中','完了','オフライン。再登録の前にパソコンで旧端末を取り消してください。','もう一度ペアリングするまで、このパソコンには接続できません。','解除','キャンセル'],
};

const roomCopy = {
  'zh-CN': ['频道消息','收起消息','任务看板','看板上还没有任务，聊天在「频道消息」里。','还不能看这个团队的消息。在电脑的「设备」页给这台手机打开。','电脑端版本较早，更新后可以查看频道消息。','正在读取消息…','最近没有可显示的文字消息。','只显示最近 12 条消息中的文字节选，最新的在上面。','我','可以看任务进度。要派工、停止或审批，先在电脑的「设备」页打开权限。','电脑上还没有团队。','在下方选择伙伴，点「下达任务」就能回复。'],
  'zh-TW': ['頻道訊息','收合訊息','任務看板','看板上還沒有任務，聊天在「頻道訊息」裡。','還不能看這個團隊的訊息。在電腦的「裝置」頁為這台手機開啟。','電腦版較舊，更新後可以查看頻道訊息。','正在讀取訊息…','最近沒有可顯示的文字訊息。','只顯示最近 12 則訊息中的文字節錄，最新的在上面。','我','可以看任務進度。要派工、停止或審批，先在電腦的「裝置」頁開啟權限。','電腦上還沒有團隊。','在下方選擇夥伴，點「下達任務」就能回覆。'],
  en: ['Channel messages','Close messages','Task board','No tasks on the board. Open Channel messages to see the conversation.','To see this team’s messages, enable them for this phone under Devices on the computer.','Update Tellurion on the computer to see channel messages.','Loading messages…','No recent text to show.','Excerpts from the last 12 messages only.','Me','You can view progress. To send tasks, stop runs or approve requests, enable access under Devices on the computer.','No teams on the computer yet.','To reply, choose a partner below and send a task.'],
  ja: ['チャンネルのメッセージ','メッセージを閉じる','タスクボード','タスクはまだありません。会話は「チャンネルのメッセージ」で確認できます。','パソコンの「デバイス」で、このスマホにこのチームのメッセージの閲覧を許可してください。','パソコン版を更新すると、メッセージを確認できます。','メッセージを読み込み中…','最近のテキストはありません。','直近12件のテキストの一部のみ表示します。','自分','進捗を確認できます。依頼・停止・承認はパソコンの「デバイス」で許可してください。','パソコンにチームがありません。','下でメンバーを選んでタスクを依頼すると返信できます。'],
};

const listCopy = {
  'zh-CN': ['展开团队','更多伙伴','更多任务','更多审批','执行中'],
  'zh-TW': ['展開團隊','更多夥伴','更多任務','更多審批','執行中'],
  en: ['Show team','More partners','More tasks','More approvals','Running'],
  ja: ['チームを表示','他のメンバー','他のタスク','他の承認','実行中'],
};
const pageSize = { lanes: 8, tasks: 20, approvals: 4 };

// Task titles clamp to three lines; tapping the row toggles the full title.
function TaskRow({title,status}:{title:string;status:string}) {
  const [open,setOpen] = useState(false);
  return <li><button type="button" className="phone-task" aria-expanded={open} onClick={()=>setOpen(v=>!v)}>
    <span>{title}</span><small>{status}</small>
  </button></li>;
}

type TeamProps = {
  children?: ReactNode;
  team: Progress['teams'][number];
  locale: Locale;
  initial: boolean;
  directory?: Progress;
  opened: boolean;
  onOpen(): void;
  pages?: Navigation;
  decide?(input:InboxDecision):void;
  getFile: GetFile;
  load?: LoadSection;
  saving: boolean;
  disabled: boolean;
  submit(lane: PhoneLane, action: 'send'|'stop'|'allow'|'deny', text: string, approval?: PhoneApproval): void;
};

// Keep each team and pending count discoverable. Paging never changes the
// signed data, submits a command, or triggers additional network requests.
function ProgressTeam({children,pages,decide,getFile,load,team,locale,initial,directory,disabled,submit,opened,onOpen,saving}: TeamProps) {
  const single = !!directory;
  const [chat,closeChat,board,noTasks,denied,upgrade,loading,noText,notice,me] = roomCopy[locale];
  const [expanded,setExpanded] = useState(initial);
  const [,refreshDeadlines] = useState(0);
  const [limit,setLimit] = useState(pageSize);
  const [show,partners,tasks,approvals,running] = listCopy[locale];
  const [,,,,,,,,,,todo,doing,done] = strings[locale];
  const statuses: Record<string,string> = { pending:todo, in_progress:doing, completed:done };
  const lanes = team.lanes ?? [];
  const active = lanes.filter(lane=>lane.runId).length;
  const now = Date.now();
  const pending = lanes.flatMap(lane=>lane.approvals?.filter(card=>card.expiresAt>now).map(card=>({lane,card})) ?? []);
  // One timer per team also covers deadlines in collapsed or paged lists.
  const deadline = pending.reduce((first,{card})=>Math.min(first,card.expiresAt),Infinity);
  useEffect(()=>{
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(()=>refreshDeadlines(n=>n+1),Math.min(2147483647,Math.max(0,deadline-Date.now())));
    return ()=>clearTimeout(timer);
  },[deadline]);
  function more(key: 'lanes'|'tasks'|'approvals', count:number, label:string) {
    if (count <= limit[key]) return null;
    return <button type="button" className="phone-more" onClick={()=>{
      setLimit(previous=>({...previous,[key]:previous[key]+pageSize[key]}));
    }}>{label} ({count-limit[key]})</button>;
  }
  const files = team.room?.files ? <PhoneFiles key={team.room.files.map(f=>f.ref).join(',')}
      locale={locale} chunked={team.room.chunked} files={team.room.files} room={team.room.ref} disabled={disabled} getFile={getFile} /> : null;
  const messages = opened && <section className="phone-messages" aria-label={chat}>
      {!team.room ? <p>{upgrade}</p> : !team.room.shared ? <p>{denied}</p> :
      pages && team.room.history ? <PhoneHistory locale={locale} page={team.room.history} me={me} disabled={disabled} go={pages} /> :
      !team.room.recent ? <p role="status">{loading}</p> :
        !team.room.recent.length ? <p>{noText}</p> : <>
          <small>{notice}</small>
          {team.room.recent.map((line,i) => <div className="phone-line" data-own={line.own} key={line.time + '-' + i}>
            <div><AuthorFace name={line.own ? me : line.author} by={line.by} mark={line.mark} /><b>{line.own ? me : line.author}</b>
              <time>{new Date(line.time).toLocaleString(locale, { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' })}</time>
            </div>
            <p dir="auto">{lineText(line.text)}</p>
          </div>)}
        </>}
    </section>;
  const cards = <>
      {pending.slice(0,limit.approvals).map(({lane,card})=><PhoneApprovalCard
        key={JSON.stringify([lane.channelId,lane.partnerId,lane.version,card])}
        locale={locale} card={card} lane={lane} submit={submit} disabled={disabled}
      />)}
      {more('approvals',pending.length,approvals)}
  </>;
  // The task panel lists the same tasks with their details, so the plain titles step aside.
  const detailed = single && !!load && !!team.room?.sections?.includes('tasks');
  const work = <>
      {lanes.slice(0,limit.lanes).map(lane=><PhoneActions key={JSON.stringify([lane.channelId,lane.partnerId])}
        lane={lane} locale={locale} disabled={disabled} submit={submit} />)}
      {more('lanes',lanes.length,partners)}
      {!single && team.tasks.length > 0 && <h3 className="phone-board-title">{board}</h3>}
      {detailed ? null : !team.tasks.length ? (single || (opened && team.room?.files) ? null : <p className="phone-empty-board">{noTasks}</p>) : <ul>{team.tasks.slice(0,limit.tasks).map((task,j)=>
        <TaskRow key={`${j}:${task.title}`} title={task.title} status={Object.hasOwn(statuses,task.status) ? statuses[task.status] : '—'} />)}</ul>}
      {!detailed && more('tasks',team.tasks.length,tasks)}
  </>;
  if (directory) return <PhoneTeamRoom locale={locale} team={team} disabled={disabled} decide={decide} load={load} saving={saving} partners={directory.partners} truncated={directory.truncated}
    channel={messages} files={files ?? <p role="status">{loading}</p>} composer={children}
    board={work} active={active} approvalCount={pending.length} approvals={cards} />;
  // Older computers have no stable room reference. Keep the existing progress
  // controls keyed by lane, and never request messages by display name.
  return <article>
    <h2>
      <button type="button" className="phone-open-team" aria-expanded={opened} disabled={saving}
        onClick={()=>{ setExpanded(true); onOpen(); }}>
        <span>{team.name}</span>
        <span className="phone-open-label">{opened ? closeChat : chat}
          {!!team.room?.fileCount && <span> · {fileWords[locale][0]} ({team.room.fileCount})</span>}
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d={opened ? 'M6 15l6-6 6 6' : 'M9 6l6 6-6 6'}/></svg>
        </span>
      </button>
    </h2>
    {team.room && <div className="phone-room-ref">#{team.room.ref.slice(-6)}</div>}
    {opened && files}
    {messages}
    {opened && (children ?? (lanes.length > 0 && <p>{roomCopy[locale][12]}</p>))}
    {expanded ? <>{cards}{work}
    </> : <button type="button" className="phone-more" onClick={()=>setExpanded(true)}>
      {show}{pending.length>0 && <span> · {decisionCopy[locale][0]} {pending.length}</span>}{active ? ' · '+running+' '+active : ''}
    </button>}
  </article>;
}

export function ComputerLink({ bridge, locale, leave, leaveLabel }: { bridge: PhoneBridge; locale: Locale; leave?: () => void; leaveLabel?: string }) {
  const [pinLabel,codeLabel,submitLabel,confirm,failed,online,retry,forget,,partial,,,,again,forgetHint,forgetYes,cancel] = strings[locale];
  const copy = mobileCopy[locale];
  const [target,setTarget] = useState<Binding | Waiting | null>(remembered);
  const faces = useMemo(()=>target && 'deviceId' in target
    ? (avatar:string)=>readAvatar(bridge,target,()=>!document.hidden,avatar) : null,[bridge,target]);
  const [opened,setOpened] = useState<string | null>(null);
  // Keep only opaque cursors in memory. The page itself is replaced on each poll.
  const [paging,setPaging]=useState<{cursor?:string; previous:string[]}>({previous:[]});
  const latest=()=>setPaging({previous:[]});
  const [data,setData] = useState<Progress | null>(null);
  const [address,setAddress] = useState('');
  const [pin,setPin] = useState('');
  const [code,setCode] = useState('');
  const [scanned,setScanned] = useState<Pick<PairTicket,'inviteId'|'expiresAt'> | null>(null);
  useEffect(()=>{
    if (!scanned) return;
    const timer = setTimeout(()=>{ setScanned(null); setCode(''); setError(say.current.failed); },Math.max(0,scanned.expiresAt-Date.now()));
    return ()=>clearTimeout(timer);
  },[scanned]);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const version = useRef(0);
  const inFlight = useRef<'read'|'write'|'file'|null>(null);
  const [locked,setLocked] = useState(false);
  const [feedback,setFeedback] = useState('');
  const [refreshId,setRefreshId] = useState(0);
  const [confirmForget,setConfirmForget] = useState(false);
  const words = actionCopy[locale];
  // The poll reads its texts here, so a change of language never restarts it in the middle of a request.
  const say = useRef({failed,retry,sent:words[10]});
  useLayoutEffect(()=>{ say.current = {failed,retry,sent:words[10]}; });
  const promoted = useRef<Binding | null>(null);
  const pc = { address: address.trim(), pin: pin.replace(/\s/g,'').toLowerCase() };
  const valid = validComputer(pc) && /^\d{8}$/.test(code);

  const requested = validRoom(opened) ? opened : undefined;
  const saving = inFlight.current === 'write' || inFlight.current === 'file';

  const [draft,setDraft]=useState<UploadDraft | null>(null);
  const [percent,setPercent]=useState(0);
  const [uploadError,setUploadError]=useState('');
  const [downPercent,setDownPercent]=useState<number | null>(null);
  const downloading=useRef<DownloadDraft | null>(null);
  const input=useRef<HTMLInputElement>(null);
  const pickedFor=useRef<{room:string;version:string;device:string;generation:number} | null>(null);
  const selected=data?.teams.find(t=>requested && t.room?.ref===requested);
  const attached=draft && draft.room===requested ? draft : null;
  const stale=!!attached && (!selected?.room?.upload || attached.version!==selected.chat?.version ||
    !!(attached.ready && attached.ready.expiresAt<=Date.now()));
  const uc=uploadWords[locale];
  function removeFile() {
    pickedFor.current=null;
    setDraft(null);
    setUploadError('');
    setPercent(0);
  }
  // Keep the input mounted while the OS picker backgrounds the page.
  // A returned file stays local until the user explicitly starts the upload.
  const picker=<input hidden ref={input} type="file" accept={PHONE_FILE_TYPES.map(ext=>'.'+ext).join(',')}
    aria-label={uc[0]} onChange={event=>{
      const file=event.target.files?.[0];
      const chosen=pickedFor.current;
      event.target.value='';
      pickedFor.current=null;
      if (!file || !chosen || !target || !('deviceId' in target) || chosen.device!==target.deviceId ||
          chosen.generation!==target.generation) return;
      setOpened(chosen.room);
      removeFile();
      if (!phoneFileName(file.name) || file.size<=0 || file.size>PHONE_TRANSFER_BYTES) { setUploadError(uc[5]); return; }
      setDraft({room:chosen.room,version:chosen.version,file,offset:0});
    }} />;
  async function transfer() {
    if (!attached || attached.ready || stale || !target || !('deviceId' in target) || inFlight.current || document.hidden) return;
    const mine=++version.current;
    const active=()=>mine===version.current && !document.hidden;
    inFlight.current='file';
    setLocked(true);
    setUploadError('');
    try {
      await uploadParts({bridge,target,active,progress:n=>{
        if (active()) setPercent(Math.floor(100*n/attached.file.size));
      }},attached);
    } catch {
      if (active()) setUploadError(uc[6]);
    } finally {
      if (active()) {
        inFlight.current=null;
        setLocked(false);
        setRefreshId(n=>n+1);
      }
    }
  }
  // S406: the computer hands back text for the box. Polling waits meanwhile, as for a file.
  async function listen(clip:Clip) {
    if (!target || !('deviceId' in target) || document.hidden) throw new VoiceError('other');
    if (inFlight.current==='write' || inFlight.current==='file') throw new VoiceError('busy');
    const mine=++version.current;
    const active=()=>mine===version.current && !document.hidden;
    inFlight.current='file';
    setLocked(true);
    try { return await speechToText(bridge,target,clip,locale,active); }
    finally {
      if (active()) {
        inFlight.current=null;
        setLocked(false);
        setRefreshId(n=>n+1);
      }
    }
  }
  // S407: progress waits while the screen is open; both would otherwise compete for the link.
  const [watching,setWatching]=useState<ScreenLink | null>(null);
  function watch() {
    if (!target || !('deviceId' in target) || !data?.screen || document.hidden) return;
    if (inFlight.current==='write' || inFlight.current==='file') return;
    const mine=++version.current;
    inFlight.current='file';
    setLocked(true);
    setWatching(screenLink(bridge,target,()=>mine===version.current && !document.hidden));
  }
  function unwatch() {
    setWatching(null);
    version.current++;
    inFlight.current=null;
    setLocked(false);
    setRefreshId(n=>n+1);
  }
  const uploadBox=<PhoneUploadBox locale={locale} draft={attached} busy={locked} invalid={stale}
    allowed={!!selected?.room?.upload} choose={()=>{
      if (!target || !('deviceId' in target) || !selected?.room?.upload || !selected.chat || !requested || inFlight.current) return;
      pickedFor.current={device:target.deviceId,generation:target.generation,room:requested,version:selected.chat.version};
      input.current?.click();
    }} remove={removeFile} transfer={()=>void transfer()} percent={percent} error={uploadError}/>;

  function openTeam(ref: string) {
    if (inFlight.current === 'write' || inFlight.current === 'file') return;
    latest();
    removeFile();
    downloading.current=null;
    setData(previous => previous && ({
      ...previous,
      teams: previous.teams.map(team => team.room?.recent || team.room?.files || team.room?.history || team.room?.members || team.room?.inbox
        ? { ...team, room: { ref:team.room.ref, shared:team.room.shared, fileCount:team.room.fileCount } }
        : team),
    }));
    setOpened(current => current === ref ? null : ref);
  }

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function suspend() {
      version.current++;
      clearTimeout(timer);
      setCode('');
      setScanned(null);
      setOpened(null);
      setWatching(null);
      latest();
      setBusy(false);
      setDownPercent(null);
      downloading.current=null;
      if (inFlight.current === 'write') setFeedback(say.current.sent);
      inFlight.current = null;
      setLocked(false);
      promoted.current = null;
      setData(null);
      setConfirmForget(false);
    }
    function resume() {
      clearTimeout(timer);
      if (!target || document.hidden) return;
      const mine = ++version.current;
      const active = () => mine === version.current && !document.hidden;
      const current = target;
      async function refresh() {
        if (!active() || inFlight.current === 'write' || inFlight.current === 'file') return;
        inFlight.current = 'read';
        setLocked(true);
        try {
          const next = await readProgress(bridge,current,active,requested,{cursor:paging.cursor});
          if (!active()) return;
          if ('expiresAt' in current || current.pin !== next.binding.pin || current.nextPin !== next.binding.nextPin) {
            remember(next.binding);
            promoted.current = next.binding;
            setTarget(next.binding);
            setError('');
            setData(next.data);
            return;
          }
          setData(next.data);
          setError('');
        } catch {
          if (!active()) return;
          setData(null);
          if (paging.cursor) latest();
          if ('deviceId' in current) setError(say.current.retry);
          else if (current.expiresAt <= Date.now()) {
            // A desktop approval just before the deadline can still be read once.
            setTarget(null);
            setOpened(null);
            setConfirmForget(false);
            setError(say.current.failed);
            return;
          }
        } finally {
          if (active()) {
            inFlight.current = null;
            setLocked(false);
          }
        }
        if (active()) timer = setTimeout(refresh,'expiresAt' in current || requested ? 3000 : 10000);
      }
      // The successful pairing poll already returned the first snapshot.
      timer = setTimeout(refresh, promoted.current === target ? 10000 : 0);
      promoted.current = null;
    }
    const visibility = () => document.hidden ? suspend() : resume();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', restore);
    resume();
    return () => {
      version.current++;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange',visibility);
      window.removeEventListener('pagehide',suspend);
      window.removeEventListener('pageshow',restore);
    };
  },[bridge,target,refreshId,requested,paging.cursor]);

  // The service accepts one live proof per device. Suspend polling during
  // a transfer, and discard it on navigation, backgrounding or disconnect.
  const getFile: GetFile = async (room,file,preview,report) => {
    if (!target || !('deviceId' in target) || inFlight.current || document.hidden || room !== requested ||
        !data?.teams.some(t=>t.room?.ref===room && t.room.files?.includes(file))) return null;
    const labels = fileWords[locale];
    if (!preview && !(file.bytes>PHONE_FILE_BYTES ? bridge.savePart : bridge.saveFile)) { report(labels[11]); return null; }
    if (preview && !previewText(file)) return null;
    const mine = ++version.current;
    const active = () => mine === version.current && !document.hidden;
    inFlight.current = 'file';
    setLocked(true);
    report(labels[6]);
    let error: string = labels[5];
    try {
      if (!preview && file.bytes>PHONE_FILE_BYTES) {
        if (!selected?.room?.chunked) throw Error('INVALID');
        const prior=downloading.current;
        const download=prior?.room===room && prior.file.ref===file.ref && prior.file.bytes===file.bytes &&
          prior.file.name===file.name ? prior : {room,file,offset:0};
        downloading.current=download;
        setDownPercent(Math.floor(100*download.offset/file.bytes));
        const saved=await downloadParts({bridge,target,active,progress:n=>{
          if (active()) setDownPercent(Math.floor(n*100/file.bytes));
        }},download);
        if (active()) {
          downloading.current=null;
          report(saved ? labels[7] : labels[8]);
        }
        return null;
      }
      const result = await readPhoneFile(bridge,target,room,file,active);
      if (!active()) return null;
      if (preview) {
        error = labels[9];
        const text = new TextDecoder('utf-8',{fatal:true}).decode(result.data);
        if (text.includes('\0')) throw Error('INVALID');
        report('');
        return text;
      }
      error = labels[12];
      const answer = await bridge.saveFile!({ name:file.name, content:result.content });
      if (active()) report(answer.saved ? labels[7] : labels[8]);
    } catch {
      if (active()) {
        if (downloading.current?.offset===file.bytes) downloading.current=null;
        report(error);
      }
    } finally {
      if (active()) {
        setDownPercent(null);
        inFlight.current = null;
        setLocked(false);
        setRefreshId(n=>n+1);
      }
    }
    return null;
  };

  // S453: one signed read, like a poll. It replaces a poll that is running, but never a write or a transfer.
  const load: LoadSection = async (section,cursor) => {
    if (!target || !('deviceId' in target) || !requested || document.hidden ||
        inFlight.current==='write' || inFlight.current==='file') return null;
    const mine = ++version.current;
    const active = () => mine === version.current && !document.hidden;
    inFlight.current = 'read';
    setLocked(true);
    try {
      const page = await readSection(bridge,target,active,requested,section,cursor);
      return active() ? page : null;
    } finally {
      if (active()) {
        inFlight.current = null;
        setLocked(false);
        setRefreshId(n=>n+1);
      }
    }
  };

  const retryCard=useRef<Intent | null>(null);
  useEffect(()=>{
    const last=retryCard.current;
    if (last && (last.card?.room!==selected?.room?.ref || (selected?.room?.inbox?.status!=='unavailable' && !selected?.room?.inbox?.items.some(i=>i.version===last.version && i.id===last.card?.id &&
        i.actions?.some(a=>a===last.action))))) retryCard.current=null;
  },[selected]);

  async function decide(input:InboxDecision) {
    if (!target || !('deviceId' in target) || !selected?.chat || !data?.compose || inFlight.current || document.hidden ||
        selected.room?.ref!==input.room || !selected.room.inbox?.items.some(i=>i.id===input.id &&
          i.version===input.version && i.actions?.includes(input.action)) ||
        (input.action==='answer' && !data.compose.dispatchEnabled)) return;
    const last=retryCard.current;
    const intent=last && last.card?.room===input.room && last.card.id===input.id && last.version===input.version &&
      last.action===input.action && last.text===input.text ? last : inboxIntent(selected.chat.channelId,input);
    retryCard.current=intent;
    await control(intent,inboxFeedback[locale][input.action]);
  }

  async function submit(lane: PhoneLane, action: 'send'|'stop'|'allow'|'deny', text: string, approval?: PhoneApproval) {
    await control(intentFor(lane,action,text,approval),action==='allow' || action==='deny'
      ? decisionCopy[locale][action==='allow' ? 7 : 8] : words[action==='send' ? 8 : 9]);
  }

  async function control(intent:Intent, success:string) {
    if (!target || !('deviceId' in target) || !data || inFlight.current || document.hidden) return;
    const mine = ++version.current;
    const active = () => mine === version.current && !document.hidden;
    inFlight.current = 'write';
    setLocked(true);
    setFeedback(words[11]);
    try {
      await writeOnce(bridge,target,intent,active);
      if (active()) setFeedback(success);
    } catch (cause) {
      if (active()) setFeedback(words[cause instanceof NotSubmitted ? 13 : 10]);
    } finally {
      if (active()) {
        inFlight.current = null;
        setLocked(false);
        // Never reissue a mutation. Drop the old version even if its ACK was lost.
        if (intent.card) {
          // Preserve the channel draft. Suppress the old actions until a fresh signed view arrives.
          setData(prev=>prev && ({...prev, teams:prev.teams.map(t=>t.room?.ref===intent.card!.room
            ? {...t,room:{...t.room,inbox:{status:'unavailable' as const,items:[]}}} : t)}));
        } else setData(null);
        setRefreshId(n=>n+1);
      }
    }
  }

  // Keep only the latest uncertain command in memory. An explicit retry of that
  // exact intent reuses the receipt id, even if the first response was lost.
  const uncertain = useRef<{fingerprint:string; intent:Intent} | null>(null);
  async function post(input:PhonePost): Promise<boolean> {
    if (!target || !('deviceId' in target) || !data?.compose || inFlight.current || document.hidden) return false;
    if (input.upload && (stale || attached?.ready!==input.upload || !selected?.room?.upload ||
        selected.chat?.channelId!==input.channelId || input.upload.expiresAt<=Date.now())) return false;
    const {dispatchEnabled} = data.compose;
    const fingerprint = JSON.stringify([target.deviceId,target.generation,input,dispatchEnabled]);
    const intent = uncertain.current?.fingerprint === fingerprint
      ? uncertain.current.intent : postIntent(input,dispatchEnabled);
    const mine = ++version.current;
    const active = () => mine === version.current && !document.hidden;
    inFlight.current = 'write';
    setLocked(true);
    setFeedback(words[11]);
    uncertain.current = {fingerprint,intent};
    try {
      await writeOnce(bridge,target,intent,active);
      if (!active()) return false;
      uncertain.current = null;
      if (paging.cursor) latest();
      if (input.upload) removeFile();
      setFeedback(postCopy[locale][dispatchEnabled ? input.channelId ? 1 : 2 : 0]);
      return true;
    } catch (cause) {
      if (active()) setFeedback(words[cause instanceof NotSubmitted ? 13 : 10]);
      return false;
    } finally {
      if (active()) {
        inFlight.current = null;
        setLocked(false);
        setRefreshId(n=>n+1);
      }
    }
  }

  // S485: hold a message in the computer's draft box, or change one waiting there.
  async function draftAct(act:DraftAct): Promise<boolean> {
    if (!target || !('deviceId' in target) || !requested || !selected?.room?.drafts || document.hidden ||
        inFlight.current==='write' || inFlight.current==='file') return false;
    const w = draftWords[locale];
    const mine = ++version.current;
    const active = () => mine === version.current && !document.hidden;
    inFlight.current = 'write';
    setLocked(true);
    setFeedback(words[11]);
    try {
      const ok = await changeDrafts(bridge,target,requested,act,active);
      if (active()) setFeedback(act.act!=='hold' ? '' : ok ? w.held : w.full);
      return ok;
    } catch {
      if (active()) setFeedback(w.unsure);
      return false;
    } finally {
      if (active()) {
        inFlight.current = null;
        setLocked(false);
        setRefreshId(n=>n+1);
      }
    }
  }

  async function requestPair() {
    if (busy || !valid || document.hidden) return;
    const mine = ++version.current;
    const active = () => mine === version.current && !document.hidden;
    setBusy(true);
    setCode('');
    setScanned(null);
    setError('');
    try {
      const waiting = await pair(bridge,pc,code,active,scanned);
      if (active()) setTarget(waiting);
    } catch (cause) {
      if (active()) setError(`${failed} (${failureCode(cause)})`);
    } finally {
      if (active()) setBusy(false);
    }
  }
  // An absent or ambiguous room is no longer a selection. Returning to the
  // directory also stops requesting that room, even if a later snapshot reuses its name.
  useEffect(()=>{
    if (requested && data && data.teams.filter(t=>t.room?.ref===requested).length!==1) {
      setOpened(null);
      latest();
      removeFile();
    }
  },[requested,data]);

  const page=selected?.room?.history;
  const pages:Navigation|undefined=page && {
    older:()=>{ if (!inFlight.current && page.older) setPaging({cursor:page.older,previous:[...paging.previous,page.current].slice(-100)}); },
    newer:paging.previous.length ? ()=>{
      if (!inFlight.current) setPaging({cursor:paging.previous.at(-1),previous:paging.previous.slice(0,-1)});
    } : undefined,
    latest:paging.cursor ? latest : undefined,
  };
  const forgetControl = confirmForget ? <div className="phone-forget-confirm">
        <p>{forgetHint}</p>
        <div className="phone-forget-actions">
          <button type="button" className="phone-forget-yes" disabled={locked} onClick={()=>{
            setConfirmForget(false);
            version.current++;
            inFlight.current = null;
            setLocked(false);
            setFeedback('');
            uncertain.current = null;
            latest();
            removeFile();
            downloading.current=null;
            setData(null);
            setTarget(null);
            setOpened(null);
            setError(again);
            try { remember(null); } catch { setError(failed); }
          }}>{forgetYes}</button>
          <button type="button" className="phone-forget-cancel" onClick={()=>setConfirmForget(false)}>{cancel}</button>
        </div>
      </div> : <button type="button" disabled={locked} className="phone-forget" onClick={()=>setConfirmForget(true)}>{forget}</button>;
  const state = <span role="status" className="mobile-status" data-live={!!data}>{data ? (data.compose ? postCopy[locale][3] : data.teams.some(t=>t.lanes?.length) ? words[0] : online) : copy.offline}</span>;
  const notice = <>
    {downPercent!==null && <label className="pt-transfer">{uc[8]} <progress value={downPercent} max={100}/> {downPercent}%</label>}
    {feedback && <p className="phone-feedback" role="status">{feedback}</p>}
  </>;
  const home = (pick?: PartnerPick) => data && <>
        <PhoneCompose pick={pick} data={data} locale={locale} disabled={locked} submit={post} listen={listen} />
        {!data.teams.length ? <p>{roomCopy[locale][11]}</p> :
          !data.compose && !data.teams.some(t=>t.lanes?.length) && <p className="phone-read-scope">{roomCopy[locale][10]}</p>}
  </>;
  if (watching) return <PhoneScreen link={watching} locale={locale} onClose={unwatch}/>;
  if (data && data.teams.every(t=>t.room)) {
    return <FaceSource.Provider value={faces}><div className="phone-link">
      {picker}
      <PhoneTeamList locale={locale} opened={opened} onOpen={openTeam} data={data} saving={saving}
        status={state} notice={<>{notice}{data.truncated && <small className="pt-truncated">{partial}</small>}</>}
        watch={data.screen && watch} watchLabel={screenCopy[locale].open} leave={leave} leaveLabel={leaveLabel}
        help={forgetControl} home={home}>
        {team=><ProgressTeam key={team.room!.ref} directory={data} pages={pages} decide={decide} opened initial onOpen={()=>openTeam(team.room!.ref)}
          saving={saving} getFile={getFile} load={load} team={team} locale={locale} disabled={locked} submit={submit}>
          {data.compose && team.chat?.members.length ? <PhoneCompose fileControl={uploadBox} data={data} team={team} locale={locale}
              attachment={attached?.ready} disabled={locked || stale || !!(attached && !attached.ready)} drafts={draftAct} submit={post} listen={listen}/> : null}
        </ProgressTeam>}
      </PhoneTeamList>
      <PhoneCapsule data={{...data,teams:data.teams.filter(t=>t.room!.ref!==opened)}} locale={locale} now={Date.now()} onOpen={ref=>{ if (!saving && opened !== ref) openTeam(ref); }} />
    </div></FaceSource.Provider>;
  }
  return <div className="phone-link">
    {picker}
    {notice}
    {state}
    {error && <p role="alert">{error}</p>}
    {!target ? <>
      <p>{copy.offlineDetail}</p>
      <PhoneScan locale={locale} disabled={busy} onRead={ticket=>{
        setAddress(ticket.address); setPin(ticket.pin); setCode(ticket.code);
        setScanned({inviteId:ticket.inviteId, expiresAt:ticket.expiresAt}); setError('');
      }} />
      {scanned && <p role="status">{scannedCopy[locale]}</p>}
      <label>Tailscale IPv4<input type="text" inputMode="url" autoComplete="off" value={address} maxLength={15} onChange={e=>{setScanned(null);setAddress(e.target.value);}} /></label>
      <label>{pinLabel}<input type="text" autoCapitalize="none" spellCheck={false} autoComplete="off" value={pin} maxLength={40} onChange={e=>{setScanned(null);setPin(e.target.value);}} /></label>
      <label>{codeLabel}<input type="password" autoComplete="off" inputMode="numeric" maxLength={8} value={code} onChange={e=>{setScanned(null);setCode(e.target.value);}} /></label>
      <button className="mobile-back" type="button" disabled={!valid || busy} onClick={requestPair}>{submitLabel}</button>
    </> : <>
      {'expiresAt' in target && <p>{confirm}<br/><strong>{fingerprintGroups(target.fingerprint).join(' ')}</strong></p>}
      {data && <>
        {!!data.partners?.length && <PhoneQuota partners={data.partners} locale={locale}/>}
        {home()}
        {data.teams.map((team,i)=>{
          const ref = team.room?.ref ?? team.lanes?.[0]?.channelId ?? 'old-' + i;
          return <ProgressTeam key={ref} opened={opened === ref} onOpen={()=>openTeam(ref)} saving={saving} getFile={getFile}
            team={team} locale={locale} initial={data.teams.length<=5 || i===0} disabled={locked} submit={submit}>
            {data.compose && team.chat ? <PhoneCompose data={data} team={team} locale={locale} disabled={locked} submit={post} listen={listen} /> : null}
          </ProgressTeam>;
        })}
        {data.truncated && <p>{partial}</p>}
      </>}
      {forgetControl}
    </>}
  </div>;
}
