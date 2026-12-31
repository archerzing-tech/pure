import type { EngineEvent, RequestTokenComposition, TokenUsage, ToolResult, VerificationSummary } from './types';
import { isGreenEvidenceCommand } from './stopAtGreen';
import type { AdaptiveStrategy } from './adaptiveControl';
import type { ContextMode, ToolProfile } from './contextMode';

export interface VerificationObservation {
  status: VerificationSummary['status'];
  evidence: Array<{
    id: string;
    checkName: string;
    status: VerificationSummary['evidence'][number]['status'];
    summary: TextObservation;
    command?: TextObservation;
    output?: TextObservation;
    durationMs?: number;
    timestamp: number;
  }>;
}
import type { PromptBudgetReport } from './PromptAssembler';

export interface TextObservation {
  chars: number;
  hash: string;
}

export interface PromptAssemblyObservation {
  type: 'prompt_assembly';
  traceId: string;
  timestamp: number;
  sessionId?: string;
  turnId?: string;
  surface?: string;
  provider?: string;
  model?: string;
  promptVersion: string;
  system: TextObservation;
  user?: TextObservation;
  budget: Pick<PromptBudgetReport, 'contextWindowTokens' | 'outputReserveTokens' | 'safetyMarginTokens' | 'availableInputTokens' | 'estimatedInputTokens' | 'estimatedToolTokens' | 'includedFragmentIds' | 'omittedFragmentIds' | 'overBudget'>;
}

export interface ToolObservation {
  toolName: string;
  success: boolean;
  durationMs: number;
  result?: TextObservation;
  error?: { kind: string; hash: string; chars: number };
}

/** E4.1 — the slice-able dimensions of the runtime-selected strategy,
 *  recorded ON the agent_run record so strategy → outcome correlation needs
 *  no join: the same record already carries toolCalls, verification, and
 *  outcome. Prose fields (signals / rationale / directive) are deliberately
 *  left out — they can't be sliced and would bloat the JSONL. */
export interface StrategyObservation {
  exploration: AdaptiveStrategy['exploration'];
  verification: AdaptiveStrategy['verification'];
  delegation: AdaptiveStrategy['delegation'];
  recovery: AdaptiveStrategy['recovery'];
  autonomy: AdaptiveStrategy['autonomy'];
  complexity: AdaptiveStrategy['complexity'];
  confidence: number;
  intentTags: string[];
  recommendedRoles: string[];
  parallelRoles: string[];
  priorArtHint: boolean;
}

/** Map the live strategy onto its slice-able observation shape. undefined when
 *  no strategy was selected (plain subagent/aux harnesses). */
export function observeStrategy(strategy: AdaptiveStrategy | undefined): StrategyObservation | undefined {
  if (!strategy) return undefined;
  return {
    exploration: strategy.exploration,
    verification: strategy.verification,
    delegation: strategy.delegation,
    recovery: strategy.recovery,
    autonomy: strategy.autonomy,
    complexity: strategy.complexity,
    confidence: Math.round(strategy.confidence * 100) / 100,
    intentTags: [...strategy.intentTags],
    recommendedRoles: [...strategy.recommendedRoles],
    parallelRoles: [...strategy.parallelRoles],
    priorArtHint: strategy.priorArtHint,
  };
}

/** 8.3 — provider context-cache outcome for a run's input, derived from the
 *  Completed usage the provider reported (DeepSeek prompt_cache_hit_tokens,
 *  Anthropic cache_read_input_tokens — both normalized into TokenUsage).
 *  Written next to the hash-based metadata so a trace answers "was this
 *  input cache-served, and how much of it?" without storing prompt text. */
export interface CacheObservation {
  hitTokens?: number;
  missTokens?: number;
  /** Percentage 0–100 (one decimal); null when the provider billed no
   *  split input at all. */
  hitRate: number | null;
}

/** P0 棘轮 — 组进本次 run 冻结系统提示的记忆条目与技能名单。
 *  只存 id/名单，不存内容（E0.1 hash-only 纪律不破）；条目内容仍在会话档案
 *  与记忆库里，观测↔库按 id 直连。字段缺席 = 本字段诞生前的老记录，聚合器
 *  按「无数据」处理，绝不按零计。 */
