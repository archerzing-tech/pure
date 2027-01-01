# pure 收敛与优化落地计划（2026-12-28）

> 状态：**进行中** | 基线 `main @ e7c264f5`（v4.15.2） | 来源：2026-12-28 产品差距与上下文机制评估后的落地排期
> 本文只排期与验收，不重复定位权威（[pure-positioning-2026-11.md](pure-positioning-2026-11.md)）与决策边界（[decision-boundary-2026-11.md](decision-boundary-2026-11.md)）。实现与本文冲突时以代码为准，并回写状态。
> 纪律：每阶段先补可观测读数，再改行为；行为改动默认带显式开关或可回退；不做无收益证据的默认值翻转。

## 一、目标与边界

**目标（按优先级）**

1. 把上下文切换从「宿主正则判档」收敛为「稳定前缀 + 延迟工具 + 少量机械兜底」，并让误判可观测、可回放。
2. 把压缩从「散文摘要 + 固定水位」升级为「结构化任务状态 + 可回收历史 + 成本可对账 + 防抖动」。
3. 收敛功能面：差异化能力保留并做深，非主线重资产降为可选/延迟/插件路径。
4. 补同模型同任务的可验证读数，拆掉两个巨石文件。

**不做**

- 不自研模型、不做云端托管平台。
- 不为了减面删掉定位里的差异化：中文 IM 渠道、插话协议、证据闭环、三层转录分离、AGENTS.md 分层、模型中立。
- 不在没有真机/单测证据时翻硬默认值（例如 `PURE_GREEN_GATE`）。
- 不碰 `src/character/` 红线与 `character_core` / `character_expression` 契约。

## 二、分期总览

| 阶段 | 主题 | 状态 | 验收锚 |
|---|---|---|---|
| P0 | 观测与基线：上下文决策、压缩成本、工具使用面 | 已完成（P0-1/2/3 已落） | 记录进观测/session 统计，不存原文 |
| P1 | 上下文切换收敛：稳定缓存前缀、延迟工具、机械判据降级 | 已完成（P1-1/P1-2/P1-3/P1-4 已落） | hello 固定成本不回升 + 误判样本可回放 |
| P2 | 压缩升级：结构化任务状态、异步/成本入账、thrash 保护、历史回取 | 已完成（P2-1..P2-5 已落，待真机读数） | 压缩轮耗时与 token 可解释；反复压缩有停点 |
| P3 | 功能面收敛：重资产外置、工具入口合并 | 已完成（P3-1..P3-5 已落） | 核心常驻工具/schema 只降不升，使用数据可裁剪 |
| P4 | 工程与验证：拆 `lib.rs` / `NodeToolAdapter.ts`，公开对照评测 | 进行中（P4-1 已落；P4-2 工具已落，真机读数待可用端点） | 文件行数上限；同模型同任务对照工具与读数 |

## 三、分阶段施工单

### P0 观测与基线

- **P0-1 上下文档位决策入观测（已落，2026-12-28）**
  - `AgentRunObservation` 增 `contextMode` / `contextModeReason`（枚举与机械 reason，不存用户文本；旧记录缺席=无数据）。
  - `Harness` 透传 `contextModeReason`；CLI 每回合 `setContextModeReason(contextDecision.reason)`；GUI 经 `CodingAgentConfig.contextModeReason` 透传。
  - 目的：后续按 reason 统计 chat/work 分布与误判回放，不靠猜。
- **P0-2 压缩成本对账（已落，2026-12-28）**
  - `ContextEngineConfig.onSummaryUsage`：每次真正发起 L2 摘要后回调一次（成功带响应 usage，失败/超时传 `undefined` 只计次）；`ContextCompactionResult` 增 `netSavedTokens` / `summaryUsage`，`ContextCompactRetry` 的 done 事件带 `netSavedTokens`。
  - `HarnessConfig.onAuxUsage` kind 扩展 `compaction`；经 `CodingAgent` / `createDefaultHarnessConfig` 透传到 GUI `sessionStats.auxCalls.compaction` / `auxUsage.compaction`；`recordCompaction` 同账累计 `compactionSavedTokens` / `compactionEvictedMessages`；统计面板压缩栏下方展示净省、驱逐消息数与摘要调用次数/token（旧档缺字段隐藏，不写 0）。
  - 验收：真机一轮触发压缩后，turn usage 与 aux/compaction 账能对上；test 锁字段往返（`ContextEngine` 回调与结果字段、`defaultHarnessConfig` 透传、`CodingAgent`→`onAuxUsage`、store 往返、GUI 面板接线）。CLI 侧尚无持久化 aux 账，后续需要时从同一 `onSummaryUsage` 回调接入。
- **P0-3 工具使用面统计（已落，2026-12-28）**
  - `src/shared/toolUsage.ts`：纯函数 `summarizeToolUsage` 读 `parsePromptObservations` 输出，按工具名聚合调用次数、占比、成功率、平均/P95/最大耗时与失败类型；缺 `toolCalls` 字段的旧记录记入 `runsMissingToolCallsData`，不按零调用摊薄占比；无耗时样本时延迟为 `null`。
  - `scripts/tool-usage-report.ts`（`bun run report:tools`）：默认读 `~/.pure/observations/app.jsonl`，支持指定路径、`--json`、`--since <天>`，输出 Markdown 表格或 JSON。
  - 验收：给定标准 app.jsonl，能输出各工具调用次数、占比、成功率（脚本已用夹具实跑验证；单测覆盖聚合、时间窗、缺失数据、Markdown/JSON 导出）。

### P1 上下文切换收敛

- **P1-1 误判回放集（初版已落，2026-12-28）**：`src/shared/__tests__/contextModeReplay.test.ts` 以带 id/期望档位/期望 reason/来源说明的结构化样本锁定分类行为，覆盖会话态强制信号、文本形态、2026-12-27 真机 UI 关卡误判、2026-12-28 天气/日期追问与英文寒暄复查。新规则先过回放再上线；新样本只增不删。
  - 回放先暴露并修复一类误判：英文个人寒暄带 `today/now`（`how are you doing today?` / `what are you doing now?`）被实时疑问兜底升成任务档，`contextMode.ts` 增 `EN_PERSONAL_CHAT_RE`（仅拦问候对象为“你/你的状态”，外部事实查询仍走 work）。
  - 数据现状：本机现有 `~/.pure/observations/app.jsonl` 486 条 `agent_run` 均早于 P0-1、无 `contextMode` 字段；真机误判样本需新版本运行后从观测/会话补录。
