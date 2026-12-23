/**
 * S270 (#107): 设定页的「语音模型」卡。
 * 没找到模型时显示模型名称、大小、来源网址与「下载模型」按钮（按下前先确认，写明大小）；
 * 下载中显示进度、可取消；失败可重试；下载目标固定在 App 自己的资料夹（<userData>/stt/models）。
 * S275: 下载流程的小积木抽到 VoiceModelDownload.tsx，跟 VoiceButton 的缺模型弹窗共用。
 */
import { useI18n } from '@/i18n';
import {
  sttBridge,
  useSttStatus,
  STT_MODEL_NAME,
  STT_MODEL_SIZE_MB,
  STT_MODEL_SOURCE_URL,
} from '@/lib/stt';
import {
  ModelDownloadConfirm,
  ModelDownloadErrorText,
  ModelDownloadProgress,
  useModelDownloadFlow,
} from './VoiceModelDownload';

export function VoiceModelCard() {
  const { t } = useI18n();
  const bridge = sttBridge();
  const { status } = useSttStatus(bridge);
  const flow = useModelDownloadFlow(bridge);

  if (!bridge) return null;

  const found = status?.modelFound === true;

  return (
    <div className="card s-card" data-testid="voice-model-card">
      <div className="s-card-head">
        <span className="s-card-title">{t('voiceModel.title')}</span>
        {found ? <span className="pill ok">{t('voiceModel.foundBadge')}</span> : null}
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('voiceModel.desc')}</div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'auto 1fr',
          gap: '6px 12px',
          padding: '10px 12px',
          borderRadius: 10,
          border: '1px solid var(--border)',
          fontSize: 12.5,
          alignItems: 'baseline',
        }}
      >
        <span style={{ color: 'var(--text-2)' }}>{t('voiceModel.modelLabel')}</span>
        <span>{STT_MODEL_NAME}</span>
        <span style={{ color: 'var(--text-2)' }}>{t('voiceModel.sizeLabel')}</span>
        <span>{t('voiceModel.size', { mb: STT_MODEL_SIZE_MB })}</span>
        <span style={{ color: 'var(--text-2)' }}>{t('voiceModel.sourceLabel')}</span>
        <a href={STT_MODEL_SOURCE_URL} target="_blank" rel="noreferrer" style={{ color: 'var(--brand)', wordBreak: 'break-all' }}>
          {STT_MODEL_SOURCE_URL}
        </a>
      </div>
      {flow.downloading && flow.download ? <ModelDownloadProgress download={flow.download} /> : null}
      {flow.failed && !flow.downloading ? <ModelDownloadErrorText code={flow.failed} /> : null}
      <div className="modal-actions" style={{ justifyContent: 'flex-start' }}>
        {flow.downloading ? (
          <button type="button" className="btn" disabled={flow.busy} onClick={flow.cancelDownload}>
            {t('voiceModel.cancelDownload')}
          </button>
        ) : flow.failed ? (
          <button type="button" className="btn primary" disabled={flow.busy || !bridge.downloadModel} onClick={flow.start}>
            {t('voiceModel.retry')}
          </button>
        ) : found ? (
          <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('voiceModel.found')}</span>
        ) : (
          <>
            <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>{t('voiceModel.missing')}</span>
            <button
              type="button"
              className="btn primary"
              disabled={flow.busy || !bridge.downloadModel}
              onClick={flow.ask}
            >
              {t('voiceModel.download')}
            </button>
          </>
        )}
      </div>
      {flow.confirming ? <ModelDownloadConfirm onConfirm={flow.start} onClose={flow.closeConfirm} /> : null}
    </div>
  );
}
