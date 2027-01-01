// src/engine/AgentLoopEngine.ts
// v0.4 — full 5-state ReAct loop: THINK → ACT → OBSERVE → THINK (tool loop) → VERIFY → TERMINATE.
// Fixes: BudgetWarning events, completedSteps/lastState tracking, note injection for recoverable errors,
//        VERIFY_FAILED → loop back to THINK with reflection note instead of completing.

import type { AssistantThinkingBlock, Message, EngineContext, EngineEvent, EngineLlmPhase, RunInput, RunContinueInput, RequestTokenComposition, ToolCall, AgentStateType, FailureRecord, TokenUsage, VerificationSummary, ToolResult, LLMAdapter, LLMChunk, AsyncQueueLike, SubagentActivityEvent, DetachedBranchSettlement } from '../shared/types';
import { recordFailureStatus, resetFailureStatus } from '../shared/failureStatus';
import { callKey } from '../shared/commandKey';
import { mergeTokenUsage } from '../shared/usage';
import type { CompactionSchedule } from '../shared/cacheWindow';
import { interruptedReasonFor } from '../shared/pauseSignal';
import { classifyFailure, isPayloadIndependentHttp4xx, isProviderHttp4xx, parseProviderContextLimit } from '../shared/netGuard';
import { stripAllPatterns } from '../shared/schemaSanitize';
import { recordSchemaQuarantineEvent, schemaQuarantineDetail } from '../shared/schemaQuarantineHeal';
import { branchOutcomeOf } from '../shared/branchOutcome';
import { filePathsFromToolCalls } from '../shared/conventions';
import { commandFromArgs, createGreenGate, greenGateMode, isGreenEvidenceCall, isGreenEvidenceCommand, isProjectVerificationCommand, renderGreenRerunRefusal } from '../shared/stopAtGreen';
import { commandWritesFiles, commandWritesOnlyVerificationScripts, createRepeatVerificationGuard, createVerificationReuseGuard, isVerificationScriptCommand, isVerificationScriptPath, judgeVerificationLocation, repeatVerificationEnabled, verificationHygieneEnabled, verificationSelfFailureHint, verificationReuseKey } from '../shared/verificationHygiene';
import { judgeBroadSearch } from '../shared/workspaceSearchGuard';
import { completionAuditEnabled, isReadOnlyRequest, looksLikeActionRequest, looksLikeWorkspaceMutationRequest, renderCompletionAuditNudge } from '../shared/completionAudit';
import { pruneOldToolOutputs, toolPruneEnabled } from '../shared/toolOutputPrune';
import { buildTurnHandoffCard } from '../shared/turnHandoffCard';
import { createTurnNoteBudget } from '../shared/turnNoteBudget';
import { stripTrailingNoteLines, type ModelNote } from '../shared/modelVoice';
import { DEDUPE_NOTE, REPEAT_COMMAND_NOTE, REPEAT_READ_NOTE, SESSION_REPEAT_COMMAND_NOTE, SESSION_REPEAT_READ_NOTE, WHOLE_FILE_READ_NOTE } from '../shared/reuseNotes';
import { createTurnProgressWatch, turnProgressEnabled } from '../shared/turnProgress';
import { getWriteFeedbackWatch, writeFeedbackEnabled } from '../shared/writeFeedback';
import { createTurnWriteTracker, takeBuildParallelNudgeNote } from '../shared/parallelNudge';
import { createReasoningNudgeTracker } from '../shared/reasoningNudge';
import { estimateFixedContextTokenBreakdown, estimateMessageTokens, estimateMessageTokenBreakdown, estimateTextTokens } from '../shared/tokenEstimate';
import { estimateCostUsd, isPriceKnown } from '../shared/usage';
import { estimateToolDefinitionTokens } from '../shared/providers';
import { streamLlmTurn, MAX_STREAM_RESUMES, STREAM_RESUME_HINT, MAX_TOOL_CALL_RESUMES, TOOL_CALL_RESUME_HINT, STREAM_IDLE_TIMEOUT_MS } from './LlmTurnRunner';
import { runWithDeadline } from './streamDeadline';
import { BudgetManager } from './BudgetManager';
import { ToolExecutionCoordinator, type ExecutedToolResult, type ToolExecutionBudget } from './ToolExecutionCoordinator';

// v1.9.15 — research-loop guard: successful web searches never trip the
// failure policy (empty/relevance-gated-out result sets return success so the
// model sees "rephrase, don't repeat" guidance), so a niche or ambiguous query
// can loop through many rephrased searches with no escalation. Count
// consecutive tool rounds made up ENTIRELY of web-research tools and inject a
// wrap-up directive once the streak crosses the limit.
// 思考硬顶截断后注入的内部提示：与 STREAM_RESUME_HINT 同缝（resume 续答），
// 但语义不同——不是续答被切断的内容，是告诉模型「思考已到硬顶，动手」。
const REASONING_CAP_HINT = '[system] Your reasoning this round hit the hard cap and the stream was stopped. Do NOT restart the reasoning from scratch. If you already accumulated enough to act, make the tool call now; if a fact is genuinely missing, fetch it with one tool call first. Then continue.';
// 空轮（sawDone 且无 content 无 tool_call，只剩短 reasoning）专用续跑提示：
// 与硬顶同缝但不同因——硬顶是截断收口，空轮是模型正常收口却没交货。
// 事实句要说清已消费轮数与硬顶不沾边，免得模型以为自己被限流。
// 思考里漏出来的工具调用（2026-12-13 HY4 真机）：模型把调用写成 GLM 风格的
// <tool_call>read_file<arg_key>path</arg_key><arg_value>…</arg_value></tool_call>
// 塞进 reasoning_content，正文和 tool_calls 都是空的——一轮看起来完全没动作，
// 实际意图已经说清楚了。带会话后缀的 <tool_call:6124c78e> 形态也要认。
const LEAKED_CALL_BLOCK = /<tool_call(?::[0-9A-Za-z_-]+)?>\s*([A-Za-z_][\w.-]*)([\s\S]*?)<\/tool_call(?::[0-9A-Za-z_-]+)?>/g;
const LEAKED_ARG = /<arg_key(?::[0-9A-Za-z_-]+)?>([\s\S]*?)<\/arg_key(?::[0-9A-Za-z_-]+)?>\s*<arg_value(?::[0-9A-Za-z_-]+)?>([\s\S]*?)<\/arg_value(?::[0-9A-Za-z_-]+)?>/g;

/** 把漏在思考里的 <tool_call> XML 还原成真调用；认不出就返回空（保持旧语义）。 */
function parseLeakedToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const block of text.matchAll(LEAKED_CALL_BLOCK)) {
    const name = block[1];
    const args: Record<string, unknown> = {};
    for (const arg of block[2].matchAll(LEAKED_ARG)) {
      args[arg[1].trim()] = arg[2].replace(/^\s*\n|\n\s*$/g, '');
    }
    calls.push({
      id: `leaked_${calls.length + 1}`,
      index: calls.length,
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  return calls;
}

const EMPTY_TURN_HINT = '[system] Your previous reply contained reasoning only — no visible output and no tool call. The host did not cut you off; the round completed empty. Do not restart from the beginning: either make the tool call you were about to make now, or give the final answer directly. If a missing fact is blocking you, fetch it with one tool call instead of reasoning about it in circles.';
const WEB_RESEARCH_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'web_scrape',
  'web_public_api',
  'researcher_web',
  'researcher_docs',
  'web_researcher',
]);

function isWebResearchTool(name: string): boolean {
  const base = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return WEB_RESEARCH_TOOLS.has(base);
}

const RESEARCH_ROUND_LIMIT = 4;
const VERIFIER_TIMEOUT_MS = 60_000;
// Cap on continueGuard re-entries per run: the guard injects a "keep going"
// directive when the model ends its turn with plain text while work remains.
// Without a cap, a weak model and a strict guard could deadlock in a
// think-text → nudge → think-text loop; three chances is enough to recover a
// premature stop, after which the turn genuinely ends.
const MAX_GUARD_CONTINUES = 3;
/** 落定核查每回合最多注入一次：模型已说明只读/无变更后不再连续追问，
 *  避免 2026-12-26 真机判例里 4 次审计、9 个额外回合、33 万 prompt 的空转。 */
const MAX_COMPLETION_AUDITS = 1;
// 9.1 — how many times a failing send-phase request may be answered by an
// aggressive recompaction + retry before the turn stops cleanly. Two attempts:
// the aggressive pass clears old tool results and targets a safety margin
// below the budget, so the first retry almost always converges; the second
// covers a host whose estimator is systematically off.
const MAX_REACTIVE_COMPACTIONS = 2;
// Provider-taught budget correction: when a rejection body names the real
// input limit, the compactor re-budgets to this fraction of it (headroom for
// the estimator's residue and the output reserve the number may not include).
// Floor keeps an absurd or misparsed figure from zeroing the window.
const LEARNED_BUDGET_RATIO = 0.85;
const LEARNED_BUDGET_FLOOR = 4_096;
// Stable key for a tool call (name + arguments with sorted object keys), used
// by the consecutive-identical-call dedupe below.
/** 只读工具（同回合重复命令短路的判据）：它们不改变结果所描述的世界。
 *  名单保守：不认识的工具一律按「会改世界」处理——宁可多跑一次，也不
 *  拿旧输出当新证据（委派、MCP 副作用、shell 命令都走这条默认）。 */
const READ_ONLY_TOOLS = new Set([
  // 名单里的名字必须与 toolDefs 实际注册的一致（2026-12-07 审计：旧名单写的
  // 是 code_search / list_directory / glob / read_url，这些工具名根本不存在，
  // 于是 code_searcher、list_files、glob_files 一直按「会改世界」处理——每次
  // 搜索成功都换代、清空命令账本，新跑的命令也记不进去）。
  'read_file', 'diff_files', 'code_searcher', 'list_files', 'search_files',
  'find_files', 'glob_files', 'web_search', 'web_fetch', 'task_list',
  'discover_tools', 'sys_info', 'git_status', 'git_diff', 'git_log',
  'presentation_guide', 'recall_history',
]);
function isReadOnlyTool(name: string): boolean {
  const base = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return READ_ONLY_TOOLS.has(base);
}
/** 落定核查的历史记账（2026-12-11 三连复核）：续跑/审计轮是新一次 runLoop，
 *  本轮记账从零起算，上一轮已交付的任务会被判成零动作而多烧一轮（真机判例：
 *  已写入仍注入 completion_audit×2）。口径按「当前任务段」算事实：从最后一条
 *  非 internal 用户消息之后扫转录，段内出现过成功的改世界工具消息即算已动手。
 *  任务段而非整会话——同一会话里的新任务自带新用户消息作边界，旧写入不应替
 *  新任务背书。失败结果在转录里统一以 `Error: ` 开头（failedResultText），
 *  成功则原样呈现，故不带前缀即视为成功；判不准时宁可算已动手（少提醒一次
 *  好过把真交付判成空手），与本轮记账的 shell 口径一致。 */
function historySegmentActed(messages: Message[]): boolean {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !messages[i].internal) { start = i + 1; break; }
  }
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || !m.toolName) continue;
    if ((m.toolName === 'execute_command' || !isReadOnlyTool(m.toolName))
      && !m.content.trimStart().startsWith('Error:')) {
      return true;
    }
  }
  return false;
}
/** 同回合重复读的短路范围（比 READ_ONLY_TOOLS 窄）：只收「同一参数 ⇒ 同一结果」
 *  的文件系统读取。web/git/sys_info 这类输出随时间或远端变化，重读是合法意图。 */
const READ_REPEAT_TOOLS = new Set([
  'read_file', 'code_searcher', 'list_files', 'glob_files', 'search_files', 'find_files',
]);
function isReadRepeatTool(name: string): boolean {
  const base = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return READ_REPEAT_TOOLS.has(base);
}
/** 写入目标路径（写类工具的 path 字段；解析失败返回 undefined）。 */
function writtenPath(toolName: string, argsJson: string | undefined): string | undefined {
  const base = toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
  if (base !== 'write_file' && base !== 'edit_file') return undefined;
  if (!argsJson) return undefined;
  try {
    const parsed = JSON.parse(argsJson) as { path?: unknown } | null;
    return typeof parsed === 'object' && parsed !== null && typeof parsed.path === 'string'
      ? parsed.path
      : undefined;
  } catch {
    return undefined;
  }
}
/** 这次写入是不是只改了验证脚本本身（按文件名/目录认）：不算产品代码改动，
 *  重复验证计数与「已通过」指纹都不因它作废（2026-12-25 复测判例）。 */
function isVerificationScriptWrite(toolName: string, argsJson: string | undefined): boolean {
  const path = writtenPath(toolName, argsJson);
  return path !== undefined && isVerificationScriptPath(path);
}
/** 已验证脚本改写的路径（成功写入才调用）。 */
function verificationScriptWritePath(toolName: string, argsJson: string | undefined): string | undefined {
  const path = writtenPath(toolName, argsJson);
  return path !== undefined && isVerificationScriptPath(path) ? path : undefined;
}
function normalizeMatchPath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}
/** 两个路径是否指向同一文件（相对/绝对、前缀目录不同时按边界后缀认）。 */
function pathsReferSameFile(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const left = normalizeMatchPath(a);
  const right = normalizeMatchPath(b);
  if (!left || !right) return false;
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}
/** 命令里是否引用了被改写校验脚本（按完整路径或文件名认）。 */
function commandMentionsScript(command: string | undefined, scriptPath: string): boolean {
  if (!command) return false;
  const norm = command.replace(/\\/g, '/');
  const full = normalizeMatchPath(scriptPath);
  const base = full.split('/').pop() ?? full;
  if (full && norm.includes(full)) return true;
  return base.length > 0 && norm.includes(base);
}
/** 参数里的路径字段（同回合读缓存按路径定位校验脚本条目用）。 */
function pathFromToolArgs(argsJson: string | undefined): string | undefined {
  if (!argsJson) return undefined;
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return undefined;
    for (const key of ['path', 'file_path', 'filePath', 'filename', 'target_path']) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  } catch {
    // 非法 JSON：没有可定位的路径。
  }
  return undefined;
}
/** execute_command 的 background 调用是常驻服务（重启 dev server / 拉起 watcher
 *  都是合法意图）：不参与同回合重复短路——复用上一支的受理结果等于把「重起」
 *  当「已起」。 */
function isBackgroundCommand(argsJson: string): boolean {
  try {
    const parsed = JSON.parse(argsJson || '{}') as { background?: unknown } | null;
    return typeof parsed === 'object' && parsed !== null && parsed.background === true;
  } catch {
    return false;
  }
}

/**
 * 整文件读命令识别（2026-12-13 hy4 判例）：`Get-Content -Raw`/`cat`/`type`
 * 指向同一路径，在同一世界代内再整读只会把正文再付一份上下文。只认「整
 *  文件」形态——带分段参数（-TotalCount/-Tail/-First、Select-Object
 *  -First/-Skip/-Last、head/tail 计数）的是模型明说只要一段，不进表；读的
 *  正文若被宿主截半（引擎 8k 记账上限或命令本身的截断标记），拿半截当全
 *  文去重会骗模型——记账时以输出长度为闸，超长整读不进表。变量形态
 *  `$p = '...'; Get-Content $p` 由同命令内的赋值表解析。
 *
 * 返回归一化路径键（斜杠统一、小写），识别不出为 undefined。
 */
const WHOLE_READ_SEGMENT_MARKERS = [
  '-TotalCount', '-Tail', 'Select-Object', '-First', '-Skip', '-Last',
  'sed\s+-n', 'head\s+-', 'tail\s+-',
];
function wholeFileReadPath(command: string): string | undefined {
  const cmd = command.replace(/\r\n/g, '\n');
  if (WHOLE_READ_SEGMENT_MARKERS.some((m) => new RegExp(m, 'i').test(cmd))) return undefined;
  // 同命令变量赋值表：$p = '...' / $p = "..."（只同行形态，一回合一次的
  // 整读多是这种写法）
  const vars = new Map<string, string>();
  for (const m of cmd.matchAll(/\$(\w+)\s*=\s*(?:'([^']*)'|"([^"]*)")/g)) {
    vars.set(m[1]!.toLowerCase(), m[2] ?? m[3] ?? '');
  }
  const getContentRe = /Get-Content\s+(?:-Raw\s+)?(?:-Encoding\s+\S+\s+)?(?:-raw\s+)?(?:-LiteralPath\s+|-Path\s+)?('[^']+'|"[^"]+"|\$\w+|[\w./:\\\\-]+)/i;
  const patterns = [
    getContentRe,
    /\bcat\s+('[^']+'|"[^"]+"|\$\w+|[\w./:\\\\-]+)/i,
    /\btype\s+('[^']+'|"[^"]+"|\$\w+|[\w./:\\\\-]+)/i,
  ];
  for (const re of patterns) {
    const m = cmd.match(re);
    if (!m) continue;
    const raw = (m[1] ?? '').trim();
    if (!raw || /^-/.test(raw)) continue;
    const value = raw.startsWith('$') ? vars.get(raw.slice(1).toLowerCase()) : raw.replace(/^['"]|['"]$/g, '');
    if (!value) continue;
    return value.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
  }
  return undefined;
}

/** execute_command 参数 JSON 里取 command 原串（解析失败归 undefined——
 *  识别不出就不进任何复用路径，维持真执行）。 */
function commandStringOf(argsJson: string): string | undefined {
  try {
    const parsed = JSON.parse(argsJson || '{}') as { command?: unknown } | null;
    return typeof parsed === 'object' && parsed !== null && typeof parsed.command === 'string' ? parsed.command : undefined;
  } catch {
    return undefined;
  }
}

/** 参数字符串是不是结构完整的 JSON——截断检测专用（刀 3）：parse 失败 +
 * 错 JSON，维持原 invalid-arguments 口径。空串算合法（无参调用）。 */
function parsesAsJson(raw: string): boolean {
  const s = raw.trim();
  if (s === '') return true;
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

/**
 * 截断救援（2026-11-17 大写入判例）：2w-3w 字符的 write_file 在 8192 输出
 * 预留下就是必然截断区——参数 JSON 被砍半，按旧口径整笔隔离不执行，已生成
 * 的几千字符前缀全损、重试再烧一整轮输出。从被砍半的参数里抢救 path 与
 * 已生成的 content 前缀：补闭合符让 JSON.parse 通过即视为抢救成功（截断点
 * 在字符串内部是最常见形态——模型的「正文后半段」根本没生成，前缀本身是
 * 完整解码合法的）。content < 50 字符不值一次写盘，交回隔离口径。
 * 导出仅供测试。
 */
export function salvageTruncatedWriteArgs(raw: string): { path: string; content: string; append?: boolean; overwrite?: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  // 截断点挂在转义符上（content 以 \ 结尾）时先剥孤悬反斜杠再补闭合。
  const bases = trimmed.endsWith('\\') ? [trimmed.slice(0, -1), trimmed] : [trimmed];
  const candidates: string[] = [];
  for (const base of bases) {
    candidates.push(`${base}"}`, `${base}"}]`, `${base}}`);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { path?: unknown; content?: unknown; append?: unknown; overwrite?: unknown };
      const path = typeof parsed.path === 'string' ? parsed.path.trim() : '';
      const content = typeof parsed.content === 'string' ? parsed.content : '';
      if (!path || content.length < 50) return null;
      return {
        path,
        content,
        ...(parsed.append === true ? { append: true } : {}),
        ...(parsed.overwrite === true ? { overwrite: true } : {}),
      };
    } catch {
      // 下一个闭合候选
    }
  }
  return null;
}
// Tool results (read_file of a big file, a giant build/test dump, …) are folded
// into the LLM context verbatim. A huge result both inflates the prompt (slow
// first-token / TTFT → stream timeout) and can blow the context window. Cap the
// slice that enters the conversation; the full output already lives on disk or
// can be re-read in ranges. read_file gets a tailored nudge to read by range.
const TOOL_RESULT_MAX_CHARS = 40_000;
/** 终局闸的等待片（2026-11-18 档二）：每 30s 醒一次，暂停/硬停能即时打断
 *  等待；任一支结算也会立刻唤醒（不必等满一片）。 */
const BRANCH_SETTLE_POLL_MS = 30_000;
/** 终局闸的活性兜底：分支自身有 30min 总墙钟 + 5min 活性看门狗，正常永远
 *  走不到这条线；真走到了就带着「还有支没回来」的事实收尾，不无限挂。 */
const BRANCH_GATE_MAX_WAIT_MS = 45 * 60_000;
function capToolResult(text: string, toolName: string): string {
  if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
  const omitted = text.length - TOOL_RESULT_MAX_CHARS;
  const notice = toolName === 'read_file'
    ? `\n\n« Tool result too large — ${omitted.toLocaleString()} chars omitted. The full content is NOT in context: use read_file with startLine/endLine to read only the parts you need, instead of loading the entire large file at once (it slows the response and can trip the stream timeout). »`
    : `\n\n« Tool result too large — ${omitted.toLocaleString()} chars omitted. Fetch it in pages/ranges if you need the rest. »`;
  return text.slice(0, TOOL_RESULT_MAX_CHARS) + notice;
}
// 后台委派结算的模型可见文本（2026-11-18 档二）：与同步委派的 tool 结果同一
// 口径提取——SubagentResult 的产出在 output，失败在 error。
function backgroundBranchText(settled: DetachedBranchSettlement): string {
  const r = settled.result;
  if (!r.success) return r.error ?? '';
  const value = r.result;
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const out = (value as { output?: unknown }).output;
    if (typeof out === 'string') return out;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return '';
}

// 送达措辞：受理收执与真结果分开说，且把「已结算」这一物理事实报给模型——
// 它否则会查岗（重派同参）或把这条误读成中间进度。
// 排队时长只对真排过队的支出现：绝对时间戳对模型没有参照（它没有时钟），
// 相对时长才是它能拿去解释「第一支结算后第二支等了多久」的事实。
function formatWait(ms: number): string {
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

function settledTiming(settled: DetachedBranchSettlement): string {
  const queued = settled.queuedMs ?? 0;
  if (queued < 1) return '';
  if (settled.startedAt === undefined) {
    return `（排队等待 ${formatWait(queued)} 后确认前置支没有成功，这一跳没有起飞）`;
  }
  return `（排队等待 ${formatWait(queued)} 后起飞，执行 ${formatWait(settled.duration)}）`;
}

function backgroundBranchNote(settled: DetachedBranchSettlement): string {
  const who = `${settled.toolName}（call_id=${settled.toolCallId}）`;
  const timing = settledTiming(settled);
  const outcome = branchOutcomeOf({ result: settled.result });
  if (outcome === 'paused') {
    return `[background branch settled] 你先前派出的 ${who} 被暂停了${timing}：产出未入账，断点已存档（同参重派会从断点续跑）。别把它算进汇总，也别主动重派。`;
  }
  if (outcome === 'stopped') {
    return `[background branch settled] 你先前派出的 ${who} 被用户停止${timing}：产出未入账，断点已存档。别把它算进汇总，也别主动重派。`;
  }
  if (!settled.result.success) {
    const body = capToolResult(backgroundBranchText(settled), settled.toolName);
    return `[background branch settled] ${who} 失败了${timing}：${body || '（没有错误详情）'}。是否重派、换路还是自己接手，由你决定；不要装作它跑完了。`;
  }
  const body = capToolResult(backgroundBranchText(settled), settled.toolName);
  return `[background branch settled] 你先前派出的 ${who} 跑完了${timing}。这条消息出现时它已经结束——不要查岗、不要用相同参数重派。以下是它的真实产出：\n\n${body}`;
}

// 送达即结算：把转录里那条受理收执的 deferred 标记降回 false。这个标记
// 同时是崩溃恢复的判据（shared/detachedResume），不消掉的话，下次重启会把
// 已经送达的支当成「丢了」再报一遍。
function markDelegationSettled(messages: Message[], toolCallId: string): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'tool' && m.toolCallId === toolCallId && m.deferred === true) {
      m.deferred = false;
      return;
    }
  }
}

