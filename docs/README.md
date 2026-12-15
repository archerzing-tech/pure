# pure 文档索引

> 对齐时点：2026-12-03（v4.11.8；本次复核 12 月压缩缓存与编排条目，其余条目保持上次对齐状态；2026-12-08 补 Windows 拖动取证清单与双通道审计索引；2026-12-09 补双通道审计落地/交叉复核与边界 ADR）。纪律：文档描述与实现冲突时，**以代码为准**；活文档要求文头带状态行 + commit 锚。已归档文档在 [`archive/`](archive/)，只作历史考据，**不得作为当前开发或更新的依据**（归档原因见 [archive/README.md](archive/README.md)）。

## 活跃蓝图（按需读，开发前对口径）

| 文档 | 状态 | 一句话 |
|---|---|---|
| [decision-boundary-2026-11.md](decision-boundary-2026-11.md) | 铁律权威（v4.2.0 起） | 四分归属判据（模型决策/系统手脚/物理不变量/契约）+ 准入铁律 |
| [framework-reform-2026-11.md](framework-reform-2026-11.md) | 当前框架权威 | 薄 harness 审计与四期规划：四期已落（2026-11-01）；提示词/形态判定/终态验收（≈4k tk）的唯一准确口径 |
| [conversational-intelligence-upgrade.md](conversational-intelligence-upgrade.md) | 主线蓝图（1–4 期落；5–8 期候选，开工前需按决策边界重裁） | 对话智能八期：调度与止损分寸是后续候选 |
| [interjection-inline-sideline.md](interjection-inline-sideline.md) | 插话当前权威（有尾刀） | 三值 inline/sideline/new_task 二分制；P2 fold 退役待执行（insertionMessaging.ts 内有下一刀标注） |
| [network-intelligence-2026-10.md](network-intelligence-2026-10.md) | 期 1–3 落，期 4 余主体 | 路由脑接管 runRouted/镜像链/兜底链顺序 + 统一真话模板；GitHub 加速默认智能 auto 已落（v3.5.4） |
| [network-layer-design-2026-11.md](network-layer-design-2026-11.md) | 设计稿（未开工，2026-11-04 拍板） | 单一 NetworkPort + 代理资源化：代理只提供健康/成本，路由按目标类与实测证据决策；含 P0–P3 分期与七项已定决策 |
| [gui-slot-design-2026-12.md](gui-slot-design-2026-12.md) | 设计稿（未开工，2026-12-15 立稿） | GUI 插槽化：固定外壳 + 可替换插槽页 + 数值主题；一级配置型、对话只换局部、默认一键恢复；四项未定见文末 |
| [github-accel-multipath-2026-12.md](github-accel-multipath-2026-12.md) | 已落地代码，未发布（2026-12-12） | GitHub 加速五途径 + 运行时健康学习（落盘排序/死节点沉底/大陆时区先验/updater 多端点）；含西安·中国移动两轮实测与固有限制 |
| [remote-office-bridge-design.md](remote-office-bridge-design.md) | S1/S2 落，S3 未开工 | 会话=事件日志 + 单主宿主；S3 daemon 化是活蓝图 |
| [persona-core-upgrade.md](persona-core-upgrade.md) | 刀 1–9 落（双语未做） | 人格系统行为权威：Character Core → 做事/说话双投影 |
| [presentation-capability-library.md](presentation-capability-library.md) | 刀 1–6 全落（刀 5 真机复验待用户） | 表现形式库：语义卡注册表 + presentation_guide 发现工具，模型自主决策用哪种视觉形式交付 |
| [pure-vs-industry-2026-11.md](pure-vs-industry-2026-11.md) | 现役对照评估（2026-11-05） | pure 4.2.2 与业界 agent 水位对照：七项差异化优势 + 八项差距（按严重度）+ 行动含义 |
| [presentation-pack-blueprint-2026-11.md](presentation-pack-blueprint-2026-11.md) | 设计稿（未开工，2026-11-05 裁定可行分期） | 表现形式包化：一期文本形态包（扫描装载+create 技能，零沙箱）+ 二期沙箱渲染器（挂账等真需求） |
| [parallel-window-utilization-2026-11.md](parallel-window-utilization-2026-11.md) | 三档全落（2026-11-18） | 委派窗口利用：runPool 写入并发化（档一）+ 委派后台执行=工具层 detach（档二，改落点后落地）+ Map-reduce fan-out 教学段（档三） |
| [branch-isolation-merge-design-2026-12.md](branch-isolation-merge-design-2026-12.md) | 设计稿（B-P3a-1/2a 已落 2026-12-04；2b 包装/结算与 GUI 开关、P3a-3 合并出口、P3a-4 披露 UI 已落 2026-12-05） | 支级隔离与合并契约：B-P3a 支级写账 + 三路合并（默认不合、全有或全无；账本含基线/上限/摘要，CLI/GUI 共用原始读口与 `merge_branch` 原子写端口）、B-P3b 显式 worktree、B-P3c relay 追加不建议 |
| [compaction-cache-and-orchestration-design-2026-12.md](compaction-cache-and-orchestration-design-2026-12.md) | 设计稿（A-P0～A-P4、B-P0/B-P1、B-P2 两步、B3.6 已落；B-P3a-1/2a/2b、P3a-3 合并出口与 P3a-4 披露 UI 已落，B-P3b/c 未开工） | 压缩调度改为**观测驱动**（连续命中 defer / 首次 miss 压 / 按发送轮次冷却，无 provider TTL 表）+ 编排自主度下放（分支账本/steer_branch/depends_on/跨批 queued/预算钳制），含判据、分期与红线 |
| [engine-worker-migration-plan.md](engine-worker-migration-plan.md) | 施工计划（2026-11-28：P0/P1 全部 + P2-a/b + P2-d 租约纯核已落；P2-c–P4 未开工，停止条件 2 未判定） | 刀序 P0–P4：闸门、wasm 注入、双平台探针（两端已回填）、save_session 丢写取证、恢复接日志尾/检查点增量（含转录读侧）/水位收口、chat_stream journal、EngineHost 抽壳、Worker 协议纯核 |
| [engine-worker-acceptance.md](engine-worker-acceptance.md) | 验收口径草案（2026-11-30） | Worker 可测判据：主线程长任务、postMessage 帧预算、崩溃恢复、双窗租约与两平台矩阵，附复跑命令 |
| [engine-worker-migration.md](engine-worker-migration.md) | v2 复核修订（2026-11-27，P0 未开工） | 引擎 WebWorker 化：解 M1（JS 自算饱和），不解 M2/M3/M4，也不承担持久化——persist 必须外置（本仓 S1 增量日志 + Rust journal）；跨窗单写归 S3 daemon；双平台差异与分平台验收见 §3.8/§6 |

