// S238 (design research/partner-dispatch.md §2b): main-process half of the on-duty model.
//
// The service (S236, service/src/duty.rs) records trigger events and owns the four actions.
// This module decides WHEN to ask the light responder model, builds its prompt from the
// status table (no conversation content, no files), parses the model's JSON plan and runs
// at most 3 actions through the internal routes. Everything with side effects (HTTP, model
// call, clock, timers) is injected so the logic is testable offline.
//
// Safety: the service keeps messages queued and releases limited partners on its own
// (reset + 10 min, S228). If the model is missing, slow, over budget or returns garbage,
// nothing gets stuck; the wake is just reported as none / failed / timeout.
import type {
  DutyAction,
  DutyEvent,
  DutyPartner,
  DutyStatus,
  DutyTask,
  DutyTriggers,
  DutyWait,
} from '../../../../protocol/index';

export const DUTY_POLL_MS = 60_000;
export const DUTY_MODEL_TIMEOUT_MS = 45_000;
export const DUTY_MAX_ACTIONS = 3;
export const DUTY_NOTE_MAX = 120;
export const DUTY_TEXT_MAX = 500;
/** wait(): at least 5 minutes, at most 7 days (the service refuses more). */
export const DUTY_WAIT_MIN_MIN = 5;
export const DUTY_WAIT_MAX_MIN = 7 * 24 * 60;

export const DUTY_SYSTEM_PROMPT = [
  '你是团队的值班助手。团队里有几位 AI 伙伴，各自有额度（用量上限）；额度用完的伙伴要等重置才能继续。',
  '你只看得到一张状态表，看不到对话内容。你的工作是判断现在要不要做点什么，让团队不要停摆：',
  '- 有伙伴的额度已经恢复（重置时间已过、或额度数字已经降下来），而他还有排队的工作：叫醒他（wake）。',
  '- 目标面板上的项目卡在额度用完的人身上，而另一位伙伴有空、额度够：转给他（reassign）。没把握对方有空就不要转。',
  '- 事情需要用户自己处理（例如所有人都用完额度、要等很久、或项目一直没人能做）：通知用户（notify），一句话说清楚现况和要他做什么。不要为了小事通知。',
  '- 现在没什么能做，但某个时间点之后要再看一次：等待（wait），写几分钟后再看。',
  '- 什么都不用做就回空的 actions。',
  '规则：最多 3 个动作；同一件事不要重复做；不要编造表上没有的伙伴或项目；note 和 text 用简体中文，短句，不写任何人的真实姓名，指用户就写「你」。',
  '只输出一个 JSON，不要其他文字，格式：',
  '{"actions":[{"do":"wake","partner":"伙伴名字","note":"一句话"},{"do":"reassign","item":"项目编号","to":"伙伴名字"},{"do":"notify","text":"一句话"},{"do":"wait","minutes":30}]}',
].join('\n');

export interface DutyMessage {
  role: 'system' | 'user';
  content: string;
}

/** Ask the light responder model; resolve to the raw reply text, or null when nobody answered. */
export type DutyAsk = (messages: DutyMessage[], signal: AbortSignal) => Promise<string | null>;

/** POST an internal route; resolves to the parsed JSON body (business refusals come back as {error,status}). */
export type DutyRequest = (path: string, body: unknown) => Promise<unknown>;

