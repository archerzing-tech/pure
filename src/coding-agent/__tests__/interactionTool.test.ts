// src/coding-agent/__tests__/interactionTool.test.ts
// ask_user 的装配契约：只在宿主注入端口时转发（不进公共工具清单），
// 且声明 15 分钟独立超时，不被通用工具闸掐断。

import { describe, expect, test } from 'bun:test';
import { ToolRegistry } from '../ToolRegistry';
import { ASK_USER_TOOL_DEF, ASK_USER_TOOL_NAME, ASK_USER_TIMEOUT_MS, PRESENT_OPTIONS_TOOL_DEF, PRESENT_OPTIONS_TOOL_NAME } from '../interactionTool';
import type { ToolAdapter, ToolCall, ToolResult } from '../../shared/types';

function call(): ToolCall {
  return { id: 'c1', index: 0, function: { name: ASK_USER_TOOL_NAME, arguments: '{}' } };
}

function delegate(): ToolAdapter {
  return {
    getTools: () => [],
    getMetadata: () => undefined,
    execute: async (): Promise<ToolResult> => ({ id: 'delegate', toolName: 'delegate', success: true, duration: 0 }),
  };
}

describe('ask_user wiring', () => {
  test('forwards to the host port instead of the delegate', async () => {
    const registry = new ToolRegistry(delegate());
    const seen: ToolCall[] = [];
    registry.setUserInteraction({
      defs: () => [ASK_USER_TOOL_DEF],
      execute: async (toolCall): Promise<ToolResult> => {
        seen.push(toolCall);
        return { id: toolCall.id, toolName: ASK_USER_TOOL_NAME, success: true, duration: 3, result: '用户已回答：\n- Q：A' };
      },
    });
    const result = await registry.execute(call());
    expect(seen).toHaveLength(1);
    expect(result.success).toBe(true);
    expect(result.result).toContain('用户已回答');
  });

  test('is not part of the public tool list (host-injected defs only)', () => {
    const registry = new ToolRegistry(delegate());
    registry.setUserInteraction({ defs: () => [ASK_USER_TOOL_DEF], execute: async () => ({ id: 'x', toolName: ASK_USER_TOOL_NAME, success: true, duration: 0 }) });
    expect(registry.getTools().some((tool) => tool.name === ASK_USER_TOOL_NAME)).toBe(false);
  });

  test('declares a long interaction timeout, read-only', () => {
    const registry = new ToolRegistry(delegate());
    registry.setUserInteraction({ defs: () => [ASK_USER_TOOL_DEF], execute: async () => ({ id: 'x', toolName: ASK_USER_TOOL_NAME, success: true, duration: 0 }) });
    expect(registry.getMetadata(ASK_USER_TOOL_NAME)).toEqual({
      sideEffects: false,
      isWrite: false,
      timeoutMs: ASK_USER_TIMEOUT_MS,
    });
  });

  test('stays unknown when no host port is injected (CLI / channels)', async () => {
    const result = await new ToolRegistry(delegate()).execute(call());
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('Unknown tool');
  });
});

describe('present_options wiring', () => {
  test('forwards present_options to the same host port and declares a long timeout', async () => {
    const registry = new ToolRegistry(delegate());
    const seen: ToolCall[] = [];
    registry.setUserInteraction({
      defs: () => [ASK_USER_TOOL_DEF, PRESENT_OPTIONS_TOOL_DEF],
      execute: async (toolCall): Promise<ToolResult> => {
        seen.push(toolCall);
        return { id: toolCall.id, toolName: PRESENT_OPTIONS_TOOL_NAME, success: true, duration: 3, result: '用户已回答：方案 A' };
      },
    });
    const result = await registry.execute({
      id: 'c2',
      index: 1,
      function: { name: PRESENT_OPTIONS_TOOL_NAME, arguments: '{"options":[]}' },
    });
    expect(seen).toHaveLength(1);
    expect(result.success).toBe(true);
    expect(result.result).toContain('方案 A');
    expect(registry.getMetadata(PRESENT_OPTIONS_TOOL_NAME)).toEqual({
      sideEffects: false,
      isWrite: false,
      timeoutMs: ASK_USER_TIMEOUT_MS,
    });
    expect(registry.getTools().some((tool) => tool.name === PRESENT_OPTIONS_TOOL_NAME)).toBe(false);
  });
});
