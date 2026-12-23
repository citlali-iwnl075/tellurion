// S184 (#58) · Updream credits section merged into the video-generation card (VideoGenCard.tsx).
// Uses the S183 main-process bridge: state / set / setKey / check / credits (lib/updream.ts).
// The key only goes in: this section shows hasKey and a masked hint (sk-te…cdef), never the plaintext.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import {
  UPDREAM_KEYS_URL,
  UPDREAM_TUTORIAL_URL,
  updreamBridge,
  type UpdreamBridge,
  type UpdreamCheck,
  type UpdreamCredits,
  type UpdreamState,
} from '@/lib/updream';

const ERRORS: Record<string, MessageKey> = {
  INVALID: 'updream.error.INVALID',
  BAD_KEY: 'updream.error.BAD_KEY',
  NO_KEY: 'updream.error.NO_KEY',
  NO_CLI: 'updream.error.NO_CLI',
  CLI: 'updream.error.CLI',
  STORAGE: 'updream.error.STORAGE',
  UNAVAILABLE: 'updream.error.UNAVAILABLE',
  CORRUPT: 'updream.error.CORRUPT',
};

export function UpdreamSection() {
  const bridge = updreamBridge();
  if (!bridge) return null;
  return <UpdreamPanel bridge={bridge} />;
}

