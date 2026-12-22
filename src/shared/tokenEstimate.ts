// src/shared/tokenEstimate.ts
// Canonical CJK-aware token estimation shared by every token-accounting site:
// engine/BudgetManager, harness/ContextEngine, PromptAssembler (via
// providers.estimatePromptTokens). One formula so
// every surface reads and budgets in the same units.
// CJK characters are dense: most tokenizers spend ~1 token per CJK char while
// Latin text averages ~4 chars/token. A flat length/4 estimate undercounts CJK
// by ~4×, so long Chinese or symbol-heavy content silently blows past the
// token budget before soft/hard limits fire.

import type { Message, MessageImage } from './types';

const CJK_CHAR_RE = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/u;

export function isCjkChar(ch: string): boolean {
  return CJK_CHAR_RE.test(ch);
}

export function countCjkChars(text: string): number {
  // 逐 code unit 数值判区间，而不是 for...of + 每字符正则：5MB 级会话
  // 上后者本身就是一次几十毫秒的主线程长任务（10MB 夹具实测 46ms）。列出的
  // CJK 区块都在 BMP 内，不受代理对影响，与 CJK_CHAR_RE 的范围逐段一致。
  let cjk = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      cjk += 1;
    }
  }
  return cjk;
}

/** Fast, conservative CJK-aware estimate shared by prompt and history budgets. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjk = countCjkChars(text);
  return Math.ceil(cjk + (text.length - cjk) / 4);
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
        // Dense JSON (quotes, escapes, punctuation) runs ~3 chars/token, not
        // the Latin-average 4 — pad by 4/3 so the estimator's residue can't
        // eat the whole safety margin.
        sum += Math.ceil(
          (estimateTextTokens(call.function.name) + estimateTextTokens(call.function.arguments)) * 4 / 3,
        );
      }
    }
  }
  return sum;
}
