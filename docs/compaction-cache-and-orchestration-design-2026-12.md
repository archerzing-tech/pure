# 压缩缓存窗口对齐 × 编排自主度下放：详细设计（2026-12）

> 状态：设计稿（未施工）。锚：`6561503`（v4.11.7 发布后）。决策依据：[decision-boundary-2026-11.md](decision-boundary-2026-11.md)、[prompt-cache-blueprint-2026-11.md](prompt-cache-blueprint-2026-11.md)、[parallel-window-utilization-2026-11.md](parallel-window-utilization-2026-11.md)、[agent-comparison-2026-12.md](agent-comparison-2026-12.md)。
> 取数：读本仓库 v4.11.7 源码与 2026-12-01 两路定点勘探；不引用未经同题对照的「谁更强」分数。本文只回答「怎么改」，按分期给施工单。
> 判据先行：两块都属于**机制工程**，不是提示词工程。压缩是物理不变量 + 有披露（决策边界 §二 C 档，已有定调「自动压缩=C」）；编排下放照 `stop_branch` 判例的形状——**何时做、做什么归模型；怎么做成、物理上限、终态保证留宿主**。

## 〇、总纲

| | 现在 | 目标 | 归属判据 |
|---|---|---|---|
| 压缩时机 | 静态 85%→70%，三套触发互不通气 | 由缓存窗口状态调度：窗口内不打到正在热的缓存，到期点压，压后冷却一整窗 | 物理不变量 + 现状披露（C） |
| 编排 | 模型能选角色/任务书/detach/停支；预算、拓扑、收口、权限全在宿主 | 把「现状与可选项」摆到模型面前，新增模型驱动的改向/依赖/预算表达；红线不动 | 模型决策 + 系统手脚 + 物理不变量 + 契约 |

两条线共用三条工程纪律：

1. 新逻辑优先放 `src/shared/` 纯函数模块；顶层不静态 `import 'node:*'`（改完跑 `bun run check:worker`）。
2. 压缩结果只落 `modelContext.messages`；`transcript` / `uiState` / `events` 分层不动，展示侧缩略图不反向喂模型。
3. 人格层（`src/character/`、`character_core`、`character_expression`）不删不改写；前缀稳定区不得为了省 token 再动。

---

# A. 压缩调度对齐 prompt cache 窗口

## A1. 现状与病灶（带锚）

- 三套触发互不知情：引擎发送前主动 `AgentLoopEngine.ts:664-711`（`needsCompaction` 85%）、provider 拒绝后反应式 `:846-965`（`force+aggressive`）、宿主 idle 预压缩 `chat.ts:10075-10131 / 10148-10221`、`cliRepl.ts:1267-1297`；另在 `Harness.ts:821-832`（continueTurn）与 `:618-630`（resume）同步 `trim()`。
- 阈值是常量：`ContextEngine.ts:148-149` `PROACTIVE_COMPACT_TRIGGER=0.85` / `TARGET=0.7`；`:169` `AGGRESSIVE_BUDGET_RATIO=0.7`。`compact(...,{soft})` 已支持注入 trigger/target（`:752-756`），但调用方全部硬编码。
- 缓存只在**观测/计费/断点**三处存在：`TokenUsage.cacheHitTokens/cacheMissTokens`（`types.ts:192-200`）、`normalizeTokenUsage()`（`usage.ts:61-82`）、`CacheObservation`（`promptObservability.ts:90-96`）、`endpointCacheQuality.ts`（12 笔滑窗 + 30min 全 miss 断档重置，文件头明写「只聚合事实让模型/用户看得见，宿主不自动降权」）、Anthropic 三处 `cache_control`（`DeepSeekAnthropicAdapter.ts:289-334`）。
- **断链点**：`AgentLoopEngine.ts:780-786` 把完整 `chunk.usage` 只取 `promptTokens` 喂 `observePromptUsage()`，同一帧的 `cacheHitTokens/cacheMissTokens` 被丢弃；`ReactiveContextCompactor.observePromptUsage?()`（`types.ts:369`）签名也只有 promptTokens。
- 任何压缩都改写历史：L1 工具结果占位 `:336-429`、L1b 写正文 `:484-522`、L2 摘要插入 `:1122-1157`、L3 回填 `:1159-1194`；`ContextEngine.ts:839-844` 注释已承认「invalidate provider cache breakpoints after that point」。L2/L3 插的 system 块在 `[baseSystem, summary, rehydration, ...retained]`（`:1189-1194`）里位于断点之后，改动必然让后续前缀重算。
- 空闲槽现成但未联动：容量停 → `autoContinue.ts:18,47-51` 的 1.2s 间隙（`chat.ts:9504-9543`），`roundClosePlane.ts:202` 的 `autoContinuePending()` 让路契约；idle 调度有 generation/sessionId/数组引用三重守卫（`chat.ts:10148-10221`），必须保留。
- provider 预算元数据无缓存维度：`PromptBudgetConfig`（`providers.ts:26-38`）只有窗口/输出预留/安全余量。