- **P1-2 稳定前缀 + 延迟工具（已落，2026-12-28）**
  - 动态能力工具（10 个 schema ≈2.2k token：skill 搜索/安装/读、MCP 搜索/连接/注册、渠道配置、桌面控制、多窗实例）从 work 档常驻清单移入 `discover_tools` 延迟目录；`discover_tools` 描述与 `CAPABILITY_GAP_PROMPT` 补齐「能力工具不在当前清单时先 discover 激活」指引。
  - `ToolRegistry` 拆出 `getResidentTools()`（常驻在前、按注册序）与 `getActivatedDeferredTools()`（按激活顺序追加）；CodingAgent / CLI `toolsDefsProvider` / GUI finalPromptTools 把激活项放在整个工具清单最尾部（子代理、分支控制、plan、interaction 之后），激活一项不改写既有数组前缀，provider 前缀缓存不被中部插入打断。
  - 范围与回退：chat 档仍零工具；GUI 无 workspace 分支保持原 pinned 清单（没有 discover 通路，动态能力工具常驻）；`PURE_CAPABILITY_TOOLS_RESIDENT=1` 可把动态能力工具整体退回常驻旧行为。
  - 观测：`AgentRunObservation.prefix` 记录 `systemHash/toolsHash/stableHash/toolCount/residentToolCount`（只存 hash 与计数）；`src/shared/prefixStability.ts` + `scripts/prefix-stability-report.ts`（`bun run report:prefix`）按会话统计相邻回合稳定前缀断裂、档位切换断裂与「仅尾部追加 deferred」次数；旧记录缺 `prefix` 按无数据处理。
  - 验收：workspace 编码档常驻工具 schema 固定成本下降约 2.2k token，hello（chat）维持零工具；同会话 chat↔work 切换导致的前缀断裂次数可从观测报表读出（旧观测无指纹时明确显示缺数据）。
- **P1-3 正则降级为兜底（已落，2026-12-28）**
  - `resolveContextMode` 收敛为四层：①明确的会话态信号（显式模式/活动计划/插话重入/图片/附件）强制 work；②确定性文本形态（继续词/代码块/URL/路径/长描述）；③词表兜底 `WORK_CUE_RULES`；④最低精度的「实时指代 + 疑问」兜底（排除个人寒暄）。
  - 词表拆分并显式标注按误判成本分层：`action`（显式动作/产物创建/英文工作动词）→ `domain`（工程/界面/产品/图表对象及英文对象词）→ `live-domain`（天气/航班/行情等实时领域词）；`matchWorkCueRule` 取首个命中，实际判定行为与拆分前保持一致。
  - 防扩词契约：每条规则携带 `replay` 回放样本 id；回放测试校验每条规则至少绑定一条真实命中且判 work 的样本、id 存在、无全局正则标志，且所有 `work-cue` 样本至少命中一条规则。新增词/分支必须同时绑定回放样本，否则测试失败。
  - 新增两条兜底样本：`WORK_topic_page`（产品对象线索无显式动词）、`WORK_diagram_svg`（图表形态线索）。
- **P1-4 中间态出口（已落，2026-12-28）**
  - 轻聊档维持零工具 schema（hello 固定成本不回升），`CHAT_MODE_PROMPT` 改为：确需读写文件/跑命令/工具能力时，只回复升级标记 `<switch_to_task/>`，由宿主自动把同一句请求切到任务档重跑，不再让用户重发。
  - `contextMode.ts` 新增纯函数/状态机 `detectChatTaskEscalation` / `ChatTaskEscalationFilter`：流式扣住可能是标记的前缀，确认不是后原样放行；命中标记后吞掉本轮标记文本，GUI 与 CLI 共用同一套识别。
  - GUI：`send()` 的 chat 档流式与终态（含非流式 `finalOutput/messages`）都检测标记；命中时移除标记段、不把标记轮并入 `this.messages`/不落盘，收尾通过 `opts.forceWork` 延后一拍自动重跑原请求（保留用户气泡、`skipUserPersist/skipUserBubble` 不重复入账），观测 reason 记 `chat-escalation`。
  - CLI：`consumeTurn` chat 档过滤标记并返回 `escalated`；one-shot 与 REPL 在命中后用任务档重跑同一回合（REPL 不把标记轮消息并入历史），`setContextModeReason('chat-escalation')`，只保留最终任务档答复与状态行。
  - 回退面：标记识别只影响 chat 档；工作档不受影响；若模型不按约定输出标记，行为退回原本的轻聊直接答复，不会产生副作用。
- 验收：hello 固定成本不高于现状；回放集误判率下降；chat↔work 连续切换时前缀缓存断裂次数可观测。

### P2 压缩升级

- **P2-1 结构化任务状态（已落，2026-12-28）**：
  - 新增 `src/shared/compactionTaskState.ts`（纯函数、零 LLM）：`foldCompactionTaskState` 从转录 tool calls/results 确定性折出改动文件、通过/失败验证命令、失败工具报错原文摘录、助手回复里的未决问句（`?`/`？` 结尾行）；同一命令取最后一次状态（失败后重跑成功即移出失败清单），L1 占位符不算新事实，旧事实由上一份状态续接。
  - `formatCompactionTaskState` 输出 `Task state (deterministic; facts from tool calls/results, not an LLM summary)` internal system 块，独立预算 `TASK_STATE_BUDGET_TOKENS=1200`（条目级裁剪，宁缺勿超），`parseCompactionTaskState` 支持跨压缩解析续存；块只保留一份、不叠加。
  - `ContextEngine` 在驱逐路径与 L1-only 路径都注入（`ContextEngineConfig.taskState:false` 可关、`budgetTokens` 可覆写），结果带 `taskState` 条目计数与自身 token；L3 回填里旧的「Already-run commands」收执移除，由结构化状态统一维护。
  - 验收：单测覆盖折算/合并/预算裁剪/解析往返与两类压缩路径注入（`compactionTaskState.test.ts`、`ContextEngine.test.ts`）。
