// src/shared/toolOutputPrune.ts
// 阶段 4：上下文过半时的旧大输出头尾裁剪（2026-12-11）。
//
// 长会话的窗口几乎都花在工具输出上：一份 300KB 的抓取、一次全量测试的
// 失败堆栈、整份文件读取。ContextEngine 的 L1 微压缩是在 85% 水位把正文替换
// 成占位符——那时候往往已经付过一次摘要或一次 provider 拒绝。这一层更早、
// 更轻：只在上下文已经过半（>50% 窗口）时把**旧的、超大的**工具输出裁成
// 头尾两段摘录，中间的细节不再每轮付钱。
//
// 为什么是头尾而不是整段清空：工具输出的信息密度极不均匀——开头往往是命令
// 与路径，结尾往往是结论与退出码，中间才是可重复获取的明细。整段清空会让
// 模型以为那一步没发生过；头尾摘录保留「做了什么、结果如何」的骨架。
//
// 决策边界：这是物理不变量（窗口有限），不做任何「这段还有没有用」的判断；
// 判据只有体量与年龄。最近几条消息一律不动——正在用的输出必须完整。

import { hostEnv } from './hostEnv';
import type { Message } from './types';
import { estimateTextTokens } from './tokenEstimate';

/** 触发水位：估算上下文超过窗口的这个比例才动手（plan 的 >50% 口径）。 */
export const TOOL_PRUNE_TRIGGER_SHARE = 0.5;

/** 绝对水位（2026-12-22 长会话判例）：只按「窗口的 50%」触发时，1M 窗口要长到
 *  50 万 token 才动一次手——而 149 轮会话每发 11 万 token 的首块已经在服务端
 *  烧满 90s。头尾裁剪是零 LLM 成本的手脚，代价只是旧输出中段的细节，所以它
 *  必须有一个与窗口无关的上限：窗口多大，旧大输出都不该整轮重发。
 *  2026-12-28 4.15.1 复测：600K 窗口下 60K 水位要到多轮后才触发，前几轮
 *  已把旧命令输出反复重发；降到 40K 让小窗口/大窗口都更早动手。
 *  小窗口（≤8 万）仍走 50% 口径，行为不变。 */
export const TOOL_PRUNE_ABSOLUTE_TRIGGER_TOKENS = 40_000;

/** 单条工具输出超过这个字符数才是「大输出」，小结果不值得为摘录付标记成本。 */
export const TOOL_PRUNE_MIN_CHARS = 3_000;

/** 保留下来的头部与尾部字符数。头给命令/路径，尾给结论/退出码。 */
export const TOOL_PRUNE_HEAD_CHARS = 1_200;
export const TOOL_PRUNE_TAIL_CHARS = 800;

/** 最近这么多条消息里的工具输出不动：它们大概率就是模型下一步要用的。 */
export const TOOL_PRUNE_KEEP_RECENT_MESSAGES = 6;

/** 读取/检索类工具不参与头尾裁剪：它们的中段是源码行与匹配结果本身，裁掉后
 *  模型只能整文件重读；这类结果交给 ContextEngine 的 L1 占位 + 大纲回填，比
 *  「留头尾、丢中间」更可逆（2026-12-19 判例：14 条被裁的旧输出里 10 条
 *  read_file、2 条 code_searcher，随后 web/app.js 读了 9 次、lib.rs 读了 7 次）。 */
export const TOOL_PRUNE_SKIP_TOOLS = new Set([
  'read_file', 'diff_files', 'code_searcher', 'list_files', 'search_files',
  'find_files', 'glob_files',
]);

function isPruneSkippedTool(name: string | undefined): boolean {
  if (!name) return false;
  const base = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return TOOL_PRUNE_SKIP_TOOLS.has(base);
}

/** 回退开关：`PURE_TOOL_PRUNE=0`（同款同码 A/B）。 */
export function toolPruneEnabled(): boolean {
  return hostEnv() === undefined || hostEnv()?.PURE_TOOL_PRUNE !== '0';
}