**诊断**：不是「压缩不够快」，是「压缩打在缓存最热的时候」。缓存命中率高时压一次，等于把已经付过 prefill 的前缀作废；压完又立刻进入下一轮高频改写，缓存永远热不起来。

## A2. 目标与非目标

目标：
1. 把缓存命中/窗口状态**喂给压缩决策**（只补这条断链，不改观测链）。
2. 软档压缩优先落在「缓存已失效」的时刻；热窗内默认不压（硬预算除外）。
3. 压缩后进入**冷却期**，至少一整窗内不做第二次改写，让新前缀有机会被缓存。
4. 全过程中把状态**照给模型/用户看**，不静默。

非目标：
- 不让模型决定何时压缩（决策边界 C 档已定；增加模型侧 `compact_context` 工具会引入抖动，v1 不做）。
- 不改 `endpointCacheQuality.ts` 的「只读展示」定性，也不让它自动降权 provider。
- 不引入跨会话的 cache 持久化（会碰 `SessionSnapshotV3`，最后手段）。

## A3. 纯策略模块（新增 `src/shared/cacheWindow.ts`）

### A3.1 数据形状

```ts
// 纯类型，无 node:*，无 IO。注释写「为什么」。
export interface CacheWindowSample {
  at: number;                 // Date.now()
  provider: string;
  model: string;
  promptTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  prefixGen: number;          // 压缩代次：压缩一次 +1，用于判定「这次命中是否属于新前缀」
}

export interface CacheWindowConfig {
  ttlMs: number;              // provider/model 策略；未知 = 0 → 退化为现有行为
  minWarmReads: number;       // 默认 2：写缓存后至少命中两次才值得为它等待
  deferGuardMs: number;       // 默认 120000：剩余不足则不再 defer，反正马上到期
  hardMarginTokens: number;   // 硬预算余量；低于它，缓存让位于物理不变量
  maxSamples: number;         // 默认 12，与 endpointCacheQuality 滑窗同量级
}

export interface CacheWindowState {
  samples: CacheWindowSample[];
  lastWriteAt: number | null;
  lastCompactionAt: number | null;
  prefixGen: number;
  warmReads: number;          // 同代次内 hit>0 的次数
}

export type CompactionAction = 'none' | 'defer' | 'compact-now';

export interface CompactionSchedule {
  action: CompactionAction;
  trigger: number;            // 交给 compact(...,{soft}) 的 trigger
  target: number;
  reason: 'hard-budget' | 'manual' | 'cache-cold' | 'warm-window' | 'window-expiring' | 'cooldown' | 'below-soft';
  remainingMs: number;        // 窗口剩余；未知 TTL 记 0
  disclosure: string;         // 事实行，进 user turn 的 <task_context>
}
```

### A3.2 纯 API

