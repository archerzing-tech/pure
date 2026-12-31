import { describe, expect, it } from 'bun:test';
import { countCjkChars, estimateFixedContextTokenBreakdown, estimateImageTokens, estimateMessageTokenBreakdown, estimateMessageTokens, estimateTextTokens } from '../tokenEstimate';
import type { Message } from '../types';

describe('CJK-aware token estimation', () => {
  it('counts pure CJK text at ~1 token per char, not length/4', () => {
    // 14 CJK chars (14 tokens) + "token" (5 letters → 5/6 个 token) ≈ 15
    const text = '这是一段中文内容用于验证token估算';
    expect(estimateTextTokens(text)).toBe(15);
    // The old flat length/4 estimate would have said 5 — a 3×+ undercount.
    expect(Math.ceil(text.length / 4)).toBe(5);
  });

  it('counts pure Latin text at ~4 chars per token', () => {
    const text = 'abcdefgh'; // 8 chars → 2 tokens
    expect(estimateTextTokens(text)).toBe(2);
  });

  it('weights mixed CJK/Latin text additively', () => {
    // 4 CJK chars (4 tokens) + 8 letters (8/6 → 1.33) ≈ 6
    expect(estimateTextTokens('中文内容abcdefgh')).toBe(6);
  });

  it('keeps the measured ratio on all four content shapes (real provider readings)', () => {
    // 2026-12-22 真机标定：等长样本（旧 /4 公式都估 15.1k）的 provider 实测值。
    // 旧公式对散文 1.28×、对 JSON 0.68×（低估 1.46 倍）；低估就会把大请求
    // 的预填充推过首块超时线，所以下面每个形态都要求 est ≥ 实测。
    const proseLine = 'The compaction layer runs before every send and measures the payload in provider tokens.\n';
    const codeLine = [
      'export function compactBeforeSend(messages: Message[], schedule?: CompactionSchedule) {',
      '  const trigger = schedule?.triggerTokens ?? Math.floor(configuredMax * 0.85);',
      '  return { messages: kept, evicted: messages.length - kept.length };',
      '}',
    ].join('\n') + '\n';
    const jsonLine = JSON.stringify({ id: 'tool_1', name: 'read_file', ok: true, durationMs: 120 }, null, 2) + '\n';
    const synthLine = '// seed: synthetic fixture line for the prefill guard probe\n';
    const shapes = [
      { kind: 'prose', line: proseLine, measured: 11_800 },
      { kind: 'code', line: codeLine, measured: 14_900 },
      { kind: 'json', line: jsonLine, measured: 22_100 },
      { kind: 'synth', line: synthLine, measured: 13_100 },
    ];
    for (const shape of shapes) {
      const text = `seed\n${shape.line.repeat(Math.ceil(60_000 / shape.line.length))}`;
      const est = estimateTextTokens(text);
      // 上界 1.35×：不低估是安全底线，过高估会提前触发压缩、白丢上下文。
      expect({ kind: shape.kind, ok: est >= shape.measured * 0.98 && est <= shape.measured * 1.35 }).toEqual({
        kind: shape.kind,
        ok: true,
      });
    }
  });

  it('counts Japanese kana and Korean hangul as dense chars', () => {
    expect(estimateTextTokens('かなカナ')).toBe(4);
    expect(estimateTextTokens('한국어텍스트')).toBe(6);
  });

  it('handles empty and whitespace-only input', () => {
    expect(estimateTextTokens('')).toBe(0);
    // 空白按 1/2.5 计：缩进与换行常和相邻词块合并，按字符数算会高估。
    expect(estimateTextTokens('    ')).toBe(2);
  });

  it('counts CJK chars including extension ranges', () => {
    expect(countCjkChars('中文')).toBe(2);
    expect(countCjkChars('abc')).toBe(0);
    // 数值区间实现的边界锁：与旧正则的五个区块逐段对齐。
    expect(countCjkChars('㐀豈')).toBe(2);
    expect(countCjkChars('a中ひ가')).toBe(3);
  });
});

