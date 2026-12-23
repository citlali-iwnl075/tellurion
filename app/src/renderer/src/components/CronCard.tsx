// Settings card: 「定时任务」 (S108-B). Lists the service's cron jobs with plain-language state,
// and edits them through common schedule options (daily / weekdays / weekly / every N hours / custom cron).
import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  Channel,
  CronJob,
  CreateCronJob,
  Partner as WirePartner,
  PatchCronJob,
  TeamMember,
} from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { onServiceEvent, serviceBridge, type ServiceBridge } from '@/lib/service';
import { MAX_RECIPIENTS } from '../../../shared/recipientLimit';
import { DailyBriefSection } from './DailyBriefSection';
import {
  buildCron,
  clockText,
  cronBridgeErrorKey,
  cronErrorKey,
  cronState,
  DEFAULT_SCHEDULE,
  formatCronWhen,
  HOURS_MAX,
  HOURS_MIN,
  newCronRequestId,
  parseCron,
  validateSchedule,
  WEEK_DAYS,
  type CronSchedule,
} from '@/lib/cronExpr';

type T = ReturnType<typeof useI18n>['t'];

type CronBridge = {
  cronJobs: NonNullable<ServiceBridge['cronJobs']>;
  createCronJob: NonNullable<ServiceBridge['createCronJob']>;
  updateCronJob: NonNullable<ServiceBridge['updateCronJob']>;
  deleteCronJob: NonNullable<ServiceBridge['deleteCronJob']>;
  runCronJob: NonNullable<ServiceBridge['runCronJob']>;
  channels?: ServiceBridge['channels'];
  partners?: ServiceBridge['partners'];
};

/** Returns the cron subset of the service bridge, or null when the preload/demo lacks it. */
export function cronBridgeOf(b: ServiceBridge | undefined | null): CronBridge | null {
  if (!b) return null;
  if (
    typeof b.cronJobs !== 'function' ||
    typeof b.createCronJob !== 'function' ||
    typeof b.updateCronJob !== 'function' ||
    typeof b.deleteCronJob !== 'function' ||
    typeof b.runCronJob !== 'function'
  ) {
    return null;
  }
  return b as unknown as CronBridge;
}

const DAY_KEYS: Record<number, MessageKey> = {
  1: 'cron.day.mon',
  2: 'cron.day.tue',
  3: 'cron.day.wed',
  4: 'cron.day.thu',
  5: 'cron.day.fri',
  6: 'cron.day.sat',
  0: 'cron.day.sun',
};

const REPEAT_KINDS: CronSchedule['kind'][] = ['daily', 'weekdays', 'weekly', 'everyHours', 'custom'];

function repeatLabel(kind: CronSchedule['kind'], t: T): string {
  switch (kind) {
    case 'daily':
      return t('cron.repeat.daily');
    case 'weekdays':
      return t('cron.repeat.weekdays');
    case 'weekly':
      return t('cron.repeat.weekly');
    case 'everyHours':
      return t('cron.repeat.everyHours');
    case 'custom':
      return t('cron.repeat.custom');
  }
}

function describeSchedule(s: CronSchedule, t: T): string {
  switch (s.kind) {
    case 'daily':
      return t('cron.sched.daily', { time: clockText(s.hour, s.minute) });
    case 'weekdays':
      return t('cron.sched.weekdays', { time: clockText(s.hour, s.minute) });
    case 'weekly': {
      const days = WEEK_DAYS.filter((d) => s.days.includes(d))
        .map((d) => t(DAY_KEYS[d]))
        .join(t('cron.daySep'));
      return t('cron.sched.weekly', { days: days || '—', time: clockText(s.hour, s.minute) });
    }
    case 'everyHours':
      return s.minute === 0
        ? t('cron.sched.everyHours', { n: String(s.hours) })
        : t('cron.sched.everyHoursAt', { n: String(s.hours), m: String(s.minute) });
    case 'custom':
      return t('cron.sched.custom', { expr: s.expr.trim() || '…' });
  }
}

function describeExpr(expr: string, t: T): string {
  return describeSchedule(parseCron(expr), t);
}

