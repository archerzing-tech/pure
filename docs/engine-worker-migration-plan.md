# 引擎 Worker 化落地计划（P0–P4）

> 状态：施工计划 v1（2026-11-27）；2026-11-28 **取证面已整体移除**（见 §0 末段），
> 本文里的 `thread_time` / `main_thread_stall` / `delta_stats` / `big_invoke` / worker 探针
> 都是历史记录，代码里已不存在。上游设计：[`engine-worker-migration.md`](engine-worker-migration.md)（v2 复核稿）。
> 2026-11-30 补：Windows 双窗卡顿在 v4.11.4（`5011656`）真机连续使用半天未复现，M3 按已解决收口；
> 引擎 Worker 化维持「可选优化、不排期」（见 §0「停止条件状态」与 §9）。
> 纪律：**先持久化外置，再搬引擎**；每刀独立可验证、可回退；同一会话不允许中途换宿主。
> 关联：[`decision-boundary-2026-11.md`](decision-boundary-2026-11.md)（四分归属）、
> [`remote-office-bridge-design.md`](remote-office-bridge-design.md)（S1 已落 / S3 未开工）。

## 0. 已落地（2026-11-27，末两条为 2026-11-28 补）

| 项 | 结果 | 证据 |
|---|---|---|
| 静态依赖闸门 | 新增 `scripts/check-worker-env.ts` + `bun run check:worker`；从 `Harness`/`CodingAgent` 递归走 import，静态 `node:*`/`@tauri-apps/*` 即失败 | 见 §1 实测 |
| 引擎图体检 | **108 个模块、0 条静态阻断**；惰性依赖 10 条（都有浏览器守卫）；运行时触碰 4 处 | `bun run check:worker --audit` |
| wasm 基准 URI | `resolveWasmAsset(name, baseUri)` 可注入；Worker 不再依赖 `document.baseURI` | `src/adapter/memory/wasmRuntime.ts` + `__tests__/wasmRuntime.test.ts` |
| 打包参考 | Bun browser target：Harness 129 模块 / 0.31MB，CodingAgent 166 / 0.64MB。**注意**：Bun 会给 `node:crypto` 塞 shim（实测打包成功），所以它只能当参考，不能当闸门 | P0 探针 |
| **P1-a 恢复接日志尾** | `mergeSessionLogTail` + 两条恢复入口（`loadSession` / `loadLastSession`）；有界尾读 1MB + 超时兑底；当时只补模型上下文、不动 transcript（转录读侧冉 2026-11-28 的 P1-b 读侧补齐） | `src/ui/store.ts` + `store.test.ts`（6 例） |
| **P2-a 驱动面抽壳** | `EngineHost` 接口 + `MainThreadEngineHost`；chat.ts 的 6 个驱动调用点全部改走宿主，工具/审批/交付核验仍直连 | `src/ui/engineHost.ts` + `engineHost.test.ts`（5 例） |
| **P1-b 检查点级增量** | 检查点按游标切增量，同 `ts` 写 `turn_messages` + `transcript_delta`；有界截断，落定复用游标不重复 | `src/ui/checkpointLog.ts` + `checkpointLog.test.ts`（5 例） |
| **P1-d fold 水位收口** | 恢复返回真正并入的最后一条 `turn_messages` ts，快照水位随之推进；连续两次恢复不重复 | `store.test.ts`（连续恢复用例） |
| **P2-b Worker 协议纯核** | `sessionProtocol.ts`：seq 缺口 resync、重放幂等、preview 背压只留最后一帧 | `sessionProtocol.test.ts`（7 例） |
| **P0-3 双平台探针** | macOS 四种 worker 加载全通；1MB 克隆 1.1–2.4ms、408KB checkpoint 0.75–1.25ms；最小化后 timer 未被节流。Windows 已回填（v4.11.2-beta 真机：四路全通、1MB 克隆 0.7–0.8ms、408KB checkpoint 0.2–0.4ms、后台 timer maxDrift ≈9.8ms） | `bun run probe:worker -- --run` / `--summarize`；Windows 由 beta 包 boot 后自动探针落 `worker_probe` 行 |
| **P1-b 读侧（转录草稿恢复）** | `mergeTranscriptDeltaWithLog`：按同一 `foldedThrough` 水位、以 `modelMessageIndex` 去重接回 `transcript_delta`，并按 `eventsFromTranscriptEntry` 派生渲染事件——快照带 events 时投影只读 events，不派生就还是「模型记得、界面上没有」 | `store.test.ts`（6 例，含幂等与截断） |
| **P1-a 恢复提示** | 只补上下文 / 转录已补齐 / 内容截断 三档 toast + 台账完整计数：恢复后的界面不再静默地少一段对话 | `store.test.ts` + `toast.sessionRestored*` 三键 |
| **M1 计量探针（停止条件 2 的取证面）** | `src/ui/threadTime.ts`：定时器滞后采样出「主线程忙时」，再按可夹住的同步段（markdown 流式渲染 / 快照构建）扣减，残余记作 **M1 上界**；每 10s 一行 `thread_time`，滞后 ≥250ms 额外一行 `thread_stall` 带分桶 | `threadTime.test.ts`（5 例）+ 真机一回合 |

**取证面移除（2026-11-28）**：上表最后两行（M1 计量探针）与 P0-3 的 worker 探针已整体删除——
`threadTime.ts` / `perfLog.ts` / `workerProbe*.ts` / `saveProbe.ts`、Rust 侧主线程心跳与
拖动监控线程、`delta_stats` / `big_invoke` 记账、以及各处的 `gui_perf.log` 写入点全部下线，
`gui_perf_log` 命令一并从 invoke handler 摘掉。保留下来的只有**行为**部分：帧停自愈（nudge）、
窗口缩放期总闸、occlusion 重试、错误台账（`gui_errors.log`）。上面各节的实测数字仍是有效判例，
但**不能再靠重跑探针复现**；要重新取证得先把这些埋点加回去。

