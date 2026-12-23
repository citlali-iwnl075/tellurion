// "Partner connections": is each partner's program found, and is the DeepSeek API key saved.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useI18n } from '@/i18n';
import { useAllPartners, isCustomPartnerId } from '@/lib/customPartners';
import { usePartners } from '@/lib/partnerSettings';
import { providerBridge, useProviders, type DeepseekBalance, type ProviderView } from '@/lib/providers';
import { noteDeepseekBalance } from '@/lib/deepseekBalance';
import {
  reconcileDeepseekBalance,
  type BalancePoint,
  type NotComparableReason,
  type ReconcileResult,
} from '@/lib/deepseekReconcile';
import { providerOf, useServiceUsage } from '@/lib/usageData';
import { SAMPLE_FX } from '@/mock/usage';
import {
  MAX_CUSTOM_MODELS_PER_PARTNER,
  addCustomModel,
  isValidCustomModelId,
  removeCustomModel,
  useCustomModels,
} from '@/lib/customModels';
import { isCustomModelPartner, MAX_CUSTOM_MODEL_ID_LENGTH, type CustomModelPartner } from '../../../shared/customModels/types';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { PartnerBadge } from './Partner';

const BALANCE_ERROR_KEY: Record<string, MessageKey> = {
  NO_KEY: 'providers.balanceErrNoKey',
  UNAUTHORIZED: 'providers.balanceErrUnauthorized',
  NETWORK: 'providers.balanceErrNetwork',
  BAD_RESPONSE: 'providers.balanceErrBadResponse',
  FAILED: 'providers.balanceErrFailed',
};

function formatBalance(currency: string, total: string): string {
  if (currency === 'CNY') return `¥${total}`;
  if (currency === 'USD') return `$${total}`;
  return `${currency} ${total}`;
}

type BalanceState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; data: DeepseekBalance }
  | { status: 'error'; key: MessageKey };

const NOT_COMPARABLE_KEY: Record<NotComparableReason, MessageKey> = {
  'no-snapshots': 'providers.reconcileNotEnough',
  'one-snapshot': 'providers.reconcileNotEnough',
  'currency-mismatch': 'providers.reconcileCurrency',
  'unpriced-usage': 'providers.reconcileUnpriced',
  'unsupported-currency': 'providers.reconcileUnsupported',
  'same-day': 'providers.reconcileSameDay',
};

function formatAmount(currency: string, amount: number): string {
  const text = Math.abs(amount).toFixed(2);
  if (currency === 'CNY') return `¥${text}`;
  if (currency === 'USD') return `$${text}`;
  return `${currency} ${text}`;
}

