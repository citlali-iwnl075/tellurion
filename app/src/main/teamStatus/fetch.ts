import type { Channel, ChannelList, DirectActivity, PartnerList, QuotaPage } from '../../../../protocol/index';
import { buildTeamStatus, type TeamStatusInput, type TeamStatusSnapshot } from './status';

/**
 * S187 (#29): collect the raw team status inputs from the local service.
 * `request` is injected (the main process passes its authenticated service
 * client); this module only ever issues GET requests, never writes.
 */
export type TeamStatusRequest = (path: string) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class TeamStatusFetchError extends Error {
  readonly code: 'BAD_RESPONSE' | 'REQUEST_FAILED';

  constructor(code: 'BAD_RESPONSE' | 'REQUEST_FAILED') {
    super(code);
    this.name = 'TeamStatusFetchError';
    this.code = code;
  }
}

async function get(request: TeamStatusRequest, path: string): Promise<unknown> {
  try {
    return await request(path);
  } catch {
    throw new TeamStatusFetchError('REQUEST_FAILED');
  }
}

/** GET /v1/partners + /v1/channels + /v1/quota + one /activities call per channel. */
export async function fetchTeamStatusInput(request: TeamStatusRequest): Promise<TeamStatusInput> {
  const [partners, channels, quota] = await Promise.all([
    get(request, '/v1/partners'),
    get(request, '/v1/channels'),
    get(request, '/v1/quota'),
  ]);
  if (!isRecord(partners) || !Array.isArray(partners.items)) throw new TeamStatusFetchError('BAD_RESPONSE');
  if (!isRecord(channels) || !Array.isArray(channels.items)) throw new TeamStatusFetchError('BAD_RESPONSE');
  if (!isRecord(quota) || !Array.isArray(quota.items)) throw new TeamStatusFetchError('BAD_RESPONSE');

  const channelItems = channels.items as Channel[];
  const activities = await Promise.all(
    channelItems.map(async (channel): Promise<DirectActivity[]> => {
      const id = isRecord(channel) && typeof channel.id === 'string' ? channel.id : '';
      if (!id) return [];
      const lanes = await get(request, `/v1/channels/${encodeURIComponent(id)}/activities`);
      if (!Array.isArray(lanes)) throw new TeamStatusFetchError('BAD_RESPONSE');
      return lanes as DirectActivity[];
    })
  );

  return {
    partners: partners as unknown as PartnerList,
    channels: channels as unknown as ChannelList,
    quota: quota as unknown as QuotaPage,
    activities,
  };
}

/** Fetch and project in one step. */
export async function fetchTeamStatus(request: TeamStatusRequest, now: number): Promise<TeamStatusSnapshot> {
  const input = await fetchTeamStatusInput(request);
  return buildTeamStatus(input, now);
}