```ts
export function emptyCacheWindowState(): CacheWindowState;
export function observeRequestUsage(
  state: CacheWindowState, usage: TokenUsage, now: number, cfg: CacheWindowConfig,
): CacheWindowState;                       // 纯：返回新状态，不改入参
export function noteCompaction(
  state: CacheWindowState, at: number, cfg: CacheWindowConfig,
): CacheWindowState;                       // prefixGen+1、warmReads=0、lastWriteAt=null
export function planCompaction(
  state: CacheWindowState, budget: { estimatedTokens: number; maxTokens: number; toolTokens: number },
  now: number, cfg: CacheWindowConfig, force?: boolean,
): CompactionSchedule;
```

`resolveCacheWindowConfig(provider, model, overrides?)` 单独放 `src/shared/cacheWindowPolicy.ts`：默认未知 TTL（0）；只有显式配置的 provider/model 才启用 defer。**未配置即退回今天的静态行为**，避免在没有真 TTL 依据时误判。

### A3.3 判定顺序（短路，先硬后软）

| # | 条件 | 动作 | 理由 |
|---|---|---|---|
| 1 | `force`（用户 `/compact`、provider 400、estimated ≥ max−hardMargin） | `compact-now`，`aggressive`，reason=hard-budget/manual | 物理不变量压倒缓存经济 |
| 2 | `now - lastCompactionAt < ttlMs` 且非 #1 | `compact-now`，reason=cooldown，**trigger 抬到 0.95** | 压完立刻再压是纯浪费；只在逼近硬线时才允许 |
| 3 | `ttlMs===0` 或 `warmReads===0` 或 `remainingMs<=0` 或连续全 miss | 按现有 85→70，`compact-now`，reason=cache-cold | 没有可保的缓存，行为与今天一致 |
| 4 | 超软线（≥trigger）且 `warmReads>=minWarmReads` 且 `remainingMs>deferGuardMs` | `defer`，trigger 保持 85、target 70，reason=warm-window | 缓存还热，等它自然到期再一次性改 |
| 5 | 超软线且 `remainingMs<=deferGuardMs` | `compact-now`，reason=window-expiring | 缓存本来就要失效，此刻改不额外付费 |
| 6 | 未超软线 | `none`，reason=below-soft | 不变 |

`disclosure` 只说事实，不说指令，例如：
`cache window: 62% hit · 2 warm reads · ~3m left · compaction deferred at 85%`。
这是决策边界 §二的「现状注入」，不是「满足条件就做」的硬触发。

### A3.4 状态机

```
cold ──首次 hit>0──> warming ──第 2 次命中──> live
  ↑                                            │
  │                                    TTL 到期 / 全 miss
  │                                            ↓
  └──────── compact-now ────────> expiring ────┘
                  │
                  └─ noteCompaction → cold（prefixGen+1，冷却 ttlMs）
```
任意状态下 hard-budget 可跃迁到 compact-now，不受 cooldown 阻拦。

## A4. 接线点（文件级）

