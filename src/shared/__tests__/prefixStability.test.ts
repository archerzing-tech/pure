// src/shared/__tests__/prefixStability.test.ts
// P1-2 稳定前缀观测：指纹只存 hash/计数；激活删除的 deferred 尾部不计入
// 稳定前缀；聚合把「档位切换断裂」「同档位断裂」「仅尾部追加」分开，旧记录
// 缺 prefix 字段按无数据处理。

import { describe, expect, it } from 'bun:test';
import type { AgentRunObservation, PrefixObservation, PromptObservation } from '../promptObservability';
import { observePromptPrefix } from '../promptObservability';
import {
  formatPrefixStabilityJson,
  formatPrefixStabilityReport,
  summarizePrefixStability,
} from '../prefixStability';

function prefix(overrides: Partial<PrefixObservation> = {}): PrefixObservation {
  return {
    systemHash: 'sys-a',
    toolsHash: 'tools-a',
    stableHash: 'stable-a',
    toolCount: 1,
    residentToolCount: 1,
    ...overrides,
  };
}

function run(overrides: Partial<AgentRunObservation>): AgentRunObservation {
  return {
    type: 'agent_run',
    traceId: 'run',
    sessionId: 's1',
    startedAt: 1,
    eventCounts: {},
    toolCalls: [],
    reasoningChars: 0,
    outputChars: 0,
    ...overrides,
  };
}

describe('summarizePrefixStability (P1-2)', () => {
  it('separates mode-switch breaks from tail-only deferred activation', () => {
    const records: PromptObservation[] = [
      run({ traceId: 'r1', startedAt: 10, contextMode: 'chat', prefix: prefix({ systemHash: 'chat-sys', stableHash: 'chat-stable', toolsHash: 'none', toolCount: 0, residentToolCount: 0 }) }),
      run({ traceId: 'r2', startedAt: 20, contextMode: 'work', prefix: prefix({ systemHash: 'work-sys', stableHash: 'work-stable', toolsHash: 'tools-1' }) }),
      // 同一档位、同一 system：discover_tools 只在尾部追加激活项 → 前缀未动。
      run({ traceId: 'r3', startedAt: 30, contextMode: 'work', prefix: prefix({ systemHash: 'work-sys', stableHash: 'work-stable', toolsHash: 'tools-2', toolCount: 2, residentToolCount: 1 }) }),
    ];
    const summary = summarizePrefixStability(records);
    expect(summary.runs).toBe(3);
    expect(summary.runsWithPrefixData).toBe(3);
    expect(summary.runsMissingPrefixData).toBe(0);
    expect(summary.transitions).toBe(2);
    expect(summary.prefixBreaks).toBe(1);
    expect(summary.prefixKept).toBe(1);
    expect(summary.tailOnlyChanges).toBe(1);
    expect(summary.modeSwitchTransitions).toBe(1);
    expect(summary.modeSwitchBreaks).toBe(1);
    expect(summary.chatRuns).toBe(1);
    expect(summary.workRuns).toBe(2);
    expect(summary.sessions).toEqual([{
      sessionId: 's1',
      runs: 3,
      transitions: 2,
      prefixBreaks: 1,
      modeSwitchBreaks: 1,
      tailOnlyChanges: 1,
    }]);
  });

  it('old records without prefix count as missing data, not as zero-change runs', () => {
    const legacy: PromptObservation[] = [
      run({ traceId: 'a', startedAt: 1 }),
      run({ traceId: 'b', startedAt: 2 }),
    ];
    const summary = summarizePrefixStability(legacy);
    expect(summary.runs).toBe(2);
    expect(summary.runsWithPrefixData).toBe(0);
    expect(summary.runsMissingPrefixData).toBe(2);
    expect(summary.transitions).toBe(0);
    expect(summary.prefixBreaks).toBe(0);
    expect(summary.prefixKept).toBe(0);
    expect(formatPrefixStabilityReport(summary)).toContain('暂无可比较的前缀指纹');
  });

  it('tracks sessions independently and sorts sessions with breaks first', () => {
    const records: PromptObservation[] = [
      run({ traceId: 'a1', sessionId: 'sA', startedAt: 1, contextMode: 'work', prefix: prefix({ stableHash: 'A' }) }),
      run({ traceId: 'a2', sessionId: 'sA', startedAt: 2, contextMode: 'work', prefix: prefix({ stableHash: 'A' }) }),
      run({ traceId: 'b1', sessionId: 'sB', startedAt: 1, contextMode: 'work', prefix: prefix({ stableHash: 'B' }) }),
      run({ traceId: 'b2', sessionId: 'sB', startedAt: 2, contextMode: 'work', prefix: prefix({ stableHash: 'B2' }) }),
      // 中间缺数据的相邻对跳过比较，但跨过去把缺数据两侧硬连也不做。
      run({ traceId: 'c1', sessionId: 'sC', startedAt: 1, contextMode: 'work', prefix: prefix({ stableHash: 'C' }) }),
      run({ traceId: 'c2', sessionId: 'sC', startedAt: 2, contextMode: 'work' }),
      run({ traceId: 'c3', sessionId: 'sC', startedAt: 3, contextMode: 'work', prefix: prefix({ stableHash: 'C2' }) }),
    ];
    const summary = summarizePrefixStability(records);
    expect(summary.runs).toBe(7);
    expect(summary.runsWithPrefixData).toBe(6);
    expect(summary.runsMissingPrefixData).toBe(1);
    expect(summary.transitions).toBe(2);
    expect(summary.prefixBreaks).toBe(1);
    expect(summary.sessions[0]!.sessionId).toBe('sB');
    expect(summary.sessions.find((s) => s.sessionId === 'sC')).toMatchObject({ runs: 3, transitions: 0, prefixBreaks: 0 });
    expect(formatPrefixStabilityJson(summary)).toContain('"prefixBreaks": 1');
  });
});

describe('observePromptPrefix (P1-2)', () => {
  const readTool = { name: 'read_file', description: 'read a file', input_schema: { type: 'object' } };
  const dynamicTool = { name: 'search_agent_skills', description: 'secret description body', input_schema: { type: 'object' } };

  it('excludes activated deferred tools from the stable prefix while full toolsHash changes', () => {
    const residentOnly = observePromptPrefix('SYS', [readTool]);
    const withActivated = observePromptPrefix('SYS', [readTool, dynamicTool], ['search_agent_skills']);
    expect(withActivated.stableHash).toBe(residentOnly.stableHash);
    expect(withActivated.systemHash).toBe(residentOnly.systemHash);
    expect(withActivated.toolsHash).not.toBe(residentOnly.toolsHash);
    expect(withActivated.toolCount).toBe(2);
    expect(withActivated.residentToolCount).toBe(1);
    // 只存 hash/计数：指纹里不出现工具描述正文。
    expect(JSON.stringify(withActivated)).not.toContain('secret description body');
  });

  it('changes the stable prefix when the system prompt or a resident tool changes', () => {
    const base = observePromptPrefix('SYS', [readTool]);
    expect(observePromptPrefix('SYS 2', [readTool]).stableHash).not.toBe(base.stableHash);
    expect(observePromptPrefix('SYS', [{ ...readTool, description: 'changed' }]).stableHash).not.toBe(base.stableHash);
  });
});
