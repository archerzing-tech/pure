import { describe, expect, it } from 'bun:test';
import {
  hashChangeContent,
  planMerge,
  type BranchChange,
  type ChangeKind,
} from '../branchChangeSet';

/** 一笔账：baseContent/branchContent 为 null 表示那一方不存在。 */
function entry(
  path: string,
  kind: ChangeKind,
  baseContent: string | null,
  branchContent: string | null,
): BranchChange {
  return {
    path,
    kind,
    baseHash: baseContent === null ? '' : hashChangeContent(baseContent),
    branchHash: branchContent === null ? null : hashChangeContent(branchContent),
  };
}

function contents(record: Record<string, string | null>): Map<string, string | null> {
  return new Map(Object.entries(record));
}

function baseOf(record: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(record));
}

describe('planMerge 三路表', () => {
  it('主树未变、支改了 → 落支版本', () => {
    const change = entry('a.ts', 'modify', 'base', 'next');
    const plan = planMerge([change], contents({ 'a.ts': 'base' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'next' }));
    expect(plan).toEqual({ kind: 'clean', files: [change] });
  });

  it('两边改成同一版 → no-op（empty）', () => {
    const change = entry('a.ts', 'modify', 'base', 'next');
    const plan = planMerge([change], contents({ 'a.ts': 'next' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'next' }));
    expect(plan).toEqual({ kind: 'empty' });
  });

  it('两边改成不同版 → conflict both-changed', () => {
    const change = entry('a.ts', 'modify', 'base', 'theirs');
    const plan = planMerge([change], contents({ 'a.ts': 'ours' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'theirs' }));
    expect(plan).toEqual({ kind: 'conflict', paths: ['a.ts'], reason: 'both-changed' });
  });

  it('支删了、主树改了 → delete-vs-modify', () => {
    const change = entry('a.ts', 'delete', 'base', null);
    const plan = planMerge([change], contents({ 'a.ts': 'ours' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': null }));
    expect(plan).toEqual({ kind: 'conflict', paths: ['a.ts'], reason: 'delete-vs-modify' });
  });

  it('主树删了、支改了 → delete-vs-modify', () => {
    const change = entry('a.ts', 'modify', 'base', 'theirs');
    const plan = planMerge([change], contents({ 'a.ts': null }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'theirs' }));
    expect(plan).toEqual({ kind: 'conflict', paths: ['a.ts'], reason: 'delete-vs-modify' });
  });

  it('主树未变、支删了 → clean delete', () => {
    const change = entry('a.ts', 'delete', 'base', null);
    const plan = planMerge([change], contents({ 'a.ts': 'base' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': null }));
    expect(plan).toEqual({ kind: 'clean', files: [change] });
  });

  it('当前不存在、支新建 → clean create', () => {
    const change = entry('a.ts', 'create', null, 'new');
    const plan = planMerge([change], contents({}), baseOf({}), contents({ 'a.ts': 'new' }));
    expect(plan).toEqual({ kind: 'clean', files: [change] });
  });

  it('同名新建撞上已有文件 → conflict both-changed', () => {
    const change = entry('a.ts', 'create', null, 'mine');
    const plan = planMerge([change], contents({ 'a.ts': 'theirs' }), baseOf({}), contents({ 'a.ts': 'mine' }));
    expect(plan).toEqual({ kind: 'conflict', paths: ['a.ts'], reason: 'both-changed' });
  });

  it('空账 → empty', () => {
    expect(planMerge([], contents({}), baseOf({}), contents({}))).toEqual({ kind: 'empty' });
  });

  it('二进制只做相等比较：同一版收敛、不同版冲突', () => {
    const binary = '\u0000\u0001\u0002\u0003';
    const same = entry('logo.png', 'modify', 'old-bytes', binary);
    expect(planMerge([same], contents({ 'logo.png': binary }), baseOf({ 'logo.png': 'old-bytes' }), contents({ 'logo.png': binary })))
      .toEqual({ kind: 'empty' });

    const differs = entry('logo.png', 'modify', 'old-bytes', binary);
    expect(planMerge([differs], contents({ 'logo.png': 'other-bytes' }), baseOf({ 'logo.png': 'old-bytes' }), contents({ 'logo.png': binary })))
      .toEqual({ kind: 'conflict', paths: ['logo.png'], reason: 'both-changed' });
  });
});

describe('planMerge 的 stale 防护', () => {
  it('缺基线 → stale，不猜「没改」', () => {
    const change = entry('a.ts', 'modify', 'base', 'next');
    const plan = planMerge([change], contents({ 'a.ts': 'base' }), baseOf({}), contents({ 'a.ts': 'next' }));
    expect(plan).toEqual({ kind: 'stale', paths: ['a.ts'] });
  });

  it('baseHash 与基线内容不符 → stale', () => {
    const change = { ...entry('a.ts', 'modify', 'base', 'next'), baseHash: hashChangeContent('别的版本') };
    const plan = planMerge([change], contents({ 'a.ts': 'base' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'next' }));
    expect(plan).toEqual({ kind: 'stale', paths: ['a.ts'] });
  });

  it('branchHash 与支内容不符 → stale', () => {
    const change = { ...entry('a.ts', 'modify', 'base', 'next'), branchHash: hashChangeContent('别的版本') };
    const plan = planMerge([change], contents({ 'a.ts': 'base' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'next' }));
    expect(plan).toEqual({ kind: 'stale', paths: ['a.ts'] });
  });

  it('create 声明但基线已存在 → stale', () => {
    const change = entry('a.ts', 'create', 'base', 'new');
    const plan = planMerge([change], contents({}), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'new' }));
    expect(plan).toEqual({ kind: 'stale', paths: ['a.ts'] });
  });

  it('delete 声明却带支内容哈希 → stale', () => {
    const change = { ...entry('a.ts', 'delete', 'base', null), branchHash: hashChangeContent('next') };
    const plan = planMerge([change], contents({ 'a.ts': 'base' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'next' }));
    expect(plan).toEqual({ kind: 'stale', paths: ['a.ts'] });
  });

  it('同一路径两笔写 → stale（账不能猜哪一笔算数）', () => {
    const first = entry('a.ts', 'modify', 'base', 'one');
    const second = entry('a.ts', 'modify', 'base', 'two');
    const plan = planMerge([first, second], contents({ 'a.ts': 'base' }), baseOf({ 'a.ts': 'base' }), contents({ 'a.ts': 'two' }));
    expect(plan).toEqual({ kind: 'stale', paths: ['a.ts'] });
  });

  it('stale 优先于 conflict：宁可不合，也不猜', () => {
    const stale = entry('a.ts', 'modify', 'base', 'next');
    const conflict = entry('b.ts', 'modify', 'base', 'theirs');
    const plan = planMerge(
      [stale, conflict],
      contents({ 'a.ts': 'base', 'b.ts': 'ours' }),
      baseOf({ 'b.ts': 'base' }),
      contents({ 'a.ts': 'next', 'b.ts': 'theirs' }),
    );
    expect(plan).toEqual({ kind: 'stale', paths: ['a.ts'] });
  });
});

describe('planMerge 的全有或全无', () => {
  it('一笔冲突就整份不合，clean 的路径也不进计划', () => {
    const clean = entry('a.ts', 'modify', 'base', 'next');
    const conflict = entry('b.ts', 'modify', 'base', 'theirs');
    const plan = planMerge(
      [clean, conflict],
      contents({ 'a.ts': 'base', 'b.ts': 'ours' }),
      baseOf({ 'a.ts': 'base', 'b.ts': 'base' }),
      contents({ 'a.ts': 'next', 'b.ts': 'theirs' }),
    );
    expect(plan).toEqual({ kind: 'conflict', paths: ['b.ts'], reason: 'both-changed' });
  });

  it('clean 的路径按路径排序，输出稳定', () => {
    const a = entry('b.ts', 'modify', 'base', 'next');
    const b = entry('a.ts', 'modify', 'base', 'next');
    const plan = planMerge(
      [a, b],
      contents({ 'a.ts': 'base', 'b.ts': 'base' }),
      baseOf({ 'a.ts': 'base', 'b.ts': 'base' }),
      contents({ 'a.ts': 'next', 'b.ts': 'next' }),
    );
    expect(plan).toEqual({ kind: 'clean', files: [b, a] });
  });

  it('不改入参，同一输入两次结果一致', () => {
    const change = Object.freeze(entry('a.ts', 'modify', 'base', 'next'));
    const changes = Object.freeze([change]);
    const current = contents({ 'a.ts': 'base' });
    const base = baseOf({ 'a.ts': 'base' });
    const branch = contents({ 'a.ts': 'next' });

    const before = JSON.stringify([changes, [...current], [...base], [...branch]]);
    const first = planMerge(changes, current, base, branch);
    const second = planMerge(changes, current, base, branch);
    const after = JSON.stringify([changes, [...current], [...base], [...branch]]);

    expect(first).toEqual(second);
    expect(after).toBe(before);
  });
});
