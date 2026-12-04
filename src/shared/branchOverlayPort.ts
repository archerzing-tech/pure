// 支级 overlay 的原始文件读口（2026-12 B-P3a-2b 前置，CLI/GUI 同口径）。
//
// 为什么需要它：三路合并的基线是「支读到的字节」，不是 read_file 给模型看
// 的带行号/头部切片展示文本。CLI 能直接读 node:fs；GUI 只能走 read_file
// IPC，而它默认仍会切头、单行还会截断——所以把「分块读 + 续读 + 拼接」做成
// 一个纯流程，两面都喂同一个 `readRange`，账本口径才不会分叉。
//
// 判据：拼接结果必须逐字节等于文件。任何一行被 read_file 截断（>2000 字
// 符）、或单行本身超过块预算，都只能诚实拒绝——拼一份「差不多」的基线比
// 没有更危险，三路合并会拿它判出错误的 clean。
//
// 边界：`read_file` 的显式范围分不清「空文件」与「只有一行空行」（两者都回
// 空串），这里统一按空文件处理；那种文件写账时基线哈希为空串，冲突判定仍
// 把它当「不存在 vs 存在」，不会静默覆盖别人写下的内容。

import { READ_FILE_LINE_CLIPPED_MARKER, READ_FILE_RANGE_FOOTER_PREFIX } from './readFileHead';
import { workspaceRelativePath } from './conventions';

/** 每次 IPC 读的行窗口：200 行给 32k 字符预算留足余量。 */
export const BRANCH_RAW_READ_WINDOW_LINES = 200;

export type BranchRawReadReason = 'missing' | 'too-large' | 'unreadable';

export type BranchRawRead =
  | { ok: true; content: string }
  | { ok: false; reason: BranchRawReadReason; error: string };

/** 宿主实现的原始读口：账本拿到的是字节，不是展示层文本。 */
export interface BranchRawFilePort {
  /**
   * 读会话树里这一文件的原始内容。`maxBytes` 是账本的单文件上限：超过就
   * 诚实回 `too-large`，绝不回一份截断的内容。
   */
  readBranchFile(pathArg: string, maxBytes: number): Promise<BranchRawRead>;
}

/**
 * 路径 → 账本键：工作区相对、正斜杠。纯词法，不用 node:path（GUI 的渲染层
 * 没有它）；`..` 不解析——越出工作区的路径就是它自己的键。两面都调这一个
 * 函数，`./a.ts`、`a.ts`、反斜杠写法才不会被记成三份「同一文件的改动」。
 */
export function branchPathKey(workspace: string, pathArg: string): string {
  // 归一逻辑已有单一出典（conventions.workspaceRelativePath）：这里再写一份
  // 斜杠/`./`/工作区相对的处理，两面迟早分叉成两套键。
  return workspaceRelativePath(pathArg.trim(), workspace);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

type LinesRead = { ok: true; lines: string[] } | { ok: false; error: string };

/**
 * 读一个精确行范围的原始文本。范围被字符预算截断时对半拆开重读（脚注里的
 * 「以上显示前 N 行」不必解析，拆半在有限步内必然收敛到单行）；单行本身被
 * 截断（标记已写进行内）只能拒绝。
 */
async function readExactLines(
  readRange: (startLine: number, endLine: number) => Promise<string>,
  startLine: number,
  endLine: number,
): Promise<LinesRead> {
  let text: string;
  try {
    text = await readRange(startLine, endLine);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (text === '') return { ok: true, lines: [] };

  if (text.includes(READ_FILE_RANGE_FOOTER_PREFIX)) {
    if (startLine >= endLine) {
      return { ok: false, error: `line ${startLine} alone exceeds the read tool's per-block character budget` };
    }
    const mid = Math.floor((startLine + endLine) / 2);
    const left = await readExactLines(readRange, startLine, mid);
    if (!left.ok) return left;
    const right = await readExactLines(readRange, mid + 1, endLine);
    if (!right.ok) return right;
    return { ok: true, lines: [...left.lines, ...right.lines] };
  }

  if (text.includes(READ_FILE_LINE_CLIPPED_MARKER)) {
    return {
      ok: false,
      error: `a line in ${startLine}-${endLine} is longer than the read tool's 2000-character line budget; the port cannot return a byte-exact base for it`,
    };
  }

  return { ok: true, lines: text.split('\n') };
}

/**
 * 分块读整份文件并拼接。`readRange` 由宿主注入（CLI: node:fs；GUI: read_file
 * IPC，带 `lineNumbers:false` 与显式 startLine/endLine）。
 */
export async function readBranchFileInChunks(
  readRange: (startLine: number, endLine: number) => Promise<string>,
  maxBytes: number,
): Promise<BranchRawRead> {
  let content = '';
  let start = 1;
  let sawLines = false;

  for (;;) {
    const end = start + BRANCH_RAW_READ_WINDOW_LINES - 1;
    const chunk = await readExactLines(readRange, start, end);
    if (!chunk.ok) return { ok: false, reason: 'unreadable', error: chunk.error };
    // 空串 = 越过文件末尾（空文件在第一次读就没有行）。
    if (chunk.lines.length === 0) break;

    sawLines = true;
    const chunkText = chunk.lines.join('\n');
    content = start === 1 ? chunkText : `${content}\n${chunkText}`;

    if (byteLength(content) > maxBytes) {
      return { ok: false, reason: 'too-large', error: `the file is over the ${maxBytes}-byte branch overlay limit` };
    }
    // 不足一个整窗口 = 已到文件末尾（被字符预算拆过的块仍是整窗口行数）。
    if (chunk.lines.length < BRANCH_RAW_READ_WINDOW_LINES) break;
    start += BRANCH_RAW_READ_WINDOW_LINES;
  }

  return { ok: true, content: sawLines ? content : '' };
}
