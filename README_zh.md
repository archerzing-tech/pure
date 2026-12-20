# Pure

**Pure** 是一个本地优先的**多 Agent、可自进化的通用智能体运行时**：你所需的「获取、查看、使用」——文件、命令、搜索结果、图表与决策——都在**同一个连续对话**里完成，通过快速的终端 CLI 或原生桌面应用（macOS / Windows）交付。一句话：**pure 不教模型怎么做事，只保证模型能把事做成。**

它的形态是一组**开放的能力面**——工具、插件、技能、通道、记忆——不预设流程，不规定章法：一件事怎么做、拆不拆、用什么做、做几步、怎么呈现，全部由模型在运行时决定。pure 只守住两样东西——**输入输出的契约**，和**做事的底线**（权限、可逆、审计、诚实）。设计原则是**「无说教，有机制」**：不规定模型怎么想，只保证事情可执行、可观测、可验证、可回退。一条成文的决策边界把运行时与 prompt 的每段逻辑归属到四类主人之一（模型决策 / 系统手脚 / 物理不变量 / 交互契约）；凡代替模型回答「何时做」的系统逻辑，一律视为越位并拆除。

定位是**三层，不是两条腿**。**能力层**持续变厚：接入成本更低、原语更强、反馈更真。**模型层**持续跟进：任何一代 SOTA 接入即用，并用评测回答它适合什么。**机制层**——前两层的地基——保持稳定：权限、可逆、审计、上下文预算、缓存序、验证回路、失败事实注入。由此，Pure 是一个**并行优先**的 agent（子代理与工具调用默认并发，跑在一个可见的 THINK → ACT → OBSERVE → VERIFY 闭环里，绝不在第一个看似合理的答案处停笔）、**可自进化**（经验被写下 → 下次被检索到 → 任务指标改善 → 可归因可回滚；缺了闭环的自进化是负债不是资产）、**能力面开放**（能力的种类无上限，但同一件事只有一个权威入口、一份实现）、**不盲从**（必须明确提出自己的意见，而不是照单执行）、**默认可视化**（图表、图示、地图、卡片直接在对话窗口渲染）、**拟人对话**（任何时刻都可以插话打断——你的原话完整抵达模型，它在原地接着跑）。它的 Agent Loop 借鉴了 JavaScript Event Loop 事件驱动、分阶段推进的思想；对话窗口是会话状态的映射，不是长期记忆的直接倾倒——检索到的记忆只留在模型上下文中，除非界面明确把它展示出来。

<p align="center">
  <img src="https://img.shields.io/badge/version-4.13.21-blue" alt="version">
  <img src="https://img.shields.io/badge/platform-macOS%20|%20Windows-lightgrey" alt="platform">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
</p>

## 五条原创主线

1. **基于 Event Loop 的 Agent Loop** — 把 JavaScript 事件循环「事件驱动、分阶段推进」的调度思想搬进智能体运行时：THINK → ACT → OBSERVE → VERIFY → TERMINATE 五态循环持续消费工具结果事件，每一步都由证据推动；失败按 `retry → reflect → degrade → stop` 逐级恢复，预算、Hook、锁与并行调度内置在循环里。没有验证证据，就不因「看起来合理」而停下。
2. **对内方言 + 对外自然语言** — 模型与系统之间用紧凑、无歧义的内部方言（如 `[tag] k=v · k=v`）传递运行期事实，界面、CLI 与 IM 通道把同一份结构翻成人类自然语言；界面永不显示方言原文，对外始终是可读、可打断的自然语言交互。
3. **可视化、全面的自进化——不止改 Prompt** — 观测 → 归因 → 改进物的闭环不止于 prompt：经验与错误模式进入可维护的记忆库，技能、子 Agent 角色、角色 prompt overlay 与固化工具都可持续生成、试用、晋级或回退；健康分、取代与衰减在运行时生效。「设置 → 进化仪表盘」集中展示运行趋势、策略效果、团队阵容、经验贡献、评测逐版趋势与旧能力退化报警——可归因、可回滚。
4. **随时插话的对话模式——不必等它跑完** — agent 干活中途直接说话，原话完整抵达模型，不等回合结束、不丢弃上下文；每条插话按三值判定分流：inline 并入当前回合、sideline 押后处理、new_task 另起新任务。agent 可真暂停并原位续跑，运行中的分支也能由模型按需暂停或停止。
5. **富文本呈现与消费——所需与所生直接显示在对话里** — 模型在回复中直接产出围栏形式（图表、Mermaid/PlantUML 图示、地图、SVG/绘图、公式、表格、折叠块等），界面就地渲染成可读可视的富文本；产物卡直接展示本轮写出的文件。表现形式库按用途选形式并可扩展，渲染校验的结果（是否修复、失败原因）回流给模型，形成「生成 → 呈现 → 校验 → 修正」的消费闭环；CLI 与 IM 通道自动降级为文本或线框。

---

## 界面视觉与架构图

<p align="center">
  <img src="docs/screenshots/pure-ui-default.png" alt="Pure GUI 默认界面（落地页）" width="720" />
  <br />
  <em>Pure GUI — 默认态：会话侧栏、主输入区和状态栏（真实截图，暗色主题，v2.1.0-beta）</em>
  <br /><br />
  <img src="docs/screenshots/event-loop-agentloop-comparison.svg" alt="经典 JavaScript Event Loop 与 Pure AgentLoop 对比" width="720" />
  <br />
  <em>概念对比图：经典 JavaScript Event Loop 的调度方式与 Pure 证据驱动 AgentLoop（含请求预检）；概念参考 <a href="https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Execution_model">MDN 执行模型</a> 和 <a href="https://nodejs.org/learn/asynchronous-work/event-loop-timers-and-nexttick">Node.js Event Loop 文档</a></em>
  <br /><br />
  <img src="docs/screenshots/pure-loop-memory.svg" alt="Pure 分层架构 — GUI/CLI 表面、共享控制平面、智能体内核、Rust IPC 与进化记忆" width="720" />
  <br />
  <em>架构图 — GUI 与 CLI 共享同一套控制平面与 Prompt 编译器，驱动分层智能体内核（Coding Agent → Harness → Engine → Adapter），底层经 Rust/Tauri IPC 提供 OS 能力，侧边是持续进化的项目记忆</em>
</p>

上面的视觉图本身就是 Pure 设计的一部分：界面保持配置渐进可预期；预检把每个请求变成经过评估、探查和确认的决策；运行时把每次工具结果变成证据，把通过验证的结果沉淀为候选经验。

---

## Pure 的独特之处

Pure 不只是一个可以调用 Shell 的聊天窗口。它的独特性来自三件事的组合：**证据驱动的执行闭环**、**界面展示与模型上下文分离**，以及**会维护而不是无限堆积的记忆**。

很多 coding agent 的介绍重点是“能调用哪些工具”。Pure 更关注的是：**工具调用之后，智能体是否继续验证、如何从失败中退出，以及下一次是否真的记住了经验**。

**优点**