**交付边界（2026-11-27）**：P0/P1 全部完成，P2-a/b 完成；**P2-c–P4 未开工**。
依据计划 §9 的停止条件：P0-3 只证明 worker 加载/克隆便宜，尚未测 M1（JS 自算）在
真实卡死中的占比；P0-4 反而证明卡死链条里含主线程 IPC 投递（P1-c 已解数据丢失）。
在拿到 M1 占比与 Windows 真机数据前，不把默认引擎切到 Worker；P2-c 的 LLM/工具/审批
三条桥与租约留作下一里程碑。

**P1 收尾（2026-11-28）**：P1-a 的「只补模型上下文」与 P1-b 的「写了 `transcript_delta`
但没人读」两条尾巴已补齐（见上表）。`transcript_delta` 自 v4.11.0 起一直在写，读侧
此前为空——强杀恢复后模型上下文完整、界面缺尾巴，正是本计划 §4 要求「诚实降级」而
当时没落的那一格。

**停止条件状态（2026-11-28，双窗复现后更新）**：条件 1（两端 worker 都加载不了）**已解除**——
Windows v4.11.2-beta 真机四路全通。条件 2（M1 在真实卡死里占比低 → P2 降级为可选）：
4.11.5-beta 真机双窗复现给出 **M1 上界 1.5–2.7%、JS 计时器全程 96–97 拍**，原来写在
4.11.3 判例里的「定案 M2」也不再成立（`delta_stats.avgMs/maxMs` 全 0，`big_invoke` 只有
一条 667KB/11ms）——降级期间真正在爬的是**原生主线程队列延迟**（1342→2585ms），方向是 M3。
Worker 对 M3 无效，所以 P2-c 缺的前提现在有了相反的证据：**不是「M1 占比未知」，而是
「M1 占比已知很小」**。仍差最后一格——冻结期间的 JS 是否被饿过——只有恢复后的第一行
`thread_time` 能回答，这次日志在进程被杀时截断。补上这一次即可把条件 2 正式判定并回写刀序。

**2026-11-30 真机复核（v4.11.4 / `5011656`）**：安装最新版后连续使用半天，双窗卡顿未再出现。
与 4.11.3–4.11.5-beta 的判据合读（泵停、`answered:false` 持续 540s、M1 上界 1.5–2.7%、
延迟爬升发生在原生队列），M3 按**已解决**收口：行为侧修法（拖动几何合批、nudge 不抖窗口尺寸、
窗口缩放期总闸）命中了真正的等待链。停止条件 2 不再需要「恢复后第一行 `thread_time`」那最后一格——
取证面已整体移除，为这一格加回埋点换不来决策增量；M3 已解且 M1 占比本就小，P2 正式降级为
**可选优化、不排期**，P2-c–P4 保持未开工。若将来仍要做 Worker，定位从「整引擎迁移」改为
「局部 CPU 热点（markdown 渲染 / 快照构建 / 大 diff 解析）定向隔离」；宿主维持现役
`MainThreadEngineHost`，`EngineHost` 接口保留为可切换插槽，不为尚未出现的收益先付双份状态的代价。

**计量口径与首个样本（2026-11-28）**：`thread_time` 只回答一个问题——「主线程忙的时候在
干什么」。分母是定时器滞后（自校准基准，后台节流不计入），扣减项是能夹住的同步段，残余
即 M1 上界（含引擎自算、未埋点的 UI 应用与 GC，所以是上界不是精确值）。

macOS 真机一回合（流式思考 + 代码产出，窗口在前台）：每 10s 忙时 **62–68ms**（≈0.6%），
单拍最大滞后 **27ms**，`renderMs` / `persistMs` 记到 0（单次渲染不足 1ms，WKWebView 的
毫秒钳位会吃掉），全程**没有一条 `thread_stall`（≥250ms 的同步块）**。同机对比：空闲窗口
忙时 22–29ms/10s。

两点必须一起读：① 这一样本里 M1 根本没上场，与「mac 的主战场是 M4、Worker 只买 M1」的
设计判断一致；② 样本里没有发生过卡死，所以**归因于卡死窗口的分桶仍是空白**——要等真机
复现双窗冻结时才能拿到那条 `thread_stall` 的 breakdown。Windows 侧同样未采。

已知局限（照实写）：渲染桶按毫秒整数累加，单次 <1ms 的帧记 0（低估 render、抬高残余）；
后台/最小化窗口的 timer 被系统节流，`beats` 与 `tickMs` 是判断该窗口样本是否可用的第一道闸
（`beats=1` 说明计时器被冻，那一段不能用）。

### 真机判例：Windows 双窗冻结（4.11.3-beta，2026-11-27）

时间线（epoch ms）：起窗 1795769009683 → 开第二个窗 1795769377148（+6m07s）→ 一次文件写
1795769392496 → 首条 `main_thread_stall` 1795769585628（开窗后 +3m28s，702ms）→ 16s 内爬到
3000ms 上限，此后**连续 ≥3 分钟**绝大多数为 `answered:false`。同期 `window_count` 每 5s 照常落行。

- **证明的是**：原生主线程队列持续不排空，不是抖一下；监控线程与写盘都活着，所以不是整进程死。
- **不能证明的是**：M1 / M2 / M3 谁占着。`Channel::send` 在主线程做 ExecuteScript 且要等 JS
  跑完，所以「JS 忙」与「投递洪水」在心跳这条线上同形。形态（渐进爬升 + 偶发 508ms 通过 +
  持续三分钟）更像持续饱和而非单个超长 JS 任务，但那是倾向，不是定论。
- **这份包缺三样**：`delta_stats`、`big_invoke`（两者 4.11.4-beta 才有）、`thread_time`（2026-11-28
  才有）。所以「双窗冻结 = M2」目前仍是推断，不是结论。
- **v4.11.3 的「按流数二次缩放」没救回来**（双窗时总量已砍到 10 条/秒），说明限流不是解——
  如果瓶颈是单条成本，砍条数只是把同样的字节摊到更少的帧里。

