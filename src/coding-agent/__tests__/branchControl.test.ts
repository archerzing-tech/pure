// B-P1 分支控制面：steer_branch（模型改向）+ 委派预算入参（向下钳制）。
// 单独成文件：这两条都是 2026-12 新增的模型可见面，断言要能一眼看出
// 「什么在模型清单里、什么被宿主拒掉、什么被钳制后回告」。

import { describe, expect, it } from 'bun:test';
import {
  STEER_BRANCH_TOOL_NAME,
  SubagentOrchestrator,
  clampDelegationBudget,
  deriveSubagentBudget,
} from '../SubagentOrchestrator';
import { Tags } from '../ToolRegistry';
import type { BudgetConfig, LLMAdapter, LLMChunk, Message, ToolCall, ToolDefinition } from '../../shared/types';
import type { SteerTarget } from '../../shared/steerTargeting';
import type { SubagentDefinition, SubagentResult } from '../types';

const BUDGET: BudgetConfig = {
  maxTurns: 5,
  maxTotalTokens: 10_000,
  maxExecutionTime: 60_000,
  warningThreshold: 0.8,
  graceTurns: 1,
};

const stubAdapter = {
  getTools: () => [] as ToolDefinition[],
  getMetadata: () => undefined,
  execute: async (tc: ToolCall) => ({ id: tc.id, toolName: tc.function.name, success: false, error: 'stub', duration: 0 }),
};

function def(name = 'test_researcher'): SubagentDefinition {
  return {
    name,
    description: `Test subagent ${name}`,
    input_schema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
    tags: [Tags.AGENT, Tags.READ],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => `You are ${name}. Task: ${String(input.prompt ?? '')}`,
    defaultTimeoutMs: 5_000,
  };
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, index: 0, function: { name, arguments: JSON.stringify(args) } };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 一直挂着等被叫停的 llm：让 branchView 里真的有一支在飞。 */
function hangingLlm(): LLMAdapter {
  return {
    stream: async function* (_messages: Message[], _tools: ToolDefinition[], signal?: AbortSignal): AsyncGenerator<LLMChunk, void, void> {
      while (!signal?.aborted) await sleep(1);
      throw new Error('aborted');
    },
    complete: async () => ({ content: '', toolCalls: [] }),
  };
}

function quickLlm(text = 'branch findings'): LLMAdapter {
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      yield { type: 'content', content: text };
    },
    complete: async () => ({ content: text, toolCalls: [] }),
  };
}

describe('clampDelegationBudget（纯函数）', () => {
  const base = deriveSubagentBudget(BUDGET);

  it('未请求预算：原样返回基准，零回告', () => {
    const out = clampDelegationBudget(base, undefined);
    expect(out.budget).toEqual(base);
    expect(out.notes).toEqual([]);
    expect(out.invalid).toBeUndefined();
  });

  it('在硬上限内：按请求调低，不产生回告', () => {
    const out = clampDelegationBudget(base, { maxTurns: 2, maxTokens: 3_000, maxWallMs: 20_000 });
    expect(out.budget.maxTurns).toBe(2);
    expect(out.budget.maxTotalTokens).toBe(3_000);
    expect(out.budget.maxExecutionTime).toBe(20_000);
    expect(out.budget.hardMaxTime).toBe(20_000);
    expect(out.notes).toEqual([]);
  });

  it('超过宿主上限：只向下钳制，并逐项回告请求值与钳制值', () => {
    const out = clampDelegationBudget(base, { maxTurns: 99, maxTokens: 500_000, maxWallMs: 9_999_999 });
    expect(out.budget.maxTurns).toBe(base.maxTurns);
    expect(out.budget.maxTotalTokens).toBe(base.maxTotalTokens);
    expect(out.budget.maxExecutionTime).toBe(base.maxExecutionTime);
    expect(out.notes).toHaveLength(3);
    expect(out.notes[0]).toContain('maxTurns');
    expect(out.notes[0]).toContain('clamped');
    expect(out.notes[1]).toContain('500k → clamped 10k');
    expect(out.notes[1]).toContain('host ceiling');
  });

  it('非法请求：诚实拒绝，不静默改成默认值', () => {
    expect(clampDelegationBudget(base, 'high').invalid).toContain('budget 必须是对象');
    expect(clampDelegationBudget(base, [1]).invalid).toContain('budget 必须是对象');
    expect(clampDelegationBudget(base, { maxTurns: 0 }).invalid).toContain('必须是正数');
    expect(clampDelegationBudget(base, { maxTokens: -5 }).invalid).toContain('必须是正数');
    expect(clampDelegationBudget(base, { maxWallMs: 'soon' }).invalid).toContain('必须是正数');
  });

  it('不改入参', () => {
    const snapshot = JSON.parse(JSON.stringify(base));
    clampDelegationBudget(base, { maxTurns: 2 });
    expect(base).toEqual(snapshot);
  });
});