- **证据驱动，而不是“看起来合理就停”** — THINK → ACT → OBSERVE → VERIFY 循环只在验证证据支持时才终止；验证失败会带着证据回环重试，绝不静默交出一个未经证实的答案。失败按 `retry → reflect → degrade → stop` 逐级升级，并识别“重复调用同一条死胡同”。
- **主动预检，不是全盘接受** — 请求进入前先做意图 / 风险 / 可逆性分析 + 逻辑陷阱检测；高风险操作必须显式确认（GUI 硬门控、CLI 关闭自动批准），破坏性动作永远无法未经批准发生。
- **会进化、可维护的记忆** — 不是第二个聊天记录：成功会话压成可复用的 lesson，按多维健康分走 `active → degraded → dormant → delete`，新策略取代旧策略，闲置的衰减。
- **上下文管理独立于任务复杂度** — 自动 / 手动压缩、可检查、可逆；tool-call 组原子保留，provider 请求永远合法；展示层转录与模型上下文分离。
- **GUI 与 CLI 共享同一套决策** — `requestWorkflow` / `PromptAssembler` / `adaptiveControl` 一次编译、两个表面一致。
- **本地优先 + 隐私** — 提示词可观测性只记 hash / 长度、不存原文；API key 走 Rust 中转；web 结果缓存到本地并在 CLI / GUI 间共享。
- **可复现的评测基线** — 15 个确定性 fixture（含 4 个困难组 + 2 个极端组）+ 真实 Bun 验证命令，作为每次发布的回归门；真实 provider 的成绩与成本记在 `evals/BASELINE.md`，并由 `eval:snapshot` 同步到设置页的进化仪表盘。

**独特之处**

- 把 JavaScript 事件循环的“阶段推进、事件驱动”思想移植到 agent：责任从“跑回调”变成“跑工具、验证结果、维护项目记忆”。
- **会话记忆 ≠ UI 转录**：V2 快照分三层（`modelContext` / `transcript` / `uiState`），展示层无法反向污染下一次 LLM 请求。
- **能力缺口诚实协议**：模型不做它没有的能力——需要 OCR / PDF / 音频 / 视觉时会自己查找并安装 skill 或工具、验证可用后再用，并告诉你装了什么。
- **逻辑陷阱逃生**：失败后提示“重读原始请求”，换一个解释而不是死磕同一条路径。
- **失败记忆**：**每一次**失败的执行都会在后续思路中降级——同会话内下一次思考前被显式告知“不要重复完全相同的调用”；会话结束时未恢复的失败（包括被放弃的单一失败）一律沉淀为 `error_pattern`（带原始请求作检索锚点），未来会话被告知“别重复这个调用”；已验证的成功经验以更高优先级注入并排在错误教训之前。

| | 基础工具调用助手 | Pure |
|---|---|---|
| **执行方式** | Prompt → 工具 → 回答 | 可持续运行的 `THINK → ACT → OBSERVE → VERIFY` 闭环，直到证据支持完成 |
| **失败处理** | 重试同一路径，或直接报错 | 递进式恢复：`retry → reflect → degrade → stop`，识别重复错误和逻辑陷阱 |
| **上下文** | 对话不断增长，或手动清空 | 检查点、上下文裁剪和项目级记忆共同保持下一轮聚焦 |
| **学习方式** | 用户下次重新解释偏好 | 从成功任务、失败工具和用户偏好提取紧凑经验；明确记录或导入的项目惯例也可以进入记忆 |
| **记忆卫生** | 旧上下文持续堆积 | 健康分、命中次数、取代和衰减推动记忆经历 `活跃 → 降级 → 休眠 → 删除` |

这不是声称其他 agent 的实现都完全一样，而是 Pure 的明确取舍：**执行是状态机，经验是需要维护的记忆库**。

### 1. Agent Loop：在完成之前先拿到证据

Pure 的引擎是一个借鉴 JavaScript 引擎 Event Loop 思路的流式五状态事件循环。它不是 JavaScript 运行时本身，而是把事件驱动、分阶段推进的方式迁移到智能体执行中：每次工具结果都会成为可观察事件，推动下一阶段继续运行：

<p align="center">
  <img src="docs/screenshots/event-loop-agentloop-comparison.svg" alt="JavaScript Event Loop 与 Pure AgentLoop 对比" width="720" />
</p>

```text
THINK → ACT → OBSERVE ──┐
  ↑                     │
  └────────── VERIFY ←──┘
              │
          TERMINATE
```

这个类比有明确边界：JavaScript 运行时调度 callback 和 microtask；Pure 调度思考、工具、观察、验证和失败恢复。借鉴的是持续消费事件、分阶段推进的模型；Pure 的智能体扩展则是：没有证据支持，就不因为“看起来合理”而结束。

- **THINK** — 结合当前请求、工具、预算和相关记忆，规划下一步。
- **ACT** — 在权限、文件锁保护下执行工具调用；只读工作可并行，写入工作串行。
- **OBSERVE** — 把工具结果作为证据放回工作上下文，而不是隐藏的副作用。
- **VERIFY** — 在宣布完成前运行已配置的 verifier；内置 CodingAgent/CLI 路径包含规则检查，集成方也可以提供自定义 verifier。验证失败会带着反思提示回到 THINK。
- **TERMINATE** — 配置 verifier 时在通过验证后完成；未配置 verifier，或预算、策略、用户中断要求停止时安全结束。

循环内置轮次、Token、工具调用次数和时间预算，支持生命周期 Hook 与失败恢复。相同调用连续失败会被识别为死路，智能体会被要求换方法，而不是重复撞同一面墙。

### 1.5 主动预检：先想清楚再修改

用户输入 coding 请求后，Planner 会先做一层轻量的意图与风险评估：判断用户要做什么、可能影响哪些范围、是否容易回滚，以及只读探针能否减少不确定性。

| 评估结果 | 默认行为 |
|---|---|
| **低风险** | 读取相关内容后直接处理，并验证结果。单文件小游戏等小型产物仍走这条路径。 |
| **中风险** | 先只读探索工作区结构和依赖，再做窄范围修改；当前修改验证通过后才扩大范围。 |
| **高风险** | 先解释影响、可逆性和更安全/更窄的替代方案；GUI 和 CLI 都会在任何写入或破坏性命令前要求明确确认。CLI 仅对普通请求默认自动放行，需要逐工具交互确认时使用 `--prompt-on-tool`。 |

这是策略层，不替代具体工具的权限检查。CLI 和 GUI 的展示方式可以不同，但都会把同一份功能契约放入本轮请求上下文；已有复杂计划进行中时，如果新请求变成高风险操作，也会重新打开安全确认，不会静默沿用旧计划。

### 1.55 统一用户诉求处理流程：先证据，再行动

用户请求由 `src/shared/requestWorkflow.ts` 统一编译，GUI 和 CLI 共享同一套前置决策。编译器会把本轮请求、Planner 评估、用户选择的模式、正在进行的计划状态和当前可用工具合并为动态阶段：`direct`、`probe`、`plan` 或 `confirm`，同时生成本轮需要注入的 Prompt 上下文，避免两个界面各自复制规则。

```text
接收 → 评估 → [需要且可用时只读探针]
     → [任务专属计划] → [必要时用户确认]
     → 执行 → 验证 → 交付
```

