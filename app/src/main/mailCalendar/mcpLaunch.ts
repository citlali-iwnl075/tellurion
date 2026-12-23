import { validId } from '../../shared/appTools/tool';
import { parseMailAction } from '../../shared/mailCalendar/tool';
import { createRunBroker, type RunBrokerPaths, type ToolResult } from '../runBroker';
import type { MailReader, MailText } from './reader';
import type { MailCalendarStore } from './store';

export interface MailToolsOptions extends RunBrokerPaths {
  store: Pick<MailCalendarStore, 'getStatus'>;
  reader: Pick<MailReader, 'mail' | 'events'>;
}

export interface MailRun {
  cwd: string;
  runId: string;
  channelId: string;
  partnerId: string;
}

/** Offered only while the switch is on and something is connected; each call checks again. */
export function createMailToolsDelivery(options: MailToolsOptions) {
  const broker = createRunBroker(options, 'mailCalendarMcp.js');

  async function launch(run: MailRun) {
    if (!validId(run.runId) || !validId(run.channelId) || !validId(run.partnerId)) return null;
    const status = await options.store.getStatus();
    if (!status.ok || !status.data.enabled || !(status.data.hasMail || status.data.hasCalendar)) return null;
    return broker.launch(run.cwd, (over) => {
      // Texts listed in this run, so opening one does not download the inbox again.
      const seen = new Map<number, MailText>();
      over.addEventListener('abort', () => seen.clear(), { once: true });
      return async (name, args): Promise<ToolResult> => {
        const action = parseMailAction(name, args);
        if (!action) return { ok: false, code: 'INVALID' };
        if (action.name === 'list_events') return options.reader.events(action.from, action.days, over);
        if (action.name === 'read_mail') {
          const now = await options.store.getStatus();
          if (!now.ok || !now.data.enabled || !now.data.hasMail) {
            seen.clear();
            return { ok: false, code: now.ok ? (now.data.enabled ? 'NOT_CONFIGURED' : 'DISABLED') : now.code };
          }
          const one = seen.get(action.id);
          return one ? { ok: true, data: one } : { ok: false, code: 'NOT_FOUND' };
        }
        const got = await options.reader.mail(action.limit);
        if (!got.ok) return got;
        seen.clear();
        if (!over.aborted) for (const m of got.data) seen.set(m.id, m);
        return {
          ok: true,
          data: {
            messages: got.data.map(({ id, from, subject, date, text, attachments }) => ({
              id, from, subject, date, preview: text.replace(/\s+/g, ' ').trim().slice(0, 200), attachments,
            })),
          },
        };
      };
    });
  }
  return { launch, dispose: broker.dispose };
}

export type MailToolsDelivery = ReturnType<typeof createMailToolsDelivery>;
