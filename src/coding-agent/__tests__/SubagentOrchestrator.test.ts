// src/coding-agent/__tests__/SubagentOrchestrator.test.ts
// Coverage for the multi-agent delegation path:
//  1. SubagentOrchestrator spawns a real AgentLoopEngine per subagent call,
//     streams progress, and returns a structured result to the parent.
//  2. ToolRegistry exposes subagent tools to the model (getSubagentTools) and
//     routes AGENT-tagged calls to the orchestrator.
// The LLM is mocked (no tool calls) so the subagent engine runs its loop to a
// clean Completed event — no network, no real provider.

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { SubagentOrchestrator, deriveSubagentBudget, makeAgentId, BUILT_IN_SUBAGENTS, CODING_AGENT_ROLES, type SubagentActivity, type SubagentProgress } from '../SubagentOrchestrator';
import { Verifier } from '../Verifier';
import { Tags, ToolRegistry } from '../ToolRegistry';
import { MULTI_AGENT_MECHANICS_PROMPT } from '../../shared/promptLayers';
import { DEFAULT_CHARACTER_PROFILE, VETERAN_FAST_LINES } from '../../character';
import { MockLLMAdapter } from '../../adapter/mock/MockLLMAdapter';
import { MemoryStateStore } from '../../adapter/storage/MemoryStateStore';
import { FSStore } from '../../adapter/storage/FSStore';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortPaused } from '../../shared/pauseSignal';
import type { BudgetConfig, Checkpoint, IStateStore, LLMAdapter, LLMChunk, Message, ToolAdapter, ToolCall, ToolDefinition, ToolResult } from '../../shared/types';
import type { SubagentDefinition, SubagentResult } from '../types';

const BUDGET: BudgetConfig = {
  maxTurns: 5,
  maxTotalTokens: 10000,
  maxExecutionTime: 60000,
  warningThreshold: 0.8,
  graceTurns: 1,
};

/** A ToolAdapter stub — the subagent uses the MockLLM (no tool calls), so this
 * never executes anything. */
const stubAdapter: ToolAdapter = {
  getTools: () => [],
  getMetadata: () => undefined,
  execute: async (tc: ToolCall): Promise<ToolResult> => ({
    id: tc.id,
    toolName: tc.function.name,
    success: false,
    error: 'stub should not be reached',
    duration: 0,
  }),
};

function subagentDef(name: string): SubagentDefinition {
  return {
    name,
    description: `Test subagent ${name}`,
    input_schema: {
      type: 'object',
      properties: { prompt: { type: 'string' } },
      required: ['prompt'],
    },
    tags: [Tags.AGENT, Tags.READ],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) =>
      `You are ${name}. Task: ${String(input.prompt ?? '')}`,
    defaultTimeoutMs: 5000,
  };
}

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  return {
    id: `call_${name}`,
    index: 0,
    function: { name, arguments: JSON.stringify(args) },
  };
}

function makeOrchestrator(progress?: SubagentProgress): SubagentOrchestrator {
  const orch = new SubagentOrchestrator({
    llm: new MockLLMAdapter('research findings'),
    parentTools: stubAdapter,
    parentToolsDefs: [],
    defaultBudget: BUDGET,
    progress,
  });
  orch.register(subagentDef('test_researcher'));
  return orch;
}

describe('SubagentOrchestrator', () => {
  it('runs a subagent engine loop and returns its output as a structured result', async () => {
    const orch = makeOrchestrator();
    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    expect(result.success).toBe(true);
    expect(result.toolName).toBe('test_researcher');
    const sub = result.result as SubagentResult;
    expect(sub.agentName).toBe('test_researcher');
    expect(sub.success).toBe(true);
    expect(sub.output).toContain('research findings');
    expect(typeof sub.duration).toBe('number');
  });

  it('子 agent 的 user prompt 带语言指令：按委派任务原文判定（子 agent 不走 turnRoute）', async () => {
    const seen: Message[][] = [];
    const llm: LLMAdapter = {
      async *stream(messages: Message[]) {
        seen.push([...messages]);
        yield { type: 'done' as const, content: 'ok', toolCalls: [] };
      },
      async complete() {
        return { content: 'ok', toolCalls: [] };
      },
    };
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
    });
    orch.register(subagentDef('test_researcher'));
    const result = await orch.execute(toolCall('test_researcher', { prompt: '帮我调研一下这个方案的两处取舍' }));
    expect(result.success).toBe(true);
    const userTexts = seen.flat().filter((m) => m.role === 'user').map((m) => String(m.content));
    // 中文任务 → 中文思考指令；英文任务不该被塞中文尾巴。
    expect(userTexts.some((t) => t.includes('用中文思考与输出'))).toBe(true);
    expect(userTexts.every((t) => !t.includes('Think and answer in English'))).toBe(true);
    // 指令在主回合同一个 <task_context> 壳里、排在委派正文之前（真机对拍：
    // 裸拼在正文后面的服从率更低）。
    const first = userTexts[0];
    expect(first.startsWith('<task_context>')).toBe(true);
    expect(first).toContain('帮我调研一下这个方案的两处取舍');
    expect(first.indexOf('用中文思考与输出')).toBeLessThan(first.indexOf('帮我调研'));
  });

  it('英文委派任务给英文思考指令（跟随输入语言，不是恒中文）', async () => {
    const seen: Message[][] = [];
    const llm: LLMAdapter = {
      async *stream(messages: Message[]) {
        seen.push([...messages]);
        yield { type: 'done' as const, content: 'ok', toolCalls: [] };
      },
      async complete() {
        return { content: 'ok', toolCalls: [] };
      },
    };
    const orch = new SubagentOrchestrator({ llm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET });
    orch.register(subagentDef('test_researcher'));
    const result = await orch.execute(toolCall('test_researcher', { prompt: 'Review the retry budget in the engine loop' }));
    expect(result.success).toBe(true);
    const userTexts = seen.flat().filter((m) => m.role === 'user').map((m) => String(m.content));
    expect(userTexts.some((t) => t.includes('Think and answer in English'))).toBe(true);
    expect(userTexts.every((t) => !t.includes('用中文思考与输出'))).toBe(true);
  });

  it('emits live progress events (start / state / done) keyed by the parent call id', async () => {
    const seen: SubagentActivity[] = [];
    const progress: SubagentProgress = {
      onStart: (a) => seen.push(a),
      onState: (a) => seen.push(a),
      onDone: (a) => seen.push(a),
    };
    const orch = makeOrchestrator(progress);
    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    expect(result.success).toBe(true);
    // All events carry the stable parent call-id so the UI can key cards.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((a) => a.callId === 'call_test_researcher')).toBe(true);
    expect(seen.every((a) => a.agentName === 'test_researcher')).toBe(true);
    // At least one start and one successful done.
    expect(seen.some((a) => a.success === true)).toBe(true);
    expect(seen.every((a, index) => index === 0 || (a.sequence ?? 0) > (seen[index - 1]?.sequence ?? 0))).toBe(true);
    expect(seen.some((a) => a.lifecycle === 'started')).toBe(true);
    expect(seen.some((a) => a.lifecycle === 'done')).toBe(true);
  });

  // 闸前预出卡（2026-11-16 bug1）：委派卡此前要等权限批准后才亮，同批多支
  // 委派的第二张卡被用户决策时间绑架——真机看起来「说好并行却一张一张冒」。
  describe('权限闸前预出卡', () => {
    it('emitQueued 先亮 queued 卡，agentId 由随后的 execute() 复用', async () => {
      const starts: SubagentActivity[] = [];
      const orch = makeOrchestrator({ onStart: (a) => starts.push(a) });
      const call = toolCall('test_researcher', { prompt: 'research X' });
      orch.emitQueued(call);
      expect(starts).toHaveLength(1);
      expect(starts[0].lifecycle).toBe('queued');
      // sequence 0：execute() 的首发 onStart（1）必须能盖过它。
      expect(starts[0].sequence).toBe(0);
      const queuedAgentId = starts[0].agentId;
      expect(queuedAgentId).toBeTruthy();
      await orch.execute(call);
      const live = starts.find((a) => a.lifecycle === 'started');
      expect(live?.agentId).toBe(queuedAgentId);
      expect(live?.sequence ?? 0).toBeGreaterThan(0);
      // 预分配条目在首发 onStart 之后收口，不随委派生命周期泄漏。
      expect((orch as unknown as { queuedAgentIds: Map<string, string> }).queuedAgentIds.size).toBe(0);
    });

    it('emitDenied 把闸前卡结算为 cancelled，且 sequence 能盖过 queued', () => {
      const done: SubagentActivity[] = [];
      const orch = makeOrchestrator({ onStart: () => {}, onDone: (a) => done.push(a) });
      const call = toolCall('test_researcher', { prompt: 'x' });
      orch.emitQueued(call);
      orch.emitDenied(call, 'Permission denied: user declined');
      expect(done).toHaveLength(1);
      expect(done[0].lifecycle).toBe('cancelled');
      expect(done[0].success).toBe(false);
      expect(done[0].error).toContain('Permission denied');
      // mergeAgentActivity 拒收 <= 前值：0（queued）之后的收口必须是 1。
      expect(done[0].sequence).toBe(1);
      expect(done[0].agentId).toBeTruthy();
    });

    it('未注册的委派名不预出卡（注册表与编排器名单不许分叉时静默）', () => {
      const starts: SubagentActivity[] = [];
      const orch = makeOrchestrator({ onStart: (a) => starts.push(a) });
      orch.emitQueued(toolCall('not_registered', {}));
      expect(starts).toHaveLength(0);
    });

    it('没有预出过的卡不存在可收的卡：emitDenied 不凭空造取消行', () => {
      const done: SubagentActivity[] = [];
      const orch = makeOrchestrator({ onStart: () => {}, onDone: (a) => done.push(a) });
      orch.emitDenied(toolCall('test_researcher', { prompt: 'x' }), 'Permission denied');
      expect(done).toHaveLength(0);
    });
  });

  it('returns a failure when the subagent engine errors', async () => {
    const failingLLM: LLMAdapter = {
      async *stream(): AsyncGenerator<never> {
        throw new Error('provider boom');
      },
      async complete(): Promise<never> {
        throw new Error('provider boom');
      },
    };
    const orch = new SubagentOrchestrator({
      llm: failingLLM,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
    });
    orch.register(subagentDef('test_researcher'));
    const result = await orch.execute(toolCall('test_researcher', { prompt: 'x' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('provider boom');
  });

  it('lets the engine recover from a RECOVERABLE error instead of killing the subagent mid-recovery', async () => {
    // The engine emits Error(VERIFY_FAILED, recoverable=true) when its verifier
    // rejects the first answer, folds a recovery hint into the messages, and
    // loops. The orchestrator used to treat ANY Error event as terminal —
    // abandoning a healthy self-correction and reporting the delegation
    // failed. The delegation must complete once the second answer verifies.
    let verifyCalls = 0;
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('research findings'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      // First evaluate fails (→ VERIFY_FAILED, recoverable) with the engine
      // retrying; the retry passes and the run completes normally.
      verifier: new Verifier([{
        name: 'flip-flop',
        run: async () => {
          verifyCalls++;
          return verifyCalls === 1
            ? { passed: false, feedback: 'answer too shallow' }
            : { passed: true };
        },
      }]),
    });
    orch.register(subagentDef('test_researcher'));

    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));

    expect(verifyCalls).toBe(2);
    expect(result.success).toBe(true);
    const sub = result.result as SubagentResult;
    expect(sub.success).toBe(true);
    expect(sub.output).toContain('research findings');
  });

  it('rejects an unknown subagent name', async () => {
    const orch = makeOrchestrator();
    const result = await orch.execute(toolCall('does_not_exist', { prompt: 'x' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('Unknown subagent');
  });
});

describe('ToolRegistry subagent exposure and routing', () => {
  it('exposes subagent tools to the model but keeps them out of the public list', () => {
    const registry = new ToolRegistry(stubAdapter);
    registry.register(subagentDef('test_researcher'));
    expect(registry.getSubagentTools().some((t) => t.name === 'test_researcher')).toBe(true);
    expect(registry.getTools().some((t) => t.name === 'test_researcher')).toBe(false);
  });

  it('getSubagentTools returns only AGENT-tagged tools', () => {
    const registry = new ToolRegistry(stubAdapter);
    registry.register(subagentDef('agent_one'));
    registry.register({ ...subagentDef('plain_tool'), tags: [Tags.READ] });
    const names = registry.getSubagentTools().map((t) => t.name);
    expect(names).toEqual(['agent_one']);
  });

  it('routes an AGENT-tagged call to the orchestrator executor', async () => {
    const registry = new ToolRegistry(stubAdapter);
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('findings'),
      parentTools: registry,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
    });
    orch.register(subagentDef('test_researcher'));
    registry.register(subagentDef('test_researcher'));
    registry.setSubagentExecutor(orch);

    const result = await registry.execute(toolCall('test_researcher', { prompt: 'x' }));
    expect(result.success).toBe(true);
    // It went through the orchestrator, not the stub delegate.
    expect((result.result as SubagentResult).agentName).toBe('test_researcher');
  });

  it('routes stop_branch to the orchestrator too (name-based passthrough, not AGENT tags)', async () => {
    const registry = new ToolRegistry(stubAdapter);
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('findings'),
      parentTools: registry,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
    });
    orch.register(subagentDef('test_researcher'));
    registry.setSubagentExecutor(orch);
    // stop_branch 不在 defs 里（无 AGENT tags 可路由）——转发成功的证据 =
    // 错误文案来自编排器执行器（call_id required），不是注册表的 unknown。
    const result = await registry.execute({
      id: 'call_sb', index: 0,
      function: { name: 'stop_branch', arguments: '{}' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('call_id is required');
  });
});

