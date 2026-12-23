import { isProjectCard } from '../../../shared/memberPermission';
import { EmptyPartners } from '@/components/PartnerAccess';
import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { useModelName } from '@/lib/modelNames';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { PARTNERS, type Partner } from '@/mock/data';
import { useAllPartners } from '@/lib/customPartners';
import { useProfile } from '@/lib/profile';
import { useDisplayName } from '@/components/Profile';
import { AllowRunButton, CommandAccess } from '@/components/CommandAccess';
import { latestResults, useAllCollab, useAskActions, type Ask, type TeamResultRow } from '@/lib/collaboration';
import { createTeam, openTeam, teamDisplayName, teamMembers, useLatestMessages, useTeams } from '@/lib/teams';
import { responderModelLabel } from '@/lib/responderLabel';
import { isOwnAuthor, serviceBridge, useServiceStatus, withRetry } from '@/lib/service';
import { QuoteBar } from '@/components/QuoteBar';
import { AttachButton, useFileDrop } from '@/components/AttachButton';
import { AttachmentChips } from '@/components/AttachmentChips';
import { AttachmentPromptActions } from '@/components/AttachmentPromptActions';
import { AttachmentUnsentNotice } from '@/components/AttachmentUnsentNotice';
import { attachmentErrorKey, useAttachmentDraft } from '@/lib/attachments';
import { attachmentDraftFor, HOME_ATTACHMENT_SCOPE } from '@/lib/attachmentScopes';
import { appendPromptToDraft, requestComposerPrefill } from '@/lib/composerPrefill';
import type { Channel, Message, MessageQuote } from '../../../../../protocol/index';
import { MAX_RECIPIENTS, TOO_MANY_RECIPIENTS } from '../../../shared/recipientLimit';
import { NewTeamDialog } from '@/components/NewTeamDialog';
import { useMonthlyRatio } from '@/lib/useMonthlyRatio';
import { quotaWindowsOf, usePartners, type QuotaWindows } from '@/lib/partnerSettings';
import { useDailyQuota } from '@/lib/dailyQuota';
import { usePulse } from '@/lib/host';
import { waitingByPartner } from '@/lib/partnerStatus';
import { PartnerStatusDot } from '@/components/PartnerStatus';
import { formatRatio } from '@/lib/usage';
import { readHomeDraft, storeHomeDraft } from '@/lib/homeDraft';
import { mentionProblemLine, planSend, prefixMentions } from '@/lib/mentions';
import { appendSpoken } from '@/lib/stt';
import { handleSendKey, useSendKey } from '@/lib/sendKey';
import { VoiceButton } from '@/components/VoiceButton';
import { TranscribeFileButton } from '@/components/TranscribeFileButton';
import { SolarOrbit } from '@/components/Brand';
import { DeepseekWindowTag, EffortOrbit, PartnerBadge, useEffortLabel } from '@/components/Partner';
import { PartnerCard } from '@/components/PartnerCard';
import { MeteredLabel } from '@/components/MeteredLabel';
import { useTeamOverrideSync } from '@/lib/teamOverrides';
import { stripMarkdown } from '@/components/Markdown';
import { answerParts } from '@/lib/shareCard';
import { summaryPreview, SUMMARY_SECTION_KEYS } from '@/lib/summary';

function greetingKey(hour: number, named: boolean) {
  const part = hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 18 ? 'afternoon' : 'evening';
  return `${named ? 'home.greeting' : 'home.greetingAnon'}.${part}` as const;
}