## 活参考（宪法 / 行为规格 / 操作手册）

| 文档 | 一句话 |
|---|---|
| [pure-positioning-2026-11.md](pure-positioning-2026-11.md) | **定位表述权威**：一句话定义、三条原则、三层结构、不做清单与走偏信号（2026-11-05 定稿） |
| [multi-agent-self-evolving-architecture.md](multi-agent-self-evolving-architecture.md) | 多 agent × 自进化北极星（防缠三原则），上游宪法 |
| [session-persistence-and-transcript.md](session-persistence-and-transcript.md) | 会话持久化与界面转录架构（V3 快照 + 事件日志） |
| [auto-continue-design.md](auto-continue-design.md) | 长任务自动续跑行为规格 |
| [channel-gateway-design.md](channel-gateway-design.md) | 通道网关总体架构（未落部分见文内状态行） |
| [cn-im-channels.md](cn-im-channels.md) | 飞书/钉钉/QQ 已落，企微仍是设计稿 |
| [channel-setup.md](channel-setup.md) | 通道对接操作手册 |

## 分析与改进计划

> 注记（2026-11-05）：10 月及以前的对比评估文档已清理（git history 可考），现役对比评估为活跃蓝图区的 [pure-vs-industry-2026-11.md](pure-vs-industry-2026-11.md)；旧档中仍有效的未落项：瓶颈视图无 UI 消费者、父回合 checkpoint 未实现、CLI 插话输入路未接（cliHarness.ts:542）。

