// src/shared/types.ts
// Canonical types — single source of truth. This file IS the contract; the
// former "pure Spec §4" doc anchor is a frozen 2026-08 snapshot in docs/archive/.

import type { UserHooksConfig } from './userHooks';
import type { UserHookRunner } from './userHookRunner';
import type { CompactionSchedule } from './cacheWindow';
import type { ModelNote } from './modelVoice';
import type { ReasoningEffortSetting } from './providers';

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface MessageAttachment {
  id: string;
  name: string;
  path: string;
  size: number;
  kind: 'text' | 'image' | 'doc' | 'binary';
  truncated?: boolean;
}

export interface MessageImage {
  /** data: URL for the vision request and restored transcript thumbnail. */
  dataUrl: string;
  /** MIME type used by provider adapters and the UI. */
  mimeType: string;
  /** Original/persisted temporary filename. */
  name?: string;
  /** Absolute path in the application temporary space. */
  path?: string;
  sizeBytes?: number;
  /** P0-4（2026-11-13 性能审计）：≤~0.5MP 的展示用缩略图。快照的
   *  transcript/events 侧只存它（dataUrl 换成 thumb），MB 级原图 base64
   *  只留在 modelContext.messages——那里才是 vision 请求的真输入。
   *  原图可从 path（~/.pure/attachments/ 稳定目录）取回。 */
  thumbDataUrl?: string;
  /** P2-3（2026-11-13 性能审计）：原图固有像素尺寸。气泡在解码前就能按这个
   *  比例占位（宽高属性 → CSS aspect-ratio），恢复带图会话时不再先塌成 0 高
   *  再撑开。老快照没有这两个字段，按「未知尺寸」正常加载。 */
  width?: number;
  height?: number;
}

/** Anthropic 扩展思考的原生块。`signature` 是 API 要求原样回传的校验串，
 *  `redacted_thinking` 只有不透明 data。只对 anthropic 协议有意义，其他
 *  provider 从不产生也不需要它。 */
export interface AssistantThinkingBlock {
  type: 'thinking' | 'redacted_thinking';
  thinking?: string;
  signature?: string;
  data?: string;
}

export interface Message {
  role: Role;
  content: string;
  /** Internal recovery instructions are context for the agent, not a new user request. */
  internal?: boolean;
  /** Images attached to this user message; adapters map these to native image blocks. */
  images?: MessageImage[];
  attachments?: MessageAttachment[];
  toolCallId?: string;
  toolName?: string;
  name?: string;
  toolCalls?: ToolCall[];
  /** Anthropic 扩展思考块（含 signature）。工具循环里必须原样回传最近一条
   *  assistant 工具调用的 thinking 块，否则 API 会拒绝下一次请求；更早的
   *  回合只留在存档里，不随请求重发（见 stripHistoricalThinking）。 */
  thinkingBlocks?: AssistantThinkingBlock[];
  /** 后台委派的受理收执（2026-11-18 档二）：tool 消息上为 true 表示这份
   *  结果只是「已受理」，子任务还在后台跑，真产出稍后另发；送达时置 false。
   *  它也是崩溃恢复的唯一 durable 判据——转录里还挂着 true 的收执，说明上个
   *  进程退出时那支没回来（`shared/detachedResume`）。 */
  deferred?: boolean;
}

export interface ToolCall {
  id: string;
  index: number;
  function: { name: string; arguments: string };
  /** 宿主自己的手脚（2026-11-23）：交付闸发起的验证命令携带这个标记，权限层据此
   *  跳过交互确认——非交互模式（`-p` / 管道 stdin）没有 TTY，命令类操作永远拿不到
   *  批准，过去交付闸因此必然判「不交付」，与「本次运行的授权」矛盾。
   *
   *  不可由模型伪造：ToolCall 只从模型的 name/arguments 重建，其余字段由宿主填写。
   *  只给「命令来自工作区自己的验证入口 + 固定静态审查脚本」的闸用，模型发起的
   *  命令照旧过权限闸。 */
  hostAuthorized?: true;
}

export interface ToolResult {
  id: string;
  toolName: string;
  result?: unknown;
  error?: string;
  success: boolean;
  duration: number;
  /** 分支中断标识（第 2 期）：用户点名暂停/停掉一支子 agent 时，这次委派
   *  不算失败（success 必须为 true——false 会把 "Error: undefined" 喂给父
   *  模型、污染失败策略、并让最终汇总把"已暂停"写成"失败了"），也不能当
   *  可复用的成功去重（同参重派是断点续跑的入口，吞掉就永远续不上）。
   *  'paused' = 暂停可续；'stopped' = 用户取消，不计入任务。 */
  outcome?: 'paused' | 'stopped';
  /** 工具产出的图（browser/screenshot 截图，W4-2 视觉闭环）：引擎折进下一条
   *  tool 消息，适配器映射为原生图块——模型必须亲眼看到截图才能「改→截→判
   *  →修」。与 GeneratedImage（只给 UI、LLM 永远不见）刻意相反：那是交付物，
   *  这是模型的眼睛。 */
  images?: MessageImage[];
  /** 后台委派受理收执（2026-11-18 档二）：委派已在后台继续跑，**这不是最终
   *  产出**。父引擎仍按普通成功结果把它配对进转录——配对契约要求每条
   *  tool_call 都有结果，否则下一次请求 400；真实产出稍后由
   *  DetachedBranchPort 送达为内部消息，终局前必须收齐才能 TERMINATE。
   *  去重游标不记它：它没碰世界，同参重派是真派（编排器按 sessionId 去重）。 */
  deferred?: true;
  /** 账本复用标记（2026-12-06 第 3 步）：这条结果没有真执行，而是命中了会话级
   *  命令复用账本（跨回合）。UI/遥测据此把复用与真实执行分开计数；同回合短路
   *  不带此字段（旧形状不变）。 */
  reusedFrom?: 'session';
  /** 执行层读缓存命中（2027-01-01）：read_file 按文件指纹复用了完整正文，
   *  没有重新读盘。引擎据此补复用说明与 reusedFrom；不进用户转录。 */
  readCacheHit?: true;
  /** 命中缓存对应的规范化绝对路径，供引擎判断同回合/跨回合说明。 */
  readCachePath?: string;
}

/** 已在后台跑完的一支委派（引擎从 DetachedBranchPort 取走）。 */
export interface DetachedBranchSettlement {
  toolCallId: string;
  /** 同参重派拿到的那些收执 callId（2026-11-18 beta 审查）。它们不是独立支，
   *  产出归在原支名下——但收执同样带着 deferred，结算必须把它们一并收口：
   *  不然卡面永远「后台运行中」，重启时还会被崩溃恢复误报成「丢了」。 */
  aliasToolCallIds?: string[];
  toolName: string;
  duration: number;
  /** 受理→真正起飞之间排队等了多久（0 = 直接起飞）。排队支靠它量化
   *  「等前置支/等并发位」；duration 仍只算执行时间，排队不折进去。 */
  queuedMs?: number;
  /** 真正起飞（watchdog 起算）的 epoch ms；排队支若因依赖失败从未起飞，
   *  这个字段缺席——缺省本身就是「没开工」的诚实事实。 */
  startedAt?: number;
  /** 结算入账的 epoch ms（结算顺序与跨支对齐的唯一时钟）。 */
  settledAt?: number;
  /** 子代理的真实结算体（与同步委派的 ToolResult 同形）。 */
  result: ToolResult;
}

