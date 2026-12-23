// Import the old Housemates team history into the local service (protocol: /v1/imports/housemates).
// Flow: pick the .db → dry run shows what would come over → import → poll progress every 300 ms.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ImportMemberPolicy, ImportProgress, ImportSelection, ImportTeam } from '../../../../../protocol/index';
import { serviceBridge } from '@/lib/service';

export const POLL_MS = 300;
export const MAX_SELECTED_TEAMS = 4096;

export type ImportStep =
  | { step: 'idle' }
  | { step: 'picked'; name: string }
  | { step: 'previewing'; name: string; progress: ImportProgress | null }
  | { step: 'previewed'; name: string; teams: ImportTeam[]; previewId: string; selected: Set<string>; memberPolicy: ImportMemberPolicy }
  | { step: 'importing'; name: string; progress: ImportProgress | null }
  | { step: 'done'; teams: ImportTeam[] }
  | { step: 'failed'; name: string | null; error: string; during: 'pick' | 'preview' | 'import' };

// Receipts from older releases only report the newly inserted messages.
export function hasImportChanges(team: ImportTeam): boolean {
  return team.delta?.changed ?? (team.added > 0);
}

export function totals(teams: ImportTeam[]) {
  return teams.reduce(
    (t, x) => ({
      teams: t.teams + 1,
      changed: t.changed + (hasImportChanges(x) ? 1 : 0),
      messages: t.messages + x.messages,
      added: t.added + x.added,
      phone: t.phone + x.phoneSends,
      tasks: t.tasks + x.tasks,
      cards: t.cards + x.cards,
    }),
    { teams: 0, changed: 0, messages: 0, added: 0, phone: 0, tasks: 0, cards: 0 },
  );
}

export function useHousematesImport() {
  const bridge = serviceBridge();
  const available = Boolean(bridge?.importPick && bridge.importStart && bridge.importProgress);
  const [state, setState] = useState<ImportStep>({ step: 'idle' });
  const source = useRef<{ token: string; name: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const busy = useRef(false);
  const lastSelection = useRef<Set<string> | null>(null);
  const pick = useCallback(async () => {
    if (!bridge?.importPick || busy.current) return;
    busy.current = true;
    try {
      const res = await bridge.importPick();
      if (!alive.current) return;
      if (!res.ok) {
        if (res.code !== 'CANCELLED') setState({ step: 'failed', name: null, error: res.code, during: 'pick' });
        return;
      }
      source.current = res.data;
      lastSelection.current = null;
      setState({ step: 'picked', name: res.data.name });
    } catch {
      if (alive.current) setState({ step: 'failed', name: null, error: 'OFFLINE', during: 'pick' });
    } finally {
      busy.current = false;
    }
  }, [bridge]);

  // On retry re-preview the same source. Only keep previously selected teams that still have changes.
  const run = useCallback(
    async (selection?: ImportSelection) => {
      const src = source.current;
      if (busy.current || !bridge?.importStart || !bridge.importProgress || !src) return;
      busy.current = true;
      if (selection) lastSelection.current = new Set(selection.teamIds);
      const preview = !selection;
      const during = preview ? 'preview' : 'import';
      const pending = (progress: ImportProgress | null) =>
        setState({ step: preview ? 'previewing' : 'importing', name: src.name, progress });
      pending(null);
      try {
        const requestId = crypto.randomUUID();
        let res = await bridge.importStart(src.token, requestId, preview, selection);
        while (res.ok && res.data.state === 'running') {
          if (!alive.current) return;
          pending(res.data);
          await new Promise(r => setTimeout(r, POLL_MS));
          if (!alive.current) return;
          res = await bridge.importProgress(requestId);
        }
        if (!alive.current) return;
        if (!res.ok) return setState({ step: 'failed', name: src.name, error: res.code, during });
        const { state, teams, error } = res.data;
        if (state !== 'done' || res.data.requestId !== requestId || res.data.preview !== preview) {
          return setState({ step: 'failed', name: src.name, error: error ?? 'ERROR', during });
        }
        if (!preview) return setState({ step: 'done', teams });
        const previous = lastSelection.current;
        const selected = new Set(teams.filter(t => hasImportChanges(t) && (!previous || previous.has(t.teamId))).map(t => t.teamId));
        setState({ step: 'previewed', name: src.name, teams, selected, previewId: requestId, memberPolicy: 'manual' });
      } catch {
        if (alive.current) setState({ step: 'failed', name: src.name, error: 'OFFLINE', during });
      } finally {
        busy.current = false;
      }
    },
    [bridge],
  );

  function select(checked: boolean, teamId?: string) {
    setState(current => {
      if (current.step !== 'previewed') return current;
      const selected = new Set(current.selected);
      for (const team of current.teams) {
        if (!hasImportChanges(team) || (teamId !== undefined && teamId !== team.teamId)) continue;
        if (checked) selected.add(team.teamId);
        else selected.delete(team.teamId);
      }
      // Never apply a previous opt-in to a different group of teams.
      return { ...current, selected, memberPolicy: 'manual' };
    });
  }

  function setMemberPolicy(memberPolicy: ImportMemberPolicy) {
    setState(current => current.step === 'previewed' ? { ...current, memberPolicy } : current);
  }

  function start() {
    if (state.step !== 'previewed' || !state.selected.size || state.selected.size > MAX_SELECTED_TEAMS) return;
    const teamIds = state.teams.filter(t => state.selected.has(t.teamId)).map(t => t.teamId);
    return run({ previewId: state.previewId, teamIds, memberPolicy: state.memberPolicy });
  }

  const reset = useCallback(() => {
    source.current = null;
    setState({ step: 'idle' });
  }, []);

  return { available, state, pick, preview: () => run(), start, select, setMemberPolicy, reset };
}