- **P2-2 摘要异步化（已落，2026-12-28）**：
  - `ContextEngine.compactBeforeSend` 默认 `deferSummary:true`（`ContextEngineConfig.asyncSummary:false` 恢复同步）：发送前主动压缩当轮只做 L1/L3/结构化任务状态等确定性工作，L2 摘要放后台生成；结果缓存为 `readySummary`，下一次 `trim`/`compact` 作为最新摘要块落位；`onSummaryUsage` 仍在后台完成后回调一次，`summaryPending:true` 如实标记当轮未等摘要。
  - 后台摘要串行队列（同一引擎不并发多次摘要；在飞时新驱逐段排队，下一轮输入带上前一份结果），失败/超时静默丢弃不阻塞；手动 `/compact` 等直接 `compact()` 路径保持同步等待。
  - 验收：单测覆盖「未 resolve 即返回 + 下轮落位」「`asyncSummary:false` 同步等待」（`ContextEngine.test.ts`、`HarnessContextMode.test.ts`）。
- **P2-3 已驱逐历史回取（已落，2026-12-28）**：
  - 新增 `src/shared/evictedHistory.ts`（纯函数）：把被驱逐消息、L1 清空前的工具结果/写入正文原文、L2 摘要快照追加进有界内存归档（默认 200 条 / 单条 4000 字符 / 总 120000 字符，超限丢最旧）；`searchEvictedHistory` 关键词全命中、大小写不敏感、按 role/summary 过滤、空查询回最近条目，`formatEvictedHistorySearch` 明确标注只读归档、不属于当前窗口。
  - 新增常驻只读工具 `recall_history`（`toolDefs.ts` 定义 + `PUBLIC_TOOL_NAMES`/`CORE_TOOL_NAMES`/`TOOL_TAGS`/`TOOL_METADATA_TABLE`）：参数 `query`/`role`/`limit`（默认 8、上限 20），注册表自持执行，经宿主注入的端口调同一 ContextEngine 的归档检索；CodingAgent 与 CLI 装配点接线，端口缺席时返回诚实错误。
  - `ContextEngineConfig.evictedHistory:false` 关闭归档且不保留副本；`ContextEngine.recallEvictedHistory(query, opts)` 返回工具结果文本；归档只在内存、不落盘、不重复注入对话。
  - 验收：单测覆盖归档追加/裁剪/检索/过滤/格式化（`evictedHistory.test.ts`）、驱逐后回取与 L1 清空原文回取/摘要归档/关闭开关（`ContextEngine.test.ts`）、工具常驻与参数透传/无端口报错（`historyRecallTool.test.ts`）。
- **P2-4 thrash 保护与水位旋钮（已落，2026-12-28）**：
  - `ContextEngine` 记录自动压缩连续无净收益次数，默认连续 2 次（`netSavedTokens < 1`）后自动停手：后续非 `force` 压缩直接返回原消息并如实带 `thrashStopped:true` / `thrashDisclosure`，不再重复付 L1/摘要/改写成本；`thrashProtection:false` 或 `PURE_COMPACTION_THRASH_GUARD=0` 回退旧行为，`maxNoGain` 可覆写连续次数。显式 `force`（手动/反应式/超时救援）不受短路，真腾出空间后清零停手状态；窗口回落到触发线以下也会清状态允许下次重试。
  - 有效窗口水位旋钮：`contextMode.ts` 新增 `workContextBudgetTokens()` / `chatContextBudgetTokens()`，环境变量 `PURE_WORK_CONTEXT_BUDGET_TOKENS` / `PURE_CHAT_CONTEXT_BUDGET_TOKENS` 显式覆盖，缺省维持 96k / 8k 观察值；非法/非正值回退默认。
  - 验收：单测覆盖连续无收益停手与披露、关闭开关后重试、force 有收益解除停手（`ContextEngine.test.ts`）、环境变量覆盖与非法值回退（`contextMode.test.ts`）。
- **P2-5 记忆复注收紧（已落，2026-12-28）**：
  - 新增 `src/shared/memoryReinjection.ts`（纯函数）：`isCompactedHistory` 识别摘要 / L3 回填 / 结构化任务状态三类压缩产物；`hasSessionMemoryInjection` 只认 user 消息里的记忆块（system 摘要文字不算）；`compactSessionMemoryInjection` 把整块 `<session_memory>` 压成 ≤1500 字符的精简摘要（单条 ≤180 字符、保留高优先级条目与省略条数，`<adaptive_context>` 原样保留）；另有 `stripSessionMemoryInjection` 供已有记忆块的恢复会话避免重复注入。
  - `Harness.continueTurn`：历史已被压缩且首轮记忆块已驱逐时只复注精简摘要；历史里仍有 `<session_memory>` 时跨实例继续不重检索、不重注。`Harness.run` 恢复会话同样处理，保留已有记忆/精简复注。
  - 验收：单测覆盖 7K 级记忆压到 ≤1500、关键条目保留与 adaptive_context 原样（`memoryReinjection.test.ts`），以及压缩后重建 Harness 复注精简摘要而非整块（`Harness.test.ts`）。
- 验收：压缩轮等待时间显著下降；摘要/状态 token 计入账；无收益压缩能停止；W-1 复注体积下降且行为不回退。

### P3 功能面收敛

