// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';

it.each(['close', 'error', 'revoked'])('桌面任务中止时只给已知的断线添加原因 %s', async mode => {
  const stream = Object.assign(new EventTarget(), { readyState: 1, close() {} });
  let claimed = false;
  const final: unknown[] = [];
  const request = async (path: string, _method?: string, data?: unknown) => {
    if (path === '/v1/internal/claim') {
      if (claimed) return null;
      claimed = true;
      return {
        runId: 'turn', partnerId: 'deepseek', channelId: 'dm', text: 'test',
        requestId: 'desktopTask_' + '1'.repeat(64),
      };
    }
    if (path === '/v1/internal/runs/turn' && (data as {phase: string}).phase !== 'running') final.push(data);
    return {};
  };
  // End the lease before attempting any real tool or model call.
  const lease = new AbortController();
  const close = vi.fn();
  const stop = startDispatch(request, () => stream, '.', {}, 0, () => {
    if (mode === 'revoked') lease.abort();
    else stream.dispatchEvent(new Event(mode));
    return { tools: {}, signal: lease.signal, close };
  });
  try {
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(final).toEqual([{
      phase: 'interrupted',
      steps: ['provider.request', 'provider.interrupted', ...(mode === 'revoked' ? [] : ['interrupted.connection'])],
    }]);
  } finally {
    stop();
  }
});
