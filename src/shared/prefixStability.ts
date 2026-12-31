// src/shared/prefixStability.ts
// P1-2 稳定前缀观测聚合：读标准观测记录，按会话统计相邻回合之间稳定前缀
// （system + 常驻工具清单）的断裂次数，并区分：
//   - 档位切换（chat↔work）造成的断裂：说明消耗了一次前缀缓存；
//   - 同档位内的断裂：常驻 system/工具描述变了；
//   - 仅尾部追加（deferred 工具经 discover_tools 激活）：既有前缀未动，
//     只多出新工具 token，不算前缀断裂。
// 缺失 prefix 字段的旧记录按「无数据」处理，不计入断裂也不按零摊薄。

import type { AgentRunObservation, PrefixObservation, PromptObservation } from './promptObservability';

export interface PrefixStabilitySessionSummary {
  sessionId: string;
  runs: number;
  transitions: number;
  prefixBreaks: number;
  modeSwitchBreaks: number;
  tailOnlyChanges: number;
}

export interface PrefixStabilityOptions {
  /** 判定相邻回合间隔是否超过缓存 TTL 的阈值；默认 300 秒（Anthropic
   *  ephemeral）。0 表示只输出间隔分布，不算超阈值占比。 */
  ttlSeconds?: number;
}

export interface PrefixStabilitySummary {
  runs: number;
  runsWithPrefixData: number;
  runsMissingPrefixData: number;
  transitions: number;
  prefixBreaks: number;
  prefixKept: number;
  tailOnlyChanges: number;
  modeSwitchTransitions: number;
  modeSwitchBreaks: number;
  chatRuns: number;
  workRuns: number;
  unknownModeRuns: number;
  sessions: PrefixStabilitySessionSummary[];
  /** 阶段 1：相邻回合间隔分布（同会话按 startedAt 排序）。 */
  intervals: {
    ttlSeconds: number;
    samples: number;
    avgS: number | null;
    medianS: number | null;
    p90S: number | null;
    overTtlCount: number;
    overTtlSharePct: number | null;
  };
  /** 阶段 1：静态机器环境指纹一致性（跨会话/重启归一化的观测面）。 */
  environment: {
    recorded: number;
    distinctHashes: number;
    consistent: boolean | null;
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

interface IndexedRun {
  run: AgentRunObservation;
  index: number;
}

function isAgentRun(record: PromptObservation): record is AgentRunObservation {
  return record.type === 'agent_run';
}

function hasPrefix(run: AgentRunObservation): run is AgentRunObservation & { prefix: PrefixObservation } {
  return !!run.prefix;
}

export function summarizePrefixStability(
  records: readonly PromptObservation[],
  options: PrefixStabilityOptions = {},
): PrefixStabilitySummary {
  const ttlSeconds = options.ttlSeconds ?? 300;
  const runs = records.filter(isAgentRun);
  const bySession = new Map<string, IndexedRun[]>();
  const environmentHashes = new Set<string>();
  let environmentRecorded = 0;
  const intervals: number[] = [];
  const summary: PrefixStabilitySummary = {
    runs: runs.length,
    runsWithPrefixData: 0,
    runsMissingPrefixData: 0,
    transitions: 0,
    prefixBreaks: 0,
    prefixKept: 0,
    tailOnlyChanges: 0,
    modeSwitchTransitions: 0,
    modeSwitchBreaks: 0,
    chatRuns: 0,
    workRuns: 0,
    unknownModeRuns: 0,
    sessions: [],
    intervals: {
      ttlSeconds,
      samples: 0,
      avgS: null,
      medianS: null,
      p90S: null,
      overTtlCount: 0,
      overTtlSharePct: null,
    },
    environment: { recorded: 0, distinctHashes: 0, consistent: null },
  };
  runs.forEach((run, index) => {
    if (run.prefix) summary.runsWithPrefixData++;
    else summary.runsMissingPrefixData++;
    if (run.prefix?.environmentHash) {
      environmentRecorded++;
      environmentHashes.add(run.prefix.environmentHash);
    }
    if (run.contextMode === 'chat') summary.chatRuns++;
    else if (run.contextMode === 'work') summary.workRuns++;
    else summary.unknownModeRuns++;
    const key = run.sessionId ?? '(unknown)';
    const list = bySession.get(key);
    if (list) list.push({ run, index });
    else bySession.set(key, [{ run, index }]);
  });

  for (const [sessionId, list] of bySession) {
    list.sort((a, b) => a.run.startedAt - b.run.startedAt || a.index - b.index);
    const session: PrefixStabilitySessionSummary = {
      sessionId,
      runs: list.length,
      transitions: 0,
      prefixBreaks: 0,
      modeSwitchBreaks: 0,
      tailOnlyChanges: 0,
    };
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1]!.run;
      const cur = list[i]!.run;
      // 轮次间隔按时间戳算，缺 prefix 的旧记录同样对命中率上限有参考价值。
      const deltaS = (cur.startedAt - prev.startedAt) / 1000;
      if (Number.isFinite(deltaS) && deltaS >= 0) intervals.push(deltaS);
      if (!hasPrefix(prev) || !hasPrefix(cur)) continue;
      session.transitions++;
      summary.transitions++;
      const prefixChanged = prev.prefix.stableHash !== cur.prefix.stableHash;
      const modeSwitch = prev.contextMode !== undefined && cur.contextMode !== undefined && prev.contextMode !== cur.contextMode;
      if (modeSwitch) summary.modeSwitchTransitions++;
      if (prefixChanged) {
        session.prefixBreaks++;
        summary.prefixBreaks++;
        if (modeSwitch) {
          session.modeSwitchBreaks++;
          summary.modeSwitchBreaks++;
        }
      } else {
        summary.prefixKept++;
        // 稳定前缀不动、仅完整工具 hash 变了 = deferred 工具追加到了尾部。
        if (prev.prefix.toolsHash !== cur.prefix.toolsHash) {
          session.tailOnlyChanges++;
          summary.tailOnlyChanges++;
        }
      }
    }
    summary.sessions.push(session);
  }