function partnerName(id: string, partners: Map<string, WirePartner>): string {
  return partners.get(id)?.name?.trim() || id;
}

function channelMembers(channel: Channel): TeamMember[] {
  if (Array.isArray(channel.members) && channel.members.length) return channel.members;
  return (channel.memberIds ?? []).map((partnerId) => ({ partnerId, nickname: null }));
}

function recipientName(channel: Channel, partnerId: string, partners: Map<string, WirePartner>): string {
  const member = channelMembers(channel).find((m) => m.partnerId === partnerId);
  return member?.nickname?.trim() || partners.get(partnerId)?.name?.trim() || partnerId;
}

function channelLabel(channel: Channel, partners: Map<string, WirePartner>, t: T): string {
  if (channel.kind === 'team') return t('cron.target.team', { name: channel.name });
  const name = channel.partnerId ? partnerName(channel.partnerId, partners) : channel.name;
  return t('cron.target.direct', { name });
}

function deriveJobName(text: string): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  return Array.from(clean).slice(0, 24).join('');
}

function scheduleBase(s: CronSchedule): { hour: number; minute: number; days: number[]; hours: number } {
  const fallback = { hour: 9, minute: 0, days: [1], hours: 2 };
  if (s.kind === 'custom') {
    const p = parseCron(s.expr);
    if (p.kind === 'daily' || p.kind === 'weekdays') return { ...fallback, hour: p.hour, minute: p.minute };
    if (p.kind === 'weekly') return { ...fallback, hour: p.hour, minute: p.minute, days: p.days };
    if (p.kind === 'everyHours') return { ...fallback, minute: p.minute, hours: p.hours };
    return fallback;
  }
  if (s.kind === 'everyHours') return { ...fallback, minute: s.minute, hours: s.hours };
  if (s.kind === 'weekly') return { ...fallback, hour: s.hour, minute: s.minute, days: s.days };
  return { ...fallback, hour: s.hour, minute: s.minute };
}

function switchScheduleKind(s: CronSchedule, kind: CronSchedule['kind']): CronSchedule {
  if (s.kind === kind) return s;
  const base = scheduleBase(s);
  switch (kind) {
    case 'daily':
      return { kind: 'daily', hour: base.hour, minute: base.minute };
    case 'weekdays':
      return { kind: 'weekdays', hour: base.hour, minute: base.minute };
    case 'weekly':
      return { kind: 'weekly', days: base.days.length ? base.days : [1], hour: base.hour, minute: base.minute };
    case 'everyHours':
      return { kind: 'everyHours', hours: base.hours, minute: base.minute };
    case 'custom':
      return { kind: 'custom', expr: buildCron(s) };
  }
}

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => h);
const MINUTE_OPTIONS = Array.from({ length: 60 }, (_, m) => m);

