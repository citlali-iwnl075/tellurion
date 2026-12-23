// S214: 示范一次变技能 B1 — 桌面任务轨迹的类型与纯函数（主进程、renderer、测试共用）。
// 轨迹只放主进程内存：不写盘、不进日志；这里只定义结构、摘要与截断规则。
// No Node / Electron imports so both the main process, the renderer and tests can use it.

export const DESKTOP_TRACE_VERSION = 1;
export const DESKTOP_TRACE_MAX_STEPS = 100;
export const DESKTOP_TRACE_MAX_USER_TEXT_CHARS = 600;
export const DESKTOP_TRACE_MAX_PROGRAM_CHARS = 80;
export const DESKTOP_TRACE_MAX_PARTNER_CHARS = 64;
export const DESKTOP_TRACE_MAX_TOOL_CHARS = 40;
export const DESKTOP_TRACE_MAX_CODE_CHARS = 40;
export const DESKTOP_TRACE_MAX_SUMMARY_CHARS = 120;
export const DESKTOP_TRACE_MAX_DETAIL_CHARS = 1200;
export const DESKTOP_TRACE_MAX_INPUT_CHARS = 600;
export const DESKTOP_TRACE_MAX_CONTROL_NAMES = 12;
export const DESKTOP_TRACE_MAX_WINDOW_NAMES = 6;

/** A single desktop tool call the partner made during one desktop task. */
export type DesktopTraceStep = {
  /** 1-based order in the trace. */
  index: number;
  /** Time since the desktop task started (ms). */
  atMs: number;
  /** Desktop tool name, e.g. 'desktop_look'. */
  tool: string;
  /** Whether the tool call executed successfully. */
  ok: boolean;
  /** Failure code when ok is false (e.g. 'DENIED', 'CANCELLED', 'TIMEOUT'). */
  code?: string;
  /** One-line readable summary of what the partner asked to do. */
  summary: string;
  /** Optional readable detail (e.g. the visible control names). */
  detail?: string;
  /** Optional typed/targeted text the user can mask before drafting a skill. */
  input?: string;
};

/** The in-memory trace of the last desktop task in a channel. */
export type DesktopTrace = {
  version: typeof DESKTOP_TRACE_VERSION;
  /** The desktop task request text the user typed. */
  userText: string;
  /** The partner that ran the desktop task; used to draft the skill. */
  partnerId: string;
  /** Program name of the confirmed target window (never its title). */
  targetProgram: string;
  /** Wall-clock start time (epoch ms) — for the preview only. */
  startedAt: number;
  /** How long the desktop task ran (ms). */
  durationMs: number;
  steps: DesktopTraceStep[];
  /** True when the step list hit DESKTOP_TRACE_MAX_STEPS. */
  truncated: boolean;
};

/** One step after the user reviewed it in the preview dialog. */
export type DesktopTraceStepReview = {
  tool: string;
  ok: boolean;
  code?: string;
  summary: string;
  detail?: string;
  input?: string;
};

/** What the renderer sends to control:draftSkill after the user reviewed the trace. */
export type DesktopTraceReviewInput = {
  steps: DesktopTraceStepReview[];
};

/** The skill draft produced from a reviewed trace. */
export type DemoSkillDraft = {
  name: string;
  description: string;
  content: string;
  /** Provider that generated the draft (for the preview note). */
  provider: string;
  /** Whether the draft already passes validateLocalSkillInput (the user can still edit it). */
  valid: boolean;
};

/** True when at least one step executed successfully (the entry button requires this). */
export function hasSuccessfulTraceStep(trace: Pick<DesktopTrace, 'steps'> | null | undefined): boolean {
  return !!trace && trace.steps.some((step) => step.ok === true);
}

/** Clip by code points and remove C0/C1 control characters (keep \n and \t out of single-line fields). */
export function clipTraceText(value: unknown, maxChars: number, singleLine = false): string {
  let text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  text = text.replace(/\r\n?/g, '\n');
  if (singleLine) text = text.replace(/[\n\t]+/g, ' ');
  // Strip remaining control characters (keep \n when multi-line).
  text = text.replace(/\p{Cc}/gu, (ch) => (!singleLine && ch === '\n' ? '\n' : ''));
  const chars = [...text];
  if (chars.length > maxChars) return chars.slice(0, maxChars).join('');
  return text;
}

