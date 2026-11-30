import { describe, expect, it } from 'bun:test';
import { chunkMessagesByBytes, createSessionMessageCache, isMessageOffsetMismatch, planMessageWrite } from '../sessionMessagePersistence';
import type { Message } from '../../shared/types';

const msg = (content: string): Message => ({ role: 'user', content }) as Message;

describe('planMessageWrite', () => {
  it('首次保存整段写入', () => {
    const messages = [msg('a'), msg('b')];
    expect(planMessageWrite(undefined, messages)).toEqual({ offset: 0, items: messages, reset: true });
  });

  it('纯追加只发新增尾巴', () => {
    const a = msg('a');
    const b = msg('b');
    const c = msg('c');
    expect(planMessageWrite([a, b], [a, b, c])).toEqual({ offset: 2, items: [c], reset: false });
  });

  it('没有变化时不写', () => {
    const a = msg('a');
    expect(planMessageWrite([a], [a])).toEqual({ offset: 1, items: [], reset: false });
  });

  it('尾部消息被替换时从该条重写，而不是整份', () => {
    const a = msg('a');
    const oldB = msg('b');
    const newB = msg('b-2');
    expect(planMessageWrite([a, oldB], [a, newB])).toEqual({ offset: 1, items: [newB], reset: true });
  });

  it('变短时截断尾巴', () => {
    const a = msg('a');
    const b = msg('b');
    expect(planMessageWrite([a, b], [a])).toEqual({ offset: 1, items: [], reset: true });
  });

  it('中段 compaction 从第一个不同处重写', () => {
    const a = msg('a');
    const b = msg('b');
    const c = msg('c');
    const compacted = msg('summary');
    expect(planMessageWrite([a, b, c], [a, compacted])).toEqual({ offset: 1, items: [compacted], reset: true });
  });
});

describe('chunkMessagesByBytes', () => {
  it('按序列化字节切块且不拆单条', () => {
    const items = Array.from({ length: 5 }, (_, index) => msg('x'.repeat(300)));
    const chunks = chunkMessagesByBytes(items, 700);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toEqual(items);
    for (const chunk of chunks) expect(chunk.length).toBeGreaterThan(0);
  });

  it('单条超限仍独占一块', () => {
    const huge = msg('x'.repeat(2_000));
    expect(chunkMessagesByBytes([huge], 700)).toEqual([[huge]]);
  });
});

describe('createSessionMessageCache', () => {
  it('按会话隔离并淘汰最旧的一份', () => {
    const cache = createSessionMessageCache(2);
    const a = msg('a');
    cache.remember('s1', [a]);
    cache.remember('s2', [a]);
    cache.remember('s3', [a]);
    expect(cache.plan('s1', [a]).reset).toBe(true);
    expect(cache.plan('s3', [a]).reset).toBe(false);
  });

  it('识别 offset 不一致（回落整段重写的唯一触发条件）', () => {
    expect(isMessageOffsetMismatch(new Error('message offset 12 does not match sidecar 9'))).toBe(true);
    expect(isMessageOffsetMismatch(new Error('message sidecar count mismatch: 3 != 4'))).toBe(true);
    expect(isMessageOffsetMismatch(new Error('message offset 9 beyond sidecar 3'))).toBe(true);
    expect(isMessageOffsetMismatch(new Error('disk full'))).toBe(false);
  });
});
