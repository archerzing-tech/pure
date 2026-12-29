// src/harness/ContextEngine.ts
// v0.6 — context compaction with tool-call atomicity and explicit results.
// 8.1 — the token budget is the primary retention bound: when maxTokens is
// configured (the production default via configureBudget) the message-count
// window stands down entirely, so small messages are kept as long as they
// fit the provider window instead of being cut at the count. maxMessages
// governs only when no token budget is known (standalone/test use).
// 9.1 — three more layers, in the order the mainstream agents apply them:
//   L1 microcompaction: tool RESULT bodies are replaced by a placeholder
//      (zero LLM cost) before any message is evicted. Long agent sessions
//      spend most of their window on tool output; shedding that first keeps
//      the conversational skeleton (who asked what, what was decided) intact
//      instead of deleting whole turns. The protected tail is sized by token
//      budget, not just a result count, and an atomic group that alone cannot
//      fit (a parallel batch) has its bodies cleared instead of hard-stopping
//      the run: the assistant toolCalls and toolCallIds stay, so the request
//      remains valid.
//   L2 summary: whenever messages ARE evicted and an adapter is available the
//      eviction is summarized. The old "only past 40 evicted messages" gate
//      meant a token-driven overflow of 5 messages silently dropped content —
//      the exact failure that lost an attachment path across turns.
//   L3 rehydration: after a compaction that evicted something, the workspace
//      state the model was working from is restated — the most recently
//      modified files are re-read from disk and the live plan/todos are
//      re-declared — so the model resumes against the real files rather than
//      a summary's memory of them.
//      (2026-11-17) 已读文件也进来，但只算大纲；没有驱逐、只是 L1 清空了
//      read_file 结果的回合同样补一份（改造前那里什么都不补，长阅读型任务
//      只能整文件重读）。判据是「这个文件的最新一次访问，内容还在窗口里吗」。

import { hostEnv } from '../shared/hostEnv';
import { estimateToolDefinitionTokens } from '../shared/providers';
import { estimateTextTokens, estimateMessageTokens as estimateTokens } from '../shared/tokenEstimate';
import { stripUserTurnContext } from '../shared/promptLayers';
import { closeDanglingFence } from '../shared/fenceHygiene';
import { formatSymbolOutline } from '../shared/symbolOutline';
import {
  DEFAULT_CACHE_WINDOW_CONFIG,
  coldCompactionFloorTokens,
  emptyCacheWindowState,
  noteCompaction,
  observeRequestUsage as observeCacheWindowUsage,
  planCompaction,
  recordCacheWindowDisclosure,
  takeCacheWindowDisclosure,
  type CacheSampleMeta,
  type CacheWindowState,
  type CompactionSchedule,
} from '../shared/cacheWindow';
import type { Message, LLMAdapter, ToolDefinition, TokenUsage } from '../shared/types';
import {
  TASK_STATE_PREFIX,
  foldCompactionTaskState,
  formatCompactionTaskState,
  parseCompactionTaskState,
  type TaskStateCounts,
} from '../shared/compactionTaskState';
import {
  appendEvictedMessages,
  appendSummaryToHistory,
  formatEvictedHistorySearch,
  searchEvictedHistory,
  type EvictedHistoryEntry,
  type EvictedHistoryLimits,
} from '../shared/evictedHistory';

// 估算唯一真源在 shared/tokenEstimate（引擎的超时救援与 GUI 预压缩闸门共用）；
// 这里保留旧导出名，避免两层各自维护一份口径。
export { DEFAULT_IMAGE_TOKEN_ESTIMATE, estimateImageTokens, estimateMessageTokens as estimateTokens } from '../shared/tokenEstimate';

export interface ContextMicrocompactionConfig {
  /** Count ceiling for the protected tail (default 8). */
  keepRecent?: number;
  /** Token budget for the protected tail. The newest tool results are kept
   *  verbatim only while their cumulative size fits BOTH this budget and
   *  `keepRecent`: eight max-size reads can dwarf a small window, and the old
   *  count-only rule protected all of them. Defaults to 10% of the configured
   *  window (clamped 2K–32K); ignored when no budget is configured. */
  keepRecentTokens?: number;
  /** Results shorter than this many characters are left alone: the
   *  placeholder costs tokens too, and clearing a 40-char `ok` reclaims
   *  nothing while churning the prompt cache (default 1000). */
  minChars?: number;
}

export interface ContextRehydrationConfig {
  /** Read a file's current text; return undefined when it cannot be read.
   *  Omit to skip file rehydration (plan/todo restatement still applies). */
  readFile?: (path: string) => Promise<string | undefined>;
  /** Current plan / todo lines to restate after compaction. Omit when the
   *  host has no plan surface (CLI). */
  todos?: () => string | undefined | Promise<string | undefined>;
  /** Capacities mirror the mainstream rehydration budget (defaults 5 / 5000 / 50000). */
  maxFiles?: number;
  maxCharsPerFile?: number;
  maxTotalChars?: number;
}

export interface ContextEngineConfig {
  /** Retention bound when no token budget is configured. With a token
   *  budget (production always resolves one) this window does not bind. */
  maxMessages: number;
  /** Token budget for messages plus the provider's output reserve. */
  maxTokens?: number;
  /** Tool schemas are sent outside messages and must count toward the same window. */
  tools?: ToolDefinition[];
  toolsProvider?: () => ToolDefinition[];
  llm?: LLMAdapter;
  /** L1 tool-result microcompaction. `false` disables the layer entirely. */
  microcompaction?: ContextMicrocompactionConfig | false;
  /** L3 post-compaction rehydration. `false` disables the layer entirely. */
  rehydration?: ContextRehydrationConfig | false;
  /** 跨回合缓存窗口披露的会话键（2026-12-02）。多窗口/多会话共进程时，
   *  没有它会串话：A 会话的 defer 事实被 B 会话的 envFacts 取走。缺省空串
   *  保持单会话宿主（测试、一次性 CLI）的旧行为。 */
  cacheWindowKey?: string;
  /** L2 摘要调用的用量回调（2026-12-28）：每次真正发起摘要后调用一次，
   *  成功传响应 usage，失败/超时传 undefined（只记调用次数）。宿主据此把
   *  压缩成本与 reflect / sideAnswer 分账，否则摘要调用会从账上消失。 */
  onSummaryUsage?: (usage?: TokenUsage) => void;
  /** P2-1 结构化任务状态注入（默认开启）。`false` 关闭；budgetTokens 覆写
   *  默认独立预算（默认 1200，不挤占 L2 摘要与 L3 回填）。 */
  taskState?: false | { budgetTokens?: number };
  /** P2-2 摘要异步化（默认开启）：发送前主动压缩（compactBeforeSend）当轮只做
   *  L1/L3/任务状态等确定性工作，L2 摘要放后台生成，完成后在下一次
   *  trim/compact 落位；同步等待只在没轮到后台的路径（手动压缩等）。
   *  `false` 恢复旧行为（压缩当轮等摘要完成）。 */
  asyncSummary?: boolean;
  /** P2-3 已驱逐历史只读归档（默认开启）：被移出窗口的消息（以及被 L1
   *  清空前的工具结果/写入正文、L2 摘要快照）留一份有界副本，供
   *  recall_history 工具检索；`false` 关闭且不保留任何副本。 */
  evictedHistory?: false | EvictedHistoryLimits;
  /** P2-4 thrash 保护（默认开启）：连续自动压缩没有净收益就停下，不再反复
   *  付摘要/改写成本，并在结果里如实披露；`false` 或
   *  PURE_COMPACTION_THRASH_GUARD=0 关闭。maxNoGain 可覆写连续次数（默认 2）。
   *  显式 force（手动/反应式/超时救援）不受短路，仍可尝试自救。 */
  thrashProtection?: false | { maxNoGain?: number };
}

export interface ContextCompactionOptions {
  /** Re-run compaction even when the current window is already within limits. */
  force?: boolean;
  /** Reactive mode: the provider rejected the request as too long despite the
   *  estimator saying it fit. Compacts to a safety margin BELOW the configured
   *  budget and lets the cheap layers clear aggressively, so the retry
   *  actually converges instead of overflowing again. */
  aggressive?: boolean;
  /** Soft mode (idle pre-compaction): shed at `trigger`×budget instead of
   *  waiting for the wall. Above `trigger` (measured after L1) the retained
   *  window is bounded by `target`×budget — the oldest groups leave through
   *  the normal L2 summary, nothing drops silently, and the next send never
   *  crosses 100% on the critical path. Without this the idle pass is a no-op
   *  until the window is already over budget, so the FIRST over-budget send
   *  blocks on the summarizer (up to 60s) mid-task. */
  soft?: { trigger: number; target: number };
  /** 冷缓存绝对水位排期（cache-cold）：L1 直接清到 target 而不是只清到
   *  trigger 线下一点。旧口径每次只清掉刚过线的一两个结果，下一步又越线，
   *  2026-12-27 四轮复测第 3 轮一回合压了 13 次、窗口长期贴着 60K 抖动。 */
  targetDriven?: boolean;
  /** 同一水位用绝对量（provider 单位）：排期器按硬线（max − hardMarginTokens）
   *  给出决定，执行器照用而不再折回比例。给了它就优先于 `soft`。 */
  softTokens?: { trigger: number; target: number };
  /** Skip the L2 summarizer call even when messages were evicted. Stop-time
   *  salvage uses this: the turn is already ending, evicted content is covered
   *  by L3 rehydration + the handover summary, and blocking the stop on a
   *  60s summarizer call is exactly the wrong moment to be patient. */
  skipSummary?: boolean;
  /** 首块超时救援的回收目标：把线上载荷压到这么多 token，而不是窗口的固定
   *  比例。大窗口（约 1M）上 AGGRESSIVE_BUDGET_RATIO × 窗口 往往比当前载荷
   *  还大，救援于是原地空转、重发同一份大请求——149 轮会话每发 11 万 token、
   *  首块连撞两次 3 分钟的真机判例就是这个形状。给了它就同时成为 L1 的回收
   *  目标与驱逐后的保留上限。 */
  shrinkToTokens?: number;
  /** P2-2：把 L2 摘要放后台生成，本次压缩不等待。摘要结果缓存在引擎里，
   *  下一次 trim/compact 时作为最新摘要块注入。 */
  deferSummary?: boolean;
}

export interface ContextCompactionResult {
  messages: Message[];
  compacted: boolean;
  summarized: boolean;
  summaryUnavailable: boolean;
  evictedMessages: number;
  estimatedTokens: number;
  overBudget: boolean;
  oversizedNewestGroup: boolean;
  /** L1 — tool results replaced by a placeholder this pass. */
  microcompactedToolResults: number;
  /** L1b — write_file bodies replaced by a placeholder this pass. */
  microcompactedWriteBodies: number;
  /** L1 — tokens the placeholder substitutions removed from the window. */
  reclaimedTokens: number;
  /** L3 — files re-read and restated after the compaction. */
  rehydratedFiles: number;
  /** L3 — a live plan/todo list was restated after the compaction. */
  restoredPlan: boolean;
  /** 本次压缩前后的窗口估算差（排序后，可正可负）。仅真实 compact 路径填充，
   *  旧调用方/测试桩缺省按无数据。 */
  netSavedTokens?: number;
  /** 本次 L2 摘要调用报告的总用量（无 usage 或未调用时缺省）。 */
  summaryUsage?: TokenUsage;
  /** P2-1 本次注入的结构化任务状态条目计数与自身 token；未注入时缺省。 */
  taskState?: TaskStateCounts;
  /** P2-2 本次压缩把 L2 摘要放到了后台（尚未完成），下一次调用落位。 */
  summaryPending?: boolean;
  /** P2-4 连续自动压缩无净收益后已停手（本次刚触发或本次被停手短路）。 */
  thrashStopped?: boolean;
  /** P2-4 停手时的可读事实披露（不静默停止）。 */
  thrashDisclosure?: string;
}