判据表（三条线对齐读，下一次复现直接套）：

| `thread_time.busyMs` | `delta_stats.avgMs` | 判读 |
|---|---|---|
| 接近窗口长度（≫1000ms/10s） | 任意 | JS 主线程自己忙（M1 侧），Worker 才有意义 |
| 低 | 高 | 投递/ExecuteScript 本身（M2），要改合批或传输 |
| 低 | 低，心跳仍 stall | 原生消息泵被别的消息占（M3，绘制/窗口消息） |

另：`big_invoke >256KB` 且慢 = 快照写是洪水源；`frame_stall`（JS 侧）缺失而心跳 stall =
呈现探针自己也被堵，不能反推「JS 活着」。

**2026-11-28 修正**：上表有一格曾是错的——「`thread_time` 断行 = JS 饿死」不成立。
`thread_time` 经 `invoke('gui_perf_log')` 落盘，这条路本身要走主线程；主线程一堵，
断行的是**写路径**，不是 JS 计时器。所以断行只证明「JS 到文件的这条路堵了」。
正确的读法：

- JS 是否活着看**断行前最后一行**的 `beats`（96–97 拍/10s ≈ 计时器正常）；
- 冻结期间只有原生线程写的 `window_count`（5s）与 `main_thread_stall` 能出得来，它们是
  「原生侧还活着」的证据，不是 JS 的；
- 真正的裁决点是**恢复后的第一行** `thread_time`：`windowMs ≫ 10100` 或 `beats` 掉到个位数
  = 计时器真被冻过（M1）；`windowMs ≈ 10100` 且 `beats ≈ 97` = 只有写路径排队，JS 从没停过。

### 真机判例：Windows 双窗降级（4.11.5-beta，2026-11-28）

带全 `thread_time` / `delta_stats` / `big_invoke` 的第一次真机复现。时间线（epoch ms）：
起窗 1795848746389 → 第二窗 boot 1795848882550（+2m16s）→ 首次心跳延迟 ≥500ms
1795848917170（开窗后 +34.6s，1342ms）→ 逐条攀升至 1795849030089 的 2585ms，**113 秒内
14 条 `main_thread_stall` 全部 `answered:true`**（没有像 4.11.3 那样掉到 3s 上限）。

同期三条线：

- `thread_time`（第一窗 13 个窗口）：`beats` 96–97、`busyMs` **153–269ms/10s（1.5–2.7%）**、
  `maxLagMs` 7–128、`residualMs` 与 `busyMs` 基本相等。→ **M1 上界 2.7%，不是主角**。
- `delta_stats`：`sends` 24/25、`avgMs:0`、`maxMs:0`。`send` 自身不阻塞（0ms），ExecuteScript
  的执行成本落在主线程队列里、不被这行捕获——所以它排除的是「send 阻塞」变体，不是全部 M2。
- `big_invoke`：整段只有一条 `save_session` 667KB / 11ms。→ 快照写在这个体量上不是洪水源。

最硬的一条：`thread_time` 从 1795848907573 起断行 **122 秒**，而原生线程的 `window_count`
每 5s 照常、`main_thread_stall` 每 ~1.4s 照常——写路径排队、原生线程活着、JS 计时器到最后
一次采样为止都是 96–97 拍。延迟爬升速率约 **+200–400ms / 1.4s 间隔（≈15–25% 吞吐缺口）**。

结论：这次是 **M3 方向的持续饱和**（原生主线程队列），M1 不占主导，M2 的 send 阻塞变体被排除。
仍未锁死的是「冻结期间 JS 是否真的被饿过」——日志在 1795849030089 截断（进程被杀），恢复后的
第一行 `thread_time` 没拿到。见 §0 停止条件状态。

顺带两个待核实项：

- 这一段里 `renderMs` 全程 0、`persistMs` 基本 0，但同期 `delta_stats.streams:1`、`sends:24`
  说明确实在流式。要么 Windows 上 `diffStreaming` 没走到，要么低谷里那段没有 `stream` 聚合行——
  没看到任何 `stream` kind 的行，倾向于「锚点没打中」而不是「渲染真的 0ms」。残余口径因此是**偏高**的
  （少扣了 render），不影响「M1 小」的结论，但渲染桶的可信度待单独核。
  **已定位并修复（2026-11-28）**：`createPerfAggregator` 的 `flushEveryMs` 从来没被读过——
  `record()` 只在攒满 `flushEveryBeats` 时落盘，而注释写的「时间窗到期靠下一拍顺带触发」在代码里
  不存在。24 拍/10s 的流式跑一整个回合也攒不满 100 拍，所以一行 `stream` 都不会出。补上
  `shouldFlush()` 纯函数（拍数优先、否则看时间窗）+ 4 条用例；下一版真机日志里应能看到每 60s
  一行 `stream`（`beats/p50/p90/max`），渲染桶是否真的 <1ms 到时直接读。
### 真机判例续：`answered:false` 与「十分钟不自愈」（4.11.5-beta，2026-11-29）

第二份日志（同一 beta 包）把上一节最后那格补上了。两段时间线：

- 第一段：`main_thread_stall` 从 1795849033600 起 **`answered:false` 占绝大多数**
  （`latencyMs` 恒 ~3000 = 3s 超时），`window_count` 每 5–7s 照常、`windows:2`。
  说明监视线程与文件写入活着，**主线程连 `run_on_main_thread` 的闭包都排不上**。
- 1795849179849 断流 224s 后 `main_thread_heartbeat_started` 重新出现（用户重启）：
  第二段先是 `answered:true` 且 `latencyMs` 恒 532–618ms（≈一个 500ms 采样拍），单窗；
  第二个窗口在 1795849452416 打开后仍是这个水位；从 1795850219484 起翻成 `answered:false`，
  **连续 540s 再没有一次应答**，`window_count` 继续打印 `windows:2`。