/** #64: reset time as "11:00" today, otherwise "12/25 23:00" (local time). */
export function formatResetTime(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return new Date(now).toDateString() === d.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function QuotaCard({ partner, waiting = 0, pair, now }: { partner: Partner; waiting?: number; pair?: QuotaWindows; now: number }) {
  const { t } = useI18n();
  const modelName = useModelName();
  const effortLabel = useEffortLabel();
  const { quota } = partner;
  // S402: partners without a daily limit have no view at all, so their card is unchanged.
  const { views: dailyViews } = useDailyQuota();
  const dailyView = dailyViews[partner.id];
  const windowLabel =
    quota.kind === 'h5' ? t('home.windowHours', { hours: 5 }) : quota.kind === 'week' ? t('home.windowWeek') : t('home.noLimit');
  // #64: both windows as text (5 hours and 7 days), each with its reset time when known.
  const windows = pair
    ? [
        { key: 'h5', label: t('home.windowHours', { hours: 5 }), q: pair.h5 },
        { key: 'week', label: t('home.windowWeek'), q: pair.week },
      ].filter((w) => w.q.usedPercent !== null)
    : [];
  return (
    <div className="p-card" data-partner-id={partner.id}>
      <div className="p-card-head">
        <div className="p-card-id">
          <PartnerBadge partner={partner} />
          <div>
            <div className="p-name" title={partner.nickname}>{partner.nickname}</div>
            <div className="p-sub" title={`${modelName(partner.model)} · ${effortLabel(partner.effort)}`}>
              {modelName(partner.model)} · {effortLabel(partner.effort)}
            </div>
          </div>
        </div>
        <PartnerStatusDot status={partner.status} waiting={waiting} showText />
      </div>
      <div className="p-quota">
        {windows.length > 0 ? (
          windows.map((w) => (
            <div className="p-quota-row" key={w.key} data-window={w.key}>
              <span>{w.label}</span>
              <span className={`num${w.q.staleMinutes ? ' quota-stale' : ''}`}>
                {w.q.usedPercent}%
                {w.q.resetsAt !== undefined ? ` · ${t('home.quotaResets', { time: formatResetTime(w.q.resetsAt, now) })}` : ''}
                {w.q.staleMinutes ? ` · ${t('home.quotaAgo', { minutes: w.q.staleMinutes })}` : ''}
              </span>
            </div>
          ))
        ) : (
          <div className="p-quota-row">
            <span>{quota.kind === 'metered' ? <MeteredLabel provider={partner.provider} /> : windowLabel}</span>
            {quota.usedPercent === null ? null : (
              <span className={`num${quota.staleMinutes ? ' quota-stale' : ''}`}>
                {quota.usedPercent}%{quota.staleMinutes ? ` · ${t('home.quotaAgo', { minutes: quota.staleMinutes })}` : ''}
              </span>
            )}
          </div>
        )}
        {quota.usedPercent === null ? (
          partner.provider === 'deepseek' ? (
            <DeepseekWindowTag />
          ) : quota.kind !== 'metered' ? (
            <div className="usage-empty">{t('home.quotaUnknown')}</div>
          ) : null
        ) : (
          <div className={`bar-track${quota.staleMinutes ? ' quota-stale' : ''}`}>
            <div className="bar-fill" style={{ width: `${quota.usedPercent}%`, background: partner.color }} />
          </div>
        )}
        {dailyView ? (
          <div
            className={`p-quota-row p-daily-row${dailyView.status === 'near' ? ' quota-near' : ''}${dailyView.status === 'reached' ? ' quota-reached' : ''}`}
            data-daily-quota={partner.id}
            data-daily-status={dailyView.status}
          >
            <span>{t('home.dailyQuota')}</span>
            <span className="num">
              {dailyView.used === null
                ? t('home.dailyQuotaUnknown', { limit: dailyView.limit })
                : t('home.dailyQuotaUsed', { used: dailyView.used, limit: dailyView.limit })}
              {dailyView.since ? ` · ${t('home.dailyQuotaSince', { time: dailyView.since })}` : ''}
              {dailyView.status === 'near' ? ` · ${t('home.dailyQuotaNear')}` : ''}
              {dailyView.status === 'reached' ? ` · ${t('home.dailyQuotaReached')}` : ''}
              {dailyView.status === 'reached' ? ` · ${t('home.dailyQuotaAutoSkip')}` : ''}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function focusKey(a: Ask | undefined): string {
  if (!a) return '';
  if (a.kind === 'summary') return JSON.stringify([a.channelId, a.kind, a.item.roundId, a.item.version]);
  return JSON.stringify([a.channelId, a.kind, a.item.id, a.kind === 'approval' ? a.item.resourceVersion : null]);
}

/** The compact preview may truncate the folder or diff. Project decisions require the full card. */
function FocusBar({ asks, partners }: { asks: Ask[]; partners: Partner[] }) {
  const { t } = useI18n();
  const { decide } = useAskActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = asks[0];
  if (!first) return null;
  const authorId = first.kind === 'summary' ? first.item.authorPartnerId : first.item.partnerId;
  // S159: a responder-written summary has no partner author; show the responder label instead.
  const responderModel = first.kind === 'summary' ? responderModelLabel(first.item.responder) : null;
  const name = responderModel
    ? `${t('summary.authorResponder')} · ${responderModel}`
    : (partners.find((p) => p.id === authorId)?.nickname ?? authorId);
  const text =
    first.kind === 'summary'
      ? t('summary.askPrefix', { text: first.text })
      : first.kind === 'approval'
        ? first.item.summary
        : first.item.body;
  const act = async (allowed: boolean, thisRun = false) => {
    if (first.kind !== 'approval') return;
    setBusy(true);
    const code = await decide(first.item, allowed, thisRun);
    setBusy(false);
    setError(code === null ? null : code === 'stale' ? t('team.asks.stale') : t('team.asks.failed'));
  };
  return (
    <div className="focus-bar" role="status">
      <div className="focus-left">
        <span className="pill warn">{t('home.pending', { count: asks.length })}</span>
        <span className="focus-text">
          <strong>{name}</strong>：{stripMarkdown(text)}
        </span>
        {error ? (
          <span className="composer-error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
      <div className="focus-actions">
        {first.kind === 'approval' && !isProjectCard(first.item.summary) ? (
          <>
            <button type="button" className="btn primary sm" disabled={busy} onClick={() => void act(true)}>
              {t('team.asks.allowOnce')}
            </button>
            <AllowRunButton card={first.item} disabled={busy} onClick={() => void act(true, true)} />
            <button type="button" className="btn danger-soft sm" disabled={busy} onClick={() => void act(false)}>
              {t('home.deny')}
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => openTeam(first.channelId, { tab: 'asks' })}
        >
          {t('home.viewAll')} ›
        </button>
      </div>
    </div>
  );
}

export function HomeScreen() {
  const { t } = useI18n();
  const modelName = useModelName();
  const effortLabel = useEffortLabel();
  const [form, setForm] = useState(readHomeDraft);
  const { text: draft, dest, targets } = form;
  const setDraft = (text: string) => setForm(prev => ({ ...prev, text }));
  const ratio = useMonthlyRatio();
  const profileName = useProfile().name;
  const partners = usePartners(useAllPartners());
  // #64: raw quota rows for the two-window text; re-renders with the pulse refresh.
  const pulse = usePulse();
  const quotaNow = Date.now();
  const { teams, directs, error: teamError } = useTeams();
  // '' = start a new team with this message; otherwise the team channel the user picked.
  const destTeam = teams?.find((c) => c.id === dest) ?? null;
  // Sending into a team shows (and changes) that team's model and level; a new team starts from the defaults.
  const teamPartners = usePartners(useAllPartners(), destTeam?.teamId);
  const teamsLoading = !!dest && teams === null && !teamError;
  const connection = useServiceStatus();
  const offline = !!teamError || (connection !== null && connection.state !== 'ready');
  const missingTeam = dest !== '' && !destTeam;
  const choices = missingTeam ? [] : destTeam ? teamMembers(destTeam, teamPartners) : partners;
  useTeamOverrideSync(destTeam?.teamId ?? '', destTeam ? choices.map((p) => p.id) : []);
  // The model chip opens a card for the lead partner; its avatar row switches to another one.
  const [cardFor, setCardFor] = useState<string | null>(null);
  const cardPartner = cardFor ? choices.find((p) => p.id === cardFor) ?? null : null;
  const { asks, submissions, results } = useAllCollab(teams?.map((c) => c.id) ?? []);
  // S136 (#48): per-partner waiting counts for the status dots (asks + submissions waiting for review).
  const waiting = useMemo(() => waitingByPartner(asks, submissions), [asks, submissions]);
  const [busy, setBusy] = useState(false);
  // S96: which step failed — 'send' (existing team / text-only new team), 'team-create' or 'first-message'.
  // S256: 'recipients' = more than MAX_RECIPIENTS named (fixed hint, never sent).
  const [failed, setFailed] = useState<null | 'send' | 'team-create' | 'first-message' | 'recipients'>(null);
  // One quote for the home composer: cleared when the destination changes or the send goes through.
  const [quote, setQuote] = useState<MessageQuote | null>(null);
  // S96: the attachment list lives in a per-scope store (scope 'home'), so switching screens keeps the chips and tokens.
  const att = useAttachmentDraft(attachmentDraftFor(HOME_ATTACHMENT_SCOPE));
  const { dragging, dropProps } = useFileDrop(att.addFiles);
  const readyAttachments = att.items.filter((item) => !item.expired).length;
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const [sendKey] = useSendKey();
  // Same request id while retrying the same message to the same place.
  const req = useRef<{ key: string; id: string } | null>(null);
  // S96: team created by an earlier attempt of the same home message (keyed without attachment tokens, so a
  // re-pick still reuses it) — a retry must never create a second team.
  const created = useRef<{ key: string; teamId: string } | null>(null);

  const members = choices.map(p => ({ id: p.id, name: teamDisplayName(destTeam, p) }));
  // Pin IDs and names on the first edit. A transferred nickname must not silently retarget an @.
  const audience = JSON.stringify([destTeam?.teamId, [...members].sort((a,b) => a.id.localeCompare(b.id))]);
  // A deliberate pick is worth retaining even before the first keystroke.
  const hasDraft = !!draft || att.items.length > 0 || !!dest || targets.length > 0 || form.needsPick;
  useLayoutEffect(() => {
    if (!hasDraft) {
      storeHomeDraft(null);
      if (form.audience !== null) setForm(prev => ({ ...prev, audience: null }));
      return;
    }
    const saved = form.audience === null ? { ...form, audience } : form;
    storeHomeDraft(saved);
    if (saved !== form) setForm(saved);
  }, [form, hasDraft, audience]);

  const unavailable = targets.some(id => !choices.some(p => p.id === id));
  const targetsChanged = missingTeam || offline || form.needsPick || unavailable ||
    (form.audience !== null && form.audience !== audience);
  // On an existing team the chips address this message. On a new team they select the roster.
  const plan = planSend(draft, destTeam ? targets : [], members, readyAttachments > 0);
  const problem = mentionProblemLine(plan.blocked, plan.token);
  const addressed = plan.to === 'all' ? [] : plan.to;
  const firstAddressed = !dest && addressed.length > 0 && !problem;
  const outsideRoster = firstAddressed && targets.length > 0 && addressed.some(id => !targets.includes(id));
  const visible = targetsChanged ? [] : destTeam && !problem ? addressed : targets;
  const everyone = !targetsChanged && !problem && !visible.length;
  const lead = choices.find(p => p.id === visible[0]) ?? choices[0];
  const memberIds = choices.filter(p => !targets.length || targets.includes(p.id)).map(p => p.id);
  const recipientIds = addressed.length ? addressed : memberIds;
  const names = members.filter(m => addressed.includes(m.id)).map(m => '@' + m.name);
  const overRecipients = recipientIds.length > MAX_RECIPIENTS;
  const dispatchBlocked = useDispatchBlocked();
  const canSend = !dispatchBlocked && !busy && !targetsChanged && !outsideRoster && recipientIds.length > 0 && !plan.blocked;

  const chooseTargets = (next: string[]) => {
    if (failed === 'recipients') setFailed(null);
    setForm(prev => ({ ...prev, targets: next, audience: null, needsPick: false }));
  };

  const toggle = (id: string) => {
    const picked = targetsChanged ? [] : targets;
    chooseTargets(picked.includes(id) ? picked.filter(x => x !== id) : [...picked, id]);
  };

  const pickDest = (id: string) => {
    setForm(prev => ({ ...prev, dest: id, targets: [], audience: null, needsPick: targetsChanged }));
    setCardFor(null);
    setFailed(null);
    setQuote(null);
  };

  // S125 (#36): jump into a team chat and carry the home text over as that team's draft (not sent).
  const carryDraftToTeam = (team: Channel) => {
    const text = draft.trim();
    if (text) {
      // Parallel view has one input per partner: carry the text into the lead partner's column.
      const lead = teamMembers(team, partners)[0];
      const parallel = localStorage.getItem(`tellurion.teamView.${team.teamId}`) === 'parallel';
      const direct = parallel && lead ? directs.find((c) => c.kind === 'direct' && c.teamId === team.teamId && c.partnerId === lead.id) : undefined;
      requestComposerPrefill(direct ? direct.id : team.id, text);
      storeHomeDraft(null);
      setForm(readHomeDraft());
    }
    openTeam(team.id);
  };

  const start = async () => {
    if (!canSend) return;
    const body = (destTeam || firstAddressed) ? (plan.body ? prefixMentions(plan.body, names) : '') : draft.trim();
    const bridge = serviceBridge();
    const tokens = att.items.filter((item) => !item.expired).map((item) => item.token);
    if ((!body && tokens.length === 0) || busy || !bridge) return;
    // S256: refuse before creating a team, uploading an attachment or calling the service.
    if (overRecipients) {
      setFailed('recipients');
      return;
    }
    const key = JSON.stringify([dest, memberIds, recipientIds, body, quote?.id ?? null, tokens]);
    if (req.current?.key !== key) req.current = { key, id: crypto.randomUUID() };
    const requestId = req.current.id;
    setBusy(true);
    setFailed(null);
    let channelId: string | null = null;
    if (!destTeam) {
      // A new team made of whoever is selected (everyone when nobody is).
      if (tokens.length > 0) {
        // S96: attachments cannot ride on createTeam's firstMessage, so: create the team with
        // firstMessage null, then send the first message through the normal svc:send. Both steps
        // use the same requestId, and a team already created by an earlier attempt is reused.
        const teamKey = JSON.stringify([dest, memberIds, recipientIds, body, quote?.id ?? null]);
        let teamId = created.current?.key === teamKey ? created.current.teamId : null;
        if (!teamId) {
          const res = await createTeam(requestId, null, memberIds, null);
          if (!res.ok) {
            setBusy(false);
            setFailed('team-create');
            return;
          }
          teamId = res.data.team.id;
          created.current = { key: teamKey, teamId };
        }
        const sent = await withRetry(() =>
          bridge.send(teamId!, requestId, body, null, recipientIds, quote?.id ?? null, tokens, ...(quote?.excerpt ? [quote.excerpt] : [])),
        );
        if (!sent.ok) {
          setBusy(false);
          // Expired tokens flip to 「已过期，重新选择」 (att.error); otherwise say which step failed.
          if (sent.code === TOO_MANY_RECIPIENTS) setFailed('recipients');
          else if (!att.handleSendFailure(sent.code)) setFailed('first-message');
          return;
        }
        channelId = teamId;
      } else {
        const res = await createTeam(requestId, null, memberIds, firstAddressed ? { text: body, recipientIds } : body);
        if (res.ok) channelId = res.data.team.id;
      }
    } else {
      const res = await withRetry(() =>
        bridge.send(destTeam.id, requestId, body, null, recipientIds, quote?.id ?? null, tokens.length ? tokens : null, ...(quote?.excerpt ? [quote.excerpt] : [])),
      );
      if (res.ok) channelId = destTeam.id;
      else if (res.code === TOO_MANY_RECIPIENTS) {
        setBusy(false);
        setFailed('recipients');
        return;
      } else if (!att.handleSendFailure(res.code)) {
        setBusy(false);
        setFailed('send');
        return;
      } else {
        setBusy(false);
        return;
      }
    }
    setBusy(false);
    if (!channelId) return setFailed('send');
    req.current = null;
    created.current = null;
    att.take();
    // openTeam may unmount this composer in the same React batch.
    storeHomeDraft(null);
    setForm(readHomeDraft());
    setQuote(null);
    openTeam(channelId);
  };

  return (
    <div className="home-wrap">
      {/* A new first item starts fresh: a late reply about the previous one must not land on it. */}
      <CommandAccess partners={partners} />
      <FocusBar key={focusKey(asks[0])} asks={asks} partners={partners} />

      <div className="home-hero">
        <div className="home-orbit">
          <SolarOrbit colors={PARTNERS.map((p) => p.color)} />
        </div>
        <h1 className="home-title">{t(greetingKey(new Date().getHours(), !!profileName), { name: profileName })}</h1>
      </div>

      <div className={`spotlight-box home-composer${dragging ? ' att-drop-over' : ''}`} {...dropProps}>
        {missingTeam ? null : partners.length === 0 ? <EmptyPartners /> : choices.length === 0 ? (
          <div className="pa-empty">{t('partnerAccess.emptyTeam')}</div>
        ) : <div className="target-row" role="group" aria-label={t('home.sendTo')}>
          <button
            type="button"
            className={`target-chip${everyone ? ' active' : ''}`}
            aria-pressed={everyone}
            disabled={busy}
            onClick={() => chooseTargets([])}
          >
            {t('home.everyone')}
          </button>
          {choices.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`target-chip${visible.includes(p.id) ? ' active' : ''}`}
              aria-pressed={visible.includes(p.id)}
              disabled={busy}
              onClick={() => toggle(p.id)}
            >
              <PartnerBadge partner={p} />
              {teamDisplayName(destTeam, p)}
            </button>
          ))}
          {firstAddressed && !outsideRoster && !targetsChanged && <span className="composer-hint" role="status">
            {t(targets.length ? 'home.firstTo' : 'home.firstOnly', { names: names.join(', ') })}
          </span>}
        </div>}
        {quote ? <QuoteBar quote={quote} onCancel={() => setQuote(null)} /> : null}
        <AttachmentUnsentNotice items={att.unsent} onReselect={att.pick} onDismiss={att.dismissUnsent} />
        <AttachmentChips items={att.items} onRemove={att.remove} onRepick={(token) => void att.repick(token)} />
        <AttachmentPromptActions items={att.items} disabled={busy} onPrompt={(prompt) => setDraft(appendPromptToDraft(draft, prompt))} />
        <textarea
          className="spot-input composer-textarea"
          value={draft}
          placeholder={t('home.placeholder')}
          aria-label={t('home.placeholder')}
          readOnly={busy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            handleSendKey(e, sendKey, () => void start());
          }}
          rows={3}
        />
        <div className="spot-bar">
          <div className="spot-tools">
            {lead && <span className="effort-chip-wrap">
              <button
                type="button"
                className={`effort-chip${cardPartner ? ' active' : ''}`}
                aria-haspopup="dialog"
                aria-expanded={!!cardPartner}
                aria-label={t('partner.openCard', { name: lead.nickname })}
                onClick={() => setCardFor((cur) => (cur ? null : lead.id))}
              >
                <EffortOrbit effort={lead.effort} />
                {modelName(lead.model)} · {effortLabel(lead.effort)}
              </button>
              {cardPartner ? (
                <PartnerCard
                  partner={cardPartner}
                  teamId={destTeam?.teamId}
                  waiting={waiting[cardPartner.id] ?? 0}
                  choices={choices}
                  onSwitch={setCardFor}
                  onClose={() => setCardFor(null)}
                />
              ) : null}
            </span>}
            {/* S86: helper tools sit on the left like the other composers; 发到 + the main button stay on the right. */}
            <AttachButton onPick={att.pick} disabled={busy} />
            <TranscribeFileButton disabled={busy} onInsert={(text) => setDraft(appendSpoken(draft, text))} />
            <VoiceButton disabled={busy} onText={(text) => setDraft(appendSpoken(draft, text))} />
          </div>
          <div className="spot-send">
            {att.error ? (
              <span className="composer-error" role="alert">
                {t(attachmentErrorKey(att.error))}
              </span>
            ) : teamsLoading ? null : offline ? (
              <span className="composer-error" role="alert">{t('team.offline')}</span>
            ) : targetsChanged ? (
              <span className="composer-error" role="alert">
                {t(missingTeam ? 'home.destChanged' : unavailable ? 'partnerAccess.changed' : 'home.pickAgain')}
              </span>
            ) : outsideRoster ? (
              <span className="composer-error" role="alert">{t('home.outsideRoster')}</span>
            ) : problem ? (
              <span className="composer-error" role="alert">
                {problem.key === 'team.mentionConflict' ? t('home.mentionMismatch') : t(problem.key, { name: problem.name ?? '' })}
              </span>
            ) : overRecipients || failed === 'recipients' ? (
              <span className="composer-error" role="alert">
                {t('recipient.limit')}
              </span>
            ) : failed ? (
              <span className="composer-error" role="alert">
                {t(failed === 'team-create' ? 'home.teamCreateFailed' : failed === 'first-message' ? 'home.teamCreatedSendFailed' : 'home.sendFailed')}
              </span>
            ) : null}
            <label className="dest-pick">
              <span>{t('home.destination')}</span>
              <select value={missingTeam && !teamsLoading && !offline ? '__missing__' : dest ?? ''}
                onChange={(e) => pickDest(e.target.value)} disabled={busy || teamsLoading || offline}>
                {missingTeam && (teamsLoading || offline
                  ? <option disabled value={dest ?? ''}>{t(offline ? 'partner.status.offline' : 'team.loading')}</option>
                  : <option disabled value="__missing__">{t('home.chooseAgain')}</option>)}
                <option value="">{t('home.newTeamOption')}</option>
                {(teams ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="btn primary sm" disabled={!canSend} onClick={() => void start()}>
              {t('home.start')} ↑
            </button>
          </div>
        </div>
        {/* S125b (#36): the chosen existing team shows its latest message; 「打开团队」 carries the typed text into it. */}
        {destTeam ? <DestTeamPreview team={destTeam} partners={partners} onOpen={() => carryDraftToTeam(destTeam)} /> : null}
      </div>
      {newTeamOpen ? <NewTeamDialog onClose={() => setNewTeamOpen(false)} onCreated={(team) => {
            setNewTeamOpen(false);
            openTeam(team.id);
          }}
        /> : null}

      {partners.length > 0 && <section>
        <div className="sec-row">
          <span className="sec-title">{t('home.quota')}</span>
          {ratio === null ? null : (
            <span className="pill brand">
              {t('home.payback')} <span className="num">{formatRatio(ratio)}</span>
            </span>
          )}
        </div>
        <div className="partner-grid">
          {partners.map((p) => (
            <QuotaCard
              key={p.id}
              partner={p}
              waiting={waiting[p.id] ?? 0}
              pair={pulse?.quota ? quotaWindowsOf(p.id, p.quota, pulse.quota, quotaNow) : undefined}
              now={quotaNow}
            />
          ))}
        </div>
      </section>}

      <HomeResults rows={results} teams={teams ?? []} partners={partners} />

      <section>
        <div className="sec-row">
          <span className="sec-title">{t('home.projects')}</span>
          <button type="button" className="btn sm" disabled={!partners.length} onClick={() => setNewTeamOpen(true)}>
            + {t('home.newTeam')}
          </button>
        </div>
        <HomeTeams />
      </section>
    </div>
  );
}

function timeAgo(t: (k: MessageKey, v?: Record<string, string | number>) => string, at: number, now: number): string {
  const min = Math.max(0, Math.round((now - at) / 60_000));
  if (min < 1) return t('home.justNow');
  if (min < 60) return t('home.minutesAgo', { n: min });
  const h = Math.round(min / 60);
  if (h < 24) return t('home.hoursAgo', { n: h });
  return t('home.daysAgo', { n: Math.round(h / 24) });
}

type HomeT = (k: MessageKey, v?: Record<string, string | number>) => string;

/** Speaker shown before the latest line of a team (own messages show the display name). */
function teamLastAuthor(m: Message, myName: string, partners: Partner[]): string {
  if (isOwnAuthor(m.authorId)) return myName;
  if (m.imported) return m.authorName;
  return partners.find((p) => p.id === m.authorId)?.nickname ?? m.authorName;
}

/** A reply that is only a question or a hand-in still says so. */
function preview(t: HomeT, m: Message): string {
  const parts = answerParts(m, true);
  return stripMarkdown(parts.body).trim()
    || (parts.questions > 0 ? t('team.question.hint') : parts.submissions > 0 ? t('team.submission.hint') : stripMarkdown(m.text));
}

/** One-line preview of the latest message of a team, shared by the project cards and the 「发到」 preview. */
function teamLastLine(t: HomeT, m: Message, who: string | null, partners: Partner[]): string {
  if (m.authorId !== 'system') {
    // S103b: a summary is flattened with a full-width colon after each section title (「结论：先合入…」).
    const body =
      m.kind === 'summary'
        ? summaryPreview(m.text, {
            conclusion: t(SUMMARY_SECTION_KEYS.conclusion),
            undecided: t(SUMMARY_SECTION_KEYS.undecided),
            next: t(SUMMARY_SECTION_KEYS.next),
          })
        : preview(t, m);
    return `${who}：${body}`;
  }
  const about = partners.find((p) => p.id === m.avatar);
  return about && /的记忆已清空$/.test(m.text) ? t('partner.forgetDone', { name: about.nickname }) : m.text;
}

const RESULTS_SHOWN = 4;
const RESULTS_MAX = 20;

/** S411 (#114): what the partners handed in lately, across teams. A row opens that team's 「提交」 tab. */
function HomeResults({ rows, teams, partners }: { rows: TeamResultRow[]; teams: Channel[]; partners: Partner[] }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const latest = useMemo(() => latestResults(rows).slice(0, RESULTS_MAX), [rows]);
  if (latest.length === 0) return null;
  const now = Date.now();
  return (
    <section className="home-results">
      <div className="sec-row">
        <span className="sec-title">{t('home.results')}</span>
        {latest.length > RESULTS_SHOWN && (
          <button type="button" className="btn ghost sm" aria-expanded={all} onClick={() => setAll(!all)}>
            {t(all ? 'home.resultsLess' : 'home.resultsMore')}
          </button>
        )}
      </div>
      <div className="team-grid">
        {(all ? latest : latest.slice(0, RESULTS_SHOWN)).map(({ channelId, item }) => {
          const team = teams.find((c) => c.id === channelId);
          const partner = partners.find((p) => p.id === item.partnerId);
          const state = item.state === 'accepted' || item.state === 'returned' ? item.state : 'submitted';
          const by = partner ? teamDisplayName(team, partner) : t('team.unknownAuthor');
          return (
            <button
              key={item.id}
              type="button"
              className="card t-card result-card"
              data-result={item.id}
              onClick={() => openTeam(channelId, { tab: 'files' })}
            >
              <div className="t-card-top">
                <span className="t-title" title={item.name}>{item.name}</span>
                <span className="t-time">
                  <span className={`pill sub-state sub-state-${state}`}>{t(`team.files.state.${state}`)}</span>
                  {timeAgo(t, item.createdAt, now)}
                </span>
              </div>
              <div className="t-meta t-last" title={item.summary ? stripMarkdown(item.summary) : undefined}>{[team?.name, by, item.summary ? stripMarkdown(item.summary) : ''].filter(Boolean).join(' · ')}</div>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** One card per team from the local service; newest activity first. */
function HomeTeams() {
  const myName = useDisplayName();
  const { t } = useI18n();
  const { teams, error } = useTeams();
  const latest = useLatestMessages(teams?.map((c) => c.id) ?? []);
  const partners = usePartners(useAllPartners());
  if (error && !teams) return <p className="home-teams-state">{t('team.offline')}</p>;
  if (!teams) return <p className="home-teams-state">{t('team.loading')}</p>;
  if (teams.length === 0) return <p className="home-teams-state">{t('team.noTeams')}</p>;
  const now = Date.now();
  const sorted = [...teams].sort((a, b) => (latest[b.id]?.createdAt ?? 0) - (latest[a.id]?.createdAt ?? 0));
  return (
    <div className="team-grid">
      {sorted.map((team) => {
        const last = latest[team.id];
        const author = last ? teamLastAuthor(last, myName, partners) : null;
        return (
          <button key={team.id} type="button" className="card t-card t-card-btn" onClick={() => openTeam(team.id)}>
            <div className="t-card-top">
              <span className="t-title" title={team.name}>{team.name}</span>
              {last ? <span className="t-time">{timeAgo(t, last.createdAt, now)}</span> : null}
            </div>
            <div className="t-meta t-last" title={last ? teamLastLine(t, last, author, partners) : t('home.noMessages')}>{last ? teamLastLine(t, last, author, partners) : t('home.noMessages')}</div>
            <div className="avatar-stack">
              {teamMembers(team, partners).map((p) => (
                <PartnerBadge key={p.id} partner={p} />
              ))}
            </div>
          </button>
        );
      })}
    </div>
  );
}

/**
 * S125b (#36): shown under the home composer when 「发到」 points at an existing team — the team's
 * latest message (who: text, time) and a small 「打开团队」 button that jumps into that team and
 * carries the typed home text over as its draft (never sent by itself).
 */
function DestTeamPreview({ team, partners, onOpen }: { team: Channel; partners: Partner[]; onOpen: () => void }) {
  const { t } = useI18n();
  const myName = useDisplayName();
  const latest = useLatestMessages([team.id]);
  const last = latest[team.id];
  const who = last ? teamLastAuthor(last, myName, partners) : null;
  return (
    <div className="dest-preview">
      <span className="dest-preview-name">{team.name}</span>
      <span className="dest-preview-last">{last ? teamLastLine(t, last, who, partners) : t('home.noMessages')}</span>
      {last ? <span className="dest-preview-time">{timeAgo(t, last.createdAt, Date.now())}</span> : null}
      <button type="button" className="btn ghost sm dest-open-btn" onClick={onOpen}>
        {t('home.openTeam')}
      </button>
    </div>
  );
}