describe('委派预算接线', () => {
  function makeOrch(llm: LLMAdapter = quickLlm()) {
    const orch = new SubagentOrchestrator({
      llm,
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
    });
    orch.register(def());
    return orch;
  }

  it('所有委派工具的 schema 都带 budget（集中注入，不污染角色定义）', () => {
    const tools = makeOrch().getTools();
    const schema = tools[0].input_schema as { properties?: Record<string, unknown> };
    expect(schema.properties?.budget).toBeDefined();
  });

  it('钳制回告随结果回给模型', async () => {
    const orch = makeOrch();
    const res = await orch.execute(toolCall('call_budget', 'test_researcher', {
      prompt: 'do it',
      budget: { maxTokens: 500_000 },
    }));
    expect(res.success).toBe(true);
    const sub = res.result as SubagentResult;
    expect(sub.budget).toContain('500k → clamped 10k');
  });

  it('未触发钳制时结果形状不变（不凭空多 budget 字段）', async () => {
    const orch = makeOrch();
    const res = await orch.execute(toolCall('call_budget2', 'test_researcher', {
      prompt: 'do it',
      budget: { maxTurns: 2 },
    }));
    expect((res.result as SubagentResult).budget).toBeUndefined();
  });

  it('非法预算在派工前被拒：不建账、不返回 success', async () => {
    const orch = makeOrch();
    const res = await orch.execute(toolCall('call_budget3', 'test_researcher', {
      prompt: 'do it',
      budget: { maxTurns: -1 },
    }));
    expect(res.success).toBe(false);
    expect(String(res.error)).toContain('必须是正数');
    expect(orch.branchView()).toHaveLength(0);
  });
});

