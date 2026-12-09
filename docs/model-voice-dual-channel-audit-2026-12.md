# 对内方言 / 对外呈现双通道审计（2026-12）

> 状态：**审计 + 落地记录（2026-12-09 复核并施工，见 §八）**。审计基线 `6372de0`（「模型侧通知改说方言：一行键值给模型，人话留给界面」，2026-12-08），复核基线 `f77f116`（含空格路径崩溃修复）。
> 范围：`src/shared/modelVoice.ts`、`src/ui/modelNoteLabel.ts`、`PromptAssembler.ts` / `promptLayers.ts`、`src/ui/chat.ts`、`src/cliRepl.ts`、`src/channels/renderer.ts`、`src/engine/AgentLoopEngine.ts`，以及与呈现/决策边界相关的 `docs/`。
> 源头：用户提问——「对内用大模型能听懂的方言（效率、准确、无歧义、结果准确），对外用人类看得懂的话（所见即所得、过程清晰、结果显而易见）；审计当前实现是否合适、是否最优」。
> 纪律：本文只审计现状、列证据与判据，**不直接施工**；文内结论与实现冲突时，以代码为准。判据来源见 [decision-boundary-2026-11](decision-boundary-2026-11.md)。

## 一、结论（先说判断）

方向对，工程实现相当扎实；但作为「两套对话」的完整实现，它**还不是最优，甚至只是半套**：

1. **一条真正成对**的窄通道：工具结果尾部 / `internal` 消息里的 `[tag] k=v` 方言（读者是模型）↔ `modelNoteLabel` 人话（读者是人）。这条是本次 HEAD commit 刚落地的，设计动机、词法约束与测试都齐备。
2. **另外三套「类方言」各自为政**：提示词 XML fragment + 闸门、围栏 DSL + 呈现标记、`internal:true` 消息标记。它们不共享词表、解析器、可见性契约或呈现矩阵。
3. **对外通道只对 GUI 的部分事件成立**：CLI 不打印工具结果正文，IM 只打印工具名与最终文本；`[write]` / `[parallel]` 域的人话译文根本不存在。
4. **有一个可复现的崩溃缺陷**：合法路径含空格时，写入反馈的方言构造会抛异常。

一句话：**读者分离的原则立对了，但覆盖面和机制化程度不够——原则靠注释与 switch 约定维持，而不是靠类型与单一注册表。**

## 二、现状：四层「对内 / 对外」分离

| 层 | 对内（模型读） | 对外（人读） | 隔离手段 | 强度 |
|---|---|---|---|---|
| 消息层 | `messages.push({ role:'user', content: note, internal: true })`（`AgentLoopEngine.ts:674/756/849/1034/1049/1236/1257/1276/1336/1372/1849/1870/1887/1896/1911/1997/2007/2059/2075/2130/2175/2243/2254/2318` 等；类型 `types.ts:52-56`、宿主 `userInternal` `types.ts:315-324`） | 回放/通知/变体账统一过滤（`transcriptProjection.ts:189-193,291-294`、`notify.ts:53`、`turnVariants.ts:39`、`store.ts:2103`） | 布尔字段 `internal` | 最强（类型级） |
| 通知层 | `[tag] key=value · key=value`（`modelVoice.ts`） | `describeModelNote` 按 reason 翻中/英（`modelNoteLabel.ts` + i18n `1419-1423/2909-2913`） | 白名单拆解 + 硬编码译文映射 | 中（字符串级） |
| 上下文层 | system 稳定区 + user turn 注入（`PromptAssembler.ts:661-765,793-831`） | 用户气泡只有原文（`transcriptProjection.visibleUserContent` + `stripUserTurnContext`（`main.ts:1601`、`store.ts:2103-2104`）剥 `<task_context>` / 插话框架） | fragment 装配 / 尾巴纪律 | 中（约定级，测试锁前缀） |
| 呈现层 | 围栏 DSL（`svg/chart/map/paint/mermaid/puml`）、`==高亮==`、`<!-- suggested -->`、`<details>`（`promptLayers.ts:192-411`） | GUI 富渲染 / CLI ASCII 线框与文本投影 / IM PNG 或人话投影 | 各端渲染器分派 | 弱（三端不等价） |

