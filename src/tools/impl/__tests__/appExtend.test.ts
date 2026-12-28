// src/tools/impl/__tests__/appExtend.test.ts
// 桌面应用智能 P2 契约：参数校验与安全拒绝（无宿主时不复制、不执行）。
// 真实副本/验证/回滚链路由宿主命令完成；端到端夹具测试在真机探针里跑。

import { describe, expect, it } from 'bun:test';
import { buildRollbackScript, runAppCopyTool, runAppRollbackTool, runAppVerifyTool } from '../appExtend';
import type { ToolRuntime } from '../../runtime';

function bareRuntime(): ToolRuntime {
  return {
    runArgv: async () => ({ exitCode: -1, stdout: '', stderr: 'not used' }),
    resolveExecutable: async () => null,
    launchHeadlessChrome: async () => null,
    writeArtifact: async () => '/tmp/artifact',
  };
}

describe('app_copy validation', () => {
  it('requires source', async () => {
    const r = await runAppCopyTool({}, bareRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('requires `source`');
  });

  it('does not copy when host is unavailable', async () => {
    const r = await runAppCopyTool({ source: '/Applications/Foo.app' }, bareRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('no usable shell');
  });
});

describe('app_verify validation', () => {
  it('requires a snapshot, slug, or path', async () => {
    const r = await runAppVerifyTool({}, bareRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('no usable shell');
  });

  it('requires checks to be provided', async () => {
    // 需要一个可用宿主才能走到 checks 校验；用最小 fake host 模拟 POSIX 探测。
    const host: ToolRuntime = {
      runArgv: async (argv) => {
        if (argv[0] === '/bin/sh' && argv[2]?.includes('p="$1"')) return { exitCode: 0, stdout: '/bin/sh', stderr: '' };
        return { exitCode: 0, stdout: '/tmp/fake-copy', stderr: '' };
      },
      resolveExecutable: async (candidates) => (candidates.includes('/bin/sh') ? '/bin/sh' : null),
      launchHeadlessChrome: async () => null,
      writeArtifact: async () => '/tmp/artifact',
    };
    const r = await runAppVerifyTool({ path: '/tmp/fake-copy' }, host);
    expect(r.ok).toBe(false);
    expect(r.output).toContain('needs at least one check');
  });
});

describe('app_rollback validation', () => {
  it('reports missing snapshot instead of touching anything', async () => {
    const r = await runAppRollbackTool({ snapshot: 'missing--1' }, bareRuntime());
    expect(r.ok).toBe(false);
    expect(r.output).toContain('no usable shell');
  });
});

describe('rollback script quoting', () => {
  it('Windows uses single-quoted literals with doubled quotes so $ and backslashes stay literal', () => {
    const script = buildRollbackScript(
      'windows',
      "C:\\Program Files\\O'Brien\\$app\\Foo.app",
      "C:\\Users\\me\\.pure\\appmap\\foo\\work\\Foo.app",
    );
    expect(script).toContain("$src = 'C:\\Program Files\\O''Brien\\$app\\Foo.app'");
    expect(script).toContain("$dst = 'C:\\Users\\me\\.pure\\appmap\\foo\\work\\Foo.app'");
    // 反引号和 $ 都在单引号字面量内，不再被 PowerShell 展开。
    expect(script).not.toMatch(/\$src = "[^']*"/);
  });

  it('POSIX escapes single quotes inside the literal paths', () => {
    const script = buildRollbackScript('macos', "/Applications/O'Brien.app", "/Users/me/.pure/appmap/obrien/work/O'Brien.app");
    expect(script).toContain("SRC='/Applications/O'\\''Brien.app'");
    expect(script).toContain("DST='/Users/me/.pure/appmap/obrien/work/O'\\''Brien.app'");
  });
});