- **P3-1 桌面逆向/扩展工具链（已落，2026-12-28）**：
  - 新增 `src/shared/desktopAppToolkit.ts`：7 个桌面应用工具 schema 从 `BUILT_IN_TOOL_DEFS` 移出，放入显式可选工具包；`PURE_DESKTOP_APP_TOOLKIT=1` 开启后才由 `ToolRegistry` 注册并进入 `discover_tools` 目录，默认不注册、不占默认工具目录。执行面与权限标签（`ToolRegistry` 的 `TOOL_TAGS`、两端适配器实现、`TOOL_METADATA`）保留在核心。
  - 默认提示词收紧：`INVESTIGATION_PROMPT` / `DESKTOP_APP_EXTENSION_PROMPT` 不再直接教模型调用 `app_probe` / `binary_query` / `app_copy` 等默认目录外工具，改为指向 `desktop-app-extension` 技能与显式开关；技能文本同步注明工具包 opt-in 与无工具时的普通文件/命令检查回退。
  - 适配器/设置清单（Node、Tauri、toolInventory）同样只在开关开启时包含这套工具 schema。
  - 验收：单测覆盖默认目录不含、公开集/权限表保留、开启后只经 discover 激活且常驻前缀不变（`desktopAppToolkit.test.ts`）；提示词契约与预算测试同步。
- **P3-2 富呈现能力（已落，2026-12-28；2026-12-29 按用户要求改回默认开启）**：
  - 2026-12-29 真机折线图判例（默认「画折线图」只输出 ASCII 文本图或用 HTML+截图绕路）证明默认关闭造成体验退化。用户明确偏好直接看到富文本/图形形式，并强调富文本呈现是 pure 作为 agent 与人交互的一大特色、不能丢；故 `richPresentationEnabled()` 改为**默认 true**（长期基线，不得为省 token 再默认关闭），仅 `PURE_RICH_PRESENTATION=0/false/off` 显式关闭（非法值按默认开启）；默认提示词恢复完整富视觉指针与按请求 DSL，并提高优先级：信息价值原则写「直观（最高优先级）：富文本/图形呈现优先于纯文本、表格和 ASCII 文本图」，常驻视觉指针加「Rich visuals outrank plain text.」，`presentation_guide` 描述声明富形式默认开启。
  - 新增 `src/shared/presentationPack.ts`：`RICH_PRESENTATION_SWITCH=PURE_RICH_PRESENTATION` 显式开关与 `richPresentationEnabled()`；默认核心只开放基础卡片（table / image / fold / image_gen / ascii），富呈现卡片（routing / mermaid / puml / chart / map / html / svg / paint / math）仅在开关为 `1` 时进入目录与匹配。
  - 模型可见面收紧：默认提示词改用 `CORE_VISUAL_POINTER` 与 `CORE_INFORMATION_VALUE_PRINCIPLE`，不再常驻 Mermaid/PlantUML 标签枚举、chart/map/paint 交付硬要求；`ROUTING_ESSENTIALS`、chart/map/paint DSL、SVG 细则、CLI 线框说明、渠道 mermaid/puml 说明均只在表现包开启时注入。`presentation_guide` 工具说明同步收短并注明开关。
  - Lottie/WebP 富预览归表现包：默认 artifact 卡不挂 Lottie/WebP 内联预览，Markdown 的 `.lot/.lottie` 与 `.webp` 图片降级为可点击文件链接；`PURE_RICH_PRESENTATION=1` 恢复原渲染与内联预览。重渲染实现、自定义表现卡（用户显式配置）与旧会话回放保留，避免破坏转录。
  - 验收：新增 `presentationPack.test.ts` 覆盖默认核心目录/提示词/DSL 不泄漏、开关恢复完整卡片与提示词、自定义卡保留、工具目录常驻与能力清单；既有富呈现测试在开关开启态回归，默认预算快照上限未抬高（同一 GUI hello 上下文估算默认 4506 token / 开启富包 4680 token，工具 schema 10429 token）。
- **P3-3 自进化/睡眠反思（已落，2026-12-28）**：
  - 新增 `src/shared/evolutionSwitch.ts`：`evolutionOptedIn(configValue)` 统一判据（显式关闭 `PURE_EVOLUTION_DISABLED=1` > `config.skills.evolution=true` > `PURE_EVOLUTION_ENABLED=1` > 默认关闭）。
  - 默认改为 opt-in：GUI `defaults().skills.evolution=false`，`chat.ts` / `delegableRoles` / `overlayRevertHost` / `toolQuarantineHost` 均改为显式 `=== true` 才生效；睡眠编排定时器、记忆棘轮、overlay 回退判定、设置页进化区块同口径仅在开启时运行/展示；CLI `createHarness` / `loadCliExternalTools` / `createTools` 默认关闭并支持 `PURE_EVOLUTION_ENABLED=1` 或配置显式开启；`REFLECTION_DEFAULTS.enabled=false`，Harness 仅在显式 `reflection.enabled:true` 或 `evolutionEnabled:true`（且未被显式关闭）时跑回合末反思。
  - 保留项：显式技能沉淀（“把这个做法沉淀成技能”→ `auto-*` SKILL.md）不依赖进化开关；记忆健康分/生命周期（`healthScore` 等）与归因/回滚机制、进化仪表盘数据读取保留原实现；睡眠编排纯核在宿主已 opt-in 后仍默认开启内部反思段。
  - 验收：新增 `evolutionSwitch.test.ts` 覆盖默认关闭、配置/环境变量开启与强制关闭优先级；`Harness.test.ts` 锁默认不反思与 `evolutionEnabled:true` 自动开启；`delegableRoles.test.ts`、`cliExternalTools.test.ts` 覆盖默认关闭与显式开启；既有睡眠编排、反思器与技能沉淀测试回归通过。
- **P3-4 环境适配层（已落，2026-12-29）**：
  - 新增 `src/shared/environmentAdapters.ts`：集中登记三件环境适配 `workbuddy-bridge` / `github-acceleration` / `network-routing`、各自开关与回退说明；默认保持现状（默认开启），显式 `0/false/off` 时关闭，非法值按默认。
  - GitHub 加速开关 `PURE_ENV_GITHUB_ACCEL`：关闭后 `githubFallbackPrefixes` 只回官方直连、`githubDownloadAttempts` 不生成镜像尝试、镜像梯与 auto mirror-first 关闭、`recordMirrorOutcome` 不写学习表；Tauri 适配器跳过镜像重试分支与 accel 选路。
  - 网络路由开关 `PURE_ENV_NET_ROUTING`：关闭后 `resolveNetRoute` 走直连、原生/出口 `netRoute*Pair` 退化为直连优先 + 通用代理兜底、`recordWarmPrior` / `recordProxyProbe` / `recordNetOutcome` / `recordNetSurfaceOutcome` 不写入、直连/代理健康读取不生效。
  - WorkBuddy 桥开关 `PURE_ENV_WORKBUDDY_BRIDGE`：`scripts/workbuddy-hy4-bridge.mjs`、`workbuddy-hy4-bridge.sh`、`install-workbuddy-hy4-bridge.sh` 在显式关闭时优雅退出/拒绝安装，不启动端口也不改 launchd。
  - 验收：`environmentAdapters.test.ts` 覆盖清单/开关口径、GitHub 加速与网络路由关闭回退、三类脚本在关闭态退出；既有 `githubAccel` / `netRoute` / Tauri 路由用例回归通过。
