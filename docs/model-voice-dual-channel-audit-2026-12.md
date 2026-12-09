# 对内方言 / 对外呈现双通道审计（2026-12）

> 状态：**审计 + 落地 + 交叉复核补强记录（2026-12-09）**。审计基线 `6372de0`（「模型侧通知改说方言：一行键值给模型，人话留给界面」，2026-12-08）；落地复核基线 `d494e50`（覆盖 §八涉及的 `5ae5368` / `714b7d4` / `fc74c0f` / `d587b36`）。§九的补强为同日交叉审计后的改动（落在 `6fb59e0`；其后的 `cc6c2ed8` 只动注释与文档）。
> 读法：§一–七是 **12-08 审计时的快照**，保留作为判据与证据，其中「现状」均指基线 `6372de0`；§八是 12-09 的落地记录；§九是交叉复核后的修正与剩余挂账。文内结论与实现冲突时，以代码为准。
> 范围：`src/shared/modelVoice.ts`、`src/ui/modelNoteLabel.ts`、`PromptAssembler.ts` / `promptLayers.ts`、`src/ui/chat.ts`、`src/cliRepl.ts`、`src/channels/renderer.ts`、`src/engine/AgentLoopEngine.ts`，以及与呈现/决策边界相关的 `docs/`。
> 源头：用户提问——「对内用大模型能听懂的方言（效率、准确、无歧义、结果准确），对外用人类看得懂的话（所见即所得、过程清晰、结果显而易见）；审计当前实现是否合适、是否最优」。
> 纪律：本文列证据与判据；判据来源见 [decision-boundary-2026-11](decision-boundary-2026-11.md)，边界定稿另见 [ADR](adr-model-voice-dual-channel-2026-12.md)。

## 一、结论（先说判断）

**审计基线 `6372de0` 时的判断**（保留原文，供追溯判据）：

1. **一条真正成对**的窄通道：工具结果尾部 / `internal` 消息里的 `[tag] k=v` 方言（读者是模型）↔ `modelNoteLabel` 人话（读者是人）。这条是当时 HEAD commit 刚落地的，设计动机、词法约束与测试都齐备。
2. **另外三套「类方言」各自为政**：提示词 XML fragment + 闸门、围栏 DSL + 呈现标记、`internal:true` 消息标记。它们不共享词表、解析器、可见性契约或呈现矩阵。
3. **对外通道只对 GUI 的部分事件成立**：CLI 不打印工具结果正文，IM 只打印工具名与最终文本；`[write]` / `[parallel]` 域的人话译文根本不存在。
4. **有一个可复现的崩溃缺陷**：合法路径含空格时，写入反馈的方言构造会抛异常。

**当前判断（2026-12-09，`d494e50` + §九补强）**：方向对，且四层缺口已基本补上——结构通知取代正文扫描、事件级可见性表、译文注册表、回放去尾、跟做率统计都已落地；第 4 条崩溃已修。第 2 条的「四套各自为政」只解决了**事件/通知层**：提示词与 DSL 仍按决策边界保持英文散文，这是有意取舍，不是遗留 bug。仍待定调的是三端过程可见的对等程度与效果度量的统计面覆盖（CLI/IM 当前不采集），见 §十。

## 二、现状：四层「对内 / 对外」分离（审计基线 `6372de0`）

| 层 | 对内（模型读） | 对外（人读） | 隔离手段 | 强度 |
|---|---|---|---|---|
| 消息层 | `messages.push({ role:'user', content: note, internal: true })`（引擎多个注入点；类型 `types.ts:52-56`、宿主 `userInternal` `types.ts:315-324`） | 回放/通知/变体账统一过滤（`transcriptProjection.ts`、`notify.ts`、`turnVariants.ts`、`store.ts`） | 布尔字段 `internal` | 最强（类型级） |
| 通知层 | `[tag] key=value · key=value`（`modelVoice.ts`） | `describeModelNote` 按 reason/kind 翻中/英（`modelNoteLabel.ts` + i18n） | 白名单拆解 + 译文注册表 | 中（字符串级 → 现行结构级，见 §八） |
| 上下文层 | system 稳定区 + user turn 注入（`PromptAssembler.ts` / `promptLayers.ts`） | 用户气泡只有原文（`transcriptProjection.visibleUserContent` + `stripUserTurnContext`） | fragment 装配 / 尾巴纪律 | 中（约定级，测试锁前缀） |
| 呈现层 | 围栏 DSL（`svg/chart/map/paint/mermaid/puml`）、`==高亮==`、`<!-- suggested -->`、`<details>` | GUI 富渲染 / CLI ASCII 线框与文本投影 / IM PNG 或人话投影 | 各端渲染器分派 | 弱（三端不等价，有意降级） |