/** 后台分支端口（2026-11-18 档二）：主引擎在子代理在飞时继续干活所需的
 *  最小接口。由子代理编排器实现（它本来就在飞支账本），宿主在装配引擎
 *  ctx 时注入一层。
 *
 *  为什么在工具层而不是引擎状态机：委派工具 detach 后立刻返回受理收执，
 *  批次照常清空——回合制的配对点（TurnCheckpoint）仍是唯一稳定点，引擎
 *  只多「取结果 / 等收齐」两件物理事。 */
export interface DetachedBranchPort {
  /** 还在跑的后台支数量（终局闸用；0 = 可以收尾）。 */
  pendingCount(): number;
  /** 取走已结算的后台结果（取即清，避免重复送达）。 */
  takeSettled(): DetachedBranchSettlement[];
  /** 等到至少一支结算、或超时/被取消（永不 reject：引擎按 aborted 自判）。 */
  waitForSettlement(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  /** 这一支还在飞 / 还在排队？（跨批 `depends_on` 用）：本批遇到一个指向
   *  外部在飞支的依赖时不报错、也不自己排，交给编排器排队。 */
  isPending?(callId: string): boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * A generated image delivered to the UI by the generate_image tool. Desktop
 * generations carry `path` (content-addressed file under
 * ~/.pure/cache/generated-images) and render via asset:// — the MB-scale
 * base64 payload never rides IPC, the session snapshot, or replay. `dataUrl`
 * is the legacy inline payload (base64 `data:image/...` or a provider https
 * URL): old session snapshots still hold it, and it remains the fallback when
 * the disk write fails. The LLM never sees either — only the compact metadata
 * summary in ToolResult.result.
 */
export interface GeneratedImage {
  dataUrl?: string;
  path?: string;
  mimeType: string;
  sizeBytes: number;
  /** P2-3（2026-11-13 性能审计）：固有像素尺寸，由 Rust 从字节头读出（不解码
   *  像素）。卡片在图片下载完成前按它占位，避免生成图把下方内容推下去。
   *  远程 URL 载荷读不到字节，字段缺省。 */
  width?: number;
  height?: number;
}

export type LLMChunk =
  | { type: 'content'; content: string }
  // Model-internal reasoning/chain-of-thought streamed separately from the
  // visible answer (DeepSeek/Qwen/GLM `reasoning_content`, OpenAI `reasoning`).
  // Never folded into `content`, never persisted as assistant text.
  | { type: 'reasoning'; content: string }
  | { type: 'tool_call_delta'; index: number; name?: string; arguments?: string }
  | { type: 'tool_call'; index: number; id: string; name: string; arguments: string }
  // Transport-lifecycle signal from the wire layer (Rust backend): connection
  // retries, backoff waits, and route failover used to be COMPLETELY silent —
  // the engine could only see "first chunk迟迟不来" while a hung proxy burned
  // minutes, and the UI could only guess "waiting for the model". Yielded
  // between real chunks; streamWithDeadline deliberately does NOT count it as
  // the first token, so the first-token deadline keeps governing.
  | { type: 'status'; stage: 'retrying' | 'connected' | 'failover'; attempt?: number; maxAttempts?: number; waitMs?: number; afterFailover?: boolean }
  // Billing usage reported by the provider (OpenAI-style `usage` on the final
  // stream chunk; DeepSeek `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`).
  // Yielded once per stream so the engine can aggregate per-turn totals.
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; content: string; toolCalls: ToolCall[]; truncated?: boolean; thinkingBlocks?: AssistantThinkingBlock[] };

/** Normalized per-request token usage (provider fields mapped into one shape). */
export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** Prompt tokens served from the provider's context cache (DeepSeek `prompt_cache_hit_tokens`). */
  cacheHitTokens?: number;
  /** Prompt tokens that missed the cache (DeepSeek `prompt_cache_miss_tokens`).
   *  阶段 0 口径：缓存写入（Anthropic `cache_creation_input_tokens`）计入
   *  miss，同时单独落在 cacheCreationTokens 里作为子集，避免破坏既有
   *  命中率/费用公式。 */
  cacheMissTokens?: number;
  /** Prompt tokens written into the provider cache on this request
   *  (Anthropic `cache_creation_input_tokens`). Subset of cacheMissTokens;
   *  absent when the provider does not report a read/write split. */
  cacheCreationTokens?: number;
}

/** 阶段 0 固定上下文分段估算（CJK-aware estimator，非 provider 实报）。
 *  分段互斥且来自实际发出的 messages：system 取 system 角色消息；其余五类
 *  从 user 消息里的注入块/任务上下文解析。总量与缓存读写以 usage 为准。 */
export interface FixedContextTokenBreakdown {
  /** system 角色消息（静态核心 + 尾区）。 */
  systemCore: number;
  /** `<project_conventions>` 块。 */
  conventions: number;
  /** 机器环境事实（静态环境行）。 */
  environment: number;
  /** `<session_memory>` / `<chat_memory>` 首轮注入块。 */
  memory: number;
  /** `<adaptive_context>` 策略块。 */
  adaptive: number;
  /** `<task_context>` 里扣除已归类块后的剩余任务上下文。 */
  taskContext: number;
  /** 分段均来自估算器；下游展示必须标明估计，不得冒充 provider usage。 */
  estimated: true;
}

/** 单发请求 token 构成（输入估算 + 实际用量 + 思考输出估算）。 */
export interface RequestTokenComposition {
  /** 本 run 第几发 THINK 请求（从 1 起）。 */
  requestIndex: number;
  /** 本 run 的轮次序号（与 RequestComposition 同时落盘，便于按任务/轮次关联）。 */
  turn?: number;
  /** 请求发出时刻（Date.now 毫秒），用于跨轮次统计间隔。 */
  timestamp?: number;
  /** 距上一发请求的秒数（同引擎/同宿主相邻请求）；缺前值时缺席。 */
  intervalSincePrevS?: number;
  systemTokens: number;
  toolSchemaTokens: number;
  historyTokens: number;
  toolResultTokens: number;
  reasoningTokens: number;
  estimatedInputTokens: number;
  fixedContext?: FixedContextTokenBreakdown;
  toolCount: number;
  messageCount: number;
  usage?: TokenUsage;
  /** 该发估算费用（USD），仅在 provider 有公开价目时写入。 */
  costUsd?: number;
  outputReasoningChars?: number;
  outputReasoningTokens?: number;
}

export interface LLMResponse {
  content: string;
  toolCalls?: ToolCall[];
  usage?: TokenUsage;
  thinkingBlocks?: AssistantThinkingBlock[];
}

export interface LLMAdapter {
  stream(
    messages: Message[],
    tools: ToolDefinition[],
    signal?: AbortSignal,
  ): AsyncGenerator<LLMChunk, void, void>;
  complete(messages: Message[], tools: ToolDefinition[], signal?: AbortSignal): Promise<LLMResponse>;
  /** 模型侧思考控制（2026-12-28）：引擎按回合阶段给本轮思考设一个只降不升
   *  的上限（reasoning_effort / anthropic thinking budget）。未实现此方法的
   *  适配器由引擎回落到字符硬顶兜底。 */
  setReasoningCeiling?(ceiling: ReasoningEffortSetting | undefined): void;
  /** 模型侧思考控制当前是否真的在生效：适配器未实现、用户显式关闭、
   *  或端点曾拒收 reasoning_effort 并撤参后返回 false（引擎据此启用字符兜底）。 */
  reasoningControlAvailable?(): boolean;
}

import type { WorkspaceSnapshotPort } from './workspaceSnapshot';
import type { TsDiagnostic } from './tsDiagnostics';

