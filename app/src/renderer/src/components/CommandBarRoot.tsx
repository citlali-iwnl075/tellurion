// S156 / #100: the floating command bar window (`?window=command-bar`, main/commandBar.ts).
// One line: Enter runs it (main parses "open / search" itself; anything else is sent to the current
// team through the team send endpoint), Esc hides it, losing focus hides it on the main side.
// S403: the mic writes what it heard into the box, so a misheard word can be fixed before Enter.
// "Stop" alone runs at once. Hiding the bar throws the recording away.
// Success shows a short note and hides again; a failed send keeps the text so it can be fixed.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { commandBarBridge } from '@/lib/commandBar';
import { appendSpoken, sttBridge } from '@/lib/stt';
import { isTalking, useVoiceTalk, voiceControlBridge } from '@/lib/voiceTalk';
import type { VoiceState } from '../../../shared/control/voiceControl';
import { VoiceButton } from './VoiceButton';
import '@/styles/voiceControl.css';
import {
  parseBarCommand,
  spokenBarLine,
  withBarSourceNote,
  type BarErrorCode,
  type BarSubmitResult,
} from '../../../shared/control/commandBar';

const MAX_RAW = 8000;
const HIDE_AFTER_MS = 1100;

let lastText = '';

function errorKey(code: BarErrorCode): MessageKey {
  switch (code) {
    case 'GONE':
      return 'commandBar.gone';
    case 'BUSY':
      return 'commandBar.busy';
    case 'OFFLINE':
      return 'commandBar.offline';
    case 'NO_TEAM':
      return 'commandBar.noTeam';
    case 'INVALID':
      return 'commandBar.invalid';
    case 'FORBIDDEN':
    case 'FAILED':
    default:
      return 'commandBar.failed';
  }
}

function okKey(kind: 'sent' | 'opened' | 'searched' | 'stopped' | 'idle'): MessageKey {
  if (kind === 'stopped') return 'commandBar.stopped';
  if (kind === 'idle') return 'commandBar.idle';
  if (kind === 'sent') return 'commandBar.sent';
  if (kind === 'opened') return 'commandBar.opened';
  return 'commandBar.searched';
}

const TALK_KEY: Record<VoiceState['phase'], MessageKey> = {
  recording: 'voice.bar.recording',
  released: 'voice.bar.transcribing',
  transcribing: 'voice.bar.transcribing',
  heard: 'voice.bar.thinking',
  thinking: 'voice.bar.thinking',
  handoff: 'voice.bar.handoff',
  stopped: 'commandBar.stopped',
  cancelled: 'voice.bar.cancelled',
  draft: 'voice.bar.draft',
  clarify: 'voice.bar.clarify',
  disabled: 'voice.bar.disabled',
  unavailable: 'voice.bar.unavailable',
};
const TALK_FAILED = new Set<VoiceState['phase']>(['clarify', 'disabled', 'unavailable']);

function teamChannelId(): string | null {
  try {
    return localStorage.getItem(CURRENT_TEAM_KEY);
  } catch {
    return null;
  }
}

