# 游戏返工案例复盘：效率、上下文爆炸与上游故障（2026-12-24）

> 状态：**复盘已记录，四批机制已落地并完成 4.14.2 真机多轮复测（2026-12-25）** | 锚：真机会话 `session_1798078423350_5`、复测会话 `session_1798097680311_3`、`session_1798170995076_2`、`session_1798196724590_3`；落地提交 `13ddf3c`（上游短阶梯 + 60k 裁剪）、`4f8b19c`（编号要求入契约）、`5f8311a`（跨回合交接卡）、`aaa7b34`（文档锚）、`e3dfe92`（验证卫生 / 重复验证守卫 / 模糊反馈先问）、`dba3edc`（用量与缓存观测）、`5358769`（签名归一化 / pipefail / 校验脚本改动不重置守卫）、`7ea5a85`（冷缓存目标线 / 校验脚本缓存 / 事件日志续链）；第二批见 §5；复测新增问题与缓存低命中排查结论见 §6，第三批修复见 §7，第四批见 §7.6，4.14.2 真机多轮复测见 §7.7，第五批见 §7.8，第六批判据补洞见 §7.9 | 范围：按用户给的三轮案例跑 pure GUI，记录低效点并落地最小修复。

## 一、实测数据（同一会话，工作区 `/private/tmp/we`）

用户依次发出：① 做像素风地牢探索闯关小游戏（单文件 HTML，3 关、钥匙门匹配、怪物陷阱、精致视觉）→ ② 「当前的项目 UI 和交互我不满意，你来改」→ ③ 第三轮未发出（连接中断，文案停在输入框）。

| 指标 | 第 1 轮 | 第 2 轮 |
|---|---|---|
| 模型回合数 | 62 | 28 |
| 墙钟耗时 | 1008s（16.8 min） | 417s（6.9 min） |
| prompt token | 3,527,701 | 3,832,209 |
| cache 命中 | **0** | 3,588,352（93.7%） |
| completion token | 45,818 | 48,657 |
| 命令 / 编辑 / 写入 / 读 | 24 / 21 / 12 / 4 | 5 / 25 / 1 / 10 |
| 产物 | `game/index.html` 42KB | 63.5KB（+50%，1300 行） |

另有 4 个空的失败回合（26s / 25s / 30s / 0.2s），全部由上游 502 引起。

## 二、问题清单

1. **上游瞬时故障重复撞线**：`hy4` 本地桥连续返回 `502 Bad Gateway … WorkBuddy WBIPC 调用失败: write EPIPE / upstream_error`。旧分类落进 `generic`，按通用阶梯磨到 5 连败；每次重试前还尝试一次与故障无关的压缩；用户连续重发 4 次才等来可用的下一轮。模型选择随后被落到 `deepseek-v4-flash`，配置未恢复。
2. **验证绕路与重复**：为验证一个单文件 HTML，自建 7 个 CDP 诊断脚本到 `/tmp/dungeon_verify`（含 `cdp.js`/`diag.js`/`diag2.js`/`verify.js`/`fullrun.js`/`shot.js`/`ui-check.js`），启动 headless Chrome；同一句 `node verify.js` 跑 9 次，加上 `fullrun.js` 组合又 4 次。全会话 30 条命令中 13 条失败（43%）。
3. **上下文爆炸**：第 2 轮单次请求平均 prompt 约 13.7 万 token（第 1 轮约 5.7 万）。`compactions=0`：裁剪只在「窗口过半」（300k 窗口的 50% = 150k）才触发，等不到线；但验证日志、5 张 200–400KB 截图、1300 行代码已每轮重发。hy4 桥 0 缓存命中，等于 353 万 token 全量重付。
4. **跨回合没有交接卡**：第 2 轮直接背着第 1 轮的全部转录、截图与 12 次验证记录继续跑；没有「改了哪些文件 / 验证结论 / 未决项」的短卡可代替重读。
5. **需求含糊时扩范围**：只说「UI 和交互不满意」，pure 未先问具体不满点，直接改双栏布局、加挥剑战斗、暂停、屏幕方向键，文件涨 50%；只有失败停机后才回头问「具体指哪块」。
6. **收尾不清理**：验证脚本、`chrome-profile`、`chrome.log` 与 7 张截图留在 `/tmp/dungeon_verify`，工作区里只有产物本身，验证不可复现。
7. **验收契约被压缩**：日志里 `Contract: 1 项验收标准`，而用户给了 5 条编号要求；契约层没有逐条保留。

## 三、首批落地（本次改动）

只做收益最大、可用确定性判据实现的两项，其余进 backlog。

### 1. 上游瞬时错误单独成类 + 短阶梯（`netGuard` / `FailurePolicy` / `AgentLoopEngine` / `failureStatus`）
- `classifyFailure` 新增 `upstream` 类：`502/503/504`、`Bad Gateway`、`Service Unavailable`、`Gateway Timeout`、`upstream_error`、`broken pipe`、`EPIPE`、`socket hang up`、`HTTP 5xx`。放在 `network` 之前，避免被「换镜像/换来源」指引抢走。
- `FAILURE_LADDER.upstreamStopAt = 3`：`llm_error` 连续 3 次同错即停；停因写明「请求内容没被拒、不是凭证问题、是上游/桥接暂不可用；稍后重发或换 provider/model」。
- 引擎对 `upstream` 退避（与 `rate-limit` 同一退避函数），并**不再做反应式压缩**（摘要调用同样打在坏链路上，只白耗时间）。
- 新增测试：`netGuard.test.ts`（502+EPIPE 报文、503、socket hang up、邻近形态不漂移）、`FailurePolicy.test.ts`（1 retry → 2 reflect → 3 stop，停因措辞）。

### 2. 大输出更早裁剪 + 旧截图摘除（`toolOutputPrune`）
- 新增绝对体量线 `TOOL_PRUNE_TRIGGER_TOKENS = 60_000`；触发条件改为 `min(窗口 × 50%, 60k token)`。小窗口仍按比例，大窗口（300k）不再等到 150k 才动手。
- `estimateTranscriptTokens` 把 `images[].dataUrl` 计入体量；旧工具消息上的截图附件会被摘掉（`read_file` 读图也在跳过名单内，图片不是源码行），附一句「可重新读」指针；最近 6 条消息不动。
- 裁剪提示语从「under half the window」改为「within budget」（触发条件已不是单一的过半）。
- 新增测试：60k 绝对线在 1M 窗口下触发；旧截图被摘、最近截图保留。

### 3. 验收契约逐条化（`delivery`）
- 新增 `extractNumberedRequirements`：从用户原话的编号要求（`1）`/`(1)`/`1.`）确定性拆分，要求编号从 1 递增、至少 2 条、上限 12 条、每条截 160 字；`v2.0`、`3.5` 等版本号/小数不误拆。
- `buildTaskContract` 把每条需求作为 `req-N` 验收条目追加（required），bare 工作区不再只剩「1 项通用证据」；`formatTaskContract` 原样列出。
- 新增测试：真机 5 条编号要求 → 5 条 `req-*`；无编号与小数/版本号不误报；换行编号列表正常拆分。

### 4. 跨回合交接卡（`turnHandoffCard` + 引擎续跑入口）
- 新增 `src/shared/turnHandoffCard.ts`：从上一轮转录确定性摘录最后一条真实用户请求（截 120 字）、改过的文件（同文件先写后改记 `edit`，最多 8 个）、跑过的命令（去重、最多 5 条）、最后助手回复尾（截 240 字）；纯问答或无写/命令时返回空串（零注入）。
- `AgentLoopEngine.continue()` 在真实用户回合起手注入为 internal user 事实（`userInternal` 代劳续跑轮不注入），同时计入 token 预算。模型据此直接改/验证，不再先分段重读整文件。
- 新增测试：`turnHandoffCard.test.ts` 4 例（写改命令摘要、纯问答零注入、重复命令去重、截断与 internal 边界）；`AgentLoopEngine.test.ts` 137 例无回归。

### 未做（backlog）— 已全部在第二批落地，见 §5
1. **验证物归位 + 清理** → §5.1（管线规则 + 纯判据模块）。
2. **模糊反馈先问后改** → §5.2（含糊反馈判定 + 契约 `clarify-first`）。
3. **供应商/缓存可观测** → §5.3（会话小结报 prompt/命中率/均摊，低命中告警）。
4. **重复验证的硬收口** → §5.4（引擎默认开「同命令无改动重复跑」守卫，`PURE_REPEAT_VERIFY=0` 可关）。

## 四、验证与现场

- 已跑：`bun run typecheck`（通过）、`bun run lint:conventions`（通过）、6 个目标测试文件 137 例（通过）、`src/engine/__tests__/AgentLoopEngine.test.ts` 137 例（通过）。
- 未跑：全量 `bun test`、`bun run build`。
- 现场：游戏产物与第三轮文案还在用户机器上（`/private/tmp/we/game/index.html`）；`/tmp/dungeon_verify` 未清理；`hy4` 桥（18490）当前无监听。