| 缝 | 改动 | 约束 |
|---|---|---|
| `types.ts:350-376` `ReactiveContextCompactor` | 加可选 `observeRequestUsage?(usage, now?)`、`suggestCompaction?(budget, now?)`；保留旧 `observePromptUsage?` 兼容嵌入式调用方 | shared/types 不 import harness |
| `ContextEngine.ts:795-804` | 旁挂 `CacheWindowState`；`observePromptUsage` 保留并委托给 `observeRequestUsage`（usage 字段缺则记 miss 未知）；新增 `suggestCompaction()` 调纯策略 | 不改 L1/L2/L3 内部；`compact()` 继续接受 `{soft}` |
| `AgentLoopEngine.ts:780-786` | 把完整 `chunk.usage` 传 `observeRequestUsage(usage)` | 现有 usage 校准测试 `AgentLoopEngine.test.ts:3550-3572` 需扩断言而不破坏 |
| `AgentLoopEngine.ts:664-711` | `compactBeforeSend` 前问 `suggestCompaction()`：`defer` 则跳过压缩并把 disclosure 作为 internal user 注入件随下一轮送达；`compact-now` 照旧；`hard` 用 aggressive | 注入件走 user turn，不碰 system 前缀；`ContextCompactRetry` 事件不变 |
| `AgentLoopEngine.ts:846-965` 反应式 | provider 教会真实窗口后同步更新 `hardMarginTokens`，仍 `force+aggressive` | 不动 400 解析逻辑 |
| `chat.ts:10075-10131,10148-10221` / `cliRepl.ts:1267-1297` | idle 预压缩加 TTL 闸门：`suggestCompaction().action==='compact-now'` 才跑；保留 generation/sessionId/数组引用三重守卫与双重让渡 | 不碰 toast 冷却与 `preCompactedMessages` 通道 |
| `chat.ts:9504-9543` + `autoContinue.ts:119-169` + `roundClosePlane.ts:202` | 容量停的 1.2s 间隙：若 schedule 为 `compact-now`，在续跑前先压缩；defer 则原样续跑 | 必须与 `autoContinuePending()` 让路契约协调，不能新增长任务堵主线程 |
| `providers.ts` / `modelCapabilities.ts` | **不改预算字段**；TTL 策略单独在 `cacheWindowPolicy.ts`，避免混进 token 预算语义 | 生成物/契约测试按源码文本断言，新增文件不触碰旧字符串 |
| `envFacts`（GUI `chat.ts` / CLI `cliRepl.ts` 双面） | 加一行 cache window 事实（disclosure） | 双面同步；L0 常驻段不动 |
| UI 统计面板（`main.ts` `renderSessionStats`） | 复用现有 cache hit/miss/bar，加「压缩：已排期/已推迟/冷却中」状态行 | 不改预算行语义（预算讲水位、面板讲命中，既有判例） |

## A5. 验收口径

单测（新增 `src/shared/__tests__/cacheWindow.test.ts`）：
- 未知 TTL → 85% 即压（与今天逐字节一致）；
- 热窗 + 2 次命中 + 剩余 > guard → defer，disclosure 含 `deferred`；
- 剩余 ≤ guard → compact-now，reason=window-expiring；
- 压缩后冷却期内第二次超软线不压（除 hard）；
- hard 越过 cooldown 立即压；
- `observeRequestUsage` 不改入参、滑窗上限、缺字段按 miss 未知；
- `noteCompaction` 清 warmReads 并 +1 代。

集成测试：
- `AgentLoopEngine.test.ts` 扩 usage 用例：usage 带 `cacheHitTokens` 时 `observeRequestUsage` 收到完整对象；schedule=defer 时不触发 `compactBeforeSend` 且有 disclosure 注入。
- `ContextEngine.test.ts` 现有 60+ 例（尤其 `:759-848` 静态 85/70、usage 校准）零回归。
- `cliPreCompact.test.ts` / `chat.test.ts` 的源码文本断言：保留 `soft: { trigger: 0.85, target: 0.7 }` 字面量与 `messages !== source` 守卫。

真机验收（付费端点，free 池不作验收面，沿用 blueprint P1 口径）：
- 指标：`cacheHitTokens/promptTokens` 逐轮比值、每 100 轮压缩次数、p95 TTFT。
- 判据：命中率不下降、压缩次数不增加、无硬预算越界；达标才把 `minWarmReads`/`deferGuardMs` 调参。
- 回滚：不落盘新状态字段；关掉 TTL 配置即回退静态行为，零存档迁移。

## A6. 分期

- **A-P0（零行为风险）**：只补 usage 断链 + 纯策略模块 + 单测。TTL 默认未知 → 行为不变。
- **A-P1**：接 `suggestCompaction` 到发送前主动档与 idle 槽；披露行双面接线。
- **A-P2**：接 autoContinue 容量间隙；真机取数后调参；再考虑是否把 L2/L3 摘要改到断点之后（会动产物顺序与大量断言，单列一刀）。

---

# B. 编排自主度下放

