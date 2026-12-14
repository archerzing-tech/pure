// src/shared/__tests__/capabilityRegression.test.ts
// 能力回归的口径：同套题同模型的相邻两点才可比；覆盖率分母是上一版的通过题；
// 低于阈值报警、以上只记 watch；没有逐题结果的老点不参与对照。

import { describe, it, expect } from 'bun:test';
import { detectCapabilityRegressions, hasRegressionAlert, REGRESSION_ALERT_COVERAGE } from '../capabilityRegression';
import type { BaselineTrend } from '../baselineHistory';

function trend(points: Array<{ at: string; passed: string[]; taskCount?: number }>, overrides: Partial<BaselineTrend> = {}): BaselineTrend {
  return {
    provider: 'p',
    model: 'm',
    suiteVersion: 'v5',
    fixtureHash: 'h',
    points: points.map((point) => ({
      generatedAt: point.at,
      passAt1: point.passed.length,
      taskCount: point.taskCount ?? 10,
      passed: point.passed,
    })),
    ...overrides,
  };
}

const TEN = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'];

describe('detectCapabilityRegressions', () => {
  it('全覆盖 → stable，没有退化题', () => {
    const [item] = detectCapabilityRegressions([
      trend([{ at: '2026-09-01T00:00:00.000Z', passed: TEN }, { at: '2026-09-02T00:00:00.000Z', passed: TEN }]),
    ]);
    expect(item).toMatchObject({ coverage: 100, retained: 10, previousPassed: 10, regressed: [], verdict: 'stable' });
  });

  it('退化一成：覆盖率 90 只记 watch，不到报警线', () => {
    const [item] = detectCapabilityRegressions([
      trend([
        { at: '2026-09-01T00:00:00.000Z', passed: TEN },
        { at: '2026-09-02T00:00:00.000Z', passed: TEN.slice(1) },
      ]),
    ]);
    expect(item).toMatchObject({ coverage: 90, regressed: ['t1'], verdict: 'watch' });
    expect(hasRegressionAlert([item])).toBe(false);
  });

  it('退化超过一成 → regressed，报警', () => {
    const items = detectCapabilityRegressions([
      trend([
        { at: '2026-09-01T00:00:00.000Z', passed: TEN },
        { at: '2026-09-02T00:00:00.000Z', passed: TEN.slice(3) },
      ]),
    ]);
    expect(items[0]).toMatchObject({ coverage: 70, retained: 7, verdict: 'regressed' });
    expect(items[0].regressed).toEqual(['t1', 't2', 't3']);
    expect(hasRegressionAlert(items)).toBe(true);
    expect(REGRESSION_ALERT_COVERAGE).toBe(90);
  });

  it('新修好的题单列，不抵消退化（覆盖率分母仍是上一版通过题）', () => {
    const [item] = detectCapabilityRegressions([
      trend([
        { at: '2026-09-01T00:00:00.000Z', passed: ['t1', 't2'] },
        { at: '2026-09-02T00:00:00.000Z', passed: ['t2', 't3'] },
      ]),
    ]);
    expect(item).toMatchObject({ previousPassed: 2, retained: 1, coverage: 50, regressed: ['t1'], fixed: ['t3'] });
  });

  it('老点没有逐题结果时不参与对照（只比最近两个带结果的点）', () => {
    const items = detectCapabilityRegressions([{
      ...trend([{ at: '2026-09-01T00:00:00.000Z', passed: TEN }, { at: '2026-09-02T00:00:00.000Z', passed: TEN }]),
      points: [
        { generatedAt: '2026-08-31T00:00:00.000Z', passAt1: 8, taskCount: 10 },
        { generatedAt: '2026-09-01T00:00:00.000Z', passAt1: 10, taskCount: 10, passed: TEN },
        { generatedAt: '2026-09-02T00:00:00.000Z', passAt1: 10, taskCount: 10, passed: TEN },
      ],
    }]);
    expect(items[0].fromAt).toBe('2026-09-01T00:00:00.000Z');
  });

  it('一个点、或上一版一题都没过，都不给读数', () => {
    expect(detectCapabilityRegressions([
      trend([{ at: '2026-09-01T00:00:00.000Z', passed: TEN }]),
    ])).toEqual([]);
    expect(detectCapabilityRegressions([
      trend([
        { at: '2026-09-01T00:00:00.000Z', passed: [] },
        { at: '2026-09-02T00:00:00.000Z', passed: ['t1'] },
      ]),
    ])).toEqual([]);
  });

  it('退化的排前面，stable 排后面', () => {
    const items = detectCapabilityRegressions([
      trend([{ at: '2026-09-01T00:00:00.000Z', passed: TEN }, { at: '2026-09-02T00:00:00.000Z', passed: TEN }], { model: 'stable' }),
      trend([{ at: '2026-09-01T00:00:00.000Z', passed: TEN }, { at: '2026-09-02T00:00:00.000Z', passed: TEN.slice(5) }], { model: 'bad' }),
      trend([{ at: '2026-09-01T00:00:00.000Z', passed: TEN }, { at: '2026-09-02T00:00:00.000Z', passed: TEN.slice(1) }], { model: 'watch' }),
    ]);
    expect(items.map((item) => item.model)).toEqual(['bad', 'watch', 'stable']);
  });
});
