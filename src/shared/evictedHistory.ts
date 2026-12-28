// src/shared/evictedHistory.ts
// P2-3 已驱逐历史回取：压缩把消息移出窗口（或 L1 清空工具结果正文）后，原始
// 内容不再进请求，模型只能凭摘要或重跑命令去猜。这里保留一份有界的只读归档，
// 提供确定性检索给 recall_history 工具——零 LLM、不改对话、不落盘。
// 归档刻意只存窗口里真正存在过的文本：摘要也是模型产出后的快照，不新造事实。

import type { Message } from './types';

export type EvictedHistoryKind = 'message' | 'summary';

export interface EvictedHistoryEntry {
  /** 单调递增序号：结果按序号倒序返回（越新越靠前）。 */
  seq: number;
  kind: EvictedHistoryKind;
  role: string;
  toolName?: string;
  text: string;
}

export interface EvictedHistoryLimits {
  maxEntries?: number;
  maxCharsPerEntry?: number;
  maxTotalChars?: number;
}

export const EVICTED_HISTORY_DEFAULTS = {
  maxEntries: 200,
  maxCharsPerEntry: 4000,
  maxTotalChars: 120_000,
} as const;

/** 单条归档文本：优先保留工具名与调用参数，正文过长截断并标注。 */
export function evictedEntryText(message: Message, maxChars: number): string {
  const parts: string[] = [];
  if (message.role === 'tool' && message.toolName) {
    parts.push(`[tool result: ${message.toolName}]`);
  }
  const content = (message.content ?? '').trim();
  if (content) parts.push(content);
  if (message.toolCalls?.length) {
    for (const call of message.toolCalls) {
      parts.push(`[tool call] ${call.function.name} ${call.function.arguments}`);
    }
  }
  const text = parts.join('\n');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…(truncated; ${text.length} chars total)`;
}

/** 把一批被移出窗口的消息追加进归档，按条数与总字符预算丢最旧条目。
 *  返回新数组，不原地改入参——调用方（ContextEngine）持有归档状态。 */
export function appendEvictedMessages(
  entries: readonly EvictedHistoryEntry[],
  messages: readonly Message[],
  nextSeq: number,
  limits: EvictedHistoryLimits = {},
): { entries: EvictedHistoryEntry[]; nextSeq: number; added: number } {
  const maxEntries = limits.maxEntries ?? EVICTED_HISTORY_DEFAULTS.maxEntries;
  const maxCharsPerEntry = limits.maxCharsPerEntry ?? EVICTED_HISTORY_DEFAULTS.maxCharsPerEntry;
  const maxTotalChars = limits.maxTotalChars ?? EVICTED_HISTORY_DEFAULTS.maxTotalChars;
  const appended: EvictedHistoryEntry[] = [];
  let seq = nextSeq;
  for (const message of messages) {
    // 内部 system 块（任务状态/回填/摘要）由确定性层重算或单独归档，不进消息归档。
    if (message.role === 'system') continue;
    const text = evictedEntryText(message, maxCharsPerEntry);
    if (!text) continue;
    appended.push({
      seq: seq++,
      kind: 'message',
      role: message.role,
      ...(message.role === 'tool' && message.toolName ? { toolName: message.toolName } : {}),
      text,
    });
  }
  let merged = [...entries, ...appended];
  if (merged.length > maxEntries) merged = merged.slice(merged.length - maxEntries);
  let totalChars = merged.reduce((n, entry) => n + entry.text.length, 0);
  let drop = 0;
  while (totalChars > maxTotalChars && drop < merged.length - 1) {
    totalChars -= merged[drop].text.length;
    drop++;
  }
  if (drop > 0) merged = merged.slice(drop);
  return { entries: merged, nextSeq: seq, added: appended.length };
}

/** 摘要块单独归档为 kind='summary'，检索时可按 role:summary 只找旧摘要。 */
export function appendSummaryToHistory(
  entries: readonly EvictedHistoryEntry[],
  content: string,
  nextSeq: number,
  limits: EvictedHistoryLimits = {},
): { entries: EvictedHistoryEntry[]; nextSeq: number } {
  const maxEntries = limits.maxEntries ?? EVICTED_HISTORY_DEFAULTS.maxEntries;
  const maxCharsPerEntry = limits.maxCharsPerEntry ?? EVICTED_HISTORY_DEFAULTS.maxCharsPerEntry;
  const maxTotalChars = limits.maxTotalChars ?? EVICTED_HISTORY_DEFAULTS.maxTotalChars;
  const raw = content.trim();
  const text = raw.length > maxCharsPerEntry ? `${raw.slice(0, maxCharsPerEntry)}…(truncated)` : raw;
  if (!text) return { entries: [...entries], nextSeq };
  let merged = [
    ...entries,
    { seq: nextSeq, kind: 'summary' as const, role: 'system', text },
  ];
  if (merged.length > maxEntries) merged = merged.slice(merged.length - maxEntries);
  let totalChars = merged.reduce((n, entry) => n + entry.text.length, 0);
  let drop = 0;
  while (totalChars > maxTotalChars && drop < merged.length - 1) {
    totalChars -= merged[drop].text.length;
    drop++;
  }
  if (drop > 0) merged = merged.slice(drop);
  return { entries: merged, nextSeq: nextSeq + 1 };
}

export interface EvictedHistorySearchOptions {
  limit?: number;
  /** 'user' | 'assistant' | 'tool' | 'summary'；省略或 'any' 不过滤。 */
  role?: string;
}

export interface EvictedHistorySearchResult {
  matches: EvictedHistoryEntry[];
  totalMatches: number;
}

const MAX_HISTORY_SEARCH_LIMIT = 20;

/** 关键词按空白切分后全部命中（大小写不敏感），按序号倒序取前 limit 条；
 *  空查询返回最近条目，便于模型先看索引再缩小关键词。 */
export function searchEvictedHistory(
  entries: readonly EvictedHistoryEntry[],
  query: string,
  options: EvictedHistorySearchOptions = {},
): EvictedHistorySearchResult {
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 8), MAX_HISTORY_SEARCH_LIMIT));
  const role = (options.role ?? '').trim().toLowerCase();
  const scoped = entries.filter((entry) => {
    if (!role || role === 'any') return true;
    if (role === 'summary') return entry.kind === 'summary';
    return entry.kind === 'message' && entry.role === role;
  });
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched = tokens.length === 0
    ? scoped
    : scoped.filter((entry) => {
        const hay = `${entry.role} ${entry.toolName ?? ''} ${entry.text}`.toLowerCase();
        return tokens.every((token) => hay.includes(token));
      });
  const newestFirst = [...matched].sort((a, b) => b.seq - a.seq);
  return { matches: newestFirst.slice(0, limit), totalMatches: matched.length };
}

const FORMAT_ENTRY_MAX_CHARS = 1200;

function clipEntry(text: string): string {
  if (text.length <= FORMAT_ENTRY_MAX_CHARS) return text;
  return `${text.slice(0, FORMAT_ENTRY_MAX_CHARS)}…(entry clipped for display)`;
}

/** 把检索结果渲染成工具结果文本：明确告知这是只读归档、不是当前上下文。 */
export function formatEvictedHistorySearch(
  result: EvictedHistorySearchResult,
  options: { query: string; archiveSize: number },
): string {
  if (options.archiveSize === 0) {
    return 'No evicted history yet — nothing has been removed from this session\'s context window.';
  }
  if (result.totalMatches === 0) {
    const q = options.query.trim();
    return `No archived history entry matches "${q}". ${options.archiveSize} entries are archived; try broader keywords, fewer terms, or omit role/query to list the most recent ones.`;
  }
  const header = `Evicted history (read-only archive of conversation content removed from the context window; not part of the live window, never re-injected). ${options.archiveSize} entries archived; query "${options.query.trim()}" matched ${result.totalMatches}, showing ${result.matches.length} newest first:`;
  const lines = result.matches.map((entry) => {
    const tag = entry.kind === 'summary'
      ? 'summary'
      : `${entry.role}${entry.toolName ? ` ${entry.toolName}` : ''}`;
    return `[#${entry.seq} ${tag}] ${clipEntry(entry.text)}`;
  });
  return `${header}\n\n${lines.join('\n\n')}`;
}
