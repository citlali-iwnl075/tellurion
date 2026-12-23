// Team dialog: create a team (Home "+ New team", Team screen "+"), or edit one (rename, members).
// New: the name is optional (the service names it otherwise). Edit: only what changed is sent.
// S84: new teams can give each picked partner an optional nickname; when editing, each member's
// nickname can be saved or cleared right here (setTeamNickname, saved on its own, not with 保存).

import { useEffect, useId, useRef, useState } from 'react';
import type { Channel } from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import { EmptyPartners } from './PartnerAccess';
import { useAllPartners } from '@/lib/customPartners';
import { usePartners } from '@/lib/partnerSettings';
import { createTeam, NICKNAME_MAX_CHARS, nicknameProblem, patchTeam, responderStatus, setTeamNickname, setTeamResponder, setTeamWorkspace } from '@/lib/teams';
import type { ResponderCurrent, TeamResponder } from '../../../shared/responder';
import type { Partner } from '@/mock/data';
import { PartnerBadge } from '@/components/Partner';
import { TeamDangerZone } from '@/components/TeamDangerZone';
import {
  autoFolderPath,
  isWorkspaceErrorCode,
  teamFilePolicy,
  isLegacyTempFolder,
  workspaceBridge,
  workspaceErrorKey,
  type FilePolicy,
  type WorkspaceRootInfo,
} from '@/lib/workspace';

type NickError = 'tooLong' | 'control' | 'conflict' | 'gone' | 'invalid' | 'failed';

/** S159: display name of a responder-model provider (null when nobody would answer). */
function responderModelName(model: ResponderCurrent): string | null {
  switch (model) {
    case 'local':
      return 'Gemma 4';
    case 'deepseek':
      return 'DeepSeek';
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'gemini':
      return 'Gemini';
    default:
      return null;
  }
}

function nickErrorKey(code: NickError): 'team.nickname.error.tooLong' | 'team.nickname.error.control' | 'team.nickname.error.conflict' | 'team.nickname.error.gone' | 'team.nickname.error.invalid' | 'team.nickname.error.failed' {
  return `team.nickname.error.${code}`;
}

