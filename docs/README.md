# pure 文档索引

> 对齐时点：2026-12-15（v4.13.14；本次归档 21 份老化/被取代/已实施或已退役文档并更新索引）。纪律：文档描述与实现冲突时，**以代码为准**；活文档要求文头带状态行 + commit 锚。已归档文档在 [`archive/`](archive/)，只作历史考据，**不得作为当前开发或更新的依据**（归档原因见 [archive/README.md](archive/README.md)）。

## 活跃蓝图（按需读，开发前对口径）

| 文档 | 状态 | 一句话 |
|---|---|---|
| [intelligent-context-switching-2026-12.md](intelligent-context-switching-2026-12.md) | 设计稿（待评审，2026-12-26） | 智能上下文切换：轻聊/任务双档、同会话动态升降档、任务档有界窗口 + 摘要/滑动窗口；含实测依据、替代方案否决与分期验收 |
| [desktop-app-extension-design-2026-12.md](desktop-app-extension-design-2026-12.md) | 设计稿（P0–P3 核心已落地，2026-12-27） | 桌面应用智能：已编译应用（Electron/Tauri/.NET/原生等）的侦察、AppMap、运行时与 UI 理解、扩展缝决策、安全改动与回滚；含 P0–P3 分期与参考案例 |
| [desktop-app-extension-templates.md](desktop-app-extension-templates.md) | 模板（P2，2026-12-27） | 桌面应用扩展模板：T0 外部扩展、T1 副本资源改动、T2 Hook 确认与重签、T3 边界、P3 rizin/Frida 模板、交付清单 |
| [decision-boundary-2026-11.md](decision-boundary-2026-11.md) | 铁律权威（v4.2.0 起） | 四分归属判据（模型决策/系统手脚/物理不变量/契约）+ 准入铁律 |
| [framework-reform-2026-11.md](framework-reform-2026-11.md) | 当前框架权威 | 薄 harness 审计与四期规划：四期已落（2026-11-01）；提示词/形态判定/终态验收（≈4k tk）的唯一准确口径 |
| [conversational-intelligence-upgrade.md](conversational-intelligence-upgrade.md) | 主线蓝图（1–4 期落；5–8 期候选，开工前需按决策边界重裁） | 对话智能八期：调度与止损分寸是后续候选 |
| [interjection-inline-sideline.md](interjection-inline-sideline.md) | 插话当前权威（有尾刀） | 三值 inline/sideline/new_task 二分制；P2 fold 退役待执行（insertionMessaging.ts 内有下一刀标注） |
| [interject-ux-polish-2026-12.md](interject-ux-polish-2026-12.md) | 已定稿并落地（2026-12-22，`2d47661`） | 插话提交到上屏之间的输入框手感（文案 + 轻反馈），不改裁决/闸门/回显时机 |
| [network-intelligence-2026-10.md](network-intelligence-2026-10.md) | 期 1–3 落，期 4 余主体 | 路由脑接管 runRouted/镜像链/兜底链顺序 + 统一真话模板；GitHub 加速默认智能 auto 已落（v3.5.4） |
| [network-layer-design-2026-11.md](network-layer-design-2026-11.md) | 设计稿（未开工，2026-11-04 拍板） | 单一 NetworkPort + 代理资源化：代理只提供健康/成本，路由按目标类与实测证据决策；含 P0–P3 分期与七项已定决策 |
| [github-accel-multipath-2026-12.md](github-accel-multipath-2026-12.md) | 已落地并随 v4.13.10 发布（2026-12-12） | GitHub 加速五途径 + 运行时健康学习（落盘排序/死节点沉底/大陆时区先验/updater 多端点）；含西安·中国移动两轮实测与固有限制 |
| [remote-office-bridge-design.md](remote-office-bridge-design.md) | S1/S2 落，S3 未开工 | 会话=事件日志 + 单主宿主；S3 daemon 化是活蓝图 |
| [persona-core-upgrade.md](persona-core-upgrade.md) | 刀 1–9 落（双语未做） | 人格系统行为权威：Character Core → 做事/说话双投影 |
| [presentation-capability-library.md](presentation-capability-library.md) | 刀 1–6 全落（刀 5 真机复验待用户） | 表现形式库：语义卡注册表 + presentation_guide 发现工具，模型自主决策用哪种视觉形式交付 |
| [presentation-pack-blueprint-2026-11.md](presentation-pack-blueprint-2026-11.md) | 设计稿（未开工，2026-11-05 裁定可行分期） | 表现形式包化：一期文本形态包（扫描装载+create 技能，零沙箱）+ 二期沙箱渲染器（挂账等真需求） |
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
| [remote-session-control-2026-11.md](remote-session-control-2026-11.md) | 远程会话观察与指挥：手机经通道看桌面业务（P1 已落；2026-12-12 补移动办公入口） |

## 分析与改进计划