function readControls(controls: unknown): Array<{ role: string; name: string }> {
  if (typeof controls !== 'string' || controls.length === 0) return [];
  try {
    const parsed = JSON.parse(controls);
    if (!Array.isArray(parsed)) return [];
    const out: Array<{ role: string; name: string }> = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const role = typeof item.role === 'string' ? item.role.trim() : '';
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name && !role) continue;
      out.push({ role: clipTraceText(role, 24, true), name: clipTraceText(name, 60, true) });
    }
    return out;
  } catch {
    return [];
  }
}

function describeControls(controls: unknown): string | undefined {
  const list = readControls(controls);
  if (list.length === 0) return undefined;
  const shown = list
    .slice(0, DESKTOP_TRACE_MAX_CONTROL_NAMES)
    .map((c) => (c.role ? `${c.role}「${c.name}」` : `「${c.name}」`))
    .join('、');
  const more = list.length > DESKTOP_TRACE_MAX_CONTROL_NAMES ? ` 等 ${list.length} 个` : '';
  return clipTraceText(`控件 ${list.length} 个：${shown}${more}`, DESKTOP_TRACE_MAX_DETAIL_CHARS, true);
}

function describeWindows(windows: unknown): string | undefined {
  if (!Array.isArray(windows) || windows.length === 0) return undefined;
  const names: string[] = [];
  for (const item of windows) {
    if (!item || typeof item !== 'object') continue;
    const title = (item as { title?: unknown }).title;
    if (typeof title === 'string' && title.trim()) names.push(clipTraceText(title.trim(), 60, true));
    if (names.length >= DESKTOP_TRACE_MAX_WINDOW_NAMES) break;
  }
  if (names.length === 0) return `可用窗口 ${windows.length} 个`;
  const more = windows.length > names.length ? ` 等 ${windows.length} 个` : '';
  return clipTraceText(`可用窗口：${names.join('、')}${more}`, DESKTOP_TRACE_MAX_DETAIL_CHARS, true);
}

export type TraceCallOutcome = {
  ok: boolean;
  code?: string;
  /** The tool result object (ControlToolResult) when ok is true (or a failure result). */
  result?: unknown;
};

export type TraceCallSummary = {
  summary: string;
  detail?: string;
  input?: string;
};

/**
 * Turn one already-authorised desktop tool call + its outcome into a readable trace step body.
 * Only fields the tool already returned are used (no values are read, password fields were
 * already skipped by desktop_look); typed text is kept as `input` so the user can mask it.
 */