**当前落点索引**：通知层 → §八 8.1；事件可见性 → §九 B5；回放与正文扫描 → §八 8.1 + §九 B3；提示词/DSL → §五第 6 条（保持不动）。

### 2.1 通知方言（A/A′，审计时唯一成对的双通道）

- 定义：`src/shared/modelVoice.ts:2-33` 头注释——面向人的那句话不在这里，界面用 `ui/modelNoteLabel` 翻成中文/英文；两条通道各说各的语言。
- 三个域的**注入点各不相同**（都进模型 `messages`）：
  - `[reuse]`：追加到工具结果正文尾部（现行 `AgentLoopEngine.ts:1705/1712/1718/1727`）；
  - `[write]`：追加到**已执行** write_file 工具结果尾部（`:1817`，跳过 `tr.synthetic`）；
  - `[parallel]`：在工具配平点注入一条 `internal:true` 用户消息（`:1897` 附近），经 `createTurnNoteBudget` 按原文 K=2 轮去重（`src/shared/turnNoteBudget.ts`）。
- 词法（`modelVoice.ts:36-83`）：形状 `[tag] key=value · key=value`，一行；tag 仅 `/^[a-z][a-z0-9-]*$/`，白名单 `MODEL_NOTE_TAGS = {reuse, write, parallel}`（`:83`）；值不许含空白（`FORBIDDEN_VALUE = /\s/`），含空白直接 throw（`:56-69`）。
- **审计时指出**：头注释曾声称字段顺序固定「结果 → 范围 → 原因 → 可执行动作」、key 名 `result/ok/scope/reason/next/if_stale`，三个生产者都不遵守。现行头注释 `:14-22` 已改成逐域词表 + 「这是约定，不是词法校验」；仍有跨域顺序的伞式表述，§九 B8 已注明只成立到「逐域」层。
- **审计时的汇合点**（`chat.ts:8532-8538`，已退役）：

  ```ts
  // 旧实现：界面从工具正文里逐行猜通知（会被同形真实输出骗到）
  const { body: resultBody, notes: modelNotes } = splitModelNotes(resultTextRaw);
  const modelNoteLabels = modelNotes.map((note) => describeModelNote(note)).filter(Boolean);
  ```

  现行改为 `chat.ts:8591-8595`：

  ```ts
  const modelNoteLabels = (event.payload.notes ?? [])
    .map((note) => describeModelNote(note))
    .filter(Boolean);
  const noteLabel = modelNoteLabels.join(' · ');
  const resultText = resultTextRaw;   // 正文零扫描
  ```

- 实测收益（commit `6372de0` message）：单条通知 221–538 → 116–222 字符，缩短 44%–66%。

### 2.2 提示词方言（B）

- `promptLayers.ts` L0（`SYSTEM_CORE_PROMPT`）、L1 行为契约、L2 每请求上下文（`composeUserTurn`）；分层判据写在文件头注释。
- 闸门清单：`wantsHandsOnWorkflow`、`wantsCapabilityLadder`、`detectVisualRequest`、`detectServingPreview`、`detectSimulationRequest`、`detectInvestigationTask`、`detectDocumentRevision`、`wantsCodingTurn`。全部**召回优先**——误判只多花 token，漏判才是判据缺失。
- 装配纪律：`PromptAssembler.ts` `selectFragments`（required 全留，optional 按 priority 裁剪）、`buildSystemFragments`（渲染序 = 数组序，闸门块必须在绝对尾部）、`assemble`（预算 = 可用输入 token − 工具 schema token）。
- 缓存不变量（测试锁死）：`chart.startsWith(chat)`、`paint.startsWith(chat)`——不带细则的 system prompt 必须是带细则版本的逐字前缀。**不要动**（§五第 6 条）。

