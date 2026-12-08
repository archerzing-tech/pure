// src/shared/__tests__/evolutionNarrative.test.ts
// 顶部人话摘要的口径：前后半段对照、样本不足不下结论、空窗口说实话。
// 断言只看句子里该出现的结论词与方向，不复刻整段文案——文案会改，口径不该跟着改。

import { describe, it, expect } from 'bun:test';
import type { AgentRunObservation, PromptObservation } from '../promptObservability';
import { buildEvolutionDashboard, startOfLocalDay } from '../evolutionDashboard';
import {
  buildEvolutionNarrative,
  splitNarrativeHalves,
  MIN_RUNS_FOR_VERDICT,
} from '../evolutionNarrative';

const NOW = startOfLocalDay(Date.now()) + 12 * 3600 * 1000;

function daysAgo(days: number, hour = 10): number {
  return startOfLocalDay(NOW) - days * 86_400_000 + hour * 3600_000;
}

let seq = 0;

function run(overrides: Partial<AgentRunObservation> = {}): AgentRunObservation {
  return {
    type: 'agent_run',
    traceId: `run_${(seq += 1)}`,
    sessionId: 's1',
    startedAt: NOW - 3600_000,
    eventCounts: {},
    toolCalls: [],
    reasoningChars: 0,
    outputChars: 0,
    ...overrides,
  };
}

function calls(count: number) {
  return Array.from({ length: count }, () => ({ toolName: 'read_file', success: true, durationMs: 5 }));
}

function dashboardOf(records: PromptObservation[]) {
  return buildEvolutionDashboard(records, { range: 'week', now: NOW });
}

/** week 窗口 7 个桶，中点在第 3 个之后：daysAgo(6..4) 是前半段，daysAgo(3..0) 是后半段。 */
function completedRun(day: number, steps: number): AgentRunObservation {
  return run({
    startedAt: daysAgo(day, 9),
    outcome: { isComplete: true, interrupted: false },
    toolCalls: calls(steps),
  });
}

function failedRun(day: number, steps: number): AgentRunObservation {
  return run({
    startedAt: daysAgo(day, 9),
    outcome: { isComplete: false, interrupted: true },
    toolCalls: calls(steps),
  });
}

const emptyInput = { experience: { count: 0, latest: null }, appliedCount: 0 };

describe('splitNarrativeHalves', () => {
  it('奇数个桶时后半段多一天，最后一天永远落在后半段', () => {
    const buckets = dashboardOf([]).buckets;
    expect(buckets).toHaveLength(7);
    const { earlier, later } = splitNarrativeHalves(buckets);
    expect(earlier).toHaveLength(3);
    expect(later).toHaveLength(4);
    expect(later[later.length - 1].date).toBe(buckets[buckets.length - 1].date);
  });
});

describe('buildEvolutionNarrative', () => {
  it('空窗口说实话：没有 run 就没有方向可谈', () => {
    const narrative = buildEvolutionNarrative({ dashboard: dashboardOf([]), ...emptyInput });
    expect(narrative.headline).toContain('还没有跑过任务');
    expect(narrative.tone).toBe('empty');
    expect(narrative.bullets).toHaveLength(1);
    expect(narrative.bullets[0]).toContain('跑一次多步任务');
  });

  it('后半段完成率与步数都变好时给出方向，而不是罗列数字', () => {
    const dashboard = dashboardOf([
      failedRun(6, 12), failedRun(5, 12), failedRun(4, 12),
      completedRun(2, 4), completedRun(1, 4), completedRun(0, 4),
    ]);
    const narrative = buildEvolutionNarrative({ dashboard, ...emptyInput });
    expect(narrative.headline).toContain('跑了 6 次');
    expect(narrative.verdict).toContain('后半段全面更好');
    expect(narrative.tone).toBe('better');
    expect(narrative.bullets.join('\n')).toContain('完成率 前半段 0% → 后半段 100%');
    expect(narrative.bullets.join('\n')).toContain('平均步数 前半段 12 → 后半段 4');
  });

  it('后半段全面退步时说的也是退步', () => {
    const dashboard = dashboardOf([
      completedRun(6, 3), completedRun(5, 3), completedRun(4, 3),
      failedRun(2, 9), failedRun(1, 9), failedRun(0, 9),
    ]);
    const narrative = buildEvolutionNarrative({ dashboard, ...emptyInput });
    expect(narrative.verdict).toContain('后半段全面更差');
    expect(narrative.tone).toBe('worse');
    expect(narrative.bullets.join('\n')).toContain('完成率 前半段 100% → 后半段 0%');
  });

  it('样本各段不足时不下结论，并说清还差多少', () => {
    const dashboard = dashboardOf([failedRun(6, 12), completedRun(0, 4)]);
    const narrative = buildEvolutionNarrative({ dashboard, ...emptyInput });
    expect(narrative.verdict).toContain('先不下结论');
    expect(narrative.tone).toBe('insufficient');
    expect(narrative.bullets.join('\n')).toContain(`前后各 ${MIN_RUNS_FOR_VERDICT} 次`);
  });

  it('小幅抖动按持平处理，不把噪声说成进步', () => {
    const dashboard = dashboardOf([
      completedRun(6, 10), completedRun(5, 10), completedRun(4, 10),
      completedRun(2, 10), completedRun(1, 10), completedRun(0, 10),
    ]);
    const narrative = buildEvolutionNarrative({ dashboard, ...emptyInput });
    expect(narrative.verdict).toContain('前后基本持平');
    expect(narrative.tone).toBe('flat');
    expect(narrative.bullets.join('\n')).toContain('前后都是');
  });

  it('把经验、应用过的建议、角色转正与归档各补一条要点', () => {
    const dashboard = dashboardOf([completedRun(0, 4)]);
    const narrative = buildEvolutionNarrative({
      dashboard,
      experience: { count: 3, latest: 'npm 装包前先看 lockfile 里的 registry，避免拉内网镜像超时' },
      appliedCount: 2,
      promotedRoles: ['bundle-doctor'],
      archivedRoles: ['css-tweaker'],
    });
    const text = narrative.bullets.join('\n');
    expect(text).toContain('新沉淀 3 条经验');
    expect(text).toContain('npm 装包前先看 lockfile');
    expect(text).toContain('应用了 2 条建议');
    expect(text).toContain('bundle-doctor 转正');
    expect(text).toContain('css-tweaker 被归档');
  });

  it('过长的经验正文截断在 60 字，不让一句话撑满整段', () => {
    const dashboard = dashboardOf([completedRun(0, 4)]);
    const narrative = buildEvolutionNarrative({
      dashboard,
      experience: { count: 1, latest: '一'.repeat(200) },
      appliedCount: 0,
    });
    const line = narrative.bullets.find((bullet) => bullet.includes('新沉淀 1 条经验')) ?? '';
    expect(line).toContain('…');
    expect(line.length).toBeLessThan(120);
  });
});
