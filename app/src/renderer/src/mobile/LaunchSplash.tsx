import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motionReduced } from '@/lib/motion';

/** Fade-out length. */
export const SPLASH_FADE_MS = 320;
/** With animation on, the mark stays at least this long so one turn of the orbit can be seen. */
export const SPLASH_MIN_MS = 1500;
/** Hard limit: the splash is fully gone by this moment even if the app never reports ready. */
export const SPLASH_MAX_MS = 2600;
/** How long the splash stays fully visible if the app has not reported ready yet. */
export const SPLASH_HOLD_MS = SPLASH_MAX_MS - SPLASH_FADE_MS;

/**
 * S296: light web-layer launch splash shown between Capacitor's native splash and the
 * first painted MobileRoot. Background and mark ink match the native splash
 * (ivory #FAF9F6 / obsidian #141416) so there is no flash. No text on screen.
 * A tap skips it. Animation only touches transform/opacity; reduced-motion users get no animation class.
 */
export function LaunchSplash({ ready }: { ready: boolean }) {
  const [animated] = useState(() => !motionReduced());
  const [leaving, setLeaving] = useState(false);
  const [gone, setGone] = useState(false);
  const shownAt = useRef(Date.now());
  const holdTimer = useRef<number | null>(null);
  const removeTimer = useRef<number | null>(null);

  // Drop the static desktop splash from index.html only once this overlay is committed,
  // so there is never an uncovered frame between the two.
  useLayoutEffect(() => {
    document.getElementById('tellurion-splash')?.remove();
  }, []);

  // Schedule the removal timer right when the fade starts (same tick) so the whole
  // lifecycle is bounded by SPLASH_MAX_MS even under batched updates.
  const beginLeave = useCallback(() => {
    if (removeTimer.current !== null) return;
    if (holdTimer.current !== null) {
      window.clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
    setLeaving(true);
    removeTimer.current = window.setTimeout(() => setGone(true), SPLASH_FADE_MS);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const left = animated ? SPLASH_MIN_MS - (Date.now() - shownAt.current) : 0;
    if (left <= 0) {
      beginLeave();
      return;
    }
    const timer = window.setTimeout(beginLeave, left);
    return () => window.clearTimeout(timer);
  }, [ready, animated, beginLeave]);

  useEffect(() => {
    holdTimer.current = window.setTimeout(beginLeave, SPLASH_HOLD_MS);
    return () => {
      if (holdTimer.current !== null) {
        window.clearTimeout(holdTimer.current);
        holdTimer.current = null;
      }
      if (removeTimer.current !== null) {
        window.clearTimeout(removeTimer.current);
        removeTimer.current = null;
      }
    };
  }, [beginLeave]);

  if (gone) return null;

  const className = `launch-splash${animated ? ' launch-anim' : ''}${leaving ? ' is-leaving' : ''}`;
  return (
    <div className={className} data-testid="launch-splash" aria-hidden="true" onClick={beginLeave}>
      <div className="launch-stage">
        <span className="launch-orbit" aria-hidden="true">
          <i className="launch-dot launch-dot-1" />
          <i className="launch-dot launch-dot-2" />
          <i className="launch-dot launch-dot-3" />
          <i className="launch-dot launch-dot-4" />
        </span>
        <svg className="launch-mark" width="88" height="88" viewBox="0 0 64 64" fill="currentColor" aria-hidden="true">
          <defs>
            <mask id="launch-earth-mask">
              <rect width="64" height="64" fill="white" />
              <path d="M21 32 Q32 36.6 43 32" fill="none" stroke="black" strokeWidth="2.6" strokeLinecap="round" />
              <path d="M32 21 Q38 32 32 43" fill="none" stroke="black" strokeWidth="2.6" strokeLinecap="round" />
            </mask>
            <mask id="launch-orb-mask">
              <rect width="64" height="64" fill="white" />
              <circle cx="32" cy="32" r="14.2" fill="black" />
              <circle cx="53.5" cy="19.5" r="7.4" fill="black" />
              <circle cx="10.5" cy="44.5" r="6.4" fill="black" />
              <circle cx="15" cy="16" r="6.2" fill="black" />
              <circle cx="49" cy="48" r="5.6" fill="black" />
            </mask>
          </defs>
          <g mask="url(#launch-orb-mask)">
            <ellipse cx="32" cy="32" rx="25.5" ry="11" transform="rotate(-30 32 32)" fill="none" stroke="currentColor" strokeWidth="3.8" />
            <ellipse cx="32" cy="32" rx="24.5" ry="9.5" transform="rotate(38 32 32)" fill="none" stroke="currentColor" strokeWidth="2.8" opacity="0.82" />
          </g>
          <circle cx="32" cy="32" r="11" mask="url(#launch-earth-mask)" />
          <circle cx="53.5" cy="19.5" r="4.6" fill="#D97757" />
          <circle cx="10.5" cy="44.5" r="3.8" fill="#0B8CA0" />
          <circle cx="15" cy="16" r="3.6" fill="#5856D6" />
          <circle cx="49" cy="48" r="3.1" fill="#3651D4" />
        </svg>
      </div>
    </div>
  );
}
