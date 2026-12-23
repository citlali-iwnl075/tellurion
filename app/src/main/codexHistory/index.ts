/**
 * S415: Codex 会话续接（主进程侧）。
 *
 * 设置存储（按伙伴存 mode）、映射存储（<userData>/codex-history/threads.json，按账号分）、
 * 标题命名、每次 run 的计划构建。protocol 层（codexWorkspace.mjs / providers.mjs）照计划
 * 新建/续接 Codex 会话；service.ts 把 context（账号、团队名/伙伴显示名、任务名）接上。
 */
export {
  CODEX_HISTORY_DIR_NAME,
  CODEX_HISTORY_MODES,
  CODEX_HISTORY_SETTINGS_FILE,
  CODEX_HISTORY_THREADS_FILE,
  codexHistoryFs,
  createCodexHistorySettingsStore,
  isCodexHistoryMode,
  isCodexHistoryPartnerId,
  type CodexHistoryFs,
  type CodexHistoryMode,
  type CodexHistorySettingsStore,
  type CreateCodexHistorySettingsOptions,
} from './settings';
export {
  createCodexHistoryThreadsStore,
  codexThreadKey,
  validCodexHistoryRecord,
  type CodexHistoryReadResult,
  type CodexHistoryRecord,
  type CodexHistoryThreadsStore,
  type CreateCodexHistoryThreadsOptions,
} from './threads';
export {
  CODEX_HISTORY_NAME_MAX,
  CODEX_HISTORY_NAME_SEPARATOR,
  codexHistoryName,
  sanitizeCodexHistoryName,
  type CodexHistoryNameInput,
} from './naming';
export {
  createCodexHistoryContext,
  type CodexHistoryContextDeps,
} from './context';
export {
  createCodexHistoryService,
  type CodexHistoryContext,
  type CodexHistoryContextResult,
  type CodexHistoryJobLike,
  type CodexHistoryPlan,
  type CodexHistoryService,
  type CodexHistoryServiceOptions,
} from './plan';
