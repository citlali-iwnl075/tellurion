// S198 (#135): user-added model ids for the four built-in partners.
// The main process keeps them in a local file; the renderer merges them into the partner's
// "默认模型" list. No Node / Electron imports here so both sides can share the validation.

export const CUSTOM_MODEL_PARTNERS = ['claude', 'codex', 'gemini', 'deepseek'] as const;
export type CustomModelPartner = (typeof CUSTOM_MODEL_PARTNERS)[number];

export const MAX_CUSTOM_MODELS_PER_PARTNER = 20;
export const MAX_CUSTOM_MODEL_ID_LENGTH = 64;

/**
 * Safe characters only: letters, digits and `. _ - : /`. The first character must be a letter or
 * digit, matching the slug rule providers:setDefaults already enforces (providerStore.ts).
 */
export const CUSTOM_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._\-:/]{0,63}$/;

export type CustomModels = Record<CustomModelPartner, string[]>;

export type CustomModelsErrorCode = 'INVALID' | 'LIMIT' | 'CORRUPT' | 'STORAGE' | 'FORBIDDEN' | 'UNAVAILABLE';
export type CustomModelsResult<T> = { ok: true; data: T } | { ok: false; code: CustomModelsErrorCode };

export function isCustomModelPartner(value: unknown): value is CustomModelPartner {
  return typeof value === 'string' && (CUSTOM_MODEL_PARTNERS as readonly string[]).includes(value);
}

export function isValidCustomModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CUSTOM_MODEL_ID_LENGTH && CUSTOM_MODEL_ID_RE.test(value);
}

export function emptyCustomModels(): CustomModels {
  return { claude: [], codex: [], gemini: [], deepseek: [] };
}

/** Validate a proposed list for one partner: rejects bad ids, dedupes, enforces the per-partner cap. */
export function validateCustomModelList(input: unknown): { ok: true; data: string[] } | { ok: false; code: 'INVALID' | 'LIMIT' } {
  if (!Array.isArray(input)) return { ok: false, code: 'INVALID' };
  const out: string[] = [];
  for (const item of input) {
    if (!isValidCustomModelId(item)) return { ok: false, code: 'INVALID' };
    if (out.includes(item)) continue;
    out.push(item);
  }
  if (out.length > MAX_CUSTOM_MODELS_PER_PARTNER) return { ok: false, code: 'LIMIT' };
  return { ok: true, data: out };
}

/** Be lenient when reading the local file: drop bad entries, dedupe, keep order and stop at the cap. */
export function normalizeCustomModels(input: unknown): CustomModels {
  const out = emptyCustomModels();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const source = input as Record<string, unknown>;
  for (const partner of CUSTOM_MODEL_PARTNERS) {
    const raw = source[partner];
    if (!Array.isArray(raw)) continue;
    const seen = new Set<string>();
    for (const item of raw) {
      if (!isValidCustomModelId(item) || seen.has(item)) continue;
      seen.add(item);
      out[partner].push(item);
      if (out[partner].length >= MAX_CUSTOM_MODELS_PER_PARTNER) break;
    }
  }
  return out;
}

/** Append unseen custom ids to a built-in model list without reordering the built-in ones. */
export function mergeCustomModels<T extends { id: string; models: string[] }>(partner: T, custom: readonly string[]): T {
  if (!isCustomModelPartner(partner.id) || custom.length === 0) return partner;
  const extra: string[] = [];
  for (const id of custom) {
    if (!isValidCustomModelId(id)) continue;
    if (partner.models.includes(id) || extra.includes(id)) continue;
    extra.push(id);
  }
  if (extra.length === 0) return partner;
  return { ...partner, models: [...partner.models, ...extra] };
}