export function summarizeDesktopTraceCall(
  tool: string,
  args: unknown,
  outcome: TraceCallOutcome,
): TraceCallSummary {
  const name = clipTraceText(tool, DESKTOP_TRACE_MAX_TOOL_CHARS, true);
  const a = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const result = outcome.result && typeof outcome.result === 'object' ? (outcome.result as Record<string, unknown>) : {};

  if (name === 'desktop_windows') {
    const detail = outcome.ok ? describeWindows(result.windows) : undefined;
    return { summary: '查看可用窗口', ...(detail ? { detail } : {}) };
  }
  if (name === 'desktop_look') {
    const detail = outcome.ok ? describeControls(result.controls) : undefined;
    const summary = outcome.ok ? '查看窗口控件' : '查看窗口控件未成功';
    return { summary, ...(detail ? { detail } : {}) };
  }
  if (name === 'desktop_focus') {
    return { summary: outcome.ok ? '把目标窗口切到前台' : '切换窗口未成功' };
  }
  if (name === 'desktop_click') {
    const x = Number.isFinite(Number(a.x)) ? Number(a.x) : null;
    const y = Number.isFinite(Number(a.y)) ? Number(a.y) : null;
    const button = typeof a.button === 'string' ? a.button : '';
    const detail = x !== null && y !== null ? `位置 (${x}, ${y})${button ? `，${button}` : ''}` : undefined;
    return { summary: outcome.ok ? '点击窗口里的控件或位置' : '点击未成功', ...(detail ? { detail } : {}) };
  }
  if (name === 'desktop_type') {
    const text = typeof a.text === 'string' ? clipTraceText(a.text, DESKTOP_TRACE_MAX_INPUT_CHARS) : '';
    const count = text ? [...text].length :
      (typeof a.textLength === 'number' && Number.isInteger(a.textLength) && a.textLength>0 && a.textLength<=2048 ? a.textLength : 0);
    const detail = count ? `输入 ${count} 个字符` : undefined;
    return {
      summary: outcome.ok ? '在窗口里输入文字' : '输入文字未成功',
      ...(detail ? { detail } : {}),
      ...(text ? { input: text } : {}),
    };
  }
  if (name === 'desktop_keys') {
    const keys = typeof a.keys === 'string' ? clipTraceText(a.keys, DESKTOP_TRACE_MAX_INPUT_CHARS, true) : '';
    return {
      summary: outcome.ok ? '按快捷键' : '快捷键未成功',
      ...(keys ? { input: keys } : {}),
    };
  }
  if (name === 'desktop_scroll') {
    const ticks = Number.isFinite(Number(a.ticks)) ? Number(a.ticks) : null;
    const detail = ticks !== null ? `滚动 ${ticks} 格` : undefined;
    return { summary: outcome.ok ? '滚动窗口' : '滚动未成功', ...(detail ? { detail } : {}) };
  }
  if (name === 'desktop_open') {
    const target = typeof a.target === 'string' ? clipTraceText(a.target, DESKTOP_TRACE_MAX_INPUT_CHARS, true) : '';
    return {
      summary: outcome.ok ? '打开程序或网址' : '打开未成功',
      ...(target ? { input: target } : {}),
    };
  }
  return { summary: `调用 ${name || '未知工具'}` };
}

/** Finalize a trace step body with index/time/ok/code. */
export function buildDesktopTraceStep(
  index: number,
  atMs: number,
  tool: string,
  args: unknown,
  outcome: TraceCallOutcome,
): DesktopTraceStep {
  const body = summarizeDesktopTraceCall(tool, args, outcome);
  const code =
    !outcome.ok && typeof outcome.code === 'string' && outcome.code.trim()
      ? clipTraceText(outcome.code.trim(), DESKTOP_TRACE_MAX_CODE_CHARS, true)
      : undefined;
  return {
    index,
    atMs: Math.max(0, Math.round(Number.isFinite(atMs) ? atMs : 0)),
    tool: clipTraceText(tool, DESKTOP_TRACE_MAX_TOOL_CHARS, true),
    ok: outcome.ok === true,
    ...(code ? { code } : {}),
    summary: clipTraceText(body.summary, DESKTOP_TRACE_MAX_SUMMARY_CHARS, true),
    ...(body.detail ? { detail: clipTraceText(body.detail, DESKTOP_TRACE_MAX_DETAIL_CHARS, true) } : {}),
    ...(body.input ? { input: clipTraceText(body.input, DESKTOP_TRACE_MAX_INPUT_CHARS) } : {}),
  };
}

/**
 * Build the reviewed draft input from a trace: steps in `excluded` are dropped, the `input`
 * of steps in `masked` is removed, and everything is clipped again to safe lengths.
 */
export function buildTraceReview(
  trace: Pick<DesktopTrace, 'steps'>,
  option: { excluded?: readonly number[]; masked?: readonly number[] } = {},
): DesktopTraceReviewInput {
  const excluded = new Set(option.excluded ?? []);
  const masked = new Set(option.masked ?? []);
  const steps: DesktopTraceStepReview[] = [];
  for (const step of trace.steps) {
    if (excluded.has(step.index)) continue;
    if (steps.length >= DESKTOP_TRACE_MAX_STEPS) break;
    const summary = clipTraceText(step.summary, DESKTOP_TRACE_MAX_SUMMARY_CHARS, true);
    steps.push({
      tool: clipTraceText(step.tool, DESKTOP_TRACE_MAX_TOOL_CHARS, true),
      ok: step.ok === true,
      ...(step.code ? { code: clipTraceText(step.code, DESKTOP_TRACE_MAX_CODE_CHARS, true) } : {}),
      summary,
      ...(step.detail ? { detail: clipTraceText(step.detail, DESKTOP_TRACE_MAX_DETAIL_CHARS, true) } : {}),
      ...(step.input && !masked.has(step.index)
        ? { input: clipTraceText(step.input, DESKTOP_TRACE_MAX_INPUT_CHARS) }
        : {}),
    });
  }
  return { steps };
}

