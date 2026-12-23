// S407: the phone watches the computer's screen over the paired link. Pictures are pulled one at a
// time, so nothing is captured or sent while the phone is not asking.
export type ScreenRequest = { direction: 'screen' };
export type ScreenEnd = 'denied' | 'expired' | 'stopped';
export type ScreenControl = 'none' | 'asking' | 'on' | 'spent';
export type ScreenNote = 'denied' | 'expired' | 'takenBack' | 'busy';
export type ScreenState = {
  phase: 'asking' | 'viewing' | 'ended';
  end?: ScreenEnd;
  control: ScreenControl;
  note?: ScreenNote;
  /** S408: this computer can move the pointer for the phone. */
  pointer?: true;
  /** Milliseconds left to answer the card on the computer. */
  left?: number;
};
export type ScreenPicture = { seq: number; image: string; width: number; height: number };
export type ScreenReply = { state: ScreenState; picture?: ScreenPicture };
/** S408: false means control has ended; the phone stops sending. */
export type PadReply = { accepted: boolean };

export const SCREEN_ASK_MS = 30_000;
/** base64 of this still fits the phone's 512 KB reply limit with room to spare. */
export const SCREEN_BYTES = 360 * 1024;
export const SCREEN_MIN_WIDTH = 480;
export const SCREEN_MAX_WIDTH = 1600;

const count = (n: unknown, max: number): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= max;

export function validScreen(reply: unknown): reply is ScreenReply {
  const { state, picture } = (reply ?? {}) as ScreenReply;
  if (!state || !['asking', 'viewing', 'ended'].includes(state.phase) || !['none', 'asking', 'on', 'spent'].includes(state.control)
    || (state.end !== undefined && !['denied', 'expired', 'stopped'].includes(state.end))
    || (state.note !== undefined && !['denied', 'expired', 'takenBack', 'busy'].includes(state.note))
    || (state.pointer !== undefined && state.pointer !== true)
    || (state.left !== undefined && !count(state.left, SCREEN_ASK_MS))) return false;
  if (picture === undefined) return true;
  return !!picture && state.phase === 'viewing' && count(picture.seq, Number.MAX_SAFE_INTEGER) && picture.seq > 0
    && count(picture.width, SCREEN_MAX_WIDTH) && picture.width > 0 && count(picture.height, 4096) && picture.height > 0
    && typeof picture.image === 'string' && picture.image.length <= 4 * Math.ceil(SCREEN_BYTES / 3)
    && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(picture.image);
}
