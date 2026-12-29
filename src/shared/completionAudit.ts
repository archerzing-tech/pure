// src/shared/completionAudit.ts
// 落定完整性核查（阶段 3，2026-12-11）。
//
// 真机复跑里出现过两种相反的病：做项目时提前收尾（报告进度就停），和纯问答
// 时被硬推去动手。这两件事都不是提示词能解决的——「完成」是模型的自述，不是
// 可观测事实；而「请求是不是动手类」是可以从用户原话机械判定的。
//
// 这里只做两件确定性判断：
//   · 请求像不像动手类（动词面 + 问句面，纯问答零触发）；
//   · 这一轮到底有没有做成任何一次改变（由调用方按真实工具结果记账）。
// 两边都成立、模型却只交了文字，就注入一条内部提醒让它回到动手路径；配额
// 与 continueGuard 同账（引擎侧 MAX_GUARD_CONTINUES=3），不会无限重入。

import { hostEnv } from './hostEnv';
import { stripUserTurnContext } from './promptLayers';

/** 回退开关：`PURE_COMPLETION_AUDIT=0`（与验收即停/无进展同款，便于同码 A/B）。 */
export function completionAuditEnabled(): boolean {
  return hostEnv() === undefined || hostEnv()?.PURE_COMPLETION_AUDIT !== '0';
}

/**
 * 中文动作词：按「动词在前、宾语在后」的常见形态收。刻意不收「测试」「跑」
 * 之外的纯名词（「测试挂了」不是动手请求），也不收「看」「查」这类只读动作
 * ——只读在引擎里本来就不算改变世界，用它判定会制造假阳性。
 */
const ZH_ACTION_VERBS = [
  '修复', '修改', '改写', '改掉', '改成', '改造', '改进', '重构', '重写', '重命名',
  '实现', '新增', '添加', '加入', '删除', '删掉', '移除', '去掉', '替换',
  '创建', '新建', '生成', '搭建', '写一个', '写个', '写一份', '做成', '做一个', '做个',
  '安装', '部署', '升级', '迁移', '更新', '打包', '导出', '接入', '配置', '优化',
  '提交', '推送', '运行', '跑一下', '跑一遍', '执行', '编译', '构建', '联调',
  '帮我改', '帮我做', '帮我写', '帮我加', '帮我修', '给我写', '给我做',
];

/** 英文动作词：必须整词命中（避免 address 里的 add）。 */
const EN_ACTION_VERBS = [
  'fix', 'fixes', 'fixing', 'add', 'adds', 'implement', 'implements', 'refactor',
  'rename', 'create', 'write', 'build', 'install', 'deploy', 'migrate', 'update',
  'remove', 'delete', 'upgrade', 'generate', 'export', 'integrate', 'configure',
  'optimize', 'bump', 'patch', 'revert', 'commit', 'push',
];
const EN_VERB_RE = new RegExp(`\\b(?:${EN_ACTION_VERBS.join('|')})\\b`, 'i');

/**
 * 请求是不是「要我去改/做点什么」。命中文档里的动作词即算；纯问句（以问号
 * 收尾且没有任何动作词）不算——那是问答，不该被推去写文件。
 * 代码块先摘掉：里面的 `add(...)` 之类不代表用户要动手。
 */
/** 明确的托付口吻：带它时即使以问号收尾也是动手请求（「能帮我改一下吗？」）。 */
const ZH_REQUEST_HINTS = ['帮我', '给我', '麻烦', '请你', '请帮'];

