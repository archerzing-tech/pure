# pure 与 opencode / Hermes / Codex / Claude Code 对照（2026-12-01）

> 状态：现役横向对照（v4.11.7）。上一版行业对照见 [pure-vs-industry-2026-11.md](archive/pure-vs-industry-2026-11.md)（口径更偏榜单与模型代际，本文件只做产品能力面）。
> 取数口径：pure 侧读本仓库代码与文档（v4.11.7）；其余四家读 2026-11~12 官方文档与第三方横评，关键差异带来源。**没有在同一台机器、同一模型、同一任务上跑过五方对照**，所以本文件只比较「有什么机制」，不比较「谁更强」的分数。
> 未核实即不写：版本号、价格随发布变动，除结构性事实外不引用具体数字。

## 一、五个产品是什么

| | pure | opencode | Hermes Agent | Codex CLI | Claude Code |
|---|---|---|---|---|---|
| 出品 | 本仓库（独立项目） | SST / 社区 | Nous Research | OpenAI | Anthropic |
| 形态 | Tauri 桌面（macOS/Windows）+ CLI/REPL | TUI + 桌面 + 手机 + SDK（client/server） | TUI + 桌面 + 云端/服务器常驻 + 消息网关 | TUI + IDE 扩展 + 桌面 + 云端任务 | 终端 + IDE + 桌面 + Web + 手机 + Slack/CI |
| 语言/运行时 | TypeScript + Rust(Tauri) | TypeScript / Bun | Python | Rust | TypeScript / Node |
| 许可 | MIT | MIT | MIT | Apache-2.0（CLI） | 专有 |
| 模型 | 多 provider，自由接 | 75+~200+ provider（含本地） | 多 provider（Nous Portal/OpenRouter/OpenAI/自建） | OpenAI 为主，可 `--oss` 本地 | Claude 系（Bedrock/Vertex/网关；Ollama 非官方） |

一句话定位差异：**opencode 卖「模型自由 + 客户端/服务端架构」，Hermes 卖「长期运行 + 自我进化 + 无处不在」，Codex 卖「默认安全 + 云任务」，Claude Code 卖「最完整的扩展面与多端」，pure 卖「证据闭环 + 中文 IM 渠道 + 人格/呈现」**。

## 二、总表（机制有无，不评强弱）

| 维度 | pure | opencode | Hermes | Codex CLI | Claude Code |
|---|---|---|---|---|---|
| 开源 | ✅ MIT | ✅ MIT | ✅ MIT | ✅ Apache-2.0（CLI） | ❌ |
| 模型中立 | ✅ | ✅ 最强（provider 数量） | ✅ | ⚠️ 以 OpenAI 为主 | ⚠️ 以 Claude 为主 |
| 项目指令文件 | AGENTS.md 三层合并（内置→用户→工作区；`merge: append`、`paths:` 局部节、`@file` 展开、子目录就近注入） | AGENTS.md | `.hermes.md` / AGENTS.md / CLAUDE.md / SOUL.md / .cursorrules | AGENTS.md（全局→工作区） | CLAUDE.md（可读 AGENTS.md） |
| 技能 | ✅ Hub 技能 + app 技能 + agentskills 生态（`npx skills`） | ✅ 自定义命令/agent | ✅ 技能系统 + **自主创建/自我改进技能** | ✅ `.agents/skills` | ✅ SKILL.md + `/命令` + 插件市场 |
| MCP | ✅ | ✅ | ✅ | ✅ stdio + HTTP | ✅ stdio/HTTP/SSE/WS |
| 生命周期 hooks | 部分（工具/回合级） | 插件事件 | ✅ | ✅ | ✅ 最全（30+ 事件） |
| 子 agent / 编排 | ✅ 角色化子 agent + 编排器 + 停支/续跑 | ✅ 内置 Explore/Scout + 自定义 | ✅ 委派 + 命名 Bot | ✅ TOML 自定义 agent | ✅ 子 agent + agent teams + worktree |
| OS 级沙箱 | ❌ 刻意不做（权限语义放行） | ❌ 权限规则 | ✅ 6+ 执行后端（local/docker/ssh/云沙箱） | ✅ **默认开启**（Seatbelt/bwrap/Windows） | ⚠️ 可选，默认关且只管 shell |
| 自动批准/审查 | 权限模式 + 硬门控 | allow/ask/deny 规则 | 权限层 | 审批策略 + auto-review | 分类器 auto mode |
| 长会话/压缩 | ✅ 检查点、压缩、展示与模型上下文分离 | ✅ 自动压缩 | ✅ 压缩生成 lineage + 跨会话检索 | ✅ compaction | ✅ idle compaction（对齐缓存窗口） |
| 会话持久化/恢复 | ✅ 事件日志 + 消息增量落盘 + 暂停续跑 | ✅ session/snapshot | ✅ SQLite + FTS5 | ✅ | ✅ + journal/rewind |
| 多端/远程 | 桌面 + CLI + IM 渠道 | 桌面/手机/SDK | 桌面 + IM + 云端常驻 | 桌面/IDE/云 | 全端 + 远程接管 |
| 中文 IM 渠道 | ✅ 飞书/钉钉/QQ/WebChat（出站长连，免公网） | ❌ | ⚠️ Telegram/Discord/Slack/WhatsApp/Signal/Email | ❌ | ❌ |
| 富呈现（图表/地图/HTML 卡） | ✅ chart DSL、Mermaid/PlantUML、地图、html 卡 | 代码块/LSP | 终端为主 | 终端/IDE | 终端/IDE |
| 人格/语气系统 | ✅ Character Core + 双投影 | ❌ | 部分（USER.md 建模） | ❌ | 部分（输出风格配置） |
| 自我进化（记忆→技能） | ✅ 记忆健康分 + 经验沉淀 | ❌ | ✅ 最强（自主建技能 + 检索） | ❌ | ❌ |
| 本地优先/隐私 | ✅ 提示词只记 hash | ✅ | ✅ | ⚠️ 云任务上行 | ⚠️ 云功能上行 |
| 生态规模 | 小（自建） | 大（20 万+ star 级） | 中快速上升 | 大 | 最大 |

