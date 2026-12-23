import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Locale } from '@/i18n';
import { TouchpadGestures } from '../../../shared/control/touchpadGestures';
import type { ScreenLink } from './screenLink';
import './phoneScreen.css';

export const screenCopy = {
  'zh-CN': { ask: '申请控制', waitControl: '等你在电脑上允许控制', back: '交还控制', pad: '触控板', padHint: '单指移动，轻点左键，双指滚动，长按拖拽', own: 'Tellurion 的窗口要在电脑上按', left: '左键', right: '右键',
    noteDenied: '电脑上拒绝了控制', noteExpired: '控制请求没有回应', noteTakenBack: '电脑上收回了控制', noteBusy: '伙伴正在操作电脑，等他用完再申请',
    open: '看电脑画面', title: '电脑画面', close: '关闭', cancel: '取消', starting: '正在连接电脑', wait: '等你在电脑上允许', loading: '正在取得画面',
    again: '重新连接', bigger: '放大', fit: '看全部', denied: '电脑上拒绝了', expired: '电脑上没有回应', stopped: '电脑上停止了', lost: '连接断了', seconds: (n: number) => `${n} 秒` },
  'zh-TW': { ask: '申請控制', waitControl: '等你在電腦上允許控制', back: '交還控制', pad: '觸控板', padHint: '單指移動，輕點左鍵，雙指捲動，長按拖曳', own: 'Tellurion 的視窗要在電腦上按', left: '左鍵', right: '右鍵',
    noteDenied: '電腦上拒絕了控制', noteExpired: '控制請求沒有回應', noteTakenBack: '電腦上收回了控制', noteBusy: '夥伴正在操作電腦，等他用完再申請',
    open: '看電腦畫面', title: '電腦畫面', close: '關閉', cancel: '取消', starting: '正在連線電腦', wait: '等你在電腦上允許', loading: '正在取得畫面',
    again: '重新連線', bigger: '放大', fit: '看全部', denied: '電腦上拒絕了', expired: '電腦上沒有回應', stopped: '電腦上停止了', lost: '連線斷了', seconds: (n: number) => `${n} 秒` },
  en: { ask: 'Request control', waitControl: 'Allow control on the computer', back: 'Hand back', pad: 'Touchpad', padHint: 'Move with one finger, tap to click, two fingers to scroll, hold to drag', own: 'Tellurion windows can only be clicked on the computer', left: 'Left click', right: 'Right click',
    noteDenied: 'Control was declined on the computer', noteExpired: 'The control request was not answered', noteTakenBack: 'Control was taken back on the computer', noteBusy: 'A partner is using the computer. Ask again when it is done',
    open: 'View screen', title: 'Computer screen', close: 'Close', cancel: 'Cancel', starting: 'Connecting to the computer', wait: 'Allow it on the computer', loading: 'Getting the picture',
    again: 'Reconnect', bigger: 'Enlarge', fit: 'Show all', denied: 'Declined on the computer', expired: 'No answer on the computer', stopped: 'Stopped on the computer', lost: 'Connection lost', seconds: (n: number) => `${n}s` },
  ja: { ask: '操作をリクエスト', waitControl: 'パソコンで操作を許可してください', back: '操作を返す', pad: 'タッチパッド', padHint: '1本指で移動、タップでクリック、2本指でスクロール、長押しでドラッグ', own: 'Tellurion のウィンドウはパソコンで押してください', left: '左クリック', right: '右クリック',
    noteDenied: 'パソコンで操作が拒否されました', noteExpired: '操作のリクエストに応答がありませんでした', noteTakenBack: 'パソコンで操作が取り戻されました', noteBusy: 'パートナーがパソコンを操作中です。終わってからもう一度',
    open: '画面を見る', title: 'パソコンの画面', close: '閉じる', cancel: 'キャンセル', starting: 'パソコンに接続中', wait: 'パソコンで許可してください', loading: '画面を取得中',
    again: '再接続', bigger: '拡大', fit: '全体を表示', denied: 'パソコンで拒否されました', expired: 'パソコンで応答がありませんでした', stopped: 'パソコンで停止されました', lost: '接続が切れました', seconds: (n: number) => `${n} 秒` },
} as const;

const ZOOM = 2.4;

