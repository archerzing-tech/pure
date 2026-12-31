// src/shared/contextMode.ts
// 智能上下文切换（2026-12-26）：按这一轮真实要做的事切换上下文档位，而不是
// 每个会话永远背全套编码工具与系统提示词。
//
// 为什么需要两档而不是把全局 prompt 一味砍小：
//   - 简单闲聊（hello / 翻译一句话 / 讲个笑话）不需要工作区、工具 schema、
//     技能索引、记忆与全景环境事实。全量编码上下文光固定成本就约 17–24k
//     token（实测 GUI workspace hello：system ≈6.4k + tools ≈10.9k，provider
//     报 24k），一句 hello 付这个价明显不合理。
//   - 同一个会话可能先 hello、后要做一个项目，再回到一句「谢谢」。档位必须
//     按回合动态切换：轻聊回合只带人物核心与最近对话；任务回合恢复完整
//     agent 能力；再回轻聊时只投影最近文本 + 既有摘要，不丢工作账（宿主
//     原始转录不被截断）。
//   - 任务回合在 1M 窗口上原样重发全量历史同样昂贵：工作档给有效窗口封顶
//     （默认 96k），由 ContextEngine 现有的 L1 工具结果压缩 + L2 摘要 +
//     滑动窗口在有界窗口内滚动，而不是等撞上 85%×1M 才开始压。
//
// 判据全部是纯机械形态（输入文本 / 附件 / 活动计划 / 显式模式），不调模型；
// 不确定时一律偏向 work：误判成 work 只多花一些 token，误判成 chat 会让
// 需要改文件的请求没有工具可用，代价不对称。决策边界：本模块只做宿主手脚
// （把上下文与工具面照实切换），任务本身仍由模型完成。

import { hostEnv } from './hostEnv';
import { estimateTextTokens } from './tokenEstimate';
import { BUILT_IN_TOOL_DEFS } from './toolDefs';
import type { Message } from './types';

export type ContextMode = 'chat' | 'work';

/**
 * 任务档内的工具面档位：full 保留完整工作/编码工具面；live 只给实时问答
 * 真正会用到的联网/交互/呈现工具。天气这类 live-domain / live-question
 * 问题不会读写文件或跑命令，但完整工具 schema（35 个工具约 1.2 万 token）
 * 每次请求都要重发——6 轮问答固定成本就多付 4–5 万 token。
 */
export type ToolProfile = 'full' | 'live';

/** 轻聊回合的有效输入预算上限（含人物 prompt；历史另行投影）。 */
export const CHAT_CONTEXT_BUDGET_TOKENS = 8_000;
/** 任务回合的有效输入预算上限（provider 窗口更大时也不全量重发）。 */
export const WORK_CONTEXT_BUDGET_TOKENS = 96_000;
/** 轻聊回合从历史里投影的最近文本预算（不含轻聊 system prompt）。 */
export const CHAT_HISTORY_BUDGET_TOKENS = 4_000;

export interface ContextModeInput {
  userText: string;
  hasImages?: boolean;
  hasAttachments?: boolean;
  forcedMode?: string;
  /** 当前有未完成的活动计划（计划续跑/审批态）。 */
  activePlan?: boolean;
  /** 承接上一轮的继续/确认/插话重入，必须保留工作上下文。 */
  continuing?: boolean;
  /** 首轮之后的继续词（继续 / continue）需要保留工作能力。 */
  hasHistory?: boolean;
  /** 会话中最近一次任务档回合的档位（不因中途轻聊清零）：任务后的追问不能掉进轻聊。 */
  previousMode?: ContextMode;
}

export interface ContextModeDecision {
  mode: ContextMode;
  reason: string;
  /** 任务档的工具面档位（缺省 full）；live 只保留实时问答工具。 */
  toolProfile?: ToolProfile;
}

/** 实时问答档允许暴露给模型的工具：只覆盖联网查询、向用户追问与呈现指南。 */
export const LIVE_TURN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'web_search',
  'web_fetch',
  'researcher_web',
  'researcher_docs',
  'web_public_api',
  'ask_user',
  'presentation_guide',
]);

export function toolAllowedForProfile(name: string, profile: ToolProfile | undefined): boolean {
  return profile !== 'live' || LIVE_TURN_TOOL_NAMES.has(name);
}