### 2.1 通知方言（A/A′，唯一成对的双通道）

- 定义：`src/shared/modelVoice.ts:2-17` 头注释——「这些句子每一轮都会重新回到上下文，唯一的读者是模型……面向人的那句话不在这里——界面用 `ui/modelNoteLabel` 把同一条通知翻成中文/英文。两条通道各说各的语言，谁也不将就谁。」
- 三个域的**注入点各不相同**（都只进模型 `messages`，都不进 ToolResult 事件 payload）：
  - `[reuse]`：追加到工具结果正文尾部（`AgentLoopEngine.ts:1711-1730`）；**这是 GUI 现在真正能翻译的唯一域**；
  - `[write]`：追加到**已执行** write_file 工具结果尾部（`AgentLoopEngine.ts:1793-1831`，跳过 `tr.synthetic`）；
  - `[parallel]`：不进工具结果，在工具配平点注入一条 `internal:true` **用户消息**（`AgentLoopEngine.ts:1883-1891`，经 `createTurnNoteBudget` 在 K=2 轮内按原文去重，`src/shared/turnNoteBudget.ts`）。
- 词法（`modelVoice.ts:20-55`）：
  - 形状 `[tag] key=value · key=value`，一行；
  - `tag` 仅 `/^[a-z][a-z0-9-]*$/`，白名单 `MODEL_NOTE_TAGS = {reuse, write, parallel}`（`:44`）；
  - 值不许含空白（`FORBIDDEN_VALUE = /\s/`），含空白直接 **throw，不静默改写**（`:26-35`）；
  - `modelVoice.ts:14-15` 头注释**声称**字段顺序固定「结果 → 范围 → 原因 → 可执行动作」、key 名 `result/ok` `scope` `reason` `next/if_stale`；**实际三个生产者都不遵守**（见 P2「方言的微语法」）。只有词法（分隔符、无空白、tag）被校验，字段顺序/命名无测试。
- 生产端：
  - `AgentLoopEngine.ts:110-147` 四条 reuse 常量（`identical-call` / `ran-this-turn` / `ran-earlier-turn` / `read-this-turn`），投递在 `:1711/1717/1720/1730`；
  - `writeFeedback.ts:138-145`（首次大写入）、`:157-165`（同路径重写）；
  - `parallelNudge.ts:40-48`（主线直写 ≥24KB 且零委派，读即清、每回合至多一条）。
- 汇合点：`chat.ts:142-143` 导入，`:8532-8538`：
  ```ts
  const { body: resultBody, notes: modelNotes } = splitModelNotes(resultTextRaw);
  const modelNoteLabels = modelNotes.map((note) => describeModelNote(note)).filter(Boolean);
  const resultText = modelNoteLabels.length > 0
    ? `${modelNoteLabels.join('\n')}\n${resultBody}`.trimEnd()
    : resultBody;
  ```
- 实测收益（commit `6372de0` message）：单条通知 221–538 → 116–222 字符，缩短 44%–66%。

### 2.2 提示词方言（B）

- `promptLayers.ts:37-76` L0（`SYSTEM_CORE_PROMPT`）、L1 行为契约、L2 每请求上下文（`composeUserTurn`）；分层判据写在 `:16-19`。
- 闸门清单：`wantsHandsOnWorkflow`（`:97-106`）、`wantsCapabilityLadder`（`:163-166`）、`detectVisualRequest`（`:225-249`，返回 picture/chart/map/paint/destination）、`detectServingPreview`（`:259-262`）、`detectSimulationRequest`（`:276-279`）、`detectInvestigationTask`（`:293-296`）、`detectDocumentRevision`（`:305-310`）、`wantsCodingTurn`（`:454-461`）。全部**召回优先**——误判只多花 token，漏判才是判据缺失。
- 装配纪律：`PromptAssembler.ts:571-593` `selectFragments`（required 全留，optional 按 priority 裁剪）、`:661-765` `buildSystemFragments`（渲染序 = 数组序，闸门块必须在绝对尾部）、`:793-831` `assemble`（预算 = 可用输入 token − 工具 schema token）。
- 缓存不变量（测试锁死）：`chart.startsWith(chat)`、`paint.startsWith(chat)`——不带细则的 system prompt 必须是带细则版本的逐字前缀。