export interface ToolPruneResult {
  /** 新数组；没有任何改动时返回原数组（调用方可用身份比较判断是否变了）。 */
  messages: Message[];
  prunedCount: number;
  reclaimedChars: number;
}

/** 粗估一份转录的体量（与 ContextEngine 估算口径同源：正文 + 工具参数）。 */
export function estimateTranscriptTokens(messages: Message[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === 'string' && m.content) total += estimateTextTokens(m.content);
    if (m.toolCalls?.length) {
      for (const call of m.toolCalls) total += estimateTextTokens(call.function.arguments ?? '');
    }
    // 旧截图（dataUrl）同样占上下文：截图读进对话后每轮重发，不能只算正文。
    if (m.images?.length) total += estimateTextTokens(m.images.map((img) => img.dataUrl ?? '').join(''));
  }
  return total;
}

/**
 * 把旧的超大工具输出裁成头尾摘录。只在给定窗口过半时生效（调用方可以先
 * 用 `shouldPrune` 判一次，避免无谓扫描）。
 */
export function pruneOldToolOutputs(messages: Message[], windowTokens: number): ToolPruneResult {
  if (!(windowTokens > 0)) return { messages, prunedCount: 0, reclaimedChars: 0 };
  const trigger = Math.min(windowTokens * TOOL_PRUNE_TRIGGER_SHARE, TOOL_PRUNE_ABSOLUTE_TRIGGER_TOKENS);
  if (estimateTranscriptTokens(messages) <= trigger) return { messages, prunedCount: 0, reclaimedChars: 0 };

  const cutoff = messages.length - TOOL_PRUNE_KEEP_RECENT_MESSAGES;
  let prunedCount = 0;
  let reclaimedChars = 0;
  const next = messages.map((m, index) => {
    if (m.role !== 'tool' || index >= cutoff) return m;
    // 旧截图先摘掉（即使来源是 read_file，也在跳过名单里）：图不是源码行，
    // 头尾裁剪本来就不适用；模型要再看只需重新读图（有换代判据兜底）。
    let base = m;
    if (m.images?.length) {
      const imageChars = m.images.reduce((n, img) => n + (img.dataUrl?.length ?? 0), 0);
      const body = typeof m.content === 'string' ? m.content : '';
      base = {
        ...m,
        images: undefined,
        content:
          `${body}\n\n[... ${m.images.length} image attachment(s) (~${Math.round(imageChars / 1024).toLocaleString('en-US')} KB) ` +
          `were pruned from this older tool result to keep the context within budget. ` +
          `Re-read the file if you need to see it again. ...]`,
      };
      prunedCount += 1;
      reclaimedChars += imageChars;
    }
    if (isPruneSkippedTool(m.toolName)) return base;
    const body = typeof base.content === 'string' ? base.content : '';
    if (body.length <= TOOL_PRUNE_MIN_CHARS) return base;
    const head = body.slice(0, TOOL_PRUNE_HEAD_CHARS);
    const tail = body.slice(-TOOL_PRUNE_TAIL_CHARS);
    const removed = body.length - TOOL_PRUNE_HEAD_CHARS - TOOL_PRUNE_TAIL_CHARS;
    prunedCount += 1;
    reclaimedChars += removed;
    return {
      ...base,
      content:
        `${head}\n\n[... ${removed.toLocaleString('en-US')} characters of this tool output were pruned from the middle ` +
        `because this session's context is already large. The beginning and end are kept verbatim; re-run the step if the middle matters. ...]\n\n${tail}`,
    };
  });
  // 什么都没裁时返回原数组：调用方用身份比较判断「变了没有」，也省一次复制。
  return prunedCount > 0
    ? { messages: next, prunedCount, reclaimedChars }
    : { messages, prunedCount: 0, reclaimedChars: 0 };
}
