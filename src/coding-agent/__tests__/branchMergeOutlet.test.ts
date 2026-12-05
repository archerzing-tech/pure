// merge_branch 的执行面（B-P3a-3）：call_id 归属、在飞拒绝、部分合并后的
// 划账、冲突零写与账本保留。合不合由模型请求，怎么落盘由端口保证——这里
// 钉住编排器这一侧的编排语义。

import { describe, expect, it } from 'bun:test';
import type { ToolAdapter, ToolCall, ToolResult } from '../../shared/types';
import type { BranchRawRead } from '../../shared/branchOverlayPort';
import type { BranchMergeCommitPort } from '../../shared/branchMergeCommit';
import { BranchMergeOutlet } from '../branchMergeOutlet';
import { BranchWriteLedger } from '../branchWriteLedger';
import { BranchToolOverlay } from '../branchToolOverlay';

function call(name: string, args: Record<string, unknown>): ToolCall {
  return { id: `call_${name}`, index: 0, function: { name, arguments: JSON.stringify(args) } };
}

function ledgerWith(entries: Array<[path: string, base: string | null, content: string]>): BranchWriteLedger {
  const ledger = new BranchWriteLedger('call_branch');
  for (const [path, base, content] of entries) {
    ledger.noteRead(path, base);
    const stored = ledger.store(path, content, base === null ? 'create' : 'modify');
    if (!stored.ok) throw new Error(stored.error);
  }
  return ledger;
}

function portSpy(initial: Record<string, string> = {}) {
  const tree = new Map(Object.entries(initial));
  const writes: Array<[string, string]> = [];
  const port: BranchMergeCommitPort = {
    async readCurrent(path) {
      return tree.has(path) ? tree.get(path)! : null;
    },
    async atomicWrite(path, content) {
      writes.push([path, content]);
      tree.set(path, content);
    },
    async atomicRemove(path) {
      tree.delete(path);
    },
  };
  return { port, tree, writes };
}

function deps(options: {
  ledger?: BranchWriteLedger;
  port?: BranchMergeCommitPort;
  running?: boolean;
  known?: string[];
}) {
  const dropped: string[] = [];
  return {
    dropped,
    deps: {
      port: options.port,
      ledger: (callId: string) => (callId === (options.ledger?.callId ?? 'call_branch') ? options.ledger : undefined),
      isRunning: () => options.running ?? false,
      listCallIds: () => options.known ?? [],
      dropLedger: (callId: string) => { dropped.push(callId); },
    },
  };
}

describe('BranchMergeOutlet（merge_branch 执行面）', () => {
  it('合并 clean 路径：落盘、从账里划掉已合路径，未合路径保留', async () => {
    const ledger = ledgerWith([
      ['a.ts', 'base-a\n', 'next-a\n'],
      ['b.ts', 'base-b\n', 'next-b\n'],
    ]);
    const spy = portSpy({ 'a.ts': 'base-a\n', 'b.ts': 'base-b\n' });
    const { deps: d, dropped } = deps({ ledger, port: spy.port, known: ['call_branch'] });
    const outlet = new BranchMergeOutlet(d);

    const result = await outlet.executeMerge(call('merge_branch', { call_id: 'call_branch', paths: ['a.ts'] }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('a.ts');
    expect(String(result.result)).toContain('1 path(s)');
    expect(spy.tree.get('a.ts')).toBe('next-a\n');
    expect(spy.tree.get('b.ts')).toBe('base-b\n');
    expect(ledger.size).toBe(1);
    expect(dropped).toEqual([]);
  });

  it('全部合完：账本清空并收回（再合会得到“没有账”的诚实错误）', async () => {
    const ledger = ledgerWith([['a.ts', 'base\n', 'next\n']]);
    const spy = portSpy({ 'a.ts': 'base\n' });
    const { deps: d, dropped } = deps({ ledger, port: spy.port });
    const outlet = new BranchMergeOutlet(d);

    const result = await outlet.executeMerge(call('merge_branch', { call_id: 'call_branch' }));
    expect(result.success).toBe(true);
    expect(ledger.size).toBe(0);
    expect(dropped).toEqual(['call_branch']);
  });

  it('支还在跑：拒绝合并，主树一个字节都不写', async () => {
    const ledger = ledgerWith([['a.ts', 'base\n', 'next\n']]);
    const spy = portSpy({ 'a.ts': 'base\n' });
    const { deps: d } = deps({ ledger, port: spy.port, running: true });
    const outlet = new BranchMergeOutlet(d);

    const result = await outlet.executeMerge(call('merge_branch', { call_id: 'call_branch' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('still running');
    expect(spy.writes).toEqual([]);
    expect(ledger.size).toBe(1);
  });

  it('主树已变（conflict）：拒绝、零写、账本原样保留', async () => {
    const ledger = ledgerWith([['a.ts', 'base\n', 'next\n']]);
    const spy = portSpy({ 'a.ts': 'someone-else\n' });
    const { deps: d } = deps({ ledger, port: spy.port });
    const outlet = new BranchMergeOutlet(d);

    const result = await outlet.executeMerge(call('merge_branch', { call_id: 'call_branch' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('changed in both');
    expect(spy.writes).toEqual([]);
    expect(ledger.size).toBe(1);
  });

  it('未知 call_id：列出本会话仍有账的 id', async () => {
    const spy = portSpy();
    const { deps: d } = deps({ port: spy.port, known: ['call_other'] });
    const outlet = new BranchMergeOutlet(d);

    const result = await outlet.executeMerge(call('merge_branch', { call_id: 'call_missing' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('call_other');
  });

  it('宿主没有原子写端口：诚实拒绝，不退化成直接写文件', async () => {
    const ledger = ledgerWith([['a.ts', 'base\n', 'next\n']]);
    const { deps: d } = deps({ ledger });
    const outlet = new BranchMergeOutlet(d);

    const result = await outlet.executeMerge(call('merge_branch', { call_id: 'call_branch' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('no atomic write port');
    expect(ledger.size).toBe(1);
  });

  it('子代理不能自合：overlay 在工具面直接拒绝，不触达宿主', async () => {
    const ledger = ledgerWith([['a.ts', 'base\n', 'next\n']]);
    let hostCalls = 0;
    const host: ToolAdapter = {
      getTools: () => [],
      getMetadata: () => undefined,
      execute: async (toolCall: ToolCall): Promise<ToolResult> => {
        hostCalls += 1;
        return { id: toolCall.id, toolName: toolCall.function.name, success: true, result: 'host', duration: 0 };
      },
    };
    const rawPort = {
      readBranchFile: async (): Promise<BranchRawRead> => ({ ok: true, content: 'base\n' }),
    };
    const overlay = new BranchToolOverlay(host, rawPort, ledger);

    const result = await overlay.execute(call('merge_branch', { call_id: 'call_branch' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('only the parent');
    expect(hostCalls).toBe(0);
  });
});