export function CommandBarRoot() {
  const { t, locale } = useI18n();
  const bridge = commandBarBridge();
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busy = useRef(false);
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  // A new key on every open and hide unmounts the mic, which discards a recording in progress.
  const [visit, setVisit] = useState(0);
  const mic = useRef<HTMLSpanElement>(null);
  const canSpeak = sttBridge() !== null;

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  // S466: hold the shortcut to talk. What was heard goes into the box; only the user sends a draft.
  const talk = useVoiceTalk(voiceControlBridge(), (next) => {
    clearTimer();
    setStatus(null);
    if (next.phase === 'recording') setText('');
    else if ('text' in next) setText(next.text.slice(0, MAX_RAW));
    if (next.phase === 'draft' || next.phase === 'clarify') input.current?.focus();
  });
  const talking = isTalking(talk.state) || talk.state?.phase === 'handoff';
  const { cancel: cancelTalk, clear: clearTalk } = talk;

  const reset = useCallback(() => {
    clearTimer();
    busy.current = false;
    setPending(false);
    setText('');
    setStatus(null);
    setVisit((n) => n + 1);
  }, [clearTimer]);

  useEffect(() => {
    const focus = () => input.current?.focus();
    focus();
    const onVisibility = () => {
      if (document.hidden) {
        cancelTalk();
        reset();
      } else focus();
    };
    document.addEventListener('visibilitychange', onVisibility);
    const off = bridge?.onOpened(() => {
      clearTalk();
      reset();
      focus();
    });
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      off?.();
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [bridge, reset, cancelTalk, clearTalk]);

  const submit = useCallback(async (line: string) => {
    if (!bridge || busy.current || talking) return;
    const raw = line.trim();
    if (!raw) return;
    // A sentence sent to the team gets a source line so the partner knows which device it came from;
    // open / search lines run here and carry no note. Main parses the submitted line once more.
    const parsed = parseBarCommand(raw);
    const outgoing = parsed?.kind === 'send' ? withBarSourceNote(locale, parsed.text) : raw;
    lastText = line;
    clearTalk();
    busy.current = true;
    setPending(true);
    setStatus(null);
    let result: BarSubmitResult;
    try {
      result = await bridge.submit(outgoing, teamChannelId());
    } catch {
      result = { ok: false, code: 'FAILED' };
    }
    busy.current = false;
    setPending(false);
    if (result.ok) {
      setText('');
      setStatus({ ok: true, message: t(okKey(result.data.kind)) });
      clearTimer();
      timer.current = setTimeout(() => {
        timer.current = null;
        void bridge.hide().catch(() => undefined);
      }, HIDE_AFTER_MS);
    } else {
      setStatus({ ok: false, message: t(errorKey(result.code)) });
      input.current?.focus();
    }
  }, [bridge, clearTimer, locale, t, talking]);

  const heard = (spoken: string) => {
    const line = spokenBarLine(spoken);
    input.current?.focus();
    if (parseBarCommand(line)?.kind === 'stop') return void submit(line);
    setText((cur) => (cur.trim() ? appendSpoken(cur, line) : line).slice(0, MAX_RAW));
  };
  const listening = () => mic.current?.querySelector('[aria-pressed="true"]') != null;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key.toLowerCase() === 'm' && event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat && !talking) mic.current?.querySelector('button')?.click();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      // The mic handles this Esc itself: it drops the recording and the bar stays.
      if (listening()) return;
      if (isTalking(talk.state)) return cancelTalk();
      void bridge?.hide().catch(() => undefined);
      return;
    }
    if (event.key === 'ArrowUp' && !text && lastText) {
      event.preventDefault();
      setText(lastText);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      void submit(text);
    }
  };

  const said = status ? null : talk.state;
  const shown = status ? status.message : said ? t(TALK_KEY[said.phase]) : t(canSpeak ? 'commandBar.hintVoice' : 'commandBar.hint');
  const tone = status ? (status.ok ? ' ok' : ' err') : said ? (TALK_FAILED.has(said.phase) ? ' err wrap' : said.phase === 'stopped' ? ' ok' : '') : '';

  return (
    <div className="cmdbar-root">
      <div className="cmdbar-box">
        <div className="cmdbar-row">
        <input
          ref={input}
          className="cmdbar-input"
          type="text"
          value={text}
          maxLength={MAX_RAW}
          aria-busy={pending || talking}
          readOnly={talking}
          spellCheck={false}
          autoFocus
          placeholder={talking ? '' : t('commandBar.placeholder')}
          aria-label={t('commandBar.placeholder')}
          onChange={(event) => {
            setText(event.target.value);
            if (status && !status.ok) setStatus(null);
            clearTalk();
          }}
          onKeyDown={onKeyDown}
        />
        <span ref={mic} className="cmdbar-mic" onKeyDown={(event) => {
          // Enter and Space belong to the button; Esc and Ctrl+M work wherever the focus is.
          if (event.key === 'Escape' || event.ctrlKey) onKeyDown(event);
        }}>
          <VoiceButton
            key={visit}
            disabled={pending || talking}
            onText={heard}
            onSetup={() => setStatus({ ok: false, message: t('commandBar.voiceSetup') })}
            onError={(key) => setStatus(key ? { ok: false, message: t(key) } : null)}
          />
        </span>
        </div>
        <div
          className={`cmdbar-status${tone}`}
          role="status"
          aria-live="polite"
        >
          {talking && said ? <i className="cmdbar-dot" data-phase={said.phase} aria-hidden="true" /> : null}
          <span>{shown}</span>
        </div>
      </div>
    </div>
  );
}
