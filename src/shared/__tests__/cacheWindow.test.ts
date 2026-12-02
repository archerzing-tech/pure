import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_CACHE_WINDOW_CONFIG,
  emptyCacheWindowState,
  noteCompaction,
  observeRequestUsage,
  planCompaction,
  recordCacheWindowDisclosure,
  takeCacheWindowDisclosure,
  type CacheWindowState,
} from '../cacheWindow';

const CFG = DEFAULT_CACHE_WINDOW_CONFIG;
const MAX = 100_000;

function warmState(reads = 2, sends = 5): CacheWindowState {
  let state = emptyCacheWindowState();
  for (let i = 0; i < reads; i++) {
    state = observeRequestUsage(state, { promptTokens: 1_000, cacheHitTokens: 800, cacheMissTokens: 200 }, i, CFG);
  }
  return { ...state, sendsSinceCompaction: sends };
}

function budget(estimatedTokens: number, toolTokens = 0) {
  return { estimatedTokens, maxTokens: MAX, toolTokens };
}

describe('planCompaction（A-P1 判定顺序）', () => {
  it('未超软线：不压，理由 below-soft', () => {
    const schedule = planCompaction(warmState(), budget(80_000), {}, CFG);
    expect(schedule.action).toBe('none');
    expect(schedule.reason).toBe('below-soft');
    expect(schedule.trigger).toBe(0.85);
    expect(schedule.target).toBe(0.7);
  });

  it('没有命中数据时与今天同行为：85% 即压，理由 cache-cold', () => {
    const cold = { ...emptyCacheWindowState(), sendsSinceCompaction: 5 };
    expect(planCompaction(cold, budget(85_000), {}, CFG).action).toBe('compact-now');
    expect(planCompaction(cold, budget(85_000), {}, CFG).reason).toBe('cache-cold');
    expect(planCompaction(cold, budget(84_000), {}, CFG).action).toBe('none');
  });

  it('连续命中 + 头寸充足：推迟，披露含 deferred', () => {
    const schedule = planCompaction(warmState(2, 5), budget(86_000), {}, CFG);
    expect(schedule.action).toBe('defer');
    expect(schedule.reason).toBe('warm-window');
    expect(schedule.disclosure).toContain('deferred');
    expect(schedule.disclosure).toContain('2-hit streak');
  });

  it('热窗但头寸不足：立刻压，理由 headroom-low', () => {
    // 剩余 4.5%，低于 5% 的门；硬线（96k）还没到。
    const schedule = planCompaction(warmState(3, 5), budget(95_500), {}, CFG);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('headroom-low');
  });

  it('首次 miss 清掉连续命中：回到 cache-cold', () => {
    const afterMiss = observeRequestUsage(warmState(2, 5), { promptTokens: 900, cacheHitTokens: 0, cacheMissTokens: 900 }, 9, CFG);
    expect(afterMiss.warmStreak).toBe(0);
    const schedule = planCompaction({ ...afterMiss, sendsSinceCompaction: 5 }, budget(90_000), {}, CFG);
    expect(schedule.reason).toBe('cache-cold');
    expect(schedule.action).toBe('compact-now');
  });

  it('压缩冷却期内推迟，并把触发线抬到 0.95', () => {
    // 冷却的前提是「刚压过一代」：prefixGen 由 noteCompaction 推进。
    const justCompacted = { ...warmState(2, 1), prefixGen: 1 };
    const schedule = planCompaction(justCompacted, budget(90_000), {}, CFG);
    expect(schedule.action).toBe('defer');
    expect(schedule.reason).toBe('cooldown');
    expect(schedule.trigger).toBe(0.95);
  });

  it('从未压过的会话没有冷却：第一次到软线就压', () => {
    const cold = { ...emptyCacheWindowState(), sendsSinceCompaction: 0 };
    const schedule = planCompaction(cold, budget(90_000), {}, CFG);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');
  });

  it('硬预算越过冷却：立即 aggressive 压缩', () => {
    const schedule = planCompaction({ ...warmState(2, 0), sendsSinceCompaction: 0 }, budget(97_000), {}, CFG);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('hard-budget');
  });

  it('toolTokens 计入同一发的水位', () => {
    const schedule = planCompaction(warmState(2, 5), budget(70_000, 16_000), {}, CFG);
    expect(schedule.reason).toBe('warm-window');
  });

  it('stale-write 永远立即压，不被热窗/冷却吃掉（防回归硬断言）', () => {
    for (const state of [warmState(4, 5), warmState(2, 0), emptyCacheWindowState()]) {
      for (const estimated of [10_000, 90_000, 97_000]) {
        const schedule = planCompaction(state, budget(estimated), { staleWrite: true }, CFG);
        expect(schedule.action).toBe('compact-now');
        // 硬线优先于 stale-write，但两者都是立即压。
        expect(['stale-write', 'hard-budget']).toContain(schedule.reason);
      }
    }
  });

  it('人工 force：即使远未到软线也压，理由 manual', () => {
    const schedule = planCompaction(emptyCacheWindowState(), budget(10_000), { force: true }, CFG);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('manual');
  });
});

