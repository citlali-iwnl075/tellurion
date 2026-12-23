import { PhoneLink } from './PhoneLink';
import { PhoneIdentity } from './PhoneIdentity';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import {
  deviceError,
  devicesBridge,
  groupedCode,
  mmss,
  shortFingerprint,
  useDevicePage,
  useSecondsLeft,
  type Device,
  type DeviceError,
  type Invitation,
} from '@/lib/devices';

const ERRORS: Record<DeviceError, MessageKey> = {
  conflict: 'devices.pairing.conflict',
  expired: 'devices.pairing.expired',
  offline: 'devices.pairing.offline',
  failed: 'devices.pairing.failed',
};

const offerWrite = {
  'zh-CN': '也允许这台手机发任务和审批',
  'zh-TW': '也允許這台手機發任務和審批',
  en: 'Also allow this phone to send tasks and decide approvals',
  ja: 'この端末にタスクの送信と承認も許可する',
};
const writeScope = {
  'zh-CN': '本次连接可新建会话、在所有团队发言、停止任务和查看最近查询的余额。取消勾选可只读查看进度和额度。频道文字需另行分享。',
  'zh-TW': '本次連線可新增對話、在所有團隊發言、停止任務和查看最近查詢的餘額。取消勾選可唯讀查看進度和額度。頻道文字需另行分享。',
  en: 'For this connection, also allow starting chats, posting in all teams, stopping tasks and viewing the last balance. Uncheck for progress and quotas only. Sharing messages is separate.',
  ja: '接続中は新規会話、全チームへの投稿、タスク停止、直近の残高表示も許可します。オフでは進捗と利用枠の閲覧のみです。メッセージの共有は別に設定します。',
};

