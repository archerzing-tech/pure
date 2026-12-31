import { describe, expect, it } from 'bun:test';
import type { AgentRunObservation, PromptObservation } from '../promptObservability';
import type { RequestTokenComposition } from '../types';
import {
  collectFixedContextRows,
  formatFixedContextReport,
  summarizeFixedContext,
} from '../fixedContextReport';

function composition(overrides: Partial<RequestTokenComposition> = {}): RequestTokenComposition {
  return {
    requestIndex: 1,
    systemTokens: 500,
    toolSchemaTokens: 250,
    historyTokens: 100,
    toolResultTokens: 0,
    reasoningTokens: 0,
    estimatedInputTokens: 850,
    fixedContext: {
      systemCore: 500,
      conventions: 100,
      environment: 50,
      memory: 80,
      adaptive: 20,
      taskContext: 50,
      estimated: true,
    },
    toolCount: 5,
    messageCount: 2,
    ...overrides,
  };
}

function run(overrides: Partial<AgentRunObservation> & { traceId: string }): AgentRunObservation {
  return {
    type: 'agent_run',
    sessionId: 's1',
    startedAt: 1_000,
    provider: 'deepseek-openai',
    eventCounts: {},
    toolCalls: [],
    reasoningChars: 0,
    outputChars: 0,
    ...overrides,
  };
}

