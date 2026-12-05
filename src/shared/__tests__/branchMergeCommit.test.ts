// 合并落盘的全有或全无（B-P3a-3）：冲突零写、中途失败按准备阶段读到的
// 原内容倒序回滚，回滚自身的失败也不能被说成「已恢复」。

import { describe, expect, it } from 'bun:test';
import { hashChangeContent, planMerge, type BranchChange, type ChangeKind } from '../branchChangeSet';
import { commitMergePlan, type BranchMergeCommitPort } from '../branchMergeCommit';

function change(path: string, kind: ChangeKind, base: string | null, branch: string | null): BranchChange {
  return {
    path,
    kind,
    baseHash: base === null ? '' : hashChangeContent(base),
    branchHash: branch === null ? null : hashChangeContent(branch),
  };
}

function maps(record: Record<string, string | null> = {}): Map<string, string | null> {
  return new Map(Object.entries(record));
}

function baseMap(record: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(record));
}

interface PortSpy {
  port: BranchMergeCommitPort;
  tree: Map<string, string>;
  writes: Array<[string, string]>;
  removals: string[];
  failWriteOn?: string;
  failRemoveOn?: string;
  failRollbackOn?: string;
}

function portSpy(initial: Record<string, string> = {}): PortSpy {
  const tree = new Map(Object.entries(initial));
  const writes: Array<[string, string]> = [];
  const removals: string[] = [];
  const spy: PortSpy = {
    tree,
    writes,
    removals,
    port: {
      async readCurrent(path) {
        return tree.has(path) ? tree.get(path)! : null;
      },
      async atomicWrite(path, content) {
        if (path === spy.failWriteOn) throw new Error(`disk full at ${path}`);
        // 回滚写失败单独注入：同一路径第二次写（即恢复写）才拦。
        if (path === spy.failRollbackOn && writes.some(([written]) => written === path)) {
          throw new Error(`rollback blocked at ${path}`);
        }
        writes.push([path, content]);
        tree.set(path, content);
      },
      async atomicRemove(path) {
        if (path === spy.failRemoveOn) throw new Error(`remove blocked at ${path}`);
        removals.push(path);
        tree.delete(path);
      },
    },
  };
  return spy;
}

