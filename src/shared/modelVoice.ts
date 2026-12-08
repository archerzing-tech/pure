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
//   - 字段顺序固定：先结果（result / ok），再范围（scope），再原因（reason），
//     最后是模型可执行的动作（next / if_stale），让同一域的句子形状一致。
//
// 这条通道只装「运行期事实」。人格、语气与做事方式仍在提示词层，不改。

/** 值里出现空白会破坏「一条事实一个词」的形状，作者在源码里就该避免。 */
const FORBIDDEN_VALUE = /\s/;

/**
 * 组一条模型侧通知。字段值必须无空白：需要短语就用连字符，需要并列就用逗号。
 * 这里不自动改写值——静默替换会让「动作」这类精确词汇在传输中变形。
 */
export function modelNote(tag: string, fields: ReadonlyArray<readonly [string, string]>): string {
  if (!/^[a-z][a-z0-9-]*$/.test(tag)) throw new Error(`modelNote: bad tag "${tag}"`);
  const body = fields.map(([key, value]) => {
    if (FORBIDDEN_VALUE.test(value)) {
      throw new Error(`modelNote: value for "${key}" must not contain whitespace ("${value}")`);
    }
    return `${key}=${value}`;
  }).join(' · ');
  return `[${tag}] ${body}`;
}

/** 一整行就是一条通知：标签 + 至少一个键值对。 */
const NOTE_LINE = /^\[([a-z][a-z0-9-]*)\] [^\s=]+=\S+(?: · [^\s=]+=\S+)*$/;

/**
 * 只有本仓自己写进去的域才算通知。工具输出里恰好长得像「[info] k=v」的行
 * （编译器、包管理器的日志）不能被当成通知从界面上吞掉——拆解按标签白名单走。
 */
export const MODEL_NOTE_TAGS: ReadonlySet<string> = new Set(['reuse', 'write', 'parallel']);

export function isModelNote(line: string): boolean {
  const match = line.trim().match(NOTE_LINE);
  return match !== null && MODEL_NOTE_TAGS.has(match[1]);
}

/** 取一条通知里的某个字段（界面侧按 reason/kind 挑文案用）。 */
export function modelNoteField(note: string, key: string): string | undefined {
  const match = note.match(new RegExp(`(?:^| · )${key}=([^ ·]+)`));
  return match?.[1];
}

/**
 * 把工具结果正文拆成「给人看的正文」与「给模型的通知」。
 * 通知是追加在结果尾部的整行，拆出来之后正文仍是模型当初拿到的同一份输出。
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