export interface ToolAdapter {
  execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
  /** `timeoutMs` lets a tool declare its own execution budget — the engine's
   * generic tool cap yields to it. Subagent delegations bracket a whole
   * nested agent loop, so they declare the budget their definition already
   * carries instead of being strangled by the generic cap. `interruptible:
   * false` (1c) exempts a tool from the pause grace-kill: after a pause it
   * drains to its natural end like the old pause semantics, for work that
   * must not be interrupted mid-write. */
  getMetadata(toolName: string): { sideEffects?: boolean; isWrite?: boolean; timeoutMs?: number; interruptible?: boolean } | undefined;
  getTools(): ToolDefinition[];
  /** 可选：经 discover_tools 激活并追加到工具清单尾部的 deferred 工具名
   *  （P1-2 前缀观测用；普通适配器/钉死清单不实现）。 */
  getActivatedDeferredNames?(): string[];
  getSnapshotPort?(): WorkspaceSnapshotPort | undefined;
  /** 可选：工作区级真实类型诊断（tsserver/pyright/go vet/cargo check）。质量门禁
   *  在验证失败时用它补充可定位的诊断，替代仅靠正则解析命令输出。 */
  diagnoseProject?(projectDir: string): Promise<TsDiagnostic[] | undefined>;
  /** 权限闸前预出卡（2026-11-16 bug1）：agent 类工具在过权限闸之前先亮
   *  「已受理、待批准」卡——同批多支委派的卡不再逐张跟着权限审批冒出来。
   *  可选方法：只有子代理编排器实现它，普通工具适配器不受影响。 */
  emitQueued?(toolCall: ToolCall): void;
  /** 预出卡的收口：权限被拒时把闸前卡结算为「用户没批」，不让它永远挂在
   *  待批准。与 emitQueued 成对出现。 */
  emitDenied?(toolCall: ToolCall, reason: string): void;
}

export type AgentStateType = 'THINK' | 'ACT' | 'OBSERVE' | 'VERIFY' | 'TERMINATE';

export interface BudgetSnapshot {
  turns: { used: number; max: number };
  tokens: { used: number; max: number };
  iterations: { used: number; max: number };
  toolCalls: { used: number; max: number };
  elapsed: number;
}

export interface BudgetConfig {
  maxTurns: number;
  maxTotalTokens: number;
  maxExecutionTime: number;
  warningThreshold: number;
  graceTurns: number;
  /**
   * Optional HARD caps. When omitted (0 / undefined) the soft limits above only
   * emit a warning and the run CONTINUES (elastic budget) — the agent is never
   * hard-stopped mid-task by a step / token / time limit. Set a hard cap only
   * where a deterministic ceiling is required (e.g. evaluations).
   */
  hardMaxTurns?: number;
  hardMaxTokens?: number;
  hardMaxTime?: number;
  /**
   * Ceiling for ONE LLM stream round to produce its FIRST chunk (any token /
   * reasoning delta / tool-call delta counts). A connection that accepts but
   * never streams is a queued or dead provider, not slow generation —
   * reasoning models emit reasoning_content deltas as they think, so real
   * work flips this clock within seconds. Default 90s — a long-idle follow-up
   * on a big project can sit silently for minutes while the provider re-prefills
   * a cold context, with nothing honest for the UI to show except "still
   * waiting"; a bounded ceiling feeds that case into the engine's
   * compact-and-retry rescue. Subagent budgets use the same 90s so a stalled
   * fan-out sibling fails fast instead of holding the batch as gray cards.
   */
  firstTokenTimeoutMs?: number;
}

export interface RunInput {
  sessionId: string;
  systemPrompt: string;
  userPrompt: string;
  images?: MessageImage[];
  budget: BudgetConfig;
  /** Optional persistence: when set, the engine saves a checkpoint on
   * Completed/Interrupted so a re-run of the same sub-task (stable sessionId)
   * can continue instead of starting fresh. Used by SubagentOrchestrator. */
  stateStore?: IStateStore;
}

export interface RunContinueInput {
  sessionId: string;
  newUserPrompt: string;
  images?: MessageImage[];
  messages: Message[];
  budget: BudgetConfig;
  /** Host-generated follow-up (auto-continue "继续", delivery fix rounds): the
   *  entry user message then carries `internal`, so the persisted transcript —
   *  which stores the ENGINE's turn segment, not the host's copy — never
   *  replays the nudge as a user bubble. */
  userInternal?: boolean;
}

export type VerificationStatus = 'passed' | 'failed' | 'incomplete' | 'not_run';

export interface VerificationEvidence {
  id: string;
  checkName: string;
  status: VerificationStatus;
  summary: string;
  command?: string;
  exitCode?: number;
  durationMs?: number;
  output?: string;
  source: 'engine' | 'command' | 'quality_gate';
  timestamp: number;
}

export interface VerificationSummary {
  status: VerificationStatus;
  evidence: VerificationEvidence[];
}

/** E0.3 — engine phases that may select their own LLM adapter. THINK is the
 * main reasoning stream; HANDOVER is the policy-stop wrap-up round (never
 * streams to the user, so it is cheap-model-friendly); REFLECT is reserved
 * for the post-turn lesson reflector (E1.1), which runs outside the loop.
 * VERIFY routes through ctx.verifier, not an adapter. */
export type EngineLlmPhase = 'THINK' | 'HANDOVER' | 'REFLECT';

export interface ReactiveCompactionOutcome {
  messages: Message[];
  /** 是否真做了压缩/摘要/驱逐（no-op 排期返回的新数组不算换代）。 */
  compacted?: boolean;
  summarized?: boolean;
  evictedMessages?: number;
  reclaimedTokens?: number;
  estimatedTokens?: number;
  /** 压缩前后窗口估算净变化（可负）；用于与摘要成本对账。 */
  netSavedTokens?: number;
}

/** 9.1 — the minimal surface the engine needs for compaction. Two call sites:
 *  PROACTIVE (before every send: `needsCompaction` is a cheap, LLM-free
 *  pressure check, then `compact` with `soft` sheds to a target below the
 *  trigger) and REACTIVE (a provider context-length rejection means our
 *  pre-flight estimate was wrong, so the engine asks for an aggressive
 *  recompaction and retries the round).
 *  ContextEngine satisfies this structurally; declared as an interface here so
 *  shared/types never has to import from harness/. */