  // 间隔分位数：排序后按最近秩取，避免小样本被插值抹平。
  const sortedIntervals = [...intervals].sort((a, b) => a - b);
  const overTtlCount = ttlSeconds > 0
    ? sortedIntervals.filter((value) => value > ttlSeconds).length
    : 0;
  summary.intervals = {
    ttlSeconds,
    samples: sortedIntervals.length,
    avgS: sortedIntervals.length > 0
      ? round1(sortedIntervals.reduce((sum, value) => sum + value, 0) / sortedIntervals.length)
      : null,
    medianS: percentile(sortedIntervals, 50) === null ? null : round1(percentile(sortedIntervals, 50)!),
    p90S: percentile(sortedIntervals, 90) === null ? null : round1(percentile(sortedIntervals, 90)!),
    overTtlCount,
    overTtlSharePct: ttlSeconds > 0 && sortedIntervals.length > 0
      ? round1((overTtlCount / sortedIntervals.length) * 100)
      : null,
  };
  summary.environment = {
    recorded: environmentRecorded,
    distinctHashes: environmentHashes.size,
    consistent: environmentRecorded === 0 ? null : environmentHashes.size === 1,
  };

  summary.sessions.sort((a, b) => b.prefixBreaks - a.prefixBreaks || a.sessionId.localeCompare(b.sessionId));
  return summary;
}

export function formatPrefixStabilityReport(summary: PrefixStabilitySummary): string {
  const lines: string[] = [];
  lines.push('# 前缀稳定性（P1-2）');
  lines.push('');
  lines.push(`- agent_run：${summary.runs}（有前缀指纹 ${summary.runsWithPrefixData} / 缺数据 ${summary.runsMissingPrefixData}）`);
  lines.push(`- 档位分布：chat ${summary.chatRuns} / work ${summary.workRuns} / 未记录 ${summary.unknownModeRuns}`);
  const show = (value: number | null): string => (value === null ? '—' : value.toFixed(1));
  lines.push('');
  lines.push(`## 相邻回合间隔（TTL 阈值 ${summary.intervals.ttlSeconds}s）`);
  lines.push(`- 样本 ${summary.intervals.samples}；平均 ${show(summary.intervals.avgS)}s；中位 ${show(summary.intervals.medianS)}s；P90 ${show(summary.intervals.p90S)}s`);
  lines.push(`- 超过阈值：${summary.intervals.overTtlCount} 次（${show(summary.intervals.overTtlSharePct)}%）`);
  if (summary.intervals.ttlSeconds === 300) {
    lines.push('- 说明：300s 只对 Anthropic 协议显式 ephemeral 生效；OpenAI 协议主力端点 TTL 不公开，间隔分布供参考，不可当成端点真实 TTL 结论。');
  }
  lines.push('');
  lines.push('## 机器环境指纹（跨会话归一化）');
  lines.push(`- 记录 ${summary.environment.recorded} 个 run / ${summary.environment.distinctHashes} 个不同 hash；跨会话一致：${summary.environment.consistent === null ? '无数据' : summary.environment.consistent ? '是' : '否'}`);
  if (summary.runsWithPrefixData === 0) {
    lines.push('');
    lines.push('- 暂无可比较的前缀指纹（旧记录未写入 prefix 字段，按无数据处理）。');
    return lines.join('\n');
  }
  lines.push('');
  lines.push(`- 同会话相邻回合（两侧均有指纹）：${summary.transitions}`);
  lines.push(`- 稳定前缀保持：${summary.prefixKept}（其中仅尾部追加 deferred 工具 ${summary.tailOnlyChanges}）`);
  lines.push(`- 稳定前缀断裂：${summary.prefixBreaks}（其中档位切换 ${summary.modeSwitchBreaks}；档位切换总次数 ${summary.modeSwitchTransitions}）`);
  lines.push('');
  lines.push('| session | runs | transitions | prefix breaks | mode-switch breaks | tail-only changes |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const session of summary.sessions) {
    lines.push(`| ${session.sessionId} | ${session.runs} | ${session.transitions} | ${session.prefixBreaks} | ${session.modeSwitchBreaks} | ${session.tailOnlyChanges} |`);
  }
  return lines.join('\n');
}

export function formatPrefixStabilityJson(summary: PrefixStabilitySummary): string {
  return JSON.stringify(summary, null, 2);
}
