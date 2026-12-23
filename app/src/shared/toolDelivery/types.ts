// S192 (#124): per-partner switches for the things `toolDelivery` hands to a CLI run
// (skills, knowledge MCP, team status MCP, image generation MCP — the last one added in
// S195, #56, default on). Shared by main, preload and the renderer.
//
// Stored in the main process only (`<userData>/tool-delivery/settings.json`), never in Rust or
// protocol. For the original four kinds (skills, knowledge, teamStatus, imageGen) a missing
// file, a missing partner or a bad value means "on" — a fresh profile behaves exactly like
// before the switches existed. crossTeam and appTools are
// opt-in, so a missing value or a bad value means "off".
//
// S219: API partners (deepseek / custom-*) share the same file and switches, but only the
// teamStatus, crossTeam, teamDispatch and (S418) appTools kinds control the tools their API tool loop receives.
//
// S224 (#137): teamDispatch adds the `tellurion_team` MCP server (`send_message`, peer
// dispatch D2). It is on by default like the original four kinds; only team-channel runs
// (job.teamChannel === true) receive the tool, private runs never do.

/** Packaged builds are usable without a launcher. An explicit value always wins. */
export const TOOL_DELIVERY_ENV = 'TELLURION_TOOL_DELIVERY';

export function toolDeliveryEnabled(
  env: Readonly<Record<string, string | undefined>>,
  isPackaged = false,
): boolean {
  const override = env[TOOL_DELIVERY_ENV];
  return override === undefined ? isPackaged === true : override === '1';
}

export const TOOL_DELIVERY_KINDS = ['skills', 'knowledge', 'teamStatus', 'imageGen', 'crossTeam', 'teamDispatch', 'appTools'] as const;
export type ToolDeliveryKind = (typeof TOOL_DELIVERY_KINDS)[number];

export type PartnerToolSwitches = Record<ToolDeliveryKind, boolean>;

export const DEFAULT_PARTNER_TOOL_SWITCHES: Readonly<PartnerToolSwitches> = Object.freeze({
  skills: true,
  knowledge: true,
  teamStatus: true,
  imageGen: true,
  crossTeam: false,
  teamDispatch: true,
  appTools: false,
});

/** Partners whose CLI runs go through `toolDelivery.prepareRun` (claude / codex only). */
export const TOOL_DELIVERY_PARTNER_IDS = ['claude', 'codex'] as const;
export type ToolDeliveryPartnerId = (typeof TOOL_DELIVERY_PARTNER_IDS)[number];

export function isToolDeliveryPartner(id: unknown): id is ToolDeliveryPartnerId {
  return typeof id === 'string' && (TOOL_DELIVERY_PARTNER_IDS as readonly string[]).includes(id);
}

export function isToolDeliveryKind(kind: unknown): kind is ToolDeliveryKind {
  return typeof kind === 'string' && (TOOL_DELIVERY_KINDS as readonly string[]).includes(kind);
}

/**
 * S219: API partners run the protocol/apiToolLoop tool loop in the main process instead of
 * getting MCP servers. Only DeepSeek (`deepseek`) and custom API partners (`custom-…`) can
 * receive team tools there. The id shape mirrors the service's own `ID` check.
 */
export const API_CUSTOM_PARTNER_PREFIX = 'custom-';
const CUSTOM_API_PARTNER_RE = /^custom-[A-Za-z0-9_-]{1,121}$/;

export function isApiToolPartner(id: unknown): id is string {
  return id === 'deepseek' || (typeof id === 'string' && CUSTOM_API_PARTNER_RE.test(id));
}

/** Which switches actually control something for this partner. */
export function partnerToolDeliveryKinds(partnerId: unknown): ToolDeliveryKind[] {
  if (isToolDeliveryPartner(partnerId)) return [...TOOL_DELIVERY_KINDS];
  // Gemini has no injected MCP server. Its only outgoing action here is a channel @mention.
  if (partnerId === 'gemini') return ['teamDispatch'];
  if (isApiToolPartner(partnerId)) return ['teamStatus', 'crossTeam', 'teamDispatch', 'appTools'];
  return [];
}

/** True for every partner that owns a row in the tool-delivery settings file. */
export function hasToolDeliverySwitches(partnerId: unknown): partnerId is string {
  return partnerToolDeliveryKinds(partnerId).length > 0;
}

/** Shape stored on disk: only deliverable partners, each with a full set of switches. */
export interface ToolDeliverySettingsFile {
  version: 1;
  partners: Record<string, PartnerToolSwitches>;
}

/** Shape sent to the renderer: every deliverable partner with defaults filled in. */
export interface ToolDeliveryState {
  /**
   * Whether delivery is enabled for this build and launch. When false the
   * switches do nothing, so the renderer hides them instead of showing controls that lie.
   */
  active: boolean;
  partners: Record<string, PartnerToolSwitches>;
}

export type ToolDeliveryErrorCode = 'INVALID' | 'STORAGE' | 'FORBIDDEN';

export type ToolDeliveryResult =
  | { ok: true; data: ToolDeliveryState }
  | { ok: false; code: ToolDeliveryErrorCode };

/** What the preload exposes as `window.tellurion.toolDelivery` (reading = S192). */
export interface ToolDeliveryBridge {
  state(): Promise<ToolDeliveryResult>;
  setPartner(partnerId: string, patch: Partial<PartnerToolSwitches>): Promise<ToolDeliveryResult>;
}

export function defaultPartnerToolSwitches(): PartnerToolSwitches {
  return { ...DEFAULT_PARTNER_TOOL_SWITCHES };
}

/**
 * Merge unknown stored switches over the defaults (bad / missing values take the default:
 * on for skills/knowledge/teamStatus/imageGen/teamDispatch, off for crossTeam and appTools).
 */
export function normalizePartnerToolSwitches(input: unknown): PartnerToolSwitches {
  const out = defaultPartnerToolSwitches();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const obj = input as Record<string, unknown>;
  for (const kind of TOOL_DELIVERY_KINDS) {
    if (typeof obj[kind] === 'boolean') out[kind] = obj[kind] as boolean;
  }
  return out;
}

/** Tolerant parse of the settings file; anything unusable becomes "no overrides". */
export function normalizeToolDeliverySettings(input: unknown): ToolDeliverySettingsFile {
  const partners: Record<string, PartnerToolSwitches> = {};
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const raw = (input as { partners?: unknown }).partners;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        if (hasToolDeliverySwitches(id)) partners[id] = normalizePartnerToolSwitches(value);
      }
    }
  }
  return { version: 1, partners };
}

/** Resolve the switches for one partner out of a parsed file (missing → defaults). */
export function partnerToolSwitches(
  settings: ToolDeliverySettingsFile | null | undefined,
  partnerId: string
): PartnerToolSwitches {
  const partners = settings?.partners;
  const stored = partners && typeof partners === 'object' ? partners[partnerId] : undefined;
  return normalizePartnerToolSwitches(stored);
}

/** Full state for the renderer: every deliverable partner has a complete set of switches. */
export function toolDeliveryStateFrom(
  settings: ToolDeliverySettingsFile | null | undefined,
  active: boolean
): ToolDeliveryState {
  const partners: Record<string, PartnerToolSwitches> = {};
  for (const id of TOOL_DELIVERY_PARTNER_IDS) partners[id] = partnerToolSwitches(settings, id);
  for (const id of Object.keys(settings?.partners ?? {})) {
    if (!(id in partners)) partners[id] = partnerToolSwitches(settings, id);
  }
  return { active: active === true, partners };
}