这里的 workflow 是“编译器”，不是固定任务脚本：具体要读哪些文件、怎么拆步骤、是否调用子智能体、如何验证，仍由模型结合真实工作区证据决定。`probeRequired` 与 `probeAvailable` 分开记录，因此没有工作区或工具不可用时会诚实降级，不会假装已经完成探索。GUI 的任务专属 LLM 分析完成后，还会把最终合并后的风险判断重新编译进本轮 user context，再进入执行。GUI 可以把这轮额外分析显示为真实的思考卡；CLI 则有意不再额外发起一轮预分析模型请求，而是让主执行 LLM 基于同一份证据自行规划，以降低延迟和 Token 成本。两端仍共享同一个保守安全下限和具体工具权限闸门。

### 1.56 自适应运行时控制：策略可变，安全边界不变

第一阶段自适应控制平面位于 `src/shared/adaptiveControl.ts`，运行在 GUI、CLI 共用的 Harness 路径中。每一轮会根据实时信号编译策略：工作区能力、可用工具、verifier 是否存在、本地时间、检索到的已验证流程，以及最近的失败/验证证据；策略随后通过独立的 `<adaptive_context>` 片段动态注入本轮 Prompt。

策略可以改变探索深度、验证强度、委派偏好、失败恢复方式和本地无人执行等级。它不是固定任务脚本，而是给模型的运行时建议：一旦新的工作区证据与建议冲突，模型必须重新调整。权限、路径边界、破坏性操作确认、预算和验证证据仍是程序级不变量，自适应上下文不能绕过或降低它们。

任务完成后，系统会把本轮采用的策略与结果一起记录。只有拿到真实验证证据的运行，才会把策略沉淀为可复用的 `procedure` 记忆；没有验证的输出只能作为会话信息，不能教会未来运行去信任未经证实的路径。因此，同一个需求会随着工作区、时间、工具、记忆和证据变化而选择不同路径，同时不会把自我进化变成无约束地修改安全机制。

### 1.6 上下文压缩：自动、可观察、可保留历史

上下文管理与任务复杂度无关。`ContextEngine` 会保留当前 system 消息、折叠旧的压缩摘要，完整保留 assistant/tool 调用组，清理不完整的悬空 tool 片段，再按消息数和估算 Token 预算裁剪较早的对话。LLM 摘要是尽力而为：摘要失败时仍会把有界的最近窗口交给模型，并明确提示较早消息未生成摘要。

压缩不会固化计划步骤数量、Todo 数量或验证阶段；这些仍由模型结合具体任务决定。CLI REPL 提供 `/compact`，GUI 输入框工具栏提供 `⌁`。两者都只准备下一轮执行上下文，不删除用户可见的对话记录。GUI 会在空闲时自动预压缩，CLI 与 Harness 则在继续会话前按需裁剪。

### 1.65 会话记忆与界面转录分离

GUI 会话不会把“界面显示内容”直接当作 LLM 记忆，对话窗口也不是长期记忆的直接视图，而是会话状态的映射。V2 会话快照明确拆分为三层：`modelContext.messages` 是下一轮真正发送给 LLM 的 canonical 消息；`transcript` 保存分析、思考、工具参数/结果、Markdown 富媒体和文件卡片等界面转录；`uiState` 保存计划游标和暂停状态等界面运行状态。

历史恢复先把 `modelContext.messages` 加载回 Agent，再通过 `src/ui/transcriptProjection.ts` 将 `transcript` 映射为用户消息、分析卡、思考阶段、工具行、助手回复、评估卡和产物卡片，最后由 UI 渲染。可见对话的来源是这层转录映射，而不是把长期记忆条目直接复制进窗口；检索到的记忆会被注入模型专用的 `<session_memory>` 上下文。`displayContent` 等旧版展示字段不会回填空的模型消息，因此界面信息不会污染下一次 LLM 请求；上下文压缩也只影响模型窗口，不删除可见转录。

旧版 `StoredMessage[]` 会在读取时迁移到 V2。工具调用通过 `toolCallId` 配对，未返回的调用显示为 stopped，旧会话缺少 `toolExec` 时会从工具消息补全。详细字段、保存/恢复链路和后续优化方向见 [`docs/session-persistence-and-transcript.md`](docs/session-persistence-and-transcript.md)。

### 1.7 Prompt observability：可观察但不保存秘密

Pure 增加了本地优先的 observability 链路，用于观察 Prompt 组装和 agent 运行过程。编译器记录片段选择、provider/model 预算、工具 schema 成本和 trace 关联；Harness 记录事件数量、工具耗时、usage、验证状态和最终结果。默认只保留长度、哈希和结构化元数据，不保存原始 prompt、工具参数、命令输出或最终回答；评测和调试时可以显式启用 JSONL sink。

### 1.8 真实编码任务评测基线

仓库内置 15 个确定性 fixture（bugfix / feature / refactor / multi-step / recovery / guardrail / long-context / repo-scale / performance，其中 4 个困难组 + 2 个极端组），每个任务都在独立临时工作区中执行，并通过真实 Bun 验证命令评分。不带 `--agent` 时运行 `0/15` control sanity baseline；也可以使用真实 CodingAgent executor 连接 provider：

```bash
bun run eval:baseline
PURE_EVAL_API_KEY=... bun run eval:baseline -- --agent deepseek-openai --strict --report evals/model.latest.json
PURE_EVAL_TRACE=evals/traces.jsonl bun run eval:baseline -- --agent deepseek-openai
```

报告会区分 agent 是否完成和验证是否通过，并记录 fixture hash、运行时、provider/model、Prompt 版本、usage、耗时和成本元数据。这是一套可重复的回归基线，不替代 SWE-bench 或 Terminal-Bench。

### 2. 会进化的项目记忆

Pure 的记忆不是第二份聊天记录。Harness 会把已完成会话压缩为可复用的记忆条目，例如：

- **用户偏好** — 从用户明确表达的语言、框架、工具链或代码风格中提取。
- **流程与成功模式** — 什么方法有效、为什么有效、如何验证；成功会话会同时写入一条完整经验和一条更短、可直接复用的流程。
- **项目惯例** — 明确记录或导入的工作区规则，并与工作区路径绑定，不会和其他仓库的记忆混在一起。
- **错误模式** — 失败路径、恢复方式，以及不应再次尝试的调用。

下一次遇到相似任务时，Pure 只检索最相关的记忆，并注入专用的 `<session_memory>` prompt 区段。GUI 与 CLI 都按项目隔离记忆，避免一个仓库的惯例悄悄污染另一个仓库。

检索优先使用本地 WASM embedding；模型、网络或运行时不可用时自动回退到关键词搜索。记忆通过多维健康分持续维护：新经验可以取代旧策略，长期闲置的条目则从活跃降级到休眠，最终删除。GUI 还提供诊断、遗忘速度设置，以及 JSON / Markdown 导入导出。

> **实际体验上的区别：** Pure 能记住“这个项目偏好什么”和“那个失败调用已经走不通”，但不会把整个上次会话原封不动塞回上下文。

### 功能特性

