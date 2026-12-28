// src/shared/toolUsage.ts
// P0-3：按工具名聚合 `agent_run.toolCalls`（次数 / 占比 / 成功率 / 延迟）。
// 只读已有观测，不新增埋点——数据源就是 `~/.pure/observations/app.jsonl` 里
// 每轮 run 落盘的 ToolObservation，供 P3 的工具合并/外置决策有据可依。
//
// 口径纪律：老记录可能没有 toolCalls 字段（或格式损坏），这类 run 记进
// `runsMissingToolCallsData`，绝不能当成「这轮零次调用」摊薄占比与成功率。

import type { PromptObservation } from './promptObservability';

export interface ToolUsageEntry {
  toolName: string;
  calls: number;
  /** 占全部工具调用次数的百分比（0–100，一位小数）。 */
  sharePercent: number;
  successes: number;
  failures: number;
  /** 调用成功率百分比（0–100，一位小数）。 */
  successRatePercent: number;
  /** 仅对带有效 durationMs 的调用取均值；全缺省时 null（无数据 ≠ 0ms）。 */
  avgDurationMs: number | null;
  p95DurationMs: number | null;
  maxDurationMs: number | null;
  /** 失败调用里按 error.kind 归类的次数（观测只存 kind，不存原文）。 */
  errorKinds: Record<string, number>;
}

export interface ToolUsageSummary {
  /** 参与统计的 agent_run 轮数（在时间窗内且记录可读）。 */
  runs: number;
  /** 其中带 toolCalls 数组的轮数。 */
  runsWithToolCallsData: number;
  /** 缺 toolCalls 数组的轮数（历史/损坏记录，不计入零调用）。 */
  runsMissingToolCallsData: number;
  totalCalls: number;
  totalFailures: number;
  tools: ToolUsageEntry[];
}

export interface ToolUsageOptions {
  /** 只看 startedAt >= since 的记录（epoch ms）。 */
  since?: number;
  /** 只看 startedAt <= until 的记录（epoch ms）。 */
  until?: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

interface Accumulator {
  toolName: string;
  calls: number;
  successes: number;
  failures: number;
  durations: number[];
  errorKinds: Record<string, number>;
}

/**
 * 汇总工具调用面。纯函数：输入是 `parsePromptObservations` 的输出，
 * 没有时间窗口默认值，便于测试与脚本自己决定窗口。
 */
export function summarizeToolUsage(
  records: readonly PromptObservation[],
  options: ToolUsageOptions = {},
): ToolUsageSummary {
  const { since, until } = options;
  const byTool = new Map<string, Accumulator>();
  let runs = 0;
  let runsWithToolCallsData = 0;
  let runsMissingToolCallsData = 0;
  let totalCalls = 0;
  let totalFailures = 0;

  for (const record of records) {
    if (record.type !== 'agent_run') continue;
    const startedAt = (record as { startedAt?: unknown }).startedAt;
    if (since !== undefined || until !== undefined) {
      if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) continue;
      if (since !== undefined && startedAt < since) continue;
      if (until !== undefined && startedAt > until) continue;
    }
    runs += 1;

    const rawCalls = (record as { toolCalls?: unknown }).toolCalls;
    if (!Array.isArray(rawCalls)) {
      runsMissingToolCallsData += 1;
      continue;
    }
    runsWithToolCallsData += 1;

    for (const rawCall of rawCalls) {
      if (!rawCall || typeof rawCall !== 'object') continue;
      const call = rawCall as {
        toolName?: unknown;
        success?: unknown;
        durationMs?: unknown;
        error?: { kind?: unknown } | undefined;
      };
      if (typeof call.toolName !== 'string' || call.toolName.length === 0) continue;

      let acc = byTool.get(call.toolName);
      if (!acc) {
        acc = { toolName: call.toolName, calls: 0, successes: 0, failures: 0, durations: [], errorKinds: {} };
        byTool.set(call.toolName, acc);
      }
      acc.calls += 1;
      totalCalls += 1;
      if (call.success === true) {
        acc.successes += 1;
      } else {
        acc.failures += 1;
        totalFailures += 1;
        const kind = call.error?.kind;
        if (typeof kind === 'string' && kind.length > 0) {
          acc.errorKinds[kind] = (acc.errorKinds[kind] ?? 0) + 1;
        }
      }
      const duration = call.durationMs;
      if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
        acc.durations.push(duration);
      }
    }
  }

  const tools: ToolUsageEntry[] = [];
  for (const acc of byTool.values()) {
    const durations = acc.durations.slice().sort((a, b) => a - b);
    const sum = durations.reduce((total, d) => total + d, 0);
    tools.push({
      toolName: acc.toolName,
      calls: acc.calls,
      sharePercent: totalCalls > 0 ? round1((acc.calls / totalCalls) * 100) : 0,
      successes: acc.successes,
      failures: acc.failures,
      successRatePercent: acc.calls > 0 ? round1((acc.successes / acc.calls) * 100) : 0,
      avgDurationMs: durations.length > 0 ? Math.round(sum / durations.length) : null,
      p95DurationMs: durations.length > 0 ? Math.round(percentileSorted(durations, 0.95)) : null,
      maxDurationMs: durations.length > 0 ? Math.round(durations[durations.length - 1]) : null,
      errorKinds: acc.errorKinds,
    });
  }
  // 调用量降序；同量按名字稳定排序，避免报告随插入顺序抖动。
  tools.sort((a, b) => b.calls - a.calls || (a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0));

  return {
    runs,
    runsWithToolCallsData,
    runsMissingToolCallsData,
    totalCalls,
    totalFailures,
    tools,
  };
}