export type DutyPlanAction =
  | { do: 'wake'; partnerId: string; note: string }
  | { do: 'reassign'; itemId: string; to: string }
  | { do: 'notify'; text: string }
  | { do: 'wait'; minutes: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refusal(body: unknown): string | null {
  return isRecord(body) && typeof body.error === 'string' ? body.error : null;
}

function clip(text: string, max: number): string {
  return [...text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()].slice(0, max).join('');
}

function clock(ms: number | null | undefined, now: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const mins = Math.round((ms - now) / 60_000);
  if (mins >= 0) return `${hm}（${mins} 分钟后）`;
  return `${hm}（已过 ${-mins} 分钟）`;
}

function partnerLine(p: DutyPartner, now: number): string {
  const quota =
    typeof p.quotaUsed === 'number'
      ? `额度已用 ${Math.round(p.quotaUsed)}%${p.quotaFresh ? '' : '（数字可能不是最新）'}，重置 ${clock(p.quotaResetsAt, now)}`
      : '额度未知（按量计费或没有资料）';
  const limited = typeof p.limitedUntil === 'number' ? `；额度用完，${clock(p.limitedUntil, now)}恢复` : '';
  const doing = p.doing ? `；正在：${p.doing}` : '；有空';
  return `- ${p.name}：${quota}${limited}${doing}；排队 ${p.queued} 条`;
}

function taskLine(t: DutyTask): string {
  const owner = t.owner ? `，负责：${t.owner}` : '';
  return `- [${t.taskId}] ${t.title}（${t.status}${owner}，原因：${t.reason}）`;
}

function waitLine(w: DutyWait): string {
  return `- ${w.waiter} 在等 ${w.waitingFor}（排队 ${w.queued} 条）`;
}

const EVENT_LABEL: Record<string, string> = {
  limit_hit: '有伙伴撞到额度上限',
  reset_due: '有伙伴的重置时间到了',
  waiting_limited: '有工作在排队等额度用完的伙伴',
  auto_assign_failed: '自动分配找不到有空的人',
};

function eventLine(e: DutyEvent): string {
  const label = EVENT_LABEL[e.kind] ?? e.kind;
  const who = e.partner ? `：${e.partner}` : '';
  const note = e.note ? `（${e.note}）` : '';
  return `- ${label}${who}${note}`;
}

/** The user turn: a plain-text status table. Never contains message text or files. */
export function buildDutyUser(status: DutyStatus, events: readonly DutyEvent[], now: number): string {
  const lines: string[] = [];
  lines.push(`现在时间：${clock(now, now).replace(/（.*）$/, '')}`);
  lines.push(`这次可以做的动作：最多 ${Math.min(status.actionsLeft, DUTY_MAX_ACTIONS)} 个`);
  lines.push('', '【为什么叫你】');
  lines.push(...(events.length ? events.map(eventLine) : ['- 定时再看一次']));
  lines.push('', '【伙伴】');
  lines.push(...(status.partners.length ? status.partners.map((p) => partnerLine(p, now)) : ['- （没有伙伴）']));
  if (status.waiting.length) lines.push('', '【谁在等谁】', ...status.waiting.map(waitLine));
  if (status.unclaimed.length) lines.push('', '【目标面板上没人认领的项目】', ...status.unclaimed.map(taskLine));
  if (status.stuck.length) lines.push('', '【目标面板上卡住的项目】', ...status.stuck.map(taskLine));
  if (status.last) {
    const acts = status.last.actions.length ? status.last.actions.join('；') : '没做动作';
    lines.push('', `【上一次值班】${clock(status.last.startedAt, now)}：${acts}`);
  }
  return lines.join('\n');
}

/**
 * Parse the model reply into at most 3 valid actions. Names are mapped to partner ids from
 * the status table; unknown names / items and malformed entries are dropped silently.
 * Returns null when the reply has no parseable JSON object at all.
 */
export function parseDutyPlan(text: string, status: DutyStatus): DutyPlanAction[] | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!isRecord(raw) || !Array.isArray(raw.actions)) return null;
  const byName = new Map<string, string>();
  for (const p of status.partners) {
    byName.set(p.name.trim(), p.partnerId);
    byName.set(p.partnerId, p.partnerId);
  }
  const items = new Set([...status.unclaimed, ...status.stuck].map((t) => t.taskId));
  const out: DutyPlanAction[] = [];
  const seen = new Set<string>();
  for (const entry of raw.actions) {
    if (out.length >= DUTY_MAX_ACTIONS) break;
    if (!isRecord(entry) || typeof entry.do !== 'string') continue;
    let action: DutyPlanAction | null = null;
    if (entry.do === 'wake' && typeof entry.partner === 'string') {
      const id = byName.get(entry.partner.trim());
      const note = typeof entry.note === 'string' ? clip(entry.note, DUTY_NOTE_MAX) : '';
      if (id) action = { do: 'wake', partnerId: id, note };
    } else if (entry.do === 'reassign' && typeof entry.item === 'string' && typeof entry.to === 'string') {
      const to = byName.get(entry.to.trim());
      const item = entry.item.trim().replace(/^\[|\]$/g, '');
      if (to && items.has(item)) action = { do: 'reassign', itemId: item, to };
    } else if (entry.do === 'notify' && typeof entry.text === 'string') {
      const text = clip(entry.text, DUTY_TEXT_MAX);
      if (text) action = { do: 'notify', text };
    } else if (entry.do === 'wait' && typeof entry.minutes === 'number' && Number.isFinite(entry.minutes)) {
      const minutes = Math.min(DUTY_WAIT_MAX_MIN, Math.max(DUTY_WAIT_MIN_MIN, Math.round(entry.minutes)));
      action = { do: 'wait', minutes };
    }
    if (!action) continue;
    const key = action.do === 'wake' ? `wake:${action.partnerId}` : action.do === 'reassign' ? `reassign:${action.itemId}` : action.do;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(action);
  }
  return out;
}

