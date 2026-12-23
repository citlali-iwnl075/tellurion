export type ModelId = 'nanbeige-4.3-3b' | 'gemma-4-e2b' | 'gemma-4-e4b' | 'gemma-4-12b';
export type Engine = 'cpu' | 'vulkan' | 'cuda';
export type Phase = 'idle' | 'downloading' | 'verifying' | 'starting' | 'ready' | 'paused' | 'moving' | 'error';
export type ModelError = 'UNSUPPORTED' | 'SPACE' | 'NETWORK' | 'CHECKSUM' | 'STORAGE' | 'ENGINE' | 'BUSY' | 'INVALID';
export interface LocalState {
  directory: string;
  ramBytes: number;
  gpu: string;
  vramBytes: number;
  freeBytes: number;
  engine: Engine;
  phase: Phase;
  active?: ModelId;
  error?: ModelError;
  downloadedBytes: number;
  totalBytes: number;
  models: Array<{ id: ModelId; name: string; recommended: boolean; installed: boolean; downloadBytes: number; source: string; }>;
}
export type LocalResult = { ok: true; data: LocalState; } | { ok: false; code: ModelError; };
export interface LocalModelsBridge {
  status(): Promise<LocalResult>;
  download(id: ModelId): Promise<LocalResult>;
  cancel(): Promise<LocalResult>;
  remove(id: ModelId): Promise<LocalResult>;
  pickDirectory(): Promise<LocalResult>;
  transcribe(wav: ArrayBuffer): Promise<{ ok: true; data: string; } | { ok: false; code: ModelError; }>;
  onChange(cb: (state: LocalState) => void): () => void;
}