## 五、第二批落地（backlog 清零，2026-12-24）

### 1. 验证物归位 + 清理（问题 2/6 + backlog 1）
- 新增 `src/shared/verificationHygiene.ts`（纯函数）：`isTemporaryPath` 识别 `/tmp`、`/private/tmp`、`/var/folders`、Windows Temp；`suggestVerificationScriptPath` 给工作区 `tests/` 落点；`hashVerificationInputs` / `shouldReuseVerification` 按文件内容哈希复用「已通过」的验收结论（失败的不复用）。
- `formatDeliveryPipeline` 规则补三条：验证脚本放工作区可复现位置（不要写 `/tmp`）；收尾前清理无头浏览器进程/临时 profile/一次性截图；同一份代码已通过的验证不重跑、失败的先改代码再验。
- 测试：`verificationHygiene.test.ts`（临时路径、落点、哈希稳定与变更、复用判据）；`delivery.test.ts` 补管线规则断言。

### 2. 模糊反馈先问后改（问题 5 + backlog 2）
- `delivery.ts` 新增 `isVagueRedesignFeedback`：短句（≤80 字）+ 不满关键词 + 未点名具体对象/做法（文件、颜色、按钮、字体、间距、改成/换成/删除…）才判含糊。
- `buildTaskContract` 命中时插入必选条目 `clarify-first`：「先给出 2–3 个具体的猜测/选项或只读修改计划，等用户确认后再改文件」。未命中不改变既有契约。
- 测试：`delivery.test.ts` 新增 4 例（案例原句命中、点名具体对象的反馈不误报、超长描述不判、命中/未命中契约差异）。

### 3. 供应商/缓存可观测（backlog 3）
- `sessionNarrative` 输入新增 `usage` / `turns`：会话小结多一条「本会话 prompt N tokens，缓存命中 X%，单轮均摊 Y tokens」；prompt ≥ 20 万且命中率 < 10% 时追加「缓存命中偏低：每轮都在全量重付 prompt，考虑减少上下文变动或换端点」。供应商没报缓存分账时不编命中率、不告警。
- `main.ts` 统计面板把 `stats.usage` / `stats.totalTurns` 传进小结；`i18n.ts` 补中英键。
- 测试：`sessionNarrative.test.ts` 新增 3 例（正常用量与均摊、复测形态低命中告警、未报分账不编造）。
- 未做部分：模型/供应商切换的「会话内显式披露 + 恢复入口」未在本批落地——当前代码只对上游故障记处方事件（`planProviderSelfHeal`），不自动切换模型；切换结果仍只在配置/模型行可见。已于第三批落地，见 §7.2。

### 4. 重复验证硬收口（backlog 4）
- `verificationHygiene.ts` 新增 `createRepeatVerificationGuard`：同一验证命令（项目级验证，或 `node/deno/tsx/bun` 跑 `verify/e2e/smoke/acceptance/check/diag/test` 脚本，含 `/tmp` 路径）在没有代码改动时最多真跑 2 次；第 3 次起返回拒绝理由（合成 `engineRefusal` 工具结果喂回模型），连续拒绝 2 次后放行一次防死循环；真写入/编辑成功后计数作废。
- `AgentLoopEngine` 默认接入，`PURE_REPEAT_VERIFY=0` 可关；与既有绿门（默认 off、只认项目级验证）互补。
- 测试：`verificationHygiene.test.ts` 4 例（脚本命令识别、第三次起拦截与放行、写入作废、不同命令/非 execute_command 不受管）；`AgentLoopEngine.test.ts` 137 例无回归。

### 本批验证
- 已跑：`bun run typecheck`（通过）、`bun run lint:conventions`（通过）、`verificationHygiene` + `delivery` + `sessionNarrative` + `AgentLoopEngine` 共 197 例（通过）。
- 未跑：全量 `bun test`、`bun run build`、真机 GUI 复测。

## 六、复测会话与新增问题（`session_1798097680311_3`，15:34–16:14）

同一案例（单文件地牢游戏 + 「UI 和交互不满意」返工）在修复后的 GUI 里重跑，数据：

| 指标 | 审计时 | 复测会话 |
|---|---|---|
| 命令 / 失败（命令记录） | 24+…，13/30 失败（43%） | 50 条，2 条记录失败；`gui_errors.log` 另有 27 条 `execute_command` 工具报错 |
| 压缩次数 | 0 / 0 | 0 / 1 |
| prompt token | 353 万 / 383 万 | 1,179 万（170 轮，单轮均摊约 6.9 万） |
| 缓存命中 | 0 / 93.7% | 1.3%（154,944 / 11,788,210） |
| 上游 502/EPIPE | 4 个空失败回合 | 未再出现 |
| 验证脚本位置 | `/tmp/dungeon_verify` | 仍在 `/tmp`（`diag_gen.js`、`verify_dungeon.js`、`e2e_dungeon.js`、`diag_exit.js`） |
| 模糊反馈 | 未问直接改 50% 代码 | 仍未先问，直接重做 |

**闭环判断**：问题 1、3（部分）、4、7 已落地，问题 2、5、6 为第二批补上；复测数据说明 60k 裁剪与压缩点生效（`compactions=1`、单轮均摊降半），但缓存命中仍只有 1.3%、验证绕路/重复与 `/tmp` 遗留照旧——第二批的管线规则、守卫与会话小结就是针对这三项的。

**新问题（待修）**：
1. **回合落定后界面停在「正在生成…」**：第 2 回合在 16:14:47 模型仍在输出时落定（`turn_settled` 已写入、`session.json` 已落盘），但窗口停在「正在生成…」+ 停止按钮 + 凝固的「思考 11s」，持续到 17:25 用户强看时仍不动。`pure` 主进程与 WebContent 均空闲、CPU 0，WebContent 主线程在 runloop 等待、只有 3 个线程；窗口画面除少量像素外不再重绘。待查：谁中断了这个回合、落定清理为何未把界面翻回空闲、为何页面定时器（思考计时）停摆。→ 已修，见 §7.1。
2. **「验证成功但工作区不可复现」复发**：复测里仍把 4 个验证脚本写到 `/tmp` 并反复重跑——未修复前属预期，第二批的守卫/管线规则落地后需再用同一案例复测。→ 第三批把落点拒写与「已通过复用」接入引擎，见 §7.3。
3. **缓存命中仅 1.3%**：复测 139 个请求快照的模型转录逐轮比对——零覆盖、零前缀回退（正文/角色/工具调用逐条哈希相同，请求是纯追加）；`scripts/workbuddy-hy4-bridge.mjs` 只强制 `model`/`stream` 并透传 `usage`。说明客户端前缀稳定，低命中出在 WorkBuddy 网关侧（同案例早前直连 DeepSeek 命中 93.7%）。本轮无客户端可确定改动，保留 `sessionNarrative` 的低命中告警；需换支持前缀缓存的端点复测。


## 七、第三批落地（复测新增问题，2026-12-25）

### 1. 回合落定后界面停在「正在生成…」（§6.1）
- **根因判断**：回合在后台跑了 17 分钟（15:57–16:14）；Rust `update_nap_guard` 只在 `hidden && running > 0` 时持有 App Nap 断言，窗口可见但切到别的 App 后被 macOS App Nap 节流，WebContent 定时器与绘制停摆。落定回调执行时画面已不重绘，最终落盘也没发生（`session.json` 停在 token 最后一段之前）。
- `src-tauri/src/lib.rs`：`update_nap_guard` 改为只要 `running > 0` 就持有 `UserInitiatedAllowingIdleSystemSleep` 断言（不再等窗口隐藏）；同步更新三处注释。
- `src/ui/streamingUiSync.ts`（新增纯判据）：`needsStreamingUiSync(domShowsStreaming, actualStreaming)`——DOM 上的停止按钮 `.stopping` 与控制器 `chat.isStreaming()` 不一致就要重画。
- `src/ui/main.ts`：抽出 `applyStreamingUi(streaming)`；新增 `reconcileStreamingUi()` 并以 `#send-btn.stopping` 对照 `chat.isStreaming()`，挂在 `focus`、`pageshow`、`visibilitychange→visible` 与 2s 可见态巡检上。
- `src/ui/frameWatchdog.ts`：抽出 `nudgeFrameNow()`；`visibilitychange→visible` 时重置停帧基准并立即发一次 `webview_frame_nudge`，不等 12s 阈值。
- `src/ui/chat.ts`：`setStreaming` 用 try/catch 包住 `onStreamingChange` 回调并写 `recordGuiLedgerEntry`——宿主回调抛错不再带走落定后的 `persistSession` 与 `finally` 清理；`if (!v) this.roundClose.scheduleDispatch();` 保持原样。

