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

export function summarizePrefixStability(records: readonly PromptObservation[]): PrefixStabilitySummary {
  const runs = records.filter(isAgentRun);
  const bySession = new Map<string, IndexedRun[]>();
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
  };
  runs.forEach((run, index) => {
    if (run.prefix) summary.runsWithPrefixData++;
    else summary.runsMissingPrefixData++;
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

  summary.sessions.sort((a, b) => b.prefixBreaks - a.prefixBreaks || a.sessionId.localeCompare(b.sessionId));
  return summary;
}

export function formatPrefixStabilityReport(summary: PrefixStabilitySummary): string {
  const lines: string[] = [];
  lines.push('# 前缀稳定性（P1-2）');
  lines.push('');
  lines.push(`- agent_run：${summary.runs}（有前缀指纹 ${summary.runsWithPrefixData} / 缺数据 ${summary.runsMissingPrefixData}）`);
  lines.push(`- 档位分布：chat ${summary.chatRuns} / work ${summary.workRuns} / 未记录 ${summary.unknownModeRuns}`);
  if (summary.runsWithPrefixData === 0) {
    lines.push('- 暂无可比较的前缀指纹（旧记录未写入 prefix 字段，按无数据处理）。');
    return lines.join('\n');
  }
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
