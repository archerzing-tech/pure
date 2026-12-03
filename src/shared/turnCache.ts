// src/shared/turnCache.ts
// 逐回合缓存归因（2026-12-03）：会话累计的命中率看不出「哪一回合把前缀打掉
// 了」——压缩、换系统提示、大改工具清单都只在一回合里发生，累计值只会平滑地
// 往下漂。这里把每个回合的计费账折成一行，并标出命中率骤降的那几回合。
//
// 口径与面板/CLI 同一份：hit = prompt_tokens_details.cached_tokens，
// miss 缺省用 prompt − hit 回算（provider 不一定单独报未命中）。

import type { TokenUsage } from './types';

/** 命中率一次掉这么多（15 个百分点）就算「被打掉」，不再算正常抖动。 */
export const TURN_CACHE_DROP_PP = 0.15;

export interface TurnCacheSample {
  /** 第几回合（1 起，按有 usage 的回合排，缺账的回合不占号）。 */
  turn: number;
  promptTokens: number;
  hitTokens: number;
  missTokens: number;
  /** 命中率 0–1；prompt 为 0 时是 null（没有分母就不造数）。 */
  hitRate: number | null;
  /** 相对上一发骤降（掉超过 {@link TURN_CACHE_DROP_PP}）。 */
  dropped: boolean;
}

/** 把一回合的 usage 折成一行；缺 prompt 的回合返回 undefined（不占号）。 */
export function turnCacheSample(
  usage: TokenUsage | undefined,
  turn: number,
): TurnCacheSample | undefined {
  const promptTokens = usage?.promptTokens ?? 0;
  if (!usage || promptTokens <= 0) return undefined;
  const hitTokens = Math.min(promptTokens, usage.cacheHitTokens ?? 0);
  const missTokens = usage.cacheMissTokens ?? Math.max(0, promptTokens - hitTokens);
  return {
    turn,
    promptTokens,
    hitTokens,
    missTokens,
    hitRate: hitTokens / promptTokens,
    dropped: false,
  };
}

/** 一整个会话的逐回合序列（旧的在前的顺序，与 turnTimings 一致）。 */
export function summarizeTurnCache(
  timings: readonly { usage?: TokenUsage }[],
): TurnCacheSample[] {
  const samples: TurnCacheSample[] = [];
  for (const entry of timings) {
    const sample = turnCacheSample(entry.usage, samples.length + 1);
    if (!sample) continue;
    const prevRate = samples.at(-1)?.hitRate;
    sample.dropped = typeof prevRate === 'number'
      && typeof sample.hitRate === 'number'
      && prevRate - sample.hitRate >= TURN_CACHE_DROP_PP;
    samples.push(sample);
  }
  return samples;
}
