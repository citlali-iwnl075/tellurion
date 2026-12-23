import { useEffect, useRef, useState } from 'react';
import { decodeQR } from 'qr/decode.js';
import { readTicket, type PairTicket } from '../../../shared/phone/ticket';
import type { Locale } from '@/i18n';
import { chooseLens, type LensOption } from './cameraLens';

const labels = {
  'zh-CN': ['扫描电脑上的二维码','取消扫码','把电脑设备页的二维码放进画面，识别过程只在本机进行。','相机不可用。可以允许相机权限后再试，或在下方手动输入。','二维码无效或已过期，请在电脑上重新生成。','没有识别到二维码。请靠近一些再试，或手动输入。','换镜头'],
  'zh-TW': ['掃描電腦上的 QR 碼','取消掃碼','請讓電腦裝置頁的 QR 碼出現在畫面中，僅在本機辨識。','無法使用相機。請允許相機權限後再試，或在下方手動輸入。','QR 碼無效或已過期，請在電腦重新產生。','沒有辨識到 QR 碼。請靠近一些再試，或手動輸入。','換鏡頭'],
  en: ['Scan QR code on computer','Cancel scan','Point the camera at the code on the computer’s Devices page. Frames stay on this device.','Camera unavailable. Allow camera access or type the details below.','Invalid or expired code. Generate a new one on the computer.','No code found. Move closer and retry or enter the details manually.','Switch camera'],
  ja: ['パソコンの QR コードを読み取る','読み取りを中止','パソコンのデバイス画面の QR コードに向けてください。画像は端末内で処理します。','カメラを使えません。カメラを許可するか、手動で入力してください。','無効または期限切れのコードです。パソコンで再発行してください。','コードを読み取れません。近づけて再試行するか、手動で入力してください。','カメラを切り替え'],
};

// Browsers default to 640×480, too coarse for a code that does not fill the picture.
const SHARP = { width:{ideal:1920}, height:{ideal:1080} };
const lensStorage = 'tellurion.phone.scanLens.v1';

function storedLens(): string {
  try { return localStorage.getItem(lensStorage) ?? ''; } catch { return ''; }
}

function rememberLens(deviceId: string) {
  try { if (deviceId) localStorage.setItem(lensStorage, deviceId); } catch { /* storage may be unavailable */ }
}

