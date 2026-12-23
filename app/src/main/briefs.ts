import type { BriefChange, BriefFinish } from '../../../protocol/brief';
import type { LocalClient } from '../../../protocol/local.mjs';
import { answerSummary, type AnswerSummaryInput } from './responder';

export function validBrief(input: unknown): input is BriefChange {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const b = input as BriefChange;
  if (Object.keys(b).some(k=>!['channelId','time','enabled','template','revision','remove','legacy'].includes(k)) ||
      typeof b.channelId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(b.channelId) ||
      typeof b.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time) ||
      typeof b.enabled !== 'boolean' || typeof b.remove !== 'boolean' ||
      typeof b.template !== 'string' || Array.from(b.template).length>1000 ||
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(b.template) ||
      (b.revision !== null && (typeof b.revision !== 'string' || !/^[0-9a-f-]{36}$/.test(b.revision))) ||
      (b.remove && !b.revision)) return false;
  if (!('legacy' in b)) return true;
  const h = b.legacy;
  return !b.revision && !b.remove && !b.template && !!h && typeof h === 'object' && Object.keys(h).length === 3 &&
    (h.lastDate===null || (typeof h.lastDate==='string' && /^\d{4}-\d{2}-\d{2}$/.test(h.lastDate))) &&
    (h.lastAt===null || Number.isSafeInteger(h.lastAt)) &&
    (h.lastOutcome===null || h.lastOutcome==='ok' || h.lastOutcome==='empty' || h.lastOutcome==='failed');
}

type Options = {
  client: Pick<LocalClient,'request'>;
  enabled(): boolean;
  selection(): Promise<Pick<AnswerSummaryInput,'views'|'quota'|'codexCatalog'|'geminiModel'>>;
  call: AnswerSummaryInput['call'];
};

// This worker has no clock or scheduling policy of its own. It drains only
// service-issued claims, serially, without passing any prompts to a renderer.
export function startBriefWorker(options: Options) {
  const stop = new AbortController();
  const live = () => !stop.signal.aborted && options.enabled();
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    let delay = 15_000;
    try {
      if (!live()) return;
      const work = await options.client.request('/v1/internal/briefs/claim','POST',{});
      if (!work || !live()) return;
      let result: BriefFinish['result'] = null;
      try {
        const selection = await options.selection();
        if (!live()) return;
        const reply = await answerSummary({
          ...selection, channelId: work.channelId, responder: work.responder, prompt: work.prompt,
          brief: { custom: work.custom },
          call: async req => {
            if (!live()) throw Error('OFFLINE');
            return options.call({...req,signal:AbortSignal.any([stop.signal,req.signal])});
          },
        });
        if (reply.provider !== 'steps' && reply.text.trim()) result = { provider: reply.provider, body: reply.text };
      } catch { /* A failed selection or provider produces only a fixed failure state. */ }
      if (!live()) return;
      await options.client.request('/v1/internal/briefs/finish','POST',{claimId:work.claimId,result});
      delay = 250;
    } catch { /* No replay of a possibly billed request. Rust expires an abandoned claim. */ }
    finally {
      if (!stop.signal.aborted) timer = setTimeout(poll,delay);
    }
  }
  timer = setTimeout(poll,0);
  return () => { stop.abort(); clearTimeout(timer); };
}
