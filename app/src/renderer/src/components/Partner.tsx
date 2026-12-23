import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { Effort, Partner, QuotaWindow } from '@/mock/data';
import { deepseekWindow } from '@/lib/deepseekWindow';
import { useAvatarFaces } from '@/lib/avatars';
import { AgentLogo, hasAgentLogo } from '@/components/AgentLogo';
import { BrandLogo, hasBrandLogo } from '@/components/BrandLogo';

export function PartnerBadge({ partner, size = 'sm' }: { partner: Partner; size?: 'sm' | 'md' }) {
  // The AI娘 face when the user downloaded the pictures and chose them (Settings → 外观).
  const face = useAvatarFaces()[partner.id];
  if (face) return <img className={`p-badge ${size} p-face`} src={face} alt="" aria-hidden="true" draggable={false} />;
  return (
    <span className={`p-badge ${size}`} style={{ background: partner.color }} aria-hidden="true">
      {hasAgentLogo(partner.id) ? <AgentLogo id={partner.id} /> : hasBrandLogo(partner.provider) ? <BrandLogo provider={partner.provider} /> : partner.initial}
    </span>
  );
}

/**
 * How much of the 5-hour / 7-day quota is used, as a ring. Every quota number in the app counts what is used.
 * Nothing for pay-as-you-go partners or when no number is known yet. Grey when the number is old.
 * With `label`, the percentage sits inside the ring.
 */
export function QuotaRing({ quota, size = 18, label = false, nativeTip = true }: { quota: QuotaWindow; size?: number; label?: boolean; nativeTip?: boolean }) {
  const { t } = useI18n();
  if (quota.kind === 'metered' || quota.usedPercent === null) return null;
  const used = Math.round(Math.max(0, Math.min(100, quota.usedPercent)));
  const level = quota.staleMinutes ? 'stale' : used >= 90 ? 'low' : used >= 70 ? 'mid' : 'ok';
  const window = quota.kind === 'h5' ? t('home.windowHours', { hours: 5 }) : t('home.windowWeek');
  const text =
    t('partner.quotaUsed', { window, used }) + (quota.staleMinutes ? ` · ${t('home.quotaAgo', { minutes: quota.staleMinutes })}` : '');
  const stroke = size >= 26 ? 3 : 2.4;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <span className="quota-ring" data-level={level} title={nativeTip ? text : undefined} role="img" aria-label={text} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle className="quota-ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} fill="none" />
        <circle
          className="quota-ring-arc"
          cx={size / 2}
          cy={size / 2}
          r={r}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={`${(c * used) / 100} ${c}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      {label ? <span className="quota-ring-num">{used}%</span> : null}
    </span>
  );
}

/** Small orbit icon whose speed follows the effort level (kept from the old app's effort animation). */
export function EffortOrbit({ effort }: { effort: Effort }) {
  return (
    <span className={`effort-orbit effort-${effort}`} aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
        <ellipse cx="12" cy="12" rx="9.5" ry="4.5" transform="rotate(-30 12 12)" stroke="currentColor" strokeWidth="2" />
        <ellipse cx="12" cy="12" rx="9.5" ry="4.5" transform="rotate(35 12 12)" stroke="currentColor" strokeWidth="1.4" opacity="0.65" />
        <circle cx="12" cy="12" r="2.6" fill="currentColor" />
        <circle className="effort-planet" cx="19.5" cy="7.5" r="2.2" fill="#D97757" />
      </svg>
    </span>
  );
}

export function useEffortLabel() {
  const { t } = useI18n();
  return (effort: Effort) => t(`effort.${effort}` as MessageKey);
}

function useNow(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** "高峰 · 还有 1 小时 20 分转空闲" — shown wherever DeepSeek prices or the desktop pet appear. */
export function DeepseekWindowTag({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n();
  const { peak, minutesToSwitch } = deepseekWindow(useNow());
  const h = Math.floor(minutesToSwitch / 60);
  const m = minutesToSwitch % 60;
  const time = h > 0 ? t('common.hoursMinutes', { h, m }) : t('common.minutes', { m });
  const label = peak ? t('deepseek.peak') : t('deepseek.offpeak');
  const next = peak ? t('deepseek.offpeak') : t('deepseek.peak');
  return (
    <span className={`pill ${peak ? 'warn' : 'ok'} ds-window`} title={t('deepseek.switchIn', { time, next })}>
      {label}
      {compact ? null : <span className="ds-window-next"> · {t('deepseek.switchIn', { time, next })}</span>}
    </span>
  );
}