describe('estimateMessageTokens (full wire payload)', () => {
  it('counts tool_calls arguments even when content is empty', () => {
    // 整文件 write_file 的正文在 arguments 里，content 是空串。
    const body = 'function f() { return 1; }\n'.repeat(400);
    const args = JSON.stringify({ path: 'game.html', content: body });
    const tokens = estimateMessageTokens([
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', index: 0, function: { name: 'write_file', arguments: args } }] },
    ]);
    // 参数里的正文必须整块计入：JSON 包装只加不减，所以不会低于裸正文的估算。
    expect(tokens).toBeGreaterThanOrEqual(estimateTextTokens(body));
    expect(tokens).toBeGreaterThan(3_000);
  });

  it('adds image tokens outside content and counts text content alongside', () => {
    const image = { dataUrl: '', mimeType: 'image/png', width: 1000, height: 1000 };
    expect(estimateImageTokens(image)).toBeGreaterThan(0);
    const tokens = estimateMessageTokens([
      { role: 'user', content: '看看这张截图', images: [image] },
    ]);
    expect(tokens).toBe(estimateTextTokens('看看这张截图') + estimateImageTokens(image));
  });

  it('breakdown splits system / history / tool results / reasoning and sums to the full estimate', () => {
    const messages: Message[] = [
      { role: 'system', content: 'system prompt text here' },
      { role: 'user', content: 'user asks something' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
      },
      { role: 'tool', content: 'file body '.repeat(40), toolName: 'read_file', toolCallId: 'c1' },
      { role: 'assistant', content: 'thinking done', thinkingBlocks: [{ type: 'thinking', thinking: 'some internal reasoning' }] },
    ];
    const b = estimateMessageTokenBreakdown(messages);
    expect(b.systemTokens).toBe(estimateTextTokens('system prompt text here'));
    expect(b.toolResultTokens).toBe(estimateTextTokens('file body '.repeat(40)));
    expect(b.reasoningTokens).toBe(estimateTextTokens('some internal reasoning'));
    expect(b.historyTokens).toBeGreaterThan(0);
    expect(b.totalTokens).toBe(b.systemTokens + b.historyTokens + b.toolResultTokens + b.reasoningTokens);
    // 与总量口径一致：thinking 块在 assistant 历史里也计入 estimateMessageTokens？总量只数正文/参数/图片，历史正文不因 thinking 块重复。
    expect(b.historyTokens).toBeLessThanOrEqual(estimateMessageTokens(messages));
  });
});

describe('estimateFixedContextTokenBreakdown（阶段 0 固定上下文分段）', () => {
  it('互斥拆分 system_core / conventions / environment / memory / adaptive / task_context', () => {
    const system = 'SYSTEM_CORE'.repeat(20);
    const memory = '<session_memory>\npref\n</session_memory>';
    const adaptive = '<adaptive_context>\nstrategy\n</adaptive_context>';
    const conventions = '<project_conventions>\nuse bun\n</project_conventions>';
    const env = 'Environment runtimes (installed on this machine): bun 1.4.3\n\nEnvironment shell (this machine): darwin arm64';
    const task = 'TIME_LINE\n\nPLAN_MARKER';
    const user = `${memory}\n\n${adaptive}\n\n<task_context>\n${conventions}\n\n${env}\n\n${task}\n</task_context>\n\nhello`;
    const out = estimateFixedContextTokenBreakdown([
      { role: 'system', content: system },
      { role: 'user', content: user },
    ]);
    expect(out.estimated).toBe(true);
    expect(out.systemCore).toBe(estimateTextTokens(system));
    expect(out.memory).toBe(estimateTextTokens(memory));
    expect(out.adaptive).toBe(estimateTextTokens(adaptive));
    expect(out.conventions).toBe(estimateTextTokens(conventions));
    expect(out.environment).toBe(estimateTextTokens(env));
    expect(out.taskContext).toBe(estimateTextTokens(task));
    // 分段互斥；用户文本本体（hello）不归入固定上下文。
    expect(out.taskContext).toBeLessThan(estimateTextTokens(user));
  });

  it('chat_memory 也算 memory，缺注入块时各分段为 0', () => {
    const chat = '<chat_memory>\nUser preferences (brief):\n- 中文\n</chat_memory>';
    const out = estimateFixedContextTokenBreakdown([
      { role: 'system', content: 'sys' },
      { role: 'user', content: `${chat}\n\n你好` },
    ]);
    expect(out.memory).toBe(estimateTextTokens(chat));
    expect(out.conventions).toBe(0);
    expect(out.environment).toBe(0);
    expect(out.adaptive).toBe(0);
    expect(out.taskContext).toBe(0);
  });
});
