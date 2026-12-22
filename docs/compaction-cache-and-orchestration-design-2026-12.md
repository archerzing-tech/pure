# 压缩缓存窗口对齐 × 编排自主度下放：详细设计（2026-12）

> 状态：设计稿（**A-P0/P1/P2/P3/P4 与 B-P0/B-P1 已落并提交；B-P2 两步（本批 DAG + 跨批 queued）与 B3.6 失败现状注入已落，含排队/起止时刻披露；B-P3a-1 已落（纯函数 + 20 例）与 B-P3a-2a 已落（账本 + 上限 + 摘要，16 例，2026-12-04）；B-P3a-2b（overlay 包装/结算 + GUI 开关）、B-P3a-3（`merge_branch` + CLI/GUI 两面原子写端口）与 B-P3a-4（工作台待合并/已合并披露）已落 2026-12-05；B-P3b-1（`isolate: 'worktree'` 支级 git 工作树 + 整支合并）已落 2026-12-05，B-P3c 不做**）。A 线 2026-12-01 改为**观测驱动、无 TTL 表**；A-P1 落码时修正了 `deferHeadroomRatio` 与 85% 软线的互斥取值。A-P4 的实际落点不是搬消息顺序，而是拆 system 块：基础 system 保留缓存断点，摘要/回填作为独立块排在其后。落点锚：`982393a`（v4.11.8 后的 B3.6）。A7（2026-12-10 小窗口预算与新会话压缩判例）已落，见 §A7。A8（2026-12-22 预填充守卫与首块超时救援按载荷收缩）已落码待提交，见 §A8。决策依据：[decision-boundary-2026-11.md](decision-boundary-2026-11.md)、[archive/prompt-cache-blueprint-2026-11.md](archive/prompt-cache-blueprint-2026-11.md)、[parallel-window-utilization-2026-11.md](archive/parallel-window-utilization-2026-11.md)、[agent-comparison-2026-12.md](agent-comparison-2026-12.md)。
> 取数：读本仓库 v4.11.7 源码与 2026-12-01 两路定点勘探；不引用未经同题对照的「谁更强」分数。本文只回答「怎么改」，按分期给施工单。
> 判据先行：两块都属于**机制工程**，不是提示词工程。压缩是物理不变量 + 有披露（决策边界 §二 C 档，已有定调「自动压缩=C」）；编排下放照 `stop_branch` 判例的形状——**何时做、做什么归模型；怎么做成、物理上限、终态保证留宿主**。
> 锚口径（2026-12-04 复核）：文内 `file:line` 已逐条对过当时代码，**符号名是权威锚**（行号随提交漂移）；同日修正七处描述漂移——`noteCompaction` 实为两参、`cacheWindow.test.ts` 现 25 例、`chat.test.ts` 锁的是 idle 可取消性而不是 85/70 字面量、`BranchLifecycle` 没有 `queued` 态、`buildRequestDetailFragments` 仍保留、反应式学到的是整份预算而不是 `hardMarginTokens`。

## 〇、总纲

| | 现在 | 目标 | 归属判据 |
|---|---|---|---|
| 压缩时机 | 静态 85%→70%，三套触发互不通气，命中信息在内循环被丢弃 | 由**实测命中序列**调度：连续命中就推迟，首次 miss 或硬预算就压，压后按发送轮次冷却；stale-write 不被推迟 | 物理不变量 + 现状披露（C） |
| 编排 | 模型能选角色/任务书/detach/停支；预算、拓扑、收口、权限全在宿主 | 把「现状与可选项」摆到模型面前，新增模型驱动的改向/依赖/预算表达；红线不动 | 模型决策 + 系统手脚 + 物理不变量 + 契约 |

两条线共用三条工程纪律：

1. 新逻辑优先放 `src/shared/` 纯函数模块；顶层不静态 `import 'node:*'`（改完跑 `bun run check:worker`）。
2. 压缩结果只落 `modelContext.messages`；`transcript` / `uiState` / `events` 分层不动，展示侧缩略图不反向喂模型。
3. 人格层（`src/character/`、`character_core`、`character_expression`）不删不改写；前缀稳定区不得为了省 token 再动。

---

# A. 压缩调度对齐（观测驱动，无 TTL 表）

## A1. 现状与病灶（带锚）

- 三套触发互不知情：引擎发送前主动 `AgentLoopEngine.ts:734-800`（`suggestCompaction` → `compactBeforeSend`，无排期器时才退回 `ContextEngine.needsCompaction` 85%）、provider 拒绝后反应式 `AgentLoopEngine.ts:1034-1263`（`force+aggressive`）、宿主 idle 预压缩 `chat.ts:10166-10340`、`cliRepl.ts:1320-1352`；另在 `Harness.ts:629`（resume）与 `:832`（continueTurn）同步 `trim()`。
- 阈值是常量：`ContextEngine.ts:167-168` `PROACTIVE_COMPACT_TRIGGER=0.85` / `TARGET=0.7`；`:188` `AGGRESSIVE_BUDGET_RATIO=0.7`。`compact(...,{soft})` 已支持注入 trigger/target，`compactBeforeSend` 也接绝对水位（`ContextEngine.ts:772-790`），但 max 未知时调用方仍硬编码 85/70。
- 缓存只在**观测/计费/断点**三处存在：`TokenUsage.cacheHitTokens/cacheMissTokens`（`types.ts:209-211`）、`normalizeTokenUsage()`（`usage.ts:61-83`）、`CacheObservation`（`promptObservability.ts:90-96`）、`endpointCacheQuality.ts`（12 笔滑窗 + 30min 全 miss 断档重置，文件头明写「只聚合事实让模型/用户看得见，宿主不自动降权」）、Anthropic 协议三处 `cache_control`（`DeepSeekAnthropicAdapter.ts:259-356` 与 Rust `lib.rs:15270-15324` 两份镜像）。
- **断链点**：`AgentLoopEngine.ts:900` 把完整 `chunk.usage` 只取 `promptTokens` 喂 `observePromptUsage()`，同一帧的 `cacheHitTokens/cacheMissTokens` 被丢弃；`ReactiveContextCompactor.observePromptUsage?()`（`types.ts:394`）签名也只有 promptTokens。
- 任何压缩都改写历史：L1 工具结果占位 `ContextEngine.ts:355-490`、L1b 写正文 `:491`、L2 摘要插入 `:1252-1259`、L3 回填 `:1273-1299`；`ContextEngine.ts:934` 注释已承认「invalidates provider cache breakpoints after that point」。L2/L3 插的 system 块在 `[baseSystem, summary, rehydration, ...retained]`（`:918-928`）里原先被适配器拼进同一个带 `cache_control` 的 system 块，断点被顶到摘要之后——每次压缩都改写断点前的全部 system+tools。A-P4 拆块后，断点留在基础 system 末尾，摘要/回填作为后继块不带断点。
- 空闲槽现成但未联动：容量停 → `autoContinue.ts:18` 的 `AUTO_CONTINUE_DELAY_MS=1200`（调度参数在 `:119`），`chat.ts:9557-9600`，`roundClosePlane.ts:202` 的 `autoContinuePending()` 让路契约；idle 调度有 generation/sessionId/数组引用三重守卫（`chat.ts:10237-10300`），必须保留。

**2026-12-01 复核的两处补正**（上一版设计稿未覆盖）：

1. **`needsCompaction` 有两个触发，不只预算。** `ContextEngine.ts:808-825` 除 85% 预算外还有「过期写入正文」（microcompaction）触发——中等任务（32k 窗口，实测 4×12k ≈ 1.6 万 token）永远到不了 85%，靠的就是它。任何压缩排期器都必须把这条触发当作**不可推迟**的独立理由：它省的是「同一段正文每轮重发」的固定成本，与缓存命中率无关。
2. **provider 的缓存 TTL 不可知，不能作为调度轴。** 仓库里只有 anthropic 协议显式打 `cache_control`（5min ephemeral 是 Anthropic 的语义）；openai 协议（DeepSeek/GLM 等主力端点）靠 provider 自动前缀缓存，TTL 不公开，且量级是小时而不是分钟。上一版设计的 `ttlMs=0 → 退回今天` 意味着：对多数端点 A-P1 零收益，对少数端点要维护一张会过期的 provider 表。**本版删除 TTL 轴**。

**诊断**：不是「压缩打在缓存最热的时候」——压缩是低频事件（85% 才触发、shed 到 70%），真正的缺口是**没有任何实测数据决定它该不该推迟**。先用观测把「每会话压缩几次 / 压完命中率掉多少」钉出来，再决定是否值得引入 defer。

## A2. 目标与非目标

目标：
1. 把缓存命中/未命中序列**喂给压缩决策**（只补这条断链，不改观测链）。
2. 软档压缩优先落在「缓存已经不再命中」的时刻：连续命中就推迟，首次 miss 立即压。
3. 压缩后进入**按发送轮次计**的冷却期（不是按毫秒——TTL 不可知，轮次是宿主真实知道的）。
4. 推迟必须有物理兜底：剩余 token 头寸低于阈值时不再 defer，物理不变量压倒缓存经济。
5. 状态照给模型/用户看，并落进会话统计（压缩次数与命中率同屏）。

非目标：
- 不建 provider TTL 表，不引入 `cacheWindowPolicy.ts` 一类的按 provider 配置。
- 不让模型决定何时压缩（决策边界 C 档已定；增加模型侧 `compact_context` 工具会引入抖动，v1 不做）。
- 不改 `endpointCacheQuality.ts` 的「只读展示」定性，也不让它自动降权 provider。
- 不引入跨会话的 cache 持久化（会碰 `SessionSnapshotV3`，最后手段）。

## A3. 纯策略模块（新增 `src/shared/cacheWindow.ts`）

### A3.1 数据形状

