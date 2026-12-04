import { describe, expect, test } from 'bun:test';
import { BRANCH_OVERLAY_LIMITS, BranchWriteLedger } from '../branchWriteLedger';
import { hashChangeContent } from '../../shared/branchChangeSet';

/** 同一个文件的不同写法必须落到同一个键（与宿主注入的 keyOf 同口径）。 */
function ledger(callId = 'call_1'): BranchWriteLedger {
  return new BranchWriteLedger(callId, (path) => path.replace(/^\.\//, '').replace(/\\/g, '/'));
}

const KB = 1024;

describe('BranchWriteLedger (B-P3a-2a)', () => {
  test('没有基线就拒绝改写，一个字节都不收', () => {
    const l = ledger();
    const result = l.store('src/a.ts', 'x', 'modify');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('no base version');
    expect(l.summary()).toMatchObject({ files: 0, bytes: 0, notMerged: true });
    expect(l.toChangeSet().changes).toEqual([]);
  });

  test('读到「不存在」后 create 成账，支读自己的写', () => {
    const l = ledger();
    l.noteRead('src/new.ts', null);
    const result = l.store('src/new.ts', 'export const a = 1;\n', 'create');
    expect(result.ok).toBe(true);
    expect(l.hasEntry('src/new.ts')).toBe(true);
    expect(l.content('src/new.ts')).toBe('export const a = 1;\n');
    expect(l.entry('src/new.ts')?.kind).toBe('create');
  });

  test('读到一版后 modify 成账，基线保留', () => {
    const l = ledger();
    l.noteRead('src/a.ts', 'old\n');
    expect(l.store('src/a.ts', 'new\n', 'modify').ok).toBe(true);
    expect(l.baseOf('src/a.ts')).toBe('old\n');
    expect(l.content('src/a.ts')).toBe('new\n');
  });

  test('第二次读不重拍基线：基线是支第一次看到的那版', () => {
    const l = ledger();
    l.noteRead('src/a.ts', 'v1\n');
    l.noteRead('src/a.ts', 'v2 (someone else rewrote it)\n');
    expect(l.baseOf('src/a.ts')).toBe('v1\n');
  });

  test('声明与基线不自洽：已存在的文件不能当 create，不存在的不能当 modify', () => {
    const existing = ledger();
    existing.noteRead('src/a.ts', 'old\n');
    const asCreate = existing.store('src/a.ts', 'new\n', 'create');
    expect(asCreate.ok).toBe(false);
    if (!asCreate.ok) expect(asCreate.error).toContain('not a create');
    expect(existing.summary().files).toBe(0);

    const missing = ledger();
    missing.noteRead('src/new.ts', null);
    const asModify = missing.store('src/new.ts', 'new\n', 'modify');
    expect(asModify.ok).toBe(false);
    if (!asModify.ok) expect(asModify.error).toContain('not a modify');
    expect(missing.summary().files).toBe(0);
  });

  test('单文件超限拒绝，账与总量都不变，并明说会话树没被碰过', () => {
    const l = ledger();
    l.noteRead('src/big.ts', 'old');
    l.noteRead('src/ok.ts', null);
    expect(l.store('src/ok.ts', 'ok', 'create').ok).toBe(true);
    const before = l.summary();

    const over = 'x'.repeat(BRANCH_OVERLAY_LIMITS.maxFileBytes + 1);
    const result = l.store('src/big.ts', over, 'modify');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('per-file overlay limit');
      expect(result.error).toContain('NOT touched');
    }
    expect(l.summary()).toEqual(before);
  });

  test('文件数上限：第 201 个文件诚实拒绝', () => {
    const l = ledger();
    for (let i = 0; i < BRANCH_OVERLAY_LIMITS.maxFiles; i += 1) {
      const path = `src/f${i}.ts`;
      l.noteRead(path, null);
      expect(l.store(path, 'x', 'create').ok).toBe(true);
    }
    expect(l.summary().files).toBe(BRANCH_OVERLAY_LIMITS.maxFiles);

    l.noteRead('src/overflow.ts', null);
    const result = l.store('src/overflow.ts', 'x', 'create');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('overlay limit');
    expect(l.summary().files).toBe(BRANCH_OVERLAY_LIMITS.maxFiles);
  });

  test('总量上限：多文件累积越线时拒绝新文件', () => {
    const l = ledger();
    // 单文件刚好在 256KB 以下，靠文件数把总量推过 5MB（5,242,880 字节）。
    const chunk = 'x'.repeat(250 * KB);
    const fits = Math.floor(BRANCH_OVERLAY_LIMITS.maxTotalBytes / chunk.length);
    for (let i = 0; i < fits; i += 1) {
      const path = `src/m${i}.ts`;
      l.noteRead(path, null);
      expect(l.store(path, chunk, 'create').ok).toBe(true);
    }
    const totalBefore = l.summary().bytes;
    expect(totalBefore).toBe(fits * 250 * KB);

    l.noteRead('src/overflow.ts', null);
    const result = l.store('src/overflow.ts', chunk, 'create');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('overlay limit');
    expect(l.summary().bytes).toBe(totalBefore);
  });

  test('同一文件重写只按差额计总量', () => {
    const l = ledger();
    l.noteRead('src/a.ts', 'old');
    expect(l.store('src/a.ts', 'x'.repeat(1000), 'modify').ok).toBe(true);
    expect(l.summary().bytes).toBe(1000);
    expect(l.store('src/a.ts', 'x'.repeat(3000), 'modify').ok).toBe(true);
    expect(l.summary().bytes).toBe(3000);
    expect(l.summary().files).toBe(1);
    expect(l.entry('src/a.ts')?.kind).toBe('modify');
  });

  test('基线本身装不下：记 oversized，改写时给上限理由而不是「没读过」', () => {
    const l = ledger();
    l.noteRead('src/big.ts', 'x'.repeat(BRANCH_OVERLAY_LIMITS.maxFileBytes + 1));
    const result = l.store('src/big.ts', 'small', 'modify');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('per-file overlay limit');
      expect(result.error).not.toContain('no base version');
    }
  });

  test('summary 只说事实：新增/修改计数、字节数、未合并', () => {
    const l = ledger('call_abc');
    l.noteRead('src/a.ts', 'a');
    l.noteRead('src/b.ts', null);
    l.store('src/a.ts', 'aa', 'modify');
    l.store('src/b.ts', 'bb', 'create');
    expect(l.summary()).toEqual({ files: 2, created: 1, modified: 1, bytes: 4, notMerged: true });
  });

  test('toChangeSet 与 planMerge 同源哈希，按路径排序', () => {
    const l = ledger('call_abc');
    l.noteRead('src/z.ts', 'z-old');
    l.noteRead('src/a.ts', null);
    l.store('src/z.ts', 'z-new', 'modify');
    l.store('src/a.ts', 'a-new', 'create');

    const set = l.toChangeSet();
    expect(set.callId).toBe('call_abc');
    expect(set.epoch).toBe(0);
    expect(set.truncated).toBe(false);
    expect(set.changes.map((c) => c.path)).toEqual(['src/a.ts', 'src/z.ts']);
    expect(set.changes[0]).toMatchObject({
      kind: 'create',
      baseHash: hashChangeContent(''),
      branchHash: hashChangeContent('a-new'),
    });
    expect(set.changes[1]).toMatchObject({
      kind: 'modify',
      baseHash: hashChangeContent('z-old'),
      branchHash: hashChangeContent('z-new'),
    });
  });

  test('epoch 透传：同路径不同代的账不混', () => {
    const l = ledger();
    expect(l.toChangeSet(3).epoch).toBe(3);
  });

  test('keyOf 归一：同一文件的两种写法只记一次', () => {
    const l = ledger();
    l.noteRead('./src/a.ts', 'old');
    l.store('src\\a.ts', 'new', 'modify');
    expect(l.hasEntry('src/a.ts')).toBe(true);
    expect(l.summary().files).toBe(1);
  });

  test('空路径拒绝', () => {
    const l = ledger();
    const result = l.store('', 'x', 'create');
    expect(result.ok).toBe(false);
    expect(l.summary().files).toBe(0);
  });

  test('无写账时零状态：摘要全零、变更集为空', () => {
    const l = ledger();
    expect(l.summary()).toEqual({ files: 0, created: 0, modified: 0, bytes: 0, notMerged: true });
    expect(l.toChangeSet().changes).toEqual([]);
  });
});
