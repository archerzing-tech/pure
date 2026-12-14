// src/ui/__tests__/evolutionDashboard.test.ts
// E4.2 — 渲染层的纯函数测试：趋势 SVG 的坐标/断点、空数据的"不假装成 0"、
// 错误簇与经验条目的转义、以及浏览器模式的观测统计提示。

import { describe, it, expect } from 'bun:test';
import {
  buildExperienceItems,
  buildTrendSvg,
  formatDuration,
  formatPercent,
  formatSteps,
  renderAppliedAdviceSection,
  renderArchivedRolesSection,
  renderBaselineSection,
  renderBaselineTrendSection,
  renderCapabilityRegressionSection,
  renderContributionSection,
  renderErrorClusters,
  renderExperienceList,
  renderObservationStats,
  renderShapeTrendSection,
  renderStrategySection,
  renderStrategyTabs,
  renderSubagentAdvice,
  renderTeamCostSection,
  renderTeamRosterSection,
  renderTotals,
  renderTrendCards,
  relativeTime,
} from '../evolutionDashboard';
import { emptyRunSlice, type StrategyEffectSummary } from '../../shared/strategyEffect';
import type { SubagentAdvice } from '../../shared/subagentAdvisory';
import type { AdviceAppliedObservation } from '../../shared/promptObservability';
import type { MemoryEntry } from '../../adapter/memory/IMemoryStore';
import { buildEvolutionDashboard, startOfLocalDay, type TrendBucket } from '../../shared/evolutionDashboard';
import { parsePromptObservations, type AgentRunObservation, type PromptObservation } from '../../shared/promptObservability';
import { BASELINE_SUITE_VERSION, type BaselineSnapshot } from '../../shared/baseline';

const NOW = startOfLocalDay(Date.now()) + 12 * 3600 * 1000;

function bucket(date: string, overrides: Partial<TrendBucket> = {}): TrendBucket {
  return {
    date,
    runs: 0,
    completed: 0,
    completionRate: null,
    interrupted: 0,
    verificationFailed: 0,
    interventions: 0,
    toolCalls: 0,
    toolFailures: 0,
    avgSteps: null,
    ...overrides,
  };
}

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'm1',
    type: 'procedure',
    content: 'Refactor: search the repo before editing',
    timestamp: NOW - 3600_000,
    sessionId: 's1',
    projectPath: '/tmp/project',
    ...overrides,
  };
}

function run(overrides: Partial<AgentRunObservation> = {}): AgentRunObservation {
  return {
    type: 'agent_run',
    traceId: `run_${Math.random().toString(36).slice(2, 8)}`,
    sessionId: 's1',
    startedAt: NOW - 3600_000,
    eventCounts: {},
    toolCalls: [],
    reasoningChars: 0,
    outputChars: 0,
    ...overrides,
  };
}

describe('JSONL → dashboard → chart (the real seam, no mocks)', () => {
  it('charts data that came in as persisted JSONL lines', () => {
    const lines = [
      // 跨两天：单点的窗口画不出折线（那是设计，不是 bug），要断言连段就得给两个日子。
      run({ startedAt: NOW - 86_400_000, outcome: { isComplete: true, interrupted: false }, toolCalls: [{ toolName: 'read_file', success: true, durationMs: 5 }], durationMs: 900 }),
      run({ outcome: { isComplete: false, interrupted: true }, toolCalls: [{ toolName: 'web_fetch', success: false, durationMs: 700, error: { kind: 'network', hash: 'h', chars: 3 } }], durationMs: 2100 }),
    ];
    const jsonl = lines.map((record) => JSON.stringify({ schemaVersion: 1, ...record })).join('\n');
    const dashboard = buildEvolutionDashboard(parsePromptObservations(jsonl), { range: 'week', now: NOW });

    expect(dashboard.totals.runs).toBe(2);
    expect(dashboard.totals.completionRate).toBe(50);
    // 有真实数据的窗口必须画出趋势线，而不是落进空状态。
    const html = renderTrendCards(dashboard);
    expect(html).toContain('<polyline');
    expect(html).not.toContain('evo-chart-empty');
    // 错误簇也跟着数据出现（JSONL 里的 error 字段没丢）。
    expect(renderErrorClusters(dashboard.errorClusters, NOW)).toContain('web_fetch');
  });
});

describe('format helpers', () => {
  it('renders percentages with one decimal and dashes for missing samples', () => {
    expect(formatPercent(75)).toBe('75%');
    expect(formatPercent(62.5)).toBe('62.5%');
    expect(formatPercent(null)).toBe('—');
    expect(formatPercent(undefined)).toBe('—');
  });

  it('renders steps and durations, dash for missing', () => {
    expect(formatSteps(1.5)).toBe('1.5');
    expect(formatSteps(2)).toBe('2');
    expect(formatSteps(null)).toBe('—');
    expect(formatDuration(450)).toBe('450ms');
    expect(formatDuration(1750)).toBe('1.8s');
    expect(formatDuration(125_000)).toBe('2m 5s');
    expect(formatDuration(null)).toBe('—');
  });

  it('labels relative time from the injected clock', () => {
    expect(relativeTime(NOW - 10_000, NOW)).toBe('刚刚');
    expect(relativeTime(NOW - 3 * 3600_000, NOW)).toContain('3');
    expect(relativeTime(NOW - 2 * 86_400_000, NOW)).toContain('2');
  });
});

