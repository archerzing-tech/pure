// src/shared/__tests__/baselineHistory.test.ts
// 逐版趋势的折线口径：同一个（套件, fixture 指纹, provider, 模型）连成一条线；
// 换了套件就断开；没跑成的空行不进趋势。

import { describe, it, expect } from 'bun:test';
import { BASELINE_HISTORY_MAX_POINTS, buildBaselineTrends, type BaselineHistoryPoint } from '../baselineHistory';

function point(generatedAt: string, rows: BaselineHistoryPoint['rows'], overrides: Partial<BaselineHistoryPoint> = {}): BaselineHistoryPoint {
  return { generatedAt, suiteVersion: 'v5', fixtureHash: 'h1', rows, ...overrides };
}

describe('buildBaselineTrends', () => {
  it('同一（套件, fixture, 模型）按时间升序连成一条线', () => {
    const trends = buildBaselineTrends([
      point('2026-09-02T00:00:00.000Z', [{ provider: 'p', model: 'm', passAt1: 14, taskCount: 15 }]),
      point('2026-09-01T00:00:00.000Z', [{ provider: 'p', model: 'm', passAt1: 13, taskCount: 15 }]),
    ]);
    expect(trends).toHaveLength(1);
    expect(trends[0].points.map((p) => p.passAt1)).toEqual([13, 14]);
  });

  it('套件或 fixture 指纹变了就另起一条线，不接上旧数字', () => {
    const trends = buildBaselineTrends([
      point('2026-09-01T00:00:00.000Z', [{ provider: 'p', model: 'm', passAt1: 13, taskCount: 15 }]),
      point('2026-09-02T00:00:00.000Z', [{ provider: 'p', model: 'm', passAt1: 9, taskCount: 15 }], { suiteVersion: 'v6' }),
      point('2026-09-03T00:00:00.000Z', [{ provider: 'p', model: 'm', passAt1: 3, taskCount: 9 }], { fixtureHash: 'h2' }),
    ]);
    expect(trends).toHaveLength(3);
    for (const trend of trends) expect(trend.points).toHaveLength(1);
  });

  it('题数为 0 的行不进趋势：没跑成不是 0 分', () => {
    const trends = buildBaselineTrends([
      point('2026-09-01T00:00:00.000Z', [{ provider: 'p', model: 'm', passAt1: 0, taskCount: 0 }]),
    ]);
    expect(trends).toEqual([]);
  });

  it('每个模型最多保留上限内的点', () => {
    const history: BaselineHistoryPoint[] = [];
    for (let i = 0; i < BASELINE_HISTORY_MAX_POINTS + 5; i++) {
      history.push(point(`2026-09-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`, [
        { provider: 'p', model: 'm', passAt1: i, taskCount: 15 },
      ]));
    }
    const trends = buildBaselineTrends(history);
    expect(trends[0].points).toHaveLength(BASELINE_HISTORY_MAX_POINTS);
    expect(trends[0].points[trends[0].points.length - 1].passAt1).toBe(BASELINE_HISTORY_MAX_POINTS + 4);
  });
});
