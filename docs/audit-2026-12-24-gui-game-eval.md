# 游戏返工案例复盘：效率、上下文爆炸与上游故障（2026-12-24）

> 状态：**复盘已记录，两批机制已落地，7 个问题关闭 6 个（2026-12-24）** | 锚：真机会话 `session_1798078423350_5`、复测会话 `session_1798097680311_3`；落地提交 `13ddf3c`（上游短阶梯 + 60k 裁剪）、`4f8b19c`（编号要求入契约）、`5f8311a`（跨回合交接卡）、`aaa7b34`（文档锚）、`e3dfe92`（验证卫生 / 重复验证守卫 / 模糊反馈先问）、`dba3edc`（用量与缓存观测）；第二批见 §5 | 范围：按用户给的三轮案例跑 pure GUI，记录低效点并落地最小修复；复测暴露的新问题见 §6。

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
- 未做部分：模型/供应商切换的「会话内显式披露 + 恢复入口」未在本批落地——当前代码只对上游故障记处方事件（`planProviderSelfHeal`），不自动切换模型；切换结果仍只在配置/模型行可见，进 backlog 待做。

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
1. **回合落定后界面停在「正在生成…」**：第 2 回合在 16:14:47 模型仍在输出时落定（`turn_settled` 已写入、`session.json` 已落盘），但窗口停在「正在生成…」+ 停止按钮 + 凝固的「思考 11s」，持续到 17:25 用户强看时仍不动。`pure` 主进程与 WebContent 均空闲、CPU 0，WebContent 主线程在 runloop 等待、只有 3 个线程；窗口画面除少量像素外不再重绘。待查：谁中断了这个回合、落定清理为何未把界面翻回空闲、为何页面定时器（思考计时）停摆。
2. **「验证成功但工作区不可复现」复发**：复测里仍把 4 个验证脚本写到 `/tmp` 并反复重跑——未修复前属预期，第二批的守卫/管线规则落地后需再用同一案例复测。

