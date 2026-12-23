// S214: 示范一次变技能 B1 — 桌面任务轨迹录制器（只存主进程内存，不写盘、不进日志）。
import {
  DESKTOP_TRACE_MAX_PARTNER_CHARS,
  DESKTOP_TRACE_MAX_PROGRAM_CHARS,
  DESKTOP_TRACE_MAX_STEPS,
  DESKTOP_TRACE_MAX_USER_TEXT_CHARS,
  DESKTOP_TRACE_VERSION,
  buildDesktopTraceStep,
  clipTraceText,
} from '../../shared/control/desktopTrace';
import type { DesktopTrace, DesktopTraceStep, TraceCallOutcome } from '../../shared/control/desktopTrace';

export type DesktopTraceRecorderOptions = {
  /** The desktop task request text the user typed. */
  userText: string;
  /** The partner that ran the desktop task. */
  partnerId: string;
  /** Program name of the confirmed target window (never its title). */
  targetProgram: string;
  /** Wall-clock start (epoch ms). */
  startedAt: number;
  /** Injectable clock for tests. */
  now?: () => number;
};

export type DesktopTraceRecorder = {
  /** Record one desktop tool call (success or failure). Returns null once capped. */
  record: (tool: string, args: unknown, outcome: TraceCallOutcome) => DesktopTraceStep | null;
  /** Snapshot of the trace with the current duration. */
  snapshot: () => DesktopTrace;
  /** Final snapshot (same shape; kept separate so call sites read clearly). */
  finish: () => DesktopTrace;
  readonly stepCount: number;
  readonly hasSuccessfulStep: boolean;
};

export function createDesktopTraceRecorder(options: DesktopTraceRecorderOptions): DesktopTraceRecorder {
  const now = options.now ?? Date.now;
  const userText = clipTraceText(options.userText, DESKTOP_TRACE_MAX_USER_TEXT_CHARS);
  const partnerId = clipTraceText(options.partnerId, DESKTOP_TRACE_MAX_PARTNER_CHARS, true);
  const targetProgram = clipTraceText(options.targetProgram, DESKTOP_TRACE_MAX_PROGRAM_CHARS, true);
  const startedAt = Number.isFinite(options.startedAt) ? options.startedAt : now();
  const steps: DesktopTraceStep[] = [];
  let truncated = false;

  const elapsed = () => {
    const value = now() - startedAt;
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };

  const snapshot = (): DesktopTrace => ({
    version: DESKTOP_TRACE_VERSION,
    userText,
    partnerId,
    targetProgram,
    startedAt,
    durationMs: Math.max(0, Math.round(elapsed())),
    steps: steps.map((step) => ({ ...step })),
    truncated,
  });

  return {
    record(tool, args, outcome) {
      if (steps.length >= DESKTOP_TRACE_MAX_STEPS) {
        truncated = true;
        return null;
      }
      const step = buildDesktopTraceStep(steps.length + 1, elapsed(), tool, args, outcome);
      steps.push(step);
      return { ...step };
    },
    snapshot,
    finish: snapshot,
    get stepCount() {
      return steps.length;
    },
    get hasSuccessfulStep() {
      return steps.some((step) => step.ok === true);
    },
  };
}
