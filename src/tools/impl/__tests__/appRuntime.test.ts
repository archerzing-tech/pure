// src/tools/impl/__tests__/appRuntime.test.ts
// 桌面应用智能 P1 契约：工具参数校验与无宿主时的诚实失败。
// 真机 AX/UIA 与运行时观测由宿主命令完成，不在单测里启动真实应用。

import { describe, expect, it } from 'bun:test';
import { runAppRuntimeProbeTool, runDesktopUiMapTool } from '../appRuntime';
import type { ToolRuntime } from '../../runtime';

function bareRuntime(): ToolRuntime {
  return {
    runArgv: async () => ({ exitCode: -1, stdout: '', stderr: 'not used' }),
    resolveExecutable: async () => null,
    launchHeadlessChrome: async () => null,
    writeArtifact: async () => '/tmp/artifact',
  };
}

describe('desktop_ui_map validation', () => {
  it('reports a clear error when no probe host is available', async () => {
    const r = await runDesktopUiMapTool({ target: 'AnyApp' }, bareRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('no usable shell');
  });
});

describe('app_runtime_probe validation', () => {
  it('requires path or process', async () => {
    const r = await runAppRuntimeProbeTool({}, bareRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('requires `path`');
  });

  it('does not launch or touch files when the host is unavailable', async () => {
    const r = await runAppRuntimeProbeTool({ path: '/Applications/Foo.app', launch: true }, bareRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('no usable shell');
  });
});