function CronScheduleEditor({
  schedule,
  onChange,
  disabled,
  t,
}: {
  schedule: CronSchedule;
  onChange: (s: CronSchedule) => void;
  disabled: boolean;
  t: T;
}) {
  const kind = schedule.kind;
  const base = scheduleBase(schedule);
  const minute = base.minute;
  const toggleDay = (day: number): void => {
    if (schedule.kind !== 'weekly') return;
    const has = schedule.days.includes(day);
    const next = has ? schedule.days.filter((d) => d !== day) : [...schedule.days, day];
    onChange({ ...schedule, days: next });
  };

  return (
    <div className="cron-schedule">
      <div className="cron-field">
        <label className="cron-label" htmlFor="cron-repeat">
          {t('cron.form.when')}
        </label>
        <select
          id="cron-repeat"
          className="cron-input"
          value={kind}
          disabled={disabled}
          onChange={(e) => onChange(switchScheduleKind(schedule, e.target.value as CronSchedule['kind']))}
        >
          {REPEAT_KINDS.map((k) => (
            <option key={k} value={k}>
              {repeatLabel(k, t)}
            </option>
          ))}
        </select>
      </div>

      {kind === 'custom' ? (
        <div className="cron-field">
          <label className="cron-label" htmlFor="cron-custom">
            {t('cron.form.customLabel')}
          </label>
          <input
            id="cron-custom"
            className="cron-input cron-expr-input"
            type="text"
            maxLength={128}
            value={schedule.expr}
            placeholder={t('cron.form.customPlaceholder')}
            disabled={disabled}
            onChange={(e) => onChange({ kind: 'custom', expr: e.target.value })}
          />
          <p className="cron-hint">{t('cron.form.customHint')}</p>
        </div>
      ) : null}

      {kind === 'weekly' ? (
        <div className="cron-field">
          <span className="cron-label" id="cron-days-label">
            {t('cron.form.days')}
          </span>
          <div className="cron-days" role="group" aria-labelledby="cron-days-label">
            {WEEK_DAYS.map((d) => {
              const on = schedule.kind === 'weekly' && schedule.days.includes(d);
              return (
                <button
                  key={d}
                  type="button"
                  className={`cron-day-btn${on ? ' on' : ''}`}
                  aria-pressed={on}
                  aria-label={t(DAY_KEYS[d])}
                  disabled={disabled}
                  onClick={() => toggleDay(d)}
                >
                  {t(DAY_KEYS[d])}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {kind === 'everyHours' ? (
        <div className="cron-time-row">
          <div className="cron-field">
            <label className="cron-label" htmlFor="cron-hours">
              {t('cron.form.hoursLabel')}
            </label>
            <input
              id="cron-hours"
              className="cron-input cron-hours-input"
              type="number"
              min={HOURS_MIN}
              max={HOURS_MAX}
              step={1}
              value={Number.isFinite(schedule.hours) ? String(schedule.hours) : ''}
              disabled={disabled}
              onChange={(e) =>
                onChange({
                  kind: 'everyHours',
                  hours: e.target.value === '' ? NaN : Number(e.target.value),
                  minute,
                })
              }
            />
          </div>
          <div className="cron-field">
            <label className="cron-label" htmlFor="cron-every-minute">
              {t('cron.form.minute')}
            </label>
            <select
              id="cron-every-minute"
              className="cron-input cron-minute-select"
              value={minute}
              disabled={disabled}
              onChange={(e) => onChange({ kind: 'everyHours', hours: base.hours, minute: Number(e.target.value) })}
            >
              {MINUTE_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {String(m).padStart(2, '0')}
                </option>
              ))}
            </select>
          </div>
        </div>
      ) : null}

      {kind === 'daily' || kind === 'weekdays' || kind === 'weekly' ? (
        <div className="cron-time-row">
          <div className="cron-field">
            <label className="cron-label" htmlFor="cron-hour">
              {t('cron.form.hour')}
            </label>
            <select
              id="cron-hour"
              className="cron-input cron-hour-select"
              value={base.hour}
              disabled={disabled}
              onChange={(e) => {
                const hour = Number(e.target.value);
                if (schedule.kind === 'daily') onChange({ kind: 'daily', hour, minute });
                else if (schedule.kind === 'weekdays') onChange({ kind: 'weekdays', hour, minute });
                else if (schedule.kind === 'weekly') onChange({ ...schedule, hour });
              }}
            >
              {HOUR_OPTIONS.map((h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, '0')}
                </option>
              ))}
            </select>
          </div>
          <div className="cron-field">
            <label className="cron-label" htmlFor="cron-minute">
              {t('cron.form.minute')}
            </label>
            <select
              id="cron-minute"
              className="cron-input cron-minute-select"
              value={minute}
              disabled={disabled}
              onChange={(e) => {
                const m = Number(e.target.value);
                if (schedule.kind === 'daily') onChange({ kind: 'daily', hour: base.hour, minute: m });
                else if (schedule.kind === 'weekdays') onChange({ kind: 'weekdays', hour: base.hour, minute: m });
                else if (schedule.kind === 'weekly') onChange({ ...schedule, minute: m });
              }}
            >
              {MINUTE_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {String(m).padStart(2, '0')}
                </option>
              ))}
            </select>
          </div>
        </div>
      ) : null}

      <p className="cron-preview">
        {kind === 'custom'
          ? t('cron.form.preview', {
              expr: buildCron(schedule) || '…',
              text: t('cron.sched.customLabel'),
            })
          : describeSchedule(schedule, t)}
      </p>
    </div>
  );
}

