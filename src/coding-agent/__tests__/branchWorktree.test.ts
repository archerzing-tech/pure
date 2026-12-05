// 支级 worktree（B-P3b-1）的契约测试：建/上限/幂等/工具面路由/git 计数/
// 合并出口与诚实失败。git 全部走注入的 runner，不碰真磁盘——真机路径另由
// verify 脚本用真仓库跑。

import { describe, expect, it } from 'bun:test';
import {
  BranchWorktreeManager,
  MAX_BRANCH_WORKTREES,
  WorktreeScopedTools,
  type BranchWorktreeDeps,
} from '../branchWorktree';
import { BRANCH_WORKTREE_BRANCH_PREFIX } from '../../shared/worktreeBinding';
import type { ToolAdapter, ToolCall, ToolDefinition, ToolResult } from '../../shared/types';

interface GitCall {
  args: string[];
  cwd: string;
}

/** 一个按 argv 应答的假 git：只实现这些用例真的会走到的命令。 */
function fakeGit(options: { repoRoot?: string | null; dirtyMain?: string; addFails?: string } = {}) {
  const calls: GitCall[] = [];
  const repoRoot = options.repoRoot === undefined ? '/repo' : options.repoRoot;
  const run = async (args: string[], cwd: string): Promise<string> => {
    calls.push({ args, cwd });
    const joined = args.join(' ');
    if (joined === 'rev-parse --show-toplevel') {
      if (!repoRoot) throw new Error('not a git repository');
      // 真 git 在 linked worktree 里返回工作树自己的根——describeWorktree 靠它对齐。
      return `${cwd === repoRoot ? repoRoot : cwd}\n`;
    }
    if (joined === 'worktree list --porcelain') {
      return `worktree /repo\nbranch refs/heads/main\n\nworktree /repo/wt\nbranch refs/heads/${BRANCH_WORKTREE_BRANCH_PREFIX}s-c\n`;
    }
    if (args[0] === 'worktree' && args[1] === 'add') {
      if (options.addFails) throw new Error(options.addFails);
      return '';
    }
    if (args[0] === 'branch') return '';
    // 主检出判脏只看显式注入；工作树的未提交改动才是 merge 前自动提交的对象。
    if (args[0] === 'status') return cwd === '/repo' ? (options.dirtyMain ?? '') : ' M src/a.ts\n?? src/b.ts\n';
    if (args[0] === 'log' || args[0] === 'diff' || args[0] === 'merge') return '';
    if (args[0] === 'add' || args[0] === 'commit') return '';
    if (args[0] === 'worktree' && args[1] === 'remove') return '';
    return '';
  };
  return { run, calls };
}

function toolAdapter(names: string[]): ToolAdapter {
  const defs: ToolDefinition[] = names.map((name) => ({ name, description: name, input_schema: { type: 'object', properties: {} } }));
  return {
    getTools: () => defs,
    getMetadata: (name) => (names.includes(name) ? { isWrite: name === 'write_file' } : undefined),
    execute: async (tc: ToolCall): Promise<ToolResult> => ({ id: tc.id, toolName: tc.function.name, result: 'ran', success: true, duration: 0 }),
  };
}

function manager(git: ReturnType<typeof fakeGit>) {
  const seen: string[] = [];
  const deps: BranchWorktreeDeps = {
    git: git.run,
    pureHome: '/home/me/.pure',
    workspace: '/repo',
    sessionId: 'session_1720000000000_1',
    toolsFor: (workspace) => {
      seen.push(workspace);
      return toolAdapter(['read_file', 'write_file', 'execute_command']);
    },
  };
  return { manager: new BranchWorktreeManager(deps), seen };
}

