import { useMemo } from 'react';
import encodeQR from 'qr';
import type { Locale } from '@/i18n';
import { formatTicket, type PairTicket } from '../../../shared/phone/ticket';

const qrLabels = {
  'zh-CN': ['手机配对二维码', '在手机「连电脑」里扫码，再核对两端的设备指纹。二维码会和配对码一起失效，请勿分享。'],
  'zh-TW': ['手機配對 QR 碼', '在手機「連電腦」裡掃碼，再核對兩端的裝置指紋。QR 碼會和配對碼一起失效，請勿分享。'],
  en: ['Phone pairing QR code', 'Scan under Connect to computer, then compare the device fingerprints. The QR code expires with the pairing code. Keep it private.'],
  ja: ['ペアリング用 QR コード', 'スマホの「パソコンに接続」で読み取り、両端末の指紋を照合してください。有効期限はペアリングコードと同じです。共有しないでください。'],
};

export function PairingQr({ticket,locale}:{ticket:PairTicket;locale:Locale}) {
  const value = formatTicket(ticket);
  const [label, hint] = qrLabels[locale];
  const qr = useMemo(() => {
    const matrix = encodeQR(value, 'raw', { ecc:'medium', border:4 });
    const path = matrix.map((row,y) => row.map((on,x) =>
      on ? 'M' + x + ' ' + y + 'h1v1h-1z' : '').join('')).join('');
    return {path, size:matrix.length};
  },[value]);
  return <div className="dp-qr">
    <svg role="img" aria-label={label} width={qr.size * 5} height={qr.size * 5}
      viewBox={'0 0 ' + qr.size + ' ' + qr.size} shapeRendering="crispEdges">
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={qr.path} fill="#000" />
    </svg>
    <p>{hint}</p>
  </div>;
}
