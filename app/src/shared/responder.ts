// S159: pure logic for the team progress responder ("回话模型").
// No Node / Electron imports so both the main process and tests can use it.
//
// Decides: whether a message is asking about progress, which light model answers first
// (auto order: deepseek -> claude -> codex, skipped when unavailable / out of quota), the
// prompt built only from the busy partners' run steps, and the deterministic fallback text
// used when the whole chain fails.

export const RESPONDER_TIMEOUTS = { api: 8000, cli: 20000 } as const;
/** Quota rows older than this count as unknown. */
export const QUOTA_STALE_AFTER_MS = 15 * 60 * 1000;

export const MAX_PROGRESS_QUESTION_CHARS = 60;
export const MAX_PROMPT_ACTIVITIES = 3;
export const MAX_PROMPT_STEPS = 3;
export const MAX_PROMPT_QUESTION_CHARS = 300;
export const MAX_PROMPT_CHARS = 1200;
export const MAX_STEP_LABEL_CHARS = 80;

export type ResponderModel = 'deepseek' | 'claude' | 'codex' | 'gemini';
export type TeamResponder = 'auto' | 'off' | ResponderModel;
export type ResponderCurrent = ResponderModel | 'local' | 'steps' | 'off';

/** The subset of a DirectActivity the responder looks at. */
export interface ResponderActivity {
  partnerId: string;
  phase: string;
  queued: number;
  busySince: number | null;
  steps: readonly string[];
  /** Optional fallback elapsed hint (seconds) when busySince is null. */
  thinkingSeconds?: number;
}

export interface ResponderProviderView {
  id: string;
  kind?: string;
  path: string | null;
  hasKey?: boolean;
  billing?: string;
}

export interface QuotaRowLike {
  partnerId: string;
  limitId: string;
  windowMinutes: number;
  usedPercent: number;
  resetsAt: number | null;
  observedAt: number;
}

export type CodexCatalogLike =
  | { models: ReadonlyArray<{ id: string; priority?: number }> }
  | null
  | undefined;

export interface ResponderCandidate {
  provider: ResponderModel;
  /** Model slug; null = keep the provider's own configured default (manual Gemini). */
  model: string | null;
  effort: string;
  timeoutMs: number;
  /** Quota remaining snapshot at planning time; null = unknown / not applicable. */
  remaining: number | null;
}

export interface ResponderPlan {
  /** 'off' = never answer with a model; 'chain' = try candidates in order then the steps fallback. */
  mode: 'off' | 'chain';
  candidates: ResponderCandidate[];
}

export interface PickResponderInput {
  responder: TeamResponder;
  views: readonly ResponderProviderView[];
  quota?: readonly QuotaRowLike[];
  codexCatalog?: CodexCatalogLike;
  /** Manual Gemini default model (provider defaults); null/undefined = provider default. */
  geminiModel?: string | null;
  now?: number;
  timeouts?: Partial<{ api: number; cli: number }>;
}

// ---------------------------------------------------------------------------
// 1. Is the user asking about progress?
// ---------------------------------------------------------------------------