- `thread_time` 在 1795850214313 之后彻底消失，和主线程停泵几乎同一时刻。

三点结论：

1. **M3 确认，且不是「队列慢」而是「泵停」**：`answered:false` 是闭包压根没执行，不是执行慢。
2. **JS 与主线程同时断**：`thread_time` 走 `invoke` → WebView2 的 `WebMessageReceived`
   也在主线程上派发，所以它停下不能证明 JS 停摆，只证明 IPC 回不去了（见上节判据修正）。
3. **等待不会自愈**：540s 无应答 + `windows:2` 仍在，这条路径必须靠结构上收紧，不能靠超时重试。

由此改了两处（不再依赖探针回读）：

- 拖动几何合批：前端单飞（同一时刻只有一次 `resize_window_nonmodal` 在飞，期间只留最新
  一拍）+ Rust 每窗只存最新几何、主线程一轮最多一次 `SetWindowPos`。理由：主线程一旦不排水，
  逐帧投递会在它前面越积越深；恢复时积压的每一帧还要再走一轮 `WM_SIZE→put_Bounds→前端
  resize 回调`，新的活继续插队尾，永远排不完。
- Windows 帧停 nudge 不再抖窗口尺寸：`SetWindowPos` 在 WebView2 已经不健康时正好会走进
  `put_Bounds` 的同步应答等待，把要救的主线程钉死；改成只投 `InvalidateRect`/`RedrawWindow`
  重绘请求，不阻塞、不产生 resize 语义。

仍未证的是停泵的第一因（native 侧卡在哪个等待上）。要拿下这格需要主线程栈样本，而不是再加计时探针——采样器已随下一版 Windows 包下发（见下节）。

- 降级发生在第二窗 boot 后 34.6s，而不是像 4.11.3 那样 3m28s 后；且当时第一窗的 `streams` 已回到 0。
  所以「delta 洪水」不是必要触发条件，**第二窗本身的存在**更像是那个持续项——需要一次
  「两窗都空闲、不流式」的对照才能把这条拆开。

另外把「断行」这件事变成可计数的（同一版修复）：`logPerfLine` 改为返回是否真的落盘，
`thread_time` / `thread_stall` 带 `lostWrites`——上一行没写进去几次。有了它，断行期间
「JS 停了」与「写路径排队」不再只靠 `windowMs` 事后悔牌。

### 主线程栈采样（2026-11-30，Windows）

`src-tauri/src/main_thread_sampler.rs`：看门狗线程只回答一个问题——停泵时主线程卡在哪个等待上。

- **触发**：每 2s 通过 `run_on_main_thread` 投一个空闭包（一次原子写）；1.5s 内没执行就判停泵。
  正常运行时每 2s 一次空闭包，**不写盘**；投放失败（退出中）不谎报，只记一行
  `main_thread_sampler_unavailable`。
- **采样**：停泵后先快采 10 张（250ms 间隔，覆盖「刚开始卡住」的形态），仍停就慢采 8 张
  （3s 间隔，证明一直卡在同一个等待上），配额用完只等恢复。恢复时落一行
  `main_thread_stall_end`（采样数、冻结时长）。
- **写盘配额**：每进程 512 KiB（`gui_errors.log` 1MB 轮转线的一半）。满额 episode 是 18 张栈，
  抖动恢复约 3.5s 就能起一个新 episode——不限量时几分钟就能把 1MB 刷穿，把先前那次长冻结和其他
  错误一起推进 `.old`。超预算后不再采样、也不写 begin/end，只留一行
  `main_thread_sampler_quota_exhausted`（已写字节、栈数、episode 数）。
- **安全**：`SuspendThread` 只包住 `GetThreadContext`（取一致的寄存器现场），随即恢复，走栈在
  运行中的线程上做——`StackWalk64` 会分配内存，长挂起撞上被挂线程持有的堆锁会把看门狗自己钉死，
  那正好是复现现场最不能出的问题。
- **落盘**：`gui_errors.log` 里三类行 `main_thread_stall_begin` / `main_thread_stack` /
  `main_thread_stall_end`；栈帧形如 `user32.dll+0x6f2a`，同目录有 PDB 或设了
  `_NT_SYMBOL_PATH` 时会附 `(函数名)`。
- **真机自测**：`PURE_SAMPLER_SELFTEST=1` 启动 Windows GUI（PowerShell：
  `$env:PURE_SAMPLER_SELFTEST="1"; .\pure.exe`），约 5s 后落一行 `main_thread_sampler_selftest`；
  `ok:true` 且帧数 ≥ 3 就说明 OpenThread → 挂起 → 取现场 → StackWalk64 在本机可用，不必先造出双窗冻结。
  先有 `main_thread_sampler_selftest_scheduled` 表示开关读到了；`ok:false` 时同一行带
  `failedAt` / `lastError` / `rip` / `ripModuleBase`：`context` = 取不到寄存器现场（看错误码，
  5 权限 / 6 句柄失效），`walk` + `ripModuleBase:0` = dbghelp 模块表缺该模块，`walk` 但基址非 0
  = 上下文或 StackWalk64 参数问题；`suspend` 是挂不起主线程。另有
  `main_thread_sampler_unavailable`（OpenThread / SymInitializeW 的 message）。
  **已定位（4.11.8-beta 真机）**：`failedAt:context` + `lastError:998` 不是权限/句柄，
  而是 windows-sys 0.59 在 x64 上把 `CONTEXT` 的 `align_of` 声明成 8（win32metadata
  #1412），而 `GetThreadContext` 要求缓冲区 16 字节对齐，否则返回 `ERROR_NOACCESS`。
  采样缓冲已改为显式 `#[repr(C, align(16))]` 包装，并留编译期断言锁住这条约束。
