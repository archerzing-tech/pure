# 引擎 Worker 验收清单（可测）

> 状态：验收口径草案（2026-11-30）。施工方案见 [`engine-worker-migration.md`](engine-worker-migration.md)，本文只管「怎么证明它成立」。
> 前提：先把 P0 持久化落完（见 [`parallel-window-utilization-2026-11.md`](archive/parallel-window-utilization-2026-11.md) 与 `save_session_agent_activities` sidecar）。否则 Worker 只是把 O(N) 序列化搬到桥的另一头。

## 0. 统一夹具

| 项 | 取值 |
|---|---|
| 应用 | Windows release 包（WebView2），远程调试端口启动 |
| 会话 | 10MB 级 fixture：`bun run verify:gui-perf -- --fixture-mb 10 --prompt "..."` 自动生成与清理；`--keep-fixture` 保留现场 |
| 负载 | 4 支 `code_editor` 同批委派（`--fanout 4`），另跑一轮收尾期 |
| 对照 | 同一夹具、同一负载下的主线程版本读数（改造前基线必须留档） |
| 采样 | `verify:gui-perf`（CDP：rAF、16ms 定时器漂移、longtask、`Performance.getMetrics`）；Worker 消息另从 `postMessage` 计数钩子取 |

读数一律带三项：p50 / p95 / max，样本量写进报告。单次结果不作为结论，至少连跑 3 次取中位数。

## 1. 主线程长任务

| 判据 | 阈值 | 怎么测 |
|---|---|---|
| longtask 数量（fanout 段，4 支 × 120s） | 0 个 > 100ms；≤ 2 个 > 50ms | `verify:gui-perf` 的 `fanout.longTasks` / `longTaskMax` |
| 最长单个任务 | ≤ 100ms | `fanout.longTaskMax` |
| 事件循环漂移 | p99 ≤ 20ms，max ≤ 80ms | `fanout.driftP99` / `driftMax` |
| 引擎脚本占比 | 主线程 `ScriptDuration` 不随委派数增长（4 支 vs 1 支的差值 ≤ 20%） | `Performance.getMetrics` 前后差值；`verify:gui-perf --assert` 只守前三条 |

不达标时先看 profile：若长任务仍落在 `JSON.stringify` / 快照重建，说明持久化没落完，不是 Worker 的问题。

## 2. postMessage 帧预算

| 判据 | 阈值 | 怎么测 |
|---|---|---|
| Worker→主线程 `project` 消息 | ≤ 1 条/帧/流（16ms 窗口） | 主线程包装 `worker.onmessage`，按 16ms 桶计数 |
| 单帧载荷 | ≤ 64KB（`preview` 可合并；`project` 不可丢） | 记录 `event.data` 的 `JSON.stringify` 长度分布 |
| 背压 | 未 ack 的 `preview` 只保留最后一帧 | 主线程延迟 ack 5s，检查 Worker 侧缓冲不增长 |
| 大载荷 | `TurnCheckpoint` / 工具结果 > 1MB 时只传摘要或走 Rust | 单条消息长度 + 主线程克隆耗时（`structuredClone` 前后 `performance.now()`） |

## 3. 崩溃与恢复

| 判据 | 通过条件 | 怎么测 |
|---|---|---|
| Worker 崩溃隔离 | 主线程捕获 `onerror` / `onmessageerror`，落台账，不白屏 | 主动 `terminate()` 后 UI 仍可操作 |
| 恢复一次 | 从 `events.jsonl` + 快照重建，最后一条已 flush 的增量在 | 强杀前后对比 `events.jsonl` 尾行 ts 与 UI 转录尾部 |
| 允许丢失的窗口 | 未 flush 的最后一拍允许丢，但台账有记录 | 台账行数 = 崩溃次数 |
| 连续两次崩溃 | 降级回主线程路径并**明确告知**用户，不静默 | 连续 `terminate()` 两次，检查提示与回退开关 |
| `terminate()` 前 flush | 增量日志链 flush 完成才终止 | 终止后 `events.jsonl` 不缺最后一条已发出的 `turn_messages` |

## 4. 会话与持久化

| 判据 | 阈值 | 怎么测 |
|---|---|---|
| `save_session` 频率 | ≤ 2 次/秒（10MB 夹具） | sidecar 与快照文件的 mtime 序列 |
| 单次落盘主线程成本 | ≤ 50ms | `verify:gui-perf` 的 longtask + `JSON.stringify` 钩子 |
| 活动 sidecar | 每次更新 ≤ 1KB；1s 节流；连续事件不饿死 | `agent_activities.json` 大小/mtime；单测已覆盖节流语义 |
| 数据不丢 | UI 里每条消息在 `events.jsonl` 有对应行 | 转录尾部 vs 日志尾部逐条比对 |
| 双窗租约 | 同一会话只有一个 writer；第二窗只读投影 | 两窗同时打开同一会话，检查 `engine.lock` 的 pid/epoch 与写入方 |

## 5. 两窗与平台

| 判据 | Windows | macOS |
|---|---|---|
| Worker 加载 | classic + blob 各一次 | classic + blob；确认自定义 scheme 可加载 |
| 双窗并发 | 各自 Worker，租约生效；主线程长任务不因两窗翻倍 | 同左 |
| 后台窗口 | 定时器漂移记录（不做阈值承诺，只留数） | App Nap 下同左 |
| 冻结/挂起 | Worker 随 WebView 挂起——不承诺「UI 死了引擎照跑」 | 同左 |
| M2（IPC 注入） | Channel 条数/秒、`save_session` 回执时延单独记录（Worker 不解此账） | 同左，阈值可不同 |

## 6. 通过 / 回退

- **通过**：第 1–4 节全部达标，且第 5 节两平台各有一次真机记录；同一夹具上主线程版本与 Worker 版本的对照数据留档。
- **回退**：任一 P0 判据（长任务、落盘不丢、恢复）不达标 → 关闭 Worker 开关，新会话回主线程；既有会话不迁移。
- **不作数**：`bun test` 跑在 Node/Bun，有 `window` 与 `localStorage`，不能证明 Worker 可用；等价通过 = 构建闸门 + 无 DOM 子集 + 真机 smoke。

## 7. 复跑命令

```bash
# 1) 构造 10MB 夹具并跑两段口径（自动清理）
bun run verify:gui-perf -- --fixture-mb 10 --fanout 4 --assert

# 2) 保留现场，手工看 sidecar 与长任务
bun run verify:gui-perf -- --fixture-mb 10 --fanout 4 --keep-fixture --out tmp/gui-perf-10mb.json

# 3) 引擎静态图闸门
bun run check:worker
```

报告落在 `tmp/gui-perf-report.json`（或 `--out` 指定路径）。
