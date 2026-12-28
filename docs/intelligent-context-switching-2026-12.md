# 智能上下文切换：轻聊/任务双档 + 有界工作窗口（2026-12-26）

> 状态：**MVP 已落地并完成真机轻聊/切档验收（2026-12-26，代码锚 `7de5c9a`）** | 设计稿锚：`4005820`
>
> 说明：用户要求「先把方案给我，落地成文档，再开始具体实施」。2026-12-26 确认：任务档 96k 封顶、通道本期保持 work 默认、不常驻显示档位、轻聊档确需工具时提示用户重发为任务；另按用户意见修订两点——**人格核心可以动**（轻聊档不再带完整人格核心/表达投影，改用极简短人格说明）、**轻聊档保留极短摘要**（只注入极短用户偏好摘要，约数百字符）。

## 一、问题与实测依据

### 1. 简单任务固定成本过高

同一台机器、同一个 GUI 会话 `session_1798267168909_2`，用户只发「只回复：OK」：

| 项 | 实测 | 说明 |
|---|---|---|
| system prompt | 23,154 字符，按项目估算器 ≈6,410 token | 人格核心 + 编码纪律 + 插入/账本协议 + 工具规则 + 输出规则 + 技能/能力/模式段等 |
| 内置工具 schema | 35 个定义，估算 ≈10,927 token | 常驻核心 16 个 ≈5,612；动态能力 10 个 ≈2,463；其余为长尾/子代理/交互 |
| 该轮 provider 报告 prompt token | **24,030** | 固定成本 + 极短用户消息；估算器与 provider 计数存在 ≈1.38× 校准系数 |
| 第二轮同会话 provider 报告 | 24,062 | 两轮寒暄累计 48,092 input token |

也就是说，一句 hello 的真实账单约 2.4 万 token，其中 **99% 以上与这句话无关**：工具 schema 和不会用到的编码协议占了绝对大头。用户体感的「回答 hello 花掉 1M token」在两层原因叠加时出现：小任务也稳定付 2 万余 token 固定成本；而 1M 窗口模型下完整历史在很长一段时间里不会触发压缩（见下）。

### 2. 长项目会话里历史无界重发

`docs/audit-2026-12-24-gui-game-eval.md` 的真机数据：

- 第 1 轮（62 个模型回合）：累计 prompt **3,527,701 token**，平均 5.7 万/请求；
- 第 2 轮（28 个模型回合）：累计 prompt **3,832,209 token**，平均 13.7 万/请求；
- `compactions = 0`：300k 窗口按 50% 线裁剪，始终没到线，验证日志、截图、1300 行代码每轮全量重发。

现有 `ContextEngine` 已经具备 L1（工具结果/写入正文压缩）、L2（驱逐段落 LLM 摘要）、L3（文件/计划/已跑命令回填）与滑动窗口，但它的触发线绑定 **provider 窗口比例（85%/70%）**：1M 窗口要到 85 万 token 才动手，只有冷缓存另有 100k 绝对下限；缓存热时还可能 defer 到 95%。结果是窗口越大，单请求越敢重发，长项目 token 成本没有上限感。

### 3. 会话内没有「上下文档位」概念

同一个会话可能先 hello、后要求做一个项目、做完再回到「谢谢」；目前每回合都走同一套完整编码 prompt 与工具列表。缺的不是再瘦身几行 prompt，而是**按这一轮真实要做的事切换上下文档位**。

## 二、目标与非目标

### 目标

1. **轻聊回合成本降一个数量级**：hello / 闲聊 / 常识问答 / 纯文本创作等无工具需求回合，不发送工具 schema、编码协议、技能索引、工作区/环境事实与记忆检索，固定成本压到约 1–1.5k token，目标真实请求 ≤2k token（对比现状 24k）。
2. **同一会话动态升降档**：hello → 做项目自动升 task 档；项目完成后回到闲聊/致谢自动降 chat 档；中途有活动计划、附件、图片、继续指令、确认回复时保持 task 档。
3. **任务执行期使用有界窗口 + 摘要 + 滑动窗口**：不再等 85% × 1M；任务档有效窗口默认封顶 96k token，由既有 `ContextEngine` 的 L1/L2/L3 在有界预算内滚动，避免历史全量重发。
4. **不丢工作账**：聊天档只是对「发送给模型的历史」做投影裁剪，宿主保存的完整转录不截断；切回任务档后完整历史与工作能力仍在。

### 非目标