describe('observeRequestUsage', () => {
  it('不改入参（纯函数）', () => {
    const state = emptyCacheWindowState();
    const snapshot = JSON.parse(JSON.stringify(state));
    observeRequestUsage(state, { promptTokens: 100, cacheHitTokens: 60 }, 1, CFG);
    expect(state).toEqual(snapshot);
  });

  it('provider 没给 cache 字段：按整段 miss 记，不产生虚假命中', () => {
    const state = observeRequestUsage(emptyCacheWindowState(), { promptTokens: 5_000 }, 1, CFG);
    expect(state.samples[0]).toMatchObject({ hitTokens: 0, missTokens: 5_000 });
    expect(state.warmStreak).toBe(0);
  });

  it('滑窗封顶，只留最近的 maxSamples 条', () => {
    let state = emptyCacheWindowState();
    for (let i = 0; i < CFG.maxSamples + 5; i++) {
      state = observeRequestUsage(state, { promptTokens: 100, cacheHitTokens: 100 }, i, CFG);
    }
    expect(state.samples).toHaveLength(CFG.maxSamples);
    expect(state.samples[state.samples.length - 1].at).toBe(CFG.maxSamples + 4);
  });

  it('发送轮次逐次累加；压缩后清零并换代', () => {
    let state = emptyCacheWindowState();
    state = observeRequestUsage(state, { promptTokens: 10, cacheHitTokens: 10 }, 1, CFG);
    state = observeRequestUsage(state, { promptTokens: 10, cacheHitTokens: 10 }, 2, CFG);
    expect(state.sendsSinceCompaction).toBe(2);
    expect(state.warmStreak).toBe(2);

    const compacted = noteCompaction(state, 3);
    expect(compacted.sendsSinceCompaction).toBe(0);
    expect(compacted.warmStreak).toBe(0);
    expect(compacted.prefixGen).toBe(state.prefixGen + 1);
    expect(compacted.lastCompactionAt).toBe(3);
  });
});

describe('跨回合披露通道（读即清）', () => {
  it('defer 的披露行只递一次，读取后清空', () => {
    recordCacheWindowDisclosure('cache window: 80% hit · 2-hit streak');
    expect(takeCacheWindowDisclosure()).toBe('cache window: 80% hit · 2-hit streak');
    expect(takeCacheWindowDisclosure()).toBeUndefined();
  });

  it('null / 空白清掉上一条——决定压缩后旧命中率作废', () => {
    recordCacheWindowDisclosure('cache window: 80% hit');
    recordCacheWindowDisclosure(null);
    expect(takeCacheWindowDisclosure()).toBeUndefined();
    recordCacheWindowDisclosure('   ');
    expect(takeCacheWindowDisclosure()).toBeUndefined();
  });

  it('按会话键隔离：一个会话的 defer 事实不会被另一个会话取走', () => {
    recordCacheWindowDisclosure('session A fact', 'session-a');
    recordCacheWindowDisclosure('session B fact', 'session-b');
    expect(takeCacheWindowDisclosure('session-a')).toBe('session A fact');
    expect(takeCacheWindowDisclosure('session-a')).toBeUndefined();
    expect(takeCacheWindowDisclosure('session-b')).toBe('session B fact');
    expect(takeCacheWindowDisclosure()).toBeUndefined();
  });
});

describe('源码锁', () => {
  it('排期不回到时间轴：模块里不出现 ttl', () => {
    const src = readFileSync(new URL('../cacheWindow.ts', import.meta.url), 'utf8');
    expect(src).not.toContain('ttl');
  });
});
