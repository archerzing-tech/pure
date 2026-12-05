// 支级 overlay 的编排器接线（B-P3a-2b）：子引擎真的执行 write_file 时，
// 开关打开 → 字节只进支账、会话树不变，结算附 ChangeSet 摘要；开关缺席 →
// 与今天逐字节一致（写透），既有委派零回归。

import { beforeEach, describe, expect, it } from 'bun:test';
import { lastWriterOf, resetWriteOwnership } from '../../engine/FileWriteOwnership';
import { SubagentOrchestrator, type SubagentActivity, type SubagentProgress } from '../SubagentOrchestrator';
import { Tags } from '../ToolRegistry';
import type { SubagentDefinition, SubagentResult } from '../types';
import type {
  BudgetConfig,
  LLMAdapter,
  LLMChunk,
  ToolAdapter,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from '../../shared/types';
import type { BranchRawRead } from '../../shared/branchOverlayPort';
import type { BranchOverlaySummary } from '../branchWriteLedger';
import type { BranchMergeCommitPort } from '../../shared/branchMergeCommit';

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

function delegationCall(name: string): ToolCall {
  return { id: `call_${name}`, index: 0, function: { name, arguments: JSON.stringify({ prompt: 'write a file' }) } };
}

/** 一轮 `write_file`，然后回 done —— 子引擎真的会走工具执行面。
 *  `capture` 把引擎送来的系统提示词原文留下，用来验证「未合并」事实真的
 *  当着模型的面说了。 */
function writingLLM(capture?: { prompt: string }): LLMAdapter {
  let round = 0;
  return {
    async *stream(messages): AsyncGenerator<LLMChunk, void, void> {
      if (capture) {
        capture.prompt = messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join('\n');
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

function hostAdapter(tree: Map<string, string>, seen: string[]): ToolAdapter {
  return {
    getTools: () => [WRITE_DEF],
    getMetadata: () => ({ isWrite: true }),
    execute: async (tc: ToolCall): Promise<ToolResult> => {
      seen.push(tc.function.name);
      const args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      if (tc.function.name === 'read_file') {
        const content = tree.get(String(args.path));
        if (content === undefined) {
          return { id: tc.id, toolName: 'read_file', error: `File not found: ${String(args.path)}`, success: false, duration: 0 };
        }
        return { id: tc.id, toolName: 'read_file', result: content, success: true, duration: 0 };
      }
      if (tc.function.name === 'write_file') {
        tree.set(String(args.path), String(args.content));
        return { id: tc.id, toolName: 'write_file', result: 'host wrote', success: true, duration: 0 };
      }
      return { id: tc.id, toolName: tc.function.name, result: 'host', success: true, duration: 0 };
    },
  };
}

function rawPort(tree: Map<string, string>) {
  return {
    readBranchFile: async (pathArg: string): Promise<BranchRawRead> => {
      const content = tree.get(pathArg);
      return content === undefined
        ? { ok: false, reason: 'missing', error: `File not found: ${pathArg}` }
        : { ok: true, content };
    },
  };
}

function orchestrator(opts: {
  tree: Map<string, string>;
  seen: string[];
  overlay: boolean;
  capture?: { prompt: string };
  commitPort?: BranchMergeCommitPort;
  progress?: SubagentProgress;
}): SubagentOrchestrator {
  const host = hostAdapter(opts.tree, opts.seen);
  const orch = new SubagentOrchestrator({
    llm: writingLLM(opts.capture),
    parentTools: host,
    parentToolsDefsProvider: () => host.getTools(),
    defaultBudget: BUDGET,
    ...(opts.progress ? { progress: opts.progress } : {}),
    branchOverlay: opts.overlay,
    branchRawFile: rawPort(opts.tree),
    branchKeyOf: (pathArg) => pathArg.replace(/^\.\//, ''),
    ...(opts.commitPort ? { branchCommit: opts.commitPort } : {}),
  });
  orch.register(subagentDef('test_writer'));
  return orch;
}

describe('支级 overlay 的编排器接线（B-P3a-2b）', () => {
  // FileWriteOwnership 是进程级单表，按路径记「谁写过哪一版」；本文件两条用例
  // 都写 new.ts，不清表时第二条会被第一条的写所有权挡住（引擎在取工具前就拒了）。
  beforeEach(() => resetWriteOwnership());

  it('开关打开：子代理的写只落支账，结算附 ChangeSet 摘要', async () => {
    const tree = new Map<string, string>();
    const seen: string[] = [];
    const capture = { prompt: '' };
    const orch = orchestrator({ tree, seen, overlay: true, capture });

    const result = await orch.execute(delegationCall('test_writer'));
    // 唯一分叉点必须当着模型的面说清：编辑在账里、命令仍看会话树。
    expect(capture.prompt).toContain('[branch overlay]');
    expect(result.success).toBe(true);
    const sub = result.result as SubagentResult & { changeSet?: BranchOverlaySummary };
    expect(sub.changeSet).toMatchObject({ files: 1, created: 1, modified: 0, notMerged: true });

    // 会话树一个字节都没被碰：宿主 write_file 从未执行。
    expect(tree.has('new.ts')).toBe(false);
    expect(seen).not.toContain('write_file');
    // overlay 写不落树，也就不能替支认领树的写所有权——否则主线/别的支
    // 之后的写会被判成盲写（没读过对方这一版），而树其实没变过。
    expect(lastWriterOf('new.ts')).toBeUndefined();
    expect(orch.branchSummary('call_test_writer')?.files).toBe(1);
  });

  it('结算后 merge_branch 把账落进会话树，并收回已清的账', async () => {
    const tree = new Map<string, string>();
    const seen: string[] = [];
    const port: BranchMergeCommitPort = {
      readCurrent: async (path) => tree.get(path) ?? null,
      atomicWrite: async (path, content) => { tree.set(path, content); },
      atomicRemove: async (path) => { tree.delete(path); },
    };
    const activityUpdates: SubagentActivity[] = [];
    const orch = orchestrator({
      tree,
      seen,
      overlay: true,
      commitPort: port,
      progress: {
        onDone: (a) => activityUpdates.push(a),
        onMergeState: (a) => activityUpdates.push(a),
      },
    });

    const delegation = await orch.execute(delegationCall('test_writer'));
    expect(delegation.success).toBe(true);
    expect(tree.has('new.ts')).toBe(false);
    // B-P3a-4：结算事件就带支账摘要（卡片的「待合并」事实源）。
    expect(activityUpdates.at(-1)?.changeSet).toMatchObject({ files: 1, notMerged: true });

    const merged = await orch.executeMerge({
      id: 'merge_1',
      index: 0,
      function: { name: 'merge_branch', arguments: JSON.stringify({ call_id: 'call_test_writer' }) },
    });
    expect(merged.success).toBe(true);
    expect(tree.get('new.ts')).toBe('export const a = 1;\n');
    // B-P3a-4：合并成功后同一张卡收到一次刷新，账已归零。
    expect(activityUpdates.at(-1)?.changeSet).toMatchObject({ files: 0 });
    expect(activityUpdates.at(-1)?.sequence).toBeGreaterThan(activityUpdates.at(-2)?.sequence ?? 0);
    // 账已清空：再合一次不再有账（诚实错误，而不是重复写一遍）。
    expect(orch.branchSummary('call_test_writer')).toBeUndefined();
    const again = await orch.executeMerge({
      id: 'merge_2',
      index: 0,
      function: { name: 'merge_branch', arguments: JSON.stringify({ call_id: 'call_test_writer' }) },
    });
    expect(again.success).toBe(false);
    expect(String(again.error)).toContain('No branch account');
  });

  it('开关缺席（默认）：与今天逐字节一致，写透落树且无 ChangeSet', async () => {
    const tree = new Map<string, string>();
    const seen: string[] = [];
    const capture = { prompt: '' };
    const orch = orchestrator({ tree, seen, overlay: false, capture });

    const result = await orch.execute(delegationCall('test_writer'));
    // 开关缺席时不注入任何 overlay 事实——与今天逐字节一致。
    expect(capture.prompt).not.toContain('[branch overlay]');
    expect(result.success).toBe(true);
    const sub = result.result as SubagentResult & { changeSet?: BranchOverlaySummary };
    expect(seen).toContain('write_file');
    expect(sub.changeSet).toBeUndefined();
    expect(tree.get('new.ts')).toBe('export const a = 1;\n');
    // 写透仍走既有所有权门：这条路径已经记下了写它与版本。
    expect(lastWriterOf('new.ts')).toBeDefined();
    expect(orch.branchSummary('call_test_writer')).toBeUndefined();
  });
});
