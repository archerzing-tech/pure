import { describe, expect, it } from 'bun:test';
import { isBroadSearchRoot, judgeBroadSearch } from '../workspaceSearchGuard';

const args = (command: string) => JSON.stringify({ command });

describe('isBroadSearchRoot — 主目录/根目录识别', () => {
  it('识别家目录与盘符根', () => {
    for (const target of ['~', '~/', '/', '/Users', '/Users/ericever', '/home/me', '$HOME', '${HOME}/x', '/c/Users/ericever', 'C:', 'C:/', 'C:/Users', 'C:/Users/ericever', '%USERPROFILE%']) {
      expect(isBroadSearchRoot(target)).toBe(true);
    }
  });

  it('项目子目录与普通路径不误判', () => {
    for (const target of ['/Users/ericever/project', '/ws', '.', 'tests', 'C:/Users/ericever/proj', 'src/main.ts']) {
      expect(isBroadSearchRoot(target)).toBe(false);
    }
  });
});

describe('judgeBroadSearch — 空工作区宽范围搜索收口', () => {
  const ws = 'C:/Users/ericever/.pure/workspace/73657373696f6e';

  it('拦下 find 扫描家目录（复测第 1 轮判例）', () => {
    const d = judgeBroadSearch('execute_command', args('find /Users/ericever -maxdepth 5 -name package.json'), ws);
    expect(d.refuse).toBe(true);
    expect(d.message).toContain('home directory');
    expect(d.message).toContain(ws);
  });

  it('拦下 Windows/PowerShell 与 grep 递归扫根', () => {
    expect(judgeBroadSearch('execute_command', args('dir /s C:\\Users\\ericever'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('Get-ChildItem -Path C:/Users/ericever -Recurse -Filter *.json'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('grep -r "foo" /Users/ericever'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('find / -name "*.ts" 2>/dev/null | head'), ws).refuse).toBe(true);
  });

  it('工作区内的搜索与普通命令放行', () => {
    expect(judgeBroadSearch('execute_command', args('find . -maxdepth 2 -type f'), ws).refuse).toBe(false);
    expect(judgeBroadSearch('execute_command', args('find /ws/tests -name "*.mjs"'), '/ws').refuse).toBe(false);
    expect(judgeBroadSearch('execute_command', args('grep -rn "TODO" src'), ws).refuse).toBe(false);
    expect(judgeBroadSearch('execute_command', args('node tests/run_tests.mjs'), ws).refuse).toBe(false);
    expect(judgeBroadSearch('read_file', args('find /Users/ericever'), ws).refuse).toBe(false);
  });

  it('shell 包装器与子壳不绕过（2026-12-26 探针）', () => {
    for (const command of [
      `bash -c 'find /Users/ericever -name "*.mjs"'`,
      'bash -lc "find ~ -maxdepth 2"',
      'sh -c "ls -la ~"',
      'zsh -c "tree ~"',
      'cmd /c "dir /s C:\\Users\\ericever"',
      'powershell -Command "Get-ChildItem C:/Users/ericever -Recurse"',
      '(find ~ -name "*.mjs")',
    ]) {
      expect(judgeBroadSearch('execute_command', args(command), ws).refuse).toBe(true);
    }
    expect(judgeBroadSearch('execute_command', args('bash -c "find . -name \'*.mjs\'"'), ws).refuse).toBe(false);
  });

  it('路径里的 .. 先归一化再判，相对父目录与 cd 向上爬都被拦', () => {
    const tempWs = 'C:/Users/ericever/.pure/workspace/73657373696f6e5f313739383230353836343734305f32';
    expect(judgeBroadSearch('execute_command', args('find /Users/ericever/.. -maxdepth 2 -name project'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('ls -la /Users/ericever/../..'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('list_files', JSON.stringify({ path: '.' }), tempWs).refuse).toBe(false);
    expect(judgeBroadSearch('list_files', JSON.stringify({ path: '..' }), tempWs).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('ls ..'), tempWs).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('cd ~ && ls -la'), tempWs).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('cd .. && node tests/run_tests.mjs'), tempWs).refuse).toBe(true);
    // 工作区内的相对路径不受影响。
    expect(judgeBroadSearch('execute_command', args('cd tests && node run_tests.mjs'), tempWs).refuse).toBe(false);
  });

  it('家目录前缀不会被 .. 折叠消掉（macOS/Windows 两种写法）', () => {
    for (const command of ['ls ~/..', 'find $HOME/../.. -name x', 'dir %USERPROFILE%\\..', 'ls ${HOME}/..']) {
      expect(judgeBroadSearch('execute_command', args(command), ws).refuse).toBe(true);
    }
  });

  it('Windows 的 cd /d 不被当成目标，仍按真实目录判定', () => {
    expect(judgeBroadSearch('execute_command', args('cd /d C:\\Users\\ericever && dir /s'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('cd /d D:\\proj && dir /b'), ws).refuse).toBe(false);
  });

  it('tree 与 where /r 也算递归扫描', () => {
    expect(judgeBroadSearch('execute_command', args('tree ~ -L 2'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('where /r C:\\Users\\ericever *.mjs'), ws).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('where node'), ws).refuse).toBe(false);
    expect(judgeBroadSearch('execute_command', args('tree tests'), ws).refuse).toBe(false);
  });

  it('工作区本身就是家目录时放行（否则用户明确选定的目录不能用）', () => {
    expect(judgeBroadSearch('execute_command', args('find /Users/ericever -maxdepth 2'), '/Users/ericever').refuse).toBe(false);
  });

  it('临时工作区上不允许向上爬：list_files 列 .pure/workspace 与 ls 列祖先目录都被拦', () => {
    const tempWs = 'C:/Users/ericever/.pure/workspace/73657373696f6e5f313739383230353836343734305f32';
    const list = judgeBroadSearch('list_files', JSON.stringify({ path: 'C:/Users/ericever/.pure/workspace' }), tempWs);
    expect(list.refuse).toBe(true);
    expect(list.message).toContain('above the workspace');
    expect(judgeBroadSearch('execute_command', args('ls C:/Users/ericever/.pure/workspace'), tempWs).refuse).toBe(true);
    expect(judgeBroadSearch('execute_command', args('ls /ws/tests'), tempWs).refuse).toBe(false);
    expect(judgeBroadSearch('list_files', JSON.stringify({ path: '.' }), tempWs).refuse).toBe(false);
    // 真实项目工作区不把普通父目录当宽范围根：/proj 下的 /proj/app 正常使用。
    expect(judgeBroadSearch('list_files', JSON.stringify({ path: '/proj' }), '/proj/app').refuse).toBe(false);
    expect(isBroadSearchRoot('C:/Users/ericever/.pure/workspace', tempWs)).toBe(true);
  });
});
