/**
 * S415: 从主进程现有的账号 / 本地服务 / 伙伴资料里，取一次 Codex run 的命名与分键上下文。
 *
 * - accountId：当前选中的 Codex 账号 id；「系统默认」(activeId === null) 用固定的 'system'。
 *   映射按账号分开，换账号就是换一把键（旧会话找不到就开新的）。
 * - 团队频道：baseName = 团队频道名（GET /v1/channels 里按 job.channelId 找）；任务名 / 任务编号
 *   取 GET /v1/channels/{channel}/goal 里 assignRunId 或 reviewRunId 等于本次 runId 的任务。
 * - 私聊：baseName = 伙伴的显示名（GET /v1/partners，拿不到就退回本地伙伴表）。
 * 任何一步拿不到都不抛出：baseName 为空时标题为空，上层 planFor 回 null（走 ①）。
 */
import { accountDir } from '../accounts/paths';
import type {
  CodexHistoryContext,
  CodexHistoryContextResult,
  CodexHistoryJobLike,
} from './plan';

export interface CodexHistoryContextDeps {
  accounts: {
    read(): Promise<
      | { ok: true; data: { root?: string; providers: Record<string, { activeId?: string | null }> } }
      | { ok: false; code?: string }
    >;
  };
  /** 本地服务的 GET；离线/空时传 null。 */
  request?: ((path: string, method: string) => Promise<unknown>) | null;
  /** 本地伙伴表里的显示名（私聊兜底）。 */
  partnerName?: (partnerId: string) => string | null;
}

type Loose = Record<string, unknown>;

function asRecord(value: unknown): Loose | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Loose) : null;
}

function itemsOf(value: unknown): Loose[] {
  const rec = asRecord(value);
  if (!rec || !Array.isArray(rec.items)) return [];
  return rec.items.filter((x): x is Loose => !!asRecord(x));
}

export function createCodexHistoryContext(
  deps: CodexHistoryContextDeps
): (job: CodexHistoryJobLike) => Promise<CodexHistoryContextResult> {
  return async (job) => {
    const partnerId = typeof job?.partnerId === 'string' ? job.partnerId : '';
    if (!partnerId) return { ok: false };

    let accountId = 'system';
    try {
      const snapshot = await deps.accounts.read();
      if (!snapshot.ok) return { ok: false };
      const active = snapshot.data.providers.codex?.activeId;
      if (active !== null && (!active || typeof active !== 'string')) return { ok: false };
      // Account selection can change after dispatch bound this child process.
      // Never file a session under a different account or fall back to system on error.
      if (job.codexHome !== undefined) {
        const selected = active ? accountDir(snapshot.data.root ?? '', 'codex', active) : null;
        if (job.codexHome !== selected) return { ok: false };
      }
      if (active) accountId = active;
    } catch {
      return { ok: false };
    }
    const request = deps.request;
    const teamChannel = job.teamChannel === true;
    const channelId = typeof job.channelId === 'string' ? job.channelId : '';
    const runId = typeof job.runId === 'string' ? job.runId : '';
    let baseName: string | null = null;
    let taskTitle: string | null = null;
    let taskId: string | null = null;

    if (teamChannel) {
      if (request && channelId) {
        try {
          const channel = itemsOf(await request('/v1/channels', 'GET')).find(
            (c) => c.id === channelId
          );
          if (channel && typeof channel.name === 'string') baseName = channel.name;
        } catch {
          // 拿不到团队名就让标题为空 → 上层降级 ①。
        }
        try {
          const goal = asRecord(
            await request(`/v1/channels/${encodeURIComponent(channelId)}/goal`, 'GET')
          );
          const tasks = goal && Array.isArray(goal.tasks) ? goal.tasks : [];
          const task = runId
            ? tasks.find((t): t is Loose => {
                const rec = asRecord(t);
                if (!rec || typeof rec.title !== 'string') return false;
                return rec.assignRunId === runId || rec.reviewRunId === runId;
              })
            : undefined;
          if (task && typeof task.title === 'string') {
            taskTitle = task.title;
            taskId = typeof task.id === 'string' && task.id ? task.id : null;
          }
        } catch {
          // 拿不到任务就当作没有任务名（③ 只用团队名）。
        }
      }
    } else {
      if (request) {
        try {
          const partner = itemsOf(await request('/v1/partners', 'GET')).find(
            (p) => p.id === partnerId
          );
          if (partner && typeof partner.name === 'string') baseName = partner.name;
        } catch {
          // 退回本地伙伴表。
        }
      }
      if (!baseName) {
        try {
          const name = deps.partnerName?.(partnerId);
          if (typeof name === 'string' && name) baseName = name;
        } catch {
          // 拿不到名字 → 降级 ①。
        }
      }
    }

    const context: CodexHistoryContext = { accountId, baseName, taskTitle, taskId };
    return { ok: true, context };
  };
}