// 失败结果的文本形态。error 字段是权威（CLI 适配器放这里），但 GUI 适配器的
// 失败族把人类可读文案（netFailureHint / blockedHostMessage 组装的状态码、
// 重试指引）放在 result——error 缺位时必须回退取它，否则文案在最后一米丢失：
// 模型只见 "Error: undefined"、失败策略拿到 "Unknown" 无法分类、宿主通知降级
// 成 "unknown error"——三层通知塌成同一个空缺（GUI 真机三案例实证）。
/** 降级提示里错误摘要的字符上限；完整失败正文留在 tool 结果消息里。 */
const DEGRADATION_ERROR_SUMMARY_CHARS = 300;
/** 失败结果正文已自带「别再重试」指令（web_fetch/web_search 的失败文案就是
 *  这样写的）时，宿主不再叠一条 internal user 消息重抄错误摘要与同义指令：
 *  同一失败在历史里存两份，每一轮请求都要重付。 */
const SELF_DIRECTED_FAILURE_RE = /\b(?:do\s+not|don't|never)\s+(?:retry|repeat)\b|请勿(?:再次|原样|再)|不要(?:重复|再试)/i;

function failedResultBareText(r: ToolResult): string {
  return r.error || (typeof r.result === 'string' ? r.result : '') || '';
}
function failedResultText(r: ToolResult): string {
  return `Error: ${failedResultBareText(r) || 'unknown error'}`;
}

/**
 * E0.3 — resolve the adapter for an engine phase. The single-model contract:
 * a phase WITHOUT a dedicated adapter (the resolver returns undefined, or no
 * resolver is configured at all) always falls back to ctx.llm, so a user who
 * configured one model gets exactly the single-adapter behavior. A throwing
 * resolver is treated the same way — a config-layer bug must not kill a run.
 */
function llmForPhase(ctx: EngineContext, phase: EngineLlmPhase): LLMAdapter {
  if (!ctx.llmFor) return ctx.llm;
  try {
    return ctx.llmFor(phase) ?? ctx.llm;
  } catch {
    return ctx.llm;
  }
}

export class AgentLoopEngine {
  private toolCoordinator = new ToolExecutionCoordinator();
  /** 阶段 0 观测：上一发请求的发出时刻；同引擎跨 run 续传，供间隔统计。 */
  private lastRequestAt?: number;

  /**
   * One tool-execution batch as a unified event stream: tool completions
   * (`tool`) and live subagent interior activity (`subagent`) interleaved in
   * arrival order. The engine's generator can only yield from its own body,
   * so tool-interior events must be raced against the tool completions here —
   * draining only at completion points would make a slow subagent's stream go
   * stale until some tool settles. The reader is per-batch and always closed
   * (finally), so the fanout never accumulates dead queues; no feed (CLI /
   * nested subagent runs) degrades to the plain tool stream.
   */
  private async *runBatch(
    toExecute: ToolCall[],
    ctx: EngineContext,
    budget: ToolExecutionBudget,
  ): AsyncGenerator<{ kind: 'tool'; tr: ExecutedToolResult } | { kind: 'subagent'; event: SubagentActivityEvent }> {
    const reader = ctx.subagentEvents?.subscribe();
    const toolsIter = this.toolCoordinator.executeStream(toExecute, ctx, budget);
    try {
      if (!reader) {
        for await (const tr of toolsIter) yield { kind: 'tool', tr };
        return;
      }
      let toolsDone = false;
      let toolsNext: Promise<IteratorResult<ExecutedToolResult>> | null = toolsIter.next();
      // Armed only when the buffer is empty (see loop head): calling next()
      // eagerly after each reader win would swallow the OLDEST buffered event
      // into a promise while the loop-head drain emits the NEWER ones first —
      // a visible reordering of the subagent's trace.
      let readerNext: Promise<IteratorResult<SubagentActivityEvent>> | null = null;
      while (true) {
        // Chatter that queued up while we were between awaits goes out first,
        // in arrival order, before anything newer can overtake it.
        for (const event of reader.drainAvailable()) yield { kind: 'subagent', event };
        if (toolsDone) return;
        if (!readerNext) readerNext = reader.next();
        // Reader FIRST in the race: for two already-settled promises
        // Promise.race picks by registration order, and a queued reader event
        // is always older than a tool result we haven't yielded yet. Tools
        // first STRANDED that event when the last tool of a batch settled at
        // the same moment — consumed from the queue but never yielded before
        // the `toolsDone` return (test-verified loss).
        const winner = await Promise.race([
          readerNext.then((r) => ({ which: 'reader' as const, r })),
          toolsNext!.then((r) => ({ which: 'tools' as const, r })),
        ]);
        if (winner.which === 'tools') {
          if (winner.r.done) { toolsDone = true; toolsNext = null; }
          else {
            yield { kind: 'tool', tr: winner.r.value };
            toolsNext = toolsIter.next();
          }
        } else if (!winner.r.done) {
          yield { kind: 'subagent', event: winner.r.value };
          readerNext = null; // re-armed at the loop head, after the drain
        } else {
          // Reader closed under us — keep going on the synchronous buffer.
          readerNext = null;
        }
      }
    } finally {
      reader?.close();
    }
  }

  /**
   * THINK 期间的批次外活动转发（2026-11-18 档二续）：runBatch 的 reader 批结束
   * 就关，而 detach 后的分支活过批次——trace 从下一批起失明，卡片在整个窗口
   * 里只有一个转圈。这里在模型生成期间自持一个 reader，把排队的分支活动随
   * 流块带出去（延迟上限一眼 chunk），结束时关闭队列。
   *
   * 竞态纪律与 runBatch 相同：缓冲先排空；readerNext 只在 reader 赢之后重新
   * 武装——每次迭代都预取会把最老的排队事件吞进 promise，让新事件先吐（trace
   * 行倒序）。
   */
  private async *withThinkActivity(
    stream: AsyncGenerator<LLMChunk, void, void>,
    reader: AsyncQueueLike<SubagentActivityEvent> | undefined,
  ): AsyncGenerator<LLMChunk | { type: 'activity'; event: SubagentActivityEvent }, void, void> {
    if (!reader) {
      yield* stream;
      return;
    }
    try {
      let next = stream.next();
      let readerNext: Promise<IteratorResult<SubagentActivityEvent>> | null = null;
      let readerClosed = false;
      while (true) {
        for (const event of reader.drainAvailable()) yield { type: 'activity', event };
        if (!readerClosed && !readerNext) readerNext = reader.next();
        const chunkArm = next.then((r) => ({ which: 'chunk' as const, r }));
        const winner = readerNext
          ? await Promise.race([chunkArm, readerNext.then((r) => ({ which: 'activity' as const, r }))])
          : await chunkArm;
        if (winner.which === 'chunk') {
          if (winner.r.done) return;
          yield winner.r.value;
          next = stream.next();
        } else if (winner.r.done) {
          readerClosed = true;
          readerNext = null;
        } else {
          yield { type: 'activity', event: winner.r.value };
          readerNext = null;
        }
      }
    } finally {
      reader.close();
      // 思考硬顶在流中途收口时（return() 进本生成器），只关 reader 不够：
      // 内层 stream 的 finally（abort 底层连接 + iterator.return）要靠显式
      // return 才跑。正常结束时内层已 done，return 是无操作。
      try { await stream.return?.(undefined); } catch { /* 收口失败不掩盖主流程 */ }
    }
  }

  async *run(
    input: RunInput,
    ctx: EngineContext,
  ): AsyncGenerator<EngineEvent, void, void> {
    const budget = new BudgetManager(input.budget);
    // 语言对齐（P3 2026-11-06）已搬 host 侧：指令随 user-turn 注入件走
    // （compileRequestWorkflow 判定 → UserTurnContext.languageDirective），
    // system 回归全静态前缀。引擎不再判语言、不再挂 <user_language> 标记。
    const messages: Message[] = [
      { role: 'system', content: input.systemPrompt },
      { role: 'user', content: input.userPrompt, images: input.images },
    ];
    budget.addTokens(input.systemPrompt + input.userPrompt);

    yield* this.runLoop(messages, ctx, budget, 1, input.sessionId, input.userPrompt);
  }

  async *continue(
    input: RunContinueInput,
    ctx: EngineContext,
  ): AsyncGenerator<EngineEvent, void, void> {
    const budget = new BudgetManager(input.budget);
    // userInternal（宿主代劳的续跑/修复轮）跟着进转录：存档落的是这份引擎
    // 副本，chat 侧打的 internal 到不了这里（a866036 的缺口，GUI 测试集 [39]）。
    const messages: Message[] = [...input.messages, { role: 'user' as const, content: input.newUserPrompt, images: input.images, internal: input.userInternal || undefined }];
    budget.addTokens(input.newUserPrompt);
    for (const m of input.messages) budget.addTokens(m.content);
    // 跨回合交接卡（2026-12-24 判例）：上一轮真做过改动/跑过命令时，在起手处
    // 递一张短事实卡（请求/改过的文件/跑过的命令/回复尾），下一轮不必把整文件
    // 分段重读。宿主代劳的续跑轮（userInternal）不注入，避免重复。
    if (!input.userInternal) {
      const handoff = buildTurnHandoffCard(input.messages);
      if (handoff) {
        messages.push({ role: 'user' as const, content: handoff, internal: true });
        budget.addTokens(handoff);
      }
    }

    yield* this.runLoop(messages, ctx, budget, 1, input.sessionId, input.newUserPrompt);
  }

  private async *runLoop(
    messages: Message[],
    ctx: EngineContext,
    budget: BudgetManager,
    turnCount: number,
    failureStatusKey: string,
    /** 阶段 3 落定核查要看用户原话是不是动手类；引擎只在开头见过它一次。 */
    auditUserPrompt = '',
  ): AsyncGenerator<EngineEvent, void, void> {
    const sid = () => `st_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const completedSteps: string[] = [];
    let finalOutput: string | undefined;
    let interrupted = false;
    const failures: FailureRecord[] = [];
    // 四期 4a 强制 skip（framework-reform）：策略标记 quarantineLastCall 后，
    // 失败调用的同工具同参重发被引擎直接拒绝——措辞救不了装听不见的循环，
    // 机械拒绝才是「阶梯裁决权下放模型」边界内的确定性自救。拒绝结果不入
    // 失败账（不是新失败，是旧裁决的执行），累计 3 次拒绝（中间表现良好
    // 也不清零——被拒绝本身就是回路已死的证据）兜底交还用户。
    const turnQuarantined = new Set<string>();
    // 本回合/本会话已交付过的下层约定源：预加载进本轮 prompt 的、或之前某轮
    // 已注入转录的，都不再注入。conventionsDelivered 是宿主持有的会话级集合
    // （只记「进了转录」的源，消息留在历史里），跨轮复用后同一份规则在长会话
    // 里不会被重复注入；仅在某轮 prompt 里出现过的预加载源不进它，prompt 每轮
    // 重建，一旦某轮没再带上、后续又真读到了，仍要把规则补进转录。
    const injectedConventions = new Set<string>();
    try {
      for (const source of ctx.conventionsPreloaded?.() ?? []) injectedConventions.add(source);
    } catch {
      /* 预加载清单读不到就是空的：最多重复注入一次，不该打断回合 */
    }
    try {
      for (const source of ctx.conventionsDelivered ?? []) injectedConventions.add(source);
    } catch {
      /* 会话级账坏了就退回到本轮去重，不该打断回合 */
    }
    let quarantinedRefusals = 0;
    // Aggregated billing usage across every LLM call in this turn (each
    // iteration's stream yields a `usage` chunk) — surfaced on Completed so
    // the GUI can accumulate per-session token totals + cost.
    let turnUsage: TokenUsage | undefined;
    // 每发请求的聚合 usage（含 cache 命中）：随 Completed 回宿主落 stats/events，
    // 用来校准冷压缩水位与逐步骤缓存行为（只保留最近 200 发，防止长任务无界增长）。
    const requestUsages: TokenUsage[] = [];
    // 每发请求的 token 构成（system / 工具 schema / 历史 / 工具结果 / reasoning）：
    // 和 requestUsages 同寿命随 Completed 回宿主落 stats，另经 RequestComposition
    // 事件进 promptObservability 的 agent_run 记录。
    const requestCompositions: RequestTokenComposition[] = [];
    let requestIndex = 0;
    let lastRequestAt = this.lastRequestAt ?? ctx.previousRequestAt;
    let verification: VerificationSummary = { status: 'not_run', evidence: [] };
    // Consecutive tool rounds made up entirely of web-research tools (see the
    // research-loop guard above). Reset by any non-research tool or answer.
    let researchStreak = 0;
    // Consecutive-identical-call dedupe: the last executed call (tool + args),
    // so an IMMEDIATE repeat — the model re-issuing the same list/read/write
    // after a rewrite round, a continuation nudge, or a parallel duplicate in
    // the same round — reuses the previous result instead of executing again.
    // Only the IMMEDIATELY preceding call counts: anything executed in between
    // may have changed the world, and a repeat is then legitimate. The same
    // rule holds within a round: only a call directly continuing a run of
    // identical calls dedupes; an identical call AFTER a different call runs
    // for real (e.g. re-reading a file the round itself just edited).
    let lastExecuted: { key: string; text: string; ok: boolean; outcome?: 'paused' | 'stopped' } | null = null;
    // 同回合重复命令短路（2026-12-06）：同一条命令在本回合成功跑过、且期间没有
    // 任何成功写入时，再发一次的结果不可能变——直接复用上次真实输出，不碰世界。
    // 此前只有紧邻的同一调用会去重（lastExecuted）加一条提示词纪律；隔了几步的
    // 全量测试重跑照样再跑一遍，同一回合两次 `bun test` 就是两倍 wall time。
    // 工作区代在成功写入/非只读工具后 +1，整表随即作废：改完重跑是合法验证。
    const turnCommandRuns = new Map<string, { text: string; worldGen: number; command?: string }>();
  // 同回合重复读短路（2026-12-07）：read_file / code_searcher / list_files /
  // glob_files 在本回合成功读过、且之后没有写入时，同一参数再读的结果不可能
  // 变——原来只有「紧邻同调用」会去重，隔几步再读同一路径照样重跑一遍 I/O，
  // 真机判例里同一份规格被 read_file + wc + tail 读了三遍。换代口径与命令表
  // 完全一致：任何成功写入作废整表。
  const turnReadRuns = new Map<string, { text: string; worldGen: number; path?: string }>();
  // 整文件读变体表（2026-12-13）：同回合整读同一文件、参数各异（后接不同
  // 正则/处理脚本）时，按路径+世界代复用首读正文。换代口径与命令表一致：
  // 任意成功写入整表作废。
  const turnWholeFileReads = new Map<string, { text: string; worldGen: number }>();
  // source 同命令侧：'turn' 是本回合短路，'session' 是宿主账本（跨回合）。
  const turnReusedReads: Array<{ call: ToolCall; text: string; source?: 'turn' | 'session' | 'wholefile' }> = [];
    // source 决定注入的说明文本与 ToolResult 上的 reusedFrom 标记（可追溯）：
    // 'turn' 是本回合短路，'session' 是宿主账本（跨回合，灰度开关打开的会话）。
    const turnReusedCalls: Array<{ call: ToolCall; text: string; source: 'turn' | 'session' }> = [];
    let turnWorldGen = 0;
    // 会话级账本（宿主状态，单一真源）：缺席 = 灰度关闭，只剩同回合短路。
    // 两套账并行的理由：本回合短路不依赖宿主，且换代口径已被真机验证；
    // 会话账只多认「上一回合真跑过」这一层，两者同规则推进、互不改变语义。
    const sessionReuse = ctx.commandReuse;
    // 执行层读缓存命中（2027-01-01）：read_file 的复用判断已下沉到读取执行层
    // （按文件指纹 + 写入口定向失效）；引擎不再替 read_file 判命中，只补复用
    // 说明与跨回合标记。同回合按规范化路径区分 turn / session 文案。
    const turnCachedReadPaths = new Set<string>();
    const decorateReadCacheHit = (tr: ExecutedToolResult): { note: ModelNote; raw: string } | undefined => {
      if (tr.toolName !== 'read_file' || tr.result.success !== true) return undefined;
      const canonical = tr.result.readCachePath ?? '';
      const sameTurn = canonical !== '' && turnCachedReadPaths.has(canonical);
      if (canonical !== '') turnCachedReadPaths.add(canonical);
      if (tr.result.readCacheHit !== true) return undefined;
      const note = sameTurn ? REPEAT_READ_NOTE : SESSION_REPEAT_READ_NOTE;
      const raw = typeof tr.result.result === 'string' ? tr.result.result : JSON.stringify(tr.result.result ?? '');
      tr.result = {
        ...tr.result,
        result: raw ? `${raw}\n\n${note.raw}` : note.raw,
        ...(sameTurn ? {} : { reusedFrom: 'session' as const }),
      };
      return { note, raw };
    };
    const reuseKeyFor = (name: string, argsJson: string): string => {
      if (name === 'execute_command') {
        const verifyKey = verificationReuseKey(name, argsJson, isProjectVerificationCommand);
        if (verifyKey) return verifyKey;
      }
      return callKey(name, argsJson);
    };
    // Survives THINK re-entries within one turn: caps how many times a stream
    // idle-timeout may be auto-resumed (see the THINK catch) so a pathological
    // stall can't loop forever.
    let streamResumes = 0;
    // 空正文流超时的专属短阶梯（2026-10-30 判例）：「5 consecutive failures
    // … timed out after 2m」——流读超时曾被塞进为工具死循环设计的 5 级
    // identical-call 阶梯，重发同 payload 白等 5×2m=10 分钟才停。LLM 调用
    // 没有模型可「跳过/换法」的自由度，基础设施抖动的重试上限必须短：第 1
    // 次静默重试渡过瞬时抖动（池已由 adapter 清过），第 2 次仍超时说明是
    // 持续性故障，直接停，真话交还。
    let streamTimeoutRepeats = 0;
    const MAX_STREAM_TIMEOUT_RETRIES = 2;
    // 一轮模型请求至少需要这么多剩余预算才值得发起（2026-11-21 大屏真机
    // 判例：code_editor 把 43KB style.css 写完，600s 硬预算到点后，最后一轮
    // 拿到的流窗口只剩 1ms——首块 0s 秒超时，重试两次同样 1ms 秒超时，父
    // agent 收到的却是「模型在 0s 内没有输出第一个内容块」。这是预算用尽，
    // 不是端点卡住；把物理事实讲成服务端故障，会诱导重派一个刚干完活的
    // worker。剩余窗口低于这条线时直接如实停机，不进入流超时重试阶梯。
    const MIN_LLM_ROUND_MS = 5_000;
    // 首块超时的压缩救援（2026-11-20 用户判例）：大上下文的首块超时是服务端
    // 预填充的确定性变慢，原样重发只会原样撞线——用户点多少次「重试」都是
    // 同一份 payload。第一次首块超时就先做一次无摘要的激进压缩，让紧接着的
    // 那次重试打在一个真正更小的请求上；没缩小就如实走原有阶梯。每段连续
    // 超时只用一次（干净工具轮后清零），避免反复驱逐历史。
    let timeoutCompactionUsed = false;
    // 仅在真的带着更小 payload 重试过之后为真——停机散文不能说没发生的事。
    let timeoutCompactionRetried = false;
    // 只有够大的 payload 值得为超时压缩：小上下文的首块超时是端点卡死，
    // 压掉历史既救不了也白丢现场。2.4 万 token 以上才算「预填充可能烧满
    // 首块线」——149 轮会话真机判例里每发 11 万 token、首块连撞两次 3 分钟，
    // 5 万的门槛会让一批中等大请求直接跳进停机。
    // 量的是完整线上载荷（正文 + 图片 + tool_calls 参数）——整文件 write_file
    // 的正文在 arguments 里，只数 content 会把长任务里最重的一块漏掉，让救援
    // 永远不触发（2026-12 长会话判例）。
    const TIMEOUT_COMPACTION_MIN_TOKENS = 24_000;
    // 流超时重试退避（2026-10-31）：1s 起步指数增长、8s 封顶、±20% 抖动。
    // 业界 SDK 同款（Rust 传输层已按此实现）；引擎层此前 t=0 立即重发，对
    // 仍在拥塞的服务端是确定性重败——大输入慢首块场景两次全烧满超时上限。
    const streamRetryBackoffMs = (attempt: number): number =>
      Math.round(Math.min(8000, 1000 * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4));
    // continueGuard re-entries this run (plan-incomplete nudges), and
    // disconnected-tool-call recoveries (stream cut off mid tool call).
    let guardContinues = 0;
    let completionAuditCount = 0;
    // 阶段 3 落定核查：当前任务段有没有真的改变过什么。只读工具与引擎拒绝不算
    // ——核查的是「动手类请求是否只交了文字」，不是碰了几次工具。续跑轮的历史
    // 段先算一遍（historySegmentActed），本轮内的真实执行由下面批次记账接续。
    let runActed = historySegmentActed(messages);
    let runTriedReadOnly = false;
    // 阶段 4：旧大输出头尾裁剪每回合至多一次。做完就不再扫——同一回合里刚裁过
    // 又膨胀回去，说明该由 ContextEngine 的压缩层接手，不是再裁一遍。
    let toolPruneApplied = false;
    let toolCallResumes = 0;
    // 9.1 reactive compactions this run: provider context-length rejections
    // answered by compacting harder and retrying (see the THINK catch).
    let reactiveCompactions = 0;
    // 验收即停（2026-11-21）：本回合首次跑通项目级验证后提醒一次。回合级实例
    // ——重修、续跑、子代理各自独立，不串账；已提醒后不再重复。
    // 三级开关（阶段 2）：off 不装观察器；soft 只提醒（历史行为）；hard 在提醒
    // 外还拦绿后的重复验收。默认 soft，行为与之前逐字节一致。
    const greenMode = greenGateMode();
    const greenWatch = greenMode === 'off' ? null : createGreenGate(greenMode);
    // 重复验证硬收口（2026-12-24 审计 backlog 4）：同一条验证命令在没有代码
    // 改动时反复重跑只会得到同一结果——第 3 次起拦下并喂回拒绝理由。与上面
    // 绿门互补：绿门只认项目级验证且默认 off，这里默认开、认自建验证脚本。
    const repeatVerify = repeatVerificationEnabled() ? createRepeatVerificationGuard(isProjectVerificationCommand) : null;
    // 验证卫生（2026-12-24 复测新增问题 2）：验证脚本只能落在工作区（写临时目录
    // 直接拒并给 tests/ 落点）；已通过且输入未变的验证命令不重跑，复用上次结论。
    // PURE_VERIFY_HYGIENE=0 可关。
    const verifyHygiene = verificationHygieneEnabled();
    const verifyReuse = verifyHygiene ? createVerificationReuseGuard(isProjectVerificationCommand) : null;
    // 回合级无进展（2026-11-21）：成功重复调用 / 连续无写入各提醒一次。
    // 阈值来自实测基线（shared/turnProgress.ts 头注释），只陈述事实。
    const progressWatch = turnProgressEnabled() ? createTurnProgressWatch() : null;
    // 写入成本即时反馈（2026-11-23）：体量事实随工具结果一起回去，不给额外一轮。
    // 实例按本次 run 存活——一次构建通常在一个回合内完成，跨回合同路径的重写
    // 由下一回合重新记账（宁可少报一次，也不把上一段会话的账带进新任务）。
    const writeFeedback = writeFeedbackEnabled() ? getWriteFeedbackWatch() : null;
    // 结构化写入通知（2026-12-08 P2）：一条结果只算一次记账，事件与 messages
    // 共用同一个 ModelNote——否则 noteModel 的「首次/重写」计数会被调用两次。
    const writeNoteByCallId = new Map<string, ModelNote | null>();
    const takeWriteNote = (tr: ExecutedToolResult, call?: ToolCall): ModelNote | null => {
      if (writeNoteByCallId.has(tr.toolCallId)) return writeNoteByCallId.get(tr.toolCallId) ?? null;
      const note = writeFeedback && !tr.synthetic
        ? writeFeedback.noteModel({
            toolName: tr.toolName,
            args: call?.function.arguments,
            success: tr.result.success === true,
          })
        : null;
      writeNoteByCallId.set(tr.toolCallId, note);
      return note;
    };
    // 并行提醒的回合账（2026-11-23 收口）：宿主的重复记账已删，统一在这里记。
    const turnWrites = createTurnWriteTracker();
    // 思考体量的回合账（2026-12-06）：单轮 reasoning 越阈 → 下个配平点提醒一次。
    // run 级状态（2026-12-25 审计）：并行会话/子代理不共享清场与收紧。
    const reasoningNudge = createReasoningNudgeTracker();
    // 机制提醒节流（2026-11-21）：同一段指令 K 轮内只发一次，事实型不受限。
    // 分类依据见 shared/turnNoteBudget.ts 头注释：事件型（流恢复/握手/阶梯）
    // 不经过这里，只有可重复的行为指令走预算。
    const noteBudget = createTurnNoteBudget();
    const instructionNote = (text: string): string => noteBudget.note('instruction', text, turnCount);
    // Proactive pre-send compaction gave up for this run (nothing shed, still
    // over the trigger, or the compactor threw). One long turn would otherwise
    // repeat the check-and-summarize cycle every round for a window that
    // cannot shrink further — an oversized newest group, typically.
    let proactiveCompactionDisabled = false;
    // 最近一次递进转录的缓存窗口披露行（见主动压缩前的 defer 分支）：
    // 只在内容变化时注入，避免连续推迟把同一句事实重复成噪声。
    let injectedCacheDisclosure: string | null = null;
    // Schema-rejection quarantine (2026-11-01 rea 判例): the endpoint's
    // strict validator rejects a bundled tool schema — the whole request
    // 400s and NO model output can fix it. Instead of stopping (the old
    // deterministic-rejection shortcut these rode on), self-heal: strip
    // every `pattern` hint from the named tool's schema and resend.
    // `pattern` is optional validation sugar — the server still validates
    // the arguments itself, so the worst case is one tool-level error
    // instead of a dead session. A tool named twice means even the
    // pattern-free schema was rejected (validator objects to something
    // else entirely) — give up and let the deterministic stop take over.
    // 声明在 THINK while 之外：跨轮存活（第一版放循环体内，continue 回顶
    // 即被重置，quarantine 永远空转——测试抓出来的）。
    const schemaQuarantineStrikes = new Map<string, number>();

    while (true) {
      reasoningNudge.beginRound();
      if (ctx.signal?.aborted) {
        yield { type: 'Interrupted', payload: { reason: interruptedReasonFor(ctx.signal), lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
        interrupted = true;
        break;
      }

      // ── Budget check: emit warning first, interrupt on exceeded ──
      const budgetStatus = budget.check();
      if (budgetStatus === 'exceeded') {
        yield {
          type: 'BudgetWarning',
          payload: { exhausted: true, reason: 'Budget exhausted', remaining: budget.remaining(), gracePeriodEnds: budget.gracePeriodEnd },
          timestamp: Date.now(),
        };
        yield { type: 'Interrupted', payload: { reason: 'Budget exceeded', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
        interrupted = true;
        break;
      } else if (budgetStatus === 'warning') {
        yield {
          type: 'BudgetWarning',
          payload: { exhausted: false, reason: 'Approaching budget limit', remaining: budget.remaining(), gracePeriodEnds: budget.gracePeriodEnd },
          timestamp: Date.now(),
        };
        if (ctx.hooks) {
          const hookResults = await ctx.hooks.dispatch('on_budget_warning', { messages, turnCount, phase: 'THINK' });
          if (hookResults.some(r => r.action === 'abort')) {
            yield { type: 'Interrupted', payload: { reason: 'Hook aborted on budget warning', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true; break;
          }
        }
      }

      // ── THINK ──
      yield { type: 'StateChange', payload: { from: turnCount === 1 ? 'THINK' : 'OBSERVE', to: 'THINK', stateId: sid() }, timestamp: Date.now() };
      completedSteps.push('THINK');

      // Hook: before_think
      if (ctx.hooks) {
        const results = await ctx.hooks.dispatch('before_think', { messages, turnCount, phase: 'THINK' });
        if (results.some(r => r.action === 'abort')) {
          yield { type: 'Interrupted', payload: { reason: 'Hook aborted before think', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true; break;
        }
        const modify = results.find(r => r.action === 'modify' && r.modifiedMessages);
        if (modify?.modifiedMessages) {
          messages.length = 0;
          messages.push(...modify.modifiedMessages);
        }
      }

      // 跨回合结算通道（B-P2 第二步）：queued 委派可能在上一回合结束后
      // 才起飞，结算要进这一回合的**第一次请求**——不先送达，模型的开场
      // 规划里就少一条已经回来的活，它会再把同一件事派一次（或把结果当
      // 没发生）。放在 before_think 改写之后：hook 的整段重写不能把结算
      // 再抹掉，与下面 steering 同一处缝。
      for (const settled of ctx.detachedBranches?.takeSettled() ?? []) {
        markDelegationSettled(messages, settled.toolCallId);
        for (const alias of settled.aliasToolCallIds ?? []) markDelegationSettled(messages, alias);
        const note = backgroundBranchNote(settled);
        messages.push({ role: 'user' as const, content: note, internal: true });
        budget.addTokens(note);
        yield {
          type: 'ToolResult',
          payload: {
            toolName: settled.toolName,
            result: settled.result,
            duration: settled.duration,
            toolCallId: settled.toolCallId,
            ...(settled.aliasToolCallIds?.length ? { aliasToolCallIds: settled.aliasToolCallIds } : {}),
            backgroundSettle: true,
          },
          timestamp: Date.now(),
        };
      }

      // Mid-run steering: user messages queued while tools were running join
      // here, after the before_think hooks (so a wholesale hook rewrite can't
      // clobber them) and before the model call. The protocol is clean at this
      // exact point — every tool result is already appended, and OBSERVE ends
      // with a `continue` — so the next THINK round simply reconciles them in
      // stride. No abort, no replan: a nudge should steer, not restart.
      // Async-capable so the host can resolve a fold-in at the boundary
      // itself (run the addition to completion, inject its RESULT) instead of
      // trusting the model to act on an instruction.
      const steered = (await ctx.takeSteerMessages?.()) ?? [];
      if (steered.length > 0) {
        for (const m of steered) {
          messages.push(m);
          budget.addTokens(m.content);
        }
        yield { type: 'SteerInjected', payload: { count: steered.length, turnNumber: turnCount }, timestamp: Date.now() };
      }

      let content = '';
      let reasoningText = '';
      let toolCalls: ToolCall[] = [];
      // Anthropic 扩展思考块（含 signature）必须随最近一条 assistant 工具调用
      // 原样回传，否则下一次请求会被 API 拒绝。每轮重新收集，不跨轮串。
      let thinkingBlocks: AssistantThinkingBlock[] = [];
      // 刀 3：本回合是否被输出上限截断（Rust finish_reason 透传）。用于把
      // 「截断导致的坏 JSON」与「模型真写错 JSON」分开——前者给可自愈的
      // 精准文案（append 分段），后者维持原 invalid-arguments 口径。
      let turnTruncated = false;
      // 阶段 0：记录本发请求的发出时刻与距上一发的间隔（跨 synthetic 回合
      // 保留外层变量，供后面的 RequestComposition 落盘）。
      let requestTimestamp: number | undefined;
      let previousRequestAt: number | undefined;
      // 代执行回合（2026-09-22 插话重设计）：宿主在本边界直接给出本轮的
      // toolCalls 时，完全跳过模型调用，把这些调用交给下面原生的 ACT 管线
      // （ToolStarted → runBatch → ToolResult → transcript 配对）。用意：必须
      // 落地的中途插话（并行委派在飞期间的 scope 追加）变成一个普通委派回合
      // ——卡片/明细/持久化全部原生渲染，顺序保证是结构性的：模型第一次被
      // 咨询时，追加项的结果已经在它的 transcript 里。
      const syntheticCalls = (await ctx.takeSyntheticToolCalls?.()) ?? [];
      const syntheticRound = syntheticCalls.length > 0 && !!ctx.tools;
      if (syntheticRound) toolCalls = syntheticCalls;
      // Mid-stream interruptions (Ctrl+C / budget-stop) leave the in-flight
      // answer only in `content` — the push below (after a completed stream)
      // never runs, so the partial text was never persisted and interrupted
      // turns vanished from history. Flush it (text only, never while a tool
      // call is in flight, since toolCalls stays empty until the `done` chunk)
      // so resume/restore keeps what the user already saw.
      const flushPartialAssistant = (): void => {
        if (content.length > 0 && toolCalls.length === 0) {
          messages.push({ role: 'assistant' as const, content });
        }
      };
      // Graceful handover: a policy stop is a hard landing. Give the model ONE
      // tool-less round to summarize state — what was completed, what is
      // blocked, the recommended next step — so the turn ends with a usable
      // report instead of a bare reason string. If the LLM itself is dead
      // (the common stop cause is TOOL failures, not the model), the plain
      // stop reason still lands unchanged.
      const emitHandover = async function* (reason: string): AsyncGenerator<EngineEvent, string, void> {
        try {
          // 在飞支账本（2026-12 B3.1）：HANDOVER 是「此刻状态」的总结，支还
          // 没回来时把它当成已完成是最典型的假完成。账本由宿主给（与
          // envFacts 同源），这里只摆事实，不提醒「该等还是该停」。
          const branchFacts = ctx.liveBranchFacts?.().trim() ?? '';
          const branchNote = branchFacts
            ? `\n\n${branchFacts}\nBranches still in flight are pending work: do not report their output as completed.`
            : '';
          const ask: Message = {
            role: 'user',
            content: `HANDOVER (system directive): this turn is ending now. Reason: ${reason}. Do NOT call any tools — reply with text only: (1) what was completed (files written / verified), (2) what remains blocked and why, (3) the single recommended next step. 2-5 sentences of plain flowing text, no headings.${branchNote}`,
            internal: true,
          };
          let text = '';
          // E0.3 — the handover round is a summarization chore, not the user's
          // answer stream; a per-phase adapter (cheap model) may serve it.
          // 2026-12-13 单一写路径补丁：本轮正文不再发 TokenDelta——GUI
          // 渲染段会把 visiblePartial 兜底成第二份 assistant，并入账后
          // 存档里同一句出现两条（已用 session_1797150307412_7 实证）。
          // 用户仍能看到交接正文：Interrupted/Completed 合并拿 messages
          // 里的这份渲染（renderedAssistantTexts 仅在 content 为空时生效）。
          for await (const chunk of streamLlmTurn({ llm: llmForPhase(ctx, 'HANDOVER'), messages: [...messages, ask], tools: [], signal: ctx.signal, timeoutMs: 60_000 })) {
            if (chunk.type === 'content' && chunk.content) {
              text += chunk.content;
              budget.addTokens(chunk.content);
            }
          }
          text = text.trim();
          // 单一写路径（2026-12-13 HY4 实测）：此前流式 TokenDelta 已让 GUI
          // 渲染段留底一份，引擎再 push 一份进账，Interrupted 合并时
          // visiblePartial 兜底又把渲染段补成第二份——同一段交接在存档里出现
          // 两条 assistant（模型上下文因此多付一遍）。改为只入账不流式：
          // GUI 侧 Interrupted 合并仍能从 messages 拿到这份正文渲染。
          if (text) messages.push({ role: 'assistant' as const, content: text });
          return text;
        } catch {
          // LLM unavailable — fall through to the plain stop reason.
          return '';
        }
      };
      // Stop-time salvage (2026-10-29 会话楔死修复, 刀3): a stop that leaves the
      // ladder's injected hints in the transcript and the overweight payload
      // intact makes the user's next "继续" re-run the exact doomed round that
      // just stopped — the session wedged (the 2026-10-09 判例). Salvage before
      // the stop lands: strip engine scaffolding (internal user hints are ours,
      // never the user's words) and shrink the transcript once, summary-less —
      // the handover round right after provides the narrative an L2 summary
      // would have, and blocking the stop on a 60s summarizer call is the
      // wrong moment to be patient. Best-effort: any failure keeps `msgs`.
      const salvageStopMessages = async (msgs: Message[]): Promise<Message[]> => {
        const bare = msgs.filter(m => !(m.role === 'user' && m.internal === true));
        if (!ctx.contextEngine) return bare;
        try {
          const compacted = await ctx.contextEngine.compact(bare, { force: true, aggressive: true, skipSummary: true });
          return compacted.messages.length > 0 ? compacted.messages : bare;
        } catch {
          return bare;
        }
      };
      // Set as soon as the stream starts emitting a tool call. A timeout mid
      // tool-call-argument can't be safely resumed (the partial call would be
      // corrupt), so the auto-resume branch below only fires for plain text.
      let sawToolCall = false;
      // Set once the terminal `done` chunk arrives. If the stream ends WITHOUT a
      // `done` (silent connection close), it stays false and we treat the
      // accumulated text as truncated.
      let sawDone = false;
      // Argument fragments often arrive WITHOUT a name (Anthropic
      // input_json_delta follows a content_block_start that named the call in
      // a separate event). Carry the name per index so every tool-call delta
      // the UI sees is attributable — a nameless delta used to fall through
      // the GUI's rendering branch entirely, re-creating the very silence
      // this wiring exists to kill.
      const toolCallNames = new Map<number, string>();

      try {
        if (!syntheticRound) {
          // ── 阶段 4：过半窗口时裁掉旧的大工具输出（每回合一次）──
          // 放在 ContextEngine 的压缩之前：它更便宜（不调模型），而且能先把
          // 「旧抓取/旧堆栈」的体积降下来，压缩层就未必触发。窗口不清楚时
          // （测试桩、计数窗口）直接跳过，行为与之前一致。
          if (!toolPruneApplied && toolPruneEnabled()) {
            const windowTokens = ctx.contextEngine?.inputWindowTokens?.();
            if (windowTokens && windowTokens > 0) {
              const pruned = pruneOldToolOutputs(messages, windowTokens);
              if (pruned.prunedCount > 0 && pruned.messages !== messages) {
                messages.length = 0;
                messages.push(...pruned.messages);
                toolPruneApplied = true;
              }
            }
          }
          // ── Proactive context compaction (before every send) ──
          // The only in-loop compaction used to be REACTIVE: a provider
          // rejection had to happen before anything was shed. That left one
          // long turn (dozens of tool rounds, none of them a new user turn)
          // free to grow past the window with no compaction at all until the
          // provider finally refused — the run then stopped mid-task, which
          // after a long build reads exactly like "never compacted, ran out of
          // context, build interrupted". The per-turn trim cannot help here:
          // the turn never ends. So check the cheap estimate before each send
          // and shed with the same soft thresholds the hosts use in their idle
          // slots (85% -> 70%). The check is pure estimation on most rounds;
          // a no-op compaction returns the same array and costs no LLM call.
          const compactor = ctx.contextEngine;
          const compactBeforeSend = compactor?.compactBeforeSend;
          // 缓存窗口排期（2026-12 A-P2）：命中序列说「还热」就这一发先不改写
          // 前缀。推迟不是沉默——披露行作为 internal user 事实件随这一发送达，
          // 同一句话只递一次（连续推迟时每轮重复只是纯噪声）。硬预算与
          // stale-write 已在 planCompaction 内部越过 defer，不会走到这里。
          let cacheSchedule: CompactionSchedule | undefined;
          try {
            cacheSchedule = compactor?.suggestCompaction?.(messages);
          } catch {
            cacheSchedule = undefined;
          }
          const deferCompaction = cacheSchedule?.action === 'defer';
          // 同一句事实既不能在一轮里反复念，也不能跨回合越积越多：
          // `injectedCacheDisclosure` 只活在本次 run，而 push 进 messages 的
          // internal 行会随 Completed 回到宿主转录。跨回合时先看历史里有没有
          // 同文（命中率没变就是同一句），有就不再追加；变了才追加新事实。
          const disclosureText = cacheSchedule ? `CACHE WINDOW (host fact): ${cacheSchedule.disclosure}` : '';
          const alreadyDisclosed = disclosureText
            ? messages.some((m) => m.role === 'user' && m.internal === true && m.content === disclosureText)
            : false;
          if (cacheSchedule && deferCompaction && cacheSchedule.disclosure !== injectedCacheDisclosure && !alreadyDisclosed) {
            injectedCacheDisclosure = cacheSchedule.disclosure;
            messages.push({
              role: 'user' as const,
              content: disclosureText,
              internal: true,
            });
          }
          if (deferCompaction) {
            // 引擎已经把这条事实递进本轮上下文（push 或历史里已有），清掉
            // 本会话的跨回合信箱，免得下一回合 envFacts 再念一遍同一句。
            // 键由 compactor 持有，引擎不碰会话 id。
            compactor?.clearCacheWindowDisclosure?.();
          }
          // 排期器的决定就是执行器的决定（2026-12-03）：以前这里再问一次
          // `needsCompaction`（硬编码 85%），于是排期器按绝对硬线
          // （max − hardMarginTokens）在小窗口给出的 compact-now 被丢掉——
          // 那一发照旧撞 provider 拒绝，等反应式压缩才动手（白付一次往返
          // 加一次摘要）。有排期器就只认它；没有排期器的 compactor 仍走旧
          // 判定。
          const scheduleCompact = cacheSchedule?.action === 'compact-now';
          const legacyCompact = cacheSchedule === undefined && (compactor?.needsCompaction?.(messages) ?? false);
          /** 压完仍在水位之上？仍用排期器的口径判（刚压过一代会先进冷却，
           *  那正是「已经够了」的信号），不退回 85%。 */
          const stillPressured = (): boolean => {
            if (cacheSchedule === undefined) return compactor?.needsCompaction?.(messages) ?? false;
            try {
              return compactor?.suggestCompaction?.(messages)?.action === 'compact-now';
            } catch {
              return compactor?.needsCompaction?.(messages) ?? false;
            }
          };
          // 只有一条非 system 消息（当前用户回合）时主动压缩无事可做：系统
          // 前缀与工具清单赶不走，最新消息又是受保护组，淘汰无从谈起。这不
          // 只是白付一次扫描——小窗口（本地/自建端点的 8k–16k）上装配层
          // 本来就把提示词填到输入预算上限，85% 软线被结构性越过，于是新
          // 会话只发一句 hello 也会弹「上下文用得比较多，正在腾挪空间」，
          // 压完还是同一份超线载荷（2026-12-10 判例）。真有历史时照旧压；
          // 单条超大用户消息由 provider 拒绝后的反应式路径处理。
          const hasEvictableHistory = messages.filter((m) => m.role !== 'system').length > 1;
          if (!proactiveCompactionDisabled && hasEvictableHistory && !deferCompaction && (scheduleCompact || legacyCompact) && compactBeforeSend) {
            // attempt 0 distinguishes this from the reactive retries (1..N).
            yield { type: 'ContextCompactRetry', payload: { stage: 'start', attempt: 0, evictedMessages: 0, reclaimedTokens: 0, estimatedTokens: 0 }, timestamp: Date.now() };
            try {
              const inspected = await compactBeforeSend.call(compactor, messages, cacheSchedule);
              // 无实际改写的 no-op 压缩也会返回新的数组（ordered 每次重建）：
              // 不能把它当成功换代，否则 stillPressured 会让本回合余下所有
              // 主动压缩都被关掉（2026-12-25 审计：冷水位目标错配放大）。
              const replaced = inspected.messages !== messages
                && (inspected.compacted || inspected.summarized
                  || (inspected.evictedMessages ?? 0) > 0 || (inspected.reclaimedTokens ?? 0) > 0);
              if (replaced) {
                messages.length = 0;
                messages.push(...inspected.messages);
                yield {
                  type: 'ContextCompactRetry',
                  payload: {
                    stage: 'done',
                    attempt: 0,
                    evictedMessages: inspected.evictedMessages ?? 0,
                    reclaimedTokens: inspected.reclaimedTokens ?? 0,
                    estimatedTokens: inspected.estimatedTokens ?? 0,
                    netSavedTokens: inspected.netSavedTokens,
                    reason: cacheSchedule?.reason ?? 'legacy',
                  },
                  timestamp: Date.now(),
                };
              }
              // Still over the trigger after shedding means the retained tail
              // itself is too large (an oversized newest group cannot be
              // evicted) — stop asking this run instead of paying a summary
              // call every round.
              if (!replaced || stillPressured()) {
                proactiveCompactionDisabled = true;
              }
              // 压过一代前缀，下一轮披露从头记：窗口变了，旧事实不再成立。
              injectedCacheDisclosure = null;
            } catch {
              // A failed proactive compaction must not break the round; the
              // reactive path still answers a provider rejection.
              proactiveCompactionDisabled = true;
            }
          }

          // 硬收口已强制落定：本轮不给工具，模型只能写最终答复。这是机制层面
          // 唯一能保证「不再起新工作」的做法——靠文字提醒在绿后拦不住重复验证
          // （2026-11-21 判例与 12-11 复跑同形状）。
          const gateClosed = greenWatch?.forced() === true;
          const currentToolsDefs = gateClosed ? [] : (ctx.toolsDefsProvider?.() ?? ctx.toolsDefs);
          const toolsDefs = (ctx.tools && !gateClosed && currentToolsDefs.length > 0 ? currentToolsDefs : [])
            .map((d) => schemaQuarantineStrikes.has(d.name)
              ? { ...d, input_schema: stripAllPatterns(d.input_schema) }
              : d)
            // 二振工具直接摘出清单：剥掉 pattern 仍被拒说明校验器挑的是别的
            // 刺，再洗也救不了；摘除最坏只是「少一个工具」，比停整个任务好
            // （2026-11-01 审查判例刀3）。三振不再发生——摘除后同名工具不在
            // 清单里，端点无从再点名它。
            .filter((d) => (schemaQuarantineStrikes.get(d.name) ?? 0) < 2);
          // Stream deadline follows the budget line that ACTUALLY ends the run
          // (hardMaxTime, else the soft cap while it lasts, else the soft cap
          // duration once the run is elastic). remaining().time clamps at 0
          // after the soft cap — Math.max(1, 0) used to become a 1ms deadline
          // that instantly timed out every remaining round.
          const streamTimeoutMs = budget.streamDeadlineMs();
          // 请求级 usage（2026-12 A-P2）：同一发可能给多帧 usage（Anthropic 的
          // message_start + message_delta），这里先聚合，流结束后只观测一次。
          let requestUsage: TokenUsage | undefined;
          // 思考硬顶的手柄（阶段 1）：reasoning 累计越过硬顶时调 return() 收口
          // 本轮流——withThinkActivity 的 finally 关 reader，外层 streamDeadline
          // 的 finally abort 底层连接。return 必须在 break 之前调用：for-await
          // 的 break 只关外层迭代器的 reader，底层 llm.stream 要等 finally
          // 的 iterator.return，故意走这里的显式收口路径。
          let capTruncated = false;
          // 首块延迟观测（预填充守卫）：从发出到第一个非 status 块。这条延迟是
          // 载荷的物理函数——大窗口不代表预填充快，149 轮会话就是靠它学的。
          previousRequestAt = lastRequestAt;
          requestTimestamp = Date.now();
          lastRequestAt = requestTimestamp;
          this.lastRequestAt = requestTimestamp;
          const requestStartedAt = requestTimestamp;
          let firstTokenAt: number | undefined;
          const thinkLlm = llmForPhase(ctx, 'THINK');
          // 思考控制优先走模型侧（2026-12-28）：本轮给适配器设一个只降不升的
          // reasoning_effort / thinking budget 上限；适配器未实现或端点撤参后
          // 不可用时，才启用字符硬顶兜底（见下方 case 'reasoning'）。
          if (typeof thinkLlm.setReasoningCeiling === 'function') {
            thinkLlm.setReasoningCeiling(reasoningNudge.effortCeiling());
          }
          const modelSideReasoningActive = (): boolean =>
            typeof thinkLlm.setReasoningCeiling === 'function'
            && thinkLlm.reasoningControlAvailable?.() !== false;
          const thinkStream = this.withThinkActivity(
            streamLlmTurn({
              llm: thinkLlm,
              messages,
              tools: toolsDefs,
              signal: ctx.signal,
              timeoutMs: streamTimeoutMs,
              // 首块等待随重试放宽一倍（2026-11-05）：大输入场景预填充时间是
              // 确定性的——同样的请求原样重发还撞同一条线，两次全烧满上限后
              // 中断（三个大文档做 PPT 真机判例）。第一次保持基础档快速反馈；
              // 重试已证明不是端点死（死链 120s 块间线会先咬住），放宽让慢
              // 预填充渡过，是物理参数校准不是替模型决策。
              // 例外：超时救援已经把 payload 压小过（timeoutCompactionRetried），
              // 再放宽等于替服务端排队买单——小载荷本该秒级回首块，继续等只会
              // 把「一次长静默」变成「两次长静默」（2026-12-07 空闲后续建判例）。
              firstTokenTimeoutMs: budget.streamFirstTokenMs(streamTimeoutRepeats, timeoutCompactionRetried),
              // 块间空闲上限随重试放宽一倍（2026-11-16 bug4，与上方首块放宽
              // 同一物理校准）：第一次 2m 没渡过的中转静默/大参数攒批，第二次
              // 仍卡 2m 必然重蹈（真机判例「中途停了 2m，连续 2 次，每次都是
              // 新建连接」）。首轮保持 120s 快速反馈；已证明流活过或攒批真实
              // 存在时 4m 给慢链路一个真实机会，真死链由总 deadline 兜底。
              idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS * ((streamTimeoutRepeats > 0 || toolCallResumes > 0) ? 2 : 1),
            }),
            ctx.subagentEvents?.subscribe(),
          );
          for await (const chunk of thinkStream) {
            // 批次外到达的后台支活动（detach 后的常规情形）
            if (chunk.type === 'activity') {
              yield { type: 'SubagentActivity', payload: chunk.event, timestamp: Date.now() };
              continue;
            }
            // status 是传输层握手通知，不是模型开口（与 streamDeadline 同口径）。
            if (firstTokenAt === undefined && chunk.type !== 'status') firstTokenAt = Date.now();
            switch (chunk.type) {
              case 'content':
                content += chunk.content;
                yield { type: 'TokenDelta', payload: { content: chunk.content, stateId: sid(), isToolCall: false }, timestamp: Date.now() };
                break;
              case 'reasoning': {
                reasoningText += chunk.content;
                yield { type: 'ReasoningDelta', payload: { content: chunk.content, stateId: sid() }, timestamp: Date.now() };
                // 思考控制：模型侧上限生效时只保留极端失控兜底（32K 字符），
                // 正常靠 reasoning_effort 压低；模型侧不可用（适配器不支持或
                // 端点撤参）才用分档字符硬顶兜底。cap=0 关闸。
                const cap = modelSideReasoningActive()
                  ? reasoningNudge.emergencyCapChars()
                  : reasoningNudge.capChars();
                if (cap > 0 && reasoningText.length >= cap && !sawToolCall) {
                  capTruncated = true;
                  await thinkStream.return?.(undefined);
                  yield { type: 'StreamResuming', payload: { attempt: streamResumes + 1, max: MAX_STREAM_RESUMES, reason: 'stall' }, timestamp: Date.now() };
                  break;
                }
                break;
              }
              case 'tool_call_delta':
                sawToolCall = true;
                if (chunk.name) toolCallNames.set(chunk.index, chunk.name);
                yield { type: 'TokenDelta', payload: { content: chunk.arguments ?? '', stateId: sid(), isToolCall: true, toolCallBuffer: chunk.arguments, toolCallName: chunk.name ?? toolCallNames.get(chunk.index) }, timestamp: Date.now() };
                break;
              case 'status':
                // Wire-lifecycle notice (retry/backoff/failover from the Rust
                // transport). Forward as-is so the UI can label the silent
                // connect window honestly instead of reading it as a stall.
                yield { type: 'TransportStatus', payload: { stage: chunk.stage, attempt: chunk.attempt, maxAttempts: chunk.maxAttempts, waitMs: chunk.waitMs }, timestamp: Date.now() };
                break;
              case 'tool_call':
                sawToolCall = true;
                yield { type: 'TokenDelta', payload: { content: '', stateId: sid(), isToolCall: true, toolCallBuffer: chunk.arguments, toolCallName: chunk.name, toolCallId: chunk.id }, timestamp: Date.now() };
                break;
              case 'usage':
                turnUsage = mergeTokenUsage(turnUsage, chunk.usage);
                requestUsage = mergeTokenUsage(requestUsage, chunk.usage);
                // Self-calibration: this request's real prompt size against our
                // estimate. `messages` is the exact array just sent; the
                // compactor folds the ratio into later pressure checks.
                ctx.contextEngine?.observePromptUsage?.(chunk.usage.promptTokens, messages);
                break;
              case 'done':
                content = chunk.content || content;
                toolCalls = chunk.toolCalls;
                thinkingBlocks = chunk.thinkingBlocks ?? [];
                if (chunk.truncated === true) turnTruncated = true;
                sawDone = true;
                if (toolCalls.length > 0) sawToolCall = true;
                for (const tc of toolCalls) {
                  yield { type: 'TokenDelta', payload: { content: '', stateId: sid(), isToolCall: true, toolCallBuffer: tc.function.arguments, toolCallName: tc.function.name, toolCallId: tc.id }, timestamp: Date.now() };
                }
                break;
            }
          }

          // 预填充守卫喂数：首块延迟 + 这一发的真实 prompt 体量。"慢且大"
          // 才会压低有效窗口，小请求的端点抽风不学。观测失败不影响回合。
          if (firstTokenAt !== undefined) {
            try {
              ctx.contextEngine?.observeFirstTokenLatency?.(
                firstTokenAt - requestStartedAt,
                requestUsage?.promptTokens ?? estimateMessageTokens(messages),
              );
            } catch {
              // 观测是排期输入，不是回合的必经环节。
            }
          }

          // 请求级缓存窗口观测：聚合后一次（逐帧会把一次请求记成两次，命中
          // 连续性与冷却计时都翻倍）。观测失败不该影响回合。
          if (requestUsage) {
            if (requestUsages.length < 200) requestUsages.push(requestUsage);
            try {
              ctx.contextEngine?.observeRequestUsage?.(requestUsage, messages);
            } catch {
              // 观测是排期输入，不是回合的必经环节。
            }
          }

          // 每发请求的 token 构成观测：输入侧拆 system / 工具 schema / 历史 /
          // 工具结果 / reasoning(thinking blocks)，并带上该发实际 usage 与本轮
          // 思考输出量，用来定位常驻提示、工具清单与旧结果的固定成本。
          if (!syntheticRound) {
            requestIndex += 1;
            const breakdown = estimateMessageTokenBreakdown(messages);
            const toolSchemaTokens = estimateToolDefinitionTokens(toolsDefs);
            const intervalSincePrevS = requestTimestamp !== undefined
              && previousRequestAt !== undefined
              && previousRequestAt > 0
              && requestTimestamp >= previousRequestAt
              ? Math.round(((requestTimestamp - previousRequestAt) / 1000) * 1000) / 1000
              : undefined;
            const composition: RequestTokenComposition = {
              requestIndex,
              turn: turnCount,
              ...(requestTimestamp !== undefined ? { timestamp: requestTimestamp } : {}),
              ...(intervalSincePrevS !== undefined ? { intervalSincePrevS } : {}),
              systemTokens: breakdown.systemTokens,
              toolSchemaTokens,
              historyTokens: breakdown.historyTokens,
              toolResultTokens: breakdown.toolResultTokens,
              reasoningTokens: breakdown.reasoningTokens,
              estimatedInputTokens: breakdown.totalTokens + toolSchemaTokens,
              fixedContext: estimateFixedContextTokenBreakdown(messages),
              toolCount: toolsDefs.length,
              messageCount: messages.length,
              ...(requestUsage ? { usage: { ...requestUsage } } : {}),
              ...(requestUsage && ctx.provider && isPriceKnown(ctx.provider)
                ? { costUsd: estimateCostUsd(requestUsage, ctx.provider) }
                : {}),
              outputReasoningChars: reasoningText.length,
              outputReasoningTokens: estimateTextTokens(reasoningText),
            };
            if (requestCompositions.length < 200) requestCompositions.push(composition);
            yield { type: 'RequestComposition', payload: composition, timestamp: Date.now() };
          }

          // 漏在思考里的调用：正文空、真 tool_calls 也空，但 reasoning 里已经把
          // 调用写全了。不识它就只能当空轮、靠阶梯反复重问（HY4 真机 5 轮空转）。
          // 这里只在这两个前提同时成立时接管，且只认确实存在在工具面里的名字
          // ——猜错名字只会把回合推进未知工具的错误里。
          if (toolCalls.length === 0 && content.trim().length === 0 && reasoningText.length > 0) {
            const leaked = parseLeakedToolCalls(reasoningText)
              .filter((call) => toolsDefs.length === 0 || toolsDefs.some((def) => def.name === call.function.name));
            if (leaked.length > 0) {
              toolCalls = leaked;
              sawToolCall = true;
              for (const tc of leaked) {
                yield { type: 'TokenDelta', payload: { content: '', stateId: sid(), isToolCall: true, toolCallBuffer: tc.function.arguments, toolCallName: tc.function.name, toolCallId: tc.id }, timestamp: Date.now() };
              }
            }
          }

          // Truncation heuristic for a COMPLETED stream (done arrived): an odd
          // count of ``` fences suggests a cut-off code block. Counting every
          // ``` occurrence misjudged replies that merely mention ``` inline or
          // nest fences ("用 ``` 包代码") — a finished answer then got a
          // forced resume, re-generating duplicated/off-track content behind
          // a stall. Fences are line-initial (CommonMark: ≤3 leading spaces);
          // inline mentions are not.
          // 思考硬顶截断：流是被我们主动收口的（!sawDone、content 可能为空），
          // 不能落进下面的 silentlyTruncated——那条要求 content 非空，
          // 纯思考轮截断时 content 为空，会掉进 VERIFY 收尾成空答复。
          // 这里显式接管：有部分正文先落账，再注入「直接动手」提示重入。
          if (capTruncated && streamResumes < MAX_STREAM_RESUMES) {
            streamResumes++;
            if (content.length > 0) messages.push({ role: 'assistant' as const, content });
            messages.push({ role: 'user' as const, content: REASONING_CAP_HINT, internal: true });
            turnCount++; budget.incrementTurn();
            yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
            continue;
          }
          // capTruncated 但续跑配额已耗尽：不再 continue（否则每轮都起新流仍被
          // 硬顶截断、配额计数不涨，靠预算耗尽才停是把止损交给运气）。落到
          // 下面的常规收尾：已到的 content 照常进 VERIFY，空正文按既有语义收尾。
          const silentlyTruncated =
            (sawDone && !sawToolCall && content.length > 0 && (content.match(/^[ \t]{0,3}```/gm) ?? []).length % 2 === 1) ||
            (!sawDone && !sawToolCall && content.length > 0);
          if (silentlyTruncated && streamResumes < MAX_STREAM_RESUMES) {
            streamResumes++;
            // The resume is seamless to the transcript but its gap is a full
            // request round-trip — label it or the UI reads a stall.
            yield { type: 'StreamResuming', payload: { attempt: streamResumes, max: MAX_STREAM_RESUMES, reason: 'stall' }, timestamp: Date.now() };
            messages.push({ role: 'assistant' as const, content });
            messages.push({ role: 'user' as const, content: STREAM_RESUME_HINT, internal: true });
            turnCount++;
            budget.incrementTurn();
            yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
            continue;
          }
          // A tool call that started streaming but never saw its terminal `done`
          // chunk: `toolCalls` stays empty and the round would fall through to
          // VERIFY with the call silently DROPPED — the model asked to act, the
          // act never ran, the turn "completed". Recover instead: keep any
          // partial text, tell the model its call was cut off, let it re-issue
          // the complete call. Bounded; past the cap the legacy path applies.
          if (sawToolCall && !sawDone && toolCallResumes < MAX_TOOL_CALL_RESUMES) {
            toolCallResumes++;
            if (content.length > 0) messages.push({ role: 'assistant' as const, content });
            messages.push({ role: 'user' as const, content: TOOL_CALL_RESUME_HINT, internal: true });
            budget.addTokens(TOOL_CALL_RESUME_HINT);
            turnCount++;
            budget.incrementTurn();
            yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
            continue;
          }
        }
      } catch (err: any) {
        if (ctx.signal?.aborted) {
          flushPartialAssistant();
          yield { type: 'Interrupted', payload: { reason: interruptedReasonFor(ctx.signal), lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true;
          break;
        }
        const errMessage = err?.message ?? String(err);
        // ── Structural send-phase failures: shrink the payload, don't grind ──
        // The provider read THIS request and refused it — re-sending the same
        // payload cannot succeed, and the ladder's hint injection (an internal
        // user message that goes ON the wire) makes every retry strictly
        // heavier. That is how a long session wedged (2026-10-29 判例): a
        // coding-plan endpoint rejects transcripts past its real per-request
        // limit long before the advertised window, the 400 body matched no
        // context phrase, and the ladder ground 5-8 full-size retries before
        // stopping — every later turn re-ran the same doom.
        // Recover instead: learn the real window from the body when the
        // provider names one, recompact HARDER than the budget (aggressive
        // mode clears old tool results and targets a safety margin) and
        // re-enter THINK with the smaller transcript. Deterministic rejections
        // (context class, HTTP 4xx) that compaction cannot answer stop CLEANLY
        // with a salvaged transcript. A repeated transient-looking failure
        // borrows the same compaction attempt — a shrinking payload is the one
        // remedy the ladder never had — but when nothing sheds, the ladder
        // keeps the stop cadence: on a small transcript two identical timeouts
        // may still be an honest third-retry transient, and the policy's
        // identical-repeat ceiling already bounds that grind.
        const errClass = classifyFailure(errMessage);
        // ── Schema-rejection self-heal: strip patterns, THEN drop the tool ──
        // Runs before the deterministic-rejection split: unlike a context
        // overflow, this 400 has a concrete per-tool fix. Strike 1 quarantines
        // the named tool — the assembly above swaps in a pattern-free schema
        // on the resend (a no-name strike 1 bumps the whole list the same
        // way). Strike 2 DROPS the named tool from the list (the filter
        // above): even a pattern-free schema still rejected means the
        // validator objects to something no stripping fixes, and "one tool
        // fewer" beats a dead session. A no-name strike 2 doesn't resend at
        // all: with the whole list bumped there is nothing safe to drop
        // selectively, so it falls straight through to the deterministic
        // stop, whose stop reason explains the schema rejection. Falls
        // through at strikes >= 3 (unreachable for a named tool once
        // dropped; the no-name path never gets here — it stops at strike 2).
        // 摘除必须亮灯（2026-11-07 决策边界）：宿主动了模型的手脚，静默摘除
        // 会让模型反复调用已消失的工具空耗轮次——record 后下回合 envFacts
        // 送达（schemaQuarantineHeal.ts）。一振剥 pattern 不披露（行为零影响）。
        if (errClass === 'schema') {
          const named = errMessage.match(/Invalid schema for (?:function|tool) '([^']+)'/i)?.[1];
          const bump = (n: string) => schemaQuarantineStrikes.set(n, (schemaQuarantineStrikes.get(n) ?? 0) + 1);
          if (named) bump(named);
          else for (const d of (ctx.toolsDefsProvider?.() ?? ctx.toolsDefs ?? [])) bump(d.name);
          const strikes = named
            ? schemaQuarantineStrikes.get(named)!
            : Math.max(0, ...[...schemaQuarantineStrikes.values()]);
          if (strikes === 1 || (strikes === 2 && !!named)) {
            if (strikes === 2 && named) {
              recordSchemaQuarantineEvent({ tool: named, detail: schemaQuarantineDetail(errMessage) });
            }
            turnCount++; budget.incrementTurn();
            yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
            continue;
          }
        }
        const identicalRepeats = failures.filter(f => f.type === 'llm_error' && f.message === errMessage).length;
        // auth（401/403 凭证被拒，2026-11-06 nemotron 判例）与 context 同性质：
        // key 不换，重试一百次也是同一个 401。之前它落进通用阶梯——5 连败 +
        // 一轮白烧的 L2 压缩 + 收尾轮，38 秒后才说「连续多次尝试均失败」，既
        // 不快也不准（错误与对话内容零相关，压缩/重试都改变不了凭证）。
        const deterministicRejection = errClass === 'context' || errClass === 'auth' || errClass === 'image' || isProviderHttp4xx(errMessage);
        const structuralSendFailure = deterministicRejection || identicalRepeats >= 1;
        if (structuralSendFailure) {
          // Provider-taught budget: the body's own limit beats the advertised
          // window every later trim works from (preflight and reactive).
          // Gated on the context class on purpose: numbers in other rejections
          // mean different things — a 429's "30000 per minute" is a rate cap, a
          // "maximum length: 8192 tokens including output" is the max_tokens
          // cap — and configureBudget has no undo, so a mis-read would wedge
          // the whole session into a too-small window. Under-teaching (e.g. a
          // bare Chinese「上限为 N」that classifies as generic) only costs one
          // self-heal; mis-teaching costs the session.
          const realLimit = errClass === 'context' ? parseProviderContextLimit(errMessage) : undefined;
          if (realLimit !== undefined) {
            ctx.contextEngine?.configureBudget?.(Math.max(LEARNED_BUDGET_FLOOR, Math.floor(realLimit * LEARNED_BUDGET_RATIO)));
          }
          // Model-not-found / bad-method / schema rejections cannot be fixed
          // by shrinking the payload — don't spend a summarizer round (up to
          // 60s) or a reactive attempt on them. Schema class rides the same
          // gate: the tool list survives compaction byte-identical, so
          // shedding transcript can never clear a validator rejection
          // (2026-11-01 rea 判例：坏 pattern 400 不该白烧两轮压缩).
          // image：压缩对话不会删掉那张图（它在 tool 结果里随转写一起重发），
          // 白烧一轮摘要也就改变不了 400。
          // upstream（5xx / broken pipe）不烧压缩：故障在上游网关/本地桥，
          // 摘要调用大概率同样打在坏链路上（2026-12-24 真机判例：502 连续 5 次，
          // 每次重试前还穿插一次压缩尝试，最后只多花时间没换来成功）。
          const compactionCanHelp = errClass !== 'schema' && errClass !== 'auth' && errClass !== 'image' && errClass !== 'upstream' && !isPayloadIndependentHttp4xx(errMessage);
          if (ctx.contextEngine && reactiveCompactions < MAX_REACTIVE_COMPACTIONS && compactionCanHelp) {
            reactiveCompactions++;
            // 压缩不是一段可以无声熬过的静默：L2 摘要是一次完整的非流式 LLM
            // 调用（60s 上限），动手前先说一声，别让「压缩中」被读成「卡死」。
            yield {
              type: 'ContextCompactRetry',
              payload: { stage: 'start', attempt: reactiveCompactions, evictedMessages: 0, reclaimedTokens: 0, estimatedTokens: 0 },
              timestamp: Date.now(),
            };
            try {
              const compacted = await ctx.contextEngine.compact(messages, { force: true, aggressive: true });
              const shrank = compacted.messages.length !== messages.length || (compacted.reclaimedTokens ?? 0) > 0;
              if (shrank) {
                messages.length = 0;
                messages.push(...compacted.messages);
                yield {
                  type: 'ContextCompactRetry',
                  payload: {
                    stage: 'done',
                    attempt: reactiveCompactions,
                    evictedMessages: compacted.evictedMessages ?? 0,
                    reclaimedTokens: compacted.reclaimedTokens ?? 0,
                    estimatedTokens: compacted.estimatedTokens ?? 0,
                    netSavedTokens: compacted.netSavedTokens,
                    reason: 'provider-rejected',
                  },
                  timestamp: Date.now(),
                };
                yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
                continue;
              }
            } catch {
              // Compaction failed — fall through to the stop-or-ladder split.
            }
          }
          // Compaction cannot answer (no compactor, attempts spent, or nothing
          // left to shed). A deterministic rejection stops cleanly; a repeat of
          // a transient-looking error goes back to the ladder, whose
          // identical-repeat ceiling still bounds the grind.
          if (deterministicRejection) {
            // Wording rides sanitizeInterruptedReason's branches: the context
            // class keeps its dedicated 上下文超窗 branch, everything else
            // carries "consecutive failures" so the provider's own error text
            // surfaces as the 失败原因.
            flushPartialAssistant();
            const stopReason = errClass === 'context'
              ? `Context window exhausted: the conversation no longer fits the model's input window even after aggressive compaction (${reactiveCompactions} attempt(s)). Last: "${errMessage}". Retrying cannot shrink it — the user should start a fresh session or reduce the input; compaction must shed tool-call payloads too.`
              // "consecutive failures" is the literal anchor
              // sanitizeInterruptedReason matches to surface the 失败原因 —
              // keep the plural even when the count is 1.
              : errClass === 'schema'
              ? `Repeated request failures (${identicalRepeats + 1} consecutive failures): the provider rejected a TOOL PARAMETER SCHEMA in the bundled tool list, not the conversation — retrying cannot fix it. Last: "${errMessage}". An MCP tool ships a pattern the endpoint's regex dialect rejects; upgrading pure (it sanitizes incompatible patterns before sending) or disabling the offending MCP server clears it.`
              : errClass === 'image'
              ? `Repeated request failures (${identicalRepeats + 1} consecutive failures): the provider rejected an IMAGE in the request (not your API key, not the transcript length). Last: "${errMessage}". Resending the same attachment cannot fix it — re-read the file that produced the image (a failed download often saves an HTML/XML error body under an image name) and check whether it is really a picture, or continue without it.`
              : errClass === 'auth'
              ? // 凭证被拒的止损散文（tail「This is not a network problem」是
                // sanitizeInterruptedReason 第五锚的固定尾，别改写）。
                `Repeated request failures (${identicalRepeats + 1} consecutive failures): the provider rejected the API credentials (HTTP 401/403). Last: "${errMessage}". This is not a network problem and retrying cannot fix it — the API key for this provider is missing, invalid, or lacks inference permission (e.g. an OpenRouter management/provisioning key manages the account but cannot send chat requests). Check or replace the key in Settings, then resend.`
              : `Repeated request failures (${identicalRepeats + 1} consecutive failures): the provider rejected this request and retrying cannot fix it. Last: "${errMessage}". The transcript may exceed the provider's real per-request limit — start a fresh session or reduce the context.`;
            yield { type: 'FailurePolicyDecision', payload: { action: { kind: 'stop', reason: stopReason }, failure: { type: 'llm_error', message: errMessage, turnNumber: turnCount }, turnNumber: turnCount }, timestamp: Date.now() };
            const salvaged = await salvageStopMessages(messages);
            messages.length = 0;
            messages.push(...salvaged);
            // Handover runs on the salvaged transcript: a compact payload gives
            // the wrap-up round a chance to actually complete on the very
            // failure that just killed the THINK round.
            yield* emitHandover(stopReason);
            yield { type: 'Interrupted', payload: { reason: stopReason, reasonCode: 'failure_policy_stop', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true; break;
          }
        }
        const isTimeout = err?.name === 'TimeoutError';
        // Auto-resume: the idle deadline fired while the model was STILL
        // producing plain text (we have a non-empty partial, and no half-formed
        // tool call). Keep the partial answer, nudge the model to continue
        // exactly where it stopped, and re-enter the THINK loop — turning a
        // fatal "stream timeout" into a seamless continuation. Without this the
        // same timeout would hit repeatedly and then hard-abort (the
        // "两次流式输出超时" the user hit on large HTML / large output).
        if (isTimeout && streamResumes < MAX_STREAM_RESUMES && content.length > 0 && !sawToolCall) {
          streamResumes++;
          // The resume is seamless to the transcript but its gap is a full
          // request round-trip (tens of seconds on a long context) — label it
          // or the UI reads "输出停住了" with nothing on screen.
          yield { type: 'StreamResuming', payload: { attempt: streamResumes, max: MAX_STREAM_RESUMES, reason: 'timeout' }, timestamp: Date.now() };
          // 退避再重发（同短阶梯）：拥塞中的服务端不吃 t=0 的补枪。
          await new Promise((resolve) => setTimeout(resolve, streamRetryBackoffMs(streamResumes)));
          messages.push({ role: 'assistant' as const, content });
          messages.push({ role: 'user' as const, content: STREAM_RESUME_HINT, internal: true });
          turnCount++; budget.incrementTurn();
          yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
          continue;
        }
        // 空正文（或半截工具调用）的流超时：走上面的专属短阶梯，不进通用
        // identical-call 阶梯（那是给模型有「跳过/换法」自由度的工具死循环
        // 设计的——LLM 调用的 payload 由引擎拼装，注入换法指令改变不了
        // 什么，只会把白等拖满 5×2m）。第 1 次静默重试渡过瞬时抖动；第 2
        // 次仍超时 = 持续性故障，立即停。停时不做收尾轮——服务端刚连卡
        // 两次，handover 大概率再卡满 2 分钟。
        // 半截工具调用的流超时（2026-10-31）：非超时的同类场景（下方 done 未至
        // 分支）已用 TOOL_CALL_RESUME_HINT 让模型重发完整调用；超时版走同一
        // 通道而不是掉进空正文短阶梯 2 次即停。此刻没有任何工具执行过，从头
        // 重发幂等安全——中转对大块 JSON 参数的缓冲攒批足以制造超过 idle
        // 上限的传输静默，直接停会把大文件写入误判成持续性故障。
        if (isTimeout && sawToolCall && !sawDone && toolCallResumes < MAX_TOOL_CALL_RESUMES) {
          toolCallResumes++;
          yield { type: 'StreamResuming', payload: { attempt: toolCallResumes, max: MAX_TOOL_CALL_RESUMES, reason: 'timeout' }, timestamp: Date.now() };
          await new Promise((resolve) => setTimeout(resolve, streamRetryBackoffMs(toolCallResumes)));
          if (content.length > 0) messages.push({ role: 'assistant' as const, content });
          messages.push({ role: 'user' as const, content: TOOL_CALL_RESUME_HINT, internal: true });
          budget.addTokens(TOOL_CALL_RESUME_HINT);
          turnCount++; budget.incrementTurn();
          yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
          continue;
        }
        if (isTimeout) {
          // 预算先于重试结算：剩余窗口不足一轮请求时，任何重试都只是在
          // 0s 线上再撞一次，并且会把「预算用尽」讲成端点故障。
          const budgetLeftMs = budget.streamDeadlineMs();
          if (budgetLeftMs < MIN_LLM_ROUND_MS) {
            const leftHuman = budgetLeftMs >= 1_000
              ? `${Math.round(budgetLeftMs / 100) / 10}s`
              : '不到 1s';
            const stopReason = `本次运行的时间预算已用尽（最后一步只剩 ${leftHuman}，不足以发起模型请求）——不是模型端点卡住，也不是网络问题。已完成的工作（写入的文件、工具结果、检查点）都还在原处；继续时从检查点续跑或重新派发即可。`;
            flushPartialAssistant();
            const salvaged = await salvageStopMessages(messages);
            messages.length = 0;
            messages.push(...salvaged);
            messages.push({ role: 'user', internal: true, content: `系统现状：上一回合因运行时间预算用尽而中断——最后一步只剩 ${leftHuman}，模型请求没有发出。已完成的工具结果与写入都在工作区和检查点里，不是端点故障。` });
            yield { type: 'Interrupted', payload: { reason: stopReason, reasonCode: 'time_budget_exhausted', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true;
            break;
          }
          streamTimeoutRepeats++;
          // err.message 的 label（'LLM stream first token' / 'LLM stream
          // read'）是流层给的最准锚——两种 TimeoutError 必须分开讲（2026-11-05，
          // 三个大文档做 PPT 真机判例）。
          const waitedForFirstToken = /first.?token/i.test(err?.message ?? '');
          // 空正文的首块超时先缩小请求再谈重试：无摘要的激进压缩只做数据
          // 手脚、不再雇一次可能同样慢的摘要调用；没缩小就如实走停机。
          const inputTokensForTimeout = estimateMessageTokens(messages);
          if (waitedForFirstToken && content.length === 0 && !sawToolCall && !timeoutCompactionUsed
            && ctx.contextEngine && inputTokensForTimeout >= TIMEOUT_COMPACTION_MIN_TOKENS) {
            timeoutCompactionUsed = true;
            // 这条载荷已经亲手证明了「预填充太慢」：把会话上限学到它的一半，
            // 重试与后续回合都按小得多的窗口排线（不再只看窗口比例）。
            try {
              ctx.contextEngine.notePrefillStall?.(inputTokensForTimeout);
            } catch {
              // 学不出上限也不影响下面的压缩救援。
            }
            yield { type: 'ContextCompactRetry', payload: { stage: 'start', attempt: 0, evictedMessages: 0, reclaimedTokens: 0, estimatedTokens: 0 }, timestamp: Date.now() };
            try {
              // 目标必须相对「这条请求」而不是窗口：1M 窗口的 70%（aggressive
              // 比例）比 11 万还大，旧写法会让压缩原地空转、重发同一份大请求。
              const shrinkTo = Math.max(16_000, Math.floor(inputTokensForTimeout / 2));
              const compacted = await ctx.contextEngine.compact(messages, { force: true, aggressive: true, skipSummary: true, shrinkToTokens: shrinkTo });
              const shrank = compacted.messages.length > 0
                && (compacted.messages.length !== messages.length || (compacted.reclaimedTokens ?? 0) > 0);
              if (shrank) {
                messages.length = 0;
                messages.push(...compacted.messages);
                timeoutCompactionRetried = true;
                yield {
                  type: 'ContextCompactRetry',
                  payload: {
                    stage: 'done',
                    attempt: 0,
                    evictedMessages: compacted.evictedMessages ?? 0,
                    reclaimedTokens: compacted.reclaimedTokens ?? 0,
                    estimatedTokens: compacted.estimatedTokens ?? 0,
                    netSavedTokens: compacted.netSavedTokens,
                    reason: 'timeout-salvage',
                  },
                  timestamp: Date.now(),
                };
              }
            } catch {
              // 压缩失败/不可用：走原来的诚实停机，既不吞错也不谎报救过。
            }
          }
          if (streamTimeoutRepeats >= MAX_STREAM_TIMEOUT_RETRIES) {
            const waitedMatch = /timed out after (\d+(?:\.\d+)?)(m|s)/.exec(err?.message ?? '');
            const waitedHuman = waitedMatch ? `${waitedMatch[1]}${waitedMatch[2]}` : '超时上限';
            const stopReason = waitedForFirstToken
              ? `模型在 ${waitedHuman} 内没有输出第一个内容块（连续 ${streamTimeoutRepeats} 次，每次都是新建连接重发${timeoutCompactionRetried ? '；其中一次已先压缩上下文再重试' : ''}）——大请求（长文档、大上下文）在服务端预处理慢，或端点当时卡住；不是你的网络问题。已停止；可直接重发（${timeoutCompactionRetried ? '上下文已压缩，首块等待上限不再放宽' : '重试时首块等待上限已放宽一倍'}），或开新会话先摘要/压缩大材料再继续。`
              : `模型的输出中途停了 ${waitedHuman} 没有后续（连续 ${streamTimeoutRepeats} 次，每次都是新建连接）——服务端或中转链路在流中卡住了，不是你的网络问题。已停止；可直接重新发送，或稍后再试。`;
            yield { type: 'FailurePolicyDecision', payload: { action: { kind: 'stop', reason: stopReason }, failure: { type: 'llm_error', message: err?.message ?? String(err), turnNumber: turnCount }, turnNumber: turnCount }, timestamp: Date.now() };
            // UI 已见到的部分正文先进 transcript（2026-11-16 bug4）：此前这条
            // 停止路径不 flush，中断前那轮草稿只在 TokenDelta 里出现过——存档
            // 和「继续」的下一回合都拿不到它，用户看着它凭空消失。
            flushPartialAssistant();
            const salvaged = await salvageStopMessages(messages);
            messages.length = 0;
            messages.push(...salvaged);
            // 现状注入（决策边界形状：系统递现场事实，怎么继续归模型）——
            // 不打这个针，用户点「继续」后模型不知道上次死在等首块，可能原
            // 样再读一遍同样的大输入再撞同一条线。internal 消息随存档走
            // （进请求不进 UI，TOOL_CALL_RESUME_HINT 同形态）。
            const inputTokens = estimateMessageTokens(messages);
            messages.push({ role: 'user', internal: true, content: `系统现状：上一回合因流超时中断——${waitedForFirstToken ? `等待模型第一个输出块等满 ${waitedHuman}，共 ${streamTimeoutRepeats} 次` : `模型输出中途停顿 ${waitedHuman}，共 ${streamTimeoutRepeats} 次`}；中断时上下文约 ${Math.max(1, Math.round(inputTokens / 1000))}k token。` });
            // reasonCode 是 UI 分类的第一依据（prose 正则只是遗留回退）——
            // 引擎散文改写曾让纯文本锚分类失联、全部掉进 generic（2026-10-31）。
            yield { type: 'Interrupted', payload: { reason: stopReason, reasonCode: waitedForFirstToken ? 'stream_timeout_first_token' : 'stream_timeout_midstream', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true; break;
          }
          yield { type: 'StreamResuming', payload: { attempt: streamTimeoutRepeats, max: MAX_STREAM_TIMEOUT_RETRIES, reason: 'timeout' }, timestamp: Date.now() };
          // 退避再重发：第 1 次重试渡过的应是「瞬时抖动」，t=0 补枪只会把
          // 还在拥塞的链路再打满一整个超时上限。
          await new Promise((resolve) => setTimeout(resolve, streamRetryBackoffMs(streamTimeoutRepeats)));
          continue;
        }
        failures.push({ type: 'llm_error', message: err?.message ?? String(err), turnNumber: turnCount });
        if (ctx.failurePolicy) {
          const action = ctx.failurePolicy.decide(failures);
          // B3.6：把这一轮阶梯现状留给下一回合的 envFacts（读即清）。
          recordFailureStatus(failureStatusKey, failures, action);
          // §12.3: surface the decision so the Harness can persist error_pattern
          // memories (stop → error_pattern now, retry → on eventual success).
          yield { type: 'FailurePolicyDecision', payload: { action, failure: failures[failures.length - 1], turnNumber: turnCount }, timestamp: Date.now() };
          if (action.kind === 'stop') {
            flushPartialAssistant();
            // 刀3 — salvage before the stop lands, so the transcript the next
            // turn inherits is hint-free and compact instead of the exact
            // payload that just burned the ladder (the wedge).
            const salvaged = await salvageStopMessages(messages);
            messages.length = 0;
            messages.push(...salvaged);
            yield* emitHandover(action.reason);
            yield { type: 'Interrupted', payload: { reason: action.reason, reasonCode: 'failure_policy_stop', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true; break;
          }
          // retry/reflect carry a hint; degrade carries a reason. Inject
          // whichever applies — the model must SEE the directive, including
          // the degraded-mode instruction, or the escalate levels are silent.
          const guidance = instructionNote(action.kind === 'degrade' ? action.reason : action.hint);
          if (guidance) messages.push({ role: 'user' as const, content: guidance, internal: true });
          // rate-limit 阶梯重试退避（2026-11-01 审查判例）：429 每轮 t=0 补枪
          // 限流端点是确定性重败，套用流超时同款指数退避。
          if (errClass === 'rate-limit' || errClass === 'upstream') {
            await new Promise((resolve) => setTimeout(resolve, streamRetryBackoffMs(failures.length)));
          }
          turnCount++; budget.incrementTurn();
          yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
          continue;
        }
        yield { type: 'Error', payload: { code: 'LLM_STREAM_ERROR', message: err?.message ?? String(err), stateType: 'THINK', recoverable: false, recoveryAction: 'terminate' }, timestamp: Date.now() };
        // Terminal event guarantee: consumers key their cleanup on Completed
        // OR Interrupted. A bare `return` here used to emit NEITHER, so the
        // GUI's finalMessages stayed empty and this turn's user prompt +
        // partial answer were silently dropped from history.
        yield { type: 'Interrupted', payload: { reason: `llm_stream_error: ${err?.message ?? String(err)}`, lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
        return;
      }

      budget.addTokens(content + reasoningText);
      // 单轮思考体量记账：阈值以上才落一条处方，配平点送达（见 shared/reasoningNudge）。
      reasoningNudge.noteRoundVolume(reasoningText.length);
      messages.push({
        role: 'assistant' as const,
        content,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
      });

      // Hook: after_think
      if (ctx.hooks) {
        const results = await ctx.hooks.dispatch('after_think', { messages, turnCount, phase: 'THINK' });
        if (results.some(r => r.action === 'abort')) {
          yield { type: 'Interrupted', payload: { reason: 'Hook aborted after think', lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true; break;
        }
      }

      // ── If LLM returned tool calls and we have tools → ACT → OBSERVE → loop ──
      if (toolCalls.length > 0 && ctx.tools) {
        // Hook: before_act
        if (ctx.hooks) {
          const results = await ctx.hooks.dispatch('before_act', { messages, turnCount, phase: 'ACT' });
          if (results.some(r => r.action === 'abort')) {
            yield { type: 'Interrupted', payload: { reason: 'Hook aborted before act', lastState: 'ACT', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true; break;
          }
        }

        yield { type: 'StateChange', payload: { from: 'THINK', to: 'ACT', stateId: sid() }, timestamp: Date.now() };
        completedSteps.push('ACT');

        for (const call of toolCalls) {
          yield { type: 'ToolStarted', payload: { toolName: call.function.name, toolCallId: call.id, toolCallArgs: call.function.arguments }, timestamp: Date.now() };
        }
        // Consecutive-identical dedupe: split the round's calls into real
        // executions and repeats of the immediately preceding SUCCESSFUL call
        // — across rounds (lastExecuted) and within the round itself, where a
        // parallel batch sometimes contains the very same call twice. A repeat
        // reuses that result instead of touching the world again — write tools
        // included, since re-writing identical content is a no-op. Only runs
        // of back-to-back identical calls dedupe: an identical call after a
        // DIFFERENT call may legitimately want fresh data (the round itself
        // may have changed the world in between). FAILED calls are never
        // deduped: re-executing after a failure is the legitimate
        // transient-fault retry path, so a failed anchor's repeats run for
        // real in a second pass below.
        // 四期 4a：隔离名单（tool + args 原文）命中的调用先摘出执行流——
        // 它们不 dedupe、不执行、不进权限闸，只领一条合成拒绝结果。
        const refusedCalls: typeof toolCalls = [];
        const truncatedCalls: typeof toolCalls = [];
        const executableCalls: typeof toolCalls = [];
        const greenRefusedCalls: typeof toolCalls = [];
        const repeatRefusedCalls: Array<{ call: (typeof toolCalls)[number]; message: string }> = [];
        const locationRefusedCalls: Array<{ call: (typeof toolCalls)[number]; message: string }> = [];
        const broadSearchRefusedCalls: Array<{ call: (typeof toolCalls)[number]; message: string }> = [];
        const reuseRefusedCalls: Array<{ call: (typeof toolCalls)[number]; message: string }> = [];
        const reuseReplayCalls: Array<{ call: (typeof toolCalls)[number]; message: string; output: string }> = [];
        // 守卫连续拒绝达上限：本批配平结束后发 handover 收尾（不放行重跑）。
        let verifyWindDownReason = '';
        for (const call of toolCalls) {
          if (turnQuarantined.has(`${call.function.name}::${call.function.arguments}`)) refusedCalls.push(call);
          else if (turnTruncated && !parsesAsJson(call.function.arguments)) truncatedCalls.push(call);
          // 阶段 2 硬收口：绿后再跑项目级验收不执行，合成拒绝喂回转录。判定
          // 只看「这条命令是不是项目验收」这一确定性事实，不猜任务是否完成。
          else if (greenWatch?.judgeRerun(call.function.name, call.function.arguments).refuse) greenRefusedCalls.push(call);
          else {
            // 宽范围扫主目录/根（新会话未选工作区的判例）先拒掉：不执行扫描，
            // 让模型回到工作区或问用户要路径。
            const broadSearch = judgeBroadSearch(call.function.name, call.function.arguments, ctx.workspaceDir);
            if (broadSearch.refuse) broadSearchRefusedCalls.push({ call, message: broadSearch.message });
            else {
              // 验证脚本落点在重复守卫之前：写到 /tmp 的验证脚本先拒掉（给 tests/
              // 落点），不进入后续任何判定与执行。
              const location = verifyHygiene ? judgeVerificationLocation(call.function.name, call.function.arguments, ctx.workspaceDir) : null;
              if (location?.refuse) locationRefusedCalls.push({ call, message: location.message });
              else {
                // 验证脚本改写限额：反复修测试/stub 不是改产品，超出次数直接拒。
                const scriptEdit = verifyReuse?.judgeWrite(call.function.name, call.function.arguments);
                if (scriptEdit?.refuse) {
                  reuseRefusedCalls.push({ call, message: scriptEdit.message });
                  if (scriptEdit.windDown) verifyWindDownReason = scriptEdit.message;
                } else {
                  const repeat = repeatVerify?.judge(call.function.name, call.function.arguments);
                  if (repeat?.refuse) {
                    repeatRefusedCalls.push({ call, message: repeat.message });
                    if (repeat.windDown) verifyWindDownReason = repeat.message;
                  } else executableCalls.push(call);
                }
              }
            }
          }
        }
        const dedupedCalls: Array<{ call: (typeof toolCalls)[number]; key: string }> = [];
        const sameRoundDups: Array<{ call: (typeof toolCalls)[number]; anchorId: string }> = [];
        const toExecute: typeof toolCalls = [];
        // The open back-to-back run: its key and the first real-execution
        // candidate of the run (null when the run started from a cross-round
        // reuse — its result comes from lastExecuted, rule 1 above).
        let runKey: string | null = null;
        let runAnchorId: string | null = null;
        for (const call of executableCalls) {
          const key = reuseKeyFor(call.function.name, call.function.arguments);
          // outcome 锚点（暂停/停掉的分支）永不跨轮复用：那记"成功"只是
          // 中断结算，重派同一支必须真执行——引擎从存档断点续跑。
          if (lastExecuted && lastExecuted.ok && !lastExecuted.outcome && lastExecuted.key === key) {
            dedupedCalls.push({ call, key });
            runKey = key;
            runAnchorId = null;
            continue;
          }
          if (runKey === key && runAnchorId) {
            sameRoundDups.push({ call, anchorId: runAnchorId });
            continue;
          }
          // 同回合重复读（隔了几步的那种）：同一路径/查询已成功读过且之后没写入。
          // 放在命令短路之前——两者互斥，读命中的基础动作更便宜，先认它。
          // 本地 read_file 交给执行层按文件指纹缓存裁决；引擎只保留其他
          // 文件系统只读工具的同回合短路（MCP 前缀的 read_file 原样保留）。
          if (isReadRepeatTool(call.function.name) && call.function.name !== 'read_file') {
            const prior = turnReadRuns.get(key);
            if (prior && prior.worldGen === turnWorldGen) {
              turnReusedReads.push({ call, text: prior.text, source: 'turn' });
              runKey = key;
              runAnchorId = null;
              continue;
            }
          }
          // 整文件读变体（2026-12-13）：同回合同世界代内，同一文件再用
          // Get-Content -Raw/cat/type 整读（后接不同处理脚本、参数全异）直接
          // 复用首读正文。排在同参命令短路之前：同参命中同样落这里，文案更准。
          if (call.function.name === 'execute_command' && !isBackgroundCommand(call.function.arguments)) {
            const cmdStr = commandStringOf(call.function.arguments);
            const wfPath = cmdStr ? wholeFileReadPath(cmdStr) : undefined;
            const wfPrior = wfPath ? turnWholeFileReads.get(wfPath) : undefined;
            if (wfPrior && wfPrior.worldGen === turnWorldGen) {
              turnReusedReads.push({ call, text: wfPrior.text, source: 'wholefile' });
              runKey = key;
              runAnchorId = null;
              continue;
            }
          }
          // 同回合重复命令（隔了几步的那种）：本回合已成功跑过、且之后没有成功
          // 写入——结果不会变，直接复用上次真实输出（注入注在后面）。
          if (call.function.name === 'execute_command' && !isBackgroundCommand(call.function.arguments)) {
            const prior = turnCommandRuns.get(key);
            if (prior && prior.worldGen === turnWorldGen) {
              turnReusedCalls.push({ call, text: prior.text, source: 'turn' });
              runKey = key;
              runAnchorId = null;
              continue;
            }
            // 跨回合（上一回合真跑过、之后没改世界）：用宿主账本查一次。
            // 放在同回合表之后：本回合的真执行更新鲜、且已按更严的规则判定。
            // 端口现在默认存在（读复用默认开），所以命令复用的灰度开关在这里
            // 显式再判一次，不能靠端口缺席当开关。
            const sessionHit = sessionReuse && sessionReuse.enabledFor?.('command') !== false
              ? sessionReuse.lookup(key, (ctx.depth ?? 0) > 0 ? 'subagent' : 'main')
              : undefined;
            if (sessionHit !== undefined) {
              turnReusedCalls.push({ call, text: sessionHit, source: 'session' });
              runKey = key;
              runAnchorId = null;
              continue;
            }
          }
          // 已通过且输入未变（2026-12-24 复测新增问题 2）：同回合/跨回合命令复用
          // 先认（那会带着真实输出与 ran-this-turn 注回给模型）；到这一步仍是真
          // 执行候选的验证命令，若上次已通过且写入指纹未变，就复用结论不重跑。
          const reuse = verifyReuse?.judge(call.function.name, call.function.arguments);
          if (reuse?.refuse) {
            if (reuse.replay !== undefined) {
              // 首次命中：不真跑，回放上次通过的输出（合成 success 结果）。
              reuseReplayCalls.push({ call, message: reuse.message, output: reuse.replay });
            } else {
              reuseRefusedCalls.push({ call, message: reuse.message });
              if (reuse.windDown) verifyWindDownReason = reuse.message;
            }
            continue;
          }
          runKey = key;
          runAnchorId = call.id;
          toExecute.push(call);
        }
        // Stream per-call completion: a parallel batch reports each tool the
        // moment it settles, so the GUI finalizes the fast subagent's card
        // while slower siblings still run (they used to all wait for the
        // whole Promise.all). executedResults ends up completion-ordered;
        // everything below (dedupe reuse, failure policy, transcript pairing)
        // keys by toolCallId / assembles in original order, so the reorder is
        // safe. lastExecuted's cursor now means "last to finish", which for a
        // concurrent batch is the truest "immediately preceding call".
        const executedResults: ExecutedToolResult[] = [];
        for await (const step of this.runBatch(toExecute, ctx, budget)) {
          if (step.kind === 'tool') {
            executedResults.push(step.tr);
            const cacheHit = decorateReadCacheHit(step.tr);
            const writeNote = takeWriteNote(step.tr, toolCalls.find((c) => c.id === step.tr.toolCallId));
            const notes = [writeNote, cacheHit?.note].filter((n): n is ModelNote => Boolean(n));
            const payload = notes.length > 0
              ? {
                  ...step.tr,
                  notes,
                  result: cacheHit ? { ...step.tr.result, result: cacheHit.raw } : step.tr.result,
                }
              : step.tr;
            yield { type: 'ToolResult', payload, timestamp: Date.now() };
          } else {
            yield { type: 'SubagentActivity', payload: step.event, timestamp: Date.now() };
          }
        }
        // 四期 4a 强制 skip 的执行面：被隔离调用的重发不碰世界，合成拒绝
        // 结果喂回 transcript（tool role 原文可见，模型知道这一跳没跑）。
        // engineRefusal 标让它在下方账本环节被滤掉——拒绝不是新失败，是旧
        // 裁决的执行，再入账就是把裁决当燃料继续升级。
        for (const call of refusedCalls) {
          quarantinedRefusals++;
          // 指导文本同时放 error：transcript 配对对失败结果只取 error 字段
          // （`Error: ${error}`），只写 result 的话模型下一请求看不到全文。
          const refusalText = 'Refused by failure policy: this exact call (same tool, same arguments) failed repeatedly earlier this turn and was quarantined — the engine will not execute it again. Take a workable alternative (different tool, source, or route) or omit this step.';
          const refusal: ExecutedToolResult = {
            toolCallId: call.id,
            toolName: call.function.name,
            result: {
              id: call.id,
              toolName: call.function.name,
              result: refusalText,
              success: false,
              error: refusalText,
              duration: 0,
            },
            duration: 0,
            engineRefusal: true,
          };
          executedResults.push(refusal);
          yield { type: 'ToolResult', payload: refusal, timestamp: Date.now() };
        }
        // 阶段 2 硬收口：被拦下的绿后重复验收。engineRefusal 标让账本环节
        // 滤掉它——被拦不是新失败，不能进失败阶梯继续升级。
        for (const call of greenRefusedCalls) {
          const command = commandFromArgs(call.function.arguments);
          const refusalText = renderGreenRerunRefusal(command, greenWatch?.forced() === true);
          const refusal: ExecutedToolResult = {
            toolCallId: call.id,
            toolName: call.function.name,
            result: {
              id: call.id,
              toolName: call.function.name,
              result: refusalText,
              success: false,
              error: refusalText,
              duration: 0,
            },
            duration: 0,
            engineRefusal: true,
          };
          executedResults.push(refusal);
          yield { type: 'ToolResult', payload: refusal, timestamp: Date.now() };
        }
        // 验证守卫已经给出确定性结论（别再重跑、改代码或收尾）；模型继续
        // 长篇自检只会白烧时间与 token，余下轮次收紧思考硬顶（本回合有效）。
        if (repeatRefusedCalls.length > 0 || reuseRefusedCalls.length > 0 || broadSearchRefusedCalls.length > 0) reasoningNudge.tightenNextRound();
        // 已通过复用：合成 success:true 结果回放缓存输出（不是拒绝，不进失败账 /
        // 不换代 / 不计 repeat 次数；synthetic 标与去重复用同款）。
        for (const { call, message, output } of reuseReplayCalls) {
          const replayText = output && !message.includes(output) ? `${message}\n\n${output}` : message;
          const replay: ExecutedToolResult = {
            toolCallId: call.id,
            toolName: call.function.name,
            result: {
              id: call.id,
              toolName: call.function.name,
              result: replayText,
              success: true,
              duration: 0,
            },
            duration: 0,
            synthetic: true,
          };
          executedResults.push(replay);
          yield { type: 'ToolResult', payload: replay, timestamp: Date.now() };
        }
        // 重复验证硬收口：被拦下的同命令重复验证同样合成拒绝，不进真实执行。
        for (const { call, message } of [...repeatRefusedCalls, ...locationRefusedCalls, ...broadSearchRefusedCalls, ...reuseRefusedCalls]) {
          const refusal: ExecutedToolResult = {
            toolCallId: call.id,
            toolName: call.function.name,
            result: {
              id: call.id,
              toolName: call.function.name,
              result: message,
              success: false,
              error: message,
              duration: 0,
            },
            duration: 0,
            engineRefusal: true,
          };
          executedResults.push(refusal);
          yield { type: 'ToolResult', payload: refusal, timestamp: Date.now() };
        }
        // 刀 3：被输出上限截断的 tool call（参数 JSON 不完整）不进执行池——
        // 半截参数执行了也是灾难。合成结果同时写 result 与 error（transcript
        // 配对对失败结果只取 error 字段），模型拿到的是可自愈的出路而不是
        // 含糊的 invalid-arguments（那只会原样重试再撞一次上限）。
        // 截断救援落盘（2026-11-17 大写入判例）：write_file 被砍半时，已生成
        // 的 content 前缀按旧口径全损——重试要重新烧一整轮输出。抢救出
        // path + 前缀直接走正常 write_file 执行面写盘（pathPolicy/撤销快照
        // 守卫全套在），模型拿 file now 锚点用 append:true 续写——截断从
        // 「全损」变「首段免费落盘」。
        for (const call of truncatedCalls) {
          if (call.function.name === 'write_file') {
            const salvaged = salvageTruncatedWriteArgs(call.function.arguments);
            if (salvaged) {
              const salvageCall: typeof call = {
                id: call.id,
                index: call.index,
                function: {
                  name: 'write_file',
                  // 续写被截断时必须保住 append/overwrite——否则救援会把残段
                  // 当整文件写盘，覆盖前面已落盘的内容。
                  arguments: JSON.stringify({
                    path: salvaged.path,
                    content: salvaged.content,
                    ...(salvaged.append ? { append: true } : {}),
                    ...(salvaged.overwrite ? { overwrite: true } : {}),
                  }),
                },
              };
              let salvageNote = '';
              let salvageOk = false;
              // 只记账不发事件：最终以原 call.id 发一条配对结果（salvage 写入
              // + 出路文案合一），避免同 id 双条目打乱 transcript 配对。
              for await (const step of this.runBatch([salvageCall], ctx, budget)) {
                if (step.kind !== 'tool') continue;
                const tr = step.tr.result;
                salvageOk = tr.success === true;
                salvageNote = typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result);
              }
              const cutText = salvageOk
                ? `This write was cut off by the model output-token limit — salvage-write succeeded: the first ${salvaged.content.length} chars were ${salvaged.append ? 'appended to' : 'written to'} ${salvaged.path} (${salvageNote}). The REMAINDER was never generated. Continue the file with write_file append:true (write exactly the missing rest, do not repeat the saved part), or re-emit write_file with the complete content to replace it.`
                : `This tool call was cut off by the model output-token limit and the partial content could not be salvaged safely (it was NOT executed). Split the work into smaller calls — write the first chunk with write_file, then append the rest with append:true (part 2, part 3, …) — or reduce the payload size and retry.`;
              const cut: ExecutedToolResult = {
                toolCallId: call.id,
                toolName: call.function.name,
                result: {
                  id: call.id,
                  toolName: call.function.name,
                  result: cutText,
                  success: false,
                  error: cutText,
                  duration: 0,
                },
                duration: 0,
              };
              executedResults.push(cut);
              yield { type: 'ToolResult', payload: cut, timestamp: Date.now() };
              continue;
            }
          }
          const cutText = 'This tool call was cut off by the model output-token limit: the arguments JSON arrived incomplete, so it was NOT executed. Split the work into smaller calls — write the first chunk with write_file, then append the rest with append:true (part 2, part 3, …) — or reduce the payload size and retry.';
          const cut: ExecutedToolResult = {
            toolCallId: call.id,
            toolName: call.function.name,
            result: {
              id: call.id,
              toolName: call.function.name,
              result: cutText,
              success: false,
              error: cutText,
              duration: 0,
            },
            duration: 0,
          };
          executedResults.push(cut);
          yield { type: 'ToolResult', payload: cut, timestamp: Date.now() };
        }
        const textOfResult = (tr: ExecutedToolResult): string => tr.result.success
          ? typeof tr.result.result === 'string' ? tr.result.result : JSON.stringify(tr.result.result)
          : failedResultText(tr.result);
        // Second pass: repeats of a FAILED anchor execute for real. (A missing
        // anchor result counts as failed — never fabricate a reuse.)
        if (sameRoundDups.length > 0) {
          const passOne = new Map(executedResults.map((tr) => [tr.toolCallId, tr]));
          const retried = sameRoundDups
            .filter((dup) => {
              const anchor = passOne.get(dup.anchorId);
              // 失败锚点的重试真执行；分支中断锚点（暂停/停掉）的重派同样
              // 真执行——复用它等于把"已暂停"当结论。
              if (!anchor?.result.success) return true;
              // 受理收执不是产出（2026-11-18 beta 审查）：它 success:true，
              // 但不是可复用结果——不复用也不重试会让同批同参的第二支
              // 没有工具结果，配对契约当场断裂（下一次请求 400）。真派下去，
              // 编排器会认出在飞的那支，回一份指向它的收执。
              if (anchor.result.deferred === true) return true;
              return branchOutcomeOf(anchor) !== undefined;
            })
            .map((dup) => dup.call);
          if (retried.length > 0) {
            for await (const step of this.runBatch(retried, ctx, budget)) {
              if (step.kind === 'tool') {
                executedResults.push(step.tr);
                const cacheHit = decorateReadCacheHit(step.tr);
                const writeNote = takeWriteNote(step.tr, toolCalls.find((c) => c.id === step.tr.toolCallId));
                const notes = [writeNote, cacheHit?.note].filter((n): n is ModelNote => Boolean(n));
                const payload = notes.length > 0
                  ? {
                      ...step.tr,
                      notes,
                      result: cacheHit ? { ...step.tr.result, result: cacheHit.raw } : step.tr.result,
                    }
                  : step.tr;
                yield { type: 'ToolResult', payload, timestamp: Date.now() };
              } else {
                yield { type: 'SubagentActivity', payload: step.event, timestamp: Date.now() };
              }
            }
          }
        }
        // 同回合重复命令记账（2026-12-06）：成功的 shell 执行连同写入代入表。
        // 批里出现任何成功的非只读工具（写入/委派/MCP 副作用）时整表作废且本批
        // 不记命令：批内真实先后顺序不可知，宁可不复用一次，也不拿改之前的输出
        // 当改之后的证据。失败不记：重跑是合法的重试。
        // 后台委派（deferred）只是「已受理」：那一刻它还什么都没改，分支的写入
        // 会由分支自己的引擎在同一份会话账上换代。把它当改世界，等于在分支起跑
        // 前就把账清空——后台分支于是永远查不到父会话跑过的命令（2026-12-07
        // 真机判例：GUI 默认 detached，继承来的账本一条也用不上）。
        // 本回合的两张表仍然保守作废：分支在并行写，父会话不该拿自己批前的缓存
        // 当最新证据。
        const scriptWrites: string[] = [];
        for (const tr of executedResults) {
          if (tr.engineRefusal || tr.synthetic || tr.result.success !== true) continue;
          const call = toolCalls.find(c => c.id === tr.toolCallId);
          const path = verificationScriptWritePath(tr.toolName, call?.function.arguments);
          if (path) scriptWrites.push(path);
        }
        const worldChangingResult = (deferred: boolean) => executedResults.some((tr) =>
          !tr.engineRefusal && !tr.synthetic && tr.result.success === true
          && (tr.result.deferred === true) === deferred
          && tr.toolName !== 'execute_command' && !isReadOnlyTool(tr.toolName)
          // 只改校验脚本不算产品代码变了：不换代、不把上一轮读过的产品文件
          // 与已通过验证的结论一并作废（2026-12-25 复测判例）。该脚本自身的
          // 读/命令缓存与「已通过」结论由下方定向作废（2026-12-25 审计）。
          && !isVerificationScriptWrite(tr.toolName, toolCalls.find(c => c.id === tr.toolCallId)?.function.arguments));
        const batchChangedWorld = worldChangingResult(false);
        const batchDispatchedDelegation = worldChangingResult(true);
        // 落定核查的记账口径：写入/编辑这类改世界工具，或成功跑过一条 shell。
        // shell 不看命令语义——`mkdir`/`git commit` 同样是动手；只读命令混进来
        // 顶多是少提醒一次，比把真交付判成空手更安全。
        if (!runActed && executedResults.some((tr) => {
          if (tr.engineRefusal || tr.synthetic || tr.result.success !== true) return false;
          if (tr.toolName === 'execute_command') {
            const call = toolCalls.find((c) => c.id === tr.toolCallId);
            const command = commandFromArgs(call?.function.arguments);
            return Boolean(command && commandWritesFiles(command));
          }
          return !isReadOnlyTool(tr.toolName);
        })) {
          runActed = true;
        }
        if (!runActed && executedResults.some((tr) => {
          if (tr.engineRefusal || tr.synthetic) return false;
          if (tr.toolName === 'execute_command') {
            const call = toolCalls.find((c) => c.id === tr.toolCallId);
            const command = commandFromArgs(call?.function.arguments);
            return !command || !commandWritesFiles(command);
          }
          return isReadOnlyTool(tr.toolName);
        })) {
          runTriedReadOnly = true;
        }
        if (batchChangedWorld) {
          turnWorldGen += 1;
          turnCommandRuns.clear();
          turnReadRuns.clear();
          turnWholeFileReads.clear();
          sessionReuse?.bumpWorld();
        } else if (batchDispatchedDelegation) {
          turnWorldGen += 1;
          turnCommandRuns.clear();
          turnReadRuns.clear();
          turnWholeFileReads.clear();
        } else {
          for (const tr of executedResults) {
            if (tr.engineRefusal || tr.synthetic || tr.result.success !== true || tr.result.deferred === true) continue;
            const call = toolCalls.find((c) => c.id === tr.toolCallId);
            if (!call) continue;
            const key = reuseKeyFor(call.function.name, call.function.arguments);
            // 只读命中记账：它没有改变工作区，不换代，只把「这次读过」记下来。
            // 分支结算（暂定/停止）不记：那是可续跑的存档快照，同参重派必须
            // 真执行（续跑入口），回放快照会让「继续」永远停在暂停点。
            if (isReadRepeatTool(tr.toolName)) {
              if (branchOutcomeOf(tr) !== undefined) continue;
              // 本地 read_file 的复用由执行层缓存裁决，引擎不再记同回合/会话读账，
              // 避免两层判定产生双重说明与双重计数。
              if (tr.toolName !== 'read_file') {
                const readText = textOfResult(tr).slice(0, 8_000);
                turnReadRuns.set(key, { text: readText, worldGen: turnWorldGen, path: pathFromToolArgs(call.function.arguments) });
              }
              continue;
            }
            if (tr.toolName !== 'execute_command') continue;
            if (isBackgroundCommand(call.function.arguments)) continue;
            // 新命令的执行本身就可能改世界（mkdir/install/git …）：换代后只
            // 留这一条，旧命令的缓存不再代表当前工作区。
            if (turnCommandRuns.get(key)?.worldGen !== turnWorldGen) {
              turnWorldGen += 1;
              turnCommandRuns.clear();
              turnWholeFileReads.clear();
              sessionReuse?.bumpWorld();
            }
            const text = textOfResult(tr).slice(0, 8_000);
            turnCommandRuns.set(key, { text, worldGen: turnWorldGen, command: commandStringOf(call.function.arguments) });
            // 整文件读记账：输出没被截半（长度 < 8k 记账上限且不带截断标记）
            // 才进表——拿半截正文当全文去重等于骗模型；输出面与上下文同一
            // 截半口径，命中时复用的是模型已见过的那份。
            const wfPath2 = wholeFileReadPath(commandStringOf(call.function.arguments) ?? '');
            if (wfPath2) {
              const fullText = textOfResult(tr);
              if (fullText.length < 8_000 && !/truncated|截断/i.test(fullText)) {
                turnWholeFileReads.set(wfPath2, { text: fullText, worldGen: turnWorldGen });
              }
            }
            // 会话账本同口径记（默认后台/失败/合成已在上方滤掉）：下一回合
            // 同参命令在下一代之前都能命中。
            sessionReuse?.record(key, text);
          }
          // 校验脚本改写只作废引用这份脚本的读/命令缓存与已通过结论：脚本
          // 本体变了，旧输出/旧结论不再成立，但产品代码的缓存与输入指纹仍
          // 有效（不推进全局世界代）。迟到的同批命令也按引用关系清掉。
          if (scriptWrites.length > 0) {
            for (const [key, entry] of [...turnReadRuns]) {
              if (scriptWrites.some((sp) => pathsReferSameFile(entry.path, sp))) turnReadRuns.delete(key);
            }
            for (const wfPath of [...turnWholeFileReads.keys()]) {
              if (scriptWrites.some((sp) => pathsReferSameFile(wfPath, sp))) turnWholeFileReads.delete(wfPath);
            }
            for (const [key, entry] of [...turnCommandRuns]) {
              if (entry.worldGen === turnWorldGen
                && (!entry.command || scriptWrites.some((sp) => commandMentionsScript(entry.command, sp)))) {
                turnCommandRuns.delete(key);
              }
            }
            const dropSessionEntry = (key: string, text: string): boolean => {
              const hay = `${key}\n${text}`.replace(/\\/g, '/');
              return scriptWrites.some((sp) => {
                const full = normalizeMatchPath(sp);
                const base = full.split('/').pop() ?? full;
                return (full.length > 0 && hay.includes(full)) || (base.length > 0 && hay.includes(base));
              });
            };
            if (sessionReuse?.invalidateWhere) sessionReuse.invalidateWhere(dropSessionEntry);
            else sessionReuse?.bumpWorld();
          }
        }
        const executedByCallId = new Map(executedResults.map((tr) => [tr.toolCallId, tr]));
        // Assemble in the ORIGINAL call order so the UI maps results back to
        // the right cards; deduped calls reuse the executed result. Repeats of
        // a failed anchor already re-executed in the second pass and keep
        // their own result.
        const reusedTextByCallId = new Map<string, string | null>();
        // 与复用正文同源的结构化通知：事件里带结构（人不扫描正文），messages
        // 里仍带原文（模型照旧读到同一行）。两者由同一次判定产生，不会漂。
        const reusedNotesByCallId = new Map<string, ModelNote[]>();
        for (const dup of dedupedCalls) {
          // lastExecuted is immutable across the execution above — safe here.
          const snap = lastExecuted && lastExecuted.key === dup.key ? lastExecuted : null;
          reusedTextByCallId.set(dup.call.id, snap ? `${snap.text}\n\n${DEDUPE_NOTE.raw}` : null);
          if (snap) reusedNotesByCallId.set(dup.call.id, [DEDUPE_NOTE]);
        }
        // 复用来源可追溯：跨回合命中的结果带 reusedFrom:'session'（UI/遥测据此
        // 把账本复用与真实执行分开计数）；同回合短路不标记，保持旧形状。
        const sessionReusedCallIds = new Set<string>();
        const turnReusedReads2: Array<{ call: ToolCall; text: string; source?: 'turn' | 'session' | 'wholefile' }> = turnReusedReads as Array<{ call: ToolCall; text: string; source?: 'turn' | 'session' | 'wholefile' }>;
        for (const reuse of turnReusedReads2) {
          const note = reuse.source === 'session' ? SESSION_REPEAT_READ_NOTE : reuse.source === 'wholefile' ? WHOLE_FILE_READ_NOTE : REPEAT_READ_NOTE;
          if (reuse.source === 'session') sessionReusedCallIds.add(reuse.call.id);
          reusedTextByCallId.set(reuse.call.id, `${reuse.text}\n\n${note.raw}`);
          reusedNotesByCallId.set(reuse.call.id, [note]);
        }
        for (const reuse of turnReusedCalls) {
          const note = reuse.source === 'session' ? SESSION_REPEAT_COMMAND_NOTE : REPEAT_COMMAND_NOTE;
          if (reuse.source === 'session') sessionReusedCallIds.add(reuse.call.id);
          reusedTextByCallId.set(reuse.call.id, `${reuse.text}\n\n${note.raw}`);
          reusedNotesByCallId.set(reuse.call.id, [note]);
        }
        for (const dup of sameRoundDups) {
          const anchor = executedByCallId.get(dup.anchorId);
          // 分支中断锚点不进复用表（上面第二遍已为它真执行过一次）。
          // 后台委派的受理收执同样不复用：它不是产出，同参重派必须真派——
          // 编排器会认出那支还在后台跑，回来一份指向它的收执。
          if (anchor?.result.success && branchOutcomeOf(anchor) === undefined && anchor.result.deferred !== true) {
            reusedTextByCallId.set(dup.call.id, `${textOfResult(anchor)}\n\n${DEDUPE_NOTE.raw}`);
            reusedNotesByCallId.set(dup.call.id, [DEDUPE_NOTE]);
          }
        }
        const toolResults: ExecutedToolResult[] = [];
        for (const call of toolCalls) {
          if (reusedTextByCallId.has(call.id)) {
            const reused = reusedTextByCallId.get(call.id)!;
            toolResults.push({
              toolCallId: call.id,
              toolName: call.function.name,
              result: {
                id: call.id,
                toolName: call.function.name,
                result: reused ?? 'dedupe resolution failed',
                success: reused !== null,
                duration: 0,
                ...(sessionReusedCallIds.has(call.id) ? { reusedFrom: 'session' as const } : {}),
              },
              duration: 0,
              synthetic: true,
            });
            continue;
          }
          const tr = executedByCallId.get(call.id);
          if (tr) toolResults.push(tr);
        }
        // Real executions already streamed their ToolResult at completion
        // time; this tail loop emits only the synthetic results (dedupe
        // reuse / same-round repeats), so no card hears its result twice.
        const liveEmitted = new Set(executedResults.map((tr) => tr.toolCallId));
        for (const result of toolResults) {
          if (liveEmitted.has(result.toolCallId)) continue;
          const notes = reusedNotesByCallId.get(result.toolCallId);
          // 事件正文去掉通知原文（人按结构渲染），messages 仍用带原文的版本。
          const payload = notes?.length
            ? {
                ...result,
                notes,
                result: {
                  ...result.result,
                  result: typeof result.result.result === 'string'
                    ? stripTrailingNoteLines(result.result.result, notes)
                    : result.result.result,
                },
              }
            : result;
          yield { type: 'ToolResult', payload, timestamp: Date.now() };
        }
        // Advance the consecutive-call cursor from the last REAL execution
        // (second-pass retries included). 合成拒绝/回放不进游标：它们没真
        // 碰世界，进了游标会让下一次同参验证在去重处直接拿走回放结果，绕过
        // 复用守卫的连续拒绝计数（无限回放）。
        const realExecs = executedResults.filter(tr => !tr.engineRefusal && !tr.synthetic);
        const lastExec = realExecs[realExecs.length - 1];
        if (lastExec) {
          const callFor = toolCalls.find((c) => c.id === lastExec.toolCallId);
          // 后台委派的受理收执不是产出：把它当成功游标会让同参重派被去重
          // 吞成回放（一个永远不会有结果的回放）。游标按失败记，重发真派。
          const deferredReceipt = lastExec.result.deferred === true;
          lastExecuted = {
            key: reuseKeyFor(lastExec.toolName, callFor?.function.arguments ?? ''),
            text: deferredReceipt ? '' : textOfResult(lastExec).slice(0, 8_000),
            ok: lastExec.result.success && !deferredReceipt,
            // 分支中断（暂停/停掉一支）的成功不可复用：同参重派是断点续跑
            // 的入口，缓存回放会让"继续"永远停在上一轮的暂停快照上。
            outcome: deferredReceipt ? undefined : branchOutcomeOf(lastExec),
          };
        }

        // Append tool results to the conversation BEFORE anything else
        // consumes `messages`: the failure-policy branches below AND the
        // eventual Interrupted/Completed payloads (handover request, persisted
        // checkpoint) all assume every assistant.toolCalls is paired with tool
        // role messages — an unpaired tail gets the handover LLM call and any
        // resume request rejected with 400. (The policy-stop branch used to
        // emit handover/Interrupted BEFORE this push, so "graceful handover"
        // never actually worked in the most common stop scenario.)
        for (const tr of toolResults) {
          const rawText = tr.result.success
            ? typeof tr.result.result === 'string' ? tr.result.result : JSON.stringify(tr.result.result)
            : failedResultText(tr.result);
          const resultText = capToolResult(rawText, tr.toolName);
          // 写入成本反馈（2026-11-23）：拼在这条结果尾部，模型在同一配平里读到。
          // 合成结果（同参复用）不算真实写入：去重已经避免了重复执行，再记一次
          // 会把「同一路径第几次写」算错。
          const writeCall = toolCalls.find((c) => c.id === tr.toolCallId);
          // 事件已经先算过这一条（completion 顺序）；这里取同一个 memo，保证
          // 「首次/重写」计数只记一次，但 messages 仍按原始调用顺序装配。
          const writeNote = takeWriteNote(tr, writeCall);
          const resultContent = writeNote ? `${resultText}\n\n${writeNote.raw}` : resultText;
          // 同步回合账：委派现身就不再催拆分；同参复用的合成结果不重复记账。
          if (!tr.synthetic) {
            turnWrites.observe(
              tr.toolName,
              writeCall?.function.arguments,
              tr.result.success === true,
              ctx.isDelegationCall?.(tr.toolName) === true,
            );
          }
          // W4-2: tool screenshots fold into the tool message as images — the
          // model sees the page it just captured (visual loop 改→截→判→修).
          messages.push({
            role: 'tool',
            content: resultContent,
            toolCallId: tr.toolCallId,
            toolName: tr.toolName,
            images: tr.result.images,
            // 受理收执的 durable 标记（2026-11-18 档二续）：结算送达时置
            // false。它是崩溃恢复的唯一判据——转录里还挂着 true 的收执，
            // 说明上个进程退出时那支没回来（见 shared/detachedResume）。
            ...(tr.result.deferred === true ? { deferred: true } : {}),
          });
          budget.addTokens(resultContent);
        }
        // 验收即停注入（2026-11-21）：项目级验证刚跑绿，就在下一轮模型眼前
        // 摆一条收束提醒。位置与另外两条中途注入（并行提醒 / 下层约定）同缝：
        // 工具结果刚配平完，内部 user 消息不会插进 toolCalls 与结果之间。
        // 只提醒一次；模型仍可自主决定是否还有用户真正要的交付物没写。
        // 两条判据共用这一处缝：都要在每条工具结果上记账（无写入连靠回合推进
        // 结算），但每回合各自最多注入一次；先绿后进展的优先级无所谓——两者
        // 同时命中时，绿的收束语义更强。
        // 阶段 2 修正（2026-12-12）：本批成功的改世界结果先作废旧绿。树变了，
        // 之前那次验收通过不再代表当前树；不作废就会把「写一步、验一步」里
        // 后面的验收当成重复验收拦掉（长尾样本实证：hard 下第 2、3 次被拒并
        // 摘工具）。绿证据本身不算改世界，否则验收会把自己的绿抹掉。
        if (greenWatch) {
          for (const tr of toolResults) {
            if (tr.engineRefusal || tr.synthetic || tr.result.success !== true) continue;
            const call = toolCalls.find((c) => c.id === tr.toolCallId);
            const name = call?.function.name ?? tr.toolName;
            if (isGreenEvidenceCall(name, call?.function.arguments)) continue;
            // shell 不看语义（mkdir/git 也算动手），与落定核查同一保守口径。
            if (name === 'execute_command' || !isReadOnlyTool(name)) {
              greenWatch.invalidate();
              break;
            }
          }
        }
        // 重复验证守卫：真写入/编辑发生才作废旧计数（产品代码变了，下一次验是首次）；
        // 真执行过的验证命令计数加一（2026-12-25 复测：失败的重复跑同样计数）。
        // 只改验证脚本不算产品代码改动，不清计数：反复修自写测试 stub 再跑是
        // 过度验证的主要形态（2026-12-27 复测：同一 verify.mjs 改一次跑一次，
        // 8 次里 7 次都在修测试自己）。判定口径与拦截时一致（同一条签名）。
        if (repeatVerify) {
          for (const tr of toolResults) {
            if (tr.engineRefusal || tr.synthetic) continue;
            const call = toolCalls.find((c) => c.id === tr.toolCallId);
            const name = call?.function.name ?? tr.toolName;
            const args = call?.function.arguments;
            if (name === 'execute_command') {
              const command = commandFromArgs(args);
              if (isProjectVerificationCommand(command) || isVerificationScriptCommand(command)) continue;
              // 普通 shell 命令（跑程序、ls、cat…）没有改代码，不能清零重复验证计数：
              // 2026-12-26 真机判例里模型交替跑 `node src/analytics.mjs` 与
              // `node --test …`，每次跑程序都清计数，同一套测试跑了 4 次一次没拦。
              if (tr.result.success === true && commandWritesFiles(command)) {
                // 用 shell 重定向/heredoc 只改验证脚本同样不算产品代码改动。
                if (commandWritesOnlyVerificationScripts(command)) continue;
                repeatVerify.invalidate();
                break;
              }
              continue;
            }
            if (!isReadOnlyTool(name) && tr.result.success === true) {
              if ((name === 'write_file' || name === 'edit_file') && isVerificationScriptWrite(name, args)) continue;
              repeatVerify.invalidate();
              break;
            }
          }
          for (const tr of toolResults) {
            if (tr.engineRefusal || tr.synthetic) continue;
            const call = toolCalls.find((c) => c.id === tr.toolCallId);
            repeatVerify.observe(call?.function.name ?? tr.toolName, call?.function.arguments);
          }
        }
        // 验证卫生账：成功写/改的文件记入输入指纹；可信地通过的验证命令记下
        // 「已通过」；其它可能改树的成功操作（非验证 shell/写类工具）作废结论。
        // 「可信地通过」= 退出码由验收本身决定（管道/尾巴换码不算，同绿门口径）。
        if (verifyReuse) {
          for (const tr of toolResults) {
            if (tr.engineRefusal || tr.synthetic || tr.result.success !== true) continue;
            const call = toolCalls.find((c) => c.id === tr.toolCallId);
            const name = call?.function.name ?? tr.toolName;
            const args = call?.function.arguments;
            if (name === 'write_file' || name === 'edit_file') {
              // 只改校验脚本不改产品输入指纹，但新断言要真跑：作废已通过结论；
              // 改脚本次数单独记账（超过上限后 judgeWrite 拒绝继续改测试自己）。
              if (isVerificationScriptWrite(name, args)) verifyReuse.noteScriptEdit(verificationScriptWritePath(name, args));
              else verifyReuse.noteWrite(name, args);
              continue;
            }
            if (name === 'execute_command') {
              const command = commandFromArgs(args);
              if (isGreenEvidenceCommand(command)) verifyReuse.noteResult(name, args, true, textOfResult(tr));
              else if (isProjectVerificationCommand(command) || isVerificationScriptCommand(command)) verifyReuse.noteResult(name, args, false);
              // 只读 shell 与只改验证脚本的 shell 都不改产品输入指纹；此前任何
              // 非验证 shell 都清「已通过」，导致读一下文件后复用守卫失效。
              else if (commandWritesFiles(command) && commandWritesOnlyVerificationScripts(command)) verifyReuse.noteScriptEdit();
              else if (commandWritesFiles(command)) verifyReuse.invalidate();
              continue;
            }
            if (!isReadOnlyTool(name)) verifyReuse.invalidate();
          }
        }
        for (const tr of toolResults) {
          const call = toolCalls.find((c) => c.id === tr.toolCallId);
          const greenNote = greenWatch ? greenWatch.observe(tr.toolName, call?.function.arguments, tr.result.success === true) : '';
          const progressNote = progressWatch
            ? progressWatch.observe(call?.function.name ?? tr.toolName, call?.function.arguments, tr.result.success === true, turnCount)
            : '';
          const note = greenNote || progressNote;
          if (!note) continue;
          messages.push({ role: 'user' as const, content: note, internal: true });
          budget.addTokens(note);
          break;
        }

        // 下层约定按「真读到文件」注入（2026-11-15）。请求文本里的路径提示
        // 只是提前量；真正决定某个目录的 AGENTS.md 该生效的，是本轮真的读了
        // 那里的文件。位置必须在工具结果配平之后：内部 user 消息绝不能插进
        // assistant.toolCalls 与它的结果之间（400 的经典来路）。失败读不触发
        // ——目录不一定真在工作范围里，一条失败的 path 只会多花 token。
        if (ctx.workspaceConventions) {
          const okIds = new Set(toolResults.filter((tr) => tr.result.success).map((tr) => tr.toolCallId));
          const touched = filePathsFromToolCalls(toolCalls.filter((c) => okIds.has(c.id)));
          if (touched.length > 0) {
            try {
              for (const layer of await ctx.workspaceConventions(touched)) {
                const text = layer.text.trim();
                if (!text || injectedConventions.has(layer.source)) continue;
                injectedConventions.add(layer.source);
                ctx.conventionsDelivered?.add(layer.source);
                const note = `<project_conventions source="${layer.source}">\n${text}\n</project_conventions>\n上面这份规则是刚读到这里文件时才加载的：它只管这个目录，与更外层的约定冲突时以它为准。`;
                messages.push({ role: 'user' as const, content: note, internal: true });
                budget.addTokens(note);
              }
            } catch {
              /* 约定加载是增强，读不到就不带——不能因为一个文件坏了整回合 */
            }
          }
        }

        // 生产侧并行提醒的回合中途送达（2026-11-18 run4 判例）：envFacts 通道
        // 只在 send 装配时生效，而工程构建是单个 send 内的长回合——中途处方
        // 必须走内部消息缝（workspaceConventions 同款）。宿主按回合账决定给
        // 不给（体量过阈+零委派），每次配平点拉一次；空串＝无事。
        const parallelNudge = ctx.pullTurnParallelNudge?.();
        if (parallelNudge?.trim()) {
          // 节流先于取结构：instructionNote 返回空串时不能把 pendingNote 读清，
          // 否则这一条提醒模型没收到、人话也没发，下回合又只剩空账（审计 §三 B2）。
          const note = instructionNote(parallelNudge.trim());
          if (note) {
            messages.push({ role: 'user' as const, content: note, internal: true });
            budget.addTokens(note);
            // 结构化版本与字符串同源；宿主读走字符串后仍能给人看一条人话。
            const structuredParallel = takeBuildParallelNudgeNote();
            if (structuredParallel) {
              yield { type: 'ModelNote', payload: { note: structuredParallel }, timestamp: Date.now() };
            }
          }
        }

        // 思考体量处方（shared/reasoningNudge）：与并行提醒同一缝，每回合至多
        // 一次。指令型提醒也过 noteBudget——同一段文字 K 轮内不重复。
        const reasoningNote = instructionNote(reasoningNudge.takeNudge());
        if (reasoningNote) {
          messages.push({ role: 'user' as const, content: reasoningNote, internal: true });
          budget.addTokens(reasoningNote);
        }

        // 后台委派的结果送达（2026-11-18 档二）：委派工具 detach 后批次立刻
        // 清空，支的产出晚到——这里是转录里唯一「配对完整」的稳定缝（与
        // workspaceConventions / parallelNudge 同一处）。结果以内部 user 消息
        // 进转录；同时发一条 backgroundSettle 的 ToolResult，让宿主的委派卡
        // 从「后台运行中」结算成真结果（不新开卡）。
        for (const settled of ctx.detachedBranches?.takeSettled() ?? []) {
          markDelegationSettled(messages, settled.toolCallId);
          // 同参重派的收执不是独立支，但同样挂着 deferred：不一起收口，卡面
          // 会永远「后台运行中」，重启还会被崩溃恢复误报成丢了的那批。
          for (const alias of settled.aliasToolCallIds ?? []) markDelegationSettled(messages, alias);
          const note = backgroundBranchNote(settled);
          messages.push({ role: 'user' as const, content: note, internal: true });
          budget.addTokens(note);
          yield {
            type: 'ToolResult',
            payload: {
              toolName: settled.toolName,
              result: settled.result,
              duration: settled.duration,
              toolCallId: settled.toolCallId,
              ...(settled.aliasToolCallIds?.length ? { aliasToolCallIds: settled.aliasToolCallIds } : {}),
              backgroundSettle: true,
            },
            timestamp: Date.now(),
          };
        }

        // 回合中途检查点（2026-11-09 强杀丢会话判例）：工具结果刚配平进消息
        // 账，这是本轮唯一「配对完整」的稳定点。GUI 据此节流落盘中间态——
        // 此前整回合只活在渲染进程内存，回合收尾才落盘，强杀=产物全灭、盘上
        // 只剩用户输入。浅拷贝数组（消息对象共享）：下游 persist 只读不改。
        yield { type: 'TurnCheckpoint', payload: { messages: [...messages] }, timestamp: Date.now() };

        // 验证守卫连续拒绝达上限：模型仍坚持重跑同一验证/改同一测试脚本，
        // 再送拒绝只会无限循环。放在 transcript 配对之后走 handover 收尾。
        if (verifyWindDownReason) {
          const handover = yield* emitHandover(verifyWindDownReason);
          yield { type: 'Interrupted', payload: { reason: verifyWindDownReason, reasonCode: 'verification_guard_stop', ...(handover ? { handover } : {}), lastState: 'ACT', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true; break;
        }

        // 拒绝兜底（4a）：累计 3 次重发被隔离调用——明确指令装听不见、机械
        // 拒绝也没能改变行为，剩余阶梯全失去意义，真话交还。放在 transcript
        // 配对之后：Interrupted 携带的 messages 必须已配平，续跑才不 400。
        if (quarantinedRefusals >= 3) {
          const reason = `The engine refused ${quarantinedRefusals} re-issues of quarantined calls this turn — the same dead-end call kept being repeated even after explicit skip directives and mechanical refusal. Handing the turn back for guidance.`;
          yield* emitHandover(reason);
          yield { type: 'Interrupted', payload: { reason, reasonCode: 'failure_policy_stop', lastState: 'ACT', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true; break;
        }

        // Track tool failures and consult policy. relaySkip（级联合成 skip）
        // 不入账：它本身就是降级动作，再当失败燃料会三条链三轮凑满 8 停
        // （2026-11-01 审查判例）。engineRefusal 同理（四期 4a）：拒绝是旧
        // 裁决的执行，兜底走 quarantinedRefusals 计数，不走失败账。
        const toolErrors = toolResults.filter(tr => !tr.result.success && !tr.relaySkip && !tr.engineRefusal);
        // 部分成功轮口径（4a）：本轮里是否有调用真成功过——轮里有成功就证
        // 明基础设施活着，这轮的失败只喂重复/类环检测器，不喂通用 count 阶梯。
        // 引擎拒绝的合成结果不算成功（它没碰世界）；dedupe 复用的合成结果
        // 也不算（零真实执行，评审 F2：别把「复读旧账」当「基础设施活着」）。
        const roundHadSuccess = toolResults.some(tr => tr.result.success && !tr.engineRefusal && !tr.synthetic);
        const callsById = new Map(toolCalls.map(c => [c.id, c]));
        for (const te of toolErrors) {
          failures.push({
            type: 'tool_error',
            message: failedResultBareText(te.result) || 'Unknown',
            turnNumber: turnCount,
            toolName: te.toolName,
            callArgs: callsById.get(te.toolCallId)?.function.arguments,
            // 纯失败轮缺省（false 是默认口径），只有混合轮才带标记。
            ...(roundHadSuccess ? { roundHadSuccess: true as const } : {}),
          });
        }
        if (toolErrors.length > 0 && ctx.failurePolicy) {
          const action = ctx.failurePolicy.decide(failures);
          // 四期 4a：强制 skip 落地——把最近失败的调用拉入本轮隔离名单
          // （tool + args 原文）。args 缺席（异常路径拿不到原文）就不入册：
          // 策略措辞仍在，只是没有机械执行兜底。
          if (action.kind === 'degrade' && action.quarantineLastCall) {
            const lastFailure = failures[failures.length - 1];
            if (lastFailure.toolName && typeof lastFailure.callArgs === 'string') {
              turnQuarantined.add(`${lastFailure.toolName}::${lastFailure.callArgs}`);
            }
          }
          // B3.6：阶梯现状留给下一回合（包含隔离动作本身）。
          recordFailureStatus(failureStatusKey, failures, action);
          yield { type: 'FailurePolicyDecision', payload: { action, failure: failures[failures.length - 1], turnNumber: turnCount }, timestamp: Date.now() };
          if (action.kind === 'stop') {
            yield* emitHandover(action.reason);
            yield { type: 'Interrupted', payload: { reason: action.reason, reasonCode: 'failure_policy_stop', lastState: 'ACT', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true; break;
          }
          // v1.9.7 — every failed execution explicitly degrades the subsequent
          // reasoning: the model is told the exact call is a dead-end and to
          // prefer paths already proven this session. Complements the policy
          // hint (which decides retry vs reflect): a retry must change
          // something material instead of re-issuing the identical call.
          // 同一轮的退化说明 + 策略指令合并成一条：以前是 N+1 条独立 internal
          // 消息，内容全是「这条调用已死 + 接下来怎么做」，分开发只让模型多
          // 读几遍同一件事（2026-11-21 提醒审计）。
          const failureNote = instructionNote([
            ...toolErrors.map((te) => this.degradationNote(te, callsById.get(te.toolCallId)?.function.arguments)),
            action.kind === 'degrade' ? action.reason : action.hint,
          ].filter(Boolean).join('\n\n'));
          if (failureNote) {
            messages.push({ role: 'user' as const, content: failureNote, internal: true });
            budget.addTokens(failureNote);
          }
          // 失败的检索轮同样推进守卫（审计批 5⑧）：全检索轮全失败也要在
          // 上限处触发收束指令，否则模型可以无限循环失败搜索。
          const failedBump = this.bumpResearchStreak(researchStreak, toolCalls);
          researchStreak = failedBump.streak;
          if (failedBump.wrapUp) {
            const wrapUp = instructionNote(failedBump.wrapUp);
            if (wrapUp) {
              messages.push({ role: 'user' as const, content: wrapUp, internal: true });
              budget.addTokens(wrapUp);
            }
          }
          turnCount++; budget.incrementTurn();
          yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
          continue;
        }

        // Hook: after_act
        if (ctx.hooks) {
          const results = await ctx.hooks.dispatch('after_act', { messages, turnCount, phase: 'ACT' });
          if (results.some(r => r.action === 'abort')) {
            yield { type: 'Interrupted', payload: { reason: 'Hook aborted after act', lastState: 'ACT', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true; break;
          }
        }

        // A clean tool round resets the failure streak so the recovery policy
        // only escalates on genuinely consecutive failures.
        if (toolErrors.length === 0) {
          failures.length = 0;
          // 长任务放大器修正（2026-10-31）：流超时的打击预算原本跨整回合累计、
          // 成功不清零——几十个 THINK 轮的长回合先后撞上互不相干的瞬时流
          // 超时，就会在与当轮质量无关的位置被杀。对齐 failures 的清零语义：
          // 干净工具轮证明基础设施已恢复，上一轮的打击账随轮作废。持续卡死
          // 的链路轮轮超时，账在轮内照累计照停，不会被这条放水。
          streamResumes = 0;
          streamTimeoutRepeats = 0;
          toolCallResumes = 0;
          // 干净轮证明链路已恢复：压缩救援的配额随之重置，下一次独立卡顿
          // 仍有缩小请求的机会。
          timeoutCompactionUsed = false;
          timeoutCompactionRetried = false;
          // B3.6：干净轮证明链路已恢复，上一段失败现状随之作废——否则下一
          // 回合的 envFacts 会递一段已经翻篇的阶梯。
          resetFailureStatus(failureStatusKey);
        }

        yield { type: 'StateChange', payload: { from: 'ACT', to: 'OBSERVE', stateId: sid() }, timestamp: Date.now() };
        completedSteps.push('OBSERVE');

        // Tool results were already appended to `messages` right after
        // execution (shared with the failure-policy branches — a single push
        // site keeps every consumer of `messages` well-formed).

        // v1.9.7 — same degradation without a failure policy: the model still
        // sees the raw error, but the explicit directive guarantees the next
        // THINK treats the failed call as a dead-end instead of re-issuing it.
        if (toolErrors.length > 0) {
          const failureNote = instructionNote(toolErrors.map((te) => this.degradationNote(te, callsById.get(te.toolCallId)?.function.arguments)).join('\n\n'));
          if (failureNote) {
            messages.push({ role: 'user' as const, content: failureNote, internal: true });
            budget.addTokens(failureNote);
          }
        }

        // v1.9.15 — research-loop guard: after several consecutive all-web
        // research rounds, tell the model to stop searching and synthesize from
        // the evidence it already has. The streak resets on any non-research
        // tool round (real work) and after the nudge, so it re-fires if the
        // model keeps researching instead of answering. 推进逻辑收编到
        // bumpResearchStreak（审计批 5⑧），与失败路径共用同一机制。
        const bump = this.bumpResearchStreak(researchStreak, toolCalls);
        researchStreak = bump.streak;
        if (bump.wrapUp) {
          const wrapUp = instructionNote(bump.wrapUp);
          if (wrapUp) {
            messages.push({ role: 'user' as const, content: wrapUp, internal: true });
            budget.addTokens(wrapUp);
          }
        }

        turnCount++;
        budget.incrementTurn();
        yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };

        // Hard step cap (opt-in). With no hardMaxTurns set the budget is elastic
        // and the agent keeps working past the soft maxTurns instead of stopping.
        const hardMaxTurns = ctx.budget.hardMaxTurns ?? 0;
        if (hardMaxTurns > 0 && turnCount >= hardMaxTurns) {
          yield { type: 'Interrupted', payload: { reason: 'max_turns', lastState: 'OBSERVE', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true;
          break;
        }
        continue;
      }

      // ── No tool calls → VERIFY ──
      // A turn aborted mid-THINK (the stream ended because the user hit Stop)
      // must NOT run a fresh verifier LLM call — surface the interruption
      // immediately instead of a pointless (and slow) verify round-trip. The
      // top-of-loop check would catch this next iteration, but only after the
      // verifier had already been invoked.
      if (ctx.signal?.aborted) {
        yield { type: 'Interrupted', payload: { reason: interruptedReasonFor(ctx.signal), lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
        interrupted = true;
        break;
      }
      // ── 终局闸：回合不能带着自己派出去的支收尾（2026-11-18 档二）──────
      // 模型在委派在飞时给出纯文本，看起来就是「答完了」——直接放行到 VERIFY
      // 会把后台支的产出永久丢在回合外（终态已发，没人再收，最终汇总还会把
      // 没跑完的活说成完成）。物理不变量：等在飞的支收齐（或用户暂停/停掉），
      // 把结果作为内部消息送达后重入 THINK，让模型拿真产出重写答复。等待期
      // 间没有别的活可干，等待本身不浪费。
      if (ctx.detachedBranches) {
        const gateStart = Date.now();
        let delivered = 0;
        // 等待期间支仍在吐活动（detach 后的常规情形）：批级 reader 早关了，
        // 这里自持一个，每片等待后把排队的 trace 带出去——否则卡片在整个
        // 终局等待里只有一个转圈。没有在飞支时不订阅。
        let gateActivity: ReturnType<NonNullable<typeof ctx.subagentEvents>['subscribe']> | undefined;
        try {
          for (;;) {
            if (ctx.signal?.aborted) break;
            // 已结算、还没被取走的支先送达：闸门此前只看在飞数，模型写草稿的
            // 那一拍若恰好是支失败收尾（2026-11-20 用户判例：三支并行全部报错，
            // 主 agent 手里只有「还在等」的草稿），pendingCount 已归零，结果
            // 会被整段跳过、一条都送不到主 agent。先取再判。
            for (const settled of ctx.detachedBranches.takeSettled()) {
              markDelegationSettled(messages, settled.toolCallId);
              for (const alias of settled.aliasToolCallIds ?? []) markDelegationSettled(messages, alias);
              const note = backgroundBranchNote(settled);
              messages.push({ role: 'user' as const, content: note, internal: true });
              budget.addTokens(note);
              delivered++;
              yield {
                type: 'ToolResult',
                payload: {
                  toolName: settled.toolName,
                  result: settled.result,
                  duration: settled.duration,
                  toolCallId: settled.toolCallId,
                  ...(settled.aliasToolCallIds?.length ? { aliasToolCallIds: settled.aliasToolCallIds } : {}),
                  backgroundSettle: true,
                },
                timestamp: Date.now(),
              };
            }
            if (ctx.detachedBranches.pendingCount() === 0) break;
            if (Date.now() - gateStart >= BRANCH_GATE_MAX_WAIT_MS) break;
            gateActivity ??= ctx.subagentEvents?.subscribe();
            await ctx.detachedBranches.waitForSettlement(BRANCH_SETTLE_POLL_MS, ctx.signal);
            for (const event of gateActivity?.drainAvailable() ?? []) {
              yield { type: 'SubagentActivity', payload: event, timestamp: Date.now() };
            }
          }
        } finally {
          gateActivity?.close();
        }
        if (ctx.signal?.aborted) {
          yield { type: 'Interrupted', payload: { reason: interruptedReasonFor(ctx.signal), lastState: 'THINK', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true;
          break;
        }
        if (delivered > 0) {
          // 刚才那条纯文本是「支还没回来时」的草稿：结果已进转录，重入 THINK
          // 让模型据此给真答复（与 continueGuard 同一形状：保留草稿，注入后
          // 重开一轮）。
          turnCount++;
          budget.incrementTurn();
          yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
          continue;
        }
        // 兜底（正常不可达）：支没在活性上限内结算。如实告知，不装作全收齐。
        const pending = ctx.detachedBranches.pendingCount();
        if (pending > 0) {
          const note = `[background branch pending] 还有 ${pending} 支后台委派没回来（超出了本次等待上限）。你的最终汇总必须如实说明这一点——不要把它们当成已完成，也不要计算它们的产出。`;
          messages.push({ role: 'user' as const, content: note, internal: true });
          budget.addTokens(note);
        }
      }
      // Hook: before_verify
      if (ctx.hooks) {
        const results = await ctx.hooks.dispatch('before_verify', { messages, turnCount, phase: 'VERIFY' });
        if (results.some(r => r.action === 'abort')) {
          yield { type: 'Interrupted', payload: { reason: 'Hook aborted before verify', lastState: 'VERIFY', completedSteps, messages, turnCount }, timestamp: Date.now() };
          interrupted = true; break;
        }
      }

      yield { type: 'StateChange', payload: { from: 'THINK', to: 'VERIFY', stateId: sid() }, timestamp: Date.now() };
      completedSteps.push('VERIFY');

      let verifyPassed = true;
      if (ctx.verifier) {
        try {
          const result = await runWithDeadline(
            () => ctx.verifier!.evaluate({ output: content, context: messages }),
            ctx.signal,
            Math.min(VERIFIER_TIMEOUT_MS, budget.streamDeadlineMs()),
            'verification',
          );
          const evidence = result.evidence ?? [{
            id: `verifier_round_${turnCount}`,
            checkName: 'verifier',
            status: result.passed ? 'passed' : 'failed',
            summary: result.feedback ?? (result.passed ? 'Engine verifier passed.' : 'Engine verifier failed.'),
            source: 'engine' as const,
            timestamp: Date.now(),
          }];
          const hasFailedEvidence = evidence.some((item) => item.status === 'failed');
          const hasIncompleteEvidence = evidence.some((item) => item.status === 'incomplete' || item.status === 'not_run');
          verification = {
            status: !result.passed || hasFailedEvidence
              ? 'failed'
              : hasIncompleteEvidence
                ? 'incomplete'
                : 'passed',
            evidence,
          };
          if (!result.passed) {
            verifyPassed = false;
            failures.push({ type: 'verify_failure', message: result.feedback ?? 'Verification failed', turnNumber: turnCount });
            if (ctx.failurePolicy) {
              const action = ctx.failurePolicy.decide(failures);
              recordFailureStatus(failureStatusKey, failures, action);
              yield { type: 'FailurePolicyDecision', payload: { action, failure: failures[failures.length - 1], turnNumber: turnCount }, timestamp: Date.now() };
              if (action.kind === 'stop') {
                yield* emitHandover(action.reason);
                yield { type: 'Interrupted', payload: { reason: action.reason, reasonCode: 'failure_policy_stop', lastState: 'VERIFY', completedSteps, messages, turnCount }, timestamp: Date.now() };
                interrupted = true; break;
              }
              const recoveryAction = action.kind === 'retry' ? 'retry' as const : action.kind === 'degrade' ? 'skip' as const : 'reflect' as const;
              const hint = action.kind === 'degrade' ? action.reason : (action as { hint: string }).hint;
              yield {
                type: 'Error',
                payload: { code: 'VERIFY_FAILED', message: hint, stateType: 'VERIFY', recoverable: true, recoveryAction },
                timestamp: Date.now(),
              };
              // hint already resolves degrade → action.reason, so the degraded
              // directive reaches the model instead of vanishing.
              // internal: true（审计批 5③）——这是给模型的机制指令，不是用户
              // 说话：漏标会渲染成用户气泡。语言判定已搬宿主（2026-11-06 P3），
              // 但 internal 纪律不随之退役。
              const throttledHint = instructionNote(hint);
              if (throttledHint) messages.push({ role: 'user' as const, content: throttledHint, internal: true });
              // 空轮（sawDone、无正文、无工具调用）在 messages 里不留任何痕迹：
              // 重发的请求与失败那轮逐字节相同，模型只会给出同样的空回复
              // （HY4 真机 7 轮空转同源；阶梯提示又会被 instructionNote 去重，
              // 后续轮次连变化都没有）。此时不论阶梯提示是否被去重，都补一条
              // 「你刚才只出了思考」的机制指令，保证下一轮请求与失败轮不同。
              if (!throttledHint && content.trim().length === 0 && !sawToolCall) {
                messages.push({ role: 'user' as const, content: EMPTY_TURN_HINT, internal: true });
                budget.addTokens(EMPTY_TURN_HINT);
              }
            } else {
              yield {
                type: 'Error',
                payload: { code: 'VERIFY_FAILED', message: result.feedback ?? 'Verification failed', stateType: 'VERIFY', recoverable: true, recoveryAction: 'reflect' },
                timestamp: Date.now(),
              };
              // 同一份验证失败反馈连续几轮重复时只发一次：模型没改代码，
              // 重读同一句话不会帮它改对（同一验证重复失败是打转的典型形态）。
              const verifyNote = instructionNote(`Verification failed: ${result.feedback ?? ''}. Please review the output above and fix any issues.`);
              if (verifyNote) {
                messages.push({ role: 'user' as const, content: verifyNote, internal: true });
              } else if (content.trim().length === 0 && !sawToolCall) {
                // 同上：去重后的空轮必须换一个请求发出去，否则是确定性重现。
                messages.push({ role: 'user' as const, content: EMPTY_TURN_HINT, internal: true });
                budget.addTokens(EMPTY_TURN_HINT);
              }
            }
            turnCount++;
            budget.incrementTurn();
            yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
            // Hook: after_verify (failed path)
            if (ctx.hooks) {
              await ctx.hooks.dispatch('after_verify', { messages, turnCount, phase: 'VERIFY' });
            }
            continue;
          }
        } catch (err: any) {
          if (ctx.signal?.aborted || err?.name === 'AbortError') {
            yield { type: 'Interrupted', payload: { reason: interruptedReasonFor(ctx.signal), lastState: 'VERIFY', completedSteps, messages, turnCount }, timestamp: Date.now() };
            interrupted = true;
            break;
          }
          verification = {
            status: 'incomplete',
            evidence: [{
              id: `verifier_error_${turnCount}`,
              checkName: 'verifier',
              status: 'incomplete',
              summary: err?.message ?? String(err),
              source: 'engine',
              timestamp: Date.now(),
            }],
          };
          yield {
            type: 'Error',
            payload: { code: 'VERIFIER_ERROR', message: err?.message ?? String(err), stateType: 'VERIFY', recoverable: true, recoveryAction: 'skip' },
            timestamp: Date.now(),
          };
        }
      }

      // ── VERIFY passed → TERMINATE ──
      // Hook: after_verify
      if (ctx.hooks) {
        await ctx.hooks.dispatch('after_verify', { messages, turnCount, phase: 'VERIFY' });
      }

      // Successful verification resets the failure streak.
      failures.length = 0;

      // ── continueGuard: "is the task ACTUALLY done?" ──
      // The model ended its round with plain text and no tool calls, and
      // VERIFY passed. For a question that is the correct ending; for a
      // multi-step plan it is frequently a PREMATURE stop (the model reports
      // progress and goes quiet while stages remain). The GUI supplies a
      // guard that knows the live plan state; a directive return injects an
      // internal nudge and re-enters THINK instead of terminating.
      if (ctx.continueGuard) {
        const directive = ctx.continueGuard({ content, turnCount, guardContinues });
        const emptyOutputNudge = 'Your previous response contained no output. Either continue executing the remaining task steps with tools, or give your final answer as text — an empty response is not acceptable.';
        const nudge = typeof directive === 'string' && directive.trim()
          ? directive
          : (!content.trim() && guardContinues < MAX_GUARD_CONTINUES ? emptyOutputNudge : false);
        // continueGuard 不走节流：它的机制就是「同样的提醒最多再发 N 次」，
        // 去重会把计数账吃掉（2026-11-21 测试抓到：守卫只会响一次）——同文
        // 重复在这里恰恰是功能，不是噪音。
        if (nudge && guardContinues < MAX_GUARD_CONTINUES) {
          guardContinues++;
          messages.push({ role: 'user' as const, content: nudge, internal: true });
          budget.addTokens(nudge);
          turnCount++;
          budget.incrementTurn();
          yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
          continue;
        }
      }

      // 阶段 3 落定完整性核查：动手类请求 + 整轮零动作 + 只交了文字 = 提前
      // 收尾的典型形状（2026-11-21「盲目又啰嗦」判例与 12-11 复跑同形）。纯
      // 问答不触发：请求里没有动作词，或者这轮明明动过手。配额与 continueGuard
      // 同账，最多 3 次，杜绝无限重入。
      // 没有工具可用的回合（judge/摘要/无工具会话）不核查：核查的目的是把模型
      // 推回动手路径，工具清单为空时它无论如何都动不了手，只会白烧三轮。
      const auditCanAct = Boolean(ctx.tools)
        && ((ctx.toolsDefs?.length ?? 0) > 0 || Boolean(ctx.toolsDefsProvider));
      const auditRequest = ctx.userRequestText ?? auditUserPrompt;
      // 只读验证类请求（只读 / 不要修改 / only run）：完成标准是命令真跑过 +
      // 结果说话，不是改工作区；跳过核查，避免逼模型绕复用重跑（§7.7 第 2 项）。
      // 措辞没命中只读表时再加确定性兜底：请求不含施工动词、本回合实际
      // 执行的也只有只读工具/只读命令（含失败）→ 同样跳过，不追着问变更。
      const pureReadOnlyEffects = !looksLikeWorkspaceMutationRequest(auditRequest)
        && (runTriedReadOnly || isReadOnlyRequest(auditRequest));
      if (completionAuditEnabled() && auditCanAct && guardContinues < MAX_GUARD_CONTINUES
        && completionAuditCount < MAX_COMPLETION_AUDITS
        && !runActed && content.trim() && !isReadOnlyRequest(auditRequest)
        && !pureReadOnlyEffects && looksLikeActionRequest(auditRequest)) {
        const auditNote = renderCompletionAuditNudge();
        guardContinues++;
        completionAuditCount++;
        messages.push({ role: 'user' as const, content: auditNote, internal: true });
        budget.addTokens(auditNote);
        turnCount++;
        budget.incrementTurn();
        yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };
        continue;
      }

      // G-5: the design yields YieldControl at the bottom of every loop
      // iteration — including the one where VERIFY passes and we terminate.
      // Emit a final snapshot (no turn increment here; turnCount was already
      // counted by the last completed phase).
      yield { type: 'YieldControl', payload: { turnNumber: turnCount, budget: budget.snapshot() }, timestamp: Date.now() };

      finalOutput = content;
      yield { type: 'StateChange', payload: { from: 'VERIFY', to: 'TERMINATE', stateId: sid() }, timestamp: Date.now() };
      completedSteps.push('TERMINATE');
      break;
    }

    yield {
      type: 'Completed',
      payload: { finalOutput, isComplete: !interrupted, interrupted, turnCount, messages, usage: turnUsage, ...(requestUsages.length > 0 ? { requestUsages: [...requestUsages] } : {}), ...(requestCompositions.length > 0 ? { requestCompositions: [...requestCompositions] } : {}), verification },
      timestamp: Date.now(),
    };
  }

  /**
   * v1.9.7 — explicit degradation directive injected after every failed tool
   * call, so the next THINK step treats the call as a dead-end: do not repeat
   * the exact same call; adapt or switch; prefer what already worked.
   */
  private degradationNote(te: { toolName: string; result: ToolResult; toolCallId?: string }, args?: string): string {
    // 失败原文可能长达数 K：tool 结果正文会被 L1 占位裁剪，这条 internal user
    // 消息却不参与裁剪、会随历史一直重发到 L2 驱逐。只嵌一段摘要，完整内容
    // 指向上方的 tool result（模型仍可回读）。
    const rawText = failedResultBareText(te.result);
    if (SELF_DIRECTED_FAILURE_RE.test(rawText)) return '';
    const raw = rawText.replace(/\s+/g, ' ').trim() || 'unknown error';
    const summary = raw.length > DEGRADATION_ERROR_SUMMARY_CHARS
      ? `${raw.slice(0, DEGRADATION_ERROR_SUMMARY_CHARS)}… (truncated; see the tool result above for full output)`
      : raw;
    const selfFailure = verificationSelfFailureHint(te.toolName, args, rawText);
    return `Tool call ${te.toolName} failed: ${summary}. Degrade this approach — do NOT repeat the exact same call: either adapt it (different arguments) or use a different tool or strategy. Prefer approaches that have already proven successful this session.${selfFailure ? `\n${selfFailure}` : ''}`;
  }

  /**
   * v1.9.15 — research-loop guard streak advance (审计批 5⑧): a round made up
   * entirely of web-research tools advances the streak; hitting the limit
   * returns the wrap-up directive instead. Shared by the success path AND the
   * failure-policy path — a failed research round is still a research round,
   * and an all-research-all-failing loop is exactly where "stop searching,
   * synthesize" matters most (previously the failure branch's `continue`
   * skipped the update, so the guard never fired there).
   */
  private bumpResearchStreak(streak: number, toolCalls: ToolCall[]): { streak: number; wrapUp: string | null } {
    const allResearch = toolCalls.length > 0 && toolCalls.every((tc) => isWebResearchTool(tc.function.name));
    const next = allResearch ? streak + 1 : 0;
    if (next < RESEARCH_ROUND_LIMIT) return { streak: next, wrapUp: null };
    return {
      streak: 0,
      wrapUp: `You have spent ${RESEARCH_ROUND_LIMIT} consecutive web research rounds on this request — that is the research budget line, raised by the host, not a claim that your evidence is complete. Whether the evidence is enough is your call: if the answer is within reach of what you have already gathered, deliver it now in a complete, well-organized form; if a specific fact is still missing, state the assumption or the gap plainly rather than drifting into more open-ended searching.`,
    };
  }


}

