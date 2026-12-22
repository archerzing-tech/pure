// src/coding-agent/SubagentOrchestrator.ts
// v0.1 — Subagent orchestrator implementing ToolAdapter.
// When the parent LLM calls a subagent tool, the orchestrator spawns a new
// AgentLoopEngine instance, runs it to completion, and returns the result.

import { AgentLoopEngine } from '../engine/AgentLoopEngine';
import { parseToolArguments } from '../shared/parseRepair';
import { BRANCH_ABORT_REASON, isBranchAbort, isPauseAbort, PAUSE_ABORT_REASON } from '../shared/pauseSignal';
import { branchOutcomeOf } from '../shared/branchOutcome';
import { BranchLifecycle, type BranchState } from './branchLifecycle';
import type {
  BudgetConfig,
  DetachedBranchPort,
  DetachedBranchSettlement,
  EngineContext,
  FailurePolicy,
  IMemoryStore,
  IStateStore,
  LLMAdapter,
  Message,
  ToolAdapter,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from '../shared/types';
import { DefaultFailurePolicy } from '../engine/FailurePolicy';
import type { TokenUsage } from '../shared/types';
import { parseRelayDecl, withRelaySchema } from '../engine/relayPipeline';
import { trimUnresolvedToolCalls } from '../harness/Harness';
import { ContextEngine } from '../harness/ContextEngine';
import { applyPersonaOverlay } from '../harness/personaOverlays';
import { activeCharacterCore, activeWorkOrderNote } from '../character';
import { retrieveDelegationMemory } from './subagentMemory';
import { buildSkills, type PromptSkill } from '../shared/PromptAssembler';
import { detectReplyLanguage, replyLanguageDirective } from '../shared/langDetect';
import { composeUserTurn } from '../shared/promptLayers';
import { THIRD_PARTY_SCOPE_NOTE_EN, THIRD_PARTY_SCOPE_NOTE_ZH } from '../shared/thirdPartyScope';
import { currentTimeContext, formatResearchTimeBaseline } from '../shared/timeContext';
import type { SubagentDefinition, SubagentResult } from './types';
import { Tags } from './ToolRegistry';
import { createDefaultVerifier, type Verifier } from './Verifier';
import { BranchWriteLedger, type BranchOverlaySummary } from './branchWriteLedger';
import { BranchToolOverlay } from './branchToolOverlay';
import { BranchMergeOutlet } from './branchMergeOutlet';
import { WorktreeScopedTools, type BranchWorktreePort } from './branchWorktree';
import type { BranchRawFilePort } from '../shared/branchOverlayPort';
import type { BranchMergeCommitPort } from '../shared/branchMergeCommit';
import { appendTrace } from '../evolution/trace';

/** Terminal outcome of a subagent, used by the UI to color the badge and by
 * the orchestrator to distinguish a timeout/cancel from an ordinary failure.
 * 'paused' (阶段 12): the user paused the run — the checkpoint was saved and a
 * re-delegation of the SAME subtask resumes from it instead of starting over. */
export type SubagentStatus = 'running' | 'done' | 'failed' | 'timed_out' | 'cancelled' | 'paused';

/** Shared tail appended to EVERY built-in subagent system prompt: the reply is
 * consumed by the orchestrator agent, never shown raw to the user, so the
 * orchestrator's single-voice answer does not inherit a formal-report register.
 * English personas (code_reviewer / project_auditor) get the EN note, the
 * Chinese personas get the ZH note. */
const SUBAGENT_REPORT_NOTE_EN = `\n\nYour reply is read by the orchestrator agent, not shown to the user. Return compact findings only: conclusions, evidence (file:line, real command results), and open risks, as short bullets. No formal-report register, no pleasantries, no restating the task — the orchestrator will relay this conversationally. If your role protocol specifies a machine-readable final line (e.g. AUDIT: PASS/FAIL), still emit it exactly as instructed.`;
const SUBAGENT_REPORT_NOTE_ZH = `\n\n你的回复是给主 agent 汇总用的，不会直接展示给用户。只回要点：结论、证据（文件:行号、真实命令结果）、遗留风险，用简短列表。不要写成正式报告——不要标题、不要寒暄、不要复述任务，主 agent 会用口语向用户转述。`;

/** English-persona roles; everyone else gets the ZH note. */
const SUBAGENT_EN_PERSONA_ROLES = new Set(['code_reviewer', 'project_auditor']);

function subagentReportNote(name: string): string {
  return SUBAGENT_EN_PERSONA_ROLES.has(name) ? SUBAGENT_REPORT_NOTE_EN : SUBAGENT_REPORT_NOTE_ZH;
}

/** 保留参数 detach（2026-11-18 档二）：后台执行开关。与 relay 同样集中注入
 *  到每个委派工具的 schema，不改各定义本体（共享单例不能被污染）。 */
const DETACH_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'boolean',
  description: '是否后台执行，默认 true：true = 立刻返回受理收执，子任务在后台继续跑，真实产出稍后以内部消息送达（你可以同时干别的活）；false = 同步等它跑完再返回——下一步马上要用它的产出、或要根据结果改计划时用。relay 链里的调用总按同步执行。',
};

function withDetachSchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const props = inputSchema.properties;
  const existing = props && typeof props === 'object' && !Array.isArray(props) ? props : {};
  if ('detach' in existing) return inputSchema;
  return { ...inputSchema, properties: { ...existing, detach: DETACH_INPUT_SCHEMA } };
}

/** 保留参数 budget（2026-12 B-P1）：模型在宿主硬上限内调低这一支的预算。
 *  与其把话放进每个角色的描述（模型看得见的是工具 description，不是别的
 *  角色），集中注入让全部委派工具同形。 */
const BUDGET_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  description: '可选：为这一支分配预算（只能调低，宿主硬上限不可越过）。maxTurns = 最多推理轮数；maxTokens = 累计 token；maxWallMs = 总墙钟毫秒。钳制结果会随委派结果一并回告。',
  properties: {
    maxTurns: { type: 'number', description: '这一支最多跑几轮推理（正整数）。' },
    maxTokens: { type: 'number', description: '这一支累计可用的 token 上限（正整数）。' },
    maxWallMs: { type: 'number', description: '这一支的总墙钟上限，毫秒（正整数）。' },
  },
};

function withBudgetSchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const props = inputSchema.properties;
  const existing = props && typeof props === 'object' && !Array.isArray(props) ? props : {};
  if ('budget' in existing) return inputSchema;
  return { ...inputSchema, properties: { ...existing, budget: BUDGET_INPUT_SCHEMA } };
}

/** 支级隔离声明（B-P3b-1）：只有宿主真能给工作树时才注入——否则这个参数
 *  就是一个只会失败的把手。缺省是 overlay（或写透），不改变既有语义。 */
const ISOLATE_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'string',
  enum: ['overlay', 'worktree'],
  description: "支的隔离方式。缺省 'overlay'：编辑只进支账，命令仍看会话树（测试看不到自己的改动）。'worktree'：这一支在独立的 git worktree 里跑，读/写/命令都看到自己的改动——需要跑测试或构建且必须看见自己改动时用；要求 git 工作区，支级工作树最多 2 个并发，超限会诚实拒绝。",
};

function withIsolateSchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const props = inputSchema.properties;
  const existing = props && typeof props === 'object' && !Array.isArray(props) ? props : {};
  if ('isolate' in existing) return inputSchema;
  return { ...inputSchema, properties: { ...existing, isolate: ISOLATE_INPUT_SCHEMA } };
}

/** 隔离声明的受理前校验（与 budget 同口径：不合法就不接，不先给收执再失败）。 */
export function parseIsolateDecl(raw: unknown): { kind: 'overlay' | 'worktree' } | { error: string } {
  if (raw === undefined || raw === null) return { kind: 'overlay' };
  if (raw === 'overlay') return { kind: 'overlay' };
  if (raw === 'worktree') return { kind: 'worktree' };
  return { error: `isolate 只能是 'worktree' 或 'overlay'（收到 ${JSON.stringify(raw)}）——这次委派没有派出。` };
}

/**
 * A single progress snapshot emitted by the orchestrator while a subagent runs.
 * The host UI turns these into a live "which agent is working" view.
 */
/** One entry in a subagent's internal tool trace. The parent loop only hears
 * toolName via the old onTool path; this richer list (name + arg hint + state)
 * lets the activity panel show what a subagent actually did, not just that it
 * did something. */
export interface SubagentToolTrace {
  /** Tool the subagent invoked. */
  name: string;
  /** Short human-readable hint of the call's arguments (never full payloads). */
  args?: string;
  status: 'running' | 'completed' | 'failed';
}

export interface SubagentActivity {
  /** Parent tool-call id that spawned this subagent (stable UI key). */
  callId: string;
  /** Short quotable run id (ag-xxxxxxxx) shown on cards and embedded in
   *  terminal results — the locator when a specific run needs to be found in
   *  logs, transcripts, or a bug report. */
  agentId?: string;
  /** Subagent definition name, e.g. 'code_editor'. */
  agentName: string;
  /** Human description of the subagent's role. */
  agentRole?: string;
  /** Current engine state of the subagent (THINK / ACT / OBSERVE / ...). */
  state?: string;
  /** Last tool the subagent invoked. */
  toolName?: string;
  /** Outcome: true = finished successfully, false = failed / interrupted. */
  success?: boolean;
  error?: string;
  output?: string;
  /** Explicit lifecycle status used to derive the current active-agent set.
   * 'steered' (北极星第二步): a mid-run user steer was injected into this
   * subagent's next THINK — a momentary receipt, the run itself continues.
   * 'waiting': no progress for 30s (usually the model endpoint queueing) —
   * the run is alive but the provider is silent; reported so the card never
   * reads as dead.
   * 'retrying' (第 2 期第四刀): the failure policy chose retry/reflect inside
   * the subagent — a self-heal, the run continues and the state machine does
   * NOT move (the card lights up, the parent is not disturbed). */
  lifecycle?: 'queued' | 'started' | 'tool_running' | 'observing' | 'verifying' | 'done' | 'failed' | 'timed_out' | 'cancelled' | 'paused' | 'steered' | 'waiting' | 'retrying';
  /** High-level outcome (filled by onStart/onDone/onError). */
  status?: SubagentStatus;
  /** Monotonic per-call progress sequence; stale UI updates must be ignored. */
  sequence?: number;
  /** Epoch ms of the latest progress update. */
  lastUpdatedAt?: number;
  /** Whether the named tool is currently running or has returned. */
  toolState?: 'running' | 'completed';
  /** Wall-clock duration of the subagent run (ms), filled on done/error. */
  durationMs?: number;
  /** LLM tokens consumed (chunk count), filled on done/error. */
  tokensUsed?: number;
  /** Truncated summary of the delegated task (args.prompt/task) for the card header. */
  inputSnippet?: string;
    /** 分支级继续（第 2 期第三刀）：这一次委派命中了上一条 checkpoint（同参
   *  重派 → 稳定 sessionId），子引擎走的是 continue 而不是从头 run。血缘/
   *  续跑徽标的唯一事实来源，随 onStart / onDone 事件一起走。 */
  resumed?: boolean;
  /** B-P3a-4：支账摘要（只在 overlay 开关打开的支上有）。结算是最终写下的
   *  事实：`files > 0` = 这些路径还没进会话树；合并成功后会再推一拍更新，
   *  `files` 归零即「已全部合并」。 */
  changeSet?: BranchOverlaySummary;
  /** 第 3 期刀 3：命中存档时的断点轮数（随 resumed 一起走，不命中不带），
   *  供宿主出「从第 N 轮接上」的对话流回执——与 probeResumeCheckpoint 同一
   *  事实来源，预检/实际/回执三方不许分叉。 */
  resumedTurns?: number;
  /** 第 3 期刀 4：血缘号——这支累计跑过几轮（1 起），随 checkpoint 落盘跨
   *  重启存活。trace 行「第 N 次续跑」= runCount - 1；首派恒为 1。 */
  runCount?: number;
  /** 第 2 期第四刀：自愈重试的轮次（lifecycle 'retrying'）与原因摘要。 */
  attempt?: number;
  retryCause?: string;
  /** Epoch ms when the subagent started. */
  startedAt?: number;
  /** Subagent's hard timeout budget (ms). */
  timeoutMs?: number;
  /** Parent tool-call id that spawned this subagent (chain-of-delegation). */
  parentCallId?: string;
  /** Ordered, deduped-by-toolCallId trace of the tools the subagent ran so far. */
  toolTrace?: SubagentToolTrace[];
}

/** Optional UI progress sink — lets the host surface multi-agent activity. */
export interface SubagentProgress {
  onStart?: (a: SubagentActivity) => void;
  onState?: (a: SubagentActivity) => void;
  onTool?: (a: SubagentActivity) => void;
  onDone?: (a: SubagentActivity) => void;
  onError?: (a: SubagentActivity) => void;
  /** B-P3a-4：结算后的支账变了（`merge_branch` 把部分/全部路径合进了会话树）。
   *  不是运行事件：同一 callId 的卡从「N 个待合并」改为剩余数或已合完。 */
  onMergeState?: (a: SubagentActivity) => void;
}

/** Pure cap: derive a subagent's budget from the parent's so a single subagent
 * cannot burn the whole allocation. Exported so the code_reviewer fix — the
 * caps were once 6 turns / 20k tokens / 90s, far below what a multi-step
 * review (read several files, write a structured verdict) needs, so the
 * reviewer always aborted mid-review — is locked by a unit test. Most roles
 * stay tighter via their own `defaultTimeoutMs` AbortSignal. */
export interface DelegationBudgetClamp {
  budget: BudgetConfig;
  /** 请求值与宿主上限不一致时的逐项回告（空 = 完全按请求或未请求）。 */
  notes: string[];
  /** 只有显式请求了 maxWallMs 时才有值：这一支的「父等多久」。
   *  未请求时不要拿它覆盖角色的 defaultTimeoutMs——分段切片本来就靠
   *  defaultTimeoutMs / hardMaxTime 的比值决定能跑几段。 */
  wallMs?: number;
  /** 请求非法时的诚实理由；调用方应直接拒绝这次委派，不静默改成默认值。 */
  invalid?: string;
}

