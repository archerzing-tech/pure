import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_CACHE_WINDOW_CONFIG,
  cacheWindowDeferEnabled,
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
  // 暖窗形状：每一发的 prompt 都在长，cache read 也跟着前移——这正是「新长
  // 出来的正文进了缓存」的形状。第一发是孤证（没有可核对的上一发），不算暖。
  let prompt = 1_000;
  let hit = 800;
  state = observeRequestUsage(state, { promptTokens: prompt, cacheHitTokens: hit, cacheMissTokens: 200 }, 0, CFG);
  for (let i = 0; i < reads; i++) {
    prompt += 200;
    hit += 200;
    state = observeRequestUsage(state, { promptTokens: prompt, cacheHitTokens: hit, cacheMissTokens: 200 }, i + 1, CFG);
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

  it('大窗口 + 0% 命中过了冷缓存绝对水位：未到 85% 也压一次，目标线随绝对触发同源', () => {
    let state = emptyCacheWindowState();
    state = observeRequestUsage(state, { promptTokens: 110_000, cacheHitTokens: 0, cacheMissTokens: 110_000 }, 0, CFG);
    const big = { estimatedTokens: 110_000, maxTokens: 300_000, toolTokens: 0 };
    const schedule = planCompaction(state, big, {}, CFG);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');
    expect(schedule.triggerTokens).toBe(CFG.coldFloorTokens);
    // 300k 窗口的 0.7*max = 210k 高于触发线 100k，会让执行器原地不驱逐；
    // 绝对触发必须配绝对目标（100k * 0.7 = 70k）。
    expect(schedule.targetTokens).toBe(Math.round(CFG.coldFloorTokens * schedule.target));
    expect(schedule.targetTokens).toBeLessThan(schedule.triggerTokens);
    // 有缓存命中（热窗）不因绝对水位打断缓存。
    expect(planCompaction(warmState(2, 5), big, {}, CFG).action).toBe('none');
    // 水位可关。
    expect(planCompaction(state, big, {}, { ...CFG, coldFloorTokens: 0 }).action).toBe('none');
  });

  it('冷缓存绝对水位只认当前代次 provider 真报过的低命中样本', () => {
    const big = { estimatedTokens: 110_000, maxTokens: 300_000, toolTokens: 0 };
    // provider 不报 cache 字段：不能把「无数据」当成 0% 命中。
    const unreported = observeRequestUsage(emptyCacheWindowState(), { promptTokens: 110_000 }, 0, CFG);
    expect(unreported.samples[0]!.cacheReported).toBe(false);
    expect(planCompaction(unreported, big, {}, CFG).action).toBe('none');

    const lowHit = observeRequestUsage(emptyCacheWindowState(), { promptTokens: 110_000, cacheHitTokens: 0, cacheMissTokens: 110_000 }, 0, CFG);
    // 压缩换代后旧代次样本不再代表当前前缀。
    expect(planCompaction({ ...lowHit, prefixGen: lowHit.prefixGen + 1 }, big, {}, CFG).action).toBe('none');
  });

  it('冷缓存绝对水位只认低命中率（<10%）：只命中固定 system 前缀触发，正文命中不触发', () => {
    const big = { estimatedTokens: 110_000, maxTokens: 300_000, toolTokens: 0 };
    // 只命中固定 system 段（5%）：正文没进缓存，绝对水位仍压。
    const sysOnly = observeRequestUsage(
      emptyCacheWindowState(),
      { promptTokens: 100_000, cacheHitTokens: 5_000, cacheMissTokens: 95_000 },
      0,
      CFG,
    );
    const cold = planCompaction(sysOnly, big, {}, CFG);
    expect(cold.action).toBe('compact-now');
    expect(cold.reason).toBe('cache-cold');
    // 命中率 20%：正文确实进了缓存，不让绝对水位打断缓存。
    const warmEnough = observeRequestUsage(
      emptyCacheWindowState(),
      { promptTokens: 100_000, cacheHitTokens: 20_000, cacheMissTokens: 80_000 },
      0,
      CFG,
    );
    expect(planCompaction(warmEnough, big, {}, CFG).action).toBe('none');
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

  it('压过但缓存仍冷（warmStreak===0）：冷却期不推迟，85% 立即压', () => {
    const coldAfterCompaction = { ...emptyCacheWindowState(), prefixGen: 1, sendsSinceCompaction: 1 };
    const schedule = planCompaction(coldAfterCompaction, budget(90_000), {}, CFG);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');
    expect(schedule.trigger).toBe(0.85);
  });

  it('provider 不报 cache 字段：披露 no hit data，不写 0% hit', () => {
    const state = observeRequestUsage(emptyCacheWindowState(), { promptTokens: 5_000 }, 1, CFG);
    const schedule = planCompaction(state, budget(90_000), {}, CFG);
    expect(schedule.disclosure).toContain('no hit data');
    expect(schedule.disclosure).not.toContain('0% hit');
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

  it('硬线作为绝对水位一并交出：不是 85% 折算', () => {
    const hard = planCompaction(emptyCacheWindowState(), budget(96_500), {}, CFG);
    expect(hard.reason).toBe('hard-budget');
    expect(hard.triggerTokens).toBe(MAX - CFG.hardMarginTokens);
    expect(hard.targetTokens).toBe(Math.round(0.7 * MAX));
  });

  it('toolTokens 计入同一发的水位', () => {
    const schedule = planCompaction(warmState(2, 5), budget(70_000, 16_000), {}, CFG);
    expect(schedule.reason).toBe('warm-window');
  });

  it('defer 关闭后热窗按 85% 立即压：硬线 / stale-write / 未到软线不受影响', () => {
    const state = warmState(2, 5);
    const off = planCompaction(state, budget(86_000), { allowDefer: false }, CFG);
    expect(off.action).toBe('compact-now');
    expect(off.reason).toBe('defer-disabled');
    // 同一状态下的硬线与未到软线照旧。
    expect(planCompaction(state, budget(97_000), { allowDefer: false }, CFG).reason).toBe('hard-budget');
    expect(planCompaction(state, budget(10_000), { allowDefer: false }, CFG).action).toBe('none');

    // 冷却期不再推迟。
    const justCompacted = { ...warmState(2, 1), prefixGen: 1 };
    const cooling = planCompaction(justCompacted, budget(90_000), { allowDefer: false }, CFG);
    expect(cooling.action).toBe('compact-now');
    expect(cooling.reason).toBe('defer-disabled');
  });

  it('开关读 PURE_CACHE_WINDOW_DEFER，缺省为开（真机 A/B 与回退）', () => {
    const previous = process.env.PURE_CACHE_WINDOW_DEFER;
    try {
      delete process.env.PURE_CACHE_WINDOW_DEFER;
      expect(cacheWindowDeferEnabled()).toBe(true);
      process.env.PURE_CACHE_WINDOW_DEFER = '0';
      expect(cacheWindowDeferEnabled()).toBe(false);
      expect(planCompaction(warmState(2, 5), budget(86_000), {}, CFG).action).toBe('compact-now');
      process.env.PURE_CACHE_WINDOW_DEFER = '1';
      expect(planCompaction(warmState(2, 5), budget(86_000), {}, CFG).action).toBe('defer');
    } finally {
      if (previous === undefined) delete process.env.PURE_CACHE_WINDOW_DEFER;
      else process.env.PURE_CACHE_WINDOW_DEFER = previous;
    }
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

  it('只有固定 system 前缀命中不算暖：平盘命中仍是 cache-cold', () => {
    // system 块每回合都在缓存里，hit 停在系统段不动而 prompt 一直在长——
    // 正文没进缓存，推迟压缩换不来任何东西。
    let state = emptyCacheWindowState();
    for (let i = 0; i < 3; i++) {
      state = observeRequestUsage(state, { promptTokens: 20_000 + i * 2_000, cacheHitTokens: 6_000, cacheMissTokens: 14_000 }, i, CFG);
    }
    expect(state.warmStreak).toBe(0);
    const schedule = planCompaction({ ...state, sendsSinceCompaction: 5 }, budget(90_000), {}, CFG);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');
  });

  it('换代后第一发不与旧代读数比较：孤证不算暖', () => {
    // 压缩改写前缀：上一发还是旧代次的读数，拿它当基线会把「压后首次命中」
    // 误读成正文已经进缓存。
    const stale = { ...warmState(2, 5) };
    const next = observeRequestUsage(stale, { promptTokens: 3_000, cacheHitTokens: 2_500, cacheMissTokens: 500 }, 9, CFG);
    expect(next.warmStreak).toBe(3); // 同代继续增长
    const fresh = observeRequestUsage({ ...next, prefixGen: next.prefixGen + 1 }, { promptTokens: 3_500, cacheHitTokens: 3_200, cacheMissTokens: 300 }, 10, CFG);
    expect(fresh.warmStreak).toBe(0);
  });

  it('cache read 回落（前缀被改写）也算一次归零', () => {
    const state = observeRequestUsage(warmState(2, 5), { promptTokens: 3_000, cacheHitTokens: 1_000, cacheMissTokens: 2_000 }, 9, CFG);
    expect(state.warmStreak).toBe(0);
  });

  it('发送轮次逐次累加；压缩后清零并换代', () => {
    let state = emptyCacheWindowState();
    state = observeRequestUsage(state, { promptTokens: 10, cacheHitTokens: 10 }, 1, CFG);
    state = observeRequestUsage(state, { promptTokens: 20, cacheHitTokens: 20 }, 2, CFG);
    expect(state.sendsSinceCompaction).toBe(2);
    expect(state.warmStreak).toBe(1);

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
