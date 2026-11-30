// src/shared/guiStackSymbols.ts
// Windows 主线程栈日志的解析与标注。栈行形如
//   {"kind":"main_thread_stack","frames":["pure.exe+0x406f80","win32u.dll+0x1234 (NtUserGetMessage)"]}
// 帧里只有「模块名+偏移」时，靠同一次构建的 pure.exe + pure.pdb 还原函数名。
//
// 为什么纯函数放 shared、symbolizer 放脚本：解析/标注是纯文本变换，能在 macOS 上
// 用固定样本测；调 llvm-symbolizer、gh 下载 artifact、落盘都是进程与环境的事，
// 留在 scripts/symbolize-gui-stacks.ts。两者不混，测试才不会依赖 Windows 工具链。

/** 栈帧：`模块名+0x偏移`，括号里的符号来自 dbghelp（`_NT_SYMBOL_PATH` 或 exe 旁 PDB）。 */
export interface LogFrame {
  module: string;
  offset: number;
  name?: string;
}

/** 带帧的台账行；目前只有采集期两类行会带 frames。 */
export interface StackLogEntry {
  kind: string;
  frames: LogFrame[];
}

/** 只有这两类行会被标注；stall_begin/end 没有帧，不去碰。 */
export const STACK_LOG_KINDS = ['main_thread_stack', 'main_thread_selftest'] as const;

const FRAME_RE = /^(.+?)\+0x([0-9a-fA-F]+)(?: \((.*)\))?$/;

/** 帧文本 → 结构；不是帧（空串、纯地址、符号化失败的原样文本）返回 null。 */
export function parseFrame(text: string): LogFrame | null {
  const match = FRAME_RE.exec(text.trim());
  if (!match) return null;
  const module = match[1].trim();
  if (!module) return null;
  const offset = Number.parseInt(match[2], 16);
  if (!Number.isFinite(offset)) return null;
  const name = match[3]?.trim();
  return { module, offset, name: name ? name : undefined };
}

/** 台账单行 → 栈条目；不是 JSON、不是这两类 kind、没有 frames 都返回 null。 */
export function parseStackLogLine(line: string): StackLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== 'string' || !(STACK_LOG_KINDS as readonly string[]).includes(kind)) return null;
  if (!Array.isArray(record.frames)) return null;
  const frames = record.frames
    .filter((frame): frame is string => typeof frame === 'string')
    .map(parseFrame)
    .filter((frame): frame is LogFrame => frame !== null);
  return { kind, frames };
}

/** 需要符号化的偏移 → 出现次数。模块名大小写不敏感（Windows 上 `Pure.exe` 也见过）。 */
export function collectModuleOffsets(
  entries: readonly StackLogEntry[],
  moduleName: string,
): Map<number, number> {
  const wanted = moduleName.toLowerCase();
  const counts = new Map<number, number>();
  for (const entry of entries) {
    for (const frame of entry.frames) {
      if (frame.module.toLowerCase() !== wanted || frame.name) continue;
      counts.set(frame.offset, (counts.get(frame.offset) ?? 0) + 1);
    }
  }
  return counts;
}

/** llvm-symbolizer 的一条结果；file/line/column 在没有行表时缺省。 */
export interface SymbolLocation {
  name: string;
  file?: string;
  line?: number;
  column?: number;
}

/**
 * 解析 `llvm-symbolizer --output-style=JSON` 的输出。内联栈会给多个 Symbol 条目，
 * 取第一条（最内层）——判读要的是「停在这里的函数」，不是它被内联进的调用方。
 * 找不到符号的条目 Symbol 为空数组或 FunctionName 为空，直接跳过。
 */
export function parseSymbolizerJson(raw: string): Map<number, SymbolLocation> {
  const out = new Map<number, SymbolLocation>();
  const trimmed = raw.trim();
  if (!trimmed) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return out;
  }
  if (!Array.isArray(parsed)) return out;
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const address = typeof record.Address === 'string' ? Number.parseInt(record.Address, 16) : Number.NaN;
    if (!Number.isFinite(address)) continue;
    const symbols = record.Symbol;
    if (!Array.isArray(symbols)) continue;
    const first = symbols.find(
      (symbol): symbol is Record<string, unknown> => Boolean(symbol) && typeof symbol === 'object',
    );
    if (!first) continue;
    const name = typeof first.FunctionName === 'string' ? first.FunctionName.trim() : '';
    if (!name) continue;
    out.set(address, {
      name,
      file: typeof first.FileName === 'string' && first.FileName ? first.FileName : undefined,
      line: typeof first.Line === 'number' && first.Line > 0 ? first.Line : undefined,
      column: typeof first.Column === 'number' && first.Column > 0 ? first.Column : undefined,
    });
  }
  return out;
}

export interface AnnotateResult {
  /** 标注后的全文（JSONL 行仍是合法 JSON）。 */
  text: string;
  /** 新补上符号的帧数。 */
  annotated: number;
  /** 属于目标模块但没解析到符号的帧数。 */
  unresolved: number;
  /** 目标模块、原本就带符号的帧数（旧日志或 `_NT_SYMBOL_PATH` 产物）。 */
  alreadyNamed: number;
}

/**
 * 给日志里的目标模块帧补上 `(函数名)`。已有符号的帧不重复追加；其他模块
 * （ntdll/user32 等）原样保留——它们要用微软符号服务器单独看，不在这里猜。
 * 输出走 JSON 重序列化：帧是字符串数组，逐帧替换后整行再写回，保证仍是合法 JSONL。
 */
export function annotateStackLog(
  logText: string,
  moduleName: string,
  resolved: ReadonlyMap<number, SymbolLocation>,
): AnnotateResult {
  const wanted = moduleName.toLowerCase();
  let annotated = 0;
  let unresolved = 0;
  let alreadyNamed = 0;
  const lines = logText.split('\n').map((line) => {
    if (!parseStackLogLine(line)) return line;
    const record = JSON.parse(line) as Record<string, unknown>;
    const frames = record.frames;
    if (!Array.isArray(frames)) return line;
    record.frames = frames.map((frame) => {
      if (typeof frame !== 'string') return frame;
      const parsed = parseFrame(frame);
      if (!parsed || parsed.module.toLowerCase() !== wanted) return frame;
      if (parsed.name) {
        alreadyNamed += 1;
        return frame;
      }
      const hit = resolved.get(parsed.offset);
      if (!hit) {
        unresolved += 1;
        return frame;
      }
      annotated += 1;
      return `${parsed.module}+0x${parsed.offset.toString(16)} (${hit.name})`;
    });
    return JSON.stringify(record);
  });
  return { text: lines.join('\n'), annotated, unresolved, alreadyNamed };
}

/** 符号表：偏移降序（栈顶在前），带出现次数与 file:line。 */
export function formatSymbolTable(
  moduleName: string,
  resolved: ReadonlyMap<number, SymbolLocation>,
  counts: ReadonlyMap<number, number>,
): string {
  const rows = [...counts.keys()]
    .filter((offset) => resolved.has(offset))
    .sort((a, b) => b - a)
    .map((offset) => {
      const symbol = resolved.get(offset);
      if (!symbol) return '';
      const where = symbol.file
        ? ` at ${symbol.file}${symbol.line ? `:${symbol.line}${symbol.column ? `:${symbol.column}` : ''}` : ''}`
        : '';
      return `${moduleName}+0x${offset.toString(16)}  ×${counts.get(offset) ?? 0}  ${symbol.name}${where}`;
    });
  return rows.join('\n');
}
