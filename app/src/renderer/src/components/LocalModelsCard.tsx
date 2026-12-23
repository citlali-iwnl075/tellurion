/**
 * S464: Settings → Local model. One click installs everything (assistant model, dictation and engine);
 * there is nothing to configure. The state comes from main (protocol/local-models.md).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LocalState, ModelError, ModelId } from '../../../shared/localModels';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { gb, isWorking, localModelsBridge, localPercent, memoryGb, useLocalModels } from '@/lib/localModels';
import '@/styles/localModels.css';

type Model = LocalState['models'][number];

// Keyed by plain id so a model added to the catalog first simply shows no description.
const TRAIT: Partial<Record<string, MessageKey>> = {
  'nanbeige-4.3-3b': 'localModel.trait.nanbeige',
  'gemma-4-e2b': 'localModel.trait.e2b',
  'gemma-4-e4b': 'localModel.trait.e4b',
  'gemma-4-12b': 'localModel.trait.12b',
};

function RemoveDialog({ model, onConfirm, onClose }: { model: Model; onConfirm: () => void; onClose: () => void }) {
  const { t } = useI18n();
  const titleId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal stt-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} className="modal-title">{t('localModel.remove.title', { name: model.name })}</h2>
        <p className="stt-body">{t('localModel.remove.body')}</p>
        <div className="modal-actions">
          <button type="button" className="btn" ref={cancel} onClick={onClose}>{t('localModel.remove.keep')}</button>
          <button type="button" className="btn danger" onClick={onConfirm}>{t('localModel.remove.confirm')}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function LocalModelsCard() {
  const { t } = useI18n();
  const bridge = localModelsBridge();
  const { state, problem, busy, reload, download, cancel, remove, move } = useLocalModels(bridge);
  const [removing, setRemoving] = useState<ModelId | null>(null);
  if (!bridge) return null;

  const errorText = (code: ModelError) => t(`localModel.error.${code}`);
  const intro = (
    <>
      <div className="s-card-head"><span id="settings-local-model-title" className="s-card-title">{t('localModel.title')}</span></div>
      <p className="lm-intro">{t('localModel.intro')}</p>
    </>
  );
  if (!state) {
    return (
      <div className="card s-card lm-card">
        {intro}
        {problem ? (
          <div className="lm-foot">
            <p role="alert" className="lm-error">{errorText(problem)}</p>
            {problem !== 'UNSUPPORTED' && (
              <button type="button" className="btn sm" disabled={busy} onClick={() => void reload()}>{t('localModel.retry')}</button>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  const main = state.models.find(m => m.id === state.active)
    ?? state.models.find(m => m.recommended) ?? state.models[0];
  const others = state.models.filter(m => m !== main);
  const working = isWorking(state);
  const locked = busy || working;
  const active = main?.id === state.active;
  const ready = active && state.phase === 'ready';
  const failure = problem ?? (state.phase === 'error' ? state.error ?? 'ENGINE' : null);
  const percent = localPercent(state);
  const memory = [
    state.gpu,
    state.vramBytes > 0 ? t('localModel.vram', { gb: memoryGb(state.vramBytes) }) : '',
    state.ramBytes > 0 ? t('localModel.ram', { gb: memoryGb(state.ramBytes) }) : '',
  ].filter(Boolean).join(' · ');

  const facts = (m: Model) => (
    <span className="lm-facts">
      {m.downloadBytes > 0 && !(m === main && (working || state.phase === 'paused')) ? <span>{t('localModel.size', { gb: gb(m.downloadBytes) })}</span> : null}
      <a href={m.source} target="_blank" rel="noreferrer">{t('localModel.source')}</a>
    </span>
  );
  const name = (m: Model) => (
    <span className="lm-name">
      <strong>{m.name}</strong>
      {m.recommended ? <span className="pill">{t('localModel.fits')}</span> : null}
      {m === main && ready ? <span className="pill ok">{t('localModel.inUse')}</span> : null}
    </span>
  );
  const trait = (m: Model) => {
    const key = TRAIT[m.id];
    return key ? <span className="lm-trait">{t(key)}</span> : null;
  };
  const removeButton = (m: Model) => (
    <button type="button" className="btn sm danger-soft" disabled={locked}
      aria-label={t('localModel.removeNamed', { name: m.name })} onClick={() => setRemoving(m.id)}>
      {t('localModel.remove')}
    </button>
  );

  const step = working ? t(`localModel.phase.${state.phase as 'downloading' | 'verifying' | 'starting' | 'moving'}`) : '';
  const target = state.models.find(m => m.id === removing);

  return (
    <div className="card s-card lm-card">
      {intro}

      {main ? (
        <section className="lm-main" aria-label={main.name} data-phase={state.phase}>
          <div className="lm-row">
            <div className="lm-text">{name(main)}{trait(main)}{facts(main)}</div>
            <div className="lm-actions">
              {working ? (
                state.phase !== 'moving' && (
                  <button type="button" className="btn" disabled={busy} onClick={() => void cancel()}>{t('localModel.pause')}</button>
                )
              ) : (
                <>
                  {active && (ready || state.phase === 'paused' || main.installed) ? removeButton(main) : null}
                  {!ready && (
                    <button type="button" className="btn primary" disabled={busy} onClick={() => void download(main.id)}>
                      {t(state.phase === 'paused' ? 'localModel.resume' : failure && active ? 'localModel.retry'
                        : main.installed ? 'localModel.use' : 'localModel.download')}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
          {working || state.phase === 'paused' ? (
            <div className="lm-progress">
              {/* Only the step is announced; the numbers change several times a second. */}
              <div className="lm-progress-text">
                <span role="status">{working ? step : t('localModel.phase.paused')}</span>
                {state.totalBytes > 0 && state.phase !== 'moving' && state.phase !== 'starting' ? (
                  <span>{t('localModel.progress', { done: gb(state.downloadedBytes), total: gb(state.totalBytes) })}</span>
                ) : null}
              </div>
              {state.phase === 'downloading' || state.phase === 'verifying' || (state.phase === 'paused' && state.totalBytes > 0)
                ? <progress aria-label={t('localModel.title')} value={percent} max={100} />
                : working ? <progress aria-label={t('localModel.title')} /> : null}
            </div>
          ) : null}
          {failure ? <p role="alert" className="lm-error">{errorText(failure)}</p> : null}
          {ready && state.engine === 'cpu' && state.vramBytes > 0 ? <p className="lm-note">{t('localModel.slow')}</p> : null}
        </section>
      ) : null}

      {others.length ? (
        <ul className="lm-others" aria-label={t('localModel.others')}>
          {others.map(m => (
            <li key={m.id} className="lm-row">
              <div className="lm-text">{name(m)}{trait(m)}{facts(m)}</div>
              <div className="lm-actions">
                {m.installed ? removeButton(m) : null}
                <button type="button" className="btn sm" disabled={locked}
                  aria-label={t(m.installed ? 'localModel.useNamed' : 'localModel.downloadNamed', { name: m.name })}
                  onClick={() => void download(m.id)}>
                  {t(m.installed ? 'localModel.use' : 'localModel.download')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <dl className="lm-machine">
        {memory ? <div><dt>{t('localModel.machine')}</dt><dd>{memory}</dd></div> : null}
        <div>
          <dt>{t('localModel.folder')}</dt>
          <dd>
            <span className="lm-path">{state.directory}</span>
            {state.freeBytes > 0 ? <span>{t('localModel.free', { gb: Math.floor(state.freeBytes / 1e9) })}</span> : null}
            <button type="button" className="link-btn" disabled={locked} onClick={() => void move()}>{t('localModel.change')}</button>
          </dd>
        </div>
      </dl>

      {target ? (
        <RemoveDialog model={target} onClose={() => setRemoving(null)}
          onConfirm={() => { setRemoving(null); void remove(target.id); }} />
      ) : null}
    </div>
  );
}