- **P3-5 工具入口合并（已落，2026-12-29）**：
  - 按 P0-3 使用面证据合并重叠入口：`web_fetch` 吸收 `web_scrape` 的 `selector` / feed / JSON / PDF 能力（Node 直读 PDF 与 Rust selector/feed/JSON 提取均支持）；`list_files` 增加 `pattern` 参数吸收 `glob_files` 的文件过滤，Node/Tauri/Rust 三端实现同步。
  - 旧入口 `web_scrape` / `glob_files` 默认对模型不可见且不进 `discover_tools`（执行处理保留以兼容旧会话与本机脚本），`PURE_LEGACY_TOOL_ALIASES=1` 可把它们放回 deferred 目录（仍非常驻，不恢复常驻可见）。
  - 长尾延迟：`find_files` / `download_file` 移出常驻 `CORE_TOOL_NAMES`，改由 `discover_tools` 按需激活；`PURE_TAIL_TOOLS_RESIDENT=1` 可退回旧常驻表。常驻核心保留 `list_files` / `code_searcher` / `web_search` / `web_fetch` / `git_status` / `git_diff` / `git_commit` / `discover_tools` / `presentation_guide` / `recall_history` / `generate_image`。
  - 提示词与错误文案同步去掉对 `web_scrape` / `glob_files` / `search_files` 的旧入口指引，改指 `web_fetch` / `list_files(pattern)` / `code_searcher` 等可见入口；内部规划证据采集也改走 `list_files(pattern)`。
  - 验收：常驻工具 schema 估算 5451 → 4735 token（-716 token，移除 find_files / glob_files / download_file 三个常驻 schema 并扣除 web_fetch/list_files 参数描述增量）；`deferredTools.test.ts` 覆盖默认可见性、两个恢复开关与 discover 目录；Node/Tauri/Rust 单测覆盖 `web_fetch(selector/feed/JSON/PDF)`、`list_files(pattern)` 与旧别名执行兼容；全量 `bun test` 通过。
- 验收：核心常驻工具 schema 与 system 常驻段只降不升（P3 全程只减不增）；每项外置有开关且主流程回归通过。

### P4 工程与验证

- **P4-1 拆分巨石（已落，2026-12-29）**：
  - `src-tauri/src/lib.rs` 24,355 行按域拆出 17 个同级模块（`http_client` / `mcp_host` / `file_tools` / `encoding` / `command_exec` / `window_ops` / `stream_merge` / `web_io` / `web_cache` / `skills` / `web_scrape` / `workspace_files` / `settings` / `llm_stream` / `persistence` / `system_info` / `desktop_shell`），根文件剩 `run()`、宏/声明与公共接线；每个子模块 `use crate::*;`，条目 `pub(crate)`，根部 `use module::*;` 保持调用点与 `#[tauri::command]` 注册不变。
  - `src/adapter/node/NodeToolAdapter.ts` 4,192 → 742 行，按 file/command/web/download 拆到 `src/adapter/node/{shared,runtime,webFormat,toolContext,fileTools,commandTools,webTools,downloadTools}.ts`；处理器首位接 `ctx: NodeToolContext`，原导出与实例测试 seam（`downloadChain` / `getRangeBuffer` / `downloadChunked` / `handleCodeSearcherFallback`）原样保留。
  - 行为保持：无逻辑改写；仅做模块移动与跨模块可见性调整。源扫描测试改读对应拆出模块，断言未被削弱。
  - 验收：`cargo test --lib` 350 passed / 0 failed / 1 ignored；`bun run typecheck`、`bun test src/adapter/node`（356 pass / 2 skip）、全量 `bun test`（6959 pass / 4 skip / 0 fail）、`bun run lint:conventions` 通过。
- **P4-2 同模型同任务对照评测（已落，2026-12-29；真机读数已产出）**：
  - 新增 `src/evaluation/harnessComparison.ts`：按臂聚合完成率、平均回合/工具调用、平均/总 token、缓存命中率与缓存样本数；未纳入臂与缺失缓存读数输出 `null/—`，不按 0 摊薄，不写「更强」结论。`src/evaluation/bareLoopAgent.ts` 提供最小 ReAct 裸 loop 对照臂（复用同一 `LLMAdapter` 与工具 schema，无 pure 的提示词装配/失败阶梯/压缩/验证闭环）。
  - 新增 `scripts/compare-harness-arms.ts`（`bun run eval:harness`）：同模型、同任务集、同验收命令、同工具适配器跑 `pure` 与 `bare-loop`，支持 `--tasks` / `--provider` / `--model` / `--base-url` / `--out`。Claude Code / Codex 因无法保证同模型同端点在本机记录为「未纳入」并写明原因，不混入跨模型读数。
  - 验收：`harnessComparison.test.ts` / `bareLoopAgent.test.ts` 覆盖聚合、缺失缓存、未纳入臂、Markdown 告警与裸 loop 工具循环/上限；本机可用端点（deepseek-openai / deepseek-flash，两臂同模型同端点）实跑输出 `evals/harness-comparison.json`：3 题两臂均 3/3 完成，`pure` 平均 5.3 回合 / 6.7 工具调用 / 64,813 token / 缓存命中 86.0%，`bare-loop` 平均 7.0 回合 / 8.0 工具调用 / 70,284 token / 缓存命中 93.5%；Claude Code / Codex 未纳入。

## 四、当前批次记录