export interface ReactiveContextCompactor {
  compact(
    messages: Message[],
    options?: {
      force?: boolean;
      aggressive?: boolean;
      skipSummary?: boolean;
      soft?: { trigger: number; target: number };
      /** 同一水位用绝对量（provider 单位）表达：排期器按硬线（max −
       *  hardMarginTokens）而不是固定分数判，折回比例会丢掉那个决定。
       *  给了它就优先于 `soft`。 */
      softTokens?: { trigger: number; target: number };
      /** 绝对回收目标（provider token 单位）：首块超时救援要求把这一发的
       *  载荷压到这么多 token，而不是窗口的固定比例——大窗口上比例目标会
       *  比当前载荷还大，救援就原地空转了。可选。 */
      shrinkToTokens?: number;
    },
  ): Promise<ReactiveCompactionOutcome>;
  /** Cheap pre-send pressure check (text estimation only, never an LLM call):
   *  true when the estimated wire payload is above the compactor's own soft
   *  trigger. Optional — stubs in tests omit it, and a compactor without it
   *  simply never runs proactively. */
  needsCompaction?(messages: Message[]): boolean;
  /** Proactive soft compaction before a send (shed to the compactor's target
   *  line). Separate from `compact` so the engine does not need to know the
   *  trigger/target ratios, and so the host can swap policies without touching
   *  the engine. Optional alongside `needsCompaction`.
   *
   *  2026-12-03：排期器已经为这一发算过决定时一并传进来，执行器就不再
   *  用硬编码的 85/70 重算一遍——小窗口里硬线（max − hardMarginTokens）会
   *  先于 85% 命中，执行器自己折算会把那个决定丢掉。 */
  compactBeforeSend?(messages: Message[], schedule?: CompactionSchedule): Promise<ReactiveCompactionOutcome>;
  /** 输入窗口（provider token 单位）。阶段 4 的旧大输出头尾裁剪要按「过半
   *  窗口」判水位；没有窗口知识的 compactor（测试桩/计数窗口）返回 undefined，
   *  引擎就跳过裁剪。 */
  inputWindowTokens?(): number | undefined;
  /** Provider usage feedback: the response's own prompt-token count, so the
   *  compactor can calibrate its text estimate against the provider's
   *  tokenizer/template instead of trusting the heuristic forever. Optional —
   *  a compactor without it simply never calibrates. */
  observePromptUsage?(promptTokens: number | undefined, messages: Message[]): void;
  /** 缓存窗口观测（2026-12 A-P2）：**一次请求聚合后**的 usage。
   *
   * 为什么要求调用方先聚合：Anthropic 把 cache read/write 拆在 message_start
   * 与 message_delta 两帧，逐 chunk 喂会把一次请求记成两次，连续命中与冷却
   * 计时都会翻倍。可选——stubs 没有它就退回只用 observePromptUsage 的旧口径。 */
  observeRequestUsage?(
    usage: TokenUsage,
    messages: Message[],
    meta?: { provider?: string; model?: string },
  ): void;
  /** 发送前缓存窗口排期（A-P2）：这一发要不要压、压到哪里。
   *
   *  'defer' 表示缓存还热，先不改写前缀（披露行由调用方递给模型）；'none'
   *  表示未到软线；'compact-now' 是**这一发就压**的唯一口径——它不一定等价
   *  于 85%（小窗口里绝对硬线先到），所以调用方不再用 needsCompaction 重算
   *  一遍。可选——没有它的 compactor 仍走 needsCompaction 的旧路径。 */
  suggestCompaction?(
    messages: Message[],
    opts?: { force?: boolean; staleWrite?: boolean },
  ): CompactionSchedule;
  /** 引擎已在回合内递过缓存窗口事实，清掉本会话的跨回合信箱（A-P2 补，
   *  2026-12-02）。键由 compactor 自己持有——引擎不需要知道会话 id。
   *  可选：旧 stub 没有它就保持单槽旧行为。 */
  clearCacheWindowDisclosure?(): void;
  /** Provider-taught budget correction (2026-10-29 会话楔死修复): when a
   *  rejection body names the REAL input limit ("maximum context length is X"),
   *  the engine pushes it into the compactor so every later trim — preflight
   *  and reactive — works against the provider's truth instead of the
   *  advertised window. Optional: stubs in tests omit it. */
  configureBudget?(maxTokens: number): void;
  /** 预填充守卫（2026-12-22）：一次成功请求的首块延迟；慢且载荷大时压低
   *  会话的有效窗口。可选——没有它的 compactor 只按 provider 窗口排线。 */
  observeFirstTokenLatency?(latencyMs: number, promptTokens?: number): void;
  /** 首块等满超时：学出「这条载荷的一半」作为新的有效窗口上限，返回学到的
   *  上限（undefined = 没有可学的数）。可选。 */
  notePrefillStall?(promptTokens: number): number | undefined;
}

/**
 * 跨回合成功命令复用端口（2026-12-06 第 3 步）：会话级状态归宿主，引擎按批次
 * 判定命中与换代后调用。缺省（不接）= 只有同回合短路，行为与从前一致。
 * key 为 `callKey(toolName, argsJson)`——两端必须算同一个 key。
 */
export interface CommandReusePort {
  /** 同代命中返回可复用正文（并记一次命中）；过期/未命中返回 undefined。
   *  source 只用于观测：子 agent 一旦继承父账本，命中发生在其引擎里，宿主
   *  看不到那条 ToolResult，只能由账本按来源分开计数。 */
  lookup(key: string, source?: 'main' | 'subagent'): string | undefined;
  /** 记录一条真实成功输出（当前代）。同 key 覆盖。 */
  record(key: string, text: string): void;
  /** 世界已变：代 +1，旧代条目一律不再命中。 */
  bumpWorld(): void;
  /** 定向作废：只丢弃满足条件的条目，推进世界代之外的另一条口子（校验脚本
   *  改写时不用把产品代码的读/命令缓存一并清掉）。缺席 = 旧端口，调用方退回
   *  bumpWorld。 */
  invalidateWhere?(predicate: (key: string, text: string) => boolean): void;
  /** 命中计数（按调用方来源分开）：宿主据此把委派路径的命中单独记一笔。
   *  缺席 = 旧端口实现，宿主退回自己的计数。 */
  hits?(): { main: number; subagent: number };
  /** 这个账本替哪一类调用作证（2026-12-13）：读复用默认开、命令复用灰度，
   *  两者共用一份账与同一个世界代，但开关不同。缺席按旧端口处理：只为
   *  命令作证、不给读作证。 */
  enabledFor?(surface: 'command' | 'read'): boolean;
}

