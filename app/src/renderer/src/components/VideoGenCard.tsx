// 第 8 批 · 视频生成 (settings). The user picks MiniMax or Volcano Ark, a region and a model, and saves
// their own API key. The key goes to the main process (encrypted there) and only a masked form comes back.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { defaultVideoModel, isArkEndpointId, videoModelsOf } from '../../../shared/videoGen/config';
import { VIDEO_REGIONS, videoGenBridge, type VideoGenBridge, type VideoGenPatch, type VideoGenStatus, type VideoJobView, type VideoVendor } from '@/lib/videoGen';
import { UpdreamSection } from '@/components/UpdreamSection';

const VENDORS: VideoVendor[] = ['minimax', 'ark'];
const ERRORS: Record<string, MessageKey> = {
  INVALID: 'videoGen.error.INVALID',
  UNAVAILABLE: 'videoGen.error.UNAVAILABLE',
  CORRUPT: 'videoGen.error.CORRUPT',
};

export function VideoGenCard() {
  const bridge = videoGenBridge();
  if (!bridge) return null;
  return <VideoGen bridge={bridge} />;
}

function VideoGen({ bridge }: { bridge: VideoGenBridge }) {
  const { t } = useI18n();
  const ids = { region: useId(), model: useId(), endpoint: useId(), key: useId() };
  const [status, setStatus] = useState<VideoGenStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [endpointDraft, setEndpointDraft] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const fail = useCallback((code: string) => setError(t(ERRORS[code] ?? 'videoGen.failed')), [t]);

  const reload = useCallback(async () => {
    try {
      const r = await bridge.status();
      if (!alive.current) return;
      if (r.ok) {
        setStatus(r.data);
        setEndpointDraft(r.data.settings.endpoint ?? '');
      } else fail(r.code);
    } catch {
      if (alive.current) fail('ERROR');
    }
  }, [bridge, fail]);
  useEffect(() => void reload(), [reload]);

  const run = async (action: () => Promise<{ ok: boolean; code?: string }>) => {
    setBusy(true);
    setError(null);
    let ok = false;
    try {
      const r = await action();
      ok = r.ok;
      if (alive.current && !r.ok) fail(r.code ?? 'ERROR');
    } catch {
      if (alive.current) fail('ERROR');
    }
    if (!alive.current) return false;
    setBusy(false);
    await reload();
    return ok;
  };

  if (!status) {
    return (
      <section className="card skills-card vg-card" aria-labelledby="settings-vg-title">
        <h2 className="s-card-title" id="settings-vg-title">
          {t('videoGen.title')}
        </h2>
        {error ? <p className="composer-error vg-error">{error}</p> : null}
      </section>
    );
  }

  const { settings, keys, encryption } = status;
  const vendor: VideoVendor = settings.vendor ?? 'minimax';
  const key = keys[vendor];
  const models = videoModelsOf(vendor);
  const ready = !!settings.model && !!settings.origin && key.set;
  const locked = busy || encryption === 'unavailable';
  const patch = (p: VideoGenPatch) => run(() => bridge.patch(p));

  const chooseVendor = (v: VideoVendor) => {
    if (v === vendor && settings.model) return;
    setReplacing(false);
    setKeyDraft('');
    void patch({ vendor: v, model: defaultVideoModel(v), origin: VIDEO_REGIONS[v][0].origin, endpoint: null, enabled: false });
  };

  const saveKey = async () => {
    const value = keyDraft.trim();
    if (!value) return;
    if (await run(() => bridge.setKey(vendor, value))) {
      setKeyDraft('');
      setReplacing(false);
    }
  };

  const saveEndpoint = () => {
    const value = endpointDraft.trim();
    if (value === (settings.endpoint ?? '')) return;
    if (value && !isArkEndpointId(value)) return setError(t('videoGen.error.endpoint'));
    void patch({ endpoint: value || null });
  };

  return (
    <section className="card skills-card vg-card" aria-labelledby="settings-vg-title">
      <div className="s-card-head">
        <h2 className="s-card-title" id="settings-vg-title">
          {t('videoGen.title')}
        </h2>
        <button
          type="button"
          role="switch"
          aria-checked={settings.enabled}
          aria-label={t('videoGen.enable')}
          className={`dc-switch${settings.enabled ? ' on' : ''}`}
          disabled={locked || (!settings.enabled && !ready)}
          onClick={() => void patch({ enabled: !settings.enabled })}
        >
          <span />
        </button>
      </div>
      <p className="skills-hint">{t('videoGen.hint')}</p>
      {!settings.enabled && !ready && encryption === 'available' ? <p className="kb-note">{t('videoGen.needs')}</p> : null}
      {encryption === 'unavailable' ? <p className="composer-error vg-error">{t('videoGen.error.UNAVAILABLE')}</p> : null}
      {error ? (
        <p className="composer-error vg-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="vg-grid">
        <span className="vg-label">{t('videoGen.vendor')}</span>
        <div className="seg-group" role="radiogroup" aria-label={t('videoGen.vendor')}>
          {VENDORS.map((v) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={vendor === v}
              className={`seg${vendor === v ? ' active' : ''}`}
              disabled={locked}
              onClick={() => chooseVendor(v)}
            >
              {t(`videoGen.vendorName.${v}` as MessageKey)}
            </button>
          ))}
        </div>

        <label className="vg-label" htmlFor={ids.region}>
          {t('videoGen.region')}
        </label>
        <select
          id={ids.region}
          className="ps-model"
          value={settings.origin ?? ''}
          disabled={locked}
          onChange={(e) => void patch({ vendor, origin: e.target.value })}
        >
          {settings.origin ? null : <option value="">{t('videoGen.choose')}</option>}
          {VIDEO_REGIONS[vendor].map((r) => (
            <option key={r.origin} value={r.origin}>
              {t(`videoGen.regionName.${vendor}.${r.region}` as MessageKey)}
            </option>
          ))}
        </select>

        <label className="vg-label" htmlFor={ids.model}>
          {t('videoGen.model')}
        </label>
        <select
          id={ids.model}
          className="ps-model"
          value={settings.model ?? ''}
          disabled={locked}
          onChange={(e) => void patch({ vendor, model: e.target.value })}
        >
          {settings.model ? null : <option value="">{t('videoGen.choose')}</option>}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label ?? m.id}
            </option>
          ))}
        </select>

        {vendor === 'ark' ? (
          <>
            <label className="vg-label" htmlFor={ids.endpoint}>
              {t('videoGen.endpoint')}
            </label>
            <input
              id={ids.endpoint}
              className="modal-input vg-input"
              value={endpointDraft}
              maxLength={80}
              placeholder="ep-…"
              disabled={locked}
              onChange={(e) => setEndpointDraft(e.target.value)}
              onBlur={saveEndpoint}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveEndpoint();
              }}
            />
          </>
        ) : null}

        <label className="vg-label" htmlFor={ids.key}>
          {t('videoGen.key')}
        </label>
        {key.set && !replacing ? (
          <div className="vg-key">
            <span className="pill ok">{t('videoGen.keySaved', { masked: key.masked ?? '••••' })}</span>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={() => setReplacing(true)}>
              {t('videoGen.replaceKey')}
            </button>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={() => void run(() => bridge.removeKey(vendor))}>
              {t('videoGen.removeKey')}
            </button>
          </div>
        ) : (
          <form
            className="vg-key"
            onSubmit={(e) => {
              e.preventDefault();
              void saveKey();
            }}
          >
            <input
              id={ids.key}
              className="modal-input vg-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={keyDraft}
              maxLength={512}
              placeholder={t('videoGen.keyPlaceholder', { vendor: t(`videoGen.vendorName.${vendor}` as MessageKey) })}
              disabled={locked}
              onChange={(e) => setKeyDraft(e.target.value)}
            />
            <button type="submit" className="btn sm" disabled={locked || keyDraft.trim().length < 8}>
              {t('videoGen.saveKey')}
            </button>
            {replacing ? (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => {
                  setReplacing(false);
                  setKeyDraft('');
                }}
              >
                {t('videoGen.cancel')}
              </button>
            ) : null}
          </form>
        )}
      </div>
      <VideoJobs bridge={bridge} />
      <UpdreamSection />
    </section>
  );
}