- 2026-12-28：P0-1 落地（上下文档位决策入 `agent_run` 观测，GUI/CLI/Harness 三面透传）；新增本计划文档。验证：`bun run typecheck`、相关定向测试。
- 2026-12-28：P0-2 落地（L2 摘要用量经 `onSummaryUsage` 入 `auxCalls/auxUsage.compaction`，压缩净省/驱逐与摘要成本同账并在统计面板同屏展示）。验证：`bun run typecheck`、`bun run lint:conventions`、定向测试（ContextEngine / defaultHarnessConfig / compactionAuxUsage / store / statsPanelUsage / contextModeWiring）。
- 2026-12-28：P0-3 落地（`toolUsage.ts` 聚合与 `scripts/tool-usage-report.ts` 导出，`bun run report:tools`）。验证：`bun run typecheck`、`bun run lint:conventions`、`toolUsage.test.ts`、脚本夹具实跑。
- P0 阶段完成；进入 P1。
- 2026-12-28：P1-1 初版落地（结构化误判回放集 58 条样本 + 英文个人寒暄误判修复）。验证：`bun run typecheck`、`bun run lint:conventions`、`contextModeReplay.test.ts` / `contextMode.test.ts` / `toolUsage.test.ts`。
- 2026-12-28：P1-2 落地（动态能力工具延迟化 + 工具清单尾部追加稳定排序 + `agent_run.prefix` 前缀指纹 + `bun run report:prefix`）。验证：`bun run typecheck`、`bun run lint:conventions`、`bun run check:worker`、定向测试（deferredTools / cliCapabilityTools / prefixStability / promptObservability / HarnessContextMode / promptLayers / PromptAssembler / promptBudgetSnapshot / contextMode* / toolInventory）及全量 `bun test`（6880 pass / 3 skip / 1 fail：`NodeToolAdapter.test.ts` 的 Windows `execute_command` 超时部分输出用例为既有环境失败，与本次改动无关）。`report:prefix` 对现有旧观测输出「486 条缺前缀指纹，按无数据处理」。
- 2026-12-28：P1-3 落地（`contextMode.ts` 四层判据 + `WORK_CUE_RULES` 按误判成本分层 + 规则绑定回放样本契约；新增 `WORK_topic_page` / `WORK_diagram_svg` 样本）。验证：`bun run typecheck`、`bun test src/shared/__tests__/contextMode.test.ts src/shared/__tests__/contextModeReplay.test.ts`、contextModePrompt/contextModeWiring/HarnessContextMode 定向测试。
- 2026-12-28：P1-4 落地（chat 档 `<switch_to_task/>` 升级标记 + 流式过滤器 + GUI/CLI 任务档自动重跑，观测 reason `chat-escalation`；chat 档仍零工具）。验证：`bun run typecheck`、`bun run lint:conventions`、`bun run check:worker`、contextMode / contextModePrompt / contextModeWiring / HarnessContextMode / promptLayers 定向测试。
- P1 阶段完成；进入 P2（P2-1 先行）。
- 2026-12-28：P2-1 落地（结构化任务状态块：改动文件/通过·失败命令/错误原文/未决问题，独立 1200 token 预算，跨压缩续存；L3 去掉重复的命令收执）。验证：`bun run typecheck`、`bun run lint:conventions`、`compactionTaskState.test.ts`、`ContextEngine.test.ts`、`Harness*` 与 compaction/engineHost 定向测试。
- 2026-12-28：P2-2 落地（发送前压缩摘要后台化：`compactBeforeSend` 默认不等 L2 摘要，`readySummary` 下轮落位，后台串行队列与 `summaryPending` 标记，`asyncSummary:false` 回退同步）。验证：`bun run typecheck`、`bun run lint:conventions`、`ContextEngine.test.ts`、`HarnessContextMode.test.ts`、`compactionAuxUsage.test.ts`、`defaultHarnessConfig.test.ts`。
- 2026-12-28：P2-3 落地（已驱逐历史回取：`evictedHistory.ts` 有界只读归档 + 常驻 `recall_history` 工具，ContextEngine 归档驱逐消息/L1 清空原文/摘要快照，CodingAgent 与 CLI 接线）。验证：`bun run typecheck`、`bun run lint:conventions`、`bun run check:worker`、`evictedHistory.test.ts`、`historyRecallTool.test.ts`、`ContextEngine.test.ts`、`deferredTools.test.ts`、`promptBudgetSnapshot.test.ts`、`contextModePrompt.test.ts`、`HarnessContextMode.test.ts`。
- 2026-12-28：P2-4 落地（thrash 保护：连续 2 次自动压缩无净收益后停手并带 `thrashStopped/thrashDisclosure`，`thrashProtection:false` 或 `PURE_COMPACTION_THRASH_GUARD=0` 回退，force 不受短路且收益清零状态；有效窗口水位可用 `PURE_WORK_CONTEXT_BUDGET_TOKENS` / `PURE_CHAT_CONTEXT_BUDGET_TOKENS` 显式覆盖，默认维持 96k / 8k）。验证：`bun run typecheck`、`ContextEngine.test.ts`、`contextMode.test.ts`、`contextModePrompt.test.ts`、`contextModeWiring.test.ts`。
- 2026-12-28：P2-5 落地（W-1 记忆复注收紧：`memoryReinjection.ts` 纯函数识别压缩历史并把 `<session_memory>` 复注压成 ≤1500 字符精简摘要，保留关键条目与 `<adaptive_context>`；Harness continueTurn/run 恢复路径不再整块 7K 重注，已有记忆块时不重复注入）。验证：`bun run typecheck`、`memoryReinjection.test.ts`、`Harness.test.ts`。
- P2 阶段完成；进入 P3（P3-1 先行）。
- 2026-12-28：P3-1 落地（桌面逆向/扩展工具链外置为可选工具包：7 个 schema 迁至 `desktopAppToolkit.ts`，默认工具目录不注册不发现，`PURE_DESKTOP_APP_TOOLKIT=1` 开启后经 discover 激活；默认提示词与技能文本改为指向显式技能/开关）。验证：`bun run typecheck`、`desktopAppToolkit.test.ts`、`toolDefs.test.ts`、`deferredTools.test.ts`、`promptLayers.test.ts`、`promptBudgetSnapshot.test.ts`、`toolInventory.test.ts`。
- 2026-12-28：P3-2 落地（富呈现能力外置为显式表现包：默认核心仅保留 table/image/fold/image_gen/ascii 与基础 Markdown/文件卡；`PURE_RICH_PRESENTATION=1` 恢复 Mermaid/PlantUML/chart/map/html/svg/paint/math 卡片、富视觉指针、按请求 DSL 与 CLI 线框说明；Lottie/WebP 默认降级为文件链接/无内联富预览，开启后恢复）。
- 2026-12-29：按用户要求改回富呈现默认开启并提高优先级（用户喜欢直接看到富文本/图形）：`PURE_RICH_PRESENTATION=0/false/off` 才关闭；默认提示词恢复完整指针/DSL 并在信息价值原则与常驻视觉指针中写明富视觉优先于纯文本、表格与 ASCII 图；`presentationPack.test.ts` 重写为默认开启+显式关闭契约，`markdown.test.ts` / `artifactCards.test.ts` 改按显式 `=0` 断言退路，`promptBudgetSnapshot.test.ts` 按新实测重定 `information_value` 480 / `visual_pointer` 415。验证：`bun run typecheck`、`presentationPack.test.ts`、`presentationLibrary.test.ts`、`PromptAssembler.test.ts`、`promptLayers.test.ts`、`promptBudgetSnapshot.test.ts`、`deferredTools.test.ts`、`markdown.test.ts`、`artifactCards.test.ts`。
- 2026-12-28：P3-3 落地（自进化/睡眠反思改为 opt-in：`evolutionSwitch.ts` 统一配置/环境变量判据，GUI 默认 `skills.evolution=false`、CLI 默认关闭并支持 `PURE_EVOLUTION_ENABLED=1` 或配置开启，`REFLECTION_DEFAULTS.enabled=false` 且 Harness 仅在显式开启时反思；显式技能沉淀、记忆健康分与归因/回滚保留）。验证：`bun run typecheck`、`evolutionSwitch.test.ts`、`Harness.test.ts`、`delegableRoles.test.ts`、`cliExternalTools.test.ts`、`sleepTimeHosts.test.ts`、`sleepTimeOrchestrator.test.ts`、`skillDistill.test.ts`、`LessonReflector.test.ts`、`chat.test.ts`。
- 2026-12-29：P3-4 落地（环境适配层：`environmentAdapters.ts` 集中登记 WorkBuddy 桥 / GitHub 加速 / 网络路由三适配与 `PURE_ENV_*` 显式关闭开关；默认保持现状，关闭后分别优雅退出/拒绝安装、GitHub 直连无镜像、网络直连优先且不写学习表）。验证：`bun run typecheck`、`bun run lint:conventions`、`environmentAdapters.test.ts`、`githubAccel.test.ts`、`netRoute.test.ts`、`tauriToolAdapter.test.ts`。
- 2026-12-29：P3-5 落地（工具入口合并与长尾延迟：`web_scrape` 并入 `web_fetch(selector/feed/JSON/PDF)`、`glob_files` 并入 `list_files(pattern)`，旧别名默认隐藏且可由 `PURE_LEGACY_TOOL_ALIASES=1` 恢复 deferred；`find_files` / `download_file` 退回 `discover_tools` 延迟目录，`PURE_TAIL_TOOLS_RESIDENT=1` 可恢复常驻；常驻 schema 5451 → 4735 token）。验证：`bun run typecheck`、`bun run lint:conventions`、`cargo test --lib list_files`、定向测试（deferredTools / toolDefs / promptToolContract / promptBudgetSnapshot / toolInventory / webTools / thirdPartyScopeTools / NodeToolAdapter / tauriToolAdapter / promptLayers / repoMap / shellEnv / environmentAdapters / githubAccel / netRoute）、全量 `bun test`（6959 pass / 4 skip / 0 fail）。
- P3 阶段完成；进入 P4（P4-1/P4-2 待排期）。
- 2026-12-29：P4-1 落地（拆 `lib.rs` 17 域模块 + `NodeToolAdapter.ts` 按 file/command/web/download 拆模块，私有 seam 与 re-export 保留，源扫描测试改读新模块且断言不弱化）。验证：`bun run typecheck`、`cargo test --lib`（350 pass / 1 ignored）、`bun test src/adapter/node`（356 pass / 2 skip）、全量 `bun test`（6959 pass / 4 skip / 0 fail）、`bun run lint:conventions`。
- 2026-12-29：版本号 4.15.2 → 4.15.3（package.json / tauri.conf.json / Cargo.toml / Cargo.lock / README 双语 / CHANGELOG）。验证：`bun run typecheck` 通过；`PURE_DEPLOY_LOCAL=1 bun run build:gui:mac` 构建替换 `/Applications/pure.app`（CFBundleShortVersionString 4.15.3）并启动 GUI。
- 2026-12-29：真机验证（`/Applications/pure.app` 4.15.3，GUI，WorkBuddy / hy4-flash-free，deepseek-openai 作备用端点）：① hello 落 chat/light-chat、toolCount 0（prefix 指纹落观测）；② `how are you doing today?` 落 chat/light-chat（英文寒暄误判修复有效）；③ chat 档 `你好，帮我列一下我桌面上的东西` 触发 `<switch_to_task/>` → 同会话自动任务档重跑并列出桌面文件，观测 chat→work、reason `chat-escalation`、prefix 报表记 1 次档位切换断裂；④ 工作档 `write_file` + `execute_command` 创建文件并写入统计结果正确（work/path）；⑤ `list_files(pattern)` 与 `find_files`（经 `discover_tools` 激活）成功；⑥ `web_fetch` 抓 `https://example.com` 得标题 Example Domain；⑦ `report:tools --since 1` 与 `report:prefix --since 1` 输出正常。P2 压缩未在本次真机触发（GUI 进程环境变量水位未生效时 compactions=0；CLI 非 TTY 下 `execute_command` 按设计拒绝、改走 Python 落盘；CLI 侧暂无 aux 账可观测）。
- 2026-12-29：跨平台修复（真实机复现 GUI 环境开关不生效，根因一为 WebView 无 process.env、二为 Vite 把字面量 process.env 构建期替换成常量）：新增 `src/ui/boot.ts` 启动垫片经 `pure_env_flags` 注入 `PURE_*` 变量、`src/shared/hostEnv.ts` 统一经 `globalThis.process.env` 读取；`compare-harness-arms.ts` 改 `fileURLToPath`；Node `list_files(pattern)` 非 Windows 归一化反斜杠、Rust 相对路径 Windows 统一 `/`；`environmentAdapters` 桥脚本测试在 Windows 跳过；无工作区分支开启桌面工具包时把可选工具加入 pinned 清单。验证：`typecheck`、`lint:conventions`、定向测试、`cargo test --lib list_files`、`cargo check --target x86_64-pc-windows-gnu`；重建替换 `/Applications/pure.app` 后 GUI 实测 `open --env PURE_DESKTOP_APP_TOOLKIT=1` 时 `discover_tools` 能搜到并激活 `app_probe`/`binary_query` 等 7 个工具，默认启动搜不到。
- 2026-12-29：P4-2 真机读数补齐（deepseek-openai / deepseek-flash，pure 3/3 平均 5.3 回合 vs bare-loop 3/3 平均 7.0 回合；报告落 `evals/harness-comparison.json`）。Freebuff CLI 对照因单会话限制（本会话占用中）未跑。
- 2026-12-31：会话总消耗口径对齐（`shared/usage.ts` 新增 `totalSessionUsage`，统计面板、导出 JSON/Markdown/CSV、整档导出与左侧栏统一读「主账 usage + auxUsage 分账」，旧档无 aux 不重复计；GUI 升级标记丢弃的 chat 轮在 `Completed` 收口也调 `recordEngineRun` 并入总账）。验证：`bun run typecheck`、`bun run lint:conventions`、`usage.test.ts` / `statsPanelUsage.test.ts` / `store.test.ts`（107 pass / 0 fail）。