```ts
// 纯类型，无 node:*，无 IO。注释写「为什么」。
export interface CacheWindowSample {
  at: number;                 // Date.now()，只用于展示与滑窗上限
  provider: string;
  model: string;
  promptTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  prefixGen: number;          // 压缩代次：压缩一次 +1，用于判定「这次命中是否属于新前缀」
}

export interface CacheWindowConfig {
  minWarmReads: number;       // 默认 2：写缓存后至少命中两次才值得为它等待
  cooldownSends: number;      // 默认 3：压完连续 3 次请求内不再改写（除硬预算/stale-write）
  deferHeadroomRatio: number; // 默认 0.05：剩余头寸低于窗口 5% 时不再 defer（原稿 0.15 与 85% 软线互斥，落码时修正）
  hardMarginTokens: number;   // 硬预算余量；低于它，缓存让位于物理不变量
  maxSamples: number;         // 默认 12，与 endpointCacheQuality 滑窗同量级
}

export interface CacheWindowState {
  samples: CacheWindowSample[];
  prefixGen: number;
  warmStreak: number;         // 同代次内连续「cache read 比上一发长」的请求次数；miss 或回落归零
  sendsSinceCompaction: number;
  lastCompactionAt: number | null;  // 仅展示/披露用，不参与判定
}

export type CompactionAction = 'none' | 'defer' | 'compact-now';
export type CompactionReason =
  | 'hard-budget' | 'manual' | 'stale-write' | 'cooldown'
  | 'cache-cold' | 'warm-window' | 'headroom-low'
  | 'defer-disabled' | 'below-soft';

export interface CompactionSchedule {
  action: CompactionAction;
  trigger: number;            // 交给 compact(...,{soft}) 的 trigger（也是给人看的数值）
  target: number;
  triggerTokens: number;      // 同一决定的绝对水位（provider 单位；max 未知时 0）
  targetTokens: number;
  reason: CompactionReason;
  disclosure: string;         // 事实行，进 user turn 的 <task_context>
}
```

### A3.2 纯 API

```ts
export function emptyCacheWindowState(): CacheWindowState;
export function observeRequestUsage(
  state: CacheWindowState, usage: TokenUsage, now: number, cfg: CacheWindowConfig,
): CacheWindowState;                       // 纯：返回新状态，不改入参；每请求调用一次
export function noteCompaction(state: CacheWindowState, at: number): CacheWindowState;
                                           // prefixGen+1、warmStreak=0、sendsSinceCompaction=0
export function planCompaction(
  state: CacheWindowState,
  budget: { estimatedTokens: number; maxTokens: number; toolTokens: number },
  opts: { force?: boolean; staleWrite?: boolean; allowDefer?: boolean },
): CompactionSchedule;
export function cacheWindowDeferEnabled(): boolean;   // PURE_CACHE_WINDOW_DEFER！=='0'
```

没有 `resolveCacheWindowConfig(provider, model)`：配置只有默认常量 + 测试注入，TTL 不在模型里。

### A3.3 判定顺序（短路，先硬后软）

| # | 条件 | 动作 | 理由 |
|---|---|---|---|
| 1 | `force`（用户 `/compact`、provider 400、估计值 ≥ max−hardMargin） | `compact-now`，`aggressive`，reason=hard-budget/manual | 物理不变量压倒缓存经济 |
| 2 | `staleWrite`（`hasStaleWriteBodies` 命中） | `compact-now`，reason=stale-write | 正文每轮重发的固定成本，与命中率无关；defer 它会直接变慢变贵 |
| 3 | `prefixGen > 0` 且 `sendsSinceCompaction < cooldownSends` 且非 #1/#2 | `defer`（trigger 抬到 0.95）；近硬线已在 #1 返回 `compact-now` | 压完立刻再压是纯浪费；但硬线不允许让 |
| 4 | `warmStreak >= minWarmReads` 且 `estimated + toolTokens` 距上限 > `deferHeadroomRatio × max` | `defer`，trigger 保持 85、target 70，reason=warm-window | 缓存还热，等它自然断掉再一次性改 |
| 5 | `warmStreak >= minWarmReads` 但头寸不足 | `compact-now`，reason=headroom-low | 再等会撞硬线，那时被迫压更贵 |
| 6 | `warmStreak === 0`（没数据 / 首次 miss / 刚压完） | 按现有 85→70，`compact-now`，reason=cache-cold | 没有可保的缓存，行为与今天一致 |
| 7 | 未超软线 | `none`，reason=below-soft | 不变 |

**暖窗判据（2026-12-03 修订，D 表第 5 行）**：`hit > 0` 不算命中——稳定的 system 块每回合都在缓存里，正文整段 miss 时它照样为真，于是 defer 把压缩一路推到 95% 硬线前，而那次被迫压缩是最贵的一种。provider 不给分段 usage（cache read 只有总量），能核对的等价事实是方向：正文断点每发前移，正文真在缓存里时这一发的 cache read 必然比上一发长；只命中固定 system 前缀时它停在系统段不动。同代次（`prefixGen` 相同）才比较，压缩后不念上一代读数。

**执行器采纳排期的绝对水位（2026-12-03，D 表第 6 行）**：排期器是按 provider 单位判的（硬线 = `maxTokens − hardMarginTokens`，不是固定分数），而发送前执行器以前只认硬编码的 85/70——两者在窗口 ≤ 约 2.7 万时会分叉：硬线先到，`needsCompaction` 仍返回 false，那一发照旧撞 provider 拒绝，等反应式压缩才动手（白付一次往返加一次摘要）。现在 `compactBeforeSend(messages, schedule)` 直接用排期的 `triggerTokens/targetTokens`（`compact(...,{softTokens})`），只有 max 未知（`triggerTokens === 0`）才退回 85/70；引擎的前置判定与压后复检也只认排期（`action === 'compact-now'`），没有排期器的 compactor 才走 `needsCompaction` 旧口径。

**defer 回退开关（2026-12-03，D 表第 7 行）**：`PURE_CACHE_WINDOW_DEFER=0` 关掉推迟，软线以上照旧按 85% 压（引入 defer 之前的行为），reason=defer-disabled；硬预算 / stale-write / 未到软线三条不受影响。同码 A/B 与真机回退不再需要整体关掉缓存窗口。

`disclosure` 只说事实，不说指令，例如：
`cache window: 62% hit · 4-hit streak · 18% headroom left · compaction deferred at 85%`。
这是决策边界 §二的「现状注入」，不是「满足条件就做」的硬触发。

### A3.4 状态机

```
cold ──第 1 次 hit>0──> warming ──连续第 2 次──> live
  ↑                                                │
  │                                       首次 miss（hit=0）
  │                                                ↓
  └──────── noteCompaction ────────> cold（prefixGen+1，冷却 3 次发送）
```

任意状态下 hard-budget / stale-write 可越过冷却直接压。

## A4. 接线点（文件级）

| 缝 | 改动 | 约束 |
|---|---|---|
| `types.ts:362-420` `ReactiveContextCompactor` | **已落**：可选 `observeRequestUsage?(usage, messages, meta?)`、`suggestCompaction?(messages, opts?)`；`observePromptUsage?` 原样保留 | shared/types 只 `import type` shared/cacheWindow |
| `ContextEngine.ts`（`suggestCompaction` / `observeRequestUsage` / `remember`） | **已落**：旁挂 `CacheWindowState`；`observeRequestUsage()` 只记命中序列（估价比仍由 `observePromptUsage` 独立学习，同一份 usage 两路各一次）；`suggestCompaction()` 调纯策略；`remember()` 在真改写时 `noteCompaction` | 不改 L1/L2/L3 内部；`compact()` 继续接受 `{soft}` |
| `ContextEngine.ts:808-825`（`needsCompaction` + `hasStaleWritePressure`） | **已落**：抽出 `hasStaleWritePressure()`，`needsCompaction` 与 `suggestCompaction` 共用；排期器靠 `staleWrite` 选项区分 | 现有调用方行为不变：任一为真都照旧触发 |
| `AgentLoopEngine.ts:842-920` | **已落**：每发先聚合 `requestUsage`，流结束后只喂一次 `observeRequestUsage`（Anthropic 把 cache read/write 拆在 `message_start` 与 `message_delta` 两帧，逐 chunk 计会把 1 次请求数成 2 次） | 旧 `observePromptUsage` 逐帧调用保留；两者互不重复计数 |
| `AgentLoopEngine.ts:734-800` | **已落**：`compactBeforeSend` 前问 `suggestCompaction()`；`defer` 跳过压缩并把 disclosure 作为 internal user 注入件随这一发送达（同文只递一次，压过一代后重置）；`none`/无排期器仍走 `needsCompaction`（计数窗口与 stale-write 不丢） | 注入件走 user turn，不碰 system 前缀；`ContextCompactRetry` 事件不变 |
| `AgentLoopEngine.ts` 发送前执行器 | **已落（2026-12-03）**：前置判定只认 `suggestCompaction().action === 'compact-now'`（无排期器时才退回 `needsCompaction`）；排期一并递给 `compactBeforeSend(messages, schedule)`；压后复检也问排期（刚压过一代进冷却，就是「已经够了」） | 不改 `compact({force,aggressive})` 的反应式路径；stub 不传排期器的用例保持旧口径 |
| `AgentLoopEngine.ts:1034-1263` 反应式 | provider 教会真实窗口后 `configureBudget()` 换成一整个新预算（`ContextEngine.ts:1325`；`hardMarginTokens` 仍是常量 4000，不随端点改），仍 `force+aggressive` | 不动 400 解析逻辑 |
| `chat.ts:10166-10340` / `cliRepl.ts:1320-1352` | **已落**：idle 预压缩前问同一排期器，`defer` 直接跳过这一槽；`none`/无排期器照旧调 `compact({soft})`（低于软线本来就是 no-op）；三重守卫与双重让渡原样保留 | 不碰 toast 冷却与 `preCompactedMessages` 通道 |
| `chat.ts:9557-9600` + `autoContinue.ts:18`（`AUTO_CONTINUE_DELAY_MS`） + `roundClosePlane.ts:202` | **已落（A-P3，2026-12-02）**：容量停的 1.2s 间隙先问 `suggestCompaction`，`compact-now` 时先压缩再续跑，defer 照旧；压缩期间新 send/Stop 接管则不再续 | 必须与 `autoContinuePending()` 让路契约协调，不能新增长任务堵主线程 |
| `store.ts` `SessionStats` + `main.ts renderSessionStats` + `index.html` | **已落（2026-12-01）**：`compactions` 计数随会话落 `stats.json`，面板与缓存命中率同屏 | 计数点 = 引擎 `ContextCompactRetry done` + idle 预压实改动了窗口；不重复计 |
| `providers.ts` / `modelCapabilities.ts` | **不改**；不新增 TTL 字段 | 避免把 provider 细节混进 token 预算语义 |
| `envFacts`（GUI `chat.ts:7695` / CLI `cliRepl.ts:412` 双面） | **已落（2026-12-02）**：`cacheWindow.ts` 加读即清披露信箱（`recordCacheWindowDisclosure` / `takeCacheWindowDisclosure`），`ContextEngine.suggestCompaction` 在 defer 时记、决定压缩时清；两面 envFacts 末位参数接 `take…` | 双面同步；只记 defer（compact-now 后旧命中率是过期事实）；L0 常驻段不动 |

