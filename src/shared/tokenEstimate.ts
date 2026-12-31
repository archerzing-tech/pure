// src/shared/tokenEstimate.ts
// Canonical CJK-aware token estimation shared by every token-accounting site:
// engine/BudgetManager, harness/ContextEngine, PromptAssembler (via
// providers.estimatePromptTokens). One formula so
// every surface reads and budgets in the same units.
// CJK characters are dense: most tokenizers spend ~1 token per CJK char while
// Latin text averages ~4 chars/token. A flat length/4 estimate undercounts CJK
// by ~4×, so long Chinese or symbol-heavy content silently blows past the
// token budget before soft/hard limits fire.
//
// 拉丁侧也不是一个数：2026-12-22 用等长样本（旧公式都估 15.1k）对真机读数
// 分形态标定，散文 11.8k、代码 14.9k、JSON 22.1k、合成文本 13.1k。同一个
// /4 对散文高估 1.28×、对 JSON 低估 1.46×——低估正是把首块拖到超时的那一侧。
// 所以按字符类分权重：数字与标点（引号/括号/逗号/冒号/运算符）每个都常成
// 独立 token，空白与字母则大量合块。网格搜索取「四形态都不低估、最大偏差
// 1.13×」的一组。

import type { FixedContextTokenBreakdown, Message, MessageImage } from './types';

const CJK_CHAR_RE = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/u;

/** 每 token 多少个 ASCII 字母（英文单词约 5–6 字符 + 一个空格为一个词块）。 */
export const LATIN_LETTERS_PER_TOKEN = 5.5;
/** 数字常 1–3 位一块：长 ID、时间戳、行号会被拆开，但不会一位一 token。 */
export const ASCII_DIGITS_PER_TOKEN = 1.5;
/** 结构字符：引号、括号、冒号、逗号、分号、运算符。 */
export const ASCII_PUNCT_PER_TOKEN = 1.5;
/** 空白：缩进与换行常与相邻词块合并。 */
export const ASCII_WHITESPACE_PER_TOKEN = 2.5;

/** 非 CJK 的非 ASCII 字符（西里尔、emoji、全角标点）沿用旧口径。 */
const OTHER_CHARS_PER_TOKEN = 4;

function isCjkCode(code: number): boolean {
  // 列出的 CJK 区块都在 BMP 内，不受代理对影响，与 CJK_CHAR_RE 的范围逐段一致。
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

export function isCjkChar(ch: string): boolean {
  return CJK_CHAR_RE.test(ch);
}

export function countCjkChars(text: string): number {
  // 逐 code unit 数值判区间，而不是 for...of + 每字符正则：5MB 级会话
  // 上后者本身就是一次几十毫秒的主线程长任务（10MB 夹具实测 46ms）。
  let cjk = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (isCjkCode(text.charCodeAt(index))) cjk += 1;
  }
  return cjk;
}

/** Fast, conservative CJK-aware estimate shared by prompt and history budgets. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let letters = 0;
  let digits = 0;
  let punct = 0;
  let whitespace = 0;
  let other = 0;
  // 单次遍历同时分类：调用点在 5MB 级转录上跑，不能为每类再扫一遍。
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isCjkCode(code)) {
      cjk += 1;
    } else if (code < 0x80) {
      if (code === 0x20 || code === 0x0a || code === 0x09 || code === 0x0d) whitespace += 1;
      else if (code >= 0x30 && code <= 0x39) digits += 1;
      else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) letters += 1;
      else punct += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(
    cjk +
    other / OTHER_CHARS_PER_TOKEN +
    letters / LATIN_LETTERS_PER_TOKEN +
    digits / ASCII_DIGITS_PER_TOKEN +
    punct / ASCII_PUNCT_PER_TOKEN +
    whitespace / ASCII_WHITESPACE_PER_TOKEN,
  );
}

/** 2000×2000 截图的估算。 */
export const DEFAULT_IMAGE_TOKEN_ESTIMATE = 1_600;
/** Anthropic 会把长边缩到 1568 再分词；用同一上限让各家估算可比。 */
const IMAGE_LONG_EDGE_CAP = 1_568;

/** Estimated vision tokens for one inline image. Dimensions win when present;
 *  old snapshots without them get the constant instead of zero, because zero
 *  is exactly the blind spot that let image-heavy sessions overflow. */
export function estimateImageTokens(image: MessageImage): number {
  const width = image.width ?? 0;
  const height = image.height ?? 0;
  if (width > 0 && height > 0) {
    const longEdge = Math.max(width, height);
    const scale = longEdge > IMAGE_LONG_EDGE_CAP ? IMAGE_LONG_EDGE_CAP / longEdge : 1;
    return Math.max(1, Math.ceil((width * scale * height * scale) / 750));
  }
  return DEFAULT_IMAGE_TOKEN_ESTIMATE;
}

/**
 * 一条请求里「消息」这一面的完整线上载荷：正文 + 图片 + tool_calls 参数。
 *
 * tool_calls 的 arguments 同样是线上载荷：适配器会把每个 assistant 工具调用
 * 的 parameters 序列化进请求体（write_file 的 content 就是整个文件），但它
 * 不在 `content` 里。只数正文会低估长任务里最重的那一块，让「这是大请求」
 * 的判断失效——压缩、超时救援各判各的窗口，漏的是同一批 token。
 */
