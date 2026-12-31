// src/harness/__tests__/Harness.test.ts
// P1-7 — resume: run() must feed checkpoint messages as the initial context
// (previously loaded messages were only reused for checkpoint saving, so
// --resume runs restarted from a blank [system, user] context).

import { describe, it, expect } from 'bun:test';
import { Harness, capMemoryChars, capMemoryTotal, dedupeBySymptom } from '../Harness';
import { buildTurnEvidence } from '../LessonReflector';
import { confirmedDraftEntry } from '../../adapter/memory/correctionDrafts';
import { PromptAssembler } from '../../shared/PromptAssembler';
import { DefaultHookRouter } from '../../engine/HookRouter';
import { DefaultFailurePolicy } from '../../engine/FailurePolicy';
import type {
  AgentLoopState,
  BudgetConfig,
  Checkpoint,
  EngineEvent,
  FailureRecord,
  IMemoryStore,
  IStateStore,
  LLMAdapter,
  LLMChunk,
  MemoryEntry,
  Message,
  ToolAdapter,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from '../../shared/types';
import { GLOBAL_MEMORY_SCOPE } from '../../shared/types';
import { approveToolCorrection, scanToolCorrections } from '../../adapter/memory/toolCorrections';
import { PromptObservability, type AgentRunObservation } from '../../shared/promptObservability';

const STD_BUDGET: BudgetConfig = {
  maxTurns: 30,
  maxTotalTokens: 200_000,
  maxExecutionTime: 600_000,
  warningThreshold: 0.8,
  graceTurns: 3,
};

// ── In-memory state store ──

class MemoryStore implements IStateStore {
  private sessions = new Map<string, { state: AgentLoopState; checkpoints: Checkpoint[] }>();

  loadSession(sessionId: string): { state: AgentLoopState; checkpoints: Checkpoint[] } | null {
    return this.sessions.get(sessionId) ?? null;
  }

  async saveCheckpoint(sessionId: string, checkpoint: Checkpoint): Promise<void> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.checkpoints.push(checkpoint);
      existing.state = checkpoint.state;
    } else {
      this.sessions.set(sessionId, { state: checkpoint.state, checkpoints: [checkpoint] });
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }
}

// ── Recording mock LLM: captures every messages array it is streamed ──

function recordingLLM(finalText: string): LLMAdapter & { received: Message[][] } {
  const received: Message[][] = [];
  return {
    received,
    stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
      received.push(messages.map(m => ({ ...m })));
      yield { type: 'content', content: finalText };
      yield { type: 'done', content: finalText, toolCalls: [] };
    },
    complete: async () => ({ content: finalText, toolCalls: [] }),
  };
}

/** 阶段 1 逐字节一致性测试：同时记录模型收到的 messages 与 tools 定义。 */
function recordingLLMWithTools(finalText: string): LLMAdapter & {
  receivedMessages: Message[][];
  receivedTools: Array<ToolDefinition[] | undefined>;
} {
  const receivedMessages: Message[][] = [];
  const receivedTools: Array<ToolDefinition[] | undefined> = [];
  return {
    receivedMessages,
    receivedTools,
    stream: async function* (messages: Message[], tools?: ToolDefinition[]): AsyncGenerator<LLMChunk, void, void> {
      receivedMessages.push(messages.map(m => ({ ...m })));
      receivedTools.push(tools);
      yield { type: 'content', content: finalText };
      yield { type: 'done', content: finalText, toolCalls: [] };
    },
    complete: async () => ({ content: finalText, toolCalls: [] }),
  };
}

const roles = (msgs: Message[]) => msgs.map(m => m.role);
const contents = (msgs: Message[]) => msgs.map(m => m.content);

// One scripted successful tool call, then the final answer. Gives a turn tool
// evidence (a tool result message) without triggering reflection — one call
// sits below REFLECTION_DEFAULTS.minToolCalls (3), so the turn lands in the
// synchronous template write, which is what these tests exercise.
function singleToolCallLLM(finalText: string, toolName = 'read_file'): LLMAdapter & { received: Message[][] } {
  const received: Message[][] = [];
  let calls = 0;
  return {
    received,
    stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
      received.push(messages.map(m => ({ ...m })));
      calls++;
      if (calls === 1) {
        const tc: ToolCall = { id: 'call_1', index: 0, function: { name: toolName, arguments: '{"path":"x"}' } };
        yield { type: 'tool_call', index: 0, id: tc.id, name: toolName, arguments: tc.function.arguments };
        yield { type: 'done', content: '', toolCalls: [tc] };
      } else {
        yield { type: 'content', content: finalText };
        yield { type: 'done', content: finalText, toolCalls: [] };
      }
    },
    complete: async () => ({ content: finalText, toolCalls: [] }),
  };
}

const echoTool: ToolAdapter = {
  execute: async (toolCall: ToolCall): Promise<ToolResult> =>
    ({ id: toolCall.id, toolName: toolCall.function.name, result: 'ok', success: true, duration: 1 }),
  getMetadata: () => ({ isWrite: false }),
  getTools: () => [{ name: 'read_file', description: 'read', input_schema: {} }],
};

async function collect(gen: AsyncGenerator<EngineEvent, void, void>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const e of gen) events.push(e);
  return events;
}

// ── In-memory IMemoryStore for memory integration tests ──

class FakeMemoryStore implements IMemoryStore {
  entries: MemoryEntry[] = [];
  decayCalls = 0;
  searchCalls = 0;
  // Monotonic — entries.length would hand out colliding ids once a test
  // removes and re-adds an entry (the E3.1 confirm loop does exactly that),
  // and a later removeById would then take out the wrong entries.
  private nextId = 0;
  async add(entry: Omit<MemoryEntry, 'id'>): Promise<string> {
    const id = `mem_${this.nextId++}`;
    this.entries.push({ ...entry, id, decayScore: 1 });
    return id;
  }
  async search(query: string, opts?: { type?: MemoryEntry['type']; k?: number; projectPath?: string }): Promise<MemoryEntry[]> {
    this.searchCalls++;
    const tokens = query.toLowerCase().split(/\s+/).filter(t => t.length >= 2);
    return this.entries
      .filter(e => (opts?.projectPath === undefined || e.projectPath === opts.projectPath))
      .filter(e => (opts?.type === undefined || e.type === opts.type))
      .filter(e => tokens.some(t => e.content.toLowerCase().includes(t)))
      .slice(0, opts?.k ?? 5);
  }
  async forget(sessionId: string): Promise<void> {
    this.entries = this.entries.filter(e => e.sessionId !== sessionId);
  }
  async removeById(id: string): Promise<boolean> {
    const before = this.entries.length;
    this.entries = this.entries.filter(e => e.id !== id);
    return this.entries.length !== before;
  }
  async decay(_olderThan: number): Promise<void> {
    this.decayCalls++;
  }
  async recordHits(entries: MemoryEntry[]): Promise<void> {
    const byId = new Map(this.entries.map(e => [e.id, e]));
    for (const e of entries) {
      const t = byId.get(e.id);
      if (t) {
        t.hitCount = (t.hitCount ?? 0) + 1;
        t.lastUsedAt = Date.now();
      }
    }
  }
  list(opts?: { projectPath?: string; type?: MemoryEntry['type']; platform?: string; activeOnly?: boolean }): MemoryEntry[] {
    const project = opts?.projectPath;
    return this.entries
      .filter(e => (project === undefined || e.projectPath === project))
      .filter(e => (opts?.type === undefined || e.type === opts.type))
      .filter(e => (opts?.platform === undefined || e.platform === opts.platform))
      .filter(e => !opts?.activeOnly || e.lifecycle !== 'dormant');
  }
}