export type DutyWakeResult = 'none' | 'acted' | 'timeout' | 'failed' | 'limit' | 'unavailable';

export interface RunDutyWakeInput {
  teamId: string;
  events: readonly DutyEvent[];
  request: DutyRequest;
  ask: DutyAsk;
  now?: () => number;
  timeoutMs?: number;
  /** S248 中10: aborted by watcher.stop() so an in-flight model call / remaining actions stop. */
  signal?: AbortSignal;
}

export interface RunDutyWakeOutput {
  result: DutyWakeResult;
  actions: DutyAction[];
}

class DutyTimeout extends Error {}

/** One wake: status → model → up to 3 actions → report. Never throws. */
export async function runDutyWake(input: RunDutyWakeInput): Promise<RunDutyWakeOutput> {
  const now = input.now ?? Date.now;
  let status: DutyStatus;
  try {
    const body = await input.request('/v1/internal/duty/status', { teamId: input.teamId });
    const code = refusal(body);
    if (code === 'DUTY_LIMIT') return { result: 'limit', actions: [] };
    if (code || !isRecord(body) || typeof body.wakeId !== 'string' || !Array.isArray(body.partners)) {
      return { result: 'unavailable', actions: [] };
    }
    status = body as unknown as DutyStatus;
  } catch {
    return { result: 'unavailable', actions: [] };
  }

  const report = async (result: 'none' | 'acted' | 'timeout' | 'failed'): Promise<void> => {
    try {
      await input.request('/v1/internal/duty/report', { teamId: input.teamId, wakeId: status.wakeId, result });
    } catch {
      // best effort: the service keeps 'none' / 'acted' on its own
    }
  };

  const messages: DutyMessage[] = [
    { role: 'system', content: DUTY_SYSTEM_PROMPT },
    // S248 中9: prefer the events atomically returned by status; events added between
    // `triggers` and `status` are in that list instead of being swallowed.
    { role: 'user', content: buildDutyUser(status, status.events ?? input.events, now()) },
  ];
  if (input.signal?.aborted) {
    await report('failed');
    return { result: 'failed', actions: [] };
  }
  const ac = new AbortController();
  const timeoutMs = input.timeoutMs ?? DUTY_MODEL_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeAbort = (): void => undefined;
  const stopped = new Promise<never>((_, reject) => {
    const abort = (): void => {
      ac.abort();
      reject(new Error('stopped'));
    };
    if (input.signal?.aborted) abort();
    else input.signal?.addEventListener('abort', abort, { once: true });
    removeAbort = () => input.signal?.removeEventListener('abort', abort);
  });
  let reply: string | null;
  try {
    reply = await Promise.race([
      input.ask(messages, ac.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Reject first: a model that resolves on abort must not win the race.
          reject(new DutyTimeout());
          ac.abort();
        }, timeoutMs);
      }),
      stopped,
    ]);
  } catch (error) {
    const result = error instanceof DutyTimeout ? 'timeout' : 'failed';
    await report(result);
    return { result, actions: [] };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    removeAbort();
  }
  const plan = reply == null ? null : parseDutyPlan(reply, status);
  if (plan === null) {
    await report('failed');
    return { result: 'failed', actions: [] };
  }
  if (input.signal?.aborted) {
    await report('failed');
    return { result: 'failed', actions: [] };
  }

  const done: DutyAction[] = [];
  const base = { teamId: input.teamId, wakeId: status.wakeId };
  for (const action of plan.slice(0, Math.max(0, Math.min(status.actionsLeft, DUTY_MAX_ACTIONS)))) {
    // S248 中10: a stopped watcher never sends the remaining actions.
    if (input.signal?.aborted) break;
    let path: string;
    let body: Record<string, unknown>;
    if (action.do === 'wake') {
      path = '/v1/internal/duty/wake';
      body = { ...base, partnerId: action.partnerId, ...(action.note ? { note: action.note } : {}) };
    } else if (action.do === 'reassign') {
      path = '/v1/internal/duty/reassign';
      body = { ...base, itemId: action.itemId, to: action.to };
    } else if (action.do === 'notify') {
      path = '/v1/internal/duty/notify';
      body = { ...base, text: action.text };
    } else {
      path = '/v1/internal/duty/wait';
      body = { ...base, until: now() + action.minutes * 60_000 };
    }
    try {
      const res = await input.request(path, body);
      if (refusal(res) || !isRecord(res) || typeof res.id !== 'string') continue;
      done.push(res as unknown as DutyAction);
      if (typeof res.actionsLeft === 'number' && res.actionsLeft <= 0) break;
    } catch {
      // one refused / failed action does not stop the others
    }
  }
  // S248 中10: always send the closing report (one-shot end marker). The service still keeps
  // `acted` for a wake whose report never arrives (old callers / failed report after an action).
  const final: 'acted' | 'none' | 'failed' = done.length
    ? 'acted'
    : input.signal?.aborted
      ? 'failed'
      : 'none';
  await report(final);
  return { result: final, actions: done };
}

