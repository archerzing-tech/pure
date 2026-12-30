// src/ui/__tests__/contextModeWiring.test.ts
// 智能上下文切换接线锚定：GUI/CLI 必须真的按档位切换工具、prompt、历史与窗口。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const chat = read('../chat.ts');
const cliRepl = read('../../cliRepl.ts');
const harness = read('../../harness/Harness.ts');
const codingAgent = read('../../coding-agent/CodingAgent.ts');
const assembler = read('../../shared/PromptAssembler.ts');

describe('智能上下文切换接线', () => {
  it('GUI chat.ts：按档位切工具/prompt/历史/窗口，轻聊跳过重活与后台压缩', () => {
    expect(chat).toContain('resolveContextMode({');
    expect(chat).toContain('const chatTurn = contextDecision.mode === \'chat\';');
    // P1-4 中间态出口：chat 档标记升级后用任务档重跑同一句，宿主不要求重发。
    expect(chat).toContain('new ChatTaskEscalationFilter()');
    expect(chat).toContain("mode: 'work' as const, reason: 'chat-escalation'");
    expect(chat).toContain('forceWork: true');
    expect(chat).toContain('const contextBudgetCapTokens = contextBudgetForMode(contextDecision.mode, availableInputTokens);');
    expect(chat).toContain('toolsDefs: chatTurn ? [] : effectiveWorkspace ? undefined : [');
    expect(chat).toContain('contextMode: contextDecision.mode,');
    expect(chat).toContain('contextModeReason: contextDecision.reason,');
    expect(chat).toContain('toolProfile: contextDecision.toolProfile,');
    expect(chat).toContain('filterToolsForProfile(');
    expect(chat).toContain('contextBudgetCapTokens,');
    expect(chat).toContain("contextMode: 'chat',");
    expect(chat).toContain("contextMode: 'work',");
    expect(chat).toContain('projectHistoryForChat(this.messages, CHAT_HISTORY_BUDGET_TOKENS)');
    expect(chat).toMatch(/if \(!chatTurn && !liveTurn\) this\.preCompactInBackground\(/);
    expect(chat).toContain("const maxTokens = contextBudgetForMode('work', available);");
  });

  it('CLI cliRepl.ts：每回合 setContextMode，chat 早退不读惯例/不起探针，历史投影', () => {
    expect(cliRepl).toContain('harness.setContextMode(contextMode, contextBudgetForMode(contextMode, availableInputTokens));');
    expect(cliRepl).toContain('harness.setContextModeReason(contextModeReason);');
    expect(cliRepl).toContain('harness.setToolProfile(toolProfile);');
    expect(cliRepl).toContain('filterToolsForProfile(toolsDefs, toolProfile)');
    expect(cliRepl).toContain("contextModeReason = 'chat-escalation';");
    expect(cliRepl).toContain('ChatTaskEscalationFilter');
    expect(cliRepl).toContain("if (contextMode === 'chat' && result.escalated && !escalationRetried)");
    expect(cliRepl).toContain("if (contextMode === 'chat') {");
    expect(cliRepl).toContain("contextMode: 'chat',");
    expect(cliRepl).toContain('projectHistoryForChat(messages, CHAT_HISTORY_BUDGET_TOKENS)');
    expect(cliRepl).toContain("needsDeliveryGate = contextMode !== 'chat' && toolProfile !== 'live' && !!tools && workflow.needsDeliveryGate;");
    expect(cliRepl).toContain("if (contextMode !== 'chat') {");
  });

  it('Harness/CodingAgent/PromptAssembler：档位能力收口与封顶透传', () => {
    expect(harness).toContain('setContextMode(mode: ContextMode, budgetCapTokens?: number): void');
    expect(harness).toContain('setContextModeReason(reason: string | undefined): void');
    expect(harness).toContain('setToolProfile(profile: ToolProfile | undefined): void');
    expect(harness).toContain('filterToolsForProfile(rawDefs, this.toolProfile)');
    expect(harness).toContain("if (this.contextMode === 'chat') return [];");
    expect(harness).toContain('contextEngine.setBudgetCap?.(cap);');
    expect(harness).toContain('composeChatMemorySummary');
    expect(codingAgent).toContain('maxTokensCap: config.contextBudgetCapTokens,');
    expect(codingAgent).toContain("config.contextMode === 'chat' ? [] : this.toolRegistry.getTools()");
    expect(codingAgent).toContain('contextBudgetCapTokens: config.contextBudgetCapTokens,');
    expect(assembler).toContain("if (context.contextMode === 'chat') {");
    expect(assembler).toContain('CHAT_MODE_PROMPT');
  });
});
