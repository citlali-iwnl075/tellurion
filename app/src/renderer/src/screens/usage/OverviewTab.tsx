import { useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { DeepseekWindowTag, PartnerBadge } from '@/components/Partner';
import { SAMPLE_API_EXTRAS } from '@/mock/usage';
import { OTHER_PARTNER_ID } from '@/lib/localUsageMerge';
import { convert, dailyTotals, formatRatio, formatTokens, tokensOf, type PartnerSummary } from '@/lib/usage';
import type { Partner } from '@/mock/data';
import { PaidEditor, PartnerLegend, StackedBars, useProjectGroups, useProjectGroupTitle, type UsageView } from './shared';

const PROVIDER_NAME: Record<Partner['provider'], string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  deepseek: 'DeepSeek',
  builtin: 'Tellurion',
  moonshot: 'Moonshot AI',
  dashscope: 'Alibaba Cloud',
  minimax: 'MiniMax',
  zhipu: 'Zhipu AI',
  openrouter: 'OpenRouter',
  custom: 'API',
};

const TIER_PILL: Record<PartnerSummary['tier'], string> = {
  great: 'ok',
  'paid-off': 'brand',
  below: 'warn',
  shared: '',
  api: '',
  unset: 'warn',
};

/** Ratio meter runs 0×–5×; the 1× break-even mark sits at 20%. */
const METER_MAX = 5;

function Hero({ view, extrasUsd }: { view: UsageView; extrasUsd: number }) {
  const { t } = useI18n();
  const { summary, money, records, today } = view;
  const todayTokens = records.filter((r) => r.day === today).reduce((s, r) => s + tokensOf(r), 0);
  const ratio = summary.ratio;
  const apiNames = [
    ...view.partners
      .filter((p) => p.connection === 'api')
      .map((p) => p.product)
      .filter(Boolean),
    ...(extrasUsd > 0 ? SAMPLE_API_EXTRAS.map((e) => e.name) : []),
  ];
  return (
    <div className="card roi-hero">
      <div>
        <div className="roi-stat-lbl" title={t('usage.ratioHelp')}>
          {t('usage.ratio')} <span className="help-dot" aria-hidden="true">?</span>
        </div>
        <div className="roi-line">
          <span className={`roi-big num${ratio === null ? ' roi-empty' : ''}`}>{ratio === null ? '—' : formatRatio(ratio)}</span>
          {ratio === null ? (
            <span className="roi-note">
              {t(view.summary.partners.some((p) => p.tier === 'unset' && p.cycle !== null) ? 'usage.noRatioUnset' : 'usage.noRatio')}
            </span>
          ) : ratio >= 1 ? (
            <span className="pill ok">{t('usage.paidOff')}</span>
          ) : (
            <span className="pill warn">{t('usage.shortBy', { money: money(summary.subscriptionPaid - summary.subscriptionValue) })}</span>
          )}
        </div>
        <div className="roi-meter">
          <div className="roi-meter-fill" style={{ width: `${Math.min(1, (ratio ?? 0) / METER_MAX) * 100}%` }} />
          <div className="roi-mark" style={{ left: `${100 / METER_MAX}%` }} />
        </div>
        <div className="roi-scale">
          <span>0×</span>
          <span className="roi-scale-mark">{t('usage.scaleBreakEven')}</span>
          <span>{METER_MAX}×+</span>
        </div>
      </div>
      <div>
        <div className="roi-stat-lbl">{t('usage.tokens')}</div>
        <div className="roi-stat-val num">{formatTokens(summary.tokens)}</div>
        <div className="roi-stat-sub">
          {t(view.monthDays.includes(today) ? 'usage.tokensSub' : 'usage.cacheRate', {
            today: formatTokens(todayTokens),
            rate: summary.cacheHit === null ? '—' : `${Math.round(summary.cacheHit * 100)}%`,
          })}
        </div>
      </div>
      <div>
        <div className="roi-stat-lbl" title={t('usage.valueHelp')}>
          {t('usage.value')} <span className="help-dot" aria-hidden="true">?</span>
        </div>
        <div className="roi-stat-val num">{money(summary.subscriptionValue)}</div>
        <div className="roi-stat-sub">{t('usage.valueSub', { paid: money(summary.subscriptionPaid) })}</div>
      </div>
      <div>
        <div className="roi-stat-lbl">{t('usage.api')}</div>
        <div className="roi-stat-val num">{money(summary.apiSpend + convert(extrasUsd, 'USD', view.currency, view.fx))}</div>
        <div className="roi-stat-sub">{apiNames.length ? apiNames.join(' · ') : t('usage.apiSub')}</div>
      </div>
    </div>
  );
}

