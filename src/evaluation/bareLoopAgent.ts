// src/evaluation/bareLoopAgent.ts
// P4-2 的「裸 loop」对照臂：同一模型、同一套工具 schema、同一任务，只保留
// 「请求模型 → 执行工具 → 把结果塞回消息」最小循环；不带 pure 的提示词装配、
// 失败阶梯、压缩、验证闭环。这样同任务读数才真正量的是 harness 差异。

import type { LLMAdapter, Message, ToolAdapter, ToolCall, TokenUsage } from '../shared/types';
import { mergeTokenUsage } from '../shared/usage';

export const BARE_LOOP_SYSTEM_PROMPT =
  'You are a coding agent working in the current workspace. Use the provided tools to inspect and modify files and run commands. When the task is complete, reply with a short summary and do not call more tools.';

export const BARE_LOOP_MAX_TURNS = 30;
/** 与引擎的 tool result 上限同量级，避免裸 loop 自己造出一个额外变量。 */
const BARE_TOOL_RESULT_MAX_CHARS = 40_000;

export interface BareLoopOptions {
  maxTurns?: number;
  systemPrompt?: string;
  signal?: AbortSignal;
}

export interface BareLoopResult {
  usage?: TokenUsage;
  toolCalls: number;
  turns: number;
  completed: boolean;
  finalText: string;
}

function resultText(result: Awaited<ReturnType<ToolAdapter['execute']>>): string {
  if (!result.success) {
    const raw = result.error || (typeof result.result === 'string' ? result.result : '') || 'unknown error';
    return `Error: ${raw}`;
  }
  const raw = typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? '');
  if (raw.length <= BARE_TOOL_RESULT_MAX_CHARS) return raw;
  const omitted = raw.length - BARE_TOOL_RESULT_MAX_CHARS;
  return `${raw.slice(0, BARE_TOOL_RESULT_MAX_CHARS)}\n\n« Tool result too large — ${omitted.toLocaleString()} chars omitted. »`;
}

export async function runBareLoop(
  llm: LLMAdapter,
  toolAdapter: ToolAdapter,
  taskPrompt: string,
  options: BareLoopOptions = {},
): Promise<BareLoopResult> {
  const maxTurns = options.maxTurns ?? BARE_LOOP_MAX_TURNS;
  const systemPrompt = options.systemPrompt ?? BARE_LOOP_SYSTEM_PROMPT;
  const tools = toolAdapter.getTools();
  const messages: Message[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: taskPrompt },
  ];
  let usage: TokenUsage | undefined;
  let toolCalls = 0;
  let turns = 0;
  let finalText = '';

  while (turns < maxTurns) {
    turns += 1;
    let content = '';
    let doneCalls: ToolCall[] | undefined;
    const deltaCalls = new Map<number, { id: string; name: string; arguments: string }>();
    for await (const chunk of llm.stream(messages, tools, options.signal)) {
      if (chunk.type === 'content') {
        content += chunk.content;
      } else if (chunk.type === 'usage') {
        usage = mergeTokenUsage(usage, chunk.usage);
      } else if (chunk.type === 'tool_call_delta') {
        const existing = deltaCalls.get(chunk.index) ?? { id: '', name: '', arguments: '' };
        if (chunk.name) existing.name = chunk.name;
        if (chunk.arguments) existing.arguments += chunk.arguments;
        deltaCalls.set(chunk.index, existing);
      } else if (chunk.type === 'tool_call') {
        deltaCalls.set(chunk.index, {
          id: chunk.id,
          name: chunk.name,
          arguments: chunk.arguments,
        });
      } else if (chunk.type === 'done') {
        if (chunk.content) content = chunk.content;
        doneCalls = chunk.toolCalls;
      }
    }

    const calls = doneCalls ?? [...deltaCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, entry]) => ({
        id: entry.id || `call_${index}`,
        index,
        function: { name: entry.name, arguments: entry.arguments },
      }));

    if (calls.length === 0) {
      // 模型给出最终答复（可能为空）即结束；空答复也算自然收口，交给验收判。
      messages.push({ role: 'assistant', content });
      finalText = content;
      return { usage, toolCalls, turns, completed: true, finalText };
    }

    messages.push({ role: 'assistant', content, toolCalls: calls });
    for (const call of calls) {
      toolCalls += 1;
      const result = await toolAdapter.execute(call, options.signal);
      messages.push({
        role: 'tool',
        toolCallId: call.id,
        toolName: call.function.name,
        content: resultText(result),
      });
    }
  }

  throw new Error(`bare loop reached max turns (${maxTurns})`);
}
