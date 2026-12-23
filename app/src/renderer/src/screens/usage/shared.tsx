import { useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { Partner } from '@/mock/data';
import { PROJECTS } from '@/mock/data';
import { setSubscription } from '@/lib/subscriptions';
import { serviceBridge } from '@/lib/service';
import { useTeams } from '@/lib/teams';
import { projectGroups, type ProjectChannel, type ProjectGroup } from '@/lib/usageProjects';
import { subscriptionPlans, subscriptionPrice } from '@/lib/prices';
import {
  CURRENCIES,
  convert,
  dayKey,
  formatMoney,
  validDay,
  type Currency,
  type DayTotal,
  type FxTable,
  type Subscription,
  type UsageRecord,
  type UsageSummary,
} from '@/lib/usage';

/** Everything the tabs need for the selected month, currency and partner filter. */
export interface UsageView {
  records: UsageRecord[];
  partners: Partner[];
  summary: UsageSummary;
  currency: Currency;
  fx: FxTable;
  today: string;
  monthDays: string[];
  /** USD amount → display text in the chosen currency. */
  moneyFromUsd: (usd: number) => string;
  /** Amount already in the display currency → text. */
  money: (amount: number) => string;
  openProjects: () => void;
  subscriptions: Subscription[];
  /** Plans that 'back to default' restores (the preview's sample; none in the real app). */
  defaults: Subscription[];
  /** Tokens per partner that actually have a price; empty/missing means every shown token is unpriced. */
  pricedTokens: Record<string, number>;
  /** S139: every record in the active source and partner filter, for all dates (not only the selected month). */
  allRecords: UsageRecord[];
  /** S139: earliest day with any usage (YYYY-MM-DD); equals `today` when nothing has been used yet. */
  earliest: string;
  /** S139: jump the page's selected month (the calendar's year view opens a month). */
  openMonth: (year: number, monthIndex: number) => void;
}

/** Usage is grouped by team: name a group by its team channel (the preview uses the sample projects). */
export function useProjectName(partners: Partner[]) {
  const { t } = useI18n();
  const { teams, directs } = useTeams();
  return (id: string | null) => {
    if (id === null) return t('usage.unmapped');
    if (!serviceBridge()) return PROJECTS.find((p) => p.id === id)?.title ?? id;
    if (!teams) return '…';
    // A team channel id, a direct channel id, or (old rows) a bare team id.
    const channel =
      teams.find((c) => c.id === id) ??
      directs.find((c) => c.id === id) ??
      teams.find((c) => c.teamId === id);
    if (!channel) return t('usage.otherTeam');
    const team = teams.find((c) => c.teamId === channel.teamId);
    const teamName = team?.name ?? channel.teamId;
    if (channel.kind === 'direct') {
      const partner = partners.find((p) => p.id === channel.partnerId)?.nickname ?? channel.partnerId ?? '';
      return t('usage.directProject', { team: teamName, partner });
    }
    return teamName;
  };
}

/** S267: team + direct channels with their team's working folder, for project grouping. */
export function useProjectChannels(): ProjectChannel[] {
  const { teams, directs } = useTeams();
  return useMemo(() => {
    if (!teams) return [];
    return [...teams, ...directs].map((c) => ({
      id: c.id,
      teamId: c.teamId,
      kind: c.kind,
      name: c.name,
      workspaceDir: c.workspaceDir ?? null,
    }));
  }, [teams, directs]);
}

/**
 * S267: usage rows grouped by project — same working folder merges team + direct chats, a team
 * without a folder is named after the team, a direct chat without a folder goes to "no project".
 * Before channels load (or in the preview) this falls back to the old projectId grouping.
 */
export function useProjectGroups(records: UsageRecord[]): ProjectGroup[] {
  const channels = useProjectChannels();
  return useMemo(() => projectGroups(records, channels), [records, channels]);
}

/** S267: display title of a project group (folder basename / team name / 未分项目 / legacy fallback). */
export function useProjectGroupTitle(partners: Partner[]) {
  const { t } = useI18n();
  const legacyName = useProjectName(partners);
  return (group: ProjectGroup) => {
    if (group.kind === 'unassigned') return t('usage.noProject');
    if (group.kind === 'legacy') return legacyName(group.legacyId);
    return group.title || t('usage.noProject');
  };
}

/** Stacked bars, one column per day, one segment per partner (bottom = first partner). */
export function StackedBars({
  days,
  partners,
  label,
  height = 126,
}: {
  days: DayTotal[];
  partners: Partner[];
  label: (day: string, index: number) => string | null;
  height?: number;
}) {
  const max = Math.max(1, ...days.map((d) => d.tokens));
  return (
    <div className="chart-bars" style={{ height }} role="img">
      {days.map((d, i) => (
        <div className="cbar-col" key={d.day}>
          <div className="cbar-stack" style={{ height: `${(d.tokens / max) * 100}%` }}>
            {[...partners].reverse().map((p) =>
              d.byPartner[p.id] ? <div key={p.id} style={{ flex: d.byPartner[p.id], background: p.color }} /> : null,
            )}
          </div>
          <span className="num cbar-label">{label(d.day, i) ?? ' '}</span>
        </div>
      ))}
    </div>
  );
}

export function PartnerLegend({ partners }: { partners: Partner[] }) {
  return (
    <div className="usage-legend">
      {partners.map((p) => (
        <span key={p.id}>
          <span className="sdot" style={{ background: p.color }} /> {p.nickname}
        </span>
      ))}
    </div>
  );
}

/** Inline editor for one partner's plan and what the user really pays each month. */
export function PaidEditor({
  partner,
  subscription,
  defaultSub,
  displayCurrency,
  fx,
  onDone,
}: {
  partner: Partner;
  subscription: Subscription | undefined;
  /** What "back to default" restores; none in the real app. */
  defaultSub: Subscription | undefined;
  displayCurrency: Currency;
  fx: FxTable;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const plans = subscriptionPlans(partner.provider);
  const startPlan = subscription ? (plans.includes(subscription.plan) ? subscription.plan : '') : (plans[0] ?? '');
  const startCurrency = subscription?.paid.currency ?? displayCurrency;
  const priceOf = (plan: string, cur: Currency) => {
    const p = plan ? subscriptionPrice(partner.provider, plan, cur, fx) : null;
    return p === null ? null : String(Math.round(p * 100) / 100);
  };
  const [plan, setPlan] = useState(startPlan);
  const [currency, setCurrency] = useState<Currency>(startCurrency);
  const [amount, setAmount] = useState(subscription ? String(subscription.paid.amount) : (priceOf(startPlan, startCurrency) ?? ''));
  const [since, setSince] = useState(subscription?.since ?? '');
  const latest = dayKey(new Date());
  const sinceOk = since === '' || (validDay(since) && since <= latest);
  const value = Number(amount);
  const valid = amount.trim() !== '' && Number.isFinite(value) && value >= 0;
  // Picking a plan (or a currency for a listed plan) fills in its official price; the user can still edit it.
  const pick = (nextPlan: string, nextCurrency: Currency) => {
    setPlan(nextPlan);
    setCurrency(nextCurrency);
    const price = priceOf(nextPlan, nextCurrency);
    if (price !== null) setAmount(price);
  };
  const isDefault =
    !!defaultSub &&
    !!subscription &&
    subscription.plan === defaultSub.plan &&
    subscription.since === defaultSub.since &&
    subscription.paid.amount === defaultSub.paid.amount &&
    subscription.paid.currency === defaultSub.paid.currency;

  return (
    <form
      className="paid-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || !sinceOk) return;
        setSubscription(partner.id, { ...(plan ? { plan } : {}), paid: { amount: value, currency }, ...(since ? { since } : {}) });
        onDone();
      }}
    >
      <label className="paid-editor-row">
        <span>{t('usage.plan')}</span>
        <select className="paid-select paid-plan" value={plan} onChange={(e) => pick(e.target.value, currency)}>
          {plans.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
          <option value="">{t('usage.planOther')}</option>
        </select>
      </label>
      <label className="paid-editor-row">
        <span>{t('usage.paidAmount')}</span>
        <input
          className="paid-input num"
          aria-label={t('usage.paidAmount')}
          inputMode="decimal"
          value={amount}
          aria-invalid={!valid}
          onChange={(e) => setAmount(e.target.value)}
          autoFocus
        />
        <select className="paid-select" value={currency} onChange={(e) => pick(plan, e.target.value as Currency)} aria-label={t('usage.currency')}>
          {CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {t(`usage.currency.${c}` as MessageKey)}
            </option>
          ))}
        </select>
      </label>
      <label className="paid-editor-row">
        <span>{t('usage.since')}</span>
        <input className="paid-input num" type="date" min="2000-01-01" max={latest} value={since}
          aria-invalid={!sinceOk} onChange={(e) => setSince(e.target.value)} />
      </label>
      <div className="paid-editor-hint">{t('usage.sinceHint')}</div>
      <div className="paid-editor-hint">{t('usage.paidZeroHint')}</div>
      <div className="paid-editor-actions">
        {subscription ? (
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => {
              setSubscription(partner.id, null);
              onDone();
            }}
            disabled={isDefault}
          >
            {defaultSub ? t('usage.useDefault') : t('usage.clearPlan')}
          </button>
        ) : null}
        <span style={{ flex: 1 }} />
        <button type="button" className="btn sm" onClick={onDone}>
          {t('usage.cancel')}
        </button>
        <button type="submit" className="btn sm primary" disabled={!valid || !sinceOk}>
          {t('usage.save')}
        </button>
      </div>
    </form>
  );
}

export function moneyFormatters(currency: Currency, fx: FxTable, locale: string) {
  const money = (amount: number) => formatMoney(amount, currency, locale);
  return { money, moneyFromUsd: (usd: number) => money(convert(usd, 'USD', currency, fx)) };
}
