// src/harness/__tests__/ContextEngine.test.ts

import { describe, it, expect } from 'bun:test';
import { ContextEngine, DEFAULT_IMAGE_TOKEN_ESTIMATE, collectModifiedFilePaths, collectTouchedFilePaths, buildRehydrationMessage, estimateImageTokens, estimateTokens, microcompactWriteBodies } from '../ContextEngine';
import type { LLMAdapter, Message } from '../../shared/types';
import { DEFAULT_CACHE_WINDOW_CONFIG, planCompaction, takeCacheWindowDisclosure } from '../../shared/cacheWindow';

function makeMsgs(count: number, prefix = 'msg'): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    role: 'user' as const,
    content: `${prefix} ${i}`,
  }));
}

/** An atomic assistant+tool pair (one group in the compactor). */
function pair(id: string, content = `${id} result`): Message[] {
  return [
    { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', content, toolCallId: id, toolName: 'read_file' },
  ];
}

function call(id: string, name: string, args: Record<string, unknown>, result: string): Message[] {
  return [
    { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', content: result, toolCallId: id, toolName: name },
  ];
}

describe('ContextEngine', () => {
  it('passes through when under maxMessages', async () => {
    const engine = new ContextEngine({ maxMessages: 50 });
    const msgs = makeMsgs(20);
    const result = await engine.trim(msgs);
    expect(result).toHaveLength(20);
  });

  it('trims assistant/tool chatter to maxMessages while pinning user messages', async () => {
    const engine = new ContextEngine({ maxMessages: 5 });
    const msgs: Message[] = [
      { role: 'user', content: 'first ask' },
      ...pair('a'), ...pair('b'), ...pair('c'), ...pair('d'), // 8 chatter messages
      { role: 'user', content: 'follow-up ask' },
    ];
    const result = await engine.trim(msgs);
    expect(result.filter(m => m.role === 'user').map(m => m.content)).toEqual(['first ask', 'follow-up ask']);
    // The 5-message window bounds only the non-pinned chatter.
    expect(result.length).toBeLessThanOrEqual(2 + 5);
  });

  it('keeps system messages', async () => {
    const engine = new ContextEngine({ maxMessages: 3 });
    const msgs: Message[] = [
      { role: 'system', content: 'system prompt' },
      ...makeMsgs(10),
    ];
    const result = await engine.trim(msgs);
    expect(result[0].role).toBe('system');
    expect(result[0].content).toBe('system prompt');
  });

  it('preserves tool_call atomic pairs', async () => {
    const engine = new ContextEngine({ maxMessages: 3 });
    const msgs: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'read file' },
      { role: 'assistant', content: 'ok', toolCalls: [{ id: 'call_1', index: 0, function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', content: 'file content here', toolCallId: 'call_1', toolName: 'read_file' },
      { role: 'user', content: 'extra question' },
    ];

    const result = await engine.trim(msgs);

    // Should have system + the assistant/tool pair + (possibly) the extra question
    const hasAssistant = result.some(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.id === 'call_1'));
    const hasTool = result.some(m => m.role === 'tool' && m.toolCallId === 'call_1');
    expect(hasAssistant).toBe(true);
    expect(hasTool).toBe(true);
  });

  it('does not pull back an older assistant pair once it is evicted', async () => {
    const engine = new ContextEngine({ maxMessages: 2 });
    const msgs: Message[] = [...pair('call_evicted', 'old result'), ...pair('call_kept', 'new result')];

    const result = await engine.trim(msgs);

    // Only the newest pair fits the 2-message window; the older pair is
    // evicted whole — assistant and tool result go together, no pullback.
    const hasOld = result.some(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.id === 'call_evicted'));
    expect(hasOld).toBe(false);
    expect(result.some(m => m.toolCallId === 'call_kept')).toBe(true);
  });

  it('handles empty messages', async () => {
    const engine = new ContextEngine({ maxMessages: 10 });
    const result = await engine.trim([]);
    expect(result).toHaveLength(0);
  });

  it('keeps recent messages at tail', async () => {
    const engine = new ContextEngine({ maxMessages: 3 });
    const msgs = makeMsgs(20, 'msg');
    const result = await engine.trim(msgs);

    // Last 3 messages should be msg 17, 18, 19
    expect(result[result.length - 1].content).toBe('msg 19');
    expect(result[result.length - 2].content).toBe('msg 18');
  });

  it('keeps a contiguous recent suffix of work after a hard budget boundary', async () => {
    const engine = new ContextEngine({ maxMessages: 2 });
    const result = await engine.compact([
      { role: 'user', content: 'ask' },
      ...pair('p1'), ...pair('p2'), ...pair('p3'),
    ]);

    // The 2-message window keeps the newest pair whole; older work is evicted
    // from the top. The pinned user ask rides along outside the window.
    expect(result.messages.filter(m => m.role === 'assistant')).toHaveLength(1);
    expect(result.messages.at(-1)?.content).toBe('p3 result');
    expect(result.messages.some(m => m.role === 'user' && m.content === 'ask')).toBe(true);
  });

  // ═══ 8.1 — token budget primary ═══
  // When a token budget is configured (production always resolves one), the
  // message-count window no longer truncates: short turns are kept as long
  // as the provider window fits them. The count window governs only the
  // no-token-budget fallback path.

  it('keeps short turns far past the count window when the token budget allows', async () => {
    const engine = new ContextEngine({ maxMessages: 2, maxTokens: 10_000 });
    const msgs: Message[] = [];
    for (let i = 0; i < 30; i++) msgs.push(...pair(`p${i}`)); // 60 messages >> 2

    const result = await engine.compact(msgs);

    expect(result.messages).toHaveLength(60);
    expect(result.compacted).toBe(false);
    expect(result.evictedMessages).toBe(0);
    expect(result.overBudget).toBe(false);
  });

  it('still evicts by size when the token budget is the small bound', async () => {
    // maxMessages would keep everything here; tokens refuse. The weighting
    // must evict the oldest pairs, newest intact — the inverse of the count
    // fallback above.
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 220 });
    const bigPair = (id: string): Message[] => [
      { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', content: 'x'.repeat(550), toolCallId: id, toolName: 'read_file' }, // ~100 tokens
    ];
    const msgs: Message[] = [
      ...bigPair('p0'), ...bigPair('p1'), ...bigPair('p2'), ...bigPair('p3'), ...bigPair('p4'),
    ];

    const result = await engine.compact(msgs);

    expect(result.evictedMessages).toBeGreaterThanOrEqual(2);
    expect(result.messages.some(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.id === 'p0'))).toBe(false);
    expect(result.messages.some(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.id === 'p4'))).toBe(true);
    expect(result.messages.at(-1)?.content).toBe('x'.repeat(550));
  });

  it('prices assistant tool-call arguments into the window (wire payload, not just content)', async () => {
    // The exact 400-wedge shape from the field: write_file carries a whole
    // file in its arguments. Content-only estimating saw ~zero tokens here,
    // "compacted" to a window that still overflowed, and every subsequent
    // turn 400'd (context length) — the session wedged even on fresh input.
    const heavyPair = (id: string): Message[] => [
      { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: `/tmp/${id}.html`, content: 'x'.repeat(825) }) } }] },
      { role: 'tool', content: 'ok', toolCallId: id, toolName: 'write_file' },
    ];
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 500 });
    const msgs: Message[] = [...heavyPair('a0'), ...heavyPair('a1'), ...heavyPair('a2')];

    const result = await engine.compact(msgs);

    // ~207 est. tokens per pair (args are dense JSON, padded 4/3): a 500-token
    // window keeps only the newest two — the oldest pair must go, pairs intact.
    expect(result.compacted).toBe(true);
    expect(result.messages.some(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.id === 'a0'))).toBe(false);
    expect(result.messages.some(m => m.role === 'assistant' && m.toolCalls?.some(tc => tc.id === 'a2'))).toBe(true);
    expect(result.messages.some(m => m.role === 'tool' && m.toolCallId === 'a2')).toBe(true);
  });

  // ═══ LLM summary fallback (G-3 fix) ═══

  it('summarizes evicted messages when llm is provided', async () => {
    let seenPrompt = '';
    const llm = {
      stream: async function* () {
        yield { type: 'done' as const, content: '', toolCalls: [] };
      },
      complete: async (messages: Array<{ content?: string }>) => {
        seenPrompt = String(messages[0]?.content ?? '');
        return { content: 'KEY DECISIONS: used TypeScript, refactored core loop' };
      },
    };
    const engine = new ContextEngine({ maxMessages: 3, llm });
    const msgs: Message[] = [...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4')];
    const result = await engine.trim(msgs);

    const summary = result.find(m => m.content.startsWith('Earlier conversation summary:'));
    expect(summary).toBeDefined();
    // internal：适配器据此把缓存断点留在基础 system 段末尾，压缩不改写它。
    expect(summary).toMatchObject({ role: 'system', internal: true });
    expect(summary!.content).toContain('KEY DECISIONS: used TypeScript');
    // 摘要必须记下已完成的动作，否则下一回合会重做已经推过/验证过的事。
    expect(seenPrompt).toContain('already completed successfully');
    // Summary is inserted before the kept recent window
    expect(result.at(-1)?.content).toBe('p4 result');
  });

  it('reports L2 summary usage to onSummaryUsage and exposes summary/net-saved accounting', async () => {
    const reported: Array<{ promptTokens?: number; completionTokens?: number } | undefined> = [];
    const llm = {
      stream: async function* () {
        yield { type: 'done' as const, content: '', toolCalls: [] };
      },
      complete: async () => ({
        content: 'summary of evicted work',
        usage: { promptTokens: 1_200, completionTokens: 180 },
      }),
    };
    const engine = new ContextEngine({
      maxMessages: 3,
      llm,
      onSummaryUsage: (usage) => reported.push(usage),
    });
    const msgs: Message[] = [...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4')];
    const result = await engine.compact(msgs, { force: true });

    expect(result.summarized).toBe(true);
    expect(result.summaryUsage).toEqual({ promptTokens: 1_200, completionTokens: 180 });
    expect(reported).toEqual([{ promptTokens: 1_200, completionTokens: 180 }]);
    expect(typeof result.netSavedTokens).toBe('number');

    // 摘要失败也要把这次调用计进账（usage 为空），否则失败重试的成本会消失。
    reported.length = 0;
    const failing = new ContextEngine({
      maxMessages: 3,
      llm: {
        stream: async function* () {
          yield { type: 'done' as const, content: '', toolCalls: [] };
        },
        complete: async () => { throw new Error('llm down'); },
      },
      onSummaryUsage: (usage) => reported.push(usage),
    });
    await failing.compact(msgs, { force: true });
    expect(reported).toEqual([undefined]);

    // skipSummary 不发起调用，不能虚记一次。
    reported.length = 0;
    const skipped = new ContextEngine({ maxMessages: 3, llm, onSummaryUsage: (usage) => reported.push(usage) });
    await skipped.compact(msgs, { force: true, skipSummary: true });
    expect(reported).toEqual([]);
  });

  // 9.1 — the old gate ("only past 40 evicted messages") let a token-driven
  // overflow of a handful of messages drop content with NO summary at all.
  // That is exactly how an attachment path disappeared between turns. Every
  // eviction of real conversation is now summarized.
  it('summarizes a small eviction instead of silently dropping it', async () => {
    let calls = 0;
    const llm = {
      stream: async function* () {
        yield { type: 'done' as const, content: '', toolCalls: [] };
      },
      complete: async () => { calls++; return { content: 'summary of the evicted pair' }; },
    };
    const engine = new ContextEngine({ maxMessages: 8, llm });
    const msgs: Message[] = [...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4'), ...pair('p5')]; // 10 > 8: evicts one pair
    const result = await engine.compact(msgs);

    expect(calls).toBe(1);
    expect(result.evictedMessages).toBe(2);
    expect(result.summarized).toBe(true);
    expect(result.summaryUnavailable).toBe(false);
    expect(result.messages.some(m => m.content.startsWith('Earlier conversation summary:'))).toBe(true);
  });

  it('falls back to plain trim when the summary LLM call fails', async () => {
    const llm = {
      stream: async function* () {
        yield { type: 'done' as const, content: '', toolCalls: [] };
      },
      complete: async () => { throw new Error('llm down'); },
    };
    const engine = new ContextEngine({ maxMessages: 3, llm });
    const msgs: Message[] = [...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4')];
    const result = await engine.trim(msgs);

    expect(result.length).toBeLessThanOrEqual(3);
    expect(result.some(m => m.content.startsWith('Earlier conversation summary:'))).toBe(false);
  });

  it('returns structured metadata for explicit compaction without mutating input', async () => {
    const engine = new ContextEngine({ maxMessages: 2 });
    const msgs: Message[] = [{ role: 'user', content: 'ask' }, ...pair('p1'), ...pair('p2')];
    const result = await engine.compact(msgs, { force: true });

    expect(result.compacted).toBe(true);
    expect(result.evictedMessages).toBe(2);
    expect(result.summarized).toBe(false);
    expect(result.messages.map(message => message.content)).toEqual(['ask', '', 'p2 result']);
    expect(msgs).toHaveLength(5);
  });

  it('reports when older messages were trimmed without a summarizer', async () => {
    const engine = new ContextEngine({ maxMessages: 1 });
    const result = await engine.compact([...pair('p1'), ...pair('p2')]);

    expect(result.summaryUnavailable).toBe(true);
    expect(result.summarized).toBe(false);
  });

  // 刀3（2026-10-29 会话楔死修复）— stop-time salvage sheds without blocking
  // the stop on the summarizer: eviction still happens, the LLM is never
  // called, and the skip is a deliberate choice, not an outage.
  it('skipSummary sheds messages without calling the summarizer and reports no outage', async () => {
    let calls = 0;
    const llm = {
      stream: async function* () {
        yield { type: 'done' as const, content: '', toolCalls: [] };
      },
      complete: async () => { calls++; return { content: 'should not be called' }; },
    };
    const engine = new ContextEngine({ maxMessages: 8, llm });
    const msgs: Message[] = [...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4'), ...pair('p5')];
    const result = await engine.compact(msgs, { force: true, aggressive: true, skipSummary: true });

    expect(calls).toBe(0);
    expect(result.evictedMessages).toBe(2);
    expect(result.summarized).toBe(false);
    expect(result.summaryUnavailable).toBe(false);
    expect(result.messages.some(m => m.content.startsWith('Earlier conversation summary:'))).toBe(false);
  });

  it('does not retain an orphan tool result or an incomplete tool pair', async () => {
    const engine = new ContextEngine({ maxMessages: 10 });
    const msgs: Message[] = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'missing', index: 0, function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', content: 'orphan', toolCallId: 'orphan', toolName: 'read_file' },
      { role: 'user', content: 'latest' },
    ];

    const result = await engine.compact(msgs);

    expect(result.messages.map(message => message.content)).toEqual(['old', 'latest']);
    expect(result.evictedMessages).toBe(2);
  });

  it('keeps a newest atomic pair intact even when it exceeds the message window', async () => {
    const engine = new ContextEngine({ maxMessages: 1 });
    const pair: Message[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', index: 0, function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', content: 'result', toolCallId: 'call_1', toolName: 'read_file' },
    ];

    const result = await engine.compact(pair);

    expect(result.messages).toEqual(pair);
    expect(result.messages).toHaveLength(2);
    expect(result.compacted).toBe(true);
  });

  it('keeps all tool results for an assistant with parallel tool calls', async () => {
    const engine = new ContextEngine({ maxMessages: 4 });
    const msgs: Message[] = [
      { role: 'user', content: 'inspect both files' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call_a', index: 0, function: { name: 'read_file', arguments: '{"path":"a"}' } },
          { id: 'call_b', index: 1, function: { name: 'read_file', arguments: '{"path":"b"}' } },
        ],
      },
      { role: 'tool', content: 'a', toolCallId: 'call_a', toolName: 'read_file' },
      { role: 'tool', content: 'b', toolCallId: 'call_b', toolName: 'read_file' },
      { role: 'user', content: 'summarize' },
    ];

    const result = await engine.compact(msgs);

    expect(result.messages.some(message => message.toolCallId === 'call_a')).toBe(true);
    expect(result.messages.some(message => message.toolCallId === 'call_b')).toBe(true);
    expect(result.messages.filter(message => message.role === 'assistant')).toHaveLength(1);
  });

  it('counts tool schemas outside messages toward the token budget', async () => {
    const engine = new ContextEngine({
      maxMessages: 10,
      maxTokens: 100,
      tools: [{
        name: 'large_tool',
        description: 'tool',
        input_schema: { type: 'object', properties: { payload: { type: 'string', description: 'x'.repeat(800) } } },
      }],
    });
    const result = await engine.compact([{ role: 'user', content: 'latest' }]);

    expect(result.estimatedTokens).toBeGreaterThan(100);
    expect(result.overBudget).toBe(true);
  });

  it('keeps the newest message when the token budget is smaller than its content', async () => {
    const engine = new ContextEngine({ maxMessages: 10, maxTokens: 1 });
    const msgs = makeMsgs(2);

    const result = await engine.compact(msgs);

    expect(result.messages.at(-1)?.content).toBe('msg 1');
    expect(result.messages).toHaveLength(1);
    expect(result.estimatedTokens).toBeGreaterThan(1);
    expect(result.overBudget).toBe(true);
    expect(result.oversizedNewestGroup).toBe(true);
  });

  it('distinguishes an over-budget system baseline from an oversized newest message', async () => {
    const engine = new ContextEngine({ maxMessages: 10, maxTokens: 2 });
    const result = await engine.compact([
      { role: 'system', content: 'a system prompt that already exceeds the budget' },
      { role: 'user', content: 'latest' },
    ]);

    expect(result.overBudget).toBe(true);
    expect(result.oversizedNewestGroup).toBe(false);
    expect(result.messages[0]?.role).toBe('system');
  });

  // ═══ Regression: the follow-up turn must still see the attachment path ═══
  // Windows report: upload a doc → build a PPT (one long turn, > 20 model
  // messages) → "基于 pptx skill 再做一遍" → the agent's read_file failed with
  // a truncated path ("文件路径被截断了") and it searched the workspace in
  // vain. Cause: background compaction evicted the turn-1 user message — the
  // only place the attachment's absolute path lived — and the ≤40-message
  // eviction got NO summary at all, so the redo turn reconstructed the path
  // from memory.

  it('keeps the attachment-path user message when a PPT-length turn overflows the window', async () => {
    const engine = new ContextEngine({ maxMessages: 20 });
    const attachmentAsk: Message = {
      role: 'user',
      content: [
        '<task_context>',
        'x'.repeat(600),
        '</task_context>',
        '',
        '帮我把这个文档做成一个PPT',
        '',
        '[粘贴文件: 产品需求说明.md (1.0 KB)]',
        'C:\\Users\\win\\.pure\\workspace\\336639393532343935323931355f33\\产品需求说明.md',
        '请先用 read_file 按原样读取上面的绝对路径（这是应用保存的附件文件，路径可直接使用）。',
      ].join('\n'),
    },
    chatter: Message[] = [];
    for (let i = 0; i < 13; i++) chatter.push(...pair(`call_${i}`, `chunk ${i}`));
    const result = await engine.compact([attachmentAsk, ...chatter, { role: 'user', content: '基于 pptx 这个 skill 再做一版本' }]);

    const flattened = result.messages.map(m => m.content).join('\n');
    expect(flattened).toContain('[粘贴文件: 产品需求说明.md (1.0 KB)]');
    expect(flattened).toContain('C:\\Users\\win\\.pure\\workspace\\336639393532343935323931355f33\\产品需求说明.md');
  });

  it('summarizer excerpt strips task_context and reaches the attachment path tail', async () => {
    let seenPrompt = '';
    const llm = {
      stream: async function* () {
        yield { type: 'done' as const, content: '', toolCalls: [] };
      },
      complete: async (messages: { content: string }[]) => {
        seenPrompt = messages[0].content;
        return { content: 'summary' };
      },
    };
    // Token pressure (80) forces the pinned attachment message into `evicted`;
    // with an LLM present the summarizer must still see the path that sits
    // AFTER the 600-char <task_context> wrapper.
    const engine = new ContextEngine({ maxMessages: 4, maxTokens: 80, llm });
    const attachmentAsk: Message = {
      role: 'user',
      content: [
        '<task_context>',
        'x'.repeat(600),
        '</task_context>',
        '',
        '帮我把这个文档做成一个PPT',
        '',
        '[粘贴文件: 产品需求说明.md (1.0 KB)]',
        'C:\\Users\\win\\.pure\\workspace\\336639393532343935323931355f33\\产品需求说明.md',
        '请先用 read_file 按原样读取上面的绝对路径。',
      ].join('\n'),
    };
    const chatter: Message[] = [];
    for (let i = 0; i < 4; i++) chatter.push(...pair(`call_${i}`, `chunk ${i}`));
    await engine.compact([attachmentAsk, ...chatter]);

    expect(seenPrompt).toContain('user:');
    expect(seenPrompt).not.toContain('xxxxx'); // task_context boilerplate stays out of the excerpt
    expect(seenPrompt).toContain('[粘贴文件: 产品需求说明.md (1.0 KB)]');
    expect(seenPrompt).toContain('C:\\Users\\win\\.pure\\workspace\\336639393532343935323931355f33\\产品需求说明.md');
  });

  // ═══ 9.1 L1 — tool-result microcompaction ═══
  // Old tool RESULTS are the bulk of a long agent session's window. Clearing
  // them costs no LLM call and keeps the conversational skeleton (who asked
  // what, what was decided) that whole-group eviction would delete. It runs
  // BEFORE eviction, so it is the first thing that gives.

  /** An assistant+tool pair whose tool result is `chars` characters of 'x'. */
  const bigPair = (id: string, chars = 5500): Message[] => [
    { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', content: 'x'.repeat(chars), toolCallId: id, toolName: 'read_file' },
  ];

  it('clears old large tool results instead of evicting their messages', async () => {
    // ~1006 est. tokens per pair, ~3018 total, against a 1200-token budget.
    // Eviction alone would drop the oldest pairs whole; clearing just the two
    // old RESULTS brings the window to ~1068 and every message survives.
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 1200, microcompaction: { keepRecent: 1 } });
    const msgs: Message[] = [...bigPair('a'), ...bigPair('b'), ...bigPair('c')];

    const result = await engine.compact(msgs);

    expect(result.microcompactedToolResults).toBe(2);
    expect(result.reclaimedTokens).toBeGreaterThan(1000);
    expect(result.evictedMessages).toBe(0);
    expect(result.messages).toHaveLength(6);
    expect(result.compacted).toBe(true);
    // The newest result stays verbatim — the model is usually still working
    // from it — and a cleared one keeps its identity so the wire stays valid.
    expect(result.messages.at(-1)?.content).toBe('x'.repeat(5500));
    const cleared = result.messages.find(m => m.role === 'tool' && m.content.startsWith('[old read_file result cleared'));
    expect(cleared).toMatchObject({ toolName: 'read_file', toolCallId: 'a' });
    // 占位符保留原结果开头，让模型至少记得这次读到了什么。
    expect(String(cleared?.content)).toContain('Preview: x');
    // Input untouched.
    expect(msgs[1].content).toBe('x'.repeat(5500));
  });

  it('leaves tool results alone while the window fits', async () => {
    const engine = new ContextEngine({ maxMessages: 100, maxTokens: 100_000, microcompaction: { keepRecent: 1 } });
    const result = await engine.compact([...bigPair('a'), ...bigPair('b')]);

    expect(result.microcompactedToolResults).toBe(0);
    expect(result.compacted).toBe(false);
    expect(result.messages).toHaveLength(4);
    expect(result.messages.at(-1)?.content).toBe('x'.repeat(5500));
  });

  it('ignores small tool results: the placeholder would cost as much as it saves', async () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 100, microcompaction: { keepRecent: 0, minChars: 1000 } });
    const msgs: Message[] = [...bigPair('a', 20), ...bigPair('b', 20), ...bigPair('c', 20)];

    const result = await engine.compact(msgs);

    expect(result.microcompactedToolResults).toBe(0);
  });

  it('clears inside the newest parallel batch instead of declaring it unshrinkable', async () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 1000, microcompaction: { minChars: 100 } });
    const calls = Array.from({ length: 4 }, (_, i) => ({
      id: `batch${i}`,
      index: i,
      function: { name: 'read_file', arguments: '{}' },
    }));
    const msgs: Message[] = [
      { role: 'assistant', content: '', toolCalls: calls },
      ...calls.map(call => ({
        role: 'tool' as const,
        content: 'x'.repeat(2_750),
        toolCallId: call.id,
        toolName: 'read_file',
      })),
    ];
    // Four 2KB reads ≈ 2000 tokens in ONE atomic group. The old count-only
    // tail protected all four and eviction cannot split an assistant batch, so
    // the group was reported oversized and the run later hard-stopped.
    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });

    expect(result.microcompactedToolResults).toBeGreaterThanOrEqual(3);
    expect(result.evictedMessages).toBe(0);
    expect(result.oversizedNewestGroup).toBe(false);
    expect(result.messages).toHaveLength(msgs.length);
    // Pairing survives: every tool message keeps its toolCallId, so the next
    // provider request is still valid.
    const ids = new Set(result.messages.filter(m => m.role === 'tool').map(m => m.toolCallId));
    for (const call of calls) expect(ids.has(call.id)).toBe(true);
    expect(result.estimatedTokens).toBeLessThanOrEqual(850);
  });

  it('emergency-clears medium results below minChars when they are all that is left', async () => {
    // Seven 600-char results in one parallel batch: each is below the 1000-char
    // normal floor, so passes 1–2 refuse them. The old path left the batch
    // oversized and stopped the run; the emergency pass must still converge.
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 1000, microcompaction: { minChars: 1000 } });
    const calls = Array.from({ length: 7 }, (_, i) => ({
      id: `mid${i}`,
      index: i,
      function: { name: 'read_file', arguments: '{}' },
    }));
    const msgs: Message[] = [
      { role: 'assistant', content: '', toolCalls: calls },
      ...calls.map(call => ({
        role: 'tool' as const,
        content: 'x'.repeat(825),
        toolCallId: call.id,
        toolName: 'read_file',
      })),
    ];

    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });

    expect(result.microcompactedToolResults).toBeGreaterThanOrEqual(2);
    expect(result.messages).toHaveLength(msgs.length);
    expect(result.estimatedTokens).toBeLessThanOrEqual(850);
    expect(result.oversizedNewestGroup).toBe(false);
  });

  it('aggressive compaction clears recent results too and lands below the configured budget', async () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 2000 });
    const msgs: Message[] = [...bigPair('a'), ...bigPair('b'), ...bigPair('c')];

    const result = await engine.compact(msgs, { force: true, aggressive: true });

    expect(result.estimatedTokens).toBeLessThanOrEqual(2000);
    expect(result.overBudget).toBe(false);
  });

  // ═══ 9.1 L3 — post-compaction rehydration ═══

  it('collects modified file paths newest-first without duplicates', () => {
    const call = (name: string, path: string, id: string): Message => ({
      role: 'assistant',
      content: '',
      toolCalls: [{ id, index: 0, function: { name, arguments: JSON.stringify({ path }) } }],
    });
    const paths = collectModifiedFilePaths([
      call('write_file', 'a.ts', '1'),
      call('read_file', 'ignored.ts', '2'),
      call('edit_file', 'b.ts', '3'),
      call('write_file', 'a.ts', '4'),
    ], 10);

    expect(paths).toEqual(['a.ts', 'b.ts']);
  });

  it('re-reads recently modified files and restates the plan after an eviction', async () => {
    const reads: string[] = [];
    const engine = new ContextEngine({
      maxMessages: 3,
      rehydration: {
        readFile: async (path) => { reads.push(path); return path === 'src/app.ts' ? 'export const a = 1;' : undefined; },
        todos: () => '[>] wire the parser',
      },
    });
    const writeCall: Message[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'w1', index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/app.ts', content: 'x' }) } }] },
      { role: 'tool', content: 'ok', toolCallId: 'w1', toolName: 'write_file' },
    ];
    const msgs: Message[] = [...writeCall, ...pair('p1'), ...pair('p2'), ...pair('p3')];

    const result = await engine.compact(msgs);

    expect(reads).toContain('src/app.ts');
    expect(result.rehydratedFiles).toBe(1);
    expect(result.restoredPlan).toBe(true);
    const block = result.messages.find(m => m.content.startsWith('State restored after context compaction'));
    expect(block).toBeDefined();
    expect(block!.internal).toBe(true);
    expect(block!.content).toContain('export const a = 1;');
    expect(block!.content).toContain('wire the parser');
  });

  // 2026-12-07：压缩后不只知道「读过/改过哪些文件」，还要知道「跑过哪些命令」。
  // 结果已被清掉、但「已经通过」这条事实还在——不然模型会把同一套验证再跑一遍。
  it('restates already-run successful commands after an eviction, skipping failures', async () => {
    const engine = new ContextEngine({ maxMessages: 3, rehydration: { readFile: async () => undefined } });
    const cmd = (id: string, command: string, ok: boolean): Message[] => [
      { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'execute_command', arguments: JSON.stringify({ command }) } }] },
      { role: 'tool', content: ok ? 'ok' : 'Error: exit 1', toolCallId: id, toolName: 'execute_command' },
    ];
    const msgs: Message[] = [
      ...cmd('c1', 'bun test', true),
      ...cmd('c2', 'bun run lint', false),
      ...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4'),
    ];

    const result = await engine.compact(msgs);
    // P2-1 起「跑过哪些命令」归结构化任务状态块维护（通过/失败分开记）。
    const state = result.messages.find(m => m.content.startsWith('Task state (deterministic'));
    expect(state).toBeDefined();
    expect(state!.internal).toBe(true);
    expect(state!.content).toContain('- passed: `bun test`');
    expect(state!.content).toContain('- failed: `bun run lint`');
    expect(result.taskState?.passedCommands).toBe(1);
    expect(result.taskState?.failedCommands).toBe(1);
  });

  it('injects one structured task state block and replaces the stale one on later compactions', async () => {
    const engine = new ContextEngine({ maxMessages: 3, rehydration: false });
    const msgs: Message[] = [
      ...call('w1', 'write_file', { path: 'src/a.ts', content: 'x' }, 'ok'),
      ...call('c1', 'execute_command', { command: 'bun test' }, 'ok'),
      ...call('c2', 'execute_command', { command: 'bun run lint' }, 'Error: lint failed'),
      { role: 'assistant', content: 'Which naming do you prefer?' },
      ...pair('p1'), ...pair('p2'), ...pair('p3'),
    ];
    const first = await engine.compact(msgs);
    const blocks1 = first.messages.filter(m => m.content.startsWith('Task state (deterministic'));
    expect(blocks1).toHaveLength(1);
    expect(blocks1[0]!.content).toContain('src/a.ts');
    expect(blocks1[0]!.content).toContain('- passed: `bun test`');
    expect(blocks1[0]!.content).toContain('- failed: `bun run lint` — lint failed');
    expect(blocks1[0]!.content).toContain('Which naming do you prefer?');
    expect(first.taskState?.tokens).toBeGreaterThan(0);

    // 第二轮压缩：旧事实在驱逐后仍然保留，块只留一份不叠加。
    const second = await engine.compact([...first.messages, ...pair('p4'), ...pair('p5'), ...pair('p6')]);
    const blocks2 = second.messages.filter(m => m.content.startsWith('Task state (deterministic'));
    expect(blocks2).toHaveLength(1);
    expect(blocks2[0]!.content).toContain('src/a.ts');
    expect(blocks2[0]!.content).toContain('`bun test`');
  });

  it('P2-2 defers the L2 summary off the critical path and applies it on the next call', async () => {
    let resolveSummary!: (value: { content: string }) => void;
    const llm = {
      complete: () => new Promise<{ content: string }>((resolve) => { resolveSummary = resolve; }),
    } as unknown as LLMAdapter;
    const usages: unknown[] = [];
    const engine = new ContextEngine({
      maxMessages: 3,
      llm,
      rehydration: false,
      onSummaryUsage: (usage) => usages.push(usage),
    });
    const msgs: Message[] = [
      ...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4'),
    ];
    const started = Date.now();
    const result = await engine.compact(msgs, { force: true, deferSummary: true });
    // 摘要还没 resolve，压缩已经返回（主线不被 60s 摘要拖住）。
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.summaryPending).toBe(true);
    expect(result.summarized).toBe(false);
    expect(result.evictedMessages).toBeGreaterThan(0);
    expect(result.messages.some(m => m.content?.startsWith('Earlier conversation summary:'))).toBe(false);

    resolveSummary({ content: 'BACKGROUND SUMMARY' });
    await engine.waitForPendingSummary();
    expect(usages).toHaveLength(1);
    const next = await engine.trim(result.messages);
    expect(next.some(m => m.content === 'Earlier conversation summary: BACKGROUND SUMMARY')).toBe(true);
  });

  it('P2-2 compactBeforeSend is async by default and asyncSummary:false keeps the old wait', async () => {
    const history: Message[] = [];
    for (let i = 0; i < 12; i++) history.push({ role: 'assistant', content: `step ${i}: ${'工'.repeat(600)}` });
    history.push({ role: 'user', content: '继续下一步' });
    let summaryCalls = 0;
    const llm = {
      complete: async () => { summaryCalls++; return { content: 'SYNC OR ASYNC SUMMARY' }; },
    } as unknown as LLMAdapter;

    const asyncEngine = new ContextEngine({ maxMessages: 1000, maxTokens: 3_000, llm, rehydration: false });
    const asyncResult = await asyncEngine.compactBeforeSend(history, { triggerTokens: 2_000, targetTokens: 1_500, reason: 'hard-line', disclosure: '', action: 'compact-now' } as never);
    expect(asyncResult.summaryPending).toBe(true);
    expect(summaryCalls).toBe(1);
    await asyncEngine.waitForPendingSummary();
    expect(asyncEngine.getLastCompactionResult()).toBeDefined();

    const syncEngine = new ContextEngine({ maxMessages: 1000, maxTokens: 3_000, llm, rehydration: false, asyncSummary: false });
    const syncResult = await syncEngine.compactBeforeSend(history, { triggerTokens: 2_000, targetTokens: 1_500, reason: 'hard-line', disclosure: '', action: 'compact-now' } as never);
    expect(syncResult.summarized).toBe(true);
    expect(syncResult.summaryPending).toBeUndefined();
    expect(syncResult.messages.some(m => m.content?.includes('SYNC OR ASYNC SUMMARY'))).toBe(true);
  });

  it('injects the task state block on the L1-only path and can be disabled', async () => {
    const msgs: Message[] = [
      ...call('c1', 'execute_command', { command: 'bun test' }, 'ok ' + 'x'.repeat(3000)),
    ];
    const enabled = new ContextEngine({ maxMessages: 100, maxTokens: 600, microcompaction: { keepRecent: 0 } });
    const result = await enabled.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });
    expect(result.evictedMessages).toBe(0);
    expect(result.messages.some(m => m.content.startsWith('Task state (deterministic'))).toBe(true);
    expect(result.taskState?.passedCommands).toBe(1);

    const disabled = new ContextEngine({ maxMessages: 100, maxTokens: 600, microcompaction: { keepRecent: 0 }, taskState: false });
    const off = await disabled.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });
    expect(off.messages.some(m => m.content.startsWith('Task state (deterministic'))).toBe(false);
    expect(off.taskState).toBeUndefined();
  });

  it('replaces a stale rehydration block instead of stacking a new one', async () => {
    const engine = new ContextEngine({
      maxMessages: 3,
      rehydration: { readFile: async () => 'NEW CONTENT' },
    });
    const stale: Message = {
      role: 'system',
      content: 'State restored after context compaction — earlier pass\n\n--- src/app.ts ---\nOLD CONTENT',
    };
    const writeCall: Message[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'w1', index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/app.ts', content: 'x' }) } }] },
      { role: 'tool', content: 'ok', toolCallId: 'w1', toolName: 'write_file' },
    ];
    const msgs: Message[] = [stale, ...writeCall, ...pair('p1'), ...pair('p2'), ...pair('p3')];

    const result = await engine.compact(msgs);

    const blocks = result.messages.filter(m => m.content.startsWith('State restored after context compaction'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].content).toContain('NEW CONTENT');
    expect(blocks[0].content).not.toContain('OLD CONTENT');
  });

  it('collects read files whose content left the window, newest access deciding', () => {
    const call = (name: string, path: string, id: string): Message => ({
      role: 'assistant',
      content: '',
      toolCalls: [{ id, index: 0, function: { name, arguments: JSON.stringify({ path }) } }],
    });
    const tool = (id: string, content: string): Message => ({ role: 'tool', content, toolCallId: id, toolName: 'read_file' });
    const cleared = '[old read_file result cleared after compaction — 100 chars omitted.]';
    const touched = collectTouchedFilePaths([
      call('read_file', 'src/a.ts', 'a-old'),
      tool('a-old', cleared),
      // 同一个文件后来重读过，内容还在窗口里：旧的失效访问不能把它拖进来。
      call('read_file', 'src/a.ts', 'a-new'),
      tool('a-new', 'export const a = 1;'),
      call('edit_file', 'src/b.ts', 'b-edit'),
      tool('b-edit', cleared),
      call('read_file', 'src/c.ts', 'c-kept'),
      tool('c-kept', 'kept content'),
    ], message => message.role === 'tool' && message.content === cleared, 10);

    expect(touched).toEqual([{ path: 'src/b.ts', kind: 'mutation' }]);
  });

  it('restores already-read files as outlines when L1 clears their bodies (no eviction)', async () => {
    // 长阅读型任务的典型形状：L1 把 read_file 结果清成占位符，一条消息都没驱逐。
    // 以前这里什么都不补，模型只知道“结果被清掉” → 整个文件重读。
    const source = 'export function alpha() {\n  return 1;\n}\n\nexport class Beta {\n}\n';
    const reads: string[] = [];
    const engine = new ContextEngine({
      maxMessages: 1000,
      maxTokens: 600,
      microcompaction: { keepRecent: 1 },
      rehydration: {
        readFile: async (path) => { reads.push(path); return path === 'src/app.ts' ? source : undefined; },
        todos: () => '[>] wire the parser',
      },
    });
    const readPair = (id: string, path: string): Message[] => [
      { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path }) } }] },
      { role: 'tool', content: 'x'.repeat(1200), toolCallId: id, toolName: 'read_file' },
    ];
    const msgs: Message[] = [...readPair('r1', 'src/app.ts'), ...readPair('r2', 'src/other.ts'), ...readPair('r3', 'src/third.ts')];

    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });

    expect(result.evictedMessages).toBe(0);
    expect(result.microcompactedToolResults).toBeGreaterThan(0);
    expect(reads).toContain('src/app.ts');
    const block = result.messages.find(m => m.content.startsWith('State restored after context compaction'));
    expect(block).toBeDefined();
    expect(block!.content).toContain('outline only — body cleared');
    expect(block!.content).toContain('alpha');
    expect(block!.content).toContain('Beta');
    // 大纲而不是正文：刚为省预算清掉的内容不能被原样搬回来。
    expect(block!.content).not.toContain('return 1;');
    expect(block!.content).toContain('wire the parser');
  });

  it('restores a read-only file as an outline after an eviction, mutated files as bodies', async () => {
    const source = 'export function alpha() {\n  return 1;\n}\n\nexport class Beta {\n}\n';
    const engine = new ContextEngine({
      maxMessages: 3,
      rehydration: { readFile: async () => source },
    });
    const msgs: Message[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'r1', index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts' }) } }] },
      { role: 'tool', content: 'x', toolCallId: 'r1', toolName: 'read_file' },
      ...pair('p1'), ...pair('p2'), ...pair('p3'),
    ];

    const result = await engine.compact(msgs);

    const block = result.messages.find(m => m.content.startsWith('State restored after context compaction'));
    expect(block).toBeDefined();
    expect(block!.content).toContain('--- src/app.ts (outline only — body cleared) ---');
    expect(block!.content).toContain('already read this session');
    expect(result.rehydratedFiles).toBe(1);
  });

  it('does not rehydrate when nothing was evicted', async () => {
    let called = false;
    const engine = new ContextEngine({
      maxMessages: 50,
      rehydration: { readFile: async () => { called = true; return 'x'; } },
    });

    const result = await engine.compact([...pair('p1')]);

    expect(called).toBe(false);
    expect(result.rehydratedFiles).toBe(0);
    expect(result.restoredPlan).toBe(false);
  });

  // ═══ Soft mode (idle pre-compaction): shed at the trigger line, not the wall ═══

  /** A pair worth ~106 estimated tokens: 400-char tool result (≈100) plus the
   *  wire-priced tool-call block (≈6). */
  function softPair(id: string): Message[] {
    return [
      { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', content: 'x'.repeat(550), toolCallId: id, toolName: 'read_file' },
    ];
  }

  it('soft mode sheds below the wall: trigger fires under 100%, target bounds the kept window', async () => {
    // 9 pairs ≈ 954 est. tokens: under the 1000 wall, above the 850 trigger.
    // The idle pre-compaction must act HERE — before any send can overflow.
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 1000 });
    const msgs = Array.from({ length: 9 }, (_, i) => softPair(`p${i}`)).flat();

    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });

    expect(result.compacted).toBe(true);
    expect(result.evictedMessages).toBeGreaterThan(0);
    // Shed to the 700-token target, not merely under the wall.
    expect(result.estimatedTokens).toBeLessThanOrEqual(750);
    expect(result.overBudget).toBe(false);
    // Newest pair survives, oldest goes — same retention shape as ever.
    expect(result.messages.some(m => m.role === 'tool' && m.toolCallId === 'p8')).toBe(true);
    expect(result.messages.some(m => m.role === 'tool' && m.toolCallId === 'p0')).toBe(false);
  });

  it('needsCompaction is a pure, LLM-free pressure check at the same 85% line', () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 1000 });
    const under = Array.from({ length: 4 }, (_, i) => softPair(`u${i}`)).flat(); // ≈424 tokens
    const over = Array.from({ length: 9 }, (_, i) => softPair(`o${i}`)).flat(); // ≈954 tokens

    expect(engine.needsCompaction(under)).toBe(false);
    expect(engine.needsCompaction(over)).toBe(true);
    // The check must not mutate or compact — the engine calls it every round.
    expect(over).toHaveLength(18);
  });

  it('counts image blocks as vision tokens instead of zero', () => {
    const known = estimateTokens([{
      role: 'user',
      content: '',
      images: [{ dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png', width: 1024, height: 1024 }],
    }]);
    // 1024² / 750 = 1398.09 → 1399, plus no text.
    expect(known).toBe(1399);

    // Old snapshots carry no dimensions; the fallback must still be non-zero.
    const unknown = estimateTokens([{
      role: 'user',
      content: '',
      images: [{ dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png' }],
    }]);
    expect(unknown).toBe(DEFAULT_IMAGE_TOKEN_ESTIMATE);

    // The long edge is capped at 1568 before pixel billing: a 4K screenshot
    // must not be counted as 3840×2160 pixels.
    expect(estimateImageTokens({ dataUrl: '', mimeType: 'image/png', width: 3840, height: 2160 })).toBeLessThan(2000);
  });

  it('learns the provider/estimate ratio from usage and applies it to the pressure check', () => {
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens: 10_000 });
    const probe: Message[] = [{ role: 'user', content: 'a'.repeat(11_000) }]; // ≈2000 tokens

    engine.observePromptUsage(3_000, probe);

    expect(engine.getEstimateScale()).toBeCloseTo(1.5, 5);
    const near: Message[] = [{ role: 'user', content: 'a'.repeat(33_000) }]; // raw ≈6000
    // Raw is below the 8500 trigger; the provider's real count is 9000 — the
    // calibrated check must see the wall the provider will see.
    expect(estimateTokens(near)).toBeLessThan(8_500);
    expect(engine.needsCompaction(near)).toBe(true);
  });

  it('ignores noisy usage reports and clamps a pathological one', () => {
    const probe: Message[] = [{ role: 'user', content: 'a'.repeat(11_000) }]; // ≈2000 tokens
    const tiny = new ContextEngine({ maxMessages: 100_000, maxTokens: 10_000 });
    tiny.observePromptUsage(400, probe);
    expect(tiny.getEstimateScale()).toBe(1);

    const absurd = new ContextEngine({ maxMessages: 100_000, maxTokens: 10_000 });
    absurd.observePromptUsage(100_000, probe);
    expect(absurd.getEstimateScale()).toBe(3);
  });

  it('converts the calibrated target back to estimate units before L1 clears', async () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 10_000, microcompaction: { keepRecent: 0, minChars: 100 } });
    // The provider counts 2× our estimate, so the 85% line is 4250 of OUR tokens.
    engine.observePromptUsage(4_000, [{ role: 'user', content: 'a'.repeat(11_000) }]);
    expect(engine.getEstimateScale()).toBe(2);
    const msgs = Array.from({ length: 10 }, (_, i) => pair(`cal${i}`, 'x'.repeat(2_750))).flat();

    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });

    // Raw ≈5000, target ≈4250 → shed ≈750 (two results). Reclaiming the
    // provider-unit gap (≈1500) would clear roughly twice as many results.
    expect(result.estimatedTokens).toBeLessThanOrEqual(8_500);
    expect(result.microcompactedToolResults).toBeLessThanOrEqual(3);
  });

  it('needsCompaction stays inert without a token budget (count fallback)', () => {
    const engine = new ContextEngine({ maxMessages: 2 });
    const msgs = Array.from({ length: 9 }, (_, i) => softPair(`p${i}`)).flat();

    expect(engine.needsCompaction(msgs)).toBe(false);
  });

  it('compactBeforeSend sheds to the target before an over-budget send', async () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 1000 });
    const msgs = Array.from({ length: 9 }, (_, i) => softPair(`p${i}`)).flat();

    const result = await engine.compactBeforeSend(msgs);

    expect(result.evictedMessages).toBeGreaterThan(0);
    expect(result.estimatedTokens).toBeLessThanOrEqual(750);
    expect(engine.needsCompaction(result.messages)).toBe(false);
  });

  it('cache-cold schedule drives L1 all the way to target instead of hovering at the trigger', async () => {
    const engine = new ContextEngine({
      maxMessages: 1000,
      maxTokens: 1000,
      microcompaction: { minChars: 100 },
    });
    const msgs = Array.from({ length: 18 }, (_, i) => [
      { role: 'assistant' as const, content: '', toolCalls: [{ id: `cold${i}`, index: 0, function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool' as const, content: 'x'.repeat(275), toolCallId: `cold${i}`, toolName: 'read_file' },
    ]).flat();
    const cold = planCompaction(
      {
        samples: [{ at: 0, provider: 'p', model: 'm', promptTokens: 900, hitTokens: 0, missTokens: 900, cacheReported: true, prefixGen: 0 }],
        prefixGen: 0,
        warmStreak: 0,
        sendsSinceCompaction: 0,
        lastCompactionAt: null,
      },
      { estimatedTokens: 936, maxTokens: 100_000, toolTokens: 0 },
      {},
      { ...DEFAULT_CACHE_WINDOW_CONFIG, coldFloorTokens: 900 },
    );
    expect(cold.reason).toBe('cache-cold');

    const result = await engine.compactBeforeSend(msgs, cold);
    // 目标线 0.7×900≈630 以下（而非旧口径卡在触发线 900 上再逐轮反复压）。
    expect(result.estimatedTokens).toBeLessThanOrEqual(cold.targetTokens);
    expect(result.microcompactedToolResults + result.evictedMessages).toBeGreaterThan(0);
  });

  it('soft mode no-ops under the trigger line', async () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 1000 });
    const msgs = Array.from({ length: 4 }, (_, i) => softPair(`p${i}`)).flat(); // ≈424 tokens

    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });

    expect(result.compacted).toBe(false);
    expect(result.evictedMessages).toBe(0);
    expect(result.messages).toHaveLength(msgs.length);
  });

  it('soft mode lets L1 microcompaction satisfy the trigger before any eviction', async () => {
    // 18 pairs of 275-char results (≈52 tokens each) ≈ 936 tokens: over the
    // trigger. keepRecent: 8 protects the newest 8; L1 clears old results to
    // placeholders until the window is back under 850 — L2 must NOT run. The
    // target-driven pass stops as soon as the 700 line is reached, so it clears
    // well under all 10 unprotected results.
    const engine = new ContextEngine({
      maxMessages: 1000,
      maxTokens: 1000,
      microcompaction: { minChars: 100 },
    });
    const msgs = Array.from({ length: 18 }, (_, i) => [
      { role: 'assistant' as const, content: '', toolCalls: [{ id: `q${i}`, index: 0, function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool' as const, content: 'x'.repeat(275), toolCallId: `q${i}`, toolName: 'read_file' },
    ]).flat();

    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });

    expect(result.compacted).toBe(true);
    expect(result.microcompactedToolResults).toBeGreaterThanOrEqual(5);
    expect(result.microcompactedToolResults).toBeLessThanOrEqual(10);
    expect(result.reclaimedTokens).toBeGreaterThan(0);
    expect(result.evictedMessages).toBe(0);
    // Newest window untouched, placeholders in place of the old results.
    expect(result.messages).toHaveLength(msgs.length);
    expect(result.messages.some(m => m.content?.includes('old read_file result cleared'))).toBe(true);
  });
});