// ── P1: parallel/serial classification, depth, budget, status, checkpoint ──

function subagentDefWith(name: string, tags: string[], timeoutMs = 5000): SubagentDefinition {
  return {
    ...subagentDef(name),
    tags: [Tags.AGENT, ...tags],
    defaultTimeoutMs: timeoutMs,
  };
}

describe('SubagentOrchestrator P1', () => {
  it('classifies read-only subagents as parallel (sideEffects:false), mutators as serial', () => {
    const orch = makeOrchestrator();
    orch.register(subagentDefWith('reader', [Tags.READ]));
    orch.register(subagentDefWith('writer', [Tags.WRITE]));
    orch.register(subagentDefWith('basher', [Tags.SHELL]));
    orch.register(subagentDefWith('destructive', [Tags.DESTRUCTIVE]));

    expect(orch.getMetadata('reader')).toEqual({ sideEffects: false, isWrite: false, timeoutMs: 5000 });
    expect(orch.getMetadata('writer')).toEqual({ sideEffects: true, isWrite: false, timeoutMs: 5000 });
    expect(orch.getMetadata('basher')).toEqual({ sideEffects: true, isWrite: false, timeoutMs: 5000 });
    expect(orch.getMetadata('destructive')).toEqual({ sideEffects: true, isWrite: false, timeoutMs: 5000 });
  });

  it('publishes the definition budget and parallel/serial class through getMetadata', () => {
    const registry = new ToolRegistry(stubAdapter);
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('findings'),
      parentTools: registry,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
    });
    // Regression: a delegation used to be boxed by the engine's generic
    // 3-minute tool cap even though the definition budgeted far more —
    // code_reviewer "timed out after 3m" then failed retries identically.
    const reviewer = subagentDefWith('test_reviewer', [Tags.READ], 600_000);
    const editor = subagentDefWith('test_editor', [Tags.WRITE], 600_000);
    orch.register(reviewer);
    orch.register(editor);
    registry.register(reviewer);
    registry.register(editor);
    registry.setSubagentExecutor(orch);

    // Read-only delegations run in the parent's PARALLEL reads pool…
    expect(registry.getMetadata('test_reviewer')).toEqual({
      sideEffects: false,
      isWrite: false,
      timeoutMs: 600_000,
    });
    // …and file-mutating ones too (2026-09-20): no delegation is isWrite —
    // they overlap in the reads pool; same-file safety is the inner
    // FileLockManager's job, not whole-agent serialization.
    expect(registry.getMetadata('test_editor')).toEqual({
      sideEffects: true,
      isWrite: false,
      timeoutMs: 600_000,
    });
    // Plain tools carry no budget declaration — the generic cap applies.
    registry.register({ ...subagentDef('plain_tool'), tags: [Tags.READ] });
    expect(registry.getMetadata('plain_tool')?.timeoutMs).toBeUndefined();
  });

  it('refuses to nest a subagent beyond maxDepth', async () => {
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('x'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      depth: 1,      // already 1 level deep
      maxDepth: 1,   // single-level delegation only
    });
    orch.register(subagentDef('test_researcher'));
    const result = await orch.execute(toolCall('test_researcher', { prompt: 'x' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('嵌套超过层级限制');
  });

  it('emits status + duration + tokensUsed on done', async () => {
    const starts: SubagentActivity[] = [];
    const dones: SubagentActivity[] = [];
    const progress: SubagentProgress = { onStart: (a) => starts.push(a), onDone: (a) => dones.push(a) };
    const orch = makeOrchestrator(progress);
    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    expect(result.success).toBe(true);
    const done = dones[0];
    expect(done.status).toBe('done');
    expect(typeof done.durationMs).toBe('number');
    expect(done.tokensUsed).toBeGreaterThan(0);
    // The delegated-task summary rides on onStart (card header), status/meta on done.
    expect(starts[0].inputSnippet).toContain('research X');
    expect(starts[0].status).toBe('running');
  });

  it('persists a checkpoint and resumes a re-delegated identical sub-task', async () => {
    // In-memory IStateStore.
    const sessions = new Map<string, { state: { messages: Message[]; turnCount: number }; checkpoints: Checkpoint[] }>();
    const store: IStateStore = {
      loadSession: (id) => sessions.get(id) ?? null,
      saveCheckpoint: async (id, cp) => {
        const cur = sessions.get(id) ?? { state: { messages: [{ role: 'user', content: '' }], turnCount: 0 }, checkpoints: [] };
        cur.checkpoints.push(cp);
        cur.state = { messages: cp.state.messages, turnCount: cp.state.turnCount };
        sessions.set(id, cur);
      },
      deleteSession: async (id) => { sessions.delete(id); },
    };
    const parentSession = 'parent-123';
    const args = { prompt: 'research X' };
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('findings'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      stateStore: store,
      parentSessionId: parentSession,
    });
    orch.register(subagentDef('test_researcher'));
    const r1 = await orch.execute(toolCall('test_researcher', args));
    expect(r1.success).toBe(true);
    // A checkpoint was saved under a stable sessionId (underscore-separated so
    // FSStore's path-traversal guard accepts it).
    const subSessionId = Array.from(sessions.keys()).find((id) => id.startsWith(`sub_${parentSession}_test_researcher_`));
    expect(subSessionId).toBeDefined();
    expect(sessions.get(subSessionId!)!.checkpoints.length).toBeGreaterThan(0);
  });

  it('carries the checkpoint turn count on onStart so the resume receipt can say which round it continues from (第 3 期刀 3)', async () => {
    // 回执「从第 N 轮接上」的轮数来自 onStart payload（resumedTurns），不是
    // 宿主再 probe 一次——预检/实际/回执三方共用 execute 这一份事实。
    const sessions = new Map<string, { state: { messages: Message[]; turnCount: number }; checkpoints: Checkpoint[] }>();
    const store: IStateStore = {
      loadSession: (id) => sessions.get(id) ?? null,
      saveCheckpoint: async (id, cp) => {
        const cur = sessions.get(id) ?? { state: { messages: [{ role: 'user', content: '' }], turnCount: 0 }, checkpoints: [] };
        cur.checkpoints.push(cp);
        cur.state = { messages: cp.state.messages, turnCount: cp.state.turnCount };
        sessions.set(id, cur);
      },
      deleteSession: async (id) => { sessions.delete(id); },
    };
    const parentSession = 'parent-turns';
    const args = { prompt: 'research X' };
    const starts: SubagentActivity[] = [];
    const make = () => {
      const orch = new SubagentOrchestrator({
        llm: new MockLLMAdapter('findings'),
        parentTools: stubAdapter,
        parentToolsDefs: [],
        defaultBudget: BUDGET,
        stateStore: store,
        parentSessionId: parentSession,
        progress: { onStart: (a) => starts.push(a) },
      });
      orch.register(subagentDef('test_researcher'));
      return orch;
    };

    // 第一轮：无存档 → resumed=false，轮数不上报。
    await make().execute(toolCall('test_researcher', args));
    expect(starts[0].resumed).toBe(false);
    expect(starts[0].resumedTurns).toBeUndefined();

    // 预置 7 轮存档（同 parent + 同名 + 同参 → 同 sessionId），重派即命中。
    const subSessionId = SubagentOrchestrator.stableSessionId(parentSession, 'test_researcher', args);
    await store.saveCheckpoint(subSessionId, {
      version: 1,
      label: 'test_researcher',
      state: { messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }], turnCount: 7 },
      createdAt: Date.now(),
    });
    await make().execute(toolCall('test_researcher', args));
    expect(starts.at(-1)?.resumed).toBe(true);
    expect(starts.at(-1)?.resumedTurns).toBe(7);
  });

  it('survives a restart: a fresh orchestrator over FSStore resumes with an incremented lineage runCount (第 3 期刀 4)', async () => {
    // 血缘号必须住盘上，不住编排器内存：跨重启（全新实例、同一 FSStore）
    // 同参重派，runCount 从存档读回 +1——「第 N 次续跑」在重启后仍然数得清。
    const base = await mkdtemp(join(tmpdir(), 'pure-lineage-'));
    try {
      const store = new FSStore(base);
      const parentSession = 'parent-restart';
      const args = { prompt: 'research X' };
      const starts: SubagentActivity[] = [];
      const make = () => {
        const orch = new SubagentOrchestrator({
          llm: new MockLLMAdapter('findings'),
          parentTools: stubAdapter,
          parentToolsDefs: [],
          defaultBudget: BUDGET,
          stateStore: store,
          parentSessionId: parentSession,
          progress: { onStart: (a) => starts.push(a) },
        });
        orch.register(subagentDef('test_researcher'));
        return orch;
      };

      // 「重启前」：首派 runCount=1，存档落盘（含血缘号）。
      await make().execute(toolCall('test_researcher', args));
      expect(starts[0].resumed).toBe(false);
      expect(starts[0].runCount).toBe(1);

      // 「重启后」：全新 orchestrator 实例同参重派——续跑 + 血缘 2 + 断点
      // 轮数全从盘上回来。
      await make().execute(toolCall('test_researcher', args));
      expect(starts.at(-1)?.resumed).toBe(true);
      expect(starts.at(-1)?.runCount).toBe(2);
      expect(starts.at(-1)?.resumedTurns).toBeGreaterThan(0);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe('deriveSubagentBudget (code_reviewer timeout regression)', () => {
  const PARENT: BudgetConfig = {
    maxTurns: 1000,
    maxTotalTokens: 4_000_000,
    maxExecutionTime: 7_200_000,
    warningThreshold: 0.9,
    graceTurns: 3,
  };

  it('caps a subagent below the elastic parent budget but with review headroom', () => {
    const sub = deriveSubagentBudget(PARENT);
    // A real review reads several files then writes a structured verdict; the
    // old 6 turns / 20k tokens / 90s always aborted it mid-review.
    expect(sub.maxTurns).toBeGreaterThanOrEqual(20);
    expect(sub.maxTotalTokens).toBeGreaterThanOrEqual(100_000);
    // 30 minutes: at the old 10-minute ceiling every generative role died
    // mid-work — four delegated agents produced four timeouts.
    expect(sub.maxExecutionTime).toBeGreaterThanOrEqual(1_800_000);
    // The hard slice is what ends ONE engine segment; the orchestrator then
    // continues from the transcript in a fresh slice instead of failing.
    expect(sub.hardMaxTime).toBe(600_000);
    expect(sub.hardMaxTime).toBeLessThanOrEqual(sub.maxExecutionTime);
    // Still bounded — a subagent can't burn the parent's whole allocation.
    expect(sub.maxTotalTokens).toBeLessThanOrEqual(200_000);
  });

  it('gives subagents a 90s first-token ceiling (stalled fan-out siblings fail fast)', () => {
    // 2026-09-20: two of a fan-out batch never produced a token; the shared
    // 5-minute first-token deadline held the whole tool batch as silent gray
    // cards until the user gave up. Subagents must hit the retry policy in
    // seconds-to-a-minute, not minutes; the parent keeps the 5-min default.
    const sub = deriveSubagentBudget(PARENT);
    expect(sub.firstTokenTimeoutMs).toBe(90_000);
  });

  it('keeps a smaller parent budget tight', () => {
    const sub = deriveSubagentBudget({ maxTurns: 3, maxTotalTokens: 8000, maxExecutionTime: 30000, warningThreshold: 0.8, graceTurns: 1 });
    expect(sub.maxTurns).toBe(3);
    expect(sub.maxTotalTokens).toBe(8000);
    expect(sub.maxExecutionTime).toBe(30000);
    expect(sub.hardMaxTime).toBe(30000);
  });

  it("every generative role's defaultTimeoutMs outlives the budget cap (signal must not fire first)", () => {
    // ui_designer / code_editor are here because four of EACH timing out was
    // the reported failure — a role whose signal fires before its budget
    // produces that mass-timeout symptom. Coding roles live in
    // CODING_AGENT_ROLES, reviewers in BUILT_IN_SUBAGENTS.
    const names = ['code_reviewer', 'project_auditor', 'task_planner', 'code_editor', 'deep_thinker', 'ui_designer', 'researcher'];
    const sub = deriveSubagentBudget(PARENT);
    for (const name of names) {
      const def = [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES].find((d) => d.name === name);
      expect(def?.defaultTimeoutMs ?? 0).toBeGreaterThanOrEqual(sub.maxExecutionTime);
    }
    // bash_executor is a command runner, not generative — its tighter cap is
    // deliberate.
    expect(CODING_AGENT_ROLES.find((d) => d.name === 'bash_executor')?.defaultTimeoutMs).toBe(300_000);
  });
});

// ── P2: segment continuation + no-progress watchdog ──
// "Four subagents, four timeouts": a slice ending used to FAIL the whole
// delegation and rely on the parent model re-delegating. Now the orchestrator
// continues from the transcript in a fresh slice, and a wedged run (no
// progress events at all) dies fast via the liveness watchdog instead of
// waiting out the total wall.

describe('SubagentOrchestrator segment continuation + liveness watchdog', () => {
  it('continues in a fresh slice when a segment exhausts its hard budget', async () => {
    let deliver = false;
    let starts = 0;
    const lineage: SubagentActivity[] = [];
    const llm: LLMAdapter = {
      async *stream(): AsyncGenerator<LLMChunk, void, void> {
        if (!deliver) {
          yield { type: 'content', content: 'working…' };
          // Stall past the slice: the segment's hard budget must end THIS
          // engine run (clean "Budget exceeded" Interrupted with transcript),
          // not fail the delegation.
          await new Promise<void>(() => {});
        }
        yield { type: 'content', content: 'slice-2 final deliverable' };
        yield { type: 'done', content: 'slice-2 final deliverable', toolCalls: [] };
      },
      async complete() { throw new Error('not used'); },
    };
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: { ...BUDGET, maxExecutionTime: 150, graceTurns: 0 },
      progress: { onStart: (a) => { starts++; lineage.push(a); if (starts >= 2) deliver = true; } },
    });
    orch.register({ ...subagentDef('test_slicer'), defaultTimeoutMs: 5_000 });
    const result = await orch.execute(toolCall('test_slicer', { prompt: 'long task' }));

    expect(result.success).toBe(true);
    expect(String((result.result as SubagentResult).output)).toContain('slice-2');
    // A second slice actually began (the re-delegate-and-pray path never ran).
    expect(starts).toBeGreaterThanOrEqual(2);
    // 刀 4：段内 re-mark 的 onStart 与首段同一份血缘事实——段切不改变这支
    // 的血缘号/续跑标记，两段行文必须一致（打回修复的锁）。
    expect(lineage[1]?.runCount).toBe(lineage[0]?.runCount);
    expect(lineage[1]?.resumed).toBe(lineage[0]?.resumed);
  }, 15_000);

  it('aborts a wedged subagent via the no-progress watchdog instead of waiting out the wall', async () => {
    const llm: LLMAdapter = {
      async *stream(): AsyncGenerator<LLMChunk, void, void> {
        // Total stall: not even one chunk, forever.
        await new Promise<void>(() => {});
      },
      async complete() { throw new Error('not used'); },
    };
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      noProgressTimeoutMs: 80,
    });
    orch.register(subagentDef('test_wedger'));
    const result = await orch.execute(toolCall('test_wedger', { prompt: 'x' }));

    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).toContain('no progress');
  }, 10_000);

  it('carries the partial output of a stalled run into the failure settlement (四问题①)', async () => {
    // 轮 1 正常完成:产出文本 + 调一次工具;轮 2 流式挂死 → no-progress
    // watchdog 掐停 → stalled 失败结算体必须带回轮 1 已生成的产出,且
    // reason 如实挂上 "partial output was produced"。此前的病根是 Interrupted
    // 分支从不填 finalOutput(引擎 Interrupted payload 类型上就没有这个
    // 字段),结算体永远空手、呈现把跑到的部分一并吞掉。
    let round = 0;
    const llm: LLMAdapter = {
      async *stream(): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round === 1) {
          const tc = { id: 'call_probe', index: 0, function: { name: 'probe', arguments: '{}' } };
          yield { type: 'content', content: '第一轮结论:依赖已盘点完毕' };
          yield { type: 'tool_call', index: 0, id: 'call_probe', name: 'probe', arguments: '{}' };
          yield { type: 'done', content: '第一轮结论:依赖已盘点完毕', toolCalls: [tc] };
          return;
        }
        yield { type: 'content', content: '第二轮开头' };
        await new Promise<void>(() => {});
      },
      async complete() { throw new Error('not used'); },
    };
    const tools: ToolAdapter = {
      getTools: () => [{ name: 'probe', description: 'f', input_schema: {} }],
      getMetadata: () => ({ isWrite: false }),
      execute: async (tc: ToolCall): Promise<ToolResult> => ({
        id: tc.id, toolName: tc.function.name, success: true, result: 'ok', duration: 1,
      }),
    };
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: tools,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      noProgressTimeoutMs: 80,
    });
    orch.register(subagentDef('test_partial'));
    const result = await orch.execute(toolCall('test_partial', { prompt: 'x' }));

    expect(result.success).toBe(false);
    const payload = result.result as { aborted?: boolean; agentId?: string; reason?: string; finalOutput?: string };
    expect(payload.aborted).toBe(true);
    expect(String(payload.reason)).toContain('no progress');
    // 中断前的产出随失败结算体带回;timeoutNote 的部分产出如实挂上。
    // partialOutputFrom 取转录里离中断最近的非空 assistant 文本——轮 2 已
    // 流出的「第二轮开头」比轮 1 的结论更贴近中断点,正是它该交出的声音。
    expect(String(payload.reason)).toContain('partial output was produced');
    expect(String(payload.finalOutput)).toContain('第二轮开头');
  }, 10_000);

  it('共享父会话的命令账本：子 agent 里的重复命令走复用而不是真跑一遍', async () => {
    // 真机判例（2026-12-07）：测试/构建这类长命令大多喂给 bash_executor 一类
    // 子 agent，子 agent 自建 ctx 时账本是空的——父刚跑过 bun test，派个 verifier
    // 又跑一遍，去重在最贵的路径上从未生效。这里锁住“子 agent 看得到父账本”。
    let executed = 0;
    const tools: ToolAdapter = {
      getTools: () => [{ name: 'execute_command', description: 'f', input_schema: {} }],
      getMetadata: () => ({ isWrite: false }),
      execute: async (tc: ToolCall): Promise<ToolResult> => {
        executed++;
        return { id: tc.id, toolName: tc.function.name, success: true, result: '真的跑了一遍', duration: 1 };
      },
    };
    let round = 0;
    const llm: LLMAdapter = {
      async *stream(): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round === 1) {
          const args = '{"command":"bun test"}';
          const tc = { id: 'call_cmd', index: 0, function: { name: 'execute_command', arguments: args } };
          yield { type: 'tool_call', index: 0, id: 'call_cmd', name: 'execute_command', arguments: args };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        yield { type: 'content', content: '测试已跑过，结论沿用。' };
        yield { type: 'done', content: '测试已跑过，结论沿用。', toolCalls: [] };
      },
      async complete() { throw new Error('not used'); },
    };
    const lookups: string[] = [];
    const commandReuse = {
      lookup: (key: string) => { lookups.push(key); return '父会话里那次 bun test 的输出'; },
      record: () => {},
      bumpWorld: () => {},
    };
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: tools,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      commandReuse,
      noProgressTimeoutMs: 5_000,
    });
    orch.register(subagentDef('test_ledger'));
    const result = await orch.execute(toolCall('test_ledger', { prompt: 'x' }));

    expect(result.success).toBe(true);
    expect(lookups.length).toBe(1);
    expect(executed).toBe(0);
  }, 10_000);

  it('trims unresolved toolCalls from subagent checkpoints so re-delegation resumes safely', async () => {
    // The delegation times out while a tool call is still executing: the
    // transcript ends in an assistant message whose toolCalls never got
    // results. Persisting that raw made every "re-delegate the SAME subtask
    // to continue from its checkpoint" resume request die with a provider
    // 400 — the recovery path this checkpoint store exists for.
    const saved: Checkpoint[] = [];
    const store = {
      saveCheckpoint: async (_sid: string, cp: Checkpoint) => { saved.push(cp); },
      loadSession: () => null,
    } as unknown as IStateStore;
    const llm: LLMAdapter = {
      async *stream(): AsyncGenerator<LLMChunk, void, void> {
        const tc = { id: 'call_hang', index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
        yield { type: 'tool_call', index: 0, id: 'call_hang', name: 'read_file', arguments: '{"path":"a.ts"}' };
        yield { type: 'done', content: '', toolCalls: [tc] };
        // Never returns: the tool hangs and the total wall kills the run.
        await new Promise<void>(() => {});
      },
      async complete() { throw new Error('not used'); },
    };
    const hangingAdapter: ToolAdapter = {
      getTools: () => [{ name: 'read_file', description: 'r', input_schema: {} }],
      getMetadata: () => ({ isWrite: false }),
      execute: async (tc: ToolCall): Promise<ToolResult> =>
        new Promise<ToolResult>(() => {}), // hang until the timeout aborts
    };
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: hangingAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      stateStore: store,
    });
    orch.register({ ...subagentDef('test_stalled_tool'), defaultTimeoutMs: 300 });
    const result = await orch.execute(toolCall('test_stalled_tool', { prompt: 'x' }));
    expect(result.success).toBe(false);

    const interrupted = saved.find((c) => c.label === 'subagent_interrupted');
    expect(interrupted).toBeDefined();
    const last = interrupted!.state.messages[interrupted!.state.messages.length - 1];
    expect(last.role === 'assistant' && !!last.toolCalls?.length).toBe(false);
  }, 10_000);

  it('rescues output from the transcript when the final round is empty (empty-response Completed)', async () => {
    // finalOutput is only the LAST THINK round's text. When the sub-agent's
    // closing round is empty, Completed carried output: "" while the rail
    // card turned done — the "done card above, blank tool-row Output below"
    // desync. The orchestrator must fall back to the closest preceding
    // assistant text.
    // The default verifier would FAIL an empty output and push the engine
    // back into THINK (the normal self-correction path), so this test injects
    // a permissive verifier to reach the empty-Completed directly — the same
    // hole custom verifiers or check-bypass paths can hit in production.
    let round = 0;
    const llm: LLMAdapter = {
      async *stream(): AsyncGenerator<LLMChunk, void, void> {
        round++;
        if (round === 1) {
          yield { type: 'content', content: '调研完成：pure 采用分层引擎架构，Harness 负责上下文与检查点。' };
          yield { type: 'done', content: '调研完成：pure 采用分层引擎架构，Harness 负责上下文与检查点。', toolCalls: [] };
          return;
        }
        // Final round: content is empty — the finalOutput killer.
        yield { type: 'done', content: '', toolCalls: [] };
      },
      async complete() { throw new Error('not used'); },
    };
    // Zero checks → evaluate always passes → the empty round completes.
    const permissiveVerifier = new Verifier();
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      verifier: permissiveVerifier,
    });
    orch.register(subagentDef('test_rescuer'));
    const result = await orch.execute(toolCall('test_rescuer', { prompt: 'research pure' }));
    expect(result.success).toBe(true);
    const sub = result.result as SubagentResult;
    // The empty final round must NOT blank the payload: the earlier summary
    // rides instead, so the tool-row Output panel has something to render.
    expect(sub.output).toContain('分层引擎架构');
  }, 10_000);
});