export function estimateMessageTokens(messages: readonly Message[]): number {
  let sum = 0;
  for (const message of messages) {
    sum += estimateTextTokens(message.content ?? '');
    // Vision payloads ride outside `content` (adapters map them to native
    // image blocks), so the old text-only sum counted a screenshot as zero.
    if (message.images?.length) {
      for (const image of message.images) sum += estimateImageTokens(image);
    }
    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        // 不再额外打 4/3 的密集 JSON 系数：标定后引号/括号/冒号已按 1/1.5 计，
        // 再乘一次会把 write_file 的正文高估三成，压缩提前触发。
        sum += estimateTextTokens(call.function.name) + estimateTextTokens(call.function.arguments);
      }
    }
  }
  return sum;
}

/** 单发请求的输入 token 构成（估算）：把「为什么这一发这么大」拆成
 *  system / 历史 / 工具结果 / reasoning(thinking blocks) 四份，供观测与裁剪。 */
export interface MessageTokenBreakdown {
  systemTokens: number;
  historyTokens: number;
  toolResultTokens: number;
  /** assistant.thinkingBlocks 里的思考正文（Anthropic 复用历史时随请求重发）。 */
  reasoningTokens: number;
  totalTokens: number;
}

function takeTaggedBlocks(content: string, tag: string): { rest: string; blocks: string[] } {
  const blocks: string[] = [];
  const rest = content.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'g'), (match) => {
    blocks.push(match);
    return '';
  });
  return { rest, blocks };
}

/** 阶段 0 固定上下文分段估算（见 FixedContextTokenBreakdown 注释）。
 *  按实际消息里的标签分区解析，分段互斥；system_core 为 system 角色全文，
 *  conventions/environment/memory/adaptive 从注入块提取，task_context 为
 *  扣除已归类块后的剩余任务上下文。无法拿到 provider 分段 usage，故全为
 *  CJK-aware 估算值，总量与缓存字段仍以 usage 为准。 */
export function estimateFixedContextTokenBreakdown(messages: readonly Message[]): FixedContextTokenBreakdown {
  const out = {
    systemCore: 0,
    conventions: 0,
    environment: 0,
    memory: 0,
    adaptive: 0,
    taskContext: 0,
    estimated: true as const,
  } satisfies FixedContextTokenBreakdown;
  for (const message of messages) {
    const text = message.content ?? '';
    if (!text) continue;
    if (message.role === 'system') {
      out.systemCore += estimateTextTokens(text);
      if (message.images?.length) {
        for (const image of message.images) out.systemCore += estimateImageTokens(image);
      }
      continue;
    }
    if (message.role !== 'user') continue;
    let remaining = text;
    for (const tag of ['session_memory', 'chat_memory']) {
      const taken = takeTaggedBlocks(remaining, tag);
      out.memory += taken.blocks.reduce((sum, block) => sum + estimateTextTokens(block), 0);
      remaining = taken.rest;
    }
    const adaptive = takeTaggedBlocks(remaining, 'adaptive_context');
    out.adaptive += adaptive.blocks.reduce((sum, block) => sum + estimateTextTokens(block), 0);
    remaining = adaptive.rest;
    const conventions = takeTaggedBlocks(remaining, 'project_conventions');
    out.conventions += conventions.blocks.reduce((sum, block) => sum + estimateTextTokens(block), 0);
    remaining = conventions.rest;
    const envTagged = takeTaggedBlocks(remaining, 'environment_facts');
    out.environment += envTagged.blocks.reduce((sum, block) => sum + estimateTextTokens(block), 0);
    remaining = envTagged.rest;
    // <task_context> 里静态机器环境没有独立标签：按段落前缀识别，剩余段落
    // 归 task_context。识别失败只会少算 environment / 多算 task_context，
    // 不影响总量口径。
    remaining.replace(/<task_context>([\s\S]*?)<\/task_context>/g, (_match, body: string) => {
      const chunks = body.split(/\n{2,}/);
      const residual: string[] = [];
      for (const chunk of chunks) {
        const trimmed = chunk.trim();
        if (!trimmed) continue;
        if (/^Environment (?:runtimes|network|shell)\b/.test(trimmed)) {
          out.environment += estimateTextTokens(trimmed);
        } else {
          residual.push(trimmed);
        }
      }
      if (residual.length > 0) {
        out.taskContext += estimateTextTokens(residual.join('\n\n'));
      }
      return '';
    });
  }
  return out;
}

export function estimateMessageTokenBreakdown(messages: readonly Message[]): MessageTokenBreakdown {
  let systemTokens = 0;
  let historyTokens = 0;
  let toolResultTokens = 0;
  let reasoningTokens = 0;
  for (const message of messages) {
    const textTokens = estimateTextTokens(message.content ?? '');
    let imageTokens = 0;
    if (message.images?.length) {
      for (const image of message.images) imageTokens += estimateImageTokens(image);
    }
    if (message.role === 'system') {
      systemTokens += textTokens + imageTokens;
      continue;
    }
    if (message.role === 'tool') {
      toolResultTokens += textTokens + imageTokens;
      continue;
    }
    let toolCallTokens = 0;
    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        toolCallTokens += estimateTextTokens(call.function.name) + estimateTextTokens(call.function.arguments);
      }
    }
    historyTokens += textTokens + imageTokens + toolCallTokens;
    if (message.thinkingBlocks?.length) {
      for (const block of message.thinkingBlocks) {
        if (block.thinking) reasoningTokens += estimateTextTokens(block.thinking);
      }
    }
  }
  return {
    systemTokens,
    historyTokens,
    toolResultTokens,
    reasoningTokens,
    totalTokens: systemTokens + historyTokens + toolResultTokens + reasoningTokens,
  };
}