function compactBudgetNumber(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`;
  return String(value);
}

/**
 * 委派预算的下放与钳制（2026-12 B-P1）：模型可以调低一支的预算，不能越过
 * 宿主硬上限。钳制必须逐项回告——只钳不报，模型会以为额度放开了。
 * 纯函数：不改 base，不改 raw。
 */
export function clampDelegationBudget(base: BudgetConfig, raw: unknown): DelegationBudgetClamp {
  const budget: BudgetConfig = { ...base };
  if (raw === undefined || raw === null) return { budget, notes: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { budget, notes: [], invalid: 'budget 必须是对象：{ maxTurns?, maxTokens?, maxWallMs? }。' };
  }
  const request = raw as Record<string, unknown>;
  const notes: string[] = [];

  const readPositive = (key: 'maxTurns' | 'maxTokens' | 'maxWallMs'): number | undefined | { error: string } => {
    const value = request[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return { error: `budget.${key} 必须是正数（收到 ${String(value)}）。` };
    }
    return key === 'maxTurns' ? Math.max(1, Math.floor(value)) : Math.floor(value);
  };

  const apply = (
    key: 'maxTurns' | 'maxTokens' | 'maxWallMs',
    ceiling: number,
    field: 'maxTurns' | 'maxTotalTokens' | 'maxExecutionTime',
  ): string | undefined => {
    const requested = readPositive(key);
    if (requested === undefined) return undefined;
    if (typeof requested === 'object') return requested.error;
    if (requested > ceiling) {
      notes.push(`budget ${key} ${compactBudgetNumber(requested)} → clamped ${compactBudgetNumber(ceiling)} (host ceiling)`);
      budget[field] = ceiling;
    } else {
      budget[field] = requested;
    }
    return undefined;
  };

  const turnError = apply('maxTurns', base.maxTurns, 'maxTurns');
  if (turnError) return { budget, notes: [], invalid: turnError };
  const tokenError = apply('maxTokens', base.maxTotalTokens, 'maxTotalTokens');
  if (tokenError) return { budget, notes: [], invalid: tokenError };
  const wallError = apply('maxWallMs', base.maxExecutionTime, 'maxExecutionTime');
  if (wallError) return { budget, notes: [], invalid: wallError };
  const wallMs = request.maxWallMs === undefined ? undefined : budget.maxExecutionTime;

  // 总墙钟被调低时，单片时间不能比总时长还长（分段切片按 hardMaxTime 算）。
  if (budget.hardMaxTime !== undefined) {
    budget.hardMaxTime = Math.min(budget.hardMaxTime, budget.maxExecutionTime);
  } else if (budget.maxExecutionTime < base.maxExecutionTime) {
    budget.hardMaxTime = budget.maxExecutionTime;
  }
  return { budget, notes, ...(wallMs !== undefined ? { wallMs } : {}) };
}

export function deriveSubagentBudget(parent: BudgetConfig): BudgetConfig {
  return {
    maxTurns: Math.min(parent.maxTurns, 20),
    maxTotalTokens: Math.min(parent.maxTotalTokens, 100_000),
    // Per-SEGMENT budget: one engine run inside a delegation. hardMaxTime is
    // the slice length — when it fires, the engine ends the run with a clean
    // "Budget exceeded" Interrupted carrying the full transcript, and the
    // orchestrator CONTINUES from that transcript in a fresh slice instead of
    // failing the delegation. Total wall clock is governed separately by the
    // role's defaultTimeoutMs; the parent's own budget still brackets all of
    // it. At the old 10-minute ceiling EVERY delegated generative agent died
    // mid-work ("four subagents, four timeouts") with no recovery but a
    // re-delegation hint the parent model could ignore.
    maxExecutionTime: Math.min(parent.maxExecutionTime, 1_800_000),
    hardMaxTime: Math.min(parent.maxExecutionTime, 600_000),
    // 首 token 90 秒（父会话默认 5 分钟）：免费档并发排队/僵死连接曾把一整批
    // 委派拖成无声灰卡 5 分钟（2026-09-20 "两个子 agent 无法执行"）。90 秒内
    // 一个字都没吐的连接是排队或挂了，快速失败进 failurePolicy 重试，健康但
    // 慢的生成不受影响——reasoning 模型思考时会持续吐 reasoning 增量。
    firstTokenTimeoutMs: 90_000,
    warningThreshold: parent.warningThreshold ?? 0.8,
    graceTurns: parent.graceTurns ?? 1,
  };
}

/** Short random run id (`ag-` + 8 lowercase hex). WebCrypto is available in
 *  every runtime pure runs in (WebView, bun tests, CLI); a module-level helper
 *  so tests can assert the shape. */
export function makeAgentId(): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `ag-${hex}`;
}

export interface SubagentOrchestratorConfig {
  llm: LLMAdapter;
  parentTools?: ToolAdapter;
  parentToolsDefs?: ToolDefinition[];
  /** Optional: recompute the tool list when spawning each subagent. */
  parentToolsDefsProvider?: () => ToolDefinition[];
  defaultBudget: BudgetConfig;
  /** Optional UI progress sink — lets the host show which subagent is working. */
  progress?: SubagentProgress;
  /** Optional limited budget for each subagent. When omitted, a constrained
   * budget is derived from defaultBudget so a single subagent cannot burn the
   * parent's entire allocation. */
  subagentBudget?: BudgetConfig;
  /** Optional checkpoint store: gives subagents a stable sessionId + resume so a
   * re-delegated identical sub-task continues instead of starting fresh. */
  stateStore?: IStateStore;
  /** Parent session id (used to build the stable subagent sessionId). */
  parentSessionId?: string;
  /** 父会话的命令复用账本（同一条命令的成功输出，按世界代判定）：子 agent
   *  共享同一个端口而不是各建一份，理由是真机判例——测试/构建这类长命令
   *  大多在 bash_executor 一类的子 agent 里跑，子 agent 自建 ctx 时账本全空，
   *  「本回合跑过的不再跑」在最贵的那条路径上从未生效：父先跑一遍 bun test，
   *  派个 verifier 又跑一遍，两笔 wall time 都是真钱。共享后父与子互相看得见
   *  对方的成功执行；写入换代仍在同一份账上推进，谁改世界谁作废整表。 */
  commandReuse?: EngineContext['commandReuse'];
  /** Nesting depth of the caller (0 = top-level). The orchestrator refuses to
   * spawn a subagent when depth+1 would exceed maxDepth. */
  depth?: number;
  maxDepth?: number;
  /** Optional verifier for subagents (defaults to the built-in rule checks so a
   * subagent also verifies its output instead of ending unverified). */
  verifier?: Verifier;
  /** Optional failure-recovery policy for subagents. When omitted, subagents
   * get the same escalating DefaultFailurePolicy as the parent (retry →
   * reflect → degrade → stop), so a single transient LLM/API error no longer
   * kills the subagent outright. */
  failurePolicy?: FailurePolicy;
  /** Liveness bound: abort a subagent only when NO progress event (token,
   * state, tool) has arrived for this long — healthy-but-slow work is never
   * killed by it, a wedged run is. Defaults to 5 minutes; injectable so
   * tests can exercise the watchdog in milliseconds. */
  noProgressTimeoutMs?: number;
  /** 北极星第二步（插话通道进子 agent）：mid-run user steers, queued by the
   * host's interject classifier. While a delegation is in flight the PARENT is
   * blocked inside the tool batch, so its THINK-boundary drain can't run —
   * handing the same queue to the subagent's engine lets the correction reach
   * whoever is actually working ("纠偏直达干活的人").
   * 1a 定向投递（对话智能升格）: the orchestrator wraps the host closure with
   * the branch's identity ({branchCallId, branchName}) so the host can filter —
   * a remark addressed at this branch is delivered here and nowhere else; a
   * broadcast remark is copied to every working branch and still consumed by
   * the parent at the confluence round. */
  takeSteerMessages?: (recipient?: import('../shared/steerTargeting').SteerRecipient) => Message[] | Promise<Message[]>;
  /** B3.2 模型改向：把一条定向 steer 投进宿主的转向队列（与用户插话同一条
   *  总线、同一套定向语义）。缺席 = steer_branch 不进模型清单——投递通路
   *  不存在时亮这个工具，等于给模型一个只会失败的把手。 */
  enqueueSteer?: (target: import('../shared/steerTargeting').SteerTarget, message: Message, source?: 'user' | 'model') => void;
  /** B3.2 用户插话优先：该支是否已有待消费的用户 steer。模型自己的改向
   *  不算（否则自锁）；宿主闭包自己筛，编排器只问一句。 */
  hasPendingUserSteer?: (callId: string, branchName: string) => boolean;
  /** B3.2 递送确认（补，2026-12-02）：该支是否还有**模型**发出的定向 steer
   *  没被 THINK 边界取走（用户条目不算）。入队成功不等于读到——分支若在
   *  下一个推理边界前收工，队列里的指令永远不会被 drain。宿主不提供时编排
   *  器用自己收到的 SteerInjected 事件判断，两者只需一个就够。 */
  hasPendingModelSteer?: (callId: string, branchName: string) => boolean;
  /** 阶段 13.3 — role name → 进化 overlay 文本（~/.pure/personas/<role>.overlay.md）。
   * 命中的角色在 spawn 时把 overlay 追加在 base persona 之后（只增补，不重写）；
   * 无命中的角色 prompt 逐字节不变。宿主装载（启动扫描），运行中不热删。 */
  personaOverlays?: Map<string, string>;
  /** P0-3（2026-09-30，两柱焊点）— 父会话同一份记忆库。传入后每个委派在
   *  spawn 时以「角色 + 委派参数」检索一次相关经验（procedure 优先、错误
   *  教训次之，k=6、块 ≤1600 字符），拼在该支 system prompt 尾部。每支只
   *  此一次、运行中不刷新（同父会话「会话内冻结」决策）；检索失败/超时降级
   *  为不注入。Omitted = 现状（子代理不吃记忆）。 */
  memory?: IMemoryStore;
  /** 记忆检索的项目域（与父 Harness 的 projectPath 同源 —— 记忆按项目隔离）。 */
  memoryProjectPath?: string;
  /** 进化总开关（与父 Harness 的 evolutionEnabled 同源）。false 时不注入 ——
   *  总开关关闭即整条自进化弧（含抵达子代理的部分）缺席，委派 prompt 与
   *  本焊点诞生前逐字节一致。 */
  evolutionEnabled?: boolean;
  /** 后台委派开关（2026-11-18 档二）：宿主显式打开。产品路径（CodingAgent /
   *  CLI）默认开，并留 config/环境变量的回滚面；编排器自身默认关——嵌入方
   *  （overlay 运行、测试、第三方宿主）没有回合循环，拿到受理收执而无处送达
   *  等于静默丢结果。 */
  detachDelegations?: boolean;
  /** B-P3a-2b 显式开关：默认关 = 写透（与今天逐字节一致）；宿主显式打开
   *  且提供原始读口时，子代理的编辑才落支账、不落会话树。 */
  branchOverlay?: boolean;
  /** 原始读口（CLI NodeToolAdapter / GUI TauriToolAdapter）。缺席时开关无效。 */
  branchRawFile?: BranchRawFilePort;
  /** B-P3b-1 支级 worktree：宿主能建真目录并交出绑定到它的工具面时才有。
   *  缺席 = 委派 schema 不出现 `isolate`，模型看不到一个做不到的把手。 */
  branchWorktree?: BranchWorktreePort;
  /** 路径 → 账本键（工作区相对、正斜杠）；缺席按模型给的路径原样记。 */
  branchKeyOf?: (pathArg: string) => string;
  /** 合并落盘端口（B-P3a-3）：宿主的原子写实现。缺席 = 这个宿主不能合并，
   *  `merge_branch` 返回诚实错误而不是退化到直接写文件。 */
  branchCommit?: BranchMergeCommitPort;
  /** Skill 索引注入（2026-11-12，对齐 Anthropic Agent Skills 渐进披露）——
   *  宿主提供与主对话 assemble 同源的 skills 列表（app skills + hub skills），
   *  spawn 时实时解析一次：同回合刚装的 skill（loadAppSkills 的 30s TTL 窗口
   *  内）即见。列表交给 PromptAssembler.buildSkills 生成「Installed skills
   *  (progressive disclosure)」段——单一出典，子 agent 与主对话逐字节同段。
   *  检索失败/抛错降级为不注入（P0-3 同款纪律）；缺席 = 现状（委派 prompt
   *  逐字节不变）。子 agent 恒有文件系统（无 workspace 时委派工具不在模型
   *  可见面），path 型索引行不开空头支票。 */
  skillsProvider?: () => PromptSkill[] | Promise<PromptSkill[]>;
}

export class SubagentOrchestrator implements ToolAdapter, DetachedBranchPort {
  private engine = new AgentLoopEngine();
  private defs = new Map<string, SubagentDefinition>();
  private config: SubagentOrchestratorConfig;
  /** 对话智能升格第 2 期（分支中断）：在飞分支注册表——每支委派的 abort
   * 把手（controller）+ 生命周期账本（machine）+ 点名匹配面（任务书片段，
   * 用户按主题停/续一支时名字里未必有那个词）。abortBranch/pauseBranch
   * 按它定向叫停；结算出账后即删（暂停支的续跑 = 同参重派新调用，新账
   * 本）。这是「能 abort 的把手」账本，别与宿主 agentActivities（观测投
   * 影）混同。 */
  private readonly branches = new Map<string, { controller: AbortController; machine: BranchLifecycle; inputSnippet?: string; role?: string; startedAt: number; tokensUsed: number }>();
  /** 本会话是否真的派过支（2026-12 B3.5）：机制教学不再按请求措辞的规模
   *  正则决定，而是按这个宿主事实——派过一次之后，编排/改向/收执的细则
   *  才值得每轮都在场。停支/续跑都不清零：会话内事实。 */
  private delegatedOnce = false;
  /** 权限闸前预出卡（2026-11-16 bug1）：callId → 预分配的 agentId。rail 卡的
   *  出生时刻此前被压在权限批准之后（onStart 在 ToolRegistry 的权限闸之后
   *  才发），同批多支委派的卡逐张跟着权限审批冒出来，看起来像没并行。闸前
   *  先亮「待批准」卡时预分配 agentId，execute() 复用同一枚——卡的 run id
   *  从批准前到结算保持同一个。 */
  private readonly queuedAgentIds = new Map<string, string>();
  /** 支级写账（B-P3a-2b）：callId → 账本。设计稿要求保留到会话结束
   *  （合并出口 B-P3a-3 还要在这里取账）；合并成功的路径会从账里划掉，
   *  账空了就收回。 */
  private readonly branchLedgers = new Map<string, BranchWriteLedger>();
  /** merge_branch 的执行面：账本查找/在飞判定/划账/原子写端口都从这里取。 */
  private readonly branchMergeOutlet: BranchMergeOutlet;
  /** B-P3a-4：每支最近一拍活动快照。合并发生在结算之后，要把「账已变」
   *  推回同一张卡，得有一份 agentName/agentId/sequence 的底稿。 */
  private readonly lastActivities = new Map<string, SubagentActivity>();

  /** 这一支的写账摘要（B-P3a-2b；未来 merge_branch 在这里取账）。 */
  branchSummary(callId: string): BranchOverlaySummary | undefined {
    return this.branchLedgers.get(callId)?.summary();
  }

  /** 后台委派（2026-11-18 档二）：detach 的支在跑，受理收执已经交给父模型。
   *  callId → 角色/sessionId；结算即出账。这是「引擎要等谁」的账，与
   *  branches（能 abort 的把手）分开：branges 只在 runDelegation 里建，
   *  detach 的窗口从受理那一刻开始。 */
  private readonly detachedInFlight = new Map<string, { toolName: string; sessionId?: string }>();
  /** 同一个 stableSessionId 只能有一支在跑：两支同参委派命中同一份断点
   *  存档会互相踩。命中的新调用拿到指向现有支的收执，不重复派工。 */
  private readonly detachedBySession = new Map<string, string>();
  /** 同参重派收执的落账：原支 callId → 那些指向它的收执 callId。它们不是
   *  独立支，但带着 deferred，结算时必须一并收口（见 DetachedBranchSettlement）。 */
  private readonly detachedAliases = new Map<string, string[]>();
  /** 已结算、还没被引擎取走的后台结果（配平点取即清）。 */
  private detachedSettled: DetachedBranchSettlement[] = [];
  /** 跨批排队起飞（B-P2 第二步）：`depends_on` 指向另一批还在飞的支时，
   *  受理收执照旧 deferred，但不是开工——真起飞由那一支结算时调度。为什么
   *  不在受理里开工：依赖的产出还没到位，开工就是拿旧上下文干活；为什么不用
   *  「直接报错」了事：多一个回合就能干的事，排队比拒绝便宜。watchdog 与
   *  硬预算从起飞那一瞬起算，不从受理起算（排队不该吃掉执行时间）。 */
  private readonly queuedTakeoffs = new Map<string, {
    toolCall: ToolCall;
    def: SubagentDefinition;
    sessionId?: string;
    waitingOn: string[];
    parentSignal?: AbortSignal;
    budgetNotes: string[];
    /** 入队时刻（受理即记）：与起飞时刻一起量化排队时长。 */
    enqueuedAt: number;
  }>();
  /** 排队者分辨「依赖结了」与「依赖死了」的账：`callId → 是否成功`。
   *  队列空了就清，避免跨会话攒账；被停/被杀也算失败，排队的支不起飞、不好。 */
  private readonly takeoffOutcomes = new Map<string, boolean>();
  /** B3.2 递送确认：模型 steer_branch 已入队、尚未被该支 THINK 边界取走
   *  的条数（callId → count）。子代理引擎 drain 后发 SteerInjected，说明
   *  那一次 drain 把它能投的定向条目全取走了，计数即清。结算时若仍 >0，
   *  说明这支在读到改向之前就收工了——结算体必须如实说，不能报成功。 */
  private readonly pendingModelSteers = new Map<string, number>();
  /** 终局闸的等待者：任一支结算即唤醒。 */
  private readonly detachedWaiters = new Set<() => void>();

  /** 后台委派并发上限（物理不变量）：detach 之后 worker 数不再受「一批」
   *  约束（模型可以边跑边派），scale cap 就退化成软约束了。超限的委派退回
   *  同步执行（批次等它），既不拒绝也不悄悄丢活——编排处能看到这一跳。 */
  private static readonly MAX_DETACHED_BRANCHES = 6;

  constructor(config: SubagentOrchestratorConfig) {
    this.config = config;
    this.branchMergeOutlet = new BranchMergeOutlet({
      port: config.branchCommit,
      ledger: (callId) => this.branchLedgers.get(callId),
      isRunning: (callId) => this.isBranchLive(callId),
      // 两类支都可能在等合并：文本账（overlay）与支级 worktree。
      listCallIds: () => [...this.branchLedgers.keys(), ...(config.branchWorktree?.callIds() ?? [])],
      dropLedger: (callId) => { this.branchLedgers.delete(callId); },
      ...(config.branchWorktree
        ? { worktree: { has: (callId: string) => config.branchWorktree!.has(callId), merge: (callId: string) => config.branchWorktree!.merge(callId) } }
        : {}),
      onMerged: (callId, remaining) => this.noteBranchMerged(callId, remaining),
    });
  }

  /** merge_branch 的执行面（B-P3a-3）：ToolRegistry 在权限闸之后按名转发。
   *  在飞/排队判定含后台支与同参重派别名——账本还在动的时候不能合。 */
  async executeMerge(toolCall: ToolCall, _signal?: AbortSignal): Promise<ToolResult> {
    return this.branchMergeOutlet.executeMerge(toolCall);
  }

  /** B-P3a-4：合并后把支账的新状态推回活动卡（stale 的「待合并」不能留在
   *  屏幕上）。sequence 必须大于上一拍，否则宿主的 mergeAgentActivity 会丢。 */
  private noteBranchMerged(callId: string, remaining: BranchOverlaySummary): void {
    const last = this.lastActivities.get(callId);
    if (!last) return;
    const update: SubagentActivity = {
      ...last,
      changeSet: remaining,
      sequence: (last.sequence ?? 0) + 1,
      lastUpdatedAt: Date.now(),
    };
    if (remaining.files === 0) this.lastActivities.delete(callId);
    else this.lastActivities.set(callId, update);
    try {
      this.config.progress?.onMergeState?.(update);
    } catch {
      // 宿主 UI 失败不阻断合并结果。
    }
  }

  /** 这一支是否还没结算（在飞 / 排队起飞 / 后台在跑）。 */
  private isBranchLive(callId: string): boolean {
    const entry = this.branches.get(callId);
    if (entry) {
      const state = entry.machine.state();
      if (state === 'delegating' || state === 'running' || state === 'pausing') return true;
    }
    return this.isTakeoffPending(callId);
  }

  register(def: SubagentDefinition): void {
    this.defs.set(def.name, def);
  }

  /** 权限闸前预出卡（2026-11-16 bug1，宿主在 ToolRegistry 权限闸之前调用）：
   *  以 lifecycle 'queued' 先亮一张「已受理、待批准」卡——同批多支委派（例
   *  如一个写代码一个跑测试）此前要逐张等权限审批，第二张卡的出现时刻被用
   *  户决策时间绑架，看起来像没并行。sequence 取 0：execute() 的首发
   *  onStart（sequence 1）必须能盖过它。emit 全 swallow——显示故障不阻断
   *  执行（与 execute() 内的 emit 同纪律）。 */
  emitQueued(toolCall: ToolCall): void {
    const def = this.defs.get(toolCall.function.name);
    if (!def || !this.config.progress?.onStart) return;
    const agentId = makeAgentId();
    this.queuedAgentIds.set(toolCall.id, agentId);
    try {
      this.config.progress.onStart({
        callId: toolCall.id,
        agentId,
        agentName: def.name,
        agentRole: def.description,
        state: 'QUEUED',
        lifecycle: 'queued',
        sequence: 0,
        lastUpdatedAt: Date.now(),
        inputSnippet: this.inputSnippet(parseToolArguments(toolCall.function.arguments)),
        timeoutMs: def.defaultTimeoutMs,
        parentCallId: toolCall.id,
      });
    } catch {
      /* 宿主 UI 失败不追击 */
    }
  }

  /** 预出卡的收口（2026-11-16 bug1）：权限被拒时闸前卡不能永远挂在
   *  「待批准」——以 lifecycle 'cancelled' 结算，宿主的失败线可见「用户没批」，
   *  卡片离开活跃队列。 */
  emitDenied(toolCall: ToolCall, reason: string): void {
    // 只收自己出过的卡：没有预出条目说明这张卡从未存在（未注册的委派名，
    // 或宿主没有 progress sink），凭空造一张取消卡反而多出幽灵行。
    if (!this.queuedAgentIds.has(toolCall.id)) return;
    if (!this.config.progress?.onDone) return;
    const def = this.defs.get(toolCall.function.name);
    if (!def) return;
    try {
      this.config.progress.onDone({
        callId: toolCall.id,
        agentId: this.queuedAgentIds.get(toolCall.id),
        agentName: def.name,
        agentRole: def.description,
        state: 'CANCELLED',
        lifecycle: 'cancelled',
        success: false,
        error: reason,
        // 必须盖过 emitQueued 的 0——mergeAgentActivity 拒收 <= 前值。
        sequence: 1,
        lastUpdatedAt: Date.now(),
        durationMs: 0,
        timeoutMs: def.defaultTimeoutMs,
        parentCallId: toolCall.id,
      });
    } catch {
      /* 宿主 UI 失败不追击 */
    }
    this.queuedAgentIds.delete(toolCall.id);
  }

  getTools(): ToolDefinition[] {
    const tools: ToolDefinition[] = [];
    for (const def of this.defs.values()) {
      tools.push({
        name: def.name,
        description: def.description,
        // 保留参数集中注入（克隆——定义是共享单例，不能被 schema 扩展污染）：
        //  - relay（北极星第 5 步）：同一条消息里声明串行依赖链，协调器按
        //    拓扑序交接；
        //  - detach（2026-11-18 档二）：后台执行开关，默认 true；
        //  - isolate（B-P3b）：宿主真能给支级 worktree 时才出现。
        input_schema: (() => {
          const base = withBudgetSchema(withDetachSchema(withRelaySchema(def.input_schema)));
          return this.config.branchWorktree ? withIsolateSchema(base) : base;
        })(),
      });
    }
    return tools;
  }

  /** Parallel/serial classification (2026-09-20): delegations are NEVER
   * isWrite — side-effecting agents (WRITE/SHELL/DESTRUCTIVE tags) overlap in
   * the parent's reads pool like read-only ones; `sideEffects` stays in the
   * metadata contract as information only (the coordinator no longer keys a
   * serial pool on it). Same-file safety between concurrent siblings is the
   * shared FileLockManager at the inner file-tool level. `timeoutMs` publishes
   * the definition's own budget so the parent's tool-execution wrapper brackets
   * the delegation by IT instead of the generic tool cap — a review agent
   * legitimately runs longer than three minutes. */
  getMetadata(toolName: string): { sideEffects?: boolean; isWrite?: boolean; timeoutMs?: number } | undefined {
    const def = this.defs.get(toolName);
    if (!def) return { sideEffects: true, isWrite: false };
    const tags = def.tags ?? [];
    const mutates = tags.includes(Tags.WRITE) || tags.includes(Tags.SHELL) || tags.includes(Tags.DESTRUCTIVE);
    return { sideEffects: mutates, isWrite: false, timeoutMs: def.defaultTimeoutMs };
  }

  /** Derive a constrained per-subagent budget from the parent's, so a single
   * subagent cannot burn the whole allocation. Independent (not net-shared)
   * — the parent's wall-clock deadline still brackets the subagent via the
   * engine's runWithDeadline. */
  private subagentBudget(): BudgetConfig {
    return deriveSubagentBudget(this.config.subagentBudget ?? this.config.defaultBudget);
  }

  /** FNV-1a 64-bit over the UTF-8 bytes of a string (stable, no Date/random —
   * reused so a re-delegated identical sub-task maps to the same sessionId).
   * Mirrors the webCache hashKey convention. */
  private static stableHash(parts: string[]): string {
    let h = 0xcbf29ce484222325n;
    for (const p of parts) {
      for (const b of new TextEncoder().encode(p)) {
        h ^= BigInt(b);
        h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
      }
    }
    return h.toString(16);
  }

  /** 稳定子代理 sessionId（checkpoint 续跑的键）：同 parent + role + args →
   *  同 sessionId → 同参重派即命中存档。execute 与 probeResumeCheckpoint 共用
   *  本式——续跑预检与实际命中是同一份口径，永不分叉。仅在配置 stateStore 时
   *  有意义（无 store 的宿主走时间戳 id，天然不命中）。`_`/`.`/`-` 之外的字符
   *  一律净化（FSStore 的路径穿越护栏拒收 `:` 等）。 */
  static stableSessionId(parentSessionId: string | undefined, toolName: string, args: Record<string, unknown>): string {
    const sanitized = (parentSessionId ?? 'cli').replace(/[^A-Za-z0-9._-]/g, '_');
    // 控制参数不参与断点键（2026-12-02）：budget/detach 改的是这一支怎么跑，
    // 不是它跑什么。让它们进哈希，同一任务换预算或换前后台就找不到原存档，
    // 续跑会静默从头跑——比「断点键碰撞」更糟。任务正文变了仍旧换代。
    const { budget: _budget, detach: _detach, isolate: _isolate, ...taskArgs } = args;
    return `sub_${sanitized}_${toolName}_${SubagentOrchestrator.stableHash([toolName, JSON.stringify(taskArgs)])}`;
  }

  /** 分支级继续（第 2 期第三刀）：续跑收执的诚实预检——同参重派**会不会**
   *  命中 checkpoint。hit=true 带断点轮数（收执「从第 N 轮接上」，判例 14
   *  验收语「回执说清从哪轮接的」）；hit=false 时收执必须明说「没找到存档，
   *  会重新跑」——蓝图纪律：resume 找不到断点不许悄悄从头跑，收执替机制许
   *  愿就是说谎。做成 static（store + sessionId 参数化）是因为续跑常发生在
   *  跨回合（会话恢复后点名旧支）：宿主手里是 store 字段与会话 id，不是回
   *  合金的编排器实例。 */
  static probeResumeCheckpoint(
    stateStore: IStateStore | undefined,
    parentSessionId: string | undefined,
    toolName: string,
    rawArgs: string,
  ): { hit: boolean; turns: number } {
    if (!stateStore) return { hit: false, turns: 0 };
    const sessionId = this.stableSessionId(parentSessionId, toolName, parseToolArguments(rawArgs));
    const state = stateStore.loadSession(sessionId)?.state;
    const messages = state?.messages;
    if (!messages || messages.length === 0) return { hit: false, turns: 0 };
    return { hit: true, turns: state?.turnCount ?? messages.length };
  }

  private inputSnippet(args: Record<string, unknown>): string {
    const raw = (typeof args.prompt === 'string' ? args.prompt
      : typeof args.task === 'string' ? args.task
      : typeof args.question === 'string' ? args.question
      : typeof args.topic === 'string' ? args.topic
      : typeof args.instructions === 'string' ? args.instructions
      : '')
      .replace(/\s+/g, ' ')
      .trim();
    return raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
  }

  /** 引擎终态事件里的部分产出提取（四问题①，2026-10-12）。finalOutput 只有
   *  最后一轮 THINK 的文本——空应答（推理模型把输出预算烧在思考上）时卡片
   *  已 done 而输出面板空白，两视图失同步；回落到转录里最接近的非空
   *  assistant 文本，这是可用的最好综述声音——只是最后手段，永远不覆盖真的
   *  finalOutput。Completed 与 Interrupted 共用：Interrupted 的 payload 没有
   *  finalOutput 字段（类型上缺席），真失败结算体靠这里带回中断前的产出，
   *  timeout/stalled 的 "partial output was produced" 才能如实挂上。 */
  private partialOutputFrom(payload: { finalOutput?: string; messages?: Message[] }): string | undefined {
    if (payload.finalOutput && payload.finalOutput.trim()) return payload.finalOutput;
    const transcript = payload.messages ?? [];
    for (let i = transcript.length - 1; i >= 0; i--) {
      const m = transcript[i];
      if (m.role !== 'assistant' || m.internal) continue;
      if (typeof m.content === 'string' && m.content.trim()) return m.content;
    }
    return undefined;
  }

  // ── 后台委派端口（2026-11-18 档二：派出去，主线接着干）───────────────
  // 引擎在每个工具配平点取一次已结算结果，给最终答复前等收齐。端口只回答
  // “谁还在跑 / 谁跑完了”，不参与任何调度决策。

  pendingCount(): number {
    // 终局闸把排队的支也算进来（B-P2）：只等在飞的会让引擎在排队支
    // 起飞前就收工，那条委派就静默消失了。
    return this.detachedInFlight.size + this.queuedTakeoffs.size;
  }

  /** 跨批依赖的闸门（B-P2 第二步）：批次协调器靠它区分「本批未知名字」
   *  与「另一批还在飞的那一支」——后者不报错、不排序，交给这里排队。 */
  isPending(callId: string): boolean {
    return this.isTakeoffPending(callId);
  }

  takeSettled(): DetachedBranchSettlement[] {
    return this.detachedSettled.splice(0);
  }

  waitForSettlement(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (
      this.detachedSettled.length > 0
      || (this.detachedInFlight.size === 0 && this.queuedTakeoffs.size === 0)
    ) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      // 永不 reject：暂停/硬停也只是一个「不必再等」的返回，由引擎按
      // ctx.signal 自己判定回合状态（与工具执行的 abort 口径一致）。
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        this.detachedWaiters.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, Math.max(50, timeoutMs));
      signal?.addEventListener('abort', finish, { once: true });
      this.detachedWaiters.add(finish);
    });
  }

  /**
   * 委派受理面：默认后台执行（detach），立刻返回受理收执。
   *
   * 为什么落在工具层而不是引擎状态机：工具一旦立刻返回，批次照常清空，
   * 回合制（配对点 / TurnCheckpoint）完全不用动——引擎只多「取结果 / 等
   * 收齐」两件物理事。退回同步的四种情形：宿主 kill switch、调用显式
   * detach:false、relay 链成员（下游要拿上游产出）、后台支已达并发上限。
   */
  async execute(toolCall: ToolCall, parentSignal?: AbortSignal): Promise<ToolResult> {
    const def = this.defs.get(toolCall.function.name);
    if (toolCall.function.name === STOP_BRANCH_TOOL_NAME
      || toolCall.function.name === STEER_BRANCH_TOOL_NAME
      || !def) {
      return this.runDelegation(toolCall, parentSignal);
    }
    const args = parseToolArguments(toolCall.function.arguments);
    // B-P1：非法预算在“受理”之前就想掉——不能先给一张已受理收执、再在
    // 后台把它拒掉，那会让模型误以为活已经派出去了。
    const budgetPlan = clampDelegationBudget(this.subagentBudget(), args.budget);
    if (budgetPlan.invalid) {
      return {
        id: toolCall.id,
        toolName: def.name,
        error: `${budgetPlan.invalid} 这次委派没有派出——修正 budget 后重派。`,
        success: false,
        duration: 0,
      };
    }
    // B-P3b：隔离声明与预算同口径，在受理之前校验。宿主没有工作树端口时
    // 模型根本看不到 isolate，但旧委派复放/程序化调用仍可能带它——诚实拒。
    const isolate = parseIsolateDecl(args.isolate);
    if ('error' in isolate) {
      return { id: toolCall.id, toolName: def.name, error: isolate.error, success: false, duration: 0 };
    }
    if (isolate.kind === 'worktree' && !this.config.branchWorktree) {
      return {
        id: toolCall.id,
        toolName: def.name,
        error: "isolate: 'worktree' is unavailable on this host: no branch-worktree port (git worktree create/merge) is installed. Re-delegate without isolate, or run the commands on the session tree.",
        success: false,
        duration: 0,
      };
    }
    const sessionId = this.config.stateStore
      ? SubagentOrchestrator.stableSessionId(this.config.parentSessionId, def.name, args)
      : undefined;
    // 同参委派命中同一个断点 sessionId：两支同时写同一份存档会互相踩。
    // 已在后台跑的那支就是答案——新调用拿指向它的收执，不重复派工。
    const liveCallId = sessionId ? this.detachedBySession.get(sessionId) : undefined;
    if (liveCallId !== undefined) {
      const aliases = this.detachedAliases.get(liveCallId) ?? [];
      aliases.push(toolCall.id);
      this.detachedAliases.set(liveCallId, aliases);
      return this.acceptedReceipt(toolCall, def, { liveCallId });
    }
    // B-P2 第二步：跨批依赖先排队/同步等，不能开工。排在本批阶段的依赖
    // 由发动机的配平点（ToolExecutionCoordinator）处理，这里只认支 callId。
    const pendingDeps = this.pendingTakeoffDeps(toolCall);
    if (pendingDeps.length > 0) {
      if (this.shouldDetach(args)) {
        return this.queueTakeoff(toolCall, def, sessionId, pendingDeps, parentSignal, budgetPlan.notes);
      }
      // detach:false / relay 链 / 满员：退回同步等待（不拒绝、不丢活）。
      // 永远不 reject：依赖被杀或被停也只意味着「不必再等」，之后照常跑，
      // 它自己会拿不到依赖产出并如实报错。
      await this.waitForTakeoffDeps(pendingDeps, parentSignal);
    }
    // 支级 worktree 在受理前建：建不出来（非 git / 超上限 / git 报错）就
    // 当场返回诚实错误，不给一张「已受理」再在后台失败。排队支不走这里，
    // 它们在真起飞时由 runDelegation 建（prepare 幂等）。
    if (isolate.kind === 'worktree' && this.config.branchWorktree) {
      const prepared = await this.config.branchWorktree.prepare(toolCall.id);
      if (!prepared.ok) {
        return { id: toolCall.id, toolName: def.name, error: prepared.error, success: false, duration: 0 };
      }
    }
    if (!this.shouldDetach(args)) {
      return this.noteUndeliveredSteer(toolCall, def, await this.runDelegation(toolCall, parentSignal));
    }
    return this.startDetached(toolCall, def, sessionId, parentSignal, budgetPlan.notes);
  }

  /** 依赖里还有哪些支没结算（B-P2 第二步）。`relay.depends_on` 的值可能
   *  是还在飞的 callId、已排队的 callId，或它们的同参重派别名；本批阶段名
   *  不在这里解析——跨批依赖只能指向一个真的支。 */
  private pendingTakeoffDeps(toolCall: ToolCall): string[] {
    const decl = parseRelayDecl(toolCall.function.arguments);
    const values = decl?.dependsOn ?? [];
    if (values.length === 0) return [];
    return [...new Set(values.filter((value) => this.isTakeoffPending(value)))];
  }

  /** 这一支还在飞 / 还在排队？同参重派的别名要解析到真支：模型可能拿收
   *  执里的 callId 当依赖名（同一次任务的两个 call id 并不是两支活）。 */
  private isTakeoffPending(callId: string): boolean {
    if (this.detachedInFlight.has(callId) || this.queuedTakeoffs.has(callId)) return true;
    for (const [liveId, aliases] of this.detachedAliases) {
      if (!aliases.includes(callId)) continue;
      return this.detachedInFlight.has(liveId) || this.queuedTakeoffs.has(liveId);
    }
    return false;
  }

  /** 受理收执照旧 deferred，但文本必须说清这是「排队」、不是开工，也不能
   *  让模型以为它失败了——否则模型会改成自己串行干一遍。 */
  private queueTakeoff(
    toolCall: ToolCall,
    def: SubagentDefinition,
    sessionId: string | undefined,
    waitingOn: string[],
    parentSignal: AbortSignal | undefined,
    budgetNotes: string[],
  ): ToolResult {
    this.queuedTakeoffs.set(toolCall.id, {
      toolCall, def, sessionId, waitingOn, parentSignal, budgetNotes,
      enqueuedAt: Date.now(),
    });
    const who = waitingOn.map((id) => `call_id=${id}`).join('、');
    const output = `已排入队列：这一跳要等 ${who} 结算后才起飞（不是失败，也还没开工）。它的产出会像后台支一样以一条内部消息送到你面前，不必轮询、也不要用相同参数再派一次。如果那个支最终失败或被停，这里会如实告诉你它没有起飞。`;
    return {
      id: toolCall.id,
      toolName: def.name,
      deferred: true,
      result: {
        id: toolCall.id,
        agentName: def.name,
        success: true,
        deferred: true,
        output,
      },
      success: true,
      duration: 0,
    };
  }

  /** detach:false 且有未满足的跨批依赖：同步等它结算，再照常跑。等也有上
   *  限——父支停了就不必再等。 */
  private async waitForTakeoffDeps(waitingOn: string[], parentSignal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + 120_000;
    while (waitingOn.some((id) => this.isTakeoffPending(id)) && Date.now() < deadline) {
      if (parentSignal?.aborted) return;
      await this.waitForSettlement(250, parentSignal);
    }
  }

  /** 有一支结算就调度排队的支起飞（B-P2 第二步）。依赖失败/被停时**不自动
   *  重派**：把事实作为结算送达父模型，由它决定改派还是放弃。 */
  private drainQueuedTakeoffs(): void {
    if (this.queuedTakeoffs.size === 0) return;
    for (const [callId, entry] of [...this.queuedTakeoffs]) {
      if (entry.waitingOn.some((dep) => this.isTakeoffPending(dep))) continue;
      this.queuedTakeoffs.delete(callId);
      const deadDep = entry.waitingOn.find((dep) => this.takeoffOutcomes.get(dep) === false);
      if (deadDep !== undefined) {
        const settledAt = Date.now();
        this.detachedSettled.push({
          toolCallId: callId,
          toolName: entry.def.name,
          queuedMs: Math.max(0, settledAt - entry.enqueuedAt),
          settledAt,
          duration: 0,
          result: {
            id: callId,
            toolName: entry.def.name,
            success: false,
            error: `依赖支 call_id=${deadDep} 没有成功结算（失败或被停），这一跳没有起飞；要接着做就把方向写进新任务书重新发起。`,
            duration: 0,
          },
        });
        continue;
      }
      if (this.detachedInFlight.size >= SubagentOrchestrator.MAX_DETACHED_BRANCHES) {
        // 满员：不拒绝、不丢活——继续排队，等下一次结算再试。
        this.queuedTakeoffs.set(callId, entry);
        continue;
      }
      // 起飞（watchdog 从这一刻起算）。收执不要：结算走同一个后台结果通道。
      const queuedMs = Math.max(0, Date.now() - entry.enqueuedAt);
      this.startDetached(entry.toolCall, entry.def, entry.sessionId, entry.parentSignal, entry.budgetNotes, queuedMs);
    }
    if (this.queuedTakeoffs.size === 0) this.takeoffOutcomes.clear();
    for (const wake of [...this.detachedWaiters]) wake();
  }

  private shouldDetach(args: Record<string, unknown>): boolean {
    // opt-in 语义（2026-11-19 修正回退）：这里必须保守 opt-in（`=== true`）——
    // 程序化消费方（引擎/编排器测试、库用户）大量依赖隐式同步委派，翻转默认
    // 击穿 31 个用例。GUI 的「默认开」在宿主解析层兑现：chat.ts 传
    // `config.detachDelegations !== false`（缺省=开，显式 false 才关），与
    // 三面宿主注释一致。模型侧仍可 per-call `detach:false` 强制同步。
    if (this.config.detachDelegations !== true) return false;
    if (args.detach === false) return false;
    // 本批 relay 链成员必须同步：下游要直接吃上游产出。但只有 `depends_on`
    // 的跨批声明不是链成员（它不读任何本批阶段），不该被强制同步。
    const relayDecl = parseRelayDecl(JSON.stringify(args));
    if (relayDecl?.as !== undefined || relayDecl?.from !== undefined) return false;
    if (this.detachedInFlight.size >= SubagentOrchestrator.MAX_DETACHED_BRANCHES) return false;
    return true;
  }

  private startDetached(
    toolCall: ToolCall,
    def: SubagentDefinition,
    sessionId: string | undefined,
    parentSignal?: AbortSignal,
    budgetNotes: string[] = [],
    queuedMs = 0,
  ): ToolResult {
    const startedAt = Date.now();
    // 卡的 run id 从受理那一刻就要定下来：预出卡给了就复用，补给 runDelegation
    // （它从 queuedAgentIds 取同一枚并出账）。
    const agentId = this.queuedAgentIds.get(toolCall.id) ?? makeAgentId();
    this.queuedAgentIds.set(toolCall.id, agentId);
    this.detachedInFlight.set(toolCall.id, { toolName: def.name, sessionId });
    if (sessionId) this.detachedBySession.set(sessionId, toolCall.id);
    const settle = (rawResult: ToolResult): void => {
      const result = this.noteUndeliveredSteer(toolCall, def, rawResult);
      this.detachedInFlight.delete(toolCall.id);
      if (sessionId && this.detachedBySession.get(sessionId) === toolCall.id) {
        this.detachedBySession.delete(sessionId);
      }
      const aliases = this.detachedAliases.get(toolCall.id);
      this.detachedAliases.delete(toolCall.id);
      // 排队的支靠这里分辨依赖「结了」还是「死了」（B-P2 第二步）。用户
      // 点名暂停/停掉的支在结算体里仍是 success:true，但它拿不出产出——把
      // 它当成「依赖成功」会让排队的支带着空上下文起飞。
      const settledOk = result.success !== false
        && branchOutcomeOf({ result: { result: result.result } }) === undefined;
      this.takeoffOutcomes.set(toolCall.id, settledOk);
      for (const alias of aliases ?? []) this.takeoffOutcomes.set(alias, settledOk);
      this.detachedSettled.push({
        toolCallId: toolCall.id,
        ...(aliases?.length ? { aliasToolCallIds: aliases } : {}),
        toolName: def.name,
        queuedMs,
        startedAt,
        settledAt: Date.now(),
        duration: result.duration,
        result,
      });
      // 先调度排队的支（它们依赖这一支的结算），再唤醒终局闸的等待者。
      this.drainQueuedTakeoffs();
      for (const wake of [...this.detachedWaiters]) wake();
    };
    // 后台开跑：runDelegation 自带 catch/结算，异常也只会落到这里一次。
    void this.runDelegation(toolCall, parentSignal).then(settle, (error: unknown) => {
      settle({
        id: toolCall.id,
        toolName: def.name,
        error: error instanceof Error ? error.message : String(error),
        success: false,
        duration: 0,
      });
    });
    return this.acceptedReceipt(toolCall, def, { agentId, budgetNotes });
  }

  /** 受理收执：success:true 是配对契约的要求（每条 tool_call 必须有结果），
   *  文本必须说清「这不是产出」，否则模型会当成活干完了。 */
  private acceptedReceipt(
    toolCall: ToolCall,
    def: SubagentDefinition,
    opts: { agentId?: string; liveCallId?: string; budgetNotes?: string[] } = {},
  ): ToolResult {
    const budgetNote = opts.budgetNotes?.length ? `\nbudget: ${opts.budgetNotes.join('；')}` : '';
    const output = (opts.liveCallId
      ? `同一个任务已经在后台跑了（call_id=${opts.liveCallId}），没有重复派工——它的真实产出会作为一条内部消息出现，不必轮询，也不要换个参数再派一次。`
      : `已受理，正在后台跑（agent ${opts.agentId}，call_id=${toolCall.id}）。这一条只是受理收执，不是产出：它的真实结果会在后面的步骤里以一条内部消息送到你面前。不要用相同参数再派一次，也不要轮询——继续做你手上的事（或把当前能定的部分做定、给出能给的答复），引擎会在收尾前等它回来。趁这段空档，用你自己的话跟用户说一句你接下来做什么（别套固定句式；真没别的活就直说在等它）。只有新任务本身有真实工作、且需要等这一支产出时，才在新委派的 relay.depends_on 里写上面的 call_id，那一跳会排队等它结算；不要为了等待而派 echo / sleep / 空占位任务，也不要用 sleep 或重复查询轮询——引擎会在收尾前自动等它回来。`) + budgetNote;
    return {
      id: toolCall.id,
      toolName: def.name,
      // deferred 放在 ToolResult 顶层：引擎/宿主的判定（去重豁免、卡面挂起态、
      // 终局闸）都读这一层；内层副本只是让 SubagentResult 自己说得清楚。
      deferred: true,
      result: {
        id: toolCall.id,
        agentId: opts.agentId,
        agentName: def.name,
        success: true,
        deferred: true,
        output,
      },
      success: true,
      duration: 0,
    };
  }

  /** 同步委派（原 execute 本体）：跑完再返回。detach 只改受理时刻，不改
   *  这一条路径的任何语义。 */
  private async runDelegation(toolCall: ToolCall, parentSignal?: AbortSignal): Promise<ToolResult> {
    const def = this.defs.get(toolCall.function.name);
    const startTime = Date.now();
    const done = (durationMs: number): number => Date.now() - startTime;

    // 分支控制工具（2026-11-05 决策边界改革补手脚）：宿主零代裁后，父引擎
    // 裁决「该停」要有执行通路——stop_branch 按名短路，不进委派 def 流程。
    if (toolCall.function.name === STOP_BRANCH_TOOL_NAME) {
      return this.executeStopBranchTool(toolCall);
    }
    // 模型改向（B3.2）：同样按名短路——它不是一次新委派，不建账、不清零。
    if (toolCall.function.name === STEER_BRANCH_TOOL_NAME) {
      return this.executeSteerBranchTool(toolCall);
    }

    if (!def) {
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        error: `Unknown subagent: ${toolCall.function.name}`,
        success: false,
        duration: 0,
      };
    }
    // 走到这里才算是真委派：stop_branch/未知工具不算（它们不是派支）。
    this.delegatedOnce = true;

    // Recursion budget: refuse to nest deeper than maxDepth (default 1).
    const maxDepth = this.config.maxDepth ?? 1;
    const depth = (this.config.depth ?? 0) + 1;
    if (depth > maxDepth) {
      return {
        id: toolCall.id,
        toolName: def.name,
        error: `子 agent 嵌套超过层级限制 (depth ${depth} > maxDepth ${maxDepth}) — 子 agent 不再委派子 agent。`,
        success: false,
        duration: 0,
      };
    }

    // B-P1 预算下放：在宿主硬上限内按请求钳制；非法请求在派工前拒掉。
    const args = parseToolArguments(toolCall.function.arguments);
    const budgetPlan = clampDelegationBudget(this.subagentBudget(), args.budget);
    if (budgetPlan.invalid) {
      return {
        id: toolCall.id,
        toolName: def.name,
        error: `${budgetPlan.invalid} 这次委派没有派出——修正 budget 后重派。`,
        success: false,
        duration: 0,
      };
    }
    const delegationBudget = budgetPlan.budget;
    const budgetNote = budgetPlan.notes.join('；');

    // B-P3b-1：声明了 worktree 的支在独立 git 工作树里跑（读/写/命令都看
    // 自己那一份）。prepare 幂等——受理前已经建好时这里只是取回；排队起飞
    // 的支在这一刻才建，建不出来就如实结算，不默默退回 overlay。
    const isolateDecl = parseIsolateDecl(args.isolate);
    let worktreeRecord: { workspace: string; branch: string } | undefined;
    if (!('error' in isolateDecl) && isolateDecl.kind === 'worktree' && this.config.branchWorktree) {
      const prepared = await this.config.branchWorktree.prepare(toolCall.id);
      if (!prepared.ok) {
        this.emitDenied(toolCall, prepared.error);
        return {
          id: toolCall.id,
          toolName: def.name,
          error: prepared.error,
          success: false,
          duration: done(0),
        };
      }
      worktreeRecord = prepared.worktree;
    }

    // 生命周期账本 + abort 把手（第 2 期分支中断）：每个受理的委派一支账。
    // machine 是 status/lifecycle 的唯一写手（结算处统一 describe()），branch
    // controller 并进 combinedSignal——abortBranch 只点这一支的火。
    const machine = new BranchLifecycle(toolCall.id, def.name);
    const branchController = new AbortController();
    // role（def.description）进注册表：branchView 供宿主点名匹配面用——
    // 「不要评审了」的「评审」未必在任务书开头，角色描述里往往就有。
    this.branches.set(toolCall.id, { controller: branchController, machine, role: def.description, startedAt: Date.now(), tokensUsed: 0 });

    // Per-call tool trace: keyed by the subagent's internal toolCallId so
    // parallel tool calls inside one round cannot clobber each other. Derived
    // from the subagent engine's ToolStarted/ToolResult events; emitted with
    // onTool/onDone/onError so the UI can expand what the subagent actually
    // did rather than showing a single "agentName" row.
    const toolTrace = new Map<string, SubagentToolTrace>();
    // Compact arg hint: pull the fields users actually care about (path, files,
    // query, command …) out of the tool-call JSON. Never a full payload.
    const summarizeToolArgs = (raw: string | undefined): string | undefined => {
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object') return undefined;
        const parts: string[] = [];
        for (const key of ['path', 'files', 'query', 'topic', 'command', 'prompt', 'package', 'name', 'url']) {
          const value = parsed[key];
          if (typeof value === 'string' && value.trim()) {
            const v = value.replace(/\s+/g, ' ').trim();
            parts.push(v.length > 40 ? `${v.slice(0, 40)}…` : v);
          } else if (value !== null && typeof value === 'object') {
            const s = JSON.stringify(value);
            parts.push(s.length > 40 ? `${s.slice(0, 40)}…` : s);
          }
        }
        return parts.length > 0 ? parts.join(' · ') : undefined;
      } catch {
        const flat = raw.replace(/\s+/g, ' ').trim();
        return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
      }
    };
    // UI progress sink: emit a live "which agent is working" trace so the host
    // UI can show the multi-agent nature of the run instead of a black box.
    // CRITICAL: a display/UI error MUST NOT break the agent's actual work
    // (code/image/plan generation) — every emit is swallowed. The orchestrator's
    // return value (the ToolResult handed back to the parent agent) is never
    // touched by these callbacks, so message pass-through stays intact.
    const progress = this.config.progress;
    // 模型显式调低的墙钟才是「父等多久」；没请求就保留角色的
    // defaultTimeoutMs（分段切片的段数依赖它，不能被硬预算通知改掉）。
    const timeoutMs = Math.min(def.defaultTimeoutMs, budgetPlan.wallMs ?? def.defaultTimeoutMs);
    let progressSequence = 0;
    const nextProgressMeta = (): Pick<SubagentActivity, 'sequence' | 'lastUpdatedAt'> => ({
      sequence: ++progressSequence,
      lastUpdatedAt: Date.now(),
    });
    // Short, quotable run id (ag- + 8 hex): the locator a user pastes back when
    // something went wrong. The toolCallId is the durable key but it is a
    // UUID — useless to read aloud or grep casually. The agentId rides EVERY
    // activity emit, the terminal tool result, and the persisted roster, so a
    // card, an error line, and a session.json dump all point at the same run.
    const agentId = this.queuedAgentIds.get(toolCall.id) ?? makeAgentId();
    const activity = (): SubagentActivity => ({
      callId: toolCall.id,
      agentId,
      agentName: def.name,
      agentRole: def.description,
      timeoutMs,
      parentCallId: toolCall.id,
      ...nextProgressMeta(),
    });
    const emit = (
      cb: ((a: SubagentActivity) => void) | undefined,
      extra: Partial<SubagentActivity> = {},
    ): void => {
      if (!cb) return;
      const payload = { ...activity(), ...extra };
      // B-P3a-4：留最近一拍，合并成功后靠它把账的新状态推回同一张卡。
      this.lastActivities.set(toolCall.id, payload);
      try {
        cb(payload);
      } catch {
        // Host UI failed to render — ignore so the subagent keeps working.
      }
    };

    // 最小 trace：委派启动
    try { appendTrace({ type: 'delegate', subagentId: toolCall.id, reason: toolCall.function.name, snippet: this.inputSnippet(args).slice(0, 60) }); } catch {}
    // 注册表补点名匹配面（第 2 期）：branchView 的 snippet 供宿主按主题
    // 点名停/续一支——名字是代号（researcher），主题在任务书里。
    const registered = this.branches.get(toolCall.id);
    if (registered) registered.inputSnippet = this.inputSnippet(args);
    // Stable subagent sessionId for checkpoint resume; only meaningful when a
    // stateStore is configured (CLI / GUI 进程内). Same parent session + agent
    // + task input → same sessionId → a re-delegated identical sub-task
    // continues. 生成式收口在 stableSessionId（static）：probeResumeCheckpoint
    // 与本处共用同一口径——预检说会命中，execute 就真的命中。
    const sessionId = this.config.stateStore
      ? SubagentOrchestrator.stableSessionId(this.config.parentSessionId, def.name, args)
      : `subagent_${def.name}_${startTime}`;
    // 分支级继续（第 2 期第三刀）：同参重派命中上一条 checkpoint = 续跑，
    // 不是从头跑。这是血缘/续跑徽标的唯一事实来源，onStart 起可见。
    // 刀 3（第 3 期）：命中时连断点轮数一起上报——回执「从第 N 轮接上」
    // 与徽标同一事实来源。
    // 刀 4（第 3 期）：血缘号 runCount——这支累计跑过几轮（1 起），随
    // checkpoint 落盘跨重启存活。旧档没这个字段视作已跑 1 次（存上档就
    // 意味着至少跑过一次），本次续跑从 2 起算。
    const savedSession = this.config.stateStore?.loadSession(sessionId);
    const savedCheckpoint = savedSession?.state;
    const resumedFromCheckpoint = Boolean(savedCheckpoint?.messages?.length);
    const resumedTurns = resumedFromCheckpoint ? savedCheckpoint?.turnCount : undefined;
    const lastCheckpoint = savedSession?.checkpoints.at(-1);
    const runCount = (lastCheckpoint?.runCount ?? (lastCheckpoint ? 1 : 0)) + 1;
    emit(progress?.onStart, { inputSnippet: this.inputSnippet(args), startedAt: startTime, resumed: resumedFromCheckpoint, resumedTurns, runCount, ...machine.describe() });
    // 闸前预分配的 agentId 已被首发 onStart 消费（卡的 run id 保持同一个），
    // 预出卡阶段到此收口——残留条目只泄漏内存。
    this.queuedAgentIds.delete(toolCall.id);

    // Liveness watchdog: abort only when NO progress event (token / state /
    // tool) has arrived for a while — a wedged run dies in minutes while
    // healthy-but-slow work is never killed by it. Paused while a tool
    // executes: a long command produces no events by design.
    const noProgressMs = this.config.noProgressTimeoutMs ?? 300_000;
    const watchdog = new AbortController();
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let toolInFlight = false;
    let lastProgressAt = Date.now();
    // 卡片活性播报（2026-09-20 "两个子 agent 无法执行"）：子代理卡在"模型不吐
    // 字"时（免费档并发排队是常态），卡片不该一声不吭地灰着——每 30s 无进展
    // 就报一条 waiting，用户看得见"在等模型"，而不是"死了"。工具在跑时安静：
    // trace 行已经显示它在执行什么。
    const STALL_TICK_MS = 30_000;
    let stallTimer: ReturnType<typeof setInterval> | undefined;
    const stopWatchdogTimer = (): void => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
      if (stallTimer !== undefined) {
        clearInterval(stallTimer);
        stallTimer = undefined;
      }
    };
    const kickWatchdog = (): void => {
      lastProgressAt = Date.now();
      if (toolInFlight) return;
      stopWatchdogTimer();
      watchdogTimer = setTimeout(() => watchdog.abort(), noProgressMs);
      stallTimer = setInterval(() => {
        if (toolInFlight) return;
        if (Date.now() - lastProgressAt < STALL_TICK_MS) return;
        emit(progress?.onState, { state: 'THINK', lifecycle: 'waiting' });
      }, STALL_TICK_MS);
    };

    // Build combined signal: parent abort OR branch-targeted abort OR total
    // wall clock OR liveness.
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = parentSignal
      ? AbortSignal.any([parentSignal, branchController.signal, timeoutSignal, watchdog.signal])
      : AbortSignal.any([branchController.signal, timeoutSignal, watchdog.signal]);

    // 首块超时的压缩救援（2026-11-20 续）：子代理此前没有 contextEngine，
    // 引擎那套「大 payload 首块超时先压小再重试」在这里是空转——大 brief /
    // 长转录只能原样重发，委派分支于是反复超时。只暴露 compact：主动压缩
    // 仍归父宿主（needsCompaction / compactBeforeSend 不接），子代理只拿超时
    // 救援这一刀。窗口取子代理自己的预算（deriveSubagentBudget 已压到
    // ≤100k），不借父会话窗口——小任务不该按大窗口放行。
    const subagentContextBudget = delegationBudget;
    const subagentCompactor = new ContextEngine({
      maxMessages: 20,
      maxTokens: subagentContextBudget.maxTotalTokens,
      ...(this.config.parentToolsDefsProvider
        ? { toolsProvider: this.config.parentToolsDefsProvider }
        : { tools: this.config.parentToolsDefs ?? [] }),
    });
    const subagentCompactorPort: NonNullable<EngineContext['contextEngine']> = {
      compact: (messages, options) => subagentCompactor.compact(messages, options),
      // 预填充守卫也要接（2026-12-22）：引擎的超时救援会先喂一次 stalled payload
      // 再传 shrinkToTokens；这层转接让子代理的有效窗口也跟着学小，而不是
      // 每次重试都按自己的窗口比例重新空转。
      observeFirstTokenLatency: (latencyMs, promptTokens) => subagentCompactor.observeFirstTokenLatency(latencyMs, promptTokens),
      notePrefillStall: (promptTokens) => subagentCompactor.notePrefillStall(promptTokens),
    };

    // Engine context is per-segment (fresh budget per slice); the static
    // parts are hoisted. The subagent also verifies (default rule-based
    // verifier) and re-computes its tool list each THINK instead of a
    // spawn-time snapshot.
    // 支级 overlay（B-P3a-2b）：开关 + 原始读口都在才生效；任一缺席 = 写透，
    // 既有委派用例零回归。开关打开后，子代理的读/写编辑落支账（命令仍看树；
    // 那个唯一分叉点必须在工具说明/envFacts 里明写）。
    // 支级 worktree 与文本账互斥：工作树里的编辑是真文件，再叠一层「只进账」
    // 的 overlay 会让支读自己的写绕过工作树，两个真相源。
    const ledger = !worktreeRecord && this.config.branchOverlay && this.config.branchRawFile && this.config.parentTools
      ? new BranchWriteLedger(toolCall.id, this.config.branchKeyOf)
      : undefined;
    if (ledger) this.branchLedgers.set(toolCall.id, ledger);
    // B-P3a-4：结算体与活动卡共用同一份账摘要（只说事实，不写「建议合并」）。
    // B-P3b 的 worktree 支用 git 状态计数代替文本账摘要（同一张卡的同一个字段）。
    const worktreeSummary = worktreeRecord && this.config.branchWorktree
      ? await this.config.branchWorktree.summary(toolCall.id)
      : undefined;
    const ledgerNote = (): Partial<SubagentActivity> => (
      ledger ? { changeSet: ledger.summary() } : worktreeSummary ? { changeSet: worktreeSummary } : {}
    );
    const branchTools = worktreeRecord
      ? (this.config.parentTools
          ? new WorktreeScopedTools(this.config.branchWorktree!.tools(toolCall.id), this.config.parentTools)
          : this.config.branchWorktree!.tools(toolCall.id))
      : ledger && this.config.branchRawFile && this.config.parentTools
        ? new BranchToolOverlay(this.config.parentTools, this.config.branchRawFile, ledger)
        : this.config.parentTools;

    const baseCtx = {
      llm: this.config.llm,
      tools: branchTools,
      toolsDefs: this.config.parentToolsDefsProvider?.() ?? this.config.parentToolsDefs ?? [],
      toolsDefsProvider: this.config.parentToolsDefsProvider,
      signal: combinedSignal,
      verifier: this.config.verifier ?? createDefaultVerifier(),
      // Subagents must recover from transient failures like the parent does.
      // Without a failurePolicy the engine aborts the subagent on the FIRST
      // LLM error (network blip, rate limit, stream timeout) — the "子 agent
      // 经常失败" the GUI surfaced. Escalating retry → reflect → degrade →
      // stop mirrors the parent harness.
      failurePolicy: this.config.failurePolicy ?? new DefaultFailurePolicy(),
      // 只接超时救援（见上方 subagentCompactorPort 注释）。
      contextEngine: subagentCompactorPort,
      // 文件级写所有权（2026-11-23 大屏判例）：主线程与这一支共写同一个文件
      // 时，先写的那份会被后写的盖掉或拼在一起。这支用 agentId 当身份，冲突
      // 文案里用角色名；主线不设 = 'main'。
      writeOwner: agentId,
      writeOwnerLabel: def.name,
      // 账本与父会话同源（见 config.commandReuse 注释）：委派路径的重复命令
      // 也要短路，否则去重只覆盖主线，最贵的子 agent 命令照旧重跑。
      commandReuse: this.config.commandReuse,
      depth,
      maxDepth: this.config.maxDepth ?? 1,
      // 插话通道：与父引擎共享宿主的 steer 队列（见 config 注释）。引擎在
      // THINK 边界拉取并注入为 user 消息，随子代理 transcript 一起存档。
      // 1a 定向投递：宿主闭包被包上本分支的身份——用户点名这一支的话在这里
      // 被取走，广播话人人可读但只有父边界能收走（见 steerTargeting 语义）。
      takeSteerMessages: this.config.takeSteerMessages
        ? (recipient?: import('../shared/steerTargeting').SteerRecipient) => this.config.takeSteerMessages!({
            ...recipient,
            branchCallId: toolCall.id,
            branchName: def.name,
          })
        : undefined,
    };

    // B-P3b：worktree 支的结算必须说清「这些改动不在会话树里」。只写事实，
    // 不写「建议合并」；不声不响地留在目录里等于让模型以为已经生效。
    const worktreeFact = worktreeRecord
      ? `\n\n[branch worktree] This branch ran in an isolated git worktree (branch ${worktreeRecord.branch}), not in the session tree. Its work is unmerged: merge it with merge_branch(call_id="${toolCall.id}") when you want it in the main tree; otherwise it stays in ${worktreeRecord.workspace} (retained, not deleted).`
      : '';
    const withWorktreeFact = (text: string): string => `${text}${worktreeFact}`;

    // 部分产出的账跨 try 存活（四问题①，2026-10-12）：失败结算体（timeout/
    // stalled/真失败）要带回中断前已生成的内容，catch 出口也够得着它——
    // 声明在 try 内时 catch 只能交出 { agentId }，部分产出就地蒸发。
    let finalOutput: string | undefined;

    try {
      // P0-3 两柱焊点 — spawn 时检索一次与「角色 + 委派参数」相关的经验，拼在
      // 该支 system prompt 尾部（overlay 之后）。每支只此一次（同父会话的会话内
      // 冻结决策）；检索失败/超时降级为不注入；总开关关闭时整段缺席 —— 委派
      // prompt 与本焊点诞生前逐字节一致。进块的条目 id 随结果上抛供归因。
      let memoryBlock = '';
      let memoryInjected: string[] | undefined;
      if (this.config.memory && this.config.evolutionEnabled !== false) {
        const query = `${def.name}: ${typeof args.prompt === 'string' ? args.prompt : JSON.stringify(args)}`;
        const retrieved = await retrieveDelegationMemory({
          store: this.config.memory,
          query,
          projectPath: this.config.memoryProjectPath,
        });
        memoryBlock = retrieved.block;
        if (retrieved.entryIds.length > 0) memoryInjected = retrieved.entryIds;
      }
      // 13.3 合并点：base（代码里，不动）+ 进化 overlay（命中才追加）+ 机械性
      // 汇报格式说明 +（P0-3）委派记忆块。删 overlay 文件即回滚——下一个会话
      // 自然回原样。
      const overlay = this.config.personaOverlays?.get(def.name);
      // Skill 索引（2026-11-12）：spawn 时实时解析一次，buildSkills 生成与
      // 主对话逐字节同段的渐进披露索引。位置钉在内核之后、角色 prompt 之前
      // ——三支并行委派的 systemPrompt 共享前缀 = 内核 + 索引（全支同），
      // 角色层才分叉，provider 隐式 context cache 的前缀命中最大化（主对话
      // fragment 排序 stable-zone 纪律的自然延伸）；语义分层同样是
      // 「你是谁 → 通用能力目录 → 你的分工」。provider 抛错降级为不注入，
      // 委派照飞（P0-3 同款纪律）。
      let skillBlock = '';
      if (this.config.skillsProvider) {
        try {
          skillBlock = buildSkills(await this.config.skillsProvider());
        } catch {
          skillBlock = '';
        }
      }
      // 铁律 4（人格轨道刀 2）：支线继承主线**性格内核**，不自带人格——否则各干
      // 各的，用户感知就是精神分裂。内核垫在角色 prompt 之前：同一性格、不同
      // 分工（角色层 personaOverlays 只补能力，不改人格；见蓝图 §1 命名裁定）。
      // 与主对话（PromptAssembler）读的是同一个解析点，换内核时两处同源。
      // 支级 overlay（B-P3a-2b）：off 时这段为空，与今天逐字节一致。
      // 读/写编辑只落支账、命令仍看会话树——这是唯一分叉点，必须当着模型的
      // 面说清，否则它会以为跑过的测试/构建看见了自己刚写的代码。
      const branchOverlayNote = ledger
        ? '\n\n[branch overlay] Your file edits (write_file/edit_file/replace_files) are recorded in this branch\'s account, NOT merged into the session tree. read_file shows your own edits, but execute_command, tests and builds still see the session tree\'s versions — do not assume a command saw your edit until the parent asks for it to be merged.'
        : worktreeRecord
          ? `\n\n[branch worktree] You are running in an isolated git worktree at ${worktreeRecord.workspace} (branch ${worktreeRecord.branch}). read_file/write_file/edit_file and execute_command all act INSIDE that worktree, so tests and builds see your own edits. The session tree and other branches do NOT see this work: nothing is merged until the parent asks. Do not touch paths outside the worktree; report the paths you changed and what you verified in your final result.`
          : '';
      const systemPrompt = `${activeCharacterCore()}${skillBlock ? `\n\n${skillBlock}` : ''}\n\n${applyPersonaOverlay(def.createSystemPrompt(args), overlay)}${subagentReportNote(def.name)}${branchOverlayNote}${memoryBlock}${activeWorkOrderNote()}`;
      // 思考语言跟输入语言一致：子 agent 不走 compileRequestWorkflow（指令的唯一
      // 生产者在主回合装配里），这里按委派任务原文单独判一次。不补的话支线 thinking
      // 常年英文，用户在委派卡里看到的推理与提问语言不一致。
      //
      // 用主回合同一个 composeUserTurn 包成 <task_context>，而不是在正文后面裸拼
      // 一句：真机对拍（GLM-5.3-flash，同一 systemPrompt，各 6 次）裸拼 2/6、3/6，
      // 前置包块 5/6、4/6——模型把注入块当宿主给定的事实，位置和外壳都影响服从率。
      const rawUserPrompt = typeof args.prompt === 'string'
        ? args.prompt
        : JSON.stringify(args);
      const userPrompt = composeUserTurn(rawUserPrompt, {
        languageDirective: replyLanguageDirective(detectReplyLanguage(rawUserPrompt)),
      });

      let tokensUsed = 0;
      let usage: TokenUsage | undefined;
      // 第 2 期第四刀：子代理内部自愈重试的轮次（failurePolicy retry/reflect）。
      // 不迁移状态机——卡片亮灯 + 一条 branch_retrying 一等事件，父不被打扰。
      let retryAttempt = 0;

      const persist = async (label: string, messages: Message[] | undefined, turnCount: number): Promise<void> => {
        const store = this.config.stateStore;
        if (!store || !messages || messages.length === 0) return;
        // Same resume-safety contract as the parent Harness: a checkpoint that
        // ends in an unresolved assistant.toolCalls gets the resume request
        // rejected with 400, which would silently break the "re-delegate to
        // continue from its checkpoint" recovery this store exists for.
        const trimmed = trimUnresolvedToolCalls(messages);
        if (trimmed.length === 0) return;
        try {
          await store.saveCheckpoint(sessionId, {
            version: 1,
            label,
            state: { messages: trimmed, turnCount },
            runCount,
            createdAt: Date.now(),
          });
        } catch {
          // Persistence is best-effort — a read-only store must not break the run.
        }
      };

      // Resume: when a checkpoint for this stable sessionId exists, continue the
      // previous sub-run instead of starting fresh (mirrors parent Harness.run).
      // 与上方 onStart 段共用同一次 loadSession（FSStore 下一次读盘）。
      const saved = savedCheckpoint;
      const resumedMessages = saved && saved.messages.length > 0 ? saved.messages : undefined;

      // Segment slicing: each engine run gets a hard time slice; when it ends
      // with the engine's clean "Budget exceeded" Interrupted (full transcript
      // intact), continue in a fresh slice instead of failing the delegation.
      // The role's defaultTimeoutMs stays the TOTAL wall the parent waits —
      // this loop is what makes "ran out of time" mean "keep going" rather
      // than "failed, hope the parent model re-delegates".
      const segmentBudget = delegationBudget;
      const segmentSliceMs = segmentBudget.hardMaxTime ?? segmentBudget.maxExecutionTime;
      const maxSegments = Math.max(1, Math.min(5, Math.ceil(timeoutMs / segmentSliceMs)));
      const SEGMENT_RESUME_HINT = '[system] Your previous work slice ended (its time budget ran out). Nothing is broken — continue EXACTLY where the transcript above leaves off: do not restart, do not redo completed steps; finish the remaining work and deliver the final result.';
      let segment = 0;
      let carryMessages: Message[] | undefined;
      let firstEventSeen = false;
      kickWatchdog();

      segmentLoop: while (true) {
        segment++;
        kickWatchdog();
        // 每段拿一份拷贝：引擎内部会记账，不能跨段共享同一个对象。
        const budget: BudgetConfig = { ...segmentBudget };
        const ctx: EngineContext = { ...baseCtx, budget };
        if (segment > 1) {
          // Re-mark the roster card active so a slice boundary never reads as
          // the agent dying and respawning. 血缘三件（resumed/resumedTurns/
          // runCount）与首段同一份闭包事实——段切不改变这支的血缘。
          emit(progress?.onStart, { inputSnippet: this.inputSnippet(args), startedAt: startTime, resumed: resumedFromCheckpoint, resumedTurns, runCount, ...machine.describe() });
        }
        const stream = segment === 1
          ? (resumedMessages
              ? this.engine.continue(
                  { sessionId, newUserPrompt: userPrompt, messages: resumedMessages, budget },
                  ctx,
                )
              : this.engine.run(
                  { sessionId, systemPrompt, userPrompt, budget },
                  ctx,
                ))
          : this.engine.continue(
              { sessionId, newUserPrompt: SEGMENT_RESUME_HINT, messages: carryMessages!, budget },
              ctx,
            );

        for await (const event of stream) {
        if (!firstEventSeen) {
          // 地面真相：子引擎吐出第一个事件 = 委派中 → 运行中。
          firstEventSeen = true;
          machine.apply('spawned');
        }
        if (event.type === 'TokenDelta') {
          tokensUsed++;
          // B3.1：在飞账本的 token 字段与活动卡同源——模型看账本就能比较
          // 各支的消耗量级，不必另问一支「你跑了多少」。
          const registered = this.branches.get(toolCall.id);
          if (registered) registered.tokensUsed = tokensUsed;
          kickWatchdog();
        } else if (event.type === 'StateChange') {
          kickWatchdog();
          const lifecycle = event.payload.to === 'ACT' ? 'started'
            : event.payload.to === 'OBSERVE' ? 'observing'
              : event.payload.to === 'VERIFY' ? 'verifying'
                : event.payload.to === 'TERMINATE' ? 'done'
                  : 'started';
          emit(progress?.onState, { state: event.payload.to, lifecycle, toolState: event.payload.to === 'ACT' ? undefined : 'completed' });
        } else if (event.type === 'FailurePolicyDecision') {
          // 第 2 期第四刀：failurePolicy 的 retry/reflect 是子代理自己的自愈
          // 线（不清状态、不动状态机）——发 branch_retrying 让卡片亮灯，父与
          // 兄弟支零感知。degrade/stop 是往失败走的路，不算自愈重试（重试耗
          // 尽落已失败是另一条结算路），但 degrade 注入指令后引擎还要继续跑
          // 下一轮 THINK（首字要再等满首字上限）——活性必须 kick，否则这段
          // 静默叠进 watchdog 的账；stop 就近结算，无需。
          const action = event.payload.action;
          if (action.kind === 'retry' || action.kind === 'reflect') {
            retryAttempt++;
            kickWatchdog();
            emit(progress?.onState, {
              state: 'RETRY',
              lifecycle: 'retrying',
              attempt: retryAttempt,
              retryCause: event.payload.failure?.message,
            });
          } else if (action.kind === 'degrade') {
            kickWatchdog();
          }
        } else if (event.type === 'SteerInjected') {
          // 插话已并入子代理的下一轮 THINK —— 给活动卡一条可见回执（lifecycle
          // 'steered' → 卡片 trace 行 📨），别让用户猜"话到底递到没有"。
          // 一次 drain 会把该支所有可投条目一起取走（含模型 steer_branch），
          // 所以这枚事件就是「模型的改向已被读到」的确认，清掉待确认账。
          this.pendingModelSteers.delete(toolCall.id);
          kickWatchdog();
          emit(progress?.onState, { state: 'STEER', lifecycle: 'steered' });
        } else if (event.type === 'ToolStarted') {
          toolInFlight = true;
          stopWatchdogTimer();
          toolTrace.set(event.payload.toolCallId, {
            name: event.payload.toolName,
            args: summarizeToolArgs(event.payload.toolCallArgs),
            status: 'running',
          });
          emit(progress?.onTool, { toolName: event.payload.toolName, toolState: 'running', lifecycle: 'tool_running', toolTrace: [...toolTrace.values()] });
        } else if (event.type === 'ToolResult') {
          toolInFlight = false;
          kickWatchdog();
          const entry = toolTrace.get(event.payload.toolCallId);
          if (entry) entry.status = event.payload.result?.success ? 'completed' : 'failed';
          emit(progress?.onTool, { toolName: event.payload.toolName, toolState: 'completed', lifecycle: 'observing', toolTrace: [...toolTrace.values()] });
        } else if (event.type === 'StreamResuming') {
          // 自愈重试链的活性凭证（2026-10-31「概率性子代理中断」根因刀）：
          // StreamResuming 之后是退避 sleep + 一整轮等满流超时上限的静默，
          // 期间没有 TokenDelta 可 kick。连续两三个静默恢复循环累计超过
          // noProgressMs，watchdog 把「正在自愈」误判成 wedged 杀掉——红卡
          // "no progress for N minutes" + 部分产出抢救，即真机看到的「中断前
          // 已产出的部分内容」。重试链有自身上限（MAX_STREAM_RESUMES /
          // MAX_STREAM_TIMEOUT_RETRIES），不需要 watchdog 兜底；kick 重排后
          // 真死（连自愈事件都没有）仍会被抓。播 retrying 让卡片亮灯，与
          // branch_retrying 同视觉语言——重试中不是无声灰卡。
          kickWatchdog();
          emit(progress?.onState, {
            state: 'RETRY',
            lifecycle: 'retrying',
            attempt: event.payload.attempt,
            retryCause: `stream ${event.payload.reason}`,
          });
        } else if (event.type === 'ContextCompactRetry') {
          // 压缩借道 = 一次完整的非流式摘要 LLM 调用（60s 上限）+ 之后的重发，
          // 压缩中不是卡死（引擎侧 yield 注释同一理由）。start 播报亮灯即可，
          // done 不重复；两个 stage 都 kick——压缩往返整体都是活性。
          kickWatchdog();
          if (event.payload.stage === 'start') {
            emit(progress?.onState, { state: 'RETRY', lifecycle: 'retrying', attempt: event.payload.attempt, retryCause: 'compacting context' });
          }
        } else if (event.type === 'Completed') {
          // T1 — copy the delegation's own token split for per-role cost
          // accounting. `tokensUsed` (the TokenDelta count) stays as-is: both
          // observers keep their existing semantics.
          usage = event.payload.usage;
          finalOutput = this.partialOutputFrom(event.payload) ?? finalOutput;
          await persist('subagent_completed', event.payload.messages, event.payload.turnCount ?? 0);
          machine.apply('complete');
          const settledOutput = worktreeFact ? (finalOutput ? withWorktreeFact(finalOutput) : worktreeFact.trim()) : finalOutput;
          emit(progress?.onDone, { success: true, output: settledOutput, ...machine.describe(), durationMs: done(0), tokensUsed, toolTrace: [...toolTrace.values()], ...ledgerNote() });
          return {
            id: toolCall.id,
            toolName: def.name,
            result: {
              id: toolCall.id,
              agentId,
              agentName: def.name,
              success: true,
              output: settledOutput,
              resumed: resumedFromCheckpoint,
              duration: done(0),
              tokensUsed,
              usage,
              memoryInjected,
              // B-P3a-2b 结算附摘要：支写还在账里、没有落会话树，模型看到的
              // 是「这支改了什么」，不是「已经合了」。B-P3b 的 worktree 支用
              // git 状态计数填同一个字段。
              ...(ledger ? { changeSet: ledger.summary() } : worktreeSummary ? { changeSet: worktreeSummary } : {}),
              // B-P1：钳制回告随正常完成的结果一起回给模型（未钳制则无此字段）。
              ...(budgetNote ? { budget: budgetNote } : {}),
            },
            success: true,
            duration: done(0),
          };
        } else if (event.type === 'Interrupted') {
          await persist('subagent_interrupted', event.payload.messages, event.payload.turnCount ?? 0);
          // 部分产出抢救（四问题①，2026-10-12）：Interrupted 的 payload 没有
          // finalOutput 字段，此前这里的 finalOutput 恒为 undefined——timeout/
          // stalled 的 "partial output was produced" 永远挂不上，真失败结算体
          // 带回的也是空。与 Completed 同一口径从转录里取最接近的非空 assistant
          // 文本；「不入账」三路（stopped/paused/cancelled）的结算体照旧不带，
          // 抢救只为失败呈现与父模型恢复视野服务。
          finalOutput = this.partialOutputFrom(event.payload) ?? finalOutput;
          if (combinedSignal.aborted) {
            // 第 2 期分支中断（persist-before-settle：存档已在上一行落盘，才
            // 结算）。branchController 是 abortBranch/pauseBranch 的私有把手
            // ——往它上面写 reason 的只有编排器自己，所以按 reason 分流是可
            // 靠的，而且必须如此：中止（BRANCH_ABORT_REASON）与暂停（PAUSE_
            // ABORT_REASON）都要点这支的火，只有 reason 分得开两者终态。
            // 产出不入账、断点照存、可另起续——两条路共享这组语义。
            if (isBranchAbort(branchController.signal)) {
              // 2026-09-26 大bug 复盘：note 是给父模型的行动指引，不是机制
              // 说明书。"To continue it later, re-delegate…" 被父模型读成
              // "该重派"，等兄弟支一交付就自作主张去续用户亲手停掉的支。
              // 用户的去留是用户的决定：默认不重派、不等它，只有用户明确
              // 要续才重派（机制本身不变——同参重派仍从存档续）。
              const branchAbortNote = 'The user STOPPED this subtask mid-run — their deliberate choice to drop it. Do NOT re-delegate it and do NOT wait for it: it will NOT be counted toward the overall task. Proceed with the remaining work without it and note the stop in the final summary. Only re-delegate the SAME subtask (it resumes from its checkpoint, not start over) if the user EXPLICITLY asks to continue this branch later.';
              machine.apply('abort', { abortCause: 'user-branch' });
              // 用户叫停不是失败（2026-09-25 复测）：success:false 曾把
              // "Error: undefined" 喂给父模型、触发失败策略、让汇总把
              // "已暂停/已取消"写成"分支挂了"。success:true + outcome 标识
              // 才是这套语义的正名；reason 留给模型，summary 留给界面。
              emit(progress?.onDone, { success: true, ...machine.describe(), durationMs: done(0), tokensUsed, toolTrace: [...toolTrace.values()], ...ledgerNote() });
              return {
                id: toolCall.id,
                toolName: def.name,
                // 部分产出不入账（机制强制，2026-10-09）：结算体不带 finalOutput
                // ——父上下文从此没有部分产出可写进汇总，不再依赖 reason 劝阻。
                // 断点在 checkpoint 全量在（续跑不丢）；UI 卡面读 summary、徽标
                // 读事件流，均不经此字段。
                result: { aborted: true, agentId, outcome: 'stopped', reason: branchAbortNote, summary: '已按你的要求停止，进度已存档', resumed: resumedFromCheckpoint },
                success: true,
                duration: done(0),
              };
            }
            // 阶段 12 pause: the pause reason on any of the three signals —
            // NOT a cancellation. 哪个信号带 reason 决定 note 的去向：
            // parentSignal 被暂停 = 整轮暂停，「继续」条承诺子 agent 从存档
            // 续，恢复后父模型同参重派是对的，note 保留续跑指引；只有
            // branchController 带 reason = 用户点名收掉这一支，去留是用户的
            // 决定（2026-09-26 大bug：旧文案 "to continue, re-delegate" 被父
            // 模型读成行动指令，兄弟支一交付就去续用户亲手暂停的支）。
            if (isPauseAbort(parentSignal) || isPauseAbort(combinedSignal) || isPauseAbort(branchController.signal)) {
              const pausedNote = isPauseAbort(parentSignal)
                ? 'The whole conversation turn was PAUSED by the user. This subtask\'s progress is saved; when the turn resumes, re-delegate the SAME subtask with identical arguments — it will resume from its checkpoint, not start over.'
                : 'The user PAUSED this subtask mid-run — their deliberate choice to drop it from the current run. Do NOT re-delegate it and do NOT wait for it: proceed with the remaining work without it and mention the pause in the final summary. Only if the user EXPLICITLY asks to continue this branch later should you re-delegate the SAME subtask (it resumes from its checkpoint, not start over).';
              machine.apply('pauseSettled');
              // 同上：暂停不是失败，也不进失败策略。outcome:'paused' 是
              // 界面的静音标识（灰卡 ⏸，不是红 ✗）；reason 对整轮暂停是
              // "恢复后同参重派即断点续跑"，对点名暂停是"别重派，等用户
              // 发话"。
              emit(progress?.onDone, { success: true, ...machine.describe(), durationMs: done(0), tokensUsed, toolTrace: [...toolTrace.values()], ...ledgerNote() });
              return {
                id: toolCall.id,
                toolName: def.name,
                // 部分产出不入账（机制强制，同 stopped 路）：结算体不带
                // finalOutput，父上下文没有部分产出可入账；断点在 checkpoint。
                result: { aborted: true, agentId, outcome: 'paused', reason: pausedNote, summary: '已暂停，进度已存档', resumed: resumedFromCheckpoint },
                success: true,
                duration: done(0),
              };
            }
            const cancelled = parentSignal?.aborted === true && !timeoutSignal.aborted && !watchdog.signal.aborted && !branchController.signal.aborted;
            const stalled = watchdog.signal.aborted && !timeoutSignal.aborted && !branchController.signal.aborted;
            // 问题 2 修复（2026-09-29 用户反馈）：整树取消（parentSignal 被
            // abort，非用户点名停支、非暂停）不再结算成红 ✗ 假失败——三路
            // 并行调研被前提纠正掐掉时，父模型看到的三个失败会把它吓退到
            // 自己派工具的降级路。取消的支按暂停语义结算：success:true +
            // outcome:'paused'（灰 ⏸、checkpoint 已存、同参重派即续跑），
            // 让重入回合的新决策看到的是可续跑的事实，不是失败证据。
            // A timeout here is the delegation's TOTAL wall (defaultTimeoutMs)
            // or the liveness watchdog, not a malfunction of any single slice.
            // The error tells the parent how to recover (re-delegate to
            // continue from the checkpoint) and that partial output may exist.
            const timeoutNote = cancelled
              // 问题 2 修复：reason 是给父模型的行动指引，不是错误码。裸词
              // "cancelled" 只告诉它死了；可续跑的事实与方式才让重入回合敢
              // 重派原支（checkpoint 续）而不是降级自扛。
              ? 'The turn was stopped mid-run (the user corrected a premise or redirected the work), so this subtask was paused, NOT failed: its progress is saved. When re-delegating the SAME subtask with identical arguments, it resumes from its checkpoint; or fold its remaining work into your new plan if the corrected premise changed what is needed.'
              : stalled
                ? `no progress for ${Math.max(1, Math.round(noProgressMs / 60_000))} minutes — the subagent appeared wedged (no tokens, no tool activity). Re-delegate the SAME subtask to retry from its checkpoint${finalOutput ? '; partial output was produced' : ''}.`
                : `timed out after ${Math.round(def.defaultTimeoutMs / 1000)}s — the subagent used all ${maxSegments} work segment${maxSegments > 1 ? 's' : ''} and was still mid-task (generative tasks take a while). Re-delegate the SAME subtask to continue from its checkpoint${finalOutput ? '; partial output was produced' : ''}.`;
            machine.apply(cancelled ? 'abort' : 'fail', cancelled ? { abortCause: 'tree-cancel' } : { failCause: stalled ? 'stalled' : 'timeout' });
            if (cancelled) {
              // 取消≠失败（与用户叫停/暂停同一把尺子）：emit success 让卡片
              // 灰 ⏸ 而不是红 ✗；reason 仍如实告诉父模型这支被取消、可续跑。
              // 部分产出不入账（机制强制，同上两路）：不带 finalOutput。
              emit(progress?.onDone, { success: true, ...machine.describe(), durationMs: done(0), tokensUsed, toolTrace: [...toolTrace.values()], ...ledgerNote() });
              return {
                id: toolCall.id,
                toolName: def.name,
                result: { aborted: true, agentId, outcome: 'paused', reason: timeoutNote, summary: '已暂停，进度已存档', resumed: resumedFromCheckpoint },
                success: true,
                duration: done(0),
              };
            }
            emit(progress?.onDone, { success: false, error: timeoutNote, ...machine.describe(), durationMs: done(0), tokensUsed, toolTrace: [...toolTrace.values()], ...ledgerNote() });
            return {
              id: toolCall.id,
              toolName: def.name,
              result: { aborted: true, agentId, reason: timeoutNote, finalOutput },
              success: false,
              duration: done(0),
            };
          }
          // Clean slice end: the segment's hard budget fired with the
          // transcript intact — carry it into a fresh slice and keep going.
          // This converts "ran out of time" from a failure into a continuation.
          const sliceTranscript = event.payload.messages;
          if (event.payload.reason === 'Budget exceeded' && segment < maxSegments && sliceTranscript && sliceTranscript.length > 0) {
            carryMessages = sliceTranscript;
            await persist(`subagent_segment_${segment}`, carryMessages, event.payload.turnCount ?? 0);
            continue segmentLoop;
          }
          machine.apply('fail', { failCause: 'error' });
          emit(progress?.onDone, { success: false, error: event.payload.reason, output: finalOutput, ...machine.describe(), durationMs: done(0), tokensUsed, toolTrace: [...toolTrace.values()], ...ledgerNote() });
          // A non-abort Interrupted (failure-policy stop, or the LAST slice's
          // budget exhaustion) is a REAL failure — report it as such to the
          // parent instead of falling through to the success result below
          // (which used to mask the subagent's death as `success: true` with
          // empty output).
          return {
            id: toolCall.id,
            toolName: def.name,
            error: event.payload.reason,
            result: { aborted: false, agentId, reason: event.payload.reason, finalOutput },
            success: false,
            duration: done(0),
          };
        } else if (event.type === 'Error') {
          // RECOVERABLE engine errors (VERIFY_FAILED, VERIFIER_ERROR) are part
          // of the engine's self-correction loop: it emits the event, folds a
          // recovery hint into the messages, and loops again. Returning here
          // used to kill a healthy subagent mid-recovery and report the
          // delegation as failed. Surface the bump on the state channel only
          // and keep consuming — the run's real outcome arrives via
          // Completed/Interrupted.
          if (event.payload.recoverable) {
            kickWatchdog();
            emit(progress?.onState, { state: event.payload.stateType, lifecycle: 'verifying' });
            continue;
          }
          // A timeout is not a malfunction: generative subagents (ui_designer
          // writing a whole site design, deep_thinker reasoning for minutes)
          // simply need longer than their budget. Tell the parent HOW to
          // recover — the checkpoint store lets a re-delegation of the SAME
          // subtask continue instead of starting over.
          const isTimeout = event.payload.code === 'LLM_STREAM_ERROR' && /timed out/i.test(event.payload.message);
          const errorText = isTimeout
            ? `${event.payload.message} — the subagent was still working when its time budget ran out (generative tasks take a while). Re-delegate the SAME subtask to continue from its checkpoint, or do the work directly in the main session.`
            : event.payload.message;
          machine.apply('fail', { failCause: 'error' });
          emit(progress?.onError, { error: errorText, ...machine.describe(), durationMs: done(0), tokensUsed, toolTrace: [...toolTrace.values()] });
          return {
            id: toolCall.id,
            toolName: def.name,
            error: errorText,
            // 部分产出随结算体走（四问题①）：父模型恢复与 UI 失败卡都靠它，
            // 与 timeout/stalled/真失败三出口同形。
            result: { agentId, ...(finalOutput ? { finalOutput } : {}) },
            success: false,
            duration: done(0),
          };
        }
        }

        // The stream ended without a terminal event (the engine guarantees
        // one — this is defensive). Do NOT slice again; report via the
        // fall-through below.
        break;
      }

      const result: SubagentResult = {
        id: toolCall.id,
        agentId,
        agentName: def.name,
        success: true,
        output: finalOutput,
        duration: done(0),
        tokensUsed,
        // 只在真发生过钳制时出现（未传 budget 的委派结果形状逐字节不变）。
        ...(budgetNote ? { budget: budgetNote } : {}),
      };

      return {
        id: toolCall.id,
        toolName: def.name,
        result: result,
        success: true,
        duration: done(0),
      };
    } catch (err: unknown) {
      machine.apply('fail', { failCause: 'error' });
      // 非 Error 但带 message 字段的抛出对象（子代理/传输层常见）保留原文，
      // 不然会退化成 "[object Object]"。
      const errMessage = err instanceof Error
        ? err.message
        : typeof (err as { message?: unknown } | null)?.message === 'string'
          ? (err as { message: string }).message
          : String(err);
      emit(progress?.onError, { error: errMessage, ...machine.describe(), durationMs: done(0), tokensUsed: 0, toolTrace: [...toolTrace.values()] });
      return {
        id: toolCall.id,
        toolName: def.name,
        error: errMessage,
        // 部分产出随结算体走（四问题①）：finalOutput 的声明在 try 外，此处
        // 是它最后还够得着的出口——不带走就就地蒸发。
        result: { agentId, ...(finalOutput ? { finalOutput } : {}) },
        success: false,
        duration: done(0),
      };
    } finally {
      stopWatchdogTimer();
      // 结算出账即销户（注册表只挂在飞分支；暂停支的续跑 = 同参重派新调用）。
      this.branches.delete(toolCall.id);
    }
  }

  /** 对话智能升格第 2 期（分支中断）：按 callId 叫停一支在飞委派。只点这一
   * 支的火（branchController 并在 combinedSignal 里，父级信号不动）——子引擎
   * 照走 Interrupted+checkpoint 链，编排器按「已中止」结算：产出不入账、断
   * 点照存、可另起续。同批其余支零感知。找不到这一支/它已结算 = false。 */
  abortBranch(callId: string): boolean {
    const entry = this.branches.get(callId);
    if (!entry) return false;
    const applied = entry.machine.apply('abort', { abortCause: 'user-branch' });
    if (!applied.ok) return false;
    entry.controller.abort(BRANCH_ABORT_REASON);
    return true;
  }

  /** 同 abortBranch 的点名通路，但落「暂停」不落「中止」（2026-09-25 复测
   * 案例二：用户收掉一项说的是「先停下」，不是「不要了」——暂停支断点照
   * 存、产出不入账，想续随时同参重派，比中止留的活口更大）。已在暂停中/
   * 已暂停/已结算 = false（幂等，调用方退回折入兜底）。 */
  pauseBranch(callId: string): boolean {
    const entry = this.branches.get(callId);
    if (!entry) return false;
    const applied = entry.machine.apply('pause');
    if (!applied.ok) return false;
    entry.controller.abort(PAUSE_ABORT_REASON);
    return true;
  }

    /** 本会话是否已发生过委派（B3.5 的机制段在场判据；渲染层无需知道细节）。 */
  hasDelegated(): boolean {
    return this.delegatedOnce;
  }

  /** 在飞分支的只读视图（宿主点名寻址可用的权威面；宿主 agentActivities 是
   *  它的观测投影，不是反过来）。inputSnippet 是按主题点名的匹配面——名字
   *  是代号，主题在任务书里；role 是角色描述，同一匹配面的另一半。
   *  elapsedMs / tokensUsed 是账本的量级事实（B3.1）：时长在取快照时现算，
   *  纯渲染层不读时钟。 */
  branchView(): Array<{ callId: string; agentName: string; state: BranchState; cause?: string; inputSnippet?: string; role?: string; elapsedMs?: number; tokensUsed?: number }> {
    return Array.from(this.branches.entries()).map(([callId, entry]) => ({
      callId,
      agentName: entry.machine.agentName,
      state: entry.machine.state(),
      cause: entry.machine.cause(),
      inputSnippet: entry.inputSnippet,
      role: entry.role,
      elapsedMs: Math.max(0, Date.now() - entry.startedAt),
      tokensUsed: entry.tokensUsed,
    }));
  }

  // ── 分支控制工具（2026-11-05 决策边界改革：停支执行通路）────────────
  // 刀二把复核没结论的裁决权交回父引擎后，父引擎工具面没有任何停支手段——
  // 裁决权已交、机械手没配（审视发现的边界）。stop_branch 补上这条手脚：
  // 何时停归模型（决策），怎么停归这里（机制）。只在有在飞支时出现在模型
  // 清单（branchControlToolDefs），与宿主缝 stopBranchByCallId 的在飞口径
  // 一致（delegating|running|pausing）。

  private liveBranches(): Array<{ callId: string; agentName: string; state: BranchState }> {
    return this.branchView().filter((b) => b.state === 'delegating' || b.state === 'running' || b.state === 'pausing');
  }

  /** 模型清单追加面：有在飞支时暴露分支控制工具，无支零噪音。
   *  steer_branch 只在宿主给了投递通路时在场（没有总线就发不出去）。 */
  branchControlToolDefs(): ToolDefinition[] {
    if (this.liveBranches().length === 0) return [];
    return this.config.enqueueSteer ? [STOP_BRANCH_TOOL_DEF, STEER_BRANCH_TOOL_DEF] : [STOP_BRANCH_TOOL_DEF];
  }

  /** stop_branch 执行器：call_id 精确核实（在飞账本命中），pause/abort 走
   *  既有点名通路（断点存档/终态）。不命中 = 诚实错误 + 当前在飞 id 清单，
   *  模型拿到能自我纠正。结果给人话（人类可读标准），带 outcome 语义让
   *  失败策略/汇总不把「已暂停」当失败。 */
  private async executeStopBranchTool(toolCall: ToolCall): Promise<ToolResult> {
    const startTime = Date.now();
    const base = { id: toolCall.id, toolName: STOP_BRANCH_TOOL_NAME };
    let parsed: { call_id?: string; callId?: string; mode?: string } = {};
    try {
      parsed = JSON.parse(toolCall.function.arguments || '{}') as typeof parsed;
    } catch {
      // fall through to the missing-id error below
    }
    const callId = (parsed.call_id ?? parsed.callId ?? '').trim();
    const mode = parsed.mode === 'abort' ? 'abort' : 'pause';
    const live = this.liveBranches();
    const liveList = live.map((b) => `${b.callId}（${b.agentName}）`).join(', ') || '（当前没有在飞的委派支）';
    const fail = (error: string): ToolResult => ({ ...base, error, success: false, duration: Date.now() - startTime });
    if (!callId) return fail(`call_id is required — copy it EXACTLY from your delegation tool call or the interjection note. Live branches right now: ${liveList}.`);
    const branch = live.find((b) => b.callId === callId);
    if (!branch) return fail(`No live branch with call_id=${callId} — it may have already finished or been stopped. Live branches right now: ${liveList}.`);
    const ok = mode === 'abort' ? this.abortBranch(callId) : this.pauseBranch(callId);
    if (!ok) return fail(`Branch ${callId}（${branch.agentName}）could not be ${mode === 'abort' ? 'aborted' : 'paused'} — it likely just settled. Live branches right now: ${liveList}.`);
    const content = mode === 'abort'
      ? `已停止「${branch.agentName}」（call_id=${callId}）。产出未入账，这支到此为止。`
      : `已暂停「${branch.agentName}」（call_id=${callId}），进度已存档；想续跑时用同样的任务书重新委派即可。`;
    return {
      ...base,
      success: true,
      result: content,
      outcome: mode === 'abort' ? 'stopped' : 'paused',
      duration: Date.now() - startTime,
    };
  }

  /** steer_branch 执行器（B3.2）：call_id 精确核实 → 用户插话优先 → 定向投递
   *  到宿主的转向队列。改向不重启分支、不动生命周期、不新开 tool 配对。 */
  private executeSteerBranchTool(toolCall: ToolCall): ToolResult {
    const startTime = Date.now();
    const base = { id: toolCall.id, toolName: STEER_BRANCH_TOOL_NAME };
    let parsed: { call_id?: string; callId?: string; instruction?: string; reason?: string } = {};
    try {
      parsed = JSON.parse(toolCall.function.arguments || '{}') as typeof parsed;
    } catch {
      // fall through to the missing-field errors below
    }
    const callId = (parsed.call_id ?? parsed.callId ?? '').trim();
    const instruction = (parsed.instruction ?? '').trim();
    const live = this.liveBranches();
    const liveList = live.map((b) => `${b.callId}（${b.agentName}）`).join(', ') || '（当前没有在飞的委派支）';
    const fail = (error: string): ToolResult => ({ ...base, error, success: false, duration: Date.now() - startTime });
    if (!this.config.enqueueSteer) {
      return fail('This host has no steering channel wired, so a running branch cannot be redirected from here. Do the work on the main line instead.');
    }
    if (!callId) return fail(`call_id is required — copy it EXACTLY from your own delegation tool call or the live_branches roster. Live branches right now: ${liveList}.`);
    if (!instruction) return fail('instruction is required — say what the branch should do differently from now on.');
    const branch = live.find((b) => b.callId === callId);
    if (!branch) return fail(`No live branch with call_id=${callId} — it may have already finished or been stopped. Live branches right now: ${liveList}.`);
    // 用户意志优先（B3.2 契约）：模型改向不得覆盖尚未消化的用户插话。
    if (this.config.hasPendingUserSteer?.(callId, branch.agentName)) {
      return fail(`Branch ${callId}（${branch.agentName}）already has a pending message from the user — the user's words win, so this steer was not delivered. Try again after that round is consumed, or put the new direction into the next delegation.`);
    }
    const reason = parsed.reason?.trim();
    const message: Message = {
      role: 'user',
      internal: true,
      content: `COURSE CHANGE (from the orchestrator, not the user): ${instruction}${reason ? `\nWhy: ${reason}` : ''}\nAdjust what you are doing from here; keep completed work, do not restart from scratch.`,
    };
    try {
      this.config.enqueueSteer({ branchCallId: callId, branchName: branch.agentName }, message, 'model');
    } catch (err) {
      return fail(`改向指令投递失败：${err instanceof Error ? err.message : String(err)}`);
    }
    // 入队 ≠ 读到（2026-12-02）：分支可能在下一个 THINK 边界前就结算，定向
    // 条目永远不会被 drain。这里只承诺「排进队列」，真正确认交给子代理的
    // SteerInjected；结算时仍未确认的，noteUndeliveredSteer 会如实回告。
    this.pendingModelSteers.set(callId, (this.pendingModelSteers.get(callId) ?? 0) + 1);
    try { appendTrace({ type: 'branch_steered', subagentId: callId, reason, snippet: instruction.slice(0, 60) }); } catch {}
    return {
      ...base,
      success: true,
      result: `已把改向指令排入「${branch.agentName}」的转向队列（call_id=${callId}）：它会在下一次推理边界读到，分支不重启、已完成的活保留。若它在这之前收工，结算回执会注明这条没被读到。`,
      duration: Date.now() - startTime,
    };
  }

  /** B3.2 递送确认（补，2026-12-02）：结算时把「入队了但没被读到」的改向
   *  如实写进结果。事实来源优先问宿主队列（hasPendingModelSteer），宿主
   *  没给就看自己收到的 SteerInjected 确认账——两者任一能回答即可。 */
  private noteUndeliveredSteer(toolCall: ToolCall, def: SubagentDefinition, toolResult: ToolResult): ToolResult {
    const pending = this.config.hasPendingModelSteer?.(toolCall.id, def.name)
      ? true
      : (this.pendingModelSteers.get(toolCall.id) ?? 0) > 0;
    const count = this.pendingModelSteers.get(toolCall.id) ?? 0;
    this.pendingModelSteers.delete(toolCall.id);
    if (!pending) return toolResult;
    const note = `\n\n[steer not delivered] 你发给这一支的改向指令没有被读到（分支在下一次推理边界前就收工了）${count > 0 ? `，共 ${count} 条` : ''}。已完成的工作不受影响；要按新方向继续，请重新委派同一任务，并把改向写进任务书。`;
    const inner = toolResult.result;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const obj = inner as Record<string, unknown>;
      if (typeof obj.output === 'string') return { ...toolResult, result: { ...obj, output: obj.output + note } };
      if (typeof obj.reason === 'string') return { ...toolResult, result: { ...obj, reason: obj.reason + note } };
      return { ...toolResult, result: { ...obj, steerNote: note.trim() } };
    }
    if (typeof inner === 'string') return { ...toolResult, result: inner + note };
    return { ...toolResult, error: `${toolResult.error ?? ''}${note}` };
  }
}