/** 按工具面档位裁剪模型可见工具清单（full 原样返回副本）。
 *  live 档的 web_public_api / researcher_* 在注册表里是 deferred，常驻清单
 *  里根本没有它们——只做 filter 会让白名单变成死配置（2026-12-30 审计）。
 *  这里把缺失的白名单内置工具补在已选工具之后：位置稳定，作为前缀的常驻
 *  工具数组不被改写，provider 前缀缓存不受影响。 */
export function filterToolsForProfile<T extends { name: string }>(
  tools: readonly T[],
  profile: ToolProfile | undefined,
): T[] {
  if (profile !== 'live') return [...tools];
  const selected = tools.filter((tool) => LIVE_TURN_TOOL_NAMES.has(tool.name));
  const present = new Set(selected.map((tool) => tool.name));
  for (const def of BUILT_IN_TOOL_DEFS) {
    if (LIVE_TURN_TOOL_NAMES.has(def.name) && !present.has(def.name)) {
      selected.push(def as unknown as T);
      present.add(def.name);
    }
  }
  return selected;
}

// ── P1-3 判据分层：正则词表降级为兜底 ───────────────────────────────────
// 只有明确的会话态信号（forcedMode / 活动计划 / 插话重入 / 图片 / 附件）与
// 确定性文本形态（继续词 / 代码块 / URL / 路径 / 长描述）直接强制 work；
// 词表判据全部收进 WORK_CUE_RULES 表，按误判成本分三层，只作正则兜底：
//   - action：显式工作动作或产物创建形态，精度最高；
//   - domain：工程/界面/产品/实时领域对象——误判成 work 只多付 token，误判
//     成 chat 会让任务没有工具，按不对称原则仍归兜底 work；
//   - live-domain：明确实时领域词（天气/航班/行情…），轻聊档零工具，必须
//     给联网工具。
// 无领域词的「实时指代 + 疑问」放最后一层（live-question），并排除个人寒暄。
// 纪律：新增一个词/分支必须同时在 replay 里绑定一条回放样本；回放测试校验
// 每条规则都有真实命中且仍判 work 的样本，禁止无证据扩词。
export type WorkCueTier = 'action' | 'domain' | 'live-domain';

export interface WorkCueRule {
  id: string;
  tier: WorkCueTier;
  pattern: RegExp;
  /** 回放集中证明该规则该走 work 的样本 id；新规则必须带至少一个。 */
  replay: readonly string[];
}

