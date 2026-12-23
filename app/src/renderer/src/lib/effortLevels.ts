import type { Effort, Partner } from '@/mock/data';
import { getCodexCatalog } from '@/lib/codexCatalog';
import { getGeminiCatalog } from '@/lib/geminiCatalog';

// Thinking levels differ per vendor and per model (the top level differs per vendor).
// Sources, checked 2026-12-17 on this machine:
// - Claude Code: `claude --help` lists --effort low, medium, high, xhigh, max. It also takes
//   `--effort ultracode` (not in the help; "Ultracode is on from --effort ultracode"), which
//   needs a model that supports it: offered on opus and fable, as AionUi showed for Opus.
// - Codex 0.177: the model cache lists supported levels per model; only some models
//   offer ultra, and only gpt-6.3-astra offers persistent.
// - Gemini runs on the Antigravity CLI (`agy`), not the Gemini CLI. `agy models` lists one
//   model per level (gemini-4-neon-low ... -xhigh); here the model is the family and the
//   service adds the level. Carbon stops at high.
// - DeepSeek API reasoning_effort: none (thinking off), low, high, max.
// S145: the Codex CLI model cache (read by the main process) now supplies the Codex models
// and per-model levels it lists; this table stays as the fallback when there is no cache or
// the model is not in it.

/** Lowest to highest; used to fall back to the nearest lower level a model still offers. */
export const EFFORT_ORDER: readonly Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'ultracode'];

const CLAUDE: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_TOP: Effort[] = [...CLAUDE, 'ultracode'];
const CODEX_BASE: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_ULTRA: Effort[] = [...CODEX_BASE, 'ultra'];

const BY_MODEL: Record<string, Effort[]> = {
  opus: CLAUDE_TOP,
  fable: CLAUDE_TOP,
  'gpt-6.3-astra': [...CODEX_ULTRA, 'persistent'],
  'gpt-6.2-astra': CODEX_ULTRA,
  'gpt-6.2-sol': CODEX_ULTRA,
  'gpt-6.1-terra': CODEX_ULTRA,
  'gpt-6.1-sol': CODEX_ULTRA,
  'gpt-6-astra': CODEX_ULTRA,
  'gpt-6-sol': CODEX_ULTRA,
  'gpt-6-luna': CODEX_BASE,
  'gpt-5.6-luna': CODEX_BASE,
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-helium': ['low', 'medium', 'high', 'xhigh'],
};

const BY_PARTNER: Record<string, Effort[]> = {
  claude: CLAUDE,
  codex: CODEX_BASE,
  gemini: ['low', 'medium', 'high', 'xhigh'],
  deepseek: ['none', 'low', 'high', 'max'],
};

/** Levels the Codex CLI cache lists for this model (S145), filtered to the ones we know. */
function codexCacheEfforts(model: string): Effort[] | null {
  const listed = getCodexCatalog()?.models.find((m) => m.id === model);
  if (!listed) return null;
  const known = new Set<string>(EFFORT_ORDER);
  const levels = listed.efforts.filter((e): e is Effort => known.has(e));
  if (levels.length === 0) return null;
  return [...levels].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
}

/** Levels `agy models` lists for this model family (S308), filtered to the ones we know. */
function geminiCacheEfforts(model: string): Effort[] | null {
  const listed = getGeminiCatalog()?.models.find((m) => m.id === model);
  if (!listed) return null;
  const known = new Set<string>(EFFORT_ORDER);
  const levels = [...new Set(listed.efforts.filter((e): e is Effort => known.has(e)))];
  if (levels.length === 0) return null;
  return levels.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
}

/** Levels this partner offers with this model. Unknown models keep the partner's own list. */
export function effortsFor(base: Partner, model: string): Effort[] {
  // Custom API partners: the levels the user registered, whatever the model is called.
  if (base.id.startsWith('custom-')) return base.efforts;
  // Codex CLI cache (S145): models it lists use its levels; other models keep the table.
  if (base.id === 'codex') {
    const fromCache = codexCacheEfforts(model);
    if (fromCache) return fromCache;
  }
  // Antigravity CLI `agy models` listing (S308): families it lists use its levels (e.g. Carbon
  // stops at high); families it does not list keep the table.
  if (base.id === 'gemini') {
    const fromCli = geminiCacheEfforts(model);
    if (fromCli) return fromCli;
  }
  return BY_MODEL[model] ?? BY_PARTNER[base.id] ?? base.efforts;
}

/** The chosen level if the model offers it, else the nearest lower one, else the lowest. */
export function fitEffort(effort: Effort, efforts: readonly Effort[]): Effort {
  // A custom API partner without levels: nothing is sent, keep the value as it is.
  if (efforts.length === 0) return effort;
  if (efforts.includes(effort)) return effort;
  const rank = EFFORT_ORDER.indexOf(effort);
  const lower = efforts.filter((e) => EFFORT_ORDER.indexOf(e) <= rank);
  return lower[lower.length - 1] ?? efforts[0] ?? effort;
}