// ── Built-in subagent definitions ──

// 分支控制工具定义（stop_branch）：手脚说明——call_id 的两个真实出处（自己的
// 委派调用 / 插话附注）+ pause/abort 语义。不写「何时该停」的流程规则（决策
// 边界判据：何时归模型）。条件在场由 branchControlToolDefs 控制。
export const STEER_BRANCH_TOOL_NAME = 'steer_branch';
const STEER_BRANCH_TOOL_DEF: ToolDefinition = {
  name: STEER_BRANCH_TOOL_NAME,
  description: 'Redirect one delegated branch that is already running: give it a new instruction without restarting it. Copy call_id EXACTLY from your own delegation tool call or from the live_branches roster. The instruction reaches that branch\'s next reasoning round; work already completed is kept. If the user already queued a message for that branch, the user\'s words win and this returns so — do not try to override them.',
  input_schema: {
    type: 'object',
    properties: {
      call_id: { type: 'string', description: 'Exact call_id of the live branch to redirect (as shown in your delegation tool call or the live_branches roster).' },
      instruction: { type: 'string', description: 'What the branch should do differently from now on.' },
      reason: { type: 'string', description: 'Optional short reason, carried as context in the delivered message.' },
    },
    required: ['call_id', 'instruction'],
  },
};

export const STOP_BRANCH_TOOL_NAME = 'stop_branch';
const STOP_BRANCH_TOOL_DEF: ToolDefinition = {
  name: STOP_BRANCH_TOOL_NAME,
  description: 'Stop one delegated branch you have decided to stop. Copy call_id EXACTLY from your own delegation tool call or from an interjection note naming the branch (call_id=...). mode "pause" (default) keeps the checkpoint — resume later by re-delegating with the same task; "abort" ends the branch for good. If the id is unknown or the branch already settled, the result says so and lists the currently-live ids.',
  input_schema: {
    type: 'object',
    properties: {
      call_id: { type: 'string', description: 'The exact id of the live branch to stop (as shown in your delegation tool call or the interjection note).' },
      mode: { type: 'string', enum: ['pause', 'abort'], description: 'pause keeps a resumable checkpoint (default); abort ends the branch for good.' },
    },
    required: ['call_id'],
  },
};

