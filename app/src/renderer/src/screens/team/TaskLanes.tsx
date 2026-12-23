// S359:「任务单」view of the team page. Read-only: one lane per partner,
// task cards placed left→right by time, curves from whoever created a task to the lane doing it,
// status counts and「收起已完成」on top, zoomable for tablets. No drag, no adding tasks here.

import { useEffect, useMemo, useState } from 'react';
import type { Channel, GoalView, TeamTaskRow } from '../../../../../../protocol/index';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { teamDisplayName } from '@/lib/teams';
import { durationSeconds, formatDuration, progressState, type ProgressState } from '@/lib/progressBoard';
import { PartnerBadge } from '@/components/Partner';
import type { Partner } from '@/mock/data';
import '@/styles/taskLanes.css';

export const LANE_H = 92;
export const COL_W = 188;
export const CARD_W = 168;
const HEAD_W = 132;
const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5] as const;
export const TASK_ZOOM_KEY = 'tellurion.taskLanes.zoom.v1';
export const TASK_HIDE_DONE_KEY = 'tellurion.taskLanes.hideDone.v1';

const USER_LANE = '__user';
const NONE_LANE = '__none';

const STATES: ProgressState[] = ['pending', 'working', 'review', 'blocked', 'done'];

const when = (r: TeamTaskRow) => r.startedAt ?? r.createdAt ?? r.updatedAt;

export interface LaneCard {
  row: TeamTaskRow;
  state: ProgressState;
  lane: string;
  col: number;
  /** Lane of whoever created the task, when it differs from the lane doing it. */
  from: string | null;
}

/** Pure layout so it can be tested without a DOM. */
export function layoutLanes(tasks: readonly TeamTaskRow[], partnerIds: readonly string[], hideDone: boolean) {
  const parents = new Set(tasks.map((r) => r.parentId).filter((id): id is string => !!id));
  const completed = new Set(tasks.filter((r) => r.status === 'completed').map((r) => r.id));
  const known = new Set(partnerIds);
  const laneOf = (id: string | null | undefined, fallback: string) => (id && known.has(id) ? id : fallback);
  const rows = tasks
    .filter((r) => !parents.has(r.id))
    .map((row) => ({ row, state: progressState(row, completed) }))
    .filter((c) => !(hideDone && c.state === 'done'))
    .sort((a, b) => when(a.row) - when(b.row) || a.row.id.localeCompare(b.row.id));
  const cards: LaneCard[] = rows.map((c, col) => {
    const lane = laneOf(c.row.ownerId, NONE_LANE);
    const by = c.row.createdBy;
    const from = by === 'user' ? USER_LANE : by && known.has(by) ? by : null;
    return { ...c, lane, col, from: from && from !== lane ? from : null };
  });
  const used = new Set(cards.flatMap((c) => [c.lane, c.from].filter((x): x is string => !!x)));
  const lanes = [
    ...(used.has(USER_LANE) ? [USER_LANE] : []),
    ...partnerIds,
    ...(used.has(NONE_LANE) ? [NONE_LANE] : []),
  ];
  return { cards, lanes };
}

type Props = { channel: Channel; partners: Partner[]; view: GoalView | null };

function readNumber(key: string, fallback: number) {
  try {
    const v = Number(localStorage.getItem(key));
    return ZOOMS.includes(v as (typeof ZOOMS)[number]) ? v : fallback;
  } catch {
    return fallback;
  }
}