describe('BranchWorktreeManager.prepare', () => {
  it('creates a worktree under ~/.pure/worktrees with the branch prefix, and reuses it on repeat', async () => {
    const git = fakeGit();
    const { manager: m } = manager(git);

    const first = await m.prepare('call_1');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.worktree.branch.startsWith(BRANCH_WORKTREE_BRANCH_PREFIX)).toBe(true);
    expect(first.worktree.branch).toContain('call-1');
    expect(first.worktree.workspace.replace(/\\/g, '/')).toContain('/home/me/.pure/worktrees/');
    expect(first.worktree.repoRoot).toBe('/repo');

    const addCalls = git.calls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'add');
    expect(addCalls).toHaveLength(1);
    expect(addCalls[0].cwd).toBe('/repo');
    expect(addCalls[0].args[3]).toBe('-b');

    const second = await m.prepare('call_1');
    expect(second.ok).toBe(true);
    expect(git.calls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'add')).toHaveLength(1);
    expect(m.callIds()).toEqual(['call_1']);
  });

  it('honestly refuses a non-git workspace', async () => {
    const git = fakeGit({ repoRoot: null });
    const { manager: m } = manager(git);
    const result = await m.prepare('call_1');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-git');
    expect(result.error).toContain("isolate: 'worktree' needs a git repository");
  });

  it(`refuses past the ${MAX_BRANCH_WORKTREES}-worktree host cap`, async () => {
    const git = fakeGit();
    const { manager: m } = manager(git);
    expect((await m.prepare('call_1')).ok).toBe(true);
    expect((await m.prepare('call_2')).ok).toBe(true);
    const third = await m.prepare('call_3');
    expect(third.ok).toBe(false);
    if (third.ok) return;
    expect(third.reason).toBe('limit');
    expect(third.error).toContain('host limit');
  });

  it('surfaces a git failure instead of pretending isolation happened', async () => {
    const git = fakeGit({ addFails: 'fatal: invalid reference' });
    const { manager: m } = manager(git);
    const result = await m.prepare('call_1');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('git');
    expect(result.error).toContain('fatal: invalid reference');
  });
});

describe('WorktreeScopedTools', () => {
  it('routes worktree-known tools locally and everything else to the host', async () => {
    const git = fakeGit();
    const { manager: m } = manager(git);
    await m.prepare('call_1');
    const local = m.tools('call_1');
    const hostCalls: string[] = [];
    const host: ToolAdapter = {
      getTools: () => [{ name: 'mcp_tool', description: 'x', input_schema: { type: 'object', properties: {} } }],
      getMetadata: () => ({ isWrite: false }),
      execute: async (tc) => {
        hostCalls.push(tc.function.name);
        return { id: tc.id, toolName: tc.function.name, result: 'host', success: true, duration: 0 };
      },
    };
    const scoped = new WorktreeScopedTools(local, host);

    expect(scoped.getTools().map((t) => t.name)).toEqual(['mcp_tool']);
    expect(scoped.getMetadata('write_file')).toEqual({ isWrite: true });
    expect(scoped.getMetadata('mcp_tool')).toEqual({ isWrite: false });

    await scoped.execute({ id: 'a', index: 0, function: { name: 'write_file', arguments: '{}' } });
    await scoped.execute({ id: 'b', index: 1, function: { name: 'mcp_tool', arguments: '{}' } });
    expect(hostCalls).toEqual(['mcp_tool']);
  });
});

describe('BranchWorktreeManager.summary / merge', () => {
  it('counts unmerged files from git status', async () => {
    const git = fakeGit();
    const { manager: m } = manager(git);
    await m.prepare('call_1');
    expect(await m.summary('call_1')).toEqual({ files: 2, created: 1, modified: 1, bytes: 0, notMerged: true });
    expect(await m.summary('unknown')).toBeUndefined();
  });

  it('merges through git, then drops the record so it cannot be merged twice', async () => {
    const git = fakeGit();
    const { manager: m } = manager(git);
    await m.prepare('call_1');

    const merged = await m.merge('call_1');
    expect(merged.ok).toBe(true);
    const mergeCall = git.calls.find((c) => c.args[0] === 'merge');
    expect(mergeCall?.args).toContain('--no-edit');
    expect(mergeCall?.cwd).toBe('/repo');
    expect(git.calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove')).toBe(true);
    expect(git.calls.some((c) => c.args[0] === 'branch' && c.args[1] === '-d')).toBe(true);
    expect(m.has('call_1')).toBe(false);

    const again = await m.merge('call_1');
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.error).toContain('No branch worktree');
  });

  it('refuses to merge when the main workspace is dirty, and keeps the record', async () => {
    const git = fakeGit({ dirtyMain: ' M src/main.ts\n' });
    const { manager: m } = manager(git);
    await m.prepare('call_1');

    const merged = await m.merge('call_1');
    expect(merged.ok).toBe(false);
    if (merged.ok) return;
    expect(merged.error).toContain('main-dirty');
    expect(m.has('call_1')).toBe(true);
    expect(m.unmerged().map((w) => w.callId)).toEqual(['call_1']);
  });
});
