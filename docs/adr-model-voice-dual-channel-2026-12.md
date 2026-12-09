# ADR：对内方言 / 对外人话的双通道边界

> 状态：**生效（2026-12-09）**。实现基线 `d494e50`；同日交叉复核后的补强落在 `6fb59e0`，可见性语义与渲染矩阵的修正落在 `cc6c2ed8`（只动注释与文档），明细见 [双通道审计 §九](model-voice-dual-channel-audit-2026-12.md)。
> 边界外沿补充（2026-12-09，`8fa01f0d`）：语言指令（`languageDirective`）是**提示词接线**问题、不改变本文的词表与可见性边界，但与「思考口径」同源——指令自 11-06 起未进请求的根因、覆盖范围与真机数据记在 [语言指令接线](language-directive-wiring-2026-12.md)。
> 本文是边界定稿，不是功能清单；现状与本文冲突时以代码为准。

## 背景

用户要求「对内用大模型能听懂的方言（效率、准确、无歧义），对外用人类看得懂的话（所见即所得、过程清晰）」。审计发现系统里并存四套「类方言」：运行期通知 `[tag] k=v`、提示词 fragment / 闸门、围栏 DSL 与呈现标记、`internal:true` 消息标记。它们没有共享词表、解析器、可见性契约或呈现矩阵。

## 决策

1. **方言只装运行期事实。** 形状 `[tag] k=v · k=v`，一行、值无空白、tag 走白名单 `{reuse, write, parallel}`。读者是模型、每轮重读，所以句子必须短且可枚举。字段命名/顺序以 `src/shared/modelVoice.ts:18-22` 的**逐域词表**为准；不存在跨所有域统一的字段顺序。
2. **人格、语气、做事方式不进方言。** 它们仍在提示词层，保持英文散文与判据式表达；不新增流程句、不把方言写成更啰嗦的说明书（见 [decision-boundary-2026-11](decision-boundary-2026-11.md)）。
3. **界面永不显示方言原文。** 引擎以结构（`ToolResult.notes` / `ModelNote`）传递通知，正文不裸吐；事件正文与回放正文只在**尾部**按 `note.raw` 或白名单词法去尾，正文中间同形行按真实输出保留。GUI/CLI 按结构翻人话；未知 tag 给 `ⓘ 系统提示（tag，详情省略）`，不静默丢弃。
4. **可见性分两级。** 事件级用 `engineEventAudience.ts` 的 `Record<EngineEvent['type'], EventAudience>`（缺键编译报错）；通知级用 `ModelNote.audience`。`audience` 管的是「这条事件本身是不是给人读的内容」，不是「界面能不能消费它」：`internal` 事件（`StateChange` / `FailurePolicyDecision` / `ContextCompactRetry` 等）可以被 GUI 用来驱动 thinking 卡阶段或状态文案，但不得作为正文渲染。通知级 `ModelNote.audience` 目前是预留字段（无 `'model'` 生产者），但界面与跟做率计数都必须先读它，防止未来纯模型私语被算成一次投递。
5. **思考是对外过程。** 默认展示，不折算成方言；`LLMChunk` 里 reasoning 与 content 物理隔离，不污染对外正文。
6. **三端不对等是有意降级。** 契约对等，渲染量不对等：GUI 富渲染、CLI `↳ 人话`、IM 按平台消息成本静默。产品承诺的不是"三端看到一样的"，而是"同一结构，谁愿意渲染都能渲染，不需要新通道层"。
7. **提示词缓存不变量是硬约束。** 不带细则的 system prompt 必须是带细则版本的逐字前缀（`chart.startsWith(chat)`、`paint.startsWith(chat)`）；DSL 不得改回常驻或移到中部。

## 渲染矩阵（摘要）

| 类别 | GUI | CLI | IM |
|---|---|---|---|
| 工具结果正文 | 工具卡 | 只打失败原因 | 静默 |
| `ToolResult.notes`（reuse / write） | 折叠态摘要行人话 | `↳ 人话` | 静默 |
| `ModelNote`（parallel） | 独立旁注行 | 一行 dim | 静默 |
| `BudgetWarning` | 状态气泡 | 未接 | 静默 |
| `TransportStatus` / `StreamResuming` / `SubagentActivity` | 已接 | 未接 | 静默 |
| `SteerInjected` / `TurnCheckpoint` | 不渲染（观测 / 落盘） | 未接 | 静默（audience 早退） |
| `StateChange` / `FailurePolicyDecision` / `ContextCompactRetry` | 不显示事件正文；驱动 thinking 卡阶段 / 重试 / 压缩文案 | 未接 | 静默 |
| `YieldControl` | 仅更新回合计数 | 未接 | 静默 |

## 后果与已知缺口

- 维护成本：新增一个通知域要同时改 `modelVoice.ts` 词表、`writeFeedback` / `parallelNudge` 等生产者、`modelNoteLabel.ts` 的 `RENDERERS`、i18n 中英两份、词表测试与注册表覆盖测试。后者靠测试兜底：注册表类型是 `Record<string, …>`，**不编译期强制覆盖**。
- 正文扫描已退役，但回放路径仍需按词法尾部去尾以清洗旧档；已存 `toolExec.resultText` 也必须过同一道闸。
- `next=` / `if_split=` 是自创紧凑语法，没有给模型的词法说明；按决策 2 不补英文流程句，效果只由跟做率统计观察（GUI 侧，窗口 3 次工具调用）。
- `ModelNote.audience='model'` 与 CLI/IM 的效果度量覆盖仍是挂账项；IM 过程可见要等产品定调。

## 被否决的方案

- **把方言写进 system prompt 让模型"学着说人话"**：读者分离靠注释与劝告，无法机械保证；否决。
- **新增一层通道 md 方言来统一三端**：[remote-session-control-2026-11.md](remote-session-control-2026-11.md):174 已明确否决；事件契约 + 各端降级器足够。
- **按 tag 全文扫描正文猜通知**（旧 `splitModelNotes`）：真实工具输出可能恰好同形，会把用户内容静默吞掉；改为结构传递 + 仅尾部按精确 `raw` 去尾。
- **把 DSL 改回常驻以简化装配**：打破前缀缓存不变量；否决。
- **把重试/切路等传输层动作全部上屏**：按等待时长决定披露程度，短窗口静默；已定为产品取舍。

## 证据索引

- 方言词表与解析：`src/shared/modelVoice.ts`
- 译文派发：`src/ui/modelNoteLabel.ts`、`src/shared/i18n.ts`（`toolNote.*`）
- 生产端：`src/shared/writeFeedback.ts`、`src/shared/parallelNudge.ts`、`src/shared/reuseNotes.ts`
- 事件契约与可见性：`src/shared/types.ts`、`src/shared/engineEventAudience.ts`
- 消费端：`src/ui/chat.ts`、`src/ui/toolRow.ts`、`src/cliRepl.ts`、`src/channels/renderer.ts`
- 回放去尾：`src/ui/store.ts`、`src/ui/transcriptProjection.ts`
- 度量：`src/shared/noteFollowThrough.ts`、`src/ui/main.ts`
- 审计全过程：[model-voice-dual-channel-audit-2026-12.md](model-voice-dual-channel-audit-2026-12.md)
