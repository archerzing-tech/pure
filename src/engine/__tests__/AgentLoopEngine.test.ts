// src/engine/__tests__/AgentLoopEngine.test.ts
// v0.4 — updated for new Engine behavior: BudgetWarning events, VERIFY_FAILED → loop back to THINK.

import { describe, it, expect } from 'bun:test';
import { AgentLoopEngine, salvageTruncatedWriteArgs } from '../AgentLoopEngine';
import { takeSchemaQuarantineFacts, resetSchemaQuarantineForTests } from '../../shared/schemaQuarantineHeal';
import { createCommandReuseSession } from '../../shared/commandReuseLedger';
import { resetParallelNudgeForTests, takeBuildParallelNudge } from '../../shared/parallelNudge';
import { getWriteFeedbackWatch } from '../../shared/writeFeedback';
import { DefaultHookRouter } from '../HookRouter';
import { DefaultFailurePolicy } from '../FailurePolicy';
import { EventFanout } from '../../shared/asyncQueue';
import { abortPaused } from '../../shared/pauseSignal';
import { recordCacheWindowDisclosure, takeCacheWindowDisclosure } from '../../shared/cacheWindow';
import { resetFailureStatusForTests, takeFailureStatusFacts } from '../../shared/failureStatus';
import type {
  LLMAdapter,
  LLMChunk,
  Message,
  ToolAdapter,
  ToolDefinition,
  ToolResult,
  ToolCall,
  EngineContext,
  EngineEvent,
  BudgetConfig,
  SubagentActivityEvent,
  TokenUsage,
  DetachedBranchSettlement,
} from '../../shared/types';

const STD_BUDGET: BudgetConfig = {
  maxTurns: 30,
  maxTotalTokens: 200_000,
  maxExecutionTime: 600_000,
  warningThreshold: 0.8,
  graceTurns: 3,
  // The elastic default has no hard cap, so the engine only stops on completion /
  // failure policy / abort. Tests that previously terminated on the soft budget
  // cap still need a deterministic ceiling — provide one here.
  hardMaxTurns: 60,
  hardMaxTokens: 400_000,
  hardMaxTime: 1_200_000,
};

// ── Mock LLM factories ──

function textLLM(content: string): LLMAdapter {
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      yield { type: 'content', content: content.slice(0, Math.ceil(content.length / 2)) };
      yield { type: 'done', content, toolCalls: [] };
    },
    complete: async () => ({ content, toolCalls: [] }),
  };
}

function toolThenTextLLM(toolName: string, toolArgs: string, finalText: string): LLMAdapter {
  let firstCall = true;
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      if (firstCall) {
        firstCall = false;
        const tc: ToolCall = { id: 'call_1', index: 0, function: { name: toolName, arguments: toolArgs } };
        yield { type: 'tool_call_delta', index: 0, name: toolName, arguments: toolArgs };
        yield { type: 'tool_call', index: 0, id: 'call_1', name: toolName, arguments: toolArgs };
        yield { type: 'done', content: '', toolCalls: [tc] };
      } else {
        yield { type: 'content', content: finalText };
        yield { type: 'done', content: finalText, toolCalls: [] };
      }
    },
    complete: async () => ({ content: finalText, toolCalls: [] }),
  };
}

function reasoningThenTextLLM(reasoning: string, content: string): LLMAdapter {
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      yield { type: 'reasoning', content: reasoning };
      yield { type: 'content', content };
      yield { type: 'done', content, toolCalls: [] };
    },
    complete: async () => ({ content, toolCalls: [] }),
  };
}

function errorLLM(message: string): LLMAdapter {
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      throw new Error(message);
    },
    complete: async () => { throw new Error(message); },
  };
}

function multiRoundLLM(rounds: Array<{ toolName: string; toolArgs: string }>, finalText: string): LLMAdapter {
  let callIdx = 0;
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      if (callIdx < rounds.length) {
        const r = rounds[callIdx++];
        const tc: ToolCall = { id: `call_${callIdx}`, index: 0, function: { name: r.toolName, arguments: r.toolArgs } };
        yield { type: 'tool_call_delta', index: 0, name: r.toolName, arguments: r.toolArgs };
        yield { type: 'done', content: '', toolCalls: [tc] };
      } else {
        yield { type: 'content', content: finalText };
        yield { type: 'done', content: finalText, toolCalls: [] };
      }
    },
    complete: async () => ({ content: finalText, toolCalls: [] }),
  };
}

// ── Mock ToolAdapter ──

const EXEC_TOOL: ToolDefinition = {
  name: 'execute_command',
  description: 'run a shell command',
  input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
};

const WRITE_TOOL: ToolDefinition = {
  name: 'write_file',
  description: 'write a file',
  input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
};

function echoToolAdapter(tools: ToolDefinition[]): ToolAdapter {
  return {
    execute: async (tc: ToolCall): Promise<ToolResult> => ({
      id: tc.id,
      toolName: tc.function.name,
      result: `executed ${tc.function.name} with ${tc.function.arguments}`,
      success: true,
      duration: 5,
    }),
    getMetadata: (name: string) => ({ isWrite: name === 'write_file' || name === 'edit_file' }),
    getTools: () => tools,
  };
}

function failToolAdapter(tools: ToolDefinition[], failOn: string): ToolAdapter {
  return {
    execute: async (tc: ToolCall): Promise<ToolResult> => ({
      id: tc.id,
      toolName: tc.function.name,
      result: tc.function.name === failOn ? undefined : 'ok',
      error: tc.function.name === failOn ? 'tool execution failed' : undefined,
      success: tc.function.name !== failOn,
      duration: 3,
    }),
    getMetadata: () => undefined,
    getTools: () => tools,
  };
}

/** Emits each round's calls in ONE assistant turn (distinct ids), then the
 * final text round — mirrors a model firing parallel (possibly duplicate)
 * calls in a single batch. */
function parallelRoundsLLM(rounds: Array<Array<{ toolName: string; toolArgs: string }>>, finalText: string): LLMAdapter {
  let roundIdx = 0;
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      if (roundIdx < rounds.length) {
        const round = rounds[roundIdx++];
        const tcs: ToolCall[] = round.map((r, i) => ({
          id: `call_${roundIdx}_${i}`,
          index: i,
          function: { name: r.toolName, arguments: r.toolArgs },
        }));
        for (const tc of tcs) {
          yield { type: 'tool_call_delta', index: tc.index, name: tc.function.name, arguments: tc.function.arguments };
          yield { type: 'tool_call', index: tc.index, id: tc.id, name: tc.function.name, arguments: tc.function.arguments };
        }
        yield { type: 'done', content: '', toolCalls: tcs };
      } else {
        yield { type: 'content', content: finalText };
        yield { type: 'done', content: finalText, toolCalls: [] };
      }
    },
    complete: async () => ({ content: finalText, toolCalls: [] }),
  };
}

/** Echo adapter that records every real execution so tests can count how many
 * times the world was actually touched; optionally fails the first one. */
function countingToolAdapter(tools: ToolDefinition[], failFirstExecution = false): ToolAdapter & { executions: string[] } {
  const executions: string[] = [];
  const adapter: ToolAdapter = {
    execute: async (tc: ToolCall): Promise<ToolResult> => {
      executions.push(`${tc.function.name} ${tc.function.arguments}`);
      const fail = failFirstExecution && executions.length === 1;
      return {
        id: tc.id,
        toolName: tc.function.name,
        result: fail ? undefined : `executed ${tc.function.name} with ${tc.function.arguments}`,
        error: fail ? 'transient failure' : undefined,
        success: !fail,
        duration: 5,
      };
    },
    getMetadata: () => undefined,
    getTools: () => tools,
  };
  return Object.assign(adapter, { executions });
}

const READ_FILE_TOOL: ToolDefinition = {
  name: 'read_file',
  description: 'Read a file',
  input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

const EXECUTE_COMMAND_TOOL: ToolDefinition = {
  name: 'execute_command',
  description: 'Run a shell command',
  input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
};

const WRITE_FILE_TOOL: ToolDefinition = {
  name: 'write_file',
  description: 'Write a file',
  input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path'] },
};

const LIST_FILES_TOOL: ToolDefinition = {
  name: 'list_files',
  description: 'List directory contents',
  input_schema: { type: 'object', properties: { path: { type: 'string' } } },
};

// ── Helpers ──

async function collect(gen: AsyncGenerator<EngineEvent, void, void>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const e of gen) events.push(e);
  return events;
}

function baseCtx(overrides: Partial<EngineContext> = {}): EngineContext {
  return {
    llm: textLLM('hello'),
    toolsDefs: [],
    budget: STD_BUDGET,
    ...overrides,
  };
}

/** A conversation is sendable only if every assistant message carrying
 * toolCalls is followed by tool results for EVERY call id before the next
 * assistant message — providers reject an unpaired tail with 400. */
function transcriptIsPaired(messages: Message[]): boolean {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const needed = new Set(m.toolCalls.map((t) => t.id));
      for (let j = i + 1; j < messages.length && needed.size > 0; j++) {
        if (messages[j].role === 'assistant') break;
        if (messages[j].role === 'tool' && needed.has(messages[j].toolCallId!)) {
          needed.delete(messages[j].toolCallId!);
        }
      }
      if (needed.size > 0) return false;
    }
  }
  return true;
}

// ── Tests ──