describe('steer_branch（模型改向）', () => {
  function makeOrch(opts: {
    enqueueSteer?: (target: SteerTarget, message: Message) => void;
    pendingUser?: boolean;
  } = {}) {
    const orch = new SubagentOrchestrator({
      llm: hangingLlm(),
      parentTools: stubAdapter,
      parentToolsDefs: [],
      defaultBudget: BUDGET,
      enqueueSteer: opts.enqueueSteer,
      hasPendingUserSteer: opts.pendingUser ? () => true : undefined,
    });
    orch.register(def());
    return orch;
  }

  async function withLiveBranch<T>(orch: SubagentOrchestrator, fn: (callId: string) => Promise<T>): Promise<T> {
    const running = orch.execute(toolCall('call_live', 'test_researcher', { prompt: 'long task' }));
    try {
      await sleep(20);
      expect(orch.branchView().some((b) => b.callId === 'call_live' && b.state === 'running')).toBe(true);
      return await fn('call_live');
    } finally {
      orch.abortBranch('call_live');
      await running.catch(() => undefined);
    }
  }

  it('没有投递通路时不进模型清单（只有 stop_branch）', async () => {
    const orch = makeOrch();
    await withLiveBranch(orch, async () => {
      const names = orch.branchControlToolDefs().map((t) => t.name);
      expect(names).toContain('stop_branch');
      expect(names).not.toContain(STEER_BRANCH_TOOL_NAME);
    });
  });

  it('有在飞支 + 投递通路：steer_branch 进清单；无支时零噪音', async () => {
    const orch = makeOrch({ enqueueSteer: () => {} });
    expect(orch.branchControlToolDefs()).toHaveLength(0);
    await withLiveBranch(orch, async () => {
      expect(orch.branchControlToolDefs().map((t) => t.name)).toContain(STEER_BRANCH_TOOL_NAME);
    });
  });

  it('定向投递：只点名那一支，消息是 internal user（不重启分支）', async () => {
    const sent: Array<{ target: SteerTarget; message: Message }> = [];
    const orch = makeOrch({ enqueueSteer: (target, message) => { sent.push({ target, message }); } });
    await withLiveBranch(orch, async (callId) => {
      const res = await orch.execute(toolCall('call_steer', STEER_BRANCH_TOOL_NAME, {
        call_id: callId,
        instruction: 'switch to the API module',
        reason: 'user asked for API first',
      }));
      expect(res.success).toBe(true);
      expect(String(res.result)).toContain('不重启');
      expect(sent).toHaveLength(1);
      expect(sent[0].target).toEqual({ branchCallId: callId, branchName: 'test_researcher' });
      expect(sent[0].message.internal).toBe(true);
      expect(sent[0].message.role).toBe('user');
      expect(String(sent[0].message.content)).toContain('switch to the API module');
      expect(String(sent[0].message.content)).toContain('do not restart');
    });
  });

  it('用户插话优先：该支已有待消费的用户消息时拒绝模型改向', async () => {
    let enqueued = 0;
    const orch = makeOrch({ enqueueSteer: () => { enqueued++; }, pendingUser: true });
    await withLiveBranch(orch, async (callId) => {
      const res = await orch.execute(toolCall('call_steer2', STEER_BRANCH_TOOL_NAME, {
        call_id: callId,
        instruction: 'go left',
      }));
      expect(res.success).toBe(false);
      expect(String(res.error)).toContain("the user's words win");
      expect(enqueued).toBe(0);
    });
  });

  it('call_id 不命中：诚实错误 + 当前在飞清单', async () => {
    const orch = makeOrch({ enqueueSteer: () => {} });
    await withLiveBranch(orch, async () => {
      const res = await orch.execute(toolCall('call_steer3', STEER_BRANCH_TOOL_NAME, {
        call_id: 'call_nope',
        instruction: 'go left',
      }));
      expect(res.success).toBe(false);
      expect(String(res.error)).toContain('call_nope');
      expect(String(res.error)).toContain('call_live');
    });
  });

  it('宿主没有转向通路：直连 execute 也诚实拒绝', async () => {
    const orch = makeOrch();
    await withLiveBranch(orch, async (callId) => {
      const res = await orch.execute(toolCall('call_steer4', STEER_BRANCH_TOOL_NAME, {
        call_id: callId,
        instruction: 'go left',
      }));
      expect(res.success).toBe(false);
      expect(String(res.error)).toContain('no steering channel');
    });
  });

  it('入队成功但分支先收工：结算体如实说明改向没被读到', async () => {
    const orch = makeOrch({ enqueueSteer: () => {} });
    const running = orch.execute(toolCall('call_unread', 'test_researcher', { prompt: 'long task' }));
    await sleep(20);
    const steer = await orch.execute(toolCall('call_unread_steer', STEER_BRANCH_TOOL_NAME, {
      call_id: 'call_unread',
      instruction: 'go left',
    }));
    // 入队这一刻只能承诺「排进队列」，不能先说「已送达」。
    expect(steer.success).toBe(true);
    expect(String(steer.result)).toContain('排入');
    orch.abortBranch('call_unread');
    const settled = await running;
    expect(String((settled.result as { reason?: string }).reason)).toContain('steer not delivered');
  });
});