## A5. 验收口径

单测（新增 `src/shared/__tests__/cacheWindow.test.ts`）：
- 无 cache 字段的 provider（usage 缺 hit/miss）→ 行为与今天逐字节一致（85% 即压）；
- 连续 2 次把正文读回缓存（cache read 比上一发长）+ 头寸充足 → defer，disclosure 含 `deferred`；
- 首次 miss → compact-now，reason=cache-cold；
- 头寸低于 5% → compact-now，reason=headroom-low（原稿写 15%：软线本身是 85%，超过软线时剩余头寸必然 <15%，推迟永远不会发生；落码改为 5%）；
- 冷却期内第 2 次超软线不压（除硬预算）；
- hard 越过 cooldown 立即压；
- `staleWrite` 永远 compact-now（不得被 warm/cooldown 吃掉）——这条是防回归的硬断言；
- 同一次请求的两帧 usage 只记一次（`observeRequestUsage` 由调用方聚合，单测锁聚合函数）；
- `observeRequestUsage` 不改入参、滑窗上限、缺字段按 miss 未知；
- 平盘命中（hit 停在系统段而 prompt 在长）→ warmStreak 0、reason=cache-cold；cache read 回落 / 换代后第一发（孤证）→ 不计暖；
- 硬线作为绝对水位一并交出（`triggerTokens = max − hardMarginTokens`，不是 85% 折算）；
- `PURE_CACHE_WINDOW_DEFER=0` → 热窗 / 冷却期都 `compact-now`（reason=defer-disabled），硬线 / stale-write / 未到软线不受影响；缺省为开；
- 执行器采纳绝对水位：80% 的 2.5 万窗口下 85/70 是 no-op，排期的 `triggerTokens` 却能真的 shed；
- `noteCompaction` 清 warmStreak、`sendsSinceCompaction=0`、+1 代；
- 源码锁：`cacheWindow.ts` 不出现 `ttl`（调度不得回退到时间轴）。

集成测试（已落）：
- `AgentLoopEngine.test.ts`：两帧 usage 聚合成一次 `observeRequestUsage`（cache 字段完整）；schedule=defer 时零 `compactBeforeSend` 且 disclosure 只注入一次。
- `ContextEngine.test.ts`：现有 60+ 例（静态 85/70、usage 校准）零回归；新增暖窗 defer / 无数据仍 85% / 无预算惰性 / 真压缩才起冷却 / stale-write 不被 defer 五例。
- `cliPreCompact.test.ts` 的源码文本断言：保留 `soft: { trigger: 0.85, target: 0.7 }` 字面量（idle 槽在 max 未知时的退路）、排期 `softTokens` 接线与 `messages !== source` 守卫；`chat.test.ts` 锁的不是这两个字面量，而是 GUI idle 的可取消性（`requestIdleCallback` + generation / messages 引用守卫）与 `preCompactAfterLoad` 不占发送关键路径。

真机验收（付费端点，free 池不作验收面，沿用 blueprint P1 口径）：
- 指标：`cacheHitTokens/promptTokens` 逐轮比值、每 100 轮压缩次数、压缩前后 5 轮命中率、p95 TTFT。
- 判据：命中率不下降、压缩次数不增加、无硬预算越界；达标才把 `minWarmReads`/`cooldownSends` 调参。
- 回滚：不落盘新状态字段；策略默认关闭（无 cache 数据即旧行为），零存档迁移。

**2026-12-03 首次真机基线（已取到）**：端点火山引擎 `deepseek-v4-1-flash-261017`，同一个 session 连续 `-p --resume` 五轮（每轮一个小请求，上下文自然增长）：

| 轮 | promptTokens | cacheHitTokens | 命中率 | 引擎轮数 | TTFT |
|---|---|---|---|---|---|
| 1 | 43,060 | 37,760 | 87.7% | 2 | 4.7s |
| 2 | 26,770 | 21,504 | 80.3% | 1 | 4.1s |
| 3 | 31,977 | 26,752 | 83.7% | 1 | 4.3s |
| 4 | 74,436 | 68,992 | 92.7% | 2 | 6.8s |
| 5 | 84,988 | 79,616 | 93.7% | 2 | 6.3s |

读数说明：第 1→2 轮 prompt 从 43k 掉到 26.8k（窗口被削了一段，命中率跟着掉），随后逐轮回升到 94%。

**2026-12-04 增长读数（进行中，被 403 卡住）**：同一 session 连续 17 轮 1000 行读 `src-tauri/src/lib.rs`，`PURE_USAGE_REPORT=1`。三点必须记下，否则读数会被误读：

1. 打印的 `prompt` 是**整回合和**，不是单请求大小：一个「读文件 + 回答」的回合里有 2 次 LLM 调用，两次都带全量上下文，所以回合和被放大一倍。最后一轮 1,246,599 对应单请求 ≈600k，不是「跨过了 1.2M」。`estimate.ts` 同时给出 590,332，两者吻合——**估算器在这个端点上没有失准**。
2. 单请求 prompt 到 ~600k 后**再增长就被卡住**：后续回合的 403 不是模型问题，是 provider `overdue balance`（`Request id: 02179634980709794e693bf0a1818dad1d5625d8f0d0e37ca5687`）。此前看到的「估算器在 446k 但真机 1.25M」是回合和误读，不是校准坏了。
3. 因此「跨软线真压缩」当前**未达**：软线 737,718 按单请求算还差 ~150k，跨过后才能取压缩前后 5 轮。软线未触发的这段时间里，逐轮命中率照旧可用（`hit/prompt` 比值与回合和无关）：17 轮 94.1% → 98.0%，TTFT（n=17）中位 ≈5.2s、p95 ≈7.7s（单会话小样本，只作单点参考）。

待办：补足余额后从 ~590k 继续读，跨过 737,718 后记压缩前后各 5 轮；若不愿等软线，CLI REPL 的 `/compact`（`src/cliRepl.ts:1141`）可人为触发一次真压缩，取压缩后的 5 轮即可，但那条不是「软线触发」的证据。

**2026-12-04 补余额后复测**：两次试打仍 403 `overdue balance`（request id 见上一条复核），余额没有到这把 key 的账户上；同时上一轮 `a5probe` 只活在进程内/SQLite 临时账里（`~/.pure/sessions` 没有它的 checkpoints，`growth_*` 那份转录只有 ~80k token，不是 590k 的那场），**所以「从 ~590k 接着读」不可复现**。余额真正到账后，做法是从 ~20k 重新按每轮 3×1000 行读（~35k token/轮）长到 ~590k，再取跨线前 5 轮；不能声称「续上了上一场」。

**2026-12-03 每 100 轮压缩次数（20 轮脚本会话 + 按实测增长率换算）**：

- 这个端点的预算：可用输入 867,904（窗口 1,000,000 − 输出预留 131,072），软线 85% = **737,718**，压后目标 70% = **607,533**。
- 实测：同一 session 连续 20 轮（每轮一次 grep 工具调用，`PURE_EVOLUTION_DISABLED=1` 关掉 sleep 循环），第 7 轮起每轮回合和**稳定 +5,520 token**（13 轮增量恰好 71,760），折成单请求约 +2,760/轮；命中率稳定在 **92.6%–96.3%**；第 3–5 轮 81.8%–86.6%（前缀刚被削）。
- 冷启到软线（单请求口径）：(737,718 − ~62,000) / 2,760 ≈ **245 轮**，即第 ~250 轮才有第一次压缩——**头 100 轮压缩 0 次**。
- 稳态（已压到 70%）：(737,718 − 607,533) / 2,760 ≈ **47 轮一次**，即 **每 100 轮约 2 次**。
- 重活会话更快（真机读文件那组 ~15k/轮回合和 → ~7.5k/轮单请求）：到软线约 90 轮，稳态每 100 轮约 6 次。
- 口径：不是把 100 轮跑满（那要烧掉几十 M prompt token）；是把 20 轮实测的每轮增长代入真实窗口算的。20 轮合计 ~1.51M prompt token（92–96% 命中）、单轮 4–8s。回合和是 2 次调用的和（读 + 答），单请求要折半——2026-12-04 复核：`prompt 1,065,191` 对应估算 `524,922`，正是 ~2.03 倍；上一版按回合和算出的「111 轮 / 每 100 轮 4 次」偏高约 2 倍。压缩前后的 5 轮命中率仍取不到——20 轮内没跨过软线，真压缩没发生。

**2026-12-03 GUI 与 CLI 双视图同源对照**：

- 源头：两侧都读引擎 `Completed.payload.usage`（本回合聚合的 turnUsage）、都用 `hit/(hit+miss)` 算命中率（`miss` 缺省用 `prompt − hit` 回算）；窗口预算两侧都过 `resolvePromptBudget`（同一个 1M / 131,072 → 软线 737,718）。
- 端到端读数（同一端点）：
  - 适配器直连（38 token 载荷）：prompt 38 / hit 0——低于 provider 的缓存下限，两发都 miss 是载荷太小，不是通道不同源。
  - GUI 形状的装配（`createDefaultHarnessConfig` + `Harness`，无工具，120 token）：两轮都 120 / 0，同上。
  - 放大稳定前缀（2,520 token）：turn 1 = 2520 / 0；turn 2 = 2520 / **2432**（96.5%）；turn 3 命中仍 2432 → `warmStreak` 归 0（新判据：同代次里 cache read 要比上一发长）。
  - CLI 那组 20 轮：prompt 21.5k–124.6k、命中率 92.6%–96.3%，与 GUI 侧 96.5% 同量级。
