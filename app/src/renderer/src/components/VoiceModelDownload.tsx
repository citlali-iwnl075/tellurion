/**
 * S275 (#107 收尾): 模型下载的共用小积木，给 VoiceModelCard（设定页）与 VoiceButton（缺模型弹窗）一起用。
 * 逻辑全部走 lib/stt.ts 的 useSttModelDownload（订阅 main 的 stt:modelStatus / stt:modelProgress）。
 */
import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import {
  settle,
  useSttModelDownload,
  STT_MODEL_SIZE_MB,
  type SttBridge,
  type SttModelDownloadStatus,
} from '@/lib/stt';

const KNOWN_MODEL_DOWNLOAD_ERRORS = ['NETWORK', 'HTTP', 'SIZE_MISMATCH', 'HASH_MISMATCH', 'STORAGE', 'BUSY'];

export function modelDownloadErrorKey(code: string | null): MessageKey {
  const c = code && KNOWN_MODEL_DOWNLOAD_ERRORS.includes(code) ? code : 'other';
  return `voiceModel.error.${c}` as MessageKey;
}

export function modelDownloadPercent(download: SttModelDownloadStatus | null): number {
  if (!download || download.state !== 'downloading' || !(download.totalBytes > 0)) return 0;
  return Math.max(0, Math.min(100, Math.floor((download.bytes / download.totalBytes) * 100)));
}

/** 按「下载模型」后的确认对话：写明大小与存放位置（App 自己的资料夹）。 */
export function ModelDownloadConfirm({ onConfirm, onClose }: { onConfirm: () => void; onClose: () => void }) {
  const { t } = useI18n();
  const titleId = useId();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal stt-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} className="modal-title">
          {t('voiceModel.confirmTitle')}
        </h2>
        <p className="stt-body">{t('voiceModel.confirmBody', { mb: STT_MODEL_SIZE_MB })}</p>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            {t('voiceModel.cancel')}
          </button>
          <button type="button" className="btn primary" onClick={onConfirm}>
            {t('voiceModel.confirmAction')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function ModelDownloadProgress({ download }: { download: SttModelDownloadStatus }) {
  const { t } = useI18n();
  const percent = modelDownloadPercent(download);
  return (
    <div className="stt-progress" role="status">
      <span>{t('voiceModel.percent', { percent })}</span>
      <progress value={percent} max={100} />
      {download.file ? <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{download.file}</span> : null}
    </div>
  );
}

export function ModelDownloadErrorText({ code }: { code: string | null }) {
  const { t } = useI18n();
  return (
    <p className="composer-error" role="alert">
      {t(modelDownloadErrorKey(code))}
    </p>
  );
}

/** 下载流程状态：确认中、忙碌、下载中、失败、开始／取消。两个入口共用同一套行为。 */
export function useModelDownloadFlow(bridge: SttBridge | null) {
  const download = useSttModelDownload(bridge);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const downloading = download?.state === 'downloading';
  const failed = download?.state === 'error' ? (download.error ?? 'other') : null;

  const start = () => {
    setConfirming(false);
    if (!bridge?.downloadModel) return;
    setBusy(true);
    void settle(() => bridge.downloadModel!()).then(() => setBusy(false));
  };
  const cancelDownload = () => {
    if (!bridge?.cancelDownloadModel) return;
    setBusy(true);
    void settle(() => bridge.cancelDownloadModel!()).then(() => setBusy(false));
  };
  const ask = () => setConfirming(true);
  const closeConfirm = () => setConfirming(false);

  return { download, confirming, ask, closeConfirm, busy, downloading, failed, start, cancelDownload };
}
