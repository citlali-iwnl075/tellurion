// S222 G0 (research/goal-board.md §4): the team goal panel.
//
// Desktop / tablet: a tab on the right edge of the chat; open, a card floats over the chat's
// right side. Phone: a strip under the header; open, the card drops down over the chat (max
// 70% of the screen) with a scrim. Open / closed is remembered in localStorage.
//
// G0 runs on demo data only (`?goalDemo=1`): steering and "add item" stay in this component.
// S237 (G3a): real board data from the service may be passed in instead; pause / resume then goes
// through `onSetAutopilot`.
// S241: live mode also hands steering and "add item" to the caller through `onSteer` / `onAddItem`
// (they write to the real board / channel; the caller re-reads the goal); leaving them out keeps
// the local demo behaviour.
import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Partner } from '@/mock/data';
import { PartnerBadge } from '@/components/Partner';
import {
  goalCounts,
  goalLeaves,
  goalTimeline,
  isBranch,
  itemProgress,
  newLocalItem,
  stepsDone,
  type Goal,
  type GoalItem,
} from './goalModel';
import { useI18n } from '@/i18n';
import '@/styles/goalPanel.css';

export const GOAL_PANEL_KEY = 'tellurion.goalPanel';
/** S253: same cap as the service (goal_board.rs GOAL_TITLE_MAX). */
const GOAL_TITLE_MAX = 200;
/** Anything in progress shows at least this much arc, so 0/4 never looks like "not started" (G0 review). */
const MIN_ARC = 0.25;

function initialOpen(): boolean {
  const saved = globalThis.localStorage?.getItem(GOAL_PANEL_KEY);
  if (saved === 'open') return true;
  if (saved === 'closed') return false;
  // S370: closed by default everywhere. Open, the desktop card floats over the top of the room,
  // which since S358 holds the 进行中 panel; the user opens it when wanted (and it is remembered).
  return false;
}