- 逐回合命中率（2026-12-03）：面板与导出都按回合拆开（`src/shared/turnCache.ts`），命中率掉 ≥15 个百分点的那一回合带 ⚠——正好标出「哪一回合把前缀打掉」（压缩/换系统提示/大改工具清单都只在一回合内发生）。CLI 也补了 `ttft` 读数（与 GUI 的 `turnTimings.ttftMs` 同一触发：首个 TokenDelta / ReasoningDelta），真机三发读数：ttft 2.6s / 3.2s / 3.1s（起始 prompt 20.5k / 25.7k / 30.8k，命中 10.2k / 20.5k / 25.6k）。两侧定义相同，起点不同：GUI 从 send() 入口起（含探针/装配），CLI 从引擎消费者起（已装配完），所以 GUI 的 ttft 严格不小于 CLI。
- 对照发现的唯一分叉（已修，`1247d26`）：端点不报 usage 时，GUI 面板把输入/输出画成 0（读起来像「这轮没花钱」，实际是不知道），CLI 则写「provider reported none — estimated」。现在面板在 `usage` 缺失时画「—」，与 CLI 同一口径。

两个让读数长期为假的缺陷（已修，`b4b2d32`）：TS 适配器的流式请求从不带 `stream_options.include_usage`（Rust 代理一直带），要求才给的端点整条流没有计数；`consumeTurn` 收了一整路 usage 却漏在 `return` 外面。两处修好后才有上面这组数——之前所有「provider reported none」的结论是错的。

## A6. 分期

- **A-P0（已落，2026-12-01）**：只补观测——`compactions` 计数落 `SessionStats`、面板与命中率同屏。先取基线：每会话压缩次数、压缩前后命中率。**没有这组读数之前不写调度器**。
- **A-P1（已落 2026-12-02）**：`src/shared/cacheWindow.ts` + 单测（`__tests__/cacheWindow.test.ts`，25 例；2026-12-04 复核，初稿写 16 例是当时数）。
- **A-P2（已落 2026-12-02，本版）**：usage 断链（引擎按请求聚合 → `observeRequestUsage`）、`suggestCompaction` 接发送前主动档与 GUI/CLI 两个 idle 槽、defer 披露行走 internal user 注入件、`noteCompaction` 挂在 `ContextEngine.remember()`。落码时修正两处口径：`hardMarginTokens` 是绝对 4000（小窗口里硬线先于软线命中，本就不该 defer）；冷却以 `prefixGen > 0` 为前提（否则新会话的 `sendsSinceCompaction=0` 会被误读成「刚压完」，第一次软线压缩白推三发）。**已落（补，2026-12-02）**：披露行进宿主 envFacts——`suggestCompaction` 在 defer 时把披露写入读即清信箱，GUI/CLI 两面 envFacts 末位取走，跨回合的 idle 压缩也递话。**跨回合去重（补，2026-12-02）**：引擎注入前先查历史里是否已有同文，有就不再追加；defer 处理完清掉信箱，避免同一句在转录与 envFacts 各念一遍、越积越多。
- **A-P3（已落 2026-12-02）**：autoContinue 容量间隙——`fireAutoContinue` 在发「继续」之前问一次 `suggestCompaction`，只压 `compact-now`；压缩期间被新 send/Stop 接管则不续。
- **A-P4（已落 2026-12-02）**：L2 摘要 / L3 回填标 `internal`，适配器按稳定/非稳定拆成多个 system 块，`cache_control` 只落最后一个稳定块——压缩后工具定义与基础 system 的前缀缓存不再作废。没有搬动消息顺序（那会改产物形状与宿主转录合并逻辑），代价是摘要/回填每轮作为未缓存增量重发，量级只有一段文本。

## A7. 小窗口预算与「新会话也压缩」判例（2026-12-10）

**症状**：自定义/本地端点（4k–16k 窗口）、新会话、无工作区，只发一句 hello，界面先弹 `ContextCompactRetry` 的 attempt 0 文案「上下文用得比较多，正在腾挪空间…」，随后请求被端点以 403 拒绝。

**根因一：输出预留与窗口不成对（`resolvePromptBudget`）**。4k–16k 窗口会继承出厂 8192 或族天花的输出预留，75% 上限只挡住「吃掉整个窗口」，挡不住「只剩 25% 再扣 1024 安全余量」：

| 窗口 | 修前可用输入 | 修后（未成对预留在小窗口按 25% 分） |
|---|---|---|
| 4096 | 1 | 2048 |
| 8192 | 1024 | 5120 |
| 16384 | 7168 | 11264 |

装配层把提示词填到这个“预算”（系统提示词约 5.3k + 工具清单约 0.8k），85% 软线被结构性越过。判据是**预留是否成对声明**：显式 reserve、族默认配对、端点探测自带 reserve 都不动；只有“窗口小、预留大”的混合才重分，1024 是输出地板。

**补（同日，2k 及以下窗口）**：25% 分法在 2048 窗口上仍精确归零——输出地板 1024 + 安全余量 1024 吃掉整个窗口，可用输入被 `Math.max(1, …)` 兜成 1，装配层于是把整份系统提示词判成超预算全部剥掉。现在极窄窗口（同为未成对路径）多两条：输出最多占窗口一半（`SMALL_WINDOW_MAX_OUTPUT_SHARE`，1024 地板在 2k 窗口上不再等于半个窗口），输入有地板 `min(512, 窗口 × 25%)`（`SMALL_WINDOW_MIN_INPUT`），地板只从安全余量里让——安全余量是估算误差的缓冲，不是硬需求；让完仍不够时停在 1 是物理事实，不再从输出侧抢。实测 2048 → 输入 512 / 输出 1024 / 余量 512，1024 → 256 / 512 / 256，512 → 128 / 256 / 128，三段仍精确等于窗口；4k 以上、成对声明路径逐字节不变。

**补（同日，32k 阈值断崖，审查发现）**：显式窗口的输出保底 `EXPLICIT_WINDOW_MIN_OUTPUT=32768` 与小窗口阈值 `SMALL_WINDOW_TOKENS=32768` 恰好同值，而 `<` 判断让 32768 走显式路径：`max(32768, 窗口×25%)` 被 75% 上限夹到 24576，可用输入 7168；32767 走小窗口路径，输出 8191、输入 23552。窗口多 1 token，输入掉 69.6%，而 32768 正是用户手填窗口最常见的值，`[32768, 43690]` 整段输入占比只剩 21.9%–22.7%。保底在 131072 以下的窗口上永远大于 1/4 份额，等于让输出吃掉原本该留给输入的那份；而系统提示词 + 工具清单约 6.9k，7168 只够一句 hello。现在显式窗口一律按窗口 1/4 分（族天花板仍封顶，gpt-4o 的 16k 不被抬到 16k 以上），保底常量删除：1/4 份额在 131072 以下恒小于 32768，保底只可能在窗口 ≥ 131072 生效，那时 1/4 已够到它，规则从不触发。实测 32767/32768/32769 → 输入 23552/23552/23553、输出 8191/8192/8192，输入随窗口单调，`[32768, 131072]` 输入占比 71.9%–74.2%；131072 处 1/4 份额（32768）与族天花板相交，再大则输出固定、输入继续增长。代价：显式 32k–131k 窗口的输出上限低于修前（32k 上 8192 vs 24576），换来装配层不再被挤到装不下系统前缀；族配对（无显式窗口）逐字节不变（1M → 输出 131072 / 输入 867904）。

**补（同日，审查剩下的三个低优先级项）**：① 显式窗口「重申族窗口」时按族配对分（`restatesFamilyWindow`）——此前 moonshot-v1-8k 填 8192 与留空不等价，输出从 4096 被 1/4 规则砍到 2048，与「显式窗口 ≥ 族窗口时不夹」的承诺相反；只比族默认，不比探测读数（探测是端点事实，不是用户承诺）。② 探测读数与当前端点的比较先归一化（`normalizeEndpoint`：host 小写、去尾斜杠，path 大小写不动）——此前用户只补一个 `/` 就让 983040 的读数作废，回落 131072、压缩提前开闸且无从归因。③ 安全余量给输入让出最后 1 token：0/负数窗口被夹成 1 后，余量与输入各自兜底会兜出 2 token，三段和超过窗口；连带把「显式 reserve 4096 + 2048 窗口」的旧断言从余量 512（和 2049）改成 511（和 2048），这是意图内的变化。

**根因二：主动压缩没有「可淘汰历史」判据（`AgentLoopEngine` 发送前）**。系统前缀与工具清单赶不走、最新用户消息又是受保护组；此时 `suggestCompaction` 仍可能因硬线/软线返回 `compact-now`，引擎照样发 `ContextCompactRetry start`，GUI 的 attempt 0 文案就变成假警报，压完发出去的还是同一份超线载荷。现在只有非 system 消息多于一条（存在比当前回合更旧的历史）才进入主动压缩；单条超大用户消息由 provider 拒绝后的反应式路径处理。

**边界与挂账**：
- `hardMarginTokens` 仍是绝对 4000，8k 级窗口在提示词填满后仍会触发压缩刮擦；本批处理的是「新会话无可淘汰」这一形态，没有改排期常量（它与 `triggerTokens` 的绝对水位绑定，改动需要一组新的真机读数）。
- 4k 及以下窗口装不下纯的系统提示词是物理事实。GUI 现在每会话说一次实话（窗口 + 已用预算 + 建议换 32k 以上模型），不阻断发送；CLI 面维持现有诊断输出。
- 端点 403 的归因文案（真实中间网关 / 服务商边缘 / 鉴权）不在本批；现有 `isGatewayBlockedText` 仍按状态码 + 网关特征词判类，等这次 403 的响应体原文再收窄。

**验证**：`bun run typecheck` 通过；`providers` / `AgentLoopEngine` 187 pass（新增小窗口预算不塌缩、新会话无可淘汰历史不报压缩两例；原主动压缩用例改为带真实历史以保持原意）；`chat` + `i18n` 186 pass（新增提示接线源码锁）。判例锚用符号名：`resolvePromptBudget` 的 `reserveIsPaired` / `reserveShareCap`，引擎的 `hasEvictableHistory`，GUI 的 `SMALL_WINDOW_NOTICE_TOKENS`。两处修改都是纯 TS、无平台分支，macOS 与 Windows 行为一致。

