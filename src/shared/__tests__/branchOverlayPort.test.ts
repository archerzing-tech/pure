import { describe, expect, test } from 'bun:test';
import {
  BRANCH_RAW_READ_WINDOW_LINES,
  branchPathKey,
  readBranchFileInChunks,
} from '../branchOverlayPort';
import { READ_FILE_LINE_CLIPPED_MARKER, READ_FILE_RANGE_FOOTER_PREFIX } from '../readFileHead';

/**
 * 模拟 read_file 的显式范围行为：越界返回空串、行内超长（测试阈值 40 字符）
 * 加截断标记、整块超字符预算（测试阈值 maxChars）只回能装下的行 + 脚注。
 */
function fakeReader(
  lines: string[],
  opts: { maxChars?: number; maxLineChars?: number } = {},
): (startLine: number, endLine: number) => Promise<string> {
  const maxChars = opts.maxChars ?? 1_000_000;
  const maxLineChars = opts.maxLineChars ?? 40;
  return async (startLine, endLine) => {
    const slice = lines.slice(startLine - 1, endLine);
    if (slice.length === 0) return '';
    const clipped = slice.map((line) => (line.length > maxLineChars
      ? `${line.slice(0, maxLineChars)}${READ_FILE_LINE_CLIPPED_MARKER}${line.length} 字符，已截断]`
      : line));

    let shown = 0;
    let chars = 0;
    for (const line of clipped) {
      if (chars + line.length + 1 > maxChars) break;
      chars += line.length + 1;
      shown += 1;
    }
    if (shown >= clipped.length) return clipped.join('\n');
    shown = Math.max(1, shown);
    return `${clipped.slice(0, shown).join('\n')}\n\n${READ_FILE_RANGE_FOOTER_PREFIX}${clipped.length} 行，以上显示前 ${shown} 行（超字符预算，已按行截断）。继续读用 startLine=${startLine + shown}（可配 endLine）；定位内容用 code_searcher。]`;
  };
}

describe('readBranchFileInChunks (B-P3a-2b 原始读口)', () => {
  test('小文件一次读完，逐字节等于原文', async () => {
    const lines = ['export const a = 1;', 'export const b = 2;'];
    const result = await readBranchFileInChunks(fakeReader(lines), 1_000_000);
    expect(result).toEqual({ ok: true, content: lines.join('\n') });
  });

  test('多块（450 行）按窗口拼接，不重不漏', async () => {
    const lines = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`);
    const result = await readBranchFileInChunks(fakeReader(lines), 1_000_000);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.content).toBe(lines.join('\n'));
      expect(result.content.split('\n')).toHaveLength(450);
      expect(result.content.split('\n')[0]).toBe('line 1');
      expect(result.content.split('\n')[449]).toBe('line 450');
    }
  });

  test('整块被字符预算截断时对半拆读，结果仍是整份文件', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const result = await readBranchFileInChunks(fakeReader(lines, { maxChars: 60 }), 1_000_000);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.content).toBe(lines.join('\n'));
  });

  test('单行本身超过读工具预算时诚实拒绝，不拼半截基线', async () => {
    const long = 'x'.repeat(200);
    const result = await readBranchFileInChunks(fakeReader([long], { maxLineChars: 40 }), 1_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('unreadable');
      expect(result.error).toContain('2000-character line budget');
    }
  });

  test('单个行范围就撞块预算：拒绝而不是无限拆', async () => {
    const footerOnly = async () => (
      `${READ_FILE_RANGE_FOOTER_PREFIX}1 行，以上显示前 0 行（超字符预算，已按行截断）。]`
    );
    const result = await readBranchFileInChunks(footerOnly, 1_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('unreadable');
      expect(result.error).toContain('per-block character budget');
    }
  });

  test('超过 maxBytes 回来 too-large，不回截断内容', async () => {
    const lines = ['0123456789', '0123456789'];
    const result = await readBranchFileInChunks(fakeReader(lines), 10);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('too-large');
      expect(result.error).toContain('10-byte branch overlay limit');
    }
  });

  test('正好等于 maxBytes 放行（UTF-8 字节口径）', async () => {
    const content = '中文';
    const bytes = new TextEncoder().encode(content).length;
    const result = await readBranchFileInChunks(fakeReader([content]), bytes);
    expect(result).toEqual({ ok: true, content });
  });

  test('空文件返回空串', async () => {
    const result = await readBranchFileInChunks(fakeReader([]), 1_000_000);
    expect(result).toEqual({ ok: true, content: '' });
  });

  test('末尾换行原样保留', async () => {
    const result = await readBranchFileInChunks(fakeReader(['a', '']), 1_000_000);
    expect(result).toEqual({ ok: true, content: 'a\n' });
  });

  test('读口抛错（文件不存在/不可读）回来 unreadable 并带原因', async () => {
    const result = await readBranchFileInChunks(async () => {
      throw new Error('File not found: src/missing.ts');
    }, 1_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('unreadable');
      expect(result.error).toContain('File not found');
    }
  });

  test('窗口常数与 read_file 的块预算对齐（200 行）', () => {
    expect(BRANCH_RAW_READ_WINDOW_LINES).toBe(200);
  });

  test('branchPathKey：同一文件的三种写法落到同一个键', () => {
    expect(branchPathKey('/w/proj', './src/a.ts')).toBe('src/a.ts');
    expect(branchPathKey('/w/proj', '/w/proj/src/a.ts')).toBe('src/a.ts');
    expect(branchPathKey('/w/proj', 'src\\a.ts')).toBe('src/a.ts');
    expect(branchPathKey('/w/proj', '/w/other/a.ts')).toBe('/w/other/a.ts');
  });
});