- **还原**：`bun run symbols:gui -- --exe <pure.exe> --latest`（或 `--run <id>`）从
  `gui-windows-pdb` workflow artifact 取同版本 PDB，把日志里的 `pure.exe+偏移` 直接标成函数名，
  产物是 `gui_errors.symbolized.log`，stdout 另给带 `文件:行` 的偏移表。exe 取自故障机安装目录
  （NSIS 默认 `%LOCALAPPDATA%\pure\pure.exe`），必须与 PDB 同一次构建。底层是
  `llvm-symbolizer --relative-address --output-style=JSON`；系统 DLL 帧不在脚本里解析，
  用微软符号服务器另行处理。`_NT_SYMBOL_PATH` 指向本地符号目录时，日志里会直接带函数名。
- **判读**：栈顶几帧决定归因——`NtUserMessageCall` / `SendMessageTimeout` = 同步窗口消息等待；
  `NtWaitForSingleObject` / `WaitForMultipleObjects` = 句柄等待；`RtlEnterCriticalSection` /
  `RtlpWaitForCriticalSection` = 临界区竞争；`GetMessage` 而闭包仍不执行 = 消息泵被上层阻塞。
  下一次双窗复现带这一份日志，就能把「泵死在哪」从推断变成证据。

### 1. 体检结论（决定后续刀序）

- **静态图已经是 worker-clean**：没有需要「先清 `node:*`」的大工程，P1 的成本在接线与状态所有权。
- **运行时触碰只有 4 处**，不是设计稿里估的「2 处 DOM」：
  | 文件 | 触碰 | 归属 |
  |---|---|---|
  | `src/harness/Harness.ts` | `window.dispatchEvent`（诊断台账，错误路径） | 改为注入 `reportDiagnostic` |
  | `src/shared/i18n.ts` | `document.querySelectorAll`（只被 UI 调用） | 留主线程，Worker 只用 `t()` 取串 |
  | `src/shared/netRoute.ts` | `localStorage` | 主线程（传输半边记账） |
  | `src/shared/netGuard.ts` | `localStorage` | 主线程（网络守卫） |
- **惰性依赖 10 条**：`conventions` / `userHooks` 的 node 加载器、`trace` 的 fs、`fileText` 的 zlib、MCP `StdioTransport`、`shared/tauri` 的 Tauri API——全部是「执行到才失败」且已有守卫；迁移时逐项确认，不预改。

## 2. 刀序总表

| 刀 | 内容 | 依赖 | 状态 |
|---|---|---|---|
| **P0-1** | 静态依赖闸门 + 引擎图体检 | — | ✅ 本次 |
| **P0-2** | wasm 基准 URI 可注入（记忆进 Worker 的前置） | — | ✅ 本次 |
| **P0-3** | 两端真机探针：worker 加载 / 往返 / 克隆 / 后台定时器 | 真机 | ✅ macOS 2026-11-27 / Windows v4.11.2-beta 回填 |
| **P0-4** | 任务 B 取证：`save_session` 是丢写还是丢回执 | 真机 | ✅ 2026-11-27（macOS 判定丢写） |
| **P0-5** | 记忆后端决策（IndexedDB / Rust 文件） | P0-3 | ✅ 2026-11-27（单写者服务 + Worker 镜像） |
| **P1-a** | 恢复路径接日志尾（模型上下文） | — | ✅ 2026-11-27 |
| **P1-b** | 检查点级增量（`turn_messages` + `transcript_delta`） | P1-a | ✅ 2026-11-27 |
| **P1-c** | Rust `chat_stream` journal（只做文本打捞） | P0-4 | ✅ 2026-11-27 |
| **P1-d** | fold 水位收口（恢复后不重复、不回退） | P1-a | ✅ 2026-11-27 |
| **P2-a** | `EngineHost` 接口 + 主线程实现（零行为切换） | — | ✅ 2026-11-27 |
| **P2-b** | 协议与纯类型（`sessionProtocol.ts`） | P2-a | ✅ 2026-11-27 |
| **P2-c** | Worker 入口 + client + 允许清单桥 | P0-3, P2-b | 待做 |
| **P2-d** | 开关 / 租约 / epoch / 崩溃恢复 | P2-c | 租约仲裁纯核已落（`src/shared/engineLease.ts`，2026-11-27）；开关 / lock 收发 / 崩溃降级待做 |
| **P3-a** | 工具执行桥（审批留主线程） | P2-d | 待做 |
| **P3-b** | LLM ProxyAdapter（协议半边进 Worker） | P2-d | 待做 |
| **P3-c** | 诊断/日志桥 + 大载荷策略 | P3-a | 待做 |
| **P4** | 全量切换、删除主线程引擎路径 | P3-* | 待做 |

## 3. P0：取证（真机部分是唯一门槛）

### P0-3 两端探针（win / mac，各 30 分钟）

在 GUI 里加一个**临时**探针页/按钮（不进产品路径），依次记录：

1. `new Worker(new URL(...), { type: 'module' })` 与 classic worker 各能否加载（WKWebView 的 custom scheme 是关键未知数）。
2. `postMessage` 往返 1000 次的单条成本；带 1MB 字符串与带 `EngineEvent` 对象的成本差。
3. `TurnCheckpoint` 形态的结构化克隆：用一条真实长会话的 messages 数组，量字节与耗时（Windows 与 mac 各一次）。
4. 后台窗口（最小化/遮挡）下 `setTimeout(1000)` 的实际间隔：验证 App Nap / Windows timer 合并的影响面。

结果回填 `engine-worker-migration.md` §3.8 矩阵；**任一平台两种 worker 都加载失败 → P2 直接停，只做 P1**。

**落地记录（2026-11-27）**

- 新增 `src/ui/workerProbe.ts` + `workerProbe.worker.ts`（GUI 内测量）与
  `scripts/worker-probe.ts`（`bun run probe:worker`）。`--run` 用独立
  `productName`/`identifier` 拉起 dev GUI——用户常开着已安装的 pure.app，单实例锁会把
  dev 实例转交给它后直接退出（实测无新 boot 行）；探针实例必须换身份，否则只能杀用户窗口。
  跑完按进程组收尸，`--keep` 可留窗口；`--summarize`/`--json` 离线读日志。