| 文档 | 一句话 |
|---|---|
| [duplicate-read-audit-2027-01.md](duplicate-read-audit-2027-01.md) | 重复读/重复调用调查与按文件指纹复用方案（2027-01-01，基线 `4224b704`）：162 会话统计 + 7 场景对照，根因是无关写入/命令清空全部读缓存；Node/Rust 按文件指纹缓存与定向失效已落地，含测试与验证记录 |
| [web-retrieval-efficiency-audit-2026-12-30.md](web-retrieval-efficiency-audit-2026-12-30.md) | 联网检索效率审计与改造计划（2026-12-30，基线 `2b835c95`）：live 档结构化天气工具不可达、`extractLocation` 解析失效、相关性门过松、重复检索无账本、失败噪音与固定前缀成本；含三批改造计划与重放验收指标 |
| [eval-2026-12-30-real-machine-cases.md](eval-2026-12-30-real-machine-cases.md) | 三档真机案例复测（2026-12-30，v4.15.6）：CLI 权限确认后输入失效、验证守卫交接静默丢转录、Python/shell 验证脚本漏管；含纯 CLI 实测数据与 Freebuff 对照受限说明 |
| [audit-2026-12-24-gui-game-eval.md](audit-2026-12-24-gui-game-eval.md) | 游戏返工真机案例复盘（2026-12-24）：三批机制已落地（上游短阶梯、60k 裁剪、编号契约、交接卡、验证卫生/守卫、模糊反馈先问、用量观测；第三批修「回合落定后界面停在正在生成」、模型切换披露与恢复入口、验证落点拒写/已通过复用），低缓存命中排查结论见 §6.3 |
| [agent-comparison-2026-12.md](agent-comparison-2026-12.md) | pure 与 opencode / Hermes / Codex / Claude Code 的机制面横向对照（2026-12-01，v4.11.7） |
| [product-remediation-plan-2026-12.md](product-remediation-plan-2026-12.md) | 收敛与优化落地计划（2026-12-28，进行中，基线 `e7c264f5`）：P0 观测/基线 → P1 上下文切换 → P2 压缩升级 → P3 功能面收敛 → P4 工程与评测 |
| [architecture-review-2026-12.md](architecture-review-2026-12.md) | 独立架构审查（2026-12-13，对 v4.13.10 代码面）：现状、四项修复复核与后续关注点 |
| [capability-audit-2026-12-11.md](capability-audit-2026-12-11.md) | 能力审视（2026-12-11）：方言、业务效率、智能三条链路的现行实现与真机数据 |
| [跨回合重复命令去重方案-2026-12-06.md](跨回合重复命令去重方案-2026-12-06.md) | 跨回合重复命令去重：第 1–4 步已落、灰度默认关闭，待真机三案例复跑 |
| [model-voice-dual-channel-audit-2026-12.md](model-voice-dual-channel-audit-2026-12.md) | 审计 + 落地 + 交叉复核补强（2026-12-08 审，12-09 落 §八、补 §九/B11；基线 `d494e50`→`6fb59e0`/`cc6c2ed8`） |
| [adr-model-voice-dual-channel-2026-12.md](adr-model-voice-dual-channel-2026-12.md) | 对内方言 / 对外人话的边界定稿：词表、两级可见性、思考口径、三端降级、被否决方案 |
| [language-directive-wiring-2026-12.md](language-directive-wiring-2026-12.md) | 语言指令接线根因与判例（2026-12-09 落，`8fa01f0d`）：指令 11-06 起未进请求、装配层兜底、子 agent 3/5 vs 0/5，连带 AGENTS v4 乒乓 |
| [evals/ab-short-request-2026-11-20.md](evals/ab-short-request-2026-11-20.md) | 短请求思考档真实任务 A/B（v4.9.6 vs main）：确认不再降档；一次性记录，5 题两档全过、评测集已饱和，下一缺口是验收绿后的停止纪律 |
| [evals/ab-stop-at-green-2026-11-21.md](evals/ab-stop-at-green-2026-11-21.md) | 验收即停提醒的真实 A/B（`8175fa8`）：300 文件 fixture 两臂绿后回合都是 1，**未测出收益**；长尾需多失败任务形态才能显形 |
| [evals/turn-progress-baseline-2026-11-21.md](evals/turn-progress-baseline-2026-11-21.md) | 回合级「无进展」基线（`5ac6329`，17 个 fixture）：重复调用几乎不存在（>=3 次 0/17），无写入连中位 3——重复类判据不加、无写入阈值会误报 |
| [watchpoints-2026-12.md](watchpoints-2026-12.md) | 观察关注点与已知取舍（2026-12-20 建，基线 `b8bfbdc8`）：已检查但暂不改的压缩复注、重叠读、命令复用、端点缓存与既有测试失败；后续观测到信号时按记录改进 |
| [benchmark-vs-mature-agents-2026-12-11.md](benchmark-vs-mature-agents-2026-12-11.md) | 对标 Codex / Claude Code / OpenCode 的过度思考、重复验证与上下文浪费审视：P0–P2 清单与阶段 0–5 施工记录 |
| [benchmark-conclusions-stages-0-5-2026-12-11.md](benchmark-conclusions-stages-0-5-2026-12-11.md) | 阶段 0–5 结论文档（`ece4537`）：各阶段默认值与真机读数、硬档在多阶段验收上的误伤实证、翻默认的三条判据 |
| [evals/pure-vs-freebuff-bigscreen-2026-11-23.md](evals/pure-vs-freebuff-bigscreen-2026-11-23.md) | 大屏任务同题真机 A/B：首轮两臂零交付、均死于坏图片 400；修复后能交付但 900s 未收尾，暴露并行 worker 共写同一文件的拼接残片 |

## 其他

- [screenshots/](screenshots/) — README 用图（UI 截图、架构对比 SVG）。
- [windows-drag-forensics-2026-12.md](windows-drag-forensics-2026-12.md) — Windows 无边框标题栏拖动的**真机取证清单**（给用户照着走）：构建阀值、环境五行、启动自检行、八步动作矩阵、台账行判读与回传最小包；开发机无 Windows，未落项依赖真机回传。

## 仓库根目录

根目录只保留：`README.md` / `README_zh.md` / `CHANGELOG.md` / `AGENTS.md` / `SIGNING.md`。历史进度日志已封账归档（`archive/改进进度记录.md`，止于 v3.4.2）；此后的进度实践 = 各设计文档内嵌 ✅ 落地标注 + CHANGELOG。
