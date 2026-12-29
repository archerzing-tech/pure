import { describe, expect, it } from 'bun:test';
import type { CodingTaskResult, CodingTaskStatus } from '../codingTaskBaseline';
import {
  buildHarnessComparisonReport,
  formatHarnessComparisonReport,
  summarizeHarnessArm,
} from '../harnessComparison';

function task(
  id: string,
  status: CodingTaskStatus,
  agent?: CodingTaskResult['agent'],
  durationMs = 100,
): CodingTaskResult {
  const passing = status === 'passed';
  return {
    taskId: id,
    category: 'bugfix',
    difficulty: 'easy',
    status,
    success: passing,
    passAt1: passing,
    verificationPassed: passing,
    score: passing ? 1 : 0,
    durationMs,
    verification: [],
    ...(agent ? { agent } : {}),
  };
}

describe('harnessComparison · P4-2 同模型同任务对照聚合', () => {
  it('计算完成率、回合、token 与缓存命中，缺失读数不按 0 摊薄', () => {
    const summary = summarizeHarnessArm('pure', [
      task('a', 'passed', {
        turns: 4,
        toolCalls: 6,
        usage: { promptTokens: 1000, completionTokens: 100, cacheHitTokens: 800, cacheMissTokens: 200 },
      }),
      task('b', 'failed', {
        turns: 6,
        toolCalls: 8,
        // 这题没报缓存字段：不算 miss，也不把已有的 80% 拉低。
        usage: { promptTokens: 2000, completionTokens: 200 },
      }),
      task('c', 'agent_error', { turns: 10, toolCalls: 1 }),
    ]);
    expect(summary.available).toBe(true);
    expect(summary.completed).toBe(1);
    expect(summary.completionRate).toBeCloseTo(1 / 3, 5);
    expect(summary.meanTurns).toBeCloseTo((4 + 6 + 10) / 3, 5);
    expect(summary.meanToolCalls).toBeCloseTo((6 + 8 + 1) / 3, 5);
    expect(summary.totalTokens).toBe(3300);
    expect(summary.meanTokensPerTask).toBe(1650);
    expect(summary.tokenSampled).toBe(2);
    expect(summary.cacheHitRate).toBeCloseTo(0.8, 5);
    expect(summary.cacheSampled).toBe(1);
  });

  it('整臂没有缓存读数时命中率为 null，不是 0%', () => {
    const summary = summarizeHarnessArm('bare-loop', [
      task('a', 'passed', { turns: 2, toolCalls: 3, usage: { promptTokens: 100, completionTokens: 20 } }),
    ]);
    expect(summary.cacheHitRate).toBeNull();
    expect(summary.cacheSampled).toBe(0);
  });

  it('未纳入的臂不输出伪造指标', () => {
    const summary = summarizeHarnessArm('codex', [], '本机无同模型 Codex CLI');
    expect(summary.available).toBe(false);
    expect(summary.unavailableReason).toBe('本机无同模型 Codex CLI');
    expect(summary.completionRate).toBeNull();
    expect(summary.meanTurns).toBeNull();
    expect(summary.totalTokens).toBeNull();
  });

  it('Markdown 输出包含四个臂，且声明只陈述观测不宣称更强', () => {
    const pureTasks = [
      task('t1', 'passed', {
        turns: 5,
        toolCalls: 7,
        usage: { promptTokens: 1200, completionTokens: 80, cacheHitTokens: 900, cacheMissTokens: 300 },
      }),
    ];
    const bareTasks = [
      task('t1', 'failed', { turns: 8, toolCalls: 11, usage: { promptTokens: 2000, completionTokens: 120 } }),
    ];
    const report = buildHarnessComparisonReport({
      generatedAt: '2026-12-29T00:00:00.000Z',
      revision: 'abc1234',
      provider: 'custom001',
      model: 'same-model',
      taskIds: ['t1'],
      fixtureHash: 'hash-x',
      arms: [
        { arm: 'pure', summary: summarizeHarnessArm('pure', pureTasks), tasks: pureTasks },
        { arm: 'bare-loop', summary: summarizeHarnessArm('bare-loop', bareTasks), tasks: bareTasks },
        { arm: 'claude-code', summary: summarizeHarnessArm('claude-code', [], '无同模型端点'), tasks: [] },
        { arm: 'codex', summary: summarizeHarnessArm('codex', [], '未安装'), tasks: [] },
      ],
    });
    const markdown = formatHarnessComparisonReport(report);
    expect(markdown).toContain('| 臂 | 状态 | 完成率 | 平均回合 | 平均工具调用 | 平均 token/题 | 总 token | 缓存命中率 | 缓存样本 |');
    expect(markdown).toContain('| pure | 已测 | 1/1 (100.0%) | 5.0 | 7.0 | 1,280 | 1,280 | 75.0% | 1/1 |');
    expect(markdown).toContain('| bare-loop | 已测 | 0/1 (0.0%) | 8.0 | 11.0 | 2,120 | 2,120 | — | 0/1 |');
    expect(markdown).toContain('| claude-code | 未纳入 |');
    expect(markdown).toContain('claude-code 未纳入：无同模型端点');
    expect(markdown).toContain('不据此宣称任一方「更强」');
  });
});
