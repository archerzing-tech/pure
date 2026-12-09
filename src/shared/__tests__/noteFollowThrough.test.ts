// src/shared/__tests__/noteFollowThrough.test.ts
// 跟做率是观测不是判决：它只回答「提醒之后三次调用里模型有没有换做法」。
// 断言集中在窗口边界与两个判定（edit_file / append、委派），不锁文案。

import { describe, it, expect } from 'bun:test';
import {
  createNoteFollowThrough,
  emptyNoteFollowThrough,
  FOLLOW_WINDOW_CALLS,
  normalizeNoteFollowThrough,
  type NoteFollowThroughStats,
} from '../noteFollowThrough';

const fresh = (): { stats: NoteFollowThroughStats; port: ReturnType<typeof createNoteFollowThrough> } => {
  const stats = emptyNoteFollowThrough();
  return { stats, port: createNoteFollowThrough(stats) };
};

describe('createNoteFollowThrough', () => {
  it('write 提醒后改用 edit_file 记一次跟做', () => {
    const { stats, port } = fresh();
    port.delivered('write');
    expect(port.observe('read_file', { path: 'a.ts' }, false)).toBe(false);
    expect(port.observe('edit_file', { path: 'a.ts' }, false)).toBe(true);
    expect(stats.writeNotes).toBe(1);
    expect(stats.writeFollowed).toBe(1);
  });

  it('append 整写算跟做，同窗口的第二次跟做不重复计', () => {
    const { stats, port } = fresh();
    port.delivered('write');
    port.observe('write_file', { path: 'a.ts', append: true }, false);
    port.observe('edit_file', { path: 'a.ts' }, false);
    expect(stats.writeFollowed).toBe(1);
  });

  it('窗口被读完还没换做法就不再记，隔得再远也不算', () => {
    const { stats, port } = fresh();
    port.delivered('write');
    for (let i = 0; i < FOLLOW_WINDOW_CALLS; i++) port.observe('read_file', { path: `f${i}` }, false);
    port.observe('edit_file', { path: 'a.ts' }, false);
    expect(stats.writeNotes).toBe(1);
    expect(stats.writeFollowed).toBe(0);
  });

  it('参数是原始 JSON 串时同样认 append', () => {
    const { stats, port } = fresh();
    port.delivered('write');
    port.observe('write_file', JSON.stringify({ path: 'a.ts', append: true }), false);
    expect(stats.writeFollowed).toBe(1);
  });

  it('parallel 提醒后只有真委派才算跟做', () => {
    const { stats, port } = fresh();
    port.delivered('parallel');
    port.observe('read_file', { path: 'a.ts' }, false);
    expect(port.observe('code_writer', {}, true)).toBe(true);
    expect(stats.parallelNotes).toBe(1);
    expect(stats.parallelFollowed).toBe(1);
  });

  it('新提醒重置窗口：上一条没跟做就是没跟做，不拿后面的行为补账', () => {
    const { stats, port } = fresh();
    port.delivered('write');
    port.observe('read_file', { path: 'a.ts' }, false);
    port.delivered('write');
    port.observe('edit_file', { path: 'a.ts' }, false);
    expect(stats.writeNotes).toBe(2);
    expect(stats.writeFollowed).toBe(1);
  });

  it('snapshot 是拷贝，不随后续计数变化', () => {
    const { port } = fresh();
    const snap = port.snapshot();
    port.delivered('write');
    expect(snap.writeNotes).toBe(0);
  });
});

describe('normalizeNoteFollowThrough', () => {
  it('负数、小数与超过提醒数的跟做都夹回合法值', () => {
    expect(normalizeNoteFollowThrough({ writeNotes: 2.7, writeFollowed: 5, parallelNotes: -1, parallelFollowed: 3 }))
      .toEqual({ writeNotes: 2, writeFollowed: 2, parallelNotes: 0, parallelFollowed: 0 });
  });

  it('缺字段按 0 处理（旧 stats.json 直接读）', () => {
    expect(normalizeNoteFollowThrough(undefined)).toEqual(emptyNoteFollowThrough());
  });
});
