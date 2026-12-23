/**
 * S415: 每次 Codex 伙伴 run 的会话续接计划（CodexHistoryPlan）。
 *
 * dispatch.mjs 在 run 前调用 providers.codexHistory(job) 拿到计划，塞进 cfg.codexHistory；
 * protocol 层照计划：新建/续接会话、命名、注入历史、写回映射。
 *
 * 这里只做：
 *   1. 读该伙伴的设置（off → 不给计划，走 ① 临时方式）；
 *   2. 取本次的命名与分键上下文（账号、团队名/伙伴显示名、任务名与任务编号）；
 *   3. 算标题（团队名 / 团队名 · 任务名）和映射键（账号 + 频道 + 伙伴 [+ 任务]）；
 *   4. 提供同键并发守卫 acquire()（同一键同时已有另一轮在跑 → 回 null → 上层走 ①）；
 *   5. 转发映射的读/写（读失败回 { ok: false } → 上层走 ①）。
 * 任何一步失败都回 null 或 { ok: false }，绝不让这一轮回答失败。
 */
import { codexHistoryName } from './naming';
import { codexThreadKey, type CodexHistoryReadResult, type CodexHistoryRecord } from './threads';
import type { CodexHistoryMode } from './settings';

export interface CodexHistoryPlan {
  mode: 'team' | 'task';
  name: string;
  /** 拿同键并发守卫；已被占用回 null。返回值只生效一次，可重复调用。 */
  acquire(): (() => void) | null;
  read(): Promise<CodexHistoryReadResult>;
  write(record: CodexHistoryRecord): Promise<unknown>;
}

export interface CodexHistoryContext {
  /** 当前 Codex 账号（系统默认给一个固定名）。映射按它分开。 */
  accountId: string;
  /** 团队频道：团队名；私聊：伙伴的显示名。 */
  baseName?: string | null;
  /** 本次 run 对应的任务名（assignRunId / reviewRunId 匹配上的任务）。 */
  taskTitle?: string | null;
  /** 对应任务的编号；没有匹配任务为空。 */
  taskId?: string | null;
}

export type CodexHistoryContextResult =
  | { ok: true; context: CodexHistoryContext }
  | { ok: false };

export interface CodexHistoryJobLike {
  codexHome?: string | null;
  partnerId?: unknown;
  channelId?: unknown;
  runId?: unknown;
  teamChannel?: unknown;
  kind?: unknown;
}

export interface CodexHistoryServiceOptions {
  settings: { get(partnerId: string): Promise<CodexHistoryMode> };
  threads: {
    read(accountId: string, key: string): Promise<CodexHistoryReadResult>;
    write(accountId: string, key: string, record: CodexHistoryRecord): Promise<unknown>;
  };
  context(
    job: CodexHistoryJobLike
  ): Promise<CodexHistoryContextResult | CodexHistoryContext | null | undefined>;
}

export interface CodexHistoryService {
  planFor(job: CodexHistoryJobLike | null | undefined): Promise<CodexHistoryPlan | null>;
}

function unwrapContext(
  value: CodexHistoryContextResult | CodexHistoryContext | null | undefined
): CodexHistoryContext | null {
  if (!value || typeof value !== 'object') return null;
  if ('ok' in value && (value as CodexHistoryContextResult).ok === false) return null;
  const ctx =
    'ok' in value && (value as { ok?: unknown }).ok === true && 'context' in value
      ? (value as { context?: unknown }).context
      : value;
  if (!ctx || typeof ctx !== 'object') return null;
  const c = ctx as Partial<CodexHistoryContext>;
  if (typeof c.accountId !== 'string' || !c.accountId) return null;
  return {
    accountId: c.accountId,
    baseName: typeof c.baseName === 'string' ? c.baseName : null,
    taskTitle: typeof c.taskTitle === 'string' ? c.taskTitle : null,
    taskId: typeof c.taskId === 'string' && c.taskId ? c.taskId : null,
  };
}

export function createCodexHistoryService(options: CodexHistoryServiceOptions): CodexHistoryService {
  const inFlight = new Set<string>();

  const planFor = async (job: CodexHistoryJobLike | null | undefined): Promise<CodexHistoryPlan | null> => {
    if (!job || typeof job !== 'object') return null;
    const partnerId = typeof job.partnerId === 'string' ? job.partnerId : '';
    if (!partnerId) return null;

    let mode: CodexHistoryMode;
    try {
      mode = await options.settings.get(partnerId);
    } catch {
      return null;
    }
    if (mode !== 'team' && mode !== 'task') return null;

    let ctx: CodexHistoryContext | null;
    try {
      ctx = unwrapContext(await options.context(job));
    } catch {
      return null;
    }
    if (!ctx) return null;

    const taskTitle = mode === 'task' ? ctx.taskTitle : null;
    const taskId = mode === 'task' ? (ctx.taskId ?? '') : '';
    const name = codexHistoryName({ mode, baseName: ctx.baseName, taskTitle });
    if (!name) return null;

    const channelId = typeof job.channelId === 'string' ? job.channelId : '';
    const key = codexThreadKey({ channelId, partnerId, taskId });
    const guardKey = `${ctx.accountId}\u001f${key}`;
    const accountId = ctx.accountId;

    return {
      mode,
      name,
      acquire() {
        if (inFlight.has(guardKey)) return null;
        inFlight.add(guardKey);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          inFlight.delete(guardKey);
        };
      },
      async read() {
        try {
          const result = await options.threads.read(accountId, key);
          if (!result || typeof result !== 'object' || result.ok !== true) return { ok: false };
          return result;
        } catch {
          return { ok: false };
        }
      },
      async write(record) {
        try {
          return await options.threads.write(accountId, key, record);
        } catch {
          return false;
        }
      },
    };
  };

  return { planFor };
}
