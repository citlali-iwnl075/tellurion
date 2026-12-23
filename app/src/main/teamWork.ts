import type { DirectActivity } from '../../../protocol/index';
import type { WorkUpdate } from '../../../protocol/providers.mjs';
import type { TeamActivity, WorkNote } from '../shared/teamWork';

// Commands can contain credentials anywhere. Only show recognized executable / operation names.
function commandLabel(raw: string): string {
  const [, name, verb] = raw.trim().match(/^(?:[^\s"'<>|;&]*[\\/])?(cargo|git|npm|pnpm|yarn|bun|deno|node|python3?|pytest|rg|tsc|vitest|pwsh|powershell|go|dotnet|make|cmake|mvn|gradle|rustfmt|rustc)(?:\.(?:cmd|exe))?(?=\s|$)(?:\s+(run\s+(?:build|test|lint|check)|test|check|build|run|lint|format|install|init|diff|status|log|show|add|commit|fetch|pull|push|clippy|fmt)(?=\s|$))?/i) ?? [];
  return name ? [name, verb?.replace(/\s+/g, ' ')].filter(Boolean).join(' ') : '';
}

function fileLabel(raw: string): string {
  const name = raw.split(/[\\/]/).pop() ?? '';
  if (!name || /[\p{C}]|(?:^\.|secret|credential|\.env|token|password|id_rsa|\.pem$|\.key$)/iu.test(name)) return '';
  return [...name].slice(0, 88).join('');
}

/** One small in-memory tail per live run. Never attach it to the database, phone, pet or notification. */
export function createTeamWork() {
  const runs = new Map<string, { channelId: string; partnerId: string; notes: (WorkNote & { key: string })[] }>();
  function update({ runId, channelId, partnerId, event }: WorkUpdate) {
    const bound = runs.get(runId);
    if (bound && (bound.channelId !== channelId || bound.partnerId !== partnerId)) return;
    if (event.type === 'close') { runs.delete(runId); return; }
    const notes = bound?.notes ?? [];
    if (event.type === 'end') {
      const note = notes.find(n => n.key === event.key && !n.ended);
      if (note) note.ended = Date.now();
      return;
    }
    if (notes.some(n => n.key === event.key && !n.ended)) return;
    const label = event.type === 'command' ? commandLabel(event.value) : event.type === 'file' ? fileLabel(event.value) : '';
    notes.push({ type: event.type, label, key: event.key, at: Date.now() });
    if (notes.length > 16) notes.shift();
    runs.set(runId, { channelId, partnerId, notes });
  }
  function attach(a: DirectActivity): TeamActivity {
    const run = a.phase === 'running' && a.runId ? runs.get(a.runId) : null;
    if (!run || run.channelId !== a.channelId || run.partnerId !== a.partnerId) return a;
    return { ...a, work: run.notes.map(({ key: _, ...note }) => note) };
  }
  return { update, attach, clear: () => runs.clear() };
}
