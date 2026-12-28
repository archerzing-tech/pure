// src/shared/writeTruncation.ts
// write_file 正文截断的客户端启发式预警（2026-12-26 backlog 2）。
//
// 上游输出上限截断本应由引擎的截断救援兜住，但真机出现过 20KB 写入缺尾仍以
// 「成功」落盘、模型读两次才发现缺尾的情况。这里不试图还原被截断的内容——
// 那不可能——只在写入体本身留下「这看起来没写完」的机械证据，让模型在同一
// 配对结果里立刻决定 append 缺失尾部还是重写。
//
// 判据宁缺勿滥：误报会让模型忽略这条通道（与 pageBaselineCheck 同口径）。
// 生成前不拦截，只按本轮输出预算动态告知 write_file 的字符上限（见
// writeFileOutputLimitDescription）：截断的根因是参数生成流撞上 max_tokens，
// 预算小的模型看静态的 ~24,000 会照着写然后被砍半。
// 只覆盖三类确定性高的形状：
//   · HTML 文档/脚本/样式标签没有闭合；
//   · .json 解析失败；
//   · JS/TS 括号未配平、字符串/注释/模板字面量未闭合，或结尾停在悬空运算符。
// 解析不了的（例如没有扩展名的文本）一律不报。

import { estimateTextTokens } from './tokenEstimate';

export type WriteTruncationSignal =
  | 'html-unclosed'
  | 'html-unclosed-script'
  | 'html-unclosed-style'
  | 'json-invalid'
  | 'unbalanced-brackets'
  | 'unterminated-string'
  | 'unterminated-comment'
  | 'dangling-operator';

export interface WriteTruncation {
  signal: WriteTruncationSignal;
}

const JS_TS_EXT = /\.(?:[cm]?[jt]sx?)$/i;

function htmlSignal(content: string): WriteTruncation | null {
  const lower = content.toLowerCase();
  if (/(?:<!doctype\s+html\b|<html\b|<body\b)/.test(lower) && !/<\/html\s*>/.test(lower)) {
    return { signal: 'html-unclosed' };
  }
  const openScript = (lower.match(/<script\b/g) ?? []).length;
  const closeScript = (lower.match(/<\/script\s*>/g) ?? []).length;
  if (openScript > closeScript) return { signal: 'html-unclosed-script' };
  const openStyle = (lower.match(/<style\b/g) ?? []).length;
  const closeStyle = (lower.match(/<\/style\s*>/g) ?? []).length;
  if (openStyle > closeStyle) return { signal: 'html-unclosed-style' };
  return null;
}

function jsonSignal(content: string): WriteTruncation | null {
  const raw = content.replace(/^\uFEFF/, '');
  if (!raw.trim()) return null;
  try {
    JSON.parse(raw);
    return null;
  } catch {
    return { signal: 'json-invalid' };
  }
}

const REGEX_PREV_CHARS = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '^', '~', '<', '>']);
const REGEX_PREV_WORDS = new Set([
  'return', 'typeof', 'case', 'throw', 'await', 'yield', 'in', 'of', 'delete', 'void', 'instanceof', 'new', 'else', 'do',
]);

/** JS/TS 的一个轻量词法扫描：只关心括号配对与字面量/注释是否闭合。 */
function scriptSignal(content: string): WriteTruncation | null {
  const stack: string[] = [];
  let inTemplate = false;
  let prevWord = '';
  let word = '';
  let lastSignificant = '';
  let tail = '';
  const n = content.length;

  const pushWord = (): void => {
    if (word) prevWord = word;
    word = '';
  };
  const noteChar = (ch: string): void => {
    pushWord();
    if (!/\s/.test(ch)) {
      lastSignificant = ch;
      tail = (tail + ch).slice(-4);
    }
  };

  for (let i = 0; i < n; i++) {
    const ch = content[i]!;
    const next = content[i + 1] ?? '';

    if (inTemplate) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '`') { inTemplate = false; noteChar('`'); continue; }
      if (ch === '$' && next === '{') {
        stack.push('${');
        inTemplate = false;
        i += 1;
        noteChar('{');
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      const nl = content.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = content.indexOf('*/', i + 2);
      if (end === -1) return { signal: 'unterminated-comment' };
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let closed = false;
      for (let j = i + 1; j < n; j++) {
        const c = content[j]!;
        if (c === '\\') { j += 1; continue; }
        if (c === quote) { i = j; closed = true; break; }
        if (c === '\n') return { signal: 'unterminated-string' };
      }
      if (!closed) return { signal: 'unterminated-string' };
      noteChar(quote);
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      noteChar('`');
      continue;
    }
    if (ch === '/' && lastSignificant !== '<' && (REGEX_PREV_CHARS.has(lastSignificant) || REGEX_PREV_WORDS.has(prevWord))) {
      // 正则字面量：跳过字符类与转义，直到同行的闭合 `/`。找不到就当作
      // 截断，但仅在确实像正则起点时走到这里。
      let inClass = false;
      let closed = false;
      for (let j = i + 1; j < n; j++) {
        const c = content[j]!;
        if (c === '\\') { j += 1; continue; }
        if (c === '\n') break;
        if (c === '[') { inClass = true; continue; }
        if (c === ']') { inClass = false; continue; }
        if (c === '/' && !inClass) { i = j; closed = true; break; }
      }
      if (!closed) return { signal: 'unterminated-string' };
      noteChar('/');
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push(ch);
      noteChar(ch);
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (ch === '}' && stack[stack.length - 1] === '${') {
        stack.pop();
        inTemplate = true;
        noteChar(ch);
        continue;
      }
      const open = stack.pop();
      const expected = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : '';
      if (expected !== ch) return { signal: 'unbalanced-brackets' };
      noteChar(ch);
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      word += ch;
      lastSignificant = ch;
      tail = (tail + ch).slice(-4);
      continue;
    }
    noteChar(ch);
  }

  if (inTemplate || stack.includes('${')) return { signal: 'unterminated-string' };
  if (stack.length > 0) return { signal: 'unbalanced-brackets' };
  if (/(?:=>|&&|\|\||\?\?|===?|!==?|[=,+\-*/.?:])$/.test(tail)) {
    return { signal: 'dangling-operator' };
  }
  return null;
}