- 触发用 `tauri dev --config` 覆盖 `devUrl` 加 `?worker_probe=1`（环境变量没有穿透
  beforeDevCommand，实测 Vite 内联了变量但 GUI 没收到）。`VITE_WORKER_PROBE=1` 仍保留
  为 dev 构建的备用入口；release 无 query/无常量，不会跑。
- macOS 数字见设计稿 §3.8：asset classic/module 与 blob classic/module 全通；
  1MB 克隆 1.1–2.4ms，408KB checkpoint 0.75–1.25ms；后台最小化 timer p50=0ms。
- Windows：**已回填**（v4.11.2-beta 真机，beta 包 boot 后 2.5s 自动跑探针并落
  `worker_probe` 行）：四路全通、1MB 克隆 0.7–0.8ms、408KB checkpoint 0.2–0.4ms、
  后台 timer maxDrift ≈9.8ms。停止条件「两端都加载失败」因此不触发。beta 包只汇总落行，
  逐路加载耗时与单条 `EngineEvent` 成本仍未单独记录；要这两列就在 Windows 跑一次
  `probe:worker -- --run`。
- 附带发现：WKWebView 单次 `performance.now()` 被钳到 1ms，报告改用整段平均。
  真实长会话的 checkpoint 当时没测（探针在 2.5s 启动窗内拿不到 sessionId，用合成 200 条）——
  **2026-11-28 已补**：`pickLongestSessionForProbe()` 从会话索引按 `messageCount` 取最长会话，
  实跑得到 **400 条 / 3.1MB，克隆 3.0–4.5ms**（同机合成 408KB 样本 0.75–1.25ms）。
  结论：真实体量下也没有接近 16ms 合帧阈值的迹象，P2 的桥不是被克隆成本卡住的。

### P0-4 任务 B 取证

冻结注入（主线程长任务循环）期间，每 5s 采样：

- `~/.pure/sessions/<id>/snapshot.json` 的 mtime 与 size；
- `events.jsonl` 尾行 `ts`；
- `gui_perf.log` / 错误台账里的 `save_session LINK TIMEOUT` 行。

判读：文件在长、回执超时 = **只丢回执**（问题降级为状态陈旧）；文件也停 = **丢写**（P1-c 升级为必做）。

**落地记录（2026-11-27）**

- 新增 `src/ui/saveProbe.ts` + `scripts/save-session-probe.ts`（`bun run probe:save`）：
  构造 ~3.2MB 快照，派发 `save_session` 后**立刻忙等冻结主线程**，CLI 以 100ms 采样
  `~/.pure/sessions/<id>/session.json` 的 size/mtime。独立 productName/identifier 拉起，
  避开已安装 app 的单实例锁。
- macOS 实测（freeze=8s）：冻结窗口相对 start 行 +2ms → +8001ms；文件**首次出现在
  +8385ms**，即解冻后才到达 Rust。判定为**丢写**（写请求本身被主线程队列卡住），
  不是只丢回执。P1-c 因此升级为必做。
- 边界：这是一次直接 `save_session` 的取证，不是整回合工具链；但「主线程冻结会卡住
  IPC 投递」与任务 B 的 `LINK TIMEOUT` 形态一致，足够决定 P1-c 的优先级。

### P0-5 记忆后端决策

`LocalStorageMemoryStore` 在 Worker 里不可用。二选一：

- **IndexedDB**：改动最小（同源共享，主线程设置面板仍可读）；需要一次 localStorage → IndexedDB 的迁移与回滚开关。
- **Rust 文件**（与 CLI `FSMemoryStore` 对齐）：跨端一致、无浏览器配额；需要新命令与 schema。

决策输入：P0-3 的模型加载耗时 + 现有记忆条目体量。倾向 IndexedDB（先解阻断），Rust 化留给 S3。

**决策（2026-11-27）：主线程记忆服务 + Worker 只读镜像**

- `IMemoryStore.list` 是**同步**接口；IndexedDB 与 Rust 文件两条路线在 Worker 内都
  必须先在内存里放一份镜像才能满足同步 `list`。既然镜像不可避免，保留主线程单一
  写者（现状 localStorage / FS）比迁移存储更稳：不产生双写、不需要回滚开关。
- 形态：Worker attach 时注入记忆快照（只读）；`add/recordHits/forget` 走白名单桥
  回主线程，主线程仍是唯一权威。实现随 P2-c/P3-a 落地。
- 代价：记忆检索的向量计算如果搬进 Worker，仍需 wasm 资源（P0-2 已解 baseUri）；
  但存储 I/O 不经 Worker，省掉 IndexedDB 配额与迁移风险。

## 4. P1：持久化外置（独立于 Worker，先做）

### P1-a 恢复路径接日志尾

- 位置：`src/ui/store.ts` 的 `loadSession`；恢复入口两处：`chat.ts:3788`（冷恢复 `loadLastSession`）与 `main.ts:598`（变体重放）。
- 改动：`loadSession` 读 `read_session_events`（有界尾读，起点 1MB），用
  `mergeFoldWithLog(snapshot.modelContext.messages, snapshot.foldedThrough, events)` 合并；
  失败/超限退回快照并记一笔台账。
- **诚实降级**：`turn_messages` 只有引擎消息，没有 transcript 的卡片元数据。合并后 UI 若
  缺尾部转录，要显示「上次中断的回合已恢复到模型上下文」标记，不假装完整。
- 验收：构造「快照写入后追加一条 turn_messages」的会话，`loadSession` 返回含该条；
  旧会话（无 `foldedThrough`）逐字节不变。
- 回退：读取失败一律走旧路径。

**落地记录（2026-11-27）**

