// src/shared/noteFollowThrough.ts
// 模型侧通知的跟做率（2026-12-09，双通道审计 §8.5）。
//
// 「这条通知值不值」不能靠形状测试回答：真正要看的是提醒之后模型有没有换
// 做法。这里只数两件事——
//   write    大写入 / 整篇重写提醒之后，窗口内是否改用 edit_file 或
//            write_file(append=true)；
//   parallel 直写过多、零委派的提醒之后，同一窗口内是否真的发起了委派。
// 窗口按「其后的工具调用次数」计，读文件、跑命令也占一格：模型每多走一步，
// 这条提醒的解释力就弱一分，不能把隔了十步的行为算到它头上。
//
// 只计数、不记内容；不碰存储、不读 i18n（shared 层惯例）。宿主把同一份计数
// 对象落进会话统计，样本不足时面板只报计数、不报百分比。

/** 一条提醒之后看几次工具调用就下结论。 */
export const FOLLOW_WINDOW_CALLS = 3;

export type NoteKind = 'write' | 'parallel';

export interface NoteFollowThroughStats {
  writeNotes: number;
  writeFollowed: number;
  parallelNotes: number;
  parallelFollowed: number;
}

export function emptyNoteFollowThrough(): NoteFollowThroughStats {
  return { writeNotes: 0, writeFollowed: 0, parallelNotes: 0, parallelFollowed: 0 };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** 读盘口径：负数、小数、跟做数超过提醒数都夹回合法值，坏文件不让面板说胡话。 */
export function normalizeNoteFollowThrough(
  value: Partial<NoteFollowThroughStats> | undefined,
): NoteFollowThroughStats {
  const writeNotes = count(value?.writeNotes);
  const parallelNotes = count(value?.parallelNotes);
  return {
    writeNotes,
    writeFollowed: Math.min(count(value?.writeFollowed), writeNotes),
    parallelNotes,
    parallelFollowed: Math.min(count(value?.parallelFollowed), parallelNotes),
  };
}

/** MCP 前缀名按基础名识别（mcp__fs__write_file 与 write_file 同一判据）。 */
function baseName(toolName: string): string {
  return toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
}

/** append 分段是被劝的形状；参数可能是对象也可能是原始 JSON 串（宿主两种都有）。 */
function isAppendWrite(args: unknown): boolean {
  if (!args) return false;
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args);
      return !!parsed && typeof parsed === 'object' && (parsed as { append?: unknown }).append === true;
    } catch {
      return false;
    }
  }
  return typeof args === 'object' && (args as { append?: unknown }).append === true;
}

export interface NoteFollowThroughPort {
  /** 一条通知真正进了模型上下文时调用（没送进去的提醒不该记在账上）。 */
  delivered(kind: NoteKind): void;
  /** 每个真实工具调用后调用（成败都算一次动作）。返回 true 表示计数有变。 */
  observe(toolName: string, args: unknown, delegated: boolean): boolean;
  snapshot(): NoteFollowThroughStats;
}

/**
 * 建一个绑定到 `stats` 的计数器：原地改传进来的对象，宿主 reload 会话时换
 * 对象即自然换账。窗口存在闭包里，不落盘——重建进程后旧窗口无从判断，宁可
 * 少记一次，也不把跨进程的两次调用拼成一条因果。
 */
export function createNoteFollowThrough(
  stats: NoteFollowThroughStats = emptyNoteFollowThrough(),
): NoteFollowThroughPort {
  let writeWindow = 0;
  let parallelWindow = 0;
  return {
    delivered(kind: NoteKind): void {
      if (kind === 'write') {
        stats.writeNotes += 1;
        writeWindow = FOLLOW_WINDOW_CALLS;
      } else {
        stats.parallelNotes += 1;
        parallelWindow = FOLLOW_WINDOW_CALLS;
      }
    },
    observe(toolName: string, args: unknown, delegated: boolean): boolean {
      let changed = false;
      if (writeWindow > 0) {
        const base = baseName(toolName);
        if (base === 'edit_file' || (base === 'write_file' && isAppendWrite(args))) {
          stats.writeFollowed += 1;
          writeWindow = 0;
          changed = true;
        } else {
          writeWindow -= 1;
        }
      }
      if (parallelWindow > 0) {
        if (delegated) {
          stats.parallelFollowed += 1;
          parallelWindow = 0;
          changed = true;
        } else {
          parallelWindow -= 1;
        }
      }
      return changed;
    },
    snapshot(): NoteFollowThroughStats {
      return { ...stats };
    },
  };
}
