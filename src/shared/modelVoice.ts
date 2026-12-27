// src/shared/modelVoice.ts
// Agent 写给模型的运行时通知，有自己的方言：一行、带标签、键值对。
//
// 为什么不让它说人话：这些句子每一轮都会重新回到上下文，唯一的读者是模型。
// 散文里的礼貌语、动机复述、「换个说法再说一遍同一件事」都是纯成本，而键值
// 对把「哪条事实、什么范围、下一步能做什么」压进一次扫描就能解析的形状。
// 面向人的那句话不在这里——界面用 ui/modelNoteLabel 把同一条通知翻成中文/
// 英文（i18n）。两条通道各说各的语言，谁也不将就谁。
//
// 形状（一条通知一行）：
//   [tag] key=value · key=value
//   - tag 只用小写字母与连字符，限定这条通知属于哪个域（reuse / write / parallel）。
//   - 值里不留空格：短语用连字符，并列用逗号——空格会让「一条事实」在扫读时断开。
//   - 字段顺序是**逐域**约定，没有跨域统一顺序：下面词表列的就是各域真实顺序，
//     测试按生产者比对 key 与先后。只保留一条共同意图——先状态/结果，再范围，
//     再原因，最后是模型可执行的动作；reuse 的 reason 实际排在 scope 前，
//     parallel 没有结果类字段，改词表时以词表为准，不要按这句伞式描述推。
//
// 词表（模型读到的字段名，界面按同名 key 取文案参数，改名前先想清楚两边）：
//   reuse    executed · reason · scope · workspace_changed · next
//   write    path [· path_encoding] · chars · kb · kind [· previous_chars · shrink]
//            · cost · next；kind=verify-script 为 path/chars/kb/kind/next，
//            kind=truncated 为 path/chars/kb/kind/signal/next
//   parallel main_writes · main_bytes · delegations · cost · action · if_split · if_coupled
//
// 值来自不可控输入时（如用户传的 path）生产端必须先编码成无空白形态，不能指望
// 这里静默改写：writeFeedback 的 path_encoding 就是这条规矩的判例。
//
// 这条通道只装「运行期事实」。人格、语气与做事方式仍在提示词层，不改。
//
// 结构化传递（2026-12-08 P2）：通知不再只以字符串形式躺在工具结果里让界面
// 逐行扫描。生产者可以产出 ModelNote（tag + 有序字段 + audience），随
// ToolResult.notes / ModelNote 事件传给消费者；界面按结构渲染，正文零扫描。
// 这样既不会误吞「恰好长得像通知」的真实工具输出，也不会把同一个域的字段
// 顺序/名字在不同消费者那里重新解释一遍。

/** 值里出现空白会破坏「一条事实一个词」的形状，作者在源码里就该避免。 */
const FORBIDDEN_VALUE = /\s/;

/** 该通知是否该出现在人类界面。'model' = 纯模型私语，界面即使收到也忽略。 */
export type NoteAudience = 'user' | 'model';

/**
 * 一条模型侧通知的结构化形态。`raw` 是写进模型上下文的那一行；`fields` 保留
 * 生产顺序，供界面按 key 取文案参数（不重新解析字符串）。
 */
export interface ModelNote {
  tag: string;
  fields: ReadonlyArray<readonly [string, string]>;
  raw: string;
  audience: NoteAudience;
}

/**
 * 组一条结构化模型侧通知。字段值必须无空白：需要短语就用连字符，需要并列就用
 * 逗号。这里不自动改写值——静默替换会让「动作」这类精确词汇在传输中变形。
 */
export function buildModelNote(
  tag: string,
  fields: ReadonlyArray<readonly [string, string]>,
  audience: NoteAudience = 'user',
): ModelNote {
  if (!/^[a-z][a-z0-9-]*$/.test(tag)) throw new Error(`modelNote: bad tag "${tag}"`);
  const body = fields.map(([key, value]) => {
    if (FORBIDDEN_VALUE.test(value)) {
      throw new Error(`modelNote: value for "${key}" must not contain whitespace ("${value}")`);
    }
    return `${key}=${value}`;
  }).join(' · ');
  return { tag, fields: fields.map(([key, value]) => [key, value] as const), raw: `[${tag}] ${body}`, audience };
}

/** 组一条通知的模型侧原文（写进 messages 的形态）。 */
export function modelNote(tag: string, fields: ReadonlyArray<readonly [string, string]>): string {
  return buildModelNote(tag, fields).raw;
}

/** 一整行就是一条通知：标签 + 至少一个键值对。 */
const NOTE_LINE = /^\[([a-z][a-z0-9-]*)\] ((?:[^\s=]+=\S+)(?: · [^\s=]+=\S+)*)$/;

