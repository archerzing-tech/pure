# pure 架构审查（2026-12-13，独立审查）

> 状态：审查稿（对 v4.13.10 代码面的独立通读 + 本轮四项修复后的对齐复核）。
> 方法：通读 `docs/README.md` 索引、`decision-boundary-2026-11.md`（铁律）、
> `AGENTS.md` 代码地图与本会话约定、各层入口与规模（901 个 TS 文件/434 个测试文件；
> `src-tauri/src/lib.rs` 23,658 行单文件、NodeToolAdapter 4,050 行、tauriToolAdapter 2,936 行、
> AgentLoopEngine 2,742 行、Harness 1,713 行）。结论只认代码与测试，不认文档自述；
> 与文档冲突处以代码为准落笔。

## 一句话结论

层次划分**正确且已被测试与闸门焊死**（shared 纯函数层 → engine/harness 编排层 →
adapter/channels 宿主层 → ui/tauri 薄壳），演进方向**对**（决策边界铁律驱动的
「现状注入 + 模型裁决」收敛，活文档纪律，孪生文件同步），功能完整性**高**（工具面、
多渠道、记忆进化闭环、验证与恢复齐备），能力使用范围**克制**（MCP 只做发现/只读诊断、
沙箱走 Seatbelt/AppContainer 路径、网络出口走单一路由脑）。但未到「最优」：最远的两个
巨石文件（Rust 宿主与 Node 工具适配器）与两处文档/代码口径的滞后（Worker 迁移停在
P2 与蓝图未开工的网络层设计稿并列）是已知债务，不是不一致——它们被显式挂账，
而非暗地漂移。总评：**正确、合适，接近最优；差的是两个大文件的可维护性边界，
不是分层本身。**

## 层次划分：正确，被焊死

- **shared（301 文件）**：纯函数与装配层，`PromptAssembler`/`promptLayers` 分层提示词、
  `modelVoice` 方言词表、`commandKey`/`reuseNotes`、记忆类型契约（`types.ts` 的
  `IMemoryStore`/`LLMAdapter`/`MemoryEntry`）全在这里。顶层不静态 `import 'node:*'`
  的纪律有例外清单（`FilePromptObservationStore` 静态 fs、`conventions.ts` 动态 import），
  且由 `check:worker` 静态依赖图闸门兜底——这是「 renderer 可复用」承诺的物理执行，
  不是自觉。132 个测试文件同层，方言词表测试按生产者逐域锁字段表（本轮新 reason 即按此同步）。
- **engine（22 文件）/ harness（32 文件）**：AgentLoopEngine 是事件循环与失败恢复的
  单点（REUSE 判定、世界代、去重、截断救援全收口在一处），Harness 是单回合编排与
  反思/记忆落库的单点。两个落库调用点（Harness、sleep-time 编排器）共用
  `lessonToMemoryAdds` 一条纪律——本轮内容哈希键双点同步后，同一观点跨两条路径同键，
  这是分层干净最直接的证据：改一处口径，两处一起绿。
- **coding-agent（60 文件）**：工具定义、子 agent 编排（`SubagentOrchestrator`）、Verifier，
  只依赖 shared + engine 契约，不反向依赖宿主。
- **adapter（110 文件）**：Node 工具面（命令/file/edit/web）、记忆实现三后端
  （FS/LocalStorage/WASM+ORT 嵌入）、LLM provider 适配。本轮的教训正落在这里：
  流式命令丢 `cwd` 不是架构错误，是宿主适配器两个出口口径不一致——修复方式是把
  解析上收到 Rust 单一 `resolve_command_work_dir`，TS 两分支同形透传，符合分层。
- **ui（220 文件）**：Tauri GUI，`chat.ts` 为主体，工具面经 `tauriToolAdapter` 转发到 Rust。
  UI 层无业务判定（方言→人话只在 `modelNoteLabel` 做渲染，不做判定），符合决策边界。
- **channels（55 文件）**：飞书/钉钉/QQ/WebChat 网关，与 GUI 共用同一引擎契约，
  会话=事件日志的持久化口径（`session-persistence-and-transcript.md`）三端一致。
- **character（25 文件）**：人格内核与投影，红线「不删不改写」由约定与评审把守，
  本轮四项修复零触碰此目录——边界在行使，不是纸面。
- **src-tauri（7 文件，lib.rs 23,658 行）**：Rust 外壳与打包资源。单文件是全仓最大
  的可维护性风险：命令执行（缓冲/流式/argv/沙箱）、PowerShell 编码前导、流合并、
  journal 持久化全挤在一个文件。本轮 `resolve_command_work_dir` 抽取就是在这块巨石里
  做的「同口径收口」——可行，但下一次同类问题大概率还要在这一个文件里全文检索。

结论：四分归属（模型决策/系统手脚/物理不变量/契约）在代码里可指认到文件与函数，
不是口号。层次方向正确。

## 演进方向：对，挂账显式

- **决策边界铁律在起作用**：`decision-boundary-2026-11.md` 的四分表 + 准入铁律，
  本轮四项全部落在「系统手脚/物理不变量」侧——cwd 解析、编码前导、去重键、
  整读复用，没有一条去绑模型决策（整读复用只在「同世界代结果不可能变」这个
  物理事实上短路，分段读明说只要一段的不进表）；
  这就是铁律要求的形状。
