// src/shared/tokenEstimate.ts
// Canonical CJK-aware token estimation shared by every token-accounting site:
// engine/BudgetManager, harness/ContextEngine, PromptAssembler (via
// providers.estimatePromptTokens). One formula so
// every surface reads and budgets in the same units.
// CJK characters are dense: most tokenizers spend ~1 token per CJK char while
// Latin text averages ~4 chars/token. A flat length/4 estimate undercounts CJK
// by ~4×, so long Chinese or symbol-heavy content silently blows past the
// token budget before soft/hard limits fire.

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
