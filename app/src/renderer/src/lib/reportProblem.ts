/**
 * S180 (#154): "Report a problem" — pure helpers for the diagnostics block
 * and the clipboard copy. Nothing here talks to the network; the report text
 * is only ever shown to the user and copied when they press the button.
 */

export interface ReportEnv {
  version: string;
  appLocale: string;
  platform: string;
  isDesktop: boolean;
  theme: string;
  userAgent: string;
}

/** Latest technical detail recorded by a failed action (e.g. an error code) for the diagnostics block. */
let pendingDetail: string | null = null;

/** Records a short technical detail to include in the "report a problem" diagnostics; null clears it. */
export function setReportDetail(detail: string | null): void {
  const trimmed = detail?.trim() ?? '';
  pendingDetail = trimmed ? trimmed : null;
}

export function getReportDetail(): string | null {
  return pendingDetail;
}

interface HostLike {
  platform?: string;
  isDesktop?: boolean;
}

function readHost(): HostLike | undefined {
  try {
    return (window as unknown as { tellurion?: HostLike }).tellurion;
  } catch {
    return undefined;
  }
}

function platformFromNavigator(): string {
  let raw = '';
  try {
    raw = typeof navigator !== 'undefined' && typeof navigator.platform === 'string' ? navigator.platform : '';
  } catch {
    raw = '';
  }
  if (/mac/i.test(raw)) return 'darwin';
  if (/win/i.test(raw)) return 'win32';
  if (/linux/i.test(raw)) return 'linux';
  return raw ? raw.toLowerCase() : '';
}

export function collectReportEnv(appLocale = ''): ReportEnv {
  const host = readHost();
  let theme = '';
  try {
    theme = document.documentElement.dataset.theme ?? '';
  } catch {
    theme = '';
  }
  let userAgent = '';
  try {
    userAgent = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  } catch {
    userAgent = '';
  }
  return {
    version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '',
    appLocale,
    platform: host?.platform || platformFromNavigator(),
    isDesktop: host?.isDesktop === true,
    theme,
    userAgent,
  };
}

function uaVersion(userAgent: string, name: string): string {
  const m = new RegExp(`\\b${name}/([\\d.]+)`).exec(userAgent);
  return m ? m[1] : '';
}

/** Fixed English key/value lines so the diagnostics stay readable in any UI language. */
export function buildDiagnostics(env: ReportEnv, detail: string | null = pendingDetail): string {
  const lines: string[] = [];
  lines.push(`App: Tellurion ${env.version || '(unknown)'}`);
  if (env.platform || env.isDesktop) {
    lines.push(`Platform: ${env.platform || '(unknown)'} (${env.isDesktop ? 'desktop' : 'browser'})`);
  }
  if (env.appLocale) lines.push(`App language: ${env.appLocale}`);
  if (env.theme) lines.push(`Theme: ${env.theme}`);
  if (detail) lines.push(`Detail: ${detail}`);
  const chrome = uaVersion(env.userAgent, 'Chrome');
  if (chrome) lines.push(`Chrome: ${chrome}`);
  const electron = uaVersion(env.userAgent, 'Electron');
  if (electron) lines.push(`Electron: ${electron}`);
  if (env.userAgent) lines.push(`User agent: ${env.userAgent}`);
  return lines.join('\n');
}

export function buildReportText(whatHappened: string, env: ReportEnv): string {
  const what = whatHappened.trim();
  const diagnostics = `--- environment ---\n${buildDiagnostics(env)}`;
  return what ? `${what}\n\n${diagnostics}` : diagnostics;
}

export async function copyToClipboard(text: string): Promise<void> {
  let clip: Clipboard | undefined;
  try {
    clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  } catch {
    clip = undefined;
  }
  let clipError: unknown;
  if (clip && typeof clip.writeText === 'function') {
    try {
      await clip.writeText(text);
      return;
    } catch (err) {
      // e.g. the async clipboard API refused in this context; still try the
      // deprecated path before giving up so the button keeps working.
      clipError = err;
    }
  }
  let ok = false;
  if (typeof document.execCommand === 'function') {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      ok = document.execCommand('copy');
    } finally {
      area.remove();
    }
  }
  if (!ok) throw clipError instanceof Error ? clipError : new Error('copy failed');
}