### 2.3 呈现方言（C）与事件可见性（审计基线）

- **注入节流**：`src/shared/turnNoteBudget.ts` `createTurnNoteBudget`——`fact` 放行，`instruction` 按原文 K=2 轮去重（`PURE_TURN_NOTE_GAP=0` 可关）。这是"对模型说话"的过滤，与"对人隐藏"正交。
- `EngineEvent`（`types.ts:893-954`）本身**没有** hidden/internal/silent/userVisible 字段；审计时区分靠事件类型名 + 每个消费端自己的 switch。**现行**事件级可见性由 `src/shared/engineEventAudience.ts` 的 `Record<EngineEvent['type'], EventAudience>` 统一裁决（§八 8.1），但 GUI/CLI 仍各自 switch，只有 IM 在运行期调用裁决（§九 B5）。
- `LLMChunk`（`types.ts:187-206`）把 reasoning 与 content 物理隔离；GUI 默认展开 thinking 卡（`chat.ts:5452` `(loadConfig()?.showThinking ?? true) !== false`），CLI 有原地重绘 thinking 卡，IM 不展示。
- 静默纪律：`chat.ts` 对传输层 retry/failover 故意静默（「用户只看结果」）；`ContextCompactRetry` / `StreamResuming` 因静默窗口长达数十秒而必须开口。

## 三、做得好的地方（应当保留）

1. **读者分离是机械保证，不是提示词劝告。** 白名单拆解 + 「绝不把方言漏到卡片上」比在 system prompt 里写「请用人类语言回答」可靠得多。
2. **方言形状有契约测试锁死（数字已按现行代码校正）**：`src/shared/__tests__/modelVoice.test.ts` **15 例**（一行形状、tag 校验、值含空白抛错、`[info]` 不误吞、结构化通知、回放去尾、未知 tag 形状兜底）；`src/ui/__tests__/modelNoteLabel.test.ts` **8 例**（四种 reason、写入/并行、未知域、`audience=model`、白名单覆盖）；另有 `modelNoteVocabulary.test.ts` 5 例锁字段名与顺序。
3. **决策边界干净**：`writeFeedback.ts`、`parallelNudge.ts` 只给事实与可选动作，何时拆归模型；DSL 闸门只注入语法与判据。
4. **前缀缓存纪律是隐藏骨架，测试已钉死**；把 DSL 改回常驻或移到中部会同时打破「非可视提示词是可视提示词前缀」的不变量。
5. **GUI 流式所见 = 终稿所得有代码保证**：渲染的是用户看着流进来的 `seg.text`，引擎 `finalOutput` 只作最后一段兜底。
6. **内部消息出口纪律完整**：`internal:true` 在回放/通知/变体账统一过滤；工具结果不裸吐；解析失败回退源码，绝不产出错图错话。

## 四、问题清单（标题带当前状态）

### P1｜含空格路径触发崩溃（可复现 → **已修 `f77f116`**）

`modelNote` 禁止值含空白，而 `writeFeedback.ts` 把用户参数里的 `path` 直接塞进 `path=` 字段会抛错并冒泡到整回合。**现行**：`writeFeedback.ts:88-93` 的 `pathFields` 把空白 percent 编码并附 `path_encoding=ws-percent`，头部注释 `:82-87` 写明动机；`writeFeedback.test.ts` / `AgentLoopEngine.test.ts` 各有单测。审计时的复现命令现在输出正常 note，不再 `THROWS`。

### P1｜双通道只覆盖一半（→ **GUI/CLI 已接；IM 有意静默**）