const NEW_WORK = /帮我|请你|麻烦|请把|请帮|请先|写一|改一|修一|做一|加一|删掉|新建|创建|生成|安装|部署|提交|推送|回滚|重试|再试|跑一下|跑一|查一下|看一下|找一下|把.*(?:改|修|做|删|加|写|发|拿|放)/;
const PROGRESS = /进度|进展|怎么样了|怎么样了|怎么样|做到哪了|做到哪一步|到哪了|好了吗|好了没|好了没有|还要多久|多久能好|在干什么|在干嘛|在做什么|在忙什么|在忙啥|还在做|还在跑|还在干|卡住了吗|卡在哪|成功了吗|完成了吗|完成了没|结束了吗|完事了吗|how(?:'s| is| are)? (?:it|things|that) going|what(?:'s| is| are) (?:he|she|they|it) doing|are (?:you|they|we) done|done yet|any progress|progress\b|still (?:working|running|going)|what(?:'s| is) the (?:status|eta)|eta\b/i;
const QUESTION_END = /[?？吗呢么嘛]$/;
/** Phrases that are a complete question on their own, without a trailing question mark. */
const COMPLETE_QUESTION = /^(?:进度|进展|进度怎么样|进展怎么样|进度如何|进展如何|怎么样了|怎么样了|怎么样|在干什么|在干嘛|在做什么|在忙什么|在忙啥|到哪了|做到哪了|做到哪一步了|做到哪一步|还要多久|多久能好|卡在哪)$/;

export interface ProgressQuestionOptions {
  /** Attachments always mean new work, regardless of the text. */
  hasAttachments?: boolean;
}

/**
 * True only for short questions about progress ("进度怎么样了？", "done yet?").
 * Conservative: anything that looks like new work, has an attachment or mentions someone
 * with `@` is treated as new work, never as a progress question.
 */
export function isProgressQuestion(text: string, opts: ProgressQuestionOptions = {}): boolean {
  if (opts.hasAttachments) return false;
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  // `@` mention (half or full width) -> new work.
  if (clean.includes('@') || clean.includes('＠')) return false;
  const stripped = clean.replace(/\s+/g, '');
  if ([...stripped].length > MAX_PROGRESS_QUESTION_CHARS) return false;
  if (NEW_WORK.test(clean)) return false;
  if (!PROGRESS.test(clean)) return false;
  if (QUESTION_END.test(stripped)) return true;
  const bare = stripped.replace(/[?？!！。]+$/g, '');
  return COMPLETE_QUESTION.test(bare);
}

// ---------------------------------------------------------------------------
// 2. Shared formatting helpers
// ---------------------------------------------------------------------------

/** zh-CN labels for the run steps the service writes (mirrors parallel.step.* in the locale). */
export const STEP_LABELS: Readonly<Record<string, string>> = {
  'provider.request': '发给伙伴',
  'provider.reply': '收到回复',
  'provider.failed': '失败',
  'provider.interrupted': '已中断',
  'provider.notConfigured': '没连接',
  'provider.trustRequired': '文件夹未信任',
  'provider.badModel': '模型名称不对',
  'provider.timeout': '超时',
  'provider.ultracodeUnavailable': '不支持 ultracode',
  'provider.workspaceMissing': '工作文件夹不存在',
  'provider.workspaceInvalid': '工作文件夹无效',
  'provider.workspaceTimeout': '等待超时',
  'provider.userNote': '收到补充讯息',
  'revision.saved': '已保留修改前的 Office 文件版本',
  'revision.partial': '命令执行前，部分已登记的 Office 文件未能留存版本',
  'revision.blocked': '无法确认工作目录或留存原文件，已阻止本次操作',
};

export function stepLabel(step: string): string {
  return STEP_LABELS[step] ?? step;
}

/** Clip by code points (Chinese chars count as one). */
export function clipText(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return chars.slice(0, Math.max(0, maxChars)).join('');
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

/** A partner is "busy" when it is running, queued, or still has queued runs waiting. */
export function isBusy(a: ResponderActivity): boolean {
  return a.phase === 'running' || a.phase === 'queued' || a.queued > 0;
}

function elapsedMs(a: ResponderActivity, now: number): number | null {
  if (a.busySince !== null && Number.isFinite(a.busySince)) return Math.max(0, now - a.busySince);
  if (typeof a.thinkingSeconds === 'number' && Number.isFinite(a.thinkingSeconds)) return Math.max(0, a.thinkingSeconds * 1000);
  return null;
}

function stepsText(a: ResponderActivity): string {
  const steps = (a.steps ?? [])
    .filter((s) => typeof s === 'string' && s.trim() !== '')
    .slice(-MAX_PROMPT_STEPS)
    .map((s) => clipText(stepLabel(s), MAX_STEP_LABEL_CHARS));
  return steps.join(' → ');
}

function partnerName(a: ResponderActivity, names?: Record<string, string>): string {
  const given = names?.[a.partnerId];
  return given && given.trim() ? given : a.partnerId;
}

// ---------------------------------------------------------------------------
// 3. Prompt and deterministic fallback text
// ---------------------------------------------------------------------------

export const RESPONDER_SYSTEM_PROMPT =
  '你是一个团队的进度回话助手。只根据下面给你的步骤记录，用一到两句话（用用户说话的语言）告诉用户伙伴正在做什么、做到哪了、已经多久。不要编造记录里没有的内容，不要答应新任务，不要用 Markdown 标题。';

export interface ResponderPromptOptions {
  names?: Record<string, string>;
  now?: number;
}

export interface ResponderPrompt {
  system: string;
  user: string;
}

/** One prompt line per busy partner; null when nobody is busy. */
function activityLine(a: ResponderActivity, now: number, names?: Record<string, string>): string {
  const name = partnerName(a, names);
  if (a.phase !== 'running') return `- ${name}：排队中`;
  const ms = elapsedMs(a, now);
  let line = ms === null ? `- ${name}：正在处理` : `- ${name}：正在处理（已 ${formatElapsed(ms)}）`;
  const steps = stepsText(a);
  if (steps) line += `，最近步骤：${steps}`;
  if (a.queued > 0) line += `，排队中还有 ${a.queued} 条`;
  return line;
}

/**
 * Build the system + user messages for the responder model from the busy partners' steps.
 * Only busy partners are included (max 3), only the last 3 steps each (label clipped to 80
 * chars), the question is clipped to 300 chars, and the whole prompt stays within 1200 chars
 * by dropping the oldest partner lines first. Returns null when nobody is busy.
 */
export function buildResponderPrompt(
  activities: readonly ResponderActivity[],
  question: string,
  opts: ResponderPromptOptions = {},
): ResponderPrompt | null {
  const now = opts.now ?? Date.now();
  const busy = (activities ?? []).filter((a) => a && isBusy(a));
  if (busy.length === 0) return null;
  const questionText = clipText(String(question ?? '').trim(), MAX_PROMPT_QUESTION_CHARS);
  let shown = busy.slice(0, MAX_PROMPT_ACTIVITIES);

  const compose = (list: readonly ResponderActivity[]): string => {
    const lines = list.map((a) => activityLine(a, now, opts.names)).filter((l) => l !== '');
    return [`用户在问进度：「${questionText}」`, '正在工作：', ...lines].join('\n');
  };

  let user = compose(shown);
  const budget = MAX_PROMPT_CHARS - RESPONDER_SYSTEM_PROMPT.length - 1;
  while (shown.length > 1 && user.length > budget) {
    // Drop the oldest busy partner line (smallest busySince; null/unknown counts as oldest).
    let drop = 0;
    for (let i = 1; i < shown.length; i++) {
      const x = shown[i].busySince;
      const y = shown[drop].busySince;
      const a = x === null ? -Infinity : x;
      const b = y === null ? -Infinity : y;
      if (a < b) drop = i;
    }
    shown = shown.slice(0, drop).concat(shown.slice(drop + 1));
    user = compose(shown);
  }
  if (user.length > budget) user = clipText(user, budget);
  return { system: RESPONDER_SYSTEM_PROMPT, user };
}

/**
 * Deterministic text written when the whole model chain failed (or no model is configured).
 * Empty string when nobody is busy.
 */
export function fallbackStepsText(
  activities: readonly ResponderActivity[],
  opts: ResponderPromptOptions = {},
): string {
  const now = opts.now ?? Date.now();
  const busy = (activities ?? []).filter((a) => a && isBusy(a));
  const lines: string[] = [];
  for (const a of busy) {
    const name = partnerName(a, opts.names);
    const running = a.phase === 'running';
    if (!running) {
      lines.push(`${name} 排队中`);
      continue;
    }
    const ms = elapsedMs(a, now);
    const steps = stepsText(a);
    const doing = steps || '正在处理';
    const time = ms === null ? '' : `（已 ${formatElapsed(ms)}）`;
    const queue = a.queued > 0 ? `，排队中还有 ${a.queued} 条` : '';
    lines.push(`${name} 正在做：${doing}${time}${queue}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 4. Quota and Codex model choice
// ---------------------------------------------------------------------------

/**
 * Remaining subscription quota percent (0..100, not rounded) from the quota rows, or null
 * when unknown: prefer the 5-hour window over the 7-day one, ignore exhausted windows, and
 * treat rows older than 15 minutes as unknown.
 */
export function subscriptionRemaining(
  partnerId: string,
  rows: readonly QuotaRowLike[] | null | undefined,
  now: number,
): number | null {
  const mine = (rows ?? []).filter(
    (r) => r && r.partnerId === partnerId && r.limitId === partnerId && (r.resetsAt === null || r.resetsAt > now),
  );
  const byNewest = (a: QuotaRowLike, b: QuotaRowLike) => b.observedAt - a.observedAt;
  const fiveHour = mine.filter((r) => r.windowMinutes === 300).sort(byNewest);
  const weekly = mine.filter((r) => r.windowMinutes === 10080).sort(byNewest);
  const row = fiveHour[0] ?? weekly[0];
  if (!row) return null;
  if (now - row.observedAt > QUOTA_STALE_AFTER_MS) return null;
  const used = Math.max(0, Math.min(100, row.usedPercent));
  return 100 - used;
}

const CODEX_SMALLEST = /luna|mini|nano/i;

/**
 * Codex model id whose name contains luna / mini / nano (case-insensitive); null when there
 * is none. The catalog is sorted by priority (lowest number first), so if several match we
 * take the one with the largest priority number / the last matching entry.
 */
export function pickCodexSmallest(catalog: CodexCatalogLike): string | null {
  const models = catalog && Array.isArray(catalog.models) ? catalog.models : [];
  const matches = models.filter((m) => m && typeof m.id === 'string' && CODEX_SMALLEST.test(m.id));
  if (matches.length === 0) return null;
  const numbered = matches.filter((m) => typeof m.priority === 'number' && Number.isFinite(m.priority));
  if (numbered.length === matches.length) {
    let best = numbered[0];
    for (const m of numbered) if ((m.priority as number) >= (best.priority as number)) best = m;
    return best.id;
  }
  return matches[matches.length - 1].id;
}

// ---------------------------------------------------------------------------
// 5. Responder choice and fallback order
// ---------------------------------------------------------------------------

/** The candidate for one provider id, or null when it is not available. */
function candidateFor(id: ResponderModel, input: PickResponderInput): ResponderCandidate | null {
  const view = (input.views ?? []).find((v) => v.id === id);
  if (!view) return null;
  const now = input.now ?? Date.now();
  const timeouts = { ...RESPONDER_TIMEOUTS, ...(input.timeouts ?? {}) };
  if (id === 'deepseek') {
    if (view.hasKey !== true) return null;
    return { provider: 'deepseek', model: 'deepseek-flash', effort: 'low', timeoutMs: timeouts.api, remaining: null };
  }
  if (!view.path) return null;
  if (id === 'claude') {
    return {
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
      timeoutMs: timeouts.cli,
      remaining: subscriptionRemaining('claude', input.quota, now),
    };
  }
  if (id === 'codex') {
    const model = pickCodexSmallest(input.codexCatalog);
    if (!model) return null;
    return {
      provider: 'codex',
      model,
      effort: 'low',
      timeoutMs: timeouts.cli,
      remaining: subscriptionRemaining('codex', input.quota, now),
    };
  }
  // gemini: manual only (never part of auto), uses the configured default model.
  const model = input.geminiModel && input.geminiModel.trim() ? input.geminiModel.trim() : null;
  return {
    provider: 'gemini',
    model,
    effort: 'low',
    timeoutMs: timeouts.cli,
    remaining: subscriptionRemaining('gemini', input.quota, now),
  };
}

function autoChain(input: PickResponderInput): ResponderCandidate[] {
  const out: ResponderCandidate[] = [];
  const deepseek = candidateFor('deepseek', input);
  if (deepseek) out.push(deepseek);
  // Subscription CLIs: claude -> codex default, ordered by remaining quota when known:
  // known > 0 first (larger remaining first), unknown next, zero last (still in the chain;
  // the chain runner skips zero-remaining candidates without calling them).
  const cli = [candidateFor('claude', input), candidateFor('codex', input)].filter(
    (c): c is ResponderCandidate => c !== null,
  );
  const rank = (c: ResponderCandidate): number => (c.remaining === null ? 1 : c.remaining <= 0 ? 2 : 0);
  cli.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 0 && a.remaining !== null && b.remaining !== null && a.remaining !== b.remaining) {
      return b.remaining - a.remaining;
    }
    return 0; // stable: claude before codex
  });
  out.push(...cli);
  return out;
}

/**
 * Work out the ordered candidate chain for the configured responder:
 * - 'off'      -> no model at all
 * - 'auto'     -> deepseek -> claude -> codex (skip unavailable; gemini never in auto)
 * - a provider -> that provider first when available, then the auto chain; if the specified
 *                 provider is unavailable or fails, fall back to the auto chain
 * Gemini is only ever used when specified manually. An empty chain means the steps fallback.
 */
export function pickResponder(input: PickResponderInput): ResponderPlan {
  if (input.responder === 'off') return { mode: 'off', candidates: [] };
  const auto = autoChain(input);
  if (input.responder === 'auto') return { mode: 'chain', candidates: auto };
  const first = candidateFor(input.responder, input);
  if (!first) return { mode: 'chain', candidates: auto };
  return {
    mode: 'chain',
    candidates: [first, ...auto.filter((c) => c.provider !== input.responder)],
  };
}

/**
 * Which provider would actually answer right now (for the status badge): skips candidates
 * whose quota is known to be spent; 'steps' when none is left, 'off' when turned off.
 */
export function pickResponderCurrent(plan: ResponderPlan): ResponderCurrent {
  if (plan.mode === 'off') return 'off';
  const next = plan.candidates.find((c) => c.remaining === null || c.remaining > 0);
  return next ? next.provider : 'steps';
}