export interface EngineContext {
  llm: LLMAdapter;
  /** E0.3 — per-phase adapter override. Return the adapter for a phase, or
   * undefined to fall back to `llm`. Absent ⇒ every phase uses `llm` and the
   * engine is byte-identical to the single-adapter behavior. The reflector
   * (E1.1) reads REFLECT to reach its cheap model. */
  llmFor?: (phase: EngineLlmPhase) => LLMAdapter | undefined;
  /** Mid-run steering (插话重构): user messages typed while the turn was busy
   *  inside a tool round. The engine drains this queue at each THINK boundary
   *  — the one point where appending keeps the message protocol clean (every
   *  tool result is already in; a user turn must never sit between an
   *  assistant tool_call and its result) — and reconciles it in the very next
   *  reasoning round. Return-and-clear; absent ⇒ no steering channel.
   *  1a 定向投递（对话智能升格）: the caller identifies itself — a subagent
   *  engine's ctx is wrapped by the orchestrator with its branch identity, a
   *  bare call is the parent engine. The host closure filters the queue by
   *  recipient so a user remark addressed at one branch reaches THAT branch
   *  (and only it) while broadcast remarks reach everyone working. */
  takeSteerMessages?: (recipient?: import('./steerTargeting').SteerRecipient) => Message[] | Promise<Message[]>;
  /** 1c 暂停真即时 — how long an in-flight tool keeps running after a pause
   *  before the abort is forwarded to it (default PAUSE_TOOL_GRACE_MS).
   *  Injectable so tests can exercise the grace state machine in milliseconds. */
  pauseToolGraceMs?: number;
  /** 1c 升级硬停 — second-channel signal the host can abort to SKIP the
   *  remaining pause grace and kill in-flight tools immediately (still
   *  carrying the pause reason, so accounting stays "paused"). The primary
   *  ctx.signal is already aborted by then and per spec a second abort() on
   *  it is a no-op — this channel is what makes Esc-twice = hard stop real. */
  hardStopSignal?: AbortSignal;
  /** Host-owned actions for this round (代执行回合, 2026-09-22): when this
   *  returns calls at a THINK boundary, the engine skips the model call for
   *  that round and dispatches these calls through the NORMAL ACT pipeline —
   *  ToolStarted events, runBatch, ToolResult, transcript pairing. The point
   *  of the seam: a mid-run insertion that must execute (e.g. a scope
   *  addition while parallel delegations are in flight) becomes an ordinary
   *  delegation round, so cards/trace/persistence render natively and the
   *  ordering guarantee is structural — the model is first consulted only
   *  AFTER the addition's result is already in its transcript. Absent or
   *  empty ⇒ the model is consulted normally. */
  takeSyntheticToolCalls?: () => ToolCall[] | Promise<ToolCall[]>;
  /** 委派起飞闸（2026-09-26 用户实测）：插话落在委派发生之前时，取消型
   *  插话找不到可停的支——点名路（abortBranch）无支可点，折入路只守汇报
   *  步、不守还没出生的支。宿主在每批工具调用起飞前拿到整批调用（完整候
   *  选集——区分词匹配器看到全部兄弟任务书，绝不会单支误杀），返回要拦下
   *  的 callId 与原因；协调器给这些调用直接发「用户已取消」的合成结果，
   *  分支根本不出生。Absent ⇒ 无闸（CLI / 子代理引擎照旧）。
   *  在飞支的停（2026-10-10 起）不走这里——指认归裁决器（模型判断、宿主
   *  执行），挂号簿只剩出生前取消一个消费者。 */
  gateDelegations?: (calls: ToolCall[]) => Promise<Array<{ callId: string; reason: string; kind?: 'cancelled-before-dispatch' }>>;
  /**
   * Live subagent interior activity as FIRST-CLASS engine events (2026-09-19).
   * CodingAgent maps the orchestrator's progress-sink callbacks onto this
   * feed; during each tool-execution batch the engine subscribes a reader and
   * re-emits everything as `SubagentActivity` events, namespaced by the
   * delegation toolCallId (`callId`). GUI/CLI/evals therefore see what each
   * parallel subagent is doing without the ephemeral side channel. Absent ⇒
   * no subagent events (CLI, nested subagent runs) — behavior unchanged.
   */
  subagentEvents?: { subscribe(): AsyncQueueLike<SubagentActivityEvent> };
  tools?: ToolAdapter;
  toolsDefs: ToolDefinition[];
  /** 9.1 reactive compaction — when set, a provider rejection worded as a
   *  context-length overflow triggers an in-loop AGGRESSIVE recompaction and a
   *  retry of the same THINK round instead of wedging the session: the
   *  request the pre-flight trim believed fit did not, so the only recovery is
   *  to compact harder (below the budget) and try again. Bounded; once the
   *  attempts are spent the failure ladder takes over exactly as before.
   *  Absent ⇒ unchanged behavior. */
  contextEngine?: ReactiveContextCompactor;
  /** Recompute the LLM-visible tool list before each THINK iteration so
   * dynamically connected MCP servers become usable without restarting the turn. */
  toolsDefsProvider?: () => ToolDefinition[];
  /** 用户这一轮的原话（未装配上下文块）。阶段 3 落定核查按它判「是不是动手
   *  类请求」——装配后的 userPrompt 里混着记忆/语言/工作流指令，拿它判定会
   *  把纯问答误判成施工（2026-12-11 CLI 冒烟判例：turn 4 重复作答）。 */
  userRequestText?: string;
  verifier?: { evaluate(params: { output: string; context: Message[] }): Promise<{ passed: boolean; feedback?: string; evidence?: VerificationEvidence[] }> };
  budget: BudgetConfig;
  /** 阶段 0 观测：provider id 用于逐请求费用估算（未知供应商不写 costUsd）。 */
  provider?: string;
  /** 阶段 0 观测：上一发请求的发出时刻（毫秒）。宿主跨引擎实例续传，
   *  让新回合第一发的 intervalSincePrevS 仍有前值；缺省按无前值处理。 */
  previousRequestAt?: number;
  signal?: AbortSignal;
  hooks?: HookRouter;
  /** User hooks (hooks.json) run around tool calls — see userHookRunner.ts.
   * Hooks run only when BOTH fields are set: a renderer (no process spawn)
   * omits the runner and the coordinator skips every hook. */
  userHooks?: UserHooksConfig;
  userHookRunner?: UserHookRunner;
  failurePolicy?: FailurePolicy;
  /** GUI-supplied "is the task actually done?" check, consulted once the THINK
   *  round produced no tool calls and VERIFY passed — just before TERMINATE.
   *  Return a directive string to inject an internal user message and re-enter
   *  THINK (the model prematurely stopped calling tools); return false to end
   *  the turn normally. CLI omits it, keeping its behavior unchanged. */
  continueGuard?: (args: { content: string; turnCount: number; guardContinues: number }) => string | false;
  lockManager?: LockManager;
  /** Nesting depth of the current run: 0 = top-level parent, 1 = a subagent
   * spawned by the parent, etc. Set by SubagentOrchestrator; used to enforce
   * a recursion budget (see maxDepth). */
  depth?: number;
  /** Hard cap on nested delegation depth (default 1 = single-level). When
   * depth would exceed maxDepth, the orchestrator refuses to spawn. */
  maxDepth?: number;
  /** P3-3 — cap on concurrently in-flight READ tool calls inside one
   * execution pool (default DEFAULT_MAX_READ_CONCURRENCY). A batch of N
   * independent delegations would otherwise start N sub-engines and N LLM
   * streams at once; beyond the cap, reads queue (never reject) and start
   * as earlier ones settle. Writes are unaffected — they already serialize
   * after reads. Injectable so tests can exercise the bound in milliseconds.
   * Absent or <= 0 ⇒ the default. */
  maxReadConcurrency?: number;
  /** 下层约定按「真读到文件」注入（2026-11-15）：宿主收到本批工具调用读过
   *  的文件路径（read_file / edit_file 的 path 参数，原样未解析），交回这些
   *  路径所在目录链上的 AGENTS.md/CLAUDE.md（外层先、内层后）。引擎在工具结
   *  果配平之后把它们作为内部 user 消息插进转录，模型下一轮就带着该目录的
   *  规矩。宿主自己管会话级去重（同一个源只值一次 token）。Absent ⇒ 旧行为，
   *  下层规则只能靠请求文本里的路径提前带进来。 */
  workspaceConventions?: (
    paths: string[],
  ) => Promise<{ source: string; text: string }[]>;
  /** 工作区根（可选）：验证脚本落点判定用——工作区本身落在临时目录时（判例的
   *  `/private/tmp/we`），工作区内的验证脚本仍算可复现，不算临时脚本。 */
  workspaceDir?: string;
  /** 本轮装配时已经跟着请求文本并入 system prompt 的下层约定源（与
   *  workspaceConventions 同一个 source 口径）。引擎把它们从注入里剔掉：
   *  同一份规则一轮只付一次 token，靠两条口子各说一遍等于白花钱。
   *  函数而不是数组：一个 agent 实例活过多轮，装配点每轮都在变。 */
  conventionsPreloaded?: () => string[];
  /** 会话级「已写进转录」的约定源：引擎曾在某一轮把它作为内部消息注入，
   *  消息从此留在对话历史里。跨轮复用同一个 Set，这样同一份规则在长会话里
   *  不会被再次注入。只放“进了转录”的源；仅在某轮 system prompt 里出现过
   *  的预加载源不在这里——prompt 每轮重建，一旦某轮没再带上，下一轮读到
   *  文件时仍需要把规则补进转录。 */
  conventionsDelivered?: Set<string>;
  /** 跨回合命令复用（见 CommandReusePort）：宿主会话级状态，灰度开关在宿主
   *  侧（PURE_CROSS_TURN_DEDUPE=1）。缺席 = 只做同回合短路。 */
  commandReuse?: CommandReusePort;
  /** 生产侧并行提醒的回合中途拉取（2026-11-18 run4 判例）：工程构建是单个
   *  send 内的长回合，envFacts 只在 send 装配时生效——中途处方必须走引擎的
   *  内部消息缝。宿主按回合账（write_file 体量过阈+零委派）决定给不给，
   *  每次工具配平点拉一次；返回空串＝无事。引擎把非空文本作为 internal
   *  user 消息插进转录，模型下一轮带着它。 */
  pullTurnParallelNudge?: () => string;
  /** 这次工具调用是不是一次委派（2026-11-23 收口）：并行提醒的回合账现在
   *  由引擎统一记（write_file 体量 + 是否已委派），宿主只回答这一件事——
   *  GUI 传自己的 subagentNames，CLI 传注册表里的角色名。不设 ⇒ 引擎只按体量
   *  记账，不会误以为「已委派」。 */
  isDelegationCall?: (toolName: string) => boolean;
  /** 文件级写所有权的执行者身份（2026-11-23）：宿主不设 = 'main'；子代理
   *  引擎设成自己的 agentId、书写角色名。同一路径换人盲写会被拒，读过对方
   *  那一版再覆盖则允许并披露（见 engine/FileWriteOwnership.ts）。 */
  writeOwner?: string;
  writeOwnerLabel?: string;
  /** 后台委派端口（2026-11-18 档二）。设置后：每个工具配平点取走已结算的
   *  后台支结果（作为内部消息 + ToolResult 事件送达），模型给最终答复时还有
   *  支在飞则先等收齐再重入 THINK——「回合不能带着自己派出去的支收尾」是
   *  物理不变量，不是教学。不设 ⇒ 旧行为（委派一律同步占住批次）。 */
  detachedBranches?: DetachedBranchPort;
  /** 在飞支账本（2026-12 B3.1）：宿主给出的「此刻有哪些支」事实渲染。
   *  与 user turn 的 envFacts 同一份来源，区别是引擎在它自己向模型陈述现状的
   *  内部指令里（当前是 HANDOVER）引用——收尾总结在支还在飞时不能写成做完。
   *  无在飞支时返回空串；不设 = 不注入（旧行为）。 */
  liveBranchFacts?: () => string;
}