32k 断崖的回归用 `providers.test.ts` 的 `holds the input budget across the 32k threshold instead of dropping it (2026-12-10)`：阈值三点逐值断言 + `[32767, 131072]` 每点的 1/4 下界与三段和 + 拐点（族天花板与 1/4 相交）+ 族配对不变。审查覆盖缺口用 `holds the budget invariants across a (window, reserve, margin) matrix (2026-12-10)` 补：13 个窗口（含 512/1024/2048 极窄段与 32767/32768/32769 阈值邻域）× 3 种预留（缺省/2048/32768）× 2 种余量（缺省/512）× 全内置舰队，断言三段和、输入 ≥1、输入随窗口单调不减、未成对路径 ≥25% 地板；旧 fleet guard 只跑缺省配对，采样点全在安全区，拦不住阈值邻近的断层。

## A8. 预填充守卫与「首块超时救援不空转」判例（2026-12-22）

**症状**：一次 149 轮的会话，累计输入 16,381,863 token、输出 141,634 token；最后一发停在「生成超时：模型在 3m 内没有输出第一个内容块（连续 2 次，每次都是新建连接重发）」，只能靠用户手动重发或开新会话。

**根因一：压缩只按窗口比例排线，而首块延迟是载荷的物理函数**。1M 窗口上 85% 软线是 85 万 token，149 轮里每发 11 万 token 的首块就已经在服务端烧满 90s——压缩从不开闸，页面每轮重发同一份大载荷。修法不是再调一个常量，而是把首块延迟学成一条**会话上限**：

- `ContextEngine.observeFirstTokenLatency(ms, promptTokens)`：首块 ≥45s 且载荷 ≥32k 时，有效窗口压到该载荷的 60%（下限 24k）；连续 3 次 ≤12s 的健康首块再逐档放宽 25%，直到回到 provider 窗口。小载荷的慢首块是端点抽风，不学。
- `ContextEngine.notePrefillStall(promptTokens)`：首块等满超时（一个块都没来）时不再等观测——直接把上限设成这条载荷的一半。
- `effectiveMaxTokens() = min(provider 窗口, 学出的上限)`：`needsCompaction` / `suggestCompaction` / `compact` 的软线、硬线、L1 回收目标全部按它排。`inputWindowTokens()` 仍报 provider 窗口（头尾裁剪的水位是另一件事）。学的上限活在会话的 ContextEngine 实例里，GUI 跨回合复用、CLI 每次启动重学。

**根因二：超时救援的回收目标比载荷还大，救援原地空转**。旧写法 `aggressive: true` 的目标是 `AGGRESSIVE_BUDGET_RATIO(0.7) × 窗口`——1M 窗口上这是 70 万，比 11 万的载荷还大，`shrank` 判据恒为假，于是「已先压缩上下文再重试」从不出现，重发的是同一份大请求。现在救援传 `shrinkToTokens = max(16k, 载荷 / 2)`（`ContextCompactionOptions.shrinkToTokens`），它同时成为 L1 的回收目标与驱逐后的保留上限；门槛从 5 万降到 2.4 万，中等大请求也进救援。

**根因三：两处「与窗口成比例」的手脚在大窗口上永不触发**——同一类缺陷，一起封顶：

- 阶段 4 旧大输出头尾裁剪：`min(窗口 × 50%, 60k token)`（`TOOL_PRUNE_ABSOLUTE_TRIGGER_TOKENS`）。窗口多大，旧抓取/旧堆栈都不该整轮重发。
- L1b 过期写入正文的清理门槛：`min(24k, max(8k, 窗口 × 10%))`。原来 1M 窗口要省够 10 万 token 才值得断缓存，12k 的写入正文于是永远清不掉。

**边界与挂账**：
- 学的上限只降不猜：没有慢首块证据时不设上限，长任务仍可用满 provider 窗口。
- 子代理的 compactor 端口转接 `observeFirstTokenLatency` / `notePrefillStall`，救援同样按「载荷的一半」压；委托窗口本身已 ≤100k。
- 首块延迟取样含传输层 status 之外的等待（`status` 帧不算模型开口，与 `streamDeadline` 同口径）。

**真机探针**：`bun run verify:prefill-guard -- --rounds 6 --seed-tokens 40000 --grow-tokens 25000`（`scripts/verify-prefill-guard.ts`）按引擎的发送序列跑：头尾裁剪 → 排期/压缩 → `streamWithDeadline` 测首块 → 喂 `observeFirstTokenLatency` → 追加合成 read_file 输出，逐轮打印载荷 / provider 读数 / 首块延迟 / 学出的上限 / 压缩动作。2026-12-22 在本机端点（`hy4flash-free`，窗口 121.9k）实测：40.1k → 65.1k → 90.1k 载荷的首块分别是 3.2s / 3.8s / 5.3s，守卫未触发（正确：没过 45s 线）；还没在慢端点上看到限收敛的那一段。

**真机读数（`--first-token-ms 3000`，6 轮）**：第 1 轮 40.1k 载荷首块超时 → 学出上限 24.0k（载荷的一半）；接下来两轮载荷被压到 25.1k / 25.2k，连续健康首块把上限逐档放到 30.0k，之后载荷稳定在 25.1k–25.2k（被压下并维持）。代价写清：L1 清空后最老的 seed 用户消息也被驱逐，中段载荷一度掉到 96（只剩占位）——救援按「载荷的一半」收缩时，最老的对话会一起让位；上限回稳后新读入的内容再填回来。

**估算器标定（同一批探针暴露的另一半，2026-12-22）**：旧公式 `cjk + (len - cjk)/4` 拿四种等长（各 60k 字符）样本对真机读数：prose est 15.1k → provider 11.8k（高估 1.28×）、code 15.1k → 14.9k、json 15.1k → 22.1k（**低估 1.46×**）、synth 15.1k → 13.1k。低估的 JSON 正是工具输出最常见的形态：估少 → 压缩线晚到 → 首块被拖过超时线。所以拉丁文本改为分字符类计（`src/shared/tokenEstimate.ts`）：字母 5.5 字符/token、数字 1.5、结构标点（引号/括号/冒号/逗号/运算符）1.5、空白 2.5，非 CJK 非 ASCII 仍按 4；`estimateMessageTokens` 里 tool_calls 原先额外的 4/3 密集系数随之删掉（结构字符已单算，再乘一次会把 write_file 正文高估三成）。改后重跑同一批样本：prose est 13.8k → 11.8k（provider ÷ 估算 = 0.854）、code 17.1k → 14.9k（0.870）、json 22.4k → 22.1k（0.983）、synth 14.6k → 13.1k（0.897）——四形态都不再低估（低估是危险侧），最坏高估 17%。代价：锁住估算算术的测试按 1.375× 字符量重定（`ContextEngine.test.ts`、`BudgetManager.test.ts`、`toolOutputPrune.test.ts`）；prompt 段预算快照的工具 schema 上限随新尺重定（hello 2230 → 2463 实测、上限 2400 → 2650；编码回合 11587 → 13389、上限 12450 → 14400），**内容没增，只是原先量少了**。

**验证**：`bun run typecheck` 通过；`bun run lint:conventions` 通过；全量 `bun test` 6550 pass / 2 skip / 0 fail；子代理 70 pass。新增用例：大窗口绝对水位裁剪、慢首块压窗口、小载荷不学、超时学半个载荷并逐档放宽、`shrinkToTokens` 驱逐（对照 `aggressive` 空转）、引擎救援传 `shrinkToTokens` 且喂 `notePrefillStall`、四形态估算比锁。源码文本锁（`streamResuming.test.ts`）同步改为新调用点。未做真机 1M 窗口复跑（`hy4flash-free` 的最长观测窗只到 90k）——上限在慢端点上的收敛速度没有观测样本。

**本机真机案例（2026-12-22，已重建并替换 `D:\applications\pure\pure-app.exe` 与 `binaries\pure-cli.exe`）**：新增 `scripts/verify-long-context-live.ts`（`bun run verify:long-context-live`），用 WebView2 远程调试口（CDP，与 `verify-gui-perf` 同一管道）驱动本机 GUI：点「新对话」拿会话 id → 在应用临时工作区生成 12 个大 JSON（每个 read_file 头部切片 ≈ 32k 字符、估算合计 135k token，超过 121.9k 窗口的 85% 线）→ 发一个只读文件的任务 → 轮询 `~/.pure/sessions/<id>/` 的产物判定。连跑 4 个会话（`session_1797949284953_3` 等）读数一致：都在 11 次以内的工具轮后触发主动压缩（`stats.json.compactions` 2–6、消息里 `result cleared after compaction` 占位 7–16 条，模型在结果被清掉后会重新 read_file 补齐），首块延迟 2.9–3.4s、无首块超时，`answer.txt` 12/12 正确，provider 累计 prompt 650k–1.50M。默认 12 文件完整跑一轮约 60–150s；退出码 0 表示四项判定（完成、答案文件、无首块超时、发生压缩）全过。

---

# B. 编排自主度下放

## B1. 现状：模型已经能表达什么，宿主还握着什么

**模型已有决策权**（不要重复下放）：角色/任务书、`relay.as/from` 声明链、`detach:false` 同步、`stop_branch` 点名停/暂停、`steer_branch` 改向（B-P1 已落）、每支预算分配（B-P1 已落）、是否 fan-out（教学在场判据已是宿主事实 `hasDelegated()`，不再看请求措辞）。判例锚：`docs/decision-boundary-2026-11.md:79`（stop_branch：「何时停归模型，怎么停归工具」）、`parallel-window-utilization-2026-11.md:36-69`（detach 工具层落点）。

**宿主仍握着的 ★ 落点**（勘探报告 §7）：
- `SubagentOrchestrator.shouldDetach/startDetached`（`:864-878`）与 `runDelegation`（`:961`）：kill switch + relay + 并发 6 决定后台与否；
- `getTools`（`SubagentOrchestrator.ts:532`）与 `getSubagentTools`（`ToolRegistry.ts:255-259`）：委派可表达面由宿主注入 `relay/detach`；
- `runDelegation` 的 depth gate（`:988-991`）、`deriveSubagentBudget`（`:270`）、watchdog（`:1129-1171`）与分段救援（`:1177`）；
- `abortBranch/pauseBranch`（`:1695-1720`）与 `executeStopBranchTool`（`:1762`）；`BranchLifecycle.apply`（`branchLifecycle.ts:106`）：何时停已下放，怎么停/怎么记账仍在宿主；
- `gateDelegations`（`delegationControl.ts:106`）与 `planTakeoffGate`（`steerTargeting.ts:111`）：出生前取消靠宿主区分词匹配（此时无 callId 可点名）；
- `AgentLoopEngine` 终局闸（`:1918-1966`）与 `FailurePolicy.decide`（`FailurePolicy.ts:75`）；
- ~~`wantsDelegationScale` 正则族（原 `promptLayers.ts:645-651`）：宿主替模型判断「这个请求要不要看拆活教学」~~（B-P0 已整族删除；`PromptAssembler.buildRequestDetailFragments`（`:355`）函数与接线保留，闸门换成宿主事实 `hasDelegationActivity`，见 B3.5）；
- `worktreeBinding.resolveSessionWorkspace`（`:50`）：隔离粒度是会话不是支；
- `PermissionManager.askUser`（`PermissionManager.ts:47`）+ `ToolRegistry.executeRouted`（`:457`）：子代理每次工具调用仍走同一权限闸。

