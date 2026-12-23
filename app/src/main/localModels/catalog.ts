import type { Engine, ModelId } from '../../shared/localModels';

export interface Asset { file: string; bytes: number; sha: string; url: string; }
function model(id: ModelId, name: string, repo: string, revision: string, filename: string, bytes: number, sha: string, ram: number, vram: number) {
  const source = 'https://huggingface.co/' + (repo.includes('/') ? repo : 'google/' + repo);
  return { id, name, source, ram, vram, asset: { file: id + '.gguf', bytes, sha, url: source + '/resolve/' + revision + '/' + filename } };
}
export const catalog = [
  model('gemma-4-e2b', 'Gemma 4 E2B', 'gemma-4-E2B-it-qat-q4_0-gguf', '675cff42a74c774d6cb76f76d8eacb49b48c9b93', 'gemma-4-E2B_q4_0-it.gguf', 3349516256, 'fa401b55b07ee70a54c6dae3903c783a6e65064312529ea57175cb5f8dec6634', 8, 5),
  model('gemma-4-e4b', 'Gemma 4 E4B', 'gemma-4-E4B-it-qat-q4_0-gguf', '4b4a2c1d584be7264f87aac328a1bc739ce81b6c', 'gemma-4-E4B_q4_0-it.gguf', 5154941280, '676c35070db6dbe52f93e9c864ee0fba4eddea94b9c875d9cb10daff453fbaee', 16, 8),
  model('gemma-4-12b', 'Gemma 4 12B', 'gemma-4-12B-it-qat-q4_0-gguf', '29d097773436b69ff9feafd636ab4cf873786537', 'gemma-4-12b-it-qat-q4_0.gguf', 6975879296, '93567e57a8fe10b23569b9d9ec38cd005deedf71e29477c421a4b83f418a538b', 32, 12),
  model('nanbeige-4.3-3b', 'Nanbeige4.3-3B Q4_K_M', 'Nanbeige/Nanbeige4.3-3B-GGUF', 'fe50591c889c2beeb957f0bc39a9bec23783846f',
    'Nanbeige4.3-3B-Q4_K_M.gguf', 2793675360, '13e6af49c47760a4f05cb438ca6d0828ff351f937e9f3fd78ae87a54b23c67d8', 6, 4),
];
function zip(file: string, bytes: number, sha: string): Asset {
  return { file, bytes, sha, url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13602/' + file };
}
export const engines: Record<Engine, Asset[]> = {
  cpu: [zip('llama-b13602-bin-win-cpu-x64.zip', 27750118, 'ca0d0704f4ff19ba5bd196c4cdfe48b15f2dea3e823904067e880290ed3984ae')],
  vulkan: [zip('llama-b13602-bin-win-vulkan-x64.zip', 31131982, '6b37667de08e30eb54b07c7dad41aef95b183389f60be59db6e3ebca63b4c4ac')],
  cuda: [zip('llama-b13602-bin-win-cuda-13.5-x64.zip', 239839088, '5f841a7bb7c3b47df25331e41e019b1fbd004eeb0ee12ba87dab0cd28a5d3765'),
  zip('cudart-llama-bin-win-cuda-13.5-x64.zip', 426314199, 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba')],
};
export const speech: Asset[] = [
  { file: 'whisper-b5907.zip', bytes: 9168428, sha: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b', url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip' },
  { file: 'ggml-small.bin', bytes: 487601967, sha: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin' },
];
export const turbo: Asset[] = [
  { file: 'whisper-bin-win-cuda-12.4.0-x64.zip', bytes: 735571214, sha: '34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039', url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cuda-12.4.0-x64.zip' },
  { file: 'ggml-large-v3-turbo-q5_0.bin', bytes: 574041195, sha: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin' },
];
export const assets = [...catalog.map(m => m.asset), ...Object.values(engines).flat(), ...speech, ...turbo];
export function recommend() {
  return catalog.find(m => m.id === 'nanbeige-4.3-3b')!;
}