describe('fixedContextReport（阶段 0 基线聚合）', () => {
  it('按会话 timestamp 补算跨 run 请求间隔，并保留已有 intervalSincePrevS', () => {
    const records: PromptObservation[] = [
      run({
        traceId: 'r1',
        contextMode: 'work',
        requestCompositions: [
          composition({
            requestIndex: 1,
            timestamp: 10_000,
            usage: { promptTokens: 1000, completionTokens: 100, cacheHitTokens: 0, cacheMissTokens: 1000 },
          }),
          composition({
            requestIndex: 2,
            timestamp: 12_000,
            usage: { promptTokens: 1000, completionTokens: 100, cacheHitTokens: 1000, cacheMissTokens: 0 },
          }),
        ],
      }),
      run({
        traceId: 'r2',
        startedAt: 400_000,
        contextMode: 'work',
        requestCompositions: [
          composition({
            requestIndex: 1,
            timestamp: 412_000,
            usage: { promptTokens: 1000, completionTokens: 100, cacheHitTokens: 1000, cacheMissTokens: 0 },
          }),
        ],
      }),
      run({
        traceId: 'r-chat',
        startedAt: 420_000,
        contextMode: 'chat',
        requestCompositions: [
          composition({
            requestIndex: 1,
            timestamp: 421_000,
            fixedContext: undefined,
            systemTokens: 200,
            toolSchemaTokens: 0,
            estimatedInputTokens: 250,
            usage: { promptTokens: 250, completionTokens: 20 },
          }),
        ],
      }),
    ];
    const rows = collectFixedContextRows(records, { now: 500_000 });
    expect(rows).toHaveLength(4);
    expect(rows[0]!.intervalS).toBeUndefined();
    expect(rows[1]!.intervalS).toBe(2);
    expect(rows[2]!.intervalS).toBe(400);
    const summary = summarizeFixedContext(records, { ttlSeconds: 300, now: 500_000 });
    expect(summary.requests).toBe(4);
    expect(summary.coverage.requestsWithFixedContext).toBe(3);
    expect(summary.intervals.samples).toBe(3);
    expect(summary.intervals.overTtlCount).toBe(1);
    expect(summary.intervals.overTtlSharePct).toBe(33.3);
    // work 与 chat 分开统计：闲聊不稀释任务均值。
    expect(summary.byMode.work?.requests).toBe(3);
    expect(summary.byMode.chat?.requests).toBe(1);
    expect(summary.byMode.work?.avgToolSchema).toBe(250);
    expect(summary.byMode.chat?.avgToolSchema).toBe(0);
  });

  it('缓存读写、费用、tools 占比与决策门按真实 usage/已定价口径汇总', () => {
    const records: PromptObservation[] = [
      run({
        traceId: 'r1',
        contextMode: 'work',
        requestCompositions: [
          composition({
            requestIndex: 1,
            timestamp: 10_000,
            intervalSincePrevS: 1,
            usage: {
              promptTokens: 1000,
              completionTokens: 100,
              cacheHitTokens: 900,
              cacheMissTokens: 100,
              cacheCreationTokens: 100,
            },
          }),
        ],
      }),
      run({
        traceId: 'r-unpriced',
        startedAt: 20_000,
        provider: 'mystery-provider',
        contextMode: 'work',
        requestCompositions: [
          composition({
            requestIndex: 1,
            timestamp: 21_000,
            intervalSincePrevS: 0,
            usage: { promptTokens: 500, completionTokens: 50 },
          }),
        ],
      }),
    ];
    const summary = summarizeFixedContext(records, { ttlSeconds: 300, now: 100_000 });
    expect(summary.tokens.cacheHitTokens).toBe(900);
    expect(summary.tokens.cacheCreationTokens).toBe(100);
    expect(summary.cache.hitRatePct).toBe(90);
    expect(summary.cache.readWriteHitRatePct).toBe(90);
    expect(summary.cost.pricedRequests).toBe(1);
    expect(summary.cost.unpricedRequests).toBe(1);
    expect(summary.cost.totalUsd).toBeGreaterThan(0);
    // tools 250 / estimatedInput 850
    expect(summary.toolSharePct).toBe(29.4);
    expect(summary.averages.systemCore).toBe(500);
    expect(summary.averages.conventions).toBe(100);
    expect(summary.decisionGate.cacheReadSharePct).toBe(90);
    expect(summary.decisionGate.overTtlSharePct).toBe(0);
    expect(summary.decisionGate.phase1CanSkip).toBe(true);
    const text = formatFixedContextReport(summary);
    expect(text).toContain('固定上下文基线（阶段 0）');
    expect(text).toContain('tools schema 占估算输入');
    expect(text).toContain('决策门');
  });

  it('cache_creation 全为 0 时不伪造读写口径命中率，决策门回退 hit/miss', () => {
    const records: PromptObservation[] = [
      run({
        traceId: 'r-zero-write',
        contextMode: 'work',
        requestCompositions: [
          composition({
            requestIndex: 1,
            timestamp: 10_000,
            usage: {
              promptTokens: 1000,
              completionTokens: 100,
              cacheHitTokens: 25,
              cacheMissTokens: 975,
              cacheCreationTokens: 0,
            },
          }),
          composition({
            requestIndex: 2,
            timestamp: 11_000,
            usage: {
              promptTokens: 1000,
              completionTokens: 100,
              cacheHitTokens: 25,
              cacheMissTokens: 975,
              cacheCreationTokens: 0,
            },
          }),
        ],
      }),
    ];
    const summary = summarizeFixedContext(records, { ttlSeconds: 300, now: 100_000 });
    expect(summary.tokens.cacheCreationRequestCount).toBe(2);
    expect(summary.cache.readWriteHitRatePct).toBeNull();
    expect(summary.cache.hitRatePct).toBe(2.5);
    expect(summary.decisionGate.cacheReadSharePct).toBe(2.5);
    expect(summary.decisionGate.phase1CanSkip).toBe(false);
  });

  it('sinceDays 过滤旧 run，缺 timestamp 的记录不进入间隔样本', () => {
    const now = 10 * 24 * 60 * 60 * 1000;
    const records: PromptObservation[] = [
      run({
        traceId: 'old',
        startedAt: 1,
        requestCompositions: [composition({ requestIndex: 1, timestamp: 1, intervalSincePrevS: 1 })],
      }),
      run({
        traceId: 'new',
        startedAt: now - 1000,
        requestCompositions: [composition({ requestIndex: 1 })],
      }),
    ];
    const summary = summarizeFixedContext(records, { sinceDays: 7, now });
    expect(summary.runs).toBe(1);
    expect(summary.requests).toBe(1);
    expect(summary.intervals.samples).toBe(0);
    expect(summary.coverage.requestsWithTimestamp).toBe(0);
  });
});