## B2. 下放判据

可下放的本质是**把现状与可选项摆到模型面前**（决策边界 §二），不是把机械手交出去：

| 下放 | 形状 | 归属 |
|---|---|---|
| 改向正在跑的支 | `steer_branch` 工具：模型点名 + 给指令；宿主用既有 `steerBus` 定向投递 | 模型决策何时改向；宿主负责投递/配对/记账 |
| 支间依赖与顺序 | 委派参数 `depends_on`，模型声明 DAG；宿主做拓扑校验与就绪调度 | 模型决策结构；宿主执行调度 |
| 支预算分配 | 委派参数 `budget`，在硬上限内由模型分配；宿主钳制并如实回告 | 模型决策分配；宿主保物理上限 |
| 拆分教学在场（已落） | 取消 `wantsDelegationScale` 正则；成本事实（`PARALLEL_SCOPE_NOTE`）常驻，机制细则按宿主事实「本会话派过支」（`hasDelegationActivity`）进场 | 模型决定是否看；宿主不再替它判场景 |
| 失败策略现状 | envFacts 补失败账本事实（同类计数、距 stop 的剩余额度） | 模型定策略；宿主执行 stop |

红线（不可下放，逐条对应勘探报告 §7）：
1. 权限闸 `PermissionManager` / `hostAuthorized`，role 的 `riskLevel/tags` 只能由宿主清单/用户配置声明；
2. `depth/maxDepth`、`deriveSubagentBudget` 上限、`MAX_DETACHED_BRANCHES=6`、watchdog、`hardMaxTime` 分段；
3. tool_call ↔ ToolResult 配对、`deferred` 收执必结算、终局闸等后台支收齐；
4. `PAUSE_ABORT_REASON` vs `BRANCH_ABORT_REASON` 消歧、`stableSessionId` 哈希口径、`trimUnresolvedToolCalls` 存档卫生；
5. `FileLockManager`、`FileWriteOwnership`（`main` vs `agentId`）、会话级 worktree 归属；
6. **UI 活动面板不是模型反馈**：`SubagentActivity` 事件只给人看（`insertionMessaging.ts:11` 已退役机械播报），模型只见 `ToolResult`、后台结算内部消息、`SteerInjected`；新增能力必须走模型可见通道，不能靠 UI 暗示。

## B3. 能力设计

### B3.1 分支现状账本（P0，已落 2026-12-02）

把 `live_branches` 花名册从「名字列表」升级为**事实账本**，进 `buildEnvFacts`（GUI/CLI 双面）与 `Harness.buildContext` 的 `EngineContext`。

实际渲染（`src/shared/branchLedger.ts`，纯函数、不读时钟）：

```
<live_branches>
Delegated branches in flight right now (a roster, not an order):
- call_id=call_abc123 role=负责实现的前端工程师 state=running elapsed=2m14s tokens=18k task=实现登录表单
Use a call_id exactly as written when a branch is the subject of a tool call; this list says what exists, not what to do with it.
</live_branches>
```

字段来源与约束（有测试锁）：
- 全部来自 `SubagentOrchestrator.branchView()`：`callId/agentName/state/cause/inputSnippet/role`；B3.1 补全时加了 `elapsedMs/tokensUsed`（时长在取快照时现算；token 与活动卡同源，随 TokenDelta 累加）。
- 无在飞支返回空串，调用方零注入；行数封顶 12，超出显式写 `(N more not listed)`；任务片段压成一行、截断 60 字符；`cause` 截断 40 字符；`role` 缺省退回 `agentName`，不出现 `undefined`。
- 措辞是 roster 不是 order（沿用 adaptiveControl 的 A3 判例）。

EngineContext 的消费点（补全的那一半）：`AgentLoopEngine` 的 HANDOVER 指令会附上账本，并明说「还在飞的支是 pending，不得写成完成」——收尾总结是最容易把在飞支写成已完成的地方。

未落字段与原因：初稿列的 `deliverable` / `steerable` 没有落地——`deliverable` 需要一套文件归属账（现在宿主不按支记文件），`steerable` 只是配置项不是事实；`depends_on` 当时属于尚未开工的 B3.3，现已在 B3.3 两步落地。

### B3.2 `steer_branch` 工具（P1，已落 2026-12-02）

落地形状：工具只在「有在飞支 **且** 宿主配了转向通路」时进模型清单；执行器 `executeSteerBranchTool` 与 stop_branch 同构（按名短路，不建账）。宿主缝是编排器配置的两个回调：`enqueueSteer`（投递，带 `source`）与 `hasPendingUserSteer`（用户优先）。GUI 接 `steerBus`（`source !== 'model'` + `displayText` 非空 = 用户条目），CLI 同源；`ToolRegistry` 按名转发。观测用 `appendTrace({type:'branch_steered'})` + 子引擎既有的 `SteerInjected`→`lifecycle:'steered'` 回执；**`sessionLedger` 未接**（它是 GUI 宿主侧的问答账，编排器不持有）。

**递送确认（补，2026-12-02）**：入队成功 ≠ 已被读到。编排器在 `enqueueSteer` 成功后记 `pendingModelSteers`，子引擎发 `SteerInjected` 时清零（一次 drain 会取走该支所有可投条目）；结算时仍有余额，就在结算体的 `output`/`reason` 追加 `[steer not delivered]`，说明改向没被读到、要按新方向继续需重新委派并把方向写进任务书。工具本身的回执只承诺「已排入转向队列」，不再说「已送达」。队列条目带 `source: 'user' | 'model'`，用户优先不再靠 `displayText` 反推。

**schema**（与 `STOP_BRANCH_TOOL_DEF` 并列）：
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
1. `branchView(call_id)` 核实在飞；不命中 → 诚实错误 + 当前在飞名单（与 stop_branch 的自纠口径一致，`SubagentOrchestrator.ts:1762`）。
2. 冲突优先级：**用户插话 > 模型 steer**。用户插话的 `steerBus` 条目先消费；若该支已有 pending 用户 steer，模型工具返回「已被用户指令占用」，不改向。
3. 投递走既有 `steerBus` 定向通道（`steerTargeting.ts:54-91`），注入子引擎为 internal user 消息；子支下一 THINK 看到，不新增 tool_call/result 配对。
4. 记账：`SteerInjected` 观测（子引擎消费时发）+ `branch_steered` trace（投递时发）；`sessionLedger` 未接（见上方落地形状）。
5. 权限：与 stop_branch 同口径**不设权限卡**（非破坏），但全程可审计。

生命周期：`BranchLifecycle` 不新增 `steered` 状态（分支仍是 delegating/running/pausing/暂停/三终态）；转向回执走既有的 `SubagentActivity.lifecycle='steered'`（观测面），不改分支状态机与终态规则。

### B3.3 `depends_on` 依赖编排（P2，两步均已落 2026-12-03）

委派工具 schema 增 `relay.depends_on?: string | string[]`：同批 `relay.as` 名、**本批** callId，或已受理在飞/排队支的 callId；指向跨批在飞支时进入 `queued`，由宿主在依赖结算后调度起飞。

**第一步已落（纯函数层，`relayPipeline.ts`）**：`parseRelayDecl` 收字符串/数组并剔空白重复；`planRelayLevels` 把它们当起飞顺序边（与 `relay.from` 的数据边共存，同一上游被两处点名时两处各减一次）；成环、自依赖、名字不存在均返回诚实错误并跳过该调用及其下游（不静默排队）；schema 描述与错误文案直接写给模型。

**第二步已落（跨批 queued，2026-12-03）**：
- 跨批依赖进入编排器端口的排队集合（`SubagentOrchestrator.ts:430` `queuedTakeoffs`，经 `:664` `isPending` 给批次协调器放行；**`BranchLifecycle` 不加状态**，仍是 delegating/running/pausing/paused/completed/aborted/failed 七态——初稿写「已有 queued 态」是错的），**受理收执照旧 `deferred:true`**，文本只说「已排入队列」；依赖支结算后由宿主调度起飞；
- 依赖支 `stopped/failed` 时**不自动重派**，把事实作为 internal user 消息送达父模型，由模型决定改派/放弃；
- watchdog / `hardMaxTime` 从真正起飞时刻起算，排队不吃执行时间；终局闸（`AgentLoopEngine.ts:1918-1966`，`pendingCount()` 已计 `queuedTakeoffs`）把 `queued` 支也纳入等待集合，避免草稿把未起飞的活说成完成；
- 与 `detach` 共存：`detach:false` 且有未满足依赖时退回同步等待（不拒绝、不丢活），沿用现有退回同步先例（detach 测试 `:168-192`）；
- 排队/起止时刻（`c2763d5`）：结算体带 `queuedMs` / `startedAt` / `settledAt`，`queuedMs >= 1` 时模型可见消息追加「排队等待 X 后起飞，执行 Y」；直接起飞的支文案逐字节不变。

宿主侧（`planRelayLevels`，`relayPipeline.ts`）已落：成通用 DAG 拓扑校验，成环/自依赖/名字不存在 → 工具返回诚实错误，不静默排队；`isExternalDep` 放行指向外部在飞支的依赖，交给编排器排队（`bbebc8d`）。

### B3.4 预算分配（P1，已落 2026-12-02）

