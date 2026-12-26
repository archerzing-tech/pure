import { describe, expect, it } from 'bun:test';
import { pinNpmSpecToLatest, planMcpCommandRefresh } from '../mcpUpdate';

describe('MCP 服务器「更新到最新」命令改写（2026-12-26 要求第 6 条）', () => {
  it('npm 系包名加 @latest；已有版本号就替换', () => {
    expect(pinNpmSpecToLatest('@sthbryan/web-search-mcp')).toBe('@sthbryan/web-search-mcp@latest');
    expect(pinNpmSpecToLatest('@scope/pkg@1.2.3')).toBe('@scope/pkg@latest');
    expect(pinNpmSpecToLatest('pkg')).toBe('pkg@latest');
    expect(pinNpmSpecToLatest('pkg@0.1.0')).toBe('pkg@latest');
    // 本地路径不是注册表包，不动。
    expect(pinNpmSpecToLatest('./server.js')).toBe('./server.js');
    expect(pinNpmSpecToLatest('/abs/server.js')).toBe('/abs/server.js');
    expect(pinNpmSpecToLatest('C:/tools/server.js')).toBe('C:/tools/server.js');
  });

  it('npx/bunx/pnpx：改写启动命令里的包规格', () => {
    expect(planMcpCommandRefresh(['bunx', '-y', '@sthbryan/web-search-mcp'])).toEqual({
      command: ['bunx', '-y', '@sthbryan/web-search-mcp@latest'],
      changed: true,
    });
    expect(planMcpCommandRefresh(['npx', '-y', '@anthropic/mcp-filesystem', '/tmp'])).toEqual({
      command: ['npx', '-y', '@anthropic/mcp-filesystem@latest', '/tmp'],
      changed: true,
    });
    expect(planMcpCommandRefresh(['npx', '-p', 'pkg@1.0.0', 'cmd'])).toEqual({
      command: ['npx', '-p', 'pkg@latest', 'cmd'],
      changed: true,
    });
    expect(planMcpCommandRefresh(['npx', '--package=pkg@2', 'cmd'])).toEqual({
      command: ['npx', '--package=pkg@latest', 'cmd'],
      changed: true,
    });
    // 用绝对路径写的 runner 也认。
    expect(planMcpCommandRefresh(['/usr/local/bin/bunx', '-y', 'pkg'])?.command).toEqual(['/usr/local/bin/bunx', '-y', 'pkg@latest']);
  });

  it('uvx：插一次 --refresh（pip 规格不能写 @latest），已有就不重复插', () => {
    expect(planMcpCommandRefresh(['uvx', '--from', 'scrapling[ai]', 'scrapling', 'mcp'])).toEqual({
      command: ['uvx', '--refresh', '--from', 'scrapling[ai]', 'scrapling', 'mcp'],
      changed: true,
    });
    const again = planMcpCommandRefresh(['uvx', '--refresh', '--from', 'scrapling[ai]', 'scrapling', 'mcp']);
    expect(again).toEqual({ command: ['uvx', '--refresh', '--from', 'scrapling[ai]', 'scrapling', 'mcp'], changed: false });
  });

  it('uvx/uv：固定版本 pin 要去掉，只加 --refresh 仍停在旧版', () => {
    expect(planMcpCommandRefresh(['uvx', '--from', 'scrapling[ai]==0.2.99', 'scrapling', 'mcp'])).toEqual({
      command: ['uvx', '--refresh', '--from', 'scrapling[ai]', 'scrapling', 'mcp'],
      changed: true,
    });
    expect(planMcpCommandRefresh(['uvx', '--from=scrapling[ai]==1.2.3', 'scrapling', 'mcp'])).toEqual({
      command: ['uvx', '--refresh', '--from=scrapling[ai]', 'scrapling', 'mcp'],
      changed: true,
    });
    expect(planMcpCommandRefresh(['uvx', 'ruff==0.5.0', 'check'])).toEqual({
      command: ['uvx', '--refresh', 'ruff', 'check'],
      changed: true,
    });
    // 已有 --refresh 但还钉着版本：补去 pin，不重复插 --refresh。
    expect(planMcpCommandRefresh(['uvx', '--refresh', '--from', 'scrapling==0.1', 'scrapling', 'mcp'])).toEqual({
      command: ['uvx', '--refresh', '--from', 'scrapling', 'scrapling', 'mcp'],
      changed: true,
    });
    expect(planMcpCommandRefresh(['uv', 'tool', 'run', '--with', 'pkg==1.0', 'cmd'])?.changed).toBe(true);
  });

  it('npm 系已是 @latest 时 changed=false，不再显示更新按钮', () => {
    expect(planMcpCommandRefresh(['npx', '-y', 'pkg@latest'])).toEqual({
      command: ['npx', '-y', 'pkg@latest'],
      changed: false,
    });
    expect(planMcpCommandRefresh(['npx', '-y', 'pkg@1.0.0'])).toEqual({
      command: ['npx', '-y', 'pkg@latest'],
      changed: true,
    });
  });

  it('非包管理器拉起的命令不可更新', () => {
    expect(planMcpCommandRefresh(['node', 'server.js'])).toBeNull();
    expect(planMcpCommandRefresh(['python3', '-m', 'my_mcp'])).toBeNull();
    expect(planMcpCommandRefresh(['npx', '-y', './local-server'])).toBeNull();
    expect(planMcpCommandRefresh([])).toBeNull();
  });
});