interface MessageGroup {
  messages: Message[];
  retainable: boolean;
}

const SUMMARY_TIMEOUT_MS = 60_000;

/** P2-4 连续多少次自动压缩没有净收益后停手。 */
const THRASH_NO_GAIN_LIMIT = 2;
/** 净省 token 必须大于 0 才算有收益；估算抖动级的 0/负值不值得继续付成本。 */
const THRASH_MIN_GAIN_TOKENS = 1;

/** Per-message excerpt caps for the summarizer prompt. composeUserTurn
 * prepends the <task_context> wrapper to user turns; without stripping it the
 * wrapper eats the excerpt budget and whatever follows it — the attachment
 * path lines — is exactly what the summarizer never sees (it is then asked to
 * "include file paths mentioned" and has to invent one). The head+tail split
 * keeps both the request (head) and trailing attachment-path blocks (tail)
 * when a message must still be cut. */
const USER_SUMMARY_EXCERPT_CHARS = 2_000;
const TOOL_SUMMARY_EXCERPT_CHARS = 500;

/** Soft thresholds for PROACTIVE compaction. The hosts run this in an idle
 *  slot between turns; the engine runs the same numbers before every send, so
 *  a single long turn (dozens of tool rounds) also sheds at 85% instead of
 *  growing until the provider rejects the request. Kept here rather than in
 *  each host so the two paths cannot drift to different lines. */
export const PROACTIVE_COMPACT_TRIGGER = 0.85;
export const PROACTIVE_COMPACT_TARGET = 0.7;

/** L1 defaults — see ContextMicrocompactionConfig. */
const MICROCOMPACT_KEEP_RECENT = 8;
const MICROCOMPACT_MIN_CHARS = 1_000;
/** Protected-tail token budget fallbacks (window-relative in production). */
const MICROCOMPACT_RECENT_TOKEN_SHARE = 0.1;
const MICROCOMPACT_RECENT_TOKEN_MIN = 2_000;
const MICROCOMPACT_RECENT_TOKEN_MAX = 32_000;
const MICROCOMPACT_KEEP_RECENT_TOKENS = 8_000;
/** Reactive compaction keeps only the newest two results as a starting point;
 *  the target-driven second pass may still clear them when the tail alone
 *  exceeds the provider's real limit. */
const AGGRESSIVE_KEEP_RECENT_TOKENS = 2_000;
/** Reactive mode protects fewer results and clears smaller ones so a retry
 *  that overflowed by a little is fixed by the cheap layer alone. */
const AGGRESSIVE_KEEP_RECENT = 2;
const AGGRESSIVE_MIN_CHARS = 200;
/** Reactive mode targets this fraction of the configured budget: the provider
 * ignored our estimate once, so land well under the limit rather than on it. */
const AGGRESSIVE_BUDGET_RATIO = 0.7;

// ── 预填充守卫（2026-12-22）────────────────────────────────────
// 压缩历来只按窗口比例排：窗口 1M 时 85% 线是 85 万 token，而 149 轮会话
// 每发 11 万 token 的首块就已经在服务端烧满 90s。窗口多大都不等于预填充快——
// 首块延迟是载荷的物理函数。这里把它学成一条会话上限：观察到慢首块就压低
// 有效窗口（压缩按它排线），连续观察到快首块再逐步放宽回去，长任务不会
// 因为一次慢首发就被永久压成小窗口。
/** 首块慢于这个值且载荷够大 = 预填充在烧钱，压低有效窗口。 */
const PREFILL_SLOW_MS = 45_000;
/** 首块快于这个值算健康样本。 */
const PREFILL_FAST_MS = 12_000;
/** 低于这个载荷的慢首块不是预填充问题（是小请求的端点/链路卡顿），不学。 */
const PREFILL_GUARD_MIN_TOKENS = 32_000;
/** 慢首块时把上限压到该请求载荷的这个比例。 */
const PREFILL_GUARD_RATIO = 0.6;
/** 守卫的下限：再压下去系统提示词+工具 schema 就占满窗口了。 */
const PREFILL_GUARD_FLOOR_TOKENS = 24_000;
/** 连续这么多次健康首块才放宽一档。 */
const PREFILL_GUARD_RELAX_STREAK = 3;
const PREFILL_GUARD_RELAX_RATIO = 1.25;

// ── L1b：写入正文的参数压缩 ──────────────────────────────────────────────
// 工具结果占位只省「结果正文」，而大写入的重载荷在 assistant 的
// tool_calls[].function.arguments 里：estimateTokens 明确把它算进线载荷，
// microcompactToolResults 却只认 role='tool'，那段 1.2 万字符的 content 于是
// 每轮原样重发——这正是「正在消化 Write 的结果」的成本来源。
// 正文比结果更重，保护窗刻意比结果的 8 小得多。
const WRITE_BODY_CLEARED_MARK = 'write body cleared after compaction';
const WRITE_BODY_KEEP_RECENT = 1;
const AGGRESSIVE_WRITE_BODY_KEEP_RECENT = 1;
/** 带命名空间的工具名（mcp__fs__write_file）按最后一段认。 */
const WRITE_BODY_TOOL_RE = /(?:^|__)write_file$/i;

/** Clamp a soft-mode fraction into [0, 1]. The caller passes constants; this
 *  keeps a bad config from producing a nonsense retention budget. */
function softFraction(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** Below this many tokens a usage report is dominated by chat-template noise
 *  and one-off overhead, so it must not move the calibration. */
const MIN_USAGE_CALIBRATION_TOKENS = 1_000;
/** Keep a single pathological report (provider counting a huge system prompt
 *  we cannot see, or an error body's usage) from swinging every later trim. */
const USAGE_SCALE_MIN = 0.5;
const USAGE_SCALE_MAX = 3;
/** EMA weight for a new observation: one sample should move the line, a burst
 *  of cache-hit/cache-miss variance should not make the trigger oscillate. */
const USAGE_SCALE_SMOOTHING = 0.35;

/** L3 defaults (files / per-file chars / total chars). */
const REHYDRATE_MAX_FILES = 5;
const REHYDRATE_MAX_CHARS_PER_FILE = 5_000;
const REHYDRATE_MAX_TOTAL_CHARS = 50_000;
/** 已读文件的还原只回大纲：正文刚被 L1 清掉，原样搬回来等于把省下的预算
 *  再花掉。上限刻意压得比正文字小一个量级（5 个 / 800 字符 / 合计 3000）。 */
const REHYDRATE_OUTLINE_MAX_FILES = 5;
const REHYDRATE_OUTLINE_MAX_CHARS = 800;
const REHYDRATE_OUTLINE_TOTAL_CHARS = 3_000;

/** Tool calls that leave a file in the workspace: the rehydration candidates. */
const FILE_MUTATION_TOOL_RE = /^(write_file|create_file|edit_file|apply_patch|str_replace|multi_edit|notebook_edit|write|edit)$/i;
/** Tool calls that only read: their content is recoverable, but re-reading is
 *  exactly the round trip this layer exists to avoid. */
const FILE_READ_TOOL_RE = /^(read_file|read|view_file|view|open_file|cat|read_multiple_files)$/i;

/** The rehydration block's first line. Used both to announce the block and,
 *  on the NEXT compaction, to recognize and drop the stale one — otherwise a
 *  fresh copy stacks up on every compaction and never leaves the window. */
const REHYDRATION_PREFIX = 'State restored after context compaction';

/** L1 placeholder marker. Single source for both writing the placeholder and
 *  recognizing it later, so a cleared result can be traced back to its file. */
const MICROCOMPACTED_PREFIX = '[old ';

function isMicrocompactedToolResult(message: Message): boolean {
  return message.role === 'tool'
    && (message.content ?? '').startsWith(MICROCOMPACTED_PREFIX)
    && (message.content ?? '').includes('result cleared after compaction');
}

function summarizeExcerpt(message: Message): string {
  const raw = message.content ?? '';
  const text = message.role === 'user' ? stripUserTurnContext(raw) : raw;
  const cap = message.role === 'user' ? USER_SUMMARY_EXCERPT_CHARS : TOOL_SUMMARY_EXCERPT_CHARS;
  if (text.length <= cap) return text;
  const headLen = Math.max(1, Math.ceil(cap * 0.7));
  const tailLen = Math.max(1, cap - headLen);
  // head/tail 各自做围栏卫生再拼 excerpt 标记：head 停在 ``` 中途时不补收
  // 栏，标记行和它后面的一切都会被模型吞进围栏里读（注入面截断卫生，
  // fenceHygiene.ts——渲染侧同族判例 0b5679f）。
  const head = closeDanglingFence(text.slice(0, headLen));
  const tail = closeDanglingFence(text.slice(text.length - tailLen));
  return `${head}\n[...excerpt...]\n${tail}`;
}

/** 占位前留一小段原结果开头（路径/首行/结论），避免清空后只剩「重新跑」：
 *  模型至少记得这次读到了什么，减少为确认内容而整段重读（2026-12-19 判例）。
 *  只对长结果加预览：短结果（几百字符）本身省不了多少 token，加了预览
 *  可能让占位符反而比原文还大，破坏 L1 的节省判据。 */
const MICROCOMPACTED_PREVIEW_MIN_CHARS = 800;
const MICROCOMPACTED_PREVIEW_CHARS = 120;
function resultPreview(text: string): string {
  if (text.length < MICROCOMPACTED_PREVIEW_MIN_CHARS) return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > MICROCOMPACTED_PREVIEW_CHARS
    ? `${flat.slice(0, MICROCOMPACTED_PREVIEW_CHARS)}…`
    : flat;
}

/** The placeholder that replaces a cleared tool result. It keeps the message's
 *  role/toolCallId/toolName untouched — the wire protocol stays valid — and
 *  tells the model both what was dropped and how to get it back. */
function microcompactedPlaceholder(toolName: string | undefined, chars: number, text = ''): string {
  const preview = resultPreview(text);
  const previewText = preview ? ` Preview: ${preview}` : '';
  return `${MICROCOMPACTED_PREFIX}${toolName ?? 'tool'} result cleared after compaction — ${chars} chars omitted.${previewText} Re-run the tool if you still need this content.]`;
}

/** Window-relative protected-tail budget: recent tool context is worth about
 *  a tenth of the input window, with hard floors/ceilings so a tiny test window
 *  still protects something and a 1M window does not hoard a whole file. */
function recentToolResultBudget(maxTokens: number | undefined): number {
  if (maxTokens === undefined) return MICROCOMPACT_KEEP_RECENT_TOKENS;
  return Math.max(
    MICROCOMPACT_RECENT_TOKEN_MIN,
    Math.min(MICROCOMPACT_RECENT_TOKEN_MAX, Math.floor(maxTokens * MICROCOMPACT_RECENT_TOKEN_SHARE)),
  );
}

/**
 * L1 — replace the content of tool results with a placeholder.
 * Pure text surgery: no LLM call, no message dropped, no tool pair broken — the
 * assistant's toolCalls and every tool message (with its toolCallId) stay put,
 * so the wire request remains valid.
 *
 * Protection is "newest N results AND a token budget", not count alone: the
 * model usually still works from the recent results, but eight 32KB reads are
 * not a working set on a 64K window. When `reclaimTokens` is supplied (the
 * pressure path) the oldest unprotected results give first. If that is not
 * enough — e.g. the newest parallel batch alone is larger than the target —
 * the second pass clears inside the protected tail, oldest first, including
 * the newest batch's own results. That is deliberately better than evicting a
 * whole atomic batch or stopping the run: a placeholder says what was dropped
 * and that the tool can be re-run, while a hard stop loses the task.
 */
export function microcompactToolResults(
  messages: Message[],
  options: {
    keepRecent: number;
    minChars: number;
    /** Budget for the protected tail; only meaningful with `reclaimTokens`. */
    keepRecentTokens?: number;
    /** Reclaim enough tokens to fall to the pressure line. Omit for the legacy
     *  "clear every unprotected result" behavior (tests / count-only mode). */
    reclaimTokens?: number;
    /** Also clear inside the protected tail when the reclaimed amount is not
     *  enough. Reserved for reactive compaction and the post-eviction
     *  oversized-group emergency: normal pressure evicts old whole groups
     *  instead, so the working tail keeps its newest results. */
    clearProtected?: boolean;
  },
): { messages: Message[]; cleared: number; reclaimedTokens: number } {
  const toolIndices: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    if (messages[index].role === 'tool') toolIndices.push(index);
  }
  const protectedIndices = new Set<number>();
  const tailBudget = options.reclaimTokens === undefined ? undefined : (options.keepRecentTokens ?? Number.POSITIVE_INFINITY);
  if (tailBudget === undefined) {
    for (const index of toolIndices.slice(-options.keepRecent)) protectedIndices.add(index);
  } else {
    let protectedTokens = 0;
    for (let cursor = toolIndices.length - 1; cursor >= 0 && protectedIndices.size < options.keepRecent; cursor--) {
      const index = toolIndices[cursor];
      const size = estimateTextTokens(messages[index].content ?? '');
      // Always take the newest result (the model may be holding it); older
      // ones join only while the tail still fits the budget.
      if (protectedIndices.size > 0 && protectedTokens + size > tailBudget) break;
      protectedIndices.add(index);
      protectedTokens += size;
    }
  }

  const reclaimTarget = options.reclaimTokens ?? Number.POSITIVE_INFINITY;
  const output = messages.slice();
  const clearedIndices = new Set<number>();
  let cleared = 0;
  let reclaimedTokens = 0;
  const clear = (index: number, minChars: number = options.minChars): boolean => {
    const message = output[index];
    if (message.role !== 'tool') return false;
    const text = message.content ?? '';
    if (text.length < minChars) return false;
    const placeholder = microcompactedPlaceholder(message.toolName, text.length, text);
    const saving = estimateTextTokens(text) - estimateTextTokens(placeholder);
    if (saving <= 0) return false;
    output[index] = { ...message, content: placeholder };
    clearedIndices.add(index);
    cleared++;
    reclaimedTokens += saving;
    return true;
  };

  // Pass 1 — oldest unprotected results first: the working tail stays intact
  // as long as shedding the stale ones is enough.
  for (const index of toolIndices) {
    if (reclaimedTokens >= reclaimTarget) break;
    if (!protectedIndices.has(index)) clear(index);
  }
  // Pass 2 — pressure still above the line: clear inside the protected tail,
  // oldest first. The newest result survives whenever the target allows it.
  if (options.clearProtected === true && reclaimedTokens < reclaimTarget) {
    for (const index of toolIndices) {
      if (reclaimedTokens >= reclaimTarget) break;
      if (protectedIndices.has(index)) clear(index);
    }
  }
  // Pass 3 — emergency floor: the only remaining results are shorter than
  // `minChars` (a parallel batch of medium reads). Skipping them would trade a
  // few placeholder tokens for a hard stop. Big net savings first, so the
  // fewest results leave the transcript; the saving guard still skips any
  // result the placeholder would not actually shrink.
  if (options.clearProtected === true && reclaimedTokens < reclaimTarget) {
    const candidates = toolIndices
      .filter(index => !clearedIndices.has(index))
      .map(index => ({
        index,
        saving: estimateTextTokens(output[index].content ?? '') -
          estimateTextTokens(microcompactedPlaceholder(output[index].toolName, (output[index].content ?? '').length, output[index].content ?? '')),
      }))
      .filter(candidate => candidate.saving > 0)
      .sort((a, b) => b.saving - a.saving);
    for (const candidate of candidates) {
      if (reclaimedTokens >= reclaimTarget) break;
      clear(candidate.index, 1);
    }
  }
  return { messages: output, cleared, reclaimedTokens };
}

