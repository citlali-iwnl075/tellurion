import { readDraft, writeDraft } from './useDraft';

// Keep text and routing in a single record: the absence of a destination must never mean "new team".
const KEY = 'tellurion.homeDraft.v1';
export interface HomeDraft {
  text: string;
  dest: string | null;
  targets: string[];
  audience: string | null;
  needsPick: boolean;
}

export function readHomeDraft(): HomeDraft {
  const source = localStorage.getItem(KEY);
  const legacy = readDraft('home');
  const empty = { text: legacy, dest: legacy ? null : '', targets: [], audience: null, needsPick: !!legacy };
  if (!source) return empty;
  let text = legacy;
  try {
    const saved = JSON.parse(source);
    if (typeof saved?.text === 'string') {
      text = saved.text;
      if ((saved.dest === null || typeof saved.dest === 'string') &&
          Array.isArray(saved.targets) && saved.targets.every((id: unknown) => typeof id === 'string' && id) &&
          typeof saved.audience === 'string' && typeof saved.needsPick === 'boolean') return saved;
    }
  } catch { /* An unreadable destination requires a new choice. */ }
  return { ...empty, text, dest: null, needsPick: true };
}

export function storeHomeDraft(form: HomeDraft | null) {
  if (form) localStorage.setItem(KEY, JSON.stringify(form));
  else localStorage.removeItem(KEY);
  writeDraft('home', '');
}
