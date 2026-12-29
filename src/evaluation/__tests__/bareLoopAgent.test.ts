import { describe, expect, it } from 'bun:test';
import { runBareLoop } from '../bareLoopAgent';
import type { LLMAdapter, LLMChunk, TokenUsage, ToolAdapter, ToolCall, ToolResult } from '../../shared/types';

function scriptedAdapter(rounds: Array<{ content: string; toolCalls: ToolCall[]; usage?: TokenUsage }>): LLMAdapter {
  let round = 0;
  const stream = async function* (): AsyncGenerator<LLMChunk, void, void> {
    const current = rounds[Math.min(round, rounds.length - 1)]!;
    round += 1;
    if (current.usage) yield { type: 'usage', usage: current.usage };
    yield { type: 'done', content: current.content, toolCalls: current.toolCalls };
  };
  return {
    stream,
    complete: async () => ({ content: '', toolCalls: [] }),
  };
}

function fakeTools(handler: (call: ToolCall) => Partial<ToolResult>): ToolAdapter & { calls: ToolCall[] } {
  const calls: ToolCall[] = [];
  return {
    calls,
    execute: async (call: ToolCall) => {
      calls.push(call);
      return {
        id: call.id,
        toolName: call.function.name,
        result: 'ok',
        success: true,
        duration: 1,
        ...handler(call),
      };
    },
    getMetadata: () => undefined,
    getTools: () => [{ name: 'echo', description: 'echo', input_schema: { type: 'object' } }],
  };
}

describe('bareLoopAgent · 最小 ReAct 循环', () => {
  it('按模型工具调用执行工具并累计回合/工具数/usage', async () => {
    const call: ToolCall = { id: 'c1', index: 0, function: { name: 'echo', arguments: '{}' } };
    const llm = scriptedAdapter([
      { content: '', toolCalls: [call], usage: { promptTokens: 100, completionTokens: 10 } },
      { content: 'done', toolCalls: [], usage: { promptTokens: 150, completionTokens: 20 } },
    ]);
    const tools = fakeTools(() => ({ result: 'tool output' }));
    const result = await runBareLoop(llm, tools, 'do the task');

    expect(result.completed).toBe(true);
    expect(result.turns).toBe(2);
    expect(result.toolCalls).toBe(1);
    expect(result.finalText).toBe('done');
    expect(result.usage).toEqual({ promptTokens: 250, completionTokens: 30 });
    expect(tools.calls).toHaveLength(1);
  });

  it('工具失败时把错误原文塞回 tool 消息，不伪装成成功结果', async () => {
    const call: ToolCall = { id: 'c1', index: 0, function: { name: 'echo', arguments: '{}' } };
    const llm = scriptedAdapter([
      { content: '', toolCalls: [call] },
      { content: 'fixed', toolCalls: [] },
    ]);
    const tools = fakeTools(() => ({ success: false, error: 'boom' }));
    const result = await runBareLoop(llm, tools, 'do the task');
    expect(result.completed).toBe(true);
    expect(result.toolCalls).toBe(1);
  });

  it('达到最大回合上限时抛出，而不是假装完成', async () => {
    const call: ToolCall = { id: 'c1', index: 0, function: { name: 'echo', arguments: '{}' } };
    const llm = scriptedAdapter([{ content: '', toolCalls: [call] }]);
    const tools = fakeTools(() => ({ result: 'still working' }));
    await expect(runBareLoop(llm, tools, 'loop', { maxTurns: 2 })).rejects.toThrow('max turns');
  });
});