## 三、逐家看

### opencode —— 模型自由与「客户端/服务端」架构

**强**：provider 覆盖是五家里最宽的，本地模型有文档路径；TUI、桌面、手机、SDK 共用一套 server，天然支持同项目多会话并行；LSP 诊断接进循环，改完立刻拿到类型/语法错误；插件 API 能拦事件做 hooks。**弱**：没有文档化的 OS 级沙箱，安全靠 allow/ask/deny 规则，官方口径也是「要隔离请自己上容器」；没有中文 IM 通道；富呈现与人格层基本空白。

**对 pure 的启示**：LSP 诊断是性价比很高的一刀——把「编译器的眼睛」接进 VERIFY，比让模型自己跑 typecheck 更省轮次。另外它的客户端/服务端分层值得借鉴：pure 现在 GUI 与 CLI 共享控制平面，但会话仍绑在单宿主进程上。

### Hermes Agent —— 长期运行与自我进化

**强**：五家里唯一把「学习闭环」做成产品主线的：跨会话记忆（MEMORY.md/USER.md）、自主创建并改进技能、FTS5 跨会话检索 + LLM 摘要；执行后端从 local 到 Docker/SSH/Daytona/Modal/Vercel 六种，天生为「跑在 VPS/云上、从手机 IM 指挥」设计；消息网关覆盖 Telegram/Discord/Slack/WhatsApp/Signal/Email；技能走 agentskills.io 标准，与 Claude Code/Codex 的 SKILL.md 生态互通。**弱**：Python 运行时，冷启动与并发不如 Rust/TS 系；以终端与 IM 为主，缺图形化交付面；中文渠道（飞书/钉钉/QQ）不在其列。

**对 pure 的启示**：它证明「agent 不绑在笔记本上」是可产品化的；pure 有 WebChat 与 IM 渠道，但没有「云端常驻 + 手机接续」。它的技能自我改进是 pure 记忆进化想去的方向，pure 目前强在记忆健康分与归因，弱在「自己写技能」。

### Codex CLI —— 默认安全的工程化路线

**强**：默认就开 OS 沙箱（macOS Seatbelt、Linux bwrap+seccomp、Windows 原生），网络默认关，工作区写受限，另配 approval policy 与 auto-review；AGENTS.md、skills、hooks、子 agent（TOML）、MCP 都有；与 ChatGPT 订阅/云任务/GitHub PR 打通。**弱**：模型基本锁 OpenAI；扩展面不如 Claude Code 深；中文生态与 IM 渠道没有。

**对 pure 的启示**：它是「安全默认值」的标杆——pure 明确不做沙箱（设置即用户意志），这条取舍要在文档里持续重申，否则会被当成欠账；但 Codex 的 approval 分层（沙箱模式 × 审批策略 × 审查者）比 pure 的单一权限模式更可组合。

### Claude Code —— 扩展面与多端的完整度

**强**：hooks 事件最全、插件市场可分发技能+子 agent+hook+MCP 的组合、agent teams 与 git worktree 并行、CLAUDE.md 与 skills/斜杠命令统一、终端/IDE/桌面/Web/手机/Slack/CI 全覆盖；idle compaction 围绕 prompt cache 窗口设计，长会话成本控制最成熟。**弱**：专有许可、模型绑 Anthropic（Ollama 只算非官方路径）；沙箱默认关且只覆盖 shell，文件工具与 MCP 在沙箱之外；中文 IM 渠道没有。

**对 pure 的启示**：它把「扩展」做成了可分发的市场，pure 的技能 Hub 还停在自装自验；另外它的压缩调度对齐缓存 TTL，是 pure 2026-11 对照里就记下的差距，至今没有动态闭环。

