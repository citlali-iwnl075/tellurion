// S213 (#123 B4, research/cross-team-message.md §2): a message forwarded from another team carries
// an optional `crossTeam` snapshot (source team / source partner, plus the partner that was woken).
// The service side (B2) has not been wired yet and the protocol type does not declare the field, so
// the renderer reads it defensively: anything that does not match the documented shape returns null
// and the message is rendered as an ordinary one instead of crashing.

export interface CrossTeamInfo {
  sourceTeamId: string;
  sourceTeamName: string;
  sourcePartnerId: string;
  sourcePartnerName: string;
  /** Partner that was woken in this team, or null when the message was left without a mention. */
  targetPartnerId: string | null;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Validate the raw `crossTeam` field. Returns null for null / missing / wrong-typed values. */
export function parseCrossTeam(raw: unknown): CrossTeamInfo | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!nonEmptyString(o.sourceTeamId)) return null;
  if (!nonEmptyString(o.sourceTeamName)) return null;
  if (!nonEmptyString(o.sourcePartnerId)) return null;
  if (!nonEmptyString(o.sourcePartnerName)) return null;
  const target = o.targetPartnerId;
  if (target !== undefined && target !== null && typeof target !== 'string') return null;
  return {
    sourceTeamId: o.sourceTeamId,
    sourceTeamName: o.sourceTeamName,
    sourcePartnerId: o.sourcePartnerId,
    sourcePartnerName: o.sourcePartnerName,
    targetPartnerId: typeof target === 'string' && target.trim().length > 0 ? target : null,
  };
}

/**
 * The cross-team snapshot of a message, or null when the message is not a well-formed cross-team
 * message (wrong kind, missing field, wrong type, …) and should fall back to normal rendering.
 */
export function crossTeamInfo(m: { kind?: string | null; crossTeam?: unknown }): CrossTeamInfo | null {
  if (m.kind !== 'cross_team') return null;
  return parseCrossTeam(m.crossTeam);
}