## 五、回退与风险

- 观测字段全部可选，旧记录解析保持逐字节兼容；统计聚合把缺席当「无数据」而不是零。
- 任何工具外置若影响真机任务，按开关恢复常驻路径，不删能力实现。
- 压缩与切换行为改动必须保持原始转录与 `session.json` 完整，只改发送给模型的投影/窗口。

---

## 五、写入截断问题记录（2026-12-31，已修复）

### 问题现象
- pure 做代码修正时，`write_file` 多次被截断；截断后的参数非法 JSON，但工具仍返回 `✓`，并写出名为 `undefined`、内容 `undefined` 的文件；请求的目标文件未写入，模型反复重试。

### 根因
1. CLI / 浏览器开发模式走 JS 适配器（`OpenAICompatibleAdapter` / `DeepSeekAnthropicAdapter`），`stream()` 不读 `finish_reason` / `stop_reason`，发出的 `done` 块没有 `truncated` 字段。引擎因此无法把截断写入送入 `truncatedCalls` 救援链路（GUI Tauri 走 Rust 适配器，已有 `truncated`）。
2. `safeParseArgs()` 解析失败时静默返回 `{}`，`handleWriteFile` 再把缺失字段 `String()` 成 `"undefined"`，把截断写成一次成功写盘，掩盖失败。
3. 截断救援 `salvageTruncatedWriteArgs` 丢弃 `append:true` / `overwrite:true`：续写被截断时，救援会把残段当整文件覆盖已有内容。
4. 输出 token 共享推理预算：WorkBuddy hy4.1 为 32768（未知模型回退档 8192），推理占用过多时留给写入的空间不足。

