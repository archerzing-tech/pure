// src/shared/writeFeedback.ts
// 写入的即时反馈（2026-11-23）：用户的体感是「同一个任务里反复出现 1.2 万字符
// 的写入」。查过现有机制：write_file 描述里写了「超过 ~5k 默认拆」，但那是
// 常驻提示词里的一行，模型在动手那一刻手里没有成本信号；parallelNudge 要累计
// 到 24KB 才说话，而且只在回合中段注入一次——等它开口，整份正文已经重新生成
// 完了。GUI 的「正在消化 write_file 的结果（1.2 万字符）」是写完之后等下一轮
// 的等待卡，同样不在决策点上。
//
// 这一层把成本事实放到工具结果里：模型下一次看到这行时，同一回合的下一步还没
// 发生。只给事实与可选动作，不替模型决定该不该拆（决策边界：机制只做感知）。
// 三种形状分开说，因为它们该做的事不同：
//   · 首次大写入   —— 提示这是一个「整份正文进转录」的形状，下次怎么切;
//   · 同路径重写   —— 磁盘上已经有这份内容，第二次生成是纯白烧，改用 edit_file;
//   · append 分段  —— 这是被鼓励的形态，不提醒，只记账（便于后续重写判定）。
// 每条路径每个回合至多两条（首次 + 重写各一），避免长任务里逐次刷屏。
// shared 层不碰存储、不读 i18n（parallelNudge / providerSelfHeal 同构）。

import { buildModelNote, type ModelNote } from './modelVoice';
import { isVerificationScriptPath } from './verificationHygiene';
import { detectTruncatedWrite } from './writeTruncation';

/** 单次 write_file 正文到这个体量才提醒（≈ 一篇长文档或一个中等模块）。 */
export const LARGE_WRITE_CHARS = 6_000;

/** 同路径再次整写时，正文超过这个量才算「重写」——几百字符的补丁不值得拦。 */
export const REWRITE_MIN_CHARS = 1_200;

/** 验证脚本超过这个体量就提示精简（2026-12-26 backlog 1）：验证脚本本该只
 *  覆盖要测的行为，几千行 stub 本身会变成第二份产品代码。 */
export const VERIFICATION_SCRIPT_LARGE_CHARS = 8_000;
/** 验证脚本逼近主产物体量的判据：主产物至少 6KB，脚本 ≥4KB 且 ≥主产物一半。 */
const VERIFICATION_PRODUCT_MIN_CHARS = 6_000;
const VERIFICATION_SCRIPT_MIN_FOR_RATIO = 4_000;

/** 验证脚本是否过大：绝对阈值优先，其次看是否逼近本次会话写入的最大主产物。 */
export function verificationScriptOversized(chars: number, largestProductChars: number): boolean {
  if (chars >= VERIFICATION_SCRIPT_LARGE_CHARS) return true;
  return largestProductChars >= VERIFICATION_PRODUCT_MIN_CHARS
    && chars >= VERIFICATION_SCRIPT_MIN_FOR_RATIO
    && chars >= largestProductChars * 0.5;
}

/** 回退开关：`PURE_WRITE_FEEDBACK=0`（与验收即停/无进展同款，便于同码 A/B）。 */
export function writeFeedbackEnabled(): boolean {
  return typeof process === 'undefined' || process.env?.PURE_WRITE_FEEDBACK !== '0';
}

export interface WriteCallFacts {
  toolName: string;
  /** 参数：已解析对象或原始 JSON 字符串（宿主两种都有）。 */
  args?: Record<string, unknown> | string | undefined;
  success: boolean;
}

export interface WriteFeedbackWatch {
  /**
   * 记一笔写入结果。返回非空即调用方应把它附加到该工具结果之后（模型在同一
   * 配对结果里读到，不占额外一轮）。
   */
  note(facts: WriteCallFacts): string;
  /**
   * 结构版本：同 `note`，但保留 tag/字段/audience，供界面直接渲染而不解析字符串。
   * 无提醒时返回 null。
   */
  noteModel(facts: WriteCallFacts): ModelNote | null;
  /** 会话边界清场（新会话/换工作区）。 */
  reset(): void;
}