审计时 `describeModelNote` 只认 `[reuse]`；`[write]` / `[parallel]` 的人永远看不到。现行：`[write]` / `[reuse]` 随 `ToolResult.notes` 到 GUI/CLI；`[parallel]` 单独发 `ModelNote` 事件；IM 按平台成本静默。三端不对等是有意降级，细节见 §8.3。

### P2｜译文层硬编码、静默降级、无 ADR（→ **注册表 + ADR 已补**）

现行 `ui/modelNoteLabel.ts` 的 `RENDERERS` 是 tag → 人话的唯一派发点；测试按 `MODEL_NOTE_TAGS` 断言每个域都有渲染器；i18n 中英各 10 个 `toolNote.*` key。边界定稿见 [ADR](adr-model-voice-dual-channel-2026-12.md)。注意：注册表是**运行期约定**（`Record<string, …>` 不编译期强制），靠测试兜底。

### P2｜通知靠「从文本里猜」而非结构化传递（→ **已止**）

`splitModelNotes`（`modelVoice.ts:168`，`@deprecated`）全仓只剩旧测试，无生产调用者。引擎只发结构（`ToolResult.notes` / `ModelNote`），reuse 事件正文用 `stripTrailingNoteLines` 去尾（**仅此一处**，见 §九 B4）；回放用 `stripTrailingModelNotes`，只去尾部、按白名单词法，正文中间同形行保留。

### P2｜`EngineEvent` 可见性靠约定，不靠类型（→ **事件级已类型化，消费端仍各自 switch**）

`shared/engineEventAudience.ts:17-38` 的 `Record<EngineEvent['type'], EventAudience>` 缺键即编译错误；但运行期只有 IM 渲染器调用 `isUserFacingEvent`（`renderer.ts:58`），GUI/CLI 仍靠各自的 switch。`BudgetWarning` 已从「契约 user 但无人接」改成 GUI 已接（§九 B5）。

### P2｜方言的微语法没有给模型的 grammar，也没有效果度量（→ **词表已锁；度量已落，grammar 仍未写**）

`next=independent-files:parallel-batch,large-file:append-chunks,edits:edit_file`、`if_split=pin-contract-then-batch-code_editor` 是自创紧凑语法，没有词法说明；测试锁的是**字符串形状**而非**模型是否照做**。现行 `shared/noteFollowThrough.ts` 按「投递后 3 次工具调用」计跟做，进 GUI 统计面板与 JSON/Markdown/CSV 导出；CLI/IM 不采集（§九 B9）。字段顺序/字段名：审计时头注释承诺与实际不符，现行逐域词表已对齐但**跨域伞式顺序仍不成立**（§九 B8）。

### P2｜三套语法并存，「所见即所得」按 surface 打折（→ **产品取舍，保留**）

`chart/map/paint` 在 CLI 是纯代码，靠 `formProjections.ts` / `cliDiagram.ts` 降级成 ASCII/清单；渠道按平台能力光栅化或文本投影。三端不等价是有意降级，产品承诺见 [ADR](adr-model-voice-dual-channel-2026-12.md)。

### P3｜「思考」直接给人看，这层没有分离（→ **已定调：对外过程**）

`chat.ts:5452` 默认展示 reasoning。§8.2 已定调：思考是对外过程，不是对内私语；`LLMChunk` 里与 content 物理隔离，不污染对外正文。

### P3｜提示词仍是结构化英文散文，不是形式化方言（→ **保留，按决策边界**）

不要靠加更多流程句解决；要优化就走「事实结构化 + 裁决归模型」。现状符合决策边界哲学。

### P3｜静默策略与过程清晰的张力（→ **保留**）

`chat.ts` 对 retry/failover 保持静默，窗口落在 15s 提示阈值附近时只看到 thinking 卡动画；这是按等待时长决定披露程度的产品取舍。

## 五、建议（优先级；状态已回写）