export interface LockManager {
  acquireRead(path: string, signal?: AbortSignal): Promise<void>;
  acquireWrite(path: string, signal?: AbortSignal): Promise<void>;
  release(path: string): void;
}

// ── HookRouter types ──

export type HookEventType =
  | 'before_think'
  | 'after_think'
  | 'before_act'
  | 'after_act'
  | 'before_verify'
  | 'after_verify'
  | 'on_budget_warning';

export interface HookResult {
  action: 'continue' | 'abort' | 'modify' | 'retry';
  reason?: string;
  hint?: string;
  modifiedMessages?: Message[];
}

export type HookEventHandler = (
  event: HookEventType,
  context: { messages: Message[]; turnCount: number; phase: AgentStateType },
) => Promise<HookResult> | HookResult;

export interface HookRouter {
  register(hookType: HookEventType, handler: HookEventHandler): void;
  dispatch(hookType: HookEventType, ctx: { messages: Message[]; turnCount: number; phase: AgentStateType }): Promise<HookResult[]>;
}

// ── FailurePolicy types ──

export interface FailureRecord {
  type: 'verify_failure' | 'tool_error' | 'llm_error';
  message: string;
  turnNumber: number;
  toolName?: string;
  /** 四问题②（2026-10-12）——同一调用的 args 原文，transient 豁免的比对
   *  材料：此前豁免只按 toolName 匹配，同工具任意一次成功就洗掉全部失败
   *  教训（write_file 权限失败的「勿重试」被写别的文件的成功抵消）。缺席
   *  时豁免退回旧口径（保守，不漏真 transient）。 */
  callArgs?: string;
  /** 四期 4a 部分成功轮口径——该失败发生的那一轮里还有别的工具真成功
   *  过。轮里有成功就证明基础设施活着：这类失败只喂重复/类环检测器（同
   *  一调用跨轮硬试仍是死路），不喂通用 count 阶梯（2 条互不相干的失败
   *  不该顶着「4 连败」的假象升级）。缺省 = 纯失败轮。 */
  roundHadSuccess?: boolean;
}

export type FailureAction =
  | { kind: 'retry'; hint: string }
  | { kind: 'reflect'; hint: string }
  | { kind: 'degrade'; reason: string; /** 四期 4a 强制 skip：引擎把该失败
      * 的同工具同参调用拉入本轮黑名单，再收到就拒绝执行（确定性自救），
      * 拒绝结果不入失败账。 */ quarantineLastCall?: boolean }
  | { kind: 'stop'; reason: string };

export interface FailurePolicy {
  decide(failures: FailureRecord[]): FailureAction;
}

/** E1.2 — one cross-session failure record, aggregated per (tool, error class). */
export interface FailureHistoryEntry {
  /** How many past-session memories recorded this tool failing with this class. */
  count: number;
  /** The first recorded lesson text (empty when none). */
  lesson: string;
}

/** E1.2 — synchronous snapshot of cross-session failure experience. Loaded
 * ONCE per session from the memory store (a list query, not per-decision),
 * so FailurePolicy.decide() keeps its synchronous signature and the policy
 * core stays stateless and testable. */
export interface FailureHistory {
  lookup(toolName: string | undefined, errorClass: string): FailureHistoryEntry;
}

export interface AgentResult {
  finalOutput?: string;
  isComplete: boolean;
  interrupted: boolean;
  turnCount: number;
  messages: Message[];
  verification?: VerificationSummary;
}

// ── v0.4: Persistence types ──

export interface Checkpoint {
  version: number;
  label: string;
  state: AgentLoopState;
  /** 第 3 期刀 4（子代理 checkpoint 专用）：这支累计跑过几轮（1 起）。
   *  可选——旧档无此字段，读侧视作已跑 1 次。父 Harness 的 checkpoint
   *  不写它。 */
  runCount?: number;
  createdAt: number;
}

export interface AgentLoopState {
  messages: Message[];
  turnCount: number;
}

export interface IStateStore {
  loadSession(sessionId: string): { state: AgentLoopState; checkpoints: Checkpoint[] } | null;
  saveCheckpoint(sessionId: string, checkpoint: Checkpoint): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
}

// ── v0.10: Cross-session long-term memory (Adapter Layer 设计文档 §12) ──

export type MemoryType =
  | 'user_preference'
  | 'error_pattern'
  | 'successful_pattern'
  | 'project_convention'
  | 'procedure'
  | 'tool_preference';

export interface MemoryLesson {
  symptom: string;
  rootCause: string;
  recoveryPath: string;
  verification: string;
  avoidNextTime: string;
  tools?: string[];
  /** E1.1 反思器：lesson 引用的本轮工具调用哈希（证据目录内的 id）。
   *  模板 lesson 不写；反思 lesson 拿不出有效证据时 confidence 强制 low。 */
  evidence?: string[];
}

// ── v1.5 智能进化记忆（Adapter Layer 设计文档 §12.8）──
// 健康分从单一时间衰减扩展为多维（时间 × 可信度 × 使用频率 × 进化状态），
// 生命周期为 活跃 → 降级 → 休眠 → 删除，新策略可取代旧策略。纯规则实现见
// src/adapter/memory/evolution.ts。