function Touchpad({ link, c }: { link: ScreenLink; c: (typeof screenCopy)[Locale] }) {
  const pad = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = pad.current;
    if (!el) return;
    const gestures = new TouchpadGestures(link.pad);
    const touches = (e: TouchEvent) => Array.from(e.targetTouches, (t) => ({ id: t.identifier, x: t.clientX, y: t.clientY }));
    const on = (run: (e: TouchEvent) => void) => (e: TouchEvent) => { e.preventDefault(); run(e); };
    const down = on((e) => gestures.down(touches(e), e.timeStamp));
    const move = on((e) => gestures.move(touches(e), e.timeStamp));
    const up = on((e) => gestures.up(touches(e), e.timeStamp));
    const cancel = () => gestures.cancel();
    // React's touch listeners are passive, so the page would scroll under the finger.
    const active = { passive: false };
    el.addEventListener('touchstart', down, active);
    el.addEventListener('touchmove', move, active);
    el.addEventListener('touchend', up, active);
    el.addEventListener('touchcancel', cancel);
    return () => {
      gestures.cancel();
      el.removeEventListener('touchstart', down);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', up);
      el.removeEventListener('touchcancel', cancel);
    };
  }, [link]);
  return <>
    <div className="phone-screen-pad" ref={pad} role="group" aria-label={c.pad}>
      <span>{c.padHint}</span>
      <small>{c.own}</small>
    </div>
    <div className="phone-screen-row">
      <button type="button" onClick={() => link.pad({ t: 'click', b: 'left', n: 1 })}>{c.left}</button>
      <button type="button" onClick={() => link.pad({ t: 'click', b: 'right', n: 1 })}>{c.right}</button>
      <button type="button" onClick={() => link.back()}>{c.back}</button>
    </div>
  </>;
}

/** The phone asks, someone at the computer allows it, pictures follow (S407). Control is a second question (S408). */
export function PhoneScreen({ link, locale, onClose }: { link: ScreenLink; locale: Locale; onClose: () => void }) {
  const c = screenCopy[locale];
  const s = useSyncExternalStore(link.subscribe, link.state);
  const [big, setBig] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const box = useRef<HTMLDivElement>(null);
  const asking = (s.phase === 'asking' || s.control === 'asking') && s.deadline !== undefined;
  const left = asking ? c.seconds(Math.max(0, Math.ceil((s.deadline! - now) / 1000))) : null;
  const note = s.note && { denied: c.noteDenied, expired: c.noteExpired, takenBack: c.noteTakenBack, busy: c.noteBusy }[s.note];

  // Opening the page is the request, so there is no second button to press.
  useEffect(() => {
    link.start();
    return () => link.stop();
  }, [link]);
  useEffect(() => {
    const el = box.current;
    if (el) link.want(el.clientWidth * (window.devicePixelRatio || 1) * (big ? ZOOM : 1));
  }, [link, big, s.phase]);
  useEffect(() => {
    if (!asking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [asking]);

  return <div className="phone-screen-page" role="dialog" aria-modal="true" aria-label={c.title}>
    <div className="phone-screen-head">
      <strong>{c.title}</strong>
      {s.picture && <button type="button" onClick={() => setBig(!big)}>{big ? c.fit : c.bigger}</button>}
      <button type="button" onClick={onClose}>{c.close}</button>
    </div>
    <div className="phone-screen-view" ref={box} data-big={big}>
      {s.picture
        ? <img src={`data:image/jpeg;base64,${s.picture.image}`} alt={c.title} width={s.picture.width} height={s.picture.height}
            style={{ width: big ? `${ZOOM * 100}%` : '100%' }} draggable={false} />
        : <div className="phone-screen-state" role="status">
            {s.phase === 'ended' ? <>
              <span>{c[s.end ?? 'lost']}</span>
              <button type="button" className="phone-screen-main" onClick={() => link.start()}>{c.again}</button>
            </> : <>
              <span>{s.phase === 'asking' ? c.wait : s.phase === 'viewing' ? c.loading : c.starting}</span>
              {left && <small>{left}</small>}
            </>}
          </div>}
    </div>
    {s.picture && s.pointer && <div className="phone-screen-control">
      {s.control === 'on' ? <Touchpad link={link} c={c} /> : <>
        {s.control === 'asking' ? <span role="status">{c.waitControl} {left}</span> : note && <span role="status">{note}</span>}
        <div className="phone-screen-row">
          {s.control === 'none' && <button type="button" onClick={() => link.control()}>{c.ask}</button>}
          {s.control === 'spent' && <button type="button" onClick={() => { link.stop(); link.start(); }}>{c.again}</button>}
        </div>
      </>}
    </div>}
  </div>;
}