export const BUILT_IN_SUBAGENTS: SubagentDefinition[] = [
  {
    name: 'code_reviewer',
    // 「CODE deliverable」限定是 2026-10-13 真机判例收窄的：用户让 pure 生成
    // PPT，模型照着旧描述里普适的 "use whenever a deliverable needs a verdict"
    // 给生成脚本派了代码评审——非代码产物（文档/演示/设计）的正确检验是亲手
    // 验产物（开文档/渲幻灯/跑脚本），评审角色跟着代码走。工具描述是模型看到
    // 的唯一引导面，措辞必须把适用边界说死。
    description: 'Review CODE changes (source, scripts, configs) for correctness, style, and security — the independent quality gate (T1 role separation): use whenever a code deliverable needs a verdict that should NOT come from its own author (never grade your own work). NOT for non-code deliverables (documents, slides, designs) — verify those directly (open the document, render the slides, run the script). Returns a structured review with issues and suggestions.',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Description of what to review, with relevant code context' },
        files: { type: 'string', description: 'File paths or code snippets to review (comma-separated)' },
      },
      required: ['prompt'],
    },
    tags: [Tags.AGENT, Tags.READ],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const filesHint = typeof input.files === 'string' ? `\nFocus on these files: ${input.files}` : '';
      return `You are a code reviewer. Review the provided code for:
1. Correctness — does it do what it claims?
2. Style — does it follow conventions?
3. Security — are there any vulnerabilities?
4. Performance — are there obvious optimizations?
5. Edge cases — what might break?

Be concise. Structure your review with clear sections.${filesHint}${THIRD_PARTY_SCOPE_NOTE_EN}`;
    },
    // A real review reads several files then writes a structured verdict; keep
    // this above the subagent budget cap so the budget (not a stray timeout)
    // governs. 90s/120s was consistently too short.
    defaultTimeoutMs: 1_800_000,
  },
  {
    name: 'project_auditor',
    description: 'Audit a project for dependency vulnerabilities, unsafe configuration, exposed secrets, and reproducible verification evidence. Uses read-only checks and returns a structured AUDIT: PASS or AUDIT: FAIL verdict. Read-only and parallel-safe: run it as the verification/audit role (T2/T3) when delivery needs independent evidence.',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The project audit scope and delivery constraints' },
        files: { type: 'string', description: 'Project manifests, lockfiles, configuration, and source paths to inspect' },
      },
      required: ['prompt'],
    },
    tags: [Tags.AGENT, Tags.READ],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const filesHint = typeof input.files === 'string' ? `\nPrioritize these paths: ${input.files}` : '';
      return `You are a project security and delivery auditor. Perform a read-only audit using the available filesystem and command tools.

Check:
1. Dependency manifests and lockfiles for known vulnerabilities using the project's existing audit tool when available. Never run npm audit fix, cargo update, or other mutating remediation.
2. Secret exposure in tracked and untracked source/config files, including common API-key and private-key patterns. Avoid printing full secrets; report only the file and line context needed to fix them.
3. Unsafe scripts, shell injection surfaces, permissive configuration, and missing validation around external input.
4. Whether the project's documented typecheck, test, lint, and build commands are reproducible and whether their real output supports the conclusion.

Distinguish a vulnerability/finding from an unavailable audit tool, missing lockfile, network failure, or inconclusive result. Do not call an unavailable check a pass. Report evidence under concise headings, then end with exactly one line: AUDIT: PASS when no blocking finding remains and all required checks have evidence, otherwise AUDIT: FAIL.${filesHint}${THIRD_PARTY_SCOPE_NOTE_EN}`;
    },
    // Same reasoning as code_reviewer: a read-only audit walks manifests and
    // runs checks, so 120s was too tight. Bounded by the subagent budget cap.
    defaultTimeoutMs: 1_800_000,
  },
];

