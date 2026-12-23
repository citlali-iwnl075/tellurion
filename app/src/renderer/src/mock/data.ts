// Sample data for the batch-1 screens. Replaced by the local service in batch 2.

export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent' | 'ultracode';
export type PartnerStatus = 'idle' | 'working' | 'offline';
/** The four built-in partners' companies, plus the brands of custom API partners (protocol ApiBrand). */
export type Provider = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'builtin' | 'moonshot' | 'dashscope' | 'minimax' | 'zhipu' | 'openrouter' | 'custom';

export interface QuotaWindow {
  /** 'h5' = rolling 5-hour window, 'week' = 7-day window, 'metered' = pay as you go. */
  kind: 'h5' | 'week' | 'metered';
  usedPercent: number | null;
  /** Minutes since the service last saw this number, when that is over 15 (shown greyed). */
  staleMinutes?: number;
  /** When this window resets (ms since epoch), when the service knows it. */
  resetsAt?: number;
}

export interface Partner {
  id: string;
  /** What the user calls this partner (editable in the partner page). */
  nickname: string;
  /** Product name, e.g. "Claude Code". */
  product: string;
  provider: Provider;
  connection: 'cli' | 'api' | 'builtin';
  device: string;
  model: string;
  models: string[];
  effort: Effort;
  efforts: Effort[];
  status: PartnerStatus;
  quota: QuotaWindow;
  color: string;
  initial: string;
}

export const USER = { name: '示例用户', initial: '示' };

export const PARTNERS: Partner[] = [
  {
    id: 'claude',
    nickname: 'Claude',
    product: 'Claude Code',
    provider: 'anthropic',
    connection: 'cli',
    device: '本机',
    model: 'opus',
    // Claude Code aliases for the latest of each family (`claude --help`: 'fable', 'opus', 'sonnet').
    models: ['fable', 'opus', 'sonnet', 'haiku'],
    effort: 'high',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    status: 'working',
    quota: { kind: 'h5', usedPercent: 34 },
    color: 'var(--claude)',
    initial: 'C',
  },
  {
    id: 'codex',
    nickname: 'Codex',
    product: 'Codex CLI',
    provider: 'openai',
    connection: 'cli',
    device: '本机',
    model: 'gpt-6.3-astra',
    models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'],
    effort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    status: 'idle',
    quota: { kind: 'week', usedPercent: 52 },
    color: 'var(--codex)',
    initial: 'X',
  },
  {
    id: 'gemini',
    nickname: 'Gemini',
    product: 'Antigravity CLI',
    provider: 'google',
    connection: 'cli',
    device: '本机',
    model: 'gemini-4-neon',
    models: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-helium'],
    effort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    status: 'idle',
    quota: { kind: 'week', usedPercent: 9 },
    color: 'var(--gemini)',
    initial: 'G',
  },
  {
    id: 'deepseek',
    nickname: 'DeepSeek',
    product: 'DeepSeek',
    provider: 'deepseek',
    connection: 'api',
    device: 'API',
    model: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    effort: 'max',
    efforts: ['none', 'low', 'high', 'max'],
    status: 'idle',
    quota: { kind: 'metered', usedPercent: null },
    color: 'var(--deepseek)',
    initial: 'D',
  },
];

export interface Project {
  id: string;
  title: string;
  status: 'questions' | 'summarized' | 'idle';
  questions?: number;
  meta: string;
  members: string[];
  badge: string;
}

export const PROJECTS: Project[] = [
  {
    id: 'tellurion',
    title: '官网改版',
    status: 'questions',
    questions: 2,
    meta: '刚刚 · Codex 提交了架构方案',
    members: ['claude', 'codex', 'gemini', 'deepseek'],
    badge: '3 份提交',
  },
  {
    id: 'physics',
    title: '旅行计划',
    status: 'summarized',
    meta: '2 小时前 · 会议纪要.docx',
    members: ['gemini', 'claude'],
    badge: '2 份文档',
  },
  {
    id: 'budget',
    title: '月度预算',
    status: 'idle',
    meta: '昨天 · 预算表.xlsx 导出 2 张图',
    members: ['codex'],
    badge: 'charts/',
  },
];

export interface PendingDecision {
  id: string;
  from: string;
  project: string;
  text: string;
  command?: string;
}

export const PENDING: PendingDecision[] = [
  { id: 'p1', from: 'codex', project: '官网改版', text: '请求在「官网改版」运行', command: 'cargo test' },
  { id: 'p2', from: 'claude', project: '官网改版', text: 'Token 战绩页要不要放首页卡片？' },
];

// --- Devices & remote control (Devices screen) ---

export interface HostMachine {
  name: string;
  os: string;
  gpu: string;
  /** Display index shown in the remote canvas bar. */
  display: number;
  resolution: string;
  latencyMs: number;
  fps: number;
}

export const HOST_MACHINE: HostMachine = {
  name: 'DEMO-PC',
  os: 'Windows',
  gpu: 'RTX 4070',
  display: 1,
  resolution: '1920×1080',
  latencyMs: 11,
  fps: 30,
};

export interface PairedDevice {
  id: string;
  kind: 'phone' | 'tablet';
  status: 'online' | 'standby';
  /** Hours since it last connected (standby devices only). */
  lastSeenHours: number | null;
}

export const PAIRED_DEVICES: PairedDevice[] = [
  { id: 'phone', kind: 'phone', status: 'online', lastSeenHours: null },
  { id: 'tablet', kind: 'tablet', status: 'standby', lastSeenHours: 2 },
];

/** Mock: how many skills are installed (Settings → 能力与工具). */
export const SKILL_COUNT = 14;