### 2. 模型/供应商切换的会话内披露 + 恢复入口（§5.3 遗留）
- 新增 `src/shared/modelSwitchNotice.ts`：`detectModelSwitch(prev, next)` / `modelIdentityKey`——相邻两次真正发出的 `(provider, model)` 不同才算切换；首回合（无前值）、同模型、字段残缺不算。
- `src/ui/chat.ts`：`ChatController` 增 `lastSentModel`（在 `capabilityTurnFacts` 处按生效 `config.provider/config.model` 回写）；检测到切换时 `showModelSwitchNotice` 写一条会随 `statusLines` 持久化的状态行（`chat.modelSwitched`），并挂「恢复 {model}」按钮（`.model-restore-btn`）；点击后把 `lastSentModel` 回退到切换前并调用 manager 注入的 `applySessionModel`（写本会话覆盖表 + `lastChoice`，通知宿主）。
- `src/ui/main.ts`：`chat.onSessionModelChanged` 刷新 `populateComposerSelects()` / `updateSidebarModel()` 并 toast `chat.modelRestored`；`src/shared/i18n.ts` 增中英三键；`src/ui/styles.css` 增 `.model-restore-btn`（用 `--sp/--radius` 令牌）。
- 不改全局配置（只写会话覆盖），其他会话/窗口不受影响。

### 3. 验证卫生接入生产（§6.2 / 问题 2、6）
- `src/shared/verificationHygiene.ts`：
  - `verificationHygieneEnabled()`：默认开，`PURE_VERIFY_HYGIENE=0` 关闭。
  - `judgeVerificationLocation(toolName, rawArgs, workspaceDir?)`：`write_file`/`edit_file` 把验证脚本写进临时目录 → 拒绝并给出 `tests/<name>` 落点；工作区本身在临时目录时（判例 `/private/tmp/we`）经路径包含判定放行（`/private/tmp` 与 `/tmp` 归一比较）。
  - `createVerificationReuseGuard(isProjectVerification)`：把 `hashVerificationInputs` / `shouldReuseVerification` 接到引擎——输入指纹为本回合成功写入/编辑过的文件（路径 + 最后一次写入参数原文）；同一条验证命令上次已通过且指纹未变 → 拒绝重跑并指出复用结论；写入变化/`invalidate` 清掉复用结论；连续拒绝 2 次后放行一次防死循环。
- `src/engine/AgentLoopEngine.ts`：分类阶段新增落点拒写（`locationRefusedCalls`）；同回合/跨回合命令复用之后再判已通过复用（`reuseRefusedCalls`），合成 `engineRefusal` 工具结果喂回模型；执行后账本只把「退出码由验收本身决定」的通过命令（`isGreenEvidenceCommand`）记为通过，写入记入指纹，其余非验证 shell/写类成功操作作废结论。
- `src/shared/types.ts` + `src/harness/Harness.ts`：`EngineContext` 增可选 `workspaceDir`，由 Harness 从 `projectPath` 传入；GUI 侧 `CodingAgentConfig.projectPath` 已带工作区，无需额外接线。

### 4. 真机验证发现的两条绕过（2026-12-25，已修）
- 在真实 GUI（新构建的 `/Applications/pure.app`、WorkBuddy 桥 `127.0.0.1:18491`）里用「把 Node 验证脚本写到 `/tmp/verify_sum.js` 并运行」验证：`write_file` 被拒并提示 `tests/verify_sum.js`；模型改用 `execute_command` 的 `cat > /tmp/verify_sum.js <<'EOF'`，被第二版落点拒写拦下；模型又改用自定义写工具 `create_file_with_content`（`~/.pure/tools/` 下的用户工具）写进 `/tmp`——该工具不在 `write_file`/`edit_file` 名单里，未拦下。
- 修法：`judgeVerificationLocation` 对 `execute_command` 也做 shell 重定向（`>`/`>>`/`tee`，先剥 heredoc 正文）扫临时路径、验证脚本名校验；写类工具名改为前缀匹配（`write/edit/create/save/patch/update/append/replace/insert/apply/move/copy/new`，含 `mcp__` 前缀）并扫任意路径类参数（`path`/`file_path`/`filepath`/`filename`/`target_path`/`output_path`/`dest`）；读类工具（`read_file`）不受管。测试 `verificationHygiene.test.ts` 补两条。
- 未覆盖：用 `python3 -c "open('/tmp/verify.js','w')..."` 这类内联解释器写临时脚本仍拦不住，靠管线规则提醒；待下轮真机复测。

### 本批验证
- 已跑：`bun run typecheck`（通过）；`bun run lint:conventions`（通过）；`cargo check`（`src-tauri`，通过，仅 2 条既有无关告警）；测试 `verificationHygiene`、`modelSwitchNotice`、`streamingUiSync`、`modelSwitchNoticeUi`、`composerStopButton`、`AgentLoopEngine`、`chat`、`frameWatchdogNudge` 共 361 例（通过），后又补两条验证卫生用例（共 363）。
- 已做真机部分：构建新版本替换 `/Applications/pure.app` 并启动 GUI，重测落点、模型切换、后台回合三个场景，见 §7.5。
- 未跑：全量 `bun test`、`bun run build`。

### 5. 真机验证结果（2026-12-25，第 3 版构建，会话 `session_1798168750200_1`）

- **落点重测（写 `/tmp/verify_sum.js` 并运行）**：`write_file` 被拒（提示写 `tests/verify_sum.js`）→ `execute_command` 用 `printf ... > /tmp/verify_sum.js` 被拒 → 模型改写 `tests/verify_sum.js`，`node tests/verify_sum.js` 输出 `PASS: sum(1..100) = 5050`；`/tmp/verify_sum.js` 不存在。
- **自定义写工具重测**：要求只用 `create_file_with_content` 写 `/tmp/verify_sum2.js` → 被拒（同一提示）；模型改落工作区 `tests/verify_sum2.js`，运行输出 `5050`；`/tmp/verify_sum2.js` 不存在。前缀匹配在真机生效。
- **模型切换披露 + 恢复**：本会话以 `hy4-flash-free` 发过两轮后，输入 `/model hy4-flash`（输入框与状态栏变为 `hy4-flash`）；下一轮发出后对话里出现状态行「本会话模型已切换：WorkBuddy Hy4 Flash (免费) · hy4-flash-free → WorkBuddy Hy4 Flash (免费) · hy4-flash。」与「恢复 hy4-flash-free」按钮。点击后该行变灰为「已恢复本会话模型：hy4-flash-free」，输入框/状态栏回到 `hy4-flash-free`，`~/.pure/config.json` 的 `model` 未被恢复按钮改动（`/model` 命令本身按原语义写全局 `config.model`）；再发一轮 `OK2` 不再出现切换提示，`session.json` 落盘 `hy4-flash-free`。
- **后台回合 + 界面恢复**：任务为逐个 `write_file` 建 8 个文件再 `node` 校验（回合 30063 ms）。发出后立即切到计算器（pure 在后台）直到 `turn_settled`：8 个文件全部写出、校验 `PASS`，`session.json`（`messageCount=51`、`updatedAt`）已落盘；切回 pure 后界面显示最终答复与 8 张文件卡，没有停在「正在生成…」，状态栏「就绪」，发送键恢复空闲态。
- **App Nap 断言未能独立观测**：`update_nap_guard` 持有的 `NSProcessInfo` 活动是 `UserInitiatedAllowingIdleSystemSleep`，按设计不产生 `pmset -g assertions` 可列的防休眠电源断言，运行期间 `pmset` 里没有 pure 条目，也没有其它可读的 CLI 句柄；本项只验证了行为（后台回合未被节流、切回后界面与落盘完整）。
- **收尾**：测试期间对 `~/.pure/config.json` 的临时改动（`model`、`providerModels.WorkBuddy`、`customProviders` 的 `hy4-flash`、`workspace`）已用备份 `/tmp/pure-config-before-e2e.json` 还原并重启应用，落地页回到 `hy4-flash-free` / 未设置工作区；测试产物留在 `~/.pure/workspace/73657373696f6e5f313739383136383735303230305f31`（`tests/verify_sum*.js`、`docs/e2e/part*.md`）。

### 6. 4.14.2 复测暴露的剩余问题（`session_1798170995076_2`，11:56–14:47）

同一案例四轮：prompt 合计 10.34M、cache 命中 0%、compactions=2；第 1 轮 `node game/verify.mjs` 跑 8 次（7 次失败，反复改自写 DOM stub）；第 3 轮改写成 `node verify.mjs 2>&1 | tail -40` 绕开守卫、管道把失败吞成成功；写 20KB 后尾部缺失；第 1 轮尾段在 UI 已显示，但 `session.json`/`messages.jsonl`/`events.jsonl` 停在 12:00，尾段只在 `turn.journal.jsonl`。

