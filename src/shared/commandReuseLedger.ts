// src/shared/commandReuseLedger.ts
// 跨回合成功命令输出复用账本（会话内）。与 sessionLedger.done 分开：done 存的是
// 「做过什么」的短摘要（给模型看的素材），这里存的是可原样复用的真实输出正文。
// 纯模块无 IO——持久化由宿主快照负责；损坏/超限的快照由 normalize 收敛，绝不
// 让账本成为新的体积或一致性问题。

import { callKey } from './commandKey';

export const COMMAND_REUSE_VERSION = 1;
export const MAX_COMMAND_REUSE_ENTRIES = 32;
export const MAX_COMMAND_REUSE_TEXT = 8_000;

export interface CommandReuseEntry {
  key: string;
  /** 真实输出正文，record 时已截断。 */
  text: string;
  /** 记录时的 worldGen；查询必须同代才命中。 */
  worldGen: number;
  at: number;
  /** 被复用次数，供命中率观测；不参与命中判定。 */
  hits: number;
}

export interface CommandReuseLedger {
  version: number;
  entries: CommandReuseEntry[];
}

export function createCommandReuseLedger(): CommandReuseLedger {
  return { version: COMMAND_REUSE_VERSION, entries: [] };
}

/** 快照回放用：只接受本版结构，按 LRU 上限收敛，正文再截一次。 */
export function normalizeCommandReuseLedger(raw: unknown): CommandReuseLedger {
  if (!raw || typeof raw !== 'object') return createCommandReuseLedger();
  const source = raw as Partial<CommandReuseLedger>;
  if (source.version !== COMMAND_REUSE_VERSION || !Array.isArray(source.entries)) return createCommandReuseLedger();
  const seen = new Set<string>();
  const entries: CommandReuseEntry[] = [];
  for (const e of source.entries) {
    if (!e || typeof e.key !== 'string' || typeof e.text !== 'string') continue;
    if (seen.has(e.key)) continue;
    seen.add(e.key);
    if (!Number.isFinite(e.worldGen) || !Number.isFinite(e.at)) continue;
    entries.push({
      key: e.key,
      text: e.text.slice(0, MAX_COMMAND_REUSE_TEXT),
      worldGen: e.worldGen,
      at: e.at,
      hits: Number.isFinite(e.hits) ? Math.max(0, e.hits!) : 0,
    });
  }
  return { version: COMMAND_REUSE_VERSION, entries: entries.slice(-MAX_COMMAND_REUSE_ENTRIES) };
}

/** 只记成功、非 background 的 execute_command；调用方负责这些判据。 */
export function recordCommandRun(
  ledger: CommandReuseLedger,
  entry: { toolName: string; argsJson: string; text: string; worldGen: number; at: number },
): CommandReuseLedger {
  const key = callKey(entry.toolName, entry.argsJson);
  const kept = ledger.entries.filter((e) => e.key !== key);
  kept.push({
    key,
    text: entry.text.slice(0, MAX_COMMAND_REUSE_TEXT),
    worldGen: entry.worldGen,
    at: entry.at,
    hits: 0,
  });
  return { version: COMMAND_REUSE_VERSION, entries: kept.slice(-MAX_COMMAND_REUSE_ENTRIES) };
}

/** 代际不同就是过期结果：宁可重跑，不可拿旧输出冒充新证据。 */
export function lookupCommandRun(ledger: CommandReuseLedger, toolName: string, argsJson: string, worldGen: number): CommandReuseEntry | undefined {
  const key = callKey(toolName, argsJson);
  return ledger.entries.find((e) => e.key === key && e.worldGen === worldGen);
}

/** 复用命中后记一笔，供命中率统计；不改命中判据。 */
export function markCommandReused(ledger: CommandReuseLedger, toolName: string, argsJson: string, worldGen: number): CommandReuseLedger {
  const key = callKey(toolName, argsJson);
  return {
    version: COMMAND_REUSE_VERSION,
    entries: ledger.entries.map((e) => (e.key === key && e.worldGen === worldGen ? { ...e, hits: e.hits + 1 } : e)),
  };
}

/** 换代后清账：旧代的输出不再代表当前世界。 */
export function clearCommandReuseLedger(ledger: CommandReuseLedger, worldGen: number): CommandReuseLedger {
  if (ledger.entries.length === 0) return ledger;
  return { version: COMMAND_REUSE_VERSION, entries: ledger.entries.filter((e) => e.worldGen === worldGen) };
}