function CronEditor({
  bridge,
  channels,
  partners,
  initial,
  t,
  onCancel,
  onSaved,
}: {
  bridge: CronBridge;
  channels: Channel[];
  partners: Map<string, WirePartner>;
  initial: CronJob | null;
  t: T;
  onCancel: () => void;
  onSaved: (job: CronJob) => void;
}) {
  const initChannel = (): string => {
    if (initial) return initial.channelId;
    return channels.find((c) => c.kind === 'team')?.id ?? channels[0]?.id ?? '';
  };
  const [name, setName] = useState(initial ? initial.name : '');
  const [channelId, setChannelId] = useState(initChannel);
  // Team recipients: empty = 全体 (same as the team composer); otherwise the picked partner ids.
  const [targets, setTargets] = useState<string[]>(() => {
    const ch = channels.find((c) => c.id === initChannel());
    if (!ch || ch.kind !== 'team') return [];
    const memberIds = channelMembers(ch).map((m) => m.partnerId);
    return (initial?.recipientIds ?? []).filter((id) => memberIds.includes(id));
  });
  const [text, setText] = useState(initial ? initial.text : '');
  const [schedule, setSchedule] = useState<CronSchedule>(() =>
    initial ? parseCron(initial.expr) : DEFAULT_SCHEDULE,
  );
  const [onMissed, setOnMissed] = useState(initial ? initial.onMissed === 'run_once' : false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const selectedChannel = useMemo(() => channels.find((c) => c.id === channelId), [channels, channelId]);
  const members = selectedChannel && selectedChannel.kind === 'team' ? channelMembers(selectedChannel) : [];

  const handleChannelChange = (nextId: string): void => {
    setFormError(null);
    setChannelId(nextId);
    const ch = channels.find((c) => c.id === nextId);
    if (ch && ch.kind === 'team') {
      const ids = channelMembers(ch).map((m) => m.partnerId);
      setTargets((prev) => prev.filter((id) => ids.includes(id)));
    } else {
      setTargets([]);
    }
  };

  const toggleTarget = (id: string): void => {
    // S256: first-round recipients cap 12 — refuse the 13th pick and say so right away.
    if (!targets.includes(id) && targets.length >= MAX_RECIPIENTS) {
      setFormError(t('recipient.limit'));
      return;
    }
    setFormError(null);
    setTargets((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (saving) return;
    setFormError(null);
    if (!selectedChannel) {
      setFormError(t('cron.val.noTarget'));
      return;
    }
    if (selectedChannel.kind === 'team' && members.length === 0) {
      setFormError(t('cron.val.noRecipient'));
      return;
    }
    const body = text.trim();
    if (!body) {
      setFormError(t('cron.val.noText'));
      return;
    }
    const scheduleError = validateSchedule(schedule);
    if (scheduleError) {
      const key: MessageKey =
        scheduleError === 'noDays'
          ? 'cron.val.noDays'
          : scheduleError === 'badHours'
            ? 'cron.val.badHours'
            : scheduleError === 'badCron'
              ? 'cron.val.badCron'
              : 'cron.val.badTime';
      setFormError(t(key));
      return;
    }
    const expr = buildCron(schedule);
    const finalName = name.trim() || deriveJobName(body);
    // S113: 「全体」(nothing picked) sends an empty list; the service stores NULL = every active member at fire time.
    const recipientIds =
      selectedChannel.kind === 'team'
        ? targets.length === 0
          ? []
          : members.map((m) => m.partnerId).filter((id) => targets.includes(id))
        : undefined;
    // S256: also guards a saved job that already holds more than 12 recipients.
    if (recipientIds && recipientIds.length > MAX_RECIPIENTS) {
      setFormError(t('recipient.limit'));
      return;
    }
    const onMissedValue = onMissed ? 'run_once' : 'skip';
    setSaving(true);
    try {
      if (initial) {
        const patch: PatchCronJob = {
          requestId: newCronRequestId(),
          expectedUpdatedAt: initial.updatedAt,
          name: finalName,
          expr,
          channelId: selectedChannel.id,
          text: body,
          onMissed: onMissedValue,
          ...(recipientIds ? { recipientIds } : {}),
        };
        const res = await bridge.updateCronJob(initial.id, patch);
        if (!res.ok) {
          setFormError(t(cronBridgeErrorKey(res.code) as MessageKey));
          return;
        }
        onSaved(res.data);
      } else {
        const req: CreateCronJob = {
          requestId: newCronRequestId(),
          name: finalName,
          expr,
          channelId: selectedChannel.id,
          text: body,
          onMissed: onMissedValue,
          ...(recipientIds ? { recipientIds } : {}),
        };
        const res = await bridge.createCronJob(req);
        if (!res.ok) {
          setFormError(t(cronBridgeErrorKey(res.code) as MessageKey));
          return;
        }
        onSaved(res.data);
      }
    } catch {
      setFormError(t('cron.error.generic'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="cron-editor"
      aria-label={initial ? t('cron.form.edit') : t('cron.form.create')}
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
      noValidate
    >
      <h3 className="cron-editor-title">{initial ? t('cron.form.edit') : t('cron.form.create')}</h3>

      <div className="cron-field">
        <label className="cron-label" htmlFor="cron-name">
          {t('cron.form.name')}
        </label>
        <input
          id="cron-name"
          className="cron-input"
          type="text"
          maxLength={80}
          value={name}
          placeholder={t('cron.form.namePlaceholder')}
          disabled={saving}
          onChange={(e) => {
            setName(e.target.value);
            setFormError(null);
          }}
        />
      </div>

      <div className="cron-field">
        <label className="cron-label" htmlFor="cron-target">
          {t('cron.form.to')}
        </label>
        <select
          id="cron-target"
          className="cron-input"
          value={channelId}
          disabled={saving}
          onChange={(e) => handleChannelChange(e.target.value)}
        >
          {channelId === '' ? <option value="">{t('cron.form.targetPlaceholder')}</option> : null}
          {channelId !== '' && !channels.some((c) => c.id === channelId) ? (
            <option value={channelId}>{t('cron.target.unknown')}</option>
          ) : null}
          {channels.map((c) => (
            <option key={c.id} value={c.id}>
              {channelLabel(c, partners, t)}
            </option>
          ))}
        </select>
      </div>

      {selectedChannel?.kind === 'team' ? (
        <div className="cron-field">
          <span className="cron-label" id="cron-recipients-label">
            {t('cron.form.recipient')}
          </span>
          <div className="target-row cron-targets" role="group" aria-labelledby="cron-recipients-label">
            <button
              type="button"
              className={`target-chip${targets.length === 0 ? ' active' : ''}`}
              aria-pressed={targets.length === 0}
              disabled={saving}
              onClick={() => {
                setTargets([]);
                setFormError(null);
              }}
            >
              {t('home.everyone')}
            </button>
            {members.map((m) => {
              const on = targets.includes(m.partnerId);
              return (
                <button
                  key={m.partnerId}
                  type="button"
                  className={`target-chip${on ? ' active' : ''}`}
                  aria-pressed={on}
                  disabled={saving}
                  onClick={() => toggleTarget(m.partnerId)}
                >
                  {recipientName(selectedChannel, m.partnerId, partners)}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="cron-field">
        <label className="cron-label" htmlFor="cron-text">
          {t('cron.form.text')}
        </label>
        <textarea
          id="cron-text"
          className="cron-input cron-textarea"
          rows={3}
          value={text}
          placeholder={t('cron.form.textPlaceholder')}
          disabled={saving}
          onChange={(e) => {
            setText(e.target.value);
            setFormError(null);
          }}
        />
      </div>

      <CronScheduleEditor
        schedule={schedule}
        onChange={(next) => {
          setSchedule(next);
          setFormError(null);
        }}
        disabled={saving}
        t={t}
      />

      <div className="cron-field cron-missed-row">
        <button
          type="button"
          role="switch"
          aria-checked={onMissed}
          aria-label={t('cron.form.missed')}
          className={`dc-switch${onMissed ? ' on' : ''}`}
          disabled={saving}
          onClick={() => {
            setOnMissed((v) => !v);
            setFormError(null);
          }}
        >
          <span />
        </button>
        <div className="cron-missed-copy">
          <span className="cron-missed-label">{t('cron.form.missed')}</span>
          <p className="cron-hint">{t('cron.form.missedHint')}</p>
        </div>
      </div>

      {formError ? (
        <p className="composer-error cron-error" role="alert">
          {formError}
        </p>
      ) : null}

      <div className="cron-actions">
        <button type="submit" className="btn primary sm cron-save" disabled={saving}>
          {t('cron.form.save')}
        </button>
        <button type="button" className="btn ghost sm cron-cancel" disabled={saving} onClick={onCancel}>
          {t('cron.cancel')}
        </button>
      </div>
    </form>
  );
}

export function CronCard() {
  const dispatchBlocked = useDispatchBlocked();
  const { t } = useI18n();
  const bridge = cronBridgeOf(serviceBridge());

  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [partners, setPartners] = useState<Map<string, WirePartner>>(() => new Map());
  const [targetsError, setTargetsError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ mode: 'create' } | { mode: 'edit'; job: CronJob } | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    try {
      const res = await bridge.cronJobs();
      if (res.ok) {
        setJobs(res.data.items);
        setLoadError(null);
      } else {
        setLoadError(t(cronBridgeErrorKey(res.code) as MessageKey));
      }
    } catch {
      setLoadError(t('cron.error.generic'));
    }
  }, [bridge, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    let version = 0;
    const run = async (): Promise<void> => {
      const ticket = ++version;
      try {
        const [chRes, paRes] = await Promise.all([
          typeof bridge.channels === 'function' ? bridge.channels() : Promise.resolve(null),
          typeof bridge.partners === 'function' ? bridge.partners() : Promise.resolve(null),
        ]);
        if (!alive || ticket !== version) return;
        setTargetsError(false);
        if (chRes && chRes.ok) setChannels(chRes.data.items);
        else if (chRes) setTargetsError(true);
        if (paRes && paRes.ok) setPartners(new Map(paRes.data.items.map((p) => [p.id, p])));
        else if (paRes) setTargetsError(true);
      } catch {
        if (alive && ticket === version) setTargetsError(true);
      }
    };
    const off = serviceBridge()?.setPartnerAccess ? onServiceEvent(e => {
      if (e === 'reset' || e.kind === 'partnersChanged' || e.kind === 'channelsChanged') void run();
    }) : undefined;
    void run();
    return () => {
      off?.();
      alive = false;
    };
  }, [bridge]);

  const channelById = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const c of channels ?? []) map.set(c.id, c);
    return map;
  }, [channels]);

  const applyJob = (job: CronJob): void => {
    setJobs((prev) => {
      if (!prev) return [job];
      return prev.some((j) => j.id === job.id) ? prev.map((j) => (j.id === job.id ? job : j)) : [...prev, job];
    });
  };

  if (!bridge) return null;

  const locked = busy !== null;
  const canTargetEdit = channels !== null && !targetsError;

  const handleToggle = async (job: CronJob): Promise<void> => {
    if (locked) return;
    setBusy(`toggle:${job.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await bridge.updateCronJob(job.id, {
        requestId: newCronRequestId(),
        expectedUpdatedAt: job.updatedAt,
        enabled: !job.enabled,
      });
      if (!res.ok) {
        setError(t(cronBridgeErrorKey(res.code) as MessageKey));
        return;
      }
      applyJob(res.data);
    } catch {
      setError(t('cron.error.generic'));
    } finally {
      setBusy(null);
    }
  };

  const handleRun = async (job: CronJob): Promise<void> => {
    if (locked) return;
    setBusy(`run:${job.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await bridge.runCronJob(job.id, newCronRequestId());
      if (!res.ok) {
        setError(t(cronBridgeErrorKey(res.code) as MessageKey));
        return;
      }
      setNotice(t('cron.runDone'));
      await reload();
    } catch {
      setError(t('cron.error.generic'));
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (job: CronJob): Promise<void> => {
    if (locked) return;
    setBusy(`delete:${job.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await bridge.deleteCronJob(job.id, newCronRequestId());
      if (!res.ok) {
        setError(t(cronBridgeErrorKey(res.code) as MessageKey));
        return;
      }
      setJobs((prev) => (prev ? prev.filter((j) => j.id !== job.id) : prev));
      setConfirmId(null);
      setEditing((cur) => (cur && cur.mode === 'edit' && cur.job.id === job.id ? null : cur));
    } catch {
      setError(t('cron.error.generic'));
    } finally {
      setBusy(null);
    }
  };

  const renderState = (job: CronJob) => {
    const st = cronState(job);
    switch (st.kind) {
      case 'never':
        return <span className="cron-state-text">{job.enabled ? t('cron.state.never') : t('cron.state.disabled')}</span>;
      case 'ok':
        return (
          <>
            <span className="cron-state-text">{t('cron.state.ok')}</span>
            {st.at ? <span className="cron-state-at">{formatCronWhen(st.at)}</span> : null}
          </>
        );
      case 'missed':
        return (
          <>
            <span className="cron-state-text">{t('cron.state.missed')}</span>
            {st.at ? <span className="cron-state-at">{formatCronWhen(st.at)}</span> : null}
          </>
        );
      case 'error':
        return (
          <>
            <span className="cron-state-text">
              {t('cron.state.error', { reason: t(cronErrorKey(st.reason) as MessageKey) })}
            </span>
            {st.at ? <span className="cron-state-at">{formatCronWhen(st.at)}</span> : null}
          </>
        );
      case 'autoDisabled':
        return (
          <>
            <span className="cron-state-text">{t('cron.state.autoDisabled')}</span>
            <span className="cron-state-hint">{t('cron.state.autoDisabledHint')}</span>
          </>
        );
    }
  };

  const renderTarget = (job: CronJob): string => {
    const channel = channelById.get(job.channelId);
    if (!channel) return t('cron.target.unknown');
    if (channel.kind === 'team') {
      const ids = job.recipientIds ?? [];
      const who = ids.length
        ? ids.map((id) => recipientName(channel, id, partners)).join(t('cron.daySep'))
        : t('home.everyone');
      return `${t('cron.target.team', { name: channel.name })}· ${who}`;
    }
    return channelLabel(channel, partners, t);
  };

  return (
    <section className="card s-card cron-card" aria-labelledby="cron-title">
      <div className="s-card-head">
        <div>
          <h2 id="cron-title" className="s-card-title">
            {t('cron.title')}
          </h2>
          <p className="skills-hint">{t('cron.hint')}</p>
        </div>
        <button
          type="button"
          className="btn primary sm cron-add"
          disabled={locked || editing !== null || !canTargetEdit}
          onClick={() => {
            setError(null);
            setNotice(null);
            setConfirmId(null);
            setEditing({ mode: 'create' });
          }}
        >
          {t('cron.add')}
        </button>
      </div>

      {targetsError ? (
        <p className="composer-error cron-error" role="alert">
          {t('cron.error.channels')}
        </p>
      ) : null}

      {editing ? (
        <CronEditor
          bridge={bridge}
          channels={channels ?? []}
          partners={partners}
          initial={editing.mode === 'edit' ? editing.job : null}
          t={t}
          onCancel={() => setEditing(null)}
          onSaved={(job) => {
            applyJob(job);
            setEditing(null);
            setConfirmId(null);
          }}
        />
      ) : null}

      {error ? (
        <p className="composer-error cron-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="kb-note cron-notice" role="status">
          {notice}
        </p>
      ) : null}

      {loadError ? (
        <div className="cron-load-error">
          <p className="composer-error cron-error" role="alert">
            {loadError}
          </p>
          <button
            type="button"
            className="btn ghost sm cron-reload"
            disabled={locked}
            onClick={() => {
              setLoadError(null);
              void reload();
            }}
          >
            {t('cron.reload')}
          </button>
        </div>
      ) : jobs === null ? (
        <p className="kb-note">{t('cron.loading')}</p>
      ) : jobs.length === 0 ? (
        <p className="kb-note cron-empty">{t('cron.empty')}</p>
      ) : (
        <ul className="skills-list cron-list" aria-label={t('cron.listLabel')}>
          {jobs.map((job) => (
            <li key={job.id} className={`skills-row cron-row${job.enabled ? '' : ' is-off'}`}>
              <div className="cron-row-main">
                <div className="cron-row-head">
                  <span className="skills-name cron-name">{job.name}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={job.enabled}
                    aria-label={t('cron.toggleLabel', { name: job.name })}
                    className={`dc-switch${job.enabled ? ' on' : ''}`}
                    disabled={locked}
                    onClick={() => {
                      void handleToggle(job);
                    }}
                  >
                    <span />
                  </button>
                </div>
                <p className="cron-text">{job.text}</p>
                <dl className="cron-meta">
                  <div className="cron-meta-item">
                    <dt>{t('cron.field.to')}</dt>
                    <dd className="cron-to" title={renderTarget(job)}>
                      {renderTarget(job)}
                    </dd>
                  </div>
                  <div className="cron-meta-item">
                    <dt>{t('cron.field.when')}</dt>
                    <dd>
                      {parseCron(job.expr).kind === 'custom' ? (
                        <>
                          <span className="cron-when-text">{t('cron.sched.customLabel')}</span>{' '}
                          <code className="cron-expr-code">{job.expr}</code>
                        </>
                      ) : (
                        <span className="cron-when-text">{describeExpr(job.expr, t)}</span>
                      )}
                    </dd>
                  </div>
                  <div className="cron-meta-item">
                    <dt>{t('cron.field.next')}</dt>
                    <dd className="cron-next">
                      {job.enabled && job.nextRunAt
                        ? formatCronWhen(job.nextRunAt)
                        : t('cron.next.disabled')}
                    </dd>
                  </div>
                  <div className="cron-meta-item">
                    <dt>{t('cron.field.last')}</dt>
                    <dd className={`cron-state is-${cronState(job).kind}`}>{renderState(job)}</dd>
                  </div>
                </dl>
              </div>
              <div className="cron-actions">
                <button
                  type="button"
                  className="btn ghost sm cron-run"
                  title={dispatchBlocked ? t('dispatch.off') : undefined}
                  disabled={dispatchBlocked || locked || editing !== null}
                  onClick={() => {
                    void handleRun(job);
                  }}
                >
                  {t('cron.action.run')}
                </button>
                <button
                  type="button"
                  className="btn ghost sm cron-edit"
                  disabled={locked || editing !== null || !canTargetEdit}
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setConfirmId(null);
                    setEditing({ mode: 'edit', job });
                  }}
                >
                  {t('cron.action.edit')}
                </button>
                <button
                  type="button"
                  className="btn ghost sm cron-delete"
                  disabled={locked || editing !== null}
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setConfirmId(job.id);
                  }}
                >
                  {t('cron.action.delete')}
                </button>
              </div>
              {confirmId === job.id ? (
                <div className="cron-confirm" role="alertdialog" aria-label={t('cron.delete.confirmTitle')}>
                  <p className="cron-confirm-text">{t('cron.delete.confirmText', { name: job.name })}</p>
                  <div className="cron-actions">
                    <button
                      type="button"
                      className="btn danger sm cron-confirm-delete"
                      disabled={locked}
                      onClick={() => {
                        void handleDelete(job);
                      }}
                    >
                      {t('cron.delete.submit')}
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm cron-confirm-cancel"
                      disabled={locked}
                      onClick={() => setConfirmId(null)}
                    >
                      {t('cron.cancel')}
                    </button>
                  </div>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {/* S189 (#155): daily brief preset — responder summary at a fixed time, never wakes a partner. */}
      <DailyBriefSection channels={channels} />
    </section>
  );
}