### 2.3 呈现方言（C）与事件可见性

- **注入节流**：`src/shared/turnNoteBudget.ts` `createTurnNoteBudget`——引擎内 `internal` 注入点全部过它；`fact` 类放行，`instruction` 类按原文 K=2 轮去重（`PURE_TURN_NOTE_GAP=0` 可关），同轮同文不重复。这是"对模型说话"的另一道过滤，与下面的"对人隐藏"正交。
- `EngineEvent`（`types.ts:892-947`）**没有任何 `hidden/internal/silent/userVisible` 字段**；区分靠事件类型名 + 注释语义声明（如 `SteerInjected`「Observability only」）+ 每个消费端自己的 switch：
  - GUI `chat.ts:7920-9446` 处理 15 类，`SteerInjected` / `BudgetWarning` 无 case；
  - CLI `cliRepl.ts:652-758` 处理 6 类；
  - channels `renderer.ts:55-88` 处理 6 类，其余 `default: return`。
**`internal` 不是单一语义，而是复用字段。** 精确盘点：
  - 人类通道隐藏 + 回合边界排除（本行所列过滤点）；
  - `types.ts:320-324` 宿主 `userInternal`（auto-continue / delivery fix 等宿主生成 follow-up，落盘转录不冒充用户气泡）；
  - `src/harness/ContextEngine.ts:805,1340` 把**系统**消息（压缩摘要 / rehydration）标 `internal`，用于**provider 缓存断点位置**，不是人类通道——`src/adapter/deepseek/DeepSeekAnthropicAdapter.ts:428` 按 `cacheable: !m.internal` 处理；这两处与 `transcriptProjection` 的过滤不同。注意 ContextEngine 住 `src/harness/`，不是 `src/shared/`。
- `LLMChunk`（`types.ts:187-206`）把 reasoning 与 content 物理隔离；reasoning 单独 yield 成 `ReasoningDelta`，GUI 默认展开 thinking 卡（`chat.ts:5434` `(loadConfig()?.showThinking ?? true) !== false`），CLI 有原地重绘 thinking 卡，IM 不展示。
- 静默纪律：`chat.ts:7989-7992` 对传输层 retry/failover 故意静默（「用户只看结果」）；`ContextCompactRetry` / `StreamResuming` 因静默窗口长达数十秒到数分钟而必须开口。

## 三、做得好的地方（应当保留）

1. **读者分离是机械保证，不是提示词劝告。** 白名单拆解 + 「绝不把方言漏到卡片上」比在 system prompt 里写「请用人类语言回答」可靠得多，是「无说教，有机制」的缩影。
2. **方言形状有契约测试锁死**：`src/shared/__tests__/modelVoice.test.ts`（8 例）锁定一行形状、tag 校验、值含空白抛错、`[info] k=v` 不被误吞；`src/ui/__tests__/modelNoteLabel.test.ts`（3 例）锁定 4 种 reason 的人话文案与兜底。但测试不覆盖字段名/顺序（见 P2）。
3. **决策边界干净**：`writeFeedback.ts:9-10`、`parallelNudge.ts:6-11` 明确「只给事实与可选动作，何时拆归模型」；DSL 闸门只注入语法与判据，不替模型裁决（A4 读图 override 已退役的判例）。
4. **前缀缓存纪律是隐藏骨架，测试已钉死**；任何把 DSL 改回常驻或移到中部的建议都会同时打破「非可视提示词是可视提示词前缀」的不变量。
5. **GUI 流式所见 = 终稿所得有代码保证**：`chat.ts:9134-9147` 渲染的是用户看着流进来的 `seg.text`，引擎 `finalOutput` 只作最后一段兜底。
6. **内部消息出口纪律完整**：`internal:true` 在回放/通知/变体账统一过滤；工具结果不裸吐（`[object Object]`、XML 泄漏、裸 JSON 都有针对性清理）；解析失败回退源码，绝不产出错图错话。