1. ✅ **修 P1 崩溃**：`pathFields` 编码 + `path_encoding`，补含空格路径单测（`f77f116`）。
2. ✅ **可见性契约化 + 通知结构化**：`EngineEvent` 事件级 `audience` 表 + `ToolResult.notes` / `ModelNote` 结构传递；GUI/CLI 正文零扫描（`5ae5368`）。CLI/IM 不采集跟做率是剩余口径差异。
3. ✅ **建单一方言注册表 + ADR**：`RENDERERS` 统一派发，未知 tag 出占位；边界定稿见 [ADR](adr-model-voice-dual-channel-2026-12.md)。注册表编译期不强制，靠覆盖测试。
4. ✅ **`write` / `parallel` 的人类侧策略**：升级为 GUI 折叠态摘要行 + CLI `↳ 人话` + `ModelNote` 旁注行；IM 静默（§8.3）。
5. ⚠️ **补效果度量**：GUI 侧已落（投递后 3 次工具调用），**CLI/IM 未采集**；grammar 本身仍未写。
6. ✅ **保持 prompt 缓存纪律不动**：DSL 没回常驻、fragment 顺序没动；对内效率下一步走结构化事实注入。

## 六、待用户定调（已定调，保留原始问题供追溯）

1. 思考过程：**已定调对外展示**（§8.2），不折算成方言。
2. `[write]` / `[parallel]`：**已定调升级为人类可见的人话事件**（GUI/CLI），IM 按平台成本静默。
3. 三端是否对等：**已定调不对等**，对等的是事件契约，不是每个 surface 的渲染量。
4. 施工顺序：**已定调先修 P1、再契约化、再注册表与度量**，实际顺序见 §八。

## 七、证据索引（行号按 `d494e50` + §九补强校正）

- 方言与译文：`src/shared/modelVoice.ts:2-33,36-83,94-116`（`parseModelNoteLine` / `parseNoteLineShape`）、`src/ui/modelNoteLabel.ts:82-113`、`src/shared/i18n.ts:1421-1430`（中）/ `2923-2932`（英）。
- 生产端：`src/shared/writeFeedback.ts:88-93,123-186`、`src/shared/parallelNudge.ts:38-56,101-117`、`src/shared/reuseNotes.ts:14-52`、`src/engine/AgentLoopEngine.ts:545-559,1492-1502,1698-1774,1813-1817,1891-1903`。
- 装配层：`src/shared/PromptAssembler.ts`、`src/shared/promptLayers.ts`、`docs/decision-boundary-2026-11.md`。
- 消费端：`src/ui/chat.ts:8048-8062`（BudgetWarning）、`8512-8529`（ModelNote）、`8531-8595`（ToolResult.notes）、`4387-4396`（`toolRowRenderText`）、`src/ui/toolRow.ts:786-796,1106-1114`、`src/cliRepl.ts:654-746`、`src/channels/renderer.ts:54-99`、`src/ui/store.ts:394-411`、`src/ui/transcriptProjection.ts:168-185,330-351`。
- 测试：`src/shared/__tests__/modelVoice.test.ts`（15 例）、`src/shared/__tests__/modelNoteVocabulary.test.ts`（5 例）、`src/shared/__tests__/noteFollowThrough.test.ts`（9 例）、`src/ui/__tests__/modelNoteLabel.test.ts`（8 例）、`src/ui/__tests__/toolRow.test.ts`、`src/ui/__tests__/store.test.ts`、`src/engine/__tests__/AgentLoopEngine.test.ts`。
- 冒烟：`scripts/gui-smoke-write.ts`、`package.json` 的 `smoke:gui-write`。
- 基线提交：`6372de0`（方言刀）、`05bf091`（摘要措辞收敛）；落地 `5ae5368` / `714b7d4` / `fc74c0f` / `d587b36` / `e7e0c95`；复核基线 `d494e50`。

## 八、复核与落地（2026-12-09；措辞按交叉复核收窄）

### 8.1 复核：审计时的问题现在到哪了