/** Should this team be woken now? Any unconsumed event, or a wait(until) that has come due. */
export function dutyDue(triggers: DutyTriggers, now: number): boolean {
  if (Array.isArray(triggers.events) && triggers.events.length > 0) return true;
  return typeof triggers.waitUntil === 'number' && triggers.waitUntil <= now;
}

export interface DutyWatcherOptions {
  /** Team ids to watch (re-read every tick). */
  listTeams: () => Promise<readonly string[]>;
  request: DutyRequest;
  ask: DutyAsk;
  /** Re-read every tick: false = the user turned the on-duty model off. */
  enabled?: () => boolean | Promise<boolean>;
  now?: () => number;
  pollMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  onWake?: (teamId: string, out: RunDutyWakeOutput) => void;
}

export interface DutyWatcher {
  /** One polling pass (exposed for tests); resolves when every due team's wake finished. */
  tick: () => Promise<void>;
  stop: () => void;
}

/**
 * Poll /v1/internal/duty/triggers once a minute per team (cheap, read-only; does NOT count as a
 * wake). Only when something is due does it call /status (which counts against 60/day) and the
 * model. One wake per team at a time; overlapping ticks are skipped.
 */
export function createDutyWatcher(options: DutyWatcherOptions): DutyWatcher {
  const now = options.now ?? Date.now;
  const inflight = new Set<string>();
  const stopAc = new AbortController();
  let ticking = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (ticking || stopped) return;
    ticking = true;
    try {
      if (options.enabled && !(await options.enabled())) return;
      let teams: readonly string[];
      try {
        teams = await options.listTeams();
      } catch {
        return;
      }
      const wakes: Promise<void>[] = [];
      for (const teamId of teams) {
        if (inflight.has(teamId) || stopped) continue;
        let triggers: DutyTriggers;
        try {
          const body = await options.request('/v1/internal/duty/triggers', { teamId });
          if (refusal(body) || !isRecord(body) || !Array.isArray(body.events)) continue;
          triggers = body as unknown as DutyTriggers;
        } catch {
          continue;
        }
        // S259 (review-0220-pack 中 10): stop() may arrive while `triggers` is still in flight.
        // Check again before /status: after a stop nothing may be sent (no wake, no status).
        if (stopped) return;
        if (!dutyDue(triggers, now())) continue;
        inflight.add(teamId);
        wakes.push(
          runDutyWake({
            teamId,
            events: triggers.events,
            request: options.request,
            ask: options.ask,
            now,
            signal: stopAc.signal,
          })
            .then((out) => options.onWake?.(teamId, out))
            .finally(() => inflight.delete(teamId)),
        );
      }
      await Promise.all(wakes);
    } finally {
      ticking = false;
    }
  };

  const set = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = options.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  const handle = set(() => void tick(), options.pollMs ?? DUTY_POLL_MS);
  return {
    tick,
    stop: () => {
      stopped = true;
      stopAc.abort();
      clear(handle);
    },
  };
}