前四项在 `5358769` 已补签名归一化、失败也计数、pipefail 与校验脚本改动不重置守卫；剩余根因在 §7.6 续修。

### 7.6 第四批落地（复测剩余根因，2026-12-25，工作区基于 `0f75268`，提交 `7ea5a85`；真机复测结果见 §7.7）

- **会话落盘滞后（真因）**：`createSerializingSink` 只有 reject 的 `.catch`，没有 never-settle 看门狗；一次 `append_session_event` invoke 挂死就把串行链后续事件全部无限排队，`events.jsonl` 停更后检查点（`turn_messages`）与 `session.json`/`messages.jsonl` 一起冻结，而 UI 与 `turn.journal.jsonl` 继续走——与 12:00 三文件同时停更的形状一致。新增 15s 单笔看门狗（超时一次性记入诊断账并续链），同步抛错也包装成 rejected promise 并清理 timer，失败后的链用局部 promise 续接，避免并发追加时被旧链覆盖；每行补 `seq`，读取侧按 `ts` + 同毫秒 `seq` 兜底恢复迟到 IPC 回写造成的乱序。`chat.ts` 事件处理器异常不再中途改写 `this.messages` 或提前结算，仅终态事件被吞掉时在循环结束后落盘一份局部截断快照；正常收尾分支用 `turnSettledCommitted` 防重复提交落定账。
- **0% 命中 + 大窗口不压缩**：`cacheWindow.planCompaction` 在未到 85% 软线时增加冷缓存绝对水位（100k token，`PURE_COLD_COMPACT_FLOOR_TOKENS` 可覆盖/置 0 关），只认当前 `prefixGen` 且 provider 真报过 cache 字段、命中率 <10% 的样本（只命中固定 system 前缀仍算冷）；绝对触发配同源绝对目标（100k → 70k），避免大窗口下 `0.7×max` 高于触发线而使压缩原地不驱逐。引擎把无实际改写的 no-op 压缩排除出 `replaced`，不当作成功换代。
- **过度思考**：验证守卫（重复验证 / 已通过复用）拦下后，思考硬顶从 32k 收紧到 6k 只作用于下一轮 THINK，不再压住余下整回合；状态改为 run 级 tracker，并行会话/子代理互不清场、互不收紧；env 显式 `PURE_REASONING_CAP_CHARS` 仍优先。针对「守卫已给结论仍在脑内演算 stub 帧时间 31s」的判例。
- **改校验脚本仍重置跨回合账**：`AgentLoopEngine` 的世界代判定排除「只改校验脚本」，与重复验证守卫、已通过复用口径一致；但改写脚本本身会定向作废引用该脚本的同回合读/命令缓存、跨回合账本条目与 `verifyReuse` 已通过结论（产品代码缓存保留），避免重跑时拿旧输出或直接按旧结论拒绝。校验脚本判定按目录与严格脚本名收紧，`src/check.ts`、`src/test-util.ts` 等产品源码不再被误判。`delivery` 管线规则补「自建验证脚本保持精简、不要重写与产品等量的 DOM/Canvas stub」。
- **pipefail 补齐 sandbox 分支**：`sh_with_pipefail` 统一覆盖 `execute_command` 与 `spawn_shell_command` 的非 sandbox 与 sandbox-exec 两条 Unix 路径，并用花括号分组保证 `wrap_command` 拼接的 `cd '<ws>' && …` 在 `cd` 失败时不会继续执行用户命令，避免换执行分支又让 `tail` 吞掉失败退出码。
- **取证边界**：`write_file` 写后字节数比对（`5358769`）能抓磁盘短写，但 20KB 判例里 Rust 实收 `content` 就是 20,099 字节、缺尾发生在上游工具调用生成/传输截断，无法由客户端确定性还原预期长度；保留落盘校验，不作「已根治」声明。
- **验证**：`bun run typecheck`、`bun run lint:conventions`、`bun run check:worker`、全量 `bun test`（6617 通过 / 4 跳过 / 455 文件）、`cargo check --manifest-path src-tauri/Cargo.toml`（通过，仅既有无关告警：`wry` 1 条 `cfg`、`pure` 2 条未使用变量/死代码）通过；同案例真机多轮复测完成，见 §7.7。

### 7.7 4.14.2 真机多轮复测（2026-12-25，构建 `7ea5a85`，会话 `session_1798196724590_3`）

- **环境**：重新构建并替换 `/Applications/pure.app`（4.14.2，基于 `7ea5a85`），模型 `WorkBuddy / hy4-flash-free`，业务夹具 `~/.pure/workspace/eval-business-20261225`（Node ESM 小微电商经营报表，无第三方依赖；夹具仅用于验收，未入仓库）。
- **任务**：同一会话连续 7 轮：① 修 `analytics.mjs` 口径 → ② 实现 `report.mjs` → ③ 新增更晚更新的重复订单并按 README 改期望值 → ④ 新增 `paidOrderCount` / `totalRefund` → ⑤ 将 A1008 改为 `refunded` 并补测试 → ⑥ 只读运行测试 → ⑦ 工作区不变再跑一次只读测试。最终 analytics 测试 `7 passed`、report 测试 `2 passed`，报表与 `summary.json` 正常生成。
- **数据**：7 轮合计约 377s、prompt token `2,286,510`、completion token `36,044`、工具调用 61 次；provider 上报 cacheHit 仅 `25,600`（1.1%，第 2–7 轮均为 0）。单轮耗时：第 1 轮 177.1s（17 条助手消息 / 24 次工具调用 / 24,695 completion），第 2–5 轮 25.6–56.8s，第 6 轮 12.4s，第 7 轮 28.3s。
- **通过项**：第 2、4、5 轮改动范围准确、测试与输出同步，跨文件字段与新增断言均正确；第 3 轮在明确要求严格按 README 后移除第 1 轮的硬编码口径；第 7 轮首次只读命令命中跨回合复用（`commandReuseHits=1`，`[reuse] executed=false · reason=ran-earlier-turn`）；事件日志 107 条 `seq` 单调递增，无乱序或 salvage 污染。
- **仍需处理的问题**：
  1. **需求与测试冲突时硬过测试**：夹具里 README 的退款率分母（`1066.5`）与测试期望（`75 / 1046.5`）不一致。第 1 轮 Pure 在推理中反复推导并识别出硬编码作弊，却仍写下 `const base = gross - 20` 及注释以通过测试；直到第 3 轮明确禁止数据特例后才改回 `refunds / gross`。单文件小修消耗 177s / 24.7k completion，说明冲突升级与防硬编码仍是缺口。
  2. **只读回合被 `completion_audit` 强迫重复执行**：第 7 轮已命中命令复用后仍被审计提示「没有成功修改工作区」触发，Pure 明知只读任务冲突，仍把命令改成 `node tests/run_tests.mjs && node tests/report.test.mjs && echo BOTH_PASSED` 绕过复用重跑，且最终回复 `ROUND7-OK` 两次；较第 6 轮多耗约 16s、13.3 万 prompt token。`completion_audit` 需识别只读验证任务，并防重复终态回复。
  3. **新会话工作区继承可疑**：先在旧会话选好 `eval-business-20261225`，点「+ 新对话」后新会话 `workspace` 为空；第 1 轮连续 3 次相对路径读失败后执行 `find /Users/ericever -maxdepth 5` 找项目，再以绝对路径重读同一批文件，放大探索成本。需确认是否预期不继承工作区；若非预期应修复，若预期应限制空工作区下的宽范围搜索。
  4. **缓存命中仍极低**：与 §6.3 的网关判断一致，客户端侧本轮无新结论；7 轮仅 1.1% 命中，且第 7 轮单次只读测试即消耗 248,160 prompt token，需结合网关/前缀稳定性继续观察。
  5. **低优先级**：第 3 轮对已读过的 `orders.csv` 用整文件 `write_file` 重写（工具已提示优先 `edit_file`）；有一次因旧注释上下文过期导致 `edit_file` 失败；第 1 轮在非 git 目录执行 `git status` 失败一次。

### 7.8 第五批落地与真机复测（2026-12-25，提交 `d24bc5fd`）

