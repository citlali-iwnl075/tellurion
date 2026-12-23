export type Repository = { owner: string; repo: string };
export type Release = { version: string; tag: string };

// The only release source.
// No runtime overrides (including renderer input, environment variables and returned URLs).
export const releaseRepository: Repository | null = { owner: 'citlali-iwnl075', repo: 'tellurion' };
export const updateAgent = 'Tellurion';

function slug({ owner, repo }: Repository) {
  if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner) ||
      !/^[a-z\d_.-]{1,100}$/i.test(repo) || repo === '.' || repo === '..') {
    throw Error('Invalid repository');
  }
  return owner + '/' + repo;
}

export function stableVersion(tag: unknown): string | null {
  if (typeof tag !== 'string' || tag.length > 50) return null;
  const match = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(tag);
  return match && match[1].split('.').every(n => Number.isSafeInteger(Number(n))) ? match[1] : null;
}

export function releaseUrl(repo: Repository, release: Release, kind: 'tag' | 'download') {
  if (!release.version || stableVersion(release.tag) !== release.version) throw Error('Invalid release');
  return 'https://github.com/' + slug(repo) + '/releases/' + kind + '/' + release.tag;
}

// GitHub's latest endpoint excludes drafts and prereleases. Check both flags again,
// and never accept release notes, HTML links or download URLs as instructions.
export async function latestRelease(repo: Repository, current: string, request = fetch): Promise<Release | null> {
  const url = 'https://api.github.com/repos/' + slug(repo) + '/releases/latest';
  const res = await request(url, {
    headers: { 'User-Agent': updateAgent, Accept: 'application/vnd.github+json' },
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    if (res.status === 429 || res.status === 403) throw Error('rate limit');
    throw Error(res.status === 404 ? 'Missing release' : 'network');
  }
  const row = await res.json() as { draft?: boolean; prerelease?: boolean; tag_name?: string };
  if (row?.draft === true || row?.prerelease === true) return null;
  const tag = row?.tag_name;
  const version = stableVersion(tag);
  const installedVersion = stableVersion(current);
  if (row?.draft !== false || row.prerelease !== false || !tag || !version || !installedVersion) {
    throw Error('Invalid release');
  }
  const installed = installedVersion.split('.').map(Number);
  for (const [i, value] of version.split('.').map(Number).entries()) {
    if (value !== installed[i]) return value > installed[i] ? { version, tag } : null;
  }
  return null;
}