function formatSince(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * S401: 把「余额实际少了多少」和「Tellurion 按高峰／低谷价算出的金额」放在一起看。
 * 快照与用量都齐了才算；有未定价用量、币种不同、快照不足就只显示「还不能比」。
 */
function BalanceReconcile({ refreshKey }: { refreshKey: number }) {
  const { t } = useI18n();
  const bridge = providerBridge();
  const usage = useServiceUsage(SAMPLE_FX);
  const [points, setPoints] = useState<BalancePoint[] | null>(null);

  useEffect(() => {
    const b = providerBridge();
    if (!b?.balanceHistory) return;
    let alive = true;
    void b
      .balanceHistory()
      .then((r) => {
        if (alive && r.ok) setPoints(r.data);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [refreshKey]);

  const result = useMemo<ReconcileResult | null>(() => {
    if (!points || !usage.live || !usage.data) return null;
    const allRecords = usage.data.records;
    const allUnpriced = usage.data.unpricedRows;
    // 先核对传进来的用量记录能涵盖到哪一天（全部伙伴的用量同在一本台账里）；
    // 涵盖不到 30 天时，对比起点不会早于记录能涵盖的最早当地日。
    let recordsFrom: string | undefined;
    for (const r of [...allRecords, ...allUnpriced]) {
      if (typeof r.day === 'string' && (recordsFrom === undefined || r.day < recordsFrom)) recordsFrom = r.day;
    }
    const records = allRecords
      .filter((r) => providerOf(r.partnerId) === 'deepseek')
      .map((r) => ({ day: r.day, valueUsd: r.valueUsd }));
    const unpricedRows = allUnpriced.filter((r) => providerOf(r.partnerId) === 'deepseek');
    return reconcileDeepseekBalance({ snapshots: points, records, unpricedRows, recordsFrom, fx: SAMPLE_FX });
  }, [points, usage]);

  if (!bridge?.balanceHistory || !usage.live) return null;

  let body: ReactNode;
  if (!result) {
    body = <span className="prov-note">{t('providers.reconcileWaiting')}</span>;
  } else if (result.kind === 'not-comparable') {
    body = <span className="prov-note">{t(NOT_COMPARABLE_KEY[result.reason])}</span>;
  } else if (result.kind === 'recharge') {
    body = <span className="prov-note">{t('providers.reconcileRecharge')}</span>;
  } else {
    body = (
      <>
        <span className="prov-balance">
          {t('providers.reconcileDecrease', { amount: formatAmount(result.currency, result.decrease) })}
        </span>
        <span className="prov-note">
          {t('providers.reconcileTellurion', { amount: formatAmount(result.currency, result.tellurion) })}
        </span>
        <span className="prov-note">{t('providers.reconcileSince', { time: formatSince(result.since) })}</span>
        {result.warn ? (
          <span className="prov-balance err" role="alert">
            {t('providers.reconcileWarn')}
          </span>
        ) : null}
      </>
    );
  }
  return (
    <div className="prov-status" style={{ flexWrap: 'wrap' }}>
      {body}
    </div>
  );
}

const PRODUCT: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  gemini: 'Antigravity CLI',
  deepseek: 'DeepSeek API',
};

function CliRow({ view, onPick, onAuto, busy }: { view: ProviderView; onPick: () => void; onAuto: () => void; busy: boolean }) {
  const { t } = useI18n();
  return (
    <>
      <div className="prov-status">
        {view.path ? (
          <span className="pill ok">
            <span>{t('providers.connected')}</span>
            {view.source === 'detected' ? (
              <>
                {' · '}
                <span>{t('providers.auto')}</span>
              </>
            ) : null}
          </span>
        ) : (
          <span className="pill warn">{t('providers.notFound')}</span>
        )}
        {view.path ? (
          <span className="prov-path mono" title={view.path}>
            {view.path}
          </span>
        ) : null}
      </div>
      <div className="prov-actions">
        <button type="button" className="btn sm" disabled={busy} onClick={onPick}>
          {view.path ? t('providers.change') : t('providers.pick')}
        </button>
        {view.source === 'custom' ? (
          <button type="button" className="btn ghost sm" disabled={busy} onClick={onAuto}>
            {t('providers.useAuto')}
          </button>
        ) : null}
      </div>
    </>
  );
}

function KeyRow({
  view,
  busy,
  save,
  remove,
  showBalance,
}: {
  view: ProviderView;
  busy: boolean;
  save: (key: string) => Promise<boolean>;
  remove: () => void;
  showBalance: boolean;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [balance, setBalance] = useState<BalanceState>({ status: 'idle' });
  const [balanceCheckAt, setBalanceCheckAt] = useState(0);

  const checkBalance = async () => {
    const b = providerBridge();
    if (!b?.deepseekBalance) {
      setBalance({ status: 'error', key: 'providers.balanceErrFailed' });
      return;
    }
    setBalance({ status: 'loading' });
    let r: Awaited<ReturnType<NonNullable<typeof b.deepseekBalance>>>;
    try {
      r = await b.deepseekBalance();
    } catch {
      r = { ok: false, code: 'FAILED' };
    }
    if (r.ok) {
      setBalance({ status: 'ok', data: r.data });
      noteDeepseekBalance(r.data);
      // 主进程可能顺手记了一笔余额快照；重读一次对账用的快照。
      setBalanceCheckAt((n) => n + 1);
    }
    else setBalance({ status: 'error', key: BALANCE_ERROR_KEY[r.code] ?? 'providers.balanceErrFailed' });
  };

  if (view.hasKey && !editing)
    return (
      <>
        <div className="prov-status">
          <span className="pill ok">{t('providers.keySaved')}</span>
          {showBalance && balance.status === 'ok' ? (
            <span className="prov-balance" role="status">
              {balance.data.available
                ? balance.data.balances.length
                  ? t('providers.balanceValue', {
                      value: balance.data.balances.map((x) => formatBalance(x.currency, x.total)).join(' · '),
                    })
                  : t('providers.balanceErrBadResponse')
                : t('providers.balanceInsufficient')}
            </span>
          ) : null}
          {showBalance && balance.status === 'error' ? (
            <span className="prov-balance err" role="alert">
              {t(balance.key)}
            </span>
          ) : null}
        </div>
        <div className="prov-actions">
          {showBalance ? (
            <button
              type="button"
              className="btn sm"
              disabled={busy || balance.status === 'loading'}
              onClick={() => void checkBalance()}
            >
              {t('providers.balanceCheck')}
            </button>
          ) : null}
          <button type="button" className="btn sm" disabled={busy} onClick={() => setEditing(true)}>
            {t('providers.replaceKey')}
          </button>
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy}
            onClick={() => {
              setBalance({ status: 'idle' });
              remove();
            }}
          >
            {t('providers.removeKey')}
          </button>
        </div>
        {showBalance ? <BalanceReconcile refreshKey={balanceCheckAt} /> : null}
      </>
    );
  return (
    <form
      className="prov-key"
      onSubmit={(e) => {
        e.preventDefault();
        void save(key).then((ok) => {
          if (ok) {
            setKey('');
            setEditing(false);
            setBalance({ status: 'idle' });
          }
        });
      }}
    >
      <input
        type="password"
        className="modal-input mono"
        autoComplete="off"
        spellCheck={false}
        value={key}
        aria-label={t('providers.keyLabel')}
        placeholder={t('providers.keyPlaceholder')}
        onChange={(e) => setKey(e.target.value)}
      />
      <button type="submit" className="btn primary sm" disabled={busy || !key.trim()}>
        {t('providers.saveKey')}
      </button>
      {editing ? (
        <button type="button" className="btn ghost sm" onClick={() => setEditing(false)}>
          {t('common.cancel')}
        </button>
      ) : null}
    </form>
  );
}

/** S198 (#135): per-partner custom model ids (stored by the main process, merged into "默认模型"). */
function CustomModelsRow({ partnerId }: { partnerId: CustomModelPartner }) {
  const { t } = useI18n();
  const all = useCustomModels();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const models = all[partnerId];
  const full = models.length >= MAX_CUSTOM_MODELS_PER_PARTNER;

  const add = async () => {
    const id = draft.trim();
    if (!id || busy) return;
    if (!isValidCustomModelId(id)) {
      setError('customModels.errInvalid');
      return;
    }
    if (models.includes(id)) {
      setError('customModels.errDuplicate');
      return;
    }
    if (full) {
      setError('customModels.errLimit');
      return;
    }
    setBusy(true);
    const res = await addCustomModel(partnerId, id);
    setBusy(false);
    if (res.ok) {
      setDraft('');
      setError(null);
    } else {
      setError(
        res.code === 'LIMIT' ? 'customModels.errLimit' : res.code === 'INVALID' ? 'customModels.errInvalid' : 'customModels.errFailed'
      );
    }
  };

  const remove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    const res = await removeCustomModel(partnerId, id);
    setBusy(false);
    if (res.ok) setError(null);
    else setError('customModels.errFailed');
  };

  return (
    <div style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      <div className="prov-status">
        <span className="prov-note">{t('customModels.title')}</span>
        <span className="prov-note">
          {models.length}/{MAX_CUSTOM_MODELS_PER_PARTNER}
        </span>
        {full ? <span className="pill warn">{t('customModels.full')}</span> : null}
      </div>
      <div className="prov-note">{t('customModels.hint')}</div>
      {models.length ? (
        <div className="prov-status">
          {models.map((m) => (
            <span key={m} className="pill brand">
              <span className="mono">{m}</span>
              <button
                type="button"
                aria-label={t('customModels.remove', { model: m })}
                disabled={busy}
                onClick={() => void remove(m)}
                style={{
                  border: 0,
                  background: 'none',
                  color: 'inherit',
                  cursor: 'pointer',
                  padding: '0 2px',
                  font: 'inherit',
                  lineHeight: 1,
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : (
        <div className="prov-note">{t('customModels.empty')}</div>
      )}
      <form
        className="prov-key"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <input
          type="text"
          className="modal-input mono"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          maxLength={MAX_CUSTOM_MODEL_ID_LENGTH}
          aria-label={t('customModels.inputLabel')}
          placeholder={t('customModels.placeholder')}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError(null);
          }}
        />
        <button type="submit" className="btn primary sm" disabled={busy || !draft.trim() || full}>
          {t('customModels.add')}
        </button>
      </form>
      {error ? (
        <p className="composer-error prov-error" role="alert">
          {t(error)}
        </p>
      ) : null}
    </div>
  );
}

export function ProviderSettingsCard() {
  const { t } = useI18n();
  const partners = usePartners(useAllPartners());
  const { views, busy, run } = useProviders();
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  if (!providerBridge() || !views) return null;
  // Custom API profiles have their own key editor; never route them to the built-in key field.
  const visible = views.filter(v => !isCustomPartnerId(v.id) && partners.some(p => p.id === v.id));
  if (!visible.length) return null;

  const fail = (id: string, code: string | null, text: string) => {
    setError(code ? { id, text } : null);
    return code === null;
  };

  return (
    <section className="card prov-settings" aria-labelledby="prov-settings-title">
      <h3 id="prov-settings-title" className="s-card-title">
        {t('providers.title')}
      </h3>
      <ul className="prov-list">
        {visible.map((v) => {
          const p = partners.find((x) => x.id === v.id);
          return (
            <li key={v.id} className="prov-row">
              <div className="prov-who">
                {p ? <PartnerBadge partner={p} /> : null}
                <div>
                  <div className="p-name" title={p?.nickname ?? v.id}>{p?.nickname ?? v.id}</div>
                  <div className="p-sub">{PRODUCT[v.id]}</div>
                </div>
              </div>
              <div className="prov-body">
                {v.kind === 'cli' ? (
                  <CliRow
                    view={v}
                    busy={busy}
                    onPick={() => void run((b) => b.pickPath(v.id)).then((code) => fail(v.id, code, t('providers.unusable')))}
                    onAuto={() => void run((b) => b.clearPath(v.id)).then((code) => fail(v.id, code, t('providers.unusable')))}
                  />
                ) : (
                  <KeyRow
                    view={v}
                    busy={busy}
                    showBalance={v.id === 'deepseek'}
                    save={(key) => run((b) => b.setKey(key.trim())).then((code) => fail(v.id, code, t('providers.keyInvalid')))}
                    remove={() => void run((b) => b.setKey(null)).then((code) => fail(v.id, code, t('providers.keyInvalid')))}
                  />
                )}
                {error?.id === v.id ? (
                  <p className="composer-error prov-error" role="alert">
                    {error.text}
                  </p>
                ) : null}
                {isCustomModelPartner(v.id) ? <CustomModelsRow partnerId={v.id} /> : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
