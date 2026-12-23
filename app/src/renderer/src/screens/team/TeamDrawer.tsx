import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useInputPreview } from '@/lib/inputPreview';
import type { BoardRow, Channel, Collaboration, Event, PendingApproval, QuestionRow, SubmissionRow, TaskChange, TeamTaskRow } from '../../../../../../protocol/index';
import { AllowRunButton } from '@/components/CommandAccess';
import { teamDisplayName } from '@/lib/teams';
import { useI18n } from '@/i18n';
import { PARTNERS, type Partner } from '@/mock/data';
import { refreshCollaboration, taskStatus, useAskActions, type BoardStatus } from '@/lib/collaboration';
import { serviceBridge, type Result } from '@/lib/service';
import { Markdown } from '@/components/Markdown';
import { PartnerBadge } from '@/components/Partner';
import { SummaryCard } from '@/components/SummaryCard';
import { isProjectCard, PROJECT_COMMAND, PROJECT_SHARE } from '../../../../shared/memberPermission';
import { latestUnreadSummary, unreadSummaryCount } from '@/lib/summary';
import { isDesktopOperation } from '@/lib/desktopControl';
import { interruptReason } from '@/lib/activity';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { handleSendKey, useSendKey } from '@/lib/sendKey';
import { MemoryBookTab } from './MemoryBook';
import { RevisionSection } from './RevisionSection';
import { buildBoardTree, visibleBoardNodes } from './boardTree';
import { BoardCardActions, siblingMoves } from './BoardCardActions';

export type DrawerTab = 'asks' | 'board' | 'files' | 'memory';
export const DRAWER_TABS: DrawerTab[] = ['asks', 'board', 'files', 'memory'];

function who(partners: Partner[], id: string | null) {
  return partners.find((p) => p.id === id) ?? PARTNERS.find((p) => p.id === id);
}

