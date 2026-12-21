import { describe, expect, it } from 'bun:test';
import { createAgentActivityPersister } from '../agentActivityPersistence';
import { MAX_ACTIVITY_ENTRIES, pruneAgentActivities } from '../agentActivityPanel';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createAgentActivityPersister', () => {
  it('coalesces a burst into one write', async () => {
    const writes: number[] = [];
    let value = 0;
    let scheduled: (() => void) | null = null;
    const persister = createAgentActivityPersister({
      intervalMs: 30,
      getValue: () => value,
      write: async (v) => { writes.push(v); },
      // 定时器由测试手动触发：真机 setTimeout 在负载下会晚到，拍点可能落进
      // burst 中途，CI 上曾稳定写出 [4, 9]（2026-12-21 判例）。这里只锁
      // 「一拍内多次 touch 合并为一次写入」的语义，节流节奏由下一条用例覆盖。
      setTimer: (fn) => { scheduled = fn; return 1; },
      clearTimer: () => { scheduled = null; },
    });
    for (let i = 0; i < 10; i++) {
      value = i;
      persister.touch();
    }
    expect(scheduled).not.toBeNull();
    scheduled!();
    await persister.flush();
    expect(writes).toEqual([9]);
  });

  it('throttles instead of debouncing: continuous events still land every interval', async () => {
    // 反证：纯尾沿 debounce 在 5–20Hz 事件下会一直重置，整段只写最后一次。
    const writes: number[] = [];
    let value = 0;
    const persister = createAgentActivityPersister({
      intervalMs: 30,
      getValue: () => value,
      write: async (v) => { writes.push(v); },
    });
    const start = Date.now();
    while (Date.now() - start < 140) {
      value += 1;
      persister.touch();
      await sleep(8);
    }
    await sleep(60);
    expect(writes.length).toBeGreaterThanOrEqual(3);
    expect(writes.at(-1)).toBe(value);
  });

  it('flush writes the current value immediately', async () => {
    const writes: number[] = [];
    let value = 1;
    const persister = createAgentActivityPersister({
      intervalMs: 10_000,
      getValue: () => value,
      write: async (v) => { writes.push(v); },
    });
    persister.touch();
    value = 2;
    await persister.flush();
    expect(writes).toEqual([2]);
  });

  it('skips unchanged state (dirty check) and rewrites after a change', async () => {
    const writes: number[] = [];
    const value = { activities: [] as string[] };
    const persister = createAgentActivityPersister({
      intervalMs: 20,
      getValue: () => value,
      write: async (v) => { writes.push(v.activities.length); },
    });
    persister.touch();
    await sleep(40);
    persister.touch();
    await sleep(40);
    expect(writes).toEqual([0]);

    value.activities.push('a');
    persister.touch();
    await sleep(40);
    expect(writes).toEqual([0, 1]);
  });

  it('reset drops the dirty baseline so a new session writes its own empty state', async () => {
    const writes: string[] = [];
    let value: string[] = ['old'];
    const persister = createAgentActivityPersister({
      intervalMs: 20,
      getValue: () => value,
      write: async (v) => { writes.push(v.join(',')); },
    });
    persister.touch();
    await sleep(40);
    expect(writes).toEqual(['old']);

    persister.reset();
    value = [];
    persister.touch();
    await sleep(40);
    expect(writes).toEqual(['old', '']);
  });

  it('caps the persisted roster without dropping a running branch', () => {
    const list: Array<{ callId: string; agentName: string; lifecycle: 'done' | 'tool_running' }> = Array.from(
      { length: MAX_ACTIVITY_ENTRIES + 5 },
      (_, i) => ({ callId: `c${i}`, agentName: 'code_editor', lifecycle: 'done' as const }),
    );
    list.unshift({ callId: 'active', agentName: 'researcher', lifecycle: 'tool_running' });
    pruneAgentActivities(list);
    expect(list.length).toBe(MAX_ACTIVITY_ENTRIES);
    expect(list.some((item) => item.callId === 'active')).toBe(true);
    expect(list.some((item) => item.callId === 'c0')).toBe(false);
  });

  it('retries a failed write on the next beat without losing the dirty flag', async () => {
    let attempts = 0;
    const persister = createAgentActivityPersister({
      intervalMs: 10,
      getValue: () => 'v',
      write: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('disk busy');
      },
    });
    persister.touch();
    await sleep(60);
    expect(attempts).toBe(2);
  });
});