describe('buildTrendSvg', () => {
  it('renders nothing when no bucket has a sample (no fake zero line)', () => {
    const buckets = [bucket('2026-09-16'), bucket('2026-09-17')];
    expect(buildTrendSvg(buckets, { metric: 'completionRate' })).toBe('');
    expect(buildTrendSvg(buckets, { metric: 'interventions', kind: 'bar' })).toBe('');
  });

  it('draws a polyline through the samples and labels both window ends', () => {
    const buckets = [
      bucket('2026-09-16', { completionRate: 50 }),
      bucket('2026-09-17', { completionRate: 100 }),
    ];
    const svg = buildTrendSvg(buckets, { metric: 'completionRate' });
    expect(svg).toContain('<polyline');
    expect(svg).toContain('evo-chart-dot');
    expect(svg).toContain('09-16');
    expect(svg).toContain('09-17');
    // 完成率固定 100% 纵轴。
    expect(svg).toContain('>100</text>');
  });

  it('breaks the line at a missing day instead of connecting across it', () => {
    const buckets = [
      bucket('2026-09-15', { completionRate: 50 }),
      bucket('2026-09-16'),
      bucket('2026-09-17', { completionRate: 80 }),
    ];
    const svg = buildTrendSvg(buckets, { metric: 'completionRate' });
    // 两个孤立点各成一段：没有 polyline（单点连线没有意义），但点都在。
    expect(svg.split('evo-chart-dot').length - 1).toBe(2);
    expect(svg).not.toContain('<polyline');
  });

  it('renders one bar per sample, skipping empty days', () => {
    const buckets = [
      bucket('2026-09-15', { runs: 2, interventions: 2 }),
      bucket('2026-09-16'),
      bucket('2026-09-17', { runs: 1, interventions: 1 }),
    ];
    const svg = buildTrendSvg(buckets, { metric: 'interventions', kind: 'bar' });
    expect(svg.split('<rect').length - 1).toBe(2);
    expect(svg).toContain('evo-chart-bar');
  });

  it('escapes nothing dangerous into the SVG (dates are labels, titles carry no markup)', () => {
    const buckets = [bucket('2026-09-17', { avgSteps: 3 })];
    const svg = buildTrendSvg(buckets, { metric: 'avgSteps' });
    expect(svg).not.toContain('<script');
  });
});

describe('renderTrendCards', () => {
  it('shows the empty hint for a window with no runs', () => {
    const dashboard = buildEvolutionDashboard([], { range: 'week', now: NOW });
    const html = renderTrendCards(dashboard);
    expect(html.split('evo-chart-card').length - 1).toBe(3);
    expect(html).toContain('evo-chart-empty');
  });

  it('shows the latest sample next to each chart title', () => {
    const dashboard = buildEvolutionDashboard([run({ outcome: { isComplete: true, interrupted: false } })], { range: 'week', now: NOW });
    const html = renderTrendCards(dashboard);
    expect(html).toContain('evo-chart-latest');
    expect(html).toContain('100%');
    expect(html).not.toContain('evo-chart-empty');
  });
});

describe('renderTotals', () => {
  it('renders dashes for a window with no samples', () => {
    const html = renderTotals(buildEvolutionDashboard([], { range: 'week', now: NOW }));
    expect(html.split('evo-tile-value').length - 1).toBe(7);
    expect(html).toContain('—');
  });

  it('renders the window numbers once runs exist', () => {
    const records: PromptObservation[] = [
      run({
        outcome: { isComplete: true, interrupted: false },
        verification: { status: 'passed', evidence: [] },
        toolCalls: [
          { toolName: 'read_file', success: true, durationMs: 10 },
          { toolName: 'write_file', success: true, durationMs: 20 },
        ],
        durationMs: 1500,
        cache: { hitTokens: 900, missTokens: 100, hitRate: 90 },
      }),
      run({ outcome: { isComplete: false, interrupted: true } }),
    ];
    const html = renderTotals(buildEvolutionDashboard(records, { range: 'week', now: NOW }));
    expect(html).toContain('50%'); // completion rate
    expect(html).toContain('90%'); // cache hit rate
    expect(html).toContain('evo-tile-label');
  });
});