export function PhoneScan({ locale, onRead, disabled }: {
  locale:Locale; onRead:(ticket:PairTicket)=>void; disabled:boolean;
}) {
  const [scan,cancel,hint,unavailable,invalid,timeout,switchCamera] = labels[locale];
  const [live,setLive] = useState(false);
  const [error,setError] = useState('');
  const [lenses,setLenses] = useState<LensOption[]>([]);
  const preview = useRef<HTMLVideoElement>(null);
  const rotate = useRef<(() => void) | null>(null);
  const onTicket = useRef(onRead);
  onTicket.current = onRead;

  useEffect(() => {
    if (disabled) { setLive(false); return; }
    if (!live) return;
    const video = preview.current!;
    let running = true;
    let feed: MediaStream | undefined;
    let next: ReturnType<typeof setTimeout> | undefined;
    let lensList: LensOption[] = [];
    let activeId = '';
    const end = (error='') => {
      if (!running) return;
      running = false;
      clearTimeout(next);
      clearTimeout(deadline);
      feed?.getTracks().forEach(track=>track.stop());
      feed = undefined;
      video.srcObject = null;
      rotate.current = null;
      setLenses([]);
      setError(error);
      setLive(false);
    };
    const deadline = setTimeout(()=>end(timeout),60000);
    const hidden = () => { if (document.hidden) end(); };
    const leave = () => end();
    document.addEventListener('visibilitychange',hidden);
    window.addEventListener('pagehide',leave);

    const stop = (stream: MediaStream | undefined) => stream?.getTracks().forEach(track=>track.stop());
    // S456：固定用 1 倍。多镜头手机的最小值是 0.6 之类的超广角，二维码会变得很小；对焦设成连续。
    const normalView = (stream: MediaStream) => {
      try {
        type ZoomTrack = { getCapabilities?: () => { zoom?: { min?: number; max?: number }; focusMode?: string[] }; applyConstraints?: (constraints: MediaTrackConstraints) => Promise<void> };
        const track = stream.getVideoTracks?.()[0] as unknown as ZoomTrack | undefined;
        const caps = track?.getCapabilities?.();
        const { min, max } = caps?.zoom ?? {};
        const set = (one: object) => void track?.applyConstraints?.({ advanced: [one] } as unknown as MediaTrackConstraints).catch(()=>{});
        if (typeof min === 'number') set({ zoom: Math.max(min, Math.min(typeof max === 'number' ? max : 1, 1)) });
        if (caps?.focusMode?.includes?.('continuous')) set({ focusMode: 'continuous' });
      } catch { /* zoom is optional */ }
    };

    // S350：「换镜头」在后镜头之间轮换，记住使用者选的那个。
    async function rotateLens() {
      if (!running || lensList.length < 2) return;
      const at = lensList.findIndex(lens => lens.deviceId === activeId);
      const target = lensList[(at + 1) % lensList.length]!;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({video:{deviceId:{exact:target.deviceId},...SHARP},audio:false});
        if (!running || document.hidden) { stop(stream); return; }
        const old = feed;
        feed = stream;
        old?.getTracks().forEach(track=>track.stop());
        activeId = target.deviceId;
        video.srcObject = stream;
        await video.play();
        if (!running) return;
        normalView(stream);
        rememberLens(target.deviceId);
      } catch { /* keep the current lens */ }
    }

    async function start() {
      if (document.hidden) return end();
      let first: MediaStream;
      try {
        first = await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},...SHARP},audio:false});
      } catch { return end(unavailable); }
      if (!running || document.hidden) {
        first.getTracks().forEach(track=>track.stop());
        return;
      }
      feed = first;
      let stream = first;
      let deviceId = first.getVideoTracks?.()[0]?.getSettings?.().deviceId ?? '';
      try {
        if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
          const devices = await navigator.mediaDevices.enumerateDevices();
          if (!running || document.hidden) { stop(feed); return; }
          const choice = chooseLens(devices);
          lensList = choice.rear;
          const saved = storedLens();
          const chosen = (saved ? lensList.find(lens => lens.deviceId === saved) : undefined) ?? choice.lens;
          if (chosen && chosen.deviceId !== deviceId) {
            const second = await navigator.mediaDevices.getUserMedia({video:{deviceId:{exact:chosen.deviceId},...SHARP},audio:false});
            if (!running || document.hidden) { stop(first); stop(second); return; }
            stop(first);
            stream = second;
            feed = second;
            deviceId = chosen.deviceId;
          }
        }
      } catch { /* enumeration unavailable or the exact device failed: keep the first stream */ }
      try {
        if (!running || document.hidden) { stop(feed); return; }
        activeId = deviceId;
        video.srcObject = stream;
        await video.play();
        if (!running) return;
        normalView(stream);
        rotate.current = lensList.length > 1 ? () => { void rotateLens(); } : null;
        setLenses(lensList.length > 1 ? lensList : []);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d',{willReadFrequently:true});
        if (!ctx) return end(unavailable);
        let close = false;
        const frame = () => {
          if (!running) return;
          if (document.hidden) return end();
          const w=video.videoWidth, h=video.videoHeight;
          const size = Math.min(w,h);
          if (size > 0 && video.readyState >= 2) {
            let result = '';
            try {
              // Take turns: the whole square, then its middle at full detail for a code further away.
              const area = close ? Math.round(size*.5) : size;
              close = !close;
              const out = Math.min(area,720);
              if (canvas.width !== out) canvas.width = canvas.height = out;
              ctx!.drawImage(video,(w-area)/2,(h-area)/2,area,area,0,0,out,out);
              result = decodeQR(ctx!.getImageData(0,0,out,out));
            } catch { /* A frame without a complete code is expected. */ }
            if (result) {
              const ticket = readTicket(result);
              end(ticket ? '' : invalid);
              if (ticket) onTicket.current(ticket);
              return;
            }
          }
          next = setTimeout(frame,150);
        };
        frame();
      } catch { end(unavailable); }
    }
    void start();
    return () => {
      running=false;
      rotate.current = null;
      clearTimeout(deadline);
      clearTimeout(next);
      feed?.getTracks().forEach(track=>track.stop());
      video.srcObject=null;
      document.removeEventListener('visibilitychange',hidden);
      window.removeEventListener('pagehide',leave);
    };
  },[live,disabled,invalid,timeout,unavailable]);

  return <div className="phone-scan">
    {!live && <button type="button" className="phone-scan-start" disabled={disabled}
      onClick={()=>{setError('');setLive(true);}}>{scan}</button>}
    {live && <>
      <video muted playsInline ref={preview} aria-label={scan} />
      <p>{hint}</p>
      {lenses.length > 1 && <button type="button" className="phone-scan-switch" onClick={()=>rotate.current?.()}>{switchCamera}</button>}
      <button type="button" className="phone-scan-cancel" onClick={()=>{setLenses([]);setLive(false);}}>{cancel}</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
