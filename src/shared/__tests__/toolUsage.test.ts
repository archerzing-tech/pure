// src/shared/__tests__/toolUsage.test.ts
// P0-3：标准 app.jsonl → 工具使用面聚合（次数 / 占比 / 成功率 / 延迟）。

import { describe, expect, it } from 'bun:test';
import { parsePromptObservations } from '../promptObservability';
import { formatToolUsageJson, formatToolUsageReport, summarizeToolUsage } from '../toolUsage';

function agentRunLine(input: {
  traceId: string;
  startedAt: number;
  toolCalls?: unknown;
}): string {
  const record: Record<string, unknown> = {
    type: 'agent_run',
    traceId: input.traceId,
    startedAt: input.startedAt,
    eventCounts: {},
    toolCalls: input.toolCalls,
    reasoningChars: 0,
    outputChars: 0,
  };
  if (input.toolCalls === undefined) delete record.toolCalls;
  return JSON.stringify(record);
}

const SAMPLE_JSONL = [
  JSON.stringify({ type: 'prompt_assembly', traceId: 'p1', timestamp: 1, promptVersion: 'v', system: { chars: 1, hash: 'a' }, budget: {} }),
  agentRunLine({
    traceId: 'r1',
    startedAt: 1_000,
    toolCalls: [
      { toolName: 'read_file', success: true, durationMs: 10 },
      { toolName: 'read_file', success: true, durationMs: 20 },
      { toolName: 'read_file', success: false, durationMs: 30, error: { kind: 'not_found', hash: 'x', chars: 3 } },
      { toolName: 'execute_command', success: true, durationMs: 100 },
    ],
  }),
  'not json at all',
  agentRunLine({
    traceId: 'r2',
    startedAt: 2_000,
    toolCalls: [
      { toolName: 'read_file', success: true, durationMs: 40 },
      { toolName: 'execute_command', success: false, durationMs: 500, error: { kind: 'timeout', hash: 'y', chars: 4 } },
      { toolName: 'web_search', success: true, durationMs: 50 },
    ],
  }),
  // 历史/损坏记录：缺 toolCalls 字段不能当成「零调用」拉低占比。
  agentRunLine({ traceId: 'r3', startedAt: 3_000 }),
].join('\n');

describe('summarizeToolUsage — app.jsonl 工具使用面', () => {
  it('聚合调用次数、占比、成功率与延迟，忽略非 agent_run 与坏行', () => {
    const records = parsePromptObservations(SAMPLE_JSONL);
    const summary = summarizeToolUsage(records);

    expect(summary.runs).toBe(3);
    expect(summary.runsWithToolCallsData).toBe(2);
    expect(summary.runsMissingToolCallsData).toBe(1);
    expect(summary.totalCalls).toBe(7);
    expect(summary.totalFailures).toBe(2);

    expect(summary.tools.map((t) => t.toolName)).toEqual(['read_file', 'execute_command', 'web_search']);
    const readFile = summary.tools[0];
    expect(readFile.calls).toBe(4);
    expect(readFile.sharePercent).toBeCloseTo(57.1, 1);
    expect(readFile.successes).toBe(3);
    expect(readFile.failures).toBe(1);
    expect(readFile.successRatePercent).toBe(75);
    expect(readFile.avgDurationMs).toBe(25);
    expect(readFile.p95DurationMs).toBe(40);
    expect(readFile.maxDurationMs).toBe(40);
    expect(readFile.errorKinds).toEqual({ not_found: 1 });

    const exec = summary.tools[1];
    expect(exec.calls).toBe(2);
    expect(exec.successRatePercent).toBe(50);
    expect(exec.avgDurationMs).toBe(300);
    expect(exec.p95DurationMs).toBe(500);
    expect(exec.errorKinds).toEqual({ timeout: 1 });
  });

  it('无 durationMs 时延迟为 null（无数据），不拿 0ms 冒充', () => {
    const records = parsePromptObservations([
      agentRunLine({
        traceId: 'r1',
        startedAt: 10,
        toolCalls: [{ toolName: 'write_file', success: true }],
      }),
    ].join('\n'));
    const summary = summarizeToolUsage(records);
    expect(summary.tools[0]).toMatchObject({
      toolName: 'write_file',
      calls: 1,
      sharePercent: 100,
      successRatePercent: 100,
      avgDurationMs: null,
      p95DurationMs: null,
      maxDurationMs: null,
    });
  });

  it('时间窗按 run.startedAt 过滤', () => {
    const records = parsePromptObservations(SAMPLE_JSONL);
    const summary = summarizeToolUsage(records, { since: 1_500 });
    expect(summary.runs).toBe(2);
    expect(summary.totalCalls).toBe(3);
    expect(summary.tools.map((t) => t.toolName)).toEqual(['execute_command', 'read_file', 'web_search']);
  });

  it('空记录与无 agent_run 不产生 NaN/除零', () => {
    const summary = summarizeToolUsage(parsePromptObservations(''));
    expect(summary).toEqual({
      runs: 0,
      runsWithToolCallsData: 0,
      runsMissingToolCallsData: 0,
      totalCalls: 0,
      totalFailures: 0,
      tools: [],
    });
    const report = formatToolUsageReport(summary);
    expect(report).toContain('共 0 次调用');
    expect(report).toContain('没有可统计的工具调用');
    expect(report).not.toContain('NaN');
  });
});

describe('工具使用面报告导出', () => {
  it('Markdown 报告含表头、占比/成功率与失败类型，并披露缺失轮数', () => {
    const summary = summarizeToolUsage(parsePromptObservations(SAMPLE_JSONL));
    const report = formatToolUsageReport(summary);
    expect(report).toContain('## 工具使用面统计');
    expect(report).toContain('共 7 次调用（失败 2 次），覆盖 2 轮有数据的 agent_run');
    expect(report).toContain('另有 1 轮缺少 toolCalls 字段');
    expect(report).toContain('| 工具 | 调用 | 占比 | 成功率 | 平均耗时(ms) | P95(ms) | 最大(ms) | 失败类型 |');
    expect(report).toContain('| read_file | 4 | 57.1% | 75.0% (3/4) | 25 | 40 | 40 | not_found×1 |');
    expect(report).toContain('| execute_command | 2 | 28.6% | 50.0% (1/2) | 300 | 500 | 500 | timeout×1 |');
    expect(report).toContain('| web_search | 1 | 14.3% | 100.0% (1/1) | 50 | 50 | 50 | — |');
  });

  it('JSON 导出可回解析且与摘要一致', () => {
    const summary = summarizeToolUsage(parsePromptObservations(SAMPLE_JSONL));
    expect(JSON.parse(formatToolUsageJson(summary))).toEqual(summary);
  });
});