export function DevicePairing() {
  const { t, locale } = useI18n();
  const { page, offset, readAt, error: readError, reload } = useDevicePage();
  // The plain code lives only here, for the invitation it was made for; leaving the page drops it.
  const [code, setCode] = useState<(Invitation & { at: number }) | null>(null);
  const [readOnlyInvite, setReadOnlyInvite] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DeviceError | null>(null);
  const [revoking, setRevoking] = useState<Device | null>(null);

  const invitation = page?.invitation ?? null;
  const pending = page?.pending ?? null;
  const [linkReady, setLinkReady] = useState(false);
  // A rebuilt credential closes the listener: remount the link so it reads the new state.
  const [linkRound, setLinkRound] = useState(0);
  const pendingCard = useRef<HTMLDivElement>(null);
  const [offscreen, setOffscreen] = useState(false);
  useEffect(() => {
    const card = pendingCard.current;
    setOffscreen(false);
    if (!card || typeof IntersectionObserver === 'undefined') return;
    // Even the bottom edge of a card counts as intersecting when the fingerprint is far above it.
    const threshold = 0.5;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry && entry.target === pendingCard.current) setOffscreen(!entry.isIntersecting || entry.intersectionRatio < threshold);
    }, { root: card.closest('.screen'), threshold });
    observer.observe(card);
    return () => observer.disconnect();
  }, [pending?.inviteId]);
  const showRequest = () => {
    pendingCard.current?.scrollIntoView({ block: 'center' });
    pendingCard.current?.focus({ preventScroll: true });
  };
  const shownCode = code && invitation && code.inviteId === invitation.inviteId ? code : null;
  // Drop it once a page read after it was made no longer has that invitation (expired, replaced, ended).
  useEffect(() => {
    if (code && readAt >= code.at && (!invitation || invitation.inviteId !== code.inviteId)) setCode(null);
  }, [code, invitation, readAt]);
  const left = useSecondsLeft(pending?.expiresAt ?? invitation?.expiresAt ?? null, offset);

  // One change at a time, never retried; whatever happens, read the page again.
  const change = async <T,>(run: () => Promise<{ ok: true; data: T } | { ok: false; code: string; status?: number }>, done?: (data: T) => void) => {
    setBusy(true);
    setError(null);
    try {
      const r = await run();
      if (r.ok) done?.(r.data);
      else setError(deviceError(r));
    } catch {
      setError('offline');
    } finally {
      setBusy(false);
      void reload();
    }
  };
  const bridge = devicesBridge();
  if (!bridge) return null;

  const canGenerate = !!bridge.phoneLink && linkReady && !!page && !busy && !readError && !pending;
  const generate = () => {
    if (!canGenerate) return;
    const at = Date.now();
    void change(() => bridge.createPairing(), (inv) => setCode({ ...inv, at }));
  };
  const decide = (allow: boolean) => {
    const inviteId = pending?.inviteId ?? invitation?.inviteId;
    if (!inviteId) return;
    void change(() => allow && pending && bridge.phoneLink
      ? bridge.decidePairing(inviteId, true, pending.fingerprint, readOnlyInvite !== inviteId)
      : bridge.decidePairing(inviteId, allow, allow ? (pending?.fingerprint ?? null) : null), () => setCode(null));
  };
  const revoke = (d: Device) => void change(() => bridge.revokeDevice(d.id, d.generation), () => setRevoking(null));
  const date = (ms: number) => new Date(ms).toLocaleDateString(locale, { year: 'numeric', month: 'numeric', day: 'numeric' });
  const shownError = error ?? readError;

  const pairing = pending ? (
    <div className="dp-pending" tabIndex={-1} ref={pendingCard} role="group" aria-label={t('devices.pairing.pendingTitle', { name: pending.name })}>
      <div className="dp-pending-head">
        <strong>{t('devices.pairing.pendingTitle', { name: pending.name })}</strong>
        <span className="pill">{t(`devices.pairing.platform.${pending.platform}` as MessageKey)}</span>
        {left !== null ? <span className="dp-left num">{t('devices.pairing.expiresIn', { time: mmss(left) })}</span> : null}
      </div>
      <div className="dp-fp mono" aria-label={t('devices.pairing.fingerprint')}>
        {shortFingerprint(pending.fingerprint)}
      </div>
      <p className="dp-note">{t('devices.pairing.compare')}</p>
      <details className="dp-full">
        <summary>{t('devices.pairing.fullFingerprint')}</summary>
        <code className="mono">{pending.fingerprint}</code>
      </details>
      {bridge.phoneLink && <>
        <label><input type="checkbox" checked={readOnlyInvite !== pending.inviteId} disabled={busy || left === 0}
          onChange={e => setReadOnlyInvite(e.target.checked ? null : pending.inviteId)} /> {offerWrite[locale]}</label>
        <p className="dp-note">{writeScope[locale]}</p>
      </>}
      <div className="dp-actions">
        <button type="button" className="btn primary sm" disabled={busy || left === 0} onClick={() => decide(true)}>
          {t('devices.pairing.allow')}
        </button>
        <button type="button" className="btn danger-soft sm" disabled={busy} onClick={() => decide(false)}>
          {t('devices.pairing.deny')}
        </button>
      </div>
    </div>
  ) : linkReady && invitation ? (
    <div className="dp-code-box">
      {shownCode && left !== 0 ? (
        <>
          <div className="dp-code num" aria-label={t('devices.pairing.codeLabel')}>
            {groupedCode(shownCode.code)}
          </div>
          <p className="dp-note">{t('devices.pairing.codeHint')}</p>
        </>
      ) : (
        <p className="dp-note">{t('devices.pairing.codeHidden')}</p>
      )}
      <div className="dp-actions">
        {left !== null ? <span className="dp-left num">{t('devices.pairing.expiresIn', { time: mmss(left) })}</span> : null}
        <button type="button" className="btn ghost sm" disabled={busy} onClick={() => decide(false)}>
          {t('devices.pairing.cancel')}
        </button>
      </div>
    </div>
  ) : null;

  return (
    <div className="card dp-card">
      {pending && offscreen && <div className="dp-jump">
        <button type="button" className="btn primary sm" onClick={showRequest}>{t('devices.pairing.jump')}</button>
      </div>}
      <div className="sec-row" style={{ margin: 0 }}>
        <span className="sec-title" style={{ margin: 0 }}>
          {t('devices.pairing.title')}
        </span>
        {!pending ? (
          <button type="button" className={`btn sm${invitation ? '' : ' primary'}`} disabled={!canGenerate} onClick={generate}>
            {invitation ? t('devices.pairing.regenerate') : t('devices.pairing.generate')}
          </button>
        ) : null}
      </div>
      {bridge.phoneLink ? (
        <><PhoneLink
          refreshKey={linkRound}
          run={bridge.phoneLink}
          locale={locale}
          devices={page?.items}
          pairing={pairing}
          onReady={setLinkReady}
          invitation={linkReady && !pending && shownCode && left !== null && left > 0 ? shownCode : null}
        />
        <PhoneIdentity refreshKey={linkReady} linked={linkReady} onChanged={() => setLinkRound((n) => n + 1)} /></>
      ) : <><p className="dp-note">{t('devices.pairing.scope')}</p>{pairing}</>}

      {shownError ? (
        <p className="composer-error dp-error" role="alert">
          {t(ERRORS[shownError])}
        </p>
      ) : null}

      <div className="dp-list-title">{t('devices.pairing.listTitle')}</div>
      {page && page.items.length === 0 ? <p className="dp-note">{t('devices.pairing.empty')}</p> : null}
      {page?.items.map((d) => (
        <div key={d.id} className="dp-row">
          <div className="dp-row-main">
            <div className="dp-name">{d.name}</div>
            <div className="dp-sub">
              {t(`devices.pairing.platform.${d.platform}` as MessageKey)} · {t('devices.pairing.pairedAt', { date: date(d.pairedAt) })} ·{' '}
              <span className="mono">{shortFingerprint(d.fingerprint)}</span>
            </div>
          </div>
          {revoking?.id === d.id ? null : (
            <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setRevoking(d)}>
              {t('devices.pairing.revoke')}
            </button>
          )}
          {revoking?.id === d.id ? (
            <div className="dp-confirm" role="alertdialog" aria-label={t('devices.pairing.revokeConfirm', { name: d.name })}>
              <strong>{t('devices.pairing.revokeConfirm', { name: d.name })}</strong>
              <p className="dp-note">{t('devices.pairing.revokeDesc', { fp: shortFingerprint(d.fingerprint) })}</p>
              <div className="dp-actions">
                <button type="button" className="btn danger sm" disabled={busy} onClick={() => revoke(d)}>
                  {t('devices.pairing.revokeDo')}
                </button>
                <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setRevoking(null)}>
                  {t('devices.pairing.cancel')}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
