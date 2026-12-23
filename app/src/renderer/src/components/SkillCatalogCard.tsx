// 第 8 批 · 技能下载区 (settings). Lists the pinned catalog by category; 下载 asks the main process
// to fetch and verify one skill, 移除 deletes Tellurion's own copy. Partners' own settings are never touched.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { formatSkillStars, formatStarsAsOf, SKILL_CATALOG, SKILL_CATALOG_CATEGORIES, SKILL_STARS_AS_OF, type SkillCatalogEntry } from '../../../shared/batch8/skillCatalog';
import { skillsBridge, type SkillListing, type SkillsBridge } from '@/lib/skills';
import { useFallbackText } from '@/lib/fallbackText';

type Notice = { kind: 'ok' | 'error'; text: string } | null;

const INSTALL_ERRORS: Record<string, MessageKey> = {
  CONFLICT: 'skills.conflict',
  LIMIT: 'skills.tooLarge',
  BUSY: 'skills.busy',
};

export function SkillCatalogCard() {
  const bridge = skillsBridge();
  if (!bridge) return null;
  return <SkillCatalog bridge={bridge} />;
}

function SkillCatalog({ bridge }: { bridge: SkillsBridge }) {
  const { t } = useI18n();
  const tx = useFallbackText();
  const starsAsOf = formatStarsAsOf(SKILL_STARS_AS_OF);
  const [installed, setInstalled] = useState<Set<string> | null>(null);
  // S194 (#122): user-authored skills saved from a message (`source: 'local'`).
  const [localSkills, setLocalSkills] = useState<SkillListing[] | null>(null);
  const [working, setWorking] = useState<{ id: string; action: 'install' | 'remove' } | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  // S427: the last refresh did not go through; keep what is shown and say so.
  const [stale, setStale] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const r = await bridge.list();
      if (!alive.current) return;
      if (r.ok) {
        setInstalled(new Set(r.data.filter((s) => s.installed).map((s) => s.id)));
        setLocalSkills(r.data.filter((s) => s.source === 'local'));
        setStale(false);
      } else {
        setStale(true);
      }
    } catch {
      // S427: keep what is shown, but say the list did not update (and let the reader retry).
      if (alive.current) setStale(true);
    }
  }, [bridge]);
  useEffect(() => void reload(), [reload]);

  const nameOf = (entry: SkillCatalogEntry) => t(`skills.items.${entry.id}.name` as MessageKey);

  const run = async (entry: SkillCatalogEntry, action: 'install' | 'remove') => {
    const name = nameOf(entry);
    setWorking({ id: entry.id, action });
    setNotice(null);
    let code: string | null = null;
    try {
      const r = action === 'install' ? await bridge.install(entry.id) : await bridge.remove(entry.id);
      if (!r.ok) code = r.code;
    } catch {
      code = 'ERROR';
    }
    if (!alive.current) return;
    setWorking(null);
    if (code === null) {
      setNotice({ kind: 'ok', text: t(action === 'install' ? 'skills.installedToast' : 'skills.removedToast', { name }) });
    } else if (action === 'install') {
      setNotice({ kind: 'error', text: t(INSTALL_ERRORS[code] ?? 'skills.failed', { name }) });
    } else {
      setNotice({ kind: 'error', text: t('skills.removeFailed', { name }) });
    }
    await reload();
  };

  /** S194 (#122): remove a local custom skill (`local:<name>` id) and refresh the page. */
  const removeLocal = async (skill: SkillListing) => {
    setWorking({ id: skill.id, action: 'remove' });
    setNotice(null);
    let code: string | null = null;
    try {
      const r = await bridge.remove(skill.id);
      if (!r.ok) code = r.code;
    } catch {
      code = 'ERROR';
    }
    if (!alive.current) return;
    setWorking(null);
    if (code === null) {
      setNotice({ kind: 'ok', text: t('skills.removedToast', { name: skill.name }) });
    } else {
      setNotice({ kind: 'error', text: t('skills.removeFailed', { name: skill.name }) });
    }
    await reload();
  };

  const downloading = working?.action === 'install' ? SKILL_CATALOG.find((e) => e.id === working.id) : undefined;
  return (
    <section className="card skills-card" aria-labelledby="settings-skills-title">
      <div className="s-card-head">
        <h2 className="s-card-title" id="settings-skills-title">
          {t('skills.title')}
        </h2>
      </div>
      <p className="skills-hint">{t('skills.hint')}</p>
      <div className="skills-status" role="status" aria-live="polite">
        {downloading ? (
          <span>{t('skills.downloading', { name: nameOf(downloading) })}</span>
        ) : notice ? (
          <span className={notice.kind === 'error' ? 'composer-error' : 'skills-ok'}>{notice.text}</span>
        ) : null}
      </div>
      {stale ? (
        <div className="skills-status" role="alert">
          <span className="composer-error">{t('skills.refreshFailed')}</span>{' '}
          <button
            type="button"
            className="btn ghost sm"
            disabled={working !== null}
            onClick={() => void reload()}
          >
            {t('skills.retry')}
          </button>
        </div>
      ) : null}
      <div className="skills-group skills-local">
        <h3 className="skills-cat">
          {tx('skills.local.title', '本机自订技能')}
          {localSkills && localSkills.length > 0 ? (
            <span className="pill">{tx('skills.local.badge', '本机')}</span>
          ) : null}
        </h3>
        {localSkills === null ? null : localSkills.length === 0 ? (
          <p className="skills-local-empty">
            {tx('skills.local.empty', '还没有自订技能。在对话里看到不错的做法，可以点讯息上的「存成技能」。')}
          </p>
        ) : (
          <ul className="skills-list">
            {localSkills.map((skill) => (
              <li key={skill.id} className="skills-row">
                <div className="skills-body">
                  <div className="skills-name">{skill.name}</div>
                  {skill.description ? <div className="skills-desc">{skill.description}</div> : null}
                </div>
                <div className="skills-action">
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={t('skills.removeNamed', { name: skill.name })}
                    disabled={working !== null}
                    onClick={() => void removeLocal(skill)}
                  >
                    {t('skills.remove')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {SKILL_CATALOG_CATEGORIES.map((category) => (
        <div key={category} className="skills-group">
          <h3 className="skills-cat">{t(`skills.category.${category}` as MessageKey)}</h3>
          <ul className="skills-list">
            {SKILL_CATALOG.filter((e) => e.category === category).map((entry) => {
              const name = nameOf(entry);
              const has = installed?.has(entry.id) ?? false;
              return (
                <li key={entry.id} className="skills-row">
                  <div className="skills-body">
                    <div className="skills-name">{name}</div>
                    <div className="skills-desc">{t(`skills.items.${entry.id}.desc` as MessageKey)}</div>
                    <div className="skills-meta">
                      <span className="skills-stars" title={t('skills.starsTitle', { date: SKILL_STARS_AS_OF })}>
                        ★ {formatSkillStars(entry.stars)} · {t('skills.starsAsOf', { date: starsAsOf })}
                      </span>
                      <span>{entry.author}</span>
                      <span title={t('skills.licenseTitle')}>
                        {entry.license} · {t('skills.licenseChecked')}
                      </span>
                      {entry.scripts ? (
                        <span className="pill warn" title={t('skills.scriptsTitle')}>
                          {t('skills.scripts')}
                        </span>
                      ) : null}
                      {entry.needs.length ? <span>{t('skills.needs', { list: entry.needs.join(t('skills.listSeparator')) })}</span> : null}
                      <a href={entry.repoUrl} target="_blank" rel="noreferrer">
                        {t('skills.source')}
                      </a>
                    </div>
                  </div>
                  <div className="skills-action">
                    {has ? (
                      <>
                        <span className="pill ok">{t('skills.installed')}</span>
                        <button
                          type="button"
                          className="btn ghost sm"
                          aria-label={t('skills.removeNamed', { name })}
                          disabled={working !== null || installed === null}
                          onClick={() => void run(entry, 'remove')}
                        >
                          {t('skills.remove')}
                        </button>
                      </>
                    ) : (
                      <>
                        {working?.id === entry.id ? <span className="skills-busy">{t('skills.downloadingShort')}</span> : null}
                        <button
                          type="button"
                          className="btn sm"
                          aria-label={t('skills.downloadNamed', { name })}
                          disabled={working !== null || installed === null}
                          onClick={() => void run(entry, 'install')}
                        >
                          {t('skills.download')}
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}