interface PathRecord {
  /** 本会话累计写入字符（append 也计入，重写判定要看「已经给过多少」）。 */
  chars: number;
  /** 该路径的整写次数（append 不计）。 */
  writes: number;
}

function baseName(toolName: string): string {
  return toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
}

function asRecord(args: WriteCallFacts['args']): Record<string, unknown> | null {
  if (!args) return null;
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return args;
}

// 数值带单位但不带空格：模型侧通知的值里不能有空白（见 shared/modelVoice）。
function kb(n: number): string {
  return `${Math.round(n / 100) / 10}KB`;
}

/**
 * path 来自用户参数，可能带空格；而方言的值不许有空白，直接交给 modelNote
 * 会抛错，把整个工具结果装配（乃至整回合）带崩。只把空白字符 percent 编码，
 * 斜杠/扩展名保持原样，并用 path_encoding 显式声明，模型按 URL 解码即可还原
 * 真实路径——不静默替换成别的字符串（shared/modelVoice 的约束）。
 */
function pathFields(path: string): Array<readonly [string, string]> {
  const encoded = path.replace(/\s/g, (ch) => encodeURIComponent(ch));
  const fields: Array<readonly [string, string]> = [['path', encoded]];
  if (encoded !== path) fields.push(['path_encoding', 'ws-percent']);
  return fields;
}

/**
 * 这次调用会写进多少字符（正文体量）。宿主可在执行前用它显示/记录成本；
 * 非写工具、append 分段、参数缺失都返回 0。
 */
export function writeVolumeChars(toolName: string, args: WriteCallFacts['args']): number {
  if (baseName(toolName) !== 'write_file') return 0;
  const record = asRecord(args);
  if (!record || record.append === true) return 0;
  return typeof record.content === 'string' ? record.content.length : 0;
}

let runSharedWatch: WriteFeedbackWatch | null = null;

/**
 * 跨 run 的共享账本（2026-11-26 文档修订判例）：文档的「生成」与「修订」
 * 几乎总是分处两个 run（用户看到结果后才提修订），per-run 实例在这个场景
 * 下让重写提示结构性缺席——修订 run 的写入成了新实例的「首次写入」。路径
 * 维度的记账跨 run 累积正是「同一路径反复整写」的真信号；会话边界仍可用
 * reset() 收窄。engine 每次改为取这个单例。
 */
export function getWriteFeedbackWatch(): WriteFeedbackWatch {
  return (runSharedWatch ??= createWriteFeedbackWatch());
}

