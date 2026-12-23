export interface KillTreeChild {
  pid?: number;
  exitCode?: number | null;
  signalCode?: string | null;
  kill(signal?: any): unknown;
}

export interface KillTreeOptions {
  platform?: string;
  spawn?: (...args: any[]) => any;
  env?: Record<string, string | undefined>;
}

export function killTree(child: KillTreeChild, options?: KillTreeOptions): Promise<boolean>;