export interface MemoryInjectionObservation {
  /** 交给 assembler 的候选条目 id（含机器级 GLOBAL tool_preference）。
   *  low-confidence 条目在 stash 之前已被滤掉，不会出现在这里。 */
  entryIds: string[];
  /** 按类型计数——预算裁剪的可见性快照，聚合时免读库。 */
  entryTypes?: Record<string, number>;
  /** 注入的技能名（SKILL.md 侧），与 entryIds 平行；聚合器用 `skill:` 前缀
   *  折进同一 key 空间。 */
  skills?: string[];
  /** <session_memory> 片段是否活过了 token 预算（一个 includes 检查）。
   *  false 的 run 不计入任何条目的贡献——它们没真正到场。 */
  injected?: boolean;
}

export interface RequestCompositionObservation extends RequestTokenComposition {}

/** P1-2 稳定前缀观测：本次请求的 system + 工具清单指纹（只存 hash 与计数，
 *  不存提示正文/schema）。`stableHash` 覆盖 system + 常驻工具清单（不含
 *  discover 激活后追加到尾部的 deferred 工具）；它连续不变 = provider 前缀
 *  缓存的前缀部分未被打断。旧记录缺字段按「无数据」处理，不按零补齐。 */
export interface PrefixObservation {
  systemHash: string;
  /** 完整工具清单（含激活尾部）的 hash。 */
  toolsHash: string;
  /** system + 常驻工具清单的合成 hash（稳定前缀指纹）。 */
  stableHash: string;
  toolCount: number;
  residentToolCount: number;
  /** 静态机器环境分区的 hash（阶段 1）：跨会话同一份 environmentFacts
   *  应得同一 hash；旧记录/当轮无静态环境块时缺席。 */
  environmentHash?: string;
}

/** 计算一份前缀指纹：把激活过的 deferred 工具从工具清单里剥离后作为常驻
 *  前缀。纯函数，供 Harness 写入与测试复用。 */
export function observePromptPrefix(
  systemPrompt: string,
  tools: ReadonlyArray<{ name: string; description: string; input_schema: unknown }>,
  activatedDeferredNames: readonly string[] = [],
  environmentFactsText?: string,
): PrefixObservation {
  const activated = new Set(activatedDeferredNames);
  const stable = tools.filter((tool) => !activated.has(tool.name));
  const hashTools = (defs: ReadonlyArray<{ name: string; description: string; input_schema: unknown }>): string =>
    hashObservationText(JSON.stringify(defs.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.input_schema }))));
  const systemHash = hashObservationText(systemPrompt);
  const stableToolsHash = hashTools(stable);
  const base: PrefixObservation = {
    systemHash,
    toolsHash: hashTools(tools),
    stableHash: hashObservationText(`${systemHash}:${stableToolsHash}`),
    toolCount: tools.length,
    residentToolCount: stable.length,
  };
  // 条件写入：没有静态环境块时不凭空多出 hash，旧记录形状保持兼容。
  if (environmentFactsText) base.environmentHash = hashObservationText(environmentFactsText);
  return base;
}

