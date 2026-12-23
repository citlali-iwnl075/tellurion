import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { ApiBrand, Partner as WirePartner } from '../../../../../protocol/index';
import {
  BRAND_PRESETS,
  createCustomPartner,
  deleteCustomPartner,
  presetOf,
  toPartner,
  updateCustomPartner,
  type Failure,
  type PartnerForm,
} from '@/lib/customPartners';
import { providerBridge, type ApiConnectionResult } from '@/lib/providers';
import { PartnerBadge } from './Partner';

/** http is only for this computer (Ollama, LM Studio…); everything else must be https. */
export function isLocalUrl(url: string) {
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url.trim());
}
function urlProblem(url: string): 'empty' | 'https' | null {
  const u = url.trim();
  if (!u) return 'empty';
  if (/^https:\/\/[^\s/?#@\\]+(\/[^\s?#\\]*)?$/i.test(u) || isLocalUrl(u)) return null;
  return 'https';
}
const clean = (url: string) => url.trim().replace(/\/+$/, '');

/** Which message a failed save / delete shows. 409 without a known code = the partner is still working. */
function failureKey(r: Failure, fallback: MessageKey, busy: MessageKey): MessageKey {
  if (r.code === 'REVISION_CONFLICT') return 'customPartner.error.changed';
  if (r.code === 'REQUEST_ID_REUSED') return fallback;
  if (r.status === 409) return busy;
  return fallback;
}

const TEST_ERRORS = ['DISPATCH_OFF', 'AUTH', 'TIMEOUT', 'RATE_LIMITED', 'NOT_FOUND', 'NEED_MODEL', 'BAD_URL', 'BAD_FORMAT', 'NETWORK'];

/** Add a custom API partner, or edit / delete one (record given). */
export function CustomPartnerDialog({ record, onClose }: { record?: WirePartner; onClose: () => void }) {
  const { t } = useI18n();
  const editing = !!record;
  const [brand, setBrand] = useState<ApiBrand>(record?.brand ?? 'moonshot');
  const preset = presetOf(brand);
  const [name, setName] = useState(record?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(record?.baseUrl ?? preset.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState<string[]>(record?.models ?? []);
  const [defaultModel, setDefaultModel] = useState(record?.model ?? '');
  const [modelInput, setModelInput] = useState('');
  // Thinking on by default for a known vendor; off for「自己填」until the user says it works.
  const [thinking, setThinking] = useState(record ? (record.efforts ?? []).length > 0 : brand !== 'custom');
  // Model picks: what the service listed after a test, else the vendor's common models.
  const [found, setFound] = useState<string[]>(() => (record ? [] : preset.models));
  const [foundFromService, setFoundFromService] = useState(false);
  const [test, setTest] = useState<null | { busy: true } | { ok: true; result: ApiConnectionResult } | { ok: false; code: string }>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const req = useRef<{ key: string; id: string } | null>(null);
  // One delete request id for every retry of the same delete.
  const deleteReq = useRef<string | null>(null);
  // Bumped whenever the address, key or models change: an older test result no longer applies.
  const testSeq = useRef(0);
  const titleId = useId();
  const ids = { name: useId(), url: useId(), key: useId(), model: useId(), def: useId() };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const dropTest = () => {
    testSeq.current++;
    setTest(null);
  };
  /** A different address is a different service: the typed key and the listed models stay behind. */
  const changeUrl = (next: string, common: string[]) => {
    if (clean(next) !== clean(baseUrl)) {
      setApiKey('');
      setFound(common.filter((m) => !models.includes(m)));
      setFoundFromService(false);
    }
    setBaseUrl(next);
    dropTest();
  };

  const pickBrand = (b: ApiBrand) => {
    const next = presetOf(b);
    // Keep what the user typed; only replace the address when it was the old preset's.
    if (!baseUrl.trim() || baseUrl === preset.baseUrl) changeUrl(next.baseUrl, next.models);
    else if (!foundFromService) setFound(next.models.filter((m) => !models.includes(m)));
    if (!record) setThinking(b !== 'custom');
    setBrand(b);
  };

  const url = clean(baseUrl);
  const urlChanged = editing && url !== record!.baseUrl;
  const local = isLocalUrl(url);
  // A changed address never reuses the old key (protocol): ask for it again.
  const keyNeeded = !local && (!editing || urlChanged) && !apiKey.trim();
  const problem = urlProblem(baseUrl);
  const effectiveDefault = models.includes(defaultModel) ? defaultModel : (models[0] ?? '');
  const shownName = name.trim() || t(`customPartner.brand.${brand}` as MessageKey);
  const canSave = !busy && !problem && models.length > 0 && !keyNeeded;

  const addModel = (m: string) => {
    const v = m.trim();
    if (!v || models.includes(v) || models.length >= 256) return;
    setModels((cur) => [...cur, v]);
  };
  const removeModel = (m: string) => {
    setModels((cur) => cur.filter((x) => x !== m));
    dropTest();
  };

  const runTest = async () => {
    const pb = providerBridge();
    if (!pb?.testConnection || problem) return;
    const seq = ++testSeq.current;
    setTest({ busy: true });
    const r = await pb.testConnection({
      baseUrl: url,
      ...(effectiveDefault ? { model: effectiveDefault } : {}),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : editing && !urlChanged ? { partnerId: record!.id } : {}),
    });
    // Address, key or models changed while it ran: this answer is about something else.
    if (seq !== testSeq.current) return;
    if (r.ok) {
      setTest({ ok: true, result: r.data });
      if (r.data.via === 'models' && r.data.models.length) {
        setFound(r.data.models.filter((m) => !models.includes(m)));
        setFoundFromService(true);
      }
      if (r.data.via === 'chat' && r.data.models[0]) addModel(r.data.models[0]);
    } else setTest({ ok: false, code: r.code });
  };

  const save = async () => {
    if (!canSave) return;
    const form: PartnerForm = {
      name: shownName,
      brand,
      baseUrl: url,
      models,
      defaultModel: effectiveDefault,
      efforts: thinking ? preset.efforts : [],
      apiKey: apiKey.trim() || null,
    };
    // Same request id while retrying the same thing: the service applies it once.
    const key = JSON.stringify({ ...form, apiKey: null });
    if (req.current?.key !== key) req.current = { key, id: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    const r = record ? await updateCustomPartner(record, form, req.current.id) : await createCustomPartner(form, req.current.id);
    setBusy(false);
    if (!r.ok) {
      if (r.code === 'REQUEST_ID_REUSED') req.current = null;
      return setError(t(failureKey(r, 'customPartner.error.save', 'customPartner.error.busyEdit')));
    }
    if (!r.keySaved) return setError(t('customPartner.error.key'));
    onClose();
  };

  const remove = async () => {
    if (!record) return;
    setBusy(true);
    setError(null);
    deleteReq.current ??= crypto.randomUUID();
    const r = await deleteCustomPartner(record, deleteReq.current);
    setBusy(false);
    if (!r.ok) {
      if (r.code === 'REQUEST_ID_REUSED') deleteReq.current = null;
      return setError(t(failureKey(r, 'customPartner.error.delete', 'customPartner.error.busy')));
    }
    onClose();
  };

  const preview = toPartner({ id: 'custom-preview', name: shownName, provider: brand, avatar: brand, model: null, effort: null, brand, kind: 'api' });

  // At the document root, so no settings card can stack it under the in-app pet.
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="modal cp-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id={titleId} className="modal-title">
          {editing ? t('customPartner.editTitle', { name: record!.name }) : t('customPartner.title')}
        </h2>

        <div className="modal-label">{t('customPartner.service')}</div>
        <div className="cp-brands" role="radiogroup" aria-label={t('customPartner.service')}>
          {BRAND_PRESETS.map((p) => {
            const label = t(`customPartner.brand.${p.brand}` as MessageKey);
            return (
              <button
                key={p.brand}
                type="button"
                role="radio"
                aria-checked={brand === p.brand}
                className={`cp-brand${brand === p.brand ? ' active' : ''}`}
                onClick={() => pickBrand(p.brand)}
              >
                <PartnerBadge partner={toPartner({ id: `custom-${p.brand}`, name: label, provider: p.brand, avatar: p.brand, model: null, effort: null, brand: p.brand, kind: 'api' })} />
                {label}
              </button>
            );
          })}
        </div>

        <div className="cp-grid">
          <label className="modal-label cp-name-label" htmlFor={ids.name}>
            {t('customPartner.name')}
            <PartnerBadge partner={preview} />
          </label>
          <div>
            <input
              id={ids.name}
              className="modal-input"
              value={name}
              maxLength={100}
              placeholder={t(`customPartner.brand.${brand}` as MessageKey)}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <label className="modal-label" htmlFor={ids.url}>
            {t('customPartner.url')}
          </label>
          <div>
            <input
              id={ids.url}
              className="modal-input"
              value={baseUrl}
              maxLength={2048}
              spellCheck={false}
              placeholder="https://example.com/v1"
              onChange={(e) => changeUrl(e.target.value, foundFromService ? preset.models : found)}
            />
            {problem === 'https' ? <div className="cp-hint warn">{t('customPartner.urlHttps')}</div> : null}
          </div>

          <label className="modal-label" htmlFor={ids.key}>
            {t('customPartner.keyLabel')}
          </label>
          <div>
            <input
              id={ids.key}
              className="modal-input"
              type="password"
              autoComplete="off"
              value={apiKey}
              placeholder={editing && !urlChanged ? t('customPartner.keyKept') : local ? t('customPartner.keyOptional') : 'sk-…'}
              onChange={(e) => {
                setApiKey(e.target.value);
                dropTest();
              }}
            />
            {urlChanged && !local ? <div className="cp-hint">{t('customPartner.keyAgain')}</div> : null}
          </div>

          <label className="modal-label" htmlFor={ids.model}>
            {t('customPartner.models')}
          </label>
          <div className="cp-models">
            {models.length ? (
              <ul className="cp-chips" aria-label={t('customPartner.models')}>
                {models.map((m) => (
                  <li key={m} className="cp-chip">
                    <span>{m}</span>
                    <button type="button" aria-label={t('customPartner.removeModel', { model: m })} onClick={() => removeModel(m)}>
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="cp-row">
              <input
                id={ids.model}
                className="modal-input"
                value={modelInput}
                maxLength={256}
                spellCheck={false}
                placeholder={t('customPartner.modelPlaceholder')}
                onChange={(e) => setModelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    addModel(modelInput);
                    setModelInput('');
                    dropTest();
                  }
                }}
              />
              <button type="button" className="btn sm" disabled={!modelInput.trim()} onClick={() => (addModel(modelInput), setModelInput(''), dropTest())}>
                {t('customPartner.addModel')}
              </button>
            </div>
            <div className="cp-row">
              <button type="button" className="btn sm" disabled={!!problem || (test !== null && 'busy' in test) || !providerBridge()?.testConnection} onClick={() => void runTest()}>
                {t('customPartner.test')}
              </button>
              <span className="cp-hint">{t('customPartner.testCost')}</span>
            </div>
            {test && !('busy' in test) ? (
              test.ok ? (
                <div className="cp-hint ok" role="status">
                  {test.result.via === 'chat'
                    ? t('customPartner.testChat', { model: test.result.models[0] ?? effectiveDefault })
                    : t('customPartner.testModels', { count: test.result.models.length })}
                </div>
              ) : (
                <div className="cp-hint warn" role="alert">
                  {t(`customPartner.testError.${TEST_ERRORS.includes(test.code) ? test.code : 'other'}` as MessageKey)}
                </div>
              )
            ) : null}
            {found.length ? (
              <div className="cp-found" role="group" aria-label={t(foundFromService ? 'customPartner.found' : 'customPartner.common')}>
                <span className="cp-hint">{t(foundFromService ? 'customPartner.found' : 'customPartner.common')}</span>
                {found.slice(0, 60).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className="cp-chip add"
                    onClick={() => {
                      addModel(m);
                      setFound((cur) => cur.filter((x) => x !== m));
                    }}
                  >
                    + {m}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {models.length > 1 ? (
            <>
              <label className="modal-label" htmlFor={ids.def}>
                {t('customPartner.defaultModel')}
              </label>
              <select id={ids.def} className="ps-model" value={effectiveDefault} onChange={(e) => setDefaultModel(e.target.value)}>
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </>
          ) : null}

          <span className="modal-label">{t('customPartner.thinking')}</span>
          <label className="cp-check">
            <input type="checkbox" checked={thinking} onChange={(e) => setThinking(e.target.checked)} />
            {t('customPartner.thinkingSend', { levels: preset.efforts.join(' / ') })}
          </label>
        </div>

        {confirmDelete ? (
          <div className="cp-confirm" role="alertdialog" aria-label={t('customPartner.delete')}>
            <span>{t('customPartner.deleteConfirm', { name: record!.name })}</span>
            <div className="modal-actions">
              {error ? (
                <span className="composer-error" role="alert">
                  {error}
                </span>
              ) : null}
              <button type="button" className="btn sm" onClick={() => setConfirmDelete(false)}>
                {t('common.cancel')}
              </button>
              <button type="button" className="btn danger-soft sm" disabled={busy} onClick={() => void remove()}>
                {t('customPartner.delete')}
              </button>
            </div>
          </div>
        ) : (
          <div className="modal-actions">
            {editing ? (
              <button type="button" className="btn ghost sm cp-delete" onClick={() => (setError(null), setConfirmDelete(true))}>
                {t('customPartner.delete')}
              </button>
            ) : null}
            {error ? (
              <span className="composer-error" role="alert">
                {error}
              </span>
            ) : null}
            <button type="button" className="btn sm" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn primary sm" disabled={!canSave}>
              {editing ? t('customPartner.save') : t('customPartner.create')}
            </button>
          </div>
        )}
      </form>
    </div>,
    document.body,
  );
}