/**
 * 判断一份 write_file 正文是否呈现明显截断形状。`append` 分段写的是半截
 * 正文，不能按整份文件判，调用方应先排除 append。
 */
export function detectTruncatedWrite(path: string, content: string): WriteTruncation | null {
  if (!path || !content.trim()) return null;
  const cleanPath = path.trim().split(/[?#]/)[0] ?? '';
  if (/\.html?$/i.test(cleanPath)) return htmlSignal(content);
  if (/\.json$/i.test(cleanPath)) return jsonSignal(content);
  if (JS_TS_EXT.test(cleanPath)) return scriptSignal(content);
  return null;
}


/** 单次写入正文的安全份额：剩余输出空间要留给推理内容与调用外壳，
 *  超过就容易在生成参数流时被 max_tokens 砍断（20KB 写文件缺尾判例）。 */
export const WRITE_OUTPUT_BUDGET_SHARE = 0.6;

/** 混合英文/代码每输出 token 折算的字符数（偏保守：tokenEstimate 实测代码
 *  ~3.3 chars/token、HTML 约 2.7，取 3.0 留余量）。CJK 近似 1 字符/token。 */
const WRITE_MIXED_CHARS_PER_TOKEN = 3.0;
const WRITE_CJK_CHARS_PER_TOKEN = 1.0;

export interface WriteFileOutputLimit {
  /** 本轮单次 write_file 的保守字符上限（英文/代码混合文本）。 */
  limitChars: number;
  /** 同一预算下中文正文的保守字符上限。 */
  cjkChars: number;
}

/** 按本轮输出预算算 write_file 的生成前字符上限。输出预算未知时返回 null
 *  （保留工具定义里的静态缺省措辞）。 */
export function writeFileOutputLimit(outputReserveTokens: number | undefined): WriteFileOutputLimit | null {
  if (!outputReserveTokens || !Number.isFinite(outputReserveTokens) || outputReserveTokens <= 0) return null;
  const safeTokens = Math.max(1, Math.floor(outputReserveTokens * WRITE_OUTPUT_BUDGET_SHARE));
  return {
    limitChars: Math.max(1, Math.floor(safeTokens * WRITE_MIXED_CHARS_PER_TOKEN)),
    cjkChars: Math.max(1, Math.floor(safeTokens * WRITE_CJK_CHARS_PER_TOKEN)),
  };
}

const DEFAULT_WRITE_LIMIT_PHRASE = '~24,000 characters';

/** 把 write_file 静态描述里的 character 上限替换成本轮输出预算对应的值。
 *  描述的其余纪律全保留（不靠改提示词分层来适配模型）。 */
export function writeFileOutputLimitDescription(description: string, outputReserveTokens: number | undefined): string {
  const limit = writeFileOutputLimit(outputReserveTokens);
  if (!limit) return description;
  const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const phrase = `~${grouped(limit.limitChars)} characters of English/code (~${grouped(limit.cjkChars)} CJK characters)`;
  // 命中静态锚点就直接换；若描述被定制过没有锚点，则不硬塞。
  return description.includes(DEFAULT_WRITE_LIMIT_PHRASE)
    ? description.split(DEFAULT_WRITE_LIMIT_PHRASE).join(phrase)
    : description;
}
