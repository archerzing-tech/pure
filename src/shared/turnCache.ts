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

/** 复制用的纯文本摘要（面板按钮与报告同一口径）：一行合计 + 最近 N 轮。
 *  为什么在 shared：面板、导出、远程宿主都要说同一句话，各写一份就会漂。 */
export function formatCacheDigest(
  timings: readonly { usage?: TokenUsage }[],
  opts: { label?: string; maxRows?: number } = {},
): string {
  const samples = summarizeTurnCache(timings);
  const hit = samples.reduce((n, s) => n + s.hitTokens, 0);
  const miss = samples.reduce((n, s) => n + s.missTokens, 0);
  const total = hit + miss;
  const aggregate = samples.length === 0 || total === 0
    ? '暂无可读的逐回合 usage（provider 未报）'
    : `逐回合合计：命中 ${hit} / 未命中 ${miss}（${Math.round((hit / total) * 100)}%）`;
  const rows = samples
    .slice(-(opts.maxRows ?? 12))
    .reverse()
    .map((s) => {
      const rate = s.hitRate === null ? '—' : `${Math.round(s.hitRate * 100)}%`;
      return `${s.dropped ? '⚠ ' : '  '}#${s.turn} prompt ${s.promptTokens} · 命中 ${s.hitTokens} · ${rate}`;
    });
  return [opts.label ?? '', aggregate, ...rows].filter((line, i) => i > 0 || line !== '').join('\n');
}

/** 单轮用量一行（「复制本轮」按钮）：provider 没报就明说不知道，不写 0。 */
export function formatTurnUsageLine(
  usage: TokenUsage | undefined,
  ttftMs?: number | null,
): string {
  if (!usage || (usage.promptTokens ?? 0) <= 0) {
    return '本轮 provider 未报 usage（读数未知，不是 0）';
  }
  const prompt = usage.promptTokens ?? 0;
  const hit = Math.min(prompt, usage.cacheHitTokens ?? 0);
  const miss = usage.cacheMissTokens ?? Math.max(0, prompt - hit);
  const rate = prompt > 0 ? `${Math.round((hit / prompt) * 100)}%` : '—';
  return `本轮：prompt ${prompt} · 命中 ${hit} / 未命中 ${miss}（${rate}）· completion ${usage.completionTokens ?? 0}`
    + (typeof ttftMs === 'number' ? ` · ttft ${ttftMs}ms` : '');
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