export interface AgentRunObservation {
  type: 'agent_run';
  traceId: string;
  sessionId?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  provider?: string;
  model?: string;
  eventCounts: Record<string, number>;
  toolCalls: ToolObservation[];
  usage?: TokenUsage;
  cache?: CacheObservation;
  reasoningChars: number;
  /** 单轮 reasoning 峰值（字符）。阶段 0 度量：总量掩盖单轮失控（appwall 判例单轮 5 万字符、整回合 27 万）。可选：老记录没有此字段，聚合按「无数据」处理，绝不按零计。 */
  maxRoundReasoningChars?: number;
  /** 验收已绿之后继续发的工具调用次数（阶段 0 度量，阶段 2 硬收口的标尺）。只有出现绿证据命令时才计数；从未变绿的运行此字段缺席。计数口径与引擎的 `isGreenEvidenceCommand` 严格同源（只认真验证段、成功退出），观测层不放宽。 */
  postGreenToolCalls?: number;
  outputChars: number;
  verification?: VerificationObservation;
  outcome?: { isComplete: boolean; interrupted: boolean; turnCount?: number; finalOutput?: TextObservation };
  /** E4.1 — the strategy this run ran under; absent on records from before
   *  this field existed (the aggregator skips those). */
  strategy?: StrategyObservation;
  /** Team observability T1 — per-delegation identity and outcome, parallel
   *  to `toolCalls` (whose anonymous entries keep their E4.2 semantics and
   *  aggregators untouched). Absent on pre-T1 records; the parser and the
   *  aggregators treat a missing array as "no data", never as zero. */
  delegations?: DelegationObservation[];
  /** P0 棘轮 — which memory entries / skills rode into this run's frozen
   *  system prompt (see MemoryInjectionObservation). Written only when the
   *  evolution switch is on; absent otherwise, so the off-state record is
   *  byte-identical to the pre-attribution format. */
  memoryInjection?: MemoryInjectionObservation;
  /** 每发请求的 token 构成（最近 200 发）：system / 工具 schema / 历史 /
   *  工具结果 / reasoning 分账，用来定位常驻提示与工具清单的固定成本。 */
  requestCompositions?: RequestCompositionObservation[];
  /** 本轮上下文档位与宿主判据（智能上下文切换，2026-12-28）。只记枚举与机械
   *  reason，不记用户文本；旧记录缺席=无数据，不按 work 补齐。 */
  contextMode?: ContextMode;
  contextModeReason?: string;
  /** 任务档内的工具面档位（live/full）；旧记录缺席=无数据。 */
  toolProfile?: ToolProfile;
  /** P1-2 稳定前缀观测（可选；旧记录缺席=无数据）。 */
  prefix?: PrefixObservation;
}

/** T1 — one role delegation observed with its identity (`ag-xxxxxxxx`),
 *  timing, and usage split. Fields that only exist at delegation end
 *  (duration/success/usage) are filled in when the ToolResult lands.
 *  Hashes only: no args, no output text — the archive keeps those. */
export interface DelegationObservation {
  agentId: string;
  role: string;
  startedAt: number;
  durationMs?: number;
  success?: boolean;
  usage?: TokenUsage;
  outputChars?: number;
  errorKind?: string;
  /** P0-3（两柱焊点）— 本次委派 spawn 时注入该子代理 system prompt 的记忆条目
   *  id（只在有注入时出现，与 usage 同款可选语义）。贡献统计将来据此回答
   *  「给子代理的记忆有没有用」——父侧 memoryInjection 的子代理对应面。 */
  memoryInjected?: string[];
}

/** T1 seam — decides whether a ToolResult for `toolName` is a subagent role
 *  delegation. Injected because the role roster lives in coding-agent and the
 *  shared layer must not import it (same split as the observation sink). */
export type DelegationRolePredicate = (toolName: string) => boolean;

/** 13.1 — one suggestion the user APPLIED from an advice card (E1.4 skill gate
 *  / E1.3 tool note). Written by the settings page through the same observation
 *  sink, so the dashboard can look back at "did the applied suggestion help":
 *  `evidence` is the before-snapshot taken at apply time; the after side is
 *  recomputed from the agent_run records that follow (see postApplyStats). */
export interface AdviceAppliedObservation {
  type: 'advice_applied';
  appliedAt: number;
  /** Which suggestion family produced the action. */
  kind: 'skill-gate' | 'tool-note';
  /** skill-gate: the role the advice was about; tool-note: the tool name. */
  target: string;
  /** skill-gate: the skill id that was switched off; tool-note: the failure class. */
  detail?: string;
  /** Before-snapshot at apply time, keyed by what the family can measure. */
  evidence?: {
    delegations?: number;
    failures?: number;
    /** Percent (one decimal), same scale as SubagentAdvice.failureRate. */
    failureRate?: number;
    count?: number;
    windowDays?: number;
  };
}

