// S464: pretend local model states for design review and tests. Nothing is downloaded.
import type { LocalModelsBridge, LocalResult, LocalState, ModelId, Phase } from '../../../shared/localModels';

const source = 'https://huggingface.co/google/';
export function demoLocalState(phase = 'idle'): LocalState {
  const started = phase !== 'idle' && phase !== 'weak';
  const weak = phase === 'weak';
  return {
    directory: 'D:\\Tellurion-Models-demo',
    ramBytes: (weak ? 8 : 32) * 2 ** 30,
    gpu: weak ? '' : 'NVIDIA GeForce RTX 4080 Laptop GPU',
    vramBytes: weak ? 0 : 12 * 2 ** 30,
    freeBytes: 321e9,
    engine: phase === 'cpu' || weak ? 'cpu' : 'cuda',
    phase: weak ? 'idle' : phase === 'cpu' ? 'ready' : phase === 'space' ? 'error' : phase as Phase,
    active: started ? 'gemma-4-12b' : undefined,
    error: phase === 'space' ? 'SPACE' : phase === 'error' ? 'ENGINE' : undefined,
    downloadedBytes: started ? 3.1e9 : 0,
    totalBytes: started ? 8.2e9 : 0,
    models: [
      { id: 'gemma-4-e2b', name: 'Gemma 4 E2B', recommended: weak, installed: phase === 'ready', downloadBytes: phase === 'ready' ? 0 : 4.5e9, source },
      { id: 'gemma-4-e4b', name: 'Gemma 4 E4B', recommended: false, installed: false, downloadBytes: 6.3e9, source },
      { id: 'gemma-4-12b', name: 'Gemma 4 12B', recommended: !weak, installed: phase === 'ready' || phase === 'cpu',
        downloadBytes: phase === 'ready' || phase === 'cpu' ? 0 : started ? 5.1e9 : 8.2e9, source },
    ],
  };
}

export function createDemoLocalModels(phase: string): Omit<LocalModelsBridge, 'transcribe'> {
  let state = demoLocalState(phase);
  const listeners = new Set<(s: LocalState) => void>();
  const set = async (update: Partial<LocalState>): Promise<LocalResult> => {
    state = { ...state, ...update };
    listeners.forEach(cb => cb(state));
    return { ok: true, data: state };
  };
  return {
    status: async () => phase === 'unsupported' ? { ok: false, code: 'UNSUPPORTED' } : { ok: true, data: state },
    download: (active: ModelId) => set({ active, phase: 'downloading', error: undefined, downloadedBytes: 0, totalBytes: 8.2e9 }),
    cancel: () => set({ phase: 'paused' }),
    remove: id => set({
      ...(state.active === id ? { active: undefined, phase: 'idle' as const } : {}),
      models: state.models.map(m => m.id === id ? { ...m, installed: false } : m),
    }),
    pickDirectory: () => set({ directory: 'E:\\Tellurion-Models-demo' }),
    onChange: cb => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
}