export function NewTeamDialog({
  team,
  initial,
  onClose,
  onCreated,
}: {
  /** Edit this team instead of creating one. */
  team?: Channel;
  /** S418: a partner's suggestion for a new team; the user can change everything. */
  initial?: { name: string; memberIds: string[] };
  onClose: () => void;
  onCreated: (team: Channel) => void;
}) {
  const { t } = useI18n();
  const partners = usePartners(useAllPartners());
  const known = new Set(partners.map((p) => p.id));
  const [name, setName] = useState(team?.name ?? initial?.name ?? '');
  const [members, setMembers] = useState<string[]>(() =>
    team?.memberIds ? team.memberIds.filter((id) => known.has(id))
      : initial ? initial.memberIds.filter((id) => known.has(id)) : partners.map((p) => p.id),
  );
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<null | 'failed' | 'busy' | 'nickTooLong' | 'nickControl'>(null);
  // S84: nicknames typed in the dialog, by partner id. New teams send the non-blank ones with createTeam;
  // editing teams keeps the saved value here and saves/clears per partner with the row buttons.
  const [nickDraft, setNickDraft] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const m of team?.members ?? []) if (m.nickname) init[m.partnerId] = m.nickname;
    return init;
  });
  const [nickBusy, setNickBusy] = useState<string | null>(null);
  const [nickErrors, setNickErrors] = useState<Record<string, NickError>>({});
  // One request id per (partner, value): a retry of the same nickname request reuses it.
  const nickReq = useRef(new Map<string, { key: string; id: string }>());
  // One request id per (name, members, nicknames): a retry of the same request must not apply it twice.
  const req = useRef<{ key: string; id: string } | null>(null);
  // S148: the team's own working folder (null = main creates <root>\<team name>) and 「伙伴改文件」 policy.
  const ws = workspaceBridge();
  const [root, setRoot] = useState<WorkspaceRootInfo | null>(null);
  const [folder, setFolder] = useState<string | null>(() => team?.workspaceDir ?? null);
  const [policy, setPolicy] = useState<FilePolicy>(() => teamFilePolicy(team));
  const [extraDirs, setExtraDirs] = useState<string[]>(() => team?.workspaceExtraDirs ?? []);
  const [folderBusy, setFolderBusy] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);
  // One request id per (team, folder, policy): a retry of the same workspace change must not apply it twice.
  const wsReq = useRef<{ key: string; id: string } | null>(null);
  // S159: who answers progress questions and writes summaries ('auto' | 'off' | provider id).
  const [responder, setResponder] = useState<TeamResponder>(() => team?.responder ?? 'auto');
  const [autoNow, setAutoNow] = useState<ResponderCurrent | null>(null);
  // One request id per (team, responder): a retry of the same change must not apply it twice.
  const respReq = useRef<{ key: string; id: string } | null>(null);
  const titleId = useId();
  const nameId = useId();
  const responderId = useId();
  const input = useRef<HTMLInputElement>(null);

  // S159: when 'auto' is selected, show which provider it would use right now (pure hint).
  useEffect(() => {
    let alive = true;
    void responderStatus('auto')
      .then((res) => {
        if (alive && res.ok) setAutoNow(res.data);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    input.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (!ws) return;
    let alive = true;
    ws.info()
      .then((res) => {
        if (alive && res.ok) setRoot(res.data);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [ws]);

  const toggle = (id: string) => setMembers((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const setNick = (id: string, value: string) => setNickDraft((cur) => ({ ...cur, [id]: value }));

  // S148: main opens its folder picker; a cancelled pick leaves the choice as it was.
  const pickFolder = async (extra = false) => {
    if (!ws || folderBusy || busy) return;
    setFolderBusy(true);
    setWsError(null);
    try {
      const res = ws.pickTeamFolder ? await ws.pickTeamFolder(team?.teamId ?? null, extra) : await ws.pickFolder();
      setFolderBusy(false);
      if (!res.ok) return setWsError(res.code);
      const chosen = res.data;
      if (chosen === null) return;
      if (extraDirs.includes(chosen) || (extra && chosen === folder)) return setWsError('WORKSPACE_DUPLICATE');
      if (extra) setExtraDirs(prev => [...prev, chosen]);
      else setFolder(chosen);
    } catch {
      setFolderBusy(false);
      setWsError('FAILED');
    }
  };

  const ordered = partners.map((p) => p.id).filter((id) => members.includes(id));
  // Members this dialog can't show (an imported seat with its own ID) stay on the team.
  const kept = team?.memberIds?.filter((id) => !known.has(id)) ?? [];
  const nextMembers = [...ordered, ...kept];
  // New team: only the picked partners with a non-blank nickname are sent.
  const nicknames = ordered
    .map((id) => ({ partnerId: id, nickname: (nickDraft[id] ?? '').trim() }))
    .filter((n) => n.nickname !== '');
  const nameChanged = !!team && name.trim() !== team.name;
  const membersChanged = !!team && JSON.stringify(nextMembers) !== JSON.stringify(team.memberIds ?? partners.map((p) => p.id));
  const workspaceChanged = !!team && ((team.workspaceDir ?? null) !== folder || teamFilePolicy(team) !== policy ||
    JSON.stringify(team.workspaceExtraDirs ?? []) !== JSON.stringify(extraDirs));
  const responderChanged = !!team && (team.responder ?? 'auto') !== responder;
  const canSubmit =
    !busy &&
    !folderBusy &&
    ordered.length > 0 &&
    (team ? name.trim().length > 0 && (nameChanged || membersChanged || workspaceChanged || responderChanged) : true);
  // Where main will create the folder when none was picked: <root>\<team name>.
  const defaultFolderHint = root ? autoFolderPath(root.path, name.trim() || t('newTeam.folderDefaultName')) : '';

  const submit = async () => {
    if (!canSubmit) return;
    if (!team) {
      // Same length/character rule as the service, checked before sending so the message sits by the buttons.
      for (const id of ordered) {
        const problem = nicknameProblem(nickDraft[id] ?? '');
        if (problem) return setFailed(problem === 'tooLong' ? 'nickTooLong' : 'nickControl');
      }
    }
    const key = JSON.stringify([name.trim(), nextMembers, team ? null : nicknames, team ? null : folder, team ? null : extraDirs, team ? null : policy, team ? null : responder]);
    if (req.current?.key !== key) req.current = { key, id: crypto.randomUUID() };
    setBusy(true);
    setFailed(null);
    setWsError(null);
    try {
      // S159: change the team's responder model (its own request id, retried per (team, responder)).
      const applyResponder = async (teamId: string): Promise<{ ok: true; team: Channel } | { ok: false }> => {
        const rKey = JSON.stringify([teamId, responder]);
        if (respReq.current?.key !== rKey) respReq.current = { key: rKey, id: crypto.randomUUID() };
        const rr = await setTeamResponder(teamId, respReq.current.id, responder);
        return rr.ok ? { ok: true, team: rr.data.team } : { ok: false };
      };
      if (!team) {
        const res = await createTeam(
          req.current.id,
          name,
          ordered,
          null,
          nicknames.length > 0 ? nicknames : null,
          ws ? { dir: folder, policy, extraDirs } : null,
        );
        // S148: a folder main refused (system folder, not writable…) gets its own line by the folder picker.
        if (!res.ok) {
          setBusy(false);
          return isWorkspaceErrorCode(res.code) ? setWsError(res.code) : setFailed('failed');
        }
        let created = res.data.team;
        if (responder !== 'auto') {
          const rr = await applyResponder(created.teamId);
          if (!rr.ok) {
            setBusy(false);
            return setFailed('failed');
          }
          created = rr.team;
        }
        setBusy(false);
        onCreated(created);
        return;
      }
      // Edit: rename / change members first when changed, then the working folder / policy, then responder.
      let latest: Channel = team;
      if (nameChanged || membersChanged) {
        const res = await patchTeam(team.teamId, req.current.id, {
          ...(nameChanged ? { name: name.trim() } : {}),
          ...(membersChanged ? { memberIds: nextMembers } : {}),
        });
        // 409 = a partner being removed is still working or has messages queued.
        if (!res.ok) {
          setBusy(false);
          return setFailed(res.status === 409 && res.code !== 'REQUEST_ID_REUSED' ? 'busy' : 'failed');
        }
        latest = res.data.team;
      }
      if (workspaceChanged) {
        const wsKey = JSON.stringify([team.teamId, folder, policy, extraDirs]);
        if (wsReq.current?.key !== wsKey) wsReq.current = { key: wsKey, id: crypto.randomUUID() };
        const res = await setTeamWorkspace(team.teamId, wsReq.current.id, folder, policy,
          extraDirs.length || team.workspaceExtraDirs?.length ? extraDirs : undefined);
        if (!res.ok) {
          setBusy(false);
          return isWorkspaceErrorCode(res.code) ? setWsError(res.code) : setFailed('failed');
        }
        latest = res.data.team;
      }
      if (responderChanged) {
        const rr = await applyResponder(team.teamId);
        if (!rr.ok) {
          setBusy(false);
          return setFailed('failed');
        }
        latest = rr.team;
      }
      setBusy(false);
      onCreated(latest);
    } catch {
      setBusy(false);
      setFailed('failed');
    }
  };

  // Edit mode: save (or, with clear, remove) one member's nickname right away.
  const saveNickname = async (p: Partner, clear: boolean) => {
    if (!team || nickBusy || busy) return;
    let value: string | null = null;
    if (!clear) {
      const raw = nickDraft[p.id] ?? '';
      const problem = nicknameProblem(raw);
      if (problem) return setNickErrors((cur) => ({ ...cur, [p.id]: problem }));
      value = raw.trim() || null;
    }
    const key = JSON.stringify([p.id, value]);
    const slot = nickReq.current.get(p.id);
    let id: string;
    if (slot && slot.key === key) id = slot.id;
    else {
      id = crypto.randomUUID();
      nickReq.current.set(p.id, { key, id });
    }
    setNickBusy(p.id);
    setNickErrors((cur) => {
      const next = { ...cur };
      delete next[p.id];
      return next;
    });
    try {
      const res = await setTeamNickname(team.teamId, p.id, id, value);
      setNickBusy(null);
      if (res.ok) {
        nickReq.current.delete(p.id);
        setNickDraft((cur) => ({ ...cur, [p.id]: value ?? '' }));
        return;
      }
      const code: NickError =
        res.status === 404 || res.code === 'NOT_FOUND'
          ? 'gone'
          : res.status === 400 || res.code === 'INVALID'
            ? 'invalid'
            : res.status === 409 || res.code === 'REQUEST_ID_REUSED'
              ? 'conflict'
              : 'failed';
      setNickErrors((cur) => ({ ...cur, [p.id]: code }));
    } catch {
      setNickBusy(null);
      setNickErrors((cur) => ({ ...cur, [p.id]: 'failed' }));
    }
  };

  const editMembers = team ? partners.filter((p) => members.includes(p.id) && (team.memberIds ?? []).includes(p.id)) : [];
  const savedNick = (p: Partner) => team?.members?.find((m) => m.partnerId === p.id)?.nickname ?? null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 id={titleId} className="modal-title">
          {team ? t('editTeam.title') : t('home.newTeam')}
        </h2>
        <label className="modal-label" htmlFor={nameId}>
          {t('newTeam.name')}
        </label>
        <input
          id={nameId}
          ref={input}
          className="modal-input"
          value={name}
          maxLength={60}
          placeholder={t('newTeam.namePlaceholder')}
          onChange={(e) => setName(e.target.value)}
        />
        <div className="modal-label">{t('newTeam.members')}</div>
        {partners.length === 0 && <EmptyPartners onOpen={onClose} />}
        <div className="target-row" role="group" aria-label={t('newTeam.members')}>
          {partners.map((p) => (
            <span key={p.id} className="target-chip-wrap">
              <button
                type="button"
                className={`target-chip${members.includes(p.id) ? ' active' : ''}`}
                aria-pressed={members.includes(p.id)}
                onClick={() => toggle(p.id)}
              >
                <PartnerBadge partner={p} />
                {p.nickname}
              </button>
              {!team && members.includes(p.id) ? (
                <input
                  className="team-nick-input"
                  value={nickDraft[p.id] ?? ''}
                  maxLength={NICKNAME_MAX_CHARS}
                  placeholder={p.nickname}
                  aria-label={t('newTeam.nicknameFor', { name: p.nickname })}
                  onChange={(e) => setNick(p.id, e.target.value)}
                />
              ) : null}
            </span>
          ))}
        </div>
        {ws ? (
          <>
            <div className="modal-label ws-label">{t('newTeam.folder')}</div>
            <div className="ws-row">
              <button type="button" className="btn sm" disabled={busy || folderBusy} onClick={() => void pickFolder()}>
                {t('newTeam.folderPick')}
              </button>
              {folder ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={busy || folderBusy}
                  onClick={() => {
                    setFolder(null);
                    setExtraDirs([]);
                    setWsError(null);
                  }}
                >
                  {t('newTeam.folderDefault')}
                </button>
              ) : null}
            </div>
            {folder ? (
              <div className="ws-path" title={folder}>
                {folder}
              </div>
            ) : defaultFolderHint ? (
              <div className="modal-hint">{t('newTeam.folderAuto', { path: defaultFolderHint })}</div>
            ) : null}
            {folder && isLegacyTempFolder(folder) && <div role="status" className="modal-hint">{t('newTeam.legacyFolder')}</div>}
            {folder && (
              <div role="group" aria-label={t('newTeam.extraFolders')}>
                <div className="ws-row">
                  <span className="modal-label ws-label">{t('newTeam.extraFolders')}</span>
                  <button type="button" className="btn sm" disabled={busy || folderBusy || extraDirs.length >= 8}
                    onClick={() => void pickFolder(true)}>{t('newTeam.extraPick')}</button>
                </div>
                <div className="modal-hint">{t('newTeam.extraHint')}</div>
                {extraDirs.map(path => (
                  <div key={path} className="ws-row">
                    <span className="ws-path" title={path} style={{ flex: '1 1 140px', minWidth: 0 }}>{path}</span>
                    <button type="button" className="btn ghost sm" aria-label={t('newTeam.extraRemovePath', { path })}
                      disabled={busy || folderBusy} onClick={() => {
                        setExtraDirs(prev => prev.filter(item => item !== path));
                        setWsError(null);
                      }}>{t('newTeam.extraRemove')}</button>
                  </div>
                ))}
              </div>
            )}
            <div className="modal-label ws-label">{t('newTeam.policy')}</div>
            <div className="seg-group ws-policy-group" role="radiogroup" aria-label={t('newTeam.policy')}>
              {(['ask', 'auto-edit'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={policy === value}
                  className={`seg${policy === value ? ' active' : ''}`}
                  disabled={busy}
                  onClick={() => setPolicy(value)}
                >
                  {t(value === 'ask' ? 'newTeam.policyAsk' : 'newTeam.policyAuto')}
                </button>
              ))}
            </div>
            {wsError ? (
              <div className="composer-error" role="alert">
                {t(workspaceErrorKey(wsError))}
              </div>
            ) : null}
          </>
        ) : null}
        <div className="modal-field responder-field">
          <label className="modal-label" htmlFor={responderId}>
            {t('team.responder.label')}
          </label>
          <select
            id={responderId}
            className="modal-input responder-select"
            value={responder}
            disabled={busy}
            onChange={(e) => setResponder(e.target.value as TeamResponder)}
          >
            <option value="auto">{t('team.responder.auto')}</option>
            <option value="off">{t('team.responder.off')}</option>
            {(['deepseek', 'claude', 'codex', 'gemini'] as const).map(id => (
              known.has(id) || responder === id ? (
                <option key={id} value={id} disabled={!known.has(id)}>{t(`responder.model.${id}`)}</option>
              ) : null
            ))}
          </select>
          <div className="modal-hint">{t('team.responder.hint')}</div>
          {responder === 'auto' && autoNow && responderModelName(autoNow) ? (
            <div className="modal-hint">
              {t('team.responder.autoCurrent', { name: responderModelName(autoNow) as string })}
            </div>
          ) : null}
        </div>
        {team ? <div className="modal-hint">{t('editTeam.hint')}</div> : null}
        {team ? (
          <div className="team-nick-section">
            <div className="modal-label">{t('team.nickname.section')}</div>
            <div className="modal-hint">{t('team.nickname.hint')}</div>
            {editMembers.map((p) => {
              const err = nickErrors[p.id];
              const rowBusy = nickBusy === p.id || busy;
              const saved = savedNick(p);
              return (
                <div key={p.id} className="team-nick-row">
                  <span className="team-nick-who">
                    <PartnerBadge partner={p} />
                    {p.nickname}
                  </span>
                  <input
                    className="team-nick-input"
                    value={nickDraft[p.id] ?? ''}
                    maxLength={NICKNAME_MAX_CHARS}
                    placeholder={p.nickname}
                    aria-label={t('team.nickname.for', { name: p.nickname })}
                    onChange={(e) => setNick(p.id, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      e.stopPropagation();
                      void saveNickname(p, false);
                    }}
                  />
                  <button type="button" className="btn sm" disabled={rowBusy} onClick={() => void saveNickname(p, false)}>
                    {t('team.nickname.save')}
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={rowBusy || saved === null}
                    onClick={() => void saveNickname(p, true)}
                  >
                    {t('team.nickname.clear')}
                  </button>
                  {err ? (
                    <span className="composer-error team-nick-error" role="alert">
                      {t(nickErrorKey(err))}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {team ? <TeamDangerZone team={team} onClose={onClose} /> : null}
        <div className="modal-actions">
          {failed ? (
            <span className="composer-error" role="alert">
              {failed === 'busy'
                ? t('editTeam.busy')
                : failed === 'nickTooLong'
                  ? t('team.nickname.error.tooLong')
                  : failed === 'nickControl'
                    ? t('team.nickname.error.control')
                    : team
                      ? t('editTeam.failed')
                      : t('newTeam.failed')}
            </span>
          ) : null}
          <button type="button" className="btn sm" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn primary sm" disabled={!canSubmit}>
            {team ? t('editTeam.save') : t('newTeam.create')}
          </button>
        </div>
      </form>
    </div>
  );
}