## 四、问题清单

### P1｜含空格路径触发崩溃（可复现）

`modelNote` 禁止值含空白，而 `writeFeedback.ts:138-145` 把**用户参数里的 `path`** 直接塞进 `path=` 字段；`AgentLoopEngine.ts:1802-1808` 调用 `writeFeedback.note()` 处没有局部兜底。复现：

```bash
bun -e "import { createWriteFeedbackWatch } from './src/shared/writeFeedback.ts'; \
const w = createWriteFeedbackWatch(); \
try { w.note({ toolName:'write_file', args: JSON.stringify({ path:'docs/My Design.md', content:'x'.repeat(7000) }), success:true }); } \
catch (e) { console.log('THROWS:', e.message); }"
```

实测输出：`THROWS: modelNote: value for "path" must not contain whitespace ("docs/My Design.md")`。写 `docs/My Design.md` 这类合法路径且正文超过 `LARGE_WRITE_CHARS=6000` 时，生成器内部抛错会冒泡到 `chat.ts:7895` 的 `for await` 外层 catch，整回合报错。**根因**：「值不许有空白 + 不静默改写」的设计与「值来自不可控输入」冲突。

### P1｜双通道只覆盖一半

- `describeModelNote`（`modelNoteLabel.ts:14`）只认 `[reuse]`；`[write]`（大写入/重写）与 `[parallel]`（是否拆分）是真正影响过程走向的事实，人永远看不到。
- 精确现状：这两类通知**不是**被 GUI 拆走后丢弃——它们只被写进模型 `messages`，从未进入 ToolResult 事件 payload，GUI 连拆都拆不到。不是「译文漏了」，而是「人这条通道压根没接」。注入点精确为：`[write]` `AgentLoopEngine.ts:1793-1831`（追加到工具结果尾部）；`[parallel]` `AgentLoopEngine.ts:1883-1891`（独立 `internal:true` 用户消息）。
- CLI：`cliRepl.ts:675-704` 只打印 `🔧 tool: ✓/✗ (耗时)` 与失败原因单行，**工具结果正文根本不打印**。
- IM：`channels/renderer.ts:63-71` 收到 `ToolResult` 只清空 `正在调用 X…`，工具结果从不发给人类。
- 结论：人类侧的过程可见 = GUI + reuse + 工具卡状态。三端不等价是有意降级，但与「过程清晰」的产品目标冲突，需要明确写清。

### P2｜译文层硬编码、静默降级、无 ADR

- 新增 reason 必须同时改 `modelNoteLabel.ts`、i18n 中英两份、测试；未知 reason 一律兜底，未知 tag 返回 `''`。没有单一注册表把 `tag → 字段 → 人话模板 → humanVisible → i18n key → surface` 管起来。
- docs 下没有专门讨论「内部语言 vs 外部语言」的 ADR；事实上的设计记录只存在于 `modelVoice.ts` / `modelNoteLabel.ts` 头注释与 commit `6372de0` 的 message。`docs/remote-session-control-2026-11.md:174` 还明确否决「新增通道 md 方言层」。
- `docs/README.md` 标注人格文档「双语未做」指人格文本 i18n，与内/外语言是两回事，不要混淆。

### P2｜通知靠「从文本里猜」而非结构化传递

`splitModelNotes`（`modelVoice.ts:61-72`）按行扫描，只按 tag 白名单判断。工具真实输出里若有 `[reuse] executed=false` 这样的行（编译器日志、被读回的测试输出、用户文件内容），会被当作通知从人话卡片里**静默删掉**。白名单防的是 `[info] k=v`，防不住同 tag 伪造。今天 `[write]` / `[parallel]` 没进 payload 所以没暴露，但这是结构性风险。

### P2｜`EngineEvent` 可见性靠约定，不靠类型

