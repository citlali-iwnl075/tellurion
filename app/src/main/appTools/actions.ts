import { createHash, randomUUID } from 'node:crypto';
import type { CreateCronJob, CronJob, CronJobs, PatchCronJob } from '../../../../protocol/index';
import type { AppAction, PendingProposal, Proposal } from '../../shared/appTools/tool';
import { fixedErrorCode } from '../errorCode';
import type { ToolResult } from '../runBroker';

export interface RunContext {
  runId: string;
  channelId: string;
  partnerId: string;
  teamChannel: boolean;
  officeRoot?: string | null;
  signal?: AbortSignal;
}

export interface CronClient {
  request(path: '/v1/cron/jobs'): Promise<CronJobs>;
  request(path: '/v1/cron/jobs', method: 'POST', body: CreateCronJob): Promise<CronJob>;
  request(path: `/v1/cron/jobs/${string}`, method: 'PATCH', body: PatchCronJob): Promise<CronJob>;
}

export type { ToolResult };

// At most one proposal waits for review. Never replace a draft under a user's cursor.
export function createDraftInbox(changed: () => void) {
  let pending: PendingProposal | null = null;
  return {
    current: () => pending,
    offer(proposal: PendingProposal) {
      if (pending) return false;
      pending = proposal;
      try { changed(); } catch { pending = null; return false; }
      return true;
    },
    dismiss(id: string) {
      if (pending?.id !== id) return false;
      pending = null;
      return true;
    },
  };
}

export interface AppHost {
  office?: (ctx: RunContext, action: Extract<AppAction,{name:'office_create'}>, authorized: () => Promise<boolean>, signal: AbortSignal) => Promise<ToolResult>;
  client: () => CronClient | null;
  offer: (proposal: PendingProposal) => boolean;
}

function summary(job: CronJob) {
  const { id, name, expr, recipientIds, enabled, onMissed, nextRunAt, updatedAt } = job;
  return { id, name, expr, recipientIds, enabled, onMissed, nextRunAt, updatedAt };
}

// Only the host has a service client. A run can retry an identical create after a
// lost reply without scheduling a second copy (cron stores receipts by requestId).
export function createActions(host: AppHost, context: RunContext, authorized: () => Promise<boolean>) {
  const { channelId, partnerId, teamChannel } = context;
  const scope = JSON.stringify([context.runId, channelId, partnerId]);
  return async (action: AppAction, caller?: AbortSignal): Promise<ToolResult> => {
    try {
      if (!await authorized()) return { ok: false, code: 'FORBIDDEN' };
      const client = host.client();
      if (!client) return { ok: false, code: 'OFFLINE' };
      if (action.name === 'office_create') {
        if (!host.office || !teamChannel || context.officeRoot === null) return { ok:false, code:'FORBIDDEN' };
        if (!context.officeRoot) return { ok:false, code:'WORKSPACE_REQUIRED' };
        const signal = AbortSignal.any([context.signal,caller].filter((s): s is AbortSignal => !!s));
        return await host.office(context,action,async () => await authorized() && host.client() === client,signal);
      }
      const proposal: Proposal | null = action.name === 'skill_draft' ? { kind: 'skill', draft: action.draft }
        : action.name === 'conversation_draft' ? { kind: 'conversation', title: action.title }
        : action.name === 'team_draft' ? { kind: 'team', team: action.team }
          : action.name === 'settings_suggest' ? { kind: 'settings', page: action.page, note: action.note } : null;
      if (proposal) {
        return host.offer({ ...proposal, id: randomUUID(), channelId, partnerId })
          ? { ok: true, data: { status: 'pending_user_confirmation' } }
          : { ok: false, code: 'BUSY' };
      }
      if (action.name === 'cron_create') {
        const { job } = action;
        if (teamChannel !== (job.recipientIds !== undefined)) return { ok: false, code: 'INVALID' };
        const requestId = 'app-cron-' + createHash('sha256').update(scope).update(JSON.stringify(job)).digest('hex');
        const saved = await client.request('/v1/cron/jobs', 'POST', { ...job, requestId, channelId, enabled: true });
        return { ok: true, data: summary(saved) };
      }
      const jobs = (await client.request('/v1/cron/jobs')).items.filter(j => j.channelId === channelId);
      if (!await authorized() || client !== host.client()) return { ok: false, code: 'FORBIDDEN' };
      if (action.name === 'cron_list') return { ok: true, data: jobs.map(summary) };
      if (action.name !== 'cron_disable') return { ok: false, code: 'INVALID' };
      const job = jobs.find(j => j.id === action.id);
      if (!job) return { ok: false, code: 'NOT_FOUND' };
      if (job.updatedAt !== action.updatedAt) return { ok: false, code: 'REVISION_CONFLICT' };
      if (!job.enabled) return { ok: true, data: summary(job) };
      // Moving a job to a different channel also advances updatedAt in cron.rs.
      const saved = await client.request(`/v1/cron/jobs/${job.id}`, 'PATCH', {
        requestId: randomUUID(), expectedUpdatedAt: job.updatedAt, enabled: false,
      });
      return { ok: true, data: summary(saved) };
    } catch (e) {
      const code = fixedErrorCode(e);
      return { ok: false, code: ['INVALID', 'NOT_FOUND', 'REVISION_CONFLICT', 'BUSY'].includes(code) ? code : 'UNAVAILABLE' };
    }
  };
}