function VendorCard({ partner, s, view, extrasUsd }: { partner: Partner; s: PartnerSummary; view: UsageView; extrasUsd: number }) {
  const { t, locale } = useI18n();
  const [editing, setEditing] = useState(false);
  const { money, moneyFromUsd } = view;
  const sub = s.subscription;
  const known = view.subscriptions.find((x) => x.partnerId === partner.id);
  const date = (day: string) => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(new Date(`${day}T00:00:00`));
  const left = s.cycle && s.cycle.from <= view.today && view.today <= s.cycle.to
    ? Math.round((Date.parse(s.cycle.to) - Date.parse(view.today)) / 86_400_000) + 1 : null;
  const defaults = view.defaults.find((d) => d.partnerId === partner.id);
  const editable = !!sub || s.tier === 'unset';
  // Models missing from the price table contribute tokens only: a partner with tokens
  // but none of them priced shows the token count instead of an amount.
  const unpricedOnly = s.tokens > 0 && !((view.pricedTokens[partner.id] ?? 0) > 0);
  const isOther = partner.id === OTHER_PARTNER_ID;
  const q = partner.quota;
  const windowLabel = q.kind === 'h5' ? t('home.windowHours', { hours: 5 }) : t('home.windowWeek');

  return (
    <div className={`card v-card${isOther ? ' v-other' : ''}`}>
      <div className="v-top">
        <span className="v-name">
          <PartnerBadge partner={partner} />
          <span>
            <span className="v-nick">{partner.nickname}</span>
            <span className="v-provider">
              {isOther ? '\u00A0' : `${PROVIDER_NAME[partner.provider]}${sub ? ` · ${sub.plan}` : ''}`}
            </span>
          </span>
        </span>
        {isOther ? null : (
          s.cycle === null ? <span className="pill">{t('usage.notYet')}</span>
            : <span className={`pill ${TIER_PILL[s.tier]}`}>{t(`usage.tier.${s.tier}` as MessageKey)}</span>
        )}
      </div>

      <div className="v-main">
        <span className="v-mult num" style={{ color: partner.color }}>
          {unpricedOnly ? formatTokens(s.tokens) : s.ratio !== null ? formatRatio(s.ratio) : money(s.value)}
        </span>
        {unpricedOnly ? (
          <span className="v-paid">Token</span>
        ) : s.tier === 'api' ? (
          partner.provider === 'deepseek' ? <DeepseekWindowTag /> : null
        ) : (
          s.tier === 'unset' ? null : (
            <span className="v-paid">{s.tier === 'shared' ? t('usage.card.free') : t('usage.card.paid', { paid: money(s.paid ?? 0) })}</span>
          )
        )}
      </div>

      <div className="v-line">
        {unpricedOnly
          ? t('usage.card.unpriced')
          : t(s.tier === 'api' ? 'usage.card.tokensSpend' : 'usage.card.tokensValue', {
              tokens: formatTokens(s.tokens),
              value: money(s.value),
            })}
      </div>
      {s.cycle ? (
        <div className="v-line">
          {t('usage.trend', { from: date(s.cycle.from), to: date(s.cycle.to) })}
          {left === null ? null : ` · ${t('usage.resetsIn', { count: left })}`}
        </div>
      ) : s.cycle === null && known?.since ? (
        <div className="v-line">{t('usage.startsOn', { day: date(known.since) })}</div>
      ) : null}
      {s.tier === 'api' && extrasUsd > 0 ? (
        <div className="v-line">
          {t('usage.card.extras', { count: SAMPLE_API_EXTRAS.reduce((n, e) => n + e.uses, 0), value: moneyFromUsd(extrasUsd) })}
        </div>
      ) : null}

      {editing && editable ? (
        <PaidEditor
          partner={partner}
          subscription={known}
          defaultSub={defaults}
          displayCurrency={view.currency}
          fx={view.fx}
          onDone={() => setEditing(false)}
        />
      ) : q.usedPercent === null ? null : (
        <div className="p-quota">
          <div className="p-quota-row">
            <span>{windowLabel}</span>
            <span className="num">{q.usedPercent}%</span>
          </div>
          <div className="bar-track">
            <div className="bar-fill" style={{ width: `${q.usedPercent}%`, background: partner.color }} />
          </div>
        </div>
      )}
      {editable && !editing ? (
        <button type="button" className="link-btn v-edit" onClick={() => setEditing(true)}>
          {known ? t('usage.editPaid') : t('usage.pickPlan')}
        </button>
      ) : null}
    </div>
  );
}

