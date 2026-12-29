// src/evaluation/harnessComparison.ts
// P4-2：同模型同任务对照读数的聚合与排版。纯函数、无 IO——脚本跑完原始结果后
// 由这里统一计算，保证「缺读数」不会被当成 0（尤其是缓存命中）摊薄平均。

import type { CodingTaskResult } from './codingTaskBaseline';

export const HARNESS_ARMS = ['pure', 'bare-loop', 'claude-code', 'codex'] as const;
export type HarnessArmId = (typeof HARNESS_ARMS)[number];

export interface HarnessArmSummary {
  arm: HarnessArmId;
  /** false = 机制不可复现/未运行，指标字段全部为 null，不参与比较。 */
  available: boolean;
  unavailableReason?: string;
  taskCount: number;
  completed: number;
  completionRate: number | null;
  meanTurns: number | null;
  turnsSampled: number;
  meanToolCalls: number | null;
  totalTokens: number | null;
  meanTokensPerTask: number | null;
  tokenSampled: number;
  cacheHitRate: number | null;
  cacheSampled: number;
  meanDurationMs: number | null;
}

export interface HarnessArmReport {
  arm: HarnessArmId;
  summary: HarnessArmSummary;
  tasks: CodingTaskResult[];
}

export interface HarnessComparisonReport {
  schemaVersion: 1;
  generatedAt: string;
  revision: string;
  provider: string;
  model: string;
  taskIds: string[];
  fixtureHash: string;
  arms: HarnessArmReport[];
  notes: string[];
}

function usageTokens(result: CodingTaskResult): number | null {
  const usage = result.agent?.usage;
  if (!usage) return null;
  if (usage.promptTokens === undefined && usage.completionTokens === undefined) return null;
  return (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function summarizeHarnessArm(
  arm: HarnessArmId,
  results: readonly CodingTaskResult[],
  unavailableReason?: string,
): HarnessArmSummary {
  const available = unavailableReason === undefined;
  if (!available) {
    return {
      arm,
      available: false,
      unavailableReason,
      taskCount: 0,
      completed: 0,
      completionRate: null,
      meanTurns: null,
      turnsSampled: 0,
      meanToolCalls: null,
      totalTokens: null,
      meanTokensPerTask: null,
      tokenSampled: 0,
      cacheHitRate: null,
      cacheSampled: 0,
      meanDurationMs: null,
    };
  }

  const turns = results
    .map((result) => result.agent?.turns)
    .filter((value): value is number => typeof value === 'number');
  const toolCalls = results
    .map((result) => result.agent?.toolCalls)
    .filter((value): value is number => typeof value === 'number');
  const tokens = results
    .map(usageTokens)
    .filter((value): value is number => value !== null);

  let cacheHit = 0;
  let cacheMiss = 0;
  let cacheSampled = 0;
  for (const result of results) {
    const usage = result.agent?.usage;
    if (!usage) continue;
    if (usage.cacheHitTokens === undefined && usage.cacheMissTokens === undefined) continue;
    cacheSampled += 1;
    cacheHit += usage.cacheHitTokens ?? 0;
    cacheMiss += usage.cacheMissTokens ?? 0;
  }
  const cacheTotal = cacheHit + cacheMiss;

  const completed = results.filter((result) => result.passAt1).length;
  const totalTokens = tokens.length > 0 ? tokens.reduce((sum, value) => sum + value, 0) : null;
  return {
    arm,
    available: true,
    taskCount: results.length,
    completed,
    completionRate: results.length > 0 ? completed / results.length : null,
    meanTurns: mean(turns),
    turnsSampled: turns.length,
    meanToolCalls: mean(toolCalls),
    totalTokens,
    meanTokensPerTask: mean(tokens),
    tokenSampled: tokens.length,
    cacheHitRate: cacheSampled > 0 && cacheTotal > 0 ? cacheHit / cacheTotal : null,
    cacheSampled,
    meanDurationMs: mean(results.map((result) => result.durationMs)),
  };
}

export function buildHarnessComparisonReport(input: {
  generatedAt: string;
  revision: string;
  provider: string;
  model: string;
  taskIds: readonly string[];
  fixtureHash: string;
  arms: readonly HarnessArmReport[];
}): HarnessComparisonReport {
  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    revision: input.revision,
    provider: input.provider,
    model: input.model,
    taskIds: [...input.taskIds],
    fixtureHash: input.fixtureHash,
    arms: [...input.arms],
    notes: [
      '只比较同一模型、同一任务集、同一验收命令下机制可复现的臂；未纳入的臂不参与比较。',
      '缺失的缓存读数显示为 —，不按 0% 命中摊薄；未报告 usage 的题不进 token 平均。',
      '本表只陈述观测读数，不据此宣称任一方「更强」。',
    ],
  };
}

function fmtPercent(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function fmtNumber(value: number | null, digits = 1): string {
  return value === null ? '—' : value.toFixed(digits);
}

function fmtInt(value: number | null): string {
  return value === null ? '—' : Math.round(value).toLocaleString('en-US');
}

export function formatHarnessComparisonReport(report: HarnessComparisonReport): string {
  const lines: string[] = [];
  lines.push(`模型：\`${report.model}\`（provider: \`${report.provider}\`，revision: \`${report.revision}\`）`);
  lines.push(`任务集：${report.taskIds.map((id) => `\`${id}\``).join('、')}（fixtureHash: \`${report.fixtureHash}\`）`);
  lines.push('');
  lines.push('| 臂 | 状态 | 完成率 | 平均回合 | 平均工具调用 | 平均 token/题 | 总 token | 缓存命中率 | 缓存样本 |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const arm of report.arms) {
    const s = arm.summary;
    if (!s.available) {
      const cells = [
        s.arm,
        '未纳入',
        '—',
        '—',
        '—',
        '—',
        '—',
        '—',
        '—',
      ];
      lines.push(`| ${cells.join(' | ')} |`);
      continue;
    }
    lines.push(
      `| ${s.arm} | 已测 | ${s.completed}/${s.taskCount} (${fmtPercent(s.completionRate)}) `
      + `| ${fmtNumber(s.meanTurns)} | ${fmtNumber(s.meanToolCalls)} `
      + `| ${fmtInt(s.meanTokensPerTask)} | ${fmtInt(s.totalTokens)} `
      + `| ${fmtPercent(s.cacheHitRate)} | ${s.cacheSampled}/${s.taskCount} |`,
    );
  }
  const unavailable = report.arms.filter((arm) => !arm.summary.available);
  if (unavailable.length > 0) {
    lines.push('');
    for (const arm of unavailable) {
      lines.push(`- ${arm.arm} 未纳入：${arm.summary.unavailableReason ?? '原因未记录'}`);
    }
  }
  lines.push('');
  for (const note of report.notes) lines.push(`- ${note}`);
  return `${lines.join('\n')}\n`;
}
