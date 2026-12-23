// S466: push-to-talk in the floating command bar (protocol/voice-control.md). Main owns the keys, the
// model and every action; this window records, shows what was heard, and says when it is on screen.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceControlBridge, VoiceState } from '../../../shared/control/voiceControl';
import { host } from '@/lib/host';
import { decodeMono, monoWav, MAX_SAMPLES } from '@/lib/localDictation';
import { recorder, type Recording } from '@/lib/stt';

let override: VoiceControlBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setVoiceControlBridge(b: VoiceControlBridge | null) { override = b; }
export function voiceControlBridge(): VoiceControlBridge | null {
  return override ?? (host() as { voiceControl?: VoiceControlBridge } | undefined)?.voiceControl ?? null;
}

type Take = { id: string; rec: Recording | null; released: boolean; dropped: boolean };
/** Phases in which main is still waiting for this window or for the model. */
const LIVE = new Set<VoiceState['phase']>(['recording', 'released', 'transcribing', 'heard', 'thinking']);
export const isTalking = (s: VoiceState | null) => !!s && LIVE.has(s.phase);

export function useVoiceTalk(bridge: VoiceControlBridge | null, onState: (state: VoiceState) => void) {
  const [state, setState] = useState<VoiceState | null>(null);
  const current = useRef<VoiceState | null>(null);
  const take = useRef<Take | null>(null);
  const notify = useRef(onState);
  notify.current = onState;

  const show = useCallback((next: VoiceState | null) => {
    current.current = next;
    setState(next);
    if (next) notify.current(next);
  }, []);

  const drop = useCallback(() => {
    const t = take.current;
    take.current = null;
    if (!t) return;
    t.dropped = true;
    t.rec?.discard();
    t.rec = null;
  }, []);

  /** Throws the sentence away and tells main. Used by Esc and when the bar hides. */
  const cancel = useCallback(() => {
    const s = current.current;
    drop();
    show(null);
    if (bridge && s && LIVE.has(s.phase)) void bridge.cancel(s.id).catch(() => false);
  }, [bridge, drop, show]);

  useEffect(() => {
    if (!bridge) return;
    // Never fall back to another recogniser: a failure ends this sentence.
    const fail = (t: Take) => {
      if (t.dropped) return;
      drop();
      show({ id: t.id, phase: 'unavailable' });
      void bridge.cancel(t.id).catch(() => false);
    };
    const finish = async (t: Take) => {
      const rec = t.rec;
      if (!rec || t.dropped) return;
      t.rec = null;
      try {
        const { audio } = await rec.stop();
        if (t.dropped) return;
        const samples = await decodeMono(audio);
        if (t.dropped) return;
        if (!await bridge.audio(t.id, monoWav(samples.subarray(0, MAX_SAMPLES)))) fail(t);
      } catch { fail(t); }
    };
    const start = async (t: Take) => {
      try {
        const rec = await recorder()();
        if (t.dropped) return rec.discard();
        t.rec = rec;
        // The keys can come up before the microphone is open.
        if (t.released) await finish(t);
      } catch { fail(t); }
    };
    const off = bridge.onState(next => {
      if (next.phase === 'recording') {
        drop();
        const t: Take = { id: next.id, rec: null, released: false, dropped: false };
        take.current = t;
        show(next);
        return void start(t);
      }
      // A late answer about an earlier or cancelled sentence must not touch the current one. Main may
      // still open a sentence with an explanation (switch off, no model) without ever recording.
      const known = current.current?.id === next.id;
      if (!known && (LIVE.has(next.phase) || isTalking(current.current))) return;
      const t = take.current;
      if (next.phase === 'released' && t) { t.released = true; void finish(t); }
      if (!LIVE.has(next.phase)) drop();
      show(next);
    });
    return () => { off(); cancel(); };
  }, [bridge, cancel, drop, show]);

  // Main waits until the words are really on screen.
  const heardId = state?.phase === 'heard' ? state.id : null;
  useEffect(() => {
    if (!bridge || !heardId) return;
    const frame = requestAnimationFrame(() => { void bridge.heard(heardId).catch(() => false); });
    return () => cancelAnimationFrame(frame);
  }, [bridge, heardId]);

  return { state, cancel, clear: useCallback(() => { if (!isTalking(current.current)) show(null); }, [show]) };
}
