// src/shared/tsDiagnostics.ts
// 从 `tsc --noEmit` 的输出中提取结构化诊断，让 VERIFY 循环不再只把
// 一整段原始文本塞给模型，而是把「文件:行:列 错误码 消息」压成可读的
// 列表，减少模型为了确认类型错误再跑一遍 typecheck 的轮次。

export interface TsDiagnostic {
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

// tsc 默认输出形如：src/foo.ts(12,3): error TS2322: Type 'X' is not assignable to type 'Y'.
const TSC_LINE_RE = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/;

export function parseTsDiagnostics(output: string): TsDiagnostic[] {
  const result: TsDiagnostic[] = [];
  if (!output) return result;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = line.match(TSC_LINE_RE);
    if (!m) continue;
    result.push({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      severity: m[4] as 'error' | 'warning',
      code: m[5],
      message: m[6].trim(),
    });
  }
  return result;
}

export function formatTsDiagnostics(diagnostics: TsDiagnostic[], max = 20): string {
  if (diagnostics.length === 0) return '';
  const shown = diagnostics.slice(0, max);
  const lines = shown.map((d) => `${d.file}:${d.line}:${d.column} ${d.code} ${d.message}`);
  if (diagnostics.length > max) {
    lines.push(`…还有 ${diagnostics.length - max} 条诊断未展示`);
  }
  return lines.join('\n');
}
