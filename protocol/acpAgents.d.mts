export type AcpAgent = {
  id: string; name: string; command: string; args: readonly string[]; icon: string;
  detection: 'path' | 'path-or-npm-bin'; npm?: string; npmOld?: string; installUrl: string;
  /** Adapter is implemented. Separate from PATH discovery and explicit activation. */
  enabled: boolean; installed: boolean;
};
export function agentCatalog(search?: string): AcpAgent[];
export function findAgent(id: string, search?: string): string | null;
export function supportsAcp(id: string): boolean;
export function isNodeBin(id: string, path: string): boolean;
export function agentLaunch(id: string, path: string): { program: string; args: string[] };
export function agentArgs(id: string): string[];
