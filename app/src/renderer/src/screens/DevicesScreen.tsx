import { useState } from 'react';
import { PartnerBadge } from '@/components/Partner';
import { useI18n } from '@/i18n';
import { HOST_MACHINE } from '@/mock/data';
import { useAllPartners } from '@/lib/customPartners';
import { usePartners } from '@/lib/partnerSettings';
import { host } from '@/lib/host';
import { devicesBridge } from '@/lib/devices';
import { DevicePairing } from '@/components/DevicePairing';
import { RemoteViewer } from '@/components/RemoteViewer';
import { createDemoLink, type RemoteLink } from '@/lib/remoteView';

function DevicesComingSoon() {
  const { t } = useI18n();
  return (
    <div className="page-wrap">
      <div
        className="card"
        style={{
          padding: '32px 24px',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <h1 className="page-title" style={{ margin: 0 }}>
          {t('devices.title')}
        </h1>
        <div style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.6 }}>
          {t('devices.comingSoon')}
        </div>
      </div>
    </div>
  );
}

/** The real app: pairing once the service has it (remote screen and touchpad come later). */
function DevicesLive() {
  const { t } = useI18n();
  return (
    <div className="page-wrap">
      <div className="page-head">
        <h1 className="page-title">{t('devices.title')}</h1>
      </div>
      <div className="dp-live">
        <DevicePairing />
      </div>
    </div>
  );
}

export function DevicesScreen() {
  if (!host()) return <DevicesPreview />;
  return devicesBridge() ? <DevicesLive /> : <DevicesComingSoon />;
}

function DevicesPreview() {
  const { t } = useI18n();
  const partners = usePartners(useAllPartners());
  const watcher = partners.find((p) => p.status === 'working') ?? partners[0];
  const [onlyWindow, setOnlyWindow] = useState(true);
  // The phone's remote page against a pretend computer (?remoteView=1 opens it, for screenshots).
  const [link, setLink] = useState<RemoteLink | null>(() =>
    new URLSearchParams(location.search).get('remoteView') === '1' ? createDemoLink() : null,
  );

  return (
    <div className="page-wrap">
      <div className="page-head">
        <div>
          <h1 className="page-title">{t('devices.title')}</h1>
          <div style={{ fontSize: 12, color: 'var(--text-2)' }}>{t('devices.subtitle')}</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <span className="pill ok">{t('devices.tailscale', { ms: HOST_MACHINE.latencyMs })}</span>
          <span className="pill brand">{t('devices.cloudflare')}</span>
        </div>
      </div>

      <div className="dev-grid">
        <div className="card" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="sec-row" style={{ margin: 0 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                {t('devices.host.name', { name: HOST_MACHINE.name, role: t('devices.host.role') })}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
                {t('devices.host.spec', {
                  os: HOST_MACHINE.os,
                  gpu: HOST_MACHINE.gpu,
                  n: HOST_MACHINE.display,
                  resolution: HOST_MACHINE.resolution,
                })}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn sm">
                {t('devices.files')}
              </button>
              <button type="button" className="btn primary sm" onClick={() => setLink(createDemoLink())}>
                {t('devices.remoteOpen')}
              </button>
            </div>
          </div>

          <div className="screen-mock">
            <div className="host-banner">
              <span>{t('devices.live.viewing', { fps: HOST_MACHINE.fps })}</span>
              <span style={{ background: 'rgba(255,255,255,0.2)', padding: '1px 8px', borderRadius: 6 }}>
                {t('devices.disconnect')}
              </span>
            </div>
            <div className="remote-canvas">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="pill" style={{ background: 'rgba(255,255,255,0.1)', color: '#fff' }}>
                  {t('devices.canvas.display', { n: HOST_MACHINE.display })}
                </span>
                <span className="num" style={{ fontSize: 11, color: '#A6A8B8' }}>
                  {t('devices.canvas.codec', { ms: HOST_MACHINE.latencyMs })}
                </span>
              </div>
              <div className="sky-pill">
                {watcher ? <PartnerBadge partner={watcher} size="sm" /> : null}
                <span>{t('devices.live.pill', { name: watcher?.nickname ?? '' })}</span>
                <span style={{ padding: '2px 7px', borderRadius: 6, background: 'rgba(255,255,255,0.12)', fontSize: 11 }}>
                  {t('devices.live.interject')}
                </span>
                <span style={{ padding: '2px 7px', borderRadius: 6, background: 'rgba(255,105,97,0.28)', color: '#FF9E98', fontSize: 11 }}>
                  {t('devices.live.stop')}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8, fontSize: 11, color: '#A6A8B8' }}>
                <span style={{ marginLeft: 'auto' }}>{t('devices.canvas.takeover')}</span>
              </div>
            </div>
          </div>

          <div className="touchpad-box">
            <strong>{t('devices.touchpad.title')}</strong>
            <br />
            {t('devices.touchpad.desc')}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="card" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 11 }}>
            <div className="sec-row" style={{ margin: 0 }}>
              <span style={{ fontWeight: 700, fontSize: 14.5 }}>{t('devices.guard.title')}</span>
              <span className="pill ok">{t('devices.guard.on')}</span>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.55 }}>
              {t('devices.guard.desc1')}
              <strong>{t('devices.guard.sensitive')}</strong>
              {t('devices.guard.desc2')}
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '10px 12px',
                borderRadius: 10,
                background: 'var(--bg-subtle)',
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{t('devices.guard.onlyWindow')}</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{t('devices.guard.onlyWindowDesc')}</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={onlyWindow}
                aria-label={t('devices.guard.onlyWindow')}
                onClick={() => setOnlyWindow((v) => !v)}
                className={`dc-switch${onlyWindow ? ' on' : ''}`}
              >
                <span />
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <span className="pill">{t('devices.guard.defaultAction')}</span>
              <span className="pill">{t('devices.guard.emergency')}</span>
            </div>
          </div>

          <DevicePairing />
        </div>
      </div>
      {link ? <RemoteViewer link={link} hostName={HOST_MACHINE.name} onClose={() => setLink(null)} /> : null}
    </div>
  );
}