interface WriteBodyCandidate {
  messageIndex: number;
  callIndex: number;
  args: Record<string, unknown>;
  chars: number;
}

/** 扫描转录里还没被裁掉的大写入正文，供「是否有过期正文」和「实际裁」共用一套判据。 */
function collectWriteBodies(messages: Message[], minChars: number): WriteBodyCandidate[] {
  const candidates: WriteBodyCandidate[] = [];
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex];
    if (message.role !== 'assistant' || !message.toolCalls) continue;
    message.toolCalls.forEach((call, callIndex) => {
      if (!WRITE_BODY_TOOL_RE.test(call.function.name)) return;
      const raw = call.function.arguments;
      if (!raw || raw.includes(WRITE_BODY_CLEARED_MARK)) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const args = parsed as Record<string, unknown>;
      const content = args.content;
      if (typeof content !== 'string' || content.length < minChars) return;
      candidates.push({ messageIndex, callIndex, args, chars: content.length });
    });
  }
  return candidates;
}

/**
 * 是否有「已过期」的写入正文：超过保护窗就算有，哪怕窗口离预算还很远。
 *
 * 这是与工具结果占位最关键的差别：结果可能仍在模型工作集里，所以只在压力时清；
 * 写入正文是磁盘上已有内容的逐字副本，留着只会每轮重发，清掉一次收益永久有效。
 * 不接这个判据，中等任务（4×12k ≈ 1.6 万 token，32k 预算）永远到不了 85% 触发线，
 * 优化永远不会发生——正是用户实测「管不管用」的原因。
 */
export function hasStaleWriteBodies(messages: Message[], keepRecent: number, minChars: number): boolean {
  return collectWriteBodies(messages, minChars).length > Math.max(0, keepRecent);
}

/** 过期写入正文每轮重发的固定成本（token 估算，4/3 密集 JSON 系数与
 *  microcompactWriteBodies 同一口径）。清理一次会断掉前缀缓存，所以要先
 *  知道能省多少，才能判断值不值得断。 */
export function staleWriteBodyTokens(messages: Message[], keepRecent: number, minChars: number): number {
  const candidates = collectWriteBodies(messages, minChars);
  const protectedCount = Math.max(0, keepRecent);
  let total = 0;
  for (const candidate of candidates.slice(0, Math.max(0, candidates.length - protectedCount))) {
    total += Math.ceil(estimateTextTokens(JSON.stringify(candidate.args)) * 4 / 3);
  }
  return total;
}

/**
 * L1b — 把过期的 write_file 正文参数换成占位符。
 *
 * 与工具结果占位互补：后者清不掉 assistant 的 tool_calls 参数，而那正是大写入
 * 正文所在的位置。这里只做字符串手术——调用 id/index/name 与配对的工具结果
 * 全部不动，线请求仍然有效；path 和其余参数保留，模型知道文件在哪、正文要用
 * 时从磁盘读回。无 LLM、不丢消息。
 */
export function microcompactWriteBodies(
  messages: Message[],
  options: { keepRecent: number; minChars: number; reclaimTokens?: number },
): { messages: Message[]; cleared: number; reclaimedTokens: number } {
  const candidates = collectWriteBodies(messages, options.minChars);

  // 与结果占位同款保护思路：最近几段正文还在模型的工作集里，先不动。
  const protectedCount = Math.max(0, options.keepRecent);
  const reclaimTarget = options.reclaimTokens ?? Number.POSITIVE_INFINITY;
  const output = messages.slice();
  const replacedByMessage = new Map<number, Message>();
  let cleared = 0;
  let reclaimedTokens = 0;

  for (const candidate of candidates.slice(0, Math.max(0, candidates.length - protectedCount))) {
    if (reclaimedTokens >= reclaimTarget) break;
    const base = replacedByMessage.get(candidate.messageIndex) ?? output[candidate.messageIndex];
    if (!base.toolCalls) continue;
    const call = base.toolCalls[candidate.callIndex];
    if (!call) continue;
    // 用与 estimateTokens 相同的 4/3 密集 JSON 系数衡量收益，回收目标才不会算错。
    const before = Math.ceil((estimateTextTokens(call.function.name) + estimateTextTokens(call.function.arguments)) * 4 / 3);
    const placeholder = JSON.stringify({
      ...candidate.args,
      content: `[old ${WRITE_BODY_CLEARED_MARK} — ${candidate.chars} chars omitted. The file is on disk; use read_file to see it and edit_file for later changes.]`,
    });
    const after = Math.ceil((estimateTextTokens(call.function.name) + estimateTextTokens(placeholder)) * 4 / 3);
    const saving = before - after;
    if (saving <= 0) continue;
    const toolCalls = base.toolCalls.slice();
    toolCalls[candidate.callIndex] = { ...call, function: { ...call.function, arguments: placeholder } };
    const next: Message = { ...base, toolCalls };
    output[candidate.messageIndex] = next;
    replacedByMessage.set(candidate.messageIndex, next);
    cleared++;
    reclaimedTokens += saving;
  }
  return { messages: output, cleared, reclaimedTokens };
}

/** Pull a path out of a tool call's JSON arguments. Partial/streamed arguments
 *  simply yield no path — a rehydration candidate we cannot name is skipped. */
function extractToolPath(args: string): string | undefined {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    for (const key of ['path', 'file_path', 'filePath', 'filename', 'file', 'target_file']) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch {
    // Partial JSON — no path.
  }
  return undefined;
}

/** Newest-first list of files this conversation mutated, deduped, capped. */
export function collectModifiedFilePaths(messages: Message[], limit: number): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (let index = messages.length - 1; index >= 0 && paths.length < limit; index--) {
    const message = messages[index];
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
    for (const call of message.toolCalls) {
      if (paths.length >= limit) break;
      if (!FILE_MUTATION_TOOL_RE.test(call.function.name)) continue;
      const path = extractToolPath(call.function.arguments);
      if (!path || seen.has(path)) continue;
      seen.add(path);
      paths.push(path);
    }
  }
  return paths;
}

/** 一个被读/改过、且内容已不在窗口里的文件。`read` 只回大纲（正文搬回来
 *  等于把刚省下的预算再花掉），`mutation` 回正文（要接着改它）。 */
export interface TouchedFile {
  path: string;
  kind: 'read' | 'mutation';
}

/**
 * 2026-11-17 — 长任务反复重读的根因：L3 只认「改过的文件」+「发生驱逐」，
 * 而长阅读型任务里丢内容的主路径是 L1 把 read_file 结果清成占位符（不驱逐）。
 * 模型看不到内容、占位符又只说“需要就重跑工具”，于是整文件重读。
 *
 * 这里按**每个文件的最新一次访问**判定：后来读过且内容还在窗口里就不算丢。
 * 判定用 toolCallId 而不是对象身份——紧急 L1 会重建消息对象。
 */
