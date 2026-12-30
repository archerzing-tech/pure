// src/coding-agent/CodingAgent.ts
// v0.3 — Application layer: assembles Engine + Harness + Adapters for a user task.
// Includes SubagentOrchestrator + MCPClient integration.

import { Harness, type HarnessConfig } from '../harness/Harness';
import type { ContextRehydrationConfig } from '../harness/ContextEngine';
import type { ReflectionConfig } from '../harness/LessonReflector';
import { DefaultSubagentRegistry } from '../harness/SubagentRegistry';
import { Planner } from './Planner';
import { PermissionManager } from './PermissionManager';
import { Verifier } from './Verifier';
import { createDefaultHarnessConfig } from './defaultHarnessConfig';
import { ToolRegistry } from './ToolRegistry';
import type { PlanControl } from './planControlTool';
import type { UserInteractionPort } from './interactionTool';
import { SubagentOrchestrator, BUILT_IN_SUBAGENTS, CODING_AGENT_ROLES, type SubagentActivity, type SubagentOrchestratorConfig, type SubagentProgress } from './SubagentOrchestrator';
import { MCPClient, type MCPClientConfig } from '../harness/mcp/MCPClient';
import { substituteExec, type ExternalToolExec } from '../harness/externalTools';
import {
  buildQuarantineCard,
  classifyExternalToolOutcome,
  looksTimedOut,
  quarantineVerdict,
  quarantinedToolResult,
  tallyToolOutcome,
  type ToolQuarantineCard,
  type ToolQuarantineState,
} from '../harness/toolQuarantine';
import { PromptAssembler, type PromptBudgetConfig, type PromptSkill } from '../shared/PromptAssembler';
import type { ContextMode, ToolProfile } from '../shared/contextMode';
import { renderBranchLedger } from '../shared/branchLedger';
import { branchPathKey, type BranchRawFilePort } from '../shared/branchOverlayPort';
import type { BranchWorktreePort } from './branchWorktree';
import { asBranchMergeCommitPort } from '../shared/branchMergeCommit';
import { sanitizeToolDefs } from '../shared/schemaSanitize';
import type { PromptObservability } from '../shared/promptObservability';
import type { MCPServerConfig } from '../adapter/mcp/MCPTransport';
import type {
  AsyncQueueLike,
  BudgetConfig,
  EngineContext,
  EngineEvent,
  EngineLlmPhase,
  FailurePolicy,
  FailureHistory,
  HookRouter,
  IMemoryStore,
  LLMAdapter,
  Message,
  MessageImage,
  SubagentActivityEvent,
  ToolAdapter,
  ToolDefinition,
  ToolCall,
  IStateStore,
} from '../shared/types';
import type {
  PermissionMode,
  PermissionContext,
  PermissionDecision,
  PermissionRequestHandler,
  SubagentDefinition,
  TaggedTool,
} from './types';

