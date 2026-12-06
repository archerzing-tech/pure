// src/shared/commandKey.ts
// 命令调用身份：引擎的同回合短路与跨回合复用账本必须算同一个 key，否则两边
// 会对「同一条命令」得出不同结论。纯函数、无 IO，shared 层可直接复用。
// 从 AgentLoopEngine 抽出时保持原行为：解析失败回退原文，对象键递归排序。

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** 工具名 + 规范化参数 → 稳定 key。参数不是合法 JSON 时按原文算，仍然确定。 */
export function callKey(name: string, argsJson: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(argsJson || '{}'); } catch { parsed = argsJson; }
  return `${name}::${typeof parsed === 'string' ? parsed : stableStringify(parsed)}`;
}