export function looksLikeActionRequest(prompt: string): boolean {
  // 宿主交给引擎的是装配后的 user 文本（`<task_context>` 里塞着记忆、语言、
  // 工作流指令）。判形必须只看用户原话，否则「什么是一个纯函数？」会因上下文
  // 块里的 tool 名/动词被当成施工请求（2026-12-11 CLI 冒烟判例：纯问答跑成
  // turn 4）。剥离顺序：上下文块 → 代码块。
  const text = stripUserTurnContext(prompt).replace(/```[\s\S]*?```/g, ' ').trim();
  if (!text) return false;
  const hasVerb = ZH_ACTION_VERBS.some((verb) => text.includes(verb)) || EN_VERB_RE.test(text);
  if (!hasVerb) return false;
  // 问句面收一收：「为什么 build 失败了？」「can you explain why the build
  // fails?」含动作词但都是问答，不该被推去动手。真正的托付口吻（帮我/请/…）
  // 或者没有疑问词时才放行。
  const asksQuestion = /[?？]\s*$/.test(text);
  const interrogative = /(?:为什么|什么是|怎么|怎样|如何|是否|哪些|哪个|解释|说明)/.test(text)
    || /\b(?:why|what|how|when|where|which|who|explain|mean)\b/i.test(text);
  if (asksQuestion && interrogative
    && !ZH_REQUEST_HINTS.some((hint) => text.includes(hint))) {
    return false;
  }
  // 单纯的 yes/no 托付问句（「能帮我改一下吗？」「could you fix X?」）保留为动手。
  return true;
}

/**
 * 只读验证类请求（2026-12-25 复测）：用户明确说「只读」「不要修改」或「only run」
 * 时，完成标准是命令真跑过 + 结果说话，不是改工作区。落定核查要求「必须有改变」
 * 会逼模型改命令绕复用或硬凑一次写入（判例：第 7 轮只读跑测试被 completion_audit
 * 逼成 `&& echo BOTH_PASSED` 重跑，多花 16s / 13.3 万 prompt token，终态回复重复
 * 两次）。命中时跳过落定核查，让只读结论直接收尾。
 */
/**
 * 只读否决必须点到「文件/代码/工作区/项目」这类整体对象（2026-12-26 探针）：
 * 裸的「不要写」「别改」经常只是限定一个子句——「不要写注释」是代码风格要求，
 * 「不要修改测试，只改实现」整句仍是施工请求。旧表只要词面命中就判只读，会让
 * 落定核查被跳过，正好把「提前收尾」放回来。
 */
const READ_ONLY_OBJECT = '(?:任何)?(?:文件|代码|工作区|项目)';
/** 整句就是一句否决（「不要修改。」）：没有宾语也是明确只读。 */
const WHOLE_SENTENCE_NEGATION = /(?:^|[。.!！?？;；\s])(?:请|麻烦)?(?:不要|别)\s*(?:修改|改动|编辑|改|写|动)\s*(?:任何东西|任何文件)?[。.!！?？]?$/;