describe('renderErrorClusters', () => {
  it('explains an empty window', () => {
    expect(renderErrorClusters([], NOW)).toContain('evo-empty');
  });

  it('renders the cluster with count, sessions and relative time', () => {
    const html = renderErrorClusters([
      { tool: 'web_fetch', kind: 'network', count: 3, lastSeen: NOW - 3 * 3600_000, sessions: 2 },
    ], NOW);
    expect(html).toContain('web_fetch');
    expect(html).toContain('3');
    expect(html).toContain('evo-cluster-row');
  });

  it('escapes tool names coming from third-party MCP servers', () => {
    const html = renderErrorClusters([
      { tool: '<img src=x onerror=alert(1)>', kind: 'tool_error', count: 1, lastSeen: NOW, sessions: 1 },
    ], NOW);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});

describe('strategy dimension switching (E4.1)', () => {
  // 五个维度都记在观测里，但一次只展示一个 —— 五张表堆成一面墙没人看。
  const strategy = {
    exploration: 'broad' as const,
    verification: 'thorough' as const,
    delegation: 'parallel' as const,
    recovery: 'switch-approach' as const,
    autonomy: 'assisted' as const,
    complexity: 'complex' as const,
    confidence: 0.8,
    intentTags: ['research'],
    recommendedRoles: ['researcher'],
    parallelRoles: ['researcher'],
    priorArtHint: false,
  };

  const strategySummaryOf = (records: PromptObservation[]) =>
    buildEvolutionDashboard(records, { range: 'week', now: NOW }).strategy;

  it('offers one tab per dimension and marks the active one', () => {
    const tabs = renderStrategyTabs(strategySummaryOf([run({ strategy })]), 'recovery');
    for (const label of ['验证', '委派', '探索', '恢复', '复杂度']) {
      expect(tabs).toContain(label);
    }
    expect(tabs).toContain('data-strategy-dim="recovery"');
    expect(tabs).toContain('aria-pressed="true"');
    expect(tabs.split('evo-range-btn').length - 1).toBe(5);
  });

  it('renders only the selected dimension, translated', () => {
    const summary = strategySummaryOf([run({ strategy })]);
    expect(renderStrategySection(summary, 'verification')).toContain('全面');
    expect(renderStrategySection(summary, 'delegation')).toContain('并行');
    expect(renderStrategySection(summary, 'exploration')).toContain('广泛');
    expect(renderStrategySection(summary, 'recovery')).toContain('换思路');
    expect(renderStrategySection(summary, 'complexity')).toContain('复杂');
    // 默认是验证档位；别的维度的档位值不该出现在这一屏。
    const fallback = renderStrategySection(summary);
    expect(fallback).toContain('全面');
    expect(fallback).not.toContain('广泛');
  });

  it('ranks levels within the selected dimension by run count', () => {
    const records = [
      run({ strategy: { ...strategy, verification: 'thorough', complexity: 'complex' } }),
      run({ strategy: { ...strategy, verification: 'thorough', complexity: 'complex' } }),
      run({ strategy: { ...strategy, verification: 'standard', complexity: 'simple' } }),
    ];
    const summary = strategySummaryOf(records);
    const verification = renderStrategySection(summary, 'verification');
    expect(verification.indexOf('全面')).toBeLessThan(verification.indexOf('常规'));
    const complexity = renderStrategySection(summary, 'complexity');
    expect(complexity.indexOf('复杂')).toBeLessThan(complexity.indexOf('简单'));
  });

  it('says a dimension has no runs instead of rendering an empty table', () => {
    const empty = emptyRunSlice();
    const partial: StrategyEffectSummary = {
      overall: empty,
      byDimension: {
        exploration: {},
        verification: { standard: { ...empty, runs: 1 } },
        delegation: {},
        recovery: {},
        complexity: {},
      },
      byRole: {},
    };
    const html = renderStrategySection(partial, 'recovery');
    expect(html).toContain('这个维度还没有带策略标记的记录');
    expect(html).not.toContain('evo-table-wrap');
    expect(renderStrategySection(partial, 'verification')).toContain('evo-table-wrap');
  });

  it('hides the tabs and explains itself when no run carries a strategy', () => {
    const summary = strategySummaryOf([]);
    expect(renderStrategyTabs(summary, 'verification')).toBe('');
    const html = renderStrategySection(summary);
    expect(html).toContain('还没有带策略标记的运行记录');
    expect(html).not.toContain('evo-table-wrap');
  });

  it('still slices roles for runs recorded before strategy existed', () => {
    const summary = strategySummaryOf([
      run({ toolCalls: [{ toolName: 'researcher', success: true, durationMs: 120 }] }),
    ]);
    const html = renderStrategySection(summary);
    expect(html).toContain('子 Agent 角色');
    expect(html).not.toContain('data-strategy-dim');
  });

  it('marks roles that carry a prompt overlay in the role table (13.3 part 3)', () => {
    const summary = strategySummaryOf([
      run({ toolCalls: [{ toolName: 'researcher', success: true, durationMs: 120 }] }),
    ]);
    const withOverlay = renderStrategySection(summary, 'verification', new Set(['researcher']));
    expect(withOverlay).toContain('evo-badge-overlay');
    const without = renderStrategySection(summary, 'verification', new Set());
    expect(without).not.toContain('evo-badge-overlay');
  });
});

describe('renderSubagentAdvice (E1.4)', () => {
  function advice(overrides: Partial<SubagentAdvice> = {}): SubagentAdvice {
    return {
      role: 'researcher',
      reason: 'timeout',
      severity: 'high',
      delegations: 4,
      failures: 3,
      failureRate: 75,
      timeoutCount: 3,
      dominantKind: 'timeout',
      avgDurationMs: 92_000,
      lastFailureAt: NOW - 2 * 3600_000,
      action: 'skill-gate',
      skillId: 'web-research',
      ...overrides,
    };
  }

  it('explains an empty window (no advice is not the same as all healthy)', () => {
    const html = renderSubagentAdvice([], NOW);
    expect(html).toContain('evo-empty');
    expect(html).toContain('太少');
  });

  it('renders role, evidence and the concrete lever for a gated role', () => {
    const html = renderSubagentAdvice([advice()], NOW);
    expect(html).toContain('资料调研');
    expect(html).toContain('4'); // dispatches
    expect(html).toContain('75%');
    expect(html).toContain('1m 32s'); // avg duration
    expect(html).toContain('网页搜索'); // the skill the user can actually turn off
    expect(html).toContain('evo-advice-high');
  });

  it('tells the truth for a role with no switch', () => {
    const html = renderSubagentAdvice([advice({ role: 'deep_thinker', action: 'prompt', skillId: undefined, severity: 'medium', reason: 'failure', timeoutCount: 0 })], NOW);
    expect(html).toContain('深度思考');
    expect(html).toContain('没有开关');
    expect(html).toContain('evo-advice-medium');
    // No switch offered, and no timeout clause when nothing timed out.
    expect(html).not.toContain('网页搜索');
    expect(html).not.toContain('超时');
  });

  it('offers a prompt-overlay draft button for every role (13.3 part 3)', () => {
    const html = renderSubagentAdvice([advice()], NOW);
    expect(html).toContain('data-evo-overlay="researcher"');
    expect(html).toContain('evo-advice-overlay-btn');
  });

  it('offers both draft paths for a role with no switch — deterministic and model-drafted (13.2 full)', () => {
    // 两个入口并存是有意的：确定性草稿零 provider 依赖，是模型起草不可用时的退路。
    // 所以这条同时钉住两个按钮都在，且都只给有缺口的角色（action==='prompt'）。
    const promptAdvice = advice({ role: 'deep_thinker', action: 'prompt', skillId: undefined });
    const html = renderSubagentAdvice([promptAdvice], NOW);
    expect(html).toContain('data-evo-draft="deep_thinker"');
    expect(html).toContain('data-evo-model-draft="deep_thinker"');
    // skill-gate 类不给这两个按钮（它有自己的出路：关技能）。
    const gated = renderSubagentAdvice([advice({ action: 'skill-gate' })], NOW);
    expect(gated).not.toContain('data-evo-draft');
    expect(gated).not.toContain('data-evo-model-draft');
  });

  it('offers a one-click apply button on skill-gate advice (13.1)', () => {
    const html = renderSubagentAdvice([advice()], NOW);
    expect(html).toContain('data-evo-apply="researcher"');
    expect(html).toContain('evo-advice-apply-btn');
    expect(html).toContain('一键应用');
    expect(html).toContain('网页搜索');
  });

  it('swaps the apply button for an applied note once the gate is off', () => {
    const html = renderSubagentAdvice([advice()], NOW, new Set(['researcher']));
    expect(html).not.toContain('data-evo-apply');
    expect(html).toContain('evo-advice-applied-note');
    expect(html).toContain('已应用');
  });

  it('gives no apply button to a role without a switch', () => {
    const html = renderSubagentAdvice([advice({ role: 'deep_thinker', action: 'prompt', skillId: undefined })], NOW);
    expect(html).not.toContain('data-evo-apply');
  });

  it('never injects markup through role names or skill ids', () => {
    const html = renderSubagentAdvice([advice({ role: '<img src=x>', skillId: '"><script>' })], NOW);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
  });
});

describe('renderAppliedAdviceSection (13.1 回看半边)', () => {
  function applied(overrides: Partial<AdviceAppliedObservation> = {}): AdviceAppliedObservation {
    return {
      type: 'advice_applied',
      appliedAt: NOW - 3600_000,
      kind: 'skill-gate',
      target: 'researcher',
      detail: 'web-research',
      evidence: { delegations: 4, failures: 3, failureRate: 75 },
      ...overrides,
    };
  }

  function runCall(toolName: string, success: boolean, startedAt: number): AgentRunObservation {
    return {
      type: 'agent_run',
      traceId: `run_${Math.random().toString(36).slice(2, 8)}`,
      startedAt,
      endedAt: startedAt + 1000,
      eventCounts: {},
      toolCalls: [{ toolName, success, durationMs: 1000, ...(success ? {} : { error: { kind: 'timeout', hash: 'h', chars: 5 } }) }],
      reasoningChars: 0,
      outputChars: 0,
    };
  }

  it('explains the empty state', () => {
    const html = renderAppliedAdviceSection([], [], NOW);
    expect(html).toContain('evo-empty');
    expect(html).toContain('还没有应用过建议');
  });

  it('shows an applied gate with its before-snapshot and an idle after-picture', () => {
    const html = renderAppliedAdviceSection([applied()], [], NOW);
    expect(html).toContain('资料调研');
    expect(html).toContain('evo-badge-applied');
    expect(html).toContain('已关技能');
    expect(html).toContain('应用时：4 次派发、3 次失败（75%）');
    expect(html).toContain('应用后：还没有再派发过');
  });

  it('recomputes the after-picture from later agent_run records', () => {
    const appliedAt = NOW - 3600_000;
    const records: PromptObservation[] = [
      runCall('researcher', true, appliedAt + 1000),
      runCall('researcher', false, appliedAt + 2000),
      runCall('researcher', true, appliedAt - 1000), // 应用前：不算
    ];
    const html = renderAppliedAdviceSection([applied({ appliedAt })], records, NOW);
    expect(html).toContain('应用后：2 次派发、1 次失败');
  });

  it('tells a tool-note row honestly: failures counted per tool, not per class', () => {
    const appliedAt = NOW - 3600_000;
    const records: PromptObservation[] = [
      runCall('web_fetch', false, appliedAt + 1000),
      runCall('web_fetch', false, appliedAt + 2000),
    ];
    const html = renderAppliedAdviceSection([applied({ kind: 'tool-note', target: 'web_fetch', detail: 'network', evidence: { count: 3, windowDays: 14 } })], records, NOW);
    expect(html).toContain('Fetch'); // toolDisplayName(web_fetch)
    expect(html).toContain('已采纳工具注意');
    expect(html).toContain('应用时：14 天内 3 次同类失败');
    expect(html).toContain('应用后：该工具失败 2 次（不分错误类）');
  });

  it('celebrates a clean after-picture for tool notes', () => {
    const html = renderAppliedAdviceSection([applied({ kind: 'tool-note', target: 'web_fetch', detail: 'network', evidence: { count: 3, windowDays: 14 } })], [], NOW);
    expect(html).toContain('应用后：该工具没有再失败');
  });

  it('never injects markup through targets', () => {
    const html = renderAppliedAdviceSection([applied({ target: '<script>' })], [], NOW);
    expect(html).not.toContain('<script>');
  });
});

describe('buildExperienceItems / renderExperienceList', () => {
  it('keeps evolution-produced entries only (and sorts newest first)', () => {
    const items = buildExperienceItems([
      entry({ id: 'a', type: 'procedure', timestamp: NOW - 5000 }),
      entry({ id: 'b', type: 'user_preference', timestamp: NOW - 1000 }), // not an evolution product
      entry({ id: 'c', type: 'error_pattern', timestamp: NOW - 100 }),
      entry({ id: 'd', type: 'successful_pattern', lesson: { symptom: 's', rootCause: 'r', recoveryPath: 'p', verification: 'v', avoidNextTime: 'a' }, timestamp: NOW - 9000 }),
      entry({ id: 'e', type: 'project_convention', confidence: 'low', timestamp: NOW - 50 }), // E3.1 draft
    ], NOW);
    expect(items.map((item) => item.entry.id)).toEqual(['e', 'c', 'a', 'd']);
    expect(items[0].lifecycle).toBeDefined();
    expect(items[0].score).toBeGreaterThan(0);
  });

  it('caps the list length', () => {
    const many = Array.from({ length: 60 }, (_, index) => entry({ id: `m${index}`, timestamp: NOW - index * 1000 }));
    expect(buildExperienceItems(many, NOW).length).toBeLessThanOrEqual(50);
  });

  it('renders a delete button per row and a draft badge for unconfirmed corrections', () => {
    const items = buildExperienceItems([
      entry({ id: 'draft-1', type: 'project_convention', confidence: 'low' }),
      entry({ id: 'proc-1', type: 'procedure', confidence: 'low' }), // E1.1 low-confidence, not a draft
    ], NOW);
    const html = renderExperienceList(items, NOW);
    expect(html).toContain('data-evo-del="draft-1"');
    expect(html).toContain('data-evo-del="proc-1"');
    expect(html).toContain('memory-badge-draft');
    expect(html).toContain('evo-badge-low'); // 草稿之外的低可信度条目也要能看出来
  });

  it('escapes memory content and explains an empty list', () => {
    const html = renderExperienceList(buildExperienceItems([entry({ content: '<b>x</b>' })], NOW), NOW);
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;');
    expect(renderExperienceList([], NOW)).toContain('evo-empty');
  });
});

describe('renderObservationStats', () => {
  const stats = { total: 12, runs: 9, assemblies: 3, oldestAt: NOW - 6 * 86_400_000, newestAt: NOW - 3600_000 };

  it('tells browser users where the data lives instead of showing an empty panel', () => {
    const html = renderObservationStats(stats, { available: false, totalBytes: 0, readBytes: 0, truncated: false, path: '' }, NOW);
    expect(html).toContain('evo-empty');
    expect(html).toContain('~/.pure/observations/');
  });

  it('reports counts, size and the storage path', () => {
    const html = renderObservationStats(stats, { available: true, totalBytes: 2048, readBytes: 2048, truncated: false, path: '/home/u/.pure/observations/app.jsonl' }, NOW);
    expect(html).toContain('12');
    expect(html).toContain('/home/u/.pure/observations/app.jsonl');
    expect(html).not.toContain('evo-stat-note');
  });

  it('says so when the tail read was truncated', () => {
    const html = renderObservationStats(stats, { available: true, totalBytes: 70_000_000, readBytes: 16_000_000, truncated: true, path: '/p/app.jsonl' }, NOW);
    expect(html).toContain('evo-stat-note');
  });
});

describe('renderBaselineSection', () => {
  function snapshot(overrides: Partial<BaselineSnapshot> = {}): BaselineSnapshot {
    return {
      suiteVersion: BASELINE_SUITE_VERSION,
      fixtureHash: 'a1c00907',
      generatedAt: '2026-09-19T00:00:00.000Z',
      rows: [
        {
          provider: 'deepseek-openai',
          model: 'deepseek-v4-flash',
          gitRevision: 'abc1234',
          passAt1: 15,
          taskCount: 15,
          meanDurationMs: 39_500,
          estimatedCostUsd: 0.0184,
          promptTokens: 1_085_574,
          cacheHitTokens: 1_040_000,
          report: 'evals/deepseek.v5.json',
        },
      ],
      excluded: [],
      ...overrides,
    };
  }

  it('renders the release-scoped scoreboard with revision and cache rate', () => {
    const html = renderBaselineSection(snapshot());
    expect(html).toContain('deepseek-v4-flash');
    expect(html).toContain('15/15');
    expect(html).toContain('39.5s');
    expect(html).toContain('$0.018');
    expect(html).toContain('abc1234');
    expect(html).toContain('95.8%');
    expect(html).not.toContain('evo-stat-note');
  });

  it('labels an unpriced provider and sorts it after the priced rows', () => {
    const priced = snapshot().rows[0]!;
    const html = renderBaselineSection(snapshot({
      // 故意把未定价的那行放在前面：排序必须在渲染时纠正，不能靠快照存的顺序。
      rows: [
        { ...priced, provider: 'nvidia', model: 'nvidia/nemotron-3-ultra-550b-a55b', estimatedCostUsd: 0, promptTokens: 0, cacheHitTokens: 0 },
        priced,
      ],
    }));
    expect(html).toContain('未定价');
    expect(html).toContain('evo-stat-note');
    expect(html.indexOf('nvidia/nemotron')).toBeGreaterThan(html.indexOf('deepseek-v4-flash'));
  });

  it('does not raise the unpriced note when every row is priced', () => {
    expect(renderBaselineSection(snapshot())).not.toContain('未定价');
  });

  it('shouts when the snapshot is from an older suite', () => {
    const html = renderBaselineSection(snapshot({ suiteVersion: 'pure-coding-baseline-v4' }));
    expect(html).toContain('evo-stat-note');
    expect(html).toContain('pure-coding-baseline-v4');
    expect(html).toContain(BASELINE_SUITE_VERSION);
  });

  it('lists excluded reports from other suites', () => {
    const html = renderBaselineSection(snapshot({ excluded: [{ report: 'evals/old.v4.json', suiteVersion: 'pure-coding-baseline-v4' }] }));
    expect(html).toContain('已排除 1 份');
  });

  it('explains an empty snapshot instead of rendering an empty table', () => {
    const html = renderBaselineSection(snapshot({ rows: [] }));
    expect(html).toContain('evo-empty');
    expect(html).not.toContain('evo-table-wrap');
  });
});

describe('renderTeamRosterSection (T3)', () => {
  const runRecord = (overrides: Partial<AgentRunObservation> = {}): PromptObservation => ({
    type: 'agent_run',
    traceId: 'run-team',
    startedAt: Date.now() - 1000,
    eventCounts: {},
    toolCalls: [],
    reasoningChars: 0,
    outputChars: 0,
    delegations: [
      { agentId: 'ag-aaa11111', role: 'researcher', startedAt: Date.now() - 1000, durationMs: 12000, success: true, usage: { promptTokens: 500, completionTokens: 100, cacheHitTokens: 300, cacheMissTokens: 200 } },
      { agentId: 'ag-bbb22222', role: 'researcher', startedAt: Date.now() - 900, durationMs: 8000, success: false, errorKind: 'timeout' },
    ],
    ...overrides,
  } as PromptObservation);

  it('renders the roster with usage from T1 delegations and the sample gate column', () => {
    const html = renderTeamRosterSection([runRecord()], { caseCounts: { researcher: 3 }, minCases: 5 });
    expect(html).toContain('团队阵容');
    expect(html).toContain('evo-table-wrap');
    expect(html).toContain('还差 2 条');
    expect(html).toContain('A/B 门槛 5 条');
  });

  it('13.2: a trial role with ZERO delegations still gets a row — otherwise the badge hides exactly when it matters', () => {
    // 回归锚点。刚生成的角色一次委派都没接过，delegations 是 null、caseCount 是 0，
    // 旧 filter 会把整行滤掉，于是「试用中 · 0/5 次」在**最该看到它的那段窗口**
    // （生成之后、还没人用过）里根本不显示。
    const records = [runRecord()];
    const surface = ['researcher', 'researcher_focused'];
    const badges = { researcher_focused: { status: 'trial' as const, label: '试用中 · 0/5 次' } };

    const withBadge = renderTeamRosterSection(records, { caseCounts: {}, roles: surface, trialBadges: badges });
    // 断言到**表格行**而不是整段 HTML：零样本角色名也会出现在「还差样本」脚注里，
    // 断言整段会被脚注满足，等于没测。
    expect(withBadge).toMatch(/<td class="evo-table-key">[^<]*researcher_focused/);
    expect(withBadge).toContain('试用中 · 0/5 次');

    // 对照：没有角标就不出这一行（否则上一条恒真）。
    const withoutBadge = renderTeamRosterSection(records, { caseCounts: {}, roles: surface });
    expect(withoutBadge).not.toMatch(/<td class="evo-table-key">[^<]*researcher_focused/);
  });

  it('13.2: the promote button appears only for a verdict of 「够格转正」', () => {
    const records = [runRecord()];
    const surface = ['researcher', 'researcher_focused'];
    const promote = renderTeamRosterSection(records, {
      caseCounts: {}, roles: surface,
      trialBadges: { researcher_focused: { status: 'trial', label: '够格转正', evidence: 'x' } },
    });
    expect(promote).toContain('data-evo-promote-role="researcher_focused"');

    // 不达标 / 样本不足 一律不给按钮——不代替用户下删除或转正的结论。
    for (const label of ['试用中 · 不达标', '试用中 · 2/5 次', '试用中 · 未记父角色', '已转正']) {
      const html = renderTeamRosterSection(records, {
        caseCounts: {}, roles: surface,
        trialBadges: { researcher_focused: { status: 'trial', label } },
      });
      expect(html).not.toContain('data-evo-promote-role');
    }
  });

  it('treats pre-T1 records without delegations as no data, not zero', () => {
    const legacy: PromptObservation = {
      type: 'agent_run',
      traceId: 'legacy',
      startedAt: Date.now() - 1000,
      eventCounts: {},
      toolCalls: [{ toolName: 'researcher', success: true, durationMs: 5000 }],
      reasoningChars: 0,
      outputChars: 0,
    } as PromptObservation;
    const html = renderTeamRosterSection([legacy], { caseCounts: {} });
    expect(html).toContain('无数据');
    expect(html).toContain('还差 5 条');
  });

  it('shows the empty state when no roles were ever delegated or harvested', () => {
    const html = renderTeamRosterSection([], {});
    expect(html).toContain('evo-stat-note');
    expect(html).not.toContain('<tbody>');
  });
});

describe('renderTeamCostSection (T4)', () => {
  const T4_NOW = 1_700_000_000_000;
  const pricedRun = (overrides: Partial<AgentRunObservation> = {}): PromptObservation => ({
    type: 'agent_run',
    traceId: 'run-cost',
    startedAt: T4_NOW - 1000,
    eventCounts: {},
    toolCalls: [],
    reasoningChars: 0,
    outputChars: 0,
    provider: 'deepseek-openai',
    model: 'deepseek-flash',
    delegations: [
      {
        agentId: 'ag-aaa11111',
        role: 'researcher',
        startedAt: T4_NOW - 1000,
        durationMs: 12000,
        success: true,
        usage: { promptTokens: 1_000_000, completionTokens: 100_000, cacheHitTokens: 400_000, cacheMissTokens: 600_000 },
      },
    ],
    ...overrides,
  } as PromptObservation);

  it('renders the spend table with provider, model, cost and share', () => {
    const html = renderTeamCostSection([pricedRun()], { now: T4_NOW });
    expect(html).toContain('成本视图');
    expect(html).toContain('evo-table-wrap');
    expect(html).toContain('deepseek-openai');
    expect(html).toContain('$0.113');
    expect(html).toContain('100%');
    expect(html).not.toContain('未定价');
  });

  it('shows 「未定价」 and keeps it out of the share instead of printing $0', () => {
    const html = renderTeamCostSection([pricedRun({ provider: 'mystery-llm' })], { now: T4_NOW });
    expect(html).toContain('未定价');
    expect(html).not.toContain('$0');
    expect(html).toContain('有 1 条派发');
  });

  it('treats delegations without usage as no data, not as a free run', () => {
    const legacy = {
      type: 'agent_run',
      traceId: 'legacy-cost',
      startedAt: T4_NOW - 1000,
      eventCounts: {},
      toolCalls: [{ toolName: 'researcher', success: true, durationMs: 5000 }],
      reasoningChars: 0,
      outputChars: 0,
    } as PromptObservation;
    const html = renderTeamCostSection([legacy], { now: T4_NOW });
    expect(html).toContain('还没有带 token 拆分的委派记录');
    expect(html).not.toContain('<tbody>');
  });
});

describe('renderArchivedRolesSection（13.2 归档）', () => {
  const A_NOW = 1_700_000_000_000;

  it('空列表说的是「没有角色被归档过」，且不给任何恢复动作', () => {
    const html = renderArchivedRolesSection([], A_NOW);
    expect(html).toContain('没有被自动归档的角色');
    expect(html).toContain('5 次'); // 门槛写在空态里，用户才知道这道门什么时候会响
    expect(html).not.toContain('data-evo-restore-role');
  });

  it('一行带齐三件事：为什么归档（当时那组数字）、怎么回来、不想留怎么办', () => {
    const html = renderArchivedRolesSection([{
      role: 'researcher_focused',
      reason: '角色 "researcher_focused" 已归档：本角色 6 次委派成功 17%（1/6）…',
      archivedAt: A_NOW - 3 * 24 * 3600 * 1000,
    }], A_NOW);
    expect(html).toContain('researcher_focused');
    expect(html).toContain('已归档');
    // 证据进 title/内容：只说「已归档」等于让用户自己去找原因。
    expect(html).toContain('17%');
    expect(html).toContain('data-evo-restore-role="researcher_focused"');
    // 「不想留」也是一颗按钮，不是一句「请自己去翻 ~/.pure/subagents/」。
    // 只给恢复而让删除停在文案里，等于把「彻底不留」做成一个口头承诺。
    expect(html).toContain('data-evo-delete-role="researcher_focused"');
    // 删除的边界要写在行内：丢的是 manifest 与旁挂账，没收割样本。
    expect(html).toContain('~/.pure/roles/');
    expect(html).toContain('3 天前');
  });

  it('没有理由时诚实写「没有留下理由」，而不是编一个', () => {
    const html = renderArchivedRolesSection([{ role: 'r_x' }], A_NOW);
    expect(html).toContain('没有留下归档理由');
    expect(html).toContain('—'); // 没有时间戳就不装成「刚刚」
  });

  it('理由里的 HTML 被转义（它与旁挂账一样是本地文件内容）', () => {
    const html = renderArchivedRolesSection([{
      role: 'r_x',
      reason: '<img src=x onerror=alert(1)>',
      archivedAt: A_NOW,
    }], A_NOW);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img');
  });
});

describe('渲染层：贡献表 / 形态对照 / 逐版趋势', () => {
  const A_NOW = 1_700_000_000_000;

  it('贡献表：空表只有说明，不出表格', () => {
    const html = renderContributionSection([], A_NOW);
    expect(html).toContain('evo-empty');
    expect(html).not.toContain('<table');
  });

  it('贡献表：记忆条目与技能分开标、条目 id 被转义', () => {
    const html = renderContributionSection([
      { entryId: '<b>m1</b>', runs: 4, completions: 3, failures: 1, failureRate: 0.25, lastRunAt: A_NOW },
      { entryId: 'skill:web', runs: 2, completions: 2, failures: 0, failureRate: 0, lastRunAt: A_NOW },
    ], A_NOW);
    expect(html).not.toContain('<b>m1</b>');
    expect(html).toContain('&lt;b&gt;');
    expect(html).toContain('技能 web');
    expect(html).toContain('25%');
  });

  it('形态对照：样本不足的一侧不给变化值（不是 0）', () => {
    const html = renderShapeTrendSection([
      {
        shape: 'edit',
        earlier: { runs: 1, completed: 1, completionRate: 100, toolFailures: 0, failuresPerRun: 0 },
        later: { runs: 2, completed: 1, completionRate: 50, toolFailures: 0, failuresPerRun: 0 },
      },
    ]);
    expect(html).toContain('改文件');
    // 一行里只有数据单元格内的破折号，变化列也是破折号。
    expect(html).toContain('—');
    expect(html).not.toContain('-50');
  });

  it('形态对照：两段都够样本才给出差值', () => {
    const html = renderShapeTrendSection([
      {
        shape: 'shell',
        earlier: { runs: 3, completed: 1, completionRate: 33.3, toolFailures: 2, failuresPerRun: 0.7 },
        later: { runs: 3, completed: 3, completionRate: 100, toolFailures: 0, failuresPerRun: 0 },
      },
    ]);
    expect(html).toContain('66.7%');
  });

  it('逐版趋势：只有一个点时说明看不出趋势，变化列是破折号', () => {
    const html = renderBaselineTrendSection([{
      provider: 'p', model: 'm', suiteVersion: 'v5', fixtureHash: 'h',
      points: [{ generatedAt: '2026-09-01T00:00:00.000Z', passAt1: 13, taskCount: 15 }],
    }]);
    expect(html).toContain('还看不出趋势');
    expect(html).toContain('13/15');
  });

  it('逐版趋势：两个点给出差值', () => {
    const html = renderBaselineTrendSection([{
      provider: 'p', model: 'm', suiteVersion: 'v5', fixtureHash: 'h',
      points: [
        { generatedAt: '2026-09-01T00:00:00.000Z', passAt1: 12, taskCount: 15 },
        { generatedAt: '2026-09-05T00:00:00.000Z', passAt1: 15, taskCount: 15 },
      ],
    }]);
    expect(html).toContain('+3');
    expect(html).toContain('15/15');
  });

  it('逐版趋势：空历史给出说明而不是空表', () => {
    expect(renderBaselineTrendSection([])).toContain('evo-empty');
  });
});

describe('渲染层：能力回归检测', () => {
  it('没有可对照的点时只有说明', () => {
    const html = renderCapabilityRegressionSection([]);
    expect(html).toContain('evo-empty');
    expect(html).not.toContain('<table');
  });

  it('低于阈值出报警卡，并列出退化的题名', () => {
    const html = renderCapabilityRegressionSection([{
      provider: 'p', model: 'm', suiteVersion: 'v5', fixtureHash: 'h',
      fromAt: '2026-09-01T00:00:00.000Z', toAt: '2026-09-02T00:00:00.000Z',
      previousPassed: 10, retained: 7, coverage: 70,
      regressed: ['t1', 't2', 't3'], fixed: [], verdict: 'regressed',
    }]);
    expect(html).toContain('能力退化报警');
    expect(html).toContain('t1、t2、t3');
    expect(html).toContain('70%');
  });

  it('watch 档不出报警卡，只列在表里', () => {
    const html = renderCapabilityRegressionSection([{
      provider: 'p', model: 'm', suiteVersion: 'v5', fixtureHash: 'h',
      fromAt: '2026-09-01T00:00:00.000Z', toAt: '2026-09-02T00:00:00.000Z',
      previousPassed: 10, retained: 9, coverage: 90,
      regressed: ['t1'], fixed: [], verdict: 'watch',
    }]);
    expect(html).not.toContain('能力退化报警');
    expect(html).toContain('90%');
  });

  it('题名超量时截断并给出总数，题名被转义', () => {
    const html = renderCapabilityRegressionSection([{
      provider: 'p', model: 'm', suiteVersion: 'v5', fixtureHash: 'h',
      fromAt: '2026-09-01T00:00:00.000Z', toAt: '2026-09-02T00:00:00.000Z',
      previousPassed: 10, retained: 0, coverage: 0,
      regressed: ['<img src=x>', 'b', 'c', 'd', 'e', 'f'], fixed: ['g'], verdict: 'regressed',
    }]);
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('&lt;img');
    expect(html).toContain('等 6 题');
    expect(html).toContain('新修好 1 题');
  });
});