| 审计项 | 状态 | 落地证据（已收窄到实际范围） |
|---|---|---|
| P1 含空格路径崩溃 | 已修 | `writeFeedback.pathFields` percent 编码并附 `path_encoding=ws-percent`，单测「含空白的路径不抛错」；`f77f116` |
| P1 双通道只覆盖一半 | GUI/CLI 已接，IM 静默 | `[reuse]`/`[write]` 随 `ToolResult.notes` 到 GUI/CLI；`[parallel]` 单独发 `ModelNote` 事件（需 `noteBudget` 放行）；`ModelNote` 事件当前**只有 parallel**，`types.ts` 旧注释已修正 |
| P2 正文扫描误吞 | 已止 | 引擎只发结构；`splitModelNotes` `@deprecated` 且**无生产调用者，连回放也不用**；reuse 事件正文用 `stripTrailingNoteLines` 去尾（**仅 `AgentLoopEngine.ts:1769` 一处**）；回放走 `stripTrailingModelNotes` |
| P2 可见性靠约定 | 事件级已类型化 | `shared/engineEventAudience.ts` 的 `Record<EngineEvent['type'], EventAudience>` 缺键即编译错误；运行期只用 IM 的 `isUserFacingEvent`，GUI/CLI 仍各自 switch |
| P2 译文硬编码无注册表 | 已收口 | `ui/modelNoteLabel.ts` 的 `RENDERERS` 是 tag → 人话的唯一派发点；`LABELED_NOTE_TAGS` 按 `MODEL_NOTE_TAGS` 逐一断言；i18n 中英各 10 键 |
| P2 字段名/顺序与承诺不符 | 逐域已锁，伞式顺序不成立 | `modelVoice.ts:14-22` 逐域词表；`shared/__tests__/modelNoteVocabulary.test.ts` 按真实生产者比对 key 与顺序（reuse 四条、write 首次/重写/空白路径、parallel）；`cost` 只在首次 write 出现，重写没有 |
| 回放把方言漏给人 | 已修，且堵住绕过口 | `buildTranscriptToolExec` / `projectSessionEvents` / `toolRowRenderText` 三处落盘读侧统一走 `stripTrailingModelNotes`（只去尾部）；**已存 `toolExec.resultText` 也过一遍去尾**（§九 B3） |
| P3 效果度量 | GUI 已落 | `shared/noteFollowThrough.ts` + GUI 统计面板与 JSON/Markdown/CSV 导出；CLI/IM 不采集；引擎侧不记，接线在 GUI 消费端 |

### 8.2 两套语言的边界（定稿口径）

- **对内**：只有运行期事实说方言（`[tag] k=v · …`，值无空白，字段顺序见 `modelVoice.ts:18-22` 的逐域词表）。读者是模型、每轮重读，所以句子必须短且可枚举。
- **对外**：界面不显示方言原文。实现靠三道闸：引擎发结构而非正文扫描、事件/回放正文尾部按 `note.raw` 或白名单词法去尾、GUI/CLI 只按结构翻人话。**限定**：`stripTrailingModelNotes` 只去**尾部**的白名单同形行，正文中间同形行按设计保留；`stripTrailingNoteLines` 按精确 `raw` 匹配。
- **提示词不是方言**：system 稳定区 / L1 契约 / DSL 闸门给模型的是判据而非事实，保持英文散文，不加流程句（决策边界）。
- **思考是对外过程**，不是对内私语：默认展示，不折算成方言。它在 `LLMChunk` 里已与 content 物理隔离，不会污染对外正文。
- **未知 tag 的两条路径**：结构化 `ModelNote` 与字符串原文都出 `ⓘ 系统提示（{tag}，详情省略）`（§九 B6）；字符串路径不再静默返回空串。

### 8.3 渲染矩阵（事件 × surface；按交叉复核校正）

