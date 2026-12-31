// src/harness/__tests__/HarnessContextMode.test.ts
// 智能上下文切换的引擎侧接线：chat 档零工具、不检索/注入记忆；切回 work
// 解冻 system prompt 并恢复工具与记忆；窗口封顶不被 provider 反推上限抬起。

import { describe, expect, it } from 'bun:test';
import { Harness } from '../Harness';
import { ContextEngine, estimateTokens } from '../ContextEngine';
import { PromptObservability, type AgentRunObservation } from '../../shared/promptObservability';
import { createDefaultHarnessConfig } from '../../coding-agent/defaultHarnessConfig';
import type {
  BudgetConfig,
  IMemoryStore,
  LLMAdapter,
  LLMChunk,
  MemoryEntry,
  Message,
  ToolDefinition,
} from '../../shared/types';

const BUDGET: BudgetConfig = {
  maxTurns: 10,
  maxTotalTokens: 200_000,
  maxExecutionTime: 600_000,
  warningThreshold: 0.8,
  graceTurns: 3,
};

const READ_TOOL: ToolDefinition = {
  name: 'read_file',
  description: 'read a file',
  input_schema: { type: 'object', properties: {}, required: [] },
};

const TOOLS = {
  getTools: () => [READ_TOOL],
  getMetadata: () => ({ isWrite: false }),
  execute: async () => ({ id: 'x', toolName: 'read_file', result: 'ok', success: true, duration: 1 }),
};

class FakeMemoryStore implements IMemoryStore {
  entries: MemoryEntry[] = [];
  searchCalls = 0;
  async add(entry: Omit<MemoryEntry, 'id'>): Promise<string> {
    const id = `m${this.entries.length}`;
    this.entries.push({ ...entry, id, decayScore: 1 });
    return id;
  }
  async search(): Promise<MemoryEntry[]> {
    this.searchCalls++;
    return this.entries;
  }
  async forget(): Promise<void> {}
  async removeById(): Promise<boolean> { return false; }
  async decay(): Promise<void> {}
  async recordHits(): Promise<void> {}
  list(): MemoryEntry[] { return this.entries; }
}

function recordingLLM(): LLMAdapter & { calls: Array<{ messages: Message[]; tools: ToolDefinition[] }> } {
  const calls: Array<{ messages: Message[]; tools: ToolDefinition[] }> = [];
  return {
    calls,
    stream: async function* (messages: Message[], tools: ToolDefinition[] = []): AsyncGenerator<LLMChunk, void, void> {
      calls.push({ messages: messages.map(m => ({ ...m })), tools });
      yield { type: 'content', content: 'ok' };
      yield { type: 'done', content: 'ok', toolCalls: [] };
    },
    complete: async () => ({ content: 'ok', toolCalls: [] }),
  };
}

async function drain(gen: AsyncGenerator<unknown, void, void>): Promise<void> {
  for await (const _ of gen) { /* drain */ }
}

