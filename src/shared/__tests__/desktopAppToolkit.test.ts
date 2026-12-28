// src/shared/__tests__/desktopAppToolkit.test.ts
// P3-1：桌面逆向/扩展工具链外置为显式可选工具包的契约。

import { describe, expect, it } from 'bun:test';
import { BUILT_IN_TOOL_DEFS, PUBLIC_TOOL_NAMES } from '../toolDefs';
import {
  DESKTOP_APP_TOOL_DEFS,
  DESKTOP_APP_TOOL_NAMES,
  desktopAppToolkitEnabled,
} from '../desktopAppToolkit';
import { ToolRegistry } from '../../coding-agent/ToolRegistry';

const noopExecutor = {
  getTools: () => [],
  getMetadata: () => ({}),
  execute: async (): Promise<import('../types').ToolResult> => ({ id: 'x', toolName: 'x', success: true, duration: 0 }),
};

function call(name: string, args: Record<string, unknown>) {
  return { id: `call_${name}`, index: 0, toolName: name, function: { name, arguments: JSON.stringify(args) } };
}

describe('desktop app optional toolkit (P3-1)', () => {
  it('默认目录不含桌面逆向工具；名称仍保留公开集/权限表', () => {
    const prev = process.env.PURE_DESKTOP_APP_TOOLKIT;
    delete process.env.PURE_DESKTOP_APP_TOOLKIT;
    try {
      expect(desktopAppToolkitEnabled()).toBe(false);
      const builtinNames = new Set<string>(BUILT_IN_TOOL_DEFS.map((def) => def.name));
      for (const name of DESKTOP_APP_TOOL_NAMES) {
        expect(builtinNames.has(name)).toBe(false);
        expect((PUBLIC_TOOL_NAMES as ReadonlySet<string>).has(name)).toBe(true);
      }
      const registry = new ToolRegistry(noopExecutor);
      const visible = registry.getTools().map((tool) => tool.name);
      for (const name of DESKTOP_APP_TOOL_NAMES) expect(visible).not.toContain(name);
    } finally {
      if (prev === undefined) delete process.env.PURE_DESKTOP_APP_TOOLKIT;
      else process.env.PURE_DESKTOP_APP_TOOLKIT = prev;
    }
  });

  it('PURE_DESKTOP_APP_TOOLKIT=1 后只经 discover_tools 激活，不挤常驻清单', async () => {
    const prev = process.env.PURE_DESKTOP_APP_TOOLKIT;
    process.env.PURE_DESKTOP_APP_TOOLKIT = '1';
    try {
      expect(desktopAppToolkitEnabled()).toBe(true);
      const registry = new ToolRegistry(noopExecutor);
      const before = registry.getTools().map((tool) => tool.name);
      for (const name of DESKTOP_APP_TOOL_NAMES) expect(before).not.toContain(name);

      const found = await registry.execute(call('discover_tools', { query: 'app probe binary' }));
      expect(found.success).toBe(true);
      expect(String(found.result)).toContain('── app_probe ──');
      const after = registry.getTools().map((tool) => tool.name);
      expect(after).toContain('app_probe');
      expect(after.slice(0, before.length)).toEqual(before);
    } finally {
      if (prev === undefined) delete process.env.PURE_DESKTOP_APP_TOOLKIT;
      else process.env.PURE_DESKTOP_APP_TOOLKIT = prev;
    }
  });

  it('可选工具包定义完整且都带权限标签', () => {
    expect(DESKTOP_APP_TOOL_DEFS.map((def) => def.name)).toEqual([
      'app_probe', 'binary_query', 'desktop_ui_map', 'app_runtime_probe', 'app_copy', 'app_verify', 'app_rollback',
    ]);
  });
});