function formatErrorKinds(errorKinds: Record<string, number>): string {
  const entries = Object.entries(errorKinds).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return entries.length > 0 ? entries.map(([kind, count]) => `${kind}×${count}`).join(', ') : '—';
}

/** 渲染 Markdown 报告：直接贴进讨论/文档即可，不依赖终端宽度。 */
export function formatToolUsageReport(summary: ToolUsageSummary): string {
  const lines: string[] = [];
  lines.push('## 工具使用面统计');
  lines.push('');
  lines.push(
    `共 ${summary.totalCalls} 次调用（失败 ${summary.totalFailures} 次），覆盖 ${summary.runsWithToolCallsData} 轮有数据的 agent_run`,
  );
  if (summary.runsMissingToolCallsData > 0) {
    lines.push(`另有 ${summary.runsMissingToolCallsData} 轮缺少 toolCalls 字段（历史/损坏记录，未按零调用计入）`);
  }
  lines.push('');
  if (summary.tools.length === 0) {
    lines.push(summary.totalCalls === 0 ? '（没有可统计的工具调用）' : '（没有可用的工具名）');
    return lines.join('\n');
  }
  lines.push('| 工具 | 调用 | 占比 | 成功率 | 平均耗时(ms) | P95(ms) | 最大(ms) | 失败类型 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---|');
  for (const tool of summary.tools) {
    const avg = tool.avgDurationMs === null ? '—' : String(tool.avgDurationMs);
    const p95 = tool.p95DurationMs === null ? '—' : String(tool.p95DurationMs);
    const max = tool.maxDurationMs === null ? '—' : String(tool.maxDurationMs);
    lines.push(
      `| ${tool.toolName} | ${tool.calls} | ${tool.sharePercent.toFixed(1)}% | ${tool.successRatePercent.toFixed(1)}% (${tool.successes}/${tool.calls}) | ${avg} | ${p95} | ${max} | ${formatErrorKinds(tool.errorKinds)} |`,
    );
  }
  return lines.join('\n');
}

export function formatToolUsageJson(summary: ToolUsageSummary): string {
  return JSON.stringify(summary, null, 2);
}