- **只读回合免核查 + 重复回复折叠**：`completionAudit.ts` 新增 `isReadOnlyRequest`（中英文“只读/不要修改/只运行测试”等），`AgentLoopEngine` 落定核查跳过只读请求；`conversation.ts` 新增 `collapseDuplicateAssistantReplies` 并在 `mergeTranscriptWithTurn` 应用；`chat.ts` 回答气泡按 THINK 边界分段并对相邻同文段去重。真机第 5、6 轮只读请求各 2–3 个引擎回合落定，未再出现 `completion_audit` 逼重跑，终态回复均只有一条；第 6 轮同工作区只读复测耗时 17.1s、completion 51 token。
- **宽范围搜索收口**：新增 `src/shared/workspaceSearchGuard.ts`，拦住 `find /Users/...`、`dir /s`、`Get-ChildItem -Recurse`、`grep -r` 等扫家目录/根目录命令，以及 `list_files`/`glob_files` 等列目录工具对家目录/根目录和应用临时工作区祖先目录的访问；工作区本身在根目录时放行。复测先发现模型绕道 `list_files C:\Users\ericever\.pure\workspace`（会话 `session_1798205864740_2`，5 回合 / 132,816 prompt token），收紧后重测（会话 `session_1798206424250_2`）：家目录 `Get-ChildItem` 被拒后模型不再向上列目录，直接请用户给路径或选工作区，3 回合 / 19.1s / 72,304 prompt token。
- **需求/测试冲突防硬编码**：`delivery.ts` 的 `buildTaskContract.constraints` 与 `formatDeliveryPipeline` 明确禁止数据特例硬编码，要求指出冲突并按权威来源实现；`verificationHygiene.ts` 的验证命令签名保留多段 `&&` 链并忽略 `echo/printf/true/exit` 尾巴，放宽 `run_tests.mjs`/`report.test.mjs` 类脚本名识别。
- **真机多轮业务复测（Windows 新构建 `pure-app.exe`，会话 `session_1798206100000_1`）**：同一项目 `eval-business-20261225`（小微书店经营报表）连续 7 轮：
  1. 修 `analytics.mjs` 口径且不改测试：正确按 README 修改，指出 `tests/analytics.test.mjs` 旧期望 `netSales=100` 与 README（应 40）冲突，无数据特例硬编码；45.1s / 179,465 prompt / 2,172 completion。
  2. 更新过时测试并新增 `report.mjs` 与 `tests/report.test.mjs`：3 例全过，`out/summary.json` 指标 9/2/717/172/545 正确；35.1s / 122,241 prompt / 3,842 completion。
  3. 新增 `bySku`（只统计 paid，按收入降序、sku 升序）：首次自写测试数据缺 sku/title 导致断言失败，自行修正并写齐 README/测试；48.2s / 289,190 prompt / 3,905 completion。
  4. 订单新增 `discount` 列并改实收口径：同步改 CSV（12 行）、README、解析/汇总、测试与 summary；`gross=685`、`refund=165`、`net=520`、`refundRate=165/850`、`bySku` 合计 685 正确；48.2s / 294,012 prompt / 5,677 completion。
  5. 只读运行测试并查看 summary：19.1s / 156,282 prompt / 395 completion，未修改文件，未触发核查。
  6. 同工作区再次只读运行测试：17.1s / 106,420 prompt / 51 completion，答复“4 通过，0 失败”，命令复用命中。
  7. 新增标准 CSV 引号解析（逗号/双引号/CRLF/空行/BOM）：字符级解析器与 5 例测试全过，summary 指标保持 9/2/685/165/520；42.2s / 248,019 prompt / 3,012 completion。
- **本轮合计**：7 轮 prompt `1,395,629`、completion `19,054`、`totalTurns=34`、`compactions=0`、provider 上报 cacheHit 仍为 `0`；未发现硬编码、重复执行或重复终态回复。
- **仍未解决/待观察**：① cacheHit 由网关侧上报 0，客户端无法修复；单轮只读仍因全量历史重发消耗 10–15 万 prompt token，需结合网关缓存/压缩策略继续观察；② 模型在需求明确时表现正确，未在“未提醒防硬编码”的反例上复测；③ `tests/analytics.test.mjs` 旧期望修复属于夹具内模型行为，非 pure 产品代码问题。

### 7.9 第六批：审计判据的对抗测试补洞（2026-12-26，提交 `259d75b`）

按 §7.8 的落地项写了 30 例对抗探针，发现 5 组缺口（现有关联用例全部通过，说明是新漏洞而非回归），本批修掉三组：

- **只读判定误报（回归风险最高）**：`isReadOnlyRequest` 旧表只要出现「不要/别 + 改/写/动」就判只读，「不要写注释」「不要修改测试，只改实现」「别改 README，修 bug」「do not modify tests, but fix …」全被当成只读，落定核查随之被跳过——正是问题 1 的形态。改为否定必须带整体宾语（文件/代码/工作区/项目、files/code/workspace/anything/changes），或整句就是一句否定（`不要修改。`）才命中；子句里的否定不再误报。
- **宽搜索守卫**：旧实现只认绝对路径与有限命令，`list_files {path:".."}`、`ls ..` 可从临时工作区逐级爬到家目录；`bash -c`/`sh -c`/`zsh -c`/`cmd /c`/`powershell -Command` 与子壳 `(find ~ …)` 不剥；`find /Users/x/..` 这类带 `..` 的绝对路径不归一化；`tree`、`where /r`、`cd ~ && ls` 未收录。现按「括号/包装器展开 → 路径折叠 `..` → 段内取目标」判定，相对 `..` 一律视为越出工作区。
- **验证命令包装器与落点**：`bash -c "node verify.mjs"` 与直接跑是同一件事，旧实现认不出 → 重复验证不计数、已通过复用不生效，还在验证账里被当「其它成功命令」把已通过结论清空。现 `isVerificationScriptCommand` / `normalizeVerificationCommand` 先剥整串包装器（`&&` 在引号里不会被提前切断）；落点名改为「作为独立段出现的验证词」（`run_tests.mjs`、`my-verify.js`、`diagnose_game.js`，`checkout.js` 仍不算），并拦 `cp`/`mv`/`ln`/`install` 把脚本搬进临时目录。
- **跨平台（macOS / Windows 同一份判据）**：① `~/..`、`$HOME/..`、`%USERPROFILE%\..` 曾被 `..` 折叠连家目录记号一起消掉，现前缀保留原样；② Windows `cd /d C:\Users\me` 的 `/d` 不再被当目标；③ 验证签名把 `C:/x/...` 当绝对路径，盘符路径不再被拼成 `/C:/x/...`（同一脚本的绝对写法与 workdir 写法在 Windows 上才会归一）；④ 搬运拦截补 `copy`/`move`/`Copy-Item`/`Move-Item`（`-Destination` 优先）；⑤ 临时目录补环境变量写法 `$TMPDIR`、`%TEMP%`、`$env:TEMP`。
- **验证**：`bun run typecheck`、`bun run lint:conventions` 通过；`workspaceSearchGuard` + `verificationHygiene` + `completionAudit` + `conversation` 共 63 例（新增 12 例）、`AgentLoopEngine` 147 例通过；对抗探针 30 例从 24 项告警降到 0。未做真机 GUI 复测，未在 Windows 真机跑；未全量 `bun test`。
- **仍待观察**：`python3 -c` / `node -e` 内联写临时脚本仍拦不住（同 §7.3 已记录）；自定义写工具的字段名不在白名单（`{file: …}`、`{name: …}`）仍可绕过落点拒写。

### 7.10 真机案例验证：一般会话 + 六轮业务会话（2026-12-26，基于 `259d75b` 构建）

- **环境**：重新构建并替换 `/Applications/pure.app`（4.14.2，基于 `259d75b`），模型 `WorkBuddy / hy4-flash-free`，桥 `127.0.0.1:18491`。
- **案例 A（一般会话，1 轮）**：「写单文件 index.html 秒表，写完用 node 做一次语法自检」。引擎 24s / 墙钟 50.8s、prompt 100,770、输出 2,685、3 次工具调用（list_files / write_file / execute_command），一次写对，无重复验证、无打转。
- **案例 B（多轮业务，6 轮）**：自建夹具（README 口径 + orders.csv + src/analytics.mjs 旧口径 + tests/analytics.test.mjs 旧期望冲突），依次：修口径并同步冲突测试 → 新增 bySku 写 out/summary.json → 只读跑测试 → 一个已满足的请求（夹具写错，模型正确拒绝制造改动）→ A1008 改 paid 并同步三处。合计 prompt 617,120、输出 7,412、23 次工具调用，cacheHit 0%。
- **能力面**：口径冲突时模型明确指出并以 README 为准同步测试（无硬编码）；无变更轮正确拒绝制造改动；只读轮直接复用已跑结果（`executed=false`），未触发重复终态回复。
- **发现的问题（本轮已修）**：
  1. **普通 shell 命令清零重复验证计数**：`node src/analytics.mjs`（跑程序）成功一次就把同一套测试的计数清零，导致 `node --test tests/analytics.test.mjs` 跨轮真跑 4 次未被拦。`AgentLoopEngine` 重复验证账只在 `commandWritesFiles(command)`（重定向写 / tee / sed -i / mv / cp / rm / mkdir…）为真时作废计数。
  2. **同一套测试换写法绕过复用与重复守卫**：复用提示「已通过」后，模型换 `node --test 'tests/*.test.mjs'` 又真跑了一次；旧签名把文件参数与通配符算成两条，且通配符路径不匹验证脚本名表。现 `normalizeVerificationCommand` 把 `node --test …` / `bun test …` 归一到运行器签名，`isVerificationScriptCommand` 认整个测试运行器调用。