export type MemoryLifecycle = 'active' | 'degraded' | 'dormant';

export interface MemoryEntry {
  id: string;
  type: MemoryType;
  content: string;
  timestamp: number;
  sessionId: string;
  projectPath: string; // 记忆按项目隔离
  /** 平台维度（tool_preference 专用，也兼容其他类型）：process.platform 风格
   *  （darwin / win32 / linux / unknown）。注入时按当前平台过滤，保证"在
   *  本平台验证过好用的工具"只在本平台被优先。 */
  platform?: string;
  /** 综合健康分（1.0 = 新/最有用，0.0 = 已遗忘）。由 evolution.ts 从
   *  时间 × 可信度 × 使用频率 × 进化状态多维计算，decay() 定期重算。 */
  decayScore?: number;
  /** 进化生命周期：active（活跃）→ degraded（降级）→ dormant（休眠，不进检索）→ 删除。 */
  lifecycle?: MemoryLifecycle;
  /** 使用频率：被 search() 命中并注入提示词的次数（每次检索 +1）。 */
  hitCount?: number;
  /** 最近一次被检索的时间（与 hitCount 共同构成使用频率/新鲜度维度）。 */
  lastUsedAt?: number;
  /** 被哪条新记忆取代（进化：新策略替代旧策略后，旧条目打此标记加速降级）。 */
  supersededBy?: string;
  lesson?: MemoryLesson;
  dedupeKey?: string;
  /** E1.1 防幻觉纪律：反思器产出的可信度。'low' = 根因没有本轮证据支撑，
   *  注入端（Harness.composeMemoryPrompt）默认跳过，evolution 健康分减半。 */
  confidence?: 'high' | 'low';
}

export interface MemorySearchOptions {
  type?: MemoryType;
  k?: number; // 返回条数，默认 5
  projectPath?: string; // 限定项目，默认当前项目
  /** 只返回匹配该平台的条目（tool_preference 按平台隔离用）。 */
  platform?: string;
}

/**
 * 机器级全局作用域哨兵：作为 tool_preference 条目的 projectPath 存储，表示该
 * 记忆不归属任何项目（"这台机器上什么工具能用/想用"，任何项目都成立）。
 * 机器级条目独立存储（FS：独立 hash 目录；localStorage：独立 projectPath），
 * 常驻注入时读取此作用域，保证跨项目可见。
 */
export const GLOBAL_MEMORY_SCOPE = '__machine__';

export interface MemoryListOptions {
  /** 限定项目；缺省 = store 默认范围（FS：默认项目；localStorage：全部）。 */
  projectPath?: string;
  /** 只返回该类型的条目。 */
  type?: MemoryType;
  /** 只返回匹配该平台（platform 字段）的条目。 */
  platform?: string;
  /** 只返回未休眠（健康分 > dormantMax）的条目 —— 机器级常驻注入用。 */
  activeOnly?: boolean;
}

export interface IMemoryStore {
  /** 写入一条记忆（Engine/Harness 在关键事件时调用） */
  add(entry: Omit<MemoryEntry, 'id'>): Promise<string>;

  /** 检索相关记忆（Harness 会话开始时注入 <session_memory>） */
  search(query: string, opts?: MemorySearchOptions): Promise<MemoryEntry[]>;

  /** 枚举记忆（GUI 记忆面板、机器级常驻注入用）。无查询语义、不记录命中。 */
  list(opts?: MemoryListOptions): MemoryEntry[];

  /** 按会话批量清理 */
  forget(sessionId: string): Promise<void>;

  /** 按 id 删除单条记忆（GUI 记忆面板的逐条删除）。返回是否真的删除了。 */
  removeById(id: string): Promise<boolean>;

  /** 衰减旧记忆：将闲置超过 olderThan 的记忆按多维健康分重算，逐级降级，
   *  跌穿删除线或休眠超宽限期即删除（见 evolution.ts） */
  decay(olderThan: number): Promise<void>;

  /** 记录检索命中：被 search() 返回的记忆 hitCount+1、lastUsedAt 刷新 ——
   *  使用频率维度的信号。实现须廉价持久化（FS：内存缓存、decay 时落盘；
   *  localStorage：直接写回）。 */
  recordHits(entries: MemoryEntry[]): Promise<void>;

  /** P0 棘轮 — 按 id 批量淘汰（planEviction 决定名单，store 只管执行）。
   *  可选：未实现的 store（第三方实现/测试桩）让棘轮本轮跳过，绝不报错。
   *  返回实际删除条数。 */
  prune?(ids: string[]): Promise<number>;
}

// EngineEvent union

/** The reader the engine pulls subagent events from during a tool batch
 * (shared/asyncQueue.ts AsyncQueue conforms; spelled as an interface so
 * shared/types.ts does not import the implementation). */
export interface AsyncQueueLike<T> extends AsyncIterableIterator<T> {
  drainAvailable(): T[];
  close(): void;
}

/** One subagent interior event riding the ENGINE event stream (first-class,
 * persisted-adjacent, consumed by GUI/CLI/evals alike). `callId` is the
 * delegation tool call that spawned the subagent — the namespace key that
 * maps events back to the right transcript card. Lean on purpose: the rich
 * activity-panel model stays in coding-agent/SubagentOrchestrator. */
export interface SubagentActivityEvent {
  /** Delegation toolCallId that spawned this subagent. */
  callId: string;
  /** Short quotable run id (ag-xxxxxxxx) shown on cards and error lines —
   *  the locator when one specific run needs to be found or reported. */
  agentId?: string;
  agentName: string;
  agentRole?: string;
  /** 第 2 期第四刀：分支级事件是一等的——branch_aborted（用户叫停，含整树
   *  取消）、branch_resumed（同参重派命中 checkpoint 续跑）、branch_retrying
   *  （子代理内部自愈重试，不迁移状态、不惊动父）。它们进活动面板与 turnTimings
   *  的分支账，不再只是从 lifecycle 推出来的影子。 */
  kind: 'start' | 'state' | 'tool' | 'done' | 'error' | 'paused' | 'cancelled' | 'steered' | 'waiting' | 'branch_aborted' | 'branch_resumed' | 'branch_retrying';
  state?: string;
  /** The tool the subagent invoked (kind 'tool'). */
  toolName?: string;
  toolState?: 'running' | 'completed';
  toolArgsHint?: string;
  lifecycle?: string;
  success?: boolean;
  error?: string;
  /** Truncated delegated ask (args.prompt/task/…) for context on the line. */
  summary?: string;
  durationMs?: number;
  tokensUsed?: number;
  /** 分支级继续（第 2 期第三刀）：本次委派命中了上一条 checkpoint = 续跑
   *  而非从头跑。血缘/续跑徽标随事件走（onStart/onDone 均带）。 */
  resumed?: boolean;
  /** 第 3 期刀 4：血缘号——这支累计跑过几轮（1 起），随 checkpoint 落盘。
   *  trace 行「第 N 次续跑」= runCount - 1。 */
  runCount?: number;
  /** branch_aborted 的结局：'stopped'（点名停掉/整树取消）或 'paused'
   *  （收掉一项先暂停）。用户的决定不是失败——账上要分得清。 */
  outcome?: 'paused' | 'stopped';
  /** branch_retrying：这是第几次自愈重试（1 起）。 */
  attempt?: number;
  /** branch_retrying 的原因（失败摘要，供面板/turn 账读）。 */
  cause?: string;
}

