// 支级 worktree 的编排器接线（B-P3b-1）：模型声明 isolate:'worktree' 时，
// 子引擎的读/写/命令走绑定到工作树的工具面；结算说清「未合并」；宿主没有
// 工作树端口时这个参数根本不出现在 schema 里，旧委派复放带它则诚实拒绝。

import { beforeEach, describe, expect, it } from 'bun:test';
import { resetWriteOwnership } from '../../engine/FileWriteOwnership';
import { BranchMergeOutlet } from '../branchMergeOutlet';
import { SubagentOrchestrator, parseIsolateDecl, type SubagentActivity } from '../SubagentOrchestrator';
import { Tags } from '../ToolRegistry';
import type { BranchWorktreePort, BranchWorktreeRecord } from '../branchWorktree';
import type { SubagentDefinition, SubagentResult } from '../types';
import type { BudgetConfig, LLMAdapter, LLMChunk, ToolAdapter, ToolCall, ToolDefinition, ToolResult } from '../../shared/types';
import type { BranchOverlaySummary } from '../branchWriteLedger';

const BUDGET: BudgetConfig = {
  maxTurns: 5,
  maxTotalTokens: 10_000,
  maxExecutionTime: 60_000,
  warningThreshold: 0.8,
  graceTurns: 1,
};

const WRITE_DEF: ToolDefinition = {
  name: 'write_file',
  description: 'Write a file',
  input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
};

const RECORD: BranchWorktreeRecord = {
  callId: 'call_wt',
  workspace: '/home/me/.pure/worktrees/repo-x/sess/call_wt',
  branch: 'pure/branch-sess-call-wt',
  repoRoot: '/repo',
};

function subagentDef(name: string): SubagentDefinition {
  return {
    name,
    description: `Test subagent ${name}`,
    input_schema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
    tags: [Tags.AGENT, Tags.WRITE],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => `You are ${name}. Task: ${String(input.prompt ?? '')}`,
    defaultTimeoutMs: 5_000,
  };
}

function writingLLM(capture?: { prompt: string }, onStream?: () => void): LLMAdapter {
  let round = 0;
  return {
    async *stream(messages): AsyncGenerator<LLMChunk, void, void> {
      onStream?.();
      if (capture) {
        capture.prompt = messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      }
      round += 1;
      if (round === 1) {
        const args = JSON.stringify({ path: 'new.ts', content: 'export const a = 1;\n' });
        yield { type: 'tool_call', index: 0, id: 'write_1', name: 'write_file', arguments: args };
        yield { type: 'done', content: '', toolCalls: [{ id: 'write_1', index: 0, function: { name: 'write_file', arguments: args } }] };
        return;
      }
      yield { type: 'content', content: 'wrote it' };
      yield { type: 'done', content: 'wrote it', toolCalls: [] };
    },
    async complete() {
      return { content: 'wrote it', toolCalls: [] };
    },
  };
}

function adapter(label: string, seen: string[]): ToolAdapter {
  return {
    getTools: () => [WRITE_DEF],
    getMetadata: () => ({ isWrite: true }),
    execute: async (tc: ToolCall): Promise<ToolResult> => {
      seen.push(label);
      return { id: tc.id, toolName: tc.function.name, result: `${label} wrote`, success: true, duration: 0 };
    },
  };
}

function fakePort(seen: string[], opts: { prepareOk?: boolean } = {}): BranchWorktreePort {
  let prepared = false;
  return {
    has: () => prepared,
    callIds: () => (prepared ? [RECORD.callId] : []),
    describe: () => (prepared ? RECORD : undefined),
    prepare: async () => {
      if (opts.prepareOk === false) return { ok: false, reason: 'not-git', error: 'not a git repo' };
      prepared = true;
      return { ok: true, worktree: RECORD };
    },
    tools: () => adapter('worktree', seen),
    merge: async () => ({ ok: true, autoCommitted: false, worktreeRemoved: true, branchDeleted: true }),
    unmerged: () => (prepared ? [RECORD] : []),
    summary: async (): Promise<BranchOverlaySummary | undefined> => ({ files: 1, created: 1, modified: 0, bytes: 0, notMerged: true }),
  };
}

function orchestrator(opts: {
  seen: string[];
  worktree?: BranchWorktreePort;
  capture?: { prompt: string };
  onStream?: () => void;
  progress?: { onDone?: (a: SubagentActivity) => void };
}): SubagentOrchestrator {
  const host = adapter('host', opts.seen);
  const orch = new SubagentOrchestrator({
    llm: writingLLM(opts.capture, opts.onStream),
    parentTools: host,
    parentToolsDefsProvider: () => host.getTools(),
    defaultBudget: BUDGET,
    ...(opts.worktree ? { branchWorktree: opts.worktree } : {}),
    ...(opts.progress ? { progress: opts.progress } : {}),
  });
  orch.register(subagentDef('test_writer'));
  return orch;
}