export function OverviewTab({ view, extrasUsd }: { view: UsageView; extrasUsd: number }) {
  const { t, locale } = useI18n();
  const groupTitle = useProjectGroupTitle(view.partners);
  const last10 = view.monthDays.filter((d) => d <= view.today).slice(-10);
  const days = dailyTotals(view.records, last10);
  const dayFmt = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
  const date = (day: string) => dayFmt.format(new Date(`${day}T00:00:00`));
  const trendLabel = last10.length <= 1 ? date(last10[0] ?? view.today)
    : t('usage.trend', { from: date(last10[0]!), to: date(last10[last10.length - 1]!) });
  const recentEmpty = days.every((d) => d.tokens === 0);
  const projects = useProjectGroups(view.records)
    .filter((p) => p.kind !== 'unassigned')
    .slice(0, 3);
  const total = Math.max(1, view.summary.tokens);
  const top = projects[0]?.tokens ?? 1;

  return (
    <>
      <Hero view={view} extrasUsd={extrasUsd} />
      <div className="vendor-grid">
        {view.partners.map((p) => {
          const s = view.summary.partners.find((x) => x.partnerId === p.id)!;
          return <VendorCard key={p.id} partner={p} s={s} view={view} extrasUsd={extrasUsd} />;
        })}
      </div>
      <div className="usage-bottom">
        <div className="card usage-panel">
          <div className="sec-row">
            <span className="sec-title">{trendLabel}</span>
            <PartnerLegend partners={view.partners} />
          </div>
          {recentEmpty ? (
            <div className="usage-empty chart-empty">{t('usage.noRecent')}</div>
          ) : (
            <StackedBars
              days={days}
              partners={view.partners}
              label={(day) => (day === view.today ? t('common.today') : day.slice(8))}
            />
          )}
        </div>
        <div className="card usage-panel usage-top">
          <div className="sec-row">
            <span className="sec-title">{t('usage.topProjects')}</span>
            <button type="button" className="link-btn" onClick={view.openProjects}>
              {t('usage.viewAllProjects')}
            </button>
          </div>
          {projects.length === 0 ? (
            <div className="usage-empty">{t(view.records.length > 0 ? 'usage.noProjects' : 'usage.empty')}</div>
          ) : null}
          {projects.map((p, i) => (
            <div className="p-quota" key={p.key}>
              <div className="p-quota-row">
                <span>
                  {i + 1}. {groupTitle(p)}
                </span>
                <span className="num">
                  {formatTokens(p.tokens)} · {Math.round((p.tokens / total) * 100)}%
                </span>
              </div>
              <div className="bar-track">
                <div className="bar-fill" style={{ width: `${(p.tokens / top) * 100}%`, background: 'var(--brand)' }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
