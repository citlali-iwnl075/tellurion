import { ImportedFolderNotices } from './LegacyFolderNotice';
import { useEffect, useId } from 'react';
import { useI18n } from '@/i18n';
import { navigate, openTeam } from '@/lib/teams';
import { hasImportChanges, MAX_SELECTED_TEAMS, totals, useHousematesImport } from '@/lib/housematesImport';
import { setReportDetail } from '@/lib/reportProblem';
import type { ImportProgress, ImportTeam } from '../../../../../protocol/index';

function Progress({ progress, label }: { progress: ImportProgress | null; label: string }) {
  const { t } = useI18n();
  const done = progress?.teams.length ?? 0;
  const total = progress?.totalTeams ?? 0;
  return (
    <div className="hm-progress" role="status">
      <span>{total > 0 ? t('import.progress', { label, done, total }) : label}</span>
      <div className="hm-bar">
        <div className="hm-bar-fill" style={{ width: total > 0 ? `${Math.round((done / total) * 100)}%` : '8%' }} />
      </div>
    </div>
  );
}

function TeamList({ teams, selected, select }: { teams: ImportTeam[]; selected: Set<string>; select: (checked: boolean, teamId: string) => void }) {
  const names = new Map<string, number>();
  for (const { name } of teams) names.set(name, (names.get(name) ?? 0) + 1);
  const { t, locale } = useI18n();
  const number = new Intl.NumberFormat(locale);
  function describe(team: ImportTeam) {
    if (!hasImportChanges(team)) return t('import.already');
    const delta = team.delta;
    const changes = [];
    if (delta?.newTeam) changes.push(t('import.newTeam'));
    if (team.added) changes.push(t('import.newMessages', { n: number.format(team.added) }));
    if (delta?.tasks) changes.push(t('import.newTasks', { n: number.format(delta.tasks) }));
    if (delta?.cards) changes.push(t('import.newCards', { n: number.format(delta.cards) }));
    if (delta?.mailbox) changes.push(t('import.newMail', { n: number.format(delta.mailbox) }));
    return changes.length ? changes.join(t('import.separator')) : t('import.otherChanges');
  }
  return (
    <ul className="hm-teams">
      {teams.map(x => (
        <li key={x.teamId}>
          <label className="hm-team-choice">
            <input
              type="checkbox"
              disabled={!hasImportChanges(x)}
              checked={selected.has(x.teamId)}
              onChange={e => select(e.currentTarget.checked, x.teamId)}
            />
            <span className="hm-team-label">
              <span className="hm-team-name" title={x.name}>{x.name}</span>
              {(names.get(x.name) ?? 0) > 1 ? <small title={x.teamId}>#{x.teamId.slice(-8)}</small> : null}
            </span>
            <span className="hm-team-meta" title={x.phoneSends ? t('import.phoneDetails', { n: number.format(x.phoneSends) }) : undefined}>
              {describe(x)}
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/**
 * Settings → 数据: bring the old Housemates team history over. The source database is only read;
 * picking it happens in a system dialog, then a dry run shows what would come over.
 */
export function HousematesImportCard() {
  const { t, locale } = useI18n();
  const imp = useHousematesImport();
  const policyGroup = useId();
  const { state } = imp;
  const counts = totals('teams' in state ? state.teams : []);
  const imported = state.step === 'done' ? state.teams.find(hasImportChanges) : undefined;
  const sentenceGap = locale === 'en' ? ' ' : '';

  // Right after picking a file, show what would be imported.
  useEffect(() => {
    if (state.step === 'picked') void imp.preview();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per pick
  }, [state.step]);

  // Keep the raw error code out of the user-facing sentence; put it in the "report a problem" details.
  useEffect(() => {
    if (state.step !== 'failed') return;
    setReportDetail(`Import failed: ${state.error}`);
    return () => setReportDetail(null);
  }, [state]);

  const errorText = (code: string) => {
    if (code === 'PREVIEW_CHANGED') return t('import.changed');
    return code === 'OFFLINE' ? t('import.offline') : t('import.failed');
  };

  return (
    <section className="card hm-import" aria-labelledby="hm-import-title">
      <h3 id="hm-import-title" className="s-card-title">
        {t('import.title')}
      </h3>

      {state.step === 'idle' ? (
        <>
          <p className="hm-note">{t('import.intro')}</p>
          {imp.available ? (
            <div className="hm-actions">
              <button type="button" className="btn sm primary" onClick={() => void imp.pick()}>
                {t('import.pick')}
              </button>
            </div>
          ) : (
            <p className="hm-note">{t('import.desktopOnly')}</p>
          )}
        </>
      ) : null}

      {state.step === 'picked' || state.step === 'previewing' ? (
        <Progress progress={state.step === 'previewing' ? state.progress : null} label={t('import.reading', { name: state.name })} />
      ) : null}

      {state.step === 'previewed' ? (
        <>
          <p className="hm-note">
            {counts.changed ? t('import.previewSummary', { name: state.name, teams: counts.teams, changed: counts.changed }) : t('import.noChanges')}
            {counts.added > 0 && sentenceGap + t('import.previewMessages', { added: counts.added.toLocaleString(locale) })}
          </p>
          <TeamList teams={state.teams} selected={state.selected} select={imp.select} />
          {counts.changed > 0 ? (
            <div className="hm-choice-bar">
              <span role="status" className="hm-note">
                {state.selected.size > MAX_SELECTED_TEAMS
                  ? t('import.limit', { n: MAX_SELECTED_TEAMS })
                  : t('import.selected', { n: state.selected.size, total: counts.changed })}
              </span>
              <button type="button" className="btn sm ghost" onClick={() => imp.select(state.selected.size !== counts.changed)}>
                {state.selected.size === counts.changed ? t('import.clear') : t('import.all')}
              </button>
            </div>
          ) : null}
          {state.teams.some(team => team.delta?.newTeam && state.selected.has(team.teamId)) ? (
            <fieldset className="hm-roster" aria-describedby={policyGroup}>
              <legend>{t('import.roster')}</legend>
              <div className="hm-roster-options">
                {(['manual', 'match'] as const).map(option => (
                  <label key={option}>
                    <input type="radio" name={policyGroup} value={option} checked={state.memberPolicy === option}
                      onChange={() => imp.setMemberPolicy(option)} />
                    {option === 'manual' ? t('import.manual') : t('import.match')}
                  </label>
                ))}
              </div>
              <p className="hm-note" id={policyGroup} aria-live="polite">
                {state.memberPolicy === 'manual' ? t('import.manualHint') : t('import.matchHint')}
              </p>
            </fieldset>
          ) : null}
          <div className="hm-actions">
            <button type="button" className="btn sm primary" disabled={!state.selected.size || state.selected.size > MAX_SELECTED_TEAMS} onClick={() => void imp.start()}>
              {t('import.start')}
            </button>
            <button type="button" className="btn sm ghost" onClick={() => void imp.pick()}>
              {t('import.pickOther')}
            </button>
          </div>
        </>
      ) : null}

      {state.step === 'importing' ? <Progress progress={state.progress} label={t('import.importing')} /> : null}

      {state.step === 'done' ? (
        <>
          <p className="hm-note hm-done" role="status">
            {counts.changed ? t('import.done', { teams: counts.changed }) : t('import.noChanges')}
            {counts.added > 0 && sentenceGap + t('import.doneMessages', { added: counts.added.toLocaleString(locale) })}
          </p>
          <ImportedFolderNotices imported={state.teams} />
          {state.teams.some(team => team.delta?.newTeam) ? <p className="hm-note">{t('import.afterRoster')}</p> : null}
          <div className="hm-actions">
            <button type="button" className="btn sm primary" onClick={() => imported ? openTeam(imported.channelId) : navigate('team')}>
              {t('import.openTeams')}
            </button>
            <button type="button" className="btn sm ghost" onClick={imp.reset}>
              {t('common.close')}
            </button>
          </div>
        </>
      ) : null}

      {state.step === 'failed' ? (
        <>
          <p className="hm-error" role="alert">
            {errorText(state.error)}
          </p>
          <div className="hm-actions">
            {state.during === 'import' ? (
              <button type="button" className="btn sm primary" onClick={() => void imp.preview()}>
                {t('import.retry')}
              </button>
            ) : null}
            <button type="button" className={`btn sm${state.during === 'import' ? ' ghost' : ' primary'}`} onClick={() => void imp.pick()}>
              {t('import.pickOther')}
            </button>
          </div>
        </>
      ) : null}
    </section>
  );
}
