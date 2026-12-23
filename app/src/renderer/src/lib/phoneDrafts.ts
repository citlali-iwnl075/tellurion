// S485: lets a paired phone see and change this window's draft box, through main (main/phone/drafts.ts).
import { PHONE_DRAFTS, PHONE_DRAFT_TEXT, type DraftAsk, type DraftBoxBridge, type DraftsPublished, type PhoneDraft } from '../../../shared/phone/drafts';
import { boxState, changeHeld, heldChannels, isEditing, moveHeld, onDraftBox, removeHeld, sendHeldNow, takeDraft, type MergeWords } from './draftBox';
import { serviceBridge } from './service';

function shown(): DraftsPublished {
  const all: DraftsPublished = {};
  for (const channelId of heldChannels()) {
    const box = boxState(channelId);
    all[channelId] = box.items.slice(0, PHONE_DRAFTS).map((i): PhoneDraft => {
      const group = box.parked?.find((o) => o.ids.includes(i.id))?.ids.length ?? 0;
      const state = box.out?.ids.includes(i.id) ? 'sending' : group ? 'waits' : i.problem;
      const long = new TextEncoder().encode(JSON.stringify(i.text)).length > 768 || i.text.length > PHONE_DRAFT_TEXT;
      return { id: i.id, text: long ? i.text.slice(0, PHONE_DRAFT_TEXT) : i.text, to: i.to,
        ...(state ? { state } : {}), ...(group > 1 ? { group } : {}), ...(i.files.length ? { files: i.files.length } : {}), ...(long ? { clipped: true as const } : {}) };
    });
  }
  return all;
}

function carryOut({ channelId, act, names }: DraftAsk, words: MergeWords): boolean {
  if (act.act === 'hold') return takeDraft(channelId, { id: act.id, text: act.text.trim(), to: act.to, names }, PHONE_DRAFTS);
  const box = boxState(channelId);
  if (!box.items.some((i) => i.id === act.id) || isEditing(act.id) || box.out?.ids.includes(act.id)) return false;
  if (act.act === 'send') {
    const bridge = serviceBridge();
    if (!bridge) return false;
    void sendHeldNow(bridge, channelId, [act.id], words);
    return true;
  }
  if (box.parked?.some((o) => o.ids.includes(act.id))) return false;
  if (act.act === 'edit') return changeHeld(channelId, act.id, act.text.trim(), true);
  if (act.act === 'move') moveHeld(channelId, act.id, act.index);
  else removeHeld(channelId, act.id);
  return true;
}

export function linkPhoneDrafts(bridge: DraftBoxBridge, words: MergeWords): () => void {
  let last = '';
  const publish = () => {
    const all = shown();
    const text = JSON.stringify(all);
    if (text !== last) { last = text; bridge.publish(all); }
  };
  publish();
  const stop = [onDraftBox(publish), bridge.onAsk((ask) => bridge.answer(ask.n, carryOut(ask, words)))];
  return () => { for (const s of stop) s(); };
}