/** 注意：表按 action → domain → live-domain 排列，`matchWorkCueRule` 取首个命中。 */
export const WORK_CUE_RULES: readonly WorkCueRule[] = [
  {
    id: 'action-read',
    tier: 'action',
    // 读取 / 查看 / 搜索 / 列举
    pattern: /(?:读取|读一下|读读|查看|打开|列出|搜索|搜一下|搜一搜|搜搜|搜下|查找|找一下|查询|查一下|查一查|查下|遍历|扫描|读取文件|看(?:看|一下|下))/i,
    replay: ['WORK_search_react', 'LIVE_flight_cn'],
  },
  {
    id: 'action-edit',
    tier: 'action',
    // 改动 / 构建 / 运行 / 交付（含口语化的追加/调整/精致化说法：
    // 2026-12-27 四轮复测第 3 轮「再加一个关卡系统…界面上显示当前关卡」
    // 因缺这些词被误判成轻聊，整轮没有工具可用）
    pattern: /(?:修改|改动|改一?下|改成|换成|修复|修正|删除|移除|新增|添加|增加|追加|扩展|扩充|升级|调整|美化|优化|重做|重写|补上?|去掉|创建|新建|编写?|编辑|保存|写入|重命名|移动|复制|替换|重构|实现|迁移|搭建|开发|部署|启动|停止|重启|运行|执行|测试|构建|编译|安装|卸载|下载|上传|提交|推送|拉取|合并|发布|打包|调试|排查|诊断|再加|加上|加一?[个套项种块])/i,
    replay: ['WORK_fix_login', 'WORK_level_append', 'WORK_add_rank', 'WORK_change_button_color'],
  },
  {
    id: 'shape-create',
    tier: 'action',
    // 工程/视觉创作形态（写/做/生成/画 + 产物名词）
    pattern: /(?:(?:写|做|创[建作]|生成|开发|搭[建载]|制作|画一?[张个只幅])[^\n]{0,12}(?:项目|应用|网站|网页|游戏|脚本|页面|系统|插件|组件|服务|工具|程序|接口|文档|表格|演示|ppt|excel|图|图片|图表|插画|海报|app|cli))/i,
    replay: ['WORK_make_site'],
  },
  {
    id: 'en-action',
    tier: 'action',
    // 英文显式工作动词
    pattern: /\b(?:fix|repair|debug|diagnose|implement|refactor|patch|add|remove|delete|replace|upgrade|migrate|rename|update|change|optimi[sz]e|test|write|build|create|run|exec|execute|install|download|upload|read|open|edit|search|find|list|deploy|commit|push|pull|merge|release)\b/i,
    replay: ['WORK_en_run_tests', 'WORK_en_fix_bug'],
  },
  {
    id: 'domain-ui',
    tier: 'domain',
    // 界面/交互/美术对象词：后续回合常只描述界面细节而不说「文件/项目」
    pattern: /(?:界面|画面|配色|颜色|样式|布局|字体|按钮|动画|音效|触控|交互|关卡|菜单|弹窗|主题|文案|HUD)/i,
    replay: ['WORK_ui_colors', 'WORK_level_append'],
  },
  {
    id: 'domain-tech',
    tier: 'domain',
    // 强工程对象 / 环境词
    pattern: /(?:代码|仓库|工作区|目录|文件夹|文件|脚本|命令|终端|shell|bash|git|github|npm|pnpm|bun|cargo|python|node|服务器|端口|日志|报错|异常|崩溃|白屏|接口|数据库|依赖|配置)/i,
    replay: ['WORK_see_error'],
  },
  {
    id: 'domain-product',
    tier: 'domain',
    // 通用产品对象词：精度低于 domain-tech，但漏判会让任务无工具可用
    pattern: /(?:项目|文档|表格|网页|网站|页面|应用|游戏|插件|工具|组件|程序)/i,
    replay: ['WORK_make_site', 'WORK_topic_page'],
  },
  {
    id: 'shape-diagram',
    tier: 'domain',
    pattern: /(?:svg|mermaid|流程图|思维导图|架构图|示意图|看板|dashboard)/i,
    replay: ['WORK_diagram_svg'],
  },
  {
    id: 'en-tech',
    tier: 'domain',
    // 英文工程对象词
    pattern: /\b(?:file|files|dir|folder|repo|project|code|script|command|terminal|shell|config|server|error|bug|api|sql)\b/i,
    replay: ['WORK_en_fix_bug'],
  },
  {
    id: 'domain-live',
    tier: 'live-domain',
    // 实时事实查询（2026-12-28 用户反馈：hello 后问天气得到「没有联网能力」；
    // 真实问法常不带「天气」二字，如「今天冷不冷」「明天会下雨吗」「多少度」，
    // 漏进轻聊档时模型只能按轻聊规则说没工具，提醒「有工具」后才切回任务档）。
    pattern: /(?:天气预报|预报|气温|温度|多少度|几度|冷不冷|冷吗|热不热|热吗|下雨|下雪|降雨|降雪|带伞|雨伞|空气质量|雾霾|pm\s?2\.5|紫外线|湿度|刮风|台风|寒潮|航班|车次|高铁|机票|路况|限行|汇率|股价|油价|金价|比分|赛程|热搜|实时|最新(?:消息|新闻|版本|数据|情况|结果|进展)|天气|新闻)/i,
    replay: ['LIVE_weather_cn', 'LIVE_cold_cn', 'LIVE_rain_cn', 'LIVE_temp_cn', 'LIVE_air_cn', 'LIVE_hot_outside'],
  },
  {
    id: 'en-live',
    tier: 'live-domain',
    // 英文实时领域词
    pattern: /\b(?:weather|news|forecast|temperature|rain|snow|humidity|air\s+quality|price|prices|stock|stocks|exchange\s+rate|score|scores|schedule|traffic|flight|flights|trending|latest)\b/i,
    replay: ['LIVE_weather_en', 'LIVE_temp_en'],
  },
];

