/**
 * Shared rules for user-authored ("local") skills (S194 / #122).
 *
 * A local skill is one `SKILL.md` saved under `<userData>/skills/<name>/` and
 * listed in `<userData>/skills/local-skills.json`. It has no catalogue pin and
 * no sha256 record: delivery trusts only the index plus a regular `SKILL.md`.
 * Used by both the main process (validation before writing) and the renderer
 * (inline form checks), so both sides agree on limits and messages codes.
 */

/** The single file a local skill is made of (never executed, only copied). */
export const LOCAL_SKILL_FILE = 'SKILL.md';
/** Index of local skills, stored next to the skill folders in `<userData>/skills/`. */
export const LOCAL_SKILLS_RECORD = 'local-skills.json';
/** Prefix that turns a local skill name into the id used by `skills:remove`. */
export const LOCAL_SKILL_ID_PREFIX = 'local:';

export const LOCAL_SKILL_NAME_MIN = 2;
export const LOCAL_SKILL_NAME_MAX = 40;
/** Lowercase ASCII slug: letters, digits, single hyphens; starts and ends with a letter/digit. */
export const LOCAL_SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])$/;

export const LOCAL_SKILL_DESCRIPTION_MAX = 300;
/** Upper bound for the body (the `SKILL.md` file is this plus a small frontmatter header). */
export const LOCAL_SKILL_CONTENT_MAX_BYTES = 128 * 1024;

export interface LocalSkillInput {
  name: string;
  description: string;
  content: string;
}

/** Normalised input after validation (trimmed strings). */
export interface LocalSkillDraft {
  name: string;
  description: string;
  content: string;
}

export interface LocalSkillSummary {
  name: string;
  description: string;
  /** ISO timestamp from the local index; empty string if the record lacked one. */
  createdAt: string;
}

export type LocalSkillErrorCode =
  | 'INVALID_NAME'
  | 'INVALID_DESCRIPTION'
  | 'INVALID_CONTENT'
  | 'TOO_LARGE'
  | 'CONFLICT'
  | 'UNKNOWN_SKILL'
  | 'BUSY'
  | 'STORAGE';

export type LocalSkillResult<T> = { ok: true; data: T } | { ok: false; code: LocalSkillErrorCode };

export type LocalSkillFieldError = 'INVALID_NAME' | 'INVALID_DESCRIPTION' | 'INVALID_CONTENT' | 'TOO_LARGE';

export type LocalSkillValidation =
  | { ok: true; draft: LocalSkillDraft }
  | { ok: false; code: LocalSkillFieldError };

export function isValidLocalSkillName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= LOCAL_SKILL_NAME_MIN &&
    value.length <= LOCAL_SKILL_NAME_MAX &&
    LOCAL_SKILL_NAME_PATTERN.test(value)
  );
}

export function localSkillId(name: string): string {
  return `${LOCAL_SKILL_ID_PREFIX}${name}`;
}

/** Returns the local skill name for a `local:<name>` id, or null for anything else. */
export function parseLocalSkillId(id: unknown): string | null {
  if (typeof id !== 'string' || !id.startsWith(LOCAL_SKILL_ID_PREFIX)) return null;
  const name = id.slice(LOCAL_SKILL_ID_PREFIX.length);
  return isValidLocalSkillName(name) ? name : null;
}

/** UTF-8 byte length without pulling Node's Buffer into shared code. */
export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).byteLength;
  // Fallback for odd environments: count multi-byte sequences by hand.
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function validateLocalSkillName(value: unknown): { ok: true; name: string } | { ok: false; code: 'INVALID_NAME' } {
  if (typeof value !== 'string') return { ok: false, code: 'INVALID_NAME' };
  const name = value.trim();
  if (!isValidLocalSkillName(name)) return { ok: false, code: 'INVALID_NAME' };
  return { ok: true, name };
}

export function validateLocalSkillDescription(
  value: unknown
): { ok: true; description: string } | { ok: false; code: 'INVALID_DESCRIPTION' } {
  if (typeof value !== 'string') return { ok: false, code: 'INVALID_DESCRIPTION' };
  const description = value.trim();
  if (description.length === 0 || description.length > LOCAL_SKILL_DESCRIPTION_MAX) {
    return { ok: false, code: 'INVALID_DESCRIPTION' };
  }
  if (CONTROL_CHARS.test(description)) return { ok: false, code: 'INVALID_DESCRIPTION' };
  return { ok: true, description };
}

export function validateLocalSkillContent(
  value: unknown
): { ok: true; content: string } | { ok: false; code: 'INVALID_CONTENT' | 'TOO_LARGE' } {
  if (typeof value !== 'string') return { ok: false, code: 'INVALID_CONTENT' };
  const content = value.replace(/\r\n/g, '\n').trim();
  if (content.length === 0) return { ok: false, code: 'INVALID_CONTENT' };
  if (utf8ByteLength(content) > LOCAL_SKILL_CONTENT_MAX_BYTES) return { ok: false, code: 'TOO_LARGE' };
  return { ok: true, content };
}

/** Validates the three form fields in display order and returns the trimmed draft. */
export function validateLocalSkillInput(input: unknown): LocalSkillValidation {
  const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const name = validateLocalSkillName(record.name);
  if (!name.ok) return name;
  const description = validateLocalSkillDescription(record.description);
  if (!description.ok) return description;
  const content = validateLocalSkillContent(record.content);
  if (!content.ok) return content;
  return {
    ok: true,
    draft: { name: name.name, description: description.description, content: content.content },
  };
}

/** The SKILL.md body written for a local skill (frontmatter + user content). */
export function buildLocalSkillMarkdown(draft: LocalSkillDraft): string {
  return `---\nname: ${draft.name}\ndescription: ${draft.description}\n---\n\n${draft.content}\n`;
}