/** 传输状态影子（2026-10-21）：TransportStatus 刻意不进会话账本（UI-only，
 *  防上下文污染），代价是 30s 级首字无法事后取证——分不清是 provider 排队
 *  还是重试/换路苦战（当日 31.5s 首字判例）。影子进 observations 遥测：不进
 *  模型上下文，首字异常时读这条时间线定责。 */
export interface TransportStatusObservation {
  type: 'transport_status';
  at: number;
  stage: 'retrying' | 'connected' | 'failover';
  attempt?: number;
  maxAttempts?: number;
  waitMs?: number;
  sessionId?: string;
}

export type PromptObservation = PromptAssemblyObservation | AgentRunObservation | AdviceAppliedObservation | TransportStatusObservation;

/**
 * E4.2 — parse a JSONL dump back into records. The GUI dashboard (Rust tail
 * read of app.jsonl) and the CLI file store both read the same file format, so
 * "what counts as a readable line" lives here instead of being re-implemented
 * on each side. Malformed or truncated lines are skipped: one broken line must
 * never hide the later observations.
 */
export function parsePromptObservations(jsonl: string): PromptObservation[] {
  const records: PromptObservation[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as PromptObservation;
      if (parsed && (parsed.type === 'prompt_assembly' || parsed.type === 'agent_run' || parsed.type === 'advice_applied' || parsed.type === 'transport_status')) records.push(parsed);
    } catch {
      // Ignore the bad line, keep reading.
    }
  }
  return records;
}

export interface PromptAssemblyObservationInput {
  traceId?: string;
  sessionId?: string;
  turnId?: string;
  surface?: string;
  provider?: string;
  model?: string;
  systemPrompt: string;
  userPrompt?: string;
  promptVersion: string;
  budget: PromptAssemblyObservation['budget'];
}

export interface AgentRunObservationInput {
  traceId?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
  startedAt?: number;
  strategy?: StrategyObservation;
  memoryInjection?: MemoryInjectionObservation;
  contextMode?: ContextMode;
  contextModeReason?: string;
  toolProfile?: ToolProfile;
  prefix?: PrefixObservation;
}

export interface PromptObservabilityOptions {
  maxRecords?: number;
  enabled?: boolean;
  sink?: PromptObservationSink;
}

export interface PromptObservationStore {
  append(record: PromptObservation): void;
  list(): PromptObservation[];
  clear(): void;
}

/**
 * E0.1 — durable mirror for records that land in the in-process store. The
 * product historically wrote to a memory ring buffer with zero readers
 * ("只写不读"); a sink makes every record durable without changing the
 * read model. Failures are swallowed by the observability layer —
 * persistence must never break a run.
 */
export interface PromptObservationSink {
  append(record: PromptObservation): void;
}

export class InMemoryPromptObservationStore implements PromptObservationStore {
  private records: PromptObservation[] = [];
  constructor(private readonly maxRecords = 500) {}

  append(record: PromptObservation): void {
    this.records.push(record);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
  }

  list(): PromptObservation[] {
    return this.records.map((record) => structuredClone(record));
  }

  clear(): void {
    this.records.length = 0;
  }
}

function nextId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Stable non-cryptographic hash for correlation without storing prompt text. */
export function hashObservationText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function observeText(text: string | undefined): TextObservation | undefined {
  if (text === undefined) return undefined;
  return { chars: text.length, hash: hashObservationText(text) };
}

function errorKind(error: string): string {
  const value = error.toLowerCase();
  if (/timeout|timed out|abort/.test(value)) return 'timeout';
  if (/permission|denied|forbidden|unauthorized|401|403/.test(value)) return 'permission';
  if (/not found|enoent|missing/.test(value)) return 'not_found';
  if (/network|fetch|http|connection|dns/.test(value)) return 'network';
  if (/parse|json|syntax/.test(value)) return 'parse';
  return 'tool_error';
}

function observeError(error: string | undefined): ToolObservation['error'] {
  if (!error) return undefined;
  return { kind: errorKind(error), hash: hashObservationText(error), chars: error.length };
}