没有可见性字段，新增事件类型时三个消费端可能各自漏接、行为漂移。现有测试锁了一部分接线（`src/__tests__/cliParallelNudgeWiring.test.ts`、`src/ui/__tests__/chat.test.ts:923`），但仍是约定式保证。

### P2｜方言的微语法没有给模型的 grammar，也没有效果度量

`next=independent-files:parallel-batch,large-file:append-chunks,edits:edit_file`、`if_split=pin-contract-then-batch-code_editor` 是自创紧凑语法，没有词法说明；测试锁的是**字符串形状**而非**模型是否照做**——「效率/准确性/结果正确」这个目标目前没有 telemetry 或 A/B 兜底。

**字段顺序 / 字段名承诺与实际产出不一致（比"未校验"更严重）。** `modelVoice.ts:14-15` 头注释声明字段顺序固定「结果 → 范围 → 原因 → 可执行动作」，key 名 `result/ok`、`scope`、`reason`、`next` / `if_stale`；但实际生产者：

- `reuse`（`AgentLoopEngine.ts:112-147`）：`executed` · `reason` · `scope` · `workspace_changed` · `next`——`reason` 在 `scope` 之前；结果 key 是 `executed`，不是 `result/ok`；范围 key 是 `scope=turn/session`；不是 `if_stale` 而是 `workspace_changed=false`；`next` 值还带 `change-args-or-state-why` 这类自创 hyphenated 子语法；
- `write`（`writeFeedback.ts:138-145,157-165`）：`path` · `chars` · `kb` · `kind` · `cost` · `next`（重写另有 `previous_chars` · `shrink`）——与 `result/ok/scope/reason` 都不对应；
- `parallel`（`parallelNudge.ts:40-48`）：`main_writes` · `main_bytes` · `delegations` · `cost` · `action` · `if_split` · `if_coupled`——没有 `result/ok/scope/reason/next/if_stale`。

所谓"让同一域的句子形状一致"目前只成立在"一行 + `k=v · k=v` + 无空白"这一层，不成立在字段名与顺序层。commit `6372de0` message 的「字段顺序固定」表述与实际也不符。

### P2｜三套语法并存，「所见即所得」按 surface 打折

`chart/map/paint` 在 CLI 是纯代码（`CHART_DSL_PROMPT` 自述），靠 `formProjections.ts` / `cliDiagram.ts` 降级成 ASCII/清单；渠道按平台能力光栅化或文本投影（`channels/richOutput.ts`、`projection/*`）；`generate_image` 契约只在 GUI 装配（`PromptAssembler.ts:337-342`）。同一段「对话」在三处看到的东西不同。这不违背现有设计（投影降级器本就是有意为之），但作为产品承诺需要明说。

### P3｜「思考」直接给人看，这层没有分离

`chat.ts:5434` 默认展示 reasoning（`(loadConfig()?.showThinking ?? true) !== false`，默认开）；`SYSTEM_CORE_PROMPT:73-75` 甚至要求「Match the user's language… including the readable step-by-step thinking」。这是「过程清晰」的得，但与「对内用方言」冲突——思考不是方言，是人话。需要定调：思考是**对外过程**还是**对内黑箱**，不能两套目标都想要。

### P3｜提示词仍是结构化英文散文，不是形式化方言

大量 `NEVER / Do not`、否定式纪律靠模型理解。这符合决策边界哲学（不写流程步骤），但与「不产生歧义、结果准确」有张力。**不要靠加更多流程句解决**——那会重蹈决策边界文档已落刀的覆辙；要优化就走「事实结构化 + 裁决归模型」，而不是把方言写成更啰嗦的说明书。

### P3｜静默策略与过程清晰的张力

`chat.ts:7989-7992` 对 retry/failover 保持静默，窗口恰好落在 15s 提示阈值附近时，用户只看到 thinking 卡动画点而不知发生了什么（`thinkingCard.ts:74-78` 的 slow hint 是兜底）。这是按等待时长决定披露程度的纪律，属于产品取舍。

## 五、建议（优先级）

