> **已过时 · 已归档（2026-12-15）**：2026-12-06 诊断记录，相关机制已改并由 12-11 对标审视接续，保留作判例。本文不再代表当前实现，不作施工依据；以代码与 [docs/README.md](../README.md) 为准。

# 过度思考与低效循环：appwall 真机诊断（2026-12-06）

状态：已定位，机制与提示词已改；真机 A/B 复测待新构建。基线会话
`session_1796517141631_1`（工作区 `~/work/walltest`，模型 `deepseek-v4-flash`，
pure 4.12.1）。

## 1. 任务与基线

任务：读 `/Users/ericever/Documents/appwall.md`（13.5KB 单行规格），从零构建
「应用墙」Tauri 应用。观察方式：GUI 驱动 + `events.jsonl` / `messages.jsonl` /
`turn.journal.jsonl` / `stats.json` / `agent_activities.json` 旁路读取。

观察时（约 28 分钟、仍在运行）的累计值：

| 指标 | 实测 |
| --- | --- |
| 模型轮次 `turns` | 127 |
| 压缩 `compactions` | 7 |
| shell 命令 | 50 |
| 当前 journal reasoning / 正文 | 94,282 / 2,851 字符（≈33:1） |
| 单轮流式 reasoning 峰值 | 51,752 字符 |
| 已派生子 agent | 3（1 个 bash_executor 133s、1 个 code_editor 310s、1 个 code_editor >9min 仍在跑） |

## 2. 看到的失败面（每条都有日志证据）

### 2.1 过度思考与「自问自答」循环

- 单轮 reasoning 峰值 5.1 万字符；整回合各流合计约 27 万字符，正文只有约
  1.3 千字符。
- 45K 字符的一段 reasoning 里 `Let me` 出现 107 次：大量「Let me check… /
  Let me verify… / Actually…」式自检，且检查对象是工具结果里已经存在的事实。
- 结果：输出 token 与延迟被思考吃掉，真正写文件的轮次反而少。

### 2.2 上下文被自己撑爆 → 压缩 → 重读

- 同一 user 回合内 7 次 compaction。压缩后模型重新 `read_file` / `code_search`
  同一批文件，再推理一遍，形成「写正文 → 撑爆 → 压缩 → 重读 → 再想」的回路。
- 主线在单回合里直写 14 个整文件、约 39KB 正文，这些内容之后每一轮都重发。

### 2.3 并行提醒在同一回合重复注入

- 同一回合的转录里出现 3 条 `Main-thread write volume this turn: 10/12/14 …`
  内部消息，每条约 1KB。
- 根因：`takeBuildParallelNudge()` 读即清，但引擎在每个工具配平点都会 pull；
  下一次 `recordMainThreadWriteBytes` 又以新的累计数字重新落一条。设计注释写
  的是「单回合至多一条」，实际是「每个配平点至多一条」。
- 模型连续看到三条近似重复的指令，既没更快拆，也白白多付三份上下文。

### 2.4 跨模块契约错，编译一次性暴露 4 个错

子 agent 的 `cargo check` 报告（原文）：

- `src/lib.rs:11` `use model::{WallEnvelope, ScanOutcome}`，`ScanOutcome` 实际在
  `scan.rs`；
- `scan.rs:259` 调用不存在的 `crate::icons_bundle_executable`；
- `store.rs:65,68` 调用不存在的 `Candidate::id()` 与 `AppEntry::from_candidate()`。

成因：主线按模块顺序直写，没有在「下一组文件依赖上一组」的边界先编译；
GUI 侧 `write_file/edit_file` 也没有 CLI 的写后诊断，错误要等一个
`bash_executor` 子 agent 跑完整 `cargo check` 才出现。

### 2.5 管道把编译失败的退出码洗成 0

子 agent 执行的是 `cargo check --message-format short 2>&1 | tail -40`，管道
退出码是 `tail` 的 0；它自己在报告里补了一句「退出码被 tail 的 0 掩盖了」。
若模型没有这句自觉，4 个编译错误会被当成通过。

### 2.6 修复轮把每条工具结果都刷成一行状态（用户当场报「太难看」）

交付修复轮 `runDeliveryFixRound` 每收到一个 `ToolResult` 就
`addStatusBubble(\`修复工具 X：已完成\`)`。一次修复里连续出现 13 条
「修复工具 execute_command：已完成」，中间夹几条 read_file，整屏都是同一句。
信息量是 0，噪音占满可见区域。

### 2.7 重复读与过度验收

- `read_file` 已返回完整规格后，又用 `wc -l -c`、`tail -c`、`grep -o` 把同一
  文件读了两遍，并花 reasoning 讨论「文件只有一行、§6/§7 不存在」。
- 样式/截图阶段对 1px 对齐、wobble 动画、hover 过渡反复起 headless Chrome
  校验 8 次以上；成品早在验收前就已生成。