describe('Harness cross-session memory (v0.10)', () => {
  it('uses the shared PromptAssembler for retrieved context', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'Use the shared assembler path',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    class RecordingAssembler extends PromptAssembler {
      calls = 0;
      override composeMemoryPrompt(input: Parameters<PromptAssembler['composeMemoryPrompt']>[0]): { systemPrompt: string; injection: string } {
        this.calls++;
        return super.composeMemoryPrompt(input);
      }
    }
    const assembler = new RecordingAssembler();
    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-shared-assembler',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      promptAssembler: assembler,
    });

    await collect(harness.run('BASE SYSTEM', 'use the shared assembler path'));

    expect(assembler.calls).toBe(1);
    // 缓存地基刀B:记忆只住 user 消息注入块,system 保持纯静态。
    const firstCall = llm.received[0];
    expect(firstCall[0].content).toContain('BASE SYSTEM');
    const userMsg = firstCall.find(m => m.role === 'user');
    expect(userMsg?.content).toContain('<session_memory>');
    expect(userMsg?.content).toContain('Use the shared assembler path');
    expect(userMsg?.content).toContain('use the shared assembler path');
  });

  it('injects a runtime strategy through Harness even without a memory store', async () => {
    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-adaptive',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      projectPath: '/ws',
    });

    await collect(harness.run('BASE SYSTEM', 'inspect the project'));

    expect(llm.received[0][1].content).toContain('<adaptive_strategy>');
    // 刀四（2026-11-04）：策略段事实化——指令腔换事实腔。
    expect(llm.received[0][1].content).toContain('Context facts (yours to weigh');
  });

  it('injects relevant memories into the user turn at session start, keeping the system prompt static', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'User prefers the TypeScript language',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    await memStore.add({
      type: 'error_pattern',
      content: 'Error TS2307 fixed by adding missing import',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });

    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-mem',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('BASE SYSTEM', 'fix the TS error in my project'));

    const sys = llm.received[0][0].content;
    expect(sys).toContain('BASE SYSTEM');
    expect(sys).not.toContain('<session_memory>');
    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('<session_memory>');
    expect(userTurn).toContain('User prefers the TypeScript language');
    expect(userTurn).toContain('Error TS2307 fixed by adding missing import');
    expect(userTurn).toContain('fix the TS error in my project');
    expect(llm.received[0].length).toBeGreaterThanOrEqual(2); // system + user
  });

  // 审计批 5④：机器教训通道是无条件常驻注入，E1.1 打 confidence:'low' 的
  // 防幻觉闸门必须同样管住它——否则拿不出证据的反思产物借这条通道绕过
  // 闸门，直进每个会话的 system prompt（项目通道此前已过滤，机器通道漏刀）。
  it('keeps low-confidence machine lessons out of the always-on channel', async () => {
    const memStore = new FakeMemoryStore();
    const now = Date.now();
    await memStore.add({ type: 'error_pattern', content: 'LOWCONF the flaky printer daemon needs a replug', timestamp: now, sessionId: 's', projectPath: GLOBAL_MEMORY_SCOPE, confidence: 'low' });
    await memStore.add({ type: 'error_pattern', content: 'HIGHCONF this machine needs HTTPS_PROXY set for the registry', timestamp: now + 1, sessionId: 's', projectPath: GLOBAL_MEMORY_SCOPE, confidence: 'high' });

    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-machine-lessons',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('BASE SYSTEM', 'inspect the project'));

    const sys = llm.received[0][0].content;
    expect(sys).not.toContain('Machine-level lessons');
    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('Machine-level lessons');
    expect(userTurn).toContain('HIGHCONF');
    expect(userTurn).not.toContain('LOWCONF');
  });

  it('writes a successful_pattern when a session completes', async () => {
    const memStore = new FakeMemoryStore();
    const llm = singleToolCallLLM('final output here');
    const harness = new Harness({
      sessionId: 'sess-mem2',
      llm,
      tools: echoTool,
      toolsDefs: [{ name: 'read_file', description: 'read', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('SYS', 'refactor auth module'));

    const written = memStore.entries.filter(e => e.type === 'successful_pattern');
    expect(written).toHaveLength(1);
    expect(written[0].projectPath).toBe('/ws');
    expect(written[0].sessionId).toBe('sess-mem2');
    expect(written[0].content).toContain('refactor auth module');
    expect(written[0].content).toContain('No project-level verification evidence was recorded');
    expect(written[0].lesson?.symptom).toContain('refactor auth module');
    expect(written[0].lesson?.verification).toContain('No project-level verification evidence was recorded');
    expect(memStore.entries.filter(e => e.type === 'procedure')).toHaveLength(0);
  });

  it('writes nothing for a zero-evidence turn (no failures, no tool activity)', async () => {
    const memStore = new FakeMemoryStore();
    const llm = recordingLLM('hello there');
    const harness = new Harness({
      sessionId: 'sess-hello',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('SYS', 'hello'));

    expect(memStore.entries.filter(e => e.type === 'successful_pattern')).toHaveLength(0);
    expect(memStore.entries.filter(e => e.type === 'procedure')).toHaveLength(0);
  });

  it('promotes the adaptive strategy only when structured verification passes', async () => {
    const memStore = new FakeMemoryStore();
    const llm = singleToolCallLLM('verified output');
    const harness = new Harness({
      sessionId: 'sess-verified-strategy',
      llm,
      tools: echoTool,
      toolsDefs: [{ name: 'read_file', description: 'read', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      verifier: {
        evaluate: async () => ({
          passed: true,
          evidence: [{
            id: 'check-1',
            checkName: 'focused check',
            status: 'passed',
            summary: 'focused check passed',
            source: 'command',
            timestamp: Date.now(),
          }],
        }),
      },
    });

    await collect(harness.run('SYS', 'learn from the verified change'));

    // 例行成功回合（无失败）：procedure 是「No retry was required」样板噪音，
    // 不再写（2026-11-03 prompt 审计 A 档双记去重）；模板 lesson 压单行落一条。
    expect(memStore.entries.filter(e => e.type === 'procedure')).toHaveLength(0);
    const routine = memStore.entries.find(e => e.content.startsWith('Reusable lesson'));
    expect(routine?.content).toContain('Verification: passed');
    expect(routine?.content).not.toContain('Engine verification status');
    expect(routine?.content).not.toContain('Tools used');
    expect(routine?.content).not.toContain('Runtime strategy');
  });

  it('writes the procedure with the real recovery path only on abnormal (retried-failure) turns', async () => {
    const memStore = new FakeMemoryStore();
    let calls = 0;
    const flakyTool: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        calls++;
        return calls <= 2
          ? { id: tc.id, toolName: 'web_fetch', error: 'transient socket timeout', success: false, duration: 3 }
          : { id: tc.id, toolName: 'web_fetch', result: 'ok', success: true, duration: 3 };
      },
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    const harness = new Harness({
      sessionId: 'sess-abnormal-procedure',
      llm: (() => {
        let call = 0;
        return {
          stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
            call++;
            if (call <= 3) {
              const tc = { id: `call_${call}`, index: 0, function: { name: 'web_fetch', arguments: '{"url":"https://x"}' } };
              yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: tc.function.arguments } as LLMChunk;
              yield { type: 'done', content: '', toolCalls: [tc] } as LLMChunk;
            } else {
              yield { type: 'content', content: 'recovered and done' } as LLMChunk;
              yield { type: 'done', content: 'recovered and done', toolCalls: [] } as LLMChunk;
            }
          },
        } as unknown as LLMAdapter;
      })(),
      tools: flakyTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      failurePolicy: new DefaultFailurePolicy(),
      verifier: {
        evaluate: async () => ({
          passed: true,
          evidence: [{
            id: 'check-1',
            checkName: 'focused check',
            status: 'passed',
            summary: 'focused check passed',
            source: 'command',
            timestamp: Date.now(),
          }],
        }),
      },
    });

    await collect(harness.run('SYS', 'fix the flaky deploy step'));
    await harness.settleReflections();

    // 反常回合（有重试失败+真恢复）：procedure 带 recovery path 落一条。
    expect(memStore.entries.filter(e => e.type === 'procedure')).toHaveLength(1);
    const procedure = memStore.entries.find(e => e.type === 'procedure')?.content ?? '';
    expect(procedure).toContain('fix the flaky deploy step');
    expect(procedure).toContain('recovered from');
    expect(procedure).not.toContain('Runtime strategy');
  });

  it('does not duplicate a lesson when the same prompt is completed twice in one session', async () => {
    const memStore = new FakeMemoryStore();
    const llm = singleToolCallLLM('same answer');
    const harness = new Harness({
      sessionId: 'sess-dedupe',
      llm,
      tools: echoTool,
      toolsDefs: [{ name: 'read_file', description: 'read', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    const first = await collect(harness.run('SYS', 'same task'));
    const completed = first.find(e => e.type === 'Completed');
    expect(completed?.payload.messages).toBeDefined();
    await collect(harness.continueTurn('SYS', completed!.payload.messages!, 'same task'));

    expect(memStore.entries.filter(e => e.type === 'successful_pattern')).toHaveLength(1);
    // The dedupe key carries NO session component: FSMemoryStore.add scopes it
    // per project, so the same prompt is one lesson across sessions too.
    const key = memStore.entries.find(e => e.type === 'successful_pattern')?.dedupeKey;
    expect(key).toBe('lesson:same task');
    expect(key).not.toContain('sess-dedupe');
  });

  it('does not inject memory when no store is configured', async () => {
    const llm = recordingLLM('plain answer');
    const harness = new Harness({
      sessionId: 'sess-nomem',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
    });
    await collect(harness.run('SYS', 'hello'));
    expect(llm.received[0][0].content).toContain('SYS');
    // 无 store 也有 adaptive strategy——现在住 user 注入块,system 纯静态。
    expect(llm.received[0][0].content).not.toContain('<adaptive_strategy>');
    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('<adaptive_strategy>');
    expect(userTurn).not.toContain('User prefers');
    expect(userTurn).not.toContain('Known error patterns:');
  });
});

// ── E0.2 §2.1 — system-prompt cache freeze ──
// The memory injection block and the adaptive directive are composed once at
// run() (刀B: as a user-turn injection, never into the system prompt) and the
// system prompt is reused verbatim for every continuation: a re-searched
// memory block would rewrite the user shape mid-session and invalidate
// provider-side prompt-cache breakpoints that assume an identical prefix.

describe('Harness system-prompt cache freeze (E0.2 §2.1)', () => {
  it('reuses the run()-composed system prompt on continueTurn instead of re-searching memory', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'User prefers the TypeScript language',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    const llm = recordingLLM('first answer');
    const harness = new Harness({
      sessionId: 'sess-freeze',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('BASE SYSTEM', 'write the module in typescript'));
    expect(memStore.searchCalls).toBe(1);
    const coldSystem = llm.received[0][0].content;
    // 刀B:首轮记忆块随 user 消息走,system 纯静态。
    expect(coldSystem).not.toContain('<session_memory>');
    expect(llm.received[0][1].content).toContain('<session_memory>');
    expect(llm.received[0][1].content).toContain('write the module in typescript');

    // A session-end write lands a NEW memory the follow-up would match.
    // Pre-freeze, continueTurn re-searched and rewrote the system prompt —
    // exactly what invalidates the provider cache breakpoint.
    await memStore.add({
      type: 'error_pattern',
      content: 'typescript build fails without a tsconfig module setting',
      timestamp: Date.now(),
      sessionId: 'sess-freeze',
      projectPath: '/ws',
    });

    const messages: Message[] = [
      { role: 'system', content: coldSystem },
      { role: 'user', content: 'write the module in typescript' },
      { role: 'assistant', content: 'first answer' },
    ];
    await collect(harness.continueTurn('BASE SYSTEM', messages, 'the typescript build now fails, fix it'));

    expect(memStore.searchCalls).toBe(1); // frozen — continuation does not re-search
    expect(llm.received[1][0].content).toBe(coldSystem); // byte-identical system prompt
    // 首轮注入块已随首轮 user 消息活在历史里,续回合不重复注入。
    const followUpUser = llm.received[1][llm.received[1].length - 1].content;
    expect(followUpUser).toBe('the typescript build now fails, fix it');
  });

  it('阶段 1：同一会话连续两轮 system 与 tools 序列化逐字节一致（动态 toolsDefsProvider）', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'User prefers the TypeScript language',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    const llm = recordingLLMWithTools('answer');
    const observability = new PromptObservability();
    const makeDefs = (): ToolDefinition[] => [
      {
        name: 'read_file',
        description: 'Read a workspace file',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' }, start_line: { type: 'number' } },
          required: ['path'],
        },
      },
      {
        name: 'write_file',
        description: 'Write a workspace file',
        input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
      },
    ];
    const harness = new Harness({
      sessionId: 'sess-byte-identical',
      llm,
      tools: echoTool,
      toolsDefs: makeDefs(),
      toolsDefsProvider: makeDefs,
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      observability,
    });
    const envBlock = 'Environment runtimes (installed on this machine): bun 1.3.14. Use the actual versions above.';
    const firstEvents = await collect(harness.run(
      'BASE SYSTEM',
      `<task_context>\n${envBlock}\n</task_context>\n\nwrite the module in typescript`,
    ));
    const completed = firstEvents.find((e) => e.type === 'Completed');

    // 轮次之间新增记忆：续轮不得因此重检索、重写 system 或重排 tools。
    await memStore.add({
      type: 'error_pattern',
      content: 'typescript build fails without a tsconfig module setting',
      timestamp: Date.now(),
      sessionId: 'sess-byte-identical',
      projectPath: '/ws',
    });
    await collect(harness.continueTurn(
      'BASE SYSTEM',
      completed!.payload.messages!,
      `<task_context>\n${envBlock}\n</task_context>\n\nrun the typescript check`,
    ));

    // 每轮可能带一次 completion_audit 追加请求：整段会话里所有请求的 system
    // 与 tools 序列化都必须逐字节一致，不只是两轮主请求互相比较。
    expect(llm.receivedMessages.length).toBeGreaterThanOrEqual(2);
    const firstSystem = llm.receivedMessages[0]![0]!.content;
    const firstToolsJson = JSON.stringify(llm.receivedTools[0]);
    for (let i = 1; i < llm.receivedMessages.length; i++) {
      expect(llm.receivedMessages[i]![0]!.content).toBe(firstSystem);
      expect(JSON.stringify(llm.receivedTools[i])).toBe(firstToolsJson);
    }
    expect(llm.receivedTools[0]?.length).toBe(2);
    // tools 顺序与 schema 键序逐字节保持（不是仅集合相等）。
    expect(llm.receivedTools[0]!.map((t) => t.name)).toEqual(['read_file', 'write_file']);
    expect(llm.receivedMessages.some((messages) =>
      messages.some((m) => m.role === 'user' && m.content.includes('run the typescript check')))).toBe(true);

    const runs = observability.records().filter((r): r is AgentRunObservation => r.type === 'agent_run');
    expect(runs).toHaveLength(2);
    expect(runs[1]!.prefix?.stableHash).toBe(runs[0]!.prefix?.stableHash);
    expect(runs[1]!.prefix?.toolsHash).toBe(runs[0]!.prefix?.toolsHash);
    expect(runs[0]!.prefix?.environmentHash).toBeDefined();
    expect(runs[1]!.prefix?.environmentHash).toBe(runs[0]!.prefix?.environmentHash);
  });

  it('composes once on a restored session and freezes that prompt for later turns', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'User prefers the TypeScript language',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    const llm = recordingLLM('restored answer');
    const harness = new Harness({
      sessionId: 'sess-freeze-restored',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    // Session restored from a checkpoint: the first continueTurn in this
    // process has no run()-composed prompt, so it composes (and freezes) one.
    const messages: Message[] = [
      { role: 'system', content: 'BASE SYSTEM' },
      { role: 'user', content: 'write the module in typescript' },
    ];
    await collect(harness.continueTurn('BASE SYSTEM', messages, 'the typescript build now fails, fix it'));
    expect(memStore.searchCalls).toBe(1);
    // 恢复轮=本进程首轮:注入块随这条 user 消息走(刀B)。
    const restoredUser = llm.received[0][llm.received[0].length - 1].content;
    expect(restoredUser).toContain('<session_memory>');
    expect(restoredUser).toContain('the typescript build now fails, fix it');

    await memStore.add({
      type: 'error_pattern',
      content: 'typescript build fails without a tsconfig module setting',
      timestamp: Date.now(),
      sessionId: 'sess-freeze-restored',
      projectPath: '/ws',
    });
    const followUp: Message[] = [
      { role: 'system', content: llm.received[0][0].content },
      { role: 'user', content: 'write the module in typescript' },
      { role: 'assistant', content: 'restored answer' },
    ];
    await collect(harness.continueTurn('BASE SYSTEM', followUp, 'one more typescript question'));

    expect(memStore.searchCalls).toBe(1); // still frozen
    expect(llm.received[1][0].content).toBe(llm.received[0][0].content);
    // 后续回合不再注入(记忆已随恢复轮 user 消息活在历史)。
    const laterUser = llm.received[1][llm.received[1].length - 1].content;
    expect(laterUser).toBe('one more typescript question');
  });

  it('does not re-inject when a rebuilt Harness sees the injection already in history (GUI per-turn agent)', async () => {
    // 真机判例（2026-11-06）：GUI 的 CodingAgent 在 send() 里每回合重建，
    // Harness 冻结域只有一回合宽——「实例未冻结」不能推出「会话未注入」。
    // 历史里已带 <session_memory> 时，跨实例也不得重注入、不得重检索。
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'User prefers the TypeScript language',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    const llm = recordingLLM('answer');
    const makeHarness = () =>
      new Harness({
        sessionId: 'sess-rebuilt-per-turn',
        llm,
        toolsDefs: [],
        budget: STD_BUDGET,
        memory: memStore,
        projectPath: '/ws',
      });

    // 回合1：恢复轮（老格式历史，无注入标记）→ 完整 compose + 注入。
    const first: Message[] = [
      { role: 'system', content: 'BASE SYSTEM' },
      { role: 'user', content: 'write the module in typescript' },
    ];
    await collect(makeHarness().continueTurn('BASE SYSTEM', first, 'question one'));
    expect(memStore.searchCalls).toBe(1);
    const injectedUser = llm.received[0][llm.received[0].length - 1].content;
    expect(injectedUser).toContain('<session_memory>');

    // 回合2：GUI 每回合 new CodingAgent → 全新 Harness 实例。历史首轮 user
    // 已带注入块 → 跨实例判据命中：不再检索、不再注入，user 消息保持裸形。
    const second: Message[] = [
      { role: 'system', content: 'BASE SYSTEM' },
      { role: 'user', content: injectedUser },
      { role: 'assistant', content: 'answer' },
    ];
    await collect(makeHarness().continueTurn('BASE SYSTEM', second, 'question two'));
    expect(memStore.searchCalls).toBe(1);
    const rebuiltUser = llm.received[1][llm.received[1].length - 1].content;
    expect(rebuiltUser).toBe('question two');
    // system 冻结的是当轮传入的纯静态面（不含记忆块）；语言标记随回合输入
    // 幂等重挂是 engine 既定行为，不在此断言（判定输入被注入块污染是另一
    // 个已挂账缺口，见蓝图 P3「语言对齐链」）。
    expect(llm.received[1][0].content).toContain('BASE SYSTEM');
    expect(llm.received[1][0].content).not.toContain('<session_memory>');
  });

  it('P2-5 re-injects a compact memory brief after compaction instead of the full ~7K block', async () => {
    const memStore = new FakeMemoryStore();
    for (let i = 0; i < 10; i++) {
      await memStore.add({
        type: 'error_pattern',
        content: `typescript lesson ${i}: ${'x'.repeat(600)}`,
        timestamp: Date.now() + i,
        sessionId: 'old-session',
        projectPath: '/ws',
      });
    }
    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-compacted-memory',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });
    // 压缩后的历史：首轮带 <session_memory> 的 user 消息已被驱逐，只剩摘要。
    const compacted: Message[] = [
      { role: 'system', content: 'BASE SYSTEM' },
      { role: 'system', content: 'Earlier conversation summary: old work on typescript' },
      { role: 'user', content: 'earlier typescript task' },
      { role: 'assistant', content: 'old answer' },
    ];
    await collect(harness.continueTurn('BASE SYSTEM', compacted, 'fix the typescript failures'));

    const injected = llm.received[0][llm.received[0].length - 1].content;
    expect(injected).toContain('<session_memory>');
    expect(injected).toContain('Restored memory brief');
    expect(injected).toContain('typescript lesson 0');
    const block = injected.match(/<session_memory>[\s\S]*?<\/session_memory>/)?.[0] ?? '';
    expect(block.length).toBeLessThanOrEqual(1_500);
    expect(block.length).toBeLessThan(6_000);
  });

  it('throttles memory decay to once per interval even across turns (v0.13)', async () => {
    const memStore = new FakeMemoryStore();
    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-decay',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    // Two runs in quick succession (well inside the hourly window) must not
    // decay twice — decay() scans every project's memory file on disk, so the
    // throttle keeps the per-turn overhead at zero for back-to-back turns.
    await collect(harness.run('BASE SYSTEM', 'first turn'));
    await collect(harness.run('BASE SYSTEM', 'second turn'));

    expect(memStore.decayCalls).toBe(1);
  });

  it('shares the memory decay throttle across Harness instances on one store (GUI per-send rebuild)', async () => {
    const memStore = new FakeMemoryStore();
    const llm = recordingLLM('answer');
    const make = () => new Harness({
      sessionId: 'sess-decay-shared',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(make().run('BASE SYSTEM', 'first turn'));
    await collect(make().run('BASE SYSTEM', 'second turn'));

    expect(memStore.decayCalls).toBe(1);
  });

  it('writes an error_pattern when the failure policy stops the session (§12.3)', async () => {
    const memStore = new FakeMemoryStore();
    const failingLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        throw new Error('model overloaded');
      },
      complete: async () => { throw new Error('model overloaded'); },
    };
    const stopPolicy = {
      decide: () => ({ kind: 'stop' as const, reason: 'too many failures, giving up' }),
    };
    const harness = new Harness({
      sessionId: 'sess-stop',
      llm: failingLLM,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      failurePolicy: stopPolicy,
    });

    const events = await collect(harness.run('SYS', 'do the thing'));
    expect(events.find(e => e.type === 'Interrupted')).toBeDefined();

    const patterns = memStore.entries.filter(e => e.type === 'error_pattern');
    expect(patterns).toHaveLength(1);
    expect(patterns[0].content).toContain('model overloaded');
    expect(patterns[0].content).toContain('too many failures');
    expect(patterns[0].sessionId).toBe('sess-stop');
    expect(patterns[0].projectPath).toBe('/ws');
  });

  it('writes an error_pattern when a retried failure is eventually overcome (§12.3)', async () => {
    const memStore = new FakeMemoryStore();
    let calls = 0;
    const flakyLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        if (calls === 1) throw new Error('transient tool auth failure');
        yield { type: 'content', content: 'done it' };
        yield { type: 'done', content: 'done it', toolCalls: [] };
      },
      complete: async () => ({ content: 'done it', toolCalls: [] }),
    };
    const retryPolicy = {
      decide: () => ({ kind: 'retry' as const, hint: 'try again' }),
    };
    const harness = new Harness({
      sessionId: 'sess-retry',
      llm: flakyLLM,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      failurePolicy: retryPolicy,
    });

    const events = await collect(harness.run('SYS', 'deploy it'));
    const completed = events.find(e => e.type === 'Completed');
    expect(completed?.payload.isComplete).toBe(true);

    // successful_pattern (session completed) + error_pattern (retry overcame it)
    const patterns = memStore.entries.filter(e => e.type === 'error_pattern');
    expect(patterns).toHaveLength(1);
    expect(patterns[0].content).toContain('transient tool auth failure');
    expect(patterns[0].content).toContain('Recovered after retry');
    expect(memStore.entries.some(e => e.type === 'successful_pattern')).toBe(true);
  });

  it('writes an error_pattern mid-session when the SAME call fails repeatedly (v0.11)', async () => {
    const memStore = new FakeMemoryStore();
    // The tool keeps failing with the SAME message (e.g. web_fetch content
    // type). The repeated-error policy DEGRADES after 3 identical repeats —
    // the turn stays alive (skip + continue) and the mock LLM then answers —
    // but the Harness must still persist the "Repeated failure" error_pattern
    // immediately so the lesson survives the successful session.
    const failTool: ToolAdapter = {
      execute: async (): Promise<ToolResult> => ({
        id: 'call_1',
        toolName: 'web_fetch',
        error: 'Unsupported content type: application/json',
        success: false,
        duration: 3,
      }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    let call = 0;
    const repeatToolLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        call++;
        if (call <= 3) {
          const tc = { id: `call_${call}`, index: 0, function: { name: 'web_fetch', arguments: '{"url":"https://x/api"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: 'final answer' };
          yield { type: 'done', content: 'final answer', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'final answer', toolCalls: [] }),
    };
    const harness = new Harness({
      sessionId: 'sess-repeat',
      llm: repeatToolLLM,
      tools: failTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      failurePolicy: new DefaultFailurePolicy(),
    });

    const events = await collect(harness.run('SYS', 'get the data'));
    // Policy degrades after 3 identical repeats → the turn CONTINUES (the
    // skip directive reaches the model) and completes normally.
    expect(events.find(e => e.type === 'Interrupted')).toBeUndefined();
    expect(events.find(e => e.type === 'Completed')).toBeDefined();

    const repeated = memStore.entries.filter(e => e.type === 'error_pattern' && e.content.includes('Stopped by failure policy'));
    // Exactly one dead-end lesson per failure key, written on the degrade
    // decision itself (the session-end flush skips already-written keys).
    expect(repeated).toHaveLength(1);
    expect(repeated[0].content).toContain('Unsupported content type');
    expect(repeated[0].content).toContain('web_fetch');
    expect(repeated[0].content).toContain('SKIP it now');
    expect(repeated[0].projectPath).toBe('/ws');
  });

  it('writes the repeated-failure lesson immediately and retracts it when the SAME call later succeeds (四问题② 针1+针2)', async () => {
    // v2.0 前:retry 路径的「勿重试」defer 到 Completed flush——会话半路崩掉
    // 教训全丢。v2.0:第二𐌥同样失败即时落库;同参成功(transient)按 id 撤回。
    const memStore = new FakeMemoryStore();
    let round = 0;
    let writtenMidSession = false;
    let retractedMidSession = false;
    const args = '{"url":"https://x/api"}';
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round <= 2) {
          const tc = { id: `call_${round}`, index: 0, function: { name: 'web_fetch', arguments: args } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: args };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        if (round === 3) {
          // 第二𐌥失败已结算、同参成功尚未发生:教训必须已在库。
          writtenMidSession = memStore.entries.some(e => e.content.includes('Repeated failure'));
          const tc = { id: `call_${round}`, index: 0, function: { name: 'web_fetch', arguments: args } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: args };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        // 同参成功已结算:transient 成立,撤回应已发生(不等 flush)。
        retractedMidSession = !memStore.entries.some(e => e.content.includes('Repeated failure'));
        yield { type: 'content', content: 'final answer' };
        yield { type: 'done', content: 'final answer', toolCalls: [] };
      },
      complete: async () => ({ content: 'final answer', toolCalls: [] }),
    };
    let calls = 0;
    const flakyTool: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        calls++;
        return calls <= 2
          ? { id: tc.id, toolName: 'web_fetch', error: 'Unsupported content type: application/json', success: false, duration: 3 }
          : { id: tc.id, toolName: 'web_fetch', result: 'ok', success: true, duration: 3 };
      },
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    const harness = new Harness({
      sessionId: 'sess-retract',
      llm, tools: flakyTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET, memory: memStore, projectPath: '/ws',
      failurePolicy: new DefaultFailurePolicy(),
    });

    const events = await collect(harness.run('SYS', 'get the data'));
    expect(events.find(e => e.type === 'Completed')).toBeDefined();
    // 即时落库:教训在第二次失败结算后就活着,不等会话结束。
    expect(writtenMidSession).toBe(true);
    // 同参成功 = transient:按 id 撤回,不留给下一会话吓唬人。
    expect(retractedMidSession).toBe(true);
    expect(memStore.entries.filter(e => e.content.includes('Repeated failure'))).toHaveLength(0);
    // v0.12 语义保留:transient 只留「Recovered after retry」正向教训。
    expect(memStore.entries.some(e => e.content.includes('Recovered after retry'))).toBe(true);
  });

  it('keeps the repeated-failure lesson when a DIFFERENT call of the same tool succeeds (四问题② 针2)', async () => {
    // 旧口径:同工具任意一次成功就豁免全部失败教训——write_file 权限失败的
    // 「勿重试」被写别的文件的成功洗掉。收窄后只有同参成功才算 transient。
    const memStore = new FakeMemoryStore();
    let round = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round <= 2) {
          const args = '{"url":"https://x/api"}';
          const tc = { id: `call_${round}`, index: 0, function: { name: 'web_fetch', arguments: args } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: args };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        if (round === 3) {
          // 同工具、不同参数的成功——不是这条失败的 transient 证据。
          const other = '{"url":"https://other/api"}';
          const tc = { id: `call_${round}`, index: 0, function: { name: 'web_fetch', arguments: other } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: other };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        yield { type: 'content', content: 'final answer' };
        yield { type: 'done', content: 'final answer', toolCalls: [] };
      },
      complete: async () => ({ content: 'final answer', toolCalls: [] }),
    };
    const flakyTool: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> =>
        tc.function.arguments === '{"url":"https://x/api"}'
          ? { id: tc.id, toolName: 'web_fetch', error: 'Unsupported content type: application/json', success: false, duration: 3 }
          : { id: tc.id, toolName: 'web_fetch', result: 'ok', success: true, duration: 3 },
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    const harness = new Harness({
      sessionId: 'sess-different-args',
      llm, tools: flakyTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET, memory: memStore, projectPath: '/ws',
      failurePolicy: new DefaultFailurePolicy(),
    });

    await collect(harness.run('SYS', 'get the data'));
    // 教训存活:不同参的成功不洗掉它(即时落库,flush 不重写)。
    const lessons = memStore.entries.filter(e => e.content.includes('Repeated failure'));
    expect(lessons).toHaveLength(1);
    expect(lessons[0].content).toContain('Unsupported content type');
  });

  it('keeps exploratory single failures out of the lesson store, but keeps repeated ones (四问题② 针3)', async () => {
    // 一次 read 落空(文件不存在)是正常试错,落「勿重试」只会吓唬下一会话;
    // 同参硬试两次没改参数才是真实信号。黑名单只挡单失败,不误伤真错误。
    const memStore = new FakeMemoryStore();
    let round = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round === 1) {
          // 探索性失败:read_file 落空,之后不再碰它。
          const tc = { id: 'call_probe', index: 0, function: { name: 'read_file', arguments: '{"path":"/tmp/x"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'read_file', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        if (round === 2) {
          // 真错误:web_fetch 权限拒绝,同样只发生一次。
          const tc = { id: 'call_perm', index: 0, function: { name: 'web_fetch', arguments: '{"url":"https://y"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        yield { type: 'content', content: 'final answer' };
        yield { type: 'done', content: 'final answer', toolCalls: [] };
      },
      complete: async () => ({ content: 'final answer', toolCalls: [] }),
    };
    const mixedTool: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> =>
        tc.function.name === 'read_file'
          ? { id: tc.id, toolName: 'read_file', error: 'File not found: /tmp/x', success: false, duration: 2 }
          : { id: tc.id, toolName: 'web_fetch', error: 'Permission denied: https://y', success: false, duration: 2 },
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [
        { name: 'read_file', description: 'read', input_schema: {} },
        { name: 'web_fetch', description: 'fetch', input_schema: {} },
      ],
    };
    const harness = new Harness({
      sessionId: 'sess-exploratory',
      llm, tools: mixedTool,
      toolsDefs: mixedTool.getTools(),
      budget: STD_BUDGET, memory: memStore, projectPath: '/ws',
      failurePolicy: new DefaultFailurePolicy(),
    });

    await collect(harness.run('SYS', 'try things'));
    // 探索性单失败不落教训（「勿重试」/「Recovered」都轮不到它——会话总结
    // 类记忆里的错误原文不算教训）;真错误的单失败照落。
    expect(memStore.entries.some(e => e.type === 'error_pattern' && e.content.includes('File not found'))).toBe(false);
    expect(memStore.entries.some(e => e.content.includes('Failed during execution') && e.content.includes('Permission denied'))).toBe(true);
  });

  it('flushes dead-end lessons on a fatal error exit, not only on Completed (四问题② 针1)', async () => {
    // 会话死(LLM 流不可恢错误)也把死路教训带走:此前死路 flush 只挂在
    // Completed 分支,引擎死亡出口把 failedCalls 全丢。
    const memStore = new FakeMemoryStore();
    let round = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round === 1) {
          const tc = { id: 'call_perm', index: 0, function: { name: 'web_fetch', arguments: '{"url":"https://y"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        throw new Error('provider connection reset');
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const deniedTool: ToolAdapter = {
      execute: async (tc: ToolCall): Promise<ToolResult> =>
        ({ id: tc.id, toolName: 'web_fetch', error: 'Permission denied: https://y', success: false, duration: 2 }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    // 不传 failurePolicy:引擎对 LLM 流错误走不可恢 Error 出口(LLM_STREAM_ERROR)。
    const harness = new Harness({
      sessionId: 'sess-fatal',
      llm, tools: deniedTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET, memory: memStore, projectPath: '/ws',
    });

    const events = await collect(harness.run('SYS', 'do the thing'));
    expect(events.find(e => e.type === 'Completed')).toBeUndefined();
    expect(memStore.entries.some(e => e.content.includes('Failed during execution') && e.content.includes('Permission denied'))).toBe(true);
  });

  it('persists platform-bound tool preferences from executed commands (auto-discovery)', async () => {
    const memStore = new FakeMemoryStore();
    const execTool: ToolAdapter = {
      execute: async (): Promise<ToolResult> => ({
        id: 'call_1',
        toolName: 'execute_command',
        result: { exitCode: 0, stdout: 'added 1 package', stderr: '' },
        success: true,
        duration: 3,
      }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'execute_command', description: 'run', input_schema: {} }],
    };
    let call = 0;
    const toolLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        call++;
        if (call === 1) {
          const tc = { id: 'call_1', index: 0, function: { name: 'execute_command', arguments: '{"command":"pnpm install"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'execute_command', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: 'done' };
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    const harness = new Harness({
      sessionId: 'sess-tools',
      llm: toolLLM,
      tools: execTool,
      toolsDefs: [{ name: 'execute_command', description: 'run', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('SYS', 'install deps'));

    const tools = memStore.entries.filter(e => e.type === 'tool_preference');
    expect(tools.some(t => t.content.includes('pnpm'))).toBe(true);
    expect(tools[0].platform).toBe(process.platform);
    expect(tools[0].dedupeKey).toBe(`tool:${process.platform}:pnpm`);
    // 机器级全局作用域：跨项目可见，不归属当前项目。
    expect(tools[0].projectPath).toBe(GLOBAL_MEMORY_SCOPE);
  });

  it('persists [remember] markers the model emitted (tool vs insight)', async () => {
    const memStore = new FakeMemoryStore();
    const llm = recordingLLM('Answer here\n[remember] uv\n[remember] 用缓存思路减少重复请求');
    const harness = new Harness({
      sessionId: 'sess-rem',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('SYS', 'do the thing'));

    const tools = memStore.entries.filter(e => e.type === 'tool_preference');
    expect(tools.some(t => t.content.includes('uv'))).toBe(true);
    expect(tools[0].platform).toBe(process.platform);
    // 工具偏好机器级全局；思路（successful_pattern）保持项目作用域。
    expect(tools[0].projectPath).toBe(GLOBAL_MEMORY_SCOPE);
    const insights = memStore.entries.filter(e => e.type === 'successful_pattern' && e.content.startsWith('Effective approach'));
    expect(insights.some(i => i.content.includes('缓存思路'))).toBe(true);
    expect(insights[0].projectPath).toBe('/ws');
  });

  it('injects only current-platform tool preferences into the system prompt', async () => {
    const memStore = new FakeMemoryStore();
    const now = Date.now();
    // Seed THIS runner's platform plus a foreign one — CI runs on linux where
    // hardcoded darwin/win32 pairs would inject nothing and fail the section
    // assertion below.
    const mine = process.platform;
    const other = mine === 'darwin' ? 'win32' : 'darwin';
    await memStore.add({ type: 'tool_preference', content: `Verified on ${mine}: the pnpm tool works on this machine`, timestamp: now, sessionId: 's1', projectPath: '/ws', platform: mine });
    await memStore.add({ type: 'tool_preference', content: `Verified on ${other}: the choco tool works on this machine`, timestamp: now, sessionId: 's1', projectPath: '/ws', platform: other });
    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-inj',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('BASE SYSTEM', 'tool works on this machine'));

    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('Platform-verified tools');
    expect(userTurn).toContain('pnpm');
    expect(userTurn).not.toContain('choco');
  });

  it('always injects machine-global tool preferences for the current platform', async () => {
    const memStore = new FakeMemoryStore();
    const now = Date.now();
    const mine = process.platform;
    const other = mine === 'darwin' ? 'win32' : 'darwin';
    await memStore.add({ type: 'tool_preference', content: `Verified on ${mine}: the brew tool works on this machine`, timestamp: now, sessionId: 's1', projectPath: GLOBAL_MEMORY_SCOPE, platform: mine });
    await memStore.add({ type: 'tool_preference', content: `Verified on ${other}: the choco tool works on this machine`, timestamp: now, sessionId: 's1', projectPath: GLOBAL_MEMORY_SCOPE, platform: other });
    // 休眠的全局条目不参与常驻注入（进化生命周期：睡着 ≠ 没了）。
    await memStore.add({ type: 'tool_preference', content: `Verified on ${mine}: the stale tool works on this machine`, timestamp: now, sessionId: 's1', projectPath: GLOBAL_MEMORY_SCOPE, platform: mine, lifecycle: 'dormant' });
    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-global-inj',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    // 用户提示与工具名零 token 重叠 —— 语义检索命中不了，常驻注入必须仍能看到。
    await collect(harness.run('BASE SYSTEM', 'unrelated question about math'));

    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('Platform-verified tools');
    expect(userTurn).toContain('brew');
    expect(userTurn).not.toContain('choco');
    expect(userTurn).not.toContain('stale');
  });

  it('skips the do-not-retry memory when a repeated failure is later overcome (v0.12 transient exemption)', async () => {
    const memStore = new FakeMemoryStore();
    // The SAME web_fetch call fails twice with the identical error (which
    // would normally write a "Repeated failure: ... Do not make this exact
    // call again" memory) but the 3rd retry SUCCEEDS — a transient fault, not
    // a dead-end. The Harness must NOT persist the "勿重试" memory; only the
    // "Recovered after retry" error_pattern remains.
    let attempts = 0;
    const transientTool: ToolAdapter = {
      execute: async (): Promise<ToolResult> => {
        attempts++;
        if (attempts <= 2) {
          return { id: `call_${attempts}`, toolName: 'web_fetch', error: 'Unsupported content type: application/json', success: false, duration: 3 };
        }
        return { id: `call_${attempts}`, toolName: 'web_fetch', result: '{"data":"ok"}', success: true, duration: 3 };
      },
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    let call = 0;
    const transientLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        call++;
        if (call <= 3) {
          const tc = { id: `call_${call}`, index: 0, function: { name: 'web_fetch', arguments: '{"url":"https://x/api"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: 'final answer' };
          yield { type: 'done', content: 'final answer', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'final answer', toolCalls: [] }),
    };
    const harness = new Harness({
      sessionId: 'sess-transient',
      llm: transientLLM,
      tools: transientTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      failurePolicy: new DefaultFailurePolicy(),
    });

    const events = await collect(harness.run('SYS', 'get the data'));
    const completed = events.find(e => e.type === 'Completed');
    expect(completed?.payload.isComplete).toBe(true);

    // No "勿重试" memory: the 3rd retry succeeded → transient fault, not a dead-end.
    const repeated = memStore.entries.filter(e => e.type === 'error_pattern' && e.content.includes('Repeated failure'));
    expect(repeated).toHaveLength(0);
    // Only the "Recovered after retry" memory remains.
    const recovered = memStore.entries.filter(e => e.type === 'error_pattern' && e.content.includes('Recovered after retry'));
    expect(recovered).toHaveLength(1);
    expect(recovered[0].content).toContain('Unsupported content type');
    expect(recovered[0].content).toContain('web_fetch');
  });

  it('persists a single abandoned failed call as an error_pattern (v1.9.7)', async () => {
    const memStore = new FakeMemoryStore();
    // web_fetch fails ONCE with a dead-end error; the model abandons that
    // approach (no failurePolicy here, so no retry hint) and the session
    // completes via a different path. The single failure must still be
    // persisted — degradation has to survive into new sessions, not just for
    // repeated or fatal failures.
    const deadEndTool: ToolAdapter = {
      execute: async (): Promise<ToolResult> => ({
        id: 'call_1',
        toolName: 'web_fetch',
        error: 'Unsupported content type: application/json',
        success: false,
        duration: 3,
      }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    let llmCalls = 0;
    const llm: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        llmCalls++;
        if (llmCalls === 1) {
          const tc = { id: 'call_1', index: 0, function: { name: 'web_fetch', arguments: '{"url":"https://x/api"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: 'final answer' };
          yield { type: 'done', content: 'final answer', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'final answer', toolCalls: [] }),
    };
    const harness = new Harness({
      sessionId: 'sess-single-fail',
      llm,
      tools: deadEndTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    const events = await collect(harness.run('SYS', 'get the data'));
    const completed = events.find(e => e.type === 'Completed');
    expect(completed?.payload.isComplete).toBe(true);

    const singles = memStore.entries.filter(e => e.type === 'error_pattern' && e.content.includes('Failed during execution'));
    expect(singles).toHaveLength(1);
    expect(singles[0].content).toContain('Unsupported content type');
    expect(singles[0].content).toContain('web_fetch');
    expect(singles[0].content).toContain('Do not make this exact call again');
    // The original request is anchored as Symptom so a future session asking
    // a similar question can retrieve the lesson by keyword overlap.
    expect(singles[0].content).toContain('Symptom: get the data');
    expect(singles[0].projectPath).toBe('/ws');
  });

  it('skips the single-failure memory when the same tool later succeeds (v1.9.7 transient exemption)', async () => {
    const memStore = new FakeMemoryStore();
    let attempts = 0;
    const flakyTool: ToolAdapter = {
      execute: async (): Promise<ToolResult> => {
        attempts++;
        if (attempts === 1) {
          return { id: 'call_1', toolName: 'web_fetch', error: 'Timeout after 10s', success: false, duration: 3 };
        }
        return { id: 'call_2', toolName: 'web_fetch', result: '{"data":"ok"}', success: true, duration: 3 };
      },
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
    };
    let call = 0;
    const transientLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        call++;
        if (call <= 2) {
          const tc = { id: `call_${call}`, index: 0, function: { name: 'web_fetch', arguments: '{"url":"https://x/api"}' } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'web_fetch', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: 'final answer' };
          yield { type: 'done', content: 'final answer', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'final answer', toolCalls: [] }),
    };
    const harness = new Harness({
      sessionId: 'sess-transient-single',
      llm: transientLLM,
      tools: flakyTool,
      toolsDefs: [{ name: 'web_fetch', description: 'fetch', input_schema: {} }],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('SYS', 'get the data'));

    const singles = memStore.entries.filter(e => e.type === 'error_pattern' && e.content.includes('Failed during execution'));
    expect(singles).toHaveLength(0);
  });

  it('injects verified successful patterns before error patterns (v1.9.7)', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'successful_pattern',
      content: 'Successful lesson: fixed TS2307 by adding the missing import to tsconfig',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    await memStore.add({
      type: 'error_pattern',
      content: 'Error TS2307 was fixed by adding missing import',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });

    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-success',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('BASE SYSTEM', 'fix the TS error in my project'));

    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('Proven successful approaches');
    expect(userTurn).toContain('Successful lesson: fixed TS2307');
    expect(userTurn).toContain('Known error patterns');
    expect(userTurn.indexOf('Proven successful approaches')).toBeLessThan(userTurn.indexOf('Known error patterns'));
  });

  it('does NOT write a retry error_pattern when the session ends interrupted', async () => {
    const memStore = new FakeMemoryStore();
    // First call fails (policy retries), second call ALSO fails but the policy
    // now stops → session interrupted → no "recovered" memory.
    let calls = 0;
    const alwaysFailLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        calls++;
        throw new Error(`failure #${calls}`);
      },
      complete: async () => { throw new Error('failure'); },
    };
    const escalatePolicy = {
      decide: (failures: FailureRecord[]) =>
        failures.length >= 2
          ? ({ kind: 'stop' as const, reason: 'giving up' })
          : ({ kind: 'retry' as const, hint: 'try again' }),
    };
    const harness = new Harness({
      sessionId: 'sess-int',
      llm: alwaysFailLLM,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      failurePolicy: escalatePolicy,
    });

    await collect(harness.run('SYS', 'retry me'));

    // The retry failure should NOT produce a "recovered" error_pattern because
    // the session never succeeded — only the stop decision writes one.
    const recovered = memStore.entries.filter(e => e.type === 'error_pattern' && e.content.includes('Recovered after retry'));
    expect(recovered).toHaveLength(0);
    const stopped = memStore.entries.filter(e => e.type === 'error_pattern' && e.content.includes('Stopped by failure policy'));
    expect(stopped).toHaveLength(1);
  });
});

describe('Harness resume (P1-7)', () => {
  it('feeds the checkpoint history as initial context on resume', async () => {
    const store = new MemoryStore();
    // Pre-populate a checkpoint: old system message + conversation history
    await store.saveCheckpoint('sess-resume', {
      version: 0,
      label: 'turn_completed',
      state: {
        messages: [
          { role: 'system', content: 'OLD SYSTEM' },
          { role: 'user', content: 'v1' },
          { role: 'assistant', content: 'a1' },
        ],
        turnCount: 2,
      },
      createdAt: Date.now(),
    });

    const llm = recordingLLM('resumed answer');
    const harness = new Harness({
      sessionId: 'sess-resume',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      stateStore: store,
    });

    const events = await collect(harness.run('NEW SYSTEM', 'continue here'));

    expect(events.find(e => e.type === 'Completed')).toBeDefined();
    expect(llm.received).toHaveLength(1);

    const msgs = llm.received[0];
    // Current system prompt swapped in, history preserved, new prompt appended
    // (with the adaptive injection riding its head — 刀B).
    expect(contents(msgs)[0]).toContain('NEW SYSTEM');
    expect(contents(msgs)[0]).not.toContain('<adaptive_strategy>');
    expect(contents(msgs)[msgs.length - 1]).toContain('<adaptive_strategy>');
    expect(contents(msgs)[msgs.length - 1]).toContain('continue here');
    expect(contents(msgs).slice(1, -1)).toEqual(['v1', 'a1']);
  });

  it('runs fresh from [system, user] when no checkpoint exists', async () => {
    const llm = recordingLLM('fresh answer');
    const harness = new Harness({
      sessionId: 'sess-fresh',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      stateStore: new MemoryStore(),
    });

    const events = await collect(harness.run('SYS', 'hello'));

    expect(events.find(e => e.type === 'Completed')).toBeDefined();
    expect(llm.received).toHaveLength(1);
    expect(contents(llm.received[0])[0]).toContain('SYS');
    expect(contents(llm.received[0])[0]).not.toContain('<adaptive_strategy>');
    expect(contents(llm.received[0])[1]).toContain('<adaptive_strategy>');
    expect(contents(llm.received[0])[1]).toContain('hello');
  });

  it('replaces the checkpoint system message with the current systemPrompt', async () => {
    const store = new MemoryStore();
    await store.saveCheckpoint('sess-sys', {
      version: 0,
      label: 'turn_completed',
      state: {
        messages: [
          { role: 'system', content: 'STALE instructions' },
          { role: 'user', content: 'v1' },
        ],
        turnCount: 1,
      },
      createdAt: Date.now(),
    });

    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-sys',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      stateStore: store,
    });

    await collect(harness.run('FRESH instructions + memory', 'next'));

    const msgs = llm.received[0];
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toContain('FRESH instructions + memory');
    expect(msgs[0].content).not.toContain('<adaptive_strategy>');
    expect(msgs[1]).toEqual({ role: 'user', content: 'v1' });
    // Adaptive injection rides the appended user turn (刀B), not the system message.
    expect(msgs[msgs.length - 1].content).toContain('<adaptive_strategy>');
    expect(msgs[msgs.length - 1].content).toContain('next');
    // No stale system message remains anywhere in the history
    expect(contents(msgs).filter(c => c === 'STALE instructions')).toHaveLength(0);
  });

  it('prepends a system message when the checkpoint history has none', async () => {
    const store = new MemoryStore();
    await store.saveCheckpoint('sess-nosys', {
      version: 0,
      label: 'turn_completed',
      state: {
        messages: [
          { role: 'user', content: 'v1' },
          { role: 'assistant', content: 'a1' },
        ],
        turnCount: 2,
      },
      createdAt: Date.now(),
    });

    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-nosys',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      stateStore: store,
    });

    await collect(harness.run('SYS v2', 'next'));

    const msgs = llm.received[0];
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toContain('SYS v2');
    expect(msgs[0].content).not.toContain('<adaptive_strategy>');
    expect(contents(msgs).slice(1, -1)).toEqual(['v1', 'a1']);
    expect(msgs[msgs.length - 1].content).toContain('<adaptive_strategy>');
    expect(msgs[msgs.length - 1].content).toContain('next');
  });

  it('saves an interrupted checkpoint with live messages (P0 fix)', async () => {
    const store = new MemoryStore();
    const llm = recordingLLM('partial answer');
    const harness = new Harness({
      sessionId: 'sess-int',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      stateStore: store,
    });

    const controller = new AbortController();
    controller.abort(); // abort before the run starts

    const events = await collect(harness.run('SYS', 'hello', controller.signal));

    expect(events.find(e => e.type === 'Interrupted')).toBeDefined();
    const session = store.loadSession('sess-int');
    expect(session).not.toBeNull();
    const cp = session!.checkpoints.find(c => c.label === 'interrupted');
    expect(cp).toBeDefined();
    // Live messages (system + user) persisted, not an empty array. The user
    // turn carries the adaptive injection block on its head (刀B) — assert on
    // the original text being present rather than byte equality.
    expect(cp!.state.messages.length).toBeGreaterThanOrEqual(2);
    expect(cp!.state.messages[1]).toMatchObject({ role: 'user' });
    expect(cp!.state.messages[1].content).toContain('hello');
  });

  it('trims trailing unresolved toolCalls from interrupted checkpoint', async () => {
    const store = new MemoryStore();
    // LLM yields a tool call on the first turn; a before_act hook then aborts
    // the run — leaving the assistant toolCalls message without tool results.
    const toolLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'tool_call', index: 0, id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' };
        yield { type: 'done', content: '', toolCalls: [{ id: 'call_1', index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const tools = {
      execute: async (): Promise<any> => ({ id: 'call_1', toolName: 'read_file', result: 'x', success: true, duration: 1 }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
    };
    const hooks = new DefaultHookRouter();
    hooks.register('before_act', () => ({ action: 'abort' as const, reason: 'test abort' }));
    const harness = new Harness({
      sessionId: 'sess-int2',
      llm: toolLLM,
      tools,
      toolsDefs: [{ name: 'read_file', description: 'r', input_schema: {} }],
      budget: STD_BUDGET,
      stateStore: store,
      hooks,
    });

    const events = await collect(harness.run('SYS', 'read a.ts'));
    expect(events.find(e => e.type === 'Interrupted')).toBeDefined();

    const session = store.loadSession('sess-int2');
    expect(session).not.toBeNull();
    const cp = session!.checkpoints.find(c => c.label === 'interrupted');
    expect(cp).toBeDefined();
    const last = cp!.state.messages[cp!.state.messages.length - 1];
    // No trailing assistant message with dangling toolCalls survived the trim.
    expect(last.role === 'assistant' && !!last.toolCalls?.length).toBe(false);
  });

  it('trims the follow-up turn_completed checkpoint too — it shadows the interrupted one', async () => {
    // The engine emits Interrupted AND then a final Completed(interrupted=true)
    // for the same round. The Completed handler used to persist the raw
    // messages as 'turn_completed', which becomes the LATEST checkpoint —
    // resume reads the latest, so the unpaired tool_use the 'interrupted' trim
    // removed came right back on the next request (provider 400).
    const store = new MemoryStore();
    const toolLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'tool_call', index: 0, id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' };
        yield { type: 'done', content: '', toolCalls: [{ id: 'call_1', index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const tools = {
      execute: async (): Promise<any> => ({ id: 'call_1', toolName: 'read_file', result: 'x', success: true, duration: 1 }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
    };
    const hooks = new DefaultHookRouter();
    hooks.register('before_act', () => ({ action: 'abort' as const, reason: 'test abort' }));
    const harness = new Harness({
      sessionId: 'sess-int3',
      llm: toolLLM,
      tools,
      toolsDefs: [{ name: 'read_file', description: 'r', input_schema: {} }],
      budget: STD_BUDGET,
      stateStore: store,
      hooks,
    });

    await collect(harness.run('SYS', 'read a.ts'));

    const session = store.loadSession('sess-int3');
    expect(session).not.toBeNull();
    const latest = session!.checkpoints[session!.checkpoints.length - 1];
    expect(latest.label).toBe('turn_completed');
    const latestLast = latest.state.messages[latest.state.messages.length - 1];
    expect(latestLast.role === 'assistant' && !!latestLast.toolCalls?.length).toBe(false);
  });

  it('can replace a compacted engine checkpoint with the full transcript', async () => {
    const store = new MemoryStore();
    const harness = new Harness({
      sessionId: 'sess-transcript-checkpoint',
      llm: recordingLLM('answer'),
      toolsDefs: [],
      budget: STD_BUDGET,
      stateStore: store,
    });

    const compacted: Message[] = [
      { role: 'system', content: 'SYS' },
      { role: 'system', content: 'Earlier conversation summary: old' },
      { role: 'user', content: 'next' },
      { role: 'assistant', content: 'answer' },
    ];
    const fullTranscript: Message[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'old answer' },
      ...compacted.slice(2),
    ];

    await harness.saveTranscriptCheckpoint(compacted, 2);
    await harness.saveTranscriptCheckpoint(fullTranscript, 2);

    expect(store.loadSession('sess-transcript-checkpoint')?.state.messages).toEqual(fullTranscript);
  });

  it('saves a turn_completed checkpoint on completion', async () => {
    const store = new MemoryStore();
    const llm = recordingLLM('done');
    const harness = new Harness({
      sessionId: 'sess-save',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      stateStore: store,
    });

    await collect(harness.run('SYS', 'go'));

    const session = store.loadSession('sess-save');
    expect(session).not.toBeNull();
    expect(session!.checkpoints.some(cp => cp.label === 'turn_completed')).toBe(true);
    // The saved history includes the assistant reply
    const savedMsgs = session!.state.messages;
    expect(roles(savedMsgs)).toContain('assistant');
    expect(savedMsgs[savedMsgs.length - 1].content).toBe('done');
  });

  it('persists checkpoint + memory when the consumer breaks on Completed', async () => {
    const store = new MemoryStore();
    const memStore = new FakeMemoryStore();
    // Tool evidence so the turn writes a lesson (zero-evidence turns are gated
    // to silence) — the write is the proxy for "side effects land pre-yield".
    const llm = singleToolCallLLM('final answer');
    const harness = new Harness({
      sessionId: 'sess-break',
      llm,
      tools: echoTool,
      toolsDefs: [{ name: 'read_file', description: 'read', input_schema: {} }],
      budget: STD_BUDGET,
      stateStore: store,
      memory: memStore,
      projectPath: '/ws',
    });

    // Consume only until Completed, then break without resuming the generator —
    // the checkpoint + memory side effects must have run before the yield.
    let completed = false;
    for await (const event of harness.run('SYS', 'do the thing')) {
      if (event.type === 'Completed') {
        completed = true;
        break;
      }
    }
    expect(completed).toBe(true);

    const session = store.loadSession('sess-break');
    expect(session).not.toBeNull();
    expect(session!.checkpoints.some(cp => cp.label === 'turn_completed')).toBe(true);
    expect(memStore.entries.some(e => e.type === 'successful_pattern')).toBe(true);
  });
});

// ── E1.1 — lesson reflector at the Completed seam ──

describe('Harness lesson reflector (E1.1)', () => {
  /** Main-turn LLM that makes `steps` DISTINCT tool calls, then answers —
   *  enough evidence to cross the multi-step reflection threshold. */
  function multiStepLLM(steps: number, finalText: string): LLMAdapter {
    let call = 0;
    return {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        call++;
        if (call <= steps) {
          const tc = { id: `call_${call}`, index: 0, function: { name: 'read_file', arguments: `{"path":"f${call}.ts"}` } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'read_file', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: finalText };
          yield { type: 'done', content: finalText, toolCalls: [] };
        }
      },
      complete: async () => ({ content: finalText, toolCalls: [] }),
    };
  }

  function reflectLLM(reply: () => Promise<{ content: string; usage?: { promptTokens?: number; completionTokens?: number } }>): LLMAdapter & { calls: number } {
    const adapter = {
      calls: 0,
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> { yield { type: 'done', content: '', toolCalls: [] }; },
      complete: async () => { adapter.calls++; return reply(); },
    };
    return adapter;
  }

  function harnessWith(opts: {
    memStore: FakeMemoryStore;
    llm: LLMAdapter;
    reflect?: LLMAdapter;
    reflection?: { enabled?: boolean; dailyCap?: number; sessionCap?: number };
    /** P3-3 默认关闭态测试：不注入测试专用的 reflection.enabled:true。 */
    omitReflectionOptIn?: boolean;
    evolutionEnabled?: boolean;
    onAuxUsage?: (kind: 'reflect' | 'sideAnswer' | 'compaction', usage?: { promptTokens?: number; completionTokens?: number }) => void;
  }): Harness {
    // A working read_file adapter so the engine actually executes the tool
    // rounds — without one it abandons the loop after the first call and the
    // turn never accumulates multi-step evidence.
    const okTool: ToolAdapter = {
      execute: async (call): Promise<ToolResult> => ({
        id: call.id,
        toolName: call.function.name,
        result: 'file body',
        success: true,
        duration: 1,
      }),
      getMetadata: () => ({ isWrite: false }),
      getTools: () => [{ name: 'read_file', description: 'read', input_schema: {} }],
    };
    return new Harness({
      sessionId: 'sess-reflect',
      llm: opts.llm,
      tools: okTool,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: opts.memStore,
      projectPath: '/ws',
      llmFor: (phase) => (phase === 'REFLECT' ? opts.reflect : undefined),
      // P3-3：反思默认 opt-in；这些用例都在测开启后的容量/证据行为，
      // 默认关闭态由独立用例覆盖。
      reflection: opts.omitReflectionOptIn ? opts.reflection : { enabled: true, ...(opts.reflection ?? {}) },
      evolutionEnabled: opts.evolutionEnabled,
      onAuxUsage: opts.onAuxUsage,
    });
  }

  it('reflects a multi-step turn and lands the structured lesson instead of the template', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'all done');
    const reflect = reflectLLM(async () => ({
      content: JSON.stringify({
        symptom: 'multi-step inspection task',
        rootCause: 'plain reading sufficed',
        prevention: 'batch the reads',
        recovery: 'not needed',
        evidence: ['whatever-id'], // validated below against the REAL catalog
      }),
    }));
    const harness = harnessWith({ memStore, llm: main, reflect });

    await collect(harness.run('SYS', 'inspect several files'));
    // Fire-and-forget: the Completed event is already in the caller's hands.
    await harness.settleReflections();

    const reflected = memStore.entries.filter(e => e.dedupeKey?.startsWith('reflect:'));
    expect(reflected).toHaveLength(1);
    // Evidence ids are validated against the turn's real catalog — the model's
    // invented id is stripped, so nothing citable remains → confidence low.
    expect(reflected[0].confidence).toBe('low');
    expect(reflected[0].lesson?.evidence).toBeUndefined();
    expect(reflected[0].content).toContain('Reflected lesson');
    expect(reflect.calls).toBe(1);
    // The template lesson is NOT written when reflection succeeded.
    expect(memStore.entries.some(e => e.content.startsWith('Reusable lesson'))).toBe(false);
  });

  it('reports reflection usage separately through onAuxUsage even when the call fails', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'all done');
    const reported: Array<{ kind: string; usage?: { promptTokens?: number; completionTokens?: number } }> = [];
    const reflect = reflectLLM(async () => ({
      content: JSON.stringify({ symptom: 's', rootCause: 'r', prevention: 'p', recovery: 'r', evidence: [] }),
      usage: { promptTokens: 120, completionTokens: 34 },
    }));
    const harness = harnessWith({
      memStore, llm: main, reflect,
      onAuxUsage: (kind, usage) => reported.push({ kind, usage }),
    });
    await collect(harness.run('SYS', 'inspect several files'));
    await harness.settleReflections();
    expect(reported).toEqual([{ kind: 'reflect', usage: { promptTokens: 120, completionTokens: 34 } }]);

    const failingReported: Array<{ kind: string; usage?: unknown }> = [];
    const failing = harnessWith({
      memStore: new FakeMemoryStore(), llm: multiStepLLM(3, 'all done'),
      reflect: reflectLLM(async () => { throw new Error('provider down'); }),
      onAuxUsage: (kind, usage) => failingReported.push({ kind, usage }),
    });
    await collect(failing.run('SYS', 'inspect several files'));
    await failing.settleReflections();
    expect(failingReported).toEqual([{ kind: 'reflect', usage: undefined }]);
  });

  it('cites real evidence ids as high confidence when the model uses the catalog', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'done');
    // Evidence ids are content hashes of (toolName, args) — the exact ids the
    // turn will produce are computable up front, so the reflection reply can
    // cite a REAL catalog id from the moment the reflection fires (it starts
    // inside run(), before Completed reaches the caller).
    const ids = buildTurnEvidence(Array.from({ length: 3 }, (_, i) => ({
      role: 'assistant' as const,
      content: '',
      toolCalls: [{ id: `c${i}`, index: 0, function: { name: 'read_file', arguments: `{"path":"f${i + 1}.ts"}` } }],
    }))).map(e => e.id);
    const reflect = reflectLLM(async () => ({
      content: JSON.stringify({
        symptom: 's',
        rootCause: 'r',
        prevention: 'p',
        recovery: 'r',
        evidence: [ids[0]],
      }),
    }));
    const harness = harnessWith({ memStore, llm: main, reflect });

    const events = await collect(harness.run('SYS', 'inspect several files'));
    // Cross-check: the precomputed ids really are the transcript's ids.
    const completed = events.find(e => e.type === 'Completed')!;
    expect(buildTurnEvidence(completed.payload.messages ?? []).map(e => e.id)).toEqual(ids);
    await harness.settleReflections();

    const reflected = memStore.entries.find(e => e.dedupeKey?.startsWith('reflect:'));
    expect(reflected?.confidence).toBe('high');
    expect(reflected?.lesson?.evidence).toEqual([ids[0]]);
  });

  it('falls back to the template write when the reflector fails', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'done');
    const reflect = reflectLLM(async () => { throw new Error('provider down'); });
    const harness = harnessWith({ memStore, llm: main, reflect });

    await collect(harness.run('SYS', 'inspect several files'));
    await harness.settleReflections();

    expect(memStore.entries.filter(e => e.dedupeKey?.startsWith('reflect:'))).toHaveLength(0);
    expect(memStore.entries.some(e => e.content.startsWith('Reusable lesson'))).toBe(true);
  });

  it('P3-3 default opt-in: no reflection call without explicit enable or evolution switch', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'done');
    const reflect = reflectLLM(async () => ({ content: '{}' }));
    const harness = harnessWith({ memStore, llm: main, reflect, omitReflectionOptIn: true });

    await collect(harness.run('SYS', 'inspect several files'));
    await harness.settleReflections();

    expect(reflect.calls).toBe(0);
    expect(memStore.entries.filter(e => e.dedupeKey?.startsWith('reflect:'))).toHaveLength(0);
    expect(memStore.entries.some(e => e.content.startsWith('Reusable lesson'))).toBe(true);
  });

  it('P3-3 opt-in: evolutionEnabled true enables reflection without a separate reflection flag', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'done');
    const reflect = reflectLLM(async () => ({
      content: JSON.stringify({ symptom: 's', rootCause: 'r', prevention: 'p', recovery: 'r', evidence: [] }),
    }));
    const harness = harnessWith({ memStore, llm: main, reflect, omitReflectionOptIn: true, evolutionEnabled: true });

    await collect(harness.run('SYS', 'inspect several files'));
    await harness.settleReflections();

    expect(reflect.calls).toBe(1);
  });

  it('keeps the plain template path when reflection is disabled', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'done');
    const reflect = reflectLLM(async () => ({ content: '{}' }));
    const harness = harnessWith({ memStore, llm: main, reflect, reflection: { enabled: false } });

    await collect(harness.run('SYS', 'inspect several files'));
    await harness.settleReflections();

    expect(reflect.calls).toBe(0);
    expect(memStore.entries.some(e => e.content.startsWith('Reusable lesson'))).toBe(true);
  });

  // P0-1 — the evolution master switch overrides the reflection config itself:
  // a disabled evolution layer must spend ZERO reflection LLM calls at turn end
  // even when the caller never touched `reflection` (the host reality — no host
  // passes reflection today) or tuned other fields of it. The seam lives in the
  // Harness constructor so GUI / CLI / channel hosts inherit it drift-free.
  it('spends zero reflection calls when the evolution master switch is off, regardless of reflection tuning', async () => {
    const memStore = new FakeMemoryStore();
    const main = multiStepLLM(3, 'done');
    const reflect = reflectLLM(async () => ({ content: '{}' }));
    const harness = harnessWith({ memStore, llm: main, reflect, reflection: { dailyCap: 5 }, evolutionEnabled: false });

    await collect(harness.run('SYS', 'inspect several files'));
    await harness.settleReflections();

    expect(reflect.calls).toBe(0);
    expect(memStore.entries.filter(e => e.dedupeKey?.startsWith('reflect:'))).toHaveLength(0);
    // Pre-E1.1 behavior: the turn still leaves a template lesson behind.
    expect(memStore.entries.some(e => e.content.startsWith('Reusable lesson'))).toBe(true);
  });

  it('stops reflecting once the daily cap is reached', async () => {
    const memStore = new FakeMemoryStore();
    for (let i = 0; i < 20; i++) {
      await memStore.add({
        type: 'successful_pattern',
        content: `earlier reflected lesson ${i}`,
        timestamp: Date.now(),
        sessionId: `old-${i}`,
        projectPath: '/ws',
        dedupeKey: `reflect:old-${i}:task`,
      });
    }
    const main = multiStepLLM(3, 'done');
    const reflect = reflectLLM(async () => ({ content: '{}' }));
    const harness = harnessWith({ memStore, llm: main, reflect, reflection: { dailyCap: 20 } });

    await collect(harness.run('SYS', 'inspect several files'));
    await harness.settleReflections();

    expect(reflect.calls).toBe(0);
    expect(memStore.entries.some(e => e.content.startsWith('Reusable lesson'))).toBe(true);
  });

  it('caps reflections per session (sessionCap) and falls back to the template', async () => {
    const memStore = new FakeMemoryStore();
    // 每轮 3 次不同读调用后收尾，多轮可重复过触发门。
    let call = 0;
    const main: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        call++;
        if (call % 4 !== 0) {
          const tc = { id: `call_${call}`, index: 0, function: { name: 'read_file', arguments: `{"path":"f${call}.ts"}` } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'read_file', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: 'done' };
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    let n = 0;
    const reflect = reflectLLM(async () => ({
      content: JSON.stringify({
        symptom: `session cap task ${++n}`,
        rootCause: 'r', prevention: 'p', recovery: 'not needed', evidence: [],
      }),
    }));
    const harness = harnessWith({ memStore, llm: main, reflect, reflection: { sessionCap: 1 } });

    await collect(harness.run('SYS', 'first task'));
    await harness.settleReflections();
    await collect(harness.run('SYS', 'second task'));
    await harness.settleReflections();

    expect(reflect.calls).toBe(1);
    // 第二回合落到模板 lesson，不烧反思调用。
    expect(memStore.entries.some(e => e.content.startsWith('Reusable lesson'))).toBe(true);
  });

  it('keeps the session cap across Harness instances sharing one memory store (GUI rebuilds per send)', async () => {
    const memStore = new FakeMemoryStore();
    const oneTurn = (): LLMAdapter => multiStepLLM(3, 'done');
    let n = 0;
    const reflect = reflectLLM(async () => ({
      content: JSON.stringify({
        symptom: `per-send harness task ${++n}`,
        rootCause: 'r', prevention: 'p', recovery: 'not needed', evidence: [],
      }),
    }));

    const first = harnessWith({ memStore, llm: oneTurn(), reflect, reflection: { sessionCap: 1 } });
    await collect(first.run('SYS', 'first task'));
    await first.settleReflections();
    // 第二回合新建 Harness（与 GUI 每回合新建 CodingAgent 同形）：计数靠 store 共享。
    const second = harnessWith({ memStore, llm: oneTurn(), reflect, reflection: { sessionCap: 1 } });
    await collect(second.run('SYS', 'second task'));
    await second.settleReflections();

    expect(reflect.calls).toBe(1);
  });

  it('counts in-flight reflections against the daily cap (no concurrent overrun)', async () => {
    const memStore = new FakeMemoryStore();
    let call = 0;
    const main: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        call++;
        if (call % 4 !== 0) {
          const tc = { id: `call_${call}`, index: 0, function: { name: 'read_file', arguments: `{"path":"f${call}.ts"}` } };
          yield { type: 'tool_call', index: 0, id: tc.id, name: 'read_file', arguments: tc.function.arguments };
          yield { type: 'done', content: '', toolCalls: [tc] };
        } else {
          yield { type: 'content', content: 'done' };
          yield { type: 'done', content: 'done', toolCalls: [] };
        }
      },
      complete: async () => ({ content: 'done', toolCalls: [] }),
    };
    let n = 0;
    const reflect = reflectLLM(async () => ({
      content: JSON.stringify({
        symptom: `daily cap task ${++n}`,
        rootCause: 'r', prevention: 'p', recovery: 'not needed', evidence: [],
      }),
    }));
    const harness = harnessWith({ memStore, llm: main, reflect, reflection: { dailyCap: 1 } });

    // 第一回合的反思还在飞（未 settle）时开第二回合：库里还数不到条目，
    // 必须靠进程内启动计数拦住第二次调用。
    await collect(harness.run('SYS', 'first task'));
    await collect(harness.run('SYS', 'second task'));
    await harness.settleReflections();

    expect(reflect.calls).toBe(1);
  });

  it('never injects low-confidence lessons into the turn (default)', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'successful_pattern',
      content: 'grounded lesson about flaky deploy scripts',
      timestamp: Date.now(),
      sessionId: 'old-a',
      projectPath: '/ws',
      confidence: 'high',
    });
    await memStore.add({
      type: 'successful_pattern',
      content: 'speculative lesson about lunar retrograde deploys',
      timestamp: Date.now(),
      sessionId: 'old-b',
      projectPath: '/ws',
      confidence: 'low',
    });
    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-inject',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });

    await collect(harness.run('SYS', 'how do I fix the deploy scripts'));

    const sys = llm.received[0][0].content;
    expect(sys).not.toContain('grounded lesson about flaky deploy scripts');
    expect(sys).not.toContain('speculative lesson about lunar retrograde deploys');
    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('grounded lesson about flaky deploy scripts');
    expect(userTurn).not.toContain('speculative lesson about lunar retrograde deploys');
  });

  describe('correction drafts (E3.1)', () => {
    const CORRECTION_REPLY = JSON.stringify({
      symptom: 'output style corrected',
      rootCause: 'added comments against house rules',
      prevention: 'keep code comment-free',
      recovery: 'rewrote without comments',
      evidence: [],
      correction: { kind: 'project_convention', statement: 'No comments in this repo — names must speak for themselves.' },
    });

    it('writes a low-confidence draft entry with a content-hash dedupeKey', async () => {
      const memStore = new FakeMemoryStore();
      const main = multiStepLLM(3, 'done');
      const reflect = reflectLLM(async () => ({ content: CORRECTION_REPLY }));
      const harness = harnessWith({ memStore, llm: main, reflect });

      await collect(harness.run('SYS', 'inspect several files'));
      await harness.settleReflections();

      const drafts = memStore.entries.filter(e => e.type === 'project_convention');
      expect(drafts).toHaveLength(1);
      expect(drafts[0].confidence).toBe('low');
      expect(drafts[0].content).toBe('No comments in this repo — names must speak for themselves.');
      expect(drafts[0].dedupeKey).toMatch(/^correction:project_convention:[0-9a-f]{12}$/);
      expect(drafts[0].projectPath).toBe('/ws');
      // 草稿是 lesson 之外的独立条目，lesson 本体照旧写。
      expect(memStore.entries.some(e => e.dedupeKey?.startsWith('reflect:'))).toBe(true);
    });

    it('hashes the same statement to the same dedupeKey across turns', async () => {
      // Harness 的契约是"同一句纠正 → 同一 dedupeKey"；真 store（FS/
      // LocalStorage）按 dedupeKey 去重落一条，FakeMemoryStore 不去重，
      // 所以这里断言两次写入的 key 一致而不是条数。
      const memStore = new FakeMemoryStore();
      const reflect = reflectLLM(async () => ({ content: CORRECTION_REPLY }));
      const harness1 = harnessWith({ memStore, llm: multiStepLLM(3, 'done'), reflect });
      await collect(harness1.run('SYS', 'first task'));
      await harness1.settleReflections();
      const harness2 = harnessWith({ memStore, llm: multiStepLLM(3, 'done'), reflect });
      await collect(harness2.run('SYS', 'second task'));
      await harness2.settleReflections();

      const keys = memStore.entries.filter(e => e.type === 'project_convention').map(e => e.dedupeKey);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
    });

    it('writes no draft when the reflection carries no correction', async () => {
      const memStore = new FakeMemoryStore();
      const main = multiStepLLM(3, 'done');
      const reflect = reflectLLM(async () => ({
        content: JSON.stringify({ symptom: 's', rootCause: 'r', prevention: 'p', recovery: 'r', evidence: [] }),
      }));
      const harness = harnessWith({ memStore, llm: main, reflect });

      await collect(harness.run('SYS', 'inspect several files'));
      await harness.settleReflections();

      expect(memStore.entries.some(e => e.type === 'project_convention' || e.type === 'user_preference')).toBe(false);
    });

    it('keeps drafts out of the prompt until confirmed, then injects both kinds', async () => {
      const memStore = new FakeMemoryStore();
      const convention = 'No comments in this repo — names must speak for themselves.';
      const preference = 'Always answer in Chinese.';
      await memStore.add({
        type: 'project_convention',
        content: convention,
        timestamp: Date.now(),
        sessionId: 'old',
        projectPath: '/ws',
        dedupeKey: 'correction:project_convention:aaa',
        confidence: 'low',
      });
      await memStore.add({
        type: 'user_preference',
        content: preference,
        timestamp: Date.now(),
        sessionId: 'old',
        projectPath: '/ws',
        dedupeKey: 'correction:user_preference:bbb',
        confidence: 'low',
      });
      const llm = recordingLLM('answer');
      const harness = new Harness({
        sessionId: 'sess-draft-gate',
        llm,
        toolsDefs: [],
        budget: STD_BUDGET,
        memory: memStore,
        projectPath: '/ws',
      });

      await collect(harness.run('SYS', 'how should I answer — any comments in this repo?'));
      const draftSys = llm.received[0][0].content;
      expect(draftSys).not.toContain(convention);
      expect(draftSys).not.toContain(preference);
      expect(llm.received[0][1].content).not.toContain(convention);
      expect(llm.received[0][1].content).not.toContain(preference);

      // 用户在仪表盘点「确认」→ removeById + 重写（IMemoryStore 无 update）。
      for (const id of memStore.entries.map(e => e.id)) {
        const e = memStore.entries.find(x => x.id === id)!;
        if (e.confidence !== 'low') continue;
        await memStore.removeById(id);
        await memStore.add({
          type: e.type, content: e.content, timestamp: e.timestamp,
          sessionId: e.sessionId, projectPath: e.projectPath,
          dedupeKey: e.dedupeKey, confidence: 'high',
        });
      }

      const llm2 = recordingLLM('answer');
      const harness2 = new Harness({
        sessionId: 'sess-draft-confirmed',
        llm: llm2,
        toolsDefs: [],
        budget: STD_BUDGET,
        memory: memStore,
        projectPath: '/ws',
      });
      await collect(harness2.run('SYS', 'how should I answer — any comments in this repo?'));

      const userTurn = llm2.received[0][1].content;
      expect(userTurn).toContain(convention);
      expect(userTurn).toContain('Project conventions you corrected or confirmed');
      expect(userTurn).toContain(preference);
      expect(userTurn).toContain('User preferences:');
    });

    it('takes a term_alias draft through confirmation into the injected conventions', async () => {
      const memStore = new FakeMemoryStore();
      const reflect = reflectLLM(async () => ({
        content: JSON.stringify({
          symptom: 'user named a file that does not exist',
          rootCause: 'guessed the path; the real one differs',
          prevention: 'resolve the real path first',
          recovery: 'used the real path',
          evidence: [],
          correction: { kind: 'term_alias', from: 'f1.ts', to: 'f3.ts' },
        }),
      }));
      const harness = harnessWith({ memStore, llm: multiStepLLM(3, 'done'), reflect });
      await collect(harness.run('SYS', 'open the f3.ts file for me'));
      await harness.settleReflections();

      // 草稿落库：映射为 project_convention + low，content 是可读词条。
      const draft = memStore.entries.find(e => e.dedupeKey?.startsWith('correction:term_alias:'));
      expect(draft).toBeDefined();
      expect(draft!.type).toBe('project_convention');
      expect(draft!.confidence).toBe('low');
      expect(draft!.content).toContain('f3.ts');

      // 未确认（low）不进 prompt。原话本身含 f3.ts，所以改判区块标题缺席
      //（草稿若确认，session_memory 里会出现 Project conventions 区）。
      const before = recordingLLM('answer');
      await collect(new Harness({
        sessionId: 'sess-alias-before', llm: before, toolsDefs: [], budget: STD_BUDGET,
        memory: memStore, projectPath: '/ws',
      }).run('SYS', 'open the f3.ts file for me'));
      expect(before.received[0][0].content).not.toContain('f3.ts');
      expect(before.received[0][1].content).not.toContain('Project conventions');

      // 用户确认 → confidence:'high'（走既有确认机制）。
      await memStore.removeById(draft!.id);
      await memStore.add(confirmedDraftEntry(draft!));

      const after = recordingLLM('answer');
      await collect(new Harness({
        sessionId: 'sess-alias-after', llm: after, toolsDefs: [], budget: STD_BUDGET,
        memory: memStore, projectPath: '/ws',
      }).run('SYS', 'open the f3.ts file for me'));
      const userTurn = after.received[0][1].content;
      expect(userTurn).toContain('f3.ts');
      expect(userTurn).toContain('Project conventions you corrected or confirmed');
    });
  });
});

// ── E4.1 — strategy effect recording ──

describe('Harness strategy effect records (E4.1)', () => {
  it('records the selected strategy on the finished run observation', async () => {
    const memStore = new FakeMemoryStore();
    const observability = new PromptObservability();
    const harness = new Harness({
      sessionId: 'sess-strategy',
      llm: recordingLLM('all done'),
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      observability,
    });

    await collect(harness.run('SYS', 'fix the flaky deploy scripts'));

    const runs = observability.records().filter(r => r.type === 'agent_run') as AgentRunObservation[];
    expect(runs).toHaveLength(1);
    const run = runs[0];
    // composeMemoryPrompt selects the strategy BEFORE startRun, so the record
    // carries THIS turn's strategy — not a stale one and not undefined.
    expect(run.strategy).toBeDefined();
    expect(['focused', 'standard', 'thorough']).toContain(run.strategy!.verification);
    expect(['targeted', 'broad']).toContain(run.strategy!.exploration);
    expect(['none', 'targeted', 'parallel']).toContain(run.strategy!.delegation);
    expect(Array.isArray(run.strategy!.intentTags)).toBe(true);
    expect(typeof run.strategy!.confidence).toBe('number');
    // The whole point of E4.1: strategy and outcome on the SAME record.
    expect(run.outcome?.isComplete).toBe(true);
    expect(run.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('keeps attributing the session-frozen strategy to continueTurn records', async () => {
    const memStore = new FakeMemoryStore();
    const observability = new PromptObservability();
    const harness = new Harness({
      sessionId: 'sess-strategy-continue',
      llm: recordingLLM('same answer'),
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      observability,
    });

    const first = await collect(harness.run('SYS', 'first task'));
    const completed = first.find(e => e.type === 'Completed');
    expect(completed?.payload.messages).toBeDefined();
    await collect(harness.continueTurn('SYS', completed!.payload.messages!, 'second task'));

    const runs = observability.records().filter(r => r.type === 'agent_run') as AgentRunObservation[];
    expect(runs).toHaveLength(2);
    // §2.1 cache freeze: continueTurn reuses the session prompt, so the frozen
    // strategy it embeds IS what the model saw — attribution is faithful.
    expect(runs[1].strategy).toBeDefined();
    expect(runs[1].outcome?.isComplete).toBe(true);
  });
});

// ── P0 棘轮 — memory injection attribution ──

describe('Harness memory injection attribution (P0 ratchet)', () => {
  it('records the frozen injection (entry ids + skills) on run records when the switch is on', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'User prefers bun over npm',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    const observability = new PromptObservability();
    const harness = new Harness({
      sessionId: 'sess-attrib',
      llm: recordingLLM('done'),
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      observability,
      evolutionEnabled: true,
      injectedSkills: ['auto-deploy'],
    });

    const first = await collect(harness.run('SYS', 'switch my scripts to bun'));
    const completed = first.find(e => e.type === 'Completed');
    await collect(harness.continueTurn('SYS', completed!.payload.messages!, 'now the deploy step'));

    const runs = observability.records().filter(r => r.type === 'agent_run') as AgentRunObservation[];
    expect(runs).toHaveLength(2);
    const injection = runs[0].memoryInjection;
    expect(injection).toBeDefined();
    expect(injection!.entryIds).toContain('mem_0');
    expect(injection!.entryTypes?.user_preference).toBe(1);
    expect(injection!.skills).toEqual(['auto-deploy']);
    expect(injection!.injected).toBe(true);
    // §2.1 cache freeze semantics: the later turn attributes to the SAME
    // frozen injection — it is literally what the model saw.
    expect(runs[1].memoryInjection).toEqual(injection);
  });

  it('keeps run records byte-identical to the old format when the switch is off', async () => {
    const memStore = new FakeMemoryStore();
    await memStore.add({
      type: 'user_preference',
      content: 'User prefers bun over npm',
      timestamp: Date.now(),
      sessionId: 'old-session',
      projectPath: '/ws',
    });
    const observability = new PromptObservability();
    const llm = recordingLLM('done');
    const harness = new Harness({
      sessionId: 'sess-attrib-off',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
      observability,
      // evolutionEnabled omitted — the off state.
    });

    await collect(harness.run('SYS', 'switch my scripts to bun'));

    const runs = observability.records().filter(r => r.type === 'agent_run') as AgentRunObservation[];
    expect(runs).toHaveLength(1);
    expect(runs[0].memoryInjection).toBeUndefined();
    expect('memoryInjection' in runs[0]).toBe(false);
    // Injection behavior itself is NOT governed by the switch: memory still
    // composes into the turn exactly as before (user-turn injection block).
    expect(llm.received[0][1].content).toContain('<session_memory>');
    expect(llm.received[0][1].content).toContain('User prefers bun over npm');
  });

  it('produces a byte-identical system prompt with the switch on vs off', async () => {
    const seed = async (store: FakeMemoryStore): Promise<void> => {
      await store.add({
        type: 'user_preference',
        content: 'User prefers bun over npm',
        timestamp: Date.now(),
        sessionId: 'old-session',
        projectPath: '/ws',
      });
    };
    const onStore = new FakeMemoryStore();
    await seed(onStore);
    const offStore = new FakeMemoryStore();
    await seed(offStore);
    const onLlm = recordingLLM('done');
    const offLlm = recordingLLM('done');

    const onHarness = new Harness({
      sessionId: 'sess-snap-on', llm: onLlm, toolsDefs: [], budget: STD_BUDGET,
      memory: onStore, projectPath: '/ws', evolutionEnabled: true, injectedSkills: ['auto-deploy'],
    });
    const offHarness = new Harness({
      sessionId: 'sess-snap-off', llm: offLlm, toolsDefs: [], budget: STD_BUDGET,
      memory: offStore, projectPath: '/ws',
    });

    await collect(onHarness.run('BASE SYSTEM', 'switch my scripts to bun'));
    await collect(offHarness.run('BASE SYSTEM', 'switch my scripts to bun'));

    // 红线断言：归因记账绝不改写运行时提示 —— 开关两态下模型看到的系统提示
    // 逐字节一致（记的那笔只落在观测记录里）。
    expect(onLlm.received[0][0].content).toBe(offLlm.received[0][0].content);
    expect(onLlm.received[0][1].content).toContain('<session_memory>');
  });
});

describe('Harness tool-correction notes (E1.3)', () => {
  it('injects an approved correction note into every later session prompt', async () => {
    const memStore = new FakeMemoryStore();
    const now = Date.now();
    const fail = 'Stopped by failure policy: error sending request to https://api.example.com: connection refused (tool: web_fetch). giving up';
    for (let i = 0; i < 3; i++) {
      await memStore.add({
        type: 'error_pattern',
        content: fail,
        timestamp: now - i * 60_000,
        sessionId: `s-${i}`,
        projectPath: i === 2 ? '/other-project' : '/ws',
      });
    }
    const [suggestion] = scanToolCorrections(memStore.list());
    expect(suggestion.toolName).toBe('web_fetch');

    // 用户点「采纳」→ 写入机器级 tool_preference；之后每个会话都该看到。
    await approveToolCorrection(memStore, suggestion, process.platform);

    const llm = recordingLLM('answer');
    const harness = new Harness({
      sessionId: 'sess-tool-note',
      llm,
      toolsDefs: [],
      budget: STD_BUDGET,
      memory: memStore,
      projectPath: '/ws',
    });
    // 与工具名零 token 重叠的提示词 —— 常驻注入必须仍然带上这张卡。
    await collect(harness.run('SYS', 'unrelated question about mathematics'));

    const userTurn = llm.received[0][1].content;
    expect(userTurn).toContain('Platform-verified tools');
    expect(userTurn).toContain(suggestion.note);
  });
});

// ── 注入侧漏斗（刀 3）──

describe('memory injection funnel', () => {
  const entry = (content: string, timestamp: number): MemoryEntry =>
    ({ id: `m${timestamp}`, type: 'successful_pattern', content, timestamp, sessionId: 's', projectPath: '/ws', decayScore: 1 });

  it('collapses same-symptom entries to the newest, preserving relevance order', () => {
    const out = dedupeBySymptom([
      entry('Symptom: fix the build. Root cause: stale lock', 100),
      entry('unrelated note without the template prefix', 50),
      entry('Symptom: fix the build. Root cause: stale lock', 300),
      entry('Symptom: other task. Recovery path: rerun', 200),
    ]);
    expect(out.map(e => e.timestamp)).toEqual([50, 300, 200]);
  });

  it('passes through entries without the Symptom prefix untouched', () => {
    const input = [entry('Failed during execution: web_fetch', 1), entry('Effective approach: cache it', 2)];
    expect(dedupeBySymptom(input)).toEqual(input);
  });

  it('caps long lists at the char budget keeping the head', () => {
    const line = 'x'.repeat(900);
    const out = capMemoryChars(Array.from({ length: 20 }, () => line));
    expect(out).toHaveLength(8); // 8×900 = 7200 fits; 9th would reach 8100 > 8000
  });

  it('keeps the first line even past budget and passes small lists through', () => {
    expect(capMemoryChars(['x'.repeat(9000)])).toHaveLength(1);
    expect(capMemoryChars(['a', 'bb', 'ccc'])).toEqual(['a', 'bb', 'ccc']);
  });

  it('caps the combined lists at a shared pool in injection order', () => {
    // 总帽（2026-10-20 晚）：三类各自 8k 相加最坏 24k 且合计无帽——共享
    // 池按注入序花费，前面的清单吃满预算，后面的只分到残余。
    const line = 'x'.repeat(900);
    const [successes, errorPatterns, procedures] = capMemoryTotal(
      [Array.from({ length: 20 }, () => line), Array.from({ length: 20 }, () => line), Array.from({ length: 20 }, () => line)],
      12000,
    );
    expect(successes).toHaveLength(13); // 11700 fits the pool
    expect(errorPatterns).toHaveLength(1); // 残余 300 < 一行:防御性下限兜底
    expect(procedures).toHaveLength(1); // 同上,池空也保第一行
    const total = [...successes, ...errorPatterns, ...procedures].reduce((sum, l) => sum + l.length, 0);
    expect(total).toBeLessThanOrEqual(12000 + 2 * 900); // 池空后每张清单仍保首行
  });

  it('passes small combined lists through the shared pool untouched', () => {
    const [successes, errorPatterns, procedures] = capMemoryTotal([['s1'], ['e1', 'e2'], ['p1']], 12000);
    expect(successes).toEqual(['s1']);
    expect(errorPatterns).toEqual(['e1', 'e2']);
    expect(procedures).toEqual(['p1']);
  });
});

// 修复轮升档（2026-11-20）：失败修复只在这一次 continueTurn 里换成 high
// 适配器，正常回合仍用会话主适配器。
describe('continueTurn 单轮适配器覆盖', () => {
  it('llmOverride 接管 THINK，主适配器不被调用', async () => {
    const main = recordingLLM('main answer');
    const repair = recordingLLM('repair answer');
    const harness = new Harness({
      sessionId: 'sess-repair-escalation',
      llm: main,
      toolsDefs: [],
      budget: STD_BUDGET,
    });
    const history: Message[] = [
      { role: 'system', content: 'BASE SYSTEM' },
      { role: 'user', content: 'build it' },
      { role: 'assistant', content: 'partial' },
    ];
    await collect(harness.continueTurn('BASE SYSTEM', history, 'fix the failing check', undefined, undefined, undefined, false, repair));

    expect(repair.received.length).toBe(1);
    expect(repair.received[0].some(m => m.role === 'user')).toBe(true);
    expect(main.received.length).toBe(0);
  });
});