function when(at: number) {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** Batch 7: approvals with an `operation` are computer control; the summary is plain text from main. */
/** Also used under a private column, where 电脑任务 approvals land. */
export function ApprovalCard({ a, partners, channel }: { a: PendingApproval; partners: Partner[]; channel?: Channel | null }) {
  const { t } = useI18n();
  const { decide } = useAskActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = who(partners, a.partnerId);
  const op = isDesktopOperation(a.operation) ? a.operation : null;
  const input = useInputPreview(a);
  const allowInput = () => op !== 'desktop_type' || (input !== null && input.until > Date.now());
  // Generic CLI cards omit operation. Match the fixed heading emitted by approvalSummary.
  const command = a.summary.startsWith(PROJECT_COMMAND) || a.summary.startsWith('执行命令\n') || a.summary.startsWith('**执行命令**\n');
  const act = async (allowed: boolean, thisRun = false) => {
    if (busy || (allowed && !allowInput())) return;
    setBusy(true);
    const code = await decide(a, allowed, thisRun);
    setBusy(false);
    setError(code === null ? null : code === 'stale' ? t('team.asks.stale') : t('team.asks.failed'));
  };
  return (
    <div className="q-card q-approval">
      <div className="q-card-head">
        <span className="q-from">
          <span className="sdot" style={{ background: 'var(--warn)' }} />
          {t('team.asks.approval', { name: p ? teamDisplayName(channel, p) : a.partnerId })}
        </span>
        {!op && /^[0-9a-f]{8}-/i.test(a.id) && <code> #{a.id.slice(0,8)}</code>}
      </div>
      {op ? (
        <>
          <span className="pill warn q-op">{t('team.asks.opTag', { op: t(`team.asks.op.${op}` as MessageKey) })}</span>
          <p className="q-card-text q-plain">{a.summary}</p>
          {op === 'desktop_type' && (
            input ? (
              <>
                <span>{t('team.asks.inputPreview')}</span>
                <pre className="q-card-text q-plain" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '10em', overflow: 'auto', minWidth: 0 }}>
                  <bdi dir="auto">{input.text}</bdi>
                </pre>
              </>
            ) : <span role="status">{t('team.asks.noInputPreview')}</span>
          )}
        </>
      ) : command || isProjectCard(a.summary) ? (
        <p className="q-card-text q-plain" style={{ overflowWrap: 'anywhere' }}>{a.summary}</p>
      ) : (
        <Markdown className="q-card-text" text={a.summary} />
      )}
      <div className="q-card-actions">
        <button type="button" className="btn primary sm" disabled={busy || !allowInput()} onClick={() => void act(true)}>
          {t(a.summary.startsWith(PROJECT_SHARE) ? 'memberPerm.share' : 'team.asks.allowOnce')}
        </button>
        {command && !op && <AllowRunButton card={a} disabled={busy} onClick={() => void act(true, true)} />}
        <button type="button" className="btn danger-soft sm" disabled={busy} onClick={() => void act(false)}>
          {t('home.deny')}
        </button>
        {error ? (
          <span className="composer-error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** Both the team drawer and the pet shortcut must use the same decision controls. */
export function PendingQuestion({ q, partners, channel }: { q: QuestionRow; partners: Partner[]; channel?: Channel | null }) {
  if (q.kind === 'duty_note') return <DutyNoteCard q={q} />;
  if (q.kind === 'task_change') {
    const change = readTaskChange(q);
    if (change) return <TaskChangeCard q={q} change={change} partners={partners} channel={channel} />;
  }
  return <QuestionCard q={q} partners={partners} channel={channel} />;
}

function QuestionCard({ q, partners, channel }: { q: QuestionRow; partners: Partner[]; channel?: Channel | null }) {
  const { t } = useI18n();
  const { answer } = useAskActions();
  const [open, setOpen] = useState(false);
  const [sendKey] = useSendKey();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = who(partners, q.partnerId);
  const name = p ? teamDisplayName(channel, p) : q.partnerId;
  // S127: partner suggested 2–6 options; clicking one sends that option text as the reply.
  const options = q.options ?? [];
  const send = async (reply: string | null) => {
    setBusy(true);
    const code = await answer(q.id, reply);
    setBusy(false);
    setError(code === null ? null : code === 'stale' ? t('team.asks.stale') : t('team.asks.failed'));
  };
  return (
    <div className="q-card">
      <div className="q-card-head">
        <span className="q-from">
          <span className="sdot" style={{ background: p?.color ?? 'var(--text-3)' }} />
          {t('team.asks.question', { name })}
        </span>
      </div>
      <Markdown className="q-card-text" text={q.body} />
      {options.length > 0 ? (
        <div className="q-options" role="group" aria-label={t('team.asks.options')}>
          {options.map((opt, i) => (
            <button
              key={`${i}-${opt}`}
              type="button"
              className="btn ghost sm q-option"
              disabled={busy}
              onClick={() => void send(opt)}
            >
              {opt}
            </button>
          ))}
        </div>
      ) : null}
      {open ? (
        <form
          className="q-answer"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void send(text);
          }}
        >
          <textarea
            className="composer-textarea q-answer-box"
            rows={2}
            value={text}
            autoFocus
            readOnly={busy}
            aria-label={t('team.asks.answerLabel', { name })}
            placeholder={t('team.asks.answerPlaceholder')}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              handleSendKey(e, sendKey, () => {
                if (text.trim()) void send(text);
              });
            }}
          />
          <div className="q-card-actions">
            <button type="submit" className="btn primary sm" disabled={busy || !text.trim()}>
              {t('team.send')}
            </button>
            <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      ) : (
        <div className="q-card-actions">
          <button type="button" className="btn primary sm" disabled={busy} onClick={() => setOpen(true)}>
            {t('team.asks.reply')}
          </button>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void send(null)}>
            {t('team.asks.skip')}
          </button>
        </div>
      )}
      {error ? (
        <p className="composer-error q-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ── S240: duty-model note card (question kind 'duty_note', created by the server's notify_user) ── */
function DutyNoteCard({ q }: { q: QuestionRow }) {
  const { t } = useI18n();
  const { answer } = useAskActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const acknowledge = async () => {
    setBusy(true);
    const code = await answer(q.id, null);
    setBusy(false);
    setError(code === null ? null : code === 'stale' ? t('team.asks.stale') : t('team.asks.failed'));
  };
  return (
    <div className="q-card">
      <div className="q-card-head">
        <span className="q-from">{t('team.asks.dutyNote')}</span>
      </div>
      <Markdown className="q-card-text" text={q.body} />
      <div className="q-card-actions">
        <button type="button" className="btn primary sm" disabled={busy} onClick={() => void acknowledge()}>
          {t('team.asks.gotIt')}
        </button>
      </div>
      {error ? (
        <p className="composer-error q-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ── S245: task-change proposal card (question kind 'task_change', payload TaskChange) ── */

// Mirrors the field values the server accepts in goal_flow.rs (`proposal_task_tx`).
const TASK_CHANGE_FIELDS = ['title', 'description', 'move', 'delete'] as const;

/**
 * The service stores the proposal payload as JSON and the protocol types it as TaskChange, but a
 * missing or malformed payload must fall back to the plain QuestionCard instead of rendering junk.
 */
function readTaskChange(q: QuestionRow): TaskChange | null {
  let raw: unknown = q.payload;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Partial<TaskChange>;
  if (typeof p.taskId !== 'string' || !p.taskId) return null;
  if (typeof p.field !== 'string' || !(TASK_CHANGE_FIELDS as readonly string[]).includes(p.field)) return null;
  if (p.from != null && typeof p.from !== 'string') return null;
  if (p.to != null && typeof p.to !== 'string') return null;
  if (typeof p.reason !== 'string') return null;
  if (!Array.isArray(p.discussedBy) || !p.discussedBy.every((id) => typeof id === 'string')) return null;
  return {
    taskId: p.taskId,
    field: p.field,
    from: p.from ?? null,
    to: p.to ?? null,
    reason: p.reason,
    discussedBy: p.discussedBy,
    expectedUpdatedAt: typeof p.expectedUpdatedAt === 'number' ? p.expectedUpdatedAt : 0,
  };
}

function TaskChangeCard({
  q,
  change,
  partners,
  channel,
}: {
  q: QuestionRow;
  change: TaskChange;
  partners: Partner[];
  channel?: Channel | null;
}) {
  const { t } = useI18n();
  const { answer } = useAskActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const show = (v: string | null | undefined) => (v == null || v === '' ? t('team.asks.taskChange.empty') : v);
  const names = change.discussedBy
    .map((id) => {
      const p = who(partners, id);
      return p ? teamDisplayName(channel, p) : id;
    })
    .join(t('team.away.sep'));
  const decide = async (choice: 'approve' | 'reject') => {
    setBusy(true);
    const code = await answer(q.id, null, choice);
    setBusy(false);
    setError(code === null ? null : code === 'stale' ? t('team.asks.stale') : t('team.asks.failed'));
  };
  return (
    <div className="q-card">
      <div className="q-card-head">
        <span className="q-from">{t('team.asks.taskChange.title')}</span>
      </div>
      <div className="q-card-text">
        <p>{t('team.asks.taskChange.fieldLabel', { field: t(`team.asks.taskChange.field.${change.field}` as MessageKey) })}</p>
        <p>{t('team.asks.taskChange.from', { value: show(change.from) })}</p>
        <p>{t('team.asks.taskChange.to', { value: show(change.to) })}</p>
        <p>{t('team.asks.taskChange.reason', { reason: show(change.reason) })}</p>
        {names ? <p>{t('team.asks.taskChange.discussed', { names })}</p> : null}
      </div>
      <div className="q-card-actions">
        <button type="button" className="btn primary sm" disabled={busy} onClick={() => void decide('approve')}>
          {t('team.asks.taskChange.approve')}
        </button>
        <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void decide('reject')}>
          {t('team.asks.taskChange.reject')}
        </button>
      </div>
      {error ? (
        <p className="composer-error q-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ── S130: submission cards (「提交」tab) ─────────────────────────── */

type SubmissionState = 'submitted' | 'accepted' | 'returned';

function submissionState(s: SubmissionRow): SubmissionState {
  return s.state === 'accepted' || s.state === 'returned' ? s.state : 'submitted';
}

function SubmissionCard({ s, partners, channel }: { s: SubmissionRow; partners: Partner[]; channel?: Channel | null }) {
  const { t } = useI18n();
  const { review } = useAskActions();
  const [sendKey] = useSendKey();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState('');
  const p = who(partners, s.partnerId);
  const name = p ? teamDisplayName(channel, p) : t('team.unknownAuthor');
  const state = submissionState(s);
  const files = s.files ?? [];
  const stateLabel = t(
    state === 'submitted' ? 'team.files.state.submitted' : state === 'accepted' ? 'team.files.state.accepted' : 'team.files.state.returned',
  );
  const send = async (decision: 'accept' | 'return', reply: string | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const code = await review(s.id, decision, reply);
    setBusy(false);
    if (code === null) {
      setReturning(false);
      setReason('');
      return;
    }
    setError(
      code === 'alreadyReviewed'
        ? t('team.files.alreadyReviewed')
        : code === 'stale'
          ? t('team.asks.stale')
          : t('team.asks.failed'),
    );
  };
  const sendReturn = () => {
    const text = reason.trim();
    if (!text) return;
    void send('return', text);
  };
  return (
    <div className="q-card sub-card" data-state={state} data-submission={s.id}>
      <div className="q-card-head sub-head">
        <span className="sub-title">{s.name}</span>
        <span className="pill sub-version">v{s.version}</span>
        <span className={`pill sub-state sub-state-${state}`}>{stateLabel}</span>
      </div>
      <div className="sub-meta board-note">
        {p ? <span className="sdot" style={{ background: p.color }} aria-hidden="true" /> : null}
        {name} · {when(s.createdAt)}
      </div>
      {s.summary ? <p className="sub-summary">{s.summary}</p> : null}
      {s.commit ? (
        <div className="sub-commit">
          <span className="sub-label">{t('team.files.commit')}</span>
          <code className="mono sub-commit-hash">{s.commit}</code>
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="sub-files">
          <div className="sub-label">{t('team.files.files')}</div>
          <ul className="sub-file-list">
            {files.map((f) => (
              <li key={f} className="mono">
                {f}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {state === 'returned' && s.reviewNote ? (
        <div className="sub-reason">
          <div className="sub-label">{t('team.files.reason')}</div>
          <p className="sub-reason-text">{s.reviewNote}</p>
        </div>
      ) : null}
      {state === 'submitted' ? (
        returning ? (
          <form
            className="q-answer sub-return"
            onSubmit={(e) => {
              e.preventDefault();
              sendReturn();
            }}
          >
            <textarea
              className="composer-textarea q-answer-box"
              rows={2}
              value={reason}
              autoFocus
              readOnly={busy}
              aria-label={t('team.files.reason')}
              placeholder={t('team.files.returnPlaceholder')}
              onChange={(e) => {
                setReason(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => handleSendKey(e, sendKey, sendReturn)}
            />
            <div className="q-card-actions">
              <button type="submit" className="btn primary sm" disabled={busy || !reason.trim()}>
                {t('team.files.returnConfirm')}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => {
                  setReturning(false);
                  setError(null);
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          </form>
        ) : (
          <div className="q-card-actions">
            <button type="button" className="btn primary sm" disabled={busy} onClick={() => void send('accept', null)}>
              {t('team.files.accept')}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={() => {
                setError(null);
                setReturning(true);
              }}
            >
              {t('team.files.return')}
            </button>
          </div>
        )
      ) : null}
      {error ? (
        <p className="composer-error q-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ── S82: editable board tab ─────────────────────────────────────── */

let boardReqSeq = 0;

function newBoardRequestId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  boardReqSeq += 1;
  return `board-${Date.now()}-${boardReqSeq}`;
}

/** Which plain-language branch a failed board action falls into. */
function boardFail(res: { code?: string; status?: number }): 'conflict' | 'gone' | 'invalid' | 'other' {
  const code = res.code ?? '';
  if (res.status === 409 || code.includes('REVISION') || code.includes('CONFLICT')) return 'conflict';
  if (res.status === 404 || code.includes('NOT_FOUND')) return 'gone';
  if (res.status === 400 || code.includes('INVALID')) return 'invalid';
  return 'other';
}

function depsOf(row: BoardRow): string[] {
  return row.blockedBy ?? [];
}

/** Titles of this card's dependencies that are still not completed. */
function unfinishedDeps(row: BoardRow, board: BoardRow[]): string[] {
  return depsOf(row).flatMap((id) => {
    const dep = board.find((x) => x.id === id);
    return dep && taskStatus(dep.status) !== 'completed' ? [dep.title] : [];
  });
}

/** Would making `deps` the dependencies of `taskId` close a loop? */
function wouldLoop(taskId: string, deps: string[], board: BoardRow[]): boolean {
  const seen = new Set<string>();
  const stack = [...deps];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === taskId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = board.find((x) => x.id === id);
    for (const next of row?.blockedBy ?? []) stack.push(next);
  }
  return false;
}

/** S122: one line + 重试 when collaboration data could not be synced (old data stays visible). */
function SyncAlert({ onRetry }: { onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="sync-alert" role="alert">
      <span className="sync-alert-text">{t('team.sync.failed')}</span>
      {onRetry ? (
        <button type="button" className="btn ghost sm sync-retry" onClick={onRetry}>
          {t('team.sync.retry')}
        </button>
      ) : null}
    </div>
  );
}

function BoardTab({
  channelId,
  channel,
  partners,
  assignees,
  collab,
  onMoreBoard,
  goalTasks = null,
  syncError = false,
  onRetrySync,
}: {
  channelId: string;
  channel?: Channel | null;
  partners: Partner[];
  assignees: Partner[];
  collab: Collaboration;
  onMoreBoard: () => void;
  /** S251: the goal view's task rows (same source as the goal panel). They supply `parentId` + `needsReview`; the board snapshot has neither. */
  goalTasks?: TeamTaskRow[] | null;
  syncError?: boolean;
  onRetrySync?: () => void;
}) {
  const { t } = useI18n();
  const [sendKey] = useSendKey();
  const board = collab.board;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const goalTasksById = useMemo(() => new Map((goalTasks ?? []).map((task) => [task.id, task])), [goalTasks]);
  const canReview = typeof serviceBridge()?.setTaskNeedsReview === 'function';
  // S251: parent/child tree by the goal task's parentId. A missing parent, a loop or a
  // repeated id makes buildBoardTree fall back to the plain flat list (`flat`).
  const tree = useMemo(
    () =>
      buildBoardTree(
        board,
        (row) => (row.parentId !== undefined ? row.parentId : goalTasksById.get(row.id)?.parentId),
        (row) => taskStatus(row.status) === 'completed',
      ),
    [board, goalTasksById],
  );
  const nodes = tree.flat ? tree.roots : visibleBoardNodes(tree.roots, collapsed);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formOpen, setFormOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [depsOpen, setDepsOpen] = useState<string | null>(null);
  const [depsDraft, setDepsDraft] = useState<string[]>([]);
  // One request id per (card, action); a retry with the same value reuses it.
  const reqs = useRef(new Map<string, { id: string; value: string }>());
  const newBtn = useRef<HTMLButtonElement>(null);

  const setErr = (key: string, text: string) => setErrors((e) => ({ ...e, [key]: text }));
  const closeForm = () => {
    setFormOpen(false);
    setTitle('');
    setDesc('');
    setErr('new', '');
    newBtn.current?.focus();
  };

  const run = async (
    key: string,
    value: string,
    errKey: string,
    act: (requestId: string) => Promise<Result<Event>>,
    explain: (res: { code?: string; status?: number }) => string | Promise<string>,
  ): Promise<boolean> => {
    if (busy !== null || !channelId) return false;
    const prev = reqs.current.get(key);
    const requestId = prev && prev.value === value ? prev.id : newBoardRequestId();
    reqs.current.set(key, { id: requestId, value });
    setBusy(key);
    setErr(errKey, '');
    try {
      const res = await act(requestId);
      if (res.ok) {
        reqs.current.delete(key);
        refreshCollaboration();
        return true;
      }
      const kind = boardFail(res);
      setErr(errKey, await explain(res));
      if (kind === 'conflict' || kind === 'gone') refreshCollaboration();
      return false;
    } catch {
      setErr(errKey, t('team.board.error.failed'));
      return false;
    } finally {
      setBusy(null);
    }
  };

  /** After a 409, read the board again and tell a real dependency block apart from a stale card. */
  const conflictMessage = async (card: BoardRow, expected: number, completing: boolean): Promise<string> => {
    let fresh: BoardRow[] = [];
    const bridge = serviceBridge();
    try {
      const res = bridge?.collaboration ? await bridge.collaboration(channelId, null) : null;
      if (res && res.ok) fresh = res.data.board;
    } catch {
      /* fall back to the card we already have */
    }
    if (completing) {
      const source = fresh.length ? fresh : board;
      const now = source.find((x) => x.id === card.id);
      if (now && (now.updatedAt ?? 0) === expected && unfinishedDeps(now, source).length > 0) return t('team.board.error.deps');
    }
    return t('team.board.error.stale');
  };

  const changeStatus = (b: BoardRow, next: BoardStatus) => {
    const bridge = serviceBridge();
    if (!bridge?.setTaskStatus || taskStatus(b.status) === next) return;
    const expected = b.updatedAt ?? 0;
    void run(`status:${b.id}`, next, b.id, (rid) => bridge.setTaskStatus!(b.id, rid, next, expected), async (res) => {
      const kind = boardFail(res);
      if (kind === 'conflict') return conflictMessage(b, expected, next === 'completed');
      if (kind === 'gone') return t('team.board.error.gone');
      if (kind === 'invalid') return t('team.board.error.invalid');
      return t('team.board.error.failed');
    });
  };

  const changeOwner = (b: BoardRow, next: string) => {
    const bridge = serviceBridge();
    if (!bridge?.assignTask) return;
    const expected = b.updatedAt ?? 0;
    const partnerId = next === '' ? null : next;
    void run(`assign:${b.id}`, next, b.id, (rid) => bridge.assignTask!(b.id, rid, partnerId, expected), async (res) => {
      const kind = boardFail(res);
      if (kind === 'conflict') return conflictMessage(b, expected, false);
      if (kind === 'gone') return t('team.board.error.gone');
      if (kind === 'invalid') return t('team.board.error.notMember');
      return t('team.board.error.failed');
    });
  };

  const resumeTask = (b: BoardRow) => {
    const bridge = serviceBridge();
    if (!bridge?.resumeTask) return;
    const expected = goalTasksById.get(b.id)?.updatedAt ?? b.updatedAt ?? 0;
    void run(`resume:${b.id}`, String(expected), b.id, (rid) => bridge.resumeTask!(b.id, rid, expected), async (res) => {
      const kind = boardFail(res);
      if (kind === 'conflict') return conflictMessage(b, expected, false);
      if (kind === 'gone') return t('team.board.error.gone');
      return t('team.board.error.failed');
    });
  };

  // undefined = not known (an older service, and the goal list has not brought the row).
  const parentIdOf = (b: BoardRow) => (b.parentId !== undefined ? b.parentId : goalTasksById.has(b.id) ? goalTasksById.get(b.id)!.parentId ?? null : undefined);
  const treeKnown = board.every((b) => parentIdOf(b) !== undefined);

  const moveTask = (b: BoardRow, beforeId: string | null) => {
    const expected = b.updatedAt ?? 0;
    void run(`move:${b.id}`, `${beforeId}@${expected}`, b.id, (rid) => serviceBridge()!.reorderTask!(b.id, rid, beforeId, expected), (res) => {
      const kind = boardFail(res);
      if (kind === 'conflict') return t('team.board.error.stale');
      if (kind === 'gone') return t('team.board.error.gone');
      return t('team.board.error.failed');
    });
  };

  const deleteTask = async (b: BoardRow, expected: number): Promise<boolean> => {
    const ok = await run(`delete:${b.id}`, String(expected), b.id, (rid) => serviceBridge()!.deleteTask!(b.id, rid, expected), (res) => {
      if (res.code === 'TASK_IN_USE') return t('team.board.error.inUse');
      if (res.code === 'TASK_HAS_DEPENDENTS') {
        const names = board.filter((o) => depsOf(o).includes(b.id)).map((o) => o.title);
        return names.length ? t('team.board.error.dependents', { names: names.join('、') }) : t('team.board.error.dependentsMore');
      }
      const kind = boardFail(res);
      if (kind === 'conflict') return t('team.board.error.stale');
      if (kind === 'gone') return t('team.board.error.gone');
      return t('team.board.error.failed');
    });
    if (ok) newBtn.current?.focus();
    return ok;
  };

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // S251: 「不用审查」 toggle. Checked = skip review → `needsReview: false`.
  const changeNeedsReview = (b: BoardRow, skipReview: boolean) => {
    const bridge = serviceBridge();
    const goalTask = goalTasksById.get(b.id);
    if (!bridge?.setTaskNeedsReview || !goalTask) return;
    const needsReview = !skipReview;
    const expected = b.updatedAt ?? goalTask.updatedAt ?? 0;
    const key = `review:${b.id}`;
    void run(key, String(needsReview), b.id, (rid) => bridge.setTaskNeedsReview!(b.id, { requestId: rid, needsReview, expectedUpdatedAt: expected }), async (res) => {
      const kind = boardFail(res);
      if (kind === 'conflict') return t('team.board.error.stale');
      if (kind === 'gone') return t('team.board.error.gone');
      if (kind === 'invalid') return t('team.board.error.invalid');
      return t('team.board.error.failed');
    });
  };

  const invalidDepsMessage = (taskId: string, draft: string[]): string => {
    if (draft.length > 50) return t('team.board.error.tooManyDeps');
    if (draft.some((id) => !board.some((x) => x.id === id))) return t('team.board.error.crossChannel');
    if (wouldLoop(taskId, draft, board)) return t('team.board.error.cycle');
    return t('team.board.error.invalid');
  };

  const saveDeps = async (b: BoardRow) => {
    const bridge = serviceBridge();
    if (!bridge?.setTaskBlockedBy) return;
    const expected = b.updatedAt ?? 0;
    const draft = [...depsDraft].sort();
    const ok = await run(`deps:${b.id}`, draft.join(','), b.id, (rid) => bridge.setTaskBlockedBy!(b.id, rid, draft, expected), async (res) => {
      const kind = boardFail(res);
      if (kind === 'conflict') return conflictMessage(b, expected, false);
      if (kind === 'gone') return t('team.board.error.gone');
      if (kind === 'invalid') return invalidDepsMessage(b.id, draft);
      return t('team.board.error.failed');
    });
    if (ok) {
      setDepsOpen(null);
      setDepsDraft([]);
    }
  };

  const submitNew = async (e: FormEvent) => {
    e.preventDefault();
    const bridge = serviceBridge();
    if (!bridge?.createTask) return;
    const clean = title.trim();
    if (!clean) {
      setErr('new', t('team.board.error.titleEmpty'));
      return;
    }
    if (clean.length > 200) {
      setErr('new', t('team.board.error.titleLong'));
      return;
    }
    if (desc.length > 4000) {
      setErr('new', t('team.board.error.descTooLong'));
      return;
    }
    const value = `${clean}\n${desc.trim()}`;
    const ok = await run('new', value, 'new', (rid) => bridge.createTask!(channelId, rid, clean, desc.trim() || null, null, null), (res) => {
      const kind = boardFail(res);
      if (kind === 'invalid') return t('team.board.error.invalid');
      return t('team.board.error.failed');
    });
    if (ok) closeForm();
  };

  const toggleDeps = (b: BoardRow) => {
    if (busy !== null) return;
    if (depsOpen === b.id) {
      setDepsOpen(null);
      setDepsDraft([]);
      return;
    }
    setDepsOpen(b.id);
    setDepsDraft([...depsOf(b)]);
    setErr(b.id, '');
  };

  return (
    <div className="drawer-body">
      {syncError ? <SyncAlert onRetry={onRetrySync} /> : null}
      <div className="board-bar">
        <button
          ref={newBtn}
          type="button"
          className="btn ghost sm board-new"
          aria-expanded={formOpen}
          aria-controls={formOpen ? 'board-new-form' : undefined}
          disabled={busy !== null || !channelId}
          onClick={() => {
            setErr('new', '');
            setFormOpen((v) => !v);
          }}
        >
          {t('team.board.new')}
        </button>
      </div>
      {formOpen ? (
        <form
          id="board-new-form"
          className="board-form"
          onSubmit={(e) => void submitNew(e)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && busy === null) {
              e.stopPropagation();
              closeForm();
            }
          }}
        >
          <label className="board-field">
            <span className="board-field-label">{t('team.board.form.title')}</span>
            <input
              type="text"
              className="board-input"
              value={title}
              maxLength={200}
              autoFocus
              disabled={busy !== null}
              placeholder={t('team.board.form.titlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                // Single-line Enter still submits the form; never while an IME is composing.
                if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)) e.preventDefault();
              }}
            />
          </label>
          <label className="board-field">
            <span className="board-field-label">{t('team.board.form.desc')}</span>
            <textarea
              className="board-textarea"
              rows={2}
              value={desc}
              maxLength={4000}
              disabled={busy !== null}
              placeholder={t('team.board.form.descPlaceholder')}
              onChange={(e) => setDesc(e.target.value)}
              onKeyDown={(e) => {
                handleSendKey(e, sendKey, () => e.currentTarget.form?.requestSubmit());
              }}
            />
          </label>
          <div className="board-form-row">
            <span className="board-note">{t('team.board.form.count', { n: desc.length })}</span>
            <button type="submit" className="btn primary sm" disabled={busy !== null}>
              {t('team.board.form.create')}
            </button>
            <button type="button" className="btn ghost sm" disabled={busy !== null} onClick={closeForm}>
              {t('common.cancel')}
            </button>
          </div>
          {errors.new ? (
            <p className="composer-error board-error" role="alert">
              {errors.new}
            </p>
          ) : null}
        </form>
      ) : null}
      {board.length === 0 ? <div className="usage-empty">{t('team.board.none')}</div> : null}
      {nodes.map((node) => {
        const b = node.row;
        const depth = node.depth;
        const kidsHidden = collapsed.has(b.id);
        const goalTask = goalTasksById.get(b.id);
        const status = taskStatus(b.status);
        const ownerId = b.ownerId !== undefined ? (b.ownerId ?? null) : (b.partnerId ?? null);
        const p = who(partners, ownerId);
        const waiting = unfinishedDeps(b, board);
        const others = board.filter((o) => o.id !== b.id);
        const moves = siblingMoves(board.filter((o) => parentIdOf(o) === parentIdOf(b)), b.id, !!collab.nextTask);
        const open = depsOpen === b.id;
        const depsId = `board-deps-${b.id}`;
        const tone = status === 'completed' ? 'done' : status === 'in_progress' ? 'doing' : 'open';
        return (
          <div
            key={b.id}
            className={`board-mini board-${tone}`}
            data-depth={depth}
            style={depth > 0 ? { marginLeft: depth * 20 } : undefined}
          >
            <div className="q-card-head">
              <span className="board-head-main">
                {node.hasChildren ? (
                  <button
                    type="button"
                    className="board-fold"
                    aria-expanded={!kidsHidden}
                    aria-label={kidsHidden ? t('team.board.expand', { title: b.title }) : t('team.board.collapse', { title: b.title })}
                    onClick={() => toggleCollapse(b.id)}
                  >
                    <span aria-hidden="true">{kidsHidden ? '▸' : '▾'}</span>
                  </button>
                ) : null}
                <span className="board-title">{b.title}</span>
                {node.progress ? (
                  <span
                    className="board-progress"
                    aria-label={t('team.board.subProgressLabel', { done: node.progress.done, total: node.progress.total })}
                  >
                    {t('team.board.subProgress', { done: node.progress.done, total: node.progress.total })}
                  </span>
                ) : null}
              </span>
              <span className={`pill ${status === 'completed' ? '' : status === 'in_progress' ? 'ok' : 'danger'}`}>
                {t(`team.board.status.${status}` as MessageKey)}
              </span>
            </div>
            {b.description ? <p className="board-desc">{b.description}</p> : null}
            {p ? <div className="board-note">{t('team.board.claimedBy', { name: teamDisplayName(channel, p) })}</div> : null}
            {waiting.length && status !== 'completed' ? <div className="board-wait">{t('team.board.waiting', { names: waiting.join('、') })}</div> : null}
            {goalTask?.interruptionReason && status !== 'completed' ? (
              <div className="board-wait board-resume">
                <span>{t('parallel.interruptedBadge')} · {t(`interrupted.why.${interruptReason({ steps: [goalTask.interruptionReason] })}`)}</span>
                <button type="button" className="btn primary sm" disabled={busy !== null || !channelId} onClick={() => resumeTask(b)}>
                  {t('interrupted.continue')}
                </button>
              </div>
            ) : null}
            <div className="board-controls">
              <label className="board-field board-field-inline">
                <span className="board-field-label">{t('team.board.statusLabel')}</span>
                <select
                  className="board-select"
                  aria-label={t('team.board.statusFor', { title: b.title })}
                  value={status}
                  disabled={busy !== null || !channelId}
                  onChange={(e) => changeStatus(b, e.target.value as BoardStatus)}
                >
                  {(['pending', 'in_progress', 'completed'] as BoardStatus[]).map((s) => (
                    <option key={s} value={s} disabled={status === 'completed' && s === 'pending'}>
                      {t(`team.board.status.${s}` as MessageKey)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="board-field board-field-inline">
                <span className="board-field-label">{t('team.board.assign')}</span>
                <select
                  className="board-select"
                  aria-label={t('team.board.assignFor', { title: b.title })}
                  value={ownerId ?? ''}
                  disabled={busy !== null || !channelId}
                  onChange={(e) => changeOwner(b, e.target.value)}
                >
                  <option value="">{t('team.board.unassigned')}</option>
                  {assignees.map((a) => (
                    <option key={a.id} value={a.id}>
                      {teamDisplayName(channel, a)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn ghost sm board-deps-btn"
                aria-expanded={open}
                aria-controls={open ? depsId : undefined}
                disabled={busy !== null || !channelId}
                onClick={() => toggleDeps(b)}
              >
                {t('team.board.deps')}
              </button>
              {canReview && goalTask ? (
                <label className="board-field board-field-inline board-review">
                  <span className="board-field-label">{t('team.board.needsReview')}</span>
                  <input
                    type="checkbox"
                    className="board-check"
                    aria-label={t('team.board.needsReviewFor', { title: b.title })}
                    checked={goalTask.needsReview === false}
                    disabled={busy !== null || !channelId}
                    onChange={(e) => changeNeedsReview(b, e.target.checked)}
                  />
                </label>
              ) : null}
              <BoardCardActions
                title={b.title}
                version={b.updatedAt ?? 0}
                hasChildren={b.hasChildren ?? node.hasChildren}
                disabled={busy !== null || !channelId || !treeKnown}
                up={moves.up}
                down={moves.down}
                onMove={serviceBridge()?.reorderTask ? (beforeId) => moveTask(b, beforeId) : undefined}
                onDelete={serviceBridge()?.deleteTask ? (version) => deleteTask(b, version) : undefined}
              />
            </div>
            {open ? (
              <div
                id={depsId}
                className="board-deps"
                role="group"
                aria-label={t('team.board.depsFor', { title: b.title })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && busy === null) {
                    e.stopPropagation();
                    setDepsOpen(null);
                    setDepsDraft([]);
                  }
                }}
              >
                {others.length === 0 ? <p className="board-note">{t('team.board.depsNone')}</p> : null}
                {others.map((o) => (
                  <label key={o.id} className="board-dep-opt">
                    <input
                      type="checkbox"
                      checked={depsDraft.includes(o.id)}
                      disabled={busy !== null}
                      onChange={(e) => setDepsDraft((prev) => (e.target.checked ? [...prev, o.id] : prev.filter((x) => x !== o.id)))}
                    />
                    <span>{o.title}</span>
                  </label>
                ))}
                <div className="board-form-row">
                  <button type="button" className="btn primary sm" disabled={busy !== null} onClick={() => void saveDeps(b)}>
                    {t('team.board.depsSave')}
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={busy !== null}
                    onClick={() => {
                      setDepsOpen(null);
                      setDepsDraft([]);
                    }}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            ) : null}
            {errors[b.id] ? (
              <p className="composer-error board-error" role="alert">
                {errors[b.id]}
              </p>
            ) : null}
          </div>
        );
      })}
      {collab.nextTask ? (
        <button type="button" className="btn ghost sm" onClick={onMoreBoard}>
          {t('team.board.more')}
        </button>
      ) : null}
    </div>
  );
}

export function TeamDrawerBody({
  tab,
  partners,
  collab,
  onMoreBoard,
  channelId = '',
  channel = null,
  assignees,
  onMarkSummaryRead,
  summaryMarking = null,
  summaryError = null,
  syncError = false,
  onRetrySync,
  goalTasks = null,
}: {
  tab: DrawerTab;
  partners: Partner[];
  collab: Collaboration | null;
  onMoreBoard: () => void;
  channelId?: string;
  channel?: Channel | null;
  assignees?: Partner[];
  /** S103: mark the latest unread summary (and earlier unread versions) read. */
  onMarkSummaryRead?: (roundId: string) => void;
  /** S103: roundId whose mark-read request is in flight (its button is disabled, text unchanged). */
  summaryMarking?: string | null;
  /** S103: plain-language mark-read failure for a round (shown beside its button). */
  summaryError?: { roundId: string; message: string } | null;
  /** S122: the collaboration snapshot could not be synced; shows one line + 重试 at the top. */
  syncError?: boolean;
  /** S122: read the collaboration again (useCollaboration().retry). */
  onRetrySync?: () => void;
  /** S251: the goal view's tasks (`useChannelGoal(channelId).view?.tasks`), used by the board tab for parentId + needsReview. */
  goalTasks?: TeamTaskRow[] | null;
}) {
  const { t } = useI18n();
  if (tab === 'memory') {
    // S114: the memory book reads svc:teamMemories itself; it does not depend on the collaboration snapshot.
    const teamId = channel && channel.kind === 'team' ? channel.teamId || null : null;
    return (
      <div className="drawer-body">
        <MemoryBookTab teamId={teamId} />
      </div>
    );
  }
  if (!collab) {
    // S122: the very first sync failed and there is no snapshot yet — offer 重试 instead of a blank body.
    if (syncError) {
      return (
        <div className="drawer-body">
          <SyncAlert onRetry={onRetrySync} />
        </div>
      );
    }
    return <div className="drawer-body" aria-busy="true" />;
  }

  if (tab === 'asks') {
    // S103: only the latest unread summary is drawn in full at the top (above questions/approvals);
    // earlier unread ones are represented by the "N more unread" hint on that card. Read summaries
    // are not listed here (their chat cards remain, marked read).
    const latestSummary = latestUnreadSummary(collab.summaries);
    const unreadSummaries = unreadSummaryCount(collab);
    const none = collab.approvals.length === 0 && collab.questions.length === 0 && !latestSummary;
    const summaryAuthor = latestSummary
      ? latestSummary.responder
        ? t('summary.authorResponder')
        : (() => {
            const authorId = latestSummary.authorPartnerId ?? '';
            const p = who(partners, authorId);
            return p ? teamDisplayName(channel, p) : authorId;
          })()
      : '';
    return (
      <div className="drawer-body">
        {syncError ? <SyncAlert onRetry={onRetrySync} /> : null}
        {none ? <div className="usage-empty">{t('team.asks.none')}</div> : null}
        {latestSummary ? (
          <SummaryCard
            variant="drawer"
            summary={latestSummary}
            authorName={summaryAuthor}
            responder={latestSummary.responder ?? null}
            teamName={channel?.name ?? null}
            unreadMore={Math.max(0, unreadSummaries - 1)}
            marking={summaryMarking === latestSummary.roundId}
            readError={summaryError?.roundId === latestSummary.roundId ? summaryError.message : null}
            onMarkRead={onMarkSummaryRead}
          />
        ) : null}
        {collab.approvals.map((a) => (
          <ApprovalCard key={a.id} a={a} partners={partners} channel={channel} />
        ))}
        {collab.questions.map(q => <PendingQuestion key={q.id} q={q} channel={channel} partners={partners} />)}
        {collab.cards.length ? (
          <details className="old-cards">
            <summary>{t('team.cards.title', { count: collab.cards.length })}</summary>
            {collab.cards.map((c) => {
              const p = who(partners, c.partnerId);
              return (
                <div key={c.id} className="board-mini">
                  <div className="q-card-head">
                    <span className="q-from">{p ? teamDisplayName(channel, p) : t('team.unknownAuthor')}</span>
                    <span className="board-note">{when(c.createdAt)}</span>
                  </div>
                  <Markdown className="q-card-text" text={c.body} />
                  {c.reply ? <div className="board-note">{t('team.cards.reply', { reply: c.reply })}</div> : null}
                </div>
              );
            })}
          </details>
        ) : null}
      </div>
    );
  }

  if (tab === 'board') {
    return (
      <BoardTab
        channelId={channelId}
        channel={channel}
        partners={partners}
        assignees={assignees ?? partners}
        collab={collab}
        onMoreBoard={onMoreBoard}
        goalTasks={goalTasks}
        syncError={syncError}
        onRetrySync={onRetrySync}
      />
    );
  }

  const collisions = collab.collisions ?? [];
  return (
    <div className="drawer-body">
      {collisions.length > 0 ? (
        <div className="q-card collision-card">
          <div className="q-card-head">
            <span className="q-from">
              <span className="sdot" style={{ background: 'var(--warn)' }} />
              {t('collab.collisionTitle')}
            </span>
          </div>
          {collisions.map((c) => {
            const names = c.partnerIds
              .map((id) => {
                const p = who(partners, id);
                return p ? teamDisplayName(channel, p) : id;
              })
              .join(t('collab.collisionSep'));
            return (
              <div key={c.path} className="collision-line">
                <span className="collision-people" aria-hidden="true">
                  {c.partnerIds.map((id) => {
                    const p = who(partners, id);
                    return p ? (
                      <PartnerBadge key={id} partner={p} size="sm" />
                    ) : (
                      <span key={id} className="collision-ghost">
                        {(id || '?').slice(0, 1).toUpperCase()}
                      </span>
                    );
                  })}
                </span>
                <span>{t('collab.collisionLine', { file: c.path, names })}</span>
              </div>
            );
          })}
          <div className="board-note">{t('collab.collisionHint')}</div>
        </div>
      ) : null}
      {collab.submissions.length === 0 ? <div className="usage-empty">{t('team.files.none')}</div> : null}
      {collab.submissions.map((s) => (
        <SubmissionCard key={s.id} s={s} partners={partners} channel={channel} />
      ))}
      {channelId ? <RevisionSection channelId={channelId} /> : null}
    </div>
  );
}