// ── 阶段 12: pause (pauseSignal.ts) ──
// A parent abort carrying PAUSE_ABORT_REASON is a PAUSE, not a cancellation:
// the subagent archives its checkpoint and reports status 'paused' so the UI
// renders a resumable ⏸ card instead of a ✗ failure. A plain abort keeps the
// existing 'cancelled' semantics.

describe('SubagentOrchestrator pause (阶段 12)', () => {
  function memoryStore() {
    const sessions = new Map<string, { checkpoints: Checkpoint[] }>();
    const store: IStateStore = {
      loadSession: () => null,
      saveCheckpoint: async (id, cp) => {
        const cur = sessions.get(id) ?? { checkpoints: [] };
        cur.checkpoints.push(cp);
        sessions.set(id, cur);
      },
      deleteSession: async (id) => { sessions.delete(id); },
    };
    return { sessions, store };
  }

  it('a pause abort archives the checkpoint and reports paused, not cancelled', async () => {
    const ac = new AbortController();
    const { sessions, store } = memoryStore();
    const seen: SubagentActivity[] = [];
    // An LLM that streams nothing until the parent aborts — the pause lands
    // mid-THINK, the engine reports Interrupted, the orchestrator classifies it.
    const pausingLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        while (!ac.signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        throw new Error('aborted');
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const orch = new SubagentOrchestrator({
      llm: pausingLLM,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      stateStore: store,
      parentSessionId: 'parentp',
      progress: { onDone: (a) => seen.push(a), onError: (a) => seen.push(a) },
    });
    orch.register(subagentDef('test_researcher'));

    const exec = orch.execute(toolCall('test_researcher', { prompt: 'long research' }), ac.signal);
    setTimeout(() => abortPaused(ac), 10);
    const result = await exec;

    // 2026-09-25 复测：暂停不是失败。success:false 曾把 "Error: undefined"
    // 喂给父模型、污染失败策略、让汇总写成"分支挂了"——现在是 success:true
    // + outcome:'paused' 的专用标识。
    expect(result.success).toBe(true);
    const payload = result.result as { aborted?: boolean; reason?: string; outcome?: string };
    expect(payload.aborted).toBe(true);
    expect(payload.outcome).toBe('paused');
    expect(String(payload.reason)).toContain('PAUSED');
    // 部分产出不入账（机制强制，2026-10-09）：中止结算体不带 finalOutput——
    // 父上下文从此没有部分产出可写进汇总；断点在 checkpoint 全量在（续跑不丢）。
    expect('finalOutput' in payload).toBe(false);
    // 整轮暂停：「继续」条承诺子 agent 从存档续——恢复指引必须保留。
    expect(String(payload.reason)).toContain('re-delegate');
    const paused = seen.find((a) => a.status === 'paused');
    expect(paused).toBeDefined();
    expect(paused!.lifecycle).toBe('paused');
    // The archive exists under the stable sessionId — a re-delegation of the
    // SAME subtask resumes from it.
    const subSessionId = Array.from(sessions.keys()).find((id) => id.startsWith('sub_parentp_test_researcher_'));
    expect(subSessionId).toBeDefined();
    // 同源口径锁（第 2 期第三刀）：probe 预检与 execute 落盘共用同一个
    // stableSessionId——续跑收执「从存档断点（第 N 轮）接上」读的就是它。
    expect(SubagentOrchestrator.stableSessionId('parentp', 'test_researcher', { prompt: 'long research' })).toBe(subSessionId!);
    expect(sessions.get(subSessionId!)!.checkpoints.some((c) => c.label === 'subagent_interrupted')).toBe(true);
  });

  it('a plain parent abort settles as a resumable pause, not a fake failure (取消≠失败 2026-09-29)', async () => {
    const ac = new AbortController();
    const seen: SubagentActivity[] = [];
    const pausingLLM: LLMAdapter = {
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        while (!ac.signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        throw new Error('aborted');
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
    const orch = new SubagentOrchestrator({
      llm: pausingLLM,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      progress: { onDone: (a) => seen.push(a), onError: (a) => seen.push(a) },
    });
    orch.register(subagentDef('test_researcher'));

    const exec = orch.execute(toolCall('test_researcher', { prompt: 'long research' }), ac.signal);
    setTimeout(() => ac.abort(), 10);
    const result = await exec;

    // 整树取消不再结算成红 ✗ 假失败：父模型看见一串失败会吓退到降级自扛，
    // 真相是这支可续跑（checkpoint 已存，同参重派即续）。旧契约（hard stop
    // 仍报 cancelled/失败）已按 2026-09-29 反转。
    expect(result.success).toBe(true);
    const payload = result.result as { aborted?: boolean; outcome?: string; reason?: string };
    expect(payload.aborted).toBe(true);
    expect(payload.outcome).toBe('paused');
    // 部分产出不入账（机制强制）：整树取消的结算体同样不带 finalOutput。
    expect('finalOutput' in payload).toBe(false);
    expect(String(payload.reason)).toContain('paused, NOT failed');
    expect(String(payload.reason)).not.toContain('timed out');
    // 卡片侧：状态词仍是 cancelled（机器视角「这支被掐了」），但 success:true
    // 让它落灰 ⏸ 而不是红 ✗，也不进失败策略。
    const cancelled = seen.find((a) => a.status === 'cancelled');
    expect(cancelled).toBeDefined();
    expect(cancelled?.success).toBe(true);
    // 且不是用户点名暂停那条路（那条落 paused 状态、note 是「别重派」）。
    expect(seen.find((a) => a.status === 'paused')).toBeUndefined();
  });
});

describe('SubagentOrchestrator steer channel (北极星第二步)', () => {
  // 插话通道进子 agent：宿主的 steer 队列同时挂到子代理引擎的 ctx 上。父任务被
  // 委派工具占住的那几分钟里，插话由干活中的子代理在其 THINK 边界取走——"纠偏
  // 直达干活的人"。drain 语义保证不重复：取走即消失，父引擎不会再次看到。
  it('a queued steer reaches the subagent THINK input as a user message, with a steered receipt', async () => {
    const seen: SubagentActivity[] = [];
    const seenMessages: Message[][] = [];
    const capturingLLM: LLMAdapter = {
      stream: async function* (messages: Message[]): AsyncGenerator<LLMChunk, void, void> {
        seenMessages.push(messages);
        yield { type: 'content' as const, content: 'ok' };
        yield { type: 'done' as const, content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const queue: Message[] = [{ role: 'user', content: '顺手把深色主题也改了' }];
    const orch = new SubagentOrchestrator({
      llm: capturingLLM,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      takeSteerMessages: () => queue.splice(0),
      progress: { onState: (a) => seen.push(a), onDone: (a) => seen.push(a) },
    });
    orch.register(subagentDef('test_researcher'));

    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));

    expect(result.success).toBe(true);
    // The steer was drained into the subagent's THINK input as a user message.
    expect(seenMessages.length).toBeGreaterThan(0);
    expect(seenMessages[0]!.some((m) => m.role === 'user' && String(m.content).includes('深色主题'))).toBe(true);
    // Drained exactly once — nothing left for a later boundary to re-deliver.
    expect(queue).toHaveLength(0);
    // …and the activity stream carries the 📨 delivery receipt.
    expect(seen.some((a) => a.lifecycle === 'steered')).toBe(true);
  });

  it('an empty steer queue changes nothing: no receipt, delegation unaffected', async () => {
    const seen: SubagentActivity[] = [];
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('findings'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      takeSteerMessages: () => [],
      progress: { onState: (a) => seen.push(a), onDone: (a) => seen.push(a) },
    });
    orch.register(subagentDef('test_researcher'));

    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));

    expect(result.success).toBe(true);
    expect(seen.some((a) => a.lifecycle === 'steered')).toBe(false);
  });

  it('1a 定向投递：宿主闭包被包上分支身份（branchCallId/branchName）', async () => {
    // 拉取者身份是寻址的地基：宿主闭包收到 {branchCallId, branchName} 才能把
    // 用户点名的那支话直达这一支。编排器负责包身份，宿主负责过滤——引擎
    // 无感知（闭包签名对引擎仍是 () => Message[] 的可选参形态）。
    const recipients: Array<{ branchCallId?: string; branchName?: string } | undefined> = [];
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('findings'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      takeSteerMessages: (recipient) => {
        recipients.push(recipient);
        return [];
      },
    });
    orch.register(subagentDef('test_researcher'));

    const call = toolCall('test_researcher', { prompt: 'research X' });
    const result = await orch.execute(call);

    expect(result.success).toBe(true);
    expect(recipients.length).toBeGreaterThan(0);
    expect(recipients[0]).toEqual({ branchCallId: call.id, branchName: 'test_researcher' });
  });
});