## B1. 现状：模型已经能表达什么，宿主还握着什么

**模型已有决策权**（不要重复下放）：角色/任务书、`relay.as/from` 声明链、`detach:false` 同步、`stop_branch` 点名停/暂停、是否 fan-out（`wantsDelegationScale` 仅决定教学在不在场）。判例锚：`docs/decision-boundary-2026-11.md:79`（stop_branch：「何时停归模型，怎么停归工具」）、`parallel-window-utilization-2026-11.md:36-69`（detach 工具层落点）。

**宿主仍握着的 ★ 落点**（勘探报告 §7）：
- `SubagentOrchestrator.execute/shouldDetach/startDetached`（`:554-628`）：kill switch + relay + 并发 6 决定后台与否；
- `getTools/getSubagentTools`（`:397-411`、`ToolRegistry.ts:255-259`）：委派可表达面由宿主注入 `relay/detach`；
- `runDelegation` 的 depth gate（`:682-693`）、`deriveSubagentBudget`（`:168-197`）、watchdog/分段（`:809-851,1009-1033`）；
- `abortBranch/pauseBranch/executeStopBranchTool`（`:1363-1448`）与 `BranchLifecycle.apply`（`branchLifecycle.ts:106-115`）：何时停已下放，怎么停/怎么记账仍在宿主；
- `gateDelegations/planTakeoffGate`（`delegationControl.ts:95-111`、`steerTargeting.ts:111-126`）：出生前取消靠宿主区分词匹配（此时无 callId 可点名）；
- `AgentLoopEngine` 终局闸（`:1768-1840`）与 `FailurePolicy.decide`（`FailurePolicy.ts:81-297`）；
- `wantsDelegationScale`（`promptLayers.ts:645-651`）+ `PromptAssembler.buildRequestDetailFragments`（`:359-376`）：正则替模型判断「这个请求要不要看拆活教学」；
- `worktreeBinding.resolveSessionWorkspace`（`:50-110`）：隔离粒度是会话不是支；
- `PermissionManager.askUser`（`:47-101`）+ `ToolRegistry.executeRouted`（`:506-564`）：子代理每次工具调用仍走同一权限闸。

## B2. 下放判据

可下放的本质是**把现状与可选项摆到模型面前**（决策边界 §二），不是把机械手交出去：

| 下放 | 形状 | 归属 |
|---|---|---|
| 改向正在跑的支 | `steer_branch` 工具：模型点名 + 给指令；宿主用既有 `steerBus` 定向投递 | 模型决策何时改向；宿主负责投递/配对/记账 |
| 支间依赖与顺序 | 委派参数 `depends_on`，模型声明 DAG；宿主做拓扑校验与就绪调度 | 模型决策结构；宿主执行调度 |
| 支预算分配 | 委派参数 `budget`，在硬上限内由模型分配；宿主钳制并如实回告 | 模型决策分配；宿主保物理上限 |
| 拆分教学在场 | 取消 `wantsDelegationScale` 正则，短版常驻 + 按需取详细机制 | 模型决定是否看；宿主不再替它判场景 |
| 失败策略现状 | envFacts 补失败账本事实（同类计数、距 stop 的剩余额度） | 模型定策略；宿主执行 stop |

红线（不可下放，逐条对应勘探报告 §7）：
1. 权限闸 `PermissionManager` / `hostAuthorized`，role 的 `riskLevel/tags` 只能由宿主清单/用户配置声明；
2. `depth/maxDepth`、`deriveSubagentBudget` 上限、`MAX_DETACHED_BRANCHES=6`、watchdog、`hardMaxTime` 分段；
3. tool_call ↔ ToolResult 配对、`deferred` 收执必结算、终局闸等后台支收齐；
4. `PAUSE_ABORT_REASON` vs `BRANCH_ABORT_REASON` 消歧、`stableSessionId` 哈希口径、`trimUnresolvedToolCalls` 存档卫生；
5. `FileLockManager`、`FileWriteOwnership`（`main` vs `agentId`）、会话级 worktree 归属；
6. **UI 活动面板不是模型反馈**：`SubagentActivity` 事件只给人看（`insertionMessaging.ts:11` 已退役机械播报），模型只见 `ToolResult`、后台结算内部消息、`SteerInjected`；新增能力必须走模型可见通道，不能靠 UI 暗示。