function observeVerification(summary: VerificationSummary | undefined): VerificationObservation | undefined {
  if (!summary) return undefined;
  return {
    status: summary.status,
    evidence: summary.evidence.map((evidence) => ({
      id: evidence.id,
      checkName: evidence.checkName,
      status: evidence.status,
      summary: observeText(evidence.summary)!,
      command: observeText(evidence.command),
      output: observeText(evidence.output),
      durationMs: evidence.durationMs,
      timestamp: evidence.timestamp,
    })),
  };
}

function observeCache(usage: TokenUsage | undefined): CacheObservation | undefined {
  const hit = usage?.cacheHitTokens;
  const miss = usage?.cacheMissTokens;
  // A provider with no cache concept reports neither field — no marker,
  // so a record without `cache` cleanly means "nothing to say".
  if (hit === undefined && miss === undefined) return undefined;
  const hitTokens = hit ?? 0;
  const missTokens = miss ?? 0;
  const total = hitTokens + missTokens;
  return {
    hitTokens: hitTokens || undefined,
    missTokens: missTokens || undefined,
    hitRate: total > 0 ? Math.round((hitTokens / total) * 1000) / 10 : null,
  };
}

export class PromptObservability {
  /** 每轮 reasoning 累计与绿后计数是聚合中间态，不进持久化单例的字段表；
   *  用 traceId 索引随 recordEvent 推进，finishRun 时回收。 */
  private roundState = new Map<string, { reasoningThisRound: number; wentGreen: boolean; postGreen: number; toolArgs: Map<string, string> }>();
  private readonly store: PromptObservationStore;
  private readonly enabled: boolean;
  private sink?: PromptObservationSink;
  private isDelegationRole?: DelegationRolePredicate;
  private readonly activeRuns = new Map<string, AgentRunObservation>();

  constructor(options: PromptObservabilityOptions = {}, store?: PromptObservationStore) {
    this.enabled = options.enabled ?? true;
    this.store = store ?? new InMemoryPromptObservationStore(options.maxRecords ?? 500);
    this.sink = options.sink;
  }

  /** T1 — attach the role predicate; unset (or set to undefined) keeps the
   *  pre-T1 behavior byte-identical: every ToolResult lands only in
   *  `toolCalls`, no delegations are ever written. */
  setDelegationRolePredicate(predicate: DelegationRolePredicate | undefined): void {
    this.isDelegationRole = predicate;
  }

  /** Attach (or replace) the durable mirror; safe to call before any recording. */
  setSink(sink: PromptObservationSink | undefined): void {
    this.sink = sink;
  }