const READ_ONLY_REQUEST_PATTERNS = [
  /只读/,
  new RegExp(`(?:不要|别|无需|不用|不能)(?:修改|改动|编辑|改|写|动)${READ_ONLY_OBJECT}`),
  /不改(?:任何)?(?:文件|代码|工作区|项目)/,
  /仅(?:运行|执行|检查|查看|测试)/,
  /只(?:运行|执行|检查|查看|跑)(?:测试|一下|一遍)?/,
  // 命令保真约束（2026-12-26 真机判例）：用户要求「只执行一条命令，不要改写」
  // 是只读执行意图，不是让模型改文件；不能被「改写」里的动作字误判成施工请求。
  /原样(?:执行|运行)/,
  /(?:不要|别|请勿|无需|不用)\s*(?:改写|篡改)\s*(?:这?条|该|上述|原)?\s*(?:命令|指令|命令行)/,
  /(?:不要|别|请勿)\s*(?:改写|篡改)(?=[，,。.！!；;：:\s]|$)/,
  /\bread[\s-]?only\b/i,
  /\b(?:only|just)\s+(?:run|execute|check|read|inspect)\b/i,
  /\b(?:do\s+not|don'?t)\s+(?:rewrite|modify|change)\s+(?:the\s+|this\s+)?command\b/i,
  /\b(?:run|execute)\s+(?:this|the)\s+command\s+(?:verbatim|as[- ]is|exactly|unchanged)\b/i,
  // 英文同款：negation 后面跟的宾语必须是整体对象；「do not modify tests, but fix …」
  // 的宾语是 tests，不是整体只读，不命中。
  /\b(?:do\s+not|don'?t|without)\s+(?:modify|modifying|change|changing|edit|editing|write|writing)\s+(?:any\s+)?(?:files?|code|the\s+code|the\s+workspace|the\s+project|anything|changes?)\b/i,
  /\bno\s+(?:changes?|edits?|modifications?)\b/i,
];

/** 命令保真短语：只约束「怎么执行命令」，不表示要改工作区——判残留施工
 *  动作前先剥掉，否则「不要改写」的「改」会把只读请求误判回施工。 */
const COMMAND_FIDELITY_PATTERNS = [
  /(?:不要|别|请勿|无需|不用)\s*(?:改写|篡改|修改|更改|改动|重写)\s*(?:这?条|该|上述|刚才的|原)?\s*(?:命令|指令|命令行)/g,
  /(?:原样|照原样|一字不改地?)\s*(?:执行|运行|跑)/g,
  /(?:不要|别|请勿|无需|不用)\s*(?:改写|篡改)(?=[，,。.！!；;：:\s]|$)/g,
  /\b(?:do\s+not|don'?t)\s+(?:rewrite|modify|change)\s+(?:the\s+|this\s+)?command\b/gi,
  /\b(?:run|execute)\s+(?:this|the)\s+command\s+(?:verbatim|as[- ]is|exactly|unchanged)\b/gi,
];

/** 只读片段挖掉后，剩余文本里仍出现这些施工动作词 → 整句还有其它动手诉求
 *  （「不要改代码，帮我写个新文件」「只运行测试，把失败修了」曾被单向只读
 *  正则放过，跳过落定核查）。运行/执行/跑/检查/查看本身是只读验证，不算。 */
const ZH_WRITE_ACTION_RE = /(?:修|改|写|删|加|建|造|做|弄|补|替换|移动|重命名|重构|优化|生成|安装|配置|部署|提交|推送|升级|更新|打包|导出|接入|联调|实现|处理|解决)/;

function stripReadOnlyPhrases(text: string): string {
  let out = text;
  for (const re of READ_ONLY_REQUEST_PATTERNS) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    out = out.replace(g, ' ');
  }
  for (const g of COMMAND_FIDELITY_PATTERNS) out = out.replace(g, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

export function isReadOnlyRequest(prompt: string): boolean {
  const text = stripUserTurnContext(prompt).replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (WHOLE_SENTENCE_NEGATION.test(text)) return true;
  if (!READ_ONLY_REQUEST_PATTERNS.some((re) => re.test(text))) return false;
  // 只读片段之外还有施工动作 → 不是纯只读请求，落定核查照常工作。
  const residual = stripReadOnlyPhrases(text);
  if (ZH_WRITE_ACTION_RE.test(residual) || EN_VERB_RE.test(residual)) return false;
  return true;
}

/** 只读工具效果兜底（2026-12-26 继续优化）：请求若不要求改工作区，且实际
 *  执行的只有只读命令/读文件，即使措辞没命中只读表也跳过落定核查。
 *  这里只收会改变工作区或产物的施工动词，不收「运行/执行/跑/查看」这类
 *  只读动作。 */
const ZH_MUTATION_VERBS = ZH_ACTION_VERBS.filter((verb) =>
  !['运行', '跑一下', '跑一遍', '执行'].includes(verb));

export function looksLikeWorkspaceMutationRequest(prompt: string): boolean {
  const text = stripUserTurnContext(prompt).replace(/```[\s\S]*?```/g, ' ').trim();
  if (!text) return false;
  const residual = stripReadOnlyPhrases(text);
  if (ZH_MUTATION_VERBS.some((verb) => residual.includes(verb))) return true;
  return EN_VERB_RE.test(residual);
}

/** 落定核查的提醒正文：只摆事实与出路，不替模型判任务是否完成。 */
export function renderCompletionAuditNudge(): string {
  return `<completion_audit>
This request asked for work to be done, but this run made no successful change to the workspace — no file was written or edited, no command that changes anything was executed. Ending with text alone is not a delivery here.
If this was actually just a question or a read-only check, say so plainly and answer it — do not invent a change just to satisfy this reminder. Otherwise do the work now: make the change with the right tools, then report what changed and what you verified. Do not re-read files you already read this session.
</completion_audit>`;
}