export type EngineEvent =
  | { type: 'TokenDelta'; payload: { content: string; stateId: string; isToolCall: boolean; toolCallBuffer?: string; toolCallName?: string; toolCallId?: string }; timestamp: number }
  | { type: 'ToolStarted'; payload: { toolName: string; toolCallId: string; toolCallArgs?: string }; timestamp: number }
  // Reasoning/chain-of-thought deltas, surfaced so the GUI can render a live
  // "thinking" card (animation while collapsed, streaming text when expanded).
  | { type: 'ReasoningDelta'; payload: { content: string; stateId: string }; timestamp: number }
  | { type: 'StateChange'; payload: { from: AgentStateType; to: AgentStateType; stateId: string; reason?: string }; timestamp: number }
  // 结构化模型通知（2026-12-08 P2）：这条结果附带的通知（如 [reuse]）以结构
  // 传递，界面按 tag/字段渲染人话译文，不再逐行扫描正文猜通知。payload.result
  // 已被去掉这些通知原文，正文保持工具真实输出。
  | { type: 'ToolResult'; payload: { toolName: string; result: ToolResult; duration: number; toolCallId: string; /** 后台委派结算送达（2026-11-18 档二）：同 toolCallId 的委派卡从「后台运行中」结算成真结果，不是新执行（不新开卡、不进失败账/去重游标）。 */ backgroundSettle?: true; /** 同参重派收执的 callId：宿主把那些卡一并结算（产出仍是同一份，不再新开卡）。 */ aliasToolCallIds?: string[]; notes?: ModelNote[] }; timestamp: number }
  // 不属于某条工具结果的模型通知：当前唯一生产者是 [parallel] 拆分提醒；
  // [write] / [reuse] 随 ToolResult.notes 走，不进这个事件（审计 §八补强）。
  // ModelNote.audience 是预留字段（目前生产者全用默认 'user'）；界面按它决定
  // 是否渲染，跟做率计数也必须先看它，别把纯模型私语算成一次投递。
  | { type: 'ModelNote'; payload: { note: ModelNote; toolCallId?: string }; timestamp: number }
  // 回合中途检查点（2026-11-09 强杀丢会话判例）：工具结果配平进消息账后
  // 发出，payload 是引擎侧此刻的完整会话消息（浅拷贝，含本轮已配对的
  // assistant/tool 行）。GUI 据此节流落盘中间态——强杀最多丢最后一个工具
  // 结果之后的进度，不再丢整回合的产物。
  | { type: 'TurnCheckpoint'; payload: { messages: Message[] }; timestamp: number }
  | { type: 'YieldControl'; payload: { turnNumber: number; budget: BudgetSnapshot }; timestamp: number }
  // v0.10 §12.3 — surfaced so the Harness can persist error_pattern memories:
  // the engine calls FailurePolicy.decide() at every failure point and yields
  // the resulting action here. kind 'stop' → write error_pattern immediately;
  // kind 'retry' → Harness remembers the failure, writes error_pattern once
  // the session completes successfully ("retry 且最终成功").
  | { type: 'FailurePolicyDecision'; payload: { action: FailureAction; failure: FailureRecord; turnNumber: number }; timestamp: number }
  | { type: 'BudgetWarning'; payload: { exhausted: boolean; reason: string; remaining: { turns: number; tokens: number; time: number }; gracePeriodEnds: number }; timestamp: number }
  // Mid-run steering (插话重构): user messages queued while tools were running
  // were appended at the THINK boundary and ride into the next reasoning
  // round. Observability only — the user's words themselves render via the
  // chat surface; this event lets tests and observers pin down the round
  // where steering took effect.
  | { type: 'SteerInjected'; payload: { count: number; turnNumber: number }; timestamp: number }
  // 9.1 reactive compaction: the provider rejected the request as too long
  // even though the pre-flight estimator said it fit. The engine compacted
  // harder and is retrying the round. `stage: 'start'` is emitted BEFORE the
  // compaction begins — the L2 summary is a full non-streaming LLM call
  // (60s cap), and without the start signal that window reads as a stall.
  // `attempt: 0` is the engine's PROACTIVE pre-send pass (no provider
  // rejection involved); 1..N are the reactive retries. Observability only —
  // the compaction itself is transparent to the user.
  | { type: 'ContextCompactRetry'; payload: { stage?: 'start' | 'done'; attempt: number; evictedMessages: number; reclaimedTokens: number; estimatedTokens: number; /** 压缩前后窗口估算净变化（token，可负）；done 事件填，用于与摘要成本同账。 */ netSavedTokens?: number; /** 触发原因（cache-cold / hard-budget / stale-write / provider-rejected / timeout-salvage…），落 stats.json 与 turn_settled 供校准水位。 */ reason?: string }; timestamp: number }
  // Wire-layer lifecycle (retries / backoff / route failover) forwarded from
  // the transport so a long silent connect window can be labeled honestly
  // ("连接不太顺，正在重试…") instead of reading as a frozen model.
  | { type: 'TransportStatus'; payload: { stage: 'retrying' | 'connected' | 'failover'; attempt?: number; maxAttempts?: number; waitMs?: number; afterFailover?: boolean }; timestamp: number }
  // Silent auto-resume after a stalled or cut stream: the engine keeps the
  // partial answer and asks the model to continue exactly where it stopped.
  // The resume itself is seamless, but the gap (a full request round-trip —
  // tens of seconds on a long context) reads as "输出停住了". Same principle
  // as ContextCompactRetry: a silent window this long must speak for itself.
  // Observability + UI label only; the continuation is unchanged.
  | { type: 'StreamResuming'; payload: { attempt: number; max: number; reason: 'stall' | 'timeout' }; timestamp: number }
  /** 每发 THINK 请求的输入 token 构成估算 + 该发实际 usage / 思考输出量。 */
  | { type: 'RequestComposition'; payload: RequestTokenComposition; timestamp: number }
  // Live subagent interior activity (parallel multi-agent): forwarded from the
  // orchestrator's progress sink through ctx.subagentEvents while the engine
  // awaits the tool batch, namespaced by the delegation toolCallId. Between a
  // delegation's ToolStarted and its ToolResult the conversation card can show
  // what the subagent is actually doing instead of a silent spinner.
  | { type: 'SubagentActivity'; payload: SubagentActivityEvent; timestamp: number }
  | { type: 'Error'; payload: { code: string; message: string; stateType: AgentStateType; recoverable: boolean; recoveryAction?: 'retry' | 'reflect' | 'skip' | 'terminate' }; timestamp: number }
  | { type: 'Completed'; payload: { finalOutput?: string; isComplete: boolean; interrupted: boolean; turnCount: number; messages?: Message[]; usage?: TokenUsage; /** 每发请求的原始 usage（按请求聚合，含 cache 命中），供逐步骤缓存归因。 */ requestUsages?: TokenUsage[]; /** 每发请求的输入 token 构成估算（最近 200 发）。 */ requestCompositions?: RequestTokenComposition[]; verification?: VerificationSummary }; timestamp: number }
  | { type: 'Interrupted'; payload: { reason: string; /** 结构化中断码（'stream_timeout_first_token' / 'stream_timeout_midstream' / 'stream_timeout'（旧兜底）/ 'failure_policy_stop'…）：UI 分类的第一依据，prose 正则仅遗留回退 */ reasonCode?: string; /** 本次中断前模型生成的交接正文（无则缺席）；宿主展示以它为准，避免从历史里误取旧 assistant 消息。 */ handover?: string; lastState?: AgentStateType; completedSteps: string[]; messages?: Message[]; turnCount?: number }; timestamp: number };