export function collectTouchedFilePaths(
  messages: Message[],
  isStale: (message: Message) => boolean,
  limit: number,
): TouchedFile[] {
  const resultById = new Map<string, Message>();
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId) resultById.set(message.toolCallId, message);
  }
  const seen = new Set<string>();
  const touched: TouchedFile[] = [];
  for (let index = messages.length - 1; index >= 0 && touched.length < limit; index--) {
    const message = messages[index];
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
    // 同一批并行调用里靠后的更新，所以倒序遍历调用数组才能保持“新→旧”。
    for (let cursor = message.toolCalls.length - 1; cursor >= 0; cursor--) {
      if (touched.length >= limit) break;
      const call = message.toolCalls[cursor];
      const kind: TouchedFile['kind'] | undefined = FILE_MUTATION_TOOL_RE.test(call.function.name)
        ? 'mutation'
        : FILE_READ_TOOL_RE.test(call.function.name) ? 'read' : undefined;
      if (!kind) continue;
      const path = extractToolPath(call.function.arguments);
      if (!path || seen.has(path)) continue;
      // 最新访问先到，无论它是否失效都要占位：否则旧的失效访问会把一个
      // 内容其实还在窗口里的文件误判成“丢了”。
      seen.add(path);
      const result = resultById.get(call.id);
      // 没有结果消息（中断的调用）也等于内容不在窗口里。
      if (result && !isStale(result)) continue;
      touched.push({ path, kind });
    }
  }
  return touched;
}

export interface ContextRehydrationOptions {
  /** 这条工具结果是否已不在窗口里（L1 占位或整组驱逐）。缺省时退回旧行为：
   *  无条件重读最近改过的文件。 */
  isStale?: (message: Message) => boolean;
  /** 改过的文件正文是否还原（默认 true）。L1-only 的补丁路径传 false：那一轮
   *  刚为省预算清了结果，把正文搬回来是自相矛盾。 */
  bodies?: boolean;
  /** 已读文件的大纲还原。false 关闭；缺省 5 个 / 800 字符/个 / 合计 3000。 */
  outlines?: false | { maxFiles?: number; maxCharsPerOutline?: number; maxTotalChars?: number };
}

/**
 * L3 — assemble the post-compaction state block: the files the conversation was
 * working from, plus the live plan/todos. Both halves are optional; a host with
 * neither configured gets no block and the behavior is exactly the pre-9.1
 * compaction.
 *
 * 2026-11-17 — 已读文件也进来了，但只回大纲：长任务里模型反复整文件重读的
 * 原因是它已经忘了自己读过什么。回正文会把 L1 刚省下的预算吃回去；回大纲
 * 既告诉它「读过、结构长这样」，又让它下一次只读需要的区间。
 */
export async function buildRehydrationMessage(
  messages: Message[],
  config: ContextRehydrationConfig,
  options: ContextRehydrationOptions = {},
): Promise<{ message: Message; files: number; restoredPlan: boolean } | undefined> {
  const parts: string[] = [];
  const maxFiles = config.maxFiles ?? REHYDRATE_MAX_FILES;
  const outlineSetting = options.outlines === false ? undefined : (options.outlines ?? {});
  const outlineMaxFiles = outlineSetting ? Math.max(0, outlineSetting.maxFiles ?? REHYDRATE_OUTLINE_MAX_FILES) : 0;
  const candidates: TouchedFile[] = options.isStale
    ? collectTouchedFilePaths(messages, options.isStale, maxFiles + outlineMaxFiles)
    : collectModifiedFilePaths(messages, maxFiles).map(path => ({ path, kind: 'mutation' as const }));
  let bodyFiles = 0;
  let outlineFiles = 0;
  if (config.readFile) {
    const read = async (path: string): Promise<string | undefined> => {
      try {
        const text = await config.readFile!(path);
        return typeof text === 'string' && text.length > 0 ? text : undefined;
      } catch {
        return undefined;
      }
    };
    if (options.bodies !== false) {
      const maxCharsPerFile = config.maxCharsPerFile ?? REHYDRATE_MAX_CHARS_PER_FILE;
      let remaining = config.maxTotalChars ?? REHYDRATE_MAX_TOTAL_CHARS;
      for (const candidate of candidates) {
        if (candidate.kind !== 'mutation') continue;
        if (bodyFiles >= maxFiles || remaining <= 0) break;
        const text = await read(candidate.path);
        if (!text) continue;
        const cap = Math.min(maxCharsPerFile, remaining);
        // 先闭合围栏再拼 truncated 标记：cap 停在 ``` 中途时，标记行不能跟着
        // 被吞进未闭合围栏（同 summarizeExcerpt 的注入面卫生）。
        const body = text.length > cap ? `${closeDanglingFence(text.slice(0, cap))}\n[...truncated]` : text;
        remaining -= body.length;
        bodyFiles++;
        parts.push(`--- ${candidate.path} ---\n${body}`);
      }
    }
    if (outlineSetting) {
      const maxChars = outlineSetting.maxCharsPerOutline ?? REHYDRATE_OUTLINE_MAX_CHARS;
      let remaining = outlineSetting.maxTotalChars ?? REHYDRATE_OUTLINE_TOTAL_CHARS;
      for (const candidate of candidates) {
        if (candidate.kind !== 'read') continue;
        if (outlineFiles >= outlineMaxFiles || remaining <= 0) break;
        const text = await read(candidate.path);
        if (!text) continue;
        const outline = formatSymbolOutline(candidate.path, text);
        const body = outline.length > Math.min(maxChars, remaining)
          ? `${closeDanglingFence(outline.slice(0, Math.min(maxChars, remaining)))}\n[...truncated]`
          : outline;
        remaining -= body.length;
        outlineFiles++;
        parts.push(`--- ${candidate.path} (outline only — body cleared) ---\n${body}`);
      }
    }
  }
  // 已验证/失败命令与错误摘录改由 P2-1 结构化任务状态块统一维护（见
  // shared/compactionTaskState），这里不再重复一张收执。
  let restoredPlan = false;
  if (config.todos) {
    let todos: string | undefined;
    try {
      todos = await config.todos();
    } catch {
      todos = undefined;
    }
    if (todos && todos.trim()) {
      restoredPlan = true;
      parts.push(`Live plan / todos:\n${todos.trim()}`);
    }
  }
  if (parts.length === 0) return undefined;
  const files = bodyFiles + outlineFiles;
  const headerLines = [
    bodyFiles > 0
      ? `${REHYDRATION_PREFIX} — the versions of these files from before the compaction were evicted; these are their current on-disk contents. Do not assume earlier text still applies.`
      : `${REHYDRATION_PREFIX} — the transcript was trimmed; this is the live state to continue from.`,
  ];
  if (outlineFiles > 0) {
    // 明确“这是大纲不是正文”，否则模型会把大纲当全文引用；也告诉它下一步
    // 该读区间而不是整文件重读。
    headerLines.push('Files listed as outline only were already read this session; their bodies left the window. Use the outline to pick a line range (startLine/endLine) instead of reading the whole file again.');
  }
  return {
    // 同 L2 摘要：回填块随压缩变化，标 internal 后适配器不会把缓存断点
    // 放在它后面，基础 system + tools 的前缀缓存得以跨压缩保留。
    message: { role: 'system', internal: true, content: `${headerLines.join(' ')}\n\n${parts.join('\n\n')}` },
    files,
    restoredPlan,
  };
}

export class ContextEngine {
  private config: ContextEngineConfig;
  private lastCompactionResult?: ContextCompactionResult;
  /** Provider-reported prompt tokens ÷ our estimate, learned from usage. The
   *  estimator is a text heuristic (plus the image formula above); providers
   *  count chat templates, image blocks and tokenizer differences on their
   *  side. Without this ratio the 85% line is measured in our units while the
   *  wall is in theirs — the failure mode is a preflight that believes it fits
   *  and a provider that rejects it. */
  private usageScale = 1;
  private usageSamples = 0;
  /** 预填充守卫学出的会话上限（见 PREFILL_GUARD_*）；undefined = 不限制。 */
  private prefillCeiling?: number;
  /** 连续健康首块的计数，到 PREFILL_GUARD_RELAX_STREAK 就放宽一档。 */
  private fastPrefillStreak = 0;
  /** 缓存窗口命中序列（2026-12 A-P2）：provider 每次请求的命中/未命中与
   *  压缩代次。只做排期，不影响估价比（usageScale 仍是独立一路）。 */
  private cacheWindow: CacheWindowState = emptyCacheWindowState();
  /** 有效窗口封顶（智能上下文档位）：任务/轻聊档把 1M 级窗口夹到工作集大小。
   *  configureBudget 若来自 provider 反推的真实上限，也必须在封顶内落地——
   *  否则一次 context 错误会把封顶悄悄抬回 1M，长历史再次全量重发。 */
  private maxTokensCap?: number;
  /** P2-2：后台完成但尚未落位的 L2 摘要块。 */
  private readySummary?: Message;
  /** P2-2：后台摘要是否在飞；在飞时新驱逐段排队，不并发多个摘要调用。 */
  private summaryInFlight = false;
  private queuedSummaryEvicted: Message[] = [];
  private summaryPromise?: Promise<void>;
  /** P2-3：已移出窗口内容的只读归档（内存有界，不落盘）。 */
  private evictedArchive: EvictedHistoryEntry[] = [];
  private evictedArchiveSeq = 1;
  /** P2-4：连续无净收益的自动压缩次数；达到上限后自动压缩停手。 */
  private noGainCompactions = 0;
  private thrashStopped = false;

  constructor(config: ContextEngineConfig) {
    this.config = {
      maxMessages: Math.max(1, config.maxMessages),
      maxTokens: config.maxTokens,
      tools: config.tools,
      toolsProvider: config.toolsProvider,
      llm: config.llm,
      microcompaction: config.microcompaction,
      rehydration: config.rehydration,
      cacheWindowKey: config.cacheWindowKey,
      onSummaryUsage: config.onSummaryUsage,
      taskState: config.taskState,
      asyncSummary: config.asyncSummary,
      evictedHistory: config.evictedHistory,
      thrashProtection: config.thrashProtection,
    };
  }

  async trim(messages: Message[]): Promise<Message[]> {
    return (await this.compact(messages)).messages;
  }

  /** Proactive pre-send compaction: shed to `target` once the window is past
   *  `trigger`. Soft mode keeps L1 (tool-result clearing) as the first resort,
   *  so a window that the cheap layer alone can bring back under the trigger
   *  loses no message at all.
   *
   *  2026-12-03：宿主已为这一发算过排期时直接把水位传进来——排期器是按
   *  provider 单位判的（硬线是 max − hardMarginTokens，不是固定分数），
   *  执行器再折回 85/70 会在小窗口把「硬线已到」重算成「还没到软线」。只
   *  有 max 未知（triggerTokens = 0）时才退回旧口径。 */
  async compactBeforeSend(messages: Message[], schedule?: CompactionSchedule): Promise<ContextCompactionResult> {
    // P2-2：发送前主动压缩是主线上的卡点，摘要放后台；确定性层（L1/L3/任务
    // 状态）当轮照常生效，摘要下次 trim/compact 落位。
    const deferSummary = this.config.asyncSummary !== false;
    if (schedule && schedule.triggerTokens > 0 && schedule.targetTokens > 0) {
      return this.compact(messages, {
        softTokens: { trigger: schedule.triggerTokens, target: schedule.targetTokens },
        targetDriven: schedule.reason === 'cache-cold',
        deferSummary,
      });
    }
    return this.compact(messages, {
      soft: { trigger: PROACTIVE_COMPACT_TRIGGER, target: PROACTIVE_COMPACT_TARGET },
      deferSummary,
    });
  }

  /** 等后台摘要全部落位（测试/收尾用）。 */
  async waitForPendingSummary(): Promise<void> {
    while (this.summaryPromise) {
      await this.summaryPromise;
    }
  }

