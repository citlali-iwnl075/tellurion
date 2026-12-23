import { useSyncExternalStore } from 'react';

/** Which key combo sends a message: plain Enter (Shift+Enter = newline) or Ctrl+Enter (Enter = newline). */
export type SendKeyMode = 'enter' | 'ctrl-enter';

const SEND_KEY = 'tellurion.sendKey';

/** Minimal shape of the keyboard event we judge; React's KeyboardEvent satisfies it. */
export interface SendKeyEvent {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  /** Older IMEs report composition only through keyCode 229. */
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export function readSendKey(): SendKeyMode {
  try {
    return localStorage.getItem(SEND_KEY) === 'ctrl-enter' ? 'ctrl-enter' : 'enter';
  } catch {
    return 'enter';
  }
}

export function writeSendKey(mode: SendKeyMode): void {
  try {
    localStorage.setItem(SEND_KEY, mode);
  } catch {
    // Storage full or disabled: keep the in-memory state, the setting just won't stick.
  }
  emit();
}

/**
 * Should this keydown send the message?
 * Never sends while an IME is composing; Enter alone sends in 'enter' mode,
 * Ctrl (or Cmd) + Enter sends in 'ctrl-enter' mode. Shift+Enter always inserts a newline.
 */
export function shouldSend(e: SendKeyEvent, mode: SendKeyMode): boolean {
  if (e.key !== 'Enter') return false;
  if (e.nativeEvent?.isComposing || e.isComposing) return false;
  if (e.keyCode === 229 || e.nativeEvent?.keyCode === 229) return false;
  if (e.altKey) return false;
  if (mode === 'enter') return !e.shiftKey && !e.ctrlKey && !e.metaKey;
  return !!(e.ctrlKey || e.metaKey) && !e.shiftKey;
}

/** Something a textarea's onKeyDown receives; React's KeyboardEvent satisfies it. */
export interface SendKeyInput extends SendKeyEvent {
  preventDefault?: () => void;
}

/**
 * S94: the one keydown body every composer shares. When the preference says this
 * key sends, stop the default newline and call send(); otherwise leave the key alone.
 * Returns true when it sent.
 */
export function handleSendKey(e: SendKeyInput, mode: SendKeyMode, send: () => void): boolean {
  if (!shouldSend(e, mode)) return false;
  e.preventDefault?.();
  send();
  return true;
}

/** Locale key for the composer hint that matches the current send-key mode. */
export function sendKeyHintKey(mode: SendKeyMode): 'team.enterHint' | 'team.enterHintCtrl' {
  return mode === 'ctrl-enter' ? 'team.enterHintCtrl' : 'team.enterHint';
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (typeof window !== 'undefined') window.addEventListener('storage', emit);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && typeof window !== 'undefined') window.removeEventListener('storage', emit);
  };
}

/** Send-key preference shared by Settings, Home and Team screens. */
export function useSendKey(): [SendKeyMode, (mode: SendKeyMode) => void] {
  const mode = useSyncExternalStore(subscribe, readSendKey, () => 'enter' as const);
  return [mode, writeSendKey];
}
