/**
 * S402: per-partner daily quota limit field in 伙伴设置.
 * Whole number 1..100 (% of the weekly quota per local day) or off (empty / 关闭上限).
 * Saved to the main-process store through `lib/dailyQuota.ts`.
 */
import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import { dailyQuotaBridge, setDailyLimit, useDailyQuota } from '@/lib/dailyQuota';
import { parseDailyLimitInput } from '../../../shared/quota/dailyQuota';

export function PartnerDailyLimit({ partnerId }: { partnerId: string }) {
  const { t } = useI18n();
  const snapshot = useDailyQuota();
  const savedLimit = snapshot.limits[partnerId] ?? null;
  const [text, setText] = useState(savedLimit === null ? '' : String(savedLimit));
  const [error, setError] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setText(savedLimit === null ? '' : String(savedLimit));
    setError(false);
  }, [savedLimit]);

  const save = async (raw: string): Promise<void> => {
    const parsed = parseDailyLimitInput(raw);
    if (parsed === undefined) {
      setError(true);
      setFailed(false);
      return;
    }
    setError(false);
    setFailed(false);
    if (parsed === savedLimit) return;
    setBusy(true);
    try {
      const result = await setDailyLimit(partnerId, parsed);
      if (!result.ok) setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  // Plain browser / old preload: no main store to save to, so the field stays hidden.
  if (!dailyQuotaBridge()) return null;

  const inputId = `partner-daily-limit-${partnerId}`;
  return (
    <div className="ps-tools ps-daily" data-daily-limit={partnerId}>
      <label className="ps-label" htmlFor={inputId}>
        {t('partner.dailyLimit')}
      </label>
      <div className="ps-tools-row">
        <input
          id={inputId}
          className="ps-input ps-daily-input"
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={text}
          placeholder={t('partner.dailyLimitPlaceholder')}
          aria-invalid={error ? true : undefined}
          disabled={busy}
          onChange={(event) => {
            setText(event.target.value);
            setError(false);
            setFailed(false);
          }}
          onBlur={(event) => {
            void save(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void save((event.target as HTMLInputElement).value);
            }
          }}
        />
        <span className="ps-daily-unit">%</span>
        {savedLimit !== null ? (
          <button
            type="button"
            className="link-btn ps-daily-off"
            disabled={busy}
            onClick={() => {
              setText('');
              void save('');
            }}
          >
            {t('partner.dailyLimitOff')}
          </button>
        ) : null}
      </div>
      {error ? (
        <span className="ps-tools-err" role="alert">
          {t('partner.dailyLimitInvalid')}
        </span>
      ) : failed ? (
        <span className="ps-tools-err" role="alert">
          {t('partner.dailyLimitFailed')}
        </span>
      ) : (
        <span className="ps-tools-hint">{t('partner.dailyLimitHint')}</span>
      )}
    </div>
  );
}
