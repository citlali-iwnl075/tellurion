// S159: display names for the responder model that answered a progress question or wrote a summary.

const RESPONDER_MODEL_NAMES: Record<string, string> = {
  local: 'Gemma 4',
  deepseek: 'DeepSeek',
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
};

/** Human-readable provider name; returns null for empty values and passes unknown strings through. */
export function responderModelLabel(model: string | null | undefined): string | null {
  if (!model) return null;
  return RESPONDER_MODEL_NAMES[model] ?? model;
}
