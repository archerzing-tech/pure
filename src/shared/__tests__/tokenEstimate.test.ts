import { describe, expect, it } from 'bun:test';
import { countCjkChars, estimateImageTokens, estimateMessageTokens, estimateTextTokens } from '../tokenEstimate';

describe('CJK-aware token estimation', () => {
  it('counts pure CJK text at ~1 token per char, not length/4', () => {
    // 14 CJK chars (14 tokens) + "token" (5 Latin chars → 2 tokens) = 16
    const text = '这是一段中文内容用于验证token估算';
    expect(estimateTextTokens(text)).toBe(16);
    // The old flat length/4 estimate would have said 5 — a 3×+ undercount.
    expect(Math.ceil(text.length / 4)).toBe(5);
  });

  it('counts pure Latin text at ~4 chars per token', () => {
    const text = 'abcdefgh'; // 8 chars → 2 tokens
    expect(estimateTextTokens(text)).toBe(2);
  });

  it('weights mixed CJK/Latin text additively', () => {
    // 4 CJK chars (4 tokens) + 8 Latin chars (2 tokens) = 6
    expect(estimateTextTokens('中文内容abcdefgh')).toBe(6);
  });

  it('counts Japanese kana and Korean hangul as dense chars', () => {
    expect(estimateTextTokens('かなカナ')).toBe(4);
    expect(estimateTextTokens('한국어텍스트')).toBe(6);
  });

  it('handles empty and whitespace-only input', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('    ')).toBe(1);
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
    const args = JSON.stringify({ path: 'game.html', content: 'a'.repeat(12_000) });
    const tokens = estimateMessageTokens([
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', index: 0, function: { name: 'write_file', arguments: args } }] },
    ]);
    // 名字 ~10 chars + 参数 12k+ chars，4/3 密集 JSON 系数后远超内容正文的估算。
    expect(tokens).toBeGreaterThan(3_900);
  });

  it('adds image tokens outside content and counts text content alongside', () => {
    const image = { dataUrl: '', mimeType: 'image/png', width: 1000, height: 1000 };
    expect(estimateImageTokens(image)).toBeGreaterThan(0);
    const tokens = estimateMessageTokens([
      { role: 'user', content: '看看这张截图', images: [image] },
    ]);
    expect(tokens).toBe(estimateTextTokens('看看这张截图') + estimateImageTokens(image));
  });
});