委派工具增 `budget?: { maxTurns?: number; maxTokens?: number; maxWallMs?: number }`（与 relay/detach 一样集中注入到每个委派 schema，不改角色定义本体）：
- `clampDelegationBudget`（导出的纯函数）以 `deriveSubagentBudget` 的结果为上限，只做**向下钳制**；`maxWallMs` 同时压低总墙钟与 `hardMaxTime`（单片不能比总时长长），但只有显式请求才改写角色的 `defaultTimeoutMs`——否则分段切片会退化成一段。
- 钳制后逐项回告：`budget maxTokens 500k → clamped 10k (host ceiling)`；随正常完成的结果字段 `budget` 回给模型，**只在真发生钳制时出现**（未传预算的结果形状逐字节不变）。
- 模型可调低不可调高；为零/负数/非对象按非法参数在**受理之前**拒绝（不会先给收执再后台失败）。
- 不新增跨会话预算账，避免碰快照。
- `budget` / `detach` 不参与 `stableSessionId` 断点键（补，2026-12-02）：它们改的是这一支怎么跑，不是它跑什么；进哈希会让同一任务换预算或换前后台就找不到原存档。

### B3.5 拆分教学常驻化（P0，已落 2026-12-02）

`wantsDelegationScale` 的正则判断是典型「宿主替模型判场景」——两侧都翻过车：漏判（来源集合不在词表）时模型连打 6 次搜索；误判时单文件修复被推给 worker（用户原话「绕弯子」）。B-P0 已整族删除：`wantsDelegationScale`、`DELEGATION_SCALE_RE`、`SINGLE_UNIT_RE`、`PROJECT_SCALE_RE` 与 `PARALLEL_FIRST_DIRECTIVE`。（`PromptAssembler.buildRequestDetailFragments` 函数本身保留，`:355`；初稿写「已删」不实——删的只是正则族，闸门换成了 `hasDelegationActivity`。）

落地分工：
- `PARALLEL_SCOPE_NOTE` 常驻（只要委派工具在场）：只讲成本事实——独立工作并行、有依赖按序、单文件/单链路留在主线。
- `MULTI_AGENT_MECHANICS_PROMPT` 改由宿主事实 `hasDelegationActivity` 控制：`SubagentOrchestrator` 只在真委派路径置 `delegatedOnce`（stop/未知工具不算，停支/续跑不清零），GUI/CLI 每回合传 `hasDelegated()`。
- 首次委派的形状与触发由委派工具 description 承载（教学跟着工具走）；**未采纳初稿的「按需由 discover 检索」**——那会把「要不要看」再次变成一次模型决策成本，而会话事实本来就已经是宿主知道的。

测试同步：`promptLayers.test.ts` 改为锁「源码里不再出现那一族符号」+ 常驻体积红线；`PromptAssembler.test.ts` 锁「同一句请求，派过支前后机制段在场差异」。

### B3.6 失败现状注入（P2，已落 2026-12-03）

把 `FailurePolicy` 的同类计数、距 degrade/stop 的剩余额度、死路摘要作为事实行进 envFacts（处方化，参考 A7 研究收束令的措辞判例：「预算线是宿主抬的，证据够不够是你的事」）。stop 仍由宿主确定性执行，模型只拿到「还剩多少空间」的事实。

落地（`982393a`）：
- 新增 `shared/failureStatus.ts`：`FAILURE_LADDER` 是阶梯阈值的唯一来源，`FailurePolicy.decide()` 的分支与事实行引用同一组常量——不会出现「事实说还剩 2 次、下一轮实际就停」的漂移。
- 引擎在每次 `FailurePolicyDecision` 后按 `sessionId` 记一条现状（同类计数 / 同调用重复 / 同类别次数 / 最近失败 / 死路摘要 ≥2 次）；干净工具体轮与 `failures` 清零同点作废，避免把已翻篇的阶梯递给下一回合。
- GUI `buildEnvFacts` 与 CLI `buildCliEnvFacts` 读即清地注入；无失败零注入。事实行只报计数、阈值、最近失败与死路，不写「必须放弃」；停手仍归宿主。
- 与初稿的差异：死路摘要取自引擎喂给策略的同一份失败账（也是 `FailureLedger` 观察的来源），没有反向读取 Harness 的私有账本——GUI 路径并不持有那个账本，共用输入才是跨面一致的口径。
- 测试：`shared/__tests__/failureStatus.test.ts` 锁计数/阈值/读即清/会话隔离；`AgentLoopEngine.test.ts` 锁「失败后记录、干净轮作废」。

## B4. 分期、验收、回滚

| 期 | 内容 | 验收判据 |
|---|---|---|
| B-P0（已落 2026-12-02） | B3.1 账本 + B3.5 教学常驻 | `live_branches` 事实与 `branchView()` 一致；无支时零注入；常驻体积红线过；插话/委派相关 prompt 测试零回归 |
| B-P1（已落 2026-12-02） | B3.2 `steer_branch` + B3.4 `budget` | 定向投递只到被点名支；用户插话优先级；不命中自纠；无 tool 配对破坏；钳制回告。落地测试：`__tests__/branchControl.test.ts`（16 例，含递送确认），未改写既有 steer/预算用例 |
| B-P2（第一步已落 2026-12-03；第二步已落 2026-12-03；B3.6 已落 2026-12-03） | B3.3 `depends_on` + B3.6 失败现状 | **已落**：`relay.depends_on` 收本批阶段名 / 本批 callId，成环·自依赖·名字不存在均报诚实错误并跳过下游（DAG 起飞顺序 + 成环拒绝）。**第二步已落**：跨批 queued——依赖指向还在飞 / 已排队的支时受理收执照旧 deferred、文本只说「已排入队列」，结算通道就是既有 deferred 结果通道；依赖失败/被停不自动重派，把事实报回；`detach:false` 退回同步等待（不拒绝、不丢活）；watchdog 与硬预算从起飞那一刻起算；终局闸 `pendingCount()` 纳入 queued。队列满不顶掉在飞支，继续排队等下一次结算。（改动：`SubagentOrchestrator.ts` + `SubagentOrchestrator.detach.test.ts` 新增 3 例；`shouldDetach` 只把带 `as`/`from` 的 relay 链成员强制同步，只有 `depends_on` 的跨批声明不被误当成链成员。）**结算通道补全**：跨回合到达的结算改在回合起点（`before_think` 改写后、第一次请求前）先取，不等下一次工具批；被暂停/停掉的依赖不算「成功」，排队的支不起飞（暂停体在结算里仍是 success:true，但拿不出产出）。**排队/起止时刻**（`c2763d5`）：`DetachedBranchSettlement` 带 `queuedMs`/`startedAt`/`settledAt`，排队支的送达文案追加相对等待与执行时长。 |
| B-P3（B-P3a-1/2a、2b 包装/结算与 GUI 开关、P3a-3 合并出口、P3a-4 披露 UI、B-P3b-1 支级 worktree 已落；B-P3c 不做） | relay 运行中追加阶段 / 支级 worktree | 已另立文档：[branch-isolation-merge-design-2026-12.md](branch-isolation-merge-design-2026-12.md)——B-P3a 支级写账 + 三路合并已落（overlay 缺省关、`merge_branch` 显式合、全有或全无 + 回滚、两面原子写端口），B-P3b-1 的 `isolate: 'worktree'` 同日已落（真 git 工作树、上限 2、整支合并、未合并保留），B-P3c relay 追加不做 |

B-P0/B-P1 验收已执行（2026-12-02）：`bun run typecheck`、`bun test`（全量 5993 pass / 2 skip / 0 fail，406 文件）、`bun run lint:conventions` 均通过。

回滚：全部能力以工具 schema 条件在场 + kill switch 控制（沿用 `detachDelegations` / `PURE_DETACHED_DELEGATION` 形态）；不落新的存档字段，`SessionSnapshotV3` 不动。

## B5. 风险

1. **模型 steer 与用户插话打架**：必须以用户意志为契约优先，否则会把「用户已改向」悄悄覆盖。
2. **queued 支造成终局闸过长**：依赖链长时终局等待放大；给 queued 支单独墙钟上限（从受理起算的绝对上限），到点按诚实失败结算并送达事实。
3. **预算参数变成提示词游戏**：钳制回告必须逐次真实，不能只回告不执行；否则模型会以为放开了额度。
4. **教学常驻把体积顶破红线**：短版只放形状，不放流程步骤（决策边界 §三「流程规则越位」）。
5. **把 UI 当模型反馈**：任何新状态必须走 `ToolResult` / 内部消息 / `SteerInjected`，不能只在 rail 面板显示就以为模型知道了。

---

# C. 两块合并后的施工顺序建议

1. A-P0 + B-P0（纯逻辑与事实面，零行为变化）→ 全量 `bun test` + `bun run typecheck` + `bun run lint:conventions`。**已执行（2026-12-02）**。
2. A-P1（纯模块）已落；接 usage 与 `suggestCompaction`（A-P2）→ 真机付费端点取 cache 命中率基线，确认无回归后再打开 defer。
3. B-P1（steer + budget）已落 → 观察模型实际使用率与冲突率，再决定 B-P2 是否值得。
4. 两块都不要把「模型自主」当成口号：每次下放都要能回答「这是决策还是机械手」，答不出就留在宿主。

---

## D. 审计复核修复记录（2026-12-02 → 12-03）

审计口径：逐项对照「设计稿承诺」与代码落地，区分已解决 / 部分 / 未动 / 设计事实错误。下表只记本轮真正改码的项，未动的仍留在 A5/B4 的缺口里。