function call(args: Record<string, unknown>): ToolCall {
  return { id: 'call_wt', index: 0, function: { name: 'test_writer', arguments: JSON.stringify({ prompt: 'write a file', ...args }) } };
}

describe('parseIsolateDecl', () => {
  it('accepts the two documented values and rejects anything else', () => {
    expect(parseIsolateDecl(undefined)).toEqual({ kind: 'overlay' });
    expect(parseIsolateDecl('overlay')).toEqual({ kind: 'overlay' });
    expect(parseIsolateDecl('worktree')).toEqual({ kind: 'worktree' });
    expect('error' in parseIsolateDecl('docker')).toBe(true);
  });
});

describe('支级 worktree 的编排器接线（B-P3b-1）', () => {
  beforeEach(() => resetWriteOwnership());

  it("只有宿主给了端口，委派 schema 才出现 isolate", () => {
    const withPort = orchestrator({ seen: [], worktree: fakePort([]) });
    const withoutPort = orchestrator({ seen: [] });
    const schemaOf = (orch: SubagentOrchestrator) =>
      orch.getTools().find((t) => t.name === 'test_writer')?.input_schema as { properties?: Record<string, unknown> };
    expect(schemaOf(withPort).properties?.isolate).toBeDefined();
    expect(schemaOf(withoutPort).properties?.isolate).toBeUndefined();
  });

  it("没有端口时带 isolate 的旧委派诚实拒绝，不派出", async () => {
    let streams = 0;
    const orch = orchestrator({ seen: [], onStream: () => { streams += 1; } });
    const result = await orch.execute(call({ isolate: 'worktree' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('no branch-worktree port');
    expect(streams).toBe(0);
  });

  it('非法 isolate 在受理前拒绝', async () => {
    const orch = orchestrator({ seen: [], worktree: fakePort([]) });
    const result = await orch.execute(call({ isolate: 'docker' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("isolate 只能是");
  });

  it("声明 worktree：写落在工作树工具面，结算带上未合并事实与账摘要", async () => {
    const seen: string[] = [];
    const capture = { prompt: '' };
    const updates: SubagentActivity[] = [];
    const orch = orchestrator({
      seen,
      worktree: fakePort(seen),
      capture,
      progress: { onDone: (a) => updates.push(a) },
    });

    const result = await orch.execute(call({ isolate: 'worktree' }));
    expect(result.success).toBe(true);
    // 系统提示里必须当着模型的面说清隔离范围与路径。
    expect(capture.prompt).toContain('[branch worktree]');
    expect(capture.prompt).toContain(RECORD.workspace);
    expect(capture.prompt).toContain(RECORD.branch);

    // 写真的走了工作树那面，宿主原适配器没被调用（会话树一个字节没动）。
    expect(seen).toContain('worktree');
    expect(seen).not.toContain('host');

    const sub = result.result as SubagentResult & { changeSet?: BranchOverlaySummary };
    expect(sub.changeSet).toMatchObject({ files: 1, notMerged: true });
    expect(sub.output).toContain('[branch worktree]');
    expect(sub.output).toContain('merge_branch(call_id="call_wt")');
    expect(updates.at(-1)?.changeSet).toMatchObject({ files: 1 });
  });

  it("merge_branch 对 worktree 支走 git 合并：整支合、不允许 paths、不需要原子写端口", async () => {
    const calls: string[] = [];
    const outlet = new BranchMergeOutlet({
      // 没有 branchCommit 端口也必须能合 worktree（git 分支合并不走文本原子写）。
      ledger: () => undefined,
      isRunning: () => false,
      listCallIds: () => ['call_wt'],
      dropLedger: () => {},
      worktree: {
        has: (id) => id === 'call_wt',
        merge: async (id) => {
          calls.push(id);
          return { ok: true, autoCommitted: true, worktreeRemoved: true, branchDeleted: true };
        },
      },
    });
    const merge = (args: Record<string, unknown>) => outlet.executeMerge({
      id: 'merge_1',
      index: 0,
      function: { name: 'merge_branch', arguments: JSON.stringify(args) },
    });

    const byPath = await merge({ call_id: 'call_wt', paths: ['a.ts'] });
    expect(byPath.success).toBe(false);
    expect(String(byPath.error)).toContain('merges as a whole branch');
    expect(calls).toEqual([]);

    const ok = await merge({ call_id: 'call_wt' });
    expect(ok.success).toBe(true);
    expect(calls).toEqual(['call_wt']);
    expect(String(ok.result)).toContain('git merge');
  });

  it("工作树建不出来时如实失败，不退回写透", async () => {
    const seen: string[] = [];
    const orch = orchestrator({ seen, worktree: fakePort(seen, { prepareOk: false }) });
    const result = await orch.execute(call({ isolate: 'worktree' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('not a git repo');
    expect(seen).not.toContain('host');
  });
});
