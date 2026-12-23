// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createRevisionQueue } from '../../src/main/revisions/queue';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('createRevisionQueue', () => {
  it('runs tasks for the same key one after another in submission order', async () => {
    const queue = createRevisionQueue();
    const events: string[] = [];
    const results = [
      queue.run('file', async () => {
        events.push('a:start');
        await sleep(15);
        events.push('a:end');
        return 'A';
      }),
      queue.run('file', async () => {
        events.push('b:start');
        events.push('b:end');
        return 'B';
      }),
      queue.run('file', async () => {
        events.push('c:start');
        events.push('c:end');
        return 'C';
      }),
    ];
    expect(queue.size()).toBe(1);
    await expect(Promise.all(results)).resolves.toEqual(['A', 'B', 'C']);
    expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
    await sleep(0);
    expect(queue.size()).toBe(0);
  });

  it('lets the next task run after a previous task failed, and passes the error through', async () => {
    const queue = createRevisionQueue();
    const boom = new Error('boom');
    const events: string[] = [];
    const failing = queue.run('file', async () => {
      events.push('first');
      await sleep(5);
      throw boom;
    });
    const next = queue.run('file', async () => {
      events.push('second');
      return 'ok';
    });
    await expect(failing).rejects.toBe(boom);
    await expect(next).resolves.toBe('ok');
    expect(events).toEqual(['first', 'second']);
    await sleep(0);
    expect(queue.size()).toBe(0);
  });

  it('also survives a task that throws synchronously', async () => {
    const queue = createRevisionQueue();
    const failing = queue.run('file', () => {
      throw new Error('sync boom');
    });
    const next = queue.run('file', async () => 'after');
    await expect(failing).rejects.toThrow('sync boom');
    await expect(next).resolves.toBe('after');
    await sleep(0);
    expect(queue.size()).toBe(0);
  });

  it('runs tasks for different keys concurrently', async () => {
    const queue = createRevisionQueue();
    let releaseA!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const order: string[] = [];
    const a = queue.run('a', async () => {
      order.push('a:start');
      await gate;
      order.push('a:end');
      return 'A';
    });
    const b = queue.run('b', async () => {
      order.push('b:start');
      order.push('b:end');
      return 'B';
    });
    // B finishes while A is still blocked: different keys do not wait for each other.
    await expect(b).resolves.toBe('B');
    expect(order).toEqual(['a:start', 'b:start', 'b:end']);
    await sleep(5);
    expect(queue.size()).toBe(1);
    releaseA();
    await expect(a).resolves.toBe('A');
    expect(order).toEqual(['a:start', 'b:start', 'b:end', 'a:end']);
    await sleep(0);
    expect(queue.size()).toBe(0);
  });

  it('cleans up settled keys without dropping a newer tail for the same key', async () => {
    const queue = createRevisionQueue();
    const first = queue.run('file', async () => {
      await sleep(5);
      return 1;
    });
    const second = queue.run('file', async () => {
      await sleep(5);
      return 2;
    });
    await first;
    await sleep(5); // first tail settled, second still in flight
    expect(queue.size()).toBe(1);
    // A task submitted while the second one runs must still queue behind it.
    const third = queue.run('file', async () => {
      await sleep(5);
      return 3;
    });
    await expect(Promise.all([second, third])).resolves.toEqual([2, 3]);
    await sleep(0);
    expect(queue.size()).toBe(0);
  });

  it('returns to an empty queue after many keys settle', async () => {
    const queue = createRevisionQueue();
    const jobs = Array.from({ length: 50 }, (_, i) =>
      queue.run(`key-${i % 7}`, async () => {
        await sleep(i % 3);
        return i;
      })
    );
    await expect(Promise.all(jobs)).resolves.toHaveLength(50);
    await sleep(0);
    expect(queue.size()).toBe(0);
  });
});
