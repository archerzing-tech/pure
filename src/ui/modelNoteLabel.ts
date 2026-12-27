// src/ui/modelNoteLabel.ts
// 模型侧通知的界面译文。
//
// 引擎写进工具结果的通知是给模型看的方言（见 shared/modelVoice）：一行键值，
// 没有称呼与解释。界面上不能原样展示那串字段——读者是人，要的是「这条结果
// 为什么和上次一样」「这次写入贵在哪」。所以这里按 tag 把它翻回一句人话；
// 翻不出来也用一句泛提示占位，绝不把模型方言漏到卡片上，也绝不静默丢掉一条
// 真实通知。
//
// 2026-12-08 P2：输入可以是结构化 ModelNote（新路径，ToolResult.notes /
// ModelNote 事件），也可以是一行原文（回放/旧测试）；两条路径都先归一成
// ModelNote，字段只按 key 取，不重新解释顺序。
//
// 2026-12-09 注册表：`RENDERERS` 是「tag → 一句人话」的唯一事实。新增域时
// TypeScript 不会拦（tag 是运行期字符串），所以由测试按 MODEL_NOTE_TAGS
// 逐一断言有渲染器——漏接会在测试里先红，而不是用户看到一句空文案。

import { t } from '../shared/i18n';
import { noteField, parseModelNoteLine, parseNoteLineShape, type ModelNote } from '../shared/modelVoice';

type FieldReader = (key: string) => string | undefined;
type NoteRenderer = (field: FieldReader) => string;

interface Label {
  /** i18n key；缺失时 runtime 回落到 `fallback`。 */
  key: string;
  fallback: string;
}

/** 按判别字段（reason / kind）挑文案；没命中的走调用方给的兜底。 */
function labelOf(table: Record<string, Label>, id: string | undefined, fallback: Label): string {
  const hit = id ? table[id] : undefined;
  const chosen = hit ?? fallback;
  return t(chosen.key, chosen.fallback);
}

function fill(template: string, values: Record<string, string>): string {
  let out = template;
  for (const [name, value] of Object.entries(values)) out = out.replaceAll(`{${name}}`, value);
  return out;
}

/** 路径在模型方言里可能做过空白 percent 编码；人话界面还原成可读路径。 */
function humanPath(raw: string | undefined): string {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const REUSE: Record<string, Label> = {
  'identical-call': { key: 'toolNote.reuse.identical', fallback: '⟳ 同参复用：与上一条调用完全相同，没有真执行' },
  'ran-this-turn': { key: 'toolNote.reuse.turn', fallback: '⟳ 同参复用：本回合已成功跑过、工作区没再变，直接沿用结果' },
  'ran-earlier-turn': { key: 'toolNote.reuse.session', fallback: '⟳ 同参复用：上一回合跑过、工作区没再变，直接沿用结果' },
  'read-this-turn': { key: 'toolNote.reuse.read', fallback: '⟳ 同参复用：这份内容本回合刚读过、工作区没再变，没有重读' },
  'whole-file-read-this-turn': { key: 'toolNote.reuse.wholeread', fallback: '⟳ 整文件复用：同一文件本回合已整读过，没有再读第二遍' },
};
const REUSE_FALLBACK: Label = { key: 'toolNote.reuse.other', fallback: '⟳ 复用：这条结果沿用了之前的输出，没有真执行' };

const WRITE_FIRST: Label = {
  key: 'toolNote.write.first',
  fallback: '✎ 大写入：{path}（{kb}）。正文会留在转录里、每轮重读——独立模块可并行写，长文用 append 分段',
};
const WRITE_REWRITE: Label = {
  key: 'toolNote.write.rewrite',
  fallback: '✎ 整篇重写：{path} 之前已有内容，这次又整份重写（{kb}）——局部改动用 edit_file，续写用 append',
};
const WRITE_VERIFY: Label = {
  key: 'toolNote.write.verifyScript',
  fallback: '✎ 验证脚本偏大：{path}（{kb}）——验证脚本只需覆盖被测行为，收敛 stub、去掉无关仿真',
};
const WRITE_TRUNCATED: Label = {
  key: 'toolNote.write.truncated',
  fallback: '⚠ 写入可能缺尾：{path}（{kb}，{signal}）——先 append 缺失尾部或整份重写，再验证',
};
const WRITE_OTHER: Label = { key: 'toolNote.write.other', fallback: '✎ 写入提示：{path}（{kb}）' };

const PARALLEL: Label = {
  key: 'toolNote.parallel',
  fallback: '⇢ 已直写 {files} 个文件（约 {bytes}）、零委派：剩余工作如果互不耦合，可以并行拆出去',
};

const UNKNOWN: Label = { key: 'toolNote.unknown', fallback: 'ⓘ 系统提示（{tag}，详情省略）' };

/**
 * tag → 渲染器。每个白名单域一条；新增域时同步加一行（并在 i18n 补文案）。
 * 渲染器只做「取字段 → 选模板 → 填占位」，不做判定，也不改写事实。
 */
const RENDERERS: Record<string, NoteRenderer> = {
  reuse: (field) => labelOf(REUSE, field('reason'), REUSE_FALLBACK),
  write: (field) => {
    const template = labelOf(
      {
        first: WRITE_FIRST,
        rewrite: WRITE_REWRITE,
        'verify-script': WRITE_VERIFY,
        truncated: WRITE_TRUNCATED,
      },
      field('kind'),
      WRITE_OTHER,
    );
    return fill(template, {
      path: humanPath(field('path')),
      kb: field('kb') ?? '',
      signal: field('signal') ?? '',
    });
  },
  parallel: (field) => fill(t(PARALLEL.key, PARALLEL.fallback), {
    files: field('main_writes') ?? '?',
    bytes: field('main_bytes') ?? '?',
  }),
};

/** 有专属译文的 tag（测试据此核对 MODEL_NOTE_TAGS 是否漏接）。 */
export const LABELED_NOTE_TAGS: readonly string[] = Object.keys(RENDERERS);

/** 一条通知对应的一句界面文案；纯模型私语或无法识别时返回空串。 */
export function describeModelNote(note: ModelNote | string): string {
  // 字符串路径：先按白名单还原，白名单外只认形状——新域/旧档也要出一句
  // 「系统提示（tag，详情省略）」，不能静默吞掉。
  const parsed = typeof note === 'string'
    ? parseModelNoteLine(note) ?? parseNoteLineShape(note)
    : note;
  if (!parsed) return '';
  // audience='model' 是明确的「只给模型看」：界面即使收到也保持安静。
  if (parsed.audience === 'model') return '';
  const field: FieldReader = (key) => noteField(parsed, key);

  const render = RENDERERS[parsed.tag];
  if (render) return render(field);
  // 白名单外的 tag（未来新增域或旧版本）：给一句可辨认的占位，不静默丢弃。
  return fill(t(UNKNOWN.key, UNKNOWN.fallback), { tag: parsed.tag });
}
