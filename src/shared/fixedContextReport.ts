// src/shared/fixedContextReport.ts
// 阶段 0 固定上下文基线聚合（纯函数，无 IO）。
//
// 为什么按「请求」而不是按「会话」聚合：固定上下文（system/tools/history/
// 注入块）按每发请求计费，会话总账会把长会话多轮请求摊成均值，看不出
// 单发固定成本。这里读标准观测记录，输出：
//   - 分段估算均值（system_core/conventions/environment/memory/adaptive/
//     task_context/tools/history/tool_result/reasoning）；
//   - 真实 usage 的缓存读写与费用（unknown provider 明示未定价，不按 0 比较）；
//   - 相邻请求间隔分布与 > TTL 占比（TTL 为显式输入，不猜 provider TTL）；
//   - chat/work 分开统计，避免闲聊稀释任务收益。

import type { AgentRunObservation, PromptObservation } from './promptObservability';
import type { RequestTokenComposition, TokenUsage } from './types';
import { estimateCostUsd, isPriceKnown } from './usage';

export interface FixedContextReportOptions {
  /** 判定间隔是否超过缓存 TTL 的阈值；默认 300 秒（Anthropic ephemeral）。
   *  0 表示不计算超阈值占比，只输出间隔分布。 */
  ttlSeconds?: number;
  /** 只统计 startedAt >= now - sinceDays * 86400000 的记录。 */
  sinceDays?: number;
  now?: number;
}

export interface FixedContextRequestRow {
  sessionId?: string;
  traceId: string;
  provider?: string;
  model?: string;
  contextMode: string;
  requestIndex: number;
  timestamp?: number;
  intervalS?: number;
  composition: RequestTokenComposition;
  usage?: TokenUsage;
  costUsd?: number;
  costPriced: boolean;
}

export interface FixedContextModeSummary {
  runs: number;
  requests: number;
  requestsWithUsage: number;
  avgPromptTokens: number | null;
  avgCompletionTokens: number | null;
  avgSystemCore: number | null;
  avgToolSchema: number | null;
  avgHistory: number | null;
  avgFixedContextTotal: number | null;
  avgCostUsd: number | null;
  unpricedRequests: number;
}

