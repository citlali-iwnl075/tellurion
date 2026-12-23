export const programs = ['claude', 'codex', 'gemini'] as const;
export type Program = typeof programs[number];
export const phases = ['idle','missing','manual','checking','deferred','current','updating','updated','failed','paused','restored'] as const;
export type ProgramRow = {
  phase: typeof phases[number];
  version?: string;
  previous?: string;
  checked?: number;
  paused?: boolean;
};
export type ProgramState = { automatic: boolean; rows: Record<Program, ProgramRow> };
export interface ProgramBridge {
  state(): Promise<ProgramState | null>;
  check(id: Program): Promise<ProgramState | null>;
  setAutomatic(on: boolean): Promise<ProgramState | null>;
  onChange(cb: (s: ProgramState) => void): () => void;
  onCatalog(cb: () => void): () => void;
}