1. **修 P1 崩溃**：`writeFeedback.ts` 把 `path` 做无空白编码（或在不安全时省略该字段并给模型替代标识），补一条含空格路径的单测。
2. **可见性契约化 + 通知结构化（合并原第 2、3 条）**：给 `EngineEvent` 加 `audience: 'model' | 'user' | 'both'` 或 `userVisible?: boolean`；引擎在 ToolResult payload 里带 `notes?: ModelNote[]`，UI 按结构渲染、`正文零扫描`。一刀根治三端漂移、误吞与静默漏译。
3. **建单一方言注册表 + ADR 文档**：`tag → 字段 → 人话模板 → humanVisible → i18n key → surface`，GUI/CLI/渠道共消费；未知 tag 显示「系统提示（详情省略）」而不是静默丢弃；在 `docs/` 补三套语法与渲染矩阵。
4. **`write` / `parallel` 的人类侧策略**：若「过程清晰」是真目标，把它们从模型私语升级为过程事件（如「检测到整篇重写 → 改用分段编辑」「已直写 4 个模块，未委派」），而不是简单翻一句人话塞进工具卡。
5. **补效果度量**：记录 note 投递后模型是否改变行为（是否改用 `edit_file`、是否委派），用 A/B 验证「效率/准确性」目标。目前只有形状测试，没有结果测试。
6. **保持 prompt 缓存纪律不动**：不要把 DSL 改回常驻、不要动 fragment 顺序。对内效率的下一步优化应走结构化事实注入，不是加英文规则。

## 六、待用户定调

1. 思考过程：对外展示（现状）还是对内黑箱？
2. `[write]` / `[parallel]`：纯模型侧私语，还是升级为人类可见的过程事件？
3. 三端（GUI / CLI / IM）是否要求对等的「过程可见 + 所见即所得」，还是接受现状的有意降级？
4. 先修 P1、先做可见性契约化改造，还是先写 ADR / 注册表？

## 七、证据索引

- 方言与译文：`src/shared/modelVoice.ts`、`src/ui/modelNoteLabel.ts`、`src/shared/i18n.ts:1419-1423,2909-2913`
- 生产端：`src/engine/AgentLoopEngine.ts:110-147,1711-1730,1793-1831`、`src/shared/writeFeedback.ts`、`src/shared/parallelNudge.ts`
- 装配层：`src/shared/PromptAssembler.ts`、`src/shared/promptLayers.ts`、`docs/decision-boundary-2026-11.md`
- 消费端：`src/ui/chat.ts:7920-9446,8532-8538,9134-9147`、`src/ui/transcriptProjection.ts:189-193,291-294`、`src/cliRepl.ts:574-769`、`src/channels/renderer.ts:53-99`
- 测试：`src/shared/__tests__/modelVoice.test.ts`、`src/ui/__tests__/modelNoteLabel.test.ts`、`src/shared/__tests__/PromptAssembler.test.ts`、`src/shared/__tests__/promptLayers.test.ts`
- 基线提交：`6372de0`（方言刀），前序 `05bf091`（摘要措辞收敛成一套模板）

## 八、复核与落地（2026-12-09）

### 8.1 复核：本文当时的问题现在到哪了

| 审计项 | 现状 | 落地证据 |
|---|---|---|
| P1 含空格路径崩溃 | 已修 | `writeFeedback.pathFields` 把空白 percent 编码并附 `path_encoding=ws-percent`，单测「含空白的路径不抛错」；提交 `f77f116` |
| P1 双通道只覆盖一半 | 已接上 | `[write]` 随 `ToolResult.notes` 到 GUI/CLI；`[parallel]` 单独发 `ModelNote` 事件；IM 按能力静默（§8.3） |
| P2 正文扫描误吞 | 已止 | 引擎只发结构（`ToolResult.notes`），事件正文用 `stripTrailingNoteLines` 去尾；`splitModelNotes` 标 deprecated，只剩回放/旧测试 |
| P2 可见性靠约定 | 已类型化 | `shared/engineEventAudience.ts`：`Record<EngineEvent['type'], EventAudience>` 缺键即编译错误；IM 渲染器先问它再 switch |
| P2 译文硬编码无注册表 | 已收口 | `ui/modelNoteLabel.ts` 的 `RENDERERS` 是 tag → 人话的唯一事实；测试按 `MODEL_NOTE_TAGS` 断言每个域都有渲染器 |
| P2 字段名/顺序与承诺不符 | 已对齐 + 已锁 | `modelVoice.ts` 头注释改成实际词表；`shared/__tests__/modelNoteVocabulary.test.ts` 按三个域的真实生产者逐条比对 key 与顺序（reuse 四条共用一张表，write 首次/重写/空白路径，parallel 一条），改字段名两侧都会先红 |
| 回放把方言漏给人 | 本轮修 | `buildTranscriptToolExec` / `projectSessionEvents` / `toolRowRenderText` 三处落盘读侧统一走 `stripTrailingModelNotes`（只去尾部，正文中间同形行保留） |
| P3 效果度量 | 已落 | `shared/noteFollowThrough.ts` + 统计面板与导出；见 §8.5 |

