export const TEAM_RULES: string;

// S323「关于我」：使用者的自我介绍围栏（空白 / 摘要 run 回 ''）。
export const ABOUT_USER_FENCE_OPEN: string;
export const ABOUT_USER_FENCE_CLOSE: string;
export const ABOUT_USER_GUIDE: string;
export function sanitizeAboutUserText(text: unknown): string;
export function aboutUserFor(job: unknown): string;

export function promptAdditionsFor(job: unknown): string;
export const PEER_DISPATCH_RULES: string;
export function peerDispatchRulesFor(job: unknown): string;
