// src/ui/sessionMessagePersistence.ts
// 消息账本的增量口径（2026-11-30，P0 续）。
//
// 为什么单独一层：session.json 的 save_session 过去把整个
// modelContext.messages 过 IPC，10MB 会话每次保存都要在主线程 stringify +
// 跨进程克隆，实测 150–330ms 长任务。messages 是 append-only 的账本，只有
// 尾部会变；这里算「从哪个 offset 起重写/追加」并把重写按字节分块，让每次
// IPC 都落在一帧的预算内。Rust 侧负责真正落 messages.jsonl。

import type { Message } from '../shared/types';

export interface MessageWritePlan {
  /** 侧车中与新数组共同前缀的长度：从这一条起都要重写。 */
  offset: number;
  /** offset 之后的新内容（可能为空 = 只截断尾巴）。 */
  items: Message[];
  /** true = 重写 offset 起的尾巴（compaction / 尾部消息被替换）；false = 纯追加。 */
  reset: boolean;
}

/**
 * 比较上一份已落盘数组与新数组：
 * - 对象引用相同的最长前缀 = 未变部分。持久化链路里的消息对象只在「内容真的
 *   变了」时被替换（引擎 append、当前 assistant 文本回填），所以引用比较足够，
 *   且不需要 stringify 整段——那正是要消掉的成本。
 * - 前缀覆盖了旧数组全部且新数组更长 → 纯追加，offset = 旧长度。
 * - 其余（变短、中段替换、尾部替换）→ 从第一个不同处重写，避免把「改了一条」
 *   写成整份快照。
 */
export function planMessageWrite(previous: readonly Message[] | undefined, next: readonly Message[]): MessageWritePlan {
  if (!previous) return { offset: 0, items: [...next], reset: true };
  const limit = Math.min(previous.length, next.length);
  let offset = 0;
  while (offset < limit && previous[offset] === next[offset]) offset += 1;
  const appendOnly = offset === previous.length && next.length >= previous.length;
  return {
    offset,
    items: next.slice(offset),
    reset: !appendOnly,
  };
}

/**
 * 按序列化字节分块。单块上限 ~512KB：Tauri invoke 的 JSON 序列化发生在主线程，
 * 1MB 级参数约几毫秒；17MB 整份则是几十毫秒的长任务。单条消息本身超过上限时
 * 仍然独占一块（不能把一条消息拆开），这是可接受的例外。
 */
export const MESSAGE_CHUNK_BYTES = 512 * 1024;

export function chunkMessagesByBytes(items: readonly Message[], maxBytes = MESSAGE_CHUNK_BYTES): Message[][] {
  const chunks: Message[][] = [];
  let current: Message[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = JSON.stringify(item).length;
    if (current.length > 0 && bytes + size > maxBytes) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * offset 与侧车条数对不上 = 有另一个写者（双窗同一会话）或计数文件陈旧。
 * 调用方必须回落成「整段重写」：只报错不回落会让这个会话之后的每次保存
 * 都撞同一个 offset，UI 看着在跑、盘上却永远停在上一次成功的那拍。
 */
export function isMessageOffsetMismatch(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /message offset .*does not match|message sidecar count mismatch|beyond sidecar/i.test(message);
}

export interface SessionMessageCache {
  plan(sessionId: string, next: readonly Message[]): MessageWritePlan;
  remember(sessionId: string, messages: readonly Message[]): void;
  forget(sessionId: string): void;
  clear(): void;
}

/**
 * 按会话缓存「上一份已落盘消息」。只做 LRU 几份：切会话是常态，但把每个
 * 历史会话的 10MB 数组都常驻内存会把窗口堆爆；缓存未命中时退回整段重写
 * （正确但不省），下一次保存就恢复增量。
 */
export function createSessionMessageCache(limit = 3): SessionMessageCache {
  const cache = new Map<string, readonly Message[]>();
  const seed = (sessionId: string, messages: readonly Message[]): void => {
    if (!sessionId) return;
    cache.delete(sessionId);
    cache.set(sessionId, messages);
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };
  return {
    plan(sessionId, next) {
      return planMessageWrite(cache.get(sessionId), next);
    },
    remember: seed,
    forget(sessionId) {
      cache.delete(sessionId);
    },
    clear() {
      cache.clear();
    },
  };
}