/** S416: what partners had generated. Refreshes itself while something is on its way. */
function VideoJobs({ bridge }: { bridge: VideoGenBridge }) {
  const { t, locale } = useI18n();
  const [jobs, setJobs] = useState<VideoJobView[]>([]);
  const [missing, setMissing] = useState<string | null>(null);
  const active = jobs.some((j) => j.state === 'generating' || j.state === 'waiting_for_approval');
  useEffect(() => {
    if (!bridge.jobs) return;
    let alive = true;
    const read = () => void bridge.jobs!().then((r) => { if (alive && r.ok) setJobs(r.data); }, () => undefined);
    read();
    const timer = setInterval(read, active ? 5000 : 30000);
    return () => { alive = false; clearInterval(timer); };
  }, [bridge, active]);
  if (jobs.length === 0) return null;
  const when = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const show = async (id: string) => {
    const r = await bridge.showJob?.(id).catch(() => null);
    setMissing(r?.ok ? null : id);
  };
  return (
    <div className="vg-jobs">
      <h3 className="vg-label">{t('videoGen.jobs')}</h3>
      <ul>
        {jobs.map((j) => (
          <li key={j.id}>
            <span className="vg-job-prompt" title={j.prompt}>{j.prompt}</span>
            <span className="vg-job-meta">{when.format(j.at)} · {t(`videoGen.job.${j.state}` as MessageKey)}</span>
            {j.state === 'done' ? (
              <button type="button" className="btn ghost sm" onClick={() => void show(j.id)}>{t('videoGen.showJob')}</button>
            ) : null}
            {j.check ? <span className="vg-job-check">{t('videoGen.jobCheck')}</span> : null}
            {missing === j.id ? <span className="composer-error" role="alert">{t('videoGen.jobMissing')}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