// Agent run id（ag-xxxxxxxx，2026-09-20 用户要求）：每个委派一个可引用的短 ID。
// 卡片、错误行、终态工具结果、会话存档四处指向同一个 ID——报错时用户贴一个
// token 就能定位是哪个 agent，而不是"第二个灰色的卡片"。
describe('SubagentOrchestrator agent run id', () => {
  it('stamps one stable agentId on every activity emit and the terminal result', async () => {
    const seen: SubagentActivity[] = [];
    const orch = new SubagentOrchestrator({
      llm: new MockLLMAdapter('findings'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      progress: {
        onStart: (a) => seen.push(a),
        onState: (a) => seen.push(a),
        onDone: (a) => seen.push(a),
      },
    });
    orch.register(subagentDef('test_researcher'));

    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));

    expect(seen.length).toBeGreaterThan(0);
    const ids = new Set(seen.map((a) => a.agentId));
    expect(ids.size).toBe(1);
    const id = [...ids][0]!;
    expect(id).toMatch(/^ag-[0-9a-f]{8}$/);
    // The terminal payload the parent transcript stores carries the same id.
    expect((result.result as SubagentResult).agentId).toBe(id);
  });

  it('makeAgentId yields distinct well-shaped ids across runs', () => {
    const a = makeAgentId();
    const b = makeAgentId();
    expect(a).toMatch(/^ag-[0-9a-f]{8}$/);
    expect(b).toMatch(/^ag-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });
});