| 事件 | GUI | CLI | IM |
|---|---|---|---|
| TokenDelta / ReasoningDelta | 流式正文 / thinking 卡 | 流式 / 原地重绘 | 文本流 / 不展示 |
| ToolStarted | 工具卡 | 无 case（`🔧 tool` 行由 `ToolResult` case 打印） | `正在调用 X…` |
| ToolResult 正文 | 工具卡 | 只打失败原因 | 静默（清空进度行） |
| ToolResult.notes（reuse / write） | 摘要行人话（折叠态可见） | `↳ 人话` | 静默 |
| ModelNote（parallel） | 独立旁注行 | 一行 dim | 静默 |
| BudgetWarning | **状态气泡（已接，§九 B5）** | 未接 | 静默 |
| TransportStatus / StreamResuming / SubagentActivity | 已接（重连 / 续跑 / 子代理轨道） | 未接 | 静默 |
| Error | 已接 | 已接 | `kind:'error'` 终态 |
| SteerInjected / TurnCheckpoint | 不渲染（观测 / 落盘） | 未接 | 静默（audience=internal 早退） |
| StateChange / FailurePolicyDecision / ContextCompactRetry | 不显示事件正文；驱动 thinking 卡阶段 / 重试 / 压缩文案 | 未接 | 静默 |
| YieldControl | 仅更新回合计数 | 未接 | 静默 |

三端不追求对等：平台能力不同，降级是有意的；对等的是**事件契约**——同一结构，谁愿意渲染都能渲染，不需要新通道层。事件级 `audience` 表见 `src/shared/engineEventAudience.ts`。

### 8.4 施工顺序（本轮已落）

1. 修崩溃：值来自不可控输入时先编码，`path_encoding` 显式声明，不静默改写。
2. 生产端产出结构：`buildModelNote` → `ToolResult.notes` / `ModelNote`；`messages` 仍收原文（模型照旧读同一行）。
3. 消费端零扫描：GUI/CLI 按结构渲染；IM 先用 `isUserFacingEvent` 裁决。
4. 译文单一派发点 + 覆盖测试（白名单新增 tag 不补译文，测试先红）。
5. 回放读侧去方言：snapshot / 事件日志 / 工具行留底三个入口统一收口，已存结果也去尾（§九 B3）。
6. 本文 §八/§九 + `docs/README.md` 状态行 + [ADR](adr-model-voice-dual-channel-2026-12.md)。

### 8.5 未落项（明确挂账）

- **效果度量覆盖面**：GUI 已落；CLI / IM 不采集，窗口口径（3 次工具调用）没有实测基线。
- **grammar 本身**：`next=` / `if_split=` 的紧凑语法没有写给模型的词法说明；按决策边界不补英文流程句，留给「事实结构化」单独立项。
- **`ModelNote.audience='model'`**：预留字段，当前无生产者（§九 B1）。
- **IM 过程可见**：当前按平台消息成本取舍保持静默；若产品要，消费 `ModelNote` 即可。
- **提示词结构化**（P3）：按决策边界不加流程句。

## 九、交叉复核后的补强（2026-12-09）

两份审计（首轮 + 独立交叉）逐条比对代码后，对「文档说得比实现满」和「实现确有缺口」分别做了处理。下表是最终状态。

