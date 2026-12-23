/**
 * Minimal file-reference type used by the ported office type definitions
 * (revisions, transcribe). Only the shape of the reference is needed here.
 */
export type ChatFileRef =
  | { kind: 'project'; pe_id: string; relative_path: string }
  | { kind: 'upload'; path: string }
  | { kind: 'local'; path: string };
