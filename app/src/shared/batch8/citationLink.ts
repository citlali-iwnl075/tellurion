import type { KnowledgeLocator } from './types/office/knowledge';

/**
 * Citation links written by partners that answer from the knowledge index.
 *
 *   tellurion-file:<pe_id>/<relative/path>#page=3
 *
 * A project folder id plus a path inside it, never an absolute path, so a chat
 * shown in the WebUI does not reveal where files live on the computer. Every
 * segment is percent-encoded, so the link has no spaces and needs no <angle
 * brackets> in Markdown.
 */
export const CITATION_SCHEME = 'tellurion-file:';

export type CitationTarget = KnowledgeLocator & {
  pe_id: string;
  relative_path: string;
};

const encodeSegment = (part: string): string => encodeURIComponent(part);
const validPart = (part: string | null): boolean =>
  !!part && !/[\\/:\x00-\x1f]/.test(part) && !/[. ]$/.test(part);

export const buildCitationLink = (pe_id: string, relative_path: string, locator?: KnowledgeLocator): string => {
  const parts = relative_path.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!validPart(pe_id) || /^[\\/]/.test(relative_path) || !parts.length || !parts.every(validPart)) {
    throw new TypeError('Expected a project-relative citation');
  }
  const rel = parts.map(encodeSegment).join('/');
  let hash = '';
  if (locator?.page != null) hash = `#page=${locator.page}`;
  else if (locator?.slide != null) hash = `#slide=${locator.slide}`;
  else if (locator?.sheet != null) hash = `#sheet=${encodeSegment(locator.sheet)}`;
  else if (locator?.line != null) hash = `#L${locator.line}`;
  return `${CITATION_SCHEME}${encodeSegment(pe_id)}/${rel}${hash}`;
};

const decode = (value: string): string | null => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

const positive = (value: string): number | undefined => {
  if (!/^\d{1,6}$/.test(value)) return undefined;
  const n = Number(value);
  return n >= 1 ? n : undefined;
};

/** Read a citation link back. Rejects anything that could step outside its folder. */
export const parseCitationLink = (href: string): CitationTarget | null => {
  if (!href.toLowerCase().startsWith(CITATION_SCHEME)) return null;
  const rest = href.slice(CITATION_SCHEME.length);
  const hashAt = rest.indexOf('#');
  const body = hashAt < 0 ? rest : rest.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : rest.slice(hashAt + 1);
  const slash = body.indexOf('/');
  if (slash <= 0) return null;
  const pe_id = decode(body.slice(0, slash));
  const parts = body
    .slice(slash + 1)
    .split('/')
    .map(decode);
  if (!pe_id || !validPart(pe_id) || !parts.every(validPart)) return null;
  const target: CitationTarget = { pe_id, relative_path: parts.join('/') };
  if (!hash) return target;
  const line = /^L(\d+)$/.exec(hash);
  if (line) {
    const n = positive(line[1]);
    return n ? { ...target, line: n } : null;
  }
  const match = /^(page|slide|sheet)=(.+)$/i.exec(hash);
  if (!match) return null;
  const kind = match[1].toLowerCase();
  if (kind === 'sheet') {
    const sheet = decode(match[2])?.trim();
    return sheet ? { ...target, sheet } : null;
  }
  const n = positive(match[2]);
  if (!n) return null;
  return kind === 'page' ? { ...target, page: n } : { ...target, slide: n };
};