## 3. 已落地的修改

1. **回合级并行提醒**（`src/shared/parallelNudge.ts`）
   `beginParallelNudgeTurn()` 在每次 run 建 tracker 时清场；`take` 标记本回合已
   送达，之后的记账不再重落处方。同一回合无论 pull 多少次，只有一条。
2. **思考体量反馈**（新增 `src/shared/reasoningNudge.ts` + 引擎接线）
   单轮 reasoning ≥ 12,000 字符时记一条体量事实，在下一个工具配平点以
   internal user 消息送达，每回合至多一次。只给成本信号，不替模型决定想多少。
3. **常驻执行纪律**（`src/shared/promptLayers.ts` L0）
   - 下一步动作和验证都清楚时停止思考；不重推工具结果已给出的事实，不为确认
     一次成功的读写再跑命令；
   - 管道退出码属于最后一段，`tail/grep` 后必须 pipefail / PIPESTATUS，或明说
     检查不确定；
   - 在「会被下游依赖」的模块组边界先 build/typecheck，再写下一组。
4. **工具面同步**（`src/shared/toolDefs.ts`）
   `execute_command` 描述补管道退出码纪律；`read_file` 描述明确「返回内容即
   权威，不要再用 shell wc/grep/tail 复核同一文件」。
5. **修复轮状态收成一条**（`src/ui/chat.ts`）
   修复阶段只维护一条 `fixStageBubble`：成功工具按名字折成计数
   （`已执行 N 个工具（execute_command ×9、read_file ×3）…`），失败才单独
   起一行；阶段结束收成「已完成 / 未完成（N 个工具调用）」。同一屏不再出现
   多条同文状态行。

## 4. 首轮复测（修复版，未含最后的 UI 修复）

干净工作区 `~/work/wall2`、同一任务，会话 `session_1796521486484_2`。跑到
135 轮、14 次 compaction、50 条命令、20 个整文件写入时被手动停止（用户看到
旧构建的刷屏），未产出最终包，因此只作机制验证：

| 指标 | 基线（旧版） | 复测（修复版） |
| --- | --- | --- |
| 同回合并行提醒条数 | 3 | **1** |
| 同回合思考体量提醒 | 无 | **1** |
| 写 13 个文件时的注入 | 2 条 | **1 条** |
| 到 135 轮耗时 | ~28 min | ~27 min |
| 同轮 compaction | 7（143 轮） | 14（135 轮） |

并行提醒与思考提醒的「每回合至多一次」成立。Compaction 次数反而更高，说明
当前压缩触发与内部注入的因果关系还没查清——这是下一刀，不能把「注入变少」
当成整体效率已提升。复测因 UI 刷屏中止，完整 A/B 待新构建重跑。

## 5. 复测中的 app 崩溃（上游 wry，阻断长跑）

两次长跑都在无操作/流式间隙被 SIGABRT 打死，崩溃报告栈一致：

```
wry::wkwebview::class::url_scheme_handler::start_task
WebKit::WebURLSchemeHandlerCocoa::platformStartTask
core::panicking::panic_cannot_unwind → abort()
```

这是 wry 的已知缺陷 [tauri-apps/wry#1822](https://github.com/tauri-apps/wry/issues/1822)
（另一个表现是 #1775 的卡死）：自定义协议响应在 `WKURLSchemeTask` 已被 WebKit
停止之后才送达，ObjC 异常穿到 Rust 的 nounwind 边界，进程直接 abort。崩溃发生在
主线程，与模型/会话逻辑无关；本仓 wry 0.57.4 仍在受影响范围（#1822 里 0.57.1/
0.57.3 复现）。当前修复只有 PR #1856（未合并），需要把响应整段 dispatch 回主队列。
在拿到修复前，长会话可能随机退出；这也是两次 A/B 都没跑完的直接原因之一。

处置（2026-12-06）：按 #1856 打了补丁——`src-tauri/vendor/wry` 固定 wry 0.57.4
并加入 `dispatch2`，响应整段回主队列；`src-tauri/Cargo.toml` 用
`[patch.crates-io]` 指向该副本。`cargo check` 通过，已重新构建安装。
是否真止住崩溃，要以一次完整长跑为准（本次尚未跑完）。

## 6. 复测口径

新构建后在同一任务、新空工作区复跑，比较：

- 单轮 reasoning 峰值与 reasoning/正文比；
- 同一回合的 `compactions`；
- `Main-thread write volume` 注入条数（目标：≤1）；
- `Reasoning volume this round` 注入条数（目标：≤1）；
- 首次编译失败的跨模块错误数；
- 到「可运行产物」的 wall time 与轮次。

任何一项没有改善，按 `turn.journal.jsonl` 的原文定位是哪一层没生效，不把
「已改代码」当成「已改善」。
