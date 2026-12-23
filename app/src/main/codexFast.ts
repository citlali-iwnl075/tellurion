import type { CodexCatalogReader } from './codexCatalog';
import { validFastScope, type ProviderStore } from './providerStore';

type SpeedStore = Pick<ProviderStore, 'codexFast' | 'setCodexFast'>;

/** The CLI's current model list must positively advertise ordinary Fast. Ambiguous duplicates
 * and a missing or unreadable cache leave standard speed in effect. */
async function advertised(reader: CodexCatalogReader, model: string): Promise<boolean> {
  try {
    const entries = (await reader.read())?.models.filter((m) => m.id === model);
    return entries?.length === 1 && entries[0]?.fast === true;
  } catch {
    return false;
  }
}

export async function codexFastEnabled(reader: CodexCatalogReader, store: SpeedStore, model: string, team: string | null) {
  // Re-check the preference after I/O in case the user switched it off while reading.
  return store.codexFast(model, team) && await advertised(reader, model) && store.codexFast(model, team);
}

/** Only the main-window IPC guard may reach this. Serialize writes so a slow "on"
 * cannot win over a subsequent "off" after the card has been closed and reopened. */
export function createSpeedPreferences(reader: CodexCatalogReader, store: () => SpeedStore) {
  let writes = Promise.resolve();
  const invalid = { ok: false, code: 'INVALID' } as const;
  const read = async (args: unknown[]) => {
    const [model, team] = args;
    if (args.length !== 2 || typeof model !== 'string' || (team !== null && typeof team !== 'string') ||
        !validFastScope(model, team)) return invalid;
    await writes;
    return { ok: true, data: await codexFastEnabled(reader, store(), model, team) };
  };
  const save = async (args: unknown[]) => {
    const [model, team, enabled] = args;
    if (args.length !== 3 || typeof model !== 'string' || (team !== null && typeof team !== 'string') ||
        !validFastScope(model, team) || typeof enabled !== 'boolean') return invalid;
    if (enabled && !(await advertised(reader, model))) return { ok: false, code: 'UNSUPPORTED' };
    return store().setCodexFast(model, team, enabled)
      ? { ok: true, data: enabled } : { ok: false, code: 'STORAGE' };
  };
  return {
    read,
    write(args: unknown[]) {
      const result = writes.then(() => save(args));
      writes = result.then(() => {}, () => {});
      return result;
    },
  };
}
