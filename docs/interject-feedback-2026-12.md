# 插话回显时序与连续提交承接（2026-12-22）

> 状态：已定稿并落地（2026-12-22，基线 `6f43759`）。
> 关系：插话语义权威仍是 [`interjection-inline-sideline.md`](interjection-inline-sideline.md)（三值分流、并线/另线、收执纪律、队列语义）。本文只改**呈现时序**与**宿主接收节奏**，不动裁决、分流、优先级与停止语义。

## 一、问题

用户提出两点体验缺口：

1. **插话提交后到气泡上屏之间有一段「没反应」的窗口。** 输入框已经清空，对话区却没有自己的话，用户会怀疑没提交成功。
2. **连续提交多条插话时，后一条会被吞掉。** 第一条还在处理时按回车，第二条既不回显也没有提示。

这两点都不是裁决逻辑的问题，而是回显时机与宿主接收闸门的问题。

## 二、现状事实（施工前）

### 2.1 回显发生在裁决之后

`interjectOrchestrator.ts` 的 `classifyAndApply()` 先 `await decider.decide(...)`（LLM 裁决，秒级），各臂随后才调用 `echoUserBubble()`（`interjectOrchestrator.ts:217` 定义，`:278` 起各臂调用；宿主投影在 `chat.ts:2440` 的 `echoUser`）。裁决期间对话区没有任何东西。

这与插话权威文档的既定口径不符——`interjection-inline-sideline.md` 细化 3 写的是「插话到达回显气泡立刻出现」，实现只是没做到。

### 2.2 宿主闸门覆盖了整个裁决期

`main.ts:2063` 置 `interjectPreparing = true`，`main.ts:2085` 的 `finally` 才清。中间包着 `await chat.interject(...)`（`main.ts:2073`），而 `chat.interject` 会等到裁决完成才返回。于是第二条插话被 `main.ts:2057` 的 `!interjectPreparing` 挡住，且 `main.ts:2049` 已经 `preventDefault()`——回车被吃掉，文字留在框里，界面像卡住。

`interjectPreparing` 的本意只是防「连续回车把同一批粘贴芯片重复提交两次」（`main.ts:352` 注释），不需要覆盖裁决期。

### 2.3 呼吸点会被别的插话误摘

`chat.ts:3900` 的 `settleInterjectEchoPending()` 是「全清」：任意一条插话的 `settleAck()`（`chat.ts:3921`）都会把所有在飞插话的 `.interject-pending` 摘掉。连发多条时，第一条落定会让后面还在裁决/等待的气泡一起失去等待信号。

### 2.4 排期分支会重复画气泡

`chat.ts:4478` 的 `deferTimedInsert` 自己 `addBubble('user', ...)`。回显提前后，若不复用已有回显，会出现两条用户气泡。

## 三、设计决策

### D1 提交即回显，且只回显一次

`interject()` 在 `isStreaming()` 复核之后、进入串行裁决链之前就调用一次回显，并把 `echoUserBubble` 改成幂等：各臂原有的调用保留，但只生效第一次。

- 用户话在提交当拍就上屏，呼吸点自然覆盖裁决与排队窗口；连发多条时第二条也无需等第一条判定完；
- 不需要新动画、新状态行，符合呈现层契约「回显气泡是插话确认的唯一形态」；
- 非 GUI 入口（远程遥控 `remoteBridgeClient.ts:166`、后续通道）自动受益。

判定链跑到时若回合已经结束（`!isStreaming()`），先 `retractEcho(ack)` 撤掉预回显再走 `send()`，避免同一条用户话出现两条气泡。

### D2 宿主用接收链替代布尔闸

`main.ts` 把 `interjectPreparing` 换成一条只串行「附件装配 + 清芯片」的 Promise 链：

- 每次回车都立刻清空输入框并拍下本条文本，不丢弃；
- 链内完成 `prepareOutgoingMessage` → `pasteChips.clear()` → 排期判断 → 调用 `chat.interject`（不 await 裁决，裁决由编排器自己的 `chain` 串行）；
- 这样连续回车按提交顺序逐条进入编排器，回显顺序等于提交顺序；芯片的「同一批只提交一次」保护仍然成立（装配串行）。

