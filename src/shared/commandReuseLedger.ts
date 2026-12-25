// src/shared/commandReuseLedger.ts
// 跨回合成功命令输出复用账本（会话内）。与 sessionLedger.done 分开：done 存的是
// 「做过什么」的短摘要（给模型看的素材），这里存的是可原样复用的真实输出正文。
// 纯模块无 IO——持久化由宿主快照负责；损坏/超限的快照由 normalize 收敛，绝不
// 让账本成为新的体积或一致性问题。

import { callKey } from './commandKey';
import type { CommandReusePort } from './types';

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

export function recordCommandRunByKey(
  ledger: CommandReuseLedger,
  entry: { key: string; text: string; worldGen: number; at: number },
): CommandReuseLedger {
  const kept = ledger.entries.filter((e) => e.key !== entry.key);
  kept.push({
    key: entry.key,
    text: entry.text.slice(0, MAX_COMMAND_REUSE_TEXT),
    worldGen: entry.worldGen,
    at: entry.at,
    hits: 0,
  });
  return { version: COMMAND_REUSE_VERSION, entries: kept.slice(-MAX_COMMAND_REUSE_ENTRIES) };
}

/** 只记成功、非 background 的 execute_command；调用方负责这些判据。 */
export function recordCommandRun(
  ledger: CommandReuseLedger,
  entry: { toolName: string; argsJson: string; text: string; worldGen: number; at: number },
): CommandReuseLedger {
  return recordCommandRunByKey(ledger, { ...entry, key: callKey(entry.toolName, entry.argsJson) });
}

/** 代际不同就是过期结果：宁可重跑，不可拿旧输出冒充新证据。 */
export function lookupCommandRunByKey(ledger: CommandReuseLedger, key: string, worldGen: number): CommandReuseEntry | undefined {
  return ledger.entries.find((e) => e.key === key && e.worldGen === worldGen);
}

export function lookupCommandRun(ledger: CommandReuseLedger, toolName: string, argsJson: string, worldGen: number): CommandReuseEntry | undefined {
  return lookupCommandRunByKey(ledger, callKey(toolName, argsJson), worldGen);
}

/** 复用命中后记一笔，供命中率统计；不改命中判据。 */
export function markCommandReusedByKey(ledger: CommandReuseLedger, key: string, worldGen: number): CommandReuseLedger {
  return {
    version: COMMAND_REUSE_VERSION,
    entries: ledger.entries.map((e) => (e.key === key && e.worldGen === worldGen ? { ...e, hits: e.hits + 1 } : e)),
  };
}

export function markCommandReused(ledger: CommandReuseLedger, toolName: string, argsJson: string, worldGen: number): CommandReuseLedger {
  return markCommandReusedByKey(ledger, callKey(toolName, argsJson), worldGen);
}

/** 换代后清账：旧代的输出不再代表当前世界。 */
export function clearCommandReuseLedger(ledger: CommandReuseLedger, worldGen: number): CommandReuseLedger {
  if (ledger.entries.length === 0) return ledger;
  return { version: COMMAND_REUSE_VERSION, entries: ledger.entries.filter((e) => e.worldGen === worldGen) };
}

/**
 * 灰度开关（第 3 步接线，默认关闭）：跨回合复用改的是「命令是否真执行」，
 * 误复用的代价（拿旧输出当新证据）远高于多跑一次；先只给显式打开的会话。
 */
export function crossTurnDedupeEnabled(): boolean {
  return typeof process !== 'undefined' && process.env?.PURE_CROSS_TURN_DEDUPE === '1';
}

/**
 * 跨回合重复读的开关（默认开）：上一次读过的同一路径、之后本会话没有成功写入，
 * 再读只是多付一份上下文（2026-12-13 真机判例：改完代码又回头重读整个文件）。
 * 与命令不同，读的误复用代价只能靠换代压：任何成功写入都推进世界代、旧读作废，
 * 所以「改完再读」仍是真读。`PURE_CROSS_TURN_READ=0` 可关，便于同码 A/B。
 */
export function crossTurnReadReuseEnabled(): boolean {
  return typeof process === 'undefined' || process.env?.PURE_CROSS_TURN_READ !== '0';
}

/**
 * 会话级复用状态（宿主持有，单一真源）：世界代只在「世界真的变了」时推进，
 * 引擎按批次判定并调用 bumpWorld/record；查询必须同代才命中。GUI 与 CLI 都
 * 用这一个工厂，不各自实现一遍换代规则。内存态：进程重启后账本为空，下次
 * 命令真执行——宁可少复用，不可错复用。
 */
export function createCommandReuseSession(
  surfaces: { command?: boolean; read?: boolean } = { command: true, read: false },
): CommandReusePort {
  // 默认值保持旧语义（只为命令作证）：引擎测试与旧宿主直接构造端口时行为不变。
  let ledger = createCommandReuseLedger();
  let worldGen = 0;
  // 命中按调用方来源分开记：子 agent 继承这份账之后，它的命中发生在自己的
  // 引擎里，宿主的 ToolResult 观测面看不到——不分开计数，委派路径的去重
  // 就等于没发生（2026-12-07）。
  const hitCounts = { main: 0, subagent: 0 };
  return {
    lookup(key, source = 'main') {
      const hit = lookupCommandRunByKey(ledger, key, worldGen);
      if (!hit) return undefined;
      ledger = markCommandReusedByKey(ledger, key, worldGen);
      hitCounts[source] += 1;
      return hit.text;
    },
    hits() {
      return { ...hitCounts };
    },
    record(key, text) {
      ledger = recordCommandRunByKey(ledger, { key, text, worldGen, at: Date.now() });
    },
    bumpWorld() {
      worldGen += 1;
      ledger = clearCommandReuseLedger(ledger, worldGen);
    },
    invalidateWhere(predicate) {
      const kept = ledger.entries.filter((e) => e.worldGen !== worldGen || !predicate(e.key, e.text));
      if (kept.length !== ledger.entries.length) ledger = { ...ledger, entries: kept };
    },
    enabledFor(surface) {
      return surface === 'read' ? surfaces.read === true : surfaces.command !== false;
    },
  };
}

/** 宿主一行接线：任一复用开关开着就建端口（引擎按端口缺席退回同回合短路）。
 *  两个开关在引擎侧各管一类：命令看 PURE_CROSS_TURN_DEDUPE，读看 PURE_CROSS_TURN_READ。 */
export function commandReuseSessionIfEnabled(): CommandReusePort | undefined {
  const commands = crossTurnDedupeEnabled();
  const reads = crossTurnReadReuseEnabled();
  return commands || reads ? createCommandReuseSession({ command: commands, read: reads }) : undefined;
}