| 提交 | 问题（为什么改） | 改到哪一步 |
|---|---|---|
| `4890f9f` | `CACHE WINDOW` 事实以 internal user 消息回到转录，下一回合按 run 局部去重失效又 push 一条，envFacts 再念一遍；`stableSessionId` 把 `budget/detach` 算进断点键，同一任务换预算找不到原存档 | 注入前查历史同文；defer 处理完清信箱；断点键只哈希任务正文，控制参数退出哈希 |
| `c59040d` | 披露信箱是 `cacheWindow.ts` 的模块级单槽，多窗口/多会话共进程会串话 | 信箱按会话键存；键由 `ContextEngine.cacheWindowKey` 持有，GUI 传 sessionId、CLI 传 createHarness 的 sessionId；引擎递完事实调 `clearCacheWindowDisclosure()` 清本会话信箱 |
| `6e1c00d` | `steer_branch` 入队即返回「已送达」，而分支若在下一个 THINK 边界前收工，定向条目永远不会被 drain；`hasPendingUserSteer` 用 `displayText` 反推来源，模型条目也是 internal 且无原话 | 回执只承诺「已排入队列」；编排器记 `pendingModelSteers`，子引擎 `SteerInjected` 时清零，结算仍有余额就在结算体写 `[steer not delivered]`；队列条目带 `source`，用户优先按 source 判 |
| `5c8e5cc` | L2 摘要 / L3 回填与基础 system 拼进同一个带 `cache_control` 的块，每次压缩都改写断点前全部 system+tools，前缀缓存作废（审计中的 A-P1「压哪里」缺口） | 两处产物标 `internal`；TS 适配器与 Rust 代理按稳定/非稳定拆多块，断点只落最后一个稳定 system 块；摘要作为后继块按轮重发，消息顺序与转录合并逻辑不动 |
| `aa2523d` | `warmStreak` 聚合 `hit > 0`：稳定 system 块每回合都在缓存里，正文整段 miss 时它照样算「命中」，defer 于是把压缩推到 95% 硬线前，最后那次被迫压缩最贵；缺 provider 侧分段 usage，也不能凭空拆 system/正文 | 改成「同代次内 cache read 比上一发长」：正文断点每发前移，真在缓存里时读数必然增长，只命中固定 system 前缀时停在系统段；压缩换代后不拿旧读数当基线。平盘命中仍是 cache-cold（85% 即压） |
| `6a5ff6b` | Rust 镜像把空 system 段原样发成 `{type:"text",text:""}`（TS 侧 `filter(b => b.text)` 会丢掉）：Anthropic 对空 text 直接 400，而断点若落在空块上整个 system 前缀都白写 | 分段与断点选择抽成纯函数 `anthropic_system_blocks`：空块跳过、断点只落最后一个稳定块、全空不发 system；补 Rust 单测 |
| `955fe2e` | 发送前执行器只认硬编码 85/70，而排期器按绝对硬线（max − hardMarginTokens）判：窗口 ≤ 约 2.7 万时硬线先到、`needsCompaction` 仍 false，那一发照旧撞 provider 拒绝；defer 也没有独立开关，真机回退只能整体关掉缓存窗口 | `CompactionSchedule` 交出 `triggerTokens/targetTokens`，`compactBeforeSend(messages, schedule)` 用 `compact(...,{softTokens})` 照做；引擎前置判定与压后复检只认排期；`PURE_CACHE_WINDOW_DEFER=0` 关掉 defer（reason=defer-disabled），硬线 / stale-write / 未到软线不动 |
| `a584394` | idle 三条槽（GUI 闲时、autoContinue 容量间隙、CLI 轮间）只把排期当开关用（defer 就跳过），真压时仍写死 85/70：小窗口里硬线先到而 85% 未过，这三条槽会白等 | 三处都用排期的 `softTokens`；只有 compactor 不排期（`triggerTokens = 0`）才退回旧值；`cliPreCompact` 形状锁同步 |
| `e1f3794` | B-P2 第一步：委派没有可声明的起飞依赖（`relay` 只能传数据，跨批顺序只能靠模型逐轮串），静默排队又会丢活 | `relay.depends_on` 收本批阶段名 / 本批 callId，只加顺序边；成环·自依赖·名字不存在均报诚实错误并跳过下游；跨批依赖如实拒绝（不再静默排队） |
| `7293c95` | B-P2 第二步此前没落：依赖别的批只能报错，模型只能逐轮串行，静默排队又会丢活 | `depends_on` 指向在飞/排队支时受理收执照旧 `deferred`、文本只说「已排入队列」；依赖结算后由宿主调度起飞，watchdog/硬预算从起飞起算；依赖失败或被停不自动重派；终局闸纳入 `queued`；`detach:false` 退回同步等待；`shouldDetach` 只强制 `as`/`from` 链成员同步（`SubagentOrchestrator.detach.test.ts` +3 例） |
| `82b6d7d` + `bbebc8d` | 真机 GUI 两轮都没走到 queued 路径，根因两层：受理收执没有 `call_id`（模型无从指名在飞支，改用同批 `relay.from` 或带产出重派）；就算写出 callId，批次协调器先把跨批依赖当「未知名字」拒绝，排队逻辑根本没机会跑 | 收执交出 `call_id` 并明说 `relay.depends_on` 用法；`planRelayLevels(nodes, {isExternalDep})` 放行指向外部在飞支的依赖（不报错、不加边、不算入度），`DetachedBranchPort.isPending?()` 由编排器实现；relayPipeline 用例 +1 |
| `ebc05cf` | B-P2 第二步的结算通道没接完：跨回合到达的结算要等下一次工具批才进转录（模型开场规划里少一条已回来的活，会把同一件事再派一次）；被暂停/停掉的依赖在结算体里仍是 success:true，排队的支带着空上下文起飞 | 引擎在回合起点先取结算（`before_think` 之后、第一次请求前，与 steering 同一缝）；queued 的依赖判据改读 `branchOutcomeOf`（paused/stopped 不算成功）；`AgentLoopEngine.test.ts` +1 例、`SubagentOrchestrator.detach.test.ts` +1 例 |
| `b4b2d32` | 真机读数长期为假：TS 适配器流式请求从不带 `stream_options.include_usage`（Rust 代理一直带），`consumeTurn` 收了 usage 又漏在 `return` 外——于是每次都报「provider reported none」，误判成端点不报 | 流式请求一律带 `include_usage`（端点 400 就撤掉重发一次，本进程不再带）；`consumeTurn` 把 usage 交出去；取到首组真机基线（A5） |
| `c2763d5` | 结算消息只有执行时长，排队支在队列里等了多久没有任何一方记录——模型复盘跨批依赖时无法量化等待 | `DetachedBranchSettlement` 补 `queuedMs`/`startedAt`/`settledAt`；编排器在入队、起飞、结算三处落账；引擎只在 `queuedMs >= 1` 时追加「排队等待 X 后起飞，执行 Y」，直接起飞的支文案逐字节不变；不暴露绝对时间戳；两条路径各补测试 |
| `982393a` | 失败阶梯的计数只活在引擎的 `failures` 数组，回合结束就散；下一回合的模型看不到还剩多少额度，同一个死路常被原样再走 | 新增 `shared/failureStatus.ts`（阈值常量与 `decide()` 同源、会话分槽、读即清、干净轮作废）；引擎在每次 `FailurePolicyDecision` 后记录，GUI/CLI 的 envFacts 注入计数/阈值/最近失败/死路摘要；stop 仍由宿主执行 |

本轮已落：B-P2 两步（本批 DAG、跨批 queued 起飞、queued 从起飞起算、终局闸纳入 queued、依赖失败不自动重派、排队/起止时刻披露）与 B3.6 失败现状注入（计数/阈值/死路摘要进 envFacts，干净轮作废）。A5 真机已取到逐轮命中率与「每 100 轮压缩次数」（`675a48a`：20 轮实测增长外推，不是跨软线直测）；仍缺「压缩前后 5 轮命中率」（20 轮内没跨过软线，真压缩没发生）与 p95 TTFT（只有三个单点读数）。B3.6 失败现状注入已落（`982393a`）；B-P3a-1 已落（2026-12-04：`src/shared/branchChangeSet.ts` + 20 例，纯函数无接线）；B-P3a-2a 已落（`src/coding-agent/branchWriteLedger.ts` + 16 例：基线/上限/摘要，无接线）；B-P3a-2b 的原始读口已落（`src/shared/branchOverlayPort.ts` + 11 例：200 行分块/截断对半拆读/拼接，CLI node:fs 与 GUI read_file IPC 两面同口径），overlay 包装/结算/合并出口仍未开工。**2026-12-05 增补**：B-P3a-2b 的 overlay 包装/结算与 GUI overlay 开关、B-P3a-3 的 `merge_branch` 出口（权限闸、在飞拒绝、全有或全无、倒序回滚、`NodeToolAdapter`/`TauriToolAdapter` 两面原子写端口、GUI 工具包装层端口透传）已落；B-P3a-4 的未合并事实披露同日落地（活动投影带 `changeSet`，工作台显示「N 个文件待合并 / 支账已全部合并」，合并成功后再推一拍刷新同一张卡）。上一轮「端点不报 usage」的结论是错的：根因是本仓两个缺陷（`b4b2d32`：漏发 `stream_options.include_usage`、`consumeTurn` 漏 return usage），修正后端点一直有数（`prompt_tokens_details.cached_tokens`，且不额外回独立 usage chunk）。free 池不作验收面。全量 `bun test`（2026-12-03，409 文件并发）：仍有 9 条 Harness 记忆 / 课程反射用例在并发负载下 5000ms 超时（`Harness.test.ts` 单跑 65 pass），与上一轮 13 条同类；不把它记成回归通过。

**2026-12-04 复核**：文档描述漂移 7 处已修（签名两参、`cacheWindow.test.ts` 16→25 例、`chat.test.ts` 锁的是 GUI idle 可取消性、`BranchLifecycle` 无 `queued` 态、`buildRequestDetailFragments` 仍在、反应式学的是整份预算非 `hardMarginTokens`、全部行号锚）；B-P3 拆成独立设计稿 `branch-isolation-merge-design-2026-12.md`。全量 `bun test` 重跑：411 文件 6081 例（含新增 20 例 `branchChangeSet`），**3 条**并发超时（`Harness system-prompt cache freeze` 5035ms、`Harness lesson reflector (E1.1) … term_alias draft` 8006ms、`Harness memory injection attribution` 5695ms，均 5000ms 上限），6074 pass / 3 fail；`Harness.test.ts` 单跑仍 65 pass、`branchChangeSet` 单跑 20 pass、`branchWriteLedger` 单跑 16 pass——是并发负载下的计时抖动，不是功能回归。A5 增长读数见上节：单请求 ~590k 到不了软线；2026-12-04 补余额后两次试打**仍 403 `overdue balance`**（request id `0217963527353548695c7f8d713921893bdf6b1ac549be5e5b7c4`、`021796352757275c53d9a47ba265d3b497384fba5f3e8fe43ca43`），且上一轮 `a5probe` 的账没有落到 `~/.pure/sessions`，**不可续**——余额真正到账后要从 ~20k 重新长到 590k 再跨线，不是从 590k 接着读。