不引入宿主侧任务队列：编排器已有 `chain` 串行裁决、`RoundClosePlane` 按优先级排队，宿主再排一层会重复。

### D3 呼吸点逐条摘

`settleAck` 只摘自己 `ack.echo` 的 `.interject-pending`，并从 `interjectPendingEchoes` 里移除这一条；`settleInterjectEchoPending()` 的全清语义保留给主线边界、回合终态与错误兜底。

连发多条时，先落定的那条不会误摘后面还在等待的气泡；主线进展仍按既有契约统一摘点。

### D4 排期与退场认领已有回显

- `deferTimedInsert` 接收 `ack`，有回显就复用，不再新画用户气泡；
- `discardAckRow` 只撤收执占位，不再清掉 `echo` 引用（用户原话气泡是有效记录）；
- `!isStreaming()` 分支在回显之前，因此不需要撤气泡；`send()` 会正常渲染。

### D5 不做的事

- **不加「处理中…」动画/状态行**：呈现层契约已退役这一族；呼吸点足够。
- **不加队列卡/计数角标**：`chat.ts:4467` 已退役机制队列卡，回显气泡本身就是队列记录。
- **不新建逐条状态机**：`ack` 天然是每条插话一个，逐条摘点即可。
- **不改裁决、分流、优先级、停止语义**：`interjectOrchestrator` 的判定序与 `roundClosePlane` 的队列行为保持原样。

## 四、施工落点

| 文件 | 改动 |
|---|---|
| `src/coding-agent/interjectOrchestrator.ts` | 回显提前到裁决链与 `decide()` 之前；`echoUserBubble` 幂等；非流态撤预回显（`retractEcho`）；`deferTimedInsert` 透传 `ack` |
| `src/ui/chat.ts` | `echoUser` 幂等（已有回显不重画）；`retractEcho` 撤预回显；`settleAck` 逐条摘点；`discardAckRow` 保留回显；`deferTimedInsert` 认领回显 |
| `src/ui/main.ts` | `interjectPreparing` 布尔闸改为接收链；连续回车不再丢弃；失败回填草稿逻辑保留 |
| `src/cliHarness.ts` / 测试桩 | `deferTimedInsert` 新签名对齐 |
| `src/coding-agent/__tests__/interjectOrchestrator.test.ts` | 新增「回显先于裁决」「多条各回显一次」用例 |
| `src/ui/__tests__/chat.test.ts` | 更新回显/摘点/退场源码锁与行为断言 |

## 五、验收

1. `bun run typecheck` 通过。
2. 定向测试：`bun test src/coding-agent/__tests__/interjectOrchestrator.test.ts`、`bun test src/ui/__tests__/chat.test.ts`、`bun test src/coding-agent/__tests__/roundClosePlane.test.ts`。
3. 行为断言：
   - 回显调用发生在裁决链与 `decide` 之前；连发两条时第二条在第一条裁决完成前已回显；
   - 一次插话只回显一次（各臂不重复）；
   - 判定链跑到时回合已结束：先撤预回显再走 `send`，只剩一条用户气泡；
   - 连续两条插话按提交顺序回显，第二条不被丢弃；
   - `settleAck` 只摘自己那条的点；
   - 排期插话只有一条用户气泡。
4. 真机复验（GUI）：流式中连发 3 条插话，观察三条气泡依次立刻出现、呼吸点各自存在、主线进展后统一收敛；带图片插话时确认芯片不重复提交。

## 六、已知边界

- **附件装配窗口内新粘贴的芯片**：接收链串行装配，窗口内粘贴的芯片会归入正在装配的那一条。窗口通常只有毫秒级（文本）；图片/大文件可能更长，若真机出现归属错误再补芯片快照。
- **超长文本转附件**：回显在装配完成后发生，显示的是「已附加长文本文件：…」而不是原文，与现有行为一致。
- **`new_task` 排队期间的呼吸点**：按既有契约随主线进展摘点，不单独表示「还在队列里」；若后续真机觉得需要区分，再另开一刀加静态排队标记，不在本文范围。