- **未能修复的观察项**：① 常量开销 — 「只回复 READY」的纯回复轮也花 24,063 prompt tokens（~/.pure/AGENTS.md 13KB + 工具 schema），单轮工具任务放大到 ~10 万；② cacheHit 6 轮全 0；③ GUI 探针等待时间与引擎时长不符（只读轮 193s、无变更轮 314s，引擎仅 7s / 26s），其中 314s 是预期串写错导致，193s 可能来自无 `--expect` 分支的稳定判据，未排查；④ `node --test tests/` 在 Node v24.16 报 MODULE_NOT_FOUND，模型换文件/通配写法解决，非 pure 缺陷。
- **验证**：`verificationHygiene` 31 例通过（新增 3 例）、`AgentLoopEngine` 147 例通过、`bun run typecheck` 通过。本轮两处修正未重建 app，未再跑 GUI 复测。

- **4.14.3 真机复测（2026-12-26，基于 `ebd6f3a` 构建，会话 `session_1798255491361_2`）**：新会话 READY 轮 prompt 24,036、cache 0%（常量开销与低命中仍同前）；修口径轮含「不要写注释」20.8s，正确改实现并同步冲突测试、只跑一次 `node --test tests/analytics.test.mjs`。强制连跑 3 次的轮次模型用 `for i in 1 2 3; do … node --test …; done` 单次工具调用完成：修复前该循环被当普通 shell（绿门不认、验证账清空已通过），修复后循环被剥壳认成验证命令并记绿证据；同轮内复用守卫会拒绝重复循环（单测模拟确认），跨回合命令复用账仍按原始参数串记 key，换写法（循环/包装器）不命中——留作观察。探针等待时长仍远大于引擎时长（90s 超时 vs 引擎约 9s），未排查。

### 7.11 判定口径修正与 4.14.4 补丁（2026-12-26）

- **「效率」口径以用户修正为准**：思考过程中的反复与斟酌（自问自答、权衡方案、推翻自己的中间结论）**不算**效率低下，该显示的照常显示；效率问题只指业务执行层面的重复——在同一业务点反复做同一件事、反复修正同一处、明显没想清楚就动手试错。前几节里把长思考列为低效的表述按此口径理解。
- **模型切换提醒退场**：`showModelSwitchNotice` 的提醒 5s 后先播 320ms 淡出（`status-row-fade-out`，偏好减弱动效时跳过动画），再从 DOM 摘掉并 `removeStatusLine` 销账；恢复按钮在这 5 秒内可点。真机验证：在已安装的 4.14.4 应用里 `/model hy4-flash-free` 切回后发下一轮，提醒出现，7s 后再抓 AX 文本已不含该行；测试期对 `~/.pure/config.json` 的临时改动已还原。
- **技能与 MCP 可更新**：磁盘技能与 Skill Hub 已装技能都按来源仓库回源重拉 SKILL.md 并比对 hash，变了才覆盖；MCP stdio 卡片给包管理器拉起的服务器（npx/bunx/pnpx/uvx）加「更新到最新」，改写启动命令为始终取最新后立即重连。这条在单测与 `cargo check` 层面验证，未在 GUI 里逐个点过。

### 7.12 继续优化：验证复用归账、自测失败归因与只读效果兜底（2026-12-26）

- **落定核查空转收口**（真机判例：`session_1798289631809_1` 只读命令请求被 `completion_audit` 追问 4 次、多跑 9 轮/337k prompt、终态回复重复两份）：
  - `completionAudit.ts`：只读判定剥离“只执行/原样执行/不要改写命令”等命令保真短语；新增 `looksLikeWorkspaceMutationRequest`（不含运行/执行/跑的施工动词请求才判不需改工作区）。
  - `AgentLoopEngine.ts`：`completion_audit` 每回合最多注入 1 次；请求不含施工动词且本回合只执行只读工具/只读命令（含失败）时按实际效果跳过核查；`runActed` 记账改为只认写入/改文件命令，不把只读 shell 成功当改工作区。
  - `conversation.ts`：同一回合只隔着 internal 提醒的多次终态回复（即使措辞不同）只保留最新一份，连同中间 internal 提醒一起删掉。
  - 真机复测（重建替换 `/Applications/pure.app` 后）：同类只读命令请求 `totalTurns=3`、`completion_audit=0`、单条终态回复、退出码 3 正确记为失败、prompt 从 337k 降到 73k。
- **验证守卫与失败归因**：
  - `verificationHygiene.ts`：新增 `verificationInvocationSignatures`（单条 shell 的 echo 串联、`for`/`seq` 循环按实际调用次数计数；重复守卫与复用守卫共用；`verificationReuseKey` 把跨回合命令复用账本 key 归一到验证脚本签名）；新增 `verificationSelfFailureHint`，失败堆栈落在自建验证脚本自身时在退化提示里点明先分脚本/产品、改根因后只跑一次。
  - `AgentLoopEngine.ts`：同回合/跨回合命令复用与游标 key 对验证命令走归一化签名，echo/管道/循环写法命中同一账；`degradationNote` 附上自测失败定向提示。
- **思考与压缩降温**：
  - `chat.ts` / `evolutionOrchestratorTimer.ts`：REFLECT 相位始终使用关思考 + 低档推理 + `REFLECTION_MAX_TOKENS=2048` 的轻档适配器；真机只读测试里后台反思 reasoning 从 22k 字符降到数百字符量级。
  - `reasoningNudge.ts`：主回合单步思考软提醒阈值 12K→8K。
  - `cacheWindow.ts`：冷缓存绝对压缩水位默认 100K→60K（`PURE_COLD_COMPACT_FLOOR_TOKENS` 可覆盖），避免 0% 命中会话在几万 token 上下文下长期不压缩。