### 8.2 两套语言的边界（定稿口径）

- **对内**：只有运行期事实说方言（`[tag] k=v · …`，值无空白，字段顺序见 `modelVoice.ts` 词表）。读者是模型、每轮重读，所以句子必须短且可枚举。
- **对外**：界面永不显示方言原文。GUI/CLI 用 `describeModelNote` 翻一句人话；IM 按能力降级为静默。
- **提示词不是方言**：system 稳定区 / L1 契约 / DSL 闸门给模型的是判据而非事实，保持英文散文，不加流程句（决策边界）。
- **思考是对外过程**，不是对内私语：默认展示，不折算成方言。它在 `LLMChunk` 里已与 content 物理隔离，不会污染对外正文。

### 8.3 渲染矩阵（事件 × surface）

| 事件 | GUI | CLI | IM |
|---|---|---|---|
| TokenDelta / ReasoningDelta | 流式正文 / thinking 卡 | 流式 / 原地重绘 | 文本流 / 不展示 |
| ToolStarted | 工具卡 | `🔧 tool` 行 | `正在调用 X…` |
| ToolResult 正文 | 工具卡 | 只打失败原因 | 静默（清空进度行） |
| ToolResult.notes（reuse） | 摘要行人话（折叠态可见） | `↳ 人话` | 静默 |
| ToolResult.notes（write） | 摘要行人话（折叠态可见） | `↳ 人话` | 静默 |
| ModelNote（parallel） | 独立旁注行 | 一行 dim | 静默 |
| BudgetWarning / SteerInjected | 未接（内部） | 未接 | 静默 |

三端不追求对等：平台能力不同，降级是有意的；对等的是**事件契约**——同一结构，谁愿意渲染都能渲染，不需要新通道层。

### 8.4 施工顺序（本轮已落）

1. 修崩溃：值来自不可控输入时先编码，`path_encoding` 显式声明，不静默改写。
2. 生产端产出结构：`buildModelNote` → `ToolResult.notes` / `ModelNote`；`messages` 仍收原文（模型照旧读同一行）。
3. 消费端零扫描：GUI/CLI 按结构渲染；IM 先用 `isUserFacingEvent` 裁决。
4. 译文单一注册表 + 覆盖测试（白名单新增 tag 不补译文，测试先红）。
5. 回放读侧去方言：snapshot / 事件日志 / 工具行留底三个入口统一收口。
6. 本文 §八 + `docs/README.md` 状态行。

### 8.5 未落项（明确挂账）

- ~~**效果度量**~~（已落）：`src/shared/noteFollowThrough.ts` 按「通知投递后 3 次工具调用」计跟做，进统计面板与 JSON/Markdown/CSV 导出。
- ~~**界面回归**~~（已落）：`bun run smoke:gui-write` 跑一轮真机写文件任务，截图工具卡与终态并断言「文件落盘 / 无方言泄漏」。
- **IM 过程可见**：若产品要，消费 `ModelNote` 即可；当前按平台消息成本取舍，保持静默。
- **提示词结构化**（P3）：按决策边界不加流程句，留给「事实结构化」单独立项。