describe('注入面围栏卫生（fenceHygiene，渲染侧同族判例 0b5679f 的另一半）', () => {
  const fenceCount = (text: string): number => (text.match(/^[ \t]{0,3}```/gm) ?? []).length;

  it('rehydrate 的 cap 截断停在 ``` 中途：补收栏，truncated 标记不被吞进围栏', async () => {
    // 前 36 字符处是闭合的 ```ts 围栏；cap 截点落在后面那个未闭合的 ```map
    // 围栏内容里——不卫生的话，[...truncated] 和文件头都会被读进代码块。
    const content = '普通正文。\n```ts\nconst a = 1;\n```\n后续正文。\n```map\n半截流程';
    const writeCall = {
      role: 'assistant' as const,
      content: '',
      toolCalls: [{ id: 't1', index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.md' }) } }],
    };
    const built = await buildRehydrationMessage(
      [writeCall, { role: 'tool', content: 'ok', toolCallId: 't1', toolName: 'write_file' }],
      { readFile: async () => content, maxCharsPerFile: 45 },
    );
    expect(built).toBeDefined();
    const text = built!.message.content;
    expect(text).toContain('[...truncated]');
    expect(text).toContain('半截');
    expect(fenceCount(text) % 2).toBe(0);
    // 标记行必须出现在收栏之后（不被围栏吞掉）：最后一个围栏行在标记行之前。
    expect(text.lastIndexOf('```')).toBeLessThan(text.indexOf('[...truncated]'));
  });

  it('rehydrate 的未截断文件不受影响（偶数围栏原样通过）', async () => {
    const content = '```ts\nconst a = 1;\n```\n尾注';
    const writeCall = {
      role: 'assistant' as const,
      content: '',
      toolCalls: [{ id: 't2', index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path: 'b.md' }) } }],
    };
    const built = await buildRehydrationMessage(
      [writeCall, { role: 'tool', content: 'ok', toolCallId: 't2', toolName: 'write_file' }],
      { readFile: async () => content },
    );
    expect(built!.message.content).toContain(content);
  });
});