- **终端 CLI** — 一次性问答或交互式 REPL，支持流式输出
- **桌面 GUI** — 原生 macOS / Windows 应用（Tauri），Notion 风格侧边栏和设置面板
- **多供应商** — DeepSeek、Qwen、GLM、OpenAI、OpenRouter、NVIDIA、Moonshot、MiniMax、Ollama，以及自定义 OpenAI 兼容端点；支持按阶段模型路由（思考用强的、收尾反思用便宜的）
- **IM 通道网关** — 从飞书 / 钉钉 / QQ / 内置 WebChat 直接对话 agent：出站 WebSocket 长连接接入，无需公网 IP 与回调地址；带配对门、按对端限速与权限绑定，WebChat 页面自带只读**会话总览**（手机上即可看到哪些会话在跑、哪些已完成）。详见 [docs/channel-setup.md](docs/channel-setup.md)
- **自纠错 Agent Loop** — THINK → ACT → OBSERVE → VERIFY → TERMINATE，带预算、Hook、锁和恢复策略
- **随时插话** — agent 干活中途直接说话，不必等它跑完：原话完整抵达模型，每条插话按三值判定分流（inline 并入当前回合 / sideline 押后处理 / new_task 另起新任务），可真暂停并原位续跑；运行中的分支可由模型经 `stop_branch` 自行暂停或停止
- **网络智能（路由脑）** — 路由健康学习 + 死路指数退避、预热池谁快用谁、GitHub 加速证据驱动 auto；被公司网关/代理拦截时终点讲真话（被谁拦、能做什么），不再读成「程序中断」
- **性格内核（人格轨道）** — 决定 agent 怎么做事而不只是怎么说话：默认老手快线，可选工匠慢线（见 CLI 用法）
- **进化项目记忆** — 语义检索、关键词回退、衰减、取代、诊断和导入导出
- **子智能体编排** — 并行调度文件搜索、代码搜索、Web 研究等子智能体
- **MCP 协议** — 接入 Model Context Protocol 服务器，扩展工具能力
- **主动预检** — 执行前判断意图、影响、可逆性和风险；中风险先探针，GUI 和 CLI 都会对高风险先确认，CLI 还可用 `--prompt-on-tool` 对所有工具逐次确认
- **统一用户诉求流程** — GUI/CLI 共用接收、探针、计划、确认、执行和验证决策，并动态注入本轮 Prompt 上下文
- **自适应运行时控制** — GUI、CLI、Harness 共用基于环境和证据的探索、委派、恢复、验证与本地无人执行策略
- **权限系统** — 四种模式：YOLO（自动批准）、NORMAL（写入时确认）、PLAN（只读）、DONT_ASK（静默阻止）
- **会话持久化** — 基于检查点的状态管理，支持会话恢复（`pure --resume`）
- **当前会话撤销** — CLI 使用 `/undo`、GUI 使用输入框旁的 ↶ 撤销最近一次成功写入；如果文件在写入后被外部修改，则拒绝覆盖
- **上下文压缩** — 自动限制历史窗口，也支持 CLI `/compact` 与 GUI `⌁`；按 provider/model 自适应 Prompt 预算，同时计算消息和工具/MCP schema Token，先省略低优先级片段，支持自定义模型元数据，超预算时输出诊断，保持工具调用成组有效且不影响可见对话记录
- **Prompt observability** — PromptAssembler 与 Harness 的本地 trace 关联、隐私安全哈希、有界内存存储和可选版本化 JSONL 导出
- **编码任务评测** — 独立真实 fixture、control baseline、provider-backed CodingAgent runner、只按验证结果评分、usage/成本元数据和适合 CI 的 strict 退出码
- **智能容错解析** — 在报错前自动修复 JSON、Mermaid 和 SVG
- **自动更新** — GUI 通过签名的 `.app.tar.gz` 产物检查并安装更新
- **工具按需发现** — 常驻工具表只带日常回路，长尾与 MCP 工具走 `discover_tools` 按需上桌，压小每轮 Token 开销
- **设置对 agent 可操作** — 设置面板每个开关 agent 都能语义化自我操作；盘上 `~/.pure/config.json` 是真实源，GUI 只是视图
- **多语言界面** — 支持英文 / 中文

> 📖 English docs → [README.md](README.md)

---

## 快速开始

### 1. 下载