- 实现：`store.ts` 的 `mergeSessionLogTail(snapshot, readTail)` 纯接口（读取器注入，测试不碰 Tauri）
  + `SESSION_LOG_TAIL_MAX_BYTES = 1MB`（4MB 会白白多付 ~30ms 主线程解析，而检查点
  已每 3–12s 一拍，尾部通常只有几秒输出）；`mergeLogTailFromDisk` 用 `withTauriTimeout` 包
  `read_session_events`，一次熔断记录后静默退化。只改 `modelContext.messages`，
  `transcript` 引用不变——尾部没有卡片元数据，不造 UI。
- 接线：`loadSession` 与 `loadLastSession` 两条入口都接；非 Tauri 模式不读日志，
  旧会话（无 `foldedThrough`）不读日志且原对象返回。
- 不变量：快照的 `foldedThrough` 必须 ≥ 所有已折入其 messages 的 `turn_messages` ts。
  今天成立（只在回合落定时追加）；**P1-b 引入检查点级事件后，必须同步抬高水位**（P1-d），
  否则恢复时会把已在快照里的检查点消息重复追加。
- 测试：`store.test.ts` 6 例（旧会话不读日志、只追加水位之后、水位相等不重复、
  坏行跳过、读失败退化、两条入口接线锁）+ `sessionEventLog`/重放保真合计 91 例绿。
- **2026-11-28 补「诚实降级」**：计划要求的恢复标记当时没做，恢复后只是静默地少一段。
  现在 `mergeLogTailFromDisk` 按三档发 toast——转录已补齐 / 只补了模型上下文 / 内容截断，
  台账 `[session-log]` 行仍记完整计数。文案进 `toast.sessionRestored*` 三键（zh/en）。

### P1-b 检查点级增量

**落地记录（写侧 2026-11-27，读侧 2026-11-28）**

- 写侧：`chat.ts` 的 `TurnCheckpoint` 臂按游标切增量，同一 `ts` 写 `turn_messages` +
  `transcript_delta`（`buildTranscriptDelta` 做有界投影，图片有 path 不带 base64）。
- **读侧当时是空的**：`transcript_delta` 从 v4.11.0 起一直在落盘，但全仓没有消费点，
  强杀恢复后界面缺的尾巴只能靠「模型记得」自证。2026-11-28 补 `mergeTranscriptDeltaWithLog`：
  同一 `foldedThrough` 水位过滤、以 `modelMessageIndex` 去重（同一批消息会在多个检查点
  重复出现，ts 不是消息身份）、指纹计数从既有条目起算以免 id 碰撞。
- 光补 `transcript` 不够：快照带 `events` 时 `projectCanonicalSession` 只读 events，
  所以尾部条目还要经 `eventsFromTranscriptEntry` 派生渲染事件（与旧账迁移同一套形状），
  否则恢复出来的内容照样不显示。
- 测试：`store.test.ts` 6 例（接回下标/工具行、只有 `transcript_delta` 也恢复、水位内
  忽略、恢复→保存→再恢复幂等、截断标记上报、旧会话不接草稿，其中一例直接断言回放块
  出现 `assistant` / `tool`）。

- 位置：`src/ui/chat.ts` 的 `TurnCheckpoint` 消费臂（约 4946 起的切片逻辑）与回合落定提交点（约 3633）。
- 改动：检查点处按「上次已追加的消息下标」切出增量，追加 `turn_messages`（现有 kind）；
  同时追加新的 `transcript_delta`（新增 kind，携带本回合新增的 transcript 草稿）。
  两个事件同一 `ts`，读取侧按 `ts` 合并。
- 约束：单事件有界（沿用 `capEventText` 思路）；图片只留 path/缩略图，不写 base64。
- 验收：强杀进程后重开，最后一条检查点之前的助手文本与工具行都在；`events.jsonl`
  单行不超过设定上限。
- 回退：事件 kind 未知时读取侧忽略（现有 `parseSessionEvents` 已前向兼容）。

### P1-c Rust `chat_stream` journal（可选）

只有 P0-4 判定「丢写」才做。形态：`chat_stream` 增加可选 `journalSessionId`，每批 delta
追加到 `turn.journal.jsonl`；**只用于崩溃打捞**，不参与正常恢复（正常恢复读 `turn_messages`）。
不做工具结果 journal——工具结果已经在 Rust 侧执行，重放会重复副作用。

**落地记录（2026-11-27）**

- `ChatStreamArgs` 新增 `journalSessionId`；`chat_stream` 在 Rust 侧把 content / thinking /
  reasoning delta 追加到 `~/.pure/sessions/<id>/turn.journal.jsonl`。8MB 上限，超限才截断；
  平时**追加不截断**，因为一个回合会有多个工具轮、每次 `chat_stream` 都要保留（行内 `stream`
  记 requestId，打捞时按它分组取最后一段）。
- GUI 主回合适配器传当前 `sendSessionId`；judge / plan / phase 与设置页预览不写，避免内部
  提示混进打捞文本。
- 单测：Rust `turn_journal_tests` 锁「空 delta 不写行 / stream 分组 / 追加语义」；TS 适配器
  补「传了 journalSessionId 才带、没传不能凭空出现」。
- 边界：journal 只打捞**文本**，不含工具结果（重放会有副作用）；正常退出后文件保留在
  上限内，下一次回合继续追加。

### P1-d fold 水位收口

恢复后第一次 `saveSession` 必须把新快照的 `foldedThrough` 设为「已合并的最后一条
`turn_messages` 的 ts」，并验证：连续两次恢复→保存不产生重复消息。

## 5. P2：Worker 骨架

### P2-a `EngineHost` 接口（先零行为切换）

- 新文件：`src/ui/engineHost.ts`。
- 接口只覆盖**引擎驱动面**：`run` / `continueTurn` / `abort` / `executeSubagent` /
  `getContextEngine` / `syncToolCatalog`。**工具注册、可见性、MCP 发现、命令守卫、
  交付核验留在主线程**——它们今天就在主线程用 `codingAgent.toolRegistry`，不搬。
- 先实现 `MainThreadEngineHost`（内部就是现有 `CodingAgent`），把 `chat.ts` 的
  `run`/`continueTurn`（`:7577/:7578`）、`subagentOrchestrator.execute`（`:8899`）、
  `getHarness().getContextEngine()`（`:6431`）换成 `engineHost.*`。