  private takeReadySummary(): Message | undefined {
    const ready = this.readySummary;
    this.readySummary = undefined;
    return ready;
  }

  getLastCompactionResult(): ContextCompactionResult | undefined {
    return this.lastCompactionResult;
  }

  /**
   * Cheap pre-send pressure check: text estimation only, no LLM call, no
   * mutation. The engine asks this before every THINK request so the cheap
   * no-op path (most rounds) costs one transcript scan instead of running a
   * full compaction that would immediately return unchanged.
   *
   * Returns false without a token budget: the count window (`maxMessages`) is
   * a standalone/test fallback with no notion of headroom, so a proactive
   * pass there has nothing to size itself against — the per-turn trim still
   * enforces it.
   */
  needsCompaction(messages: Message[], trigger: number = PROACTIVE_COMPACT_TRIGGER): boolean {
    // 有效窗口 = min(provider 窗口, 预填充守卫学出的上限)：慢首块之后，85%
    // 水位的分母必须跟着变小，否则压缩永远不会开闸。
    const max = this.effectiveMaxTokens();
    if (max !== undefined) {
      const toolTokens = this.scaleTokens(estimateToolDefinitionTokens(this.config.toolsProvider?.() ?? this.config.tools));
      if (this.scaledEstimate(messages) + toolTokens > max * softFraction(trigger)) return true;
    }
    // 过期写入正文是独立于预算的第二个触发器：它每轮都要重发，而中等任务
    // （实测 4×12k ≈ 1.6 万 token / 32k 窗口）永远到不了 85% 触发线。
    return this.hasStaleWritePressure(messages);
  }

  /** 过期写入正文（每轮重发的固定成本）是否在场。抽出来是因为排期也要
   *  用它：stale-write 不允许被缓存经济推迟，而这不属于「到没到软线」。 */
  private hasStaleWritePressure(messages: Message[]): boolean {
    if (this.config.microcompaction === false) return false;
    const setting = this.config.microcompaction ?? {};
    return this.staleWriteClearingWorthwhile(
      messages,
      Math.min(setting.keepRecent ?? MICROCOMPACT_KEEP_RECENT, WRITE_BODY_KEEP_RECENT),
      setting.minChars ?? MICROCOMPACT_MIN_CHARS,
    );
  }

  /** 清一批过期正文前，先确认省下来的 token 够不够赔一次缓存断点。
   *  真机 2026-12-06 判例：1M 窗口的项目任务 43 轮压缩了 10 次——几乎每
   *  写两个文件就清一次旧正文，每次省下几 k，赔掉整段前缀 miss。只有达到
   *  窗口的 10%（下限 8000 token）才值得；没有 token 预算的计数窗口/测试
   *  谈不上缓存经济，沿用旧判据。 */
  private staleWriteClearingWorthwhile(messages: Message[], keepRecent: number, minChars: number): boolean {
    if (!hasStaleWriteBodies(messages, keepRecent, minChars)) return false;
    const max = this.config.maxTokens;
    if (max === undefined) return true;
    // 上限封顶（2026-12-22）：窗口 1M 时 10% 是 10 万 token——12k 的写入正文
    // 永远清不掉，每一轮都原样重发。清一次省下的是「每轮」，赔掉的是一次
    // 前缀 miss，所以这条线必须与窗口无关地封在一个可赔得起的绝对量上。
    const worthIt = Math.min(24_000, Math.max(8_000, Math.floor(max * 0.1)));
    return this.scaleTokens(staleWriteBodyTokens(messages, keepRecent, minChars)) >= worthIt;
  }

  /**
   * 发送前缓存窗口排期（A-P2）：把命中序列 + 当前水位交给纯策略。
   *
   * 没有 token 预算（计数窗口回退）时 maxTokens 传 0——planCompaction 于是
   * 只在 stale-write 上给 compact-now，其余返回 none，调用方退回
   * needsCompaction 的旧判定，行为不变。
   */
  suggestCompaction(messages: Message[], opts: { force?: boolean; staleWrite?: boolean } = {}): CompactionSchedule {
    const toolTokens = this.scaleTokens(estimateToolDefinitionTokens(this.config.toolsProvider?.() ?? this.config.tools));
    const schedule = planCompaction(
      this.cacheWindow,
      {
        estimatedTokens: this.scaledEstimate(messages),
        maxTokens: this.effectiveMaxTokens() ?? 0,
        toolTokens,
      },
      { force: opts.force, staleWrite: opts.staleWrite ?? this.hasStaleWritePressure(messages) },
      { ...DEFAULT_CACHE_WINDOW_CONFIG, coldFloorTokens: coldCompactionFloorTokens() },
    );
    // 跨回合递话（A-P2 补）：defer 的事实带进下一回合的 envFacts；一旦决定
    // 压缩（或未到软线）就把旧披露清掉——它描述的前缀已经作废。
    recordCacheWindowDisclosure(
      schedule.action === 'defer' ? schedule.disclosure : null,
      this.config.cacheWindowKey,
    );
    return schedule;
  }

  /** 引擎在回合内已经递过这条事实后调用（2026-12-02）：清掉本会话的跨回合
   *  信箱，避免下一回合 envFacts 再念一遍同一句。键由本引擎持有，调用方
   *  不需要知道会话 id。 */
  clearCacheWindowDisclosure(): void {
    takeCacheWindowDisclosure(this.config.cacheWindowKey);
  }

  /** 记一次请求的 usage（A-P2）。调用方保证已按请求聚合；命中序列只服务
   *  排期，估价比仍由 observePromptUsage 单独学习。 */
  observeRequestUsage(usage: TokenUsage, _messages: Message[], meta: CacheSampleMeta = {}): void {
    this.cacheWindow = observeCacheWindowUsage(
      this.cacheWindow,
      usage,
      Date.now(),
      DEFAULT_CACHE_WINDOW_CONFIG,
      meta,
    );
  }

  /** 只读投影，供诊断与测试读数。 */
  getCacheWindowState(): CacheWindowState {
    return this.cacheWindow;
  }

  /** Feed one provider response's prompt-token count back into the estimator.
   *  Ignored below {@link MIN_USAGE_CALIBRATION_TOKENS} (noise) and clamped to
   *  a sane band (a single broken report must not wedge every later trim).
   *  Purely advisory: a provider that reports no usage leaves the scale at 1
   *  and behavior is exactly the text/image estimate. */
  observePromptUsage(promptTokens: number | undefined, messages: Message[]): void {
    if (promptTokens === undefined || !Number.isFinite(promptTokens) || promptTokens < MIN_USAGE_CALIBRATION_TOKENS) return;
    const raw = estimateTokens(messages) + estimateToolDefinitionTokens(this.config.toolsProvider?.() ?? this.config.tools);
    if (raw < MIN_USAGE_CALIBRATION_TOKENS) return;
    const observed = Math.min(USAGE_SCALE_MAX, Math.max(USAGE_SCALE_MIN, promptTokens / raw));
    this.usageScale = this.usageSamples === 0
      ? observed
      : this.usageScale * (1 - USAGE_SCALE_SMOOTHING) + observed * USAGE_SCALE_SMOOTHING;
    this.usageSamples += 1;
  }

  /** The learned provider/estimate ratio (1 = uncalibrated). Exposed for
   *  diagnostics and tests; hosts do not need to call it. */
  getEstimateScale(): number {
    return this.usageScale;
  }