function Ring({ value, size = 18, state }: { value: number; size?: number; state: string }) {
  const r = (size - 3) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(1, value));
  return (
    <svg className={`goal-ring goal-ring-${state}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle className="goal-ring-track" cx={size / 2} cy={size / 2} r={r} />
      <circle
        className="goal-ring-fill"
        cx={size / 2}
        cy={size / 2}
        r={r}
        strokeDasharray={`${c * v} ${c}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

function StateIcon({ item }: { item: GoalItem }) {
  if (isBranch(item)) {
    const v = itemProgressOfBranch(item);
    const started = goalLeaves(item.children).some((l) => l.state !== 'unclaimed');
    return <Ring value={started ? Math.max(v, MIN_ARC) : v} state="branch" />;
  }
  if (item.state === 'done') {
    return (
      <svg className="goal-icon goal-icon-done" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="7.5" />
        <path d="M5.6 9.2l2.3 2.3 4.5-4.7" />
      </svg>
    );
  }
  if (item.state === 'reviewing') {
    return (
      <svg className="goal-icon goal-icon-review" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="7.5" />
        <circle className="goal-icon-dot" cx="9" cy="9" r="2.6" />
      </svg>
    );
  }
  if (item.state === 'working') return <Ring value={Math.max(itemProgress(item), MIN_ARC)} state="working" />;
  return (
    <svg className="goal-icon goal-icon-open" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r="7.5" />
    </svg>
  );
}

function itemProgressOfBranch(item: GoalItem): number {
  const leaves = goalLeaves(item.children);
  if (leaves.length === 0) return 0;
  return leaves.reduce((sum, l) => sum + itemProgress(l), 0) / leaves.length;
}

function SegBar({ items }: { items: GoalItem[] }) {
  return (
    <div className="goal-bar" aria-hidden="true">
      {items.map((leaf) => (
        <span key={leaf.id} className={`goal-seg goal-seg-${leaf.state}`}>
          <span className="goal-seg-fill" style={{ width: `${Math.round(itemProgress(leaf) * 100)}%` }} />
        </span>
      ))}
    </div>
  );
}

function Timeline({ items, jump }: { items: GoalItem[]; jump: (id: string, parents: GoalItem[]) => void }) {
  const { t } = useI18n();
  const { nodes, pending, ready } = useMemo(() => goalTimeline(items), [items]);
  const current = nodes.find(n => !n.pending && n.item.state === 'working') ?? nodes.find(n => n.item.state === 'reviewing');
  const next = ready[0];
  const focusId = (current ?? next)?.item.id;
  const rail = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = rail.current;
    const point = el?.querySelector<HTMLElement>('[data-focus]');
    if (el && point) el.scrollLeft = point.offsetLeft - (el.clientWidth - point.offsetWidth) / 2;
  }, [focusId]);
  if (!nodes.length) return null;
  return (
    <>
      <ol ref={rail} className="goal-timeline" aria-label={t('goal.timeline')}>
        {nodes.map(n => {
          const { item } = n;
          const state = n.pending ? 'pending' : item.state;
          const label = t(state === 'done' ? 'team.board.status.completed' : state === 'reviewing'
            ? 'goal.reviewing' : state === 'working' ? 'team.board.status.in_progress' : 'team.board.status.pending');
          return (
            <li key={item.id} data-state={state} data-focus={item.id === focusId || undefined}>
              <button type="button" title={`${item.title} · ${label}`} aria-label={`${item.title} · ${label}`}
                aria-current={n === current ? 'step' : undefined} onClick={() => jump(item.id, n.parents)}>
                <span aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ol>
      {next ? (
        <button type="button" className="goal-next" title={next.item.title} onClick={() => jump(next.item.id, next.parents)}>
          {t('goal.next', { name: next.item.title })}
        </button>
      ) : pending.length ? <span className="goal-next">{t('goal.blocked')}</span> : null}
    </>
  );
}

interface RowProps {
  item: GoalItem;
  depth: number;
  partners: ReadonlyMap<string, Partner>;
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  /** S241: live mode — send the note to the owner through the service; false / rejected = not sent. */
  onSteer?: (item: GoalItem, text: string) => Promise<boolean> | boolean | void;
}

function GoalRow({ item, depth, partners, expanded, onToggle, onSteer }: RowProps) {
  const { t } = useI18n();
  const branch = isBranch(item);
  const owner = item.ownerId ? partners.get(item.ownerId) ?? null : null;
  const reviewer = item.reviewerId ? partners.get(item.reviewerId) ?? null : null;
  const canOpen = branch || (item.state === 'working' && (item.steps.length > 0 || !!owner));
  const open = canOpen && expanded.has(item.id);
  const blocked = useDispatchBlocked();
  const [steer, setSteer] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const sentTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (sentTimer.current) clearTimeout(sentTimer.current);
  }, []);

  let meta: string | null = null;
  let badge: Partner | null = null;
  if (branch) {
    const c = goalCounts(item.children);
    meta = t('goal.branch', { done: c.done, total: c.total });
  } else if (item.state === 'done') {
    const m = item.doneMinutesAgo ?? 0;
    meta = m >= 1440 ? t('goal.daysAgo', { n: Math.round(m / 1440) }) : m >= 60 ? t('goal.hoursAgo', { n: Math.round(m / 60) }) : t('goal.minutesAgo', { n: Math.max(1, m) });
    badge = owner;
  } else if (item.state === 'working') {
    meta = item.steps.length > 0 ? `${stepsDone(item)}/${item.steps.length}` : null;
    badge = owner;
  } else if (item.state === 'reviewing') {
    meta = reviewer ? t('goal.reviewer', { name: reviewer.nickname }) : t('goal.reviewing');
    badge = reviewer;
  } else {
    meta = t('goal.unclaimed');
  }

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const text = steer.trim();
    if (!text || !owner || sending) return;
    if (onSteer) {
      // S241: live mode — write it through the service first; a failed send keeps the text and stays silent.
      setSending(true);
      let ok = true;
      try {
        const r = await onSteer(item, text);
        if (r === false) ok = false;
      } catch {
        ok = false;
      }
      setSending(false);
      if (!ok) return;
    }
    setSteer('');
    setSent(t('goal.steerSent', { name: owner.nickname }));
    if (sentTimer.current) clearTimeout(sentTimer.current);
    sentTimer.current = setTimeout(() => setSent(null), 2500);
  };

  const head = (
    <>
      <StateIcon item={item} />
      <span className={`goal-row-title${item.state === 'done' && !branch ? ' is-done' : ''}`}>{item.title}</span>
      {meta ? <span className={`goal-row-meta${item.state === 'unclaimed' && !branch ? ' is-open' : ''}`}>{meta}</span> : null}
      {badge ? <PartnerBadge partner={badge} /> : null}
      {branch ? (
        <svg className={`goal-chev${open ? ' open' : ''}`} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M4.5 2.5l3.5 3.5-3.5 3.5" />
        </svg>
      ) : null}
    </>
  );

  return (
    <li className={`goal-item goal-depth-${depth}`} data-goal-id={item.id} tabIndex={-1}>
      {canOpen ? (
        <button type="button" className="goal-row" aria-expanded={open} onClick={() => onToggle(item.id)}>
          {head}
        </button>
      ) : (
        <div className="goal-row">{head}</div>
      )}
      {open && !branch ? (
        <div className="goal-detail">
          {item.steps.length > 0 ? (
            <ol className="goal-steps">
              {item.steps.map((s, i) => {
                const current = !s.done && (i === 0 || item.steps[i - 1].done);
                return (
                  <li key={i} className={`goal-step${s.done ? ' done' : ''}${current ? ' current' : ''}`}>
                    {s.title}
                  </li>
                );
              })}
            </ol>
          ) : null}
          {owner && !blocked ? (
            <form className="goal-steer" onSubmit={send}>
              <input
                className="goal-steer-input"
                value={steer}
                onChange={(e) => setSteer(e.target.value)}
                disabled={sending}
                placeholder={t('goal.steer', { name: owner.nickname })}
                aria-label={t('goal.steer', { name: owner.nickname })}
              />
              <button type="submit" className="goal-steer-send" disabled={!steer.trim() || sending} aria-label={t('goal.steerSend')}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />
                </svg>
              </button>
            </form>
          ) : null}
          {sent ? (
            <div className="goal-steer-sent" role="status">
              {sent}
            </div>
          ) : null}
        </div>
      ) : null}
      {open && branch ? (
        <ul className="goal-list goal-sublist">
          {item.children.map((child) => (
            <GoalRow key={child.id} item={child} depth={depth + 1} partners={partners} expanded={expanded} onToggle={onToggle} onSteer={onSteer} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function firstWorking(items: readonly GoalItem[]): string | null {
  for (const leaf of goalLeaves(items)) if (leaf.state === 'working') return leaf.id;
  return null;
}

export function GoalPanel({
  goal: initialGoal,
  partners,
  demo = true,
  onSetAutopilot,
  onAddItem,
  onSteer,
  onSetTitle,
}: {
  goal: Goal;
  partners: readonly Partner[];
  /** S237: false when the goal comes from the service (hides the demo chip); tests / G0 keep the default. */
  demo?: boolean;
  /** S237: pause / resume auto-dispatch through the service; false = not saved (the switch rolls back). Leaving it out toggles locally. */
  onSetAutopilot?: (next: boolean) => Promise<boolean> | boolean | void;
  /** S241: live mode — add an item to the real board; false / rejected = not saved (the form stays open with the text). Leaving it out adds a local item. */
  onAddItem?: (title: string) => Promise<boolean> | boolean | void;
  /** S241: live mode — send the note to the item's owner; false / rejected = not sent. Leaving it out only shows the local "sent" line. */
  onSteer?: (item: GoalItem, text: string) => Promise<boolean> | boolean | void;
  /** S253: live mode — save the goal title ("" clears it); false / rejected = not saved (the field stays open). Leaving it out renames locally. */
  onSetTitle?: (title: string) => Promise<boolean> | boolean | void;
}) {
  const { t } = useI18n();
  const blocked = useDispatchBlocked();
  const [goal, setGoal] = useState<Goal>(initialGoal);
  // S237: a refetched board (same channel, refreshed on events) replaces the shown tree.
  useEffect(() => {
    setGoal(initialGoal);
  }, [initialGoal]);
  const [open, setOpenState] = useState<boolean>(initialOpen);
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const first = firstWorking(initialGoal.items);
    return new Set(first ? [first] : []);
  });
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [titleSaving, setTitleSaving] = useState(false);
  const byId = useMemo(() => new Map(partners.map((p) => [p.id, p])), [partners]);
  const leaves = useMemo(() => goalLeaves(goal.items), [goal.items]);
  const counts = goalCounts(goal.items);
  const overall = leaves.length ? leaves.reduce((s, l) => s + itemProgress(l), 0) / leaves.length : 0;

  const setOpen = (next: boolean) => {
    setOpenState(next);
    globalThis.localStorage?.setItem(GOAL_PANEL_KEY, next ? 'open' : 'closed');
  };
  const toggleAutopilot = () => {
    const next = !goal.autopilot;
    setGoal((g) => ({ ...g, autopilot: next }));
    if (!onSetAutopilot) return;
    const rollback = () => setGoal((g) => ({ ...g, autopilot: !next }));
    let r: Promise<boolean> | boolean | void;
    try {
      r = onSetAutopilot(next);
    } catch {
      rollback();
      return;
    }
    if (r && typeof (r as Promise<boolean>).then === 'function') {
      (r as Promise<boolean>).then((ok) => {
        if (ok === false) rollback();
      }, rollback);
    } else if (r === false) {
      rollback();
    }
  };
  const scroll = useRef<HTMLDivElement>(null);
  const jump = (id: string, parents: GoalItem[]) => {
    setExpanded(previous => new Set([...previous, ...parents.map(p => p.id)]));
    requestAnimationFrame(() => {
      const rows = scroll.current?.querySelectorAll<HTMLElement>('[data-goal-id]');
      const row = Array.from(rows ?? []).find(el => el.dataset.goalId === id);
      row?.focus({ preventScroll: true });
      row?.scrollIntoView?.({ block: 'nearest' });
    });
  };
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const addItem = async (e: FormEvent) => {
    e.preventDefault();
    const title = draft.trim();
    if (!title || saving) return;
    if (!onAddItem) {
      setGoal((g) => ({ ...g, items: [...g.items, newLocalItem(title)] }));
      setDraft('');
      setAdding(false);
      return;
    }
    // S241: live mode — create the task in the service (the caller re-reads the goal); failure keeps the form open.
    setSaving(true);
    let ok = true;
    try {
      const r = await onAddItem(title);
      if (r === false) ok = false;
    } catch {
      ok = false;
    }
    setSaving(false);
    if (!ok) return;
    setDraft('');
    setAdding(false);
  };
  const startTitleEdit = () => {
    setTitleDraft(goal.title);
    setEditingTitle(true);
  };
  const saveTitle = async (e: FormEvent) => {
    e.preventDefault();
    if (titleSaving) return;
    const title = titleDraft.trim();
    if (title === goal.title.trim()) {
      setEditingTitle(false);
      return;
    }
    if (!onSetTitle) {
      setGoal((g) => ({ ...g, title }));
      setEditingTitle(false);
      return;
    }
    // S253: live mode — the service owns the title; the refreshed view replaces `goal`. Failure keeps the field open.
    setTitleSaving(true);
    let ok = true;
    try {
      const r = await onSetTitle(title);
      if (r === false) ok = false;
    } catch {
      ok = false;
    }
    setTitleSaving(false);
    if (ok) setEditingTitle(false);
  };
  const progressText = t('goal.progress', { done: counts.done, total: counts.total });
  // S240: an empty goal title reads as the "set a goal" prompt.
  const titleText = goal.title.trim() ? goal.title : t('goal.emptyTitle');

  if (!open) {
    return (
      <div className="goal goal-closed">
        <button type="button" className="goal-handle" aria-expanded={false} aria-label={`${t('goal.expand')} · ${progressText}`} onClick={() => setOpen(true)}>
          <Ring value={overall} size={20} state="overall" />
          <span className="goal-handle-label">{t('goal.title')}</span>
          <span className="goal-handle-title">{titleText}</span>
          <span className="goal-handle-count">
            {counts.done}/{counts.total}
          </span>
          {!goal.autopilot ? <span className="goal-handle-paused" title={t('goal.paused')} aria-hidden="true" /> : null}
          <svg className="goal-handle-chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 4.5L6 8l3.5-3.5" />
          </svg>
          <SegBar items={leaves} />
        </button>
      </div>
    );
  }

  return (
    <div className="goal goal-open">
      <div className="goal-scrim" onClick={() => setOpen(false)} aria-hidden="true" />
      <section
        className="goal-card"
        aria-label={t('goal.title')}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false);
        }}
      >
        <header className="goal-head">
          <span className="goal-label">{t('goal.title')}</span>
          {demo ? <span className="goal-demo">{t('goal.demo')}</span> : null}
          <span className="goal-head-space" />
          <button
            type="button"
            className="goal-icon-btn"
            disabled={blocked && !goal.autopilot}
            aria-pressed={!goal.autopilot}
            title={goal.autopilot ? t('goal.pause') : t('goal.resume')}
            aria-label={goal.autopilot ? t('goal.pause') : t('goal.resume')}
            onClick={toggleAutopilot}
          >
            {goal.autopilot ? (
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <path d="M5 3v8M9 3v8" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <path className="goal-play" d="M4.5 3l6 4-6 4z" />
              </svg>
            )}
          </button>
          <button type="button" className="goal-icon-btn" title={t('goal.collapse')} aria-label={t('goal.collapse')} onClick={() => setOpen(false)}>
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <path d="M3.5 9L7 5.5 10.5 9" />
            </svg>
          </button>
        </header>
        {editingTitle ? (
          <form className="goal-title-form" onSubmit={(e) => void saveTitle(e)}>
            <input
              className="goal-steer-input goal-title-input"
              aria-label={t('goal.title')}
              placeholder={t('goal.titlePlaceholder')}
              maxLength={GOAL_TITLE_MAX}
              value={titleDraft}
              disabled={titleSaving}
              autoFocus
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setEditingTitle(false);
                }
              }}
            />
            <button type="submit" className="btn sm" disabled={titleSaving}>
              {t('goal.titleSave')}
            </button>
            <button type="button" className="btn ghost sm" disabled={titleSaving} onClick={() => setEditingTitle(false)}>
              {t('goal.cancel')}
            </button>
          </form>
        ) : (
          <h3 className="goal-name">
            <button
              type="button"
              className={`goal-name-btn${goal.title.trim() ? '' : ' goal-name-empty'}`}
              title={goal.title.trim() ? t('goal.editTitle') : undefined}
              aria-label={goal.title.trim() ? `${titleText} · ${t('goal.editTitle')}` : undefined}
              onClick={startTitleEdit}
            >
              {titleText}
            </button>
          </h3>
        )}
        <div className="goal-summary">
          <span>{progressText}</span>
          {!goal.autopilot ? (
            <span className="goal-paused">{t('goal.paused')}</span>
          ) : null}
        </div>
        <Timeline items={goal.items} jump={jump} />
        <div ref={scroll} className="goal-scroll">
        <ul className="goal-list">
          {goal.items.map((item) => (
            <GoalRow key={item.id} item={item} depth={0} partners={byId} expanded={expanded} onToggle={toggle} onSteer={onSteer} />
          ))}
        </ul>
        </div>
        <div className="goal-foot">
        {adding ? (
          <form className="goal-add-form" onSubmit={addItem}>
            <input
              className="goal-steer-input"
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={saving}
              placeholder={t('goal.addPlaceholder')}
              aria-label={t('goal.addPlaceholder')}
              maxLength={200}
            />
            <button type="submit" className="btn sm" disabled={!draft.trim() || saving}>
              {t('goal.addSave')}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              disabled={saving}
              onClick={() => {
                setAdding(false);
                setDraft('');
              }}
            >
              {t('goal.cancel')}
            </button>
          </form>
        ) : (
          <button type="button" className="goal-add" onClick={() => setAdding(true)}>
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <path d="M7 3v8M3 7h8" />
            </svg>
            {t('goal.add')}
          </button>
        )}
        </div>
      </section>
    </div>
  );
}