/** 按误判成本顺序找第一条命中的工作线索（未命中返回 undefined，留给后续兜底）。 */
export function matchWorkCueRule(text: string): WorkCueRule | undefined {
  return WORK_CUE_RULES.find((rule) => rule.pattern.test(text));
}

/** 明确承接上一轮工作的短句（「继续」本身没有工作动词，但绝不能掉进 chat）。 */
const CONTINUATION_RE = /^(?:继续|接着|往下|然后呢|下一步|continue|go\s+on|keep\s+going|proceed)(?:$|[\s，,。.!！])/i;

/**
 * 实时疑问兜底（2026-12-28 用户反馈局域网量化模型必现「没有联网能力」）：
 * 上一版只认具体领域词，问法换个说法就会漏进轻聊档；轻聊档没有工具，弱模型
 * 只会照着「没有工具」直接拒答。实时/当天类指代词 + 疑问句式时宁可多付一次
 * 任务档成本（注释开头的不对称原则），也不把实时问题交给无工具的轻聊档。
 */
const LIVE_DEICTIC_RE = /(?:今天|今日|明天|后天|昨天|今晚|现在|目前|当前|此刻|最新|最近|实时|本周|这周|下周|今年|\b(?:today|tonight|tomorrow|yesterday|now|current|currently|latest|recent|recently)\b)/i;
const QUESTION_FORM_RE = new RegExp(
  [
    // 日期/星期/时间问法（2026-12-28 审查发现：「今天星期几」「现在几号」等
    // 不带任何领域词，原词表漏掉后会落回轻聊档而答不出当天日期）。
    '(?:[?？]|吗|呢|如何|怎么样|怎样|什么|多少|几度|几点|几号|几月|几日|几时|几分|几周|星期几|周几|礼拜几|哪[里儿个天年]|谁|什么时候|是否|有没有|是不是|日期|农历)',
    '\\b(?:what|how|when|where|which|is|are|will|does|do)\\b',
    '(?:\\bwhat(?:\'s|\\s+is)?\\s+(?:the\\s+)?(?:date|day|time)\\b|\\bwhat\\s+day\\s+is\\s+(?:it|today)\\b|\\btoday\'?s\\s+date\\b|\\bdate\\s+today\\b)',
  ].join('|'),
  'i',
);

/**
 * 个人/寒暄类问句：同样带「今天/现在/最近」+ 疑问词，但问的是对话或情绪，
 * 不是外部实时事实。兜底只该拦住后者，不然一句「你今天开心吗」也要背上
 * 完整工具 schema 与工作区上下文。
 */
const PERSONAL_CHAT_RE = /(?:(?:你|您)(?:今天|今日|今晚|现在|目前|最近|这两天)?(?:过得|心情|状态|感觉|累|忙|开心|高兴|难过|好吗|还好吗|怎么样|怎样|在(?:做|干|忙)(?:什么|啥|嘛)?)|过得(?:怎么样|怎样|如何|好吗)|在(?:做|干|忙)(?:什么|啥|嘛)|最近(?:有什么|有啥)(?:好看|好玩|好听|值得|推荐)[^，。！？?!]{0,12})/;
/**
 * 英文版个人寒暄问句：带 today/now 的“你今天怎么样/在干嘛”会被实时疑问兜底
 * 误升成任务档（回放样本 EN_PERSONAL_*）。只拦问候对象是“你/你的状态”的句式，
 * “what is the weather today” 这类外部事实查询仍走 work。
 */