describe('AgentLoopEngine', () => {
  // ═══ No-tool path: THINK → VERIFY → TERMINATE ═══

  it('completes a simple text response without tools', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: textLLM('Hello, world!') });

    const events = await collect(engine.run(
      { sessionId: 's1', systemPrompt: 'You are helpful.', userPrompt: 'Hi', budget: STD_BUDGET },
      ctx,
    ));

    const stateChanges = events.filter(e => e.type === 'StateChange');
    const completed = events.find(e => e.type === 'Completed');
    const tokens = events.filter(e => e.type === 'TokenDelta');

    expect(stateChanges).toHaveLength(3);
    expect(stateChanges[0].payload).toMatchObject({ from: 'THINK', to: 'THINK' });
    expect(stateChanges[1].payload).toMatchObject({ from: 'THINK', to: 'VERIFY' });
    const terminate = events.find(e => e.type === 'StateChange' && (e as any).payload?.to === 'TERMINATE');
    expect(terminate).toBeDefined();
    expect(completed).toBeDefined();
    expect(completed!.payload.finalOutput).toBe('Hello, world!');
    expect(completed!.payload.isComplete).toBe(true);
    expect(completed!.payload.verification).toMatchObject({ status: 'not_run', evidence: [] });
    expect(tokens.length).toBeGreaterThan(0);
  });

  it('含空格路径的大写入仍能正常收尾：写入反馈方言不把工具结果装配带崩', async () => {
    getWriteFeedbackWatch().reset();
    try {
      const args = JSON.stringify({ path: 'docs/My Design.md', content: 'x'.repeat(7_000) });
      const llm = toolThenTextLLM('write_file', args, 'Done.');
      const engine = new AgentLoopEngine();
      const ctx = baseCtx({
        llm,
        toolsDefs: [WRITE_FILE_TOOL],
        tools: echoToolAdapter([WRITE_FILE_TOOL]),
      });
      const events = await collect(engine.run(
        { sessionId: 's1', systemPrompt: 'You are helpful.', userPrompt: 'Write it', budget: STD_BUDGET },
        ctx,
      ));
      const completed = events.find((event) => event.type === 'Completed');
      expect(completed).toBeDefined();
      expect(completed!.payload.finalOutput).toBe('Done.');
      const toolMessage = (completed!.payload.messages ?? []).find(
        (message) => message.role === 'tool' && message.toolName === 'write_file',
      );
      expect(toolMessage?.content).toContain('path=docs/My%20Design.md');
      expect(toolMessage?.content).toContain('path_encoding=ws-percent');
    } finally {
      getWriteFeedbackWatch().reset();
    }
  });

  // ═══ 跨回合结算通道（B-P2 第二步）═══

  it('跨回合的结算在回合起点就送达：第一次请求的转录里已经有它', async () => {
    const engine = new AgentLoopEngine();
    const requests: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        requests.push([...messages]);
        yield { type: 'content', content: 'Done.' };
        yield { type: 'done', content: 'Done.', toolCalls: [] };
      },
      complete: async () => ({ content: 'Done.', toolCalls: [] }),
    };
    let taken = false;
    const late: DetachedBranchSettlement = {
      toolCallId: 'call_late',
      toolName: 'test_writer',
      duration: 21,
      result: {
        id: 'call_late',
        toolName: 'test_writer',
        success: true,
        duration: 21,
        result: { output: 'late branch findings' },
      },
    };
    const ctx = baseCtx({
      llm,
      detachedBranches: {
        pendingCount: () => 0,
        takeSettled: () => {
          if (taken) return [];
          taken = true;
          return [late];
        },
        waitForSettlement: async () => {},
      },
    });

    const events = await collect(engine.run(
      { sessionId: 'late-settle', systemPrompt: 'You are helpful.', userPrompt: '继续', budget: STD_BUDGET },
      ctx,
    ));

    // 第一次请求就要带上它：晚一轮送达会让模型把已经回来的活再派一次。
    const first = requests[0] ?? [];
    expect(first.some((m) => m.internal === true
      && typeof m.content === 'string'
      && m.content.includes('late branch findings'))).toBe(true);
    const settle = events.find((e) => e.type === 'ToolResult'
      && (e.payload as { backgroundSettle?: boolean }).backgroundSettle === true);
    expect(settle).toBeDefined();
  });

  it('surfaces reasoning deltas as ReasoningDelta and keeps them out of the answer', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: reasoningThenTextLLM('First inspect the file layout.', 'Done.') });

    const events = await collect(engine.run(
      { sessionId: 's2', systemPrompt: 'You are helpful.', userPrompt: 'Hi', budget: STD_BUDGET },
      ctx,
    ));

    const reasoning = events.filter(e => e.type === 'ReasoningDelta');
    expect(reasoning.length).toBeGreaterThan(0);
    expect(reasoning.map(e => (e as any).payload.content).join('')).toBe('First inspect the file layout.');

    // Reasoning must never leak into the visible answer / stored messages.
    const completed = events.find(e => e.type === 'Completed') as any;
    expect(completed.payload.finalOutput).toBe('Done.');
    const assistantMsg = completed.payload.messages?.find((m: Message) => m.role === 'assistant');
    expect(assistantMsg?.content).toBe('Done.');
    expect(assistantMsg?.content).not.toContain('file layout');
  });

  it('keeps Anthropic thinking blocks on the assistant message for the next tool round', async () => {
    const thinkingBlocks = [{ type: 'thinking' as const, thinking: 'inspect then patch', signature: 'sig-1' }];
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'content', content: 'Done.' };
        yield { type: 'done', content: 'Done.', toolCalls: [], thinkingBlocks };
      },
      complete: async () => ({ content: 'Done.', thinkingBlocks }),
    };
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-thinking', systemPrompt: 'You are helpful.', userPrompt: 'Hi', budget: STD_BUDGET },
      baseCtx({ llm }),
    ));
    const completed = events.find(e => e.type === 'Completed') as any;
    const assistantMsg = completed.payload.messages?.find((m: Message) => m.role === 'assistant');
    // 工具循环下一轮要把它们原样带回 wire；丢了签名 Anthropic 会拒绝请求。
    expect(assistantMsg?.thinkingBlocks).toEqual(thinkingBlocks);
    expect(completed.payload.finalOutput).toBe('Done.');
  });

  it('forwards transport status chunks as TransportStatus events, out of the answer', async () => {
    // Wire-lifecycle notices from the Rust transport (retry backoff / route
    // failover): the GUI's only honest signal during a silent connect window.
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'status', stage: 'retrying', attempt: 1, maxAttempts: 3, waitMs: 800 };
        yield { type: 'status', stage: 'connected', attempt: 2, maxAttempts: 3 };
        yield { type: 'content', content: 'recovered' };
        yield { type: 'done', content: 'recovered', toolCalls: [] };
      },
      complete: async () => ({ content: 'recovered', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm });

    const events = await collect(engine.run(
      { sessionId: 's-status', systemPrompt: 'You are helpful.', userPrompt: 'Hi', budget: STD_BUDGET },
      ctx,
    ));

    const statuses = events.filter(e => e.type === 'TransportStatus');
    expect(statuses).toHaveLength(2);
    expect(statuses[0].payload).toEqual({ stage: 'retrying', attempt: 1, maxAttempts: 3, waitMs: 800 });
    expect(statuses[1].payload).toEqual({ stage: 'connected', attempt: 2, maxAttempts: 3, waitMs: undefined });
    // Status is a wire notice, never answer content.
    expect(events.find(e => e.type === 'Completed')?.payload.finalOutput).toBe('recovered');
  });

  it('carries the first fragment tool name onto nameless tool_call_delta fragments', async () => {
    // Anthropic input_json_delta fragments lack the tool name after the first
    // one — without the carry, the GUI's live tool row staging (keyed by name)
    // drops every fragment but the first.
    let llmCalled = false;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        if (!llmCalled) {
          llmCalled = true;
          yield { type: 'tool_call_delta', index: 0, name: 'read_file', arguments: '{"path":' };
          yield { type: 'tool_call_delta', index: 0, arguments: '"a.ts"}' };
          yield { type: 'tool_call', index: 0, id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' };
          yield { type: 'done', content: '', toolCalls: [{ id: 'call_1', index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] };
        } else {
          yield { type: 'content', content: 'ok' };
          yield { type: 'done', content: 'ok', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, toolsDefs: [READ_FILE_TOOL], tools: echoToolAdapter([READ_FILE_TOOL]) });

    const events = await collect(engine.run(
      { sessionId: 's-nameless', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const toolDeltas = events.filter(
      (e): e is Extract<EngineEvent, { type: 'TokenDelta' }> => e.type === 'TokenDelta' && e.payload.isToolCall,
    );
    // 2 delta fragments + the id-bearing tool_call + the done echo = 4.
    expect(toolDeltas.length).toBe(4);
    // The second fragment had NO name on the wire — the carry is what filled it.
    expect(toolDeltas[1].payload.toolCallName).toBe('read_file');
    expect(toolDeltas.every(e => e.payload.toolCallName === 'read_file')).toBe(true);
    expect(events.find(e => e.type === 'Completed')).toBeDefined();
  });

  // ═══ ReAct loop: THINK → ACT → OBSERVE → THINK → VERIFY → TERMINATE ═══

  it('counts every tool call in the budget snapshot', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"src/a.ts"}', 'done'),
      tools: echoToolAdapter([READ_FILE_TOOL]),
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-tool-budget', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const controls = events.filter(e => e.type === 'YieldControl');
    const first = controls[0];
    expect(first?.type).toBe('YieldControl');
    if (first?.type === 'YieldControl') expect(first.payload.budget.toolCalls.used).toBe(1);
  });

  it('executes the full ReAct loop with tool calls', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"src/a.ts"}', 'The file contains TypeScript.'),
      tools: echoToolAdapter([READ_FILE_TOOL]),
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's2', systemPrompt: 'You are a coder.', userPrompt: 'Read src/a.ts', budget: STD_BUDGET },
      ctx,
    ));

    const stateChanges = events.filter(e => e.type === 'StateChange');
    const toolResults = events.filter(e => e.type === 'ToolResult');
    const toolStarts = events.filter(e => e.type === 'ToolStarted');
    const completed = events.find(e => e.type === 'Completed');

    const transitions = stateChanges.map(e => `${e.payload.from}→${e.payload.to}`);
    expect(transitions).toContain('THINK→ACT');
    expect(transitions).toContain('ACT→OBSERVE');
    expect(transitions).toContain('OBSERVE→THINK');
    expect(transitions).toContain('THINK→VERIFY');
    expect(transitions).toContain('VERIFY→TERMINATE');

    expect(toolStarts).toHaveLength(1);
    expect(toolStarts[0]).toMatchObject({ type: 'ToolStarted', payload: { toolName: 'read_file', toolCallId: 'call_1' } });
    expect(events.indexOf(toolStarts[0])).toBeLessThan(events.indexOf(toolResults[0]));
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].payload.toolName).toBe('read_file');
    expect(toolResults[0].payload.result.success).toBe(true);

    expect(completed).toBeDefined();
    expect(completed!.payload.finalOutput).toBe('The file contains TypeScript.');
  });

  it('handles multiple tool-call rounds', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: multiRoundLLM(
        [
          { toolName: 'read_file', toolArgs: '{"path":"a.ts"}' },
          { toolName: 'list_files', toolArgs: '{"path":"src"}' },
        ],
        'Done analyzing.',
      ),
      tools: echoToolAdapter([READ_FILE_TOOL, LIST_FILES_TOOL]),
      toolsDefs: [READ_FILE_TOOL, LIST_FILES_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's3', systemPrompt: 'Code.', userPrompt: 'Analyze', budget: STD_BUDGET },
      ctx,
    ));

    const toolResults = events.filter(e => e.type === 'ToolResult');
    const completed = events.find(e => e.type === 'Completed');

    expect(toolResults).toHaveLength(2);
    expect(toolResults[0].payload.toolName).toBe('read_file');
    expect(toolResults[1].payload.toolName).toBe('list_files');
    expect(completed!.payload.finalOutput).toBe('Done analyzing.');
    expect(completed!.payload.turnCount).toBe(3); // initial + 2 tool rounds
  });

  // 插话重构 — mid-run steering lands at the THINK boundary, not mid-ACT.

  it('injects queued steering at the next THINK boundary, after every tool result', async () => {
    const engine = new AgentLoopEngine();
    const steerQueue: Message[] = [];
    const seenRounds: Message[][] = [];
    let drains = 0;
    let round = 0; // per-adapter: stream() is called once per THINK round
    const steeringLLM: LLMAdapter = {
      stream: (messages) => {
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          seenRounds.push([...messages]);
          if (round++ === 0) {
            const tc: ToolCall = { id: 'call_s1', index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
            yield { type: 'tool_call_delta', index: 0, name: 'read_file', arguments: '{"path":"a.ts"}' };
            yield { type: 'done', content: '', toolCalls: [tc] };
          } else {
            yield { type: 'content', content: 'Steered and done.' };
            yield { type: 'done', content: 'Steered and done.', toolCalls: [] };
          }
        })();
      },
      complete: async () => ({ content: 'Steered and done.', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm: steeringLLM,
      tools: {
        // The user types WHILE round 1's tool executes — the queue is empty at
        // the first THINK boundary and holds the words by the second.
        execute: async (tc: ToolCall): Promise<ToolResult> => {
          steerQueue.push({ role: 'user', content: '记得跑测试' });
          return {
            id: tc.id,
            toolName: tc.function.name,
            result: `executed ${tc.function.name}`,
            success: true,
            duration: 5,
          };
        },
        getMetadata: () => undefined,
        getTools: () => [READ_FILE_TOOL],
      },
      toolsDefs: [READ_FILE_TOOL],
      // Drained by the engine at every THINK boundary.
      takeSteerMessages: () => {
        drains++;
        return steerQueue.splice(0);
      },
    });

    const events = await collect(engine.run(
      { sessionId: 's-steer', systemPrompt: 'Code.', userPrompt: 'do the thing', budget: STD_BUDGET },
      ctx,
    ));

    const steerEvents = events.filter(e => e.type === 'SteerInjected');
    expect(steerEvents).toHaveLength(1);
    // turnCount increments at round END, so the drain inside round 2's THINK
    // still reports the in-flight round (1) — assert only the count here.
    expect(steerEvents[0].payload.count).toBe(1);
    // Drained on every THINK round (round 1 empty, round 2 delivers).
    expect(drains).toBe(2);
    // Protocol-safe placement: the steer sits AFTER the tool result it
    // followed, and the whole round-2 transcript stays paired.
    const round2 = seenRounds[1];
    const steerIdx = round2.findIndex((m) => m.role === 'user' && m.content === '记得跑测试');
    const toolResultIdx = round2.findIndex((m) => m.role === 'tool');
    expect(steerIdx).toBeGreaterThan(toolResultIdx);
    expect(transcriptIsPaired(round2)).toBe(true);
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
  });

  it('阶段 2 硬收口：绿后重复验收被拦下且不执行，配额耗尽后撤工具强制落定', async () => {
    const prev = process.env.PURE_GREEN_GATE;
    process.env.PURE_GREEN_GATE = 'hard';
    try {
      const engine = new AgentLoopEngine();
      const executed: string[] = [];
      const seenToolCounts: number[] = [];
      let round = 0;
      // 轮次脚本：1 真跑验收 → 2/3/4 重复跑同一验收（应被拦）→ 5 在无工具下作答
      const llm: LLMAdapter = {
        stream: (_m, tools) => {
          seenToolCounts.push(tools.length);
          const r = round++;
          return (async function* (): AsyncGenerator<LLMChunk, void, void> {
            if (r <= 3) {
              const args = JSON.stringify({ command: 'bun test' });
              const tc: ToolCall = { id: `call_${r}`, index: 0, function: { name: 'execute_command', arguments: args } };
              yield { type: 'tool_call_delta', index: 0, name: 'execute_command', arguments: args };
              yield { type: 'done', content: '', toolCalls: [tc] };
            } else {
              yield { type: 'content', content: 'Green confirmed; handing over.' };
              yield { type: 'done', content: 'Green confirmed; handing over.', toolCalls: [] };
            }
          })();
        },
        complete: async () => ({ content: '', toolCalls: [] }),
      };
      const ctx = baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => {
            executed.push(tc.id);
            return { id: tc.id, toolName: tc.function.name, result: 'ok', success: true, duration: 1 };
          },
          getMetadata: () => undefined,
          getTools: () => [EXEC_TOOL],
        },
        toolsDefs: [EXEC_TOOL],
      });

      const events = await collect(engine.run(
        { sessionId: 's-green', systemPrompt: 'Code.', userPrompt: 'ship it', budget: STD_BUDGET },
        ctx,
      ));

      // 只有第一发真执行；后三发全被拦（合成拒绝，engineRefusal 不进执行面）
      expect(executed).toEqual(['call_0']);
      const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
      expect(refusals).toHaveLength(3);
      expect(String((refusals[0].payload as { result: { error?: string } }).result.error)).toContain('already passed with exit 0');
      // 配额用尽后那一轮 THINK 不再拿到工具，模型照写最终答复
      expect(seenToolCounts[0]).toBeGreaterThan(0);
      expect(seenToolCounts[seenToolCounts.length - 1]).toBe(0);
      expect(events.find((e) => e.type === 'Completed')?.payload.finalOutput).toBe('Green confirmed; handing over.');
    } finally {
      if (prev === undefined) delete process.env.PURE_GREEN_GATE; else process.env.PURE_GREEN_GATE = prev;
    }
  });

  it('阶段 2 修正：写一步验一步不算重复验收（改世界作废旧绿）', async () => {
    const prev = process.env.PURE_GREEN_GATE;
    process.env.PURE_GREEN_GATE = 'hard';
    try {
      const executed: string[] = [];
      const refusals: string[] = [];
      let round = 0;
      // 轮次脚本：0 整段验收绿 → 1 写新文件 → 2 再验收（旧绿已因写入作废，应真执行）
      const script: Array<{ name: string; args: string }> = [
        { name: 'execute_command', args: JSON.stringify({ command: 'bun run typecheck' }) },
        { name: 'write_file', args: JSON.stringify({ path: 'a.ts', content: 'x' }) },
        { name: 'execute_command', args: JSON.stringify({ command: 'bun run typecheck' }) },
      ];
      const llm: LLMAdapter = {
        stream: () => {
          const step = script[round++];
          return (async function* (): AsyncGenerator<LLMChunk, void, void> {
            if (step) {
              const tc: ToolCall = { id: `call_${round}`, index: 0, function: { name: step.name, arguments: step.args } };
              yield { type: 'tool_call_delta', index: 0, name: step.name, arguments: step.args };
              yield { type: 'done', content: '', toolCalls: [tc] };
            } else {
              yield { type: 'content', content: 'done' };
              yield { type: 'done', content: 'done', toolCalls: [] };
            }
          })();
        },
        complete: async () => ({ content: '', toolCalls: [] }),
      };
      const ctx = baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => {
            executed.push(tc.function.name);
            return { id: tc.id, toolName: tc.function.name, result: 'ok', success: true, duration: 1 };
          },
          getMetadata: () => undefined,
          getTools: () => [EXEC_TOOL, { name: 'write_file', description: 'w', input_schema: {} }],
        },
        toolsDefs: [EXEC_TOOL, { name: 'write_file', description: 'w', input_schema: {} }],
      });
      const events = await collect(new AgentLoopEngine().run(
        { sessionId: 's-green-write', systemPrompt: 'Code.', userPrompt: '分步做，每步跑验收', budget: STD_BUDGET },
        ctx,
      ));
      for (const e of events) {
        if (e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true) {
          refusals.push(String((e.payload as { result: { error?: string } }).result.error ?? ''));
        }
      }
      // 两次验收都真执行：旧绿在写入后作废，第二次不是「重跑已验证的检查」。
      expect(executed.filter((n) => n === 'execute_command')).toHaveLength(2);
      expect(refusals).toHaveLength(0);
    } finally {
      if (prev === undefined) delete process.env.PURE_GREEN_GATE; else process.env.PURE_GREEN_GATE = prev;
    }
  });

  it('阶段 4：窗口过半时旧的大工具输出在发送前被裁成头尾摘录（每回合一次）', async () => {
    const engine = new AgentLoopEngine();
    const seenRounds: Message[][] = [];
    let round = 0;
    const big = 'B'.repeat(30_000);
    // 连续 4 轮各跑一条大输出命令再作答：到后几轮时最早的输出已经退出
    // 「最近 6 条消息」保护窗，窗口会被设成必然过半。
    const llm: LLMAdapter = {
      stream: (messages) => {
        seenRounds.push([...messages]);
        const r = round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          if (r < 4) {
            const args = JSON.stringify({ command: `cat chunk${r}.log` });
            const tc: ToolCall = { id: `c${r}`, index: 0, function: { name: 'execute_command', arguments: args } };
            yield { type: 'tool_call_delta', index: 0, name: 'execute_command', arguments: args };
            yield { type: 'done', content: '', toolCalls: [tc] };
          } else {
            yield { type: 'content', content: 'done' };
            yield { type: 'done', content: 'done', toolCalls: [] };
          }
        })();
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-prune', systemPrompt: 'Code.', userPrompt: '帮我读日志', budget: STD_BUDGET },
      baseCtx({
        llm,
        contextEngine: {
          compact: async (m: Message[]) => ({ messages: m, evictedMessages: 0, reclaimedTokens: 0, estimatedTokens: 0 }),
          inputWindowTokens: () => 1_000,
        },
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: big, success: true, duration: 1 }),
          getMetadata: () => undefined,
          getTools: () => [EXEC_TOOL],
        },
        toolsDefs: [EXEC_TOOL],
      }),
    ));
    // 第三轮发送前：第一轮的大输出已经被裁剪（但最近 6 条消息里的那条保留）
    const lastRoundToolBodies = seenRounds[seenRounds.length - 1]
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content));
    const pruned = lastRoundToolBodies.filter((body) => body.includes('were pruned from the middle'));
    expect(pruned).toHaveLength(1);
    expect(pruned[0].length).toBeLessThan(big.length);
    expect(events.find((e) => e.type === 'Completed')?.payload.isComplete).toBe(true);
  });

  it('阶段 3 落定核查：动手类请求零动作只交文字时重入，第二轮动手后正常收尾', async () => {
    const engine = new AgentLoopEngine();
    const seenRounds: Message[][] = [];
    let round = 0;
    const llm: LLMAdapter = {
      stream: (messages) => {
        seenRounds.push([...messages]);
        const r = round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          if (r === 0) {
            yield { type: 'content', content: 'Done — all good.' };
            yield { type: 'done', content: 'Done — all good.', toolCalls: [] };
          } else {
            const args = JSON.stringify({ path: 'a.ts', content: 'export const a = 1;' });
            const tc: ToolCall = { id: 'w1', index: 0, function: { name: 'write_file', arguments: args } };
            yield { type: 'tool_call_delta', index: 0, name: 'write_file', arguments: args };
            yield { type: 'done', content: '', toolCalls: [tc] };
          }
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-audit', systemPrompt: 'Code.', userPrompt: '帮我实现一个计数器', budget: STD_BUDGET },
      baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'written', success: true, duration: 1 }),
          getMetadata: () => undefined,
          getTools: () => [WRITE_TOOL],
        },
        toolsDefs: [WRITE_TOOL],
      }),
    ));
    // 第二轮收到了核查提醒
    const round2 = seenRounds[1].map((m) => m.content).join('\n');
    expect(round2).toContain('completion_audit');
    // 动作真的发生了：不是零写入收尾
    expect(events.some((e) => e.type === 'ToolResult' && (e.payload as { result: { success?: boolean } }).result.success === true)).toBe(true);
    expect(round).toBeGreaterThanOrEqual(3);
  });

  it('阶段 3 落定核查：续跑轮里上轮已写入的任务不再重复提醒', async () => {
    // 真机三连判例（2026-12-11）：任务在前一轮已写盘，续跑/审计轮只交文字时
    // 被判零动作、再烧一轮。记账口径改为当前任务段：段内已有成功的改世界
    // 工具结果即算已动手。
    const engine = new AgentLoopEngine();
    let round = 0;
    const llm: LLMAdapter = {
      stream: () => {
        round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          yield { type: 'content', content: '已完成，见 index.html。' };
          yield { type: 'done', content: '已完成，见 index.html。', toolCalls: [] };
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const history: Message[] = [
      { role: 'system', content: 'Code.' },
      { role: 'user', content: '帮我做一个贪吃蛇小游戏' },
      { role: 'tool', content: 'written', toolCallId: 'w1', toolName: 'write_file' },
    ];
    const historyBefore = JSON.stringify(history);
    const events = await collect(engine.continue(
      { sessionId: 's-resume', newUserPrompt: '继续', messages: history, budget: STD_BUDGET, userInternal: true },
      baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'written', success: true, duration: 1 }),
          getMetadata: () => undefined,
          getTools: () => [WRITE_TOOL],
        },
        toolsDefs: [WRITE_TOOL],
        userRequestText: '帮我做一个贪吃蛇小游戏',
      }),
    ));
    expect(round).toBe(1);
    expect(JSON.stringify(history)).toBe(historyBefore);
    const completed = events.find((e) => e.type === 'Completed');
    expect(completed).toBeDefined();
    if (completed && completed.type === 'Completed') {
      expect((completed.payload.messages ?? []).some((m) => m.content.includes('completion_audit'))).toBe(false);
    }
  });

  it('阶段 3 落定核查：纯问答零动作直接收尾，不被推去动手', async () => {
    const engine = new AgentLoopEngine();
    let round = 0;
    const llm: LLMAdapter = {
      stream: () => {
        round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          yield { type: 'content', content: '闭包是函数与其词法环境的组合。' };
          yield { type: 'done', content: '闭包是函数与其词法环境的组合。', toolCalls: [] };
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-qa', systemPrompt: 'Code.', userPrompt: '什么是闭包？', budget: STD_BUDGET },
      baseCtx({ llm }),
    ));
    expect(round).toBe(1);
    expect(events.find((e) => e.type === 'Completed')?.payload.finalOutput).toContain('闭包');
  });

  it('阶段 3 落定核查：只读验证任务不逼改工作区（2026-12-25 复测第 2 项）', async () => {
    const engine = new AgentLoopEngine();
    let round = 0;
    const llm: LLMAdapter = {
      stream: () => {
        round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          yield { type: 'content', content: 'ROUND7-OK' };
          yield { type: 'done', content: 'ROUND7-OK', toolCalls: [] };
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-readonly', systemPrompt: 'Code.', userPrompt: '只读运行测试，不要修改任何文件', budget: STD_BUDGET },
      baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'ok', success: true, duration: 1 }),
          getMetadata: () => undefined,
          getTools: () => [WRITE_TOOL],
        },
        toolsDefs: [WRITE_TOOL],
        userRequestText: '只读运行测试，不要修改任何文件',
      }),
    ));
    expect(round).toBe(1);
    const completed = events.find((e) => e.type === 'Completed');
    expect(completed?.type === 'Completed' && completed.payload.finalOutput).toBe('ROUND7-OK');
    expect(completed?.type === 'Completed'
      && (completed.payload.messages ?? []).some((m) => m.content.includes('completion_audit'))).toBe(false);
  });

  it('阶段 3 落定核查：只执行命令且不要改写按只读处理，不再追着模型问变更', async () => {
    const engine = new AgentLoopEngine();
    let round = 0;
    const llm: LLMAdapter = {
      stream: () => {
        round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          yield { type: 'content', content: '命令真实退出码是 3。' };
          yield { type: 'done', content: '命令真实退出码是 3。', toolCalls: [] };
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const prompt = '只执行一条命令，不要改写：node -e "console.log(1)" 2>&1 | tail -5';
    const events = await collect(engine.run(
      { sessionId: 's-command-readonly', systemPrompt: 'Code.', userPrompt: prompt, budget: STD_BUDGET },
      baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'ok', success: true, duration: 1 }),
          getMetadata: () => undefined,
          getTools: () => [WRITE_TOOL],
        },
        toolsDefs: [WRITE_TOOL],
        userRequestText: prompt,
      }),
    ));
    expect(round).toBe(1);
    const completed = events.find((e) => e.type === 'Completed');
    expect(completed?.type === 'Completed'
      && (completed.payload.messages ?? []).some((m) => m.content.includes('completion_audit'))).toBe(false);
  });

  it('阶段 3 落定核查：请求不含施工动词且只跑了只读命令（即使失败）时按效果跳过', async () => {
    const engine = new AgentLoopEngine();
    let round = 0;
    const llm: LLMAdapter = {
      stream: (messages) => {
        const r = round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          if (r === 0) {
            const args = JSON.stringify({ command: 'node -e "process.exit(3)" 2>&1 | tail -5' });
            yield { type: 'tool_call_delta', index: 0, name: 'execute_command', arguments: args };
            yield { type: 'done', content: '', toolCalls: [{ id: 'c1', index: 0, function: { name: 'execute_command', arguments: args } }] };
          } else {
            yield { type: 'content', content: '退出码是 3。' };
            yield { type: 'done', content: '退出码是 3。', toolCalls: [] };
          }
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const adapter: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'Error: exit code 3', success: false, duration: 3 }),
      getMetadata: () => undefined,
      getTools: () => [EXECUTE_COMMAND_TOOL],
    };
    const prompt = '运行一下这条命令看看输出';
    const events = await collect(engine.run(
      { sessionId: 's-read-only-effects', systemPrompt: 'Code.', userPrompt: prompt, budget: STD_BUDGET },
      baseCtx({ llm, tools: adapter, toolsDefs: [EXECUTE_COMMAND_TOOL], userRequestText: prompt }),
    ));
    expect(round).toBe(2);
    const completed = events.find((e) => e.type === 'Completed');
    expect(completed?.type === 'Completed'
      && (completed.payload.messages ?? []).some((m) => m.content.includes('completion_audit'))).toBe(false);
  });

  it('阶段 3 落定核查：每回合最多注入一次，模型说明只读/无变更后不再循环追问', async () => {
    const engine = new AgentLoopEngine();
    let round = 0;
    const llm: LLMAdapter = {
      stream: () => {
        round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          const text = `这是第 ${round} 次只读说明，没有修改工作区。`;
          yield { type: 'content', content: text };
          yield { type: 'done', content: text, toolCalls: [] };
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-audit-cap', systemPrompt: 'Code.', userPrompt: '帮我实现一个计数器', budget: STD_BUDGET },
      baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'written', success: true, duration: 1 }),
          getMetadata: () => undefined,
          getTools: () => [WRITE_TOOL],
        },
        toolsDefs: [WRITE_TOOL],
      }),
    ));
    expect(round).toBe(2);
    const completed = events.find((e) => e.type === 'Completed');
    const auditCount = completed?.type === 'Completed'
      ? (completed.payload.messages ?? []).filter((m) => m.content.includes('<completion_audit>')).length
      : 0;
    expect(auditCount).toBe(1);
  });

  it('验证脚本自身断言失败时在退化提示里点明先分脚本/产品再重跑一次', async () => {
    const engine = new AgentLoopEngine();
    const seenRounds: Message[][] = [];
    let round = 0;
    const llm: LLMAdapter = {
      stream: (messages) => {
        seenRounds.push([...messages]);
        const r = round++;
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          if (r === 0) {
            const args = JSON.stringify({ command: 'node game/verify.js' });
            yield { type: 'tool_call_delta', index: 0, name: 'execute_command', arguments: args };
            yield { type: 'done', content: '', toolCalls: [{ id: 'c1', index: 0, function: { name: 'execute_command', arguments: args } }] };
          } else {
            yield { type: 'content', content: '已修复并验证。' };
            yield { type: 'done', content: '已修复并验证。', toolCalls: [] };
          }
        })();
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const adapter: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => ({
        id: tc.id,
        toolName: tc.function.name,
        result: 'Error: Command failed with exit code 1: AssertionError [ERR_ASSERTION]\n    at file:///ws/game/verify.js:12:3',
        success: false,
        duration: 3,
      }),
      getMetadata: () => undefined,
      getTools: () => [EXECUTE_COMMAND_TOOL],
    };
    await collect(engine.run(
      { sessionId: 's-self-fail', systemPrompt: 'Code.', userPrompt: '运行验证', budget: STD_BUDGET },
      baseCtx({
        llm,
        tools: adapter,
        toolsDefs: [EXECUTE_COMMAND_TOOL],
        userRequestText: '运行验证',
      }),
    ));
    const round2 = seenRounds[1].map((m) => m.content).join('\n');
    expect(round2).toContain('verification script itself');
    expect(round2).toContain('verify.js');
  });

  it('空工作区扫家目录被拦下：不执行 find，合成拒绝喂回模型（2026-12-25 复测第 3 项）', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL]);
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'execute_command', toolArgs: JSON.stringify({ command: 'find /Users/ericever -maxdepth 5 -name package.json' }) }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL],
      workspaceDir: '/Users/ericever/.pure/workspace/73657373696f6e',
    });
    const events = await collect(engine.run(
      { sessionId: 's-broad-search', systemPrompt: 'X', userPrompt: '找到项目', budget: STD_BUDGET },
      ctx,
    ));
    expect(adapter.executions).toHaveLength(0);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(1);
    expect(String((refusals[0]!.payload as { result: { result: string } }).result.result)).toContain('home directory');
  });

  it('reasoning 硬顶：单轮思考越顶后截断并注入内部提示，第二轮见提示后正常收尾', async () => {
    const prev = process.env.PURE_REASONING_CAP_CHARS;
    process.env.PURE_REASONING_CAP_CHARS = '100';
    try {
      const engine = new AgentLoopEngine();
      const seenRounds: Message[][] = [];
      let round = 0;
      let firstFinallyRan = false;
      const llm: LLMAdapter = {
        stream: (messages) => {
          seenRounds.push([...messages]);
          const r = round++;
          if (r === 0) {
            return (async function* (): AsyncGenerator<LLMChunk, void, void> {
              try {
                yield { type: 'reasoning', content: 'r'.repeat(60) };
                yield { type: 'reasoning', content: 'r'.repeat(60) }; // 累计 120 > 硬顶 100
                yield { type: 'content', content: 'SHOULD-NOT-REACH' };
              } finally {
                firstFinallyRan = true;
              }
            })();
          }
          return (async function* (): AsyncGenerator<LLMChunk, void, void> {
            yield { type: 'content', content: 'Done after cut.' };
            yield { type: 'done', content: 'Done after cut.', toolCalls: [] };
          })();
        },
        complete: async () => ({ content: 'x', toolCalls: [] }),
      };
      const events = await collect(engine.run(
        { sessionId: 's-cap', systemPrompt: 'Code.', userPrompt: 'do it', budget: STD_BUDGET },
        baseCtx({ llm }),
      ));
      // 截断真的关了底层流（finally 跑了），且越顶后的 chunk 没被消费
      expect(firstFinallyRan).toBe(true);
      const completed = events.find(e => e.type === 'Completed');
      expect(completed?.payload.isComplete).toBe(true);
      expect(completed?.payload.finalOutput).toBe('Done after cut.');
      // 第二轮消息里有硬顶内部提示，且没有 SHOULDN'T-REACH 内容
      const secondRoundText = seenRounds[1]?.map(m => String((m as { content?: unknown }).content ?? '')).join('\n') ?? '';
      expect(secondRoundText).toContain('hit the hard cap and the stream was stopped');
      expect(secondRoundText).not.toContain('SHOULD-NOT-REACH');
    } finally {
      if (prev === undefined) delete process.env.PURE_REASONING_CAP_CHARS; else process.env.PURE_REASONING_CAP_CHARS = prev;
    }
  });

  it('never drains when no steering channel is wired (byte-identical legacy path)', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: textLLM('plain completion') });
    const events = await collect(engine.run(
      { sessionId: 's-nosteer', systemPrompt: 'Code.', userPrompt: 'hi', budget: STD_BUDGET },
      ctx,
    ));
    expect(events.some(e => e.type === 'SteerInjected')).toBe(false);
    expect(events.find(e => e.type === 'Completed')?.payload.finalOutput).toBe('plain completion');
  });

  it('injects a wrap-up directive after consecutive web-research rounds', async () => {
    const engine = new AgentLoopEngine();
    const tools: ToolDefinition[] = [
      { name: 'web_search', description: 'search', input_schema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'researcher_web', description: 'research', input_schema: { type: 'object', properties: { prompt: { type: 'string' } } } },
      { name: 'web_fetch', description: 'fetch', input_schema: { type: 'object', properties: { url: { type: 'string' } } } },
    ];
    const ctx = baseCtx({
      llm: multiRoundLLM(
        [
          { toolName: 'web_search', toolArgs: '{"query":"a"}' },
          { toolName: 'web_search', toolArgs: '{"query":"b"}' },
          { toolName: 'researcher_web', toolArgs: '{"prompt":"c"}' },
          { toolName: 'web_fetch', toolArgs: '{"url":"https://x"}' },
        ],
        'Final answer.',
      ),
      tools: echoToolAdapter(tools),
      toolsDefs: tools,
    });

    const events = await collect(engine.run(
      { sessionId: 's-research-cap', systemPrompt: 'You are helpful.', userPrompt: 'Research this', budget: STD_BUDGET },
      ctx,
    ));

    const completed = events.find(e => e.type === 'Completed') as any;
    expect(completed).toBeDefined();
    const messages = completed.payload.messages as Message[];
    const wrapUp = messages.find((m) => m.role === 'user' && m.content.includes('consecutive web research rounds'));
    expect(wrapUp).toBeDefined();
    expect(wrapUp!.content).toContain('the research budget line');
    expect(wrapUp!.content).toContain('is your call');
  });

  // 审计批 5⑧：失败的检索轮同样是检索轮。此前失败策略分支的 continue 跳过
  // streak 更新——全检索轮全失败（搜索服务挂了、全被限流）恰是最需要「别再
  // 搜了，用手头证据收束」的时刻，守卫却在那里永不触发。
  it('fires the research wrap-up through the FAILURE branch too when failed rounds pile up', async () => {
    const engine = new AgentLoopEngine();
    const tools: ToolDefinition[] = [
      { name: 'web_search', description: 'search', input_schema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'researcher_web', description: 'research', input_schema: { type: 'object', properties: { prompt: { type: 'string' } } } },
    ];
    const allFail: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => ({
        id: tc.id,
        toolName: tc.function.name,
        error: 'search backend down',
        success: false,
        duration: 5,
      }),
      getMetadata: () => undefined,
      getTools: () => tools,
    };
    const ctx = baseCtx({
      llm: multiRoundLLM(
        [
          { toolName: 'web_search', toolArgs: '{"query":"a"}' },
          { toolName: 'web_search', toolArgs: '{"query":"b"}' },
          { toolName: 'researcher_web', toolArgs: '{"prompt":"c"}' },
          { toolName: 'web_search', toolArgs: '{"query":"d"}' },
        ],
        'Giving up gracefully.',
      ),
      tools: allFail,
      toolsDefs: tools,
      failurePolicy: { decide: () => ({ kind: 'retry' as const, hint: 'adapt the call' }) },
    });

    const events = await collect(engine.run(
      { sessionId: 's-research-fail', systemPrompt: 'You are helpful.', userPrompt: 'Research this', budget: STD_BUDGET },
      ctx,
    ));

    const completed = events.find(e => e.type === 'Completed') as any;
    expect(completed).toBeDefined();
    const messages = completed.payload.messages as Message[];
    const wrapUp = messages.find((m) => m.role === 'user' && m.content.includes('consecutive web research rounds'));
    expect(wrapUp).toBeDefined();
    expect(wrapUp!.content).toContain('the research budget line');
    expect(wrapUp!.content).toContain('is your call');
  });

  // 审计批 5③：验证失败的恢复提示是给模型的机制指令。漏标 internal 会渲染
  // 成用户气泡（语言判定已搬宿主，但 internal 纪律是渲染层契约，不变）。
  it('marks the VERIFY recovery hint internal so it is not mistaken for user speech', async () => {
    const engine = new AgentLoopEngine();
    let decideCalls = 0;
    const ctx = baseCtx({
      llm: textLLM('buggy code'),
      verifier: {
        evaluate: async () => ({ passed: false, feedback: 'missing null check', evidence: [] }),
      },
      failurePolicy: {
        decide: () => {
          decideCalls++;
          return decideCalls >= 2
            ? { kind: 'stop' as const, reason: 'verify kept failing' }
            : { kind: 'retry' as const, hint: 'fix the null check and resubmit' };
        },
      },
    });

    const events = await collect(engine.run(
      { sessionId: 's-verify-hint', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const interrupted = events.find(e => e.type === 'Interrupted') as any;
    expect(interrupted).toBeDefined();
    const messages = interrupted.payload.messages as Message[];
    const hints = messages.filter((m) => m.role === 'user' && m.content.includes('fix the null check and resubmit'));
    expect(hints.length).toBe(1);
    expect(hints[0].internal).toBe(true);
  });

  // ═══ LLM error handling ═══

  it('emits Error event when LLM stream throws', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: errorLLM('connection refused') });

    const events = await collect(engine.run(
      { sessionId: 's4', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const err = events.find(e => e.type === 'Error');
    const completed = events.find(e => e.type === 'Completed');

    expect(err).toBeDefined();
    if (err && err.type === 'Error') {
      expect(err.payload.code).toBe('LLM_STREAM_ERROR');
      expect(err.payload.message).toContain('connection refused');
      expect(err.payload.recoverable).toBe(false);
    }
    expect(completed).toBeUndefined();
    // Terminal-event guarantee: consumers (chat.ts) key cleanup on Completed
    // OR Interrupted — a bare Error used to strand them with empty state.
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    if (interrupted && interrupted.type === 'Interrupted') {
      expect(interrupted.payload.reason).toContain('llm_stream_error');
    }
  });

  // ═══ continueGuard: premature text-only stops are recovered ═══

  it('re-enters THINK when the guard says plan work remains', async () => {
    // 这条用例只测 continueGuard 自身：关掉阶段 3 落定核查，否则「build it +
    // 零写入」会再叠上核查提醒，把 nudge 计数搅成两个机制的合计。
    const prevAudit = process.env.PURE_COMPLETION_AUDIT;
    process.env.PURE_COMPLETION_AUDIT = '0';
    try {
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        yield { type: 'done', content: calls === 1 ? 'progress report' : 'all done', toolCalls: [] };
      },
      complete: async () => ({ content: 'all done', toolCalls: [] }),
    };
    let consultations = 0;
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm,
      continueGuard: ({ guardContinues }) => {
        consultations++;
        return guardContinues === 0 ? 'continue: stage 2 remains' : false;
      },
    });

    const events = await collect(engine.run(
      { sessionId: 'guard-1', systemPrompt: 'X', userPrompt: 'build it', budget: STD_BUDGET },
      ctx,
    ));

    expect(calls).toBe(2); // premature stop → nudge → real finish
    // Consulted at the premature stop AND once more at the real ending —
    // but only ONE nudge was injected.
    expect(consultations).toBe(2);
    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
    if (completed && completed.type === 'Completed') {
      expect(completed.payload.finalOutput).toBe('all done');
    }
    // The nudge rode into the model context as an internal user message.
    const completedMsgs = completed && completed.type === 'Completed' ? (completed.payload.messages ?? []) : [];
    expect(completedMsgs.some(m => m.role === 'user' && m.internal && m.content?.includes('stage 2 remains'))).toBe(true);
    } finally {
      if (prevAudit === undefined) delete process.env.PURE_COMPLETION_AUDIT; else process.env.PURE_COMPLETION_AUDIT = prevAudit;
    }
  });

  it('caps guard re-entries at three even when the guard always wants more', async () => {
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        yield { type: 'done', content: `report ${calls}`, toolCalls: [] };
      },
      complete: async () => ({ content: 'report', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, continueGuard: () => 'keep going' });

    const events = await collect(engine.run(
      { sessionId: 'guard-2', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // 1 initial + 3 nudged rounds, then the guard budget is exhausted.
    expect(calls).toBe(4);
    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
  });

  it('ends immediately when the guard returns false', async () => {
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        yield { type: 'done', content: 'final', toolCalls: [] };
      },
      complete: async () => ({ content: 'final', toolCalls: [] }),
    };
    let consulted = 0;
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm,
      continueGuard: () => { consulted++; return false; },
    });

    const events = await collect(engine.run(
      { sessionId: 'guard-3', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(calls).toBe(1);
    expect(consulted).toBe(1);
    expect(events.find(e => e.type === 'Completed')).toBeDefined();
  });

  it('nudges an empty final round through the guard budget', async () => {
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        yield { type: 'done', content: '', toolCalls: [] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, continueGuard: () => false }); // guard declines; empty-output nudge applies

    const events = await collect(engine.run(
      { sessionId: 'guard-4', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // 1 empty round + 3 empty-output nudges (shared guard budget), then the
    // turn terminates instead of "completing" on silence.
    expect(calls).toBe(4);
    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
  });

  it('recovers a tool call whose stream was cut off before done', async () => {
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        if (calls === 1) {
          // Tool call starts streaming, then the stream dies with NO done
          // chunk — the legacy path silently dropped this call.
          yield { type: 'tool_call_delta', index: 0, name: 'write_file', arguments: '{"path"' };
          return;
        }
        yield { type: 'done', content: 'recovered and finished', toolCalls: [] };
      },
      complete: async () => ({ content: 'recovered and finished', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm });

    const events = await collect(engine.run(
      { sessionId: 'guard-5', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(calls).toBe(2); // cut-off call re-issued instead of dropped
    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
    const completedMsgs = completed && completed.type === 'Completed' ? (completed.payload.messages ?? []) : [];
    expect(completedMsgs.some(m => m.role === 'user' && m.internal && m.content?.includes('cut off mid-stream'))).toBe(true);
  });

  // ═══ BudgetManager: check() override via tiny budget ═══

  it('emits Interrupted when token budget is exceeded', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: textLLM('A'.repeat(500)),
      budget: { ...STD_BUDGET, maxTotalTokens: 10, hardMaxTokens: 10, graceTurns: 0 },
    });

    const events = await collect(engine.run(
      { sessionId: 's5', systemPrompt: 'X', userPrompt: 'A'.repeat(200), budget: ctx.budget },
      ctx,
    ));

    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toBe('Budget exceeded');
  });

  it('preserves in-flight partial answer on aborted (Ctrl+C) interrupt', async () => {
    const ac = new AbortController();
    // A transport that streams a partial answer, then waits for the consumer to
    // abort and surfaces the interruption — mirroring a real stream cut mid-text.
    // Regression: the partial text must be persisted in the interrupted
    // checkpoint, otherwise interrupted turns vanish from history.
    const partialLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'content', content: 'partial answer that was still streaming' };
        while (!ac.signal.aborted) {
          await new Promise((r) => setTimeout(r, 1));
        }
        throw new Error('aborted');
      },
      complete: async () => ({ content: 'x', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: partialLLM, signal: ac.signal });
    const gen = engine.run(
      { sessionId: 's-partial', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    );
    const collected = collect(gen);
    // Abort only AFTER the stream has emitted its partial answer, mirroring a
    // real Ctrl+C mid-response — so the engine's aborted-branch must persist the
    // in-flight text rather than aborting before the stream even starts.
    const abortTimer = setTimeout(() => ac.abort(), 0);
    const events = await collected;
    clearTimeout(abortTimer);

    const interrupted = events.find((e) => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toBe('aborted');
    const msgs = interrupted!.payload.messages ?? [];
    const last = msgs[msgs.length - 1];
    expect(last?.role).toBe('assistant');
    expect(String((last as any).content)).toContain('partial answer that was still streaming');
  });

  it('emits Interrupted when turn budget is exceeded', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: multiRoundLLM(
        Array.from({ length: 5 }, (_, i) => ({ toolName: 'read_file', toolArgs: `{"path":"f${i}.ts"}` })),
        'final',
      ),
      tools: echoToolAdapter([READ_FILE_TOOL]),
      toolsDefs: [READ_FILE_TOOL],
      budget: { ...STD_BUDGET, maxTurns: 2, hardMaxTurns: 2, graceTurns: 0 },
    });

    const events = await collect(engine.run(
      { sessionId: 's6', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    // With maxTurns=2 and the tool loop taking multiple turns, max_turns fires first
    expect(['Budget exceeded', 'max_turns']).toContain(interrupted!.payload.reason);
  });

  // ═══ Verifier integration ═══

  it('calls verifier and passes through on success', async () => {
    const engine = new AgentLoopEngine();
    let wasVerified = false;
    const ctx = baseCtx({
      llm: textLLM('optimised code'),
      verifier: {
        evaluate: async (params) => {
          wasVerified = true;
          return { passed: true };
        },
      },
    });

    const events = await collect(engine.run(
      { sessionId: 's7', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(wasVerified).toBe(true);
    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
    expect(completed!.payload.verification?.status).toBe('passed');
    expect(completed!.payload.verification?.evidence[0].checkName).toBe('verifier');
  });

  it('emits VERIFY_FAILED error and loops back to THINK', async () => {
    const engine = new AgentLoopEngine();
    let verifyCount = 0;
    const ctx = baseCtx({
      llm: textLLM('buggy code'),
      verifier: {
        evaluate: async () => {
          verifyCount++;
          return { passed: false, feedback: 'missing null check', evidence: [{ id: 'check-1', checkName: 'null-check', status: 'failed', summary: 'missing null check', source: 'engine', timestamp: Date.now() }] };
        },
      },
    });

    const events = await collect(engine.run(
      { sessionId: 's8', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const verifyErrors = events.filter(e => e.type === 'Error' && e.payload.code === 'VERIFY_FAILED');
    const completed = events.find(e => e.type === 'Completed');

    // VERIFY_FAILED should be emitted each time verify runs
    expect(verifyErrors.length).toBeGreaterThan(0);
    if (verifyErrors[0] && verifyErrors[0].type === 'Error') {
      expect(verifyErrors[0].payload.message).toContain('missing null check');
    }

    // Eventually budget is exceeded and we get Completed with interrupted: true
    expect(completed).toBeDefined();
    // The loop should have tried verification > 1 time
    expect(verifyCount).toBeGreaterThan(1);
    expect(completed!.payload.verification?.status).toBe('failed');
    expect(completed!.payload.verification?.evidence[0].checkName).toBe('null-check');
  });

  it('空轮不重发同一请求：验证失败后补「只出了思考」的机制指令（HY4 判例）', async () => {
    // 2026-12-13 HY4 真机：模型每轮只回思考、无正文无工具调用，messages
    // 里不留痕迹；验证反馈又被 instructionNote 去重，重发的请求与失败轮
    // 逐字节相同，于是确定性地再空一遍（7 轮空转）。空轮必须换一条请求发。
    const engine = new AgentLoopEngine();
    const requests: string[] = [];
    const ctx = baseCtx({
      llm: {
        stream: async function* (messages: unknown[]): AsyncGenerator<LLMChunk, void, void> {
          requests.push(JSON.stringify(messages));
          yield { type: 'done', content: '', toolCalls: [] };
        },
        complete: async () => ({ content: '', toolCalls: [] }),
      },
      verifier: {
        evaluate: async () => ({
          passed: false,
          feedback: '[non-empty-output] Assistant produced empty output',
          evidence: [{ id: 'e1', checkName: 'non-empty-output', status: 'failed' as const, summary: 'empty', source: 'engine' as const, timestamp: Date.now() }],
        }),
      },
    });

    await collect(engine.run(
      { sessionId: 's8-empty', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(requests.length).toBeGreaterThan(2);
    // 任何一轮都不与上一轮逐字节相同（确定性重现的入口被堵住）。
    const duplicates = requests.filter((r, i) => i > 0 && r === requests[i - 1]);
    expect(duplicates).toHaveLength(0);
    // 去重挡掉的验证提示由空轮指令接管，且只对空轮补，不污染正常轮。
    expect(requests.slice(2).some((r) => r.includes('reasoning only'))).toBe(true);
  });

  it('把漏在思考里的 <tool_call> XML 还原成真调用（HY4 空轮判例）', async () => {
    // 2026-12-13 HY4 真机：模型把调用写成 GLM 风格 XML 塞进 reasoning_content，
    // 正文与 tool_calls 全空——引擎当空轮，阶梯反复重问，任务零推进。
    // 恢复规则：正文空 + 无真调用 + reasoning 里有完整调用时，认出并执行。
    const executed: string[] = [];
    let calls = 0;
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: {
        stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
          calls++;
          if (calls === 1) {
            yield { type: 'reasoning', content: '<tool_calls:9a1b>' };
            yield { type: 'reasoning', content: '<tool_call:9a1b>execute_command<arg_key:9a1b>command</arg_key:9a1b><arg_value:9a1b>echo hi</arg_value:9a1b></tool_call:9a1b>' };
            yield { type: 'reasoning', content: '</tool_calls:9a1b>' };
            yield { type: 'done', content: '', toolCalls: [] };
            return;
          }
          yield { type: 'done', content: 'done', toolCalls: [] };
        },
        complete: async () => ({ content: 'done', toolCalls: [] }),
      },
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => {
          executed.push(`${tc.function.name}:${tc.function.arguments}`);
          return { id: tc.id, toolName: tc.function.name, result: 'hi', success: true, duration: 1 };
        },
        getMetadata: () => undefined,
        getTools: () => [EXEC_TOOL],
      },
      toolsDefs: [EXEC_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's8-leaked', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(executed).toEqual(['execute_command:{"command":"echo hi"}']);
    expect(events.some((e) => e.type === 'ToolResult')).toBe(true);
    expect(calls).toBe(2);
  });

  it('handles verifier throwing', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: textLLM('code'),
      verifier: {
        evaluate: async () => { throw new Error('verifier crash'); },
      },
    });

    const events = await collect(engine.run(
      { sessionId: 's9', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const verifyError = events.find(e => e.type === 'Error' && e.payload.code === 'VERIFIER_ERROR');
    const completed = events.find(e => e.type === 'Completed');
    expect(verifyError).toBeDefined();
    if (verifyError && verifyError.type === 'Error') {
      expect(verifyError.payload.message).toContain('verifier crash');
    }
    // Still completes gracefully
    expect(completed).toBeDefined();
  });

  // ═══ Tool failure handling ═══

  it('records failed tool results and continues', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"missing.ts"}', 'File not readable.'),
      tools: failToolAdapter([READ_FILE_TOOL], 'read_file'),
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's10', systemPrompt: 'X', userPrompt: 'Read missing.ts', budget: STD_BUDGET },
      ctx,
    ));

    const toolResults = events.filter(e => e.type === 'ToolResult');
    const completed = events.find(e => e.type === 'Completed');

    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].payload.result.success).toBe(false);
    expect(toolResults[0].payload.result.error).toBe('tool execution failed');
    expect(completed).toBeDefined();
  });

  // ═══ B3.6 — failure status facts for the next turn ═══

  it('records the ladder state after a failed tool round so the next turn can see it', async () => {
    resetFailureStatusForTests();
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"missing.ts"}', 'File not readable.'),
      tools: failToolAdapter([READ_FILE_TOOL], 'read_file'),
      toolsDefs: [READ_FILE_TOOL],
      failurePolicy: new DefaultFailurePolicy(),
    });

    await collect(engine.run(
      { sessionId: 's10-fail-status', systemPrompt: 'X', userPrompt: 'Read missing.ts', budget: STD_BUDGET },
      ctx,
    ));

    const facts = takeFailureStatusFacts('s10-fail-status');
    expect(facts).toContain('FAILURE LADDER');
    expect(facts).toContain('read_file');
    expect(facts).toContain('tool execution failed');
    // One-shot: the host fact belongs to the turn that just ended.
    expect(takeFailureStatusFacts('s10-fail-status')).toBe('');
  });

  it('drops the status once a later tool round is clean', async () => {
    resetFailureStatusForTests();
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: multiRoundLLM([
        { toolName: 'read_file', toolArgs: '{"path":"missing.ts"}' },
        { toolName: 'list_files', toolArgs: '{"path":"."}' },
      ], 'Recovered.'),
      tools: failToolAdapter([READ_FILE_TOOL, LIST_FILES_TOOL], 'read_file'),
      toolsDefs: [READ_FILE_TOOL, LIST_FILES_TOOL],
      failurePolicy: new DefaultFailurePolicy(),
    });

    await collect(engine.run(
      { sessionId: 's10b-clean-status', systemPrompt: 'X', userPrompt: 'Read then list', budget: STD_BUDGET },
      ctx,
    ));

    expect(takeFailureStatusFacts('s10b-clean-status')).toBe('');
  });

  // ═══ v1.9.7 — every failed execution degrades subsequent thinking ═══

  it('injects a degradation note after a failed tool call (no policy)', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"missing.ts"}', 'File not readable.'),
      tools: failToolAdapter([READ_FILE_TOOL], 'read_file'),
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's10b', systemPrompt: 'X', userPrompt: 'Read missing.ts', budget: STD_BUDGET },
      ctx,
    ));

    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
    const note = completed!.payload.messages!.find(
      m => m.role === 'user' && m.content.includes('Degrade this approach'),
    );
    expect(note).toBeDefined();
    expect(note!.content).toContain('read_file');
    expect(note!.content).toContain('tool execution failed');
    expect(note!.content).toContain('do NOT repeat the exact same call');
    expect(note!.content).toContain('Prefer approaches that have already proven successful this session');
  });

  it('skips the degradation note when the tool result already carries a do-not-retry directive', async () => {
    const engine = new AgentLoopEngine();
    const directive = 'HTTP 403 — fetch failed on all tiers; Do NOT retry web_fetch on this URL; use web_search to find a mirror.';
    const guidedAdapter: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => ({
        id: tc.id,
        toolName: tc.function.name,
        result: undefined,
        error: directive,
        success: false,
        duration: 3,
      }),
      getMetadata: () => undefined,
      getTools: () => [READ_FILE_TOOL],
    };
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"missing.ts"}', 'Done.'),
      tools: guidedAdapter,
      toolsDefs: [READ_FILE_TOOL],
    });
    const events = await collect(engine.run(
      { sessionId: 's10b-guided', systemPrompt: 'X', userPrompt: 'Read missing.ts', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed');
    const userNotes = completed!.payload.messages!
      .filter(m => m.role === 'user' && m.internal)
      .map(m => m.content);
    expect(userNotes.some(c => c.includes('Degrade this approach'))).toBe(false);
    // 失败原文本身仍留在 tool 结果里，不丢信息。
    expect(completed!.payload.messages!.some(m => m.role === 'tool' && m.content.includes('Do NOT retry web_fetch'))).toBe(true);
  });

  it('injects the degradation note alongside the policy hint on retry', async () => {
    const engine = new AgentLoopEngine();
    const retryPolicy = { decide: () => ({ kind: 'retry' as const, hint: 'try again, simpler' }) };
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"missing.ts"}', 'File not readable.'),
      tools: failToolAdapter([READ_FILE_TOOL], 'read_file'),
      toolsDefs: [READ_FILE_TOOL],
      failurePolicy: retryPolicy,
    });

    const events = await collect(engine.run(
      { sessionId: 's10c', systemPrompt: 'X', userPrompt: 'Read missing.ts', budget: STD_BUDGET },
      ctx,
    ));

    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
    const userContents = completed!.payload.messages!
      .filter(m => m.role === 'user')
      .map(m => m.content);
    expect(userContents.some(c => c.includes('Degrade this approach'))).toBe(true);
    expect(userContents.some(c => c.includes('try again, simpler'))).toBe(true);
  });

  // ═══ Continue mode ═══

  it('continue() starts from previous messages', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: textLLM('Rust is great!') });

    const prevMessages: Message[] = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'I like Rust.' },
      { role: 'assistant', content: 'Noted!' },
    ];

    const events = await collect(engine.continue(
      { sessionId: 's11', messages: prevMessages, newUserPrompt: 'What did I say?', budget: STD_BUDGET },
      ctx,
    ));

    const completed = events.find(e => e.type === 'Completed');
    expect(completed).toBeDefined();
    expect(completed!.payload.finalOutput).toBe('Rust is great!');
  });

  it('continue() 的轮入消息按 userInternal 带 internal（存档落引擎副本，标记在这里丢就白打了）', async () => {
    const engine = new AgentLoopEngine();
    const prevMessages: Message[] = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'I like Rust.' },
      { role: 'assistant', content: 'Noted!' },
    ];

    // 宿主代劳的续跑（GUI 自动续跑「继续」）：引擎自己的轮入副本必须带标记，
    // 否则回合结束落档的就是没标记的引擎副本（GUI 测试集 [39] 实证）。
    const autoEvents = await collect(engine.continue(
      { sessionId: 's12', messages: prevMessages, newUserPrompt: '继续', budget: STD_BUDGET, userInternal: true },
      baseCtx({ llm: textLLM('继续推进。') }),
    ));
    const autoCompleted = autoEvents.find(e => e.type === 'Completed');
    expect(autoCompleted).toBeDefined();
    const autoEntry = autoCompleted!.payload.messages?.find(m => m.role === 'user' && m.content === '继续');
    expect(autoEntry?.internal).toBe(true);

    // 正向对照：真实用户输入（不带 userInternal）→ 不打标记，重放照常渲染。
    const realEvents = await collect(engine.continue(
      { sessionId: 's13', messages: prevMessages, newUserPrompt: '接着改', budget: STD_BUDGET },
      baseCtx({ llm: textLLM('好的。') }),
    ));
    const realCompleted = realEvents.find(e => e.type === 'Completed');
    expect(realCompleted).toBeDefined();
    const realEntry = realCompleted!.payload.messages?.find(m => m.role === 'user' && m.content === '接着改');
    expect(realEntry?.internal).toBeUndefined();
  });

  // ═══ YieldControl event (G-5 fix) ═══

  it('emits YieldControl with turnNumber and budget snapshot after tool rounds', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: multiRoundLLM(
        [
          { toolName: 'read_file', toolArgs: '{"path":"a.ts"}' },
          { toolName: 'list_files', toolArgs: '{"path":"src"}' },
        ],
        'Done.',
      ),
      tools: echoToolAdapter([READ_FILE_TOOL, LIST_FILES_TOOL]),
      toolsDefs: [READ_FILE_TOOL, LIST_FILES_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-yc', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const controls = events.filter(e => e.type === 'YieldControl');
    // One YieldControl per completed turn (initial + 2 tool rounds → 3 yields)
    expect(controls.length).toBe(3);
    const first = controls[0];
    if (first.type === 'YieldControl') {
      expect(first.payload.turnNumber).toBeGreaterThan(0);
      expect(first.payload.budget.turns.max).toBe(STD_BUDGET.maxTurns);
      expect(typeof first.payload.budget.elapsed).toBe('number');
    }
  });

  it('emits YieldControl on the verify-retry path', async () => {
    const engine = new AgentLoopEngine();
    let verifyCount = 0;
    const ctx = baseCtx({
      llm: textLLM('code'),
      verifier: {
        evaluate: async () => {
          verifyCount++;
          return { passed: verifyCount > 1, feedback: 'needs fix' };
        },
      },
    });

    const events = await collect(engine.run(
      { sessionId: 's-yc2', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const controls = events.filter(e => e.type === 'YieldControl');
    // First verify fails → retry turn yields a YieldControl; second passes.
    expect(controls.length).toBeGreaterThanOrEqual(1);
  });

  // ═══ BudgetWarning event ═══

  it('emits BudgetWarning when approaching limits', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"a.ts"}', 'done'),
      tools: echoToolAdapter([READ_FILE_TOOL]),
      toolsDefs: [READ_FILE_TOOL],
      budget: { ...STD_BUDGET, maxTurns: 2, warningThreshold: 0.5, graceTurns: 3 },
    });

    const events = await collect(engine.run(
      { sessionId: 's12', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    const warnings = events.filter(e => e.type === 'BudgetWarning');
    // With maxTurns=2 and warningThreshold=0.5, after 1 turn (50%) warning fires
    // Then after turn exceeds max, grace kicks in with another warning
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  // ═══ Hooks integration (P1-5) ═══

  it('aborts the run via a before_think hook', async () => {
    const engine = new AgentLoopEngine();
    const hooks = new DefaultHookRouter();
    hooks.register('before_think', () => ({ action: 'abort' as const, reason: 'policy block' }));
    const ctx = baseCtx({ hooks });

    const events = await collect(engine.run(
      { sessionId: 's13', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toBe('Hook aborted before think');
    const completed = events.find(e => e.type === 'Completed');
    expect(completed!.payload.interrupted).toBe(true);
  });

  // ═══ Failure policy integration (P1-5) ═══

  it('escalates consecutive LLM failures until the policy stops the run', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: errorLLM('boom'),
      failurePolicy: new DefaultFailurePolicy(),
      budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 },
    });

    const events = await collect(engine.run(
      { sessionId: 's14', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    // Without a policy this would emit LLM_STREAM_ERROR and stop at once;
    // with the escalating policy it retries/reflects first. The identical
    // error repeats ('boom' every time) → v0.11 repeated-error detection
    // stops after 3 identical repeats (not the generic 6-failure ceiling).
    const llmErrors = events.filter(e => e.type === 'Error' && e.payload.code === 'LLM_STREAM_ERROR');
    expect(llmErrors.length).toBe(0);
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('consecutive failures');
  });

  // ═══ FailurePolicyDecision event (v0.10 §12.3 memory writes) ═══

  it('emits FailurePolicyDecision on every policy decision', async () => {
    const engine = new AgentLoopEngine();
    const policy = {
      decide: (failures: Array<{ type: string; message: string; turnNumber: number }>) => {
        return { kind: 'retry' as const, hint: `retry ${failures.length}` };
      },
    };
    // Two failures → two decisions, then a success stops the retry loop.
    let calls = 0;
    const flakyLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        if (calls <= 2) throw new Error('transient llm error');
        yield { type: 'content', content: 'finally ok' };
        yield { type: 'done', content: 'finally ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const ctx = baseCtx({ llm: flakyLLM, failurePolicy: policy });

    const events = await collect(engine.run(
      { sessionId: 's-policy', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const decisions = events.filter(e => e.type === 'FailurePolicyDecision');
    expect(decisions).toHaveLength(2);
    if (decisions[0]?.type === 'FailurePolicyDecision') {
      expect(decisions[0].payload.action.kind).toBe('retry');
      expect(decisions[0].payload.failure.type).toBe('llm_error');
      expect(decisions[0].payload.failure.message).toContain('transient llm error');
      expect(decisions[0].payload.turnNumber).toBeGreaterThan(0);
    }
    // Session recovered and completed.
    const completed = events.find(e => e.type === 'Completed');
    expect(completed?.payload.isComplete).toBe(true);
  });

  // ═══ 9.1 reactive compaction on a provider context-length rejection ═══

  const OVER_LONG_400 = '400 bad request {"error":{"message":"This model\'s maximum context length is 65536 tokens. However, your messages resulted in 81234 tokens.","type":"invalid_request_error"}}';

  it('recompacts aggressively and retries when the provider rejects the request as too long', async () => {
    const sentLengths: number[] = [];
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        sentLengths.push(messages.length);
        if (calls === 1) throw new Error(OVER_LONG_400);
        yield { type: 'content', content: 'recovered' };
        yield { type: 'done', content: 'recovered', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const compactArgs: Array<{ force?: boolean; aggressive?: boolean } | undefined> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { force?: boolean; aggressive?: boolean }) => {
        compactArgs.push(options);
        const kept = messages.slice(-1);
        return {
          messages: kept,
          evictedMessages: messages.length - kept.length,
          reclaimedTokens: 500,
          estimatedTokens: 5,
        };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine });

    const events = await collect(engine.run(
      { sessionId: 's-reactive', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // The overflow was answered by compacting harder, not by stopping the turn.
    expect(compactArgs).toEqual([{ force: true, aggressive: true }]);
    // The 'start' notice (before the summary call) and the 'done' notice (after
    // it) bracket the compaction — the GUI labels the silent summary window.
    const retries = events.filter(e => e.type === 'ContextCompactRetry');
    expect(retries.length).toBe(2);
    expect(retries[0].payload).toMatchObject({ stage: 'start', attempt: 1 });
    expect(retries[1].payload).toMatchObject({ stage: 'done', attempt: 1, reclaimedTokens: 500 });
    expect(events.some(e => e.type === 'Interrupted')).toBe(false);
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
    // The retry ran against the COMPACTED transcript, not the rejected one.
    expect(sentLengths[0]).toBeGreaterThan(sentLengths[1]);
    expect(sentLengths[1]).toBe(1);
  });

  it('caps reactive recompaction and stops cleanly when the overflow persists', async () => {
    const llm = errorLLM(OVER_LONG_400);
    const compactCalls: Array<{ force?: boolean; aggressive?: boolean; skipSummary?: boolean }> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { force?: boolean; aggressive?: boolean; skipSummary?: boolean }) => {
        compactCalls.push(options ?? {});
        return { messages: messages.slice(0, 1), evictedMessages: 1, reclaimedTokens: 1, estimatedTokens: 1 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy(), budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 } });

    const events = await collect(engine.run(
      { sessionId: 's-reactive-cap', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    // Two reactive passes are spent on the persistently overflowing request;
    // the third compact call is the stop-time salvage (skipSummary).
    const reactive = compactCalls.filter(o => !o.skipSummary);
    expect(reactive).toHaveLength(2);
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('Context window exhausted');
    // 刀3 salvage still ran for the stop itself.
    expect(compactCalls.some(o => o.skipSummary)).toBe(true);
  });

  it('stops cleanly on a context-length rejection when no compactor is wired (engine-side, no ladder grind)', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: errorLLM(OVER_LONG_400), failurePolicy: new DefaultFailurePolicy(), budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 } });

    const events = await collect(engine.run(
      { sessionId: 's-no-compactor', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    expect(events.some(e => e.type === 'ContextCompactRetry')).toBe(false);
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('Context window exhausted');
    // 楔死修复后引擎在 policy 之前直停：decision 由引擎伪造下发（不再走
    // policy 的 context 分支——那条对 llm_error 已不可达）。
    expect(events.some(e => e.type === 'FailurePolicyDecision')).toBe(true);
  });

  // ═══ Proactive pre-send compaction: shed at 85%, not at the provider wall ═══

  it('compacts proactively before the send when the window is near its limit', async () => {
    const sentLengths: number[] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        sentLengths.push(messages.length);
        yield { type: 'content', content: 'ok' };
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    let pressureChecks = 0;
    const compactBeforeSendCalls: number[] = [];
    const contextEngine = {
      needsCompaction: (messages: Message[]) => {
        pressureChecks++;
        // Only the first check is hot; after shedding, the engine must see the
        // smaller transcript and leave the gate open for the rest of the run.
        return pressureChecks === 1 && messages.length > 0;
      },
      compactBeforeSend: async (messages: Message[]) => {
        compactBeforeSendCalls.push(messages.length);
        const kept = messages.slice(-1);
        return { messages: kept, evictedMessages: messages.length - kept.length, reclaimedTokens: 900, estimatedTokens: 10 };
      },
      compact: async (messages: Message[]) => ({ messages }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine });

    // 主动压缩的守卫（2026-12-10）：只有「系统 + 当前用户回合」时无可淘汰，
    // 这里给一段真实历史，确保压的是旧消息而不是当前回合。
    const events = await collect(engine.continue(
      {
        sessionId: 's-proactive',
        messages: [
          { role: 'user', content: 'earlier request' },
          { role: 'assistant', content: 'earlier answer' },
        ],
        newUserPrompt: 'Y',
        budget: STD_BUDGET,
      },
      ctx,
    ));

    expect(compactBeforeSendCalls).toEqual([3]);
    // The request that actually went out carries the compacted transcript.
    expect(sentLengths).toEqual([1]);
    expect(pressureChecks).toBe(2);
    const notices = events.filter(e => e.type === 'ContextCompactRetry');
    expect(notices.map(e => e.payload.stage)).toEqual(['start', 'done']);
    expect(notices[0].payload).toMatchObject({ attempt: 0 });
    expect(notices[1].payload).toMatchObject({ attempt: 0, reclaimedTokens: 900 });
    // 压缩触发原因随 done 事件落账（供 stats.json / turn_settled 校准水位）。
    expect(typeof notices[1].payload.reason).toBe('string');
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
  });

  it('does not advertise compaction on a fresh turn that has nothing older to shed (2026-12-10 hello 判例)', async () => {
    // 小窗口（本地/自建端点）上装配层把提示词填到输入预算上限，85% 软线会
    // 被结构性越过；但新会话只有「系统 + 当前用户回合」，压缩无从下手。
    // 此前这里会发 ContextCompactRetry start → GUI 弹「上下文用得比较多，
    // 正在腾挪空间」，而随后发出去的仍是同一份超线载荷。
    let compactCalls = 0;
    const compactor = {
      needsCompaction: () => true,
      compact: async (msgs: Message[]) => ({ messages: msgs }),
      compactBeforeSend: async (msgs: Message[]) => { compactCalls++; return { messages: msgs }; },
      suggestCompaction: () => ({
        action: 'compact-now' as const,
        trigger: 0.85,
        target: 0.7,
        triggerTokens: 4_352,
        targetTokens: 3_584,
        reason: 'hard-budget' as const,
        disclosure: 'cache window: no hit data · 0-hit streak · 1% headroom left · compaction now (hard-budget)',
      }),
    };
    const sentLengths: number[] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        sentLengths.push(messages.length);
        yield { type: 'content', content: 'hi' };
        yield { type: 'done', content: 'hi', toolCalls: [] };
      },
      complete: async () => ({ content: 'hi', toolCalls: [] }),
    };

    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-fresh-hello', systemPrompt: 'sys', userPrompt: 'hello', budget: STD_BUDGET },
      baseCtx({ llm, contextEngine: compactor }),
    ));

    expect(compactCalls).toBe(0);
    expect(events.some(e => e.type === 'ContextCompactRetry')).toBe(false);
    expect(sentLengths).toEqual([2]);
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
  });

  it('stops asking for proactive compaction when nothing can be shed', async () => {
    let calls = 0;
    const contextEngine = {
      needsCompaction: () => true,
      compactBeforeSend: async (messages: Message[]) => {
        calls++;
        return { messages, evictedMessages: 0, reclaimedTokens: 0, estimatedTokens: 1 };
      },
      compact: async (messages: Message[]) => ({ messages }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"a.ts"}', 'done'),
      tools: echoToolAdapter([READ_FILE_TOOL]),
      toolsDefs: [READ_FILE_TOOL],
      contextEngine,
    });

    await collect(engine.run(
      { sessionId: 's-proactive-stuck', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // Two THINK sends; the second must not pay another (possibly 60s) attempt
    // for a window the compactor already reported it cannot shrink.
    expect(calls).toBe(1);
  });

  it('treats a no-op that returns a fresh array as no replacement (no done event, no state rewrite)', async () => {
    let calls = 0;
    const contextEngine = {
      needsCompaction: () => true,
      compactBeforeSend: async (messages: Message[]) => {
        calls++;
        // 没有实际改写（例如排期重建数组）：不得当作成功换代发 done。
        return {
          messages: messages.map((m) => ({ ...m })),
          compacted: false,
          summarized: false,
          evictedMessages: 0,
          reclaimedTokens: 0,
          estimatedTokens: 1,
        };
      },
      compact: async (messages: Message[]) => ({ messages }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('read_file', '{"path":"a.ts"}', 'done'),
      tools: echoToolAdapter([READ_FILE_TOOL]),
      toolsDefs: [READ_FILE_TOOL],
      contextEngine,
    });

    const events = await collect(engine.run(
      { sessionId: 's-proactive-noop-copy', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(calls).toBe(1);
    const stages = events
      .filter((e) => e.type === 'ContextCompactRetry')
      .map((e) => (e.payload as { stage: string }).stage);
    expect(stages).toEqual(['start']);
  });

  // ═══ 2026-10-29 会话楔死修复：结构性发送失败压小重试，不再阶梯空转 ═══

  // 套餐端点的 400 报文不带英文 context 措辞（1214 参数非法形态）——旧判定
  // 落 generic 走 5-8 轮全量重发阶梯，这里必须被 4xx 判别接住。
  const PLAN_400 = '400 Bad Request: {"error":{"code":"1214","message":"messages 参数非法"}}';

  it('answers a non-context 400 with reactive compaction instead of the failure ladder', async () => {
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        if (calls === 1) throw new Error(PLAN_400);
        yield { type: 'content', content: 'recovered' };
        yield { type: 'done', content: 'recovered', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const compactArgs: Array<{ force?: boolean; aggressive?: boolean; skipSummary?: boolean } | undefined> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { force?: boolean; aggressive?: boolean }) => {
        compactArgs.push(options);
        return { messages: messages.slice(-1), evictedMessages: messages.length - 1, reclaimedTokens: 300, estimatedTokens: 5 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy() });

    const events = await collect(engine.run(
      { sessionId: 's-plan-400', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(compactArgs).toEqual([{ force: true, aggressive: true }]);
    // The ladder never got a turn: no policy decision, no injected hint, no stop.
    expect(events.some(e => e.type === 'FailurePolicyDecision')).toBe(false);
    expect(events.some(e => e.type === 'Interrupted')).toBe(false);
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
    expect(calls).toBe(2);
  });

  it('learns the real window when the provider names one in the rejection body', async () => {
    const learned: number[] = [];
    const llm = errorLLM(OVER_LONG_400);
    const contextEngine = {
      compact: async (messages: Message[]) => ({ messages: messages.slice(-1), evictedMessages: 1, reclaimedTokens: 10, estimatedTokens: 1 }),
      configureBudget: (maxTokens: number) => { learned.push(maxTokens); },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy() });

    await collect(engine.run(
      { sessionId: 's-learn', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // 65536 × 0.85 — the provider's own number, with headroom. Re-learned on
    // every structural rejection (idempotent: the same truth every time).
    expect(learned.length).toBeGreaterThan(0);
    expect(new Set(learned)).toEqual(new Set([Math.floor(65536 * 0.85)]));
  });

  it('answers a repeated identical send failure with the compaction the ladder never had', async () => {
    // 'stream stalled' 分 network 类：第一败走阶梯 retry；第二败同因 → 借道
    // 压缩——大转录被 Shed 后重试收敛，而不是烧满整个阶梯。
    const STALL = 'stream stalled: no data from the LLM API for 180s — the connection likely died. Try the turn again.';
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        if (calls <= 2) throw new Error(STALL);
        yield { type: 'content', content: 'recovered' };
        yield { type: 'done', content: 'recovered', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const compactArgs: Array<{ force?: boolean; aggressive?: boolean; skipSummary?: boolean } | undefined> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { force?: boolean; aggressive?: boolean; skipSummary?: boolean }) => {
        compactArgs.push(options);
        return { messages: messages.slice(-1), evictedMessages: messages.length - 1, reclaimedTokens: 800, estimatedTokens: 5 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy() });

    const events = await collect(engine.run(
      { sessionId: 's-stall', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // call1 fails → ladder retry; call2 fails identically → reactive compact
    // sheds the bloat → call3 converges on the smaller transcript.
    expect(calls).toBe(3);
    expect(compactArgs).toEqual([{ force: true, aggressive: true }]);
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
  });

  it('stops cleanly on a deterministic 400 when no compactor is wired', async () => {
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        throw new Error(PLAN_400);
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, failurePolicy: new DefaultFailurePolicy(), budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 } });

    const events = await collect(engine.run(
      { sessionId: 's-400-no-compactor', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    // One doomed THINK round, not the 5-8-round grind: the provider read and
    // rejected the request, so the ladder's verbatim retries are dead weight.
    // (The second call is the handover wrap-up reusing the same dead adapter —
    // it fails, is caught, and the plain stop reason lands.)
    expect(calls).toBe(2);
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('consecutive failure');
    expect(interrupted!.payload.reason).toContain(PLAN_400);
    const decision = events.find(e => e.type === 'FailurePolicyDecision');
    expect(decision?.type === 'FailurePolicyDecision' && decision.payload.action.kind).toBe('stop');
  });

  it('stops an auth rejection on the FIRST failure — no ladder grind, no compaction round (2026-11-06 nemotron 判例)', async () => {
    // 真机形态：openrouter 管理型 key → 401 User not found。旧行为把 auth
    // 磨满通用阶梯（retry/reflect/degrade×2/stop）+ 一轮白烧的 L2 压缩
    // （压缩器自己也 401），38 秒后才止损。key 不换，重试一百次也是同一个
    // 401——auth 与 context 同性质：首轮即确定性止损，压缩轮一张都不烧。
    const AUTH_401 = '401 Unauthorized: {"error":{"message":"User not found.","code":401}}';
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        throw new Error(AUTH_401);
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const compactCalls: number[] = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { force?: boolean; aggressive?: boolean }) => {
        compactCalls.push(messages.length);
        return { messages: messages.slice(-1), evictedMessages: messages.length - 1, reclaimedTokens: 10, estimatedTokens: 1 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy() });

    const events = await collect(engine.run(
      { sessionId: 's-auth-401', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    // 一次 doomed THINK + 一次 handover（复用死 adapter，失败被 catch 落纯
    // stop reason）——不再是 5 连败阶梯。压缩只剩 stop 收尾的 salvage 一刀
    // （2026-10-29 楔死修复的设计内行为）；旧行为下 reactive 白烧会再加一次。
    expect(calls).toBe(2);
    expect(compactCalls.length).toBe(1);
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('rejected the API credentials');
    expect(interrupted!.payload.reason).toContain(AUTH_401);
    const decision = events.find(e => e.type === 'FailurePolicyDecision');
    expect(decision?.type === 'FailurePolicyDecision' && decision.payload.action.kind).toBe('stop');
  });

  it('stops an image-format rejection as an image problem, never as bad credentials (2026-11-23 大屏 A/B)', async () => {
    // 真机形态：请求里带了不可解码的图片（read_file 当时按扩展名判图）。旧归因
    // 把 request id 里的 403 当状态码，中断卡写「服务拒绝了你的 API key」——
    // 用户会去换一把正常的 key，重发同一张图依旧 400。
    const IMAGE_400 = '400 The request failed because the image format is not supported by the API. Request id: 0217954030527342a2bed297ad64eae2b89e2702342ef978cca44';
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        throw new Error(IMAGE_400);
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, failurePolicy: new DefaultFailurePolicy() });

    const events = await collect(engine.run(
      { sessionId: 's-image-400', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    const reason = interrupted!.payload.reason;
    expect(reason).toContain('rejected an IMAGE');
    expect(reason).not.toContain('API credentials');
    expect(reason).not.toContain('HTTP 401/403');
    expect(reason).toContain(IMAGE_400); // provider 原话保留
    const decision = events.find(e => e.type === 'FailurePolicyDecision');
    expect(decision?.type === 'FailurePolicyDecision' && decision.payload.action.kind).toBe('stop');
  });

  it('self-heals a schema rejection: quarantines the named tool, resends pattern-free, completes', async () => {
    // 2026-11-01 rea 判例：严格端点拒收工具 schema 里的 `\0` 正则转义时，
    // 老行为是搭 4xx 确定性拒绝的便车直接停——但这个 400 有具体的每工具
    // 解法（剥掉 pattern 提示重发）。新行为：点名工具进 quarantine，重发的
    // 清单里该工具不再带任何 pattern，回合照常完成，用户无感。
    const SCHEMA_400 = `400 Bad Request: {"error":{"message":"Invalid schema for function 'rea__x': \\"^[^=\\\\0]+$\\" is not a \\"regex\\"","type":"invalid_request_error"}}`;
    const seenTools: ToolDefinition[][] = [];
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (_messages, tools): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        seenTools.push(structuredClone(tools));
        if (calls === 1) throw new Error(SCHEMA_400);
        yield { type: 'content', content: 'healed' };
        yield { type: 'done', content: 'healed', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm,
      tools: { execute: async () => ({ id: 'x', name: 'x', result: '' }) } as unknown as ToolAdapter,
      toolsDefs: [
        { name: 'rea__x', description: 'x', input_schema: { properties: { k: { type: 'string', pattern: '^[^=\\0]+$' } } } },
        { name: 'clean_tool', description: 'c', input_schema: { properties: { p: { type: 'string', pattern: '^[^\\x00]*$' } } } },
      ],
    });

    // 模块级事件器是进程全局：先清场再断言「一振零披露」，防跨文件顺序地雷。
    resetSchemaQuarantineForTests();
    const events = await collect(engine.run(
      { sessionId: 's-schema-selfheal', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    // First call 400s, second (quarantined) call succeeds — no stop, no ladder.
    expect(calls).toBe(2);
    const schemaOf = (defs: ToolDefinition[], name: string) =>
      (defs.find(d => d.name === name)!.input_schema as { properties: { k?: { pattern?: string }; p?: { pattern?: string } } }).properties;
    expect(schemaOf(seenTools[0], 'rea__x').k!.pattern).toBe('^[^=\\0]+$');
    expect(schemaOf(seenTools[1], 'rea__x').k!.pattern).toBeUndefined();
    // Quarantine is per-tool: the healthy neighbor keeps its accepted pattern.
    expect(schemaOf(seenTools[1], 'clean_tool').p!.pattern).toBe('^[^\\x00]*$');
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
    expect(events.find(e => e.type === 'Interrupted')).toBeUndefined();
    // 一振只剥 pattern（对模型行为零影响）——不亮灯是设计内的。
    expect(takeSchemaQuarantineFacts()).toBe('');
  });

  it('drops the named tool on strike 2, gives up only when the tool-less request still 400s', async () => {
    // Strike 1 strips patterns; strike 2 removes the tool from the list
    // outright ("one tool fewer" beats a dead session); a 400 arriving AFTER
    // the tool is gone is not a schema problem → deterministic stop.
    const SCHEMA_400 = `400 Bad Request: {"error":{"message":"Invalid schema for function 'rea__x': \\"enum entries are invalid\\"","type":"invalid_request_error"}}`;
    const seenToolLists: string[][] = [];
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (_messages, tools): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        seenToolLists.push(tools.map(d => d.name));
        throw new Error(SCHEMA_400);
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm,
      tools: { execute: async () => ({ id: 'x', name: 'x', result: '' }) } as unknown as ToolAdapter,
      toolsDefs: [{ name: 'rea__x', description: 'x', input_schema: { properties: { k: { type: 'string' } } } }],
      budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 },
    });

    const events = await collect(engine.run(
      { sessionId: 's-schema-giveup', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    // 1st 400 → strip resend; 2nd 400 → DROP the tool, resend; 3rd 400 (same
    // validator text, but the tool is gone) → give up; 4th call is the
    // handover (tools: []). No compaction borrow was spent.
    expect(calls).toBe(4);
    expect(seenToolLists[0]).toContain('rea__x');
    expect(seenToolLists[1]).toContain('rea__x'); // strike 1 keeps the tool (stripped)
    expect(seenToolLists[2]).not.toContain('rea__x'); // strike 2 drops it
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('TOOL PARAMETER SCHEMA');
    expect(interrupted!.payload.reason).toContain(SCHEMA_400);
    // 摘除必须亮灯（决策边界 2026-11）：宿主动了模型的手脚，模型与装配面
    // 都要知道哪个工具没了、为什么。读即清——这条断言也消费掉事件。
    const dropFacts = takeSchemaQuarantineFacts();
    expect(dropFacts).toContain('"rea__x" was dropped');
    expect(dropFacts).toContain('enum entries are invalid');
  });

  it('recovers fully when dropping the offending tool lets the round complete', async () => {
    // The happy end of the strike-2 drop: rounds 1-2 400 on the bad tool,
    // round 3 ships without it and completes — task survives one poisoned MCP
    // tool instead of dying with it.
    const SCHEMA_400 = `400 Bad Request: {"error":{"message":"Invalid schema for function 'rea__x': \\"enum entries are invalid\\"","type":"invalid_request_error"}}`;
    const seenToolLists: string[][] = [];
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (_messages, tools): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        seenToolLists.push(tools.map(d => d.name));
        if (calls <= 2) throw new Error(SCHEMA_400);
        yield { type: 'content', content: 'recovered without the tool' };
        yield { type: 'done', content: 'recovered without the tool', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm,
      tools: { execute: async () => ({ id: 'x', name: 'x', result: '' }) } as unknown as ToolAdapter,
      toolsDefs: [
        { name: 'rea__x', description: 'x', input_schema: { properties: { k: { type: 'string' } } } },
        { name: 'healthy_tool', description: 'h', input_schema: { properties: { p: { type: 'string' } } } },
      ],
    });

    const events = await collect(engine.run(
      { sessionId: 's-schema-drop-recover', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    expect(calls).toBe(3);
    expect(seenToolLists[2]).not.toContain('rea__x');
    expect(seenToolLists[2]).toContain('healthy_tool'); // drop is per-tool, not scorched-earth
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
    expect(events.find(e => e.type === 'Interrupted')).toBeUndefined();
    // 摘除亮灯对恢复路径同样成立（模型下一回合看到工具为何消失）。
    expect(takeSchemaQuarantineFacts()).toContain('"rea__x" was dropped');
  });

  it('salvages the transcript before a policy stop so the next turn inherits a lean payload', async () => {
    const llm = errorLLM('fatal boom');
    const compactCalls: Array<{ options?: { skipSummary?: boolean } }> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { force?: boolean; aggressive?: boolean; skipSummary?: boolean }) => {
        compactCalls.push({ options });
        return { messages: messages.slice(-1), evictedMessages: messages.length - 1, reclaimedTokens: 5, estimatedTokens: 1 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm,
      contextEngine,
      failurePolicy: { decide: () => ({ kind: 'stop' as const, reason: 'too many failures, giving up' }) },
    });

    const events = await collect(engine.run(
      { sessionId: 's-salvage-stop', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(compactCalls[0]?.options?.skipSummary).toBe(true);
    expect((interrupted?.payload.messages ?? []).some(m => m.role === 'user' && m.internal === true)).toBe(false);
  });

  it('never teaches the budget from a rate-limit body — the compaction borrow still runs', async () => {
    // 429 报文里的 "30000 per minute" 是速率上限不是窗口；configureBudget
    // 无回退路径，错学一次全会话楔死在错误小窗。teaching 只认 context 类。
    const RATE_429 = '429 Too Many Requests: your token rate limit is 30000 per minute. (已自动重试 2)';
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        if (calls <= 2) throw new Error(RATE_429);
        yield { type: 'content', content: 'recovered' };
        yield { type: 'done', content: 'recovered', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const learned: number[] = [];
    const compactArgs: Array<{ force?: boolean; aggressive?: boolean } | undefined> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { force?: boolean; aggressive?: boolean }) => {
        compactArgs.push(options);
        return { messages: messages.slice(-1), evictedMessages: messages.length - 1, reclaimedTokens: 800, estimatedTokens: 5 };
      },
      configureBudget: (maxTokens: number) => { learned.push(maxTokens); },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy() });

    const events = await collect(engine.run(
      { sessionId: 's-rate-429', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // The second identical 429 borrows the compaction attempt (a smaller
    // payload is a legitimate rate remedy too), but the budget stays untouched.
    expect(learned).toEqual([]);
    expect(compactArgs).toEqual([{ force: true, aggressive: true }]);
    expect(calls).toBe(3);
    expect(events.find(e => e.type === 'Completed')?.payload.isComplete).toBe(true);
  });

  it('falls back to the ladder (final policy stop) when the borrowed compaction cannot shed anything', async () => {
    // 借道不是无限通行证：压不动的同因重复要还回阶梯——policy 的
    // identical-repeat 上限仍然兜底，最终以 stop 收束，绝不无限借。
    const STALL = 'stream stalled: no data from the LLM API for 180s — the connection likely died. Try the turn again.';
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        throw new Error(STALL);
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const compactCalls: Array<{ skipSummary?: boolean } | undefined> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { skipSummary?: boolean }) => {
        compactCalls.push(options);
        // Nothing sheds: same length, nothing reclaimed → shrank=false.
        return { messages: [...messages], evictedMessages: 0, reclaimedTokens: 0, estimatedTokens: 0 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy(), budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 } });

    const events = await collect(engine.run(
      { sessionId: 's-borrow-futile', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    const reactive = compactCalls.filter(o => !o?.skipSummary);
    expect(reactive).toHaveLength(2); // 借道恰两次（上限），随后回落阶梯
    expect(events.some(e => e.type === 'FailurePolicyDecision' && e.payload.action.kind === 'stop')).toBe(true);
    expect(events.find(e => e.type === 'Interrupted')).toBeDefined();
    expect(calls).toBeLessThan(15); // 有界收束，绝不无限借
  });

  it('stops on a payload-independent 4xx without spending a compaction attempt', async () => {
    // 404 model-not-found 与载荷大小无关：压缩救不了，也不该烧一次摘要
    // （L2 最多 60s）再停。首败即干净直停。
    let calls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        throw new Error('404 Not Found: model gpt-99 does not exist');
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const compactCalls: Array<{ skipSummary?: boolean } | undefined> = [];
    const contextEngine = {
      compact: async (messages: Message[], options?: { skipSummary?: boolean }) => {
        compactCalls.push(options);
        return { messages: messages.slice(-1), evictedMessages: messages.length - 1, reclaimedTokens: 5, estimatedTokens: 1 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy(), budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 } });

    const events = await collect(engine.run(
      { sessionId: 's-404-direct', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    expect(calls).toBe(2); // 一次 THINK + 一次 handover，无阶梯空转
    expect(compactCalls.some(o => !o?.skipSummary)).toBe(false);
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('consecutive failure');
  });

  it('keeps the bare transcript when stop-time salvage itself fails', async () => {
    // 刀3 的兜底不该有二级事故：压缩器在止损时抛错，停机路径必须原样
    // 保留（剥 internal 后的）转录，而不是把会话内容丢给异常。
    const llm = errorLLM(PLAN_400);
    const contextEngine = {
      compact: async (): Promise<never> => { throw new Error('compactor exploded'); },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm, contextEngine, failurePolicy: new DefaultFailurePolicy(), budget: { ...STD_BUDGET, maxTurns: 12, graceTurns: 0 } });

    const events = await collect(engine.run(
      { sessionId: 's-salvage-boom', systemPrompt: 'X', userPrompt: 'Y', budget: ctx.budget },
      ctx,
    ));

    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    // bare 转录原样保留：system 与用户原话都在，internal 注入件全部不在。
    const bare = interrupted?.payload.messages ?? [];
    expect(bare.some(m => m.role === 'user' && m.internal === true)).toBe(false);
    expect(bare.some(m => m.role === 'system')).toBe(true);
    expect(bare.some(m => m.role === 'user' && m.content === 'Y')).toBe(true);
    expect(interrupted!.payload.reason).toContain('consecutive failure');
  });

  it('emits FailurePolicyDecision with stop action when policy stops', async () => {
    const engine = new AgentLoopEngine();
    const policy = {
      decide: () => ({ kind: 'stop' as const, reason: 'too many failures, giving up' }),
    };
    const ctx = baseCtx({ llm: errorLLM('fatal boom'), failurePolicy: policy });

    const events = await collect(engine.run(
      { sessionId: 's-policy-stop', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const decision = events.find(e => e.type === 'FailurePolicyDecision');
    expect(decision).toBeDefined();
    if (decision?.type === 'FailurePolicyDecision') {
      expect(decision.payload.action.kind).toBe('stop');
      if (decision.payload.action.kind === 'stop') {
        expect(decision.payload.action.reason).toContain('too many failures');
      }
    }
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
  });

  it('pairs tool results into the transcript BEFORE a failure-policy stop lands', async () => {
    // Tool fails on round 1 and the policy stops immediately. The old order —
    // emitHandover/Interrupted FIRST, tool results pushed only on the retry
    // path — sent the handover request and the interrupted checkpoint with an
    // UNPAIRED assistant.toolCalls tail (providers answer 400), so the
    // "graceful handover" silently never worked in the most common stop
    // scenario and the persisted transcript stayed malformed.
    const handoverRequests: Message[][] = [];
    let round = 0;
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round === 1) {
          const tc: ToolCall = { id: 'call_1', index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
          yield { type: 'tool_call', index: 0, id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        handoverRequests.push(messages.map(m => ({ ...m }) as Message));
        yield { type: 'content', content: 'Blocked: the read failed.' };
        yield { type: 'done', content: 'Blocked: the read failed.', toolCalls: [] };
      },
      complete: async () => ({ content: 'Blocked: the read failed.', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();

    const events = await collect(engine.run(
      { sessionId: 's-stop-pairing', systemPrompt: 'SYS', userPrompt: 'read a.ts', budget: STD_BUDGET },
      baseCtx({
        llm,
        tools: failToolAdapter([READ_FILE_TOOL], 'read_file'),
        toolsDefs: [READ_FILE_TOOL],
        failurePolicy: { decide: () => ({ kind: 'stop' as const, reason: 'tool keeps failing' }) },
      }),
    ));

    const interrupted = events.find(e => e.type === 'Interrupted') as Extract<EngineEvent, { type: 'Interrupted' }>;
    expect(interrupted).toBeDefined();
    expect(interrupted.payload.messages).toBeDefined();
    // The interrupted transcript is a sendable conversation: every assistant
    // toolCalls has its tool results.
    expect(transcriptIsPaired(interrupted.payload.messages!)).toBe(true);
    // The handover LLM call actually happened AND received a paired transcript.
    expect(handoverRequests).toHaveLength(1);
    expect(transcriptIsPaired(handoverRequests[0])).toBe(true);
    // The final Completed (interrupted=true) carries the same well-formed tail.
    const completed = events.find(e => e.type === 'Completed') as Extract<EngineEvent, { type: 'Completed' }>;
    expect(completed.payload.interrupted).toBe(true);
    expect(completed.payload.messages).toBeDefined();
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
  });

  // ═══ Lock release on tool throw (P0 fix) ═══

  it('releases the path lock when a tool throws (no deadlock on retry)', async () => {
    const engine = new AgentLoopEngine();
    let calls = 0;
    const throwingToolAdapter: ToolAdapter = {
      execute: async (): Promise<ToolResult> => {
        calls++;
        if (calls === 1) throw new Error('tool exploded');
        return { id: 'x', toolName: 'read_file', result: 'recovered', success: true, duration: 1 };
      },
      getMetadata: (name: string) => ({ isWrite: name === 'write_file' }),
      getTools: () => [READ_FILE_TOOL],
    };
    // Track acquire/release pairing on a custom lock manager.
    const released: string[] = [];
    const lockManager = {
      acquireRead: async (p: string) => {},
      acquireWrite: async (p: string) => {},
      release: (p: string) => { released.push(p); },
    };
    const ctx = baseCtx({
      llm: multiRoundLLM([{ toolName: 'read_file', toolArgs: '{"path":"a.ts"}' }], 'done'),
      tools: throwingToolAdapter,
      toolsDefs: [READ_FILE_TOOL],
      lockManager,
    });

    const events = await collect(engine.run(
      { sessionId: 's-lock', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // The thrown tool error was caught → error result, not a crash.
    expect(events.find(e => e.type === 'ToolResult')).toBeDefined();
    // The lock for a.ts must have been released even though execute threw.
    expect(released).toContain('a.ts');
  });

  it('escalates consecutive TOOL failures (validates the failure-streak reset fix)', async () => {
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: multiRoundLLM(
        Array.from({ length: 8 }, (_, i) => ({ toolName: 'read_file', toolArgs: `{"path":"f${i}.ts"}` })),
        'final',
      ),
      tools: failToolAdapter([READ_FILE_TOOL], 'read_file'),
      toolsDefs: [READ_FILE_TOOL],
      failurePolicy: new DefaultFailurePolicy(),
    });

    const events = await collect(engine.run(
      { sessionId: 's15', systemPrompt: 'X', userPrompt: 'Read missing.ts', budget: STD_BUDGET },
      ctx,
    ));

    // Before the reset fix, tool failures were wiped after every THINK, so the
    // policy always saw a count of 1 (retry forever). With the fix the streak
    // survives across rounds → the identical 'tool execution failed' repeats
    // trigger v0.11 repeated-error detection and stop after 3.
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toContain('consecutive failures');
  });

  it('四期 4a 强制 skip：隔离后的同参重发被引擎拒绝，第 3 次拒绝兜底交还', async () => {
    const engine = new AgentLoopEngine();
    // 8 轮模型都发同一个调用（同工具同参）：前 5 轮真执行并失败（阶梯走到
    // 隔离），第 6-8 轮的重发由引擎合成拒绝——工具不再被碰，第 3 次拒绝
    // 兜底停（旧口径这里是无隔离的 stop-at-8 空转）。
    const ctx = baseCtx({
      llm: multiRoundLLM(
        Array.from({ length: 8 }, () => ({ toolName: 'read_file', toolArgs: '{"path":"blocked.txt"}' })),
        'final',
      ),
      tools: failToolAdapter([READ_FILE_TOOL], 'read_file'),
      toolsDefs: [READ_FILE_TOOL],
      failurePolicy: new DefaultFailurePolicy(),
    });

    const events = await collect(engine.run(
      { sessionId: 's-quarantine', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    const refusals = events.filter(e => e.type === 'ToolResult')
      .filter(e => String(e.payload.result.result).includes('Refused by failure policy'));
    expect(refusals).toHaveLength(3);
    // 拒绝结果带完整指引进 transcript（模型要知道怎么绕）。
    expect(String(refusals[0].payload.result.result)).toContain('workable alternative');
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reasonCode).toBe('failure_policy_stop');
    expect(interrupted!.payload.reason).toContain('quarantined calls');
  });

  it('四期 4a 分型账本：混合轮的失败带 roundHadSuccess，纯失败轮不带', async () => {
    const engine = new AgentLoopEngine();
    // 第 1 轮：一次成功 + 一次失败（混合轮）→ 失败入账带 roundHadSuccess。
    // 第 2 轮：纯失败 → 不带。用 policy 桩捕获 decide 收到的账本。
    const seen: Array<Array<{ roundHadSuccess?: boolean }>> = [];
    const policy = {
      decide: (failures: Array<{ type: string; message: string; turnNumber: number; roundHadSuccess?: boolean }>) => {
        seen.push(failures.map(f => ({ roundHadSuccess: f.roundHadSuccess })));
        return { kind: 'retry' as const, hint: 'continue' };
      },
    };
    let round = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round === 1) {
          const fail: ToolCall = { id: 'call_bad', index: 0, function: { name: 'read_file', arguments: '{"path":"bad.txt"}' } };
          const ok: ToolCall = { id: 'call_ok', index: 1, function: { name: 'read_file', arguments: '{"path":"good.txt"}' } };
          yield { type: 'tool_call_delta', index: 0, name: 'read_file', arguments: '{"path":"bad.txt"}' };
          yield { type: 'tool_call_delta', index: 1, name: 'read_file', arguments: '{"path":"good.txt"}' };
          yield { type: 'done', content: '', toolCalls: [fail, ok] };
        } else if (round === 2) {
          const fail2: ToolCall = { id: 'call_bad2', index: 0, function: { name: 'read_file', arguments: '{"path":"worse.txt"}' } };
          yield { type: 'tool_call_delta', index: 0, name: 'read_file', arguments: '{"path":"worse.txt"}' };
          yield { type: 'done', content: '', toolCalls: [fail2] };
        } else {
          yield { type: 'content', content: 'done' };
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    let execCalls = 0;
    const tools: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        execCalls++;
        const bad = tc.function.arguments.includes('good') === false;
        return { id: tc.id, toolName: tc.function.name, result: 'file body', error: bad ? 'nope' : undefined, success: !bad, duration: 1 };
      },
      getMetadata: () => undefined,
      getTools: () => [READ_FILE_TOOL],
    };
    const ctx = baseCtx({ llm, tools, toolsDefs: [READ_FILE_TOOL], failurePolicy: policy as unknown as EngineContext['failurePolicy'] });

    await collect(engine.run(
      { sessionId: 's-mixed-round', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // 第一次 decide：混合轮那条失败带 roundHadSuccess=true；第二次 decide
    // 的账本里追加的纯失败轮条目不带（缺省 undefined）。
    expect(seen.length).toBe(2);
    expect(seen[0]).toEqual([{ roundHadSuccess: true }]);
    expect(seen[1]).toEqual([{ roundHadSuccess: true }, { roundHadSuccess: undefined }]);
  });

  // ═══ Consecutive-identical dedupe (same round) ═══
  // A parallel batch containing the very same call twice used to execute both
  // copies: the dedupe cursor only covered the PREVIOUS round's last call, so
  // in-round duplicates slipped through and touched the world twice.

  it('executes a back-to-back duplicate call once and reuses the result', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([READ_FILE_TOOL]);
    const ctx = baseCtx({
      llm: parallelRoundsLLM([[
        { toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' },
        { toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' },
      ]], 'done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-dedupe-ok', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // The world was touched once; the repeat carries the anchor's result plus
    // the dedupe note instead of a second execution.
    expect(adapter.executions).toHaveLength(1);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(2);
    expect(results[0]!.payload.toolCallId).toBe('call_1_0');
    expect(results[1]!.payload.toolCallId).toBe('call_1_1');
    expect(results[0]!.payload.result.success).toBe(true);
    expect(String(results[0]!.payload.result.result)).not.toContain('reason=identical-call');
    expect(results[1]!.payload.result.success).toBe(true);
    expect(String(results[1]!.payload.result.result)).toContain('executed read_file with {"path":"src/a.ts"}');
    // P2：通知以结构随事件到达，正文不再拼原文（人按结构渲染）。
    expect(results[1]!.payload.notes?.map((n) => n.tag)).toEqual(['reuse']);
    expect(results[1]!.payload.notes?.[0]?.raw).toContain('reason=identical-call');
    expect(String(results[1]!.payload.result.result)).not.toContain('reason=identical-call');
  });

  it('re-executes a duplicate when the anchor execution failed', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([READ_FILE_TOOL], true);
    const ctx = baseCtx({
      llm: parallelRoundsLLM([[
        { toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' },
        { toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' },
      ]], 'done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-dedupe-fail', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // A failed call is never deduped — the repeat ran for real (the retry
    // succeeds here) and its own result is used verbatim, no dedupe note.
    expect(adapter.executions).toHaveLength(2);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(2);
    expect(results[0]!.payload.result.success).toBe(false);
    expect(results[1]!.payload.result.success).toBe(true);
    expect(String(results[1]!.payload.result.result)).not.toContain('reason=identical-call');
  });

  it('never reuses a paused/stopped branch settlement — the identical re-delegation runs for real', async () => {
    // 第 2 期分支续跑（2026-09-25）：被暂停/停掉的一支按 success:true +
    // outcome 结算。这记"成功"绝不能进去重缓存——"把 X 那支接着跑完"
    // 触发的同参重派必须真执行（引擎从存档断点续跑），而不是回放上一轮
    // 的"已暂停"快照。
    const engine = new AgentLoopEngine();
    const executions: string[] = [];
    const adapter: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        executions.push(tc.function.arguments);
        return {
          id: tc.id,
          toolName: tc.function.name,
          result: { aborted: true, outcome: 'paused', reason: 'The user PAUSED this subtask mid-run.', summary: '已暂停，进度已存档' },
          success: true,
          duration: 5,
        };
      },
      getMetadata: () => undefined,
      getTools: () => [READ_FILE_TOOL],
    };
    const ctx = baseCtx({
      llm: parallelRoundsLLM([[
        { toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' },
      ], [
        { toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' },
      ]], 'done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-dedupe-paused-branch', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // Round 2's identical call executed for real (resume path), no reuse.
    expect(executions).toHaveLength(2);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(2);
    expect(results[0]!.payload.result.success).toBe(true);
    expect((results[0]!.payload.result.result as { outcome?: string }).outcome).toBe('paused');
    expect(String(results[1]!.payload.result.result)).not.toContain('reason=identical-call');
    expect((results[1]!.payload.result.result as { outcome?: string }).outcome).toBe('paused');
  });

  it('still executes an identical call that follows a different call', async () => {
    // [read(a), read(b), read(a)]: the second read(a) is NOT back-to-back —
    // the round itself may have changed the world in between, so deduping it
    // would feed the model stale data. Every call runs for real.
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([READ_FILE_TOOL]);
    const ctx = baseCtx({
      llm: parallelRoundsLLM([[
        { toolName: 'read_file', toolArgs: '{"path":"a.ts"}' },
        { toolName: 'read_file', toolArgs: '{"path":"b.ts"}' },
        { toolName: 'read_file', toolArgs: '{"path":"a.ts"}' },
      ]], 'done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-dedupe-gap', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(adapter.executions).toHaveLength(3);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.type === 'ToolResult' && r.payload.result.success).toBe(true);
      expect(String(r.type === 'ToolResult' && r.payload.result.result)).not.toContain('reason=identical-call');
    }
  });

  // ═══ Same-turn repeated command short-circuit (2026-12-06) ═══
  // 同一回合重复全量测试/重复跑同一条命令：只靠提示词纪律治不住，引擎层直接
  // 复用上次真实输出；成功写入/非只读工具之后整表作废，改完重跑是真验证。

  it('reuses a successful command an earlier round already ran when only reads happened since', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, READ_FILE_TOOL]);
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }],
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
        [{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL, READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-repeat-command', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // test, read, test — the world was touched twice (test + read); the repeat
    // reused the real output and carries the short-circuit note.
    expect(adapter.executions).toHaveLength(2);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(3);
    expect(String(results[2]!.payload.result.result)).toContain('executed execute_command');
    expect(results[2]!.payload.notes?.[0]?.raw).toContain('reason=ran-this-turn');
  });

  it('refuses writing a verification script into a temp path and points at tests/ (2026-12-24 audit)', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([WRITE_FILE_TOOL]);
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'write_file', toolArgs: JSON.stringify({ path: '/tmp/e2e_dungeon.js', content: 'x' }) }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [WRITE_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-temp-verify', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    expect(adapter.executions).toHaveLength(0);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(1);
    expect(String((refusals[0]!.payload as { result: { result: string } }).result.result)).toContain('tests/e2e_dungeon.js');
  });

  it('refuses re-running a verification that already passed on the same written inputs (2026-12-24 audit)', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const writeSame = JSON.stringify({ path: 'game/index.html', content: 'A' });
    const verify = JSON.stringify({ command: 'node tests/e2e.js' });
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'write_file', toolArgs: writeSame }],
        [{ toolName: 'execute_command', toolArgs: verify }],
        // 同内容重写：世界代变了（同回合命令缓存作废），但输入指纹与通过时相同。
        [{ toolName: 'write_file', toolArgs: writeSame }],
        [{ toolName: 'execute_command', toolArgs: verify }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-reuse-verify', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // write + verify + write 真执行；第二次 verify 不重跑，回放上次通过的输出。
    expect(adapter.executions).toHaveLength(3);
    const replayed = events.filter((e) => e.type === 'ToolResult' && (e.payload as { synthetic?: boolean }).synthetic === true
      && String((e.payload as { result: { result: string } }).result.result).includes('Reused'));
    expect(replayed).toHaveLength(1);
    expect((replayed[0]!.payload as { result: { success: boolean } }).result.success).toBe(true);
    expect(String((replayed[0]!.payload as { result: { result: string } }).result.result)).toContain('already passed');
    expect(String((replayed[0]!.payload as { result: { result: string } }).result.result)).toContain('executed execute_command');
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(0);
  });

  it('引擎不再缓存 read_file（每回合读都交给执行层），校验脚本改后不回到旧通过输出 (2026-12-27 audit；2027-01-01 读缓存下沉后更新)', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL, READ_FILE_TOOL]);
    const writeProduct = JSON.stringify({ path: 'game/index.html', content: 'A' });
    const writeVerify = JSON.stringify({ path: 'game/verify.mjs', content: 'v1' });
    const rewriteVerify = JSON.stringify({ path: 'game/verify.mjs', content: 'v2' });
    const readProduct = JSON.stringify({ path: 'game/index.html' });
    const readVerify = JSON.stringify({ path: 'game/verify.mjs' });
    const verify = JSON.stringify({ command: 'node game/verify.mjs' });
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'write_file', toolArgs: writeProduct }],
        [{ toolName: 'read_file', toolArgs: readProduct }, { toolName: 'read_file', toolArgs: readVerify }],
        [{ toolName: 'write_file', toolArgs: writeVerify }],
        [{ toolName: 'read_file', toolArgs: readVerify }, { toolName: 'read_file', toolArgs: readProduct }],
        [{ toolName: 'execute_command', toolArgs: verify }],
        [{ toolName: 'write_file', toolArgs: rewriteVerify.replace('v2', 'v3') }],
        [{ toolName: 'execute_command', toolArgs: verify }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL, READ_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-verify-script-cache', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));
    const ran = adapter.executions;
    const readVerifyRuns = ran.filter((e) => e.startsWith('read_file ') && e.includes('verify.mjs')).length;
    const readProductRuns = ran.filter((e) => e.startsWith('read_file ') && e.includes('index.html')).length;
    const verifyRuns = ran.filter((e) => e.startsWith('execute_command ')).length;
    // read_file 缓存已下沉到执行层：引擎每次都把 read_file 交给工具，由适配器按文件指纹裁决。
    expect(readVerifyRuns).toBe(2);
    expect(readProductRuns).toBe(2);
    // 校验脚本改了就要真跑新断言，不能回放旧脚本的通过输出（与跨回合命令账本同口径）。
    expect(verifyRuns).toBe(2);
    const replayed = events.filter((e) => e.type === 'ToolResult' && (e.payload as { synthetic?: boolean }).synthetic === true
      && String((e.payload as { result: { result: string } }).result.result).includes('Reused'));
    expect(replayed).toHaveLength(0);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(0);
  });

  it('跨回合命令账本按被改写校验脚本定向作废，不因改 verify.mjs 复用旧输出', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const writeProduct = JSON.stringify({ path: 'game/index.html', content: 'A' });
    const writeVerify = JSON.stringify({ path: 'game/verify.mjs', content: 'v1' });
    const verify = JSON.stringify({ command: 'node game/verify.mjs' });
    const ctxFor = (rounds: Array<Array<{ toolName: string; toolArgs: string }>>) => baseCtx({
      llm: parallelRoundsLLM(rounds, 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL],
      commandReuse: session,
    });

    await collect(engine.run(
      { sessionId: 's-script-session', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctxFor([
        [{ toolName: 'write_file', toolArgs: writeProduct }],
        [{ toolName: 'execute_command', toolArgs: verify }],
      ]),
    ));
    const second = await collect(engine.run(
      { sessionId: 's-script-session', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      ctxFor([
        [{ toolName: 'write_file', toolArgs: writeVerify }],
        [{ toolName: 'execute_command', toolArgs: verify }],
      ]),
    ));
    expect(adapter.executions.filter((e) => e.startsWith('execute_command '))).toHaveLength(2);
    const last = second.filter((e) => e.type === 'ToolResult').at(-1)!;
    expect(last.payload.result.reusedFrom).toBeUndefined();
  });

  it('改写校验脚本不重置重复验证计数：连续改测试脚本重跑会被拦 (2026-12-27 retest)', async () => {
    const engine = new AgentLoopEngine();
    const base = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    // 验证命令按失败返回，避免「已通过复用」提前接管，只观察重复验证守卫。
    const adapter: ToolAdapter = {
      ...base,
      execute: async (tc) => {
        const r = await base.execute(tc);
        return tc.function.name === 'execute_command'
          ? { ...r, success: false, result: 'assertion failed', error: 'exit 1' }
          : r;
      },
    };
    const verify = JSON.stringify({ command: 'node game/verify.mjs' });
    const editVerify = JSON.stringify({ path: 'game/verify.mjs', content: 'v2' });
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'execute_command', toolArgs: verify }],
        [{ toolName: 'execute_command', toolArgs: verify }],
        [{ toolName: 'write_file', toolArgs: editVerify }],
        [{ toolName: 'execute_command', toolArgs: verify }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-script-edit-resets-repeat', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));
    // 前两次真跑失败，第三次即使重写了 verify.mjs 也被重复验证守卫拦下。
    expect(base.executions.filter((e) => e.startsWith('execute_command '))).toHaveLength(2);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(1);
    expect(String((refusals[0]!.payload as { result: { result: string } }).result.result)).toContain('verification script');
  });

  it('用 shell 重定向改写校验脚本同样不重置重复验证计数', async () => {
    const engine = new AgentLoopEngine();
    const base = countingToolAdapter([EXECUTE_COMMAND_TOOL]);
    const adapter: ToolAdapter = {
      ...base,
      execute: async (tc) => {
        const r = await base.execute(tc);
        return tc.function.name === 'execute_command' && /verify\.mjs/.test(tc.function.arguments) && !/cat >/.test(tc.function.arguments)
          ? { ...r, success: false, result: 'assertion failed', error: 'exit 1' }
          : r;
      },
    };
    const verify = JSON.stringify({ command: 'node game/verify.mjs' });
    const heredoc = JSON.stringify({ command: "cat > game/verify.mjs <<'EOF'\nconsole.log(2)\nEOF" });
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'execute_command', toolArgs: verify }],
        [{ toolName: 'execute_command', toolArgs: verify }],
        [{ toolName: 'execute_command', toolArgs: heredoc }],
        [{ toolName: 'execute_command', toolArgs: verify }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-script-shell-edit-repeat', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));
    const verifyRuns = base.executions.filter((e) => e.startsWith('execute_command ') && e.includes('node game/verify.mjs'));
    expect(verifyRuns).toHaveLength(2);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(1);
    expect(String((refusals[0]!.payload as { result: { result: string } }).result.result)).toContain('verification script');
  });

  it('每发 THINK 请求发出 RequestComposition（拆 system/工具 schema/历史/工具结果/reasoning）并随 Completed 落盘', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([READ_FILE_TOOL]);
    let round = 0;
    const llm: LLMAdapter = {
      stream: () => {
        return (async function* (): AsyncGenerator<LLMChunk, void, void> {
          round += 1;
          if (round === 1) {
            const args = JSON.stringify({ path: 'a.txt' });
            const tc: ToolCall = { id: 'call_comp', index: 0, function: { name: 'read_file', arguments: args } };
            yield { type: 'tool_call_delta', index: 0, name: 'read_file', arguments: args };
            yield { type: 'tool_call', index: 0, id: tc.id, name: 'read_file', arguments: args };
            yield { type: 'usage', usage: { promptTokens: 500, completionTokens: 10, cacheHitTokens: 300, cacheMissTokens: 200, cacheCreationTokens: 50 } };
            yield { type: 'done', content: '', toolCalls: [tc] };
            return;
          }
          yield { type: 'reasoning', content: 'r'.repeat(200) };
          yield { type: 'content', content: 'done' };
          yield { type: 'usage', usage: { promptTokens: 700, completionTokens: 20 } };
          yield { type: 'done', content: 'done', toolCalls: [] };
        })();
      },
      complete: async () => ({ content: 'x', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-req-composition', systemPrompt: 'SYSTEM PROMPT', userPrompt: 'USER ASK', budget: STD_BUDGET },
      baseCtx({ llm, tools: adapter, toolsDefs: [READ_FILE_TOOL], provider: 'deepseek-openai' }),
    ));
    const comps = events.filter((e) => e.type === 'RequestComposition').map((e) => e.payload);
    expect(comps).toHaveLength(2);
    expect(comps[0]!.requestIndex).toBe(1);
    expect(comps[0]!.systemTokens).toBeGreaterThan(0);
    expect(comps[0]!.toolSchemaTokens).toBeGreaterThan(0);
    expect(comps[0]!.toolCount).toBe(1);
    expect(comps[0]!.usage?.promptTokens).toBe(500);
    expect(comps[0]!.usage?.cacheCreationTokens).toBe(50);
    expect(comps[0]!.timestamp).toBeGreaterThan(0);
    expect(comps[0]!.turn).toBe(1);
    expect(comps[0]!.fixedContext?.estimated).toBe(true);
    expect(comps[0]!.fixedContext?.systemCore).toBe(comps[0]!.systemTokens);
    expect(comps[0]!.costUsd).toBeGreaterThan(0);
    expect(comps[1]!.requestIndex).toBe(2);
    expect(comps[1]!.intervalSincePrevS).toBeGreaterThanOrEqual(0);
    expect(comps[1]!.toolResultTokens).toBeGreaterThan(0);
    expect(comps[1]!.outputReasoningChars).toBe(200);
    expect(comps[1]!.outputReasoningTokens).toBeGreaterThan(0);
    const completed = events.find((e) => e.type === 'Completed');
    expect(completed?.payload.requestCompositions).toHaveLength(2);
    expect(completed?.payload.requestUsages).toHaveLength(2);
  });

  it('模型侧思考控制优先：适配器实现 setReasoningCeiling 时按轮下发 medium/low，长思考不触发字符截断', async () => {
    const origCap = process.env.PURE_REASONING_CAP_CHARS;
    delete process.env.PURE_REASONING_CAP_CHARS;
    try {
      const engine = new AgentLoopEngine();
      const adapter = countingToolAdapter([READ_FILE_TOOL]);
      const ceilings: Array<string | undefined> = [];
      let available = true;
      let round = 0;
      const llm: LLMAdapter = {
        stream: () => {
          const r = round++;
          return (async function* (): AsyncGenerator<LLMChunk, void, void> {
            if (r === 0) {
              const args = JSON.stringify({ path: 'a.txt' });
              const tc: ToolCall = { id: 'call_read', index: 0, function: { name: 'read_file', arguments: args } };
              yield { type: 'tool_call_delta', index: 0, name: 'read_file', arguments: args };
              yield { type: 'tool_call', index: 0, id: tc.id, name: 'read_file', arguments: args };
              yield { type: 'done', content: '', toolCalls: [tc] };
              return;
            }
            // 第二轮执行轮：8K 思考超过回退硬顶 6K，但模型侧控制生效时不该被截断。
            yield { type: 'reasoning', content: 'r'.repeat(8_000) };
            yield { type: 'content', content: 'Done with model-side ceiling.' };
            yield { type: 'done', content: 'Done with model-side ceiling.', toolCalls: [] };
          })();
        },
        complete: async () => ({ content: 'x', toolCalls: [] }),
        setReasoningCeiling: (ceiling) => { ceilings.push(ceiling); },
        reasoningControlAvailable: () => available,
      };
      const events = await collect(engine.run(
        { sessionId: 's-model-reasoning', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
        baseCtx({ llm, tools: adapter, toolsDefs: [READ_FILE_TOOL] }),
      ));
      expect(ceilings).toEqual(['medium', 'low']);
      expect(events.some((e) => e.type === 'StreamResuming')).toBe(false);
      expect(events.find((e) => e.type === 'Completed')?.payload.finalOutput).toBe('Done with model-side ceiling.');
    } finally {
      if (origCap === undefined) delete process.env.PURE_REASONING_CAP_CHARS;
      else process.env.PURE_REASONING_CAP_CHARS = origCap;
    }
  });

  it('模型侧不可用（端点撤参/适配器不支持）时回落到字符硬顶兜底', async () => {
    const origCap = process.env.PURE_REASONING_CAP_CHARS;
    delete process.env.PURE_REASONING_CAP_CHARS;
    try {
      const engine = new AgentLoopEngine();
      let round = 0;
      const llm: LLMAdapter = {
        stream: () => {
          const r = round++;
          return (async function* (): AsyncGenerator<LLMChunk, void, void> {
            if (r === 0) {
              yield { type: 'reasoning', content: 'r'.repeat(6_000) };
              yield { type: 'reasoning', content: 'r'.repeat(6_000) };
              yield { type: 'content', content: 'SHOULD-NOT-REACH' };
              yield { type: 'done', content: 'SHOULD-NOT-REACH', toolCalls: [] };
              return;
            }
            yield { type: 'content', content: 'Recovered after fallback cap.' };
            yield { type: 'done', content: 'Recovered after fallback cap.', toolCalls: [] };
          })();
        },
        complete: async () => ({ content: 'x', toolCalls: [] }),
        setReasoningCeiling: () => {},
        reasoningControlAvailable: () => false,
      };
      const events = await collect(engine.run(
        { sessionId: 's-model-reasoning-fallback', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
        baseCtx({ llm }),
      ));
      expect(events.some((e) => e.type === 'StreamResuming')).toBe(true);
      expect(events.find((e) => e.type === 'Completed')?.payload.finalOutput).toBe('Recovered after fallback cap.');
    } finally {
      if (origCap === undefined) delete process.env.PURE_REASONING_CAP_CHARS;
      else process.env.PURE_REASONING_CAP_CHARS = origCap;
    }
  });

  it('验证守卫拒绝后只收紧下一轮思考硬顶（6K），不跨回合、不跨 run (2026-12-25 retest)', async () => {
    const origCap = process.env.PURE_REASONING_CAP_CHARS;
    delete process.env.PURE_REASONING_CAP_CHARS;
    try {
      const engine = new AgentLoopEngine();
      const base = countingToolAdapter([EXECUTE_COMMAND_TOOL]);
      let executionCount = 0;
      const adapter: ToolAdapter = {
        ...base,
        // 失败的重跑不被同参成功缓存短路，正好复现「反复改 stub 再跑」判例。
        execute: async (tc) => {
          executionCount += 1;
          const r = await base.execute(tc);
          return { ...r, success: false, result: undefined, error: 'verification failed' };
        },
      };
      const verify = JSON.stringify({ command: 'node game/verify.mjs' });
      let round = 0;
      const llm: LLMAdapter = {
        stream: () => {
          const r = round++;
          return (async function* (): AsyncGenerator<LLMChunk, void, void> {
            if (r < 3) {
              const tc: ToolCall = { id: `call_${r}`, index: 0, function: { name: 'execute_command', arguments: verify } };
              yield { type: 'tool_call_delta', index: 0, name: 'execute_command', arguments: verify };
              yield { type: 'tool_call', index: 0, id: tc.id, name: 'execute_command', arguments: verify };
              yield { type: 'done', content: '', toolCalls: [tc] };
              return;
            }
            if (r === 3) {
              // 守卫拒绝后的下一轮：两段 4K 合计 8K，应被 6K 硬顶截断。
              yield { type: 'reasoning', content: 'r'.repeat(4_000) };
              yield { type: 'reasoning', content: 'r'.repeat(4_000) };
              yield { type: 'content', content: 'SHOULD-NOT-REACH' };
              yield { type: 'done', content: 'SHOULD-NOT-REACH', toolCalls: [] };
              return;
            }
            yield { type: 'content', content: 'Done after tight cut.' };
            yield { type: 'done', content: 'Done after tight cut.', toolCalls: [] };
          })();
        },
        complete: async () => ({ content: 'x', toolCalls: [] }),
      };
      const events = await collect(engine.run(
        { sessionId: 's-guard-cap', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
        baseCtx({ llm, tools: adapter, toolsDefs: [EXECUTE_COMMAND_TOOL] }),
      ));
      expect(executionCount).toBe(2);
      const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
      expect(refusals).toHaveLength(1);
      expect(String((refusals[0]!.payload as { result: { result: string } }).result.result)).toContain('already ran');
      const completed = events.find((e) => e.type === 'Completed');
      expect(completed?.payload.finalOutput).toBe('Done after tight cut.');
      expect(events.some((e) => e.type === 'StreamResuming')).toBe(true);

      // 另一个 run 重新拿 tracker：默认 32K，8K 思考不会被截断。
      const freshEngine = new AgentLoopEngine();
      let freshRound = 0;
      const freshLlm: LLMAdapter = {
        stream: () => {
          const r = freshRound++;
          return (async function* (): AsyncGenerator<LLMChunk, void, void> {
            if (r === 0) {
              yield { type: 'reasoning', content: 'r'.repeat(4_000) };
              yield { type: 'reasoning', content: 'r'.repeat(4_000) };
              yield { type: 'content', content: 'Fresh run ok.' };
              yield { type: 'done', content: 'Fresh run ok.', toolCalls: [] };
              return;
            }
            yield { type: 'content', content: 'unexpected' };
            yield { type: 'done', content: 'unexpected', toolCalls: [] };
          })();
        },
        complete: async () => ({ content: 'x', toolCalls: [] }),
      };
      const freshEvents = await collect(freshEngine.run(
        { sessionId: 's-guard-cap-fresh', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
        baseCtx({ llm: freshLlm }),
      ));
      expect(freshEvents.find((e) => e.type === 'Completed')?.payload.finalOutput).toBe('Fresh run ok.');
      expect(freshEvents.some((e) => e.type === 'StreamResuming')).toBe(false);
    } finally {
      if (origCap === undefined) delete process.env.PURE_REASONING_CAP_CHARS;
      else process.env.PURE_REASONING_CAP_CHARS = origCap;
    }
  });

  it('重复验证连续拒绝达上限：发 handover 并 Interrupted 收尾（windDown），不再放行重跑', async () => {
    const engine = new AgentLoopEngine();
    const base = countingToolAdapter([EXECUTE_COMMAND_TOOL]);
    let executionCount = 0;
    const adapter: ToolAdapter = {
      ...base,
      execute: async (tc) => {
        executionCount += 1;
        const r = await base.execute(tc);
        return { ...r, success: false, result: undefined, error: 'verification failed' };
      },
    };
    const verify = JSON.stringify({ command: 'node game/verify.mjs' });
    const llm: LLMAdapter = {
      stream: (_messages, tools) => (async function* (): AsyncGenerator<LLMChunk, void, void> {
        if (tools.length === 0) {
          yield { type: 'content', content: 'Handover summary.' };
          yield { type: 'done', content: 'Handover summary.', toolCalls: [] };
          return;
        }
        const tc: ToolCall = { id: `call_${Math.random().toString(36).slice(2, 7)}`, index: 0, function: { name: 'execute_command', arguments: verify } };
        yield { type: 'tool_call_delta', index: 0, name: 'execute_command', arguments: verify };
        yield { type: 'tool_call', index: 0, id: tc.id, name: 'execute_command', arguments: verify };
        yield { type: 'done', content: '', toolCalls: [tc] };
      })(),
      complete: async () => ({ content: 'x', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-repeat-winddown', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({ llm, tools: adapter, toolsDefs: [EXECUTE_COMMAND_TOOL] }),
    ));
    expect(executionCount).toBe(2);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(2);
    const interrupted = events.find((e) => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    if (interrupted && interrupted.type === 'Interrupted') {
      expect(interrupted.payload.reasonCode).toBe('verification_guard_stop');
      expect(interrupted.payload.handover).toBe('Handover summary.');
      expect(interrupted.payload.messages?.some((m) => m.role === 'assistant' && m.content === 'Handover summary.')).toBe(true);
    }
    const completed = events.find((e) => e.type === 'Completed');
    expect(completed?.payload.interrupted).toBe(true);
  });

  it('已通过复用：首次回放缓存输出，再要重跑连续拒绝两次后 windDown 收尾', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const writeSame = JSON.stringify({ path: 'game/index.html', content: 'A' });
    const verify = JSON.stringify({ command: 'node tests/e2e.js' });
    const calls: Array<{ toolName: string; toolArgs: string }> = [
      { toolName: 'write_file', toolArgs: writeSame },
      { toolName: 'execute_command', toolArgs: verify },
      { toolName: 'write_file', toolArgs: writeSame },
      { toolName: 'execute_command', toolArgs: verify },
      { toolName: 'execute_command', toolArgs: verify },
      { toolName: 'execute_command', toolArgs: verify },
    ];
    let index = 0;
    const llm: LLMAdapter = {
      stream: (_messages, tools) => (async function* (): AsyncGenerator<LLMChunk, void, void> {
        if (tools.length === 0) {
          yield { type: 'content', content: 'Handover summary.' };
          yield { type: 'done', content: 'Handover summary.', toolCalls: [] };
          return;
        }
        const next = calls[Math.min(index++, calls.length - 1)]!;
        const tc: ToolCall = { id: `call_${index}`, index: 0, function: { name: next.toolName, arguments: next.toolArgs } };
        yield { type: 'tool_call_delta', index: 0, name: next.toolName, arguments: next.toolArgs };
        yield { type: 'tool_call', index: 0, id: tc.id, name: next.toolName, arguments: next.toolArgs };
        yield { type: 'done', content: '', toolCalls: [tc] };
      })(),
      complete: async () => ({ content: 'x', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-reuse-winddown', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({ llm, tools: adapter, toolsDefs: [EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL] }),
    ));
    // write + verify + 同内容重写真执行；第二次 verify 回放；之后两次拒绝达上限收尾。
    expect(adapter.executions).toHaveLength(3);
    const replay = events.filter((e) => e.type === 'ToolResult' && (e.payload as { synthetic?: boolean }).synthetic === true
      && String((e.payload as { result: { result: string } }).result.result).includes('Reused'));
    expect(replay).toHaveLength(1);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(2);
    const interrupted = events.find((e) => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    if (interrupted && interrupted.type === 'Interrupted') {
      expect(interrupted.payload.reasonCode).toBe('verification_guard_stop');
    }
  });

  it('验证脚本改写单独限额：超过 3 次后拒绝继续改脚本，连续拒绝两次后 windDown 收尾', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([WRITE_FILE_TOOL]);
    let n = 0;
    const llm: LLMAdapter = {
      stream: (_messages, tools) => (async function* (): AsyncGenerator<LLMChunk, void, void> {
        if (tools.length === 0) {
          yield { type: 'content', content: 'Handover summary.' };
          yield { type: 'done', content: 'Handover summary.', toolCalls: [] };
          return;
        }
        const args = JSON.stringify({ path: 'game/verify.mjs', content: `v${++n}` });
        const tc: ToolCall = { id: `call_${n}`, index: 0, function: { name: 'write_file', arguments: args } };
        yield { type: 'tool_call_delta', index: 0, name: 'write_file', arguments: args };
        yield { type: 'tool_call', index: 0, id: tc.id, name: 'write_file', arguments: args };
        yield { type: 'done', content: '', toolCalls: [tc] };
      })(),
      complete: async () => ({ content: 'x', toolCalls: [] }),
    };
    const events = await collect(engine.run(
      { sessionId: 's-script-edit-limit', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({ llm, tools: adapter, toolsDefs: [WRITE_FILE_TOOL] }),
    ));
    expect(adapter.executions).toHaveLength(3);
    const refusals = events.filter((e) => e.type === 'ToolResult' && (e.payload as { engineRefusal?: boolean }).engineRefusal === true);
    expect(refusals).toHaveLength(2);
    expect(String((refusals[0]!.payload as { result: { result: string } }).result.result)).toContain('verification script');
    const interrupted = events.find((e) => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    if (interrupted && interrupted.type === 'Interrupted') {
      expect(interrupted.payload.reasonCode).toBe('verification_guard_stop');
    }
  });

  // 整文件读变体（2026-12-13 hy4 判例）：同回合 Get-Content -Raw 后接不同处理
  // 脚本、参数全异 → 同参复用全绕过；整读 4 次付 4 份上下文。按路径+世界代
  // 复用首读正文（whole-file-read-this-turn），分段读不进表。
  it('reuses the first whole-file read for variant whole reads of the same path this turn', async () => {
    const engine = new AgentLoopEngine();
    const executions: string[] = [];
    const adapter: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        executions.push(`${tc.function.name} ${tc.function.arguments}`);
        return {
          id: tc.id,
          toolName: tc.function.name,
          result: `FILEBODY-${executions.length}`,
          success: true,
          duration: 5,
        };
      },
      getMetadata: () => undefined,
      getTools: () => [EXECUTE_COMMAND_TOOL],
    };
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'execute_command', toolArgs: JSON.stringify({ command: "Get-Content 'D:\\tmp\\hy4-plane\\index.html' -Encoding utf8 -Raw" }) }],
        [{ toolName: 'execute_command', toolArgs: JSON.stringify({ command: "Get-Content 'D:\\tmp\\hy4-plane\\index.html' -Encoding utf8 -Raw; [regex]::Matches($t,'BOSS')" }) }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-wholefile-read', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // 第二读没有真执行：复用第一读正文 + whole-file 通知
    expect(executions).toHaveLength(1);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(2);
    expect(String(results[1]!.payload.result.result)).toContain('FILEBODY-1');
    expect(results[1]!.payload.notes?.[0]?.raw).toContain('reason=whole-file-read-this-turn');
    expect(results[1]!.payload.notes?.[0]?.raw).toContain('reuse');
  });

  it('runs a segmented whole-path read for real (never enters the whole-file table)', async () => {
    const engine = new AgentLoopEngine();
    const executions: string[] = [];
    const adapter: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        executions.push(`${tc.function.name} ${tc.function.arguments}`);
        return {
          id: tc.id,
          toolName: tc.function.name,
          result: `OUT-${executions.length}`,
          success: true,
          duration: 5,
        };
      },
      getMetadata: () => undefined,
      getTools: () => [EXECUTE_COMMAND_TOOL],
    };
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'execute_command', toolArgs: JSON.stringify({ command: "Get-Content 'x.txt' -TotalCount 20" }) }],
        [{ toolName: 'execute_command', toolArgs: JSON.stringify({ command: "Get-Content 'x.txt' -TotalCount 20; Write-Output hi" }) }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL],
    });

    await collect(engine.run(
      { sessionId: 's-segmented-read', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));
    // 分段读不进整表：两条真执行
    expect(executions).toHaveLength(2);
  });

  it('re-runs the same command after a successful write — a post-change rerun is verification, not repetition', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const ctx = baseCtx({
      llm: parallelRoundsLLM([
        [{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }],
        [{ toolName: 'write_file', toolArgs: '{"path":"src/a.ts","content":"x"}' }],
        [{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }],
      ], 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL],
    });

    const events = await collect(engine.run(
      { sessionId: 's-repeat-command-write', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    ));

    // test, write, test — the last one really ran (the write invalidated the
    // cached output) and carries no short-circuit note.
    expect(adapter.executions).toHaveLength(3);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(String(r.type === 'ToolResult' && r.payload.result.result)).not.toContain('reason=ran-this-turn');
    }
  });

  // ═══ Cross-turn command reuse (2026-12-06 第 3 步，灰度) ═══
  // 同一会话的上一回合真跑过、之后没改世界的同参命令：复用真实输出，不烧第二
  // 遍 wall time；结果带 reusedFrom:'session' 供 UI/遥测分开计数。

  const crossTurnCtx = (adapter: ToolAdapter, rounds: Array<Array<{ toolName: string; toolArgs: string }>>, commandReuse: EngineContext['commandReuse']) =>
    baseCtx({
      llm: parallelRoundsLLM(rounds, 'done'),
      tools: adapter,
      toolsDefs: [EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL],
      commandReuse,
    });

  it('reuses a command an earlier turn ran and marks the result reusedFrom:session', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const rounds = [[{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }]];

    const first = await collect(engine.run(
      { sessionId: 's-cross-turn', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));
    const second = await collect(engine.run(
      { sessionId: 's-cross-turn', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));

    // 只真跑过一次：第二回合命中了会话账本。
    expect(adapter.executions).toHaveLength(1);
    const firstRes = first.filter(e => e.type === 'ToolResult');
    expect(firstRes[0]!.payload.result.reusedFrom).toBeUndefined();
    const secondRes = second.filter(e => e.type === 'ToolResult');
    expect(secondRes[0]!.payload.result.success).toBe(true);
    expect(secondRes[0]!.payload.result.reusedFrom).toBe('session');
    expect(String(secondRes[0]!.payload.result.result)).toContain('executed execute_command');
    expect(secondRes[0]!.payload.notes?.[0]?.raw).toContain('reason=ran-earlier-turn');
  });

  it('验证命令换 echo/管道写法也命中跨回合命令复用（归一化 key）', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const first = await collect(engine.run(
      { sessionId: 's-cross-turn-verify', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      crossTurnCtx(adapter, [[{ toolName: 'execute_command', toolArgs: '{"command":"node game/verify.js"}' }]], session),
    ));
    const second = await collect(engine.run(
      { sessionId: 's-cross-turn-verify', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      crossTurnCtx(adapter, [[{ toolName: 'execute_command', toolArgs: JSON.stringify({ command: 'echo READY; node game/verify.js 2>&1 | tail -5' }) }]], session),
    ));
    expect(adapter.executions).toHaveLength(1);
    expect(first.filter(e => e.type === 'ToolResult')).toHaveLength(1);
    const secondRes = second.filter(e => e.type === 'ToolResult');
    expect(secondRes[0]!.payload.result.reusedFrom).toBe('session');
  });

  it('re-runs a session-cached command after a successful write in between', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);

    await collect(engine.run(
      { sessionId: 's-cross-turn-write', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      crossTurnCtx(adapter, [[{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }]], session),
    ));
    const second = await collect(engine.run(
      { sessionId: 's-cross-turn-write', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      crossTurnCtx(adapter, [
        [{ toolName: 'write_file', toolArgs: '{"path":"src/a.ts","content":"x"}' }],
        [{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }],
      ], session),
    ));

    // test, write, test：写入换代，第二回合的 test 真执行且无复用标记。
    expect(adapter.executions).toHaveLength(3);
    const last = second.filter(e => e.type === 'ToolResult').at(-1)!;
    expect(last.payload.result.reusedFrom).toBeUndefined();
  });

  it('a deferred delegation does not clear the session ledger (后台分支要能接着用父账本)', async () => {
    // GUI 默认把子 agent 放到后台跑：受理收执 success:true + deferred:true 若算
    // 「改世界」，账本会在分支起跑前就被清空，继承来的记录一条也用不上。
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession();
    const executions: string[] = [];
    const adapter: ToolAdapter = {
      getTools: () => [EXECUTE_COMMAND_TOOL, { name: 'bash_executor', description: 'delegate', input_schema: { type: 'object' } }],
      getMetadata: () => undefined,
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        executions.push(tc.function.name);
        if (tc.function.name === 'bash_executor') {
          return { id: tc.id, toolName: tc.function.name, success: true, result: '已受理，正在后台跑', deferred: true, duration: 1 };
        }
        return { id: tc.id, toolName: tc.function.name, success: true, result: `executed ${tc.function.name}`, duration: 1 };
      },
    };
    const rounds = [
      [{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }],
      [{ toolName: 'bash_executor', toolArgs: '{"command":"bun test"}' }],
      [{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }],
    ];
    const events = await collect(engine.run(
      { sessionId: 's-deferred', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({
        llm: parallelRoundsLLM(rounds, 'done'),
        tools: adapter,
        toolsDefs: [EXECUTE_COMMAND_TOOL, { name: 'bash_executor', description: 'delegate', input_schema: { type: 'object' } }],
        commandReuse: session,
      }),
    ));

    // 委派只受理、不执行；同回合第三轮的同参命令命中账本而不是重跑。
    expect(executions).toEqual(['execute_command', 'bash_executor']);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results.at(-1)!.payload.result.reusedFrom).toBe('session');
    expect(session.hits?.()).toEqual({ main: 1, subagent: 0 });
  });

  it('does not reuse a command that failed in the earlier turn', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL], true);
    const rounds = [[{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }]];

    await collect(engine.run(
      { sessionId: 's-cross-turn-fail', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));
    const second = await collect(engine.run(
      { sessionId: 's-cross-turn-fail', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));

    // 失败不入账：第二回合真重跑（合法重试），次数 2。
    expect(adapter.executions).toHaveLength(2);
    expect(second.filter(e => e.type === 'ToolResult')[0]!.payload.result.reusedFrom).toBeUndefined();
  });

  it('does not reuse a background command across turns', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession();
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const rounds = [[{ toolName: 'execute_command', toolArgs: '{"command":"bun run dev","background":true}' }]];

    await collect(engine.run(
      { sessionId: 's-cross-turn-bg', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));
    await collect(engine.run(
      { sessionId: 's-cross-turn-bg', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));

    // 后台命令是常驻服务：重起是合法意图，两次都真执行。
    expect(adapter.executions).toHaveLength(2);
  });

  // ═══ 同回合重复读短路（2026-12-07） ═══
  // 跨回合重复读（2026-12-13）：上一回合读过、之后本会话没有成功写入，
  // 同一路径再读不重跑 I/O；任何成功写入都换代作废（改完重读是真读）。

  const readSessionCtx = (adapter: ToolAdapter, rounds: Array<Array<{ toolName: string; toolArgs: string }>>, commandReuse: EngineContext['commandReuse']) =>
    baseCtx({
      llm: parallelRoundsLLM(rounds, 'done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL, WRITE_FILE_TOOL],
      commandReuse,
    });

  it('decorates a read cache hit from the execution layer (cross-turn) with reusedFrom:session', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession({ command: false, read: true });
    const base = countingToolAdapter([READ_FILE_TOOL, WRITE_FILE_TOOL]);
    let reads = 0;
    const adapter: ToolAdapter = {
      ...base,
      execute: async (tc) => {
        const r = await base.execute(tc);
        if (tc.function.name !== 'read_file') return r;
        reads += 1;
        return reads === 1 ? r : { ...r, readCacheHit: true as const, readCachePath: '/ws/src/a.ts' };
      },
    };
    const rounds = [[{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }]];

    await collect(engine.run(
      { sessionId: 's-read-cross', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      readSessionCtx(adapter, rounds, session),
    ));
    const second = await collect(engine.run(
      { sessionId: 's-read-cross', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      readSessionCtx(adapter, rounds, session),
    ));

    // 引擎不再替 read_file 判命中；适配器报缓存命中时补上会话说明与 reusedFrom。
    expect(base.executions).toHaveLength(2);
    const res = second.filter(e => e.type === 'ToolResult')[0]!;
    expect(res.payload.result.reusedFrom).toBe('session');
    expect(res.payload.notes?.[0]?.raw).toContain('reason=read-earlier-turn');
    expect(res.payload.result.success).toBe(true);
  });

  it('re-reads for real across turns after a successful write in between', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession({ command: false, read: true });
    const adapter = countingToolAdapter([READ_FILE_TOOL, WRITE_FILE_TOOL]);

    await collect(engine.run(
      { sessionId: 's-read-cross-write', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      readSessionCtx(adapter, [[{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }]], session),
    ));
    const second = await collect(engine.run(
      { sessionId: 's-read-cross-write', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      readSessionCtx(adapter, [
        [{ toolName: 'write_file', toolArgs: '{"path":"src/a.ts","content":"x"}' }],
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
      ], session),
    ));

    // 写入换代：第二回合的读真执行且无复用标记。
    expect(adapter.executions).toHaveLength(3);
    const last = second.filter(e => e.type === 'ToolResult').at(-1)!;
    expect(last.payload.result.reusedFrom).toBeUndefined();
  });

  it('a read-only ledger does not vouch for commands (读开关不等于命令开关)', async () => {
    const engine = new AgentLoopEngine();
    const session = createCommandReuseSession({ command: false, read: true });
    const adapter = countingToolAdapter([EXECUTE_COMMAND_TOOL, WRITE_FILE_TOOL]);
    const rounds = [[{ toolName: 'execute_command', toolArgs: '{"command":"bun test"}' }]];

    await collect(engine.run(
      { sessionId: 's-read-only-ledger', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));
    await collect(engine.run(
      { sessionId: 's-read-only-ledger', systemPrompt: 'X', userPrompt: 'Y2', budget: STD_BUDGET },
      crossTurnCtx(adapter, rounds, session),
    ));

    // 命令复用仍是灰度：账本不为命令作证时，第二回合真跑。
    expect(adapter.executions).toHaveLength(2);
  });

  // 同一路径本回合读过、中间只隔了别的读/查（不是紧邻），之后再读同一路径不
  // 重跑 I/O：拿上次的结果并带上 [repeat-read] 说明。写入后作废——改完重读是
  // 合法验证。

  const readCtx = (adapter: ToolAdapter, rounds: Array<Array<{ toolName: string; toolArgs: string }>>) =>
    baseCtx({
      llm: parallelRoundsLLM(rounds, 'done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL, WRITE_FILE_TOOL],
    });

  it('decorates a same-turn read cache hit from the execution layer with [repeat-read]', async () => {
    const engine = new AgentLoopEngine();
    const base = countingToolAdapter([READ_FILE_TOOL, WRITE_FILE_TOOL]);
    let aReads = 0;
    const adapter: ToolAdapter = {
      ...base,
      execute: async (tc) => {
        const r = await base.execute(tc);
        if (tc.function.name !== 'read_file' || !tc.function.arguments.includes('a.ts')) return r;
        aReads += 1;
        return aReads === 1
          ? { ...r, readCachePath: '/ws/src/a.ts' }
          : { ...r, readCacheHit: true as const, readCachePath: '/ws/src/a.ts' };
      },
    };
    const events = await collect(engine.run(
      { sessionId: 's-read-dup', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      readCtx(adapter, [
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
        [{ toolName: 'read_file', toolArgs: '{"path":"src/b.ts"}' }],
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
      ]),
    ));

    // 引擎每次都把 read_file 交给执行层；命中标记由适配器返回，引擎补本回合说明。
    expect(base.executions).toHaveLength(3);
    const results = events.filter(e => e.type === 'ToolResult');
    expect(results).toHaveLength(3);
    expect(results[2]!.payload.notes?.[0]?.raw).toContain('reason=read-this-turn');
    expect(String(results[2]!.payload.result.result)).not.toContain('reason=read-this-turn');
    expect(results[2]!.payload.result.reusedFrom).toBeUndefined();
    expect(results[1]!.payload.notes).toBeUndefined();
  });

  it('re-reads for real after a successful write (the write invalidates the read cache)', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([READ_FILE_TOOL, WRITE_FILE_TOOL]);
    const events = await collect(engine.run(
      { sessionId: 's-read-dup-write', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      readCtx(adapter, [
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
        [{ toolName: 'write_file', toolArgs: '{"path":"src/a.ts","content":"x"}' }],
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
      ]),
    ));

    expect(adapter.executions).toHaveLength(3);
    const last = events.filter(e => e.type === 'ToolResult').at(-1)!;
    expect(String(last.payload.result.result)).not.toContain('reason=read-this-turn');
  });

  it('does not cache a failed read (retrying a failure is legitimate)', async () => {
    const engine = new AgentLoopEngine();
    const adapter = countingToolAdapter([READ_FILE_TOOL, WRITE_FILE_TOOL], true);
    await collect(engine.run(
      { sessionId: 's-read-dup-fail', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      readCtx(adapter, [
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
        [{ toolName: 'read_file', toolArgs: '{"path":"src/b.ts"}' }],
        [{ toolName: 'read_file', toolArgs: '{"path":"src/a.ts"}' }],
      ]),
    ));

    // 第一次读失败 → 不入表，第三次真读。
    expect(adapter.executions).toHaveLength(3);
  });

  it('emits each parallel read result as it settles — the fast one is not held hostage by the slow one', async () => {
    // Batch [slow, fast]: fast must reach the consumer BEFORE the slow tool
    // resolves (GUI: the finished subagent's card settles while its sibling
    // still runs). Regression guard for the batch-wide Promise.all that held
    // every ToolResult until the slowest read finished.
    const engine = new AgentLoopEngine();
    let releaseSlow: (() => void) | null = null;
    let slowReleased = false;
    const adapter: ToolAdapter = {
      execute: async (tc) => {
        if (tc.id === 'call_1_0') {
          await new Promise<void>((resolve) => { releaseSlow = () => { slowReleased = true; resolve(); }; });
        }
        return { id: tc.id, toolName: tc.function.name, result: `executed ${tc.id}`, success: true, duration: 1 };
      },
      getMetadata: () => undefined,
      getTools: () => [READ_FILE_TOOL],
    };
    const ctx = baseCtx({
      llm: parallelRoundsLLM([[
        { toolName: 'read_file', toolArgs: '{"path":"slow.ts"}' },
        { toolName: 'read_file', toolArgs: '{"path":"fast.ts"}' },
      ]], 'all done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL],
    });

    const seenToolResults: string[] = [];
    let completed: Extract<EngineEvent, { type: 'Completed' }> | undefined;
    for await (const event of engine.run(
      { sessionId: 's-parallel-stream', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    )) {
      if (event.type === 'ToolResult') seenToolResults.push(event.payload.toolCallId);
      if (event.type === 'Completed') completed = event;
      if (event.type === 'ToolResult' && event.payload.toolCallId === 'call_1_1') {
        // The fast result arrived — the slow sibling must still be blocked.
        expect(slowReleased).toBe(false);
        expect(releaseSlow).not.toBeNull();
        releaseSlow!();
      }
    }

    expect(seenToolResults).toEqual(['call_1_1', 'call_1_0']); // completion order, fast first
    expect(completed).toBeDefined();
    expect(completed?.payload.messages?.filter((m) => m.role === 'tool')).toHaveLength(2);
    expect(transcriptIsPaired(completed?.payload.messages ?? [])).toBe(true);
  }, 5_000);

  it('re-emits subagent interior activity from the feed, namespaced and ahead of its ToolResult', async () => {
    // The tool publishes interior progress onto the fanout mid-execution (the
    // real publisher is CodingAgent's composite progress sink): the engine must
    // merge those events into its own stream — BEFORE that tool's ToolResult —
    // so a delegation card streams its sub-agent's trace live instead of after
    // the fact. Afterwards the per-batch reader must be gone, not leaked.
    const engine = new AgentLoopEngine();
    const fanout = new EventFanout<SubagentActivityEvent>();
    const adapter: ToolAdapter = {
      execute: async (tc) => {
        fanout.publish({ callId: tc.id, agentName: 'code_reviewer', kind: 'start' });
        fanout.publish({ callId: tc.id, agentName: 'code_reviewer', kind: 'tool', toolName: 'read_file', toolState: 'running', toolArgsHint: 'a.ts' });
        fanout.publish({ callId: tc.id, agentName: 'code_reviewer', kind: 'tool', toolName: 'read_file', toolState: 'completed' });
        fanout.publish({ callId: tc.id, agentName: 'code_reviewer', kind: 'done', success: true, durationMs: 5 });
        return { id: tc.id, toolName: tc.function.name, result: 'review done', success: true, duration: 1 };
      },
      getMetadata: () => undefined,
      getTools: () => [READ_FILE_TOOL],
    };
    const ctx = baseCtx({
      llm: parallelRoundsLLM([[{ toolName: 'read_file', toolArgs: '{"path":"a.ts"}' }]], 'all done'),
      tools: adapter,
      toolsDefs: [READ_FILE_TOOL],
      subagentEvents: fanout,
    });

    const sequence: string[] = [];
    for await (const event of engine.run(
      { sessionId: 's-subagent-feed', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    )) {
      if (event.type === 'SubagentActivity') sequence.push(`sub:${event.payload.kind}:${event.payload.callId}`);
      if (event.type === 'ToolResult') sequence.push(`tool:${event.payload.toolCallId}`);
    }

    expect(sequence).toEqual([
      'sub:start:call_1_0',
      'sub:tool:call_1_0',
      'sub:tool:call_1_0',
      'sub:done:call_1_0',
      'tool:call_1_0',
    ]);
    // The batch's reader is closed; the next publish prunes it — a long session
    // must not accumulate dead queues on the fanout.
    fanout.publish({ callId: 'late', agentName: 'x', kind: 'state' });
    expect(fanout.readerCount()).toBe(0);
  }, 5_000);
});

describe('AgentLoopEngine synthetic delegation rounds (代执行回合, 2026-09-22)', () => {
  const DELEGATE_TOOL: ToolDefinition = {
    name: 'researcher',
    description: 'Research delegation',
    input_schema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
  };

  it('skips the model call for the round and flows host calls through the native ACT pipeline', async () => {
    let llmCalls = 0;
    const llm: LLMAdapter = {
      stream: async function* () {
        llmCalls++;
        yield { type: 'content', content: '合并汇总' };
        yield { type: 'done', content: '合并汇总', toolCalls: [] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const adapter = countingToolAdapter([DELEGATE_TOOL]);
    const pending: ToolCall[] = [
      { id: 'foldin_1_0', index: 0, function: { name: 'researcher', arguments: '{"prompt":"新增一个平台 爱奇艺"}' } },
    ];
    const engine = new AgentLoopEngine();
    const events = await collect(engine.run(
      { sessionId: 's-synthetic', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({
        llm,
        tools: adapter,
        toolsDefs: [DELEGATE_TOOL],
        // 代执行接缝：只在本轮给出调用（splice 保证后续边界返回空）。
        takeSyntheticToolCalls: async () => pending.splice(0),
      }),
    ));

    // 模型只在代执行之后的汇总轮被咨询了一次——追加回合完全跳过模型。
    expect(llmCalls).toBe(1);
    // 调用走了原生 ACT 管线：ToolStarted 出卡、ToolResult 收尾、真执行。
    expect(events.some(e => e.type === 'ToolStarted' && (e as any).payload.toolCallId === 'foldin_1_0')).toBe(true);
    const toolResult = events.find(e => e.type === 'ToolResult' && (e as any).payload.toolCallId === 'foldin_1_0') as any;
    expect(toolResult).toBeDefined();
    expect(toolResult.payload.result.success).toBe(true);
    expect(adapter.executions).toHaveLength(1);
    // THINK → ACT 状态流转照常发生（UI 靠它关网格开新卡）。
    expect(events.some(e => e.type === 'StateChange' && (e as any).payload.to === 'ACT')).toBe(true);
    // transcript 配对：assistant(toolCalls) + tool 结果成对，且模型汇总轮能看到结果。
    const completed = events.find(e => e.type === 'Completed') as any;
    const messages: Message[] = completed.payload.messages;
    expect(messages.some((m) => m.role === 'assistant' && m.toolCalls?.some((t) => t.id === 'foldin_1_0'))).toBe(true);
    expect(messages.some((m) => m.role === 'tool' && m.toolCallId === 'foldin_1_0')).toBe(true);
    expect(transcriptIsPaired(messages)).toBe(true);
    expect(completed.payload.finalOutput).toBe('合并汇总');
  });

  it('consults the model normally when the hook returns nothing', async () => {
    let llmCalls = 0;
    const llm: LLMAdapter = {
      stream: async function* () {
        llmCalls++;
        yield { type: 'content', content: '直接回答' };
        yield { type: 'done', content: '直接回答', toolCalls: [] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const events = await collect(engine.run(
      { sessionId: 's-synthetic-empty', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({ llm, takeSyntheticToolCalls: async () => [] }),
    ));
    expect(llmCalls).toBe(1);
    expect((events.find(e => e.type === 'Completed') as any).payload.finalOutput).toBe('直接回答');
  });
});

describe('AgentLoopEngine per-phase adapter routing (E0.3)', () => {
  /** Wrap an adapter so the test can count how many times the engine streamed from it. */
  function countingLLM(inner: LLMAdapter, counter: { count: number }): LLMAdapter {
    return {
      stream(messages, tools, signal) {
        counter.count++;
        return inner.stream(messages, tools, signal);
      },
      complete: (messages, tools, signal) => inner.complete(messages, tools, signal),
    };
  }

  it('streams THINK through the phase adapter and never touches the default', async () => {
    const thinkCalls = { count: 0 };
    const defaultCalls = { count: 0 };
    const engine = new AgentLoopEngine();
    const events = await collect(engine.run(
      { sessionId: 's-phase-think', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({
        llm: countingLLM(textLLM('default adapter answered'), defaultCalls),
        llmFor: (phase) => (phase === 'THINK' ? countingLLM(textLLM('phase adapter answered'), thinkCalls) : undefined),
      }),
    ));

    expect(thinkCalls.count).toBe(1);
    expect(defaultCalls.count).toBe(0);
    const completed = events.find(e => e.type === 'Completed');
    expect(completed?.type === 'Completed' && completed.payload.finalOutput).toBe('phase adapter answered');
  });

  it('serves the HANDOVER wrap-up from its own adapter on a policy stop', async () => {
    const handoverCalls = { count: 0 };
    const engine = new AgentLoopEngine();
    // THINK explodes on the first round; the policy stops immediately, which
    // triggers the graceful-handover LLM round — routed to the HANDOVER
    // adapter, not back to the (dead) THINK one.
    const events = await collect(engine.run(
      { sessionId: 's-phase-handover', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({
        llm: errorLLM('provider down'),
        failurePolicy: { decide: () => ({ kind: 'stop', reason: 'stop now' }) },
        llmFor: (phase) => (phase === 'HANDOVER' ? countingLLM(textLLM('handover summary'), handoverCalls) : undefined),
      }),
    ));

    expect(handoverCalls.count).toBe(1);
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted?.type === 'Interrupted' && interrupted.payload.reason).toBe('stop now');
    // The handover summary the user actually sees comes from the phase adapter.
    const completed = events.find(e => e.type === 'Completed');
    const messages = completed?.type === 'Completed' ? completed.payload.messages : undefined;
    const lastAssistant = messages
      ? [...messages].reverse().find(m => m.role === 'assistant')
      : undefined;
    expect(lastAssistant?.content).toContain('handover');
  });

  it('keeps the single-adapter behavior when llmFor is absent', async () => {
    const defaultCalls = { count: 0 };
    const engine = new AgentLoopEngine();
    await collect(engine.run(
      { sessionId: 's-phase-default', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({ llm: countingLLM(textLLM('only adapter'), defaultCalls) }),
    ));

    expect(defaultCalls.count).toBe(1);
  });

  it('falls back to the default adapter for phases the resolver leaves undefined (single-model config)', async () => {
    const defaultCalls = { count: 0 };
    const engine = new AgentLoopEngine();
    const events = await collect(engine.run(
      { sessionId: 's-phase-partial', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({
        llm: countingLLM(textLLM('default adapter'), defaultCalls),
        // Only THINK got a dedicated model — and it is down. HANDOVER has no
        // dedicated model: it must fall back to the default adapter.
        llmFor: (phase) => (phase === 'THINK' ? errorLLM('dedicated think model is down') : undefined),
        failurePolicy: { decide: () => ({ kind: 'stop', reason: 'stop now' }) },
      }),
    ));

    // The policy stop fires, and the HANDOVER wrap-up streams through the
    // DEFAULT adapter — the user still gets a graceful summary even though
    // their dedicated THINK model just died.
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted?.type === 'Interrupted' && interrupted.payload.reason).toBe('stop now');
    const completed = events.find(e => e.type === 'Completed');
    const messages = completed?.type === 'Completed' ? completed.payload.messages : undefined;
    const lastAssistant = messages ? [...messages].reverse().find(m => m.role === 'assistant') : undefined;
    expect(lastAssistant?.content).toContain('default');
    expect(defaultCalls.count).toBe(1);
  });

  it('survives a throwing resolver by falling back to the default adapter', async () => {
    const defaultCalls = { count: 0 };
    const engine = new AgentLoopEngine();
    const events = await collect(engine.run(
      { sessionId: 's-phase-throwing', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      baseCtx({
        llm: countingLLM(textLLM('default adapter saved the run'), defaultCalls),
        llmFor: () => {
          throw new Error('misconfigured per-phase routing');
        },
      }),
    ));

    expect(defaultCalls.count).toBe(1);
    const completed = events.find(e => e.type === 'Completed');
    expect(completed?.type === 'Completed' && completed.payload.finalOutput).toBe('default adapter saved the run');
  });
});

// ── 阶段 12: pause semantics (pauseSignal.ts) ──
// A pause is an abort carrying the PAUSE_ABORT_REASON: the engine cuts the LLM
// stream at once and reports Interrupted reason 'paused', but in-flight tools
// keep their own clean signal and their results still land in the archive. A
// plain abort stays the hard stop it always was.

describe('AgentLoopEngine pause semantics (阶段 12)', () => {
  it('a pause abort yields Interrupted reason "paused" and keeps the partial answer', async () => {
    const ac = new AbortController();
    const partialLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'content', content: 'half-finished answer when the user hit pause' };
        while (!ac.signal.aborted) {
          await new Promise((r) => setTimeout(r, 1));
        }
        throw new Error('aborted');
      },
      complete: async () => ({ content: 'x', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: partialLLM, signal: ac.signal });
    const gen = engine.run(
      { sessionId: 's-pause-text', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    );
    const collected = collect(gen);
    setTimeout(() => abortPaused(ac), 0);
    const events = await collected;

    const interrupted = events.find((e) => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toBe('paused');
    const msgs = interrupted!.payload.messages ?? [];
    const last = msgs[msgs.length - 1];
    expect(last?.role).toBe('assistant');
    expect(String((last as any).content)).toContain('half-finished answer when the user hit pause');
  });

  it('lets an in-flight tool finish and archives its result when paused mid-batch', async () => {
    const ac = new AbortController();
    let toolSawAbort = false;
    // A "long command": it does not finish until the pause has fired, then
    // keeps working a few more ticks INSIDE the drain window — exactly the
    // "等当前工具收尾" contract. Its own signal must never abort.
    const slowTool: ToolAdapter = {
      getTools: () => [],
      getMetadata: () => undefined,
      execute: async (tc: ToolCall, signal?: AbortSignal): Promise<ToolResult> => {
        while (!ac.signal.aborted) {
          await new Promise((r) => setTimeout(r, 1));
        }
        await new Promise((r) => setTimeout(r, 5));
        toolSawAbort = signal?.aborted ?? false;
        return { id: tc.id, toolName: tc.function.name, result: 'slow tool finished after pause', success: true, duration: 30 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('slow_read', '{"path":"a.ts"}', 'wrapped up'),
      tools: slowTool,
      signal: ac.signal,
    });
    const gen = engine.run(
      { sessionId: 's-pause-tool', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    );
    const collected = collect(gen);
    setTimeout(() => abortPaused(ac), 10);
    const events = await collected;

    const interrupted = events.find((e) => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toBe('paused');
    expect(toolSawAbort).toBe(false);
    const msgs = interrupted!.payload.messages ?? [];
    expect(transcriptIsPaired(msgs)).toBe(true);
    expect(msgs.some((m) => m.role === 'tool' && String((m as any).content ?? '').includes('slow tool finished after pause'))).toBe(true);
  });

  it('a plain abort stays a hard stop: reason "aborted", in-flight tool killed', async () => {
    const ac = new AbortController();
    let toolSawAbort = false;
    const slowTool: ToolAdapter = {
      getTools: () => [],
      getMetadata: () => undefined,
      execute: async (tc: ToolCall, signal?: AbortSignal): Promise<ToolResult> => {
        // Record the kill synchronously in the child signal's own abort event:
        // the coordinator's deadline race stops waiting for this tool the
        // instant it aborts, so a post-await assignment would run after the
        // test already finished.
        signal?.addEventListener('abort', () => { toolSawAbort = true; });
        await new Promise((r) => setTimeout(r, 60));
        // Never observed — the hard stop already surfaced the failure.
        return { id: tc.id, toolName: tc.function.name, result: 'late finish', success: true, duration: 60 };
      },
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({
      llm: toolThenTextLLM('slow_read', '{"path":"a.ts"}', 'never reached'),
      tools: slowTool,
      signal: ac.signal,
    });
    const gen = engine.run(
      { sessionId: 's-hard-stop', systemPrompt: 'X', userPrompt: 'Y', budget: STD_BUDGET },
      ctx,
    );
    const collected = collect(gen);
    setTimeout(() => ac.abort(), 10);
    const events = await collected;

    const interrupted = events.find((e) => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reason).toBe('aborted');
    expect(toolSawAbort).toBe(true);
  });

  it('keeps the system prompt free of language directives (moved to host, 2026-11-06)', async () => {
    // 语言对齐已搬宿主：判定在 compileRequestWorkflow（只吃用户原话，零注
    // 入块污染），指令随 user-turn 注入件走——引擎侧 system prompt 回归
    // 纯静态前缀（端点前缀缓存不被语言切换打断），旧 <user_language> 标
    // 记退役，continue 的 system 消息原样透传。
    const seen: Message[][] = [];
    const capturing: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        seen.push(messages.map((m) => ({ ...m })));
        yield { type: 'done', content: '好的', toolCalls: [] };
      },
      complete: async () => ({ content: '好的', toolCalls: [] }),
    };
    const engine = new AgentLoopEngine();
    const ctx = baseCtx({ llm: capturing });

    await collect(engine.run(
      { sessionId: 's_lang', systemPrompt: 'You are helpful.', userPrompt: '帮我看看这个崩溃怎么回事', budget: STD_BUDGET },
      ctx,
    ));
    expect(seen[0]![0]!.role).toBe('system');
    expect(seen[0]![0]!.content).toBe('You are helpful.');
    expect(seen[0]![0]!.content).not.toContain('<user_language>');
    expect(seen[0]![0]!.content).not.toContain('用户要求用中文');

    await collect(engine.continue({
      sessionId: 's_lang',
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: '帮我看看这个崩溃怎么回事' },
        { role: 'assistant', content: 'paused mid-way' },
        { role: 'user', content: 'Resume the paused branch from its checkpoint.', internal: true },
      ],
      newUserPrompt: 'retry the failed step',
      userInternal: true,
      budget: STD_BUDGET,
    }, ctx));
    const sys = seen[1]![0]!;
    expect(sys.role).toBe('system');
    expect(sys.content).toBe('You are helpful.');
    expect(sys.content).not.toContain('<user_language>');
  });

  // ═══ 流超时：首块/中途分流 + 现场注入 + 重试放宽（2026-11-05 真机判例）═══
  // 三个大文档做 PPT：输入巨大 → 预填充确定性慢 → 首块线撞满两次 → 中断。
  // 修法三件：两种 TimeoutError 分开讲、现场事实注入 salvaged 上下文、
  // 重试首块线放宽一倍（物理参数校准，不替模型决策）。

  it('流超时两次中断：首块形态分流 + 现场事实注入 + 重试首块线放宽', async () => {
    const callTimes: number[] = [];
    const hanging: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        callTimes.push(Date.now());
        await new Promise(() => {}); // 永不出首块——首块线管的就是它
        yield { type: 'done', content: '', toolCalls: [] }; // unreachable
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const budget: BudgetConfig = { ...STD_BUDGET, firstTokenTimeoutMs: 150 };
    const engine = new AgentLoopEngine();

    const events = await collect(engine.run(
      { sessionId: 's_stream_timeout', systemPrompt: 'sys', userPrompt: '基于三个大文档写一个 PPT', budget },
      baseCtx({ llm: hanging, budget }),
    ));

    const resumed = events.find(e => e.type === 'StreamResuming');
    expect(resumed).toBeDefined();
    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reasonCode).toBe('stream_timeout_first_token');
    expect(interrupted!.payload.reason).toContain('没有输出第一个内容块');
    expect(interrupted!.payload.reason).toContain('不是你的网络问题');
    // 现状注入：internal user 消息随存档走，下一回合模型知道上次死在哪
    const injected = (interrupted!.payload.messages ?? []).filter(m => m.role === 'user' && m.internal);
    expect(injected.length).toBe(1);
    expect(injected[0]!.content).toContain('系统现状');
    expect(injected[0]!.content).toContain('等满');
    expect(injected[0]!.content).toContain('k token');
    // 重试首块线放宽 ×2：第二次 stream 到中断的间隔 ≥ 首块线本身则放宽
    // 生效（不放宽时第二次 150ms 就断，落在下界之下）。下界足以分辨，
    // 上界防 CI 慢机误杀。
    const gap = interrupted!.timestamp - callTimes[1]!;
    expect(gap).toBeGreaterThanOrEqual(250);
    expect(gap).toBeLessThan(2000);
  }, 20000);

  // 预算耗尽 ≠ 端点卡住（2026-11-21 大屏真机判例）：code_editor 600s 硬预算
  // 到点后，最后一轮流窗口只剩 1ms，首块 0s 秒超时，重试同样 0s，父 agent
  // 收到「模型在 0s 内没有输出第一个内容块」。这里用同一个形态复现：预算
  // 已耗尽时只发起一次请求，然后如实报 time_budget_exhausted，不进入重试。
  it('预算耗尽不再伪装成首块超时：不重试，如实报时间预算用尽', async () => {
    let calls = 0;
    const instantTimeout: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        const err = new Error('LLM stream first token timed out after 0s');
        err.name = 'TimeoutError';
        throw err;
        yield { type: 'done', content: '', toolCalls: [] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    // hardMaxTime 1ms：一进 THINK 预算就只剩 ~0ms；graceTurns 让预算检查
    // 停在 warning（真机那一轮正是这样走到流请求的）。
    const budget: BudgetConfig = { ...STD_BUDGET, hardMaxTime: 1, graceTurns: 3 };
    const engine = new AgentLoopEngine();

    const events = await collect(engine.run(
      { sessionId: 's_budget_exhausted', systemPrompt: 'sys', userPrompt: '写一个演示原型', budget },
      baseCtx({ llm: instantTimeout, budget }),
    ));

    const interrupted = events.find(e => e.type === 'Interrupted');
    expect(interrupted).toBeDefined();
    expect(interrupted!.payload.reasonCode).toBe('time_budget_exhausted');
    expect(interrupted!.payload.reason).toContain('时间预算已用尽');
    expect(interrupted!.payload.reason).toContain('不是模型端点卡住');
    // 不重试：只发起过一次请求，也没有 StreamResuming。
    expect(calls).toBe(1);
    expect(events.find(e => e.type === 'StreamResuming')).toBeUndefined();
  }, 20000);

  it('首块超时先压缩再重试：第二次请求的 payload 真的更小（2026-11-20 长任务判例）', async () => {
    const attempts: Message[][] = [];
    const hanging: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        attempts.push(messages.map((m) => ({ ...m })));
        await new Promise(() => {});
        yield { type: 'done', content: '', toolCalls: [] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const compactCalls: Message[][] = [];
    const budget: BudgetConfig = { ...STD_BUDGET, firstTokenTimeoutMs: 80 };
    const history: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '旧材料 '.repeat(30_000) },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '基于这些大材料继续做 PPT' },
    ];
    const events = await collect(new AgentLoopEngine().continue(
      { sessionId: 's_timeout_compact', messages: history, newUserPrompt: '继续', budget },
      baseCtx({
        llm: hanging,
        budget,
        contextEngine: {
          compact: async (messages) => {
            compactCalls.push([...messages]);
            // 激进压缩：只留 system 与最近一条 user，payload 可量化变小。
            return {
              messages: [messages[0]!, messages[messages.length - 1]!],
              evictedMessages: Math.max(0, messages.length - 2),
              reclaimedTokens: 999,
              estimatedTokens: 10,
            };
          },
        },
      }),
    ));

    const interrupted = events.find(e => e.type === 'Interrupted')!;
    expect(interrupted.payload.reasonCode).toBe('stream_timeout_first_token');
    // 压缩发生在超时之后、停机之前，且只做一次。
    expect(compactCalls.length).toBeGreaterThanOrEqual(1);
    // 至少两次请求：原始一次，压缩后的重试一次；重试的转录确实更小。
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts[1]!.length).toBeLessThan(attempts[0]!.length);
    // 停机散文如实说明压缩过（不把没发生的事写成救过）。
    expect(interrupted.payload.reason).toContain('已先压缩上下文再重试');
  }, 20000);

  it('首块超时压缩救援按完整载荷判定：整文件写入在 tool_calls 参数里也算大请求', async () => {
    // 长会话判例（2026-12）：149 轮里反复整文件重写 UI，正文几乎全是
    // tool_calls.function.arguments，message.content 只有零星几句。旧闸只数
    // content → 判定「没到 5 万 token」→ 不压缩 → 原样重发再撞同一道首块线。
    const attempts: Message[][] = [];
    const hanging: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        attempts.push(messages.map((m) => ({ ...m })));
        await new Promise(() => {});
        yield { type: 'done', content: '', toolCalls: [] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const compactCalls: Message[][] = [];
    const budget: BudgetConfig = { ...STD_BUDGET, firstTokenTimeoutMs: 80 };
    const bigWriteArgs = JSON.stringify({ path: 'game.html', content: 'a'.repeat(240_000) });
    const history: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '做一个游戏' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_write', index: 0, function: { name: 'write_file', arguments: bigWriteArgs } }],
      },
      { role: 'tool', content: '{"success":true}', toolCallId: 'call_write', toolName: 'write_file' },
      { role: 'user', content: '不满意，改 UI' },
    ];
    const contentOnlyTokens = history.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
    expect(contentOnlyTokens).toBeLessThan(50_000);
    const events = await collect(new AgentLoopEngine().continue(
      { sessionId: 's_timeout_compact_tool_args', messages: history, newUserPrompt: '继续', budget },
      baseCtx({
        llm: hanging,
        budget,
        contextEngine: {
          compact: async (messages) => {
            compactCalls.push([...messages]);
            return {
              messages: [messages[0]!, messages[messages.length - 1]!],
              evictedMessages: Math.max(0, messages.length - 2),
              reclaimedTokens: 999,
              estimatedTokens: 10,
            };
          },
        },
      }),
    ));

    const interrupted = events.find(e => e.type === 'Interrupted')!;
    expect(interrupted.payload.reasonCode).toBe('stream_timeout_first_token');
    expect(compactCalls.length).toBeGreaterThanOrEqual(1);
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts[1]!.length).toBeLessThan(attempts[0]!.length);
    expect(interrupted.payload.reason).toContain('已先压缩上下文再重试');
  }, 20000);

  it('首块超时救援按「这条载荷的一半」压，并学出会话上限（149 轮真机判例）', async () => {
    // 1M 窗口的会话：aggressive 的 70% 比载荷还大，按窗口比例压就是空转。
    const attempts: Message[][] = [];
    const hanging: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        attempts.push(messages.map((m) => ({ ...m })));
        await new Promise(() => {});
        yield { type: 'done', content: '', toolCalls: [] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const compactOptions: unknown[] = [];
    const stalls: number[] = [];
    const budget: BudgetConfig = { ...STD_BUDGET, firstTokenTimeoutMs: 80 };
    const history: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '旧材料 '.repeat(30_000) },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '基于这些大材料继续做 PPT' },
    ];
    const events = await collect(new AgentLoopEngine().continue(
      { sessionId: 's_timeout_shrink', messages: history, newUserPrompt: '继续', budget },
      baseCtx({
        llm: hanging,
        budget,
        contextEngine: {
          compact: async (messages, options) => {
            compactOptions.push(options);
            return {
              messages: [messages[0]!, messages[messages.length - 1]!],
              evictedMessages: Math.max(0, messages.length - 2),
              reclaimedTokens: 999,
              estimatedTokens: 10,
            };
          },
          notePrefillStall: (tokens: number) => {
            stalls.push(tokens);
            return Math.floor(tokens / 2);
          },
        },
      }),
    ));

    expect(stalls).toHaveLength(1);
    const options = compactOptions[0] as { shrinkToTokens?: number; skipSummary?: boolean };
    // 目标不是窗口的 70%（比载荷还大），而是这条载荷的一半。
    expect(options.shrinkToTokens).toBe(Math.floor(stalls[0]! / 2));
    expect(options.skipSummary).toBe(true);
    expect(events.find(e => e.type === 'Interrupted')!.payload.reasonCode).toBe('stream_timeout_first_token');
  }, 20000);
});

describe('AgentLoopEngine workspace conventions (read-triggered, 2026-11-15)', () => {
  /** Records the messages each THINK round was given. */
  function recordingToolLLM(toolName: string, toolArgs: string, finalText: string) {
    const rounds: Message[][] = [];
    let firstCall = true;
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (firstCall) {
          firstCall = false;
          const tc: ToolCall = { id: 'call_read', index: 0, function: { name: toolName, arguments: toolArgs } };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'done', content: finalText, toolCalls: [] };
        }
      },
      complete: async () => ({ content: finalText, toolCalls: [] }),
    };
    return { llm, rounds };
  }

  function okReadTools(): ToolAdapter {
    return {
      execute: async (tc: ToolCall): Promise<ToolResult> => ({
        id: tc.id,
        toolName: tc.function.name,
        result: 'file body',
        success: true,
        duration: 1,
      }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
    };
  }

  it('injects the directory rules of a file the batch really read', async () => {
    const { llm, rounds } = recordingToolLLM('read_file', JSON.stringify({ path: 'packages/web/src/app.ts' }), 'done');
    const asked: string[][] = [];
    const ctx = baseCtx({
      llm,
      tools: okReadTools(),
      workspaceConventions: async (paths) => {
        asked.push(paths);
        return [{ source: 'packages/web/AGENTS.md', text: '## WebOnly\n\nweb only' }];
      },
    });

    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-conv', systemPrompt: 'sys', userPrompt: '改 packages/web/src/app.ts', budget: STD_BUDGET },
      ctx,
    ));

    // The engine behind the seam is driven by tool calls, not by the prompt.
    expect(asked).toEqual([['packages/web/src/app.ts']]);
    const secondRound = rounds[1]!;
    const injected = secondRound.filter(m => m.role === 'user' && m.internal);
    expect(injected).toHaveLength(1);
    expect(injected[0]!.content).toContain('packages/web/AGENTS.md');
    expect(injected[0]!.content).toContain('web only');
    // Ordering contract: the rules land AFTER the tool result they belong to.
    const toolIdx = secondRound.findIndex(m => m.role === 'tool');
    const convIdx = secondRound.findIndex(m => m.role === 'user' && m.internal && m.content.includes('web only'));
    expect(convIdx).toBeGreaterThan(toolIdx);

    const completed = events.find(e => e.type === 'Completed')!;
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
  });

  it('does not inject twice for the same file re-read in one turn', async () => {
    const { llm } = recordingToolLLM('read_file', JSON.stringify({ path: 'src/ui/chat.ts' }), 'done');
    let calls = 0;
    const ctx = baseCtx({
      llm,
      tools: okReadTools(),
      workspaceConventions: async () => {
        calls++;
        return [{ source: 'src/ui/AGENTS.md', text: '## UI\n\nui only' }];
      },
    });
    await collect(new AgentLoopEngine().run(
      { sessionId: 's-conv2', systemPrompt: 'sys', userPrompt: '看 src/ui/chat.ts', budget: STD_BUDGET },
      ctx,
    ));
    expect(calls).toBe(1);
  });

  it('leaves a failed read out — a path that did not open is not evidence', async () => {
    const { llm } = recordingToolLLM('read_file', JSON.stringify({ path: 'gone/a.ts' }), 'done');
    const asked: string[][] = [];
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({
          id: tc.id,
          toolName: tc.function.name,
          error: 'File not found',
          success: false,
          duration: 1,
        }),
        getMetadata: () => ({ isWrite: false }),
        getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
      },
      workspaceConventions: async (paths) => {
        asked.push(paths);
        return [];
      },
    });
    await collect(new AgentLoopEngine().run(
      { sessionId: 's-conv3', systemPrompt: 'sys', userPrompt: 'read gone/a.ts', budget: STD_BUDGET },
      ctx,
    ));
    expect(asked).toEqual([]);
  });
});

describe('AgentLoopEngine conventions dedupe against the prompt (2026-11-15)', () => {
  it('skips a source the turn already carries in its system prompt', async () => {
    let first = true;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        const tc: ToolCall = { id: 'call_read', index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path: 'packages/web/src/app.ts' }) } };
        if (first) {
          first = false;
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'body', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: false }),
        getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
      },
      // The mention-path side already merged this file into the system prompt.
      conventionsPreloaded: () => ['packages/web/AGENTS.md'],
      workspaceConventions: async () => [{ source: 'packages/web/AGENTS.md', text: '## WebOnly\n\nweb only' }],
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-conv4', systemPrompt: 'sys', userPrompt: '改 packages/web/src/app.ts', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed')!;
    const injected = completed.payload.messages!.filter(m => m.role === 'user' && m.internal && m.content.includes('web only'));
    expect(injected).toHaveLength(0);
  });

  it('does not re-inject a source already delivered in an earlier turn of the session', async () => {
    let first = true;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        const tc: ToolCall = { id: 'call_read', index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path: 'packages/web/src/app.ts' }) } };
        if (first) {
          first = false;
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    // 会话级「已进转录」账：上一轮已经注入过，这一轮 prompt 里没有，但读到
    // 同一文件时也不能再注入（历史里还在）。宿主把这份 Set 跨轮传进来。
    const conventionsDelivered = new Set<string>(['packages/web/AGENTS.md']);
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'body', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: false }),
        getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
      },
      conventionsDelivered,
      workspaceConventions: async () => [{ source: 'packages/web/AGENTS.md', text: '## WebOnly\n\nweb only' }],
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-conv5', systemPrompt: 'sys', userPrompt: '再看一眼 packages/web/src/app.ts', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed')!;
    const injected = completed.payload.messages!.filter(m => m.role === 'user' && m.internal && m.content.includes('web only'));
    expect(injected).toHaveLength(0);
    expect(conventionsDelivered.has('packages/web/AGENTS.md')).toBe(true);
  });

  it('delivers the turn parallel nudge once as an internal message at the tool-balance point', async () => {
    let first = true;
    const rounds: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        const tc: ToolCall = { id: 'call_write', index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/app.ts', content: 'x' }) } };
        if (first) {
          first = false;
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const pulls: string[] = [];
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'Wrote 1 bytes to src/app.ts (file now 1 bytes)', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: true }),
        getTools: () => [{ name: 'write_file', description: 'w', input_schema: {} }],
      },
      pullTurnParallelNudge: () => {
        const text = pulls.length === 0 ? '[parallel] main_writes=1' : '';
        pulls.push(text);
        return text;
      },
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-nudge', systemPrompt: 'sys', userPrompt: '构建一个原型', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed')!;
    // 第二轮（工具结果配平后）带着内部提醒，只注入一次。
    const secondRound = rounds[1]!;
    const injected = secondRound.filter(m => m.role === 'user' && m.internal && m.content.includes('[parallel]'));
    expect(injected).toHaveLength(1);
    // Ordering: 提醒落在它所属的工具结果之后（conventions 注入同款契约）。
    const toolIdx = secondRound.findIndex(m => m.role === 'tool');
    const nudgeIdx = secondRound.findIndex(m => m.role === 'user' && m.internal && m.content.includes('[parallel]'));
    expect(nudgeIdx).toBeGreaterThan(toolIdx);
    // 拉取只发生在工具配平点：一轮工具调用 = 一次拉取；收尾轮（无工具
    // 结果）没有配平点，不拉——终态转录里恰好一条。
    expect(pulls).toHaveLength(1);
    const finalInjected = completed.payload.messages!.filter(m => m.role === 'user' && m.internal && m.content.includes('[parallel]'));
    expect(finalInjected).toHaveLength(1);
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
  });

  it('delivers one reasoning-volume note at the tool-balance point', async () => {
    let round = 0;
    const rounds: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        // 两轮都带回大段 reasoning：处方只该在第一轮的配平点注入一次。
        yield { type: 'reasoning', content: 'x'.repeat(8_000) };
        if (round++ < 2) {
          const tc: ToolCall = { id: `call_write_${round}`, index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: `src/a${round}.ts`, content: 'x' }) } };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'Wrote src/a.ts (file now 1 bytes)', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: true }),
        getTools: () => [{ name: 'write_file', description: 'w', input_schema: {} }],
      },
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-reasoning-nudge', systemPrompt: 'sys', userPrompt: '搭一个页面', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed')!;
    const notes = completed.payload.messages!.filter(m => m.role === 'user' && m.internal && m.content.includes('Reasoning volume this round'));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.content).toContain('8,000 characters');
    // 与工具结果同一点送达：提醒在它所属的工具结果之后。
    const secondRound = rounds[1]!;
    const toolIdx = secondRound.findIndex(m => m.role === 'tool');
    const noteIdx = secondRound.findIndex(m => m.role === 'user' && m.internal && m.content.includes('Reasoning volume this round'));
    expect(noteIdx).toBeGreaterThan(toolIdx);
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
  });

  it('attaches the write-feedback cost note to the tool result the model sees next round', async () => {
    let round = 0;
    const rounds: Message[][] = [];
    const content = 'x'.repeat(7_000);
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (round++ === 0) {
          yield {
            type: 'done',
            content: '',
            toolCalls: [{ id: 'call_write', index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/app.ts', content }) } }],
          };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({
          id: tc.id,
          toolName: tc.function.name,
          result: 'Wrote 7000 bytes to src/app.ts (file now 7000 bytes)',
          success: true,
          duration: 1,
        }),
        getMetadata: () => ({ isWrite: true }),
        getTools: () => [{ name: 'write_file', description: 'w', input_schema: {} }],
      },
    });
    getWriteFeedbackWatch().reset(); // 单例跨测试隔离（单例本体是 feature）
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-write-feedback', systemPrompt: 'sys', userPrompt: '搭一个页面', budget: STD_BUDGET },
      ctx,
    ));
    const toolMsg = rounds[1]!.find((m) => m.role === 'tool')!;
    // 结果在前、成本事实在后：模型读到的还是同一条配对结果，不额外占一轮。
    expect(toolMsg.content.indexOf('Wrote 7000 bytes')).toBe(0);
    expect(toolMsg.content).toContain('[write]');
    expect(toolMsg.content).toContain('chars=7000');
    expect(toolMsg.content).toContain('append-chunks');
    expect(toolMsg.content).toContain('edit_file');
    // 事件侧也带同一份结构（界面零扫描），且正文不重复藏方言原文。
    const toolEvent = events.find(e => e.type === 'ToolResult' && e.payload.notes?.length) as Extract<EngineEvent, { type: 'ToolResult' }>;
    expect(toolEvent.payload.notes?.[0]?.tag).toBe('write');
    expect(toolEvent.payload.notes?.[0]?.fields).toEqual(expect.arrayContaining([['kind', 'first'], ['chars', '7000']]));
    expect(String(toolEvent.payload.result.result)).not.toContain('[write]');
    const completed = events.find(e => e.type === 'Completed')!;
    expect(completed.payload.messages!.filter((m) => m.content.includes('[write]'))).toHaveLength(1);
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
  });

  it('flags the second full rewrite of the same file within the run', async () => {
    let round = 0;
    const rounds: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (round < 2) {
          round += 1;
          const content = 'y'.repeat(round === 1 ? 7_000 : 9_000);
          yield {
            type: 'done',
            content: '',
            toolCalls: [{ id: `call_w${round}`, index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/app.ts', content }) } }],
          };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'Wrote file', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: true }),
        getTools: () => [{ name: 'write_file', description: 'w', input_schema: {} }],
      },
    });
    getWriteFeedbackWatch().reset(); // 单例跨测试隔离
    await collect(new AgentLoopEngine().run(
      { sessionId: 's-write-rewrite', systemPrompt: 'sys', userPrompt: '继续改这个页面', budget: STD_BUDGET },
      ctx,
    ));
    const lastToolMsg = rounds[2]!.filter((m) => m.role === 'tool').pop()!;
    expect(lastToolMsg.content).toContain('[write]');
    expect(lastToolMsg.content).toContain('kind=rewrite');
    expect(lastToolMsg.content).toContain('chars=9000');
    expect(lastToolMsg.content).toContain('edit_file');
  });

  it('honours PURE_WRITE_FEEDBACK=0 as the A/B kill switch', async () => {
    const prev = process.env.PURE_WRITE_FEEDBACK;
    process.env.PURE_WRITE_FEEDBACK = '0';
    try {
      let round = 0;
      const rounds: Message[][] = [];
      const llm: LLMAdapter = {
        stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
          rounds.push([...messages]);
          if (round++ === 0) {
            yield {
              type: 'done',
              content: '',
              toolCalls: [{ id: 'call_off', index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/app.ts', content: 'z'.repeat(8_000) }) } }],
            };
            return;
          }
          yield { type: 'done', content: 'done', toolCalls: [] };
        },
        complete: async () => ({ content: 'done', toolCalls: [] }),
      };
      const ctx = baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'Wrote file', success: true, duration: 1 }),
          getMetadata: () => ({ isWrite: true }),
          getTools: () => [{ name: 'write_file', description: 'w', input_schema: {} }],
        },
      });
      await collect(new AgentLoopEngine().run(
        { sessionId: 's-write-feedback-off', systemPrompt: 'sys', userPrompt: '搭一个页面', budget: STD_BUDGET },
        ctx,
      ));
      expect(rounds[1]!.some((m) => m.content.includes('[write]'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.PURE_WRITE_FEEDBACK;
      else process.env.PURE_WRITE_FEEDBACK = prev;
    }
  });

  it('records main-thread write volume itself and delivers the parallel nudge once', async () => {
    resetParallelNudgeForTests();
    let round = 0;
    const rounds: Message[][] = [];
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (round++ === 0) {
          yield {
            type: 'done',
            content: '',
            toolCalls: paths.map((path, i) => ({
              id: `call_w${i}`,
              index: i,
              function: { name: 'write_file', arguments: JSON.stringify({ path, content: 'x'.repeat(10_000) }) },
            })),
          };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      pullTurnParallelNudge: () => takeBuildParallelNudge(),
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'Wrote file', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: true }),
        getTools: () => [{ name: 'write_file', description: 'w', input_schema: {} }],
      },
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-engine-nudge', systemPrompt: 'sys', userPrompt: '搭一个大屏原型', budget: STD_BUDGET },
      ctx,
    ));
    const nudges = rounds[1]!.filter((m) => m.role === 'user' && m.internal && m.content.includes('[parallel]'));
    expect(nudges).toHaveLength(1);
    expect(nudges[0]!.content).toContain('main_bytes=29KB');
    expect(nudges[0]!.content).toContain('main_writes=3');
    // 同一条处方还要以结构事件给人话界面（被 noteBudget 抑制时不能读清就丢）。
    const noteEvents = events.filter(e => e.type === 'ModelNote') as Extract<EngineEvent, { type: 'ModelNote' }>[];
    expect(noteEvents).toHaveLength(1);
    expect(noteEvents[0]!.payload.note.tag).toBe('parallel');
    expect(noteEvents[0]!.payload.note.raw).toContain('main_bytes=29KB');
    const completed = events.find(e => e.type === 'Completed')!;
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
    resetParallelNudgeForTests();
  });

  it('stops asking for a split once the host reports a delegation', async () => {
    resetParallelNudgeForTests();
    let round = 0;
    const rounds: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (round++ === 0) {
          yield {
            type: 'done',
            content: '',
            toolCalls: [
              { id: 'call_sub', index: 0, function: { name: 'code_editor', arguments: JSON.stringify({ task: '写模块' }) } },
              { id: 'call_big', index: 1, function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/big.ts', content: 'y'.repeat(40_000) }) } },
            ],
          };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      pullTurnParallelNudge: () => takeBuildParallelNudge(),
      isDelegationCall: (name) => name === 'code_editor',
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'ok', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: true }),
        getTools: () => [
          { name: 'code_editor', description: 'c', input_schema: {} },
          { name: 'write_file', description: 'w', input_schema: {} },
        ],
      },
    });
    await collect(new AgentLoopEngine().run(
      { sessionId: 's-engine-nudge-delegated', systemPrompt: 'sys', userPrompt: '搭一个大屏原型', budget: STD_BUDGET },
      ctx,
    ));
    const nudges = rounds[1]!.filter((m) => m.content.includes('[parallel]'));
    expect(nudges).toHaveLength(0);
    resetParallelNudgeForTests();
  });

  it('injects one stop-at-green nudge after a project-level verification passes', async () => {
    // 提醒已不是默认行为（默认 off）：这条用例锁的是 soft 臂本身的形态。
    const prevMode = process.env.PURE_GREEN_GATE;
    process.env.PURE_GREEN_GATE = 'soft';
    try {
      let round = 0;
      const rounds: Message[][] = [];
      const llm: LLMAdapter = {
        stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
          rounds.push([...messages]);
          if (round++ === 0) {
            yield {
              type: 'done',
              content: '',
              toolCalls: [{ id: 'call_test', index: 0, function: { name: 'execute_command', arguments: JSON.stringify({ command: 'bun test' }) } }],
            };
            return;
          }
          yield { type: 'done', content: 'done', toolCalls: [] };
        },
        complete: async () => ({ content: 'done', toolCalls: [] }),
      };
      const ctx = baseCtx({
        llm,
        tools: {
          execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'all tests passed', success: true, duration: 1 }),
          getMetadata: () => ({ isWrite: false }),
          getTools: () => [{ name: 'execute_command', description: 'run', input_schema: {} }],
        },
      });
      const events = await collect(new AgentLoopEngine().run(
        { sessionId: 's-green', systemPrompt: 'sys', userPrompt: '修掉这个失败测试', budget: STD_BUDGET },
        ctx,
      ));
      const completed = events.find(e => e.type === 'Completed')!;
      const secondRound = rounds[1]!;
      const injected = secondRound.filter(m => m.role === 'user' && m.internal && m.content.includes('<stop_at_green>'));
      expect(injected).toHaveLength(1);
      // 提醒落在它所属的工具结果之后（与并行提醒/下层约定同一配平契约）。
      expect(secondRound.findIndex(m => m.role === 'tool')).toBeLessThan(secondRound.findIndex(m => m.content.includes('<stop_at_green>')));
      expect(completed.payload.messages!.filter(m => m.content.includes('<stop_at_green>'))).toHaveLength(1);
      expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
    } finally {
      if (prevMode === undefined) delete process.env.PURE_GREEN_GATE; else process.env.PURE_GREEN_GATE = prevMode;
    }
  });

  it('does not treat a narrowed test run as project-level green', async () => {
    let round = 0;
    const rounds: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (round++ === 0) {
          yield {
            type: 'done',
            content: '',
            toolCalls: [{ id: 'call_partial', index: 0, function: { name: 'execute_command', arguments: JSON.stringify({ command: 'bun test src/a.test.ts' }) } }],
          };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'ok', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: false }),
        getTools: () => [{ name: 'execute_command', description: 'run', input_schema: {} }],
      },
    });
    await collect(new AgentLoopEngine().run(
      { sessionId: 's-green-partial', systemPrompt: 'sys', userPrompt: '修掉这个失败测试', budget: STD_BUDGET },
      ctx,
    ));
    expect(rounds[1]!.some(m => m.content.includes('<stop_at_green>'))).toBe(false);
  });

  it('does not repeat the same mid-turn instruction on the next round', async () => {
    let round = 0;
    const rounds: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (round++ < 2) {
          yield {
            type: 'done',
            content: '',
            toolCalls: [{ id: `call_${round}`, index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: `src/m${round}.ts`, content: 'x' }) } }],
          };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const repeated = '[parallel] main_writes=2';
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'ok', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: true }),
        getTools: () => [{ name: 'write_file', description: 'w', input_schema: {} }],
      },
      // 同一个配平点建议连着两轮都拉得到，但内容一字未变。
      pullTurnParallelNudge: () => repeated,
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-note-budget', systemPrompt: 'sys', userPrompt: '构建一个原型', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed')!;
    // 两轮都有配平点，但同文指令只发一次（K=2 轮内去重）。
    expect(rounds[1]!.filter(m => m.content.includes('[parallel]'))).toHaveLength(1);
    expect(rounds[2]!.filter(m => m.content.includes('[parallel]'))).toHaveLength(1);
    expect(completed.payload.messages!.filter(m => m.content.includes('[parallel]'))).toHaveLength(1);
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
  });

  it('injects one turn-progress note after the same call succeeds three times', async () => {
    let round = 0;
    const rounds: Message[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        rounds.push([...messages]);
        if (round++ < 3) {
          yield {
            type: 'done',
            content: '',
            toolCalls: [{ id: `call_read_${round}`, index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts' }) } }],
          };
          return;
        }
        yield { type: 'done', content: 'done', toolCalls: [] };
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'file contents', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: false }),
        getTools: () => [{ name: 'read_file', description: 'read', input_schema: {} }],
      },
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-progress', systemPrompt: 'sys', userPrompt: '修一下这个文件', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed')!;
    // 第 3 次成功之后的那一轮才看得到提醒（前两轮还没有第三次）。
    expect(rounds[2]!.some(m => m.content.includes('signal="repeated_call"'))).toBe(false);
    expect(rounds[3]!.some(m => m.content.includes('signal="repeated_call"'))).toBe(true);
    // 位置契约：内部 user 消息必须在工具结果之后，否则 provider 会 400。
    const third = rounds[3]!;
    expect(third.findIndex(m => m.role === 'tool')).toBeLessThan(third.findIndex(m => m.content.includes('signal="repeated_call"')));
    // 只提醒一次，且转录仍然配对完整。
    expect(completed.payload.messages!.filter(m => m.content.includes('signal="repeated_call"'))).toHaveLength(1);
    expect(transcriptIsPaired(completed.payload.messages!)).toBe(true);
  });

  it('records injected sources into the session-delivered set for later turns', async () => {
    let first = true;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        const tc: ToolCall = { id: 'call_read', index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path: 'packages/web/src/app.ts' }) } };
        if (first) {
          first = false;
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const conventionsDelivered = new Set<string>();
    const ctx = baseCtx({
      llm,
      tools: {
        execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'body', success: true, duration: 1 }),
        getMetadata: () => ({ isWrite: false }),
        getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
      },
      conventionsDelivered,
      workspaceConventions: async () => [{ source: 'packages/web/AGENTS.md', text: '## WebOnly\n\nweb only' }],
    });
    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-conv6', systemPrompt: 'sys', userPrompt: '改 packages/web/src/app.ts', budget: STD_BUDGET },
      ctx,
    ));
    const completed = events.find(e => e.type === 'Completed')!;
    const injected = completed.payload.messages!.filter(m => m.role === 'user' && m.internal && m.content.includes('web only'));
    expect(injected).toHaveLength(1);
    expect(conventionsDelivered.has('packages/web/AGENTS.md')).toBe(true);
  });

  it('feeds provider usage into the compactor so the estimate can self-calibrate', async () => {
    const observed: Array<number | undefined> = [];
    const compactor = {
      compact: async (msgs: Message[]) => ({ messages: msgs }),
      observePromptUsage: (promptTokens: number | undefined) => { observed.push(promptTokens); },
    };
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'usage', usage: { promptTokens: 4321, completionTokens: 12 } };
        yield { type: 'content', content: 'ok' };
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok' }),
    };

    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-usage-calibration', systemPrompt: 'sys', userPrompt: 'hi', budget: STD_BUDGET },
      baseCtx({ llm, contextEngine: compactor }),
    ));

    expect(observed).toEqual([4321]);
    const completed = events.find(e => e.type === 'Completed')!;
    expect(completed.payload.requestUsages).toEqual([{ promptTokens: 4321, completionTokens: 12 }]);
  });

  // ── A-P2：缓存窗口观测与排期闸门 ─────────────────────────────────────
  it('observes ONE cache sample per request, merging multi-frame usage', async () => {
    const observed: TokenUsage[] = [];
    const compactor = {
      compact: async (msgs: Message[]) => ({ messages: msgs }),
      observeRequestUsage: (usage: TokenUsage) => { observed.push(usage); },
    };
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        // Anthropic 把 prompt 与 output 拆在 message_start / message_delta 两帧：
        // 逐帧观测会把一次请求记成两次，命中连续性与冷却期都会翻倍。
        yield { type: 'usage', usage: { promptTokens: 4_000, cacheHitTokens: 3_000, cacheMissTokens: 1_000 } };
        yield { type: 'usage', usage: { completionTokens: 12 } };
        yield { type: 'content', content: 'ok' };
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok' }),
    };

    await collect(new AgentLoopEngine().run(
      { sessionId: 's-usage-cache-window', systemPrompt: 'sys', userPrompt: 'hi', budget: STD_BUDGET },
      baseCtx({ llm, contextEngine: compactor }),
    ));

    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      promptTokens: 4_000,
      completionTokens: 12,
      cacheHitTokens: 3_000,
      cacheMissTokens: 1_000,
    });
  });

  it('defers the proactive compaction on a warm cache window and discloses it once', async () => {
    let compactions = 0;
    const compactor = {
      compact: async (msgs: Message[]) => { compactions++; return { messages: msgs }; },
      needsCompaction: () => true,
      compactBeforeSend: async (msgs: Message[]) => { compactions++; return { messages: msgs }; },
      suggestCompaction: () => ({
        action: 'defer' as const,
        trigger: 0.85,
        target: 0.7,
        triggerTokens: 85_000,
        targetTokens: 70_000,
        reason: 'warm-window' as const,
        disclosure: 'cache window: 90% hit · 3-hit streak · 12% headroom left · compaction deferred at 85%',
      }),
    };
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok' }),
    };

    const events = await collect(new AgentLoopEngine().run(
      { sessionId: 's-cache-defer', systemPrompt: 'sys', userPrompt: 'hi', budget: STD_BUDGET },
      baseCtx({ llm, contextEngine: compactor }),
    ));

    expect(compactions).toBe(0);
    const messages = events.find(e => e.type === 'Completed')!.payload.messages!;
    const disclosures = messages.filter(m => m.role === 'user' && m.internal && m.content.startsWith('CACHE WINDOW'));
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0].content).toContain('cache window: 90% hit');
  });

  it('compacts when the schedule says so even though needsCompaction never fires (hard line on a small window)', async () => {
    // 小窗口（1.6 万里的 1.4 万）硬线已到，而 85% 软线还没过：执行器以前
    // 只认 needsCompaction，于是这一发什么也没做、直接撞 provider 拒绝。
    const seen: Array<unknown> = [];
    const compactor = {
      compact: async (msgs: Message[]) => ({ messages: msgs }),
      needsCompaction: () => false,
      compactBeforeSend: async (msgs: Message[], schedule?: unknown) => {
        seen.push(schedule);
        return { messages: msgs };
      },
      suggestCompaction: () => ({
        action: 'compact-now' as const,
        trigger: 0.85,
        target: 0.7,
        triggerTokens: 14_000,
        targetTokens: 11_200,
        reason: 'hard-budget' as const,
        disclosure: 'cache window: 40% hit · 0-hit streak · 12% headroom left · compaction now (hard-budget)',
      }),
    };
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok' }),
    };

    await collect(new AgentLoopEngine().continue(
      {
        sessionId: 's-cache-hard',
        messages: [
          { role: 'user', content: 'earlier request' },
          { role: 'assistant', content: 'earlier answer' },
        ],
        newUserPrompt: 'hi',
        budget: STD_BUDGET,
      },
      baseCtx({ llm, contextEngine: compactor }),
    ));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ action: 'compact-now', triggerTokens: 14_000, reason: 'hard-budget' });
  });

  it('does not append a duplicate CACHE WINDOW fact already in history, and clears the cross-turn mailbox', async () => {
    const disclosure = 'cache window: 90% hit · 3-hit streak · 12% headroom left · compaction deferred at 85%';
    const compactor = {
      compact: async (msgs: Message[]) => ({ messages: msgs }),
      needsCompaction: () => true,
      compactBeforeSend: async (msgs: Message[]) => ({ messages: msgs }),
      suggestCompaction: () => ({
        action: 'defer' as const,
        trigger: 0.85,
        target: 0.7,
        triggerTokens: 85_000,
        targetTokens: 70_000,
        reason: 'warm-window' as const,
        disclosure,
      }),
      clearCacheWindowDisclosure: () => { takeCacheWindowDisclosure(); },
    };
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok' }),
    };
    // 上一回合的 defer 事实已经进了转录；信箱里也还留着同一句。
    recordCacheWindowDisclosure(disclosure);

    const events = await collect(new AgentLoopEngine().continue(
      {
        sessionId: 's-cache-dedupe',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'user', content: `CACHE WINDOW (host fact): ${disclosure}`, internal: true },
        ],
        newUserPrompt: '继续',
        budget: STD_BUDGET,
      },
      baseCtx({ llm, contextEngine: compactor }),
    ));

    const messages = events.find(e => e.type === 'Completed')!.payload.messages!;
    const disclosures = messages.filter(m => m.role === 'user' && m.internal && m.content.startsWith('CACHE WINDOW'));
    expect(disclosures).toHaveLength(1);
    expect(takeCacheWindowDisclosure()).toBeUndefined();
  });
});

