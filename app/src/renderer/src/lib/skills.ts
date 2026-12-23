// 第 8 批 · 技能下载区. The main process owns the store (S29, app/src/main/skills/): it downloads only
// from the pinned catalog, checks every file's sha256 and installs into Tellurion's own folder. The page
// lists, asks for an install by id and shows the outcome.
// S194 (#122): local custom skills (`source: 'local'`, saved from a message) are listed next to the
// catalogue entries and removed with a `local:<name>` id.

import type { Result } from '@/lib/service';
import { host } from '@/lib/host';
import {
  localSkillId,
  parseLocalSkillId,
  validateLocalSkillInput,
  type LocalSkillInput,
  type LocalSkillSummary,
} from '../../../shared/skills/localSkill';

export interface SkillListing {
  id: string;
  name: string;
  commit: string;
  fileCount: number;
  installed: boolean;
  /** S194 (#122): `'local'` for user-authored skills saved from a message; absent for catalogue skills. */
  source?: 'local';
  /** S194 (#122): short description, present only on local custom skills. */
  description?: string;
}

export interface SkillsBridge {
  pendingDraft?(): Promise<Result<import('../../../shared/appTools/tool').PendingProposal | null>>;
  dismissDraft?(id: string): Promise<Result<boolean>>;
  onDraftChanged?(cb: () => void): () => void;
  list(): Promise<Result<SkillListing[]>>;
  install(id: string): Promise<Result<{ id: string; name: string }>>;
  remove(id: string): Promise<Result<{ id: string; removed: boolean }>>;
  /** S194 (#122): save a local custom skill (`<userData>/skills/<name>/SKILL.md`). */
  createLocal(input: LocalSkillInput): Promise<Result<LocalSkillSummary>>;
}

let override: SkillsBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setSkillsBridge(b: SkillsBridge | null) {
  override = b;
}
export function skillsBridge(): SkillsBridge | null {
  return override ?? (host() as { skills?: SkillsBridge } | undefined)?.skills ?? null;
}

/** A pretend store for the browser preview: two skills installed, downloads take a moment. */
export function createDemoSkills(ids: readonly string[], installed: readonly string[] = ['anthropic-pdf', 'writing-plans']): SkillsBridge {
  const have = new Set(installed);
  const locals = new Map<string, LocalSkillSummary>();
  const listing = (): SkillListing[] => [
    ...ids.map((id) => ({ id, name: id, commit: '0'.repeat(40), fileCount: 1, installed: have.has(id) })),
    ...Array.from(locals.values()).map((skill) => ({
      id: localSkillId(skill.name),
      name: skill.name,
      commit: '',
      fileCount: 1,
      installed: true,
      source: 'local' as const,
      description: skill.description,
    })),
  ];
  return {
    list: async () => ({ ok: true, data: listing() }),
    install: async (id) => {
      await new Promise((r) => setTimeout(r, 900));
      if (have.has(id)) return { ok: false, code: 'CONFLICT' };
      have.add(id);
      return { ok: true, data: { id, name: id } };
    },
    remove: async (id) => {
      const localName = parseLocalSkillId(id);
      if (localName !== null) {
        const removed = locals.delete(localName);
        return { ok: true, data: { id, removed } };
      }
      const removed = have.delete(id);
      return { ok: true, data: { id, removed } };
    },
    createLocal: async (input) => {
      const checked = validateLocalSkillInput(input);
      if (!checked.ok) return { ok: false, code: checked.code };
      const { draft } = checked;
      if (ids.includes(draft.name) || locals.has(draft.name)) return { ok: false, code: 'CONFLICT' };
      const saved: LocalSkillSummary = {
        name: draft.name,
        description: draft.description,
        createdAt: new Date().toISOString(),
      };
      locals.set(saved.name, saved);
      return { ok: true, data: saved };
    },
  };
}
