import { startTransfer, type Binding, type PhoneBridge } from './link';
import { parseDrafts, type DraftAct } from '../../../shared/phone/drafts';

/** S485: one signed change to the computer's draft box. False: the draft is gone, being sent or open on the computer. */
export async function changeDrafts(bridge: PhoneBridge, target: Binding, room: string, act: DraftAct, active: () => boolean): Promise<boolean> {
  const reply: unknown = await startTransfer(bridge, target, parseDrafts({ direction: 'drafts', room, act }), active);
  const { ok } = (reply ?? {}) as { ok?: unknown };
  if (typeof ok !== 'boolean') throw Error('INVALID');
  return ok;
}