describe('SubagentOrchestrator relay schema exposure (北极星第 5 步)', () => {
  it('every delegation tool advertises the reserved relay argument; shared definitions stay untouched', () => {
    const orch = new SubagentOrchestrator({ llm: stubAdapter as unknown as LLMAdapter, defaultBudget: BUDGET });
    orch.register(subagentDef('relay_probe'));
    const tools = orch.getTools();
    const probe = tools.find((t) => t.name === 'relay_probe')!;
    const props = probe.input_schema.properties as Record<string, unknown>;
    expect(props.relay).toBeDefined();

    // Definitions are shared singletons — the schema injection must be a
    // clone, or repeated registrations would accumulate relay keys.
    const def = subagentDef('relay_probe');
    expect('relay' in (def.input_schema.properties as Record<string, unknown>)).toBe(false);
    const builtinProps = BUILT_IN_SUBAGENTS[0]!.input_schema.properties as Record<string, unknown>;
    expect('relay' in builtinProps).toBe(false);
    const codingProps = CODING_AGENT_ROLES[0]!.input_schema.properties as Record<string, unknown>;
    expect('relay' in codingProps).toBe(false);
  });

  it('a definition that already documents its own relay argument keeps its version', () => {
    const orch = new SubagentOrchestrator({ llm: stubAdapter as unknown as LLMAdapter, defaultBudget: BUDGET });
    const def = subagentDef('relay_owner');
    (def.input_schema.properties as Record<string, unknown>).relay = { type: 'string', description: 'custom' };
    orch.register(def);
    const tools = orch.getTools();
    const props = tools.find((t) => t.name === 'relay_owner')!.input_schema.properties as Record<string, unknown>;
    expect((props.relay as Record<string, unknown>).type).toBe('string');
  });

  it('getSubagentTools (the model-facing chokepoint) injects the relay schema', () => {
    const registry = new ToolRegistry(stubAdapter);
    registry.register(subagentDef('relay_registry_probe'));
    const exposed = registry.getSubagentTools().find((t) => t.name === 'relay_registry_probe')!;
    const props = exposed.input_schema.properties as Record<string, unknown>;
    expect(props.relay).toBeDefined();
    const relay = props.relay as Record<string, unknown>;
    expect((relay.properties as Record<string, unknown>).as).toBeDefined();
    expect((relay.properties as Record<string, unknown>).from).toBeDefined();
    // Idempotent: a second exposure round-trips without nesting.
    const again = registry.getSubagentTools().find((t) => t.name === 'relay_registry_probe')!;
    expect((again.input_schema.properties as Record<string, unknown>).relay).toEqual(relay);
  });

  it('the multi-agent mechanics teach the relay rule', () => {
    expect(MULTI_AGENT_MECHANICS_PROMPT).toContain('Relay rule');
    expect(MULTI_AGENT_MECHANICS_PROMPT).toContain('"relay": {"as"');
    expect(MULTI_AGENT_MECHANICS_PROMPT).toContain('"relay": {"from"');
  });

  it('task_planner description carries the delegation trigger + complex-task conduct (framework-reform phase 2)', () => {
    // 二期改载体：委派触发测试（原 MULTI_AGENT_CORE 的 T1/T2/T3 + 例外）与
    // 复杂任务案例集四真增量（原 COMPLEX_TASK_PROTOCOL_PROMPT）都搬进
    // task_planner 的工具描述——模型拆解时描述恰在眼前，工具表 hasSubagents
    // 才暴露委派工具，闸门天然成立。
    const planner = CODING_AGENT_ROLES.find((d) => d.name === 'task_planner');
    expect(planner).toBeDefined();
    const text = planner!.description;
    // 触发测试：T1 职能分离 / T2 可并行 / T3 上下文隔离 + 单线例外。
    expect(text).toContain('≥2 种职能视角');
    expect(text).toContain('可并行的独立子块');
    expect(text).toContain('刷爆主会话');
    // 2026-11-22：单文件/单链路留在主线——委派要从零重读并把核对成本带回来。
    expect(text).toContain('留在主线自己做');
    expect(text).toContain('单文件');
    // 四真增量：开场假设形状 / 假设护栏 / 失败全账 / 不确定性围栏。
    expect(text).toContain('2-4 个按假设推进的点');
    expect(text).toContain('邀一次纠偏就开工');
    expect(text).toContain('假设要响亮地失败不要静默');
    expect(text).toContain('失败时记全账');
    expect(text).toContain('如实点名并留好接缝');
  });
});

