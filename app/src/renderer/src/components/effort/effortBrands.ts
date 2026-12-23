/**
 * Brand detection and level metadata for the animated thinking-level slider.
 *
 * The slider uses provider-specific skins. Anything it cannot recognise falls
 * back to the plain dropdown list, so an unknown agent never gets a themed
 * control that implies capabilities it does not have.
 */

export type EffortBrand = 'gpt' | 'claude' | 'gemini' | 'deepseek';

export type EffortLevel = {
  /** Raw ACP option value; this is what gets sent back to the agent. */
  value: string;
  label: string;
  /** Agent-provided description, used when we have no curated hint. */
  description?: string;
};

/**
 * Curated level ids we ship a one-line hint for. Raw option values are
 * normalised onto these (see {@link normalizeLevelId}).
 */
export const KNOWN_LEVEL_IDS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
  'ultracode',
] as const;

export type KnownLevelId = (typeof KNOWN_LEVEL_IDS)[number];

const LEVEL_ALIASES: Record<string, KnownLevelId> = {
  off: 'none',
  disabled: 'none',
  min: 'minimal',
  mid: 'medium',
  default: 'medium',
  extrahigh: 'xhigh',
  veryhigh: 'xhigh',
  maximum: 'max',
};

/** Map a raw option value (e.g. `Extra_High`, `x-high`) onto a curated level id. */
export function normalizeLevelId(value: string): KnownLevelId | null {
  const compact = value.toLowerCase().replace(/[\s_-]+/g, '');
  if ((KNOWN_LEVEL_IDS as readonly string[]).includes(compact)) return compact as KnownLevelId;
  return LEVEL_ALIASES[compact] ?? null;
}

/** i18n key for the curated one-line hint of a level, or null when we have none. */
export function getLevelHintKey(value: string): string | null {
  const id = normalizeLevelId(value);
  return id ? `effort.hint.${id}` : null;
}

const GPT_MODEL_PATTERN = /(^|[^a-z])(gpt|codex|o[1-9])([^a-z]|$)|chatgpt|openai/;
const CLAUDE_MODEL_PATTERN = /claude|anthropic|opus|sonnet|haiku|fable/;
const GEMINI_MODEL_PATTERN = /gemini/;

const BACKEND_BRANDS: Record<string, EffortBrand> = {
  codex: 'gpt',
  openai: 'gpt',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  gemini: 'gemini',
  antigravity: 'gemini',
  deepseek: 'deepseek',
  'gemini-cli': 'gemini',
};

function brandFromText(text: string | null | undefined): EffortBrand | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  if (/\bdeepseek\b/.test(lower)) return 'deepseek';
  if (GEMINI_MODEL_PATTERN.test(lower)) return 'gemini';
  if (CLAUDE_MODEL_PATTERN.test(lower)) return 'claude';
  if (GPT_MODEL_PATTERN.test(lower)) return 'gpt';
  return null;
}

/**
 * Pick the slider skin for the current runtime. The model id wins over the
 * backend because multi-provider agents (aionrs, custom ACP agents) can run
 * any vendor's model. Returns null when nothing matches, which means "keep the
 * original dropdown".
 */
export function resolveEffortBrand({
  backend,
  modelId,
  modelLabel,
}: {
  backend?: string | null;
  modelId?: string | null;
  modelLabel?: string | null;
}): EffortBrand | null {
  const fromModel = brandFromText(modelId) ?? brandFromText(modelLabel);
  if (fromModel) return fromModel;
  const key = backend?.trim().toLowerCase();
  if (!key) return null;
  return BACKEND_BRANDS[key] ?? null;
}

/**
 * Level the reset button returns to. Agents do not report a default, so use
 * `medium` when offered (every vendor's own default today), else the middle
 * option.
 */
export function getDefaultLevelValue(levels: readonly EffortLevel[]): string | null {
  if (levels.length === 0) return null;
  const medium = levels.find((level) => normalizeLevelId(level.value) === 'medium');
  return (medium ?? levels[Math.floor((levels.length - 1) / 2)]).value;
}

/** Brand accent used for the level title, per colour scheme. */
export type EffortAccent = { light: string; dark: string };

/**
 * Brand palette for the DOM chrome (title, fast-mode bolt, glow). Canvas
 * palettes live with the painters. These are brand colours by design, so they
 * are kept as data here instead of semantic theme tokens.
 */
export const EFFORT_BRAND_ACCENTS: Record<EffortBrand, { accent: EffortAccent; ink: string }> = {
  deepseek: { accent: { light: '#007b85', dark: '#61e6e2' }, ink: '#006970' },
  gpt: { accent: { light: '#5728a7', dark: '#c9abff' }, ink: '#5423a3' },
  claude: { accent: { light: '#c15f3c', dark: '#e8865f' }, ink: '#c15f3c' },
  gemini: { accent: { light: '#6b7cf6', dark: '#9aa6ff' }, ink: '#a855f7' },
};

/** Gemini shifts its accent with the level (blue → violet → magenta). */
const GEMINI_ACCENT_STOPS: Array<[number, number, number]> = [
  [124, 140, 248],
  [107, 124, 246],
  [155, 103, 216],
  [192, 72, 201],
  [225, 29, 116],
];

const toHex = (rgb: readonly number[]) =>
  '#' + rgb.map((channel) => Math.round(channel).toString(16).padStart(2, '0')).join('');

/** Sample an RGB ramp at `t` in [0, 1]. */
export function sampleRamp(stops: ReadonlyArray<readonly number[]>, t: number): number[] {
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const lo = Math.floor(scaled);
  const hi = Math.min(stops.length - 1, lo + 1);
  const frac = scaled - lo;
  return stops[lo].map((channel, i) => channel + (stops[hi][i] - channel) * frac);
}

/** Title accent for a level ratio (0 = lowest, 1 = highest). */
export function getAccentForRatio(brand: EffortBrand, ratio: number): EffortAccent {
  if (brand !== 'gemini') return EFFORT_BRAND_ACCENTS[brand].accent;
  const hex = toHex(sampleRamp(GEMINI_ACCENT_STOPS, ratio));
  return { light: hex, dark: hex };
}
