/**
 * Cross-file search ("资料库问答"). See design/office-v1.md, section 1.
 * The index runs in the main process; the renderer and the built-in MCP share it.
 */

/** Where inside a file a hit sits. Only the field that fits the file type is set. */
export type KnowledgeLocator = {
  /** PDF page, 1-based. */
  page?: number;
  /** Presentation slide, 1-based. */
  slide?: number;
  /** Workbook sheet name. */
  sheet?: string;
  /** Text or code line, 1-based. */
  line?: number;
};

export type KnowledgeFile = { pe_id: string; relative_path: string; name: string };

export type KnowledgeHit = KnowledgeFile & {
  locator?: KnowledgeLocator;
  /** Plain-text excerpt around the match, already trimmed for display. */
  snippet: string;
  score: number;
};

export type KnowledgeSearchRequest = {
  project_id: string;
  pe_ids?: string[];
  query: string;
  limit?: number;
};

export type KnowledgeSearchResult = {
  hits: KnowledgeHit[];
  skipped?: (KnowledgeFile & {
    reason:
      | 'no-text'
      | 'too-large'
      | 'unreadable'
      | 'pdf-encrypted'
      | 'pdf-corrupt'
      | 'pdf-no-text'
      | 'office-encrypted'
      | 'office-corrupt';
  })[];
  /** Present while the first index of a root is still being built. */
  indexing?: { done: number; total: number };
};

export type KnowledgeChatSearchRequest = {
  project_id: string;
  query: string;
  limit?: number;
};

export type KnowledgeChatHit = {
  conversation_id: string;
  message_id: string;
  /** Unix time in milliseconds. */
  at: number;
  snippet: string;
};

export type KnowledgeChatSearchResult = {
  hits: KnowledgeChatHit[];
};