const EN_PERSONAL_CHAT_RE = /\b(?:how\s+are\s+you(?:\s+(?:doing|feeling|holding\s+up))?(?:\s+(?:today|now|tonight|recently))?|how(?:'s|\s+is)\s+(?:it\s+going|your\s+(?:day|mood|feeling))|what\s+are\s+you\s+(?:doing|up\s+to)(?:\s+(?:today|now|tonight|recently))?|are\s+you\s+(?:ok|okay|happy|busy|tired)(?:\s+(?:today|now|tonight|recently))?)\b/i;

// 工作线程追问的机械形态：指代上一轮内容（这/那个/它/刚才…）或点名一个
// 具体标识符（反引号、引号、带连字符的名字如 knowledge-cli）。两条都只认
// 形态，不猜语义；句首纯寒暄/致谢/纯文本创作仍按轻聊处理。
const FOLLOW_UP_REF_RE = /(?:这(?:个|些|段|份|篇|张|里|是|块|行|条|种|本|节|处|部分)|那(?:个|些|段|份|篇|里|是|块|行|条|种|本|节|处|部分)|它们?|上面|上述|前面|刚才|刚刚|其中|里面|之间|区别|第[一二三四五六七八九十百两\d]+(?:段|节|部分|章|条|点|页|行|版|块|句)|(?:结果|内容|输出)[里中]|\b(?:this|that|these|those|it|its|above|previous|earlier)\b)/i;
const ARTIFACT_IDENT_RE = /(?:`[^`\n]+`|"[^"\n]+"|“[^”\n]+”|「[^」\n]+」|\b[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+\b)/;
const LIGHT_CHAT_RE = /^(?:你好|您好|hi\b|hello\b|hey\b|嗨|哈喽|在吗|谢谢|多谢|感谢|thanks?\b|thank\s+you\b|thx\b|好的|好吧|嗯|ok\b|okay\b|收到|明白了?|知道了|讲个笑话|来个笑话|说个笑话|来个段子|帮我?翻译|翻译一?下|帮我?写一?首?诗|写一?首?诗|good-?bye\b|bye\b|help\s+me\s+translate\b|translate\s+(?:this|that|it)\b)/i;
/**
 * 纯寒暄/致谢即使含有「这个/that」也不能吞掉紧随其后的工作追问：
 * 「好的，那这个怎么改」去掉句首寒暄后仍在指代 + 提问，应走追问规则；
 * 「谢谢，这个太有用了」「thanks, that helps a lot」去掉句首后没有工作动作，
 * 仍按轻聊处理，保住按回合计费的节省。
 */
function isPureLightChat(text: string): boolean {
  const match = LIGHT_CHAT_RE.exec(text);
  if (!match) return false;
  const rest = text.slice(match[0].length).replace(/^[\s，,。.!！?？、~～]+/, '');
  if (!rest) return true;
  const referencesTurn = FOLLOW_UP_REF_RE.test(rest) || ARTIFACT_IDENT_RE.test(rest);
  const asksOrActs = QUESTION_FORM_RE.test(rest) || /(?:怎么|如何|为什么|为啥|啥)/.test(rest)
    || matchWorkCueRule(rest) !== undefined;
  return !(referencesTurn && asksOrActs);
}

/** 代码块 / URL / 路径形态：短句也能装下真工作。 */
const CODE_BLOCK_RE = /```/;
const URL_RE = /https?:\/\//;
const PATH_RE = /(?:^|\s)[\w.-]*(?:\/|\\|\.\w{1,6}\b)/;

export function resolveContextMode(input: ContextModeInput): ContextModeDecision {
  // 第一层：明确的会话态信号，只有这些强制 work（空输入直接轻聊）。
  if (input.forcedMode) return { mode: 'work', reason: 'forced-mode' };
  if (input.activePlan) return { mode: 'work', reason: 'active-plan' };
  if (input.continuing) return { mode: 'work', reason: 'continuing' };
  if (input.hasImages) return { mode: 'work', reason: 'images' };
  if (input.hasAttachments) return { mode: 'work', reason: 'attachments' };
  const text = input.userText.trim();
  if (!text) return { mode: 'chat', reason: 'empty' };
  // 第二层：确定性文本形态（不是词表猜意图）。
  if (CONTINUATION_RE.test(text) && input.hasHistory !== false) {
    return { mode: 'work', reason: 'continuation' };
  }
  if (CODE_BLOCK_RE.test(text)) return { mode: 'work', reason: 'code-block' };
  if (URL_RE.test(text)) return { mode: 'work', reason: 'url' };
  if (PATH_RE.test(text)) return { mode: 'work', reason: 'path' };
  // 长描述通常携带任务约束/多步要求；轻聊提示词也容不下长篇任务上下文。
  if (text.length > 200) return { mode: 'work', reason: 'long-form' };
  // 第三层：正则词表兜底（action → domain → live-domain）。
  // 2026-12-30 真机复测：「帮我查一下西安天气」「看看今天天气怎么样」「搜一下
  // 今天的热点新闻」先命中 action-read，拿到完整 35 工具面（schema ≈1.2 万 token），
  // live 工具面失效。实时领域词命中且其余命中项只有只读动作（或没有）时优先
  // 走 live；同时出现工程对象/产物动作（文件、项目、代码、写/保存等）仍走完整面。
  const liveCue = WORK_CUE_RULES.find((rule) => rule.tier === 'live-domain' && rule.pattern.test(text));
  const nonLiveCues = WORK_CUE_RULES.filter((rule) => rule.tier !== 'live-domain' && rule.pattern.test(text));
  if (liveCue && nonLiveCues.every((rule) => rule.id === 'action-read')) {
    return { mode: 'work', reason: 'work-cue', toolProfile: 'live' };
  }
  const cue = matchWorkCueRule(text);
  if (cue) {
    return {
      mode: 'work',
      reason: 'work-cue',
      ...(cue.tier === 'live-domain' ? { toolProfile: 'live' as const } : {}),
    };
  }
  // 第四层：最低精度兜底——实时指代 + 疑问句式，排除个人寒暄。
  if (LIVE_DEICTIC_RE.test(text) && QUESTION_FORM_RE.test(text)
    && !PERSONAL_CHAT_RE.test(text) && !EN_PERSONAL_CHAT_RE.test(text)) {
    return { mode: 'work', reason: 'live-question', toolProfile: 'live' };
  }
  // 第五层：工作线程追问（2026-12-30 用户反馈：合并文档后问「这个
  // knowledge-cli 是什么？」被判轻聊，轻聊档零工具且历史投影裁掉工具结果，
  // 模型看不到上一轮文档内容，等于失忆）。会话里最近一次任务档且这句在
  // 指代上一轮内容或点名具体标识符时留在任务档（中途夹一句寒暄不清零）；
  // 纯寒暄仍回轻聊。
  if (input.previousMode === 'work' && input.hasHistory !== false
    && !isPureLightChat(text)
    && !PERSONAL_CHAT_RE.test(text) && !EN_PERSONAL_CHAT_RE.test(text)
    && (FOLLOW_UP_REF_RE.test(text) || ARTIFACT_IDENT_RE.test(text))) {
    return { mode: 'work', reason: 'work-follow-up' };
  }
  return { mode: 'chat', reason: 'light-chat' };
}

// ── P1-4 轻聊档中间态出口 ───────────────────────────────────────────────
// 轻聊档故意保持零工具 schema（hello 固定成本 ≈288 provider token）；模型的
// 「这轮其实要动手」信号只能走文本标记，由宿主识别后把同一句话自动以任务档
// 重跑，避免让用户重发。标记只在 chat 档装配，工作档不受影响。
export const CHAT_TASK_ESCALATION_MARKER = '<switch_to_task/>';
const CHAT_TASK_ESCALATION_RE = /<switch_to_task\s*\/?>/i;

export function detectChatTaskEscalation(text: string): boolean {
  return CHAT_TASK_ESCALATION_RE.test(text);
}

function isChatEscalationPrefix(text: string): boolean {
  const trimmed = text.trimStart().toLowerCase();
  if (!trimmed) return true;
  if (CHAT_TASK_ESCALATION_MARKER.startsWith(trimmed)) return true;
  // 允许 <switch_to_task /> 这种带空白、尚未闭合的中间态。
  return /^<switch_to_task\s*\/?$/.test(trimmed);
}

/**
 * 流式过滤器：扣住可能是升级标记的前缀，确认不是标记后再原样放行；一旦
 * 命中标记就置 escalated 并吞掉本轮文本（宿主随后用任务档重跑同一回合）。
 * 纯状态机，GUI 与 CLI 共用，保证两端对标记的识别逐字节一致。
 */
export class ChatTaskEscalationFilter {
  private buffer = '';
  private escalated = false;

  feed(chunk: string): { visible: string; escalated: boolean } {
    if (this.escalated) return { visible: '', escalated: true };
    if (!chunk) return { visible: '', escalated: false };
    this.buffer += chunk;
    if (CHAT_TASK_ESCALATION_RE.test(this.buffer)) {
      this.escalated = true;
      this.buffer = '';
      return { visible: '', escalated: true };
    }
    if (isChatEscalationPrefix(this.buffer)) return { visible: '', escalated: false };
    const visible = this.buffer;
    this.buffer = '';
    return { visible, escalated: false };
  }

  isEscalated(): boolean {
    return this.escalated;
  }

  /** 流结束时放行被扣住的普通文本（非标记时）。 */
  flush(): string {
    const rest = this.escalated ? '' : this.buffer;
    this.buffer = '';
    return rest;
  }
}

/**
 * P2-4 水位旋钮：有效窗口封顶默认维持 96k（任务档）/ 8k（轻聊档）观察值，
 * 需要更大或更小工作集时用环境变量显式覆盖；非法值/非正整数一律回退默认，
 * 不让一个拼错的配置把窗口夹成 1 token。用 env 而不是新增设置项，是因为
 * 当前阶段只做可回退的观察旋钮，不扩设置页产品面。
 */
function contextBudgetOverride(name: string, fallback: number): number {
  const raw = hostEnv()?.[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function workContextBudgetTokens(): number {
  return contextBudgetOverride('PURE_WORK_CONTEXT_BUDGET_TOKENS', WORK_CONTEXT_BUDGET_TOKENS);
}

export function chatContextBudgetTokens(): number {
  return contextBudgetOverride('PURE_CHAT_CONTEXT_BUDGET_TOKENS', CHAT_CONTEXT_BUDGET_TOKENS);
}

/** 把 provider 可用输入预算夹到当前档位的有效上限（小窗口保持原值）。 */
export function contextBudgetForMode(mode: ContextMode, availableInputTokens: number): number {
  const cap = mode === 'chat' ? chatContextBudgetTokens() : workContextBudgetTokens();
  const available = Number.isFinite(availableInputTokens) ? Math.floor(availableInputTokens) : cap;
  return Math.max(1, Math.min(available, cap));
}

const SUMMARY_PREFIX = 'Earlier conversation summary:';

/**
 * 轻聊回合的历史投影：只保留最近的非内部 user/assistant 文本 + 既有摘要。
 *
 * 为什么不直接把完整历史丢给 ContextEngine 压：轻聊回合若在长项目之后到来，
 * 8k 档位会立刻触发一次 L2 摘要调用，一句 hello 等摘要模型几十秒；而工作
 * 历史里的工具调用/结果对回答寒暄没有价值。这里纯文本裁剪、零 LLM 调用，
 * 不修改宿主保存的原始转录，切回任务档时完整历史仍然可用。
 */
export function projectHistoryForChat(
  messages: readonly Message[],
  budgetTokens: number = CHAT_HISTORY_BUDGET_TOKENS,
): Message[] {
  const budget = Math.max(0, Math.floor(budgetTokens));
  if (budget <= 0 || messages.length === 0) return [];
  let summary: Message | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'system' && (message.content ?? '').startsWith(SUMMARY_PREFIX)) {
      summary = message;
      break;
    }
  }
  const selected: Message[] = [];
  let used = 0;
  if (summary) {
    const summaryTokens = estimateTextTokens(summary.content ?? '');
    if (summaryTokens <= budget) {
      used = summaryTokens;
    } else {
      summary = undefined;
    }
  }
  // 从最新往回取：保留最近几轮对话优先；遇到工具调用/内部提示直接跳过。
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (message.internal) continue;
    // 轻聊投影不搬工作档的完整 <session_memory> 块（可能上千 token，违背
    // 极短摘要约定）；剥掉后宿主会按 chat 档重新注入 ≤240 字符的 <chat_memory>。
    const text = (message.content ?? '').replace(/<session_memory>[\s\S]*?<\/session_memory>\s*/g, '').trim();
    if (!text) continue;
    if (message.role === 'assistant' && message.toolCalls?.length) continue;
    const tokens = estimateTextTokens(text);
    const remaining = budget - used;
    if (tokens > remaining) {
      // 最新一条本身就超预算时保留截断版（只截最新，避免拼出半截早期上下文）。
      if (selected.length === 0 && remaining > 0) {
        const capChars = Math.max(1, Math.floor(remaining * 4));
        selected.unshift({ role: message.role, content: `${text.slice(0, capChars)}…` });
      }
      break;
    }
    selected.unshift({ role: message.role, content: text });
    used += tokens;
    if (used >= budget) break;
  }
  if (summary) selected.unshift(summary);
  return selected;
}