/**
 * 只有本仓自己写进去的域才算通知。工具输出里恰好长得像「[info] k=v」的行
 * （编译器、包管理器的日志）不能被当成通知从界面上吞掉——拆解按标签白名单走。
 */
export const MODEL_NOTE_TAGS: ReadonlySet<string> = new Set(['reuse', 'write', 'parallel']);

export function isModelNote(line: string): boolean {
  const match = line.trim().match(NOTE_LINE);
  return match !== null && MODEL_NOTE_TAGS.has(match[1]);
}

/**
 * 把一行原文解析回结构化通知；不是白名单通知就返回 undefined。
 * 只给「手里只有字符串」的旧消费端/测试用；新代码应直接传 ModelNote。
 */
export function parseModelNoteLine(line: string): ModelNote | undefined {
  const match = line.trim().match(NOTE_LINE);
  if (!match || !MODEL_NOTE_TAGS.has(match[1])) return undefined;
  return noteFromMatch(match);
}

/**
 * 旧字符串消费端的兜底：只按词法形状还原，不查白名单。白名单外的域也要能被
 * 翻成一句可辨认的占位（ui/modelNoteLabel 的 UNKNOWN），而不是静默消失——
 * 「绝不静默丢掉一条真实通知」对字符串路径同样成立。
 * isModelNote / splitModelNotes 的过滤口径不变，仍然只认白名单。
 */
export function parseNoteLineShape(line: string): ModelNote | undefined {
  const match = line.trim().match(NOTE_LINE);
  return match ? noteFromMatch(match) : undefined;
}

function noteFromMatch(match: RegExpMatchArray): ModelNote {
  const fields = match[2].split(' · ').map((pair) => {
    const at = pair.indexOf('=');
    return [pair.slice(0, at), pair.slice(at + 1)] as const;
  });
  return { tag: match[1], fields, raw: match[0], audience: 'user' };
}

/**
 * 从一段正文里去掉**尾部**若干条通知原文。只按完整 `raw` 精确匹配、且只在
 * 结尾匹配，因此正文中间恰好长得像通知的真实输出不会被误删（与 splitModelNotes
 * 的按 tag 扫描相反）。
 */
export function stripTrailingNoteLines(text: string, notes: ReadonlyArray<ModelNote>): string {
  let out = text;
  for (const note of [...notes].reverse()) {
    const trimmed = out.replace(/\s+$/, '');
    if (trimmed.endsWith(note.raw)) out = trimmed.slice(0, -note.raw.length);
  }
  return out.replace(/\s+$/, '');
}

/**
 * 从一段**已落盘**的工具结果里去掉尾部若干条通知原文（回放路径用）。
 *
 * 与 stripTrailingNoteLines 的区别：回放时手里只有字符串、没有生产端给的
 * ModelNote，所以按词法形态认。仍然只在结尾连续匹配，正文中间同形行保留。
 * 没有这一层，落盘转录里的 `[reuse] executed=false · …` 会在会话回放时直接
 * 漏到人眼前——模型方言只该存在于模型上下文里。
 */
export function stripTrailingModelNotes(text: string): string {
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end -= 1;
  const before = end;
  while (end > 0 && isModelNote(lines[end - 1])) end -= 1;
  if (end === before) return text;
  return lines.slice(0, end).join('\n').replace(/\s+$/, '');
}

/** 取一条通知里的某个字段（界面侧按 reason/kind 挑文案用）。 */
export function modelNoteField(note: string, key: string): string | undefined {
  const match = note.match(new RegExp(`(?:^| · )${key}=([^ ·]+)`));
  return match?.[1];
}

/** 结构化通知的取字段版本（不重新拼正则）。 */
export function noteField(note: ModelNote, key: string): string | undefined {
  return note.fields.find(([k]) => k === key)?.[1];
}

/**
 * 把工具结果正文拆成「给人看的正文」与「给模型的通知」。
 *
 * @deprecated 界面不应再扫描正文猜通知（真实工具输出可能恰好同形）。新代码用
 * `ModelNote` + `ToolResult.notes`；此函数仅为旧测试与回放兼容保留。
 */
export function splitModelNotes(text: string): { body: string; notes: string[] } {
  if (!text.includes('[')) return { body: text, notes: [] };
  const kept: string[] = [];
  const notes: string[] = [];
  for (const line of text.split('\n')) {
    if (isModelNote(line)) notes.push(line.trim());
    else kept.push(line);
  }
  // 通知原来与正文之间隔着空行；拆走后不让正文尾部留下多余空行。
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  return { body: kept.join('\n'), notes };
}
