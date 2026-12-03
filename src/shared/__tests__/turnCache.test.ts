// src/shared/__tests__/turnCache.test.ts
// 逐回合缓存归因（2026-12-03）：累计命中率看不出哪一回合把前缀打掉，所以
// 这里锁三件事——缺 usage 的回合不占号、miss 缺省用 prompt−hit 回算、命中率
// 掉超过 15 个百分点才算骤降。

import { describe, expect, it } from 'bun:test';
import { formatCacheDigest, formatTurnUsageLine, summarizeTurnCache, turnCacheSample } from '../turnCache';
import type { TokenUsage } from '../types';

function usage(prompt: number, hit: number, miss?: number): TokenUsage {
  return {
    promptTokens: prompt,
    completionTokens: 10,
    cacheHitTokens: hit,
    ...(miss !== undefined ? { cacheMissTokens: miss } : {}),
  };
}

describe('turnCache', () => {
  it('缺 usage / prompt 为 0 的回合不占号', () => {
    expect(turnCacheSample(undefined, 1)).toBeUndefined();
    expect(turnCacheSample(usage(0, 0), 1)).toBeUndefined();
    const samples = summarizeTurnCache([
      { usage: usage(1000, 900) },
      { usage: undefined },
      { usage: usage(2000, 1800) },
    ]);
    expect(samples.map((s) => s.turn)).toEqual([1, 2]);
  });

  it('miss 缺省时用 prompt − hit 回算（provider 不单独报未命中）', () => {
    const sample = turnCacheSample(usage(1000, 250), 1);
    expect(sample?.missTokens).toBe(750);
    expect(sample?.hitRate).toBeCloseTo(0.25, 5);
    const explicit = turnCacheSample(usage(1000, 250, 700), 1);
    expect(explicit?.missTokens).toBe(700);
  });

  it('命中率掉满 15 个百分点才算骤降，并标在掉的那一回合', () => {
    const samples = summarizeTurnCache([
      { usage: usage(1000, 900) },
      { usage: usage(1100, 990) },
      { usage: usage(1200, 600) },
      { usage: usage(1300, 640) },
    ]);
    expect(samples[2].dropped).toBe(true);
    expect(samples[1].dropped).toBe(false);
    expect(samples[3].dropped).toBe(false);
    // 阈值是「掉 >= 15pp」：掉 14pp 不算。
    const nearly = summarizeTurnCache([
      { usage: usage(1000, 900) },
      { usage: usage(1000, 760) },
    ]);
    expect(nearly[1].hitRate).toBeCloseTo(0.76, 5);
    expect(nearly[1].dropped).toBe(false);
  });

  it('复制摘要：合计一行 + 最近几轮，骤降行带 ⚠', () => {
    const digest = formatCacheDigest([
      { usage: usage(1000, 900) },
      { usage: usage(1000, 500) },
    ]);
    expect(digest).toContain('逐回合合计：命中 1400 / 未命中 600（70%）');
    expect(digest).toContain('⚠ #2 prompt 1000 · 命中 500 · 50%');
  });

  it('复制摘要：没有逐回合 usage 就明说 provider 未报，不造 0', () => {
    expect(formatCacheDigest([])).toContain('暂无可读的逐回合 usage');
    expect(formatTurnUsageLine(undefined)).toContain('未报 usage');
    expect(formatTurnUsageLine(undefined)).not.toContain('prompt 0');
  });

  it('单轮一行：命中/未命中/ttft 都在', () => {
    const line = formatTurnUsageLine(usage(1000, 250), 1234);
    expect(line).toContain('prompt 1000');
    expect(line).toContain('命中 250');
    expect(line).toContain('未命中 750');
    expect(line).toContain('25%');
    expect(line).toContain('ttft 1234ms');
  });

  it('第一发永远不算骤降（没有上一发可比）', () => {
    const samples = summarizeTurnCache([{ usage: usage(1000, 0) }]);
    expect(samples[0].dropped).toBe(false);
    expect(samples[0].hitRate).toBe(0);
  });
});