export interface CodingAgentConfig {
  sessionId: string;
  llm: LLMAdapter;
  toolAdapter: ToolAdapter;
  toolsDefs?: ToolDefinition[];
  budget: BudgetConfig;
  stateStore?: IStateStore;
  /** Cross-session long-term memory (IMemoryStore) — retrieved at session
   *  start, written at session end. Omit to run without memory. */
  memory?: IMemoryStore;
  /** Project path for memory isolation; defaults to process.cwd(). */
  projectPath?: string;
  /** B-P3a-2b：子 agent 的编辑落支账、不落会话树（默认关 = 写透）。
   *  只应在 B-P3a-3 的合并出口可用时打开；/commands 仍看会话树。 */
  branchOverlay?: boolean;
  /** B-P3b-1：支级 git worktree 端口（宿主能建目录时传）。缺席 = 委派
   *  schema 不出现 `isolate`（CLI/桌面端各自构造 BranchWorktreeManager）。 */
  branchWorktree?: BranchWorktreePort;
  /** Explicitly tells the Harness whether local workspace capability is available. */
  workspaceAvailable?: boolean;
  /** Shared prompt compiler for application and Harness context assembly. */
  promptAssembler?: PromptAssembler;
  promptBudget?: PromptBudgetConfig;
  /** 智能上下文档位（2026-12-26）：chat 轻聊档不带工具、不检索记忆、窗口
   *  夹到轻聊预算；缺省 work。 */
  contextMode?: ContextMode;
  /** 本轮档位判定 reason（随 AgentRunObservation 落盘，供误判回放）。 */
  contextModeReason?: string;
  /** 任务档内的工具面档位（live 只保留实时问答工具，缺省 full）。 */
  toolProfile?: ToolProfile;
  /** 当前档位的有效窗口封顶（宿主用 contextBudgetForMode 算出）。 */
  contextBudgetCapTokens?: number;
  /** Optional local trace collector shared by prompt assembly and Harness runs. */
  observability?: PromptObservability;
  permissionMode?: PermissionMode;
  permissionHandler?: PermissionRequestHandler;
  /** Pre-built PermissionManager to reuse (e.g. a session-scoped instance so
   *  "allow always this session" survives across turns). When provided,
   *  permissionMode / permissionHandler are ignored. */
  permissionManager?: PermissionManager;
  /** Custom verifier — defaults to the built-in rule checks. */
  verifier?: Verifier;
  /** Custom hook router — defaults to an empty DefaultHookRouter. */
  hooks?: HookRouter;
  /** Custom failure policy — defaults to the built-in escalating policy. */
  failurePolicy?: FailurePolicy;
  /** E1.2 — preloaded cross-session failure history for the default policy
   * (ignored when a custom failurePolicy is supplied). */
  failureHistory?: FailureHistory;
  /** 9.1 — post-compaction rehydration (L3): re-read the files this session
   *  changed and restate the live plan/todos after a compaction dropped
   *  messages. Host-supplied because the file read differs (node:fs in the
   *  CLI, Tauri IPC in the GUI) and only the GUI owns plan state. */
  rehydration?: ContextRehydrationConfig | false;
  /** Optional plan-completion guard (EngineContext.continueGuard) — recovers
   * turns where the model stopped calling tools while plan work remained. */
  continueGuard?: EngineContext['continueGuard'];
  /** E0.3/E1.1 — per-phase adapter resolver (THINK / HANDOVER / REFLECT);
   * phases without a dedicated adapter fall back to the main llm. */
  llmFor?: (phase: EngineLlmPhase) => LLMAdapter | undefined;
  /** Mid-run steering queue (插话重构): drained by the engine at each THINK
   * boundary so a mid-round user message steers the next round instead of
   * restarting the turn. The GUI supplies it; CLI / subagents omit it. */
  takeSteerMessages?: EngineContext['takeSteerMessages'];
  /** B3.2 模型改向：宿主把定向 steer 投进与用户插话同一条队列（GUI 传
   *  steerBus）；缺席 = steer_branch 不在模型清单。 */
  enqueueSteer?: SubagentOrchestratorConfig['enqueueSteer'];
  /** B3.2 用户插话优先：该支是否已有待消费的用户 steer。 */
  hasPendingUserSteer?: SubagentOrchestratorConfig['hasPendingUserSteer'];
  /** B3.2 递送确认：该支是否还有模型发出的定向 steer 没被取走。 */
  hasPendingModelSteer?: SubagentOrchestratorConfig['hasPendingModelSteer'];
  /** 代执行回合（2026-09-22 插话重设计）：宿主在 THINK 边界给出的本轮
   *  toolCalls——引擎跳过模型调用，走原生 ACT 管线。只接父引擎；子代理
   *  引擎不传（折入的交付只属于父任务汇合轮，闸门在宿主闭包里）。 */
  takeSyntheticToolCalls?: EngineContext['takeSyntheticToolCalls'];
  /** 委派起飞闸（2026-09-26）：宿主在每批工具调用起飞前拦下被用户取消的
   *  委派。只接父引擎；子代理引擎不传（取消是用户对父任务批次说的话）。 */
  gateDelegations?: EngineContext['gateDelegations'];
  /** request_plan 规划控制面（决策边界刀 2，2026-11-07）：宿主桥接既有规
   *  划编排（planByThinking + 出卡），模型流内自决「何时规划」。defs() 每
   *  THINK 轮重算（首回合才在场），execute 经 ToolRegistry 按名转发（known
   *  检查前）。只接父引擎；子代理引擎不传（规划是父任务的决策），CLI 不
   *  传（无 UI 编排面，维持现状）。 */
  planControl?: PlanControl;
  /** ask_user 的宿主端口（只有桌面端注入；CLI / 通道缺席 = 工具不在清单里）。 */
  userInteraction?: UserInteractionPort;
  /** Live subagent activity feed (parallel multi-agent): a fanout owned by
   * the host. CodingAgent publishes every orchestrator progress callback onto
   * it, and the Harness hands it to the engine context, which subscribes a
   * fresh reader per tool batch and re-emits the events as `SubagentActivity`.
   * Omitting it keeps the legacy pure-side-channel behavior (CLI / nested
   * runs). */
  subagentEvents?: {
    publish(event: SubagentActivityEvent): void;
    subscribe(): AsyncQueueLike<SubagentActivityEvent>;
  };
  /** P3-3 — 同一执行池内在飞读调用上限（缺省走协调器默认值）。 */
  maxReadConcurrency?: number;
  /** 后台委派开关（2026-11-18 档二）：产品路径默认开（false = 回滚到同步
   *  委派）。宿主传入 config.detachDelegations，只在显式 false 时关闭。 */
  detachDelegations?: boolean;
  /** 下层 AGENTS.md 按「真读到的文件」注入（见 EngineContext）：宿主给回该
   *  路径目录链的规则，引擎在工具结果后插进转录。缺席 = 只靠请求文本提示。 */
  workspaceConventions?: EngineContext['workspaceConventions'];
  /** 本轮已随请求文本并入 system prompt 的下层约定源（引擎避开重复注入）。 */
  conventionsPreloaded?: EngineContext['conventionsPreloaded'];
  /** 会话级已注入转录的约定源；跨轮复用，长会话不重复注入同一份规则。 */
  conventionsDelivered?: EngineContext['conventionsDelivered'];
  /** 跨回合命令复用账本（2026-12-06 第 3 步）：会话级状态，GUI 持在 chat 实例
   *  上（每次 send 重建 CodingAgent，账本不能跟着回合走）。 */
  commandReuse?: EngineContext['commandReuse'];
  /** 生产侧并行提醒的回合中途拉取（见 EngineContext）；透传给 Harness。 */
  pullTurnParallelNudge?: EngineContext['pullTurnParallelNudge'];
  /** 这次工具调用是不是委派（见 EngineContext）：并行提醒的回合账归引擎，
   *  宿主只回答这一句。 */
  isDelegationCall?: EngineContext['isDelegationCall'];
  /** E1.1 lesson reflector tuning; omitted = defaults. */
  reflection?: ReflectionConfig;
  /** 后台辅助调用（反思/旁答）用量回报，透传给 Harness。 */
  onAuxUsage?: HarnessConfig['onAuxUsage'];
  /** P0 棘轮 — 进化总开关（GUI 从 config.skills.evolution 解析）；false 时
   *  agent_run 不带 memoryInjection 字段，且 E1.1 反思器强制关闭（P0-1）。 */
  evolutionEnabled?: boolean;
  /** P0 棘轮 — 本次会话注入的技能名单，进 memoryInjection 观测供贡献切片。 */
  injectedSkills?: string[];
  /** Skill 索引注入（2026-11-12）——宿主提供与主对话 assemble 同源的
   *  skills 列表闭包（hub + app skills），子 agent spawn 时实时解析一次，
   *  与主对话走同一个 buildSkills 出典（渐进披露）。缺席 = 子 agent 不带
   *  索引（现状逐字节不变）。 */
  subagentSkillsProvider?: () => PromptSkill[] | Promise<PromptSkill[]>;
  subagents?: SubagentDefinition[];
  /** 阶段 13.3 — role → 进化 overlay（宿主从 ~/.pure/personas/ 装载后传入）；
   * 命中角色的 system prompt 在 base 之后追加 overlay。 */
  personaOverlays?: Map<string, string>;
  /** 阶段 13.4 — external script tools（宿主从 ~/.pure/tools/ 装载编译后
   * 传入）；经 ToolRegistry.register 注册（MCP 同款通路），执行路由到
   * execute_command 信任模型。 */
  externalTools?: TaggedTool[];
  /** 阶段 13.4 — 外部工具的 exec 模板（name → { exec, timeoutMs, rawParams? }）。 */
  externalToolExecs?: Map<string, ExternalToolExec>;
  /** 阶段 13.4 — 停用看门狗的宿主缝。**不接就等于没有这道门**（执行面完全
   *  不计数），这是刻意的：CLI 等未接缝的宿主不该被半截门误伤。 */
  externalToolQuarantine?: ExternalToolQuarantineHost;
  /** Optional UI sink to surface which subagent is currently working. */
  subagentProgress?: SubagentProgress;
  mcpServers?: MCPServerConfig[];
  /** Tool-name prefixes to hide from MCP discovery (see MCPClientConfig). */
  mcpExcludedPrefixes?: string[];
  proxyUrl?: string;
  /** Pre-created MCPClient — if provided, mcpServers is ignored. */
  mcpClient?: MCPClient;
}