describe('ContextEngine — 写入正文压缩（L1b）', () => {
  /** 一次大写入的 assistant+tool 配对：正文在 tool_calls 参数里，不是结果里。 */
  const writePair = (id: string, path: string, chars: number): Message[] => [
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id, index: 0, function: { name: 'write_file', arguments: JSON.stringify({ path, content: 'x'.repeat(chars) }) } }],
    },
    { role: 'tool', content: `Wrote ${chars} bytes`, toolCallId: id, toolName: 'write_file' },
  ];
  const argsOf = (message: Message | undefined): Record<string, unknown> =>
    JSON.parse(message?.toolCalls?.[0]?.function.arguments ?? '{}');

  it('clears stale write bodies, keeps the newest, and leaves the wire valid', async () => {
    // 三段 12k 正文各 ≈ 4019 tokens（含密集 JSON 系数），合计 ~12057。
    // 5000 预算下 L1b 清掉两段旧的即落回墙内，无需驱逐，最近一段得以保留。
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 5_000, microcompaction: { keepRecent: 1 } });
    const msgs: Message[] = [
      ...writePair('a', 'src/a.ts', 22_000),
      ...writePair('b', 'src/b.ts', 22_000),
      ...writePair('c', 'src/c.ts', 22_000),
    ];

    const result = await engine.compact(msgs);

    expect(result.microcompactedWriteBodies).toBe(2);
    expect(result.reclaimedTokens).toBeGreaterThan(1000);
    expect(result.evictedMessages).toBe(0);
    // P2-1 起压缩会额外带一条 internal system 任务状态块，线上消息本体数量不变。
    const wire = result.messages.filter(m => m.role !== 'system');
    expect(wire).toHaveLength(6);
    // 配对没破：三个工具结果原样在，toolCallId 一一对应。
    expect(wire.filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(['a', 'b', 'c']);
    // 最近一段正文不动；旧的两段换成合法 JSON 占位，path 与取回指引都在。
    expect(argsOf(wire[4]).content).toBe('x'.repeat(22_000));
    const cleared = argsOf(wire[0]);
    expect(cleared.path).toBe('src/a.ts');
    expect(String(cleared.content)).toContain('write body cleared after compaction');
    expect(String(cleared.content)).toContain('read_file');
    // 入参不被改。
    expect(argsOf(msgs[0]).content).toBe('x'.repeat(22_000));
  });

  it('leaves write bodies alone while the window fits', async () => {
    const engine = new ContextEngine({ maxMessages: 100, maxTokens: 100_000, microcompaction: {} });
    // 只有一段正文时它还在保护窗内（WRITE_BODY_KEEP_RECENT=1），不该被清。
    const msgs = writePair('a', 'a.ts', 22_000);

    const result = await engine.compact(msgs);

    expect(result.microcompactedWriteBodies).toBe(0);
    expect(result.compacted).toBe(false);
  });

  it('needsCompaction fires on a stale body far below the budget, then stops', async () => {
    // 真机判例：4×12k 写入才 ~1.6 万 token，32k 窗口的 85% 触发线永远到不了。
    // 只按预算判断会让这条优化完全不发生，所以过期正文必须独立成为触发器。
    // 窗口 32k 是判例里的真实窗口：两段旧正文 ≈ 8k，正好够一次 10% 的收益。
    const engine = new ContextEngine({ maxMessages: 100, maxTokens: 32_000, microcompaction: {} });
    const msgs = [
      ...writePair('a', 'a.ts', 22_000),
      ...writePair('b', 'b.ts', 22_000),
      ...writePair('c', 'c.ts', 22_000),
    ];

    expect(engine.needsCompaction(msgs)).toBe(true);
    const result = await engine.compactBeforeSend(msgs);
    expect(result.evictedMessages).toBe(0);
    // 最近一段保留，其余裁掉；清完不再触发，避免每回合白跑一轮压缩。
    expect(result.microcompactedWriteBodies).toBeGreaterThan(0);
    expect(engine.needsCompaction(result.messages)).toBe(false);
  });

  it('defers stale write body clearing while the window has ample headroom', async () => {
    // 真机 2026-12-06 判例：1M 窗口的项目任务 43 轮压缩了 10 次——旧正文
    // 每清一次就断掉整段前缀缓存（几十万 input 变 miss），而省下的只有几 k。
    // 清理必须自己证明收益够大：不足窗口 10% 就先不动，交给后续驱逐。
    const engine = new ContextEngine({ maxMessages: 100, maxTokens: 1_000_000, microcompaction: {} });
    const msgs = [
      ...writePair('a', 'a.ts', 22_000),
      ...writePair('b', 'b.ts', 22_000),
      ...writePair('c', 'c.ts', 22_000),
    ];

    expect(engine.needsCompaction(msgs)).toBe(false);
    const result = await engine.compact(msgs);
    expect(result.compacted).toBe(false);
    expect(result.microcompactedWriteBodies).toBe(0);
  });

  it('does not re-clear an already-cleared body on a second pass', () => {
    const msgs = writePair('a', 'a.ts', 22_000);
    const opts = { keepRecent: 0, minChars: 1_000 };

    const first = microcompactWriteBodies(msgs, opts);
    const second = microcompactWriteBodies(first.messages, opts);

    expect(first.cleared).toBe(1);
    expect(second.cleared).toBe(0);
    expect(argsOf(second.messages[0]).content).toBe(argsOf(first.messages[0]).content);
  });

  it('recognizes namespaced write_file names and preserves the other arguments', () => {
    const msgs: Message[] = [{
      role: 'assistant',
      content: '',
      toolCalls: [{
        id: 'x',
        index: 0,
        function: {
          name: 'mcp__fs__write_file',
          arguments: JSON.stringify({ path: 'a.ts', content: 'x'.repeat(5_000), append: true }),
        },
      }],
    }];

    const out = microcompactWriteBodies(msgs, { keepRecent: 0, minChars: 1_000 });

    expect(out.cleared).toBe(1);
    const args = argsOf(out.messages[0]);
    expect(args.path).toBe('a.ts');
    expect(args.append).toBe(true);
    expect(String(args.content)).toContain('write body cleared after compaction');
    expect(out.messages[0].toolCalls![0].id).toBe('x');
  });

  it('soft pre-send compaction sheds write bodies before evicting anything', async () => {
    const engine = new ContextEngine({ maxMessages: 1000, maxTokens: 12_000, microcompaction: {} });
    const msgs = [
      ...writePair('a', 'a.ts', 22_000),
      ...writePair('b', 'b.ts', 22_000),
      ...writePair('c', 'c.ts', 22_000),
    ];

    const result = await engine.compactBeforeSend(msgs);

    expect(result.evictedMessages).toBe(0);
    expect(result.microcompactedWriteBodies).toBeGreaterThan(0);
    expect(result.messages.filter(m => m.role !== 'system')).toHaveLength(msgs.length);
  });

  it('emergency path clears the newest write body when that group alone is oversized', async () => {
    const engine = new ContextEngine({ maxMessages: 100, maxTokens: 1_000, microcompaction: {} });
    const msgs: Message[] = [
      { role: 'user', content: 'write it' },
      ...writePair('a', 'a.ts', 22_000),
    ];

    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 }, skipSummary: true });

    expect(result.microcompactedWriteBodies).toBeGreaterThan(0);
    expect(String(argsOf(result.messages.find(m => m.role === 'assistant')).content)).toContain('write body cleared');
  });

  // ── A-P2：缓存窗口排期（usage 断链的接线段） ────────────────────────
  // 0.87 水位：过 85% 软线，且剩 13% 高于 deferHeadroomRatio（5%）——推迟带宽
  // 真正存在的那一小段。窗口按生产量级建（≈5 万 token），因为 hardMarginTokens
  // 是绝对 4000：小窗口里硬线会先于软线命中，推迟本来就不该发生。
  function overSoft(): { msgs: Message[]; maxTokens: number } {
    const msgs: Message[] = [
      { role: 'user', content: 'do it' },
      ...pair('a', 'x'.repeat(100_000)),
      ...pair('b', 'x'.repeat(100_000)),
    ];
    return { msgs, maxTokens: Math.ceil(estimateTokens(msgs) / 0.87) };
  }

  /** 暖窗形状：prompt 与 cache read 一起长，命中率恒 90%——每一发都把上一发
   *  写进缓存的正文读回来。平盘的 90% 命中只说明 system 段在缓存里（见下方
   *  「只命中 system 段」用例）。 */
  function observeWarm(engine: ContextEngine, msgs: Message[], turns = 3): void {
    // 第一发是孤证（没有可核对的上一发），不计入连续命中；之后每发都读回
    // 上一整段，prompt 与 cache read 同步增长。
    engine.observeRequestUsage({ promptTokens: 1_000, cacheHitTokens: 900, cacheMissTokens: 100 }, msgs);
    for (let i = 0; i < turns; i++) {
      engine.observeRequestUsage({ promptTokens: 1_000 * (i + 2), cacheHitTokens: 900 * (i + 2), cacheMissTokens: 100 * (i + 2) }, msgs);
    }
  }

  it('suggestCompaction defers inside a warm window instead of rewriting a hot prefix', () => {
    const { msgs, maxTokens } = overSoft();
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens });
    // 三次请求都把正文读回缓存：过了冷却期（3 发）且连续命中达 minWarmReads。
    observeWarm(engine, msgs);

    const schedule = engine.suggestCompaction(msgs);

    expect(schedule.action).toBe('defer');
    expect(schedule.reason).toBe('warm-window');
    expect(schedule.disclosure).toContain('90% hit');
    expect(engine.getCacheWindowState().warmStreak).toBe(3);
  });

  it('system 段单独命中不推迟压缩：正文全 miss 时仍按 85% 立刻压', () => {
    const { msgs, maxTokens } = overSoft();
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens });
    // 稳定的 system 块每回合都在缓存里：命中率 90% 很好看，但 cache read 停在
    // 系统段不动，正文那一整段每发都在重写。
    for (let i = 0; i < 3; i++) {
      engine.observeRequestUsage({ promptTokens: 20_000 + i * 2_000, cacheHitTokens: 6_000, cacheMissTokens: 14_000 + i * 2_000 }, msgs);
    }

    const schedule = engine.suggestCompaction(msgs);

    expect(engine.getCacheWindowState().warmStreak).toBe(0);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');
  });

  it('compactBeforeSend adopts the schedule’s absolute line instead of 85/70', async () => {
    // 2.5 万窗口里硬线是 max−4000 的绝对量（比 85% 软线低）：排期器按硬线给
    // compact-now，执行器若自己折回 85% 就什么也不做，那一发直接撞拒绝。
    const msgs: Message[] = [
      { role: 'user', content: 'do it' },
      ...pair('a', 'x'.repeat(86_000)),
    ];
    const estimated = estimateTokens(msgs);
    const maxTokens = Math.ceil(estimated / 0.85) + 1;
    const hardLine = maxTokens - DEFAULT_CACHE_WINDOW_CONFIG.hardMarginTokens;
    // 前提：估计值落在硬线与 85% 软线之间（否则测不到这个分歧）。
    expect(hardLine).toBeLessThanOrEqual(estimated);
    expect(estimated).toBeLessThan(0.85 * maxTokens);

    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens });
    const legacy = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });
    expect(legacy.compacted).toBe(false);

    const adopted = await engine.compactBeforeSend(msgs, {
      action: 'compact-now',
      trigger: 0.85,
      target: 0.7,
      triggerTokens: hardLine,
      targetTokens: Math.floor(maxTokens * 0.7),
      reason: 'hard-budget',
      disclosure: 'cache window: compaction now (hard-budget)',
    });
    expect(adopted.compacted).toBe(true);
    expect(adopted.estimatedTokens).toBeLessThanOrEqual(hardLine);
  });

  it('suggestCompaction keeps the 85% line when no cache data exists', () => {
    const over = overSoft();
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens: over.maxTokens });
    const schedule = engine.suggestCompaction(over.msgs);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');

    const under = new ContextEngine({ maxMessages: 100_000, maxTokens: Math.ceil(estimateTokens(over.msgs) / 0.8) });
    expect(under.suggestCompaction(over.msgs).action).toBe('none');
  });

  it('大窗口 0% 命中：冷缓存绝对水位压缩后真的驱逐到目标线以下', async () => {
    const msgs: Message[] = [
      { role: 'user', content: 'do it' },
      ...Array.from({ length: 8 }, () => ({ role: 'assistant' as const, content: 'x'.repeat(120_000) })),
    ];
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens: 300_000 });
    const estimate = estimateTokens(msgs);
    expect(estimate).toBeGreaterThanOrEqual(100_000);
    expect(estimate).toBeLessThan(0.85 * 300_000);
    engine.observeRequestUsage({ promptTokens: estimate, cacheHitTokens: 0, cacheMissTokens: estimate }, msgs);

    const schedule = engine.suggestCompaction(msgs);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');
    expect(schedule.triggerTokens).toBe(60_000);
    expect(schedule.targetTokens).toBe(42_000);

    const result = await engine.compactBeforeSend(msgs, schedule);
    expect(result.compacted).toBe(true);
    expect(result.messages.length).toBeLessThan(msgs.length);
    expect(result.evictedMessages).toBeGreaterThan(0);
    expect(result.estimatedTokens).toBeLessThanOrEqual(42_000);
    // 压完换代，旧代 0% 命中样本不再让下一发继续触发冷水位。
    expect(engine.suggestCompaction(result.messages).action).toBe('none');
  });

  it('suggestCompaction stays inert without a token budget (count fallback)', () => {
    const engine = new ContextEngine({ maxMessages: 2 });
    const msgs = Array.from({ length: 9 }, (_, i) => pair(`p${i}`)).flat();
    expect(engine.suggestCompaction(msgs).action).toBe('none');
  });

  it('a real compaction starts the cooldown; a no-op pass does not', async () => {
    const { msgs, maxTokens } = overSoft();
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens });

    const noop = await engine.compact([{ role: 'user', content: 'small' }], { soft: { trigger: 0.85, target: 0.7 } });
    expect(noop.compacted).toBe(false);
    expect(engine.getCacheWindowState().prefixGen).toBe(0);

    const compacted = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });
    expect(compacted.compacted).toBe(true);
    const state = engine.getCacheWindowState();
    expect(state.prefixGen).toBe(1);
    expect(state.sendsSinceCompaction).toBe(0);

    // 刚压过一代但没有命中证据：冷却不保护不存在的缓存，仍按 85% 立即压。
    const schedule = engine.suggestCompaction(msgs);
    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('cache-cold');
    expect(schedule.trigger).toBe(0.85);
  });

  it('stale write bodies still compact now when the saving is worth a cache break', () => {
    const writeCall = (id: string) => ({
      role: 'assistant' as const,
      content: '',
      toolCalls: [{
        id,
        index: 0,
        // 6 万字符一段 ≈ 1.09 万 token：一段旧正文就超过 10 万窗口的 10%
        // 门槛（上限 24k），值得断一次缓存。
        function: { name: 'write_file', arguments: JSON.stringify({ path: `${id}.ts`, content: 'x'.repeat(60_000) }) },
      }],
    });
    const msgs: Message[] = [writeCall('a'), writeCall('b')];
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens: 100_000 });
    for (let i = 0; i < 3; i++) {
      engine.observeRequestUsage({ promptTokens: 1_000, cacheHitTokens: 900, cacheMissTokens: 100 }, msgs);
    }

    const schedule = engine.suggestCompaction(msgs);

    expect(schedule.action).toBe('compact-now');
    expect(schedule.reason).toBe('stale-write');
  });

  // ── A-P2 补：披露行跨回合递话（宿主 envFacts 读即清） ────────────
  it('defer 的披露行留给下一回合的 envFacts，读取即清', () => {
    takeCacheWindowDisclosure();
    const { msgs, maxTokens } = overSoft();
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens });
    observeWarm(engine, msgs);

    const schedule = engine.suggestCompaction(msgs);
    expect(schedule.action).toBe('defer');
    expect(takeCacheWindowDisclosure()).toBe(schedule.disclosure);
    expect(takeCacheWindowDisclosure()).toBeUndefined();
  });

  it('决定压缩时清掉旧披露——它描述的前缀已经作废', () => {
    const { msgs, maxTokens } = overSoft();
    const engine = new ContextEngine({ maxMessages: 100_000, maxTokens });
    observeWarm(engine, msgs);
    engine.suggestCompaction(msgs); // defer → 记下一条
    expect(takeCacheWindowDisclosure()).toBeTruthy();

    const writeCall = (id: string) => ({
      role: 'assistant' as const,
      content: '',
      toolCalls: [{
        id,
        index: 0,
        // 6 万字符一段：在 10 万窗口里超过 10% 的清理门槛，值得断一次缓存。
        function: { name: 'write_file', arguments: JSON.stringify({ path: `${id}.ts`, content: 'x'.repeat(60_000) }) },
      }],
    });
    const staleMsgs: Message[] = [writeCall('a'), writeCall('b')];
    const stale = new ContextEngine({ maxMessages: 100_000, maxTokens: 100_000 });
    for (let i = 0; i < 3; i++) {
      stale.observeRequestUsage({ promptTokens: 1_000, cacheHitTokens: 900, cacheMissTokens: 100 }, staleMsgs);
    }
    expect(stale.suggestCompaction(staleMsgs).action).toBe('compact-now');
    expect(takeCacheWindowDisclosure()).toBeUndefined();
  });

  // ── 预填充守卫（2026-12-22）：首块延迟学成会话上限 ──────────────────
  // 149 轮真机判例：1M 窗口里的 11 万 token 载荷，85% 线在 85 万——压缩
  // 永不开闸，首块在服务端烧满 90s、重发两次后停机。慢首块是载荷的物理函数，
  // 必须能压低有效窗口。
  it('慢首块 + 大载荷压低有效窗口，压缩因此提前开闸', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'do it' },
      ...pair('a', 'x'.repeat(400_000)),
    ];
    const engine = new ContextEngine({ maxMessages: 1_000_000, maxTokens: 1_000_000 });
    expect(engine.needsCompaction(msgs)).toBe(false);

    engine.observeFirstTokenLatency(60_000, 100_000);

    expect(engine.prefillCeilingTokens()).toBe(60_000);
    expect(engine.needsCompaction(msgs)).toBe(true);
  });

  it('小载荷的慢首块不学：那是端点卡顿，不是预填充', () => {
    const engine = new ContextEngine({ maxMessages: 1_000, maxTokens: 1_000_000 });
    engine.observeFirstTokenLatency(80_000, 8_000);
    expect(engine.prefillCeilingTokens()).toBeUndefined();
  });

  it('首块超时学出半个载荷的上限，连续健康首块逐档放宽', () => {
    const engine = new ContextEngine({ maxMessages: 1_000, maxTokens: 1_000_000 });

    expect(engine.notePrefillStall(120_000)).toBe(60_000);
    // 健康首块两发还不足以放宽（一发的抽风不该改策略）。
    engine.observeFirstTokenLatency(3_000, 40_000);
    engine.observeFirstTokenLatency(4_000, 40_000);
    expect(engine.prefillCeilingTokens()).toBe(60_000);
    // 第三发快样本：放宽 25%，长任务不因为一次慢发被永久降配。
    engine.observeFirstTokenLatency(5_000, 40_000);
    expect(engine.prefillCeilingTokens()).toBe(75_000);
  });

  it('shrinkToTokens 按绝对目标压缩：1M 窗口里 aggressive 的 70% 不会空转', async () => {
    const msgs: Message[] = [
      { role: 'user', content: 'do it' },
      ...pair('a', 'y'.repeat(200_000)),
      ...pair('b', 'y'.repeat(200_000)),
      ...pair('c', 'y'.repeat(200_000)),
    ];
    const engine = new ContextEngine({ maxMessages: 1_000_000, maxTokens: 1_000_000 });

    // 对照：1M 窗口的 aggressive 目标（70%）比载荷还大，什么也不会驱逐——
    // 这正是超时救援此前空转、重发同一份大请求的原因。
    const noop = await engine.compact(msgs, { force: true, aggressive: true, skipSummary: true });
    expect(noop.evictedMessages).toBe(0);

    const shrink = Math.floor(estimateTokens(msgs) / 2);
    const compacted = await engine.compact(msgs, {
      force: true,
      aggressive: true,
      skipSummary: true,
      shrinkToTokens: shrink,
    });

    // L1 先清旧结果正文，不够再驱逐整组：两种都算真的变小了。
    expect(compacted.evictedMessages + compacted.microcompactedToolResults).toBeGreaterThan(0);
    expect(compacted.estimatedTokens).toBeLessThanOrEqual(shrink);
    expect(estimateTokens(compacted.messages)).toBeLessThan(estimateTokens(msgs));
  });
});

