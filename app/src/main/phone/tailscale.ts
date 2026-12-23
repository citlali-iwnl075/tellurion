import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { tailAddress } from '../../shared/phone/wire';

const exec = promisify(execFile);
type Node = { ID: string; UserID: number; TailscaleIPs: string[]; Tags?: string[] };
type Status = { BackendState: string; Self: Node & { Online: boolean }; Peer: Record<string, Node> };
type Who = { Node: { StableID: string; User: number; Addresses: string[]; Tags?: string[] } };
export type Self = { address: string; id: string; user: number };
const denied = () => { throw Error('PRIVATE_NETWORK_UNAVAILABLE'); };

export function resolveSelf(status: Status, interfaces = networkInterfaces(), platform: NodeJS.Platform = process.platform): Self {
  const self = status.Self;
  if (status.BackendState !== 'Running' || self?.Online !== true || !self.ID || self.Tags?.length
    || !Number.isSafeInteger(self.UserID) || self.UserID <= 0) return denied();
  const addresses = self.TailscaleIPs.filter(tailAddress);
  if (addresses.length !== 1 || !Object.entries(interfaces).some(([name, ips]) =>
    (platform === 'darwin' ? /^utun\d+$/.test(name) : /^Tailscale(?: \d+)?$/i.test(name)) && ips?.some(ip => !ip.internal && ip.family === 'IPv4' && ip.address === addresses[0]))) return denied();
  return { address: addresses[0], id: self.ID, user: self.UserID };
}

export function verifyNode(self: Self, address: string, peers: Status['Peer'], who: Who): string {
  const node = who.Node;
  const matches = Object.values(peers).filter(peer => peer.TailscaleIPs?.includes(address));
  const peer = matches[0];
  if (!tailAddress(address) || address === self.address || matches.length !== 1
    || !node?.StableID || node.StableID !== peer.ID || node.StableID === self.id
    || node.User !== self.user || peer.UserID !== self.user || node.Tags?.length || peer.Tags?.length
    || !node.Addresses?.includes(address + '/32')) return denied();
  return node.StableID;
}

async function query<T>(args: string[]): Promise<T> {
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'win32') return denied();
  const cli = mac ? '/Applications/Tailscale.app/Contents/MacOS/Tailscale' : 'C:\\Program Files\\Tailscale\\tailscale.exe';
  const { stdout } = await exec(cli, args, {
    ...(mac ? { env: { ...process.env, TAILSCALE_BE_CLI: '1' } } : {}),
    shell: false, windowsHide: true, timeout: 4000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

export async function privateNetwork() {
  const status = () => query<Status>(['status', '--json']);
  const self = resolveSelf(await status());
  return {
    self,
    async verify(address: string, port: number) {
      if (!tailAddress(address) || !Number.isInteger(port) || port < 1 || port > 65535) return denied();
      const [state, who] = await Promise.all([status(), query<Who>(['whois', '--json', address + ':' + port])]);
      const current = resolveSelf(state);
      if (self.id !== current.id || current.address !== self.address || current.user !== self.user) return denied();
      return verifyNode(self, address, state.Peer, who);
    },
  };
}
