// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { setLocalSource } from '../src/main/localModels/answer';
import { answerProgress, answerSummary, resetResponderState } from '../src/main/responder';

afterEach(() => { setLocalSource(() => undefined); resetResponderState(); });
function setup() {
  const engine = { chat: vi.fn(async () => '本机回答') };
  setLocalSource(() => engine);
  return {
    engine,
    input: {
      channelId: 'demo', responder: 'auto' as const, question: '进度如何？', prompt: '写摘要',
      activities: [{ partnerId: 'p', phase: 'running' as const, queued: 0, busySince: Date.now(), steps: ['provider.request'] }],
      views: [{ id: 'deepseek', kind: 'api' as const, path: null, hasKey: true, billing: 'api' as const }],
      call: vi.fn(async () => '原有服务'),
    },
  };
}
it('prefers a ready local engine for auto progress, summaries and briefs without a paid request', async () => {
  const { input,engine } = setup();
  expect(await answerProgress(input)).toEqual({ model: 'local', text: '本机回答' });
  expect(await answerSummary(input)).toEqual({ provider: 'local', text: '本机回答' });
  expect(await answerSummary({...input,brief:{custom:true}})).toEqual({ provider:'local', text:'本机回答' });
  expect(engine.chat).toHaveBeenCalledTimes(3);
  expect(input.call).not.toHaveBeenCalled();
});
it('off and manual selections are unchanged',async()=>{
  const {input,engine}=setup();
  expect((await answerSummary({...input,responder:'off'})).text).toBe('');
  expect((await answerSummary({...input,responder:'deepseek'})).provider).toBe('deepseek');
  expect(engine.chat).not.toHaveBeenCalled();
});
it('auto still falls back when the local engine is unavailable',async()=>{
  const {input,engine}=setup();
  engine.chat.mockRejectedValueOnce(Error('closed'));
  expect((await answerSummary(input)).provider).toBe('deepseek');
  setLocalSource(()=>undefined);
  expect((await answerProgress(input))?.model).toBe('deepseek');
});

it.each(['Cloud 做到哪了？', 'Club 做到哪了？', 'cloud storage 的迁移进度怎么样？', 'Google Cloud 的备份进度如何？'])(
  'gives only the local progress assistant the roster without replacing the question: %s', async question => {
    const { input, engine } = setup();
    const names = { claude: '小克', codex: '龙娘' };
    const activities = ['claude', 'codex'].map(partnerId => ({ ...input.activities[0], partnerId }));
    await answerProgress({ ...input, question, names, activities });
    const [system, user] = (engine.chat.mock.calls[0] as unknown as [{ content: string }[]])[0];
    expect(system.content).toContain('歧义时只问');
    expect(system.content).toContain('cloud storage');
    expect(user.content).toContain(JSON.stringify(Object.entries(names)));
    expect(user.content).toContain(question);
    const steps = user.content.split('正在工作：')[1];
    expect(steps).toContain('小克');
    expect(steps.includes('龙娘')).toBe(!question.includes('做到哪'));
    expect(input.call).not.toHaveBeenCalled();
  });

it.each(['Cloud 做到哪了？', 'Cloud 的进度怎么样？', '那位伙伴在干嘛？', 'Cloud 和 Claude 谁还在工作？'])(
  'asks without making any provider call for an ambiguous subject: %s', async question => {
    const { input, engine } = setup();
    const result = await answerProgress({ ...input, question, names: { claude: '小克', cloud: 'Cloud' } });
    expect(result?.text).toContain('？');
    expect(engine.chat).not.toHaveBeenCalled();
    expect(input.call).not.toHaveBeenCalled();
  });