describe('SubagentOrchestrator persona overlays (北极星第 6 步 13.3)', () => {
  const ZH_NOTE = '你的回复是给主 agent 汇总用的';

  /** Records the system prompt the engine assembled (messages[0]) and ends the
   * loop cleanly — same shape as the mock-driven tests above. */
  function capturingLlm(captured: { system: string }, reply: string): LLMAdapter {
    return {
      async *stream(messages: Message[]) {
        captured.system = messages[0]?.content ?? '';
        yield { type: 'content' as const, content: reply };
        yield { type: 'done' as const, content: reply, toolCalls: [] };
      },
      async complete() {
        return { content: reply, toolCalls: [] };
      },
    };
  }

  it('overlay 追加在 base persona 之后、机械性汇报说明之前', async () => {
    const captured = { system: '' };
    const orch = new SubagentOrchestrator({
      llm: capturingLlm(captured, 'done'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      personaOverlays: new Map([['test_researcher', '新增约束：结论必须给出文件:行号证据。']]),
    });
    orch.register(subagentDef('test_researcher'));
    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    expect(result.success).toBe(true);
    // 性格内核打头（铁律 4：同一性格、不同分工），角色 base 紧随其后，
    // overlay 再后，汇报格式说明垫底。
    expect(captured.system.startsWith(DEFAULT_CHARACTER_PROFILE.core)).toBe(true);
    const baseAt = captured.system.indexOf('You are test_researcher. Task: research X');
    expect(baseAt).toBeGreaterThan(-1);
    expect(baseAt).toBeLessThan(captured.system.indexOf('新增约束'));
    expect(captured.system).toContain('新增约束：结论必须给出文件:行号证据。');
    expect(captured.system).toContain(ZH_NOTE);
    expect(captured.system.indexOf('新增约束')).toBeLessThan(captured.system.indexOf(ZH_NOTE));
  });

  it('无 overlay 命中时 prompt 与 13.3 之前逐字节一致', async () => {
    const withEmpty = { system: '' };
    const orchA = new SubagentOrchestrator({
      llm: capturingLlm(withEmpty, 'done'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      personaOverlays: new Map([['some_other_role', '别的角色的 overlay，与本角色无关。']]),
    });
    orchA.register(subagentDef('test_researcher'));
    await orchA.execute(toolCall('test_researcher', { prompt: 'research X' }));

    const withoutConfig = { system: '' };
    const orchB = new SubagentOrchestrator({
      llm: capturingLlm(withoutConfig, 'done'),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
    });
    orchB.register(subagentDef('test_researcher'));
    await orchB.execute(toolCall('test_researcher', { prompt: 'research X' }));

    expect(withEmpty.system).toBe(withoutConfig.system);
    expect(withEmpty.system.startsWith(DEFAULT_CHARACTER_PROFILE.core)).toBe(true);
    expect(withEmpty.system).toContain('You are test_researcher. Task: research X');
    expect(withEmpty.system).toContain(ZH_NOTE);
  });
});

describe('SubagentOrchestrator branch lifecycle (第 2 期分支中断)', () => {
  function memoryStore() {
    const sessions = new Map<string, { checkpoints: Checkpoint[] }>();
    const store: IStateStore = {
      loadSession: () => null,
      saveCheckpoint: async (id, cp) => {
        const cur = sessions.get(id) ?? { checkpoints: [] };
        cur.checkpoints.push(cp);
        sessions.set(id, cur);
      },
      deleteSession: async (id) => { sessions.delete(id); },
    };
    return { sessions, store };
  }

  function branchToolCall(id: string, args: Record<string, unknown>): ToolCall {
    return { id, index: 0, function: { name: 'test_researcher', arguments: JSON.stringify(args) } };
  }

  function branchLlm(): LLMAdapter {
    // STOPME 任务挂到 signal 上（等被叫停）；其余任务 30ms 后正常交付。
    return {
      stream: async function* (messages: Message[], _tools: ToolDefinition[], signal?: AbortSignal): AsyncGenerator<LLMChunk, void, void> {
        const last = messages[messages.length - 1];
        const text = typeof last?.content === 'string' ? last.content : '';
        if (text.includes('STOPME')) {
          while (!signal?.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          throw new Error('aborted');
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        yield { type: 'content', content: 'branch findings' };
      },
      complete: async () => ({ content: '', toolCalls: [] }),
    };
  }

  function makeBranchOrchestrator(store?: IStateStore, seen?: SubagentActivity[]): SubagentOrchestrator {
    const orch = new SubagentOrchestrator({
      llm: branchLlm(),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      stateStore: store,
      progress: seen ? { onDone: (a) => seen.push(a), onError: (a) => seen.push(a) } : undefined,
    });
    orch.register(subagentDef('test_researcher'));
    return orch;
  }

  it('abortBranch 只杀被点名的那支：它按已中止结算（存档照存），同批兄弟照常交付', async () => {
    const { sessions, store } = memoryStore();
    const seen: SubagentActivity[] = [];
    const orch = makeBranchOrchestrator(store, seen);

    const stopme = orch.execute(branchToolCall('call_stopme', { prompt: 'STOPME long research' }));
    const sibling = orch.execute(branchToolCall('call_sibling', { prompt: 'quick research' }));

    // 在飞时注册表看得到它；先试一个不存在的 callId。
    expect(orch.abortBranch('call_nope')).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(orch.branchView().some((b) => b.callId === 'call_stopme' && b.state === 'running')).toBe(true);

    expect(orch.abortBranch('call_stopme')).toBe(true);
    const [stopmeResult, siblingResult] = await Promise.all([stopme, sibling]);

    // 被叫停支：用户的决定不是失败（2026-09-25）——success:true +
    // outcome:'stopped' 专用标识，不进失败策略，界面渲染静音 ⏹。
    expect(stopmeResult.success).toBe(true);
    const payload = stopmeResult.result as { aborted?: boolean; reason?: string; outcome?: string };
    expect(payload.aborted).toBe(true);
    expect(payload.outcome).toBe('stopped');
    // 部分产出不入账（机制强制）：点名叫停的结算体同样不带 finalOutput——
    // 用户喊停的东西不许借汇总回流；断点在 checkpoint 全量在。
    expect('finalOutput' in payload).toBe(false);
    expect(String(payload.reason)).toContain('STOPPED');
    expect(String(payload.reason)).not.toContain('timed out');
    const stopmeCard = seen.find((a) => a.callId === 'call_stopme' && a.status);
    expect(stopmeCard?.status).toBe('cancelled');
    // 存档在结算前已落盘（persist-before-settle）——断点可另起续。
    const subSessionId = Array.from(sessions.keys()).find((id) => id.startsWith('sub_'));
    expect(subSessionId).toBeDefined();
    expect(sessions.get(subSessionId!)!.checkpoints.some((c) => c.label === 'subagent_interrupted')).toBe(true);

    // 兄弟支零感知：照常交付。
    expect(siblingResult.success).toBe(true);
    // 结算出账即销户：再叫停同一支 = false。
    expect(orch.abortBranch('call_stopme')).toBe(false);
    expect(orch.branchView()).toHaveLength(0);
  });

  it('整树取消按「可续跑的暂停」结算（取消≠失败 2026-09-29），pause 仍按 paused', async () => {
    const ac = new AbortController();
    const seen: SubagentActivity[] = [];
    const orch = new SubagentOrchestrator({
      llm: branchLlm(),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      progress: { onDone: (a) => seen.push(a), onError: (a) => seen.push(a) },
    });
    orch.register(subagentDef('test_researcher'));

    const exec = orch.execute(branchToolCall('call_tree_cancel', { prompt: 'STOPME long research' }), ac.signal);
    setTimeout(() => ac.abort(), 10);
    const result = await exec;
    expect(seen.find((a) => a.callId === 'call_tree_cancel' && a.status === 'cancelled')).toBeDefined();
    // reason 是给父模型的行动指引（可续跑 + 怎么续），不再是裸词错误码；
    // 结算走 success:true（灰 ⏸），不进失败策略。
    expect(result.success).toBe(true);
    const payload = result.result as { aborted?: boolean; outcome?: string; reason?: string };
    expect(payload.outcome).toBe('paused');
    // 部分产出不入账（机制强制）：第三路中止结算同样剥离。
    expect('finalOutput' in payload).toBe(false);
    expect(String(payload.reason)).toContain('resumes from its checkpoint');
  });

  it('pauseBranch 点名暂停一支：按 paused 结算（不是 aborted），存档照存，兄弟支照常', async () => {
    // 复测案例二（2026-09-25）：用户收掉一项说的是「先停下」，落暂停不落
    // 中止。这条锁结算分流——branchController 上的 pause reason 绝不能被
    // 布尔 aborted 检查吞成「用户叫停」。
    const { sessions, store } = memoryStore();
    const seen: SubagentActivity[] = [];
    const orch = makeBranchOrchestrator(store, seen);

    const pausing = orch.execute(branchToolCall('call_pauseme', { prompt: 'STOPME long research on 爆发点' }));
    const sibling = orch.execute(branchToolCall('call_sibling', { prompt: 'quick research' }));

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(orch.pauseBranch('call_nope')).toBe(false);
    // 注册表带上了任务书片段——按主题点名的匹配面（名字是代号）。
    expect(orch.branchView().find((b) => b.callId === 'call_pauseme')?.inputSnippet).toContain('爆发点');

    expect(orch.pauseBranch('call_pauseme')).toBe(true);
    const [pauseResult, siblingResult] = await Promise.all([pausing, sibling]);

    // 暂停不是失败（2026-09-25）：success:true + outcome:'paused'——父模型
    // 读到的是"用户暂停、可续"，不是 Error；界面据此渲染灰 ⏸ 不染红。
    expect(pauseResult.success).toBe(true);
    const payload = pauseResult.result as { aborted?: boolean; reason?: string; outcome?: string };
    expect(payload.aborted).toBe(true);
    expect(payload.outcome).toBe('paused');
    // 部分产出不入账（机制强制）：点名暂停的结算体同样剥离 finalOutput。
    expect('finalOutput' in payload).toBe(false);
    expect(String(payload.reason)).toContain('PAUSED');
    expect(String(payload.reason)).not.toContain('STOPPED');
    expect(String(payload.reason)).not.toContain('timed out');
    // 2026-09-26 大bug：点名暂停的 note 绝不能唆使父模型自动重派——
    // "可续"是留给用户发话的机制说明，不是父模型的行动指令。
    expect(String(payload.reason)).toContain('Do NOT re-delegate');
    expect(String(payload.reason)).not.toContain('to continue, re-delegate');
    const card = seen.find((a) => a.callId === 'call_pauseme' && a.status);
    expect(card?.status).toBe('paused');
    // 断点在结算前已落盘（persist-before-settle），想续随时同参重派。
    const interruptedSaved = Array.from(sessions.entries()).some(([id, s]) => id.startsWith('sub_') && s.checkpoints.some((c) => c.label === 'subagent_interrupted'));
    expect(interruptedSaved).toBe(true);

    // 兄弟支零感知，照常交付；结算出账即销户，再暂停同一支 = false。
    expect(siblingResult.success).toBe(true);
    expect(orch.pauseBranch('call_pauseme')).toBe(false);
    expect(orch.branchView()).toHaveLength(0);
  });

describe('stop_branch 分支控制工具（决策边界补手脚，2026-11-05）', () => {
  // 刀二把复核没结论的裁决权交回父引擎后，模型裁决「该停」没有执行通路——
  // 这组锁住补上的手脚：条件在场 / pause/abort 语义 / 诚实错误 / 结果人话。

  it('条件在场：无在飞支零暴露，有在飞支时 def 在清单，结算出账即隐身', async () => {
    const { store } = memoryStore();
    const orch = makeBranchOrchestrator(store);
    expect(orch.branchControlToolDefs()).toHaveLength(0);
    const stopme = orch.execute(branchToolCall('call_stopme', { prompt: 'STOPME long research' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const defs = orch.branchControlToolDefs();
    expect(defs).toHaveLength(1);
    expect(defs[0]?.name).toBe('stop_branch');
    expect(JSON.stringify(defs[0]?.input_schema)).toContain('call_id');
    orch.abortBranch('call_stopme');
    await stopme;
    expect(orch.branchControlToolDefs()).toHaveLength(0);
  });

  it('stop_branch pause：命中在飞支 → success + outcome paused + 人话结果，支按 paused 结算', async () => {
    const { sessions, store } = memoryStore();
    const orch = makeBranchOrchestrator(store);
    const stopme = orch.execute(branchToolCall('call_stopme', { prompt: 'STOPME long research' }));
    const sibling = orch.execute(branchToolCall('call_sibling', { prompt: 'quick research' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const stop = await orch.execute({
      id: 'call_tool_sb', index: 0,
      function: { name: 'stop_branch', arguments: JSON.stringify({ call_id: 'call_stopme' }) },
    });
    expect(stop.success).toBe(true);
    expect(stop.outcome).toBe('paused');
    expect(String(stop.result)).toContain('已暂停');
    expect(String(stop.result)).toContain('call_stopme');

    const [branchResult, siblingResult] = await Promise.all([stopme, sibling]);
    // 被停支走既有点名通路结算：paused、产出不入账、断点照存。
    expect(branchResult.success).toBe(true);
    expect((branchResult.result as { outcome?: string }).outcome).toBe('paused');
    const subSessionId = Array.from(sessions.keys()).find((id) => id.startsWith('sub_'));
    expect(sessions.get(subSessionId!)!.checkpoints.some((c) => c.label === 'subagent_interrupted')).toBe(true);
    // 兄弟支零感知。
    expect(siblingResult.success).toBe(true);
  });

  it('stop_branch abort：mode=abort 终停 → outcome stopped，支按 aborted 结算', async () => {
    const { store } = memoryStore();
    const orch = makeBranchOrchestrator(store);
    const stopme = orch.execute(branchToolCall('call_stopme', { prompt: 'STOPME long research' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const stop = await orch.execute({
      id: 'call_tool_sb', index: 0,
      function: { name: 'stop_branch', arguments: JSON.stringify({ call_id: 'call_stopme', mode: 'abort' }) },
    });
    expect(stop.success).toBe(true);
    expect(stop.outcome).toBe('stopped');
    expect(String(stop.result)).toContain('已停止');
    expect((await stopme).success).toBe(true);
  });

  it('不命中给诚实错误：缺 call_id / 未知 id 都回当前在飞清单让模型自纠', async () => {
    const { store } = memoryStore();
    const orch = makeBranchOrchestrator(store);
    const hanging = orch.execute(branchToolCall('call_live', { prompt: 'STOPME long research' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const missing = await orch.execute({
      id: 'call_sb1', index: 0,
      function: { name: 'stop_branch', arguments: '{}' },
    });
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('call_id is required');
    expect(missing.error).toContain('call_live'); // 在飞清单随错误给出

    const unknown = await orch.execute({
      id: 'call_sb2', index: 0,
      function: { name: 'stop_branch', arguments: JSON.stringify({ call_id: 'call_invented' }) },
    });
    expect(unknown.success).toBe(false);
    expect(unknown.error).toContain('No live branch with call_id=call_invented');
    expect(unknown.error).toContain('call_live');

    orch.abortBranch('call_live');
    await hanging;
  });
});
});

describe('SubagentOrchestrator branch events (第 2 期第四刀)', () => {
  it('emits a first-class branch_retrying receipt on a self-heal retry, without moving the state machine', async () => {
    // failurePolicy 的 retry/reflect 是子代理自己的自愈线：进程继续、状态机
    // 不动、父零感知——但用户必须看得见「它在自己纠错」而不是卡住。
    const seen: SubagentActivity[] = [];
    let turn = 0;
    const llm: LLMAdapter = {
      async *stream(): AsyncGenerator<LLMChunk, void, void> {
        turn++;
        if (turn === 1) {
          const tc = { id: 'call_boom', index: 0, function: { name: 'flaky_tool', arguments: '{}' } };
          yield { type: 'tool_call', index: 0, id: 'call_boom', name: 'flaky_tool', arguments: '{}' };
          yield { type: 'done', content: '', toolCalls: [tc] };
          return;
        }
        yield { type: 'done', content: 'recovered deliverable', toolCalls: [] };
      },
      async complete() { return { content: '', toolCalls: [] }; },
    };
    const flakyAdapter: ToolAdapter = {
      getTools: () => [{ name: 'flaky_tool', description: 'f', input_schema: {} }],
      getMetadata: () => ({ isWrite: false }),
      execute: async (tc: ToolCall): Promise<ToolResult> => ({
        id: tc.id, toolName: tc.function.name, success: false, error: 'transient 503', duration: 1,
      }),
    };
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: flakyAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      progress: { onState: (a) => seen.push(a) },
      failurePolicy: { decide: () => ({ kind: 'retry', hint: 'continue' }) },
    });
    orch.register(subagentDef('test_retry'));

    const result = await orch.execute(toolCall('test_retry', { prompt: 'x' }));
    expect(result.success).toBe(true);

    const retry = seen.find((a) => a.lifecycle === 'retrying');
    expect(retry).toBeDefined();
    expect(retry!.attempt).toBe(1);
    expect(String(retry!.retryCause)).toContain('503');
    // 自愈不迁移状态：重试之后照常跑完，不需要人工介入。
    expect(result.success).toBe(true);
  });
});

// ── P0-3（2026-09-30，两柱焊点）— 子代理记忆注入的装配面 ──
// 纯核（检索/分组/定容）在 subagentMemory.test.ts；这里锁三件装配事：
// 注入真的进了 spawn 出去的 system prompt、开关关掉逐字节回到无注入、
// 检索失败降级不挡委派。

/** Capturing LLM — records the system prompt each spawned engine run started with. */
class SystemPromptCapturingLLM implements LLMAdapter {
  readonly systemPrompts: string[] = [];
  async *stream(messages: Message[], _tools: ToolDefinition[], _signal?: AbortSignal): AsyncGenerator<LLMChunk, void, void> {
    this.systemPrompts.push(String(messages[0]?.content ?? ''));
    yield { type: 'content', content: 'research findings' };
    yield { type: 'done', content: 'research findings', toolCalls: [] };
  }
  async complete(): Promise<{ content: string; toolCalls: never[] }> {
    return { content: 'research findings', toolCalls: [] };
  }
}

function memoryEntry(id: string, type: 'procedure' | 'error_pattern', content: string): import('../../shared/types').MemoryEntry {
  return { id, type, content, timestamp: Date.now(), sessionId: 's', projectPath: '/ws' };
}

function delegationMemoryStore(entries: import('../../shared/types').MemoryEntry[]): import('../../shared/types').IMemoryStore {
  return {
    add: async () => 'x',
    search: async () => entries,
    list: () => entries,
    forget: async () => {},
    removeById: async () => false,
    decay: async () => {},
    recordHits: async () => {},
  };
}

describe('SubagentOrchestrator delegation memory (P0-3)', () => {
  const MEMORY = [memoryEntry('p1', 'procedure', 'proven playbook for this topic')];

  it('injects retrieved experience into the spawned engine system prompt and reports the entry ids', async () => {
    const llm = new SystemPromptCapturingLLM();
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      memory: delegationMemoryStore(MEMORY),
      memoryProjectPath: '/ws',
    });
    orch.register(subagentDef('test_researcher'));

    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    expect(result.success).toBe(true);
    expect(llm.systemPrompts[0]).toContain('<delegated_task_memory>');
    expect(llm.systemPrompts[0]).toContain('proven playbook for this topic');
    expect((result.result as SubagentResult).memoryInjected).toEqual(['p1']);
  });

  it('keeps the delegation prompt byte-identical when the evolution switch is off', async () => {
    const baselineLlm = new SystemPromptCapturingLLM();
    const baseline = new SubagentOrchestrator({
      llm: baselineLlm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
    });
    baseline.register(subagentDef('test_researcher'));
    await baseline.execute(toolCall('test_researcher', { prompt: 'research X' }));

    const offLlm = new SystemPromptCapturingLLM();
    const off = new SubagentOrchestrator({
      llm: offLlm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
      memory: delegationMemoryStore(MEMORY), // 库在场也没用 —— 开关压过一切
      memoryProjectPath: '/ws',
      evolutionEnabled: false,
    });
    off.register(subagentDef('test_researcher'));
    const result = await off.execute(toolCall('test_researcher', { prompt: 'research X' }));

    expect(offLlm.systemPrompts[0]).toBe(baselineLlm.systemPrompts[0]); // 逐字节一致
    expect(offLlm.systemPrompts[0]).not.toContain('<delegated_task_memory>');
    expect((result.result as SubagentResult).memoryInjected).toBeUndefined();
  });

  it('degrades to no injection when the memory search fails — the delegation still flies', async () => {
    const broken: import('../../shared/types').IMemoryStore = {
      ...delegationMemoryStore(MEMORY),
      search: async () => { throw new Error('store down'); },
    };
    const llm = new SystemPromptCapturingLLM();
    const orch = new SubagentOrchestrator({
      llm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
      memory: broken, memoryProjectPath: '/ws',
    });
    orch.register(subagentDef('test_researcher'));

    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    expect(result.success).toBe(true);
    expect(llm.systemPrompts[0]).not.toContain('<delegated_task_memory>');
    expect((result.result as SubagentResult).memoryInjected).toBeUndefined();
  });
});

// 铁律 4（人格轨道刀 2）：支线继承主线性格内核，不自带人格。角色 prompt 垫在
// 内核之后（同一性格、不同分工）；角色层 personaOverlays 只补能力，不改人格。
describe('SubagentOrchestrator 继承性格内核（铁律 4）', () => {
  it('spawn 出去的 system prompt 带性格内核，且排在角色 prompt 之前', async () => {
    const llm = new SystemPromptCapturingLLM();
    const orch = new SubagentOrchestrator({
      llm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
    });
    orch.register(subagentDef('test_researcher'));

    await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    const spawned = llm.systemPrompts[0]!;
    expect(spawned).toContain('<character_core>');
    for (const line of Object.values(VETERAN_FAST_LINES)) {
      expect(spawned).toContain(line);
    }
    expect(spawned.indexOf('<character_core>')).toBeLessThan(spawned.indexOf('You are test_researcher'));
  });

  it('与主对话同源：注入的就是激活内核的 core（不是第二份手抄）', () => {
    expect(DEFAULT_CHARACTER_PROFILE.core).toContain('<character_core>');
    expect(DEFAULT_CHARACTER_PROFILE.core).toContain(VETERAN_FAST_LINES.K10);
  });
});

// Skill 索引进子 agent（2026-11-12，渐进披露对齐 Anthropic Agent Skills）：
// skillsProvider 与主对话 assemble 同源，buildSkills 单一出典生成索引段；
// spawn 时实时解析；失败降级不注入；缺席 = 委派 prompt 逐字节不变。
describe('SubagentOrchestrator skill index injection (skillsProvider)', () => {
  const SKILLS = [
    { name: 'pdf', path: '/home/x/.pure/skills/pdf/SKILL.md', description: 'Process PDF documents', enabled: true },
    { name: 'hub-index', body: 'Inline hub skill instructions.', description: 'Hub skill description', enabled: true },
  ];

  it('spawn 的 systemPrompt 带渐进披露索引段，且排在角色 prompt 之前（内核之后）', async () => {
    const llm = new SystemPromptCapturingLLM();
    const orch = new SubagentOrchestrator({
      llm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
      skillsProvider: () => SKILLS,
    });
    orch.register(subagentDef('test_researcher'));

    await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    const spawned = llm.systemPrompts[0]!;
    // 单一出典：与主对话同一函数生成的头部指令
    expect(spawned).toContain('Installed skills (progressive disclosure)');
    // path 型索引行 + hub 索引行都在；两种正文都不进 system prompt。
    expect(spawned).toContain('<skill name="pdf" path="/home/x/.pure/skills/pdf/SKILL.md">');
    expect(spawned).toContain('<skill name="hub-index" source="hub">Hub skill description</skill>');
    expect(spawned).not.toContain('Inline hub skill instructions.');
    // 位置：内核 → skill 索引 → 角色 prompt（共享缓存前缀最大化）
    expect(spawned.indexOf('<character_core>')).toBeLessThan(spawned.indexOf('Installed skills'));
    expect(spawned.indexOf('Installed skills')).toBeLessThan(spawned.indexOf('You are test_researcher'));
  });

  it('skillsProvider 抛错降级为不注入，委派照飞（P0-3 同款纪律）', async () => {
    const llm = new SystemPromptCapturingLLM();
    const orch = new SubagentOrchestrator({
      llm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
      skillsProvider: () => { throw new Error('skill scan down'); },
    });
    orch.register(subagentDef('test_researcher'));

    const result = await orch.execute(toolCall('test_researcher', { prompt: 'research X' }));
    expect(result.success).toBe(true);
    expect(llm.systemPrompts[0]).not.toContain('Installed skills');
  });

  it('缺席（不传 skillsProvider）= 委派 prompt 与旧逐字节一致', async () => {
    const baselineLlm = new SystemPromptCapturingLLM();
    const baseline = new SubagentOrchestrator({
      llm: baselineLlm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
    });
    baseline.register(subagentDef('test_researcher'));
    await baseline.execute(toolCall('test_researcher', { prompt: 'research X' }));

    const nowLlm = new SystemPromptCapturingLLM();
    const now = new SubagentOrchestrator({
      llm: nowLlm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
    });
    now.register(subagentDef('test_researcher'));
    await now.execute(toolCall('test_researcher', { prompt: 'research X' }));

    expect(nowLlm.systemPrompts[0]).toBe(baselineLlm.systemPrompts[0]); // 逐字节一致
  });

  it('实时解析：每次 spawn 重新调 provider（同回合新装 skill 即见）', async () => {
    const llm = new SystemPromptCapturingLLM();
    let installed = false;
    const orch = new SubagentOrchestrator({
      llm, parentTools: stubAdapter, parentToolsDefs: [], defaultBudget: BUDGET,
      skillsProvider: () => (installed ? SKILLS : []),
    });
    orch.register(subagentDef('test_researcher'));

    await orch.execute(toolCall('test_researcher', { prompt: 'first run' }));
    expect(llm.systemPrompts[0]).not.toContain('Installed skills');
    installed = true;
    await orch.execute(toolCall('test_researcher', { prompt: 'second run after install' }));
    expect(llm.systemPrompts[1]).toContain('Installed skills (progressive disclosure)');
  });

  it('宿主接线在位（源级锁）：GUI 与 CLI 的 provider 都与各自主对话 skills 同源', () => {
    const chat = readFileSync(join(import.meta.dir, '../../ui/chat.ts'), 'utf8');
    // GUI：hub 索引型 + app skills，与 assemble 的 skills 字段同源。
    expect(chat).toContain('subagentSkillsProvider: async () => [');
    expect(chat).toContain('...(config.hubSkills ?? []),');
    expect(chat.split('subagentSkillsProvider').length - 1).toBe(1); // CodingAgent 透传只有一处
    const cli = readFileSync(join(import.meta.dir, '../../cliHarness.ts'), 'utf8');
    // CLI：hub 收窄四字段 + loadAppSkills，与 assembleCliPrompt 同源。
    expect(cli).toContain('skillsProvider: (): PromptSkill[] => [');
    expect(cli).toContain('...loadAppSkills()');
    // 单一出典：orchestrator 不手拼索引文本，只调 buildSkills。
    const src = readFileSync(join(import.meta.dir, '../SubagentOrchestrator.ts'), 'utf8');
    expect(src).toContain('buildSkills(await this.config.skillsProvider())');
    expect(src).not.toContain('Installed skills (progressive disclosure)');
  });
});

describe('SubagentOrchestrator probeResumeCheckpoint (第 2 期第三刀)', () => {
  it('misses on an empty store, hits with the archived turn count after a pause', async () => {
    const store = new MemoryStateStore();
    // 没存档：hit=false——收执必须明说「没找到存档，会重新跑」，不许预支断点。
    expect(SubagentOrchestrator.probeResumeCheckpoint(store, 'parentX', 'test_researcher', '{"prompt":"long research"}'))
      .toEqual({ hit: false, turns: 0 });
    // 无 store（会话恢复后缝可能空）：同样 miss，不炸——假 miss 风险的对岸
    // 也锁住：预检绝不依赖编排器实例（实例每回合重建，跨回合账挂不住）。
    expect(SubagentOrchestrator.probeResumeCheckpoint(undefined, 'parentX', 'test_researcher', '{"prompt":"long research"}'))
      .toEqual({ hit: false, turns: 0 });

    // 存档在：hit=true + 断点轮数——收执「从存档断点（第 N 轮）接上」的读数。
    const sid = SubagentOrchestrator.stableSessionId('parentX', 'test_researcher', { prompt: 'long research' });
    await store.saveCheckpoint(sid, {
      version: 1,
      label: 'subagent_interrupted',
      createdAt: Date.now(),
      state: { messages: [{ role: 'user', content: 'long research' }], turnCount: 9 },
    });
    expect(SubagentOrchestrator.probeResumeCheckpoint(store, 'parentX', 'test_researcher', '{"prompt":"long research"}'))
      .toEqual({ hit: true, turns: 9 });
    // 参数变了 = 另一支：稳定 sessionId 分叉，不误报命中。
    expect(SubagentOrchestrator.probeResumeCheckpoint(store, 'parentX', 'test_researcher', '{"prompt":"different task"}'))
      .toEqual({ hit: false, turns: 0 });
  });
});

// ── 自愈静默的活性凭证(2026-10-31「概率性子代理中断」根因刀)──
// 引擎自愈链(StreamResuming 重试 / ContextCompactRetry 压缩借道 / degrade
// 注入后续跑)的静默窗口没有 TokenDelta 可 kick watchdog——连续两三个静默
// 恢复循环累计超过 noProgressMs,watchdog 把「正在自愈」误判成 wedged 杀掉
// (红卡 "no progress for 5 minutes" + 部分产出抢救,即真机看到的「中断前
// 已产出的部分内容」)。行为窗口(首 token 90s 硬编码 + 退避真实 sleep)无法
// 在单测里快速构造,按契约测试风格锁事件循环的三处 kick 与播报。
describe('SubagentOrchestrator self-heal silence keeps the watchdog fed (source contracts)', () => {
  const src = readFileSync(new URL('../SubagentOrchestrator.ts', import.meta.url), 'utf8');

  it('StreamResuming kicks the watchdog and lights the card as retrying', () => {
    const branch = src.indexOf("event.type === 'StreamResuming'");
    expect(branch).toBeGreaterThan(-1);
    const body = src.slice(branch, branch + 900);
    expect(body).toContain('kickWatchdog()');
    expect(body).toContain("lifecycle: 'retrying'");
    expect(body).toContain('event.payload.attempt');
  });

  it('ContextCompactRetry kicks the watchdog (compaction round-trip is liveness)', () => {
    const branch = src.indexOf("event.type === 'ContextCompactRetry'");
    expect(branch).toBeGreaterThan(-1);
    const body = src.slice(branch, branch + 500);
    expect(body).toContain('kickWatchdog()');
    // 只在 start 播报亮灯;done 只 kick 不重复。
    expect(body).toContain("event.payload.stage === 'start'");
  });

  it('a degrade directive keeps the watchdog fed (the next THINK wait rides on it)', () => {
    const decision = src.indexOf("event.type === 'FailurePolicyDecision'");
    expect(decision).toBeGreaterThan(-1);
    const body = src.slice(decision, src.indexOf("event.type === 'SteerInjected'", decision));
    expect(body).toContain("action.kind === 'degrade'");
    const degrade = body.indexOf("action.kind === 'degrade'");
    expect(body.slice(degrade, degrade + 120)).toContain('kickWatchdog()');
  });
});

// ── 子 agent 的首块超时压缩救援（2026-11-20）──
// 引擎层的救援只在 ctx.contextEngine 存在时生效，而编排器此前没有接线，
// 委派分支在大 brief 下只能原样重发。行为窗口由 90s 首块硬编码决定，单测
// 无法快速构造，按本文件的契约测试风格锁接线与边界。
describe('SubagentOrchestrator context-engine wiring (source contracts)', () => {
  const src = readFileSync(new URL('../SubagentOrchestrator.ts', import.meta.url), 'utf8');

  it('gives each subagent a compact-only port built from its own budget', () => {
    expect(src).toContain("import { ContextEngine } from '../harness/ContextEngine';");
    expect(src).toContain("const subagentCompactorPort: NonNullable<EngineContext['contextEngine']> = {");
    expect(src).toContain('compact: (messages, options) => subagentCompactor.compact(messages, options),');
    expect(src).toContain('maxTokens: subagentContextBudget.maxTotalTokens,');
    expect(src).toContain('contextEngine: subagentCompactorPort,');
    // 只借超时救援：主动压缩仍归父宿主，别把 needsCompaction 一起接进来。
    expect(src).not.toContain('contextEngine: subagentCompactor,');
  });
});

// ── 断点键不随控制参数漂移（2026-12-02）──
// budget / detach 改的是这一支怎么跑，不是它跑什么。它们进哈希后，同一任务
// 换预算或换前后台就找不到原存档，续跑会静默从头跑；任务正文变了仍旧换代。
describe('stableSessionId control args', () => {
  it('does not let budget/detach fork the checkpoint key, but task text still does', () => {
    const base = { prompt: 'long research' };
    const id = SubagentOrchestrator.stableSessionId('parent', 'test_researcher', base);
    expect(SubagentOrchestrator.stableSessionId('parent', 'test_researcher', { ...base, budget: { maxTurns: 2 } })).toBe(id);
    expect(SubagentOrchestrator.stableSessionId('parent', 'test_researcher', { ...base, detach: false })).toBe(id);
    expect(SubagentOrchestrator.stableSessionId('parent', 'test_researcher', { prompt: 'other research' })).not.toBe(id);
  });
});
