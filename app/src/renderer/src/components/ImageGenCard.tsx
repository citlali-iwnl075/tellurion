// S193 · 图片生成 (settings). The user picks MiniMax, Volcano Ark or OpenAI, a model and an API URL,
// and saves their own API Key. The key goes to the main process (encrypted there) and only a masked form comes back.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import {
  defaultImageModel,
  imageApiOrigin,
  imageModelsOf,
  isImageArkEndpointId,
  IMAGE_VENDOR_ORIGINS,
} from '../../../shared/imageGen/config';
import {
  imageGenBridge,
  type ImageGenBridge,
  type ImageGenPatch,
  type ImageGenStatus,
  type ImageVendor,
} from '@/lib/imageGen';

const VENDORS: ImageVendor[] = ['minimax', 'ark', 'openai'];
const ERRORS: Record<string, MessageKey> = {
  FORBIDDEN: 'imageGen.error.FORBIDDEN',
  INVALID: 'imageGen.error.INVALID',
  UNAVAILABLE: 'imageGen.error.UNAVAILABLE',
  CORRUPT: 'imageGen.error.CORRUPT',
  STORAGE: 'imageGen.error.STORAGE',
};

export function ImageGenCard() {
  const bridge = imageGenBridge();
  if (!bridge) return null;
  return <ImageGen bridge={bridge} />;
}

function ImageGen({ bridge }: { bridge: ImageGenBridge }) {
  const { t } = useI18n();
  const ids = { origin: useId(), model: useId(), endpoint: useId(), key: useId() };
  const [status, setStatus] = useState<ImageGenStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [originDraft, setOriginDraft] = useState('');
  const [endpointDraft, setEndpointDraft] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const fail = useCallback((code: string) => setError(t(ERRORS[code] ?? 'imageGen.failed')), [t]);

  const reload = useCallback(async () => {
    try {
      const r = await bridge.status();
      if (!alive.current) return;
      if (r.ok) {
        setStatus(r.data);
        const v = r.data.settings.vendor ?? 'minimax';
        setOriginDraft(r.data.settings.origin ?? IMAGE_VENDOR_ORIGINS[v][0]);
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
      <section className="card skills-card vg-card" aria-labelledby="settings-ig-title">
        <h2 className="s-card-title" id="settings-ig-title">
          {t('imageGen.title')}
        </h2>
        {error ? <p className="composer-error vg-error">{error}</p> : null}
      </section>
    );
  }

  const { settings, keys, encryption } = status;
  const vendor: ImageVendor = settings.vendor ?? 'minimax';
  const key = keys[vendor];
  const models = imageModelsOf(vendor);
  const ready = !!settings.model && !!settings.origin && key.set;
  const locked = busy || encryption === 'unavailable';
  const patch = (p: ImageGenPatch) => run(() => bridge.patch(p));

  const chooseVendor = (v: ImageVendor) => {
    if (v === vendor && settings.model) return;
    setReplacing(false);
    setKeyDraft('');
    void patch({ vendor: v, model: defaultImageModel(v), origin: IMAGE_VENDOR_ORIGINS[v][0], endpoint: null, enabled: false });
  };

  const saveKey = async () => {
    const value = keyDraft.trim();
    if (!value) return;
    if (await run(() => bridge.setKey(vendor, value))) {
      setKeyDraft('');
      setReplacing(false);
    }
  };

  const saveOrigin = () => {
    const value = originDraft.trim();
    const parsed = imageApiOrigin(value);
    if (!parsed || parsed.vendor !== vendor) {
      setError(t('imageGen.error.origin', { vendor: t(`imageGen.vendorName.${vendor}` as MessageKey) }));
      return;
    }
    if (parsed.origin === (settings.origin ?? '')) return;
    void patch({ origin: parsed.origin });
  };

  const chooseModel = (model: string) => {
    const parsed = imageApiOrigin(originDraft.trim());
    const origin = parsed && parsed.vendor === vendor ? parsed.origin : undefined;
    void patch(origin ? { vendor, model, origin } : { vendor, model });
  };

  const saveEndpoint = () => {
    const value = endpointDraft.trim();
    if (value === (settings.endpoint ?? '')) return;
    if (value && !isImageArkEndpointId(value)) return setError(t('imageGen.error.endpoint'));
    void patch({ endpoint: value || null });
  };

  return (
    <section className="card skills-card vg-card" aria-labelledby="settings-ig-title">
      <div className="s-card-head">
        <h2 className="s-card-title" id="settings-ig-title">
          {t('imageGen.title')}
        </h2>
        <button
          type="button"
          role="switch"
          aria-checked={settings.enabled}
          aria-label={t('imageGen.enable')}
          className={`dc-switch${settings.enabled ? ' on' : ''}`}
          disabled={locked || (!settings.enabled && !ready)}
          onClick={() => void patch({ enabled: !settings.enabled })}
        >
          <span />
        </button>
      </div>
      <p className="skills-hint">{t('imageGen.hint')}</p>
      {!settings.enabled && !ready && encryption === 'available' ? <p className="kb-note">{t('imageGen.needs')}</p> : null}
      {encryption === 'unavailable' ? <p className="composer-error vg-error">{t('imageGen.error.UNAVAILABLE')}</p> : null}
      {error ? (
        <p className="composer-error vg-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="vg-grid">
        <span className="vg-label">{t('imageGen.vendor')}</span>
        <div className="seg-group" role="radiogroup" aria-label={t('imageGen.vendor')}>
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
              {t(`imageGen.vendorName.${v}` as MessageKey)}
            </button>
          ))}
        </div>

        <label className="vg-label" htmlFor={ids.model}>
          {t('imageGen.model')}
        </label>
        <select
          id={ids.model}
          className="ps-model"
          value={settings.model ?? ''}
          disabled={locked}
          onChange={(e) => chooseModel(e.target.value)}
        >
          {settings.model ? null : <option value="">{t('imageGen.choose')}</option>}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label ?? m.id}
            </option>
          ))}
        </select>

        <label className="vg-label" htmlFor={ids.origin}>
          {t('imageGen.origin')}
        </label>
        <input
          id={ids.origin}
          className="modal-input vg-input"
          value={originDraft}
          maxLength={200}
          spellCheck={false}
          placeholder={IMAGE_VENDOR_ORIGINS[vendor][0]}
          disabled={locked}
          onChange={(e) => setOriginDraft(e.target.value)}
          onBlur={saveOrigin}
          onKeyDown={(e) => {
            if (e.key === 'Enter') saveOrigin();
          }}
        />

        {vendor === 'ark' ? (
          <>
            <label className="vg-label" htmlFor={ids.endpoint}>
              {t('imageGen.endpoint')}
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
          {t('imageGen.key')}
        </label>
        {key.set && !replacing ? (
          <div className="vg-key">
            <span className="pill ok">{t('imageGen.keySaved', { masked: key.masked ?? '••••' })}</span>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={() => setReplacing(true)}>
              {t('imageGen.replaceKey')}
            </button>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={() => void run(() => bridge.removeKey(vendor))}>
              {t('imageGen.removeKey')}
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
              placeholder={t('imageGen.keyPlaceholder', { vendor: t(`imageGen.vendorName.${vendor}` as MessageKey) })}
              disabled={locked}
              onChange={(e) => setKeyDraft(e.target.value)}
            />
            <button type="submit" className="btn sm" disabled={locked || keyDraft.trim().length < 8}>
              {t('imageGen.saveKey')}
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
                {t('imageGen.cancel')}
              </button>
            ) : null}
          </form>
        )}
      </div>
    </section>
  );
}
