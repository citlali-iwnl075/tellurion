import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { useI18n } from '@/i18n';
import { mmss } from '@/lib/devices';
import type { RemoteLink } from '@/lib/remoteView';
import { TouchpadGestures, createPadSender, type Point } from '../../../shared/control/touchpadGestures';

function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** The lower half of the phone becomes a touchpad for the computer while control is granted. */
function Touchpad({ link }: { link: RemoteLink }) {
  const { t } = useI18n();
  const fingers = useRef(new Map<number, Point>());
  const { send, gestures } = useMemo(() => {
    const send = createPadSender(
      (batch) => link.sendPad(batch),
      (flush) => requestAnimationFrame(() => flush()),
    );
    return { send, gestures: new TouchpadGestures(send) };
  }, [link]);
  // Leaving the pad (control taken back, page closed) lets go of a held button.
  useEffect(() => () => gestures.cancel(), [gestures]);

  const touches = () => [...fingers.current.values()];
  const point = (e: PointerEvent) => ({ id: e.pointerId, x: e.clientX, y: e.clientY });
  return (
    <div className="rv-pad-wrap">
      <div
        className="rv-pad"
        role="application"
        aria-label={t('rview.pad')}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          fingers.current.set(e.pointerId, point(e));
          gestures.down(touches(), performance.now());
        }}
        onPointerMove={(e) => {
          if (!fingers.current.has(e.pointerId)) return;
          fingers.current.set(e.pointerId, point(e));
          gestures.move(touches(), performance.now());
        }}
        onPointerUp={(e) => {
          if (!fingers.current.delete(e.pointerId)) return;
          gestures.up(touches(), performance.now());
        }}
        onPointerCancel={() => {
          fingers.current.clear();
          gestures.cancel();
        }}
      >
        <span className="rv-pad-mark" aria-hidden="true">
          {t('rview.pad')}
        </span>
      </div>
      {/* Like the buttons under a laptop touchpad: easier one-handed than a two-finger tap. */}
      <div className="rv-keys">
        <button type="button" onClick={() => send({ t: 'click', b: 'left', n: 1 })}>
          {t('rview.leftClick')}
        </button>
        <button type="button" onClick={() => send({ t: 'click', b: 'right', n: 1 })}>
          {t('rview.rightClick')}
        </button>
      </div>
      <p className="rv-hint">{t('rview.padHint')}</p>
    </div>
  );
}

/** A pretend desktop until real video arrives (S16 and the capture page). */
function ScreenPicture({ cursor, showCursor }: { cursor: { x: number; y: number }; showCursor: boolean }) {
  return (
    <div className="rv-desktop" aria-hidden="true">
      <div className="rv-win" style={{ left: '6%', top: '8%', width: '52%', height: '58%' }} />
      <div className="rv-win alt" style={{ left: '44%', top: '30%', width: '48%', height: '50%' }} />
      <div className="rv-taskbar" />
      {showCursor ? <span className="rv-cursor" style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }} /> : null}
    </div>
  );
}

export function RemoteViewer({ link, hostName, onClose }: { link: RemoteLink; hostName: string; onClose: () => void }) {
  const { t } = useI18n();
  const s = useSyncExternalStore(link.subscribe, link.state);
  const now = useNow(s.deadline !== null || s.phase === 'viewing');
  const left = s.deadline === null ? 0 : Math.max(0, Math.ceil((s.deadline - now) / 1000));
  const viewing = s.phase === 'viewing';
  const control = viewing && s.control === 'on';

  // Closing the page ends the connection; the computer stops showing its strip.
  useEffect(() => () => link.disconnect(), [link]);

  const close = () => {
    link.disconnect();
    onClose();
  };

  return (
    <div className="rv-wrap" role="dialog" aria-modal="true" aria-label={t('rview.title', { name: hostName })}>
      <div className="rv-head">
        <button type="button" className="btn ghost sm" onClick={close}>
          {t('rview.close')}
        </button>
        <strong className="rv-name">{hostName}</strong>
        {viewing ? (
          <>
            <span className={`pill rv-mode${control ? ' on' : ''}`}>{t(control ? 'rview.controlling' : 'rview.viewing')}</span>
            <span className="num rv-time">{mmss(Math.max(0, Math.floor((now - (s.startedAt ?? now)) / 1000)))}</span>
            <button type="button" className="btn danger sm" onClick={() => link.disconnect()}>
              {t('rview.disconnect')}
            </button>
          </>
        ) : null}
      </div>

      <div className="rv-body">
        <div className={`rv-screen${viewing ? ' live' : ''}`}>
          {viewing ? (
            <ScreenPicture cursor={s.cursor} showCursor={control} />
          ) : (
            <div className="rv-state" role="status">
              {s.phase === 'askView' ? (
                <>
                  <span>{t('rview.waitView')}</span>
                  <span className="num">{mmss(left)}</span>
                  <button type="button" className="btn sm" onClick={() => link.disconnect()}>
                    {t('rview.cancel')}
                  </button>
                </>
              ) : (
                <>
                  {s.phase === 'ended' && s.endReason ? <span>{t(`rview.ended.${s.endReason}`)}</span> : null}
                  <button type="button" className="btn primary" onClick={() => link.connect()}>
                    {t(s.phase === 'ended' ? 'rview.reconnect' : 'rview.connect')}
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {viewing ? (
          <div className="rv-side">
            <div className="rv-control" role="status">
              {s.control === 'none' ? (
                <button type="button" className="btn sm" onClick={() => link.askControl()}>
                  {t('rview.askControl')}
                </button>
              ) : null}
              {s.control === 'asking' ? (
                <>
                  <span>{t('rview.waitControl')}</span>
                  <span className="num">{mmss(left)}</span>
                </>
              ) : null}
              {control ? (
                <button type="button" className="btn sm" onClick={() => link.giveBack()}>
                  {t('rview.giveBack')}
                </button>
              ) : null}
              {s.control === 'spent' ? (
                <span className="rv-note">
                  {s.controlNote ? t(`rview.note.${s.controlNote}`) : ''}
                  {t('rview.again')}
                </span>
              ) : null}
            </div>
            {control ? <Touchpad link={link} /> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