/**
 * 阶段 13.4 停用看门狗的宿主缝（职责都刻意留在宿主侧）：
 *  - `seed`：该工具已知的持久状态（宿主在装载时从标记文件灌入）。缺省即「没跑过」。
 *  - `record`：**每次调用后**都要调，无论结局——计数要跨回合就得每次落盘。
 *  - `mark`：刚判过停用线时调一次，用于出卡。
 *
 * 不接就等于没有这道门（执行面完全不计数），这是刻意的：CLI 等未接缝的宿主不该
 * 被半截门误伤。
 */
export interface ExternalToolQuarantineHost {
  seed(name: string): ToolQuarantineState;
  record(name: string, state: ToolQuarantineState): void;
  mark(name: string, state: ToolQuarantineState, card: ToolQuarantineCard): void | Promise<void>;
}

export class CodingAgent {
  public readonly toolRegistry: ToolRegistry;
  public readonly planner: Planner;
  public readonly permissionManager: PermissionManager;
  public readonly verifier: Verifier;
  public readonly hooks: HookRouter;
  public readonly failurePolicy: FailurePolicy;
  public readonly continueGuard?: EngineContext['continueGuard'];
  public readonly subagentOrchestrator: SubagentOrchestrator;
  public readonly subagentRegistry: DefaultSubagentRegistry;
  public readonly mcpClient?: MCPClient;
  private harness: Harness;