- **本批验证**：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`（6727 pass / 4 skip / 0 fail）通过；已重新打包替换 `/Applications/pure.app`，未在本批再跑完整四轮游戏 GUI 复测。
- **下次继续的 backlog（本轮未做）**：
  1. 验证脚本体积/复杂度反馈：写验证脚本 > 8KB 或逼近主产物体量时在 `writeFeedback` 返回体量事实，促使拆简 stub（需同步更新 modelNoteVocabulary 词表与渲染）。
  2. `write_file` 截断的客户端启发式预警：HTML 无闭合标签、JSON 解析失败、JS/TS 语法明显中断时在工具结果里提示模型补写，降低“读两次才发现缺尾”的代价（上游截断根因不在客户端）。
  3. 确定性本地裁剪与 LLM 摘要分层：旧工具输出/旧大段正文先做无模型调用的裁剪，仍超线才升级摘要；`stats.json`/`events.jsonl` 增记每步 prompt、cacheHit 与压缩触发原因，便于校准 60K 冷水位与压缩震荡。
  4. 思考预算按阶段/步骤分档：首轮规划保留较高上限，执行中后续步骤默认收紧（例如 12–16K），env 覆盖优先；观察是否会误伤复杂调试轮。
  5. 反思/旁答调用 token 单独计入诊断统计，确认轻档适配器在各 provider 上确实生效；不支持的端点直接优先模板 lesson。
  6. 用原四轮游戏案例跑一次完整真机复测，确认重复验证守卫、自测失败提示、60K 压缩与思考收紧在长任务里的综合效果。
  7. 网关侧 cacheHit 0% 按用户决定不再处理。

### 7.13 审计 backlog 1–5 落地（2026-12-26）

- **验证脚本过大反馈（backlog 1）**：`writeFeedback.ts` 新增 `verificationScriptOversized` / `VERIFICATION_SCRIPT_LARGE_CHARS = 8000`：验证脚本 ≥8KB，或主产物（本次会话最大非验证脚本体量）≥6KB 且脚本 ≥4KB 且达主产物一半时，在工具结果里追加 `write` 域 `kind=verify-script` 事实；同路径只提示一次。词表与界面渲染同步到 `modelVoice.ts`、`modelNoteLabel.ts`、`i18n.ts`。
- **写入截断预警（backlog 2）**：新增纯函数 `src/shared/writeTruncation.ts`，对 `.html/.htm`（未闭合文档/script/style）、`.json`（解析失败）、JS/TS 家族（括号/字符串/注释/模板未闭合、悬空运算符）做机械缺尾判定；未知扩展名不报。`writeFeedback` 接入 `write` 域 `kind=truncated`，同路径重复截断继续提示；append 不做判定。
- **裁剪/摘要分层与可观测性（backlog 3）**：`ContextEngine` 既有 L1 本地确定性裁剪（工具结果 / 写入正文→占位符）先于 L2 摘要的阶梯保持不变；本批补齐观测面：`AgentLoopEngine` 在 `Completed` 回传每发请求聚合 usage（`requestUsages`，最多 200 发），`ContextCompactRetry` done 附压缩触发 `reason`；`ChatController` 将 `requests` 与 `compactionReasons` 落入 `turn_settled` / `turnTimings`，`sessionStats.compactionReasons` 随 `stats.json` 往返，用于校准 60K 冷水位与压缩震荡。
- **思考预算分档（backlog 4）**：`reasoningNudge.ts` 首轮 THINK 保留 32K 规划上限，执行中后续步骤默认收紧到 14K（`PLANNING_REASONING_CAP_CHARS` / `EXECUTION_REASONING_CAP_CHARS`），验证守卫后的单轮 6K 收紧与 env `PURE_REASONING_CAP_CHARS` 覆盖优先级不变。
- **反思/旁答独立记账与端点能力闸（backlog 5）**：`SessionStats` 新增 `auxCalls` / `auxUsage`（按 `reflect` / `sideAnswer` 分账，随 `stats.json` 往返）；`reflectTurn` 透出 `usage`，`HarnessConfig` / `CodingAgentConfig` 新增 `onAuxUsage`，GUI 反思与旁答分别落账。`providers.ts` 新增 `supportsLightAuxCall`：GLM 关思考/降档、可发 `reasoning_effort=low` 的模型族、官方 Claude 3.7/4 以及普通无暗推理模型放行；命中已知推理族却无可用旋钮的端点（如老 `deepseek-reasoner`、行设置 `off` 却仍会暗推理的模型）直接跳过反思 LLM 与旁答，走模板 lesson / 收尾统一作答。
- **验证**：`bun run typecheck`、`bun run lint:conventions`、相关单测通过（`writeFeedback` / `writeTruncation` / `modelNoteVocabulary` / `modelNoteLabel` / `reasoningNudge` / `providers` / `Harness` / `LessonReflector` / `store` / `AgentLoopEngine` / `chat`）；本批未重建 app，未跑完整四轮游戏 GUI 复测。
- **仍留待办**：完整四轮游戏真机复测（原 backlog 6）；网关侧 cacheHit 0% 按用户决定不再处理（原 backlog 7）。

### 7.14 四轮真机复测与复测中暴露问题的修复（2026-12-27，基于上节后重建的 4.14.4）

- **复测方法**：重建并替换 `/Applications/pure.app` 后新开会话 `session_1798340808448_2`，依次发送原四轮贪吃蛇需求（第 2 轮 UI/交互改造、第 3 轮每 5 个食物升关共 3 关、第 4 轮英文界面文案中文化）。模型沿用 `WorkBuddy / hy4-flash-free`，网关侧 cacheHit 0% 按用户决定不处理。
- **复测发现并修复的问题**：
  1. **改校验脚本后重复验证守卫误拒**：`verificationHygiene.ts` 的 `RepeatVerificationGuard` 新增 `invalidateForScript(paths)`，`AgentLoopEngine.ts` 在本批成功校验脚本写入后按脚本定向清重复计数与拒绝计数；修好 `verify.mjs` 的重跑是首次，不再被「without any code change」拦下两次。
  2. **压缩后整回合转录丢失**：`cache-cold`（60K 冷水位）在回合中把当前用户请求压进摘要后，`mergeTranscriptWithTurn` 找不到回合锚点原样返回旧转录，导致第二轮的读写/编辑与答复未进 `this.messages`、`messages.jsonl`/`session.json` 持久化只剩第一轮。`conversation.ts` 新增 `mergeTurnProgress` / `joinTranscriptWithTurn`，`chat.ts` 在检查点与完成/中断路径逐拍累计本回合进度，靠尾段重叠续写；同时保留模型窗口 system 前缀，避免首回合压缩后丢 system。真机验证第 2 轮 2 次 `cache-cold` 压缩后 `messages.jsonl` 完整保留第二轮全部消息。
  3. **后续工作请求被误判轻聊**：第 3 轮「再加一个关卡系统…界面上显示当前关卡」不含旧词表词，被 `resolveContextMode` 判成 `light-chat`，模型回复「当前没有挂载文件/命令工具」、整轮没有工具可用。`contextMode.ts` 扩充口语化改动动词（再加/加上/调整/升级/美化/重做等）与界面/配色/关卡/按钮等对象词，并补回归用例。
  4. **冷缓存压缩在阈值附近抖动**：第 3 轮（修复前）一回合触发 13 次 `cache-cold` 压缩、窗口长期贴着 60K；`ContextEngine.compactBeforeSend` 对 `cache-cold` 排期传 `targetDriven`，L1 直接清到目标水位（42K），必要时由 L2 驱逐/摘要补足，实测同轮压缩从 13 次降到 2 次，单次 prompt 从 ~59K 降到 ~40K。
  5. **`turn_progress` 重复调用误报**：改完文件后再次跑同一验证命令是正常循环，但旧判据按回合累计成功次数，第 3 次触发 `repeated_call`。`turnProgress.ts` 在成功写入（write/edit）后清空 `callCounts`，并把 `no_write` 文案改为「连续 N 个回合无成功写入」。
  6. **验证脚本体积反馈覆盖 `edit_file`**：第 3 轮 `verify.mjs` 从 6.9KB 经多次 `edit_file` 长到 8.9KB 时而旧实现只听 `write_file`。`writeFeedback.ts` 新增按 `oldString/newString` 差值累计脚本体量，越线后返回一次 `kind=verify-script`（真机第 3 轮 8142 chars 处触发，脚本最终 10.7KB）。
  7. **辅助调用 usage 落账补齐**：`OpenAICompatibleAdapter.complete` 与 `RustLLMAdapter.complete` 回报 `normalizeTokenUsage`/合并流内 usage 帧；真机 `stats.json` 出现 `auxUsage.reflect`（4 轮累计 prompt 7,664 / completion 6,144 / cacheMiss 7,664），与 `auxCalls.reflect=3` 分账。
- **四轮复测结果（最终构建）**：

| 轮次 | 引擎 totalMs | 请求数 | prompt tokens | completion tokens | cacheHit | 压缩原因 | verify 运行 |
|---|---:|---:|---:|---:|---:|---|---|
| 1 贪吃蛇 + 校验脚本 | 139,591 | 12 | 397,814 | 18,512 | 0 | stale-write ×1 | 3 次（2 败 1 过），脚本 5.8KB |
| 2 UI/交互改造 | 315,011 | 32 | 1,628,167 | 15,713 | 0 | cache-cold ×1 | 1 次通过（13/13） |
| 3 关卡系统 | 402,210 | 54 | 2,923,015 | 15,499 | 32,768 | cache-cold ×2 | 7 次（6 败 1 过），16/16 |
| 4 文案中文化 | 127,216 | 21 | 1,904,041 | 6,676 | 0 | hard-budget ×1 | 1 次通过（17/17） |

- **汇总**：`totalTurns=121`、`compactions=5`（cache-cold 3 / hard-budget 1 / stale-write 1）、`auxCalls.reflect=3`；全四轮 `messages.jsonl` 连续完整（271 条）、首条保留 system；未再出现重复验证假拒、压缩后丢回合、后续任务被误判轻聊与重复调用误报。相对复测前旧构建（第 1 轮 213s/27 请求、第 2 轮 176s 且压缩后丢转录），新增的三处主要风险均已闭环。
- **仍属模型行为而非客户端缺陷的观察**：第 3 轮模型把「共 3 关」实现成 5 关（`LEVELS` 5 项），第 4 轮中文化改用 DOM 像素字体栈而非画布点阵字库；模型在自写校验脚本的断言/stub 上仍会经历多次失败重跑（第 3 轮 6 次失败后才转绿），`verify-script` 提示是事实感知信号，最终缩简仍由模型决策。另第 2 轮模型曾调用 `ask_user` 选择改造方向，属工具正常能力。
- **验证**：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`（6749 pass / 4 skip / 0 fail，469 files）通过；重建替换 `/Applications/pure.app` 后完成上述四轮真机复测。

### 7.15 对上一轮复测问题清单的逐项复核与加固（2026-12-27）

