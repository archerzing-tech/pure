// src/shared/__tests__/memoryReinjection.test.ts
// P2-5（W-1）：压缩后 session_memory 复注收紧的纯函数契约。

import { describe, it, expect } from 'bun:test';
import {
  MEMORY_REINJECTION_MAX_CHARS,
  compactSessionMemoryInjection,
  hasSessionMemoryInjection,
  isCompactedHistory,
  stripSessionMemoryInjection,
} from '../memoryReinjection';
import type { Message } from '../types';

describe('memoryReinjection — W-1 压缩后记忆复注', () => {
  it('把 7K 级 session_memory 压到有界精简摘要，并保留关键条目与 adaptive_context', () => {
    const entries = Array.from({ length: 12 }, (_, i) =>
      `- Error lesson typescript failure ${i}: ${'x'.repeat(550)}`)
      .join('\n');
    const injection = [
      '<session_memory>',
      'Known error patterns (avoid repeating these calls):',
      entries,
      '</session_memory>',
      '',
      '<adaptive_context>',
      'Context facts (yours to weigh — the host does not prescribe an approach): keep this',
      '</adaptive_context>',
    ].join('\n');
    expect(injection.length).toBeGreaterThan(6_000);

    const compacted = compactSessionMemoryInjection(injection);
    const block = compacted.match(/<session_memory>[\s\S]*?<\/session_memory>/)?.[0] ?? '';
    expect(block.length).toBeLessThanOrEqual(MEMORY_REINJECTION_MAX_CHARS);
    expect(compacted).toContain('Restored memory brief');
    expect(compacted).toContain('typescript failure 0');
    expect(compacted).toContain('omitted from this brief');
    expect(compacted).toContain('<adaptive_context>');
    expect(compacted).toContain('keep this');
    expect(compacted).not.toContain('x'.repeat(300));
  });

  it('已有小块注入、无块注入时原样返回；strip 只去掉 session_memory', () => {
    const small = '<session_memory>\nUser preferences:\n- be brief\n</session_memory>\n\n<adaptive_context>\nfact\n</adaptive_context>';
    expect(compactSessionMemoryInjection(small)).toBe(small);
    expect(compactSessionMemoryInjection('<adaptive_context>\nfact\n</adaptive_context>')).toBe('<adaptive_context>\nfact\n</adaptive_context>');
    expect(stripSessionMemoryInjection(small)).toBe('<adaptive_context>\nfact\n</adaptive_context>');
  });

  it('识别历史中的记忆注入与压缩产物', () => {
    const injected: Message[] = [{ role: 'user', content: '<session_memory>\n...\n</session_memory>\nhello' }];
    expect(hasSessionMemoryInjection(injected)).toBe(true);
    expect(hasSessionMemoryInjection([{ role: 'system', content: '<session_memory>system</session_memory>' }])).toBe(false);
    expect(isCompactedHistory([{ role: 'system', content: 'Earlier conversation summary: old' }])).toBe(true);
    expect(isCompactedHistory([{ role: 'system', content: 'State restored after context compaction — files' }])).toBe(true);
    expect(isCompactedHistory([{ role: 'system', content: 'Task state (deterministic; facts from tool calls/results' }])).toBe(true);
    expect(isCompactedHistory([{ role: 'user', content: 'normal history' }])).toBe(false);
  });
});