describe('Harness 智能上下文档位', () => {
  it('chat 档：零工具、只注入极短偏好摘要（<chat_memory>），不注入 <session_memory>', async () => {
    const memory = new FakeMemoryStore();
    await memory.add({
      type: 'user_preference',
      content: 'User prefers TypeScript',
      timestamp: Date.now(),
      sessionId: 'old',
      projectPath: '/ws',
    });
    const llm = recordingLLM();
    const harness = new Harness({
      sessionId: 's-chat',
      llm,
      tools: TOOLS,
      toolsDefs: [READ_TOOL],
      budget: BUDGET,
      memory,
      projectPath: '/ws',
      contextMode: 'chat',
      contextBudgetCapTokens: 8_000,
    });
    await drain(harness.run('CHAT SYS', 'hello'));

    expect(llm.calls.length).toBe(1);
    expect(llm.calls[0].tools).toEqual([]);
    const [system, user] = llm.calls[0].messages;
    expect(system.content).toBe('CHAT SYS');
    expect(user.content).toContain('<chat_memory>');
    expect(user.content).toContain('User prefers TypeScript');
    expect(user.content).not.toContain('<session_memory>');
    expect(user.content.length).toBeLessThan(400);
  });

  it('实时问答档（toolProfile=live）：只暴露联网/追问/呈现工具，不注入完整 <session_memory>', async () => {
    const memory = new FakeMemoryStore();
    await memory.add({
      type: 'user_preference',
      content: 'User prefers TypeScript',
      timestamp: Date.now(),
      sessionId: 'old',
      projectPath: '/ws',
    });
    await memory.add({
      type: 'error_pattern',
      content: 'Known error pattern that should not ride a live turn',
      timestamp: Date.now(),
      sessionId: 'old',
      projectPath: '/ws',
    });
    const llm = recordingLLM();
    const webTool: ToolDefinition = {
      name: 'web_search',
      description: 'search the web',
      input_schema: { type: 'object', properties: {}, required: [] },
    };
    const askTool: ToolDefinition = {
      name: 'ask_user',
      description: 'ask the user',
      input_schema: { type: 'object', properties: {}, required: [] },
    };
    const harness = new Harness({
      sessionId: 's-live',
      llm,
      tools: TOOLS,
      toolsDefs: [READ_TOOL, webTool, askTool],
      budget: BUDGET,
      memory,
      projectPath: '/ws',
      contextMode: 'work',
      contextModeReason: 'work-cue',
      toolProfile: 'live',
    });
    await drain(harness.run('WORK SYS', '今天天气如何'));

    expect(llm.calls.length).toBe(1);
    // live 档会补回 deferred 的联网工具（web_public_api / researcher_*），
    // 仍不含文件/命令等工程工具。
    expect(llm.calls[0].tools.map(t => t.name)).toEqual([
      'web_search', 'ask_user', 'researcher_web', 'researcher_docs', 'web_fetch', 'presentation_guide', 'web_public_api',
    ]);
    const [system, user] = llm.calls[0].messages;
    expect(system.content).toBe('WORK SYS');
    expect(user.content).toContain('<chat_memory>');
    expect(user.content).not.toContain('<session_memory>');
  });

  it('极短偏好摘要最多两条、每条截短、合计 ≤240 字符', async () => {
    const memory = new FakeMemoryStore();
    for (const content of ['偏好一 '.repeat(80), '偏好二 '.repeat(80), '偏好三']) {
      await memory.add({
        type: 'user_preference',
        content,
        timestamp: Date.now(),
        sessionId: 'old',
        projectPath: '/ws',
      });
    }
    const llm = recordingLLM();
    const harness = new Harness({
      sessionId: 's-brief',
      llm,
      toolsDefs: [],
      budget: BUDGET,
      memory,
      projectPath: '/ws',
      contextMode: 'chat',
    });
    await drain(harness.run('CHAT SYS', 'hello'));
    const user = llm.calls[0].messages.find(m => m.role === 'user')!;
    const block = user.content.slice(user.content.indexOf('<chat_memory>'), user.content.indexOf('</chat_memory>'));
    expect(block).toContain('偏好一');
    expect(block).not.toContain('偏好三');
    const bulletChars = block.split('\n').filter(l => l.startsWith('- ')).reduce((sum, l) => sum + l.length - 2, 0);
    expect(bulletChars).toBeLessThanOrEqual(240);
  });

  it('同一会话切回 work：解冻系统提示词，恢复工具面与记忆注入', async () => {
    const memory = new FakeMemoryStore();
    await memory.add({
      type: 'user_preference',
      content: 'User prefers TypeScript',
      timestamp: Date.now(),
      sessionId: 'old',
      projectPath: '/ws',
    });
    const llm = recordingLLM();
    const harness = new Harness({
      sessionId: 's-switch',
      llm,
      tools: TOOLS,
      toolsDefs: [READ_TOOL],
      budget: BUDGET,
      memory,
      projectPath: '/ws',
      contextMode: 'chat',
      contextBudgetCapTokens: 8_000,
    });
    await drain(harness.run('CHAT SYS', 'hello'));
    harness.setContextMode('work', 96_000);
    const history: Message[] = [
      { role: 'system', content: 'CHAT SYS' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '你好' },
    ];
    await drain(harness.continueTurn('WORK SYS', history, '帮我做一个记账应用'));

    // 轻聊首轮查一次极短摘要；切回 work 因历史只有 <chat_memory>（不是
    // <session_memory>）仍会重新检索并注入完整记忆块。
    expect(memory.searchCalls).toBe(2);
    const workCall = llm.calls[1];
    expect(workCall.messages[0].content).toContain('WORK SYS');
    expect(workCall.messages[0].content).not.toBe('CHAT SYS');
    const newUser = workCall.messages.filter(m => m.role === 'user').at(-1)!;
    expect(newUser.content).toContain('<session_memory>');
    expect(newUser.content).toContain('User prefers TypeScript');
    expect(workCall.tools.map(t => t.name)).toEqual(['read_file']);
  });

  it('provider 反推的真实上限也被档位封顶夹住', () => {
    const engine = new ContextEngine({ maxMessages: 20, maxTokens: 1_000_000 });
    engine.setBudgetCap(96_000);
    engine.configureBudget(1_000_000);
    expect(engine.inputWindowTokens()).toBe(96_000);
    // AgentLoopEngine 从报文学到 900k 真实上限时不能把封顶抬回 1M。
    engine.configureBudget(900_000);
    expect(engine.inputWindowTokens()).toBe(96_000);
    // 更小的真实上限仍然生效。
    engine.configureBudget(30_000);
    expect(engine.inputWindowTokens()).toBe(30_000);
  });

  it('任务档 96k 封顶让摘要+滑动窗口在 ~82k 触发，而不是等 1M 窗口的 85 万', async () => {
    const summaryLlm: LLMAdapter = {
      stream: async function* () { yield { type: 'done' as const, content: '', toolCalls: [] }; },
      complete: async () => ({ content: 'SUMMARY OF EVICTED WORK', toolCalls: [] }),
    };
    const buildLongHistory = (): Message[] => {
      const messages: Message[] = [{ role: 'user', content: '继续完成项目' }];
      // 用不可被 L1 微压缩清空的 assistant 正文撑到 85% 线之上，逼出真正的
      // 驱逐 + L2 摘要 + 滑动窗口。
      for (let i = 0; i < 22; i++) {
        messages.push({ role: 'assistant', content: `阶段 ${i} 记录：${'工'.repeat(4_000)}` });
      }
      messages.push({ role: 'user', content: '继续下一步' });
      return messages;
    };
    const messages = buildLongHistory();
    const estimated = estimateTokens(messages);
    // 构造在 96k 窗口 85% 线（≈82k）之上、但在 1M 窗口 85% 线（85 万）之下。
    expect(estimated).toBeGreaterThan(82_000);
    expect(estimated).toBeLessThan(200_000);

    const uncapped = new ContextEngine({ maxMessages: 1000, maxTokens: 1_000_000, llm: summaryLlm });
    uncapped.configureBudget(1_000_000);
    expect(uncapped.suggestCompaction(messages).action).toBe('none');

    const capped = new ContextEngine({ maxMessages: 1000, maxTokens: 1_000_000, llm: summaryLlm });
    capped.setBudgetCap(96_000);
    capped.configureBudget(1_000_000);
    const schedule = capped.suggestCompaction(messages);
    expect(schedule.action).toBe('compact-now');
    const compacted = await capped.compactBeforeSend(messages, schedule);
    // P2-2 起发送前压缩默认把 L2 摘要放后台：当轮不阻塞，下轮落位。
    expect(compacted.summaryPending).toBe(true);
    expect(compacted.evictedMessages).toBeGreaterThan(0);
    expect(compacted.estimatedTokens).toBeLessThanOrEqual(96_000);
    await capped.waitForPendingSummary();
    const next = await capped.trim(compacted.messages);
    expect(next.some(m => m.content?.includes('SUMMARY OF EVICTED WORK'))).toBe(true);
  });

  it('agent_run 记录本回合档位与判定 reason（CLI setContextModeReason 路径）', async () => {
    const llm = recordingLLM();
    const observability = new PromptObservability();
    const harness = new Harness({
      sessionId: 's-obs-mode',
      llm,
      toolsDefs: [],
      budget: BUDGET,
      contextMode: 'chat',
      contextModeReason: 'light-chat',
      observability,
    });
    await drain(harness.run('CHAT SYS', 'hello'));
    harness.setContextMode('work', 96_000);
    harness.setContextModeReason('work-cue');
    await drain(harness.run('WORK SYS', '修复登录'));
    const runs = observability.records().filter((r): r is AgentRunObservation => r.type === 'agent_run');
    expect(runs.map((r) => [r.contextMode, r.contextModeReason])).toEqual([
      ['chat', 'light-chat'],
      ['work', 'work-cue'],
    ]);
    // P1-2：每回合落稳定前缀指纹；chat→work 切换时稳定前缀必然断裂。
    expect(runs[0]!.prefix?.systemHash).toMatch(/^[0-9a-f]{8}$/);
    expect(runs[1]!.prefix?.systemHash).toMatch(/^[0-9a-f]{8}$/);
    expect(runs[0]!.prefix?.stableHash).not.toBe(runs[1]!.prefix?.stableHash);
    expect(runs[0]!.prefix?.toolCount).toBe(0);
    expect(runs[1]!.prefix?.toolCount).toBe(0);
  });

  it('默认 Harness 工厂支持 maxTokensCap', () => {
    const llm: LLMAdapter = {
      stream: async function* () { yield { type: 'done' as const, content: '', toolCalls: [] }; },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const plumbing = createDefaultHarnessConfig({
      llm,
      promptBudget: { contextWindowTokens: 1_000_000, outputReserveTokens: 0, safetyMarginTokens: 0 },
      toolsProvider: () => [],
      maxTokensCap: 96_000,
    });
    expect(plumbing.contextEngine.inputWindowTokens()).toBe(96_000);
  });
});