- 工作档不删除或改写人格核心/表达投影；轻聊档按 2026-12-26 用户确认「人格核心可以动」，省略完整的 `character_core` / `character_expression`（约 920 token），改由轻聊段里的极简短人格说明承载身份与语气，避免一句 hello 也背完整人格投影。
- 不让规则替模型决定任务怎么做；本方案只管理「这一轮给模型看什么上下文/工具」这一物理与手脚问题（符合 `docs/decision-boundary-2026-11.md` 四分归属）。
- 不替换现有 `ContextEngine` 的压缩算法或摘要实现；只给有效窗口加档位封顶并接上模式切换。
- 不默认替用户改 provider 配置里的上下文窗口数值。

## 三、总体方案

### 3.1 两档上下文（`chat` / `work`）

| 维度 | `chat` 轻聊档 | `work` 任务档 |
|---|---|---|
| system prompt | 模型身份 + 极简短人格/轻聊规则（≈250 token；不再带完整 `character_core` / `character_expression`） | 完整现有装配（人格、编码契约、工具规则、技能索引、环境事实、按需闸门段） |
| 工具 schema | **0 个**（不向模型披露任何工具） | 与现状一致（核心 + 动态能力 + 子代理/交互/已激活工具） |
| 记忆检索/注入 | 只注入**极短偏好摘要**（最多 2 条用户偏好 / 合计 ≤240 字符，约数百 token）；跳过其余记忆、自适应与工具偏好 | 现有行为（首次注入 `<session_memory>`，之后靠历史） |
| 自适应策略/反思/漂移探针 | 跳过 | 现有行为 |
| 工作区探针/仓库地图/技能正文/惯例/MCP resources | 跳过 | 现有行为 |
| 发给模型的历史 | 最近非内部 user/assistant 文本 + 既有压缩摘要，按 4k token 预算从最新往回投影 | 完整转录（或已有预压缩窗），交给有界 ContextEngine |
| 有效输入窗口 | `min(providerAvailable, 8k)` | `min(providerAvailable, 96k)` |
| 压缩/摘要 | 投影纯裁剪，零 LLM 调用 | 既有 L1/L2/L3 + 滑动窗口，85% 触发、70% 目标（以有效窗口为分母） |
| 允许工具调用 | 否（不披露 schema） | 是 |

### 3.2 判据：何时走哪档（纯机械、保守）

新增纯函数模块 `src/shared/contextMode.ts`，不调模型：

**强制 work 的会话态信号**（任一命中）：

- 显式模式：配置 `taskMode = plan/build`；
- 活动计划未完成（续跑、暂停恢复、等待审批）；
- 本轮是上一轮高风险确认的回复（`confirmationAwaitingReply`）；
- 带图片或附件；
- 历史非空且文本以「继续 / 接着 / 往下 / 然后呢 / 下一步 / continue / go on / proceed」起头。

**强制 work 的输入形态**（任一命中）：

