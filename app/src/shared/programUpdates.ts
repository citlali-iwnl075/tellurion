export const programs = ['claude', 'codex', 'gemini'] as const;
/** One of `programs`, or the id of an ACP agent the user added (protocol/acpAgents.mjs). */
export type Program = string;
export const phases = ['idle','missing','manual','checking','deferred','current','updating','updated','failed','paused','restored','self'] as const;
export type ProgramRow = {
  phase: typeof phases[number];
  version?: string;
  previous?: string;
  checked?: number;
  paused?: boolean;
  /** ACP agents only: display name and the maker's install page. */
  name?: string;
  url?: string;
};
export type ProgramState = { automatic: boolean; rows: Record<Program, ProgramRow> };
export interface ProgramBridge {
  state(): Promise<ProgramState | null>;
  check(id: Program): Promise<ProgramState | null>;
  setAutomatic(on: boolean): Promise<ProgramState | null>;
  onChange(cb: (s: ProgramState) => void): () => void;
  onCatalog(cb: () => void): () => void;
}