describe('ContextEngine P2-3 evicted history recall', () => {
  it('recalls evicted messages by keyword after compaction', async () => {
    const engine = new ContextEngine({ maxMessages: 3, rehydration: false });
    const msgs: Message[] = [
      { role: 'user', content: 'continue' },
      ...pair('p1', 'p1 result abc-911'), ...pair('p2', 'p2 result'), ...pair('p3', 'p3 result'), ...pair('p4', 'p4 result'),
    ];
    const result = await engine.compact(msgs, { skipSummary: true });
    expect(result.evictedMessages).toBeGreaterThan(0);
    expect(result.messages.some((m) => m.content?.includes('abc-911'))).toBe(false);
    const recalled = engine.recallEvictedHistory('abc-911');
    expect(recalled).toContain('abc-911');
    expect(recalled).toContain('read-only archive');
  });

  it('archives the original tool result body before L1 clears it', async () => {
    // 针放在中部：L1 占位符保留开头 120 字符预览，开头命中会掩盖「原文已归档」断言。
    const body = `${'y'.repeat(1500)} needle-in-cleared-output ${'y'.repeat(1500)}`;
    const msgs: Message[] = [
      ...call('c1', 'execute_command', { command: 'bun test' }, body),
    ];
    const engine = new ContextEngine({
      maxMessages: 100,
      maxTokens: 600,
      microcompaction: { keepRecent: 0 },
      rehydration: false,
    });
    const result = await engine.compact(msgs, { soft: { trigger: 0.85, target: 0.7 } });
    expect(result.microcompactedToolResults).toBeGreaterThan(0);
    expect(result.messages.some((m) => m.content?.includes('needle-in-cleared-output'))).toBe(false);
    expect(engine.recallEvictedHistory('needle-in-cleared-output')).toContain('needle-in-cleared-output');
  });

  it('archives generated summaries and supports role filtering', async () => {
    const llm = {
      complete: async () => ({ content: 'SUMMARY-NEEDLE decisions and paths' }),
    } as unknown as LLMAdapter;
    const engine = new ContextEngine({ maxMessages: 3, llm, rehydration: false });
    const msgs: Message[] = [...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4')];
    await engine.compact(msgs);
    const summaryHit = engine.recallEvictedHistory('SUMMARY-NEEDLE', { role: 'summary' });
    expect(summaryHit).toContain('SUMMARY-NEEDLE');
    expect(engine.recallEvictedHistory('SUMMARY-NEEDLE', { role: 'user' })).toContain('No archived history entry matches');
  });

  it('evictedHistory:false keeps no archive and refuses recall', async () => {
    const engine = new ContextEngine({ maxMessages: 3, rehydration: false, evictedHistory: false });
    const msgs: Message[] = [
      { role: 'user', content: 'secret-archive-needle' },
      ...pair('p1'), ...pair('p2'), ...pair('p3'), ...pair('p4'),
    ];
    await engine.compact(msgs, { skipSummary: true });
    const recalled = engine.recallEvictedHistory('secret-archive-needle');
    expect(recalled).toContain('disabled');
    expect(recalled).not.toContain('secret-archive-needle');
  });
});

describe('ContextEngine P2-4 thrash protection', () => {
  it('stops automatic compaction after consecutive no-gain passes and discloses why', async () => {
    const engine = new ContextEngine({ maxMessages: 100, maxTokens: 100, rehydration: false, taskState: false });
    const msgs: Message[] = [{ role: 'user', content: 'x'.repeat(800) }];
    const first = await engine.compactBeforeSend(msgs);
    expect(first.thrashStopped).toBeUndefined();
    expect(first.netSavedTokens ?? 0).toBeLessThan(1);
    const second = await engine.compactBeforeSend(msgs);
    expect(second.thrashStopped).toBe(true);
    expect(second.thrashDisclosure).toContain('自动压缩已暂停');
    const third = await engine.compactBeforeSend(msgs);
    expect(third.messages).toBe(msgs);
    expect(third.compacted).toBe(false);
    expect(third.thrashStopped).toBe(true);
    expect(third.thrashDisclosure).toContain('连续 2 次');
  });

  it('thrashProtection:false keeps retrying and manual force can clear the stop', async () => {
    const off = new ContextEngine({ maxMessages: 100, maxTokens: 100, rehydration: false, taskState: false, thrashProtection: false });
    const one: Message[] = [{ role: 'user', content: 'x'.repeat(800) }];
    for (let i = 0; i < 3; i++) {
      expect((await off.compactBeforeSend(one)).thrashStopped).toBeUndefined();
    }

    const engine = new ContextEngine({ maxMessages: 100, maxTokens: 100, rehydration: false, taskState: false });
    await engine.compactBeforeSend(one);
    await engine.compactBeforeSend(one);
    expect((await engine.compactBeforeSend(one)).thrashStopped).toBe(true);
    const mixed: Message[] = [
      { role: 'user', content: 'x'.repeat(800) },
      ...pair('p1', 'y'.repeat(800)), ...pair('p2', 'y'.repeat(800)), ...pair('p3', 'y'.repeat(800)),
    ];
    const forced = await engine.compact(mixed, { force: true, aggressive: true });
    expect(forced.netSavedTokens ?? 0).toBeGreaterThan(0);
    const retry = await engine.compactBeforeSend(one);
    expect(retry.thrashStopped).toBeUndefined();
  });
});