- **活文档纪律**：索引带状态行与 commit 锚（README 头注「对齐时点」），归档文档
  明确不得作施工依据，实现与文档冲突以代码为准。漂移面存在但有可见的对账机制
  （`agents:show`、孪生生成物同步、约定检查 lint）。
- **未开工蓝图挂账清楚**：Worker 迁移（P0/P1/P2-a/b/d 已落，P2-c–P4 未开工，
  停止条件 2 未判定）、网络层设计稿（NetworkPort 统一未开工，七项已定决策在案）、
  表现形式包二期沙箱渲染器（挂账等真需求）、B-P3b 显式 worktree 未开工。
  这四项是「演进方向已定、尚未执行」，不是方向含糊。
- **风险点**：`src-tauri/src/lib.rs` 与 `NodeToolAdapter.ts`（4,050 行）两个巨石的
  拆分不在任何在册计划里；Worker 迁移的 P2 是解 JS 饱和的正路，但 lib.rs 的单文件
  膨胀（23,658 行）没有对口的拆分蓝图——这是演进路线上唯一缺口径的一块。

## 功能完整性：高，闭环齐

- **工具面**：文件读（head-default/窗口/outline/增量）、写（append/edit/replace_files/
  原子写/快照撤销）、搜索（code_searcher/find_files/glob）、命令（缓冲/流式/后台/沙箱）、
  网络（web_fetch/web_search 经路由脑）、委派（并行 fan-out + 后台 detach）、呈现
  （语义卡 + presentation_guide）。本轮整文件读复用补上「变体整读」这个此前缺口。
- **记忆与进化闭环**：turn 后反思（证据目录校验、防幻觉 low 降级、每日上限）、
  correction 草稿（确认前无注入资格）、term_alias 证据纪律、sleep-time 编排器
  （游标水位/防重放/毒丸/三类预算）、进化取代（按 symptom 相似度）。闭环的每个
  关节都有测试锁（见 LessonReflector 36 例、sleepTimeOrchestrator 全套）。
- **验证与恢复**：Verifier、失败阶梯、verifyStopAt 确定性停机、断点续跑、
  压缩调度、计划恢复探针（`verify:*` 系列）。失败不是终态，是有账可查的状态。
- **缺口（如实）**：企微仍是设计稿（`cn-im-channels.md`）；CLI 插话输入路未接
  （索引自认 `cliHarness.ts:542`）；瓶颈视图无 UI 消费者、父回合 checkpoint 未实现。
  三者都是索引里明写在案的未落项，不是暗缺。

## 能力使用范围：克制，有闸

- **MCP**：只在发现面（动态连接的服务器工具进工具表）与诊断面使用，引擎侧不执行
  远端任意代码；`MCPClient` 的命名空间过滤测试锁了排除前缀语义。
- **沙箱**：Seatbelt（macOS）/AppContainer 式 argv 包裹（Windows 原生不强制），
  `sandbox_arg_enabled` 按工作区与参数决定，单测覆盖了开关语义；不是「全量沙箱」
  的噱头，是按路径的物理护栏。
- **网络出口**：单一路由脑（`runRouted` 统一真话、镜像链、健康学习落盘排序、
  mainland 时区先验），出口尝试都入账；下载链的代理/镜像决策有结构化 Destination
  声明锁（完整性锁测试）。能力面是「代理只提供健康/成本，路由按证据决策」——
  与 NetworkPort 设计稿的已定决策同向，稿子未开工但方向在代码里先行了一部分。
- **命令执行**：PowerShell 编码前导两面同源（TS 唯一源 + Rust 同刀，双面测试锁），
  超长命令落盘带 BOM，自删收尾；本轮读侧缺省补齐后，读写两面都是宿主默认而非
  模型自觉——物理默认值归系统手脚，符合铁律。

## 是否最优：接近，两个巨石是唯一实质差距

最优性按「同样的能力目标下，这套划分是否已无冗余与错位」评：

- 分层本身无冗余：shared/engine/harness/adapter/ui 的依赖方向单向，ports
  （IMemoryStore、LLMAdapter、CommandReuseLedger）把宿主实现关在接口后；
  本轮四项修复全部只改了一层、同步了孪生锁，没有一处需要跨层改口径——
  这是划分接近最优的实证。
- 差距在文件粒度而非层次：`lib.rs` 23,658 行单文件与 NodeToolAdapter 4,050 行
  是全仓可维护性最差的两个点；且前者无在册拆分计划。把它们按「命令执行/编码/
  流合并/持久化」拆成四个 Rust 模块、Node 工具面按 file/command/web 拆分，
  是唯一能在不改层次的前提下继续降风险的动作。
- 第二个差距是未开工蓝图的排队顺序：Worker 迁移（解 JS 饱和）与 NetworkPort
  统一（出口面收口）都在册未动；以当前真机负载看，JS 饱和尚非瓶颈（长案例
  瓶颈在模型侧整读与反思，本轮已治手脚侧），排队判断合理，不必提前。

总评：**正确、合适，接近最优。** 演进方向由决策边界铁律锚定且在册挂账清楚；
要再进一步，先拆两个巨石文件，再谈 Worker/NetworkPort 施工。