export function TaskLanes({ channel, partners, view }: Props) {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(() => readNumber(TASK_ZOOM_KEY, 1));
  const [hideDone, setHideDone] = useState(() => {
    try {
      return localStorage.getItem(TASK_HIDE_DONE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const save = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* keep in memory */
    }
  };
  const changeZoom = (next: number) => {
    setZoom(next);
    save(TASK_ZOOM_KEY, String(next));
  };
  const step = (dir: 1 | -1) => {
    const i = ZOOMS.indexOf(zoom as (typeof ZOOMS)[number]);
    const next = ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, (i < 0 ? 3 : i) + dir))];
    changeZoom(next);
  };

  const tasks = view?.tasks ?? [];
  const partnerIds = useMemo(() => partners.map((p) => p.id), [partners]);
  const { cards, lanes } = useMemo(() => layoutLanes(tasks, partnerIds, hideDone), [tasks, partnerIds, hideDone]);
  const counts = useMemo(() => {
    const all = layoutLanes(tasks, partnerIds, false).cards;
    return STATES.map((s) => [s, all.filter((c) => c.state === s).length] as const);
  }, [tasks, partnerIds]);

  const laneIndex = new Map(lanes.map((id, i) => [id, i]));
  const laneName = (id: string) => {
    if (id === USER_LANE) return t('tasks.laneYou');
    if (id === NONE_LANE) return t('goal.unclaimed');
    const p = partners.find((x) => x.id === id);
    return p ? teamDisplayName(channel, p) : id;
  };
  const width = Math.max(cards.length, 1) * COL_W + 24;
  const height = lanes.length * LANE_H;
  const stateKey = (s: ProgressState): MessageKey => `tasks.stat.${s}` as MessageKey;

  return (
    <div className="tl-sheet">
      <div className="tl-bar" role="toolbar" aria-label={t('parallel.view.tasks')}>
        <div className="tl-stats">
          {counts.map(([s, n]) => (
            <span key={s} className="tl-stat" data-state={s}>
              <span className="tl-stat-dot" aria-hidden="true" />
              {t(stateKey(s))} <b className="num">{n}</b>
            </span>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn sm" aria-pressed={hideDone} onClick={() => {
          setHideDone(!hideDone);
          save(TASK_HIDE_DONE_KEY, hideDone ? '0' : '1');
        }}>
          {t('tasks.hideDone')}
        </button>
        <div className="tl-zoom">
          <button type="button" className="btn ghost sm" aria-label={t('tasks.zoomOut')} title={t('tasks.zoomOut')} disabled={zoom <= ZOOMS[0]} onClick={() => step(-1)}>−</button>
          <button type="button" className="btn ghost sm num" title={t('tasks.zoomReset')} aria-label={t('tasks.zoomReset')} onClick={() => changeZoom(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" className="btn ghost sm" aria-label={t('tasks.zoomIn')} title={t('tasks.zoomIn')} disabled={zoom >= ZOOMS[ZOOMS.length - 1]} onClick={() => step(1)}>+</button>
        </div>
      </div>
      {!cards.length ? (
        <p className="tl-empty">{tasks.length ? t('tasks.allDone') : t('progress.noTasks')}</p>
      ) : (
        <div className="tl-scroll">
          <div className="tl-canvas" style={{ zoom, width: width + HEAD_W, height }}>
            <div className="tl-heads" style={{ width: HEAD_W }}>
              {lanes.map((id) => {
                const p = partners.find((x) => x.id === id);
                return (
                  <div key={id} className="tl-head" style={{ height: LANE_H }}>
                    {p ? <PartnerBadge partner={p} /> : <span className="tl-head-icon" aria-hidden="true">{id === USER_LANE ? '★' : '·'}</span>}
                    <span>{laneName(id)}</span>
                  </div>
                );
              })}
            </div>
            <div className="tl-field" style={{ width, height }}>
              {lanes.map((id, i) => <div key={id} className="tl-lane" style={{ top: i * LANE_H, height: LANE_H }} />)}
              <svg className="tl-links" width={width} height={height} aria-hidden="true">
                {cards.filter((c) => c.from).map((c) => {
                  const x = c.col * COL_W + 12 + CARD_W / 2;
                  const fromY = laneIndex.get(c.from!)! * LANE_H + LANE_H / 2;
                  const toLane = laneIndex.get(c.lane)!;
                  const down = toLane * LANE_H > fromY;
                  const toY = toLane * LANE_H + (down ? 10 : LANE_H - 10);
                  const sx = x - 40;
                  const mid = (fromY + toY) / 2;
                  return (
                    <g key={c.row.id} data-state={c.state}>
                      <path d={`M${sx},${fromY} C${sx},${mid} ${x},${mid} ${x},${toY}`} />
                      <circle cx={sx} cy={fromY} r={3.5} />
                    </g>
                  );
                })}
              </svg>
              {cards.map((c, i) => {
                const secs = durationSeconds(c.row.startedAt, c.row.completedAt, now);
                const status = t(stateKey(c.state));
                return (
                  <article key={c.row.id} className="tl-card" data-state={c.state}
                    style={{ left: c.col * COL_W + 12, top: laneIndex.get(c.lane)! * LANE_H + 10, width: CARD_W, height: LANE_H - 20 }}
                    title={[c.row.title, c.row.description].filter(Boolean).join('\n')}
                    aria-label={`${c.row.title} · ${laneName(c.lane)} · ${status}`}>
                    <div className="tl-card-top">
                      <span className="tl-card-dot" aria-hidden="true" />
                      <span className="tl-card-no num">#{i + 1}</span>
                      <span className="tl-card-state">{status}</span>
                    </div>
                    <strong className="tl-card-title">{c.row.title}</strong>
                    <small className="tl-card-meta">
                      {c.from ? t('tasks.from', { name: laneName(c.from) }) : null}
                      {c.from && secs != null ? ' · ' : null}
                      {secs != null ? t('tasks.took', { time: formatDuration(secs) }) : null}
                    </small>
                  </article>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
