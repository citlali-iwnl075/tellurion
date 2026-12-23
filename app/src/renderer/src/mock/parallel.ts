// Sample work streams for the team's parallel view (one column per partner).
// Batch 3 replaces this with each partner's own conversation inside the team.

export type StreamItem =
  | { kind: 'user'; id: string; text: string; time: string }
  | { kind: 'reply'; id: string; text: string; time: string }
  | { kind: 'thinking'; id: string; seconds: number }
  | { kind: 'steps'; id: string; steps: string[] };

export interface PartnerStream {
  partnerId: string;
  items: StreamItem[];
  /** Messages waiting behind the current one. */
  queued: number;
  busySince?: string;
}

export const SAMPLE_STREAMS: PartnerStream[] = [
  {
    partnerId: 'claude',
    queued: 1,
    busySince: '01:12',
    items: [
      { kind: 'user', id: 'c1', text: '把 Token 战绩页做出来，四个分页都要有。', time: '00:58' },
      { kind: 'thinking', id: 'c2', seconds: 12 },
      { kind: 'steps', id: 'c3', steps: ['读取设计稿', '写用量统计模块', '跑单元测试'] },
      { kind: 'reply', id: 'c4', text: '总览、日历、项目、明细都做好了，回本倍率按合计等值 ÷ 合计实付计算。', time: '01:04' },
      { kind: 'thinking', id: 'c5', seconds: 5 },
      { kind: 'steps', id: 'c6', steps: ['打包前端', '截图检查'] },
    ],
  },
  {
    partnerId: 'codex',
    queued: 0,
    items: [
      { kind: 'user', id: 'x1', text: '帮忙只读检查桌宠的 IPC。', time: '01:08' },
      { kind: 'steps', id: 'x2', steps: ['读取桌宠主进程程序代码', '读取窗口桥接程序代码', '模拟窗口跑边界值'] },
      { kind: 'reply', id: 'x3', text: '检查完了：其他窗口的请求会被拦，尺寸限制有效。建议关闭改成隐藏，展开时整块留在屏幕内。', time: '01:16' },
    ],
  },
  {
    partnerId: 'gemini',
    queued: 0,
    items: [{ kind: 'reply', id: 'g1', text: '最后整合完我再截图验收，现在先待命。', time: '00:52' }],
  },
  {
    partnerId: 'deepseek',
    queued: 3,
    busySince: '00:50',
    items: [
      { kind: 'user', id: 'd1', text: '只读查 Housemates 资料库，旧团队讯息还在不在。', time: '00:50' },
      { kind: 'thinking', id: 'd2', seconds: 3 },
      { kind: 'steps', id: 'd3', steps: ['复制资料库到暂存', '列出资料表', '统计每个团队的讯息数'] },
    ],
  },
];