## B3. 能力设计

### B3.1 分支现状账本（P0，零行为风险）

把 `live_branches` 花名册从「名字列表」升级为**事实账本**，进 `buildEnvFacts`（GUI/CLI 双面）与 `Harness.buildContext` 的 `EngineContext`：

```
live_branches:
- call_id=ag-79a5ed05 role=code_editor state=running elapsed=2m14s tokens=18k
  deliverable=src/ui/foo.ts · steerable=yes · depends_on=-
- call_id=ag-... role=researcher state=queued reason=depends_on(ag-79a5ed05)
```
字段全部来自 `SubagentOrchestrator.branchView()` / `SubagentActivity` 的地面真相，措辞是 roster 不是 order（沿用 adaptiveControl 的 A3 判例）。不在场时不注入空块。

### B3.2 `steer_branch` 工具（P1）

**schema**（与 `STOP_BRANCH_TOOL_DEF`，`SubagentOrchestrator.ts:1456-1468`，并列）：
```ts
{
  name: 'steer_branch',
  input_schema: {
    call_id: string,
    instruction: string,
    reason?: string
  }
}
```

执行链：
1. `branchView(call_id)` 核实在飞；不命中 → 诚实错误 + 当前在飞名单（与 stop_branch 的自纠口径一致，`:1419-1448`）。
2. 冲突优先级：**用户插话 > 模型 steer**。用户插话的 `steerBus` 条目先消费；若该支已有 pending 用户 steer，模型工具返回「已被用户指令占用」，不改向。
3. 投递走既有 `steerBus` 定向通道（`steerTargeting.ts:54-91`），注入子引擎为 internal user 消息；子支下一 THINK 看到，不新增 tool_call/result 配对。
4. 记账：`SteerInjected` 观测 + `branch_steered` 事件（`types.ts:765-808`）+ `sessionLedger`；trace 上限 20 条不变。
5. 权限：与 stop_branch 同口径**不设权限卡**（非破坏），但全程可审计。

生命周期：`BranchLifecycle` 的 `steered` 状态已在（勘探 §1.4），只补转移合法性与 `describe()` 文案，终态规则不动。

### B3.3 `depends_on` 依赖编排（P2）

委派工具 schema 增 `depends_on?: string[]`（值域：同批 `relay.as` 名或已受理 callId）。

宿主侧：
- `planRelayLevels`（`relayPipeline.ts:80-188`）扩成通用 DAG 拓扑校验：成环/自依赖 → 工具返回诚实错误，不静默排队；
- 依赖未结算的支进入 `queued`（`branchLifecycle.ts` 已有该态），**受理收执照旧 `deferred:true`**，但 watchdog/`hardMaxTime` 从真正起飞时刻开始计时，不从受理时刻；
- 依赖支 `settled` 后由宿主调度起飞；依赖支 `stopped/failed` 时**不自动重派**，把事实作为 internal user 消息送达父模型，由模型决定改派/放弃；
- 终局闸（`:1768-1840`）把 `queued` 支也纳入等待集合，避免草稿把未起飞的活说成完成；
- 与 `detach` 共存：`detach:false` 且有未满足依赖时退回同步等待（不拒绝、不丢活），沿用现有退回同步先例（detach 测试 `:168-192`）。

### B3.4 预算分配（P1）

委派工具增 `budget?: { maxTurns?: number; maxTokens?: number; maxWallMs?: number }`：
- `deriveSubagentBudget`（`:168-197`）的硬上限（20 turns / 100k / 30min / 10min 单片 / 90s 首字）只做**向下钳制**；
- 钳制后把请求值与实测值一起回告，例如 `budget requested 200k → clamped 100k (host ceiling)`；
- 模型可调低不可调高；为零/负数按非法参数拒绝；
- 不新增跨会话预算账，避免碰快照。

