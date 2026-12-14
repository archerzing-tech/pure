// src/shared/baselineHistory.ts
// 评测基线的**逐版**记录：一份快照只说「这一版考了多少分」，看不出能力在
// 往哪走。这里把每次 `eval:snapshot` 的成绩按时间累积下来，仪表盘据此画
// 同题对照的趋势——同一套件、同一 fixture 指纹下的同一个模型，跨版本的
// pass@1 才可比；套件变了就是新题，成立新的一条线，不与旧线相连。
//
// 数据源是脚本生成的 src/shared/baselineHistoryData.ts（由
// `bun run eval:snapshot` 从 evals/baseline-history.json 生成），不手改。
// 纯函数：不读盘、不取时钟。

export interface BaselineHistoryPoint {
  /** 这次评测的时间（ISO）。同一时刻只保留最新一条。 */
  generatedAt: string;
  suiteVersion: string;
  fixtureHash: string;
  rows: Array<{
    provider: string;
    model: string;
    passAt1: number;
    taskCount: number;
    /** 这一次通过的题 id（回归检测用它做前后对照）。老点可能没有此字段。 */
    passed?: string[];
  }>;
}

/** 每个（套件, fixture, 模型）最多保留的点数：够看趋势，又不让模块无限长。 */
export const BASELINE_HISTORY_MAX_POINTS = 24;

export interface BaselineTrendPoint {
  generatedAt: string;
  passAt1: number;
  taskCount: number;
  /** 通过的题 id；缺席表示这个老点没存逐题结果，不能参与回归对照。 */
  passed?: string[];
}

export interface BaselineTrend {
  provider: string;
  model: string;
  suiteVersion: string;
  fixtureHash: string;
  /** 按时间升序。 */
  points: BaselineTrendPoint[];
}

function trendKey(point: BaselineHistoryPoint, provider: string, model: string): string {
  // 套件与 fixture 指纹一起进 key：换了题的数字不可比，必须断开而不是接上。
  return `${point.suiteVersion}\u0000${point.fixtureHash}\u0000${provider}\u0000${model}`;
}

/**
 * 把历史点折成每个（套件, fixture, 模型）一条时间线。空行（taskCount 为 0）
 * 不进趋势——那是一次没跑成的评测，不是 0 分。
 */
export function buildBaselineTrends(history: readonly BaselineHistoryPoint[]): BaselineTrend[] {
  const grouped = new Map<string, BaselineTrend>();
  const ordered = [...history].sort((a, b) => a.generatedAt.localeCompare(b.generatedAt));
  for (const point of ordered) {
    for (const row of point.rows) {
      if (!(row.taskCount > 0)) continue;
      const key = trendKey(point, row.provider, row.model);
      const trend = grouped.get(key) ?? {
        provider: row.provider,
        model: row.model,
        suiteVersion: point.suiteVersion,
        fixtureHash: point.fixtureHash,
        points: [],
      };
      trend.points.push({
        generatedAt: point.generatedAt,
        passAt1: row.passAt1,
        taskCount: row.taskCount,
        ...(row.passed === undefined ? {} : { passed: row.passed }),
      });
      grouped.set(key, trend);
    }
  }
  return [...grouped.values()]
    .map((trend) => ({ ...trend, points: trend.points.slice(-BASELINE_HISTORY_MAX_POINTS) }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
}
