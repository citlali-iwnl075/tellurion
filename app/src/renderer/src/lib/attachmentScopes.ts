// S96: 每个输入框（scope）一份共用的附件清单，键跟文字草稿同一套。
// 切画面、切视图、切团队再回来，清单（和 token）都还在；不同频道的 scope 不同，附件不会串。
// 这里的 controller 是模块层级的：画面元件卸载重挂也还在，只有重开 App 才会清空
//（重开后由 localStorage 的 { name, ext, size, kind } 记录提示「上次有 N 个附件没送出」）。

import { createAttachmentDraftController, type AttachmentDraftController, type AttachmentDraftOptions } from './attachments';

/** 首页输入框：与 useDraft('home') 同一套键。 */
export const HOME_ATTACHMENT_SCOPE = 'home';

/** 频道（团队／私聊）输入框：与文字草稿镜像键 `ch-<channelId>` 同一套。 */
export function channelAttachmentScope(channelId: string): string {
  return `ch-${channelId}`;
}

/** 并排视图「示例」栏（没有频道）用的键：与 useDraft 的 `team-<teamId>-<partnerId>` 同一套。 */
export function sampleAttachmentScope(teamId: string, partnerId: string): string {
  return `team-${teamId}-${partnerId}`;
}

const drafts = new Map<string, AttachmentDraftController>();

/** The shared attachment list for one composer scope (created on first use). */
export function attachmentDraftFor(scope: string, options?: Omit<AttachmentDraftOptions, 'scope'>): AttachmentDraftController {
  let draft = drafts.get(scope);
  if (!draft) {
    draft = createAttachmentDraftController({ ...options, scope });
    drafts.set(scope, draft);
  }
  return draft;
}

/** Test helper: forget every shared draft (localStorage records are left alone, like an app restart). */
export function resetAttachmentDrafts(): void {
  for (const draft of drafts.values()) draft.dispose();
  drafts.clear();
}