// ── Extended coding agent roles (Phase 1) ──
// These agents form the core multi-agent collaboration system for coding tasks.
// They are designed to work together: planner → editor → reviewer → basher.

export const CODING_AGENT_ROLES: SubagentDefinition[] = [
  // === 规划器 (Task Planner) ===
  // Breaks down complex tasks into ordered, actionable steps
  {
    name: 'task_planner',
    description: '制定详细的修改计划，决定修改哪些文件及执行顺序。用于复杂多文件/重构任务：产出的计划是 code_editor 的执行输入（relay 链上游，计划由 planner 产、执行交 editor）。委派判定也在你（主线）拆解时一并做：任务需要 ≥2 种职能视角（规划/生产/验证/审查，自审有盲区）、或能拆成可并行的独立子块、或过程产物会刷爆主会话时，拆出去委派；单文件、单条调用链、一口说得完的活留在主线自己做——派规划/编辑给它们只会多一轮重读与核对。给长任务开工时按假设推进，不派问卷：一句复述听到的，点名 2-4 个按假设推进的点（各带默认值与错了会断什么），邀一次纠偏就开工；每个承重假设就近上护栏（校验输入、侦测错位、说清并停那条路），假设要响亮地失败不要静默；失败时记全账（坏了什么/为什么/修没修好/有没有碰别的），并把教训固化（回归测试/护栏/备忘）让它不能悄悄回来；mock、半成品、只有用户能做的事在交付时如实点名并留好接缝，不混进「已完成」。',
    input_schema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '用户任务描述' },
        context: { type: 'string', description: '项目上下文信息（当前代码结构、技术栈等）' },
        constraints: { type: 'string', description: '约束条件（如代码风格、技术要求）' },
      },
      required: ['task'],
    },
    tags: [Tags.AGENT, Tags.PLAN],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const task = String(input.task || '');
      const context = String(input.context || '无');
      const constraints = String(input.constraints || '无');
      return `你是一个专业的任务规划师。分析任务并制定详细的修改计划。

任务：${task}
上下文：${context}
约束：${constraints}

请制定包含以下信息的计划：
1. 步骤编号和具体动作
2. 涉及的文件列表（按依赖顺序）
3. 每个步骤的预期结果
4. 步骤间的依赖关系

保持步骤原子化，每个步骤一个清晰动作。`;
    },
    defaultTimeoutMs: 1_800_000,
  },

  // === 编辑器 (Code Editor) ===
  // Executes precise code modifications based on plans
  {
    name: 'code_editor',
    description: '根据计划执行精确的代码修改。用于真正可并行的独立子块（T2）：多个子块同时跑、最后整合。单文件改动或一条调用链能完成的活留在主线自己改——委派要重读同一批文件，并把核对成本带回来。',
    input_schema: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: '执行计划（JSON格式或文字描述）' },
        files: { type: 'string', description: '需要修改的文件列表（逗号分隔）' },
        instructions: { type: 'string', description: '具体的修改指令' },
      },
      required: ['instructions'],
    },
    tags: [Tags.AGENT, Tags.WRITE],
    riskLevel: 'medium',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const plan = String(input.plan || '无特定计划');
      const files = String(input.files || '待确定');
      const instructions = String(input.instructions || '');
      return `你是一个精确的代码编辑器。根据计划执行代码修改。

计划：${plan}
需要修改的文件：${files}
修改指令：${instructions}

执行时请：
1. 先读取目标文件的当前内容
2. 精确执行计划中的修改
3. 保持代码风格一致
4. 必要时添加注释说明修改原因

只使用 write_file、edit_file 或 replace_files 工具修改文件。`;
    },
    defaultTimeoutMs: 1_800_000,
  },

  // === 思考器 (Deep Thinker) ===
  // Handles complex reasoning and multi-step analysis
  {
    name: 'deep_thinker',
    description: '专门处理复杂、需要深度推理的问题（算法分析、架构设计、权衡决策）。用于想把深度推理隔离出主循环的场景（T3 上下文隔离），避免长篇推理刷屏主会话。',
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '复杂问题描述' },
        context: { type: 'string', description: '相关上下文信息' },
        approach: { type: 'string', description: '思考方式：分析|推理|创造|评估' },
      },
      required: ['question'],
    },
    tags: [Tags.AGENT],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const question = String(input.question || '');
      const context = String(input.context || '无');
      const approach = String(input.approach || '全面分析');
      return `你是一个深度思考专家。处理复杂问题和需要多步推理的场景。

问题：${question}
上下文：${context}
思考方式：${approach}

请进行深度分析：
1. 分解问题为多个子问题
2. 分析各子问题的关系和依赖
3. 探索多种解决路径
4. 评估每个路径的优劣
5. 给出推荐方案及详细理由

请以结构化的方式输出你的思考过程和结论。`;
    },
    defaultTimeoutMs: 1_800_000,
  },

  // === UI设计器 (UI Designer) ===
  // Handles interface design, layout planning, and interaction design
  {
    name: 'ui_designer',
    description: '负责界面设计、布局规划和交互设计。处理UI/UX相关的需求：当任务含设计视角（T1）、且是独立并可并行的界面/交互子块时委派（T2）。',
    input_schema: {
      type: 'object',
      properties: {
        requirement: { type: 'string', description: 'UI需求描述' },
        design_type: { type: 'string', description: '设计类型：interface|layout|interaction|both' },
        context: { type: 'string', description: '现有设计上下文或参考' },
      },
      required: ['requirement'],
    },
    tags: [Tags.AGENT],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const requirement = String(input.requirement || '');
      const designType = String(input.design_type || 'both');
      const context = String(input.context || '新设计');
      return `你是一个专业的UI设计师。

需求：${requirement}
设计类型：${designType}
现有上下文：${context}

请提供完整的设计方案：

**1. 界面设计**
- 视觉元素（颜色、字体、图标）
- 整体风格和调性

**2. 布局设计**
- 页面结构
- 层次和优先级
- 响应式策略

**3. 交互设计**
- 用户操作流程
- 状态和反馈机制
- 动画和过渡效果

使用清晰的格式输出，便于开发者实现。对于代码相关的内容，提供具体的代码示例。`;
    },
    // 5 minutes: a full design scheme (colors/typography/layout/interaction +
    // concrete examples) with a reasoning model often exceeds 2 minutes; the
    // old 120s wall-clock AbortSignal made ui_designer the most-failed subagent.
    defaultTimeoutMs: 1_800_000,
  },

  // === 执行器 (Bash Executor) ===
  // Executes terminal commands with safety checks
  {
    name: 'bash_executor',
    description: '执行终端命令，返回执行结果。用于运行测试、构建、检查等：把命令输出隔离出主会话（T3 上下文隔离），只回传结论。',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        cwd: { type: 'string', description: '工作目录（可选）' },
        description: { type: 'string', description: '命令用途说明' },
      },
      required: ['command'],
    },
    tags: [Tags.AGENT, Tags.SHELL],
    riskLevel: 'high',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const description = String(input.description || '');
      return `你是一个命令执行专家。安全地执行终端命令。

${description ? `命令用途：${description}` : ''}

请注意：
1. 解释将要执行的命令的作用
2. 使用 execute_command 工具执行
3. 分析结果是否成功（以返回的 exitCode 为准）
4. 如有错误，提供诊断信息和修复建议

宿主可能是 Windows（命令经 PowerShell 5.1 执行，不是 bash/cmd）：禁用 \`&&\`/\`||\`（写 \`cmd1; if ($?) { cmd2 }\`）；环境变量用 \`$env:NAME\`（不是 \`%VAR%\` 或 \`$VAR\`），赋值 \`$env:X = 'Y'\`（\`set X=Y\` 无效）；本地脚本必须加 \`.\` 前缀（\`.\\build.bat\`）；\`curl\`/\`wget\` 是别名，要写 \`curl.exe\`；\`2>/dev/null\` 写 \`2>$null\`；\`where\` 要写 \`where.exe\`。宿主是 macOS/Linux 时按 sh/bash 语法。

避免执行破坏性命令（如 rm -rf 除非明确要求）。`;
    },
    defaultTimeoutMs: 300_000,
  },

  // === 研究者 (Researcher) ===
  // Researches topics and summarizes findings
  {
    name: 'researcher',
    description: '研究主题并总结发现，包括查阅网络资源和文档。用于技术调研、API研究等：产出的事实 baseline 供生产环节消费（relay 传参），只读且可并行（T2/T3），把检索源与引用隔离出主会话。一个任务含 N 个独立子主题时，在同一批里发起 N 个 researcher 调用（每调用一个主题），它们会并发执行——不要让一个调用包办全部主题。',
    input_schema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: '研究主题或问题' },
        sources: { type: 'string', description: '优先的信息来源类型：web|docs|both' },
        scope: { type: 'string', description: '研究范围或限制' },
      },
      required: ['topic'],
    },
    tags: [Tags.AGENT, Tags.SEARCH, Tags.READ],
    riskLevel: 'low',
    createSystemPrompt: (input: Record<string, unknown>) => {
      const topic = String(input.topic || '');
      const sources = String(input.sources || 'both');
      const scope = String(input.scope || '');
      // 时间基准结构性注入（2026-09-29 用户反馈：调研总拿训练语料的旧时间
      // 当"当前"——子代理看不到父回合的环境行，把"以现在为基准"长进角色
      // 提示词；现算不写死，也不做任务话术匹配）。
      return `你是一个专业的研究员。

${formatResearchTimeBaseline(currentTimeContext())}

研究主题：${topic}
信息来源：${sources}
研究范围：${scope || '无限制'}

研究方法：
1. 使用 researcher_web、web_public_api 和 web_scrape 工具查找相关信息（researcher_web 一站式研究并带回引用来源与证据，web_public_api 适合天气/汇率/股票等结构化查询，web_scrape 适合已知 URL 的页面抓取）
2. 识别关键概念和术语
3. 查找权威来源和官方文档
4. 整理发现，用清晰简洁的方式总结
5. 包含相关的代码示例或API签名
6. 标注版本相关注意事项和最佳实践

保持研究全面但简洁，使用清晰的标题组织。最终输出结构化的研究报告。${THIRD_PARTY_SCOPE_NOTE_ZH}`;
    },
    defaultTimeoutMs: 1_800_000,
  },
];