- 验收：全量测试与改前一致；`chat.ts` 源码结构锁若断言了调用点，同步更新。
- 回退：这一刀行为零变化，可直接 revert。

**落地记录（2026-11-27）**

- 新文件 `src/ui/engineHost.ts`：接口只有四个驱动方法（`run` / `continueTurn` /
  `executeSubagent` / `getContextEngine`），`MainThreadEngineHost` 只做原样转发——
  返回同一个 `AsyncGenerator`/`Promise`，不改参数顺序（测试钉了身份）。
- chat.ts 实际换了 **6 个调用点**（不是 4）：主回合 `continueTurn`/`run`、修复轮
  `continueTurn`、收尾轮 `continueTurn`、课后建议的 `executeSubagent`、预压缩的
  `getContextEngine`。工具注册、可见性门、MCP、命令守卫、交付核验全保持直连。
- 测试：`engineHost.test.ts` 5 例（四方法零行为 + 接线锁）；`chat.test.ts` 与
  `sessionReplayFidelity.test.ts` 195 例全绿（后者把断言从 `codingAgent.continueTurn`
  改为 `engineHost.continueTurn`，参数形状不变）。
- 下一步：P2-b 协议纯类型；P2-c 才引入 `WorkerEngineHost`，消费侧零改动。

### P2-b 协议与纯类型

- 新文件：`src/shared/sessionProtocol.ts`：`attach` / `project{seq,ops}` / `preview` /
  `state` / `need` / `persist` / `diag` / `ack` / `resync`。
- 只放类型与纯函数（`coalescePreview`、`applyOps`），dom 与 Tauri 依赖为零；单测覆盖
  seq 缺口、ops 幂等、preview 背压丢弃。

### P2-c Worker 入口 + client

- 新文件：`src/ui/sessionWorker.ts`（入口）、`src/ui/workerEngineHost.ts`（主线程侧）。
- Worker 内：`CodingAgent` + `ProxyLLMAdapter` + `ProxyToolAdapter` + 本地 `ToolRegistry`
  （只持有 schema，执行回主线程）。
- 桥允许清单：`tool.invoke` / `llm.start` / `llm.abort` / `persist.append` / `diag.log`；
  **不做通用 invoke 透传**。
- 合帧：Worker → 主线程的 `project`/`preview` 按 ≤16ms 或 ≥4KB 合并；`TurnCheckpoint`
  与 `Completed.messages` 不转发（persist 在 Worker 内消费）。
- 构建：`worker.format` 用 classic/IIFE；`bun run check:worker` 的入口清单加入
  `src/ui/sessionWorker.ts`。

### P2-d 开关、租约、恢复

- 开关：配置项 `engine.worker`（默认 false），**按会话创建时读取**；切换需重开会话。
- 租约：`~/.pure/sessions/<id>/engine.lock`（pid + window label + epoch）；第二窗只读。
- 崩溃：`onerror`/`onmessageerror` → 台账 + 按 epoch 从日志恢复一次；连续两次降级主线程并告知。

## 6. P3：两条桥

- **P3-a 工具桥**：`need{callId,tool,args}` → 主线程 `TauriToolAdapter` → `toolResult`；
  审批在主线程，Worker 只等 `approval` 消息。大载荷（全文/大 diff）先测克隆成本，
  超阈值改为「主线程存句柄、Worker 取摘要」。
- **P3-b LLM 桥**：`ProxyLLMAdapter` 承接 `RustLLMAdapter` 的协议半边（解析/累积/撤参重试/
  usage）；主线程承接 Channel、`cancel_chat_stream`、`reset_llm_stream_clients`、
  `onNetOutcome`（netRoute 记账）。
- **P3-c 诊断**：Worker 内 `console` 不作诊断面；`diag` 落 `gui_perf.log`，两端同格式。

## 7. 决策点（开工前要拍）

| # | 决策 | 选项 | 建议 |
|---|---|---|---|
| D1 | Worker 格式 | module / classic-IIFE | 默认 classic；module 作为探针通过后的优化 |
| D2 | 记忆后端 | IndexedDB / Rust 文件 | 先 IndexedDB 解阻断，Rust 化随 S3 |
| D3 | journal | 不做 / Rust 侧文本打捞 | 只在 P0-4 判定丢写时做 |
| D4 | 工具目录 | 主线程权威 + Worker 镜像 / 整体搬 Worker | 主线程权威；执行永远在主线程 |
| D5 | 恢复粒度 | 仅模型上下文 / 转录也恢复 | P1-a 先上下文，P1-b 补转录 |

## 8. 每刀的验证命令

```bash
bun run typecheck
bun run check:worker          # 加 --audit 看运行时触碰
bun test <改动相关文件>
bun run lint:conventions      # 改动涉及命名/导出约定时
bun run build                 # 仅 P2/P4 与打包相关
cargo check --lib             # 仅 Rust 侧（P1-c）
```

## 9. 停止条件（写清楚，避免为搬而搬）

1. P0-3 显示两端 worker 都加载不了 → **停 P2**，只交付 P1。
2. P0 实测 M1（JS 自算）在真实卡死里占比很低 → P2 降级为「可选优化」，不排期。
   （2026-11-30 判定：M3 真机已解、M1 上界 1.5–2.7%，条件 2 按此收口，P2 不排期。）
3. 若 S3 daemon 进入排期 → 跳过 P2–P4，直接复用 P1 的事件日志与投影。
4. 任一平台 P2 出现「无法归因的双份状态」且一周内收不口 → 回退开关，保留 P1。

## 10. 不做

- 不为 Worker 造第二套工具注册表语义（目录镜像只传 schema）。
- 不把审批、密钥、配置写进 Worker。
- 不通过桥传全量快照或 `Completed.messages`。
- 不在本计划里顺手做 S3；daemon 是独立里程碑。