| 文档 | 一句话 |
|---|---|
| [agent-comparison-2026-12.md](agent-comparison-2026-12.md) | pure 与 opencode / Hermes / Codex / Claude Code 的机制面横向对照（2026-12-01，v4.11.7） |
| [two-legs-plan-2026-11.md](two-legs-plan-2026-11.md) | 双腿定位（能力供给 × 模型代际）差距判定与 W1–W5 施工计划；含可复现基线（2026-11-03） |
| [agents-md-design-review.md](agents-md-design-review.md) | AGENTS.md 设计评审：与 Claude Code / opencode 2.x 的加载机制与职责对照，pure 的优缺点与 P0–P2 改进（P0 已落地） |
| [pure-positioning-audit-2026-11.md](pure-positioning-audit-2026-11.md) | 定位审计（外部视角五维差距扫描，2026-11-04） | 大部分 Phase 建议已是完成时；净增量「模型主导自进化」与 11-03 定调同向，作 P3 候选参考而非施工单 |
| [model-voice-dual-channel-audit-2026-12.md](model-voice-dual-channel-audit-2026-12.md) | 审计 + 落地 + 交叉复核补强（2026-12-08 审，12-09 落 §八、补 §九/B11；基线 `d494e50`→`6fb59e0`/`cc6c2ed8`） |
| [adr-model-voice-dual-channel-2026-12.md](adr-model-voice-dual-channel-2026-12.md) | 对内方言 / 对外人话的边界定稿：词表、两级可见性、思考口径、三端降级、被否决方案 |
| [language-directive-wiring-2026-12.md](language-directive-wiring-2026-12.md) | 语言指令接线根因与判例（2026-12-09 落，`8fa01f0d`）：指令 11-06 起未进请求、装配层兜底、子 agent 3/5 vs 0/5，连带 AGENTS v4 乒乓 |
| [evals/ab-short-request-2026-11-20.md](evals/ab-short-request-2026-11-20.md) | 短请求思考档真实任务 A/B（v4.9.6 vs main）：确认不再降档；一次性记录，5 题两档全过、评测集已饱和，下一缺口是验收绿后的停止纪律 |
| [evals/ab-stop-at-green-2026-11-21.md](evals/ab-stop-at-green-2026-11-21.md) | 验收即停提醒的真实 A/B（`8175fa8`）：300 文件 fixture 两臂绿后回合都是 1，**未测出收益**；长尾需多失败任务形态才能显形 |
| [evals/turn-progress-baseline-2026-11-21.md](evals/turn-progress-baseline-2026-11-21.md) | 回合级「无进展」基线（`5ac6329`，17 个 fixture）：重复调用几乎不存在（>=3 次 0/17），无写入连中位 3——重复类判据不加、无写入阈值会误报 |
| [benchmark-vs-mature-agents-2026-12-11.md](benchmark-vs-mature-agents-2026-12-11.md) | 对标 Codex / Claude Code / OpenCode 的过度思考、重复验证与上下文浪费审视：P0–P2 清单与阶段 0–5 施工记录 |
| [benchmark-conclusions-stages-0-5-2026-12-11.md](benchmark-conclusions-stages-0-5-2026-12-11.md) | 阶段 0–5 结论文档（`ece4537`）：各阶段默认值与真机读数、硬档在多阶段验收上的误伤实证、翻默认的三条判据 |
| [evals/pure-vs-freebuff-bigscreen-2026-11-23.md](evals/pure-vs-freebuff-bigscreen-2026-11-23.md) | 大屏任务同题真机 A/B：首轮两臂零交付、均死于坏图片 400；修复后能交付但 900s 未收尾，暴露并行 worker 共写同一文件的拼接残片 |

## 其他

- [screenshots/](screenshots/) — README 用图（UI 截图、架构对比 SVG）。
- [incident-2026-11-15-boot-splash.md](incident-2026-11-15-boot-splash.md) — 已结案复盘：Node 全局 `Buffer` 进 GUI bundle 导致主 chunk 求值期崩溃、应用卡在 boot splash；含兜底为何失效与取证缺口。
- [windows-drag-forensics-2026-12.md](windows-drag-forensics-2026-12.md) — Windows 无边框标题栏拖动的**真机取证清单**（给用户照着走）：构建阀值、环境五行、启动自检行、八步动作矩阵、台账行判读与回传最小包；开发机无 Windows，未落项依赖真机回传。

## 仓库根目录

根目录只保留：`README.md` / `README_zh.md` / `CHANGELOG.md` / `AGENTS.md` / `SIGNING.md`。历史进度日志已封账归档（`archive/改进进度记录.md`，止于 v3.4.2）；此后的进度实践 = 各设计文档内嵌 ✅ 落地标注 + CHANGELOG。