## 四、pure 相对这四家的真实优势

1. **中文 IM 渠道是空白区**：飞书/钉钉/QQ/WebChat 走出站长连，不需要公网 IP 与回调 URL。四家里 Hermes 渠道最多但不做中文，其余三家没有 IM 通道产品化。
2. **插话协议比「消息队列」深一层**：inline / sideline / new_task 三值判定 → 原话直投 → 真暂停原位续跑 → 收执记账 → 停支工具。四家的「打断」基本停在排队/转向语义。
3. **证据闭环与失败阶梯是机制而非提示词**：THINK→ACT→OBSERVE→VERIFY、`retry→reflect→degrade→stop`、重复死路识别、失败事实注入下一轮。四家都有验证，但多靠模型自觉或单次 test 命令。
4. **展示与模型上下文分离**：快照分 `modelContext` / `transcript` / `uiState` 三层，界面怎么渲染不反向污染下一次请求。四家里只有 opencode 有类似的 snapshot 概念，但没有 pure 这么明确的分层约束。
5. **AGENTS.md 合并语义最深**：三层覆盖 + `merge: append` + `paths:` 局部节 + `@file` 展开 + 子目录就近注入 + 版本化种子迁移。其余四家都是「读文件拼接」级别。
6. **人格层是产品的一部分**：Character Core 与做事/说话双投影，回答风格不是一段可选的 system prompt。

## 五、pure 相对这四家的明确差距

| 差距 | 现状 | 影响 |
|---|---|---|
| OS 级沙箱 | 刻意不做，靠权限语义 | 共享设备/企业场景直接被挡；四家里三家有、一家可选 |
| 生态规模 | 自建，无插件市场 | 技能、主题、集成都要用户自己找；Claude Code/opencode 已有分发市场 |
| 多端与远程接管 | 桌面 + CLI + IM 看得见，接不管 | Hermes/Claude Code/Codex 都能手机接续或远程接管 |
| 云端常驻 | 无 | Hermes 的「$5 VPS 常驻 + IM 指挥」是它的核心卖点 |
| 编排的模型自主度 | 宿主持有委派语义 | 模型原生编排（Hermes 命名 Bot、Claude agent teams）在收缩宿主 |
| 缓存经济学 | 静态前缀纪律有，动态消费无 | 长会话成本与延迟落后 Claude Code 的 idle compaction |
| harness 增益无公开读数 | 自建 15 fixture | 无法在同模型对照里证明「pure 比裸 loop 好多少」 |
| 英文文档与国际社区 | 中文为主 | 限制了 opencode/Hermes 那类社区增长 |

## 六、怎么选（给使用者的判断，不是给 pure 的施工单）

- **要模型自由 / 本地模型 / 自己写插件** → opencode。
- **要 7×24 常驻、从 IM 指挥、让 agent 自己积累技能** → Hermes。
- **团队协作、安全默认值优先、要云任务与 PR 流程** → Codex CLI。
- **要最完整的扩展面、IDE/手机/CI 全打通、愿意付订阅** → Claude Code。
- **中文团队、要桌面 GUI + IM 渠道 + 富呈现 + 人格化对话，且接受自己维护环境** → pure。

## 七、给 pure 的三条行动含义（供排期，不是施工单）

1. **LSP/诊断接进 VERIFY**（借 opencode）：编译器能说的事实不要花一轮工具调用去问。
2. **技能 Hub 走向可分发**（借 Claude Code 插件市场 / Hermes 技能自改进）：先解决「装上就能被 `@` 选中并验证」，再谈自建。
3. **压缩与缓存窗口对齐**（借 Claude Code）：这是纯机制工程，符合「运行时不能薄」，不需要模型裁决。

## 八、来源

- pure：本仓库 `README_zh.md`、`AGENTS.md`、`docs/pure-positioning-2026-11.md`、`docs/cn-im-channels.md`、`docs/archive/agents-md-design-review.md`、`src/shared/imageContext.ts`、`src/ui/autoContinue.ts`（v4.11.7）。
- opencode：<https://opencode.ai/>、<https://opencode.ai/docs/>；第三方横评 <https://computingforgeeks.com/opencode-vs-claude-code-vs-cursor/>（2026-11-05）、<https://atomicagent.io/compare/opencode-vs-claude-code/>（2026-06-25）。
- Hermes：<https://hermes-agent.nousresearch.com/docs>、<https://github.com/nousresearch/hermes-agent>；架构分析 <https://arize.com/blog/how-hermes-implements-open-source-agent-harness-architecture>（2026-06-01）。
- Codex CLI：<https://github.com/openai/codex>；横评 <https://fastero.com/blog/codex-vs-claude-code>（2026-11-12）、<https://www.su8.codes/blog/claude-code-vs-codex>（2026-11-29）。
- Claude Code：<https://docs.claude.com/en/docs/claude-code>；横评同上，以及 <https://ai.ozdemir.be/guides/coding-agents-compared>（2026-10-24）。