- 含代码块（```）；
- 含 URL；
- 含路径形态（`/`、`\`、`foo.ext` 等）；
- 长度 >200 字符（多步约束/任务描述）；
- 命中工作词表：读取/查看/搜索/修改/修复/创建/实现/重构/运行/测试/构建/安装/下载/提交/推送/部署等动作词；文件/代码/仓库/项目/工作区/目录/脚本/命令/终端/git/npm/bun/cargo/python/node/服务器/日志/报错/接口/数据库/文档/表格/网页/网站/页面/应用/游戏/插件/工具/组件/程序/天气/新闻等对象词；英文工作动词/对象词；「写/做/生成/开发/搭建/画 + 产物名词」的工程与视觉创作形态；svg/mermaid/流程图等可视化形态。

**其余走 chat**：hello、你好、翻译一句话、讲个笑话、1+1 等于几、什么是闭包、帮我写一首诗等。

**不对称原则**：不确定时一律偏向 work。误判 work 只是多花 token（仍正确）；误判 chat 会让需要改文件/跑命令的请求没有工具，后果严重。因此词表召回优先，宁可多进任务档。

### 3.3 历史投影策略（chat 档）

`projectHistoryForChat(messages, budget=4k)` 纯文本、零 LLM：

- 只保留最近的非内部 `user` / 纯文本 `assistant` 消息；跳过 `tool`、带 `toolCalls` 的 assistant、引擎内部提示（`internal: true`）。
- 若历史里有既有压缩摘要（`Earlier conversation summary:`），保留至多一条并计入预算。
- 从最新往回装，按 token 预算截断；最新一条本身超预算时只截断最新一条并加省略号。
- **不改宿主 `this.messages` / 落盘转录**；GUI 的 `mergeTranscriptWithTurn` 与 CLI 的转录合并都以当前用户消息为分界，只把本轮新消息并入完整转录，因此降档不会丢工作账。

**极短偏好摘要（轻聊档）**：`Harness` 在 chat 档若配置了记忆库且历史尚未注入过记忆块，只取最多 2 条 `user_preference`（低置信过滤、每条截 120 字、合计 ≤240 字符）拼成极短 `<chat_memory>` 块随用户消息注入；检索限时复用既有 1.5s 上限，失败静默不阻塞。其余记忆类型、全局教训、自适应策略与工具偏好不进轻聊档；后续闲聊回合靠历史里的这一块即可，不重复检索。与工作档 `<session_memory>` 分开标记，因此 chat→work 切档时不会被误判成完整记忆已注入而跳过检索。

### 3.4 任务档有界窗口与「摘要 + 滑动窗口」

- `contextBudgetForMode('work', available) = min(available, 96_000)`；轻聊档 `min(available, 8_000)`。
- GUI 的 `CodingAgent` / CLI 的 `Harness` 把封顶传入 `ContextEngine`：
  - 初始 `maxTokens` 用封顶值；
  - `setBudgetCap(cap)` 记录封顶；
  - `configureBudget(maxTokens)`（包括引擎从 provider 报文学到的真实上限）仍与封顶取 `min`，防止一次 context 错误把封顶抬回 1M。
- 压缩仍复用现有 `ContextEngine`：L1 先清过期工具结果/写入正文；仍超预算则按组驱逐旧消息，L2 对驱逐段落做一次摘要，L3 回填磁盘文件/大纲/计划/已通过命令，保留最近滑动窗口。现在分母是 96k（触发线约 81.6k、目标约 67.2k），而不是 1M（85 万）。
- 每次请求总量目标：system + tools ≈17k（估算，provider 约 24k 上限内）+ 对话工作窗 ≤96k 估算；不再随 1M 窗口无限增长。
- 手动 `/compact` 与加载会话后的后台预压缩使用 work 档封顶；chat 回合不跑后台压缩，避免一句 hello 触发摘要模型。

### 3.5 模式切换时序（同一会话）

| 上一轮 → 本轮 | system/tools | 历史 | 记忆/后台任务 | 结束后 |
|---|---|---|---|---|
| chat → chat | 轻聊 prompt，0 工具 | 最近文本投影 + 摘要 | 不检索记忆、不反思/漂移、不跑后台压缩 | 新消息并入完整转录 |
| chat → work | 切回完整 prompt 与工具；解冻 system freeze | 完整转录（含刚才闲聊）+ 本轮用户请求 | 若历史尚无 `<session_memory>` 则首次检索注入；恢复完整引擎能力 | 后台预压缩用 work 封顶 |
| work → chat | 轻聊 prompt，0 工具 | 投影最近文本（通常含最后一条任务总结）+ 既有摘要 | 跳过记忆/反思/探针；不覆盖完整转录与工作账 | 原始 `this.messages` 完整保留 |
| work → work | 完整 prompt；缓存前缀稳定 | 完整转录 + 有界窗口压缩/摘要 | 正常 | 预压缩按 work 封顶 |

CLI 同一个 `Harness` 跨回合复用：`setContextMode(mode, cap)` 在档位变化时清空冻结的 `sessionSystemPrompt` 与 `sessionMemoryInjection`、重设窗口封顶，下一回合按新档位重新装配；同档位连续回合仍复用冻结 prompt，保持前缀缓存。

## 四、模块改动清单（拟）

| 模块 | 改动 |
|---|---|
| `src/shared/contextMode.ts`（新增） | `ContextMode`、`resolveContextMode`、`contextBudgetForMode`、`projectHistoryForChat`、档位预算常量；纯函数，零 IO/零模型调用 |
| `src/shared/promptLayers.ts` | 新增 `CHAT_MODE_PROMPT`（极简短人格说明 + 轻聊规则：无工具/工作区，直接回答，不编造文件/命令结果，确需任务时让用户重发为任务） |
| `src/shared/PromptAssembler.ts` | `PromptAssemblyContext.contextMode?: 'chat' \| 'work'`；chat 档只装配 `model_identity` + `chat_mode`（省略完整人格核心/表达投影）；缺省 work 保持现有逐字节行为 |
| `src/harness/ContextEngine.ts` | `setBudgetCap` + `configureBudget` 夹到封顶；其余压缩逻辑不动 |
| `src/coding-agent/defaultHarnessConfig.ts` | 新增可选 `maxTokensCap` |
| `src/coding-agent/CodingAgent.ts` | 配置新增 `contextMode` / `contextBudgetCapTokens`；chat 档 `toolsProvider` 返回空、关闭角色漂移探针；透传 Harness |
| `src/harness/Harness.ts` | 配置新增 `contextMode` / `contextBudgetCapTokens`；`setContextMode` 切换档位/解冻 prompt/重设封顶；chat 档 `currentToolsDefs()` 返回空、只注入极短偏好摘要（跳过其余记忆/自适应/反思/漂移探针）；引擎工具的 `toolsDefsProvider` 也包一层当前档位 |
| `src/ui/chat.ts` | 回合开头调用 `resolveContextMode`；chat 档跳过应用技能/惯例/仓库地图/MCP 资源与连接/记忆偏好收割，`toolsDefs=[]`、`CodingAgent` 与 `promptAssembler.assemble` 传 chat 档、历史改走 `projectHistoryForChat`、不跑后台预压缩；work 档把 `contextBudgetCapTokens` 传给 CodingAgent；手动 `compactContext` 与 `preCompactAfterLoad` 用 work 封顶 |
| `src/cliRepl.ts` | one-shot 与 REPL 每回合解析档位并 `harness.setContextMode`；`assembleCliPrompt` 增加 chat 早退分支（不读惯例/环境/工具/技能）；chat 档 `toolsDefs=[]`、历史投影、跳过工作区探针与交付闸；chat 回合不跑 REPL 闲时预压缩 |
| `src/channels/*` | 本期可先保持 work 档默认（行为不变）；后续统一同一判据，需单独评估通道场景 |

## 五、被否决的替代方案与理由

1. **只把全局 system prompt / 工具表继续瘦身**：能降固定成本但会伤任务质量与交付契约；且解决不了长项目历史无界增长，也解决不了 hello 与项目的上下文差异。
2. **始终极简 prompt + 全工具 deferred 化**：工具定义仍要常驻目录或搜索调用；编码回合缺工作纪律/交付契约；模型每做一个任务先付一轮发现成本。
3. **每回合前加一次 LLM 路由/复杂度判定**：多一次网络往返与延迟、成本、失败面；现有 `turnShape` 机械判据足够保守地分流，误判只多花 token 不会答非所问。
4. **每回合都生成摘要**：LLM 摘要调用本身贵且慢；轻聊回合用纯文本投影零调用，任务回合沿用 ContextEngine 在 85% 有效窗口触发的一次性摘要。
5. **直接截断/删除聊天档的历史**：会丢后续任务可复用的上下文与工作事实；改为只投影发送视图，原始转录保留。
6. **把 provider 窗口配置直接改小**：会改变用户设置与预算提示语义；只在 ContextEngine 内对有效窗口封顶，并在文档/诊断中说明。

## 六、边界与风险清单

- **人格一致**：轻聊档省略完整人格核心/表达投影后，由 `CHAT_MODE_PROMPT` 的极简短人格/语气说明兜底；工作档人格原样保留，回归时检查寒暄语气不跑偏。
- **误判成 chat**：靠保守词表 + 路径/URL/代码块/长度/图片/附件/计划/确认/继续词兜底；chat prompt 明确「无工具，若确需读写文件/运行命令请让用户重发为任务」，避免编造执行结果。上线前用真实会话样本回放检查分类。
- **同一会话里问旧工作细节**（如「刚才改了哪些文件」）：short 问句可能进 chat；投影保留最后一条助手总结与既有压缩摘要，通常足够；若需精确文件事实，用户可追问具体文件（命中路径/对象词或带「文件」等工作词自动进 work）。
- **视觉请求**：画图/图表/流程/网页等已进 work 词表，保证 `generate_image`/SVG 契约与工具在场。
- **缓存前缀**：档位切换会断一次前缀缓存；轻聊回合本身极小，代价可接受；连续 work 回合仍复用同一完整前缀与既有 defer/冷却排期。
- **CLI 冻结 prompt**：必须由 `setContextMode` 在档位变化时解冻，否则会出现轻聊后继续用轻聊 prompt 干项目、或任务后仍背全量 prompt 的错位。
- **后台预压缩**：chat 回合必须跳过，否则 8k 轻聊窗口会在长项目历史后触发一次 L2 摘要（hello 等几十秒且无收益）。
- **96k 封顶的取舍**：更长的单次文件/日志可能在压缩时被摘要或清结果，但 L3 会回填磁盘文件/大纲/计划/已跑命令；如需更大的工作集可按配置调高（见待确认项）。
- **通道（飞书等）**：默认仍走 work，不会误伤；待后续统一。

## 七、分期施工与验收

### 阶段 0：评审本文并确认待决项（当前）

- 确认后方可将工作区草稿整理为正式提交；文档单独提交、实现分批提交。

### 阶段 1：纯判据与轻聊 prompt

- 新增 `contextMode.ts` 与单测：分类表（hello/你好/翻译/笑话/常识/写诗 → chat；修复/读文件/搜索/项目/图表/URL/路径/代码块/长文/附件/图片/活动计划/继续 → work）；同会话 hello→项目→谢谢动态切换；预算夹取；chat 历史投影（丢工具/内部消息、保留摘要、预算裁剪、原文不修改）。
- `PromptAssembler` chat 档装配及体积断言：包含人物核心/表达/模型身份/chat_mode，不含编码协议/技能/环境/工具；估算 <1.5k；缺省 work 行为不变。
- 验收：相关单测通过；既有人格/提示词快照测试不回归。

### 阶段 2：Harness / ContextEngine 档位支持

- `ContextEngine.setBudgetCap` 与 `configureBudget` 夹取；`CodingAgent`/`defaultHarnessConfig` 透传 `contextMode`/`contextBudgetCapTokens`；`Harness` 档位切换、chat 零工具、跳过记忆/反思/漂移，档位变化解冻 system。
- 单测：chat 零工具、不检索记忆、不注入 `<session_memory>`；切回 work 恢复工具与记忆并重装 system；provider 反推上限不突破封顶；模型工厂 cap。
- 验收：Harness/ContextEngine 既有测试全绿。

### 阶段 3：GUI 接线

- `chat.ts` 按第三节接入：分类、轻聊零工具/最小装配/历史投影/跳过重活、work 封顶、后台与手动压缩用 work 封顶、跳过 chat 后台压缩。
- 源码接线断言 + 回归：chat→work→chat 的转录合并保持完整（不丢工作消息）；work 回合 CodingAgent 拿到正确 cap；手动 compact 不再被上一轮 chat 的 8k 窗口夹死。
- 验收：`bun run typecheck`、相关单测、真机安装包回归。

### 阶段 4：CLI 接线

- `cliRepl.ts` one-shot/REPL 每回合 `setContextMode`；`assembleCliPrompt` chat 早退；chat 零工具/历史投影/跳过探针与闲时压缩；work 维持完整能力。
- 验收：CLI 相关测试、CLI 真机「hello 一轮 → 做个小任务 → 谢」检查 token 与行为。

### 阶段 5：真机读数与收口

- 记录并对比（同一模型/工作区）：
  1. 新会话 `hello` 单轮 provider `promptTokens`：现状 24,030 → 目标 ≤2,000；
  2. 同会话 `hello` → 「做一个待办页面」→ `谢谢`：任务轮工具/契约正常、谢轮 prompt 降至轻聊量级、原始转录仍完整；
  3. 长项目多轮会话：单请求估算与 provider 读数稳定在 96k 工作窗附近，压缩在约 81.6k 触发而非 85 万，`compactions > 0` 且任务不中断；
  4. 全量 `bun test`、`bun run typecheck`、`bun run lint:conventions` 通过。

### 成功判据

- hello 等纯闲聊请求 token 降幅 ≥10×（相对 24k 基线），且回答质量/人格不退化。
- 同会话切到任务档后工具、技能、记忆、工作区能力与任务交付完整；再切回闲聊不丢转录。
- 1M 窗口模型不再把完整历史当默认上下文；任务档压缩有界、摘要+滑动窗口真实生效。

## 八、已确认决策（2026-12-26）

1. **任务档有效窗口封顶默认值**：`96k`（约 82k 触发压缩），不做设置页可调（先按默认值观察）。
2. **轻聊档记忆**：保留极短偏好摘要（最多 2 条 / ≤240 字符），跳过其余记忆检索/注入。
3. **人格核心**：按用户确认「人格核心可以动」，轻聊档省略完整人格核心/表达投影，改用 `CHAT_MODE_PROMPT` 极简短人格说明；工作档不变。
4. **通道（飞书/钉钉/QQ/WebChat）**：本期保持 work 默认不变，后续再统一接入。
5. **UI 档位显示**：不常驻显示；仅在诊断/观测中可读。
6. **聊天档命中「无工具但确需任务」时的出口**：由轻聊 prompt 提示用户重发为任务，不自动二次请求。
   - 2026-12-28 P1-4 更新：轻聊档仍保持零工具，但改为模型只回复升级标记 `<switch_to_task/>`，由宿主自动以任务档重跑同一句请求（不再要求用户重发，也不增加 hello 固定成本）；见 `docs/product-remediation-plan-2026-12.md` P1-4。

## 九、MVP 真机验证记录（2026-12-26）

基于 `7de5c9a` 构建并替换本机 `/Applications/pure.app`（v4.14.3），Provider `WorkBuddy / hy4-flash-free`，全新 GUI 会话 `session_1798277263961_2`：

| 场景 | 档位 | provider `promptTokens` | 行为 / 证据 |
|---|---|---:|---|
| 新会话「只回复：OK」 | chat | **288** | 旧实现同模型 hello 为 24,030，降幅约 83×；system 仅 904 字符，无工具 schema |
| 同会话「列出当前目录的文件，只回复 DONE」 | work | **47,989**（本回合 2 次模型调用合计） | 自动升任务档，真实调用 `list_files` 工具并回复 DONE；完整 system prompt 12,512 字符 |
| 同会话「只回复：THANKS」 | chat | **299** | 自动降回轻聊档；零工具；仅投影最近文本；落盘转录仍完整保留 9 条消息（含上一轮 toolCalls 与 tool 结果），未丢工作账 |
| CLI 单次「只回复：OK」 | chat | **290** | 同源判据在 CLI 生效（`PURE_USAGE_REPORT=1`） |

补充验证：同进程 CLI REPL 连续输入 `hello → 列出当前目录的文件，只回复 DONE → 谢谢`，轻聊→任务（调用 `list_files`）→轻聊三档切换行为正确；`bun run typecheck`、`bun run lint:conventions` 通过；全量 `bun test` 6692 pass / 4 skip / 0 fail。任务档 96k 封顶与超线压缩由单测覆盖（`HarnessContextMode.test.ts` / `ContextEngine.test.ts`）。

### 多轮超长会话观察（2026-12-26，CLI `--resume` 实机 12 轮）

工作区临时目录 + Provider `WorkBuddy / hy4-flash-free`，每轮输入约 8k 估算 token 的长文（>200 字自动走 work 档；要求只回复 `OK-N`），逐轮 `--resume` 同一会话，`PURE_USAGE_REPORT=1` 读数：

| 轮次 | provider `promptTokens` | 压缩摘要 | 备注 |
|---:|---:|---|---|
| 1 | 27,926 | 无 | 固定 system+tools ≈24k + 本轮长文 |
| 2 | 39,328 | 无 | 历史累积 |
| 3 | 50,730 | 无 | 历史累积 |
| 4 | 62,132 | 无 | 接近触发区 |
| 5 | **51,454** | 有（2,370 字符） | 首次压缩：prompt 回落，摘要生成 |
| 6 | 62,857 | 有（2,370 字符） | 增长 |
| 7 | **52,277** | 有（4,307 字符） | 再次压缩 |
| 8 | 63,630 | 有（4,307 字符） | 增长 |
| 9 | **51,805** | 有（3,267 字符） | 再次压缩 |
| 10 | 63,108 | 有（3,267 字符） | 增长 |
| 11 | **51,271** | 有（2,334 字符） | 再次压缩 |
| 12 | 62,574 | 有（2,334 字符） | 增长 |

观察结论：

- **有界窗口生效**：超过触发区后 prompt token 呈锯齿稳定在 **约 51k–63.6k**，远低于 96k 封顶，更不再是 1M 窗口下的 85 万才压缩；12 轮全部正常回复 `OK-N`，未因压缩中断。
- **压缩节奏**：第 5 轮起每约 2 轮触发一次 L2 摘要 + 驱逐；摘要体积稳定在 2.3k–4.3k 字符，保留窗口约 10–18 条消息。
- **延迟代价**：压缩轮耗时 33–51s，非压缩轮约 3–5s；主要成本是 L2 摘要的非流式 LLM 调用（GUI 有闲时后台预压缩可隐藏，CLI 一次性 `--resume` 无 idle 槽）。另外该摘要调用目前不计入 `PURE_USAGE_REPORT` 的 turn usage 读数（只统计主线流式调用），后续如需精确成本账可单独补记。
- 观察用临时会话与脚本不入库；该实验验证了「摘要 + 滑动窗口」在真实多轮长会话中的效果与代价。