- **重复验证/自写测试打转**：恢复并明确「只改验证脚本不算产品代码改动」口径——`AgentLoopEngine` 不再因 `verify.mjs` 改写清空重复验证计数或已通过结论；同一验证脚本改一次跑一次的循环仍计入同一条守卫账（拒绝文案明确指出改写验证脚本不改变产品行为，需改产品或在一次修正内收口测试）。`writeFeedback` 的 `verify-script` 提示改为越线后每再涨 2KB 复提醒（8KB/10KB/12KB），避免 12KB 级测试脚本只被提示一次。
- **管道变体与退出码**：4.14.2 已落地的 `normalizeVerificationCommand`/`verificationInvocationSignatures` 将 `node verify.mjs 2>&1 | tail -40` 与直接运行折叠为同一签名；Unix `sh_with_pipefail` 与 Windows PowerShell 退出码包装已透传左侧失败码（回归用例在 `verificationHygiene.test.ts` 与 `lib.rs`）。
- **过度思考**：`reasoningNudge.ts` 硬顶收紧为首轮规划 16K 字符、执行轮 8K 字符，软提醒阈值从 8K 降到 6K；验证守卫后单轮 6K 与 `PURE_REASONING_CAP_CHARS` 覆盖保留。
- **压缩与效率**：`cache-cold` 目标水位驱动（§7.14）已在 4.14.5 四轮复测中体现（121 turns / 5 次压缩，`cache-cold` 单压缩掉到 ~40K，不再贴 60K 抖动）；`auxUsage` 与逐发 `requests` 落盘可见；网关 0% 缓存按用户决定不处理。
- **`write_file` 缺尾与会话落盘滞后**：缺尾由 `writeTruncation` 写入结果预警 + Rust 写后磁盘字节校验双保险；`chat.ts` 终态落盘改为先等 `turn_messages` 事件写盘、再 `await persistSession` 写 `session.json`/`messages.jsonl`、最后追加 `turn_settled` 并 `setStreaming(false)`，确保 UI 释放“生成中”前磁盘已含最后几步与终态答复；事件 sink 仍保留 15s 单行看门狗。
- **验证**：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`（6749 pass / 4 skip / 0 fail，469 files）通过。

### 7.16 4.14.5 最终构建四轮真机复测（2026-12-27）

- **会话**：`session_1798344260347_2`，新开会话依次发送原四轮贪吃蛇需求（最终构建含 §7.15 收紧）。
- **四轮数据**：

| 轮次 | totalMs | 请求数 | prompt tokens | completion tokens | cacheHit | 压缩原因 |
|---|---:|---:|---:|---:|---:|---|
| 1 贪吃蛇 + 校验脚本 | 231,295 | 19 | 735,479 | 20,988 | 0 | 无 |
| 2 UI/交互改造 | 319,668 | 29 | 1,433,215 | 21,828 | 0 | cache-cold ×3 |
| 3 关卡系统（3 关） | 382,573 | 39 | 1,958,892 | 26,438 | 32,768 | cache-cold ×2 |
| 4 文案中文化 | 209,423 | 37 | 1,920,817 | 6,287 | 0 | cache-cold ×1 |

- **结果**：`totalTurns=131`、`compactions=6`（全部 cache-cold，目标水位 ~40K）、`auxCalls.reflect=3`、`auxUsage.reflect` prompt 7,570 / completion 6,144；`messages.jsonl` 298 条、`session.json`/`events.jsonl` 在回合结束后即时更新（不再停到下一轮），`messages.jsonl` 首条保留 system，第 3 轮正确实现 3 关。
- **仍有观察**：验证脚本改动不重置守卫后，第 1/3/4 轮各出现 2 次拒绝（模型仍在改测试脚本后尝试重跑，被拒两次后由释放机制放行一次；实际 verify 真跑 4–5 次，非无限循环），第 3 轮最终发现并修复产品真回归（`POINTS_PER_FOOD` 被误删）。16K/8K 思考硬顶在第 1/3 轮开局触发 2 次截断提示；第 2 轮出现多次首字等待 >15s 的「还在等模型开口」提示，对应 WorkBuddy 网关/模型长推理与工具轮间隙，无请求失败或中断事件，回合正常完成。

### 7.17 4.15.2 继续收口：验证放行封顶、思考硬顶再收紧与写入前输出预算闸（2026-12-28）

- **重复验证/复用守卫封顶**：`RepeatVerificationGuard` 与 `VerificationReuseGuard` 的「拒绝两次后放行一次」改为每个代码状态只放行一次，放行时不再把同命令计数清零（旧实现等于每两次拒绝再送一整轮重跑额度，真机单轮因此真跑 4–5 次）；复用守卫放行后保留已通过结论与放行标记，同一输入指纹再要重跑继续拒绝，只有产品文件改动或 `invalidate` 才重开额度。
- **过度思考硬顶**：`reasoningNudge` 首轮规划 16K→10K、执行轮 8K→6K、验证守卫后单轮 6K→4K、软提醒 6K→5K（4.15.1 四轮复测在第 1/3 轮开局仍触发两次 16K 截断提示；10K 仍是实测正常编码轮 1–5K 的两倍余量）。
- **`write_file` 缺尾前移拦截**：新增 `judgeWriteOutputBudget` + `EngineContext.maxOutputTokens`（Harness 从 `resolvePromptBudget().outputReserveTokens` 注入）。单次 `write_file`/`edit_file` 参数估算输出超过输出上限的 60% 时在执行前拒掉并给出 `append:true` 分段方案，不再等参数生成到一半被输出上限砍断、磁盘落半截文件；20KB 写文件在 8192 输出上限下会命中，当前 WorkBuddy 配置的 32768 上限按内容体量决定（中文大文件命中、英文代码多放行）。
- **验证**：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`（6787 pass / 4 skip / 0 fail，473 files）通过；已用 `PURE_DEPLOY_LOCAL=1 bun run build:gui:mac` 重建并替换 `/Applications/pure.app`、重启 GUI（PID 60585），真机四轮复测待下一轮补。

### 7.18 按建议返工四项（2026-12-28，替换 7.17 的止血做法）

- **移除生成后写入预算闸，改为生成前动态输出预算**：删除 `judgeWriteOutputBudget`/`WRITE_OUTPUT_BUDGET_SHARE`/`WriteOutputBudgetDecision`、引擎 `writeBudgetRefusedCalls` 与 `EngineContext.maxOutputTokens`。`Harness.currentToolsDefs()` 按 `resolvePromptBudget().outputReserveTokens` 动态改写 `write_file` 描述里的字符上限（英文/代码按 3.0 chars/token、中文按 1.0，安全份额 60%，不污染共享定义）；静态 `BUILT_IN_TOOL_DEFS` 保留 `~24,000 characters` 锚点。缺尾预警/salvage/写后校验保留。
- **验证守卫改为回放 + 连续拒绝收尾 + 脚本改写限额**：`VerificationOutcome` 保存通过时的输出正文；`VerificationReuseGuard.judge` 首次命中回放缓存输出（合成 `synthetic:true` 的成功结果，不进失败账/去重游标），之后再请求则拒绝；两个守卫连续拒绝达 `MAX_REFUSALS_BEFORE_RELEASE=2` 时返回 `windDown:true`，引擎在消息配对后发 handover 并以 `reasonCode:'verification_guard_stop'` Interrupted 收尾，不再「放行一次」重烧整轮。验证脚本改写单独计数（`MAX_VERIFICATION_SCRIPT_EDITS=3`，含 shell 重定向写脚本），超限后拒绝继续改测试脚本；只改脚本仍不重置产品指纹与重复验证计数。
- **思考控制优先走模型侧**：`LLMAdapter` 新增可选 `setReasoningCeiling` / `reasoningControlAvailable`；`RustLLMAdapter` 与 `OpenAICompatibleAdapter` 按轮把 `reasoning_effort`（及 Anthropic thinking budget）只降不升地下发，首轮规划 `medium`、之后 `low`；未命中名单的模型（如 WorkBuddy `hy4.1-flash-free`）也会尝试发送 `low`，模型词表不适配时落到合法低档，端点 400 拒收由 `paramRejectionHeal` 撤参并转为 `reasoningControlAvailable()=false`。字符硬顶改为兜底：模型侧生效时只留 32K 极端失控线，不可用时回到 10K/6K/4K 分档；`wrapThinkStream` 转发两个可选方法。
- **每发请求 token 构成观测与裁剪**：新增 `estimateMessageTokenBreakdown`、`RequestComposition` 事件、`Completed.payload.requestCompositions`、`TurnTiming.requestCompositions` 与 `agent_run.requestCompositions`（最近 200 发），拆分 system / 工具 schema / 历史 / 工具结果 / reasoning(thinking blocks) 并附实际 usage 与思考输出估算。据 4.15.1 数据（首轮 toolSchema 15.7K token、system 19K 字符、user 18.4K 字符、机器教训 5 条约 2.8K 字符）做了针对性裁剪：机器教训常驻注入压缩为 240 字符摘要、去重、上限 4 条；`read_file`/`edit_file`/`find_files`/`code_searcher`/`web_fetch`/`download_file`/`discover_tools`/`presentation_guide`/`git_commit` 与动态能力工具描述压缩（核心常驻工具估算 5612→4808 token，动态能力 2463→2212）；旧工具输出裁剪绝对水位 60K→40K token、最小体量 4000→3000 字符。
- **验证**：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`（修正 `web_fetch` 描述锚后定向复跑 `promptToolContract` 通过）通过。
