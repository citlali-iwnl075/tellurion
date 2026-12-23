import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { Locale } from '@/i18n';
import { MicError, recorder, type Recording } from '@/lib/stt';
import { PHONE_VOICE_SECONDS } from '../../../shared/phone/voice';
import { VoiceError, type Clip } from './speechLink';

const copy = {
  'zh-CN': { hold: '按住说话', release: '松开转成文字', drop: '松开取消', tap: '点一下结束', busy: '电脑正在转文字',
    mic: '用不了麦克风，请在系统设置里允许。', short: '没听到内容，请再说一次。', full: '电脑正在处理另一段录音，请稍后再试。', other: '没转成文字，请再说一次。', again: '可以用麦克风了，请再按一次。' },
  'zh-TW': { hold: '按住說話', release: '放開轉成文字', drop: '放開取消', tap: '點一下結束', busy: '電腦正在轉文字',
    mic: '用不了麥克風，請在系統設定裡允許。', short: '沒聽到內容，請再說一次。', full: '電腦正在處理另一段錄音，請稍後再試。', other: '沒轉成文字，請再說一次。', again: '可以用麥克風了，請再按一次。' },
  en: { hold: 'Hold to talk', release: 'Release to transcribe', drop: 'Release to cancel', tap: 'Tap to finish', busy: 'Transcribing on the computer',
    mic: 'The microphone is not available. Allow it in system settings.', short: 'Nothing was heard. Try again.', full: 'The computer is busy with another recording. Try again soon.', other: 'Could not transcribe that. Try again.', again: 'The microphone is ready. Press again.' },
  ja: { hold: '押して話す', release: '離すと文字にします', drop: '離すとキャンセル', tap: 'タップで終了', busy: 'パソコンで文字にしています',
    mic: 'マイクを使えません。システム設定で許可してください。', short: '聞き取れませんでした。もう一度お話しください。', full: 'パソコンが別の録音を処理中です。少し待ってからお試しください。', other: '文字にできませんでした。もう一度お話しください。', again: 'マイクを使えるようになりました。もう一度押してください。' },
} as const;

/** Shorter than this is a tap: recording goes on until the next tap. */
const TAP = 350;
const AWAY = 70;
type Phase = 'idle' | 'opening' | 'hold' | 'tap' | 'busy';

/** S406: the text lands in the message box; sending stays a separate step. */
export function PhoneVoice({ locale, disabled, listen, onText }: {
  locale: Locale; disabled: boolean; listen: (clip: Clip) => Promise<string>; onText: (text: string) => void;
}) {
  const c = copy[locale];
  const [phase, setPhaseState] = useState<Phase>('idle');
  const [away, setAway] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [note, setNote] = useState('');
  const now = useRef<Phase>('idle');
  const rec = useRef<Recording | null>(null);
  const press = useRef({ at: 0, y: 0, down: false, away: false });
  const alive = useRef(true);
  const setPhase = (p: Phase) => { now.current = p; setPhaseState(p); };

  const drop = () => {
    rec.current?.discard();
    rec.current = null;
    if (now.current !== 'busy') setPhase('idle');
    setAway(false);
  };
  const finish = async () => {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    setPhase('busy');
    try {
      const clip = await r.stop();
      const text = await listen(clip);
      if (alive.current) onText(text);
    } catch (e) {
      if (alive.current) setNote(e instanceof VoiceError ? { short: c.short, busy: c.full, other: c.other }[e.reason] : c.other);
    } finally {
      if (alive.current) setPhase('idle');
    }
  };
  const latest = useRef({ drop, finish });
  latest.current = { drop, finish };

  const open = async (hold: boolean) => {
    setNote('');
    setAway(false);
    setPhase('opening');
    const asked = Date.now();
    try {
      const r = await recorder()();
      if (!alive.current || now.current !== 'opening') return r.discard();
      // The permission prompt swallowed the release: never keep recording behind the user's back.
      if (hold && !press.current.down && Date.now() - asked >= TAP) {
        r.discard();
        setPhase('idle');
        return setNote(c.again);
      }
      rec.current = r;
      setPhase(hold && press.current.down ? 'hold' : 'tap');
    } catch (e) {
      if (!alive.current) return;
      setPhase('idle');
      setNote(e instanceof MicError ? c.mic : c.other);
    }
  };

  const recording = phase === 'hold' || phase === 'tap';
  useEffect(() => {
    if (!recording) return;
    const started = Date.now();
    setSeconds(0);
    const timer = setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      setSeconds(s);
      if (s >= PHONE_VOICE_SECONDS) void latest.current.finish();
    }, 250);
    // Going to the background ends the recording without sending it anywhere.
    const hidden = () => { if (document.hidden) latest.current.drop(); };
    document.addEventListener('visibilitychange', hidden);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', hidden); };
  }, [recording]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; rec.current?.discard(); rec.current = null; };
  }, []);

  const down = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    if (phase === 'tap') { press.current = { at: 0, y: 0, down: false, away: false }; return void finish(); }
    if (phase !== 'idle') return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    press.current = { at: Date.now(), y: e.clientY, down: true, away: false };
    void open(true);
  };
  const move = (e: PointerEvent) => {
    if (!press.current.down) return;
    const gone = press.current.y - e.clientY > AWAY;
    if (gone !== press.current.away) { press.current.away = gone; setAway(gone); }
  };
  const up = () => {
    if (!press.current.down) return;
    const { at, away: gone } = press.current;
    press.current.down = false;
    if (gone) return drop();
    if (now.current !== 'hold') return;
    if (Date.now() - at < TAP) setPhase('tap');
    else void finish();
  };
  const cancel = () => {
    if (!press.current.down) return;
    press.current.down = false;
    if (now.current === 'hold') drop();
  };

  const label = phase === 'busy' ? c.busy : phase === 'tap' ? c.tap : phase === 'hold' ? (away ? c.drop : c.release) : c.hold;
  return (
    <div className="phone-voice">
      <button type="button" className="phone-voice-btn" data-phase={phase} data-away={away || undefined}
        aria-busy={phase === 'busy'} disabled={phase === 'busy' || (disabled && !recording)}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
          e.preventDefault();
          if (phase === 'tap') void finish();
          else if (phase === 'idle') void open(false);
        }}
        onClick={(e) => {
          // Screen readers send a click without any pointer or key.
          if (e.detail !== 0) return;
          if (phase === 'tap') void finish();
          else if (phase === 'idle') void open(false);
        }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
        <span>{label}</span>
        {recording && <span className="phone-voice-time">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>}
      </button>
      {note && <p className="phone-compose-warn" role="alert">{note}</p>}
    </div>
  );
}