function UpdreamPanel({ bridge }: { bridge: UpdreamBridge }) {
  const { t } = useI18n();
  const ids = { key: useId(), cli: useId() };
  const [state, setState] = useState<UpdreamState | null>(null);
  const [credits, setCredits] = useState<UpdreamCredits>(null);
  const [creditsLoaded, setCreditsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<UpdreamCheck | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [cliDraft, setCliDraft] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const fail = useCallback((code: string) => setError(t(ERRORS[code] ?? 'updream.failed')), [t]);

  const reload = useCallback(async () => {
    try {
      const r = await bridge.state();
      if (!alive.current) return;
      if (r.ok) {
        setState(r.data);
        setCliDraft(r.data.cliPath ?? '');
      } else fail(r.code);
    } catch {
      if (alive.current) fail('ERROR');
    }
  }, [bridge, fail]);

  const refreshCredits = useCallback(async () => {
    try {
      const r = await bridge.credits();
      if (!alive.current) return;
      if (r.ok) setCredits(r.data);
      setCreditsLoaded(true);
    } catch {
      if (alive.current) setCreditsLoaded(true);
    }
  }, [bridge]);

  useEffect(() => void reload(), [reload]);

  const active = !!state && state.enabled && state.hasKey;
  useEffect(() => {
    if (active) void refreshCredits();
    else {
      setCredits(null);
      setCreditsLoaded(false);
    }
  }, [active, refreshCredits]);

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

  if (!state) return null;

  const locked = busy;
  const ready = state.hasKey && !!state.cliFound;

  const saveKey = async () => {
    const value = keyDraft.trim();
    if (!value) return;
    if (await run(() => bridge.setKey(value))) {
      setKeyDraft('');
      setReplacing(false);
    }
  };
  const removeKey = () => {
    setKeyDraft('');
    setReplacing(false);
    void run(() => bridge.setKey(''));
  };
  const saveCli = () => {
    const value = cliDraft.trim();
    if (value === (state.cliPath ?? '')) return;
    void run(() => bridge.set({ cliPath: value }));
  };
  const check = async () => {
    setChecking(true);
    setError(null);
    setChecked(null);
    try {
      const r = await bridge.check();
      if (alive.current) {
        if (r.ok) setChecked(r.data);
        else fail(r.code);
      }
    } catch {
      if (alive.current) fail('ERROR');
    }
    if (!alive.current) return;
    setChecking(false);
    await reload();
    if (alive.current) void refreshCredits();
  };

  let creditText: string;
  if (!state.enabled || !state.hasKey) creditText = t('updream.creditsOff');
  else if (credits) {
    creditText = t('updream.creditsValue', {
      available: String(credits.available ?? '—'),
      frozen: String(credits.frozen ?? '—'),
    });
  } else creditText = creditsLoaded ? t('updream.creditsNone') : t('updream.creditsLoading');

  let checkLine: string | null = null;
  if (checked) {
    if (checked.ok) {
      checkLine = t('updream.checkOk', {
        account: checked.account ?? '—',
        credits: checked.credits ?? '—',
        version: checked.version ?? '—',
      });
    } else {
      checkLine = t(ERRORS[checked.code] ?? 'updream.failed');
    }
  }

  return (
    <div
      className="vg-updream"
      style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border, rgba(127, 127, 127, 0.25))' }}
    >
      <div className="s-card-head" style={{ marginBottom: 6 }}>
        <h3 className="s-card-title" style={{ fontSize: 14 }}>
          {t('updream.title')}
        </h3>
        <div className="vg-key">
          <button type="button" className="btn ghost sm" disabled={locked || checking} onClick={() => void check()}>
            {checking ? t('updream.checking') : t('updream.check')}
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={state.enabled}
            aria-label={t('updream.enable')}
            className={`dc-switch${state.enabled ? ' on' : ''}`}
            disabled={locked || (!state.enabled && !ready)}
            onClick={() => void run(() => bridge.set({ enabled: !state.enabled }))}
          >
            <span />
          </button>
        </div>
      </div>
      <p className="skills-hint">{t('updream.hint')}</p>
      {!state.enabled && !ready ? <p className="kb-note">{t('updream.needs')}</p> : null}
      {error ? (
        <p className="composer-error vg-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="vg-grid">
        <span className="vg-label">{t('updream.credits')}</span>
        <div className="vg-key">
          <span>{creditText}</span>
          <button
            type="button"
            className="btn ghost sm"
            disabled={locked || !state.enabled || !state.hasKey}
            onClick={() => void refreshCredits()}
          >
            {t('updream.refresh')}
          </button>
        </div>

        <label className="vg-label" htmlFor={ids.key}>
          {t('updream.key')}
        </label>
        {state.hasKey && !replacing ? (
          <div className="vg-key">
            <span className="pill ok">{t('updream.keySaved', { masked: state.keyHint ?? '••••' })}</span>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={() => setReplacing(true)}>
              {t('updream.replaceKey')}
            </button>
            <button type="button" className="btn ghost sm" disabled={locked} onClick={removeKey}>
              {t('updream.removeKey')}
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
              placeholder={t('updream.keyPlaceholder')}
              disabled={locked}
              onChange={(e) => setKeyDraft(e.target.value)}
            />
            <button type="submit" className="btn sm" disabled={locked || keyDraft.trim().length < 8}>
              {t('updream.saveKey')}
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
                {t('updream.cancel')}
              </button>
            ) : null}
          </form>
        )}

        <label className="vg-label" htmlFor={ids.cli}>
          {t('updream.cli')}
        </label>
        <div className="vg-key">
          <input
            id={ids.cli}
            className="modal-input vg-input"
            value={cliDraft}
            maxLength={1024}
            placeholder={t('updream.cliPlaceholder')}
            disabled={locked}
            onChange={(e) => setCliDraft(e.target.value)}
            onBlur={saveCli}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                saveCli();
              }
            }}
          />
        </div>
        <span className="vg-label" />
        <span className="skills-hint" style={{ margin: 0 }}>
          {state.cliFound ? t('updream.cliFound', { path: state.cliFound }) : t('updream.cliMissing')}
        </span>
      </div>

      {checkLine ? (
        <p className="skills-hint" style={{ marginTop: 6 }}>
          {checkLine}
        </p>
      ) : null}
      <p className="skills-hint updream-links" style={{ marginTop: 6 }}>
        {t('updream.links')}{' '}
        <a href={UPDREAM_KEYS_URL} target="_blank" rel="noreferrer">
          {t('updream.getKey')}
        </a>
        {' · '}
        <a href={UPDREAM_TUTORIAL_URL} target="_blank" rel="noreferrer">
          {t('updream.tutorial')}
        </a>
      </p>
    </div>
  );
}