### B3.5 拆分教学常驻化（P0）

`wantsDelegationScale`（`promptLayers.ts:645-651`）的正则判断是典型「宿主替模型判场景」。改为常驻短版 `PARALLEL_SCOPE_NOTE`（一两句：可派角色 roster 是选项不是命令、窗口是贵的别空等、收执不是产出），详细机制段保留按需（由 `discover`-式检索或模型主动取）。删掉请求文本正则后，`PromptAssembler.test.ts` 相关闸门用例同步改；常驻体积需过 `promptLayers.test.ts:104` 的体积红线。

### B3.6 失败现状注入（P2，可选）

把 `FailurePolicy` 的同类计数、距 degrade/stop 的剩余额度、`FailureLedger` 的 dead-end 摘要作为事实行进 envFacts（处方化，参考 A7 研究收束令的措辞判例：「预算线是宿主抬的，证据够不够是你的事」）。stop 仍由宿主确定性执行，模型只拿到「还剩多少空间」的事实。

## B4. 分期、验收、回滚

| 期 | 内容 | 验收判据 |
|---|---|---|
| B-P0 | B3.1 账本 + B3.5 教学常驻 | `live_branches` 事实与 `branchView()` 一致；无支时零注入；常驻体积红线过；插话/委派相关 prompt 测试零回归 |
| B-P1 | B3.2 `steer_branch` + B3.4 `budget` | 定向投递只到被点名支；用户插话优先级；不命中自纠；无 tool 配对破坏；钳制回告；`SubagentOrchestrator.test.ts:894-978` steer 用例与 `:506-572` 预算用例扩展而非改写 |
| B-P2 | B3.3 `depends_on` + B3.6 失败现状 | DAG 起飞顺序、成环拒绝、依赖失败给事实不自动重派、queued 超时起算、终局闸纳入 queued；`SubagentOrchestrator.detach.test.ts` 三退回同步用例零回归 |
| B-P3（不推荐立即做） | relay 运行中追加阶段 / 支级 worktree | 需先建立支级隔离与合并契约（`worktreeBinding` + `FileWriteOwnership` 现状不够），另立文档 |

回滚：全部能力以工具 schema 条件在场 + kill switch 控制（沿用 `detachDelegations` / `PURE_DETACHED_DELEGATION` 形态）；不落新的存档字段，`SessionSnapshotV3` 不动。

## B5. 风险

1. **模型 steer 与用户插话打架**：必须以用户意志为契约优先，否则会把「用户已改向」悄悄覆盖。
2. **queued 支造成终局闸过长**：依赖链长时终局等待放大；给 queued 支单独墙钟上限（从受理起算的绝对上限），到点按诚实失败结算并送达事实。
3. **预算参数变成提示词游戏**：钳制回告必须逐次真实，不能只回告不执行；否则模型会以为放开了额度。
4. **教学常驻把体积顶破红线**：短版只放形状，不放流程步骤（决策边界 §三「流程规则越位」）。
5. **把 UI 当模型反馈**：任何新状态必须走 `ToolResult` / 内部消息 / `SteerInjected`，不能只在 rail 面板显示就以为模型知道了。

---

# C. 两块合并后的施工顺序建议

1. A-P0 + B-P0（纯逻辑与事实面，零行为变化）→ 全量 `bun test` + `bun run typecheck` + `bun run lint:conventions`。
2. A-P1（压缩调度）→ 真机付费端点取 cache 命中率基线，确认无回归后再 A-P2。
3. B-P1（steer + budget）→ 观察模型实际使用率与冲突率，再决定 B-P2 是否值得。
4. 两块都不要把「模型自主」当成口号：每次下放都要能回答「这是决策还是机械手」，答不出就留在宿主。