  constructor(config: CodingAgentConfig) {
    this.toolRegistry = new ToolRegistry(config.toolAdapter);
    this.planner = new Planner();
    this.permissionManager = config.permissionManager ?? new PermissionManager(
      config.permissionMode ?? 'NORMAL',
      config.permissionHandler,
    );
    // Default Harness plumbing (ContextEngine + rule-based verifier + empty hook
    // router + escalating failure policy) is shared with the CLI — one factory,
    // no drift between the two entrypoints.
    const plumbing = createDefaultHarnessConfig({
      llm: config.llm,
      promptBudget: config.promptBudget,
      toolsProvider: () => config.contextMode === 'chat' ? [] : this.toolRegistry.getTools(),
      maxTokensCap: config.contextBudgetCapTokens,
      failureHistory: config.failureHistory,
      rehydration: config.rehydration,
      cacheWindowKey: config.sessionId,
      onSummaryUsage: (usage) => config.onAuxUsage?.('compaction', usage),
    });
    this.verifier = config.verifier ?? plumbing.verifier;
    this.hooks = config.hooks ?? plumbing.hooks;
    this.failurePolicy = config.failurePolicy ?? plumbing.failurePolicy;
    this.continueGuard = config.continueGuard;

    // Wire the permission manager into the tool execution path
    this.toolRegistry.setPermissionManager(this.permissionManager);

    // ── Subagent system ──
    this.subagentRegistry = new DefaultSubagentRegistry();
    // 宿主适配器（Node / Tauri）既供原始读口，也可能实现合并落盘端口；
    // 没实现的一端不 spread，merge_branch 在那里诚实拒绝。
    const delegate = this.toolRegistry.getDelegate();
    const branchCommit = asBranchMergeCommitPort(delegate);

    const orchConfig: SubagentOrchestratorConfig = {
      llm: config.llm,
      parentTools: this.toolRegistry,
      parentToolsDefsProvider: () => this.toolRegistry.getTools(),
      defaultBudget: config.budget,
      // Composite progress sink: the legacy UI sink keeps working unchanged,
      // and every callback simultaneously lands on the event feed so the
      // ENGINE event stream carries subagent interior activity (callId namespacing).
      progress: this.makeSubagentProgressSink(config),
      // Subagent resume + bounded budget: propagate the parent session id and
      // (when a stateStore exists) so a re-delegated identical sub-task can
      // continue, and so a single subagent can't burn the whole parent budget.
      parentSessionId: config.sessionId,
      stateStore: config.stateStore,
      verifier: config.verifier,
      // Subagents inherit the parent's escalating failure policy so a transient
      // LLM/API error retries inside the subagent instead of killing it.
      failurePolicy: this.failurePolicy,
      // 插话通道进子 agent（北极星第二步）：同一 steer 队列交给子代理引擎。
      // 父任务被委派工具占住时，插话由干活中的子代理在其 THINK 边界取走。
      takeSteerMessages: config.takeSteerMessages,
      // B3.2：改向与用户插话共用同一条总线；用户插话永远优先。
      enqueueSteer: config.enqueueSteer,
      hasPendingUserSteer: config.hasPendingUserSteer,
      hasPendingModelSteer: config.hasPendingModelSteer,
      // 13.3：宿主装载好的角色 overlay 透传给编排器（spawn 时合并进 system prompt）。
      personaOverlays: config.personaOverlays,
      // P0-3 两柱焊点：父会话同一份记忆库 + 项目域 + 进化总开关透传给编排器
      //（spawn 时检索一次相关经验拼进该支 prompt；关掉即逐字节回到无注入）。
      memory: config.memory,
      // 与 Harness.projectPath() 同源：缺省即空串作用域（无工作区），不能留
      // undefined——子代理检索会退化成全项目搜索。
      memoryProjectPath: config.projectPath ?? '',
      evolutionEnabled: config.evolutionEnabled,
      // Skill 索引（2026-11-12）：宿主的 skills 解析闭包透传，spawn 时实时
      // 解析（同回合安装的 skill 即见），buildSkills 单一出典生成索引段。
      skillsProvider: config.subagentSkillsProvider,
      // 后台委派（2026-11-18 档二）：GUI 路径默认开，config 里的显式 false
      // 是回滚面（编排器自身默认关，嵌入方不会被静默改语义）。
      detachDelegations: config.detachDelegations !== false,
      // 命令复用账本（会话级，宿主建一次）：子 agent 共享同一份而不是各建，
      // 委派出去的测试/构建才不会在账本之外重跑（见 SubagentOrchestratorConfig）。
      ...(config.commandReuse ? { commandReuse: config.commandReuse } : {}),
      // B-P3b-1：支级 worktree 端口（可选；缺席时 isolate 不进模型清单）。
      ...(config.branchWorktree ? { branchWorktree: config.branchWorktree } : {}),
      // 支级 overlay（B-P3a-2b）：开关 + 原始读口（TauriToolAdapter）都在才
      // 生效；缺省关，既有委派用例与写透路径逐字节不变。
      ...(config.branchOverlay
        ? {
            branchOverlay: true,
            branchRawFile: delegate as unknown as BranchRawFilePort,
            branchKeyOf: (pathArg: string) => branchPathKey(config.projectPath ?? '', pathArg),
            ...(branchCommit ? { branchCommit } : {}),
          }
        : {}),
    };
    this.subagentOrchestrator = new SubagentOrchestrator(orchConfig);

    // Wire orchestrator as the executor for AGENT-tagged tools
    this.toolRegistry.setSubagentExecutor(this.subagentOrchestrator);
    // merge_branch 的执行面同样在编排器（它持有支账）；权限闸仍由注册表先跑。
    // overlay 关着时也会挂上：那时没有账，工具返回诚实错误而不是「未知工具」。
    this.toolRegistry.setBranchMergeControl(this.subagentOrchestrator);

    // request_plan 规划控制面（决策边界刀 2）：清单面与执行面分别缝在
    // modelToolsDefs 装配点与 ToolRegistry 按名转发点（stop_branch 同构）。
    if (config.planControl) this.toolRegistry.setPlanControl(config.planControl);
    if (config.userInteraction) this.toolRegistry.setUserInteraction(config.userInteraction);

    // Register subagents in all three registries
    // Include both original BUILT_IN_SUBAGENTS and the new CODING_AGENT_ROLES
    const allSubagents = [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES];
    const subagents = config.subagents ?? allSubagents;
    for (const def of subagents) {
      this.subagentRegistry.register(def);
      this.subagentOrchestrator.register(def);
      this.toolRegistry.register(def);
    }

    // ── 阶段 13.4 — external script tools (MCP-same pathway) ──
    // The host compiled ~/.pure/tools/<name>/TOOL.json into TaggedTools +
    // exec templates; register into ToolRegistry and set the executor that
    // routes execution through the tool adapter's execute_command.
    if (config.externalTools && config.externalTools.length > 0) {
      for (const tool of config.externalTools) {
        this.toolRegistry.register(tool);
      }
      if (config.externalToolExecs && config.externalToolExecs.size > 0) {
        this.toolRegistry.setExternalToolsExecutor(
          this.createExternalToolsExecutor(config.externalToolExecs, config.externalToolQuarantine),
          config.externalToolExecs.keys(),
        );
      }
    }

    // T1 — the observation layer needs to know which tool names are role
    // delegations. The roster is whatever this agent registered above; the
    // predicate keeps the shared observer decoupled from roster types.
    const registeredRoles = new Set(subagents.map((def) => def.name));
    config.observability?.setDelegationRolePredicate((toolName) => registeredRoles.has(toolName));

    // ── MCP Client ──
    if (config.mcpClient) {
      this.mcpClient = config.mcpClient;
      this.toolRegistry.setMCPExecutor(this.mcpClient);
      // Re-register previously discovered tools
      for (const tool of this.mcpClient.getTaggedTools()) {
        this.toolRegistry.register(tool);
      }
    } else if (config.mcpServers && config.mcpServers.length > 0) {
      this.mcpClient = new MCPClient({
        servers: config.mcpServers,
        sessionId: config.sessionId,
        onToolDiscovered: (tool) => this.toolRegistry.register(tool),
        proxyUrl: config.proxyUrl,
        excludedPrefixes: config.mcpExcludedPrefixes,
      });
      this.toolRegistry.setMCPExecutor(this.mcpClient);
      // Deferred connect: call mcpClient.connectAll() from the UI after construction
    }

    // G-3 fix: the ContextEngine carries the LLM so the summary fallback
    // actually runs when a lot of history gets evicted (previously `llm` was
    // omitted → summarizeEvicted was dead code and the summary path never
    // triggered). Built by the shared default harness factory.
    const contextEngine = plumbing.contextEngine;
    // P2-3：recall_history 调同一引擎的已驱逐历史/摘要只读归档（CLI 与 GUI
    // 都经这里装配，无需各自接一遍）。
    if (contextEngine) {
      this.toolRegistry.setHistoryRecall({
        recall: (query, options) => contextEngine.recallEvictedHistory(query, options),
      });
    }

    const promptCompiler = config.promptAssembler ?? new PromptAssembler(config.observability);

    // Model-visible tools = public tools + subagent tools. Subagent tools are
    // AGENT-tagged and filtered OUT of getTools() (the public list); without
    // merging them in here the parent LLM can never see or call them, which
    // makes the whole multi-agent system unreachable. Nested delegation is not
    // exposed: subagents get their own (public-only) tool list via
    // parentToolsDefsProvider, so a subagent cannot spawn a subagent (P0 keeps
    // delegation single-level).
    const modelToolsDefs = (): ToolDefinition[] => sanitizeToolDefs([
      ...this.toolRegistry.getResidentTools(),
      ...this.toolRegistry.getSubagentTools(),
      // 分支控制工具（stop_branch）条件追加：有在飞委派支时才可见。
      ...this.subagentOrchestrator.branchControlToolDefs(),
      // 规划工具（request_plan）条件追加：宿主 PlanControl.defs() 按回合
      // 状态判（首回合且无既存计划才在场），每 THINK 轮随清单重算。
      ...(config.planControl?.defs() ?? []),
      // ask_user 只在宿主注入了交互端口时在场；CLI / 通道没有卡片可画，
      // 清单里不出现，避免模型调用一个注定失败的交互工具。
      ...(config.userInteraction?.defs() ?? []),
      // P1-2：discover_tools 激活的 deferred 工具永远排在清单最尾部，激活
      // 一项不改变前面任何工具的位置（provider 前缀缓存不被插入打断）。
      ...this.toolRegistry.getActivatedDeferredTools(),
    ]);
    this.harness = new Harness({
      sessionId: config.sessionId,
      llm: config.llm,
      tools: this.toolRegistry,
      toolsDefs: config.toolsDefs ?? modelToolsDefs(),
      // Recompute the tool list on every run so tools registered after
      // construction (subagents, MCP tools discovered asynchronously) are
      // visible to the LLM. Only active when the caller did NOT pin toolsDefs
      // (e.g. `[]` in plain-chat mode without a workspace must stay zero tools).
      toolsDefsProvider: config.toolsDefs === undefined
        ? modelToolsDefs
        : undefined,
      budget: config.budget,
      stateStore: config.stateStore,
      memory: config.memory,
      projectPath: config.projectPath,
      workspaceAvailable: config.workspaceAvailable ?? Boolean(config.projectPath),
      promptAssembler: promptCompiler,
      promptBudget: config.promptBudget,
      contextMode: config.contextMode,
      contextModeReason: config.contextModeReason,
      toolProfile: config.toolProfile,
      contextBudgetCapTokens: config.contextBudgetCapTokens,
      observability: config.observability,
      contextEngine,
      // VERIFY phase: run the built-in checks (or the caller's custom verifier)
      // against the final output before declaring completion.
      verifier: this.verifier,
      // Lifecycle hooks + escalating failure policy — previously dead branches
      // in the engine (never injected), now live in every run.
      hooks: this.hooks,
      failurePolicy: this.failurePolicy,
      continueGuard: this.continueGuard,
      llmFor: config.llmFor,
      takeSteerMessages: config.takeSteerMessages,
      takeSyntheticToolCalls: config.takeSyntheticToolCalls,
      gateDelegations: config.gateDelegations,
      subagentEvents: config.subagentEvents,
      maxReadConcurrency: config.maxReadConcurrency,
      workspaceConventions: config.workspaceConventions,
      conventionsPreloaded: config.conventionsPreloaded,
      conventionsDelivered: config.conventionsDelivered,
      commandReuse: config.commandReuse,
      pullTurnParallelNudge: config.pullTurnParallelNudge,
      isDelegationCall: config.isDelegationCall,
      // 后台委派端口（2026-11-18 档二）：编排器就是账本本体——引擎经它取
      // 已结算的后台支结果，收尾前等收齐。子代理引擎自己不带这个端口，
      // 嵌套委派保持同步（maxDepth 1）。
      detachedBranches: this.subagentOrchestrator,
      // 在飞支账本（B3.1）：与 user turn 的 envFacts 同一份 branchView 事实，
      // 引擎在 HANDOVER 里引用它——收尾总结不能把还在飞的支写成完成。
      liveBranchFacts: () => renderBranchLedger(this.subagentOrchestrator.branchView()),
      reflection: config.reflection,
      onAuxUsage: config.onAuxUsage,
      evolutionEnabled: config.evolutionEnabled,
      injectedSkills: config.injectedSkills,
      // 人格轨道 刀 5 — 长会话人格漂移探针（每个回合免层抽查 + 每 8 轮/命中时
      // 一次黄金探针短调用）。GUI 与 CLI 在这里同源打开，关也关在同一处；
      // 触发时机 / 判定口径 / 成本上界见 src/character/drift.ts。
      characterDrift: config.contextMode !== 'chat' && config.toolProfile !== 'live',
    });
  }

