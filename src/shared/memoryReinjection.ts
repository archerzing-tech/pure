// src/shared/memoryReinjection.ts
// P2-5（W-1）：压缩后 <session_memory> 的复注收紧。
//
// 为什么不能继续整块复注：首轮 user 消息带着约 7K 字符的记忆块进入历史，
// 多轮压缩把它驱逐后，下一位宿主（GUI 每回合重建 Harness）看到历史里没有
// <session_memory>，就重新检索并整块注入。长会话里这会反复把同一批记忆
// 重新塞回窗口，既占预算又打断前缀。这里不删除记忆，而是识别「历史已被
// 压缩」的现场，把复注压成有界精简摘要：保留高优先级条目的短锚点，并
// 如实标出被省略的条数，让压缩后模型仍拿得到关键教训。

import type { Message } from './types';

/** 压缩后复注的 <session_memory> 块字符上限（约 400 token；原块可达 7K）。 */
export const MEMORY_REINJECTION_MAX_CHARS = 1_500;
/** 单条记忆在精简摘要里的最大字符数：长教训保留可识别的开头。 */
const MEMORY_REINJECTION_ENTRY_MAX_CHARS = 180;
const SESSION_MEMORY_OPEN = '<session_memory>';
const SESSION_MEMORY_CLOSE = '</session_memory>';
const REINJECTION_HEADER = 'Restored memory brief (compacted history; short anchors of the same session memory — apply these lessons as before):';

function findSessionMemoryBlock(injection: string): { start: number; end: number; body: string } | undefined {
  const start = injection.indexOf(SESSION_MEMORY_OPEN);
  if (start < 0) return undefined;
  const close = injection.indexOf(SESSION_MEMORY_CLOSE, start + SESSION_MEMORY_OPEN.length);
  if (close < 0) return undefined;
  return {
    start,
    end: close + SESSION_MEMORY_CLOSE.length,
    body: injection.slice(start + SESSION_MEMORY_OPEN.length, close),
  };
}

/** 历史里是否已经有随 user 消息注入的记忆块（system 摘要里的文字不算）。 */
export function hasSessionMemoryInjection(messages: readonly Message[]): boolean {
  return messages.some((message) =>
    message.role === 'user'
    && typeof message.content === 'string'
    && message.content.includes(SESSION_MEMORY_OPEN));
}

/** 历史是否已有压缩产物（摘要 / L3 回填 / 结构化任务状态任意一种）。 */
export function isCompactedHistory(messages: readonly Message[]): boolean {
  return messages.some((message) => {
    if (message.role !== 'system' || typeof message.content !== 'string') return false;
    return message.content.startsWith('Earlier conversation summary:')
      || message.content.startsWith('State restored after context compaction')
      || message.content.startsWith('Task state (deterministic');
  });
}

/** 去掉注入串里的 session_memory 块，保留其余部分（如 adaptive_context）。 */
export function stripSessionMemoryInjection(injection: string): string {
  const block = findSessionMemoryBlock(injection);
  if (!block) return injection.trim();
  return `${injection.slice(0, block.start)}${injection.slice(block.end)}`.trim();
}

function truncateEntry(entry: string): string {
  return entry.length > MEMORY_REINJECTION_ENTRY_MAX_CHARS
    ? `${entry.slice(0, MEMORY_REINJECTION_ENTRY_MAX_CHARS - 1)}…`
    : entry;
}

/**
 * 把整块 <session_memory> 压成有界精简摘要；块本身已足够小、或没有该块时
 * 原样返回（避免对小记忆做无意义改写）。其余注入段（adaptive_context）
 * 保持不变。
 */
export function compactSessionMemoryInjection(
  injection: string,
  maxChars: number = MEMORY_REINJECTION_MAX_CHARS,
): string {
  const block = findSessionMemoryBlock(injection);
  if (!block) return injection;
  const limit = Math.max(200, Math.floor(maxChars));
  if (block.body.trim().length <= limit - 64) return injection;

  const rendered: string[] = [];
  let pendingHeader: string | undefined;
  let omitted = 0;
  // 预留页脚与标签余量，保证最终块不超上限。
  const bodyBudget = Math.max(120, limit - REINJECTION_HEADER.length - 80);
  let used = 0;
  for (const rawLine of block.body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith('- ')) {
      pendingHeader = line;
      continue;
    }
    const entry = truncateEntry(line.slice(2).trim());
    const candidate = pendingHeader ? `${pendingHeader}\n- ${entry}` : `- ${entry}`;
    if (used + candidate.length + 1 > bodyBudget) {
      omitted += 1;
      continue;
    }
    rendered.push(candidate);
    used += candidate.length + 1;
    pendingHeader = undefined;
  }
  // 只有 raw 行没有条目的极端情况（例如 Project 行）：保留可读摘要，不返回空块。
  if (rendered.length === 0) {
    const onlyLines = block.body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (const line of onlyLines) {
      const short = truncateEntry(line);
      if (used + short.length + 1 > bodyBudget) {
        omitted += 1;
        continue;
      }
      rendered.push(short);
      used += short.length + 1;
    }
  }

  const footer = omitted > 0 ? `(${omitted} more entries omitted from this brief)` : '';
  const body = [REINJECTION_HEADER, ...rendered, ...(footer ? [footer] : [])].join('\n');
  const replacement = `${SESSION_MEMORY_OPEN}\n${body}\n${SESSION_MEMORY_CLOSE}`;
  return `${injection.slice(0, block.start)}${replacement}${injection.slice(block.end)}`;
}