/**
 * Validate & sanitize the review input the renderer sends to control:draftSkill.
 * Returns null when the shape is not acceptable (not an array of step objects / too many steps).
 */
export function normalizeTraceReviewInput(value: unknown): DesktopTraceReviewInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const steps = (value as { steps?: unknown }).steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > DESKTOP_TRACE_MAX_STEPS) return null;
  const out: DesktopTraceStepReview[] = [];
  for (const item of steps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const s = item as Record<string, unknown>;
    if (typeof s.tool !== 'string' || !s.tool.trim()) return null;
    if (typeof s.summary !== 'string' || !s.summary.trim()) return null;
    if (typeof s.ok !== 'boolean') return null;
    out.push({
      tool: clipTraceText(s.tool, DESKTOP_TRACE_MAX_TOOL_CHARS, true),
      ok: s.ok,
      ...(typeof s.code === 'string' && s.code.trim()
        ? { code: clipTraceText(s.code, DESKTOP_TRACE_MAX_CODE_CHARS, true) }
        : {}),
      summary: clipTraceText(s.summary.trim(), DESKTOP_TRACE_MAX_SUMMARY_CHARS, true),
      ...(typeof s.detail === 'string' && s.detail.trim()
        ? { detail: clipTraceText(s.detail, DESKTOP_TRACE_MAX_DETAIL_CHARS, true) }
        : {}),
      ...(typeof s.input === 'string' && s.input !== ''
        ? { input: clipTraceText(s.input, DESKTOP_TRACE_MAX_INPUT_CHARS) }
        : {}),
    });
  }
  return { steps: out };
}

/** Hard cap for the manual (no-model) skill draft text, in UTF-16 code units (worst case 3 UTF-8 bytes each). */
export const MANUAL_SKILL_MAX_CHARS = 20000;

/**
 * S214 B3: plain Markdown fallback draft built only from the steps the user reviewed and kept.
 * Used when the user skips the model or when drafting fails — no model sees anything in that case.
 */
export function manualSkillContentFromTrace(
  meta: { userText: string; targetProgram: string },
  review: DesktopTraceReviewInput,
): string {
  const lines: string[] = [];
  lines.push('# 电脑操作技能草稿');
  lines.push('');
  if (meta.targetProgram) lines.push(`- 目标程序：${clipTraceText(meta.targetProgram, DESKTOP_TRACE_MAX_PROGRAM_CHARS, true)}`);
  if (meta.userText) lines.push(`- 用户请求：${clipTraceText(meta.userText, DESKTOP_TRACE_MAX_USER_TEXT_CHARS, true)}`);
  lines.push('');
  lines.push('## 步骤');
  lines.push('');
  review.steps.forEach((step, i) => {
    const tool = clipTraceText(step.tool, DESKTOP_TRACE_MAX_TOOL_CHARS, true);
    const summary = clipTraceText(step.summary, DESKTOP_TRACE_MAX_SUMMARY_CHARS, true);
    lines.push(`${i + 1}. ${summary}（桌面工具 \`${tool}\`${step.ok ? '' : '，未成功'}）`);
    if (step.detail) lines.push(`   - 细节：${clipTraceText(step.detail, DESKTOP_TRACE_MAX_DETAIL_CHARS, true)}`);
    if (step.input) lines.push(`   - 输入文字：${clipTraceText(step.input, DESKTOP_TRACE_MAX_INPUT_CHARS)}`);
  });
  lines.push('');
  lines.push('## 备注');
  lines.push('');
  lines.push('- 这是根据一次电脑操作记录生成的手填草稿，请补上何时停下问用户、失败怎么办，并确认步骤与措辞后再保存。');
  lines.push('');
  const text = lines.join('\n');
  return text.length <= MANUAL_SKILL_MAX_CHARS ? text : `${text.slice(0, MANUAL_SKILL_MAX_CHARS - 12)}\n（已截断）\n`;
}