  /**
   * 13.4 — executor for external script tools: substitute {param} placeholders
   * in the exec template, then route through the tool adapter's
   * execute_command (permission gate / timeout / cancel all use the existing
   * execute_command pipeline — no new security surface, design stance 3).
   */
  private createExternalToolsExecutor(
    execs: Map<string, ExternalToolExec>,
    quarantine?: ExternalToolQuarantineHost,
  ): ToolAdapter {
    const delegate = this.toolRegistry.getDelegate();
    // Per-tool failure tallies, seeded from the persisted marker so "consecutive"
    // spans restarts — a tool that fails twice per launch would otherwise never
    // reach the threshold and the gate would never fire.
    const tallies = new Map<string, ToolQuarantineState>();
    return {
      getTools: () => [],
      getMetadata: () => ({ isWrite: false }),
      execute: async (toolCall, signal) => {
        const name = toolCall.function.name;
        // Quarantine backstop comes FIRST, ahead of the exec lookup. A dropped
        // tool has no exec template by construction, so checking the template
        // first would answer every stray call with "no exec template" — which
        // reads to the model like a broken manifest, not like a tool that was
        // deliberately stopped. This is the only path that covers the turn in
        // which the tool was just quarantined (the registry-level drop is too
        // late for a call the model already made).
        const known = quarantine ? (tallies.get(name) ?? quarantine.seed(name)) : undefined;
        if (known?.quarantined) return quarantinedToolResult(toolCall.id, name, known);
        const entry = execs.get(name);
        if (!entry) {
          return {
            id: toolCall.id,
            toolName: name,
            error: `External tool "${name}" has no exec template`,
            success: false,
            duration: 0,
          };
        }

        let args: Record<string, unknown>;
        try {
          args = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          args = {};
        }
        const command = substituteExec(entry.exec, args, entry.rawParams ? new Set(entry.rawParams) : undefined);
        // Route as an execute_command call through the same adapter — the
        // permission gate already ran for the tool call itself (Tags.EXTERNAL
        // in the registry), and the adapter's execute_command path handles
        // shell execution, timeout, and output formatting.
        const cmdCall: ToolCall = {
          id: toolCall.id,
          index: toolCall.index,
          function: {
            name: 'execute_command',
            arguments: JSON.stringify({ command, timeout_ms: entry.timeoutMs }),
          },
        };
        const result = await delegate.execute(cmdCall, signal);
        if (!quarantine) return result;
        // Only `broken` counts. A non-zero exit that PRINTED something is a
        // successful run whose answer was "no" (grep without a match, a diff with
        // differences, a test suite with failures) — counting those would kill
        // healthy tools, which is worse than having no gate at all.
        const outcome = classifyExternalToolOutcome(result, {
          aborted: signal?.aborted === true,
          timedOut: looksTimedOut(result),
        });
        const now = Date.now();
        const state = tallyToolOutcome(known ?? quarantine.seed(name), { outcome, now });
        const verdict = quarantineVerdict(name, state);
        const settled: ToolQuarantineState = verdict.kind === 'quarantine'
          ? { ...state, quarantined: true, quarantinedAt: now, reason: verdict.reason }
          : state;
        tallies.set(name, settled);
        // Exactly ONE write per call. Two fire-and-forget writes have no ordering
        // guarantee between them, and a late `record` landing after the
        // `quarantine` write silently un-stops the tool on disk while this
        // process still believes it is stopped.
        quarantine.record(name, settled);
        if (verdict.kind === 'quarantine') {
          quarantine.mark(name, settled, buildQuarantineCard(name, settled, verdict));
        }
        // The call that tripped the line still returns its real result — it
        // already ran, and rewriting it would hide one legitimate outcome.
        return result;
      },
    };
  }

