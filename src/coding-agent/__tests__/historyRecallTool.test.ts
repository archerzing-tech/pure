// src/coding-agent/__tests__/historyRecallTool.test.ts
// P2-3 recall_history 注册表契约：常驻可见、注册表自持执行、透传参数给宿主
// 注入的只读归档端口；端口缺席时如实报不可用而不是落到文件适配器。
import { describe, it, expect } from 'bun:test';
import { ToolRegistry } from '../ToolRegistry';
import type { ToolResult } from '../../shared/types';

const noopExecutor = {
  getTools: () => [],
  getMetadata: () => ({}),
  execute: async (): Promise<ToolResult> => ({ id: 'x', toolName: 'x', success: true, duration: 0 }),
};

function call(name: string, args: Record<string, unknown>) {
  return { id: `call_${name}`, index: 0, toolName: name, function: { name, arguments: JSON.stringify(args) } };
}

describe('recall_history (P2-3 evicted history recall)', () => {
  it('is resident and visible to the model', () => {
    const registry = new ToolRegistry(noopExecutor);
    expect(registry.getTools().map((t) => t.name)).toContain('recall_history');
  });

  it('forwards query/role/limit to the installed port and returns its text', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const calls: Array<{ query: string; options?: { limit?: number; role?: string } }> = [];
    registry.setHistoryRecall({
      recall: (query, options) => {
        calls.push({ query, options });
        return `archived result for ${query}`;
      },
    });
    const result = await registry.execute(call('recall_history', { query: 'port 3000', role: 'tool', limit: 50 }));
    expect(result.success).toBe(true);
    expect(result.result).toBe('archived result for port 3000');
    expect(calls).toEqual([{ query: 'port 3000', options: { limit: 20, role: 'tool' } }]);
  });

  it('reports an honest error when no archive port is installed', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const result = await registry.execute(call('recall_history', { query: 'anything' }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('unavailable');
  });
});
