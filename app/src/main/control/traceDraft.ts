// S214 B3: turn the reviewed desktop trace steps into a SKILL.md draft.
// Which models to try is decided by the caller (service.ts): first the partner that ran the
// desktop task, then the team responder model (API providers only). This file only runs the
// attempts in order, applies a timeout to each, and parses the model's JSON reply.
import {
  buildDemoSkillUserMessage,
  DEMO_SKILL_SYSTEM_PROMPT,
  parseDemoSkillDraft,
} from '../skills/demoSkillPrompt';
import type { DemoSkillDraft, DesktopTrace, DesktopTraceReviewInput } from '../../shared/control/desktopTrace';

export const DEMO_SKILL_DRAFT_TIMEOUT_MS = 40_000;

export type DemoSkillDraftCaller = {
  provider: string;
  call(system: string, user: string, signal: AbortSignal): Promise<{ text: string; provider?: string }>;
};

export type DemoSkillDraftOutcome =
  | { ok: true; draft: DemoSkillDraft }
  | { ok: false; code: 'NO_PROVIDER' | 'UNPARSED' | 'FAILED' };

export interface DraftSkillOptions {
  timeoutMs?: number;
  /** Aborted when the window goes away or the service shuts down. */
  signal?: AbortSignal;
}

export async function draftSkillFromTrace(
  trace: Pick<DesktopTrace, 'userText' | 'targetProgram'>,
  review: DesktopTraceReviewInput,
  targets: readonly DemoSkillDraftCaller[],
  options: DraftSkillOptions = {},
): Promise<DemoSkillDraftOutcome> {
  if (targets.length === 0) return { ok: false, code: 'NO_PROVIDER' };
  const system = DEMO_SKILL_SYSTEM_PROMPT;
  const user = buildDemoSkillUserMessage({
    userText: trace.userText,
    targetProgram: trace.targetProgram,
    steps: review.steps,
  });
  const timeoutMs = options.timeoutMs ?? DEMO_SKILL_DRAFT_TIMEOUT_MS;
  let sawBadOutput = false;
  for (const target of targets) {
    if (options.signal?.aborted) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const forward = () => controller.abort();
    options.signal?.addEventListener('abort', forward, { once: true });
    try {
      const reply = await target.call(system, user, controller.signal);
      const draft = parseDemoSkillDraft(typeof reply?.text === 'string' ? reply.text : '', reply?.provider || target.provider);
      if (draft) return { ok: true, draft };
      sawBadOutput = true;
    } catch {
      /* this model did not answer: try the next one */
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', forward);
    }
  }
  return { ok: false, code: sawBadOutput ? 'UNPARSED' : 'FAILED' };
}
