// src/shared/__tests__/evictedHistory.test.ts
// P2-3 已驱逐历史回取纯函数契约：追加有界、按条数/总字符丢最旧、关键词全部
// 命中且大小写不敏感、按 role/summary 过滤、空查询回最近条目、结果如实标注归档。
import { describe, it, expect } from 'bun:test';
import {
  appendEvictedMessages,
  appendSummaryToHistory,
  formatEvictedHistorySearch,
  searchEvictedHistory,
} from '../evictedHistory';
import type { Message } from '../types';

function entry(seq: number, role: string, text: string, toolName?: string) {
  return { seq, kind: 'message' as const, role, ...(toolName ? { toolName } : {}), text };
}

describe('evictedHistory', () => {
  it('appends evicted messages with tool names and tool-call arguments', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'fix the login bug' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', index: 0, function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' } }] },
      { role: 'tool', content: 'line one\nline two', toolCallId: 'c1', toolName: 'read_file' },
      { role: 'system', content: 'internal block is not archived as a message' },
    ];
    const out = appendEvictedMessages([], msgs, 1);
    expect(out.entries.map((e) => e.role)).toEqual(['user', 'assistant', 'tool']);
    expect(out.entries[1].text).toContain('read_file');
    expect(out.entries[1].text).toContain('src/a.ts');
    expect(out.entries[2].text).toContain('[tool result: read_file]');
    expect(out.nextSeq).toBe(4);
    expect(out.added).toBe(3);
  });

  it('caps entries and total characters by dropping the oldest first', () => {
    const msgs = Array.from({ length: 5 }, (_, i) => ({ role: 'user' as const, content: `m${i} ${'x'.repeat(50)}` }));
    const byCount = appendEvictedMessages([], msgs, 1, { maxEntries: 2 });
    expect(byCount.entries.map((e) => e.seq)).toEqual([4, 5]);
    const byChars = appendEvictedMessages([], msgs, 1, { maxTotalChars: 130 });
    expect(byChars.entries.length).toBeGreaterThan(0);
    expect(byChars.entries.reduce((n, e) => n + e.text.length, 0)).toBeLessThanOrEqual(130);
    expect(byChars.entries.at(-1)?.text).toContain('m4');
  });

  it('search requires every keyword (case-insensitive) and returns newest first', () => {
    const entries = [
      entry(1, 'tool', 'error: port 3000 already in use', 'execute_command'),
      entry(2, 'user', '请修复 Port 3000 占用问题'),
      entry(3, 'tool', 'all tests passed', 'execute_command'),
    ];
    const hit = searchEvictedHistory(entries, 'port 3000');
    expect(hit.totalMatches).toBe(2);
    expect(hit.matches.map((e) => e.seq)).toEqual([2, 1]);
    expect(searchEvictedHistory(entries, 'port 4000').totalMatches).toBe(0);
  });

  it('filters by role and summary kind, and empty query lists recent entries', () => {
    const base = appendEvictedMessages([], [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'tool', content: 't1', toolCallId: 'c1', toolName: 'read_file' },
    ], 1);
    const withSummary = appendSummaryToHistory(base.entries, 'Earlier conversation summary: s1', base.nextSeq);
    expect(searchEvictedHistory(withSummary.entries, 'u1', { role: 'user' }).totalMatches).toBe(1);
    expect(searchEvictedHistory(withSummary.entries, 'u1', { role: 'tool' }).totalMatches).toBe(0);
    expect(searchEvictedHistory(withSummary.entries, 's1', { role: 'summary' }).totalMatches).toBe(1);
    const recent = searchEvictedHistory(withSummary.entries, '', { limit: 2 });
    expect(recent.matches.map((e) => e.seq)).toEqual([4, 3]);
  });

  it('formats a read-only archive notice, empty-archive notice and no-match hint', () => {
    expect(formatEvictedHistorySearch({ matches: [], totalMatches: 0 }, { query: 'x', archiveSize: 0 }))
      .toContain('No evicted history yet');
    const entries = [entry(7, 'tool', 'build output line', 'execute_command')];
    const found = formatEvictedHistorySearch(searchEvictedHistory(entries, 'build'), { query: 'build', archiveSize: 1 });
    expect(found).toContain('read-only archive');
    expect(found).toContain('not part of the live window');
    expect(found).toContain('[#7 tool execute_command]');
    expect(found).toContain('build output line');
    const miss = formatEvictedHistorySearch(searchEvictedHistory(entries, 'zzz'), { query: 'zzz', archiveSize: 1 });
    expect(miss).toContain('No archived history entry matches');
  });
});
