// src/shared/capabilityRegression.ts
// 能力回归检测：同一套题、同一个模型，上一版通过而这一版失败的题就是**退化
// 的能力**。仪表盘其余读数只看当前窗口（完成率、失败密度），旧能力悄悄坏掉
// 不会体现在里面——题变了、跑得少、恰好没覆盖到，都会把它藏起来。这里用评测
// 历史里逐题的通过情况做前后对照，退化直接报警。
//
// 口径：
//   1. 只有**同一个（套件, fixture 指纹, provider, 模型）**的相邻两个点可比；
//      换了题就断开，不拿新题算旧能力的覆盖率。
//   2. 覆盖率 = 上一版通过的题里这一版仍通过的比例。分母是上一版通过数，
//      不是全题数——0 题通过时没有可比对象，不给读数（不是 0%，也不是 100%）。
//   3. 退化分两档：覆盖率 < REGRESSION_ALERT_COVERAGE 判 regressed（报警），
//      1%–阈值之间判 watch（有退化但没到报警线）。分档是为了让单题抖动不冒充
//      「大面积退化」，也让真退化不被当成抖动。
// 纯函数：不读盘、不取时钟。

import type { BaselineTrend } from './baselineHistory';

/** 覆盖率低于这个百分比就报警（%）——高于它但仍有退化只记 watch。 */
export const REGRESSION_ALERT_COVERAGE = 90;

export interface CapabilityRegression {
  provider: string;
  model: string;
  suiteVersion: string;
  fixtureHash: string;
  fromAt: string;
  toAt: string;
  /** 上一版通过的题数（覆盖率分母）。 */
  previousPassed: number;
  /** 上一版通过、这一版也通过。 */
  retained: number;
  /** 覆盖率百分比（一位小数）。 */
  coverage: number;
  /** 上一版通过、这一版失败：退化了的题。 */
  regressed: string[];
  /** 上一版失败、这一版通过：新修好的题（只做说明，不抵消退化）。 */
  fixed: string[];
  verdict: 'stable' | 'watch' | 'regressed';
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function regressionOf(trend: BaselineTrend): CapabilityRegression | null {
  // 只比最近两个**带逐题结果**的点：老点没有题名单时无从对照，宁可不给读数。
  const withTasks = trend.points.filter((point) => point.passed !== undefined);
  if (withTasks.length < 2) return null;
  const previous = withTasks[withTasks.length - 2];
  const current = withTasks[withTasks.length - 1];
  const before = new Set(previous.passed ?? []);
  if (before.size === 0) return null;
  const after = new Set(current.passed ?? []);
  const regressed = [...before].filter((task) => !after.has(task)).sort();
  const fixed = [...after].filter((task) => !before.has(task)).sort();
  const retained = before.size - regressed.length;
  const coverage = round1((retained / before.size) * 100);
  const verdict: CapabilityRegression['verdict'] = regressed.length === 0
    ? 'stable'
    : coverage < REGRESSION_ALERT_COVERAGE ? 'regressed' : 'watch';
  return {
    provider: trend.provider,
    model: trend.model,
    suiteVersion: trend.suiteVersion,
    fixtureHash: trend.fixtureHash,
    fromAt: previous.generatedAt,
    toAt: current.generatedAt,
    previousPassed: before.size,
    retained,
    coverage,
    regressed,
    fixed,
    verdict,
  };
}

/** 所有能对照的「模型 × 套件」的回归读数。退化多的排前面，读者先看坏的。 */
export function detectCapabilityRegressions(trends: readonly BaselineTrend[]): CapabilityRegression[] {
  const order = { regressed: 0, watch: 1, stable: 2 } as const;
  return trends
    .map(regressionOf)
    .filter((item): item is CapabilityRegression => item !== null)
    .sort((a, b) => order[a.verdict] - order[b.verdict]
      || a.coverage - b.coverage
      || a.provider.localeCompare(b.provider)
      || a.model.localeCompare(b.model));
}

/** 是否需要醒目报警（页面据此决定红框）。 */
export function hasRegressionAlert(items: readonly CapabilityRegression[]): boolean {
  return items.some((item) => item.verdict === 'regressed');
}