  private persist(record: PromptObservation): void {
    this.store.append(record);
    if (!this.sink) return;
    try {
      this.sink.append(record);
    } catch {
      // Durability is best-effort; recording must not throw into the run loop.
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  recordAssembly(input: PromptAssemblyObservationInput): string {
    const traceId = input.traceId ?? nextId('prompt');
    if (!this.enabled) return traceId;
    this.persist({
      type: 'prompt_assembly',
      traceId,
      timestamp: Date.now(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      surface: input.surface,
      provider: input.provider,
      model: input.model,
      promptVersion: input.promptVersion,
      system: observeText(input.systemPrompt)!,
      user: observeText(input.userPrompt),
      budget: input.budget,
    });
    return traceId;
  }

  startRun(input: AgentRunObservationInput = {}): string {
    const traceId = input.traceId ?? nextId('run');
    if (!this.enabled) return traceId;
    const record: AgentRunObservation = {
      type: 'agent_run',
      traceId,
      sessionId: input.sessionId,
      startedAt: input.startedAt ?? Date.now(),
      provider: input.provider,
      model: input.model,
      strategy: input.strategy,
      eventCounts: {},
      toolCalls: [],
      reasoningChars: 0,
      outputChars: 0,
    };
    // Conditional on purpose: an absent input must leave the key absent, so
    // the off-state record stays byte-identical to the pre-attribution format
    // (`strategy: undefined` serializes away, but the live object keeps the
    // key — the strict form costs nothing and makes the contract explicit).
    if (input.memoryInjection) record.memoryInjection = input.memoryInjection;
    if (input.contextMode !== undefined) record.contextMode = input.contextMode;
    if (input.contextModeReason !== undefined) record.contextModeReason = input.contextModeReason;
    if (input.toolProfile !== undefined) record.toolProfile = input.toolProfile;
    if (input.prefix) record.prefix = input.prefix;
    this.roundState.set(traceId, { reasoningThisRound: 0, wentGreen: false, postGreen: 0, toolArgs: new Map() });
    this.activeRuns.set(traceId, record);
    return traceId;
  }

  /** Find the most recent assembly for this turn without storing raw prompt text. */
  findAssemblyTrace(input: { sessionId?: string; systemPrompt: string; userPrompt?: string }): string | undefined {
    const systemHash = hashObservationText(input.systemPrompt);
    const userHash = input.userPrompt === undefined ? undefined : hashObservationText(input.userPrompt);
    const records = this.store.list();
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index];
      if (record.type !== 'prompt_assembly') continue;
      if (record.sessionId !== input.sessionId) continue;
      if (record.system.hash !== systemHash) continue;
      if (record.user?.hash !== userHash) continue;
      return record.traceId;
    }
    return undefined;
  }

  recordEvent(traceId: string, event: EngineEvent): void {
    if (!this.enabled) return;
    const record = this.activeRuns.get(traceId);
    if (!record) return;
    record.eventCounts[event.type] = (record.eventCounts[event.type] ?? 0) + 1;
    const round = this.roundState.get(traceId);
    switch (event.type) {
      case 'ReasoningDelta': {
        record.reasoningChars += event.payload.content.length;
        if (round) {
          round.reasoningThisRound += event.payload.content.length;
          const cur = record.maxRoundReasoningChars ?? 0;
          if (round.reasoningThisRound > cur) record.maxRoundReasoningChars = round.reasoningThisRound;
        }
        break;
      }
      case 'ToolStarted':
        // 绿后计数需要命令原文：ToolResult 事件不带参数，参数只在 ToolStarted
        // 里（引擎执行面）。按 toolCallId 暂存，结算时消费后删。
        if (round && event.payload.toolCallArgs) round.toolArgs.set(event.payload.toolCallId, event.payload.toolCallArgs);
        break;
      case 'YieldControl':
        // 单轮边界：引擎每轮请求结算后发 YieldControl。下一轮 reasoning 从零起算，
        // 峰值在此之前已经落进 record.maxRoundReasoningChars。
        if (round) round.reasoningThisRound = 0;
        break;
      case 'TokenDelta':
        if (!event.payload.isToolCall) record.outputChars += event.payload.content.length;
        break;
      case 'ToolResult': {
        // 阶段 0 绿后计数（只数、不拦）：一条成功的项目级验收命令之后再起的
        // 工具调用就是「验收绿了还在干活」的直接度量。口径与引擎绿信号同源
        // （isGreenEvidenceCommand + 成功），后台结算送达不算新执行，不计。
        if (round && !event.payload.backgroundSettle) {
          const args = round.toolArgs.get(event.payload.toolCallId);
          if (args) round.toolArgs.delete(event.payload.toolCallId);
          const base = event.payload.toolName.includes('__') ? event.payload.toolName.slice(event.payload.toolName.lastIndexOf('__') + 2) : event.payload.toolName;
          if (round.wentGreen) {
            round.postGreen += 1;
            if (round.postGreen > 0) record.postGreenToolCalls = round.postGreen;
          } else if (base === 'execute_command' && event.payload.result.success === true && args && isGreenEvidenceCommand(argsToCommand(args))) {
            round.wentGreen = true;
          }
        }
        record.toolCalls.push({
          toolName: event.payload.toolName,
          success: event.payload.result.success,
          durationMs: event.payload.duration,
          result: observeText(typeof event.payload.result.result === 'string' ? event.payload.result.result : undefined),
          error: observeError(event.payload.result.error),
        });
        // T1 — subagent delegations additionally land in `delegations[]` with
        // their identity. `result.result` is the whole SubagentResult on the
        // success path (the orchestrator returns it verbatim); parse leniently
        // — a missing/foreign shape must not break the record.
        if (this.isDelegationRole?.(event.payload.toolName)) {
          record.delegations ??= [];
          record.delegations.push(this.observeDelegation(event.payload));
        }
        break;
      }
      case 'RequestComposition':
        record.requestCompositions ??= [];
        if (record.requestCompositions.length < 200) {
          record.requestCompositions.push({ ...event.payload });
        }
        break;
      case 'Completed':
        record.usage = event.payload.usage;
        record.cache = observeCache(event.payload.usage);
        record.verification = observeVerification(event.payload.verification);
        record.outcome = {
          isComplete: event.payload.isComplete,
          interrupted: event.payload.interrupted,
          turnCount: event.payload.turnCount,
          finalOutput: observeText(event.payload.finalOutput),
        };
        break;
      default:
        break;
    }
  }

  finishRun(traceId: string, outcome?: AgentRunObservation['outcome']): void {
    if (!this.enabled) return;
    const record = this.activeRuns.get(traceId);
    if (!record) return;
    const endedAt = Date.now();
    record.endedAt = endedAt;
    record.durationMs = endedAt - record.startedAt;
    if (outcome) record.outcome = outcome;
    this.persist(record);
    this.activeRuns.delete(traceId);
    this.roundState.delete(traceId);
  }

  records(): PromptObservation[] {
    return this.store.list();
  }

  clear(): void {
    this.activeRuns.clear();
    this.roundState.clear();
    this.store.clear();
  }


  toJsonl(): string {
    return this.records().map((record) => JSON.stringify(record)).join('\n');
  }

  /** T1 — extract delegation identity from a ToolResult payload. The success
   *  path carries the whole SubagentResult in `result.result` (agentId,
   *  tokensUsed, output, duration); the failure path carries `{agentId}`.
   *  startedAt is derived (now − duration): the delegation has just ended by
   *  construction, and no new event channel is opened for its start. */
  private observeDelegation(payload: { toolName: string; result: ToolResult; duration: number }): DelegationObservation {
    const inner = (typeof payload.result.result === 'object' && payload.result.result !== null
      ? payload.result.result as Partial<SubagentResultLike>
      : {}) as Partial<SubagentResultLike>;
    const error = payload.result.error;
    return {
      agentId: typeof inner.agentId === 'string' && inner.agentId ? inner.agentId : `ag-unknown-${hashObservationText(`${payload.toolName}:${payload.result.id}`)}`,
      role: payload.toolName,
      startedAt: Date.now() - payload.duration,
      durationMs: payload.duration,
      success: payload.result.success,
      usage: inner.usage,
      outputChars: typeof inner.output === 'string' ? inner.output.length : undefined,
      errorKind: error ? errorKind(error) : undefined,
      memoryInjected: inner.memoryInjected?.length ? inner.memoryInjected : undefined,
    };
  }
}

/** T1 — the slice of SubagentResult the observer is allowed to read. Defined
 *  structurally so the shared layer never imports coding-agent. */
interface SubagentResultLike {
  agentId?: string;
  output?: string;
  usage?: TokenUsage;
  /** P0-3 — spawn 时注入该子代理的记忆条目 id（见 DelegationObservation）。 */
  memoryInjected?: string[];
}

/** 从 execute_command 的参数 JSON 里取出命令原文（与 stopAtGreen.commandFromArgs 同口径，留在本文件是避免把解析细节泄给调用方）。解析失败按空处理：没有命令就没有绿证据。 */
function argsToCommand(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs) as { command?: unknown };
    return typeof parsed.command === 'string' ? parsed.command : '';
  } catch {
    return '';
  }
}

export const promptObservability = new PromptObservability();

export function promptVersion(systemPrompt: string): string {
  return `prompt_${hashObservationText(systemPrompt)}`;
}
