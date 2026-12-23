export type UpdateIssue = 'network' | 'missing' | 'integrity' | 'space' | 'settings' | 'rate' | 'release' | 'install' | 'unknown';
export type UpdateState = {
  phase: 'unconfigured' | 'unsupported' | 'idle' | 'checking' | 'available' | 'current' |
    'downloading' | 'ready' | 'installing' | 'failed';
  automatic: boolean;
  version?: string;
  portable?: boolean;
  ignored?: boolean;
  percent?: number;
  issue?: UpdateIssue;
};
export interface UpdateBridge {
  state(): Promise<UpdateState>;
  setAutomatic(enabled: boolean): Promise<UpdateState>;
  ignore(version: string): Promise<UpdateState>;
  check(): Promise<UpdateState>;
  download(): Promise<UpdateState>;
  install(): Promise<UpdateState>;
  onChange(listener: (state: UpdateState) => void): () => void;
}
