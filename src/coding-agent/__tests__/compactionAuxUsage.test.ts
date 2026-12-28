import { describe, expect, it } from 'bun:test';
import { CodingAgent } from '../CodingAgent';
import type { LLMAdapter, Message } from '../../shared/types';

const BUDGET = {
  maxTurns: 10,
  maxTotalTokens: 200_000,
  maxExecutionTime: 600_000,
  warningThreshold: 0.8,
  graceTurns: 3,
};

const SUMMARY_USAGE = { promptTokens: 700, completionTokens: 90 };

const summaryLlm: LLMAdapter = {
  stream: async function* () {
    yield { type: 'done' as const, content: '', toolCalls: [] };
  },
  complete: async () => ({ content: 'summary', usage: SUMMARY_USAGE }),
};

function pair(id: string, chars: number): Message[] {
  return [
    { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', content: 'x'.repeat(chars), toolCallId: id, toolName: 'read_file' },
  ];
}

// 压缩摘要 (L2) 是独立的非流式调用：CodingAgent 必须把它接到宿主 aux 账的
// `compaction` 栏，否则真机压缩成本在主回合 usage 里完全看不见。
describe('CodingAgent compaction aux usage wiring', () => {
  it('reports L2 summary usage through onAuxUsage as compaction', async () => {
    const reported: Array<{ kind: string; usage?: unknown }> = [];
    const agent = new CodingAgent({
      sessionId: 'compaction-aux-test',
      llm: summaryLlm,
      promptBudget: { contextWindowTokens: 900, outputReserveTokens: 0, safetyMarginTokens: 0 },
      toolAdapter: {
        getTools: () => [],
        getMetadata: () => undefined,
        execute: async () => ({ id: 'x', toolName: 'x', success: false, duration: 0 }),
      },
      budget: BUDGET,
      onAuxUsage: (kind, usage) => reported.push({ kind, usage }),
    });
    const contextEngine = agent.getHarness().getContextEngine();
    expect(contextEngine).toBeDefined();

    const result = await contextEngine!.compact([...pair('a', 5000), ...pair('b', 5000)]);

    expect(result.evictedMessages).toBeGreaterThan(0);
    expect(result.summaryUsage).toEqual(SUMMARY_USAGE);
    expect(reported).toEqual([{ kind: 'compaction', usage: SUMMARY_USAGE }]);
  });
});
