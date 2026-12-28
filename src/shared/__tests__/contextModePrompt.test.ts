// src/shared/__tests__/contextModePrompt.test.ts
// 轻聊档 prompt 装配：人物核心保留，编码协议/工具 schema/技能/环境事实全部
// 不进；固定成本必须远低于全量编码上下文。

import { describe, expect, it } from 'bun:test';
import { PromptAssembler } from '../PromptAssembler';
import { DYNAMIC_CAPABILITY_TOOL_DEFS } from '../dynamicCapabilityTools';
import { BUILT_IN_TOOL_DEFS } from '../toolDefs';

const assembler = new PromptAssembler();

describe('PromptAssembler — contextMode=chat 轻聊档', () => {
  it('只保留模型身份与极简短人格/轻聊规则，固定成本远低于全量档', () => {
    const full = assembler.assemble({
      surface: 'gui',
      capabilities: 'Workspace: /repo (git)',
      modelIdentity: { provider: 'deepseek-openai', model: 'deepseek-v4-flash' },
      environment: 'Environment: macOS 14.5 · workspace: /repo (git)',
      toolDefinitions: [...BUILT_IN_TOOL_DEFS, ...DYNAMIC_CAPABILITY_TOOL_DEFS],
      skills: [{ name: 'agent-desktop', description: 'Operate desktop apps', body: 'body', enabled: true }],
      mode: 'yolo',
    }, 'hello');
    const chat = assembler.assemble({
      surface: 'gui',
      capabilities: 'Workspace: /repo (git)',
      contextMode: 'chat',
      modelIdentity: { provider: 'deepseek-openai', model: 'deepseek-v4-flash' },
      environment: 'Environment: macOS 14.5 · workspace: /repo (git)',
      toolDefinitions: [],
      skills: [{ name: 'agent-desktop', description: 'Operate desktop apps', body: 'body', enabled: true }],
      mode: 'yolo',
    }, 'hello');

    expect(chat.systemPrompt).toContain('<model_identity>');
    expect(chat.systemPrompt).toContain('<chat_mode>');
    expect(chat.systemPrompt).toContain('<switch_to_task/>');
    expect(chat.systemPrompt).not.toContain('say so briefly and ask the user to resend');
    // 人格核心可以动：轻聊档省掉完整人格投影（≈920 token），由极简短人格说明兜底。
    expect(chat.systemPrompt).not.toContain('<character_core>');
    expect(chat.systemPrompt).not.toContain('<character_expression>');
    expect(chat.systemPrompt).not.toContain('<operating_principles>');
    expect(chat.systemPrompt).not.toContain('<capabilities>');
    expect(chat.systemPrompt).not.toContain('<skills');
    expect(chat.systemPrompt).not.toContain('<environment>');
    expect(chat.systemPrompt).not.toContain('Tool-calling rules');
    expect(chat.systemPrompt).not.toContain('Insertion');
    expect(chat.budget.estimatedToolTokens).toBe(0);
    expect(chat.budget.estimatedInputTokens).toBeLessThan(500);
    expect(full.budget.estimatedInputTokens).toBeGreaterThan(8_000);
    expect(chat.budget.estimatedInputTokens * 5).toBeLessThan(full.budget.estimatedInputTokens);
  });

  it('不传 contextMode 时保持原全量装配（缺省 work）', () => {
    const prompt = assembler.buildSystemPrompt({
      surface: 'cli',
      capabilities: 'capabilities',
      toolDefinitions: [...BUILT_IN_TOOL_DEFS],
    });
    expect(prompt).toContain('<operating_principles>');
    expect(prompt).not.toContain('<chat_mode>');
  });
});