### 实机证据
- 真实端点（127.0.0.1:18491，WorkBuddy / hy4.1-flash-free），`max_tokens=800`：上游 `finish_reason=length`，参数 JSON 解析失败；JS 适配器 `done` 无 `truncated`。
- 真实 CLI（临时 `HOME`、`outputReserveTokens=250`）：19 次 `write_file: ✓`，工作区没有 `notes.txt`，只多出 `undefined` 文件（内容 `undefined`）。

### 修复方案（已实现，2026-12-31）
1. JS 适配器捕获 `finish_reason=length`（Anthropic 为 `stop_reason=max_tokens`），在 `done` 块带 `truncated: true`。
2. 新增 `parseToolArgsStrict`：执行路径（ToolExecutionCoordinator / NodeToolAdapter / TauriToolAdapter）遇到非法 JSON 在调用工具前直接失败；`handleWriteFile` 与 Tauri `write_file` 拒绝缺失或非字符串的 `path`/`content`，不能把空参数写成 `undefined` 文件。
3. 截断救援保留 `append` / `overwrite` 标记，避免续写截断反把文件覆盖成残段。
4. 推理/写入预算分档留作后续可选优化。

### 验收（已验证）
- 真实端点（WorkBuddy / hy4.1-flash-free，`max_tokens=800`）截断时 `done.truncated=true`，参数仍为不完整 JSON。
- 单测覆盖：JS 适配器 `truncated` 透传、写工具拒绝非法/空参数且不产生 `undefined` 文件、救援保留 `append`/`overwrite`。
- CLI 端到端复验（2027-01-01，源码 CLI 与 `/Applications/pure.app` 内置 `pure-cli`，临时 `HOME`、`outputReserveTokens=250`、WorkBuddy / hy4.1-flash-free）：截断时不再出现 `undefined` 文件。参数 JSON 不完整的那次 `write_file: ✗` 未执行写盘；能救回前半段的那次 `write_file: ✗` 并写明「salvage-write succeeded，前 226 字符已写入，剩余未生成」，`notes.txt` 为 654 字节残段而非整文件误报成功。
- GUI 复验（2027-01-01，`PURE_DEPLOY_LOCAL=1 bun run build:gui:mac` 重建替换 `/Applications/pure.app`，binary 与 bundle 内一致，重启后 PID 96009）：`bun run smoke:gui-write` 通过，`fileWritten=true`（8363 字符）、`toolCard=true`、`noDialectLeak=true`、`noteLabelSeen=true`。
