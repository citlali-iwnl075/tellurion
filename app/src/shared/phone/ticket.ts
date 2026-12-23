import { tailAddress } from './wire';

export type PairTicket = {
  address: string;
  pin: string;
  inviteId: string;
  expiresAt: number;
  code: string;
};

const marker = 'Tellurion/pair/1';

// This is a short-lived invitation, never a login, URL or device key.
export function formatTicket(ticket: PairTicket) {
  return [marker, ticket.address, ticket.pin, ticket.inviteId, ticket.expiresAt, ticket.code].join('|');
}

export function readTicket(value: string, now = Date.now()): PairTicket | null {
  if (typeof value !== 'string' || value.length > 156) return null;
  const parts = value.split('|');
  if (parts.length !== 6 || parts[0] !== marker) return null;
  const [,address,pin,inviteId,time,code] = parts;
  if (!tailAddress(address) || !/^[a-f0-9]{32}$/.test(pin)
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(inviteId)
      || !/^\d{13}$/.test(time) || !/^\d{8}$/.test(code)) return null;
  const expiresAt = Number(time);
  if (expiresAt <= now || expiresAt > now + 180000) return null;
  return { address, pin, inviteId, expiresAt, code };
}