| 编号 | 交叉审计发现 | 处理 | 证据 |
|---|---|---|---|
| B1 | `NoteAudience` 是无生产者的防御字段：所有 `buildModelNote` 用默认 `'user'`，引擎不读 audience | **文档降级 + 计数守卫**：`types.ts` 注释改为「预留字段，当前唯一 ModelNote 生产者是 parallel」；GUI 的 `delivered` 先看 `audience !== 'model'`；**仍无 `'model'` 生产者，挂账** | `types.ts:904-908`、`chat.ts:8517,8722` |
| B2 | `takeBuildParallelNudgeNote()` 在 `noteBudget` 判断前读清，被节流时模型和界面都收不到 | **已修**：先 `instructionNote()`，非空才读结构并发 `ModelNote`；补事件断言 | `AgentLoopEngine.ts:1891-1904`、`AgentLoopEngine.test.ts` |
| B3 | 回放三入口让已存 `toolExec.resultText` 优先，旧档可绕过去尾 | **已修**：已存值同样过 `stripTrailingModelNotes`；`projectSessionEvents` 复用 `buildTranscriptToolExec` 单一收口 | `store.ts:394-411`、`transcriptProjection.ts:168-185,330-351`、`store.test.ts` |
| B4 | write 的 `ToolResult.notes` 事件侧无引擎测试（只锁了 messages 原文） | **已补**：断言事件 notes 的 tag/字段与正文无方言原文 | `AgentLoopEngine.test.ts` |
| B5 | `BudgetWarning` 契约标 `'user'` 但 GUI 无 case，文档误写「内部」 | **已修**：GUI 接状态气泡（中英 i18n）；矩阵改正；CLI/IM 仍静默 | `chat.ts:8048-8062`、`i18n.ts:1264-1265,2769-2770` |
| B6 | 字符串路径的未知 tag 被 `parseModelNoteLine` 白名单挡掉，`describeModelNote` 静默返回 `''` | **已修**：新增 `parseNoteLineShape` 只认形状，字符串路径兜底出 `UNKNOWN` | `modelVoice.ts:100-117`、`modelNoteLabel.ts:19,102-117`、`modelVoice.test.ts`、`modelNoteLabel.test.ts` |
| B7 | GUI 冒烟「无方言泄漏」只扫 AX `texts`，不扫 `controls`；`noteLabelSeen` 非硬断言 | **已修脚本**：`texts + controls` 合并扫，`noteLabelSeen` 进 `ok`；**真机未跑**（需 macOS 前台 + AX/屏幕录制权限） | `scripts/gui-smoke-write.ts` |
| B8 | 词表头注释的跨域伞式顺序与实际不符（reuse 的 `reason` 在 `scope` 前；rewrite 无 `cost`） | **文档收窄**：§8.1 改成「逐域已锁，伞式顺序不成立」；代码头注释已是逐域词表，未再改代码 | `modelVoice.ts:14-22` |
| B9 | 文档数字/行号/旧代码块过时（测试 8/3 实为 14/8，B6 补例后现为 15/8；`splitModelNotes` 片段已退役、i18n 行号漂移） | **本文已全量校正**（§三、§七、§2.1） | 本文件 |
| B10 | §五建议 #3 的 ADR 未落 | **已补**：新建 `docs/adr-model-voice-dual-channel-2026-12.md`，`docs/README.md` 加索引 | 两份文档 |
| B11 | ADR 渲染矩阵把 `StateChange` / `FailurePolicyDecision` / `ContextCompactRetry` / `YieldControl` 与纯内部事件并列为「不渲染」，与 GUI 实际驱动 thinking 卡阶段、重试/压缩文案及回合计数冲突；决策 4 的 `audience` 语义也未说清「内容可见性 vs 消费权」 | **文档修正**：矩阵按「事件正文」与「状态信号」拆行；决策 4 明确 `audience` 只管内容可见性、不管消费权；基线锚补 `6fb59e0`；`engineEventAudience` 注释同步收窄 | 本文 §8.3、ADR 决策 4 与矩阵、`engineEventAudience.ts:14` |

## 十、当前状态总表（一句话版）

- **已完成**：崩溃修复、结构通知与事件可见性表、译文注册表 + ADR、回放去尾（含已存结果）、跟做率面板/导出、GUI/CLI/IM 渲染矩阵、`BudgetWarning` GUI 接线、字符串未知 tag 兜底、GUI 冒烟硬断言收紧。
- **已定调的产品取舍**：三端不对等、思考对外、IM 过程静默、提示词保持英文散文。
- **仍挂账**：`audience='model'` 无生产者；效果度量未覆盖 CLI/IM；`next=` / `if_split=` 无 grammar；GUI 冒烟真机回归未跑；`PURE_TURN_NOTE_GAP` 等阈值无实测基线。

验证（本轮）：`bun run typecheck`、`bun run lint:conventions` 通过；12 个相关文件 477 pass / 0 fail；全量 `bun test` 6275 pass / 4 skip / 9 fail——9 例全是 `src/harness/__tests__/Harness.test.ts` 在满负载下的 5s 超时（单跑该文件 65 pass / 0 fail），与本次改动无关；空格路径复现不抛；rewrite note 实测无 `cost` 字段；GUI 冒烟脚本仅静态核查，真机未跑；未改动生成物 `src/shared/defaultAgentsMd.ts` 与 `src-tauri/AGENTS.md`。