  /**
   * 预填充守卫的输入：一次成功请求的首块延迟（从发出到第一个非 status 块）。
   * 慢且载荷大 = 服务端预填充是瓶颈，学出一个更低的会话上限；连续三次健康
   * 首块 = 环境恢复，上限升一档（长任务需要窗口，不该被一次慢发永久降配）。
   * 只有观测，不碰转录——压缩仍由下一发的软线/硬线执行。
   */
  observeFirstTokenLatency(latencyMs: number, promptTokens?: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs <= 0) return;
    if (latencyMs >= PREFILL_SLOW_MS && promptTokens !== undefined
      && Number.isFinite(promptTokens) && promptTokens >= PREFILL_GUARD_MIN_TOKENS) {
      this.fastPrefillStreak = 0;
      this.applyPrefillCeiling(Math.floor(promptTokens * PREFILL_GUARD_RATIO));
      return;
    }
    if (latencyMs > PREFILL_FAST_MS || this.prefillCeiling === undefined) return;
    this.fastPrefillStreak += 1;
    if (this.fastPrefillStreak < PREFILL_GUARD_RELAX_STREAK) return;
    this.fastPrefillStreak = 0;
    this.relaxPrefillCeiling();
  }

  /**
   * 首块等满超时（一个块都没来）。这条载荷已经亲手证明了预填充太慢，不需要
   * 再等下一次观测：直接把上限设成它的一半，紧接着的重试与后续回合都打在小
   * 得多的请求上。返回学出的上限，供调用方写进停机/恢复事实。
   */
  notePrefillStall(promptTokens: number): number | undefined {
    if (!Number.isFinite(promptTokens) || promptTokens <= 0) return this.prefillCeiling;
    this.fastPrefillStreak = 0;
    this.applyPrefillCeiling(Math.floor(promptTokens * 0.5));
    return this.prefillCeiling;
  }

  /** 当前学出的会话上限（诊断/UI 可读）；undefined = 没触发过守卫。 */
  prefillCeilingTokens(): number | undefined {
    return this.prefillCeiling;
  }

  private applyPrefillCeiling(target: number): void {
    const providerMax = this.config.maxTokens;
    const floored = Math.max(PREFILL_GUARD_FLOOR_TOKENS, Math.floor(target));
    this.prefillCeiling = providerMax === undefined ? floored : Math.min(providerMax, floored);
  }

  private relaxPrefillCeiling(): void {
    if (this.prefillCeiling === undefined) return;
    const providerMax = this.config.maxTokens;
    const relaxed = Math.ceil(this.prefillCeiling * PREFILL_GUARD_RELAX_RATIO);
    if (providerMax !== undefined && relaxed >= providerMax) {
      this.prefillCeiling = undefined;
      return;
    }
    this.prefillCeiling = Math.max(PREFILL_GUARD_FLOOR_TOKENS, relaxed);
  }

  /** 压缩/排期用的有效窗口：provider 窗口与预填充守卫上限的较小者。 */
  private effectiveMaxTokens(): number | undefined {
    const providerMax = this.config.maxTokens;
    if (this.prefillCeiling === undefined) return providerMax;
    return providerMax === undefined ? this.prefillCeiling : Math.min(providerMax, this.prefillCeiling);
  }

  private scaleTokens(tokens: number): number {
    return this.usageScale === 1 ? tokens : Math.ceil(tokens * this.usageScale);
  }

  private scaledEstimate(messages: Message[]): number {
    return this.scaleTokens(estimateTokens(messages));
  }

  async compact(
    messages: Message[],
    options: ContextCompactionOptions = {},
  ): Promise<ContextCompactionResult> {
    const allSystemMessages = messages.filter(message => message.role === 'system');
    const taskStateEnabled = this.config.taskState !== false;
    const baseSystemMessages = allSystemMessages.filter(
      message => !this.isCompactionSummary(message) && !this.isRehydrationMessage(message)
        && !(taskStateEnabled && this.isTaskStateMessage(message)),
    );
    const priorSummaries = allSystemMessages.filter(message => this.isCompactionSummary(message));
    // P2-2：上一轮后台摘要若已完成，本轮先落位为最新摘要块（替代旧摘要）。
    const readySummary = this.takeReadySummary();
    const priorSummary = readySummary ?? priorSummaries.at(-1);
    const readySummaryApplied = readySummary !== undefined;
    const priorRehydration = allSystemMessages.filter(message => this.isRehydrationMessage(message)).at(-1);
    const priorTaskStateMessage = allSystemMessages.filter(message => this.isTaskStateMessage(message)).at(-1);
    const priorTaskState = priorTaskStateMessage ? parseCompactionTaskState(priorTaskStateMessage.content) : undefined;
    const systemMessages = [
      ...baseSystemMessages,
      ...(priorSummary ? [priorSummary] : []),
      ...(priorTaskStateMessage ? [priorTaskStateMessage] : []),
      ...(priorRehydration ? [priorRehydration] : []),
    ];
    const toolTokens = this.scaleTokens(estimateToolDefinitionTokens(this.config.toolsProvider?.() ?? this.config.tools));
    // providerMax 只用于「是否真超窗口」的如实报告；排线一律用有效窗口（含
    // 预填充守卫学出的上限），两者的分母不能混。
    const providerMax = this.config.maxTokens;
    const configuredMax = this.effectiveMaxTokens();
    // 首块超时救援的绝对回收目标（见 ContextCompactionOptions.shrinkToTokens）。
    const shrinkTarget = options.shrinkToTokens !== undefined && Number.isFinite(options.shrinkToTokens)
      && options.shrinkToTokens > 0
      ? Math.floor(options.shrinkToTokens)
      : undefined;

    // ── L1: microcompaction ──────────────────────────────────────────────
    // Runs before eviction, and only under pressure: it rewrites content in
    // the middle of the history, which invalidates provider cache breakpoints
    // after that point. That cost is worth paying exactly when the window is
    // over budget — which is also the only time the old path would have
    // deleted whole turns instead.
    let working = messages;
    let microcompactedToolResults = 0;
    let microcompactedWriteBodies = 0;
    let reclaimedTokens = 0;
    const microSetting = this.config.microcompaction === false ? undefined : (this.config.microcompaction ?? {});
    const preTokens = this.scaledEstimate(messages) + toolTokens;
    const underPressure = configuredMax !== undefined && preTokens > configuredMax;
    // 绝对水位优先（2026-12-03）：排期器按 provider 单位判，只有它不知道 max
    // 时才折回比例。两路只在这一处折算，后面全用同一组线。
    const softTriggerTokens = options.softTokens?.trigger
      ?? (options.soft !== undefined && configuredMax !== undefined
        ? configuredMax * softFraction(options.soft.trigger)
        : undefined);
    const softTargetTokens = options.softTokens?.target
      ?? (options.soft !== undefined && configuredMax !== undefined
        ? configuredMax * softFraction(options.soft.target)
        : undefined);
    // Soft mode is pressure too: give L1 the first shot — if the cheap layer
    // alone sheds the window back under the trigger, no message is evicted.
    const softTriggeredLine = options.targetDriven === true && softTargetTokens !== undefined
      ? softTargetTokens
      : softTriggerTokens;
    const softPressure = softTriggeredLine !== undefined && configuredMax !== undefined &&
      preTokens > softTriggeredLine;
    const overCountWindow = configuredMax === undefined && messages.filter(m => m.role !== 'system').length > this.config.maxMessages;
    const resultPressure = underPressure || overCountWindow || softPressure || options.aggressive === true
      || shrinkTarget !== undefined;
    const baseKeep = microSetting ? (microSetting.keepRecent ?? MICROCOMPACT_KEEP_RECENT) : MICROCOMPACT_KEEP_RECENT;
    const baseMin = microSetting ? (microSetting.minChars ?? MICROCOMPACT_MIN_CHARS) : MICROCOMPACT_MIN_CHARS;
    const writeKeep = options.aggressive
      ? Math.min(baseKeep, AGGRESSIVE_WRITE_BODY_KEEP_RECENT)
      : Math.min(baseKeep, WRITE_BODY_KEEP_RECENT);
    const staleWriteBodies = microSetting
      ? this.staleWriteClearingWorthwhile(messages, writeKeep, baseMin)
      : false;
    // P2-4 thrash 保护：自动路径（非 force）连续无净收益后停手，避免每回合
    // 重复付摘要/改写成本；低于所有触发线时清掉停手状态，窗口恢复后允许
    // 重新尝试。显式 force 不短路，留给手动压缩/反应式救援自救。
    const automaticAttempt = !options.force && (resultPressure || staleWriteBodies);
    const thrashLimit = this.thrashLimit();
    if (thrashLimit !== undefined && !options.force) {
      if (!automaticAttempt) {
        if (this.thrashStopped) {
          this.noGainCompactions = 0;
          this.thrashStopped = false;
        }
      } else if (this.thrashStopped) {
        return this.remember({
          messages,
          compacted: false,
          summarized: false,
          summaryUnavailable: false,
          evictedMessages: 0,
          estimatedTokens: preTokens,
          overBudget: configuredMax !== undefined && preTokens > configuredMax,
          oversizedNewestGroup: false,
          microcompactedToolResults: 0,
          microcompactedWriteBodies: 0,
          reclaimedTokens: 0,
          rehydratedFiles: 0,
          restoredPlan: false,
          netSavedTokens: 0,
          thrashStopped: true,
          thrashDisclosure: this.thrashDisclosureText(),
        });
      }
    }
    if (microSetting && (resultPressure || staleWriteBodies)) {
      // How far L1 must shed: reactive lands on the aggressive target (the
      // provider already refused once); soft lands just under its trigger; the
      // hard path only needs to get under the wall (eviction/summary then own
      // the rest). Measuring the goal itself keeps L1 from over-clearing.
      const l1Target = shrinkTarget ?? (configuredMax === undefined
        ? undefined
        : options.aggressive
          ? Math.max(1, Math.floor(configuredMax * AGGRESSIVE_BUDGET_RATIO))
          : options.targetDriven === true && softTargetTokens !== undefined
            ? softTargetTokens
            : softPressure && softTriggerTokens !== undefined
              ? softTriggerTokens
              : underPressure
                ? configuredMax
                : undefined);
      // `l1Target` and the pressure figures are provider-token units (maxTokens),
      // while L1 substantiates its savings in our own estimate. Convert the
      // target back before subtracting, or a calibrated scale (>1) would ask L1
      // to shed more than the window actually needs and clear useful results.
      const l1RawTarget = l1Target === undefined
        ? undefined
        : Math.max(0, Math.ceil(estimateTokens(messages) -
            (l1Target / this.usageScale - estimateToolDefinitionTokens(this.config.toolsProvider?.() ?? this.config.tools))));
      // 先清写入正文：它是线载荷里最重的一块，且与结果占位共享同一个回收目标。
      // 没有预算压力时目标为空，过期正文照清——它每轮都要重发，与预算无关；
      // 有压力时先用掉目标的一部分，剩下的才交给结果占位，避免两层重复清空。
      const writeOutcome = microcompactWriteBodies(messages, {
        keepRecent: writeKeep,
        minChars: baseMin,
        reclaimTokens: l1RawTarget,
      });
      working = writeOutcome.messages;
      microcompactedWriteBodies = writeOutcome.cleared;
      const remainingRawTarget = l1RawTarget === undefined
        ? undefined
        : Math.max(0, l1RawTarget - writeOutcome.reclaimedTokens);
      // 结果占位仍只在真压力时运行：无压力时清掉模型可能还在用的结果只会亏。
      const outcome = resultPressure
        ? microcompactToolResults(working, {
            keepRecent: options.aggressive ? Math.min(baseKeep, AGGRESSIVE_KEEP_RECENT) : baseKeep,
            minChars: options.aggressive ? Math.min(baseMin, AGGRESSIVE_MIN_CHARS) : baseMin,
            keepRecentTokens: options.aggressive
              ? AGGRESSIVE_KEEP_RECENT_TOKENS
              : (microSetting.keepRecentTokens ?? recentToolResultBudget(configuredMax)),
            reclaimTokens: remainingRawTarget,
            // Normal pressure leaves the newest results alone and lets eviction
            // drop old groups; reactive compaction has no such second chance.
            clearProtected: options.aggressive === true || shrinkTarget !== undefined,
          })
        : { messages: working, cleared: 0, reclaimedTokens: 0 };
      working = outcome.messages;
      microcompactedToolResults = outcome.cleared;
      reclaimedTokens = writeOutcome.reclaimedTokens + outcome.reclaimedTokens;
    }

    // P2-3：L1 清掉的是原始内容（工具结果正文 / 写入正文），占位符里只剩缩略
    // 信息；在丢弃前把原文归档，模型之后可经 recall_history 取回，不必重跑。
    if (working !== messages && working.length === messages.length) {
      const replaced: Message[] = [];
      for (let index = 0; index < messages.length; index++) {
        if (working[index] !== messages[index]) replaced.push(messages[index]);
      }
      if (replaced.length > 0) this.archiveEvicted(replaced);
    }

    const nonSystem = working.filter(message => message.role !== 'system');
    const currentTokens = this.scaledEstimate([...systemMessages, ...nonSystem]) + toolTokens;
    // Token budget primary (8.1): with one configured, the count window is not
    // a trigger — a 40-message transcript of short turns is healthy, not over
    // budget. Without a token budget the count window is all we know.
    const overMessageBudget = configuredMax === undefined && nonSystem.length > this.config.maxMessages;
    const overTokenBudget = configuredMax !== undefined && currentTokens > configuredMax;
    // Post-L1 soft trigger: still above the trigger line even after the cheap
    // layer — now the eviction pass runs, bounded by the soft target.
    const softTriggered = softTriggeredLine !== undefined && configuredMax !== undefined &&
      currentTokens > softTriggeredLine;
    // Reactive mode aims BELOW the configured budget: the provider already
    // rejected one request our estimator believed fit, so landing at exactly
    // the limit would just overflow again. Soft mode targets its own lower
    // line: shed to `target` so the window saws between target and trigger
    // instead of ever touching the wall.
    const retentionBudget = shrinkTarget ?? (options.aggressive && configuredMax !== undefined
      ? Math.max(1, Math.floor(configuredMax * AGGRESSIVE_BUDGET_RATIO))
      : softTriggered && softTargetTokens !== undefined
        ? Math.max(1, Math.floor(softTargetTokens))
        : configuredMax);

    const groups = this.groupAtomicPairs(nonSystem);
    const hasInvalidFragments = groups.some(group => !group.retainable);
    const hasCollapsedSummaries = priorSummaries.length > 1;
    // shrinkTarget（首块超时救援的绝对目标）下不走早退：L1 清完可能还高于目标，
    // 那就继续驱逐——救援要的是「这一发真的更小」，不是「便宜层尽力了」。
    if (!options.force && !overMessageBudget && !overTokenBudget && !softTriggered
      && shrinkTarget === undefined && !hasInvalidFragments && !hasCollapsedSummaries) {
      // Microcompaction alone may have been enough. Report it honestly rather
      // than as a no-op, and keep the caller's message order (only tool-result
      // contents and write-body arguments changed; nothing was moved or dropped).
      //
      // 2026-11-17 — 只被 L1 清空的已读文件在这里补回大纲：没有驱逐时以前什么
      // 都不补，模型只知道“某次 read_file 的结果被清掉了”，于是整文件重读。
      // 只回大纲不回正文：这一轮刚为省预算清空它们，把正文搬回来是自相矛盾。
      const clearedReadIds = new Set<string>();
      if (microcompactedToolResults > 0) {
        for (const message of working) {
          if (isMicrocompactedToolResult(message) && message.toolCallId) clearedReadIds.add(message.toolCallId);
        }
      }
      let earlyRehydration: Awaited<ReturnType<typeof buildRehydrationMessage>>;
      if (clearedReadIds.size > 0 && this.config.rehydration !== false && this.config.rehydration) {
        earlyRehydration = await buildRehydrationMessage(working, this.config.rehydration, {
          isStale: message => message.role === 'tool' && !!message.toolCallId && clearedReadIds.has(message.toolCallId),
          bodies: false,
        });
      }
      // 不把刚刚落回墙内的窗口再推回墙外：回填大纲是为了少读，不是为了超预算。
      const blockTokens = earlyRehydration ? this.scaledEstimate([earlyRehydration.message]) : 0;
      if (earlyRehydration && configuredMax !== undefined && currentTokens + blockTokens > configuredMax) {
        earlyRehydration = undefined;
      }
      // P2-1：L1 清空工具结果/写入正文同样可能丢掉任务事实（改过的文件、跑过
      // 的命令、报错原文），这里和驱逐路径一样补一份确定性任务状态。
      const earlyCompacted = microcompactedToolResults > 0 || microcompactedWriteBodies > 0;
      const earlyTaskState = earlyCompacted && taskStateEnabled
        ? formatCompactionTaskState(
            foldCompactionTaskState(messages, priorTaskState),
            this.taskStateBudgetTokens(),
          )
        : undefined;
      const earlyTaskStateMessage: Message | undefined = earlyTaskState
        ? { role: 'system', internal: true, content: earlyTaskState.content }
        : undefined;
      const earlyTokens = currentTokens
        + (earlyRehydration ? blockTokens : 0)
        + (earlyTaskStateMessage ? this.scaledEstimate([earlyTaskStateMessage]) : 0);
      const earlyWithState = earlyRehydration || earlyTaskStateMessage || readySummaryApplied;
      const earlyMessages = earlyWithState
        ? [
            ...baseSystemMessages,
            ...(priorSummary ? [priorSummary] : []),
            ...(earlyTaskStateMessage ? [earlyTaskStateMessage] : priorTaskStateMessage ? [priorTaskStateMessage] : []),
            ...(earlyRehydration ? [earlyRehydration.message] : []),
            ...nonSystem,
          ]
        : earlyCompacted ? working : messages;
      return this.remember({
        messages: earlyMessages,
        compacted: earlyCompacted || readySummaryApplied,
        summarized: false,
        summaryUnavailable: false,
        evictedMessages: 0,
        estimatedTokens: earlyTokens,
        overBudget: false,
        oversizedNewestGroup: false,
        microcompactedToolResults,
        microcompactedWriteBodies,
        reclaimedTokens,
        rehydratedFiles: earlyRehydration?.files ?? 0,
        restoredPlan: earlyRehydration?.restoredPlan ?? false,
        netSavedTokens: preTokens - earlyTokens,
        ...(earlyTaskState ? { taskState: earlyTaskState.counts } : {}),
      }, { automaticAttempt, forced: Boolean(options.force) });
    }

    const kept = new Set<MessageGroup>();
    const isUserGroup = (group: MessageGroup): boolean => group.messages[0]?.role === 'user';
    let keptCount = 0;
    let remainingTokens = retentionBudget === undefined
      ? undefined
      : retentionBudget - this.scaledEstimate(systemMessages) - toolTokens;

    for (let index = groups.length - 1; index >= 0; index--) {
      const group = groups[index];
      if (!group.retainable) continue;
      if (isUserGroup(group)) continue; // pinned below, outside the count budget

      const groupTokens = this.scaledEstimate(group.messages);
      // The count bound applies only in the no-token-budget fallback; with a
      // token budget the loop stops on tokens alone, keeping as many groups
      // as the provider window actually fits.
      const exceedsCount = retentionBudget === undefined &&
        keptCount > 0 && keptCount + group.messages.length > this.config.maxMessages;
      const exceedsTokens = remainingTokens !== undefined && keptCount > 0 && remainingTokens - groupTokens < 0;
      if (exceedsCount || exceedsTokens) break;

      kept.add(group);
      keptCount += group.messages.length;
      if (remainingTokens !== undefined) remainingTokens -= groupTokens;

      // A complete newest tool pair stays intact even if that pair itself is
      // larger than the configured window; splitting it would make the next
      // provider request invalid.
    }

    // User messages are pinned: they carry the request itself and the
    // attachment paths the app tells the model to read by absolute path, so
    // aging them out of the window is how a follow-up turn loses the task
    // anchor and goes hunting for a file it can no longer name. They do not
    // spend the assistant/tool window; only the token shed below may drop the
    // oldest ones.
    for (const group of groups) {
      if (group.retainable && isUserGroup(group)) kept.add(group);
    }

    // Last resort: pinned users alone pushed the window past the token budget
    // — shed the OLDEST pinned ones (they join `evicted`, so the summarizer
    // can still carry their content forward). The newest kept group is never
    // shed: the newest request must survive even when it alone exceeds the
    // window (oversizedNewestGroup below reports that case).
    if (remainingTokens !== undefined) {
      for (const group of groups) {
        if (kept.has(group) && isUserGroup(group)) remainingTokens -= this.scaledEstimate(group.messages);
      }
      const newestKept = [...groups].reverse().find(group => kept.has(group));
      for (const group of groups) {
        if (remainingTokens >= 0) break;
        if (group === newestKept) continue;
        if (!kept.has(group) || !isUserGroup(group)) continue;
        kept.delete(group);
        remainingTokens += this.scaledEstimate(group.messages);
      }
    }

    const retained: Message[] = [];
    const evicted: Message[] = [];
    let evictedRetainableMessages = 0;
    for (const group of groups) {
      if (kept.has(group)) retained.push(...group.messages);
      else {
        evicted.push(...group.messages);
        if (group.retainable) evictedRetainableMessages += group.messages.length;
      }
    }

    // P2-3：被驱逐的消息进只读归档（早就在 L1 归档过的原文不会重复：L1 后的
    // 占位符再被驱逐时只存占位符本身）。
    if (evicted.length > 0) this.archiveEvicted(evicted);

    // An interrupted checkpoint may contain an incomplete tool call. Never
    // feed that dangling assistant/tool fragment back to a provider.
    const systemTokens = this.scaledEstimate(systemMessages) + toolTokens;
    const newestRetained = [...groups].reverse().find(group => kept.has(group));
    let oversizedNewestGroup = retentionBudget !== undefined &&
      systemTokens <= retentionBudget &&
      newestRetained !== undefined &&
      this.scaledEstimate(newestRetained.messages) > retentionBudget - systemTokens;

    // Emergency L1 inside the NEWEST group: a parallel tool batch is atomic,
    // so if the newest group alone does not fit, eviction has nothing left to
    // drop (older groups are gone or pinned users). Clear its tool-result
    // bodies instead — the assistant toolCalls and toolCallIds stay, the
    // request stays valid, and the model is told each result can be re-run.
    // Only this group is touched: clearing older results cannot shrink the
    // actual blocker and would trade useful context for nothing. Without this
    // the group was reported oversized and the run later hard-stopped.
    if (oversizedNewestGroup && microSetting && newestRetained!.messages.some(m => m.role === 'tool')) {
      const groupBudget = retentionBudget! - systemTokens;
      const groupExcess = this.scaledEstimate(newestRetained!.messages) - groupBudget;
      if (groupExcess > 0) {
        const floor = Math.min(microSetting.minChars ?? MICROCOMPACT_MIN_CHARS, AGGRESSIVE_MIN_CHARS);
        // 最新一组超限最常见的原因就是一段巨大的 write_file content，清工具结果
        // 对它无能为力。先试写入正文，不够再清结果。
        const writeEmergency = microcompactWriteBodies(newestRetained!.messages, {
          keepRecent: 0,
          minChars: floor,
          reclaimTokens: groupExcess,
        });
        let groupMessages = writeEmergency.messages;
        let resultCleared = 0;
        let resultReclaimed = 0;
        if (this.scaledEstimate(groupMessages) - groupBudget > 0) {
          const emergency = microcompactToolResults(groupMessages, {
            keepRecent: 0,
            // The normal floor is deliberately conservative; an unshrinkable
            // newest batch justifies clearing medium results too (the saving
            // guard below still skips anything the placeholder would not shrink).
            minChars: floor,
            reclaimTokens: groupExcess,
            clearProtected: true,
          });
          groupMessages = emergency.messages;
          resultCleared = emergency.cleared;
          resultReclaimed = emergency.reclaimedTokens;
        }
        if (writeEmergency.cleared > 0 || resultCleared > 0) {
          newestRetained!.messages.length = 0;
          newestRetained!.messages.push(...groupMessages);
          // Rebuild the retained tail from the (mutated) group so the caller
          // persists the cleared bodies instead of the old messages.
          retained.length = 0;
          for (const group of groups) if (kept.has(group)) retained.push(...group.messages);
          microcompactedWriteBodies += writeEmergency.cleared;
          microcompactedToolResults += resultCleared;
          reclaimedTokens += writeEmergency.reclaimedTokens + resultReclaimed;
          oversizedNewestGroup = this.scaledEstimate(newestRetained!.messages) > groupBudget;
        }
      }
    }

    // ── L2: summarize every eviction ─────────────────────────────────────
    // The trigger is "messages were evicted", not "more than N were evicted":
    // a structural overflow that drops five turns is exactly as lossy as one
    // that drops fifty, and the silent-drop gate is how an attachment path
    // vanished between turns. Invalid-fragment-only evictions (a dangling
    // tool call from an interrupted checkpoint) carry no conversation and are
    // not worth a call.
    let summaryMessage: Message | undefined;
    let summarized = false;
    let summaryPending = false;
    let summaryUsage: TokenUsage | undefined;
    if (!options.skipSummary && this.config.llm && evictedRetainableMessages > 0) {
      const summaryInput = priorSummary ? [priorSummary, ...evicted] : evicted;
      if (options.deferSummary === true) {
        // P2-2：不阻塞主线，摘要后台生成；调用失败/超时静默丢弃（下次驱逐再补）。
        this.scheduleBackgroundSummary(summaryInput);
        summaryPending = true;
      } else {
        const outcome = await this.runSummary(summaryInput);
        summaryUsage = outcome.usage;
        summaryMessage = outcome.message;
        summarized = summaryMessage !== undefined;
        if (summaryMessage) this.archiveSummary(summaryMessage.content);
        // 记账回调放在 try/catch 之外：观测抛出不能把已成功的摘要拖成失败。
        try {
          this.config.onSummaryUsage?.(summaryUsage);
        } catch {
          // 观测只是分账，不影响压缩结果。
        }
      }
    }

    // ── L3: rehydrate the state the model was working from ───────────────
    // Only after a compaction that actually dropped messages, and only when a
    // host supplied the hooks. A stale rehydration block from an earlier
    // compaction is dropped and replaced by this fresh one (see
    // isRehydrationMessage), never stacked.
    let rehydratedFiles = 0;
    let restoredPlan = false;
    let rehydrationMessage: Message | undefined;
    // 内容已不在窗口里的工具结果 = L1 占位 + 整组驱逐。已读文件靠这个集合被
    // 认出来；只认驱逐的话，阅读型长任务（L1 清空而不驱逐）永远等不到补丁。
    const staleToolIds = new Set<string>();
    for (const message of working) {
      if (isMicrocompactedToolResult(message) && message.toolCallId) staleToolIds.add(message.toolCallId);
    }
    for (const message of evicted) {
      if (message.role === 'tool' && message.toolCallId) staleToolIds.add(message.toolCallId);
    }
    if ((evicted.length > 0 || staleToolIds.size > 0) && this.config.rehydration !== false && this.config.rehydration) {
      const built = await buildRehydrationMessage(working, this.config.rehydration, {
        isStale: message => message.role === 'tool' && !!message.toolCallId && staleToolIds.has(message.toolCallId),
        // 没驱逐时只补大纲：正文是被 L1 主动清掉的，搬回来就是和节约预算对着干。
        bodies: evicted.length > 0,
      });
      if (built) {
        rehydrationMessage = built.message;
        rehydratedFiles = built.files;
        restoredPlan = built.restoredPlan;
      }
    }

    // P2-1 结构化任务状态：从本次输入（含被驱逐段）确定性折出，续接上一份
    // 状态；独立预算，不依赖 L2 摘要是否成功。
    const taskStateMessage = taskStateEnabled
      ? (() => {
          const formatted = formatCompactionTaskState(
            foldCompactionTaskState(messages, priorTaskState),
            this.taskStateBudgetTokens(),
          );
          return formatted ? { message: { role: 'system' as const, internal: true, content: formatted.content }, counts: formatted.counts } : undefined;
        })()
      : undefined;
    const ordered: Message[] = [...baseSystemMessages];
    if (summaryMessage) ordered.push(summaryMessage);
    else if (priorSummary) ordered.push(priorSummary);
    if (taskStateMessage) ordered.push(taskStateMessage.message);
    else if (priorTaskStateMessage) ordered.push(priorTaskStateMessage);
    if (rehydrationMessage) ordered.push(rehydrationMessage);
    else if (priorRehydration) ordered.push(priorRehydration);
    ordered.push(...retained);

    // skipSummary / 后台摘要都是刻意推迟，不是故障——只有既没调也没跳才算不可用。
    const summaryUnavailable = evictedRetainableMessages > 0 && !summarized && !summaryPending && !options.skipSummary;
    const estimatedTokens = this.scaledEstimate(ordered) + toolTokens;

    return this.remember({
      messages: ordered,
      compacted: overMessageBudget || overTokenBudget || evicted.length > 0 || ordered.length !== messages.length,
      summarized,
      summaryUnavailable,
      evictedMessages: evicted.length,
      estimatedTokens,
      overBudget: (providerMax ?? configuredMax) !== undefined && estimatedTokens > (providerMax ?? configuredMax)!,
      oversizedNewestGroup,
      microcompactedToolResults,
      microcompactedWriteBodies,
      reclaimedTokens,
      rehydratedFiles,
      restoredPlan,
      netSavedTokens: preTokens - estimatedTokens,
      ...(summaryUsage ? { summaryUsage } : {}),
      ...(taskStateMessage ? { taskState: taskStateMessage.counts } : {}),
      ...(summaryPending ? { summaryPending } : {}),
    }, { automaticAttempt, forced: Boolean(options.force) });
  }

  /** 调一次 L2 摘要（带超时）。失败返回空对象，不抛。 */
  private async runSummary(summaryInput: Message[]): Promise<{ message?: Message; usage?: TokenUsage }> {
    if (!this.config.llm) return {};
    try {
      const summaryPrompt = `Summarize the key information from this conversation. Include decisions made, code patterns discussed, file paths mentioned, user preferences, and unresolved work. Also record actions that already completed successfully — files written, commits made, branches/tags pushed, releases published, and tests/commands that passed — with exact identifiers (commit SHA, tag, release URL, command) so they are not repeated. Do not invent facts. Quote exact file paths and identifiers verbatim.\\n\\n${summaryInput.map(message => `${message.role}: ${summarizeExcerpt(message)}`).join('\\n')}`;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const summaryPromise = this.config.llm.complete([{ role: 'user', content: summaryPrompt }], [], controller.signal);
      const summary = await Promise.race([
        summaryPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`conversation summary timed out after ${SUMMARY_TIMEOUT_MS}ms`));
          }, SUMMARY_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      return {
        message: {
          role: 'system',
          // 压缩产物不是稳定前缀（2026-12-02 A-P4）：标 internal，让适配器
          // 把缓存断点留在基础 system 段末尾。之前它和基础 system 拼成一块，
          // 每次压缩都改写整块 → system+tools 缓存全作废。
          internal: true,
          content: `Earlier conversation summary: ${String(summary.content)}`,
        },
        usage: summary.usage,
      };
    } catch {
      // A failed summary must never prevent the bounded recent window.
      return {};
    }
  }

  private scheduleBackgroundSummary(evictedInput: Message[]): void {
    if (this.summaryInFlight) {
      this.queuedSummaryEvicted.push(...evictedInput);
      return;
    }
    this.summaryInFlight = true;
    this.summaryPromise = this.drainBackgroundSummary(evictedInput);
  }

  private async drainBackgroundSummary(firstInput: Message[]): Promise<void> {
    let current: Message[] | undefined = firstInput;
    try {
      while (current) {
        const outcome = await this.runSummary(current);
        try {
          this.config.onSummaryUsage?.(outcome.usage);
        } catch {
          // 观测只是分账，不影响落位。
        }
        if (outcome.message) {
          this.readySummary = outcome.message;
          this.archiveSummary(outcome.message.content);
        }
        const queued = this.queuedSummaryEvicted.splice(0);
        if (queued.length > 0) {
          current = this.readySummary ? [this.readySummary, ...queued] : queued;
          this.readySummary = undefined;
        } else {
          current = undefined;
        }
      }
    } finally {
      this.summaryInFlight = false;
      this.summaryPromise = undefined;
    }
  }

  private evictedLimits(): EvictedHistoryLimits {
    return this.config.evictedHistory === false ? {} : (this.config.evictedHistory ?? {});
  }

  private archiveEvicted(messages: Message[]): void {
    if (this.config.evictedHistory === false) return;
    const next = appendEvictedMessages(this.evictedArchive, messages, this.evictedArchiveSeq, this.evictedLimits());
    this.evictedArchive = next.entries;
    this.evictedArchiveSeq = next.nextSeq;
  }

  private archiveSummary(content: string): void {
    if (this.config.evictedHistory === false) return;
    const next = appendSummaryToHistory(this.evictedArchive, content, this.evictedArchiveSeq, this.evictedLimits());
    this.evictedArchive = next.entries;
    this.evictedArchiveSeq = next.nextSeq;
  }

  /** P2-3：只读检索已驱逐历史/摘要归档，供 recall_history 工具调用。 */
  recallEvictedHistory(query: string, options?: { limit?: number; role?: string }): string {
    if (this.config.evictedHistory === false) {
      return 'recall_history is disabled in this session (evicted-history archive is off).';
    }
    return formatEvictedHistorySearch(
      searchEvictedHistory(this.evictedArchive, query, options),
      { query, archiveSize: this.evictedArchive.length },
    );
  }

  private taskStateBudgetTokens(): number | undefined {
    if (this.config.taskState === false) return undefined;
    return this.config.taskState?.budgetTokens;
  }

  /** Keep a caller-provided ContextEngine aligned with the resolved provider budget. */
  /** 阶段 4：把配置的输入窗口暴露给引擎，用于旧大输出头尾裁剪的水位判定。 */
  inputWindowTokens(): number | undefined {
    return this.config.maxTokens;
  }

  /** 设置当前档位的有效窗口封顶（undefined/false 清除封顶）。 */
  setBudgetCap(maxTokens?: number): void {
    this.maxTokensCap = maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.floor(maxTokens)
      : undefined;
    if (this.maxTokensCap !== undefined && this.config.maxTokens !== undefined) {
      this.config.maxTokens = Math.min(this.config.maxTokens, this.maxTokensCap);
    }
  }

  configureBudget(maxTokens: number, toolsProvider?: () => ToolDefinition[]): void {
    const capped = this.maxTokensCap !== undefined ? Math.min(maxTokens, this.maxTokensCap) : maxTokens;
    this.config.maxTokens = Math.max(1, capped);
    if (toolsProvider) this.config.toolsProvider = toolsProvider;
  }

  private thrashLimit(): number | undefined {
    if (this.config.thrashProtection === false) return undefined;
    if (hostEnv()?.PURE_COMPACTION_THRASH_GUARD === '0') return undefined;
    const configured = this.config.thrashProtection?.maxNoGain;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 1) {
      return Math.floor(configured);
    }
    return THRASH_NO_GAIN_LIMIT;
  }

  private thrashDisclosureText(): string {
    return `自动压缩已暂停：连续 ${this.noGainCompactions} 次压缩没有带来净 token 收益（窗口仍高于触发线），继续重复压缩只会白付摘要/改写成本；请减少输入或开新会话。`;
  }

  private remember(
    result: ContextCompactionResult,
    options: { automaticAttempt?: boolean; forced?: boolean } = {},
  ): ContextCompactionResult {
    const finalResult = { ...result };
    const limit = this.thrashLimit();
    if (limit !== undefined) {
      if (options.automaticAttempt) {
        if ((finalResult.netSavedTokens ?? 0) >= THRASH_MIN_GAIN_TOKENS) {
          this.noGainCompactions = 0;
          this.thrashStopped = false;
        } else {
          this.noGainCompactions += 1;
          if (this.noGainCompactions >= limit) {
            this.thrashStopped = true;
            finalResult.thrashStopped = true;
            finalResult.thrashDisclosure = this.thrashDisclosureText();
          }
        }
      } else if (options.forced && (finalResult.netSavedTokens ?? 0) >= THRASH_MIN_GAIN_TOKENS) {
        // 手动/反应式压缩真的腾出了空间：停手状态解除，后续自动压缩可再试。
        this.noGainCompactions = 0;
        this.thrashStopped = false;
      }
    }
    this.lastCompactionResult = finalResult;
    // 真改写才算一代：no-op（包括 soft 档低于触发线）也记 compression 的话，
    // 冷却期会被每轮的空白压缩重置，defer 永远不会发生。
    if (finalResult.compacted || finalResult.summarized || (finalResult.evictedMessages ?? 0) > 0) {
      this.cacheWindow = noteCompaction(this.cacheWindow, Date.now());
    }
    return finalResult;
  }

  private isCompactionSummary(message: Message): boolean {
    return message.role === 'system' && message.content.startsWith('Earlier conversation summary:');
  }

  private isRehydrationMessage(message: Message): boolean {
    return message.role === 'system' && message.content.startsWith(REHYDRATION_PREFIX);
  }

  private isTaskStateMessage(message: Message): boolean {
    return message.role === 'system' && message.content.startsWith(TASK_STATE_PREFIX);
  }

  private groupAtomicPairs(messages: Message[]): MessageGroup[] {
    const groups: MessageGroup[] = [];
    let index = 0;

    while (index < messages.length) {
      const message = messages[index];
      if (message.role === 'assistant' && message.toolCalls?.length) {
        const expectedIds = new Set(message.toolCalls.map(toolCall => toolCall.id));
        const pair: Message[] = [message];
        index++;
        while (
          index < messages.length &&
          messages[index].role === 'tool' &&
          messages[index].toolCallId &&
          expectedIds.has(messages[index].toolCallId!)
        ) {
          pair.push(messages[index]);
          index++;
        }
        const receivedIds = new Set(pair.slice(1).map(tool => tool.toolCallId));
        groups.push({ messages: pair, retainable: receivedIds.size === expectedIds.size });
        continue;
      }

      // An orphan tool result has no valid provider context without its
      // assistant tool call, so it is evicted together with other invalid
      // fragments instead of being retained as a standalone tail message.
      groups.push({ messages: [message], retainable: message.role !== 'tool' });
      index++;
    }

    return groups;
  }
}