export function createWriteFeedbackWatch(): WriteFeedbackWatch {
  const seen = new Map<string, PathRecord>();
  const announced = new Set<string>();
  // 本次会话写过的最大主产物体量（不含验证脚本），用来判验证脚本是否逼近主产物。
  let largestProductChars = 0;

  const noteModel = (facts: WriteCallFacts): ModelNote | null => {
    if (!facts.success) return null;
    const tool = baseName(facts.toolName);
    if (tool !== 'write_file' && tool !== 'edit_file') return null;

    const record = asRecord(facts.args);
    if (!record) return null;
    const path = typeof record.path === 'string' ? record.path : '';
    if (!path) return null;

    // edit_file 也能把验证脚本越改越大（2026-12-27 复测第 3 轮判例：verify.mjs
    // 从 6.9KB 经多次 edit 长到 8.9KB，只监听 write_file 时体量提示整轮缺席）。
    // 没有精确字节数就用 oldString/newString 差值累计；脚本通常是本会话先
    // write_file 建的，基线已在 seen 里。
    if (tool === 'edit_file') {
      if (!isVerificationScriptPath(path)) return null;
      const oldText = typeof record.oldString === 'string' ? record.oldString : '';
      const newText = typeof record.newString === 'string' ? record.newString : '';
      const entry = seen.get(path) ?? { chars: 0, writes: 0 };
      seen.set(path, entry);
      entry.chars = Math.max(0, entry.chars + newText.length - oldText.length);
      if (verificationScriptOversized(entry.chars, largestProductChars)) {
        const key = `verify:${path}`;
        if (!announced.has(key)) {
          announced.add(key);
          return buildModelNote('write', [
            ...pathFields(path),
            ['chars', String(entry.chars)],
            ['kb', kb(entry.chars)],
            ['kind', 'verify-script'],
            ['next', 'keep-the-verification-script-minimal-to-the-behavior-under-test'],
          ]);
        }
      }
      return null;
    }

    const content = typeof record.content === 'string' ? record.content : '';
    const isAppend = record.append === true;

    const entry = seen.get(path) ?? { chars: 0, writes: 0 };
    seen.set(path, entry);

    if (isAppend) {
      // 分段续写是被鼓励的形状：只记账，不说话（结果里已有 file now 锚点）。
      entry.chars += content.length;
      return null;
    }

    const firstWrite = entry.writes === 0;
    const previousChars = entry.chars;
    entry.chars += content.length;
    entry.writes += 1;

    const verifyScript = isVerificationScriptPath(path);
    if (!verifyScript) largestProductChars = Math.max(largestProductChars, content.length);

    // 截断启发式（2026-12-26 backlog 2）：内容呈明显缺尾时，体量成本先让位给
    // 「先补完再谈优化」，否则模型可能带着半截文件继续往下走。
    const truncated = detectTruncatedWrite(path, content);
    if (truncated) {
      return buildModelNote('write', [
        ...pathFields(path),
        ['chars', String(content.length)],
        ['kb', kb(content.length)],
        ['kind', 'truncated'],
        ['signal', truncated.signal],
        ['next', 'append-the-missing-tail-or-re-emit-the-complete-file-before-verifying'],
      ]);
    }

    // 验证脚本体积反馈（2026-12-26 backlog 1）：过大的验证脚本本身会变成第二份
    // 产品代码，且每轮重读；给体量事实，建议收敛到被测行为本身。
    if (verifyScript && verificationScriptOversized(content.length, largestProductChars)) {
      const key = `verify:${path}`;
      if (!announced.has(key)) {
        announced.add(key);
        return buildModelNote('write', [
          ...pathFields(path),
          ['chars', String(content.length)],
          ['kb', kb(content.length)],
          ['kind', 'verify-script'],
          ['next', 'keep-the-verification-script-minimal-to-the-behavior-under-test'],
        ]);
      }
    }

    if (firstWrite) {
      // 首次提示只管「大写入」：几百到几千字符的首次写入不值得讲拆分形状。
      if (content.length < LARGE_WRITE_CHARS) return null;
      const key = `first:${path}`;
      if (announced.has(key)) return null;
      announced.add(key);
      // 模型侧方言（见 shared/modelVoice）：体量、代价与下一个动作各一个字段。
      return buildModelNote('write', [
        ...pathFields(path),
        ['chars', String(content.length)],
        ['kb', kb(content.length)],
        ['kind', 'first'],
        ['cost', 'body-stays-in-transcript-every-round'],
        ['next', 'independent-files:parallel-batch,large-file:append-chunks,edits:edit_file'],
      ]);
    }

    // 同路径再整写：判据只看「文件里是否已有内容」（REWRITE_MIN_CHARS），与本次
    // 体量解耦——2026-11-26 判例：旧实现把这条挂在 LARGE_WRITE_CHARS(6k) 的早退
    // 之后，1.2k–6k 之间的中等文档（设计文档/说明页的典型体量）重写时模型一条
    // 成本信号都收不到，于是「简化文档」直接整篇重写且毫无提示。
    // 本次体量也要过 REWRITE_MIN_CHARS，避免几百字符的小补丁被判成重写。
    if (previousChars >= REWRITE_MIN_CHARS && content.length >= REWRITE_MIN_CHARS) {
      const key = `rewrite:${path}`;
      if (announced.has(key)) return null;
      announced.add(key);
      return buildModelNote('write', [
        ...pathFields(path),
        ['chars', String(content.length)],
        ['kb', kb(content.length)],
        ['kind', 'rewrite'],
        ['previous_chars', String(previousChars)],
        ['shrink', content.length < previousChars ? 'true' : 'false'],
        ['next', 'changed-regions:edit_file,end:append-chunks'],
      ]);
    }

    return null;
  };

  return {
    note(facts: WriteCallFacts): string {
      return noteModel(facts)?.raw ?? '';
    },
    noteModel,
    reset(): void {
      seen.clear();
      announced.clear();
      largestProductChars = 0;
    },
  };
}