export interface FixedContextSummary {
  runs: number;
  requests: number;
  coverage: {
    requestsWithUsage: number;
    requestsWithTimestamp: number;
    requestsWithFixedContext: number;
    requestsWithCost: number;
    unpricedRequests: number;
  };
  averages: {
    systemCore: number | null;
    conventions: number | null;
    environment: number | null;
    memory: number | null;
    adaptive: number | null;
    taskContext: number | null;
    fixedContextTotal: number | null;
    toolSchema: number | null;
    history: number | null;
    toolResult: number | null;
    reasoning: number | null;
    estimatedInput: number | null;
    actualPrompt: number | null;
    actualCompletion: number | null;
  };
  tokens: {
    promptTokens: number;
    completionTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    cacheCreationTokens: number;
    cacheCreationRequestCount: number;
  };
  cache: {
    hitRatePct: number | null;
    readWriteHitRatePct: number | null;
  };
  cost: {
    totalUsd: number;
    pricedRequests: number;
    unpricedRequests: number;
  };
  toolSharePct: number | null;
  intervals: {
    ttlSeconds: number;
    samples: number;
    avgS: number | null;
    medianS: number | null;
    p90S: number | null;
    overTtlCount: number;
    overTtlSharePct: number | null;
  };
  byMode: Record<string, FixedContextModeSummary>;
  decisionGate: {
    cacheReadSharePct: number | null;
    overTtlSharePct: number | null;
    phase1CanSkip: boolean | null;
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function fixedTotal(comp: RequestTokenComposition): number | null {
  const fc = comp.fixedContext;
  if (!fc) return null;
  return fc.systemCore + fc.conventions + fc.environment + fc.memory + fc.adaptive + fc.taskContext;
}

/** 把观测记录摊平成逐请求行，并按会话时间戳补算 intervalSincePrevS。 */
export function collectFixedContextRows(
  records: readonly PromptObservation[],
  options: FixedContextReportOptions = {},
): FixedContextRequestRow[] {
  const now = options.now ?? Date.now();
  const cutoff = options.sinceDays === undefined ? undefined : now - options.sinceDays * 24 * 60 * 60 * 1000;
  const rows: FixedContextRequestRow[] = [];
  for (const record of records) {
    if (record.type !== 'agent_run') continue;
    if (cutoff !== undefined && record.startedAt < cutoff) continue;
    for (const composition of record.requestCompositions ?? []) {
      const usage = composition.usage;
      const provider = record.provider;
      const priced = !!usage && !!provider && isPriceKnown(provider);
      rows.push({
        sessionId: record.sessionId,
        traceId: record.traceId,
        provider,
        model: record.model,
        contextMode: record.contextMode ?? 'unknown',
        requestIndex: composition.requestIndex,
        timestamp: composition.timestamp,
        intervalS: composition.intervalSincePrevS,
        composition,
        usage,
        costUsd: composition.costUsd ?? (priced ? estimateCostUsd(usage, provider!) : undefined),
        costPriced: priced,
      });
    }
  }
  // 会话内按时间排序补间隔：同一引擎内已带 intervalSincePrevS 的保留；
  // 跨 run / 跨进程缺失的用相邻 timestamp 差值补齐。旧记录无 timestamp 不计。
  const bySession = new Map<string, FixedContextRequestRow[]>();
  for (const row of rows) {
    if (!row.timestamp) continue;
    const key = row.sessionId ?? `trace:${row.traceId}`;
    const list = bySession.get(key) ?? [];
    list.push(row);
    bySession.set(key, list);
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    let prev: number | undefined;
    for (const row of list) {
      if (row.intervalS === undefined && prev !== undefined && row.timestamp! >= prev) {
        row.intervalS = round3((row.timestamp! - prev) / 1000);
      }
      prev = row.timestamp;
    }
  }
  return rows;
}

function summarizeMode(rows: FixedContextRequestRow[], runs: Set<string>, unpricedRequests: number): FixedContextModeSummary {
  const usageRows = rows.filter((row) => row.usage);
  const withFixed = rows.filter((row) => row.composition.fixedContext);
  const pricedCosts = rows.filter((row) => row.costPriced && row.costUsd !== undefined).map((row) => row.costUsd!);
  return {
    runs: runs.size,
    requests: rows.length,
    requestsWithUsage: usageRows.length,
    avgPromptTokens: mean(usageRows.map((row) => row.usage!.promptTokens ?? 0)),
    avgCompletionTokens: mean(usageRows.map((row) => row.usage!.completionTokens ?? 0)),
    avgSystemCore: mean(withFixed.map((row) => row.composition.fixedContext!.systemCore)),
    avgToolSchema: mean(rows.map((row) => row.composition.toolSchemaTokens)),
    avgHistory: mean(rows.map((row) => row.composition.historyTokens)),
    avgFixedContextTotal: mean(withFixed.map((row) => fixedTotal(row.composition) ?? 0)),
    avgCostUsd: mean(pricedCosts),
    unpricedRequests,
  };
}

/** 汇总阶段 0 基线。所有分段 token 均为估算，usage/费用口径来自真实上报。 */
export function summarizeFixedContext(
  records: readonly PromptObservation[],
  options: FixedContextReportOptions = {},
): FixedContextSummary {
  const ttlSeconds = options.ttlSeconds ?? 300;
  const rows = collectFixedContextRows(records, options);
  const runs = records.filter((record): record is AgentRunObservation => {
    if (record.type !== 'agent_run') return false;
    if (options.sinceDays === undefined) return true;
    return record.startedAt >= (options.now ?? Date.now()) - options.sinceDays * 24 * 60 * 60 * 1000;
  });

  const usageRows = rows.filter((row) => row.usage);
  const fixedRows = rows.filter((row) => row.composition.fixedContext);
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let cacheCreationTokens = 0;
  let cacheCreationRequestCount = 0;
  for (const row of usageRows) {
    const usage = row.usage!;
    promptTokens += usage.promptTokens ?? 0;
    completionTokens += usage.completionTokens ?? 0;
    cacheHitTokens += usage.cacheHitTokens ?? 0;
    cacheMissTokens += usage.cacheMissTokens ?? 0;
    if (usage.cacheCreationTokens !== undefined) {
      cacheCreationTokens += usage.cacheCreationTokens;
      cacheCreationRequestCount += 1;
    }
  }
  const cacheDenominator = cacheHitTokens + cacheMissTokens;
  const hitRatePct = cacheDenominator > 0 ? round1((cacheHitTokens / cacheDenominator) * 100) : null;
  const readWriteDenominator = cacheHitTokens + cacheCreationTokens;
  // 真机判例（2026-12-31 CLI 新会话）：OpenAI 兼容端点会显式上报
  // cacheCreationTokens=0 且 miss 很大。若只看「字段存在」就把
  // hit/(hit+creation) 当成读/写口径，会得到 100% 并误触发「阶段 1 可跳过」。
  // 只有确实发生缓存写入（creation > 0）时读/写拆分才有意义；否则回退 hit/miss。
  const readWriteHitRatePct = cacheCreationRequestCount > 0 && cacheCreationTokens > 0 && readWriteDenominator > 0
    ? round1((cacheHitTokens / readWriteDenominator) * 100)
    : null;

  const pricedCosts = rows.filter((row) => row.costPriced && row.costUsd !== undefined).map((row) => row.costUsd!);
  const pricedRequests = rows.filter((row) => row.costPriced).length;
  const unpricedRequests = rows.length - pricedRequests;
  const totalCostUsd = pricedCosts.reduce((sum, value) => sum + value, 0);
  // 单发费用常在 1e-5～1e-3 美元量级，按 6 位小数保留，避免小任务被四舍五入成 0。
  const totalCostUsdRounded = Math.round(totalCostUsd * 1e6) / 1e6;

  const estimatedInputs = rows.map((row) => row.composition.estimatedInputTokens);
  const avgEstimatedInput = mean(estimatedInputs);
  const avgToolSchema = mean(rows.map((row) => row.composition.toolSchemaTokens));
  const toolSharePct = avgEstimatedInput !== null && avgEstimatedInput > 0 && avgToolSchema !== null
    ? round1((avgToolSchema / avgEstimatedInput) * 100)
    : null;

  const intervals = rows
    .map((row) => row.intervalS)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  const overTtlCount = ttlSeconds > 0
    ? intervals.filter((value) => value > ttlSeconds).length
    : 0;
  const overTtlSharePct = ttlSeconds > 0 && intervals.length > 0
    ? round1((overTtlCount / intervals.length) * 100)
    : null;
  const cacheReadSharePct = readWriteHitRatePct ?? hitRatePct;
  const phase1CanSkip = cacheReadSharePct !== null && overTtlSharePct !== null
    ? cacheReadSharePct > 80 && overTtlSharePct < 5
    : null;

  const byMode: Record<string, FixedContextModeSummary> = {};
  for (const mode of ['work', 'chat', 'unknown']) {
    const modeRows = rows.filter((row) => row.contextMode === mode);
    if (modeRows.length === 0) continue;
    const modeRuns = new Set(modeRows.map((row) => row.traceId));
    byMode[mode] = summarizeMode(modeRows, modeRuns, modeRows.length - modeRows.filter((row) => row.costPriced).length);
  }

  const averageOfFixed = (select: (fc: NonNullable<RequestTokenComposition['fixedContext']>) => number): number | null =>
    mean(fixedRows.map((row) => select(row.composition.fixedContext!)));

  return {
    runs: runs.length,
    requests: rows.length,
    coverage: {
      requestsWithUsage: usageRows.length,
      requestsWithTimestamp: rows.filter((row) => row.timestamp !== undefined).length,
      requestsWithFixedContext: fixedRows.length,
      requestsWithCost: pricedRequests,
      unpricedRequests,
    },
    averages: {
      systemCore: averageOfFixed((fc) => fc.systemCore),
      conventions: averageOfFixed((fc) => fc.conventions),
      environment: averageOfFixed((fc) => fc.environment),
      memory: averageOfFixed((fc) => fc.memory),
      adaptive: averageOfFixed((fc) => fc.adaptive),
      taskContext: averageOfFixed((fc) => fc.taskContext),
      fixedContextTotal: mean(fixedRows.map((row) => fixedTotal(row.composition) ?? 0)),
      toolSchema: avgToolSchema,
      history: mean(rows.map((row) => row.composition.historyTokens)),
      toolResult: mean(rows.map((row) => row.composition.toolResultTokens)),
      reasoning: mean(rows.map((row) => row.composition.reasoningTokens)),
      estimatedInput: avgEstimatedInput,
      actualPrompt: mean(usageRows.map((row) => row.usage!.promptTokens ?? 0)),
      actualCompletion: mean(usageRows.map((row) => row.usage!.completionTokens ?? 0)),
    },
    tokens: {
      promptTokens,
      completionTokens,
      cacheHitTokens,
      cacheMissTokens,
      cacheCreationTokens,
      cacheCreationRequestCount,
    },
    cache: { hitRatePct, readWriteHitRatePct },
    cost: { totalUsd: totalCostUsdRounded, pricedRequests, unpricedRequests },
    toolSharePct,
    intervals: {
      ttlSeconds,
      samples: intervals.length,
      avgS: intervals.length > 0 ? round1(mean(intervals) ?? 0) : null,
      medianS: percentile(intervals, 50),
      p90S: percentile(intervals, 90),
      overTtlCount,
      overTtlSharePct,
    },
    byMode,
    decisionGate: { cacheReadSharePct, overTtlSharePct, phase1CanSkip },
  };
}

function fmtNum(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return Math.round(value).toLocaleString('en-US');
}

function fmtDec(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined) return '—';
  return value.toFixed(digits);
}

/** Markdown 报告（CLI 默认输出）。 */
export function formatFixedContextReport(summary: FixedContextSummary): string {
  const a = summary.averages;
  const lines: string[] = [];
  lines.push('# 固定上下文基线（阶段 0）');
  lines.push('');
  lines.push(`- agent_run：${summary.runs}；请求：${summary.requests}（有 usage ${summary.coverage.requestsWithUsage} / 有固定分段 ${summary.coverage.requestsWithFixedContext} / 有 timestamp ${summary.coverage.requestsWithTimestamp}）`);
  lines.push(`- 分段 token 为 CJK-aware 估算；总输入、输出、缓存读写来自 provider usage。`);
  lines.push('');
  lines.push('## 分段均值（每发请求估算 token）');
  lines.push('| 段 | token |');
  lines.push('|---|---:|');
  lines.push(`| system_core | ${fmtNum(a.systemCore)} |`);
  lines.push(`| conventions | ${fmtNum(a.conventions)} |`);
  lines.push(`| environment | ${fmtNum(a.environment)} |`);
  lines.push(`| memory | ${fmtNum(a.memory)} |`);
  lines.push(`| adaptive | ${fmtNum(a.adaptive)} |`);
  lines.push(`| task_context | ${fmtNum(a.taskContext)} |`);
  lines.push(`| 固定上下文合计 | ${fmtNum(a.fixedContextTotal)} |`);
  lines.push(`| tools schema | ${fmtNum(a.toolSchema)} |`);
  lines.push(`| history | ${fmtNum(a.history)} |`);
  lines.push(`| tool_result | ${fmtNum(a.toolResult)} |`);
  lines.push(`| reasoning 历史 | ${fmtNum(a.reasoning)} |`);
  lines.push(`| 估算输入合计 | ${fmtNum(a.estimatedInput)} |`);
  lines.push(`| 实际 prompt（usage） | ${fmtNum(a.actualPrompt)} |`);
  lines.push(`| 实际输出（usage） | ${fmtNum(a.actualCompletion)} |`);
  lines.push('');
  lines.push(`- tools schema 占估算输入：${fmtDec(summary.toolSharePct)}%`);
  lines.push(`- 实际 usage 合计：prompt ${summary.tokens.promptTokens.toLocaleString('en-US')} / completion ${summary.tokens.completionTokens.toLocaleString('en-US')}`);
  lines.push(`- 缓存：hit ${summary.tokens.cacheHitTokens.toLocaleString('en-US')} / miss ${summary.tokens.cacheMissTokens.toLocaleString('en-US')}；读命中率 ${fmtDec(summary.cache.hitRatePct)}%；读/写口径命中率 ${fmtDec(summary.cache.readWriteHitRatePct)}%（${summary.tokens.cacheCreationRequestCount} 发上报 cache_creation）`);
  lines.push(`- 费用：$${summary.cost.totalUsd.toFixed(4)}（有价目 ${summary.cost.pricedRequests} 发 / 未定价 ${summary.cost.unpricedRequests} 发；未定价不参与费用门）`);
  lines.push('');
  lines.push(`## 请求间隔（TTL 阈值 ${summary.intervals.ttlSeconds}s）`);
  lines.push(`- 样本 ${summary.intervals.samples}；平均 ${fmtDec(summary.intervals.avgS)}s；中位 ${fmtDec(summary.intervals.medianS)}s；P90 ${fmtDec(summary.intervals.p90S)}s`);
  lines.push(`- 超过阈值：${summary.intervals.overTtlCount} 发（${fmtDec(summary.intervals.overTtlSharePct)}%）`);
  if (summary.intervals.ttlSeconds === 300) {
    lines.push('- 说明：300s 只对 Anthropic 协议显式 ephemeral 生效；OpenAI 协议主力端点 TTL 不公开，间隔分布供参考，不可当成端点真实 TTL 结论。');
  }
  lines.push('');
  lines.push('## 按档位');
  lines.push('| mode | runs | requests | avg prompt | avg completion | avg system_core | avg tools | avg history | avg fixed | avg cost USD | unpriced |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [mode, value] of Object.entries(summary.byMode)) {
    lines.push(`| ${mode} | ${value.runs} | ${value.requests} | ${fmtNum(value.avgPromptTokens)} | ${fmtNum(value.avgCompletionTokens)} | ${fmtNum(value.avgSystemCore)} | ${fmtNum(value.avgToolSchema)} | ${fmtNum(value.avgHistory)} | ${fmtNum(value.avgFixedContextTotal)} | ${value.avgCostUsd === null ? '—' : `$${value.avgCostUsd.toFixed(4)}`} | ${value.unpricedRequests} |`);
  }
  lines.push('');
  lines.push('## 决策门');
  lines.push(`- 缓存命中（读/写口径或 hit/miss 口径）：${fmtDec(summary.decisionGate.cacheReadSharePct)}%；间隔 > TTL：${fmtDec(summary.decisionGate.overTtlSharePct)}%`);
  lines.push(`- 阶段 1 可跳过判定：${summary.decisionGate.phase1CanSkip === null ? '数据不足（缺少缓存或间隔字段）' : summary.decisionGate.phase1CanSkip ? '是（命中率 > 80% 且间隔超出 < 5%）' : '否（需继续阶段 1 缓存验证）'}`);
  return lines.join('\n');
}

export function formatFixedContextJson(summary: FixedContextSummary): string {
  return JSON.stringify(summary, null, 2);
}