在 [Releases](https://github.com/archerzing-tech/pure/releases) 页面按你的系统选文件：

| 系统 | 下载什么 | 安装方法 |
|---|---|---|
| macOS（桌面版） | `pure_<版本号>_x64.dmg` | 双击挂载，把里面的 `pure.app` 拖进 `/Applications` |
| Windows（桌面版） | `pure_<版本号>_x64-setup.exe` | 双击，按安装向导完成 |
| macOS（终端版 CLI） | `pure_x86_64` | 下载后改名为 `pure`，放到 PATH 里（如 `/usr/local/bin/pure`），`chmod +x pure` |
| Windows（终端版 CLI） | `pure.exe` | 下载后放到 PATH 里（如 `C:\Tools\pure.exe` 所在目录加入 PATH） |

> 桌面版文件名中的 `<版本号>` 换成你下载那一版的号，例如 `pure_4.13.21_x64.dmg`。`pure_x64.app.tar.gz`、`.sig`、`latest.json` 是自动更新用的，不用手动下载。

也可以从源码自己构建（桌面版和 CLI 都需要先装好 [Bun](https://bun.sh)）：

```bash
curl -fsSL https://bun.sh/install | bash   # 安装 Bun
git clone https://github.com/archerzing-tech/pure.git
cd pure
bun install
bun run gui:build                            # 桌面版 → src-tauri/target/release/bundle/
bun run cli:build                            # CLI → ./pure
```

### 2. 配置 LLM（必须先做，没配不能用）

Pure 本身没有大模型。打开之前要先填一个大模型的 API Key，Pure 才能回答问题。你在服务商那里申请 Key，再粘贴到 Pure 里。

**桌面版：** 打开应用，点左下角齿轮进「设置 → LLM 提供商」：

1. 点「选择供应商」，选一个你有 Key 的供应商（DeepSeek、通义千问 Qwen、智谱 GLM、Moonshot、MiniMax、OpenAI、OpenRouter、NVIDIA）；
2. 在「API Key」里粘贴你的 Key（知名供应商不用填网址，地址已内置）；
3. 在「管理模型库」里确认默认模型（一般保持默认即可）；
4. 点「测试连接」，看到「已连接」就说明通了。

**终端版（CLI）：** 在终端里运行

```bash
pure config        # 按提示选供应商，粘贴 API Key，保存到 ~/.pure/config.json
```

也可以直接用环境变量（不写配置文件，适合脚本里）：

| 供应商 | 环境变量 |
|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` |
| 通义千问 Qwen / DashScope | `DASHSCOPE_API_KEY` |
| 智谱 GLM | `ZHIPU_API_KEY` |
| Moonshot | `MOONSHOT_API_KEY` |
| MiniMax | `MINIMAX_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |
| NVIDIA | `NVIDIA_API_KEY` |

```bash
export DEEPSEEK_API_KEY=你的Key
pure "解释一下这个项目的架构"
```

### 3. 开始使用

桌面版：打开应用，在对话框里直接打字提问或给任务（例如「给这个项目加一个限流器并跑测试」）。

终端版：

```bash
pure "用 TypeScript 实现一个限流器"      # 一次性提问
pure --workspace /path/to/project        # 进入项目目录交互（REPL，可用文件/命令工具）
pure --resume abc123                     # 恢复之前的会话
```

### 4. 搜索 Key（可选，但强烈推荐）

不配搜索 Key 也能用：Pure 内置了免费搜索后端（DuckDuckGo、Wikipedia、Google News RSS、搜狗、必应国内版等）和免费公共接口（天气、汇率、股票、维基等）——**不用额外申请**。

但免费后端的质量和稳定性有限。想让搜索结果更准、更快、更稳，建议申请一个免费的搜索 Key 填进去（任选一家的免费额度即可，通常不用花钱）：

**桌面版：** 打开「设置 → 工具 → Web 工具」，在「Serper」或「Tavily」那一行点右边的「免费 Key ↗」链接去申请，拿到 Key 粘贴回来保存。

**终端版：** 申请到 Key 后设置环境变量（和上面的 LLM Key 写在同一个地方即可）：

```bash
export SERPER_API_KEY=你的Key    # serper.dev 申请，2500 次免费查询（一次性额度）
# 或
export TAVILY_API_KEY=你的Key    # tavily.com 申请，1000 次/月免费
```

申请地址和额度在 [配置](#web-搜索与抓取-key全部可选但推荐申请) 一节有完整表格；不申请也能正常使用，只是搜索走免费通道。

### 真实浏览器计划/会话回归

GUI 提供真实 Chromium/WebView 等价环境下的计划进度冒烟测试：必要时自动启动 Vite 和隔离的无头 Chrome 配置，写入会话，然后通过真实侧边栏恢复路径验证页面刷新和会话切换后聊天计划卡仍显示同一计划状态：

```bash
bun run verify:plan-restore   # 恢复的计划卡状态（完成 / 进行中 / 暂停）
bun run verify:plan-session   # 刷新 + 会话切换后的投影
bun run verify:plan-progress  # 多 Todo、跳阶段、完成态
bun run verify:gates          # 评审暂停门禁 + 计划续跑交付门禁
```

测试默认使用 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`（可用 `--chrome=...` 覆盖），不会触碰日常浏览器配置。每个场景还会断言已删除的浮动大纲不会再出现。

---

## 架构

```
┌─────────────────────────────────────────────────┐
│                   桌面外壳                         │
│          (Tauri 2 · WebView · Vanilla TS)         │
├─────────────────────────────────────────────────┤
│  Coding Agent（编程智能体）                        │
│  Planner · Intent · Permission · Verifier        │
├─────────────────────────────────────────────────┤
│  Harness（有状态会话管理器）                        │
│  StateManager · ContextEngine · StreamManager     │
├─────────────────────────────────────────────────┤
│  Agent-Event-Loop Engine（无状态 ReAct 循环）      │
│  思考 → 行动 → 观察 → 验证 → 终止                  │
├─────────────────────────────────────────────────┤
│  Adapter Layer（适配器层，所有 I/O）                │
│  LLM（DeepSeek/Qwen/GLM）· 工具 · 存储 · MCP     │
├─────────────────────────────────────────────────┤
│  Rust / Tauri IPC（操作系统能力）                   │
│  Shell PTY · 密钥存储 · HTTP/2                    │
└─────────────────────────────────────────────────┘
```

智能体核心使用 TypeScript 在 WebView 中运行。Rust（Tauri）提供操作系统级别的能力 — Shell PTY 流式输出、密钥存储访问和 LLM API 中继（确保 API Key 不会进入 JS 上下文）。

---

## 项目结构

```
pure/
├── src/
│   ├── cli.ts                    # CLI 入口（一次性 + REPL）；cliRepl.ts / cliHarness.ts 为交互与装配
│   ├── engine/                   # 无状态 ReAct 事件循环
│   │   ├── AgentLoopEngine.ts    # 五状态循环，带预算 + 钩子
│   │   ├── BudgetManager.ts      # Token/轮次/时间 预算追踪
│   │   ├── FailurePolicy.ts      # 递进式恢复策略：重试 → 反思 → 降级 → 停止
│   │   ├── ToolExecutionCoordinator.ts  # 工具执行调度、并发与文件锁
│   │   └── LlmTurnRunner.ts      # 单轮 LLM 请求与流式消费
│   ├── harness/                  # 有状态会话管理
│   │   ├── Harness.ts            # 会话生命周期 + 检查点持久化
│   │   ├── ContextEngine.ts      # 自动/手动上下文压缩
│   │   ├── StateManager.ts       # 检查点保存/恢复
│   │   ├── StreamManager.ts      # Token 流式输出 + UI 渲染
│   │   └── LessonReflector.ts    # 经验提炼、审校与落库
│   ├── coding-agent/             # 应用层
│   │   ├── CodingAgent.ts        # 智能体装配器
│   │   ├── Planner.ts            # 意图/风险分析 + 计划生成
│   │   ├── ToolRegistry.ts       # 工具调度 + 权限门控
│   │   ├── PermissionManager.ts  # YOLO / NORMAL / PLAN 权限模式
│   │   ├── Verifier.ts           # 输出验证
│   │   └── SubagentOrchestrator.ts  # 并行子智能体调度
│   ├── tools/                    # 内置工具实现（browser、git、web 搜索、公共 API 等）与工具运行时
│   ├── channels/                 # IM 通道网关（飞书 / 钉钉 / QQ / Telegram / 企微 / WebChat）、渲染与远程控制
│   ├── evolution/                # 自进化编排（sleep-time 进化、trace 与宿主胶水）
│   ├── character/                # 人格系统（Character Core → 做事/说话双投影）
│   ├── adapter/                  # I/O 适配器（LLM、工具、存储、MCP、通道、记忆）
│   │   ├── openai/               # OpenAI 兼容 API 适配器
│   │   ├── deepseek/             # DeepSeek Anthropic 风格适配器
│   │   ├── rust/                 # Rust 中继 LLM 适配器（API Key 不进 JS）
│   │   ├── node/                 # 文件系统 + Shell 工具适配器
│   │   ├── channels/             # 各 IM 平台适配器（feishu / dingtalk / qq / telegram / wecom / webchat）
│   │   ├── mcp/                  # MCP 传输层（stdio、HTTP）
│   │   ├── memory/               # 记忆存储、向量检索与演化
│   │   └── storage/              # FSStore + SQLiteStore
│   ├── ui/                       # WebView 界面（chat.ts、settings.ts、markdown.ts、artifactCards.ts、evolutionDashboard.ts、engineHost.ts 等）
│   └── shared/                   # 共享类型、Prompt 组装、observability、i18n、记忆
│       ├── PromptAssembler.ts    # GUI / CLI / Harness 统一 Prompt 编译器
│       ├── adaptiveControl.ts     # 从环境/证据选择运行时策略
│       ├── requestWorkflow.ts     # 统一动态接收/探针/计划/确认编译器
│       ├── promptObservability.ts # 隐私安全 trace 模型与收集器
│       ├── netRoute.ts           # 路由健康学习 + 死路指数退避
│       ├── netGuard.ts           # 失败分类：network / auth / context / gateway
│       └── FilePromptObservationStore.ts # Node-only JSONL trace sink
│   ├── evaluation/               # 确定性编码任务 fixture + 真实 runner
│   │   ├── codingTaskBaseline.ts  # fixture、验证和报告
│   │   └── codingAgentExecutor.ts # provider-backed CodingAgent executor
├── evals/                        # 评测协议与基线文档
├── src-tauri/                    # Rust / Tauri 后端
│   ├── src/                      # IPC 命令、会话管理器、沙箱与路径策略
│   └── tauri.conf.json           # 应用配置 + 更新签名公钥
├── services/update-relay/        # 自动更新中继服务（Vercel）
├── templates/                    # 内置默认 AGENTS.md 模板（agents:sync 生成默认值）
├── scripts/                      # 构建、签名、部署脚本与约定检查
├── docs/                         # 设计文档与蓝图（索引 docs/README.md；被取代文档在 docs/archive/）
└── CHANGELOG.md                  # 按产品线的发布说明
```

---

## 文档

设计文档与蓝图都在 [`docs/`](docs/README.md)。索引把每份文档标为活跃蓝图、活参考或已归档历史；被取代的设计收在 `docs/archive/`，只作历史记录。文档与代码冲突时，以代码为准。

---

## 配置

### 供应商 & API Key

最简步骤看上面的 [快速开始第 2 步](#2-配置-llm必须先做没配不能用)；这里是完整对照表。CLI 用 `pure config`（交互向导）或设置面板（GUI）一次性配好，配置持久化在 `~/.pure/config.json`。优先级：命令行参数 > 环境变量 > `~/.pure/config.json` > 默认值。

内置供应商一共 8 家（DeepSeek 用 OpenAI 兼容接口）：

| 供应商 | CLI 参数 | 环境变量 | 内置默认模型 |
|---|---|---|---|
| DeepSeek | `--provider deepseek-openai` | `DEEPSEEK_API_KEY` | deepseek-flash |
| Qwen / DashScope | `--provider qwen` | `DASHSCOPE_API_KEY` | qwen3-coder-next |
| GLM / 智谱 | `--provider glm` | `ZHIPU_API_KEY` | glm-5.3-flash |
| Moonshot | `--provider moonshot` | `MOONSHOT_API_KEY` | kimi-k3 |
| MiniMax | `--provider minimax` | `MINIMAX_API_KEY` | MiniMax-M2.7 |
| OpenAI | `--provider openai` | `OPENAI_API_KEY` | gpt-5.2 |
| OpenRouter | `--provider openrouter` | `OPENROUTER_API_KEY` | openai/gpt-4o-mini |
| NVIDIA | `--provider nvidia` | `NVIDIA_API_KEY` | meta/llama-3.1-8b-instruct |

Ollama 或其他任何 OpenAI 兼容端点走「自定义供应商」，填 Base URL、模型 ID 和 Key 即可。GUI 设置 → LLM 页面支持一个供应商配置多个大模型。默认界面只突出当前供应商和默认模型；点击「选择供应商」可展开或收起供应商列表，点击「管理模型库」可添加、删除或设置默认模型，点击「测试连接」可检测当前端点。知名供应商使用内置端点和默认模型，只需填写 API Key；Base URL 和供应商名称只对自定义端点显示。

### Web 搜索与抓取 Key（全部可选，但推荐申请）

不配置任何 Key 也能搜索：Pure 内置免费后端（DuckDuckGo Instant Answer / Wikipedia / Google News RSS 结构化查询、中文走 Sogou / cn.bing.com / 360 / Baidu、英文走 Bing / Brave / Mojeek，末级还有 Bing→Google→DuckDuckGo 经 Jina Reader 的兜底链）和免 Key 公共 API（天气、地理编码、新闻、维基、IP、汇率、股票、GitHub）。

免费通道能用，但质量和稳定性有限。**推荐**去申请一个搜索 Key 填进去——任一家免费额度通常够日常使用，桌面版在「设置 → 工具 → Web 工具」里点「免费 Key ↗」直达申请页，填好就能用；CLI 把 Key 放进环境变量即可。可选 Key 提升质量与稳定性，多个后端按「第一个出结果者胜」降级，失败/被限流的后端进入短暂冷却而不是反复重试：

| 环境变量 | 用途 | 免费额度 | 申请链接 |
|---|---|---|---|
| `SERPER_API_KEY` | Google SERP 后端（中英文索引最好） | 2500 次（一次性） | [serper.dev](https://serper.dev) |
| `TAVILY_API_KEY` | Tavily 搜索后端 | 1000 次/月 | [tavily.com](https://tavily.com) |
| `EXA_API_KEY` | Exa 神经搜索后端（CLI 专属，GUI 设置页不填） | 开户 $20 + 每月 $10 循环 | [exa.ai](https://exa.ai) |
| `PURE_JINA_API_KEY` | `web_scrape`/`web_fetch` 兜底（r.jina.ai） | 免 key 可用，带 key 提高限额 | [jina.ai](https://jina.ai) |
| `FIRECRAWL_API_KEY` | `web_scrape`/`web_fetch` 兜底（最难反爬/JS 重页面） | 有限免费额度 | [firecrawl.dev](https://firecrawl.dev) |
| `SEARXNG_URL` | 内网/自建 SearXNG 实例（需开启 JSON 格式），公共引擎不可达时的标准解法 | — | [docs.searxng.org](https://docs.searxng.org) |
| `PURE_LOCATION` | 天气查询缺城市时的默认城市 | — | — |

GUI 设置 → 工具 → Web 工具页内置 Serper / Tavily / SearXNG 配置项，附一键申请链接；其余 CLI key 通过环境变量设置。

Web 工具结果带缓存，重复查询不会反复消耗免费额度：`web_search`（15 分钟）、`web_public_api`（按类别——天气/新闻/股票分钟级、地理编码/维基周级）、`web_scrape`/`web_fetch`（1 小时）统一读写 `~/.pure/cache/web-cache.json`，CLI 与 GUI 共享同一文件与 key 方案。缓存文件有上限（200 条、最旧优先淘汰、单值 30 KB）且容忍损坏。`PURE_WEB_CACHE=off` 关闭缓存，`PURE_CACHE_DIR` 可改目录。

`web_fetch` / `web_scrape` 抓取已知 URL 走多级回退链，直抓失败/被墙/被删/需渲染的页面也能尽力拿到内容：直抓（浏览器请求头、瞬时错误重试、meta-refresh 跳转跟随；CLI 侧对文本型 PDF 直接提取）→ Jina Reader → Wayback Machine（最近存档快照）→ Firecrawl（可选 key）。`download_file` 自动携带同源 Referer 与浏览器 UA、优先采用服务器 Content-Disposition 文件名，失败依次换用 原生多线程 → curl → aria2c → wget → fetch 多种方式重试。

#### 能力缺口自动补齐（视觉 / OCR / PDF / 音频…）

Pure 的 Agent 不会假装拥有它没有的能力。当请求需要当前工具集之外的能力时——比如用纯文本模型识别图片/截图内容、解析 PDF/Office 文档、转写音频——Agent 会遵循系统提示中的 **Capability-gap 协议**：先检查本地已装的技能，找不到就从社区安装一个 skill 或 tool，装完必须真实验证可用，并告诉你装了什么、装在哪里。

安装目标是 CLI 与 GUI 共享的，且会自动加载进系统提示（无需重启，桌面端 ≤30 秒）：

| 位置 | 用途 | 示例 |
|---|---|---|
| `~/.pure/skills/<name>/SKILL.md` | 技能指令（自动注入） | OCR 流程、PDF 解析工作流 |
| `.agents/skills/<name>/SKILL.md`（项目内） | 项目级技能（自动注入） | 仓库特有约定 |
| `~/.pure/tools/` | 真实程序（pip/npm） | `pip install --target ~/.pure/tools` 装 OCR 引擎、`npm install --prefix ~/.pure/tools` |

社区技能来自 `npx skills` 生态（`npx skills find <关键词>` / `npx skills add <owner/repo> --skill <name> --yes`）或任意 GitHub 仓库（下载后解压到 `~/.pure/skills/`）。安装会下载第三方代码，因此与其它命令执行一样遵循当前权限模式。

GUI 还支持 Agent 在当前任务中动态补齐能力：

- `search_agent_skills(query)` 聚合公开 Skill Hub，返回候选来源和安装信息；
- `install_agent_skill(source, name)` 自动下载并写入 `~/.pure/skills/<name>/SKILL.md`，当前轮通过工具结果加载，后续轮次在提示词里只留索引行、正文按需读取；
- `read_agent_skill(name)` 取回 Skill Hub 技能的完整正文（Hub 技能常驻的只有索引行，正文不占每轮上下文）；
- `search_mcp_servers(query)` 聚合官方 MCP Registry 与 Smithery / mcp.so 等社区搜索结果；
- `connect_mcp_server(candidateId)` 只接受刚搜索到的可验证候选，启动或连接前必须经过高风险权限确认，连接后的 MCP 工具会在当前轮下一次思考前动态注册。

没有可信启动配方的社区 MCP 结果只作为参考，不会被 Agent 猜测执行；需要密钥的服务也必须先完成凭据配置。

#### Scrapling MCP 服务器（可选）

对付最难的反爬站点（Cloudflare 级别、JS 重页面），Scrapling 自带的 [MCP server](https://scrapling.readthedocs.io/en/latest/ai/mcp-server.html) 可以把自适应隐身抓取能力作为普通 MCP 工具接入 Pure——选择加入制，因为它需要 Python + uv（Pure 本身不捆绑浏览器）。2026-08 实测：启动命令必须是 `uvx --from "scrapling[ai]" scrapling mcp`——裸 `uvx scrapling mcp` 会装到空壳基础包，报 `ModuleNotFoundError: click` 直接退出。

```bash
pip install "scrapling[ai]"   # 一次性安装
```

两种启用方式：
- **GUI**：设置 → MCP → 「＋ Scrapling 抓取」一键注册（浏览器工具请求超时 120 秒）。
- **CLI**：每次运行传 flag，或把 `mcpServers` 写进 `~/.pure/config.json`（GUI 保存的也是这个文件）：

```bash
pure --workspace . --mcp-server "scrapling:uvx --from scrapling[ai] scrapling mcp" "抓一下这个网站"
```

下一次会话的工具列表会包含 Scrapling 的 fetch/scrape 工具（服务名前缀 `scrapling__…`），与其他 MCP 工具一样受权限管控。

#### MCP 工具过滤（GUI + CLI）

MCP 服务器可能一次性暴露大量工具；为避免第三方工具列表挤占内置工具选择，完整名（`serverName__tool`）命中排除前缀的工具不会被注册。在 **设置 → MCP → 排除 MCP 工具前缀** 里配置（如 `scrapling__bulk_, …`），或 CLI 重复传 `--mcp-exclude-prefix <前缀>`。服务器保持连接，只是匹配的工具对模型不可见。

### 权限模式

| 模式 | 读取操作 | 写入 & Shell 命令 |
|---|---|---|
| **YOLO** | 自动批准 | 自动批准 |
| **NORMAL**（默认） | 自动批准 | 每次操作弹出确认 |
| **PLAN** | 允许 | 阻止 |
| **DONT_ASK** | 自动批准 | 静默阻止 |

---

## 用户钩子（Hooks）

`~/.pure/hooks.json` 让你把自己的 shell 命令挂进 pure 的工具调用流程——在模型动手前把关、在它动手后做出反应、或在整轮结束时收到通知。钩子通过你的 shell 执行（macOS/Linux 为 `bash -c`，Windows 为 PowerShell），工作目录是当前项目。目前只加载全局层（`~/.pure/hooks.json`）；项目级钩子规划中，将走同一道权限门。

### 事件

| 事件 | 触发时机 | 效果 |
|---|---|---|
| `on_pre_tool` | 工具调用执行前 | 退出码 `2` 一票否决该调用，你的 stderr/stdout（前 500 字符）成为模型看到的否决理由；其余退出码仅作提示 |
| `on_post_tool` | 工具调用之后（无论成败） | stdout（最多 4000 字符）追加到模型下一轮读到的工具结果里 |
| `on_turn_complete` | 每轮结束后一次 | 只做副作用（通知、触发 CI），输出不回传给模型 |

每个钩子从 stdin 收到一行 JSON：

```json
{"event":"on_post_tool","tool":"write_file","args":{"path":"src/x.ts"},"success":true}
```

| 字段 | 含义 |
|---|---|
| `command` | 要执行的 shell 命令（必填） |
| `matcher` | 按工具名过滤：省略 = 所有工具；结尾 `*` = 前缀通配；否则精确匹配（`on_turn_complete` 忽略此项） |
| `timeoutMs` | 单钩子超时，默认 10 秒，收敛到 [1s, 60s]；超时的钩子会被杀掉 |

### 权限门

钩子第一次即将运行时，CLI 会先征求确认：`y` 本会话内放行，`a` 始终允许，`n` 拒绝。"始终允许"按命令原文逐字缓存在 `~/.pure/hooks-approved.json`——改动钩子命令即失效、重新弹确认，批准永远不会"过户"给另一段代码。非交互运行（管道、CI）无法完成首次确认：未批准的钩子在那里一律跳过，且每条跳过都会写 stderr 日志，既不静默放行、也不静默丢弃。

### 官方示例

[`examples/hooks/`](examples/hooks/) 里有三个可直接复制的钩子：编辑源码后自动跑测试、lint 不过就拦下 `git commit`、每轮结束弹桌面通知。

```bash
mkdir -p ~/.pure/hooks
cp examples/hooks/*.sh ~/.pure/hooks/
```

再把 [`examples/hooks/hooks.json`](examples/hooks/hooks.json) 的内容合并进你的 `~/.pure/hooks.json`（没有就新建）。下个会话里每个钩子确认一次，你的选择会被记住。

---

## CLI 用法

```bash
# 一次性：提问或执行任务
pure "把认证模块重构为 JWT 方式"
pure "AgentLoopEngine.ts 是干什么的？"

# REPL：在当前目录启动交互式会话
pure --workspace .

# 恢复之前的会话
pure --resume session_1712345678901

# 单次覆盖供应商/模型
pure --provider qwen --model qwen3-coder-next "写一个 React 表单验证 Hook"

# 按阶段模型路由（实验性）：给不同阶段单独指定模型（同供应商），省成本的
# 经典组合是"思考用强的、干活和反思用便宜的"。旗标优先于 ~/.pure/config.json
# 的 phaseModels 字段（GUI 设置 → LLM → 按阶段模型路由 写同一份配置）。
pure --think-model deepseek-reasoner --reflect-model deepseek-v4-flash "重构认证模块"

# REPL 命令
/exit       # 退出
/clear      # 清空对话上下文
/compact    # 压缩下一轮执行上下文，不删除可见历史
Ctrl+C      # 取消当前生成（再按一次强制退出）
/undo       # 恢复本次会话最近一次成功的写入批次
```

GUI 输入框旁也提供同一项当前会话撤销操作（↶）和上下文压缩操作（⌁）。压缩只影响下一轮执行窗口，不删除可见历史；撤销只保留在当前进程内，不替代跨会话检查点，也不会删除工作区之外的文件。

如果希望在具体工具调用前逐次确认：

```bash
pure --prompt-on-tool "执行这次迁移"

# 换一个性格内核（决定的是怎么做，不只是怎么说）
pure --character craftsman-slow "重构认证模块"
```

性格内核（人格轨道）——GUI 在 Settings → General → 性格，终端用 `--character <id>`。
默认是**老手快线**：小步快跑、坏消息直说、逐步求批准的事不干。**工匠慢线**是显式可选
的另一面：先理解再动手、简单任务也先规划、步步验证、每步都过你的手（它只改**默认值**
——你自己设过的权限永远优先）。内核决定两张注入投影与决策面旋钮（规划阈值、验证清单
上限、计划步子大小、并行角色上限、插话置信门）。内核文本变更 = 行为变更：
`bun run eval:character` 是闸门，另有长会话漂移探针（最多每 8 轮一次短调用）盯回答是否
还在内核红线内。

### 编码任务评测

```bash
bun run eval:baseline                                      # control baseline（预期 0/15）
PURE_EVAL_API_KEY=... bun run eval:baseline -- --agent deepseek-openai --strict
PURE_EVAL_TRACE=evals/traces.jsonl bun run eval:baseline -- --agent deepseek-openai
```

支持的 executor provider 包括 `deepseek-openai`、`deepseek-anthropic`、`qwen`、`glm`、`mock`，也支持通过 `PURE_EVAL_BASE_URL` 接入自定义 OpenAI 兼容端点。每个任务使用独立工作区；报告只保存哈希和元数据，不保存源码或命令输出。

---

## 开发

```bash
# 安装依赖
bun install

# 类型检查
bun run typecheck

# 运行测试
bun test

# CLI（开发模式）
bun run cli

# GUI（开发模式，带热重载）
bun run gui

# 构建二进制文件
bun run cli:build          # → ./pure（独立 CLI 二进制）
bun run gui:build          # → .app + .dmg + .tar.gz（自动更新用）
```

### 构建发布版（macOS）

```bash
# 完整构建（含 Tauri 更新签名 + macOS 代码签名）
bun run build:gui:mac
```

项目包含 GitHub Actions 工作流（`.github/workflows/release.yml`），每次推送 `v*` 标签时会自动构建 CLI 和 GUI。

---

## 图表 DSL

聊天回复中的 ```` ```chart ```` 代码块会用极简 DSL 渲染为图表（柱状、横向柱状、折线、饼图、散点、K 线、雷达、树、矩形树图、旭日图）：

````markdown
```chart
type: line
title: 北京 vs 上海气温
unit: ℃
周一 25 27
周二 26 28
周三 24 26
```
````

除 `type:`/`title:`/`unit:` 外的每行是一条数据：单系列用 `标签 数值`，多系列用 `标签 数值1 数值2 …`。

### 多系列（表头 + 多列）

加上一行表头、且每行含两列以上数值时，**每列渲染为一条系列**——第一列是 x 轴标签，其余列名作为系列名。悬停某个类目时，tooltip 会联动显示所有系列在同一位置的数值对比。

````markdown
```chart
type: line
title: 三地气温对比
unit: ℃
日期 北京 上海 广州
周一 25 27 30
周二 26 28 31
周三 24 29 32
```
````

同样的数据结构也支持 **markdown 表格**（可含 `---` 分隔行）、**CSV** 或 **tab 分隔**：

````markdown
```chart
type: line
| 月份 | 电商 | 门店 | 批发 |
| --- | --- | --- | --- |
| 一月 | 120 | 80 | 60 |
| 二月 | 150 | 90 | 55 |
```
````

多系列同样适用于 `bar` / `hbar`；`pie` 恒用第一列作为数值（多系列会渲染成重叠圆环，已自动回退）。

### 其它图族

```chart 块支持更多的 ECharts 图型，数据形状各不相同：

````markdown
```chart
type: scatter
title: 身高体重分布
小明 170 65
小红 160 50
小刚 180 75
```
````

- **scatter（散点图）**：每行一个点，`名称 x y`。
- **kline（K 线图）**：表头 `日期 开盘 收盘 最低 最高`，每行 `日期 开盘 收盘 最低 最高`（顺序固定）。

````markdown
```chart
type: kline
日期 开盘 收盘 最低 最高
2026-08-01 10 12 9 13
2026-08-02 12 11 10 12
```
````

- **radar（雷达图）**：`indicators: 维度1 维度2 …`（或一行表头），每行一条系列 `名称 v1 v2 …`。

````markdown
```chart
type: radar
title: 团队技能
indicators: 速度 攻击 防御
团队A 80 90 70
团队B 60 70 80
```
````

- **tree / treemap / sunburst（树 / 矩形树图 / 旭日图）**：用缩进表示层级（每 2 空格一级），首行为根节点；treemap / sunburst 每行末尾的数字是该节点的值。

````markdown
```chart
type: treemap
销售
  电子 500
    手机 300
    电脑 200
  家电 300
```
````

### 规则与提示

- **类型**：`bar`、`hbar`、`line`、`pie`、`scatter`、`kline`、`radar`、`tree`、`treemap`、`sunburst` —— `type:` 行或裸首词均可（也接受 `散点图` / `雷达图` 等中文写法）；缺省为 `bar`。
- **JSON**：也接受 `{ "type": "pie", "data": [["a", 1], ["b", 2]] }` 形式；层级图可用 `{ "type": "tree", "data": { "name": "根", "children": [...] } }`。
- **系列名**：取自表头行；无表头时回退为 `系列1` / `系列2` / …。
- **数字开头的行**：首个数字 token 恒作为 x 轴标签——`2024 10 20` 表示年份是标签而非数据值。
- **单位**：`25℃`、`50%`、`1.2mm` 会被剥离并显示在 tooltip / 坐标轴。
- **交互**：双击任意图表可打开全屏缩放查看器；悬浮「下载图片」按钮可导出 PNG。
- 图表由懒加载的 echarts 构建（tree-shaken、SVG 渲染器）渲染，并自动跟随应用亮/暗主题。
- 绘制图表/图片时请直接使用 ```` ```chart ```` / ```` ```svg ```` 块，不要用 Python 脚本等中间代码替代最终图像。

---

## 自动更新

GUI 内置 Tauri 自动更新器。发布新版本时：

1. CI 构建产生 `pure.app.tar.gz` + `.sig`（minisign 签名）
2. 将产物托管在更新端点（`https://releases.pure.app/latest.json`）
3. 应用会轮询端点，提示用户安装更新

密钥生成和更新服务器配置详见 [SIGNING.md](SIGNING.md)。

---

## 许可证

MIT — 详见 [LICENSE](LICENSE)