  /**
   * Composite progress sink for the orchestrator: every callback forwards to   * the legacy UI sink unchanged (activity panel keeps its rich model) and
   * simultaneously maps onto the lean shared event shape and publishes to the
   * feed, so the engine event stream carries subagent interior activity
   * namespaced by the delegation toolCallId. Subagents are one activity per
   * emit — the mapping is 1:1, no aggregation.
   */
  private makeSubagentProgressSink(config: CodingAgentConfig): SubagentProgress {
    const feed = config.subagentEvents;
    const ui = config.subagentProgress;
    if (!feed && !ui) return {};
    const publish = (a: SubagentActivity, kind: SubagentActivityEvent['kind']): void => {
      feed?.publish({
        callId: a.callId,
        agentId: a.agentId,
        agentName: a.agentName,
        agentRole: a.agentRole,
        kind,
        state: a.state,
        toolName: a.toolName,
        toolState: a.toolState,
        toolArgsHint: a.toolTrace?.find((t) => t.name === a.toolName)?.args,
        lifecycle: a.lifecycle,
        success: a.success,
        error: a.error,
        summary: a.inputSnippet,
        durationMs: a.durationMs,
        tokensUsed: a.tokensUsed,
        resumed: a.resumed,
        runCount: a.runCount,
        attempt: a.attempt,
        cause: a.retryCause,
        // 第 2 期第四刀：中断结局随一等事件走（'stopped' = 点名停掉/整树取消，
        // 'paused' = 收掉一项先暂停）。
        outcome: a.status === 'paused' ? 'paused' : a.status === 'cancelled' ? 'stopped' : undefined,
      });
    };
    return {
      // 第 2 期第四刀：命中 checkpoint 的续跑额外发一条 branch_resumed 一等
      // 事件（面板/turn 账靠它认血缘），start 本身照发——卡片与 trace 不变。
      onStart: (a) => { publish(a, 'start'); if (a.resumed) publish(a, 'branch_resumed'); ui?.onStart?.(a); },
      // 北极星第二步: a steer receipt rides the onState channel but bridges as
      // its own event kind so the transcript card can render 📨, not a state blip.
      onState: (a) => { publish(a, a.lifecycle === 'steered' ? 'steered' : a.lifecycle === 'waiting' ? 'waiting' : a.lifecycle === 'retrying' ? 'branch_retrying' : 'state'); ui?.onState?.(a); },
      onTool: (a) => { publish(a, 'tool'); ui?.onTool?.(a); },
      // 阶段 12: a pause lands on the onDone channel (it IS terminal for this
      // run) but must not read as "✓ 交付" or "✗ 中断" on the transcript card.
      // 第 2 期第四刀：暂停与停掉统一成一等事件 branch_aborted（结局在
      // outcome 里：paused / stopped），卡片/ trace 按 outcome 分好 ⏸ 与 ⏹。
      onDone: (a) => { publish(a, a.status === 'paused' || a.status === 'cancelled' ? 'branch_aborted' : 'done'); ui?.onDone?.(a); },
      onError: (a) => { publish(a, a.status === 'paused' || a.status === 'cancelled' ? 'branch_aborted' : 'error'); ui?.onError?.(a); },
      // B-P3a-4：结算后合并改变了支账——只走 UI 通道，不伪造一条新的
      // 结算事件（事件日志里这次委派仍只有一条 done/error）。
      onMergeState: (a) => { ui?.onMergeState?.(a); },
    };
  }

  /** Check if a tool call is permitted. */
  async checkPermission(ctx: PermissionContext): Promise<PermissionDecision> {
    return this.permissionManager.askUser(ctx);
  }

  /** Run the agent on a user prompt — the main entry point. */
  async *run(
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    images?: MessageImage[],
    hardStopSignal?: AbortSignal,
  ): AsyncGenerator<EngineEvent, void, void> {
    yield* this.harness.run(systemPrompt, userPrompt, signal, images, hardStopSignal);
  }

  /** Continue an existing session with a follow-up prompt. */
  async *continueTurn(
    systemPrompt: string,
    messages: Message[],
    newUserPrompt: string,
    signal?: AbortSignal,
    images?: MessageImage[],
    hardStopSignal?: AbortSignal,
    userInternal?: boolean,
    llmOverride?: LLMAdapter,
  ): AsyncGenerator<EngineEvent, void, void> {
    yield* this.harness.continueTurn(systemPrompt, messages, newUserPrompt, signal, images, hardStopSignal, userInternal, llmOverride);
  }

  /** Get the underlying Harness instance (for advanced use). */
  getHarness(): Harness {
    return this.harness;
  }
}
