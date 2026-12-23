import { useEffect, useState } from 'react';
import type { Locale } from '@/i18n';
import { latestRelease, releaseRepository, releaseUrl, stableVersion, type Release, type Repository } from '../../../shared/githubReleases';

// S412 (#94): a reminder only. The release page opens in the system browser; this app never
// downloads or installs a package. Without a repository nothing is read, stored or requested.
const KEY = 'tellurion.phone.update';
const EVERY = 6 * 60 * 60 * 1000;
type Saved = { at?: number; found?: Release | null; skipped?: string };

function saved(): Saved {
  try {
    const row = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (!row || typeof row !== 'object') return {};
    const version = stableVersion(row.found?.tag);
    return {
      at: Number.isFinite(row.at) ? row.at : undefined,
      found: version && version === row.found.version ? { version, tag: row.found.tag } : null,
      skipped: stableVersion(row.skipped) ?? undefined,
    };
  } catch { return {}; }
}
function save(row: Saved) {
  try { localStorage.setItem(KEY, JSON.stringify(row)); } catch { /* the reminder may show again */ }
}

function newer(a: string, b: string) {
  const [x, y] = [a, b].map(v => v.split('.').map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

const copy: Record<Locale, { found: string; open: string; skip: string }> = {
  'zh-CN': { found: '有新版本 {v}', open: '打开下载页', skip: '跳过这一版' },
  'zh-TW': { found: '有新版本 {v}', open: '開啟下載頁', skip: '略過這一版' },
  en: { found: 'Version {v} is available', open: 'Open download page', skip: 'Skip this version' },
  ja: { found: 'バージョン {v} があります', open: 'ダウンロードページを開く', skip: 'このバージョンをスキップ' },
};

export function PhoneUpdate({ locale, repo = releaseRepository, current = import.meta.env.VITE_TELLURION_VERSION }: {
  locale: Locale; repo?: Repository | null; current?: string;
}) {
  const [release, setRelease] = useState<Release | null>(null);
  useEffect(() => {
    if (!repo || !stableVersion(current)) return;
    let alive = true, busy = false;
    const show = () => {
      const { found, skipped } = saved();
      setRelease(found && found.version !== skipped && newer(found.version, current!) ? found : null);
    };
    const check = async () => {
      if (busy || document.visibilityState === 'hidden') return;
      const age = Date.now() - (saved().at ?? 0);
      if (age >= 0 && age < EVERY) return;
      busy = true;
      try {
        // Offline and rate limits wait for the next turn as well, and never interrupt the user.
        save({ ...saved(), at: Date.now() });
        const found = await latestRelease(repo, current!);
        save({ ...saved(), found });
        if (alive) show();
      } catch { /* keep the last known release */ } finally { busy = false; }
    };
    show();
    void check();
    document.addEventListener('visibilitychange', check);
    return () => { alive = false; document.removeEventListener('visibilitychange', check); };
  }, [repo, current]);

  if (!repo || !release) return null;
  const text = copy[locale];
  return (
    <aside className="mobile-update" role="status">
      <strong>{text.found.replace('{v}', release.version)}</strong>
      <div>
        <a href={releaseUrl(repo, release, 'tag')} target="_blank" rel="noreferrer">{text.open}</a>
        <button type="button" onClick={() => { save({ ...saved(), skipped: release.version }); setRelease(null); }}>{text.skip}</button>
      </div>
    </aside>
  );
}