describe('commitMergePlan（B-P3a-3 落盘）', () => {
  it('clean 计划：全部写入，delete 落删除，返回路径', async () => {
    const spy = portSpy({ 'keep.ts': 'keep\n', 'gone.ts': 'old\n' });
    const changes = [
      change('keep.ts', 'modify', 'base\n', 'new\n'),
      change('new.ts', 'create', null, 'created\n'),
      change('gone.ts', 'delete', 'old\n', null),
    ];
    const plan = planMerge(changes, maps({ 'keep.ts': 'base\n', 'gone.ts': 'old\n' }), baseMap({ 'keep.ts': 'base\n', 'gone.ts': 'old\n' }), maps({ 'keep.ts': 'new\n', 'new.ts': 'created\n' }));
    expect(plan.kind).toBe('clean');

    const result = await commitMergePlan(plan, maps({ 'keep.ts': 'new\n', 'new.ts': 'created\n', 'gone.ts': null }), spy.port);
    expect(result).toMatchObject({ ok: true, paths: ['gone.ts', 'keep.ts', 'new.ts'] });
    expect(spy.tree.get('keep.ts')).toBe('new\n');
    expect(spy.tree.get('new.ts')).toBe('created\n');
    expect(spy.tree.has('gone.ts')).toBe(false);
    expect(spy.removals).toContain('gone.ts');
  });

  it('conflict 计划：一个字节都不写', async () => {
    const spy = portSpy({ 'a.ts': 'mine\n' });
    const c = change('a.ts', 'modify', 'base\n', 'mine\n');
    const plan = planMerge([c], maps({ 'a.ts': 'theirs\n' }), baseMap({ 'a.ts': 'base\n' }), maps({ 'a.ts': 'mine\n' }));
    expect(plan.kind).toBe('conflict');
    const result = await commitMergePlan(plan, maps({ 'a.ts': 'mine\n' }), spy.port);
    expect(result).toMatchObject({ ok: false, reason: 'conflict' });
    expect(spy.writes).toEqual([]);
    expect(spy.removals).toEqual([]);
    expect(spy.tree.get('a.ts')).toBe('mine\n');
  });

  it('stale 计划：一个字节都不写', async () => {
    const spy = portSpy({ 'a.ts': 'base\n' });
    const c = change('a.ts', 'modify', 'base\n', 'next\n');
    // 基线缺席：缺基线走 stale（而不是把「主树不存在」误判成 delete-vs-modify）。
    const plan = planMerge([c], maps({ 'a.ts': 'base\n' }), baseMap({}), maps({ 'a.ts': 'next\n' }));
    expect(plan.kind).toBe('stale');
    const result = await commitMergePlan(plan, maps({ 'a.ts': 'next\n' }), spy.port);
    expect(result).toMatchObject({ ok: false, reason: 'stale' });
    expect(spy.writes).toEqual([]);
  });

  it('empty 计划：成功但不写任何路径', async () => {
    const spy = portSpy();
    const result = await commitMergePlan({ kind: 'empty' }, maps(), spy.port);
    expect(result).toEqual({ ok: true, paths: [] });
    expect(spy.writes).toEqual([]);
  });

  it('中途写失败：倒序把已改文件恢复为原内容，created 文件删掉，deleted 文件恢复', async () => {
    const spy = portSpy({ 'a.ts': 'a0\n', 'c.ts': 'c0\n' });
    const changes = [
      change('a.ts', 'modify', 'a0\n', 'a1\n'),
      change('b.ts', 'create', null, 'b1\n'),
      change('c.ts', 'delete', 'c0\n', null),
    ];
    const plan = planMerge(changes, maps({ 'a.ts': 'a0\n', 'c.ts': 'c0\n' }), baseMap({ 'a.ts': 'a0\n', 'c.ts': 'c0\n' }), maps({ 'a.ts': 'a1\n', 'b.ts': 'b1\n' }));
    expect(plan.kind).toBe('clean');
    spy.failRemoveOn = 'c.ts'; // 最后一笔（delete）失败：a.ts/create b.ts 已落，都要回滚。

    const result = await commitMergePlan(plan, maps({ 'a.ts': 'a1\n', 'b.ts': 'b1\n', 'c.ts': null }), spy.port);
    expect(result).toMatchObject({ ok: false, reason: 'write-failed' });
    expect(spy.tree.get('a.ts')).toBe('a0\n');
    expect(spy.tree.has('b.ts')).toBe(false);
    expect(spy.tree.get('c.ts')).toBe('c0\n');
    expect(spy.removals).toContain('b.ts');
    if (result.ok) throw new Error('expected the merge to fail');
    expect(String(result.error)).toContain('restored to their pre-merge content');
  });

  it('支内容与账内哈希不符：写前拒绝', async () => {
    const spy = portSpy({ 'a.ts': 'base\n' });
    const c = change('a.ts', 'modify', 'base\n', 'next\n');
    const plan = planMerge([c], maps({ 'a.ts': 'base\n' }), baseMap({ 'a.ts': 'base\n' }), maps({ 'a.ts': 'next\n' }));
    expect(plan.kind).toBe('clean');
    const result = await commitMergePlan(plan, maps({ 'a.ts': 'stale-content\n' }), spy.port);
    expect(result).toMatchObject({ ok: false, reason: 'invalid' });
    expect(spy.writes).toEqual([]);
  });

  it('回滚本身失败：如实报 rollback-failed，不谎称已恢复', async () => {
    const spy = portSpy({ 'a.ts': 'a0\n', 'b.ts': 'b0\n' });
    const changes = [change('a.ts', 'modify', 'a0\n', 'a1\n'), change('b.ts', 'modify', 'b0\n', 'b1\n')];
    const plan = planMerge(changes, maps({ 'a.ts': 'a0\n', 'b.ts': 'b0\n' }), baseMap({ 'a.ts': 'a0\n', 'b.ts': 'b0\n' }), maps({ 'a.ts': 'a1\n', 'b.ts': 'b1\n' }));
    expect(plan.kind).toBe('clean');
    spy.failWriteOn = 'b.ts';
    spy.failRollbackOn = 'a.ts';

    const result = await commitMergePlan(plan, maps({ 'a.ts': 'a1\n', 'b.ts': 'b1\n' }), spy.port);
    expect(result).toMatchObject({ ok: false, reason: 'rollback-failed' });
    if (result.ok) throw new Error('expected the merge to fail');
    expect(String(result.error)).toContain('Rollback was incomplete');
  });
});