// 截断救援（2026-11-17 大写入判例）：2w-3w 字符的 write_file 在输出预留下
// 必然截断——从被砍半的参数里抢救 path + 已生成的 content 前缀，直接落盘
// 为第一段（引擎接线）让模型 append:true 续写，截断从「全损」变「首段免费」。
describe('salvageTruncatedWriteArgs', () => {
  it('salvages path + decoded content prefix when cut inside the content string', () => {
    const content = 'const data = [\n  { id: 1 },\n'.repeat(20);
    const raw = '{"path": "src/gen/big.js", "content": "' + content.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + 'line-';
    const salvaged = salvageTruncatedWriteArgs(raw);
    expect(salvaged).not.toBeNull();
    expect(salvaged!.path).toBe('src/gen/big.js');
    expect(salvaged!.content.startsWith('const data = [')).toBe(true);
    expect(salvaged!.content.endsWith('line-')).toBe(true);
  });

  it('strips an orphan trailing backslash before closing', () => {
    const pad = 'x'.repeat(60);
    const raw = '{"path": "out.txt", "content": "' + pad + '\\nline-2\\';
    const salvaged = salvageTruncatedWriteArgs(raw);
    expect(salvaged).not.toBeNull();
    expect(salvaged!.content).toBe(pad + '\nline-2');
  });

  it('returns null when the cut happens before content exists', () => {
    expect(salvageTruncatedWriteArgs('{"path": "out.txt", "con')).toBeNull();
    expect(salvageTruncatedWriteArgs('{"pat')).toBeNull();
  });

  it('returns null when the salvaged prefix is too short to be worth a write', () => {
    expect(salvageTruncatedWriteArgs('{"path": "out.txt", "content": "ab')).toBeNull();
  });

  it('returns null for non-object raw', () => {
    expect(salvageTruncatedWriteArgs('not json at all')).toBeNull();
  });

  it('preserves append/overwrite flags present before the cut', () => {
    const pad = 'x'.repeat(80);
    const appendRaw = '{"path":"out.txt","append":true,"content":"' + pad + '\\nstill-writing';
    expect(salvageTruncatedWriteArgs(appendRaw)).toMatchObject({ path: 'out.txt', append: true });
    const overwriteRaw = '{"path":"out.txt","overwrite":true,"content":"' + pad + '\\nstill-writing';
    expect(salvageTruncatedWriteArgs(overwriteRaw)).toMatchObject({ path: 'out.txt', overwrite: true });
  });
});
