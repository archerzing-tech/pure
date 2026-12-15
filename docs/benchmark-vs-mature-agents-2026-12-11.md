# pure 对标 Codex / Claude Code / OpenCode：过度思考、重复验证与业务效率审视（2026-12-11）

> 状态：**对标审视记录（2026-12-11）** | 锚：`aad5bd2` | 范围：只查用户最在意的四类问题——过度思考、重复思考、重复测试/验证、业务效率（上下文浪费）；智能面只在与之交界处（停止纪律、计划模式）展开。
> 取证：三家以官方文档为准（见文末证据索引）；pure 以现行代码与已有真机数据为准（`session_1796970953086_3` 复跑、`docs/evals/ab-short-request-2026-11-20.md`、appwall 判例见 `src/shared/reasoningNudge.ts` 头注释）。本轮无代码改动，未新跑真机三连。

## 一、总评（按用户在意顺序）

| 维度 | pure 现状 | 三家成熟做法 | 判定 |
|---|---|---|---|
| 思考档位可调 | `modelBudgets[model].reasoningEffort` 配置槽存在（`providers.ts:266/730/779`），按模型行静态设置；无会话内一键档位（仅寒暄轻档与内部降档） | Codex `model_reasoning_effort` 分档 + 独立 `plan_mode_reasoning_effort`；Claude `/effort low..xhigh/max` 会话内切换 + `ultrathink` 单轮加深；OpenCode 按模型 `effort`/`budget` 变体 | **不成熟**：用户无法在会话内快速降档止损，须改配置重启式处理 |
| 过度思考控制 | 软提醒为主：reasoning 单轮 ≥12k 字符触发一次处方（每回合至多一次，`reasoningNudge.ts`），裁决权在模型；常驻提示词一句纪律。appwall 判例单轮 5 万字符、整回合 27 万字符、正文仅 1.3k | 档位即硬约束（effort/budget 直接决定思考量）；Claude 明示 `max` 易过度思考、日常默认 `medium` | **明显弱**：pure 的控制是「提醒模型省着点」，三家是「参数上就给不了那么多」 |
| 重复思考 | 无跨轮重复检测（同一次工具结果换个问法重推导靠提示词）；`turnProgress` 只提醒无进展成功调用 | 无一家在文档层承诺跨轮语义去重——这项三家也靠模型与提示词 | 持平偏弱：pure 的机制（体量事实注入）已存在，缺重复度量而非缺提醒 |
| 重复验证/测试 | `stopAtGreen` 验收即停只有软提醒一次（`AgentLoopEngine.ts:535/1850`，2026-11-21 落地）；ab-short-request 判例：验收绿后继续打磨到 18 回合/340s（`docs/evals/ab-short-request-2026-11-20.md` 结论 3/4） | 三家都无确定性「验收绿即停」；Claude 靠 effort 分档 + 计划批准减少返工轮次 | **不成熟且是 pure 自有缺口**：软提醒已被真机证明拦不住长尾，需升格为机制（见 P0-1） |
| 上下文浪费 | 压缩排期与暖窗判据齐备（复跑缓存命中 94.6%）；但 engine 层无旧工具输出裁剪（code_search `prune` 在 engine 只有一条测试注释）；task2 先落 323KB 原始数据再筛、869s/128 万 prompt → 25KB 产物 | OpenCode `compaction.prune` 裁旧工具输出（默认关，但有开关）+ `keep` 15k 近期保留 + buffer 15%；摘要请求复用缓存、预写摘要 | **不成熟**：pure 只有「整段压缩」，没有「轻量裁剪」这一档，中间态全靠 compaction 硬扛 |
| 压缩 | provider 单位排期 + cache-read 增量暖窗判据（自有设计，三家无此细） | Claude `/autocompact` 窗口可配、默认按模型调优、thrash 保护（反复压不动就停并报错）；OpenCode keep/buffer 可配 + 预写摘要 | pure 不弱：判据更细；缺用户可配窗口与 thrash 保护的产品面 |
| 子 agent 上下文 | 新鲜装配（`SubagentOrchestrator.ts:1489` 无父历史拼接）、分支账可还原 | Claude 子 agent 独立上下文 + 自动压缩；OpenCode general/explore/scout 分工明示 | 持平：隔离是共识项，pure 已做；差在子 agent 自动压缩与 fork 形态 |
| 计划模式 | 权限四档（YOLO/NORMAL/PLAN/DONT_ASK）+ Planner 复杂度闸 | Codex plan mode 独立 effort 档；OpenCode plan 主 agent 只读（仅可写 plan 文件）；Claude plan 只读探索 + 批准后执行 | pure 权限分级不弱；缺「计划阶段独立思考档」与 plan 文件落盘的产品化 |

## 二、不成熟点清单（按收益排序）

### P0

1. **验收绿后不停（重复验证的根源）**：`stopAtGreen` 是软提醒，ab-short-request 两题真机已证主档下验收绿后继续补测绕圈（18 回合/340s vs 旧档 14 回合/45s）。修法：落定前机制核查——项目级验证全绿且无待跑命令时，只允许一次最终复验与总结，新探索回合拦截（判据用确定性证据，不用模型自述），正面压 frontier 长尾。此项与能力审视 P1 同源，本轮对标确认其优先级最高。
2. **思考量只有软提醒、没有硬预算**：appwall 单轮 27 万字符 reasoning、正文 1.3k 的形状，12k 阈值提醒一次后模型仍可继续想。修法：按 effort 档给 reasoning 设硬上限（provider reasoning_effort 参数或 thinking budget 下发），软提醒退为感知层；同时给会话内一键降档（对标 Claude `/effort`），用户侧不必改配置。`planThinkingOffExtraBody` 的压暗通道可复用为降档落点。
3. **无轻量裁剪档（业务效率）**：旧工具输出只能等整段 compaction，中间 323KB 原始载荷类浪费无处削。修法：对标 OpenCode prune——已配平且过期的工具结果按行数/字符截断保留头尾，设总开关（默认可开，按会话统计可观测），与 compaction 分工：prune 管体积，compaction 管结构。

### P1

4. **会话内 effort 不可调**：纯有配置槽（`modelBudgets`）但无回合级切换；三家均为一等公民（Codex 配置分档+plan 独立档、Claude `/effort`、OpenCode 变体）。修法：GUI/CLI 暴露档位（auto/low/medium/high/off），与短请求轻档、修复轮升档共用同一解析点，避免三套口径。
5. **停止纪律仍是文本约束**：复跑 task3 无工具调用直接收尾、无产物（`turn_settled` 已写 usage 为空），`continueGuard` 被绕一轮——与 P0-1 同根（收尾落定的确定性核查缺位），一并修。
6. **子 agent 无自动压缩与 fork**：子 agent 长跑靠自身窗口硬扛（Claude 子 agent 自动压缩已成产品面）。修法：子会话接入同一压缩排期；fork 形态按需再议。

### P2

7. **压缩窗口不可配、无 thrash 保护**：Claude `/autocompact` 按 token 设窗口、反复压不动时停并报错防死循环。pure 判据（暖窗增量）更细，但缺用户旋钮与 thrash 上限，最后 1 个 token 的兜底已有（预算矩阵），压缩侧可补同类上界。
8. **研究类任务 prompt 膨胀**：task2 869s/128 万 prompt → 25KB，原始数据整段进上下文。与 P0-3 的 prune 及落盘截断同解，不单独立项。

## 三、三家机制速记（对标依据）

- **Codex**：`model_reasoning_effort`（minimal…xhigh）、`plan_mode_reasoning_effort` 独立档、`model_reasoning_summary`、`model_verbosity`；`approval_policy` 分级（untrusted/on-request/never/granular）+ sandbox。思考控制在参数层，计划阶段可单独配。
- **Claude Code**：`/effort` 会话内分档（low…xhigh/max，max 明示易过度思考），`ultrathink` 单轮加深；`/plan` 只读探索；子 agent 独立上下文 + 自动压缩；`/autocompact` 窗口可配、默认按模型调优、thrash 保护停机报错。
- **OpenCode**：build/plan 双主 agent（plan 只读、仅可写 plan 文件），general/explore/scout 子 agent 分工；reasoning `effort`/`budget` 变体按模型配置；compaction auto+keep 15k+buffer 15%，摘要复用 prompt cache 并可预写；`prune` 裁旧工具输出（默认关）。注：用户所称「opencode2」按其 v2 文档取证。

## 四、落地状态（2026-12-11，阶段 0–5）

| 阶段 | 内容 | 落点 | 提交 | 默认 |
|---|---|---|---|---|
| 0 | 单轮 reasoning 峰值、绿后工具计数进入观测 | `promptObservability.ts` | `f64d381` | 总是记录（字段缺席=无数据） |
| 1 | 思考硬顶（流中截断 + 续跑缝）与会话努力档 | `reasoningNudge.ts`、`AgentLoopEngine.ts`、GUI 设置、CLI `--effort` | `f64d381` | 硬顶 32000 字符，`PURE_REASONING_CAP_CHARS`；effort 缺省 auto |
| 2 | 绿后重复项目验收的硬收口 | `stopAtGreen.ts`、`AgentLoopEngine.ts` | `885627f` | `PURE_GREEN_GATE=soft`（与历史行为一致） |
| 3 | 落定完整性核查（动手类零动作） | `completionAudit.ts`、`AgentLoopEngine.ts` | `629ca90`、`27b9477` | 开，`PURE_COMPLETION_AUDIT=0` 关 |
| 4 | 过半窗口时旧大工具输出头尾裁剪 | `toolOutputPrune.ts`、`ContextEngine.inputWindowTokens()` | `361d8ad` | 开，`PURE_TOOL_PRUNE=0` 关 |
| 5 | 翻默认 | — | — | **未执行**，理由见下 |

阶段 5 暂不翻默认的依据：本方案的收益指标是 frontier 长尾回合数（18 → ≤10）与
重复验证次数，这两项只能在真机三连里读。现有证据只有 2026-12-11 的两次 CLI
冒烟（一问一答回到 turn 1；动手类 4 轮完成、写入与验证真实发生），只能证明
「不误触发」，不能证明收益。翻 `PURE_GREEN_GATE` 默认到 `hard` 会改变所有用户
的停止行为，没有真机对照就翻，等于拿全量用户做 A/B。

下一步（阶段 5 开工条件）：按 `docs/archive/gui-eval-retrospective-2026-12.md` 的三件事
复跑一次，用 `bun run report:gui --json` 对比回合数、`postGreenToolCalls`、
`maxRoundReasoningChars` 三项；收益成立再翻默认，不成立就回退该机制而不是留半开。

### 阶段 5 开工条件复核（2026-12-11 晚，真机三连 `session_1796989699355_2`）

同一会话依次跑贪吃蛇小游戏、AI agent 技术汇总、代码仓审查三件事，全部落盘：
`index.html`（13.8KB，`tests/verify-snake.cjs` 16/16 PASS）、`agent-tech-summary.md`（10.0KB）、
`review-pure-repo.md`（10.2KB）。总 prompt 2,553,476 / 缓存命中 2,452,864（96.1%）/
输出 44,589，≈$0.0334，67 次工具调用。三件事各 1 个用户回合（`turn_settled` 3 次），
分别 90.6s / 60.3s / 106.3s。阶段 0 新字段（`~/.pure/observations/app.jsonl`，本会话 5 条
`agent_run`；含落定核查追加轮）：

| 判据 | 三连实测 | 判定 |
|---|---|---|
| `maxRoundReasoningChars` | 8889 / 7078 / 5161，全部远低于硬顶 32000 | 阶段 1 硬顶本轮未触达（无证据它救了谁，也不证明它没被需要） |
| `postGreenToolCalls` | 5 条记录字段全部缺席：普通回合 `verify-snake.cjs`/`verify-doc.py` 等验收命令不命中 `isGreenEvidenceCommand` 的项目级二次触发口径 | 三连没有测到绿后硬收口路径，阶段 2 收益在本样本上无数据 |
| `completion_audit` | 注入 2 次，均在第一件事内：写入已发生却判零动作，追加 1 次工具调用（重跑验证）后放行 | 阶段 3 的「本轮」记账口径对跨轮写入不成立——第一件事的真实写入在审计轮之前审计却仍触发；产物无损但多耗 1 轮 |
| 重复命令 | `verify-snake.cjs` 重复 2 次（两处命令串不同：管道尾与重定向）、`verify-doc.py` 重复 3 次 | 小样本下重复验证仍常见（每件都在绿后重跑 1–2 次确认），`commandReuse` 本会话命中 0——命令串一变就绕过去重 |

结论：**阶段 5 仍不翻 `PURE_GREEN_GATE` 默认**。不是收益被证伪，而是绿后拦截路径在
这三件事里根本没被触发（fast-path 字段缺席），此时翻默认等于在无样本上改行为——与
当初暂缓的理由一致。阶段 5 的开工条件应改成「先有能命中项目级验收命令的真机样本」
（如带 `bun test`/`tsc --noEmit` 的代码仓任务），而不是再跑一遍这三件。上面记下的阶段 3
跨轮误判待修已落地：落定核查改按当前任务段记账（最后一条非 internal 用户消息之后扫转录，
段内已有成功的改世界工具消息即算已动手），引擎新用例锁定宿主自动续跑（userInternal）形态；
新任务自带新用户消息作段界，旧写入不会替新任务背书。

### 阶段 5 代码仓样本复核（2026-12-11 晚续，真机 `session_1796992078065_2`）

上一节的开工条件是「先有能命中项目级验收命令的真机样本」。本轮在同一会话跑了两轮
代码仓小任务，逐行读 `~/.pure/observations/app.jsonl` 的 `agent_run` 记录复核：

| 轮次 | 验收任务与命令 | `postGreenToolCalls` | `maxRoundReasoningChars` | 工具调用 |
|---|---|---|---|---|
| 首轮 | 新增 `tinySlug.ts` + 测试，验收用 `bun test src/shared/__tests__/tinySlug.test.ts`（带测试路径的局部跑） | 缺席 | 418 | 6 |
| 次轮 | 补两例测试，验收第一步仓根整段 `bun run typecheck`（明令禁止管道截断），绿后按任务要求再跑局部 `bun test` 复核 | **1** | 122 | 5 |

首轮缺席不是 bug：`stopAtGreen.ts` 的口径注释明示「带测试路径的局部跑不算绿，那时
验收面还没覆盖完」——本机实测 `isGreenEvidenceCommand('bun test src/shared/__tests__/tinySlug.test.ts')=false`、
裸 `bun test` 为 `true`，与注释一致。口径教训：要命中绿后计数路径，验收必须用项目级
整段裸命令（`bun run typecheck`/`tsc --noEmit`/裸 `bun test`），局部跑与管道尾巴都不算。

次轮是阶段 0 字段上线以来**第一条非缺席**的 `postGreenToolCalls`：`typecheck` 绿后引擎
注入了 `stop_at_green` 提醒，模型仍按任务指定跑了第二步局部复核，观测层记下了这次
绿后调用。思考峰值 122 远低于硬顶 32000，阶段 1 硬顶本轮同样未触达。

裁决：**样本门槛已过（路径首次在真机触发），但仍不翻 `PURE_GREEN_GATE` 默认到 `hard`**。
理由是样本量：命中样本只有 n=1 条绿后调用、单个任务、单个模型（DeepSeek v4-flash），
能证明「计数路径可达」，证明不了「硬拦收益成立」——这 1 次绿后调用其实是任务明令的
第二步验收，翻 hard 后它会被拒两次再放行，收益与误伤都还没有对照数据。下一步应以
命中项目级验收的代码仓任务扩样本（多任务、多轮次读 `postGreenToolCalls` 分布与误拦
情况），收益成立再翻默认，不成立就回退该机制而不是留半开。两轮样本产物（`tinySlug`
两文件）已删除，未入仓。

### 阶段 5 扩样本复核（2026-12-11 晚续二，同会话三轮自然行为）

为区分「模型自然绿后重复」与「提示词制造的绿后调用」，又跑了两轮只要求整段
`bun run typecheck`、绿后行为不加任何提示的任务（同一会话，观测行 5296/5302）：

| 轮次 | 任务 | `postGreenToolCalls` | `maxRoundReasoningChars` | 工具调用 |
|---|---|---|---|---|
| 样本 A | 新增 `tinyTrim.ts` + 测试，只要求整段 `bun run typecheck` | 缺席（绿后 0 次） | 69 | 3（2 写 + 1 typecheck） |
| 样本 B | 给 `langDetect.test.ts` 追加两例锁定现有行为，不改实现，只要求整段 `bun run typecheck` | 缺席（绿后 0 次） | 384 | 4（2 读 + 1 改 + 1 typecheck） |

两轮模型在 `typecheck` 绿后都直接收尾，还主动声明「没跑 `bun test`，用例断言结果尚未
验证」——自然绿后重复验证在这两个样本上是 0 次。加上上一节 n=1（任务明令的第二步
复核），三轮命中样本的分布是：自然重复 0/2、提示词制造 1/1。样本产物已清理
（`tinyTrim` 两文件删除、`langDetect.test.ts` 的追加改动已 `git checkout` 恢复）。

裁决维持：**不翻 hard**。现在的证据形态是「绿后重复验证要治的长尾形状（绿后反复
重跑项目验收）在小任务简单验收场景下没有自然出现」，翻 hard 在这类任务上只有误伤面
（上一节那次明令复核会被拒两次）。真正的收益场景是 ab-short-request 那种长尾任务
（18 回合）——但本批样本没有复现那个形状，所以仍无收益数据。下一步若要裁决，应跑
长尾形状的任务（多文件改动 + 多轮验收）而不是继续堆小任务样本；在那之前维持
`PURE_GREEN_GATE=soft`，机制保留可观测（`postGreenToolCalls` 字段继续记账），不删除。

### 阶段 5 长尾样本：多轮项目验收下 hard 会误伤（2026-12-11 晚续三，观测行 5308）

按上一节结论改跑长尾形状：同一会话里三步任务（新建 `tinyWords.ts` → 其测试 →
`tinyPad.ts` + 测试，共 4 文件），**每一步都要在仓根整段跑 `bun run typecheck` 再进下一步**。
实测 7 次工具：写、typecheck、写、typecheck、写、写、typecheck，三轮验收各约 17s；
`postGreenToolCalls=5`（首次绿后仍发生 5 次调用）、`maxRoundReasoningChars=907`。
这是本项立项以来最大的绿后计数样本，但它恰好揭了机制的问题而不是它的收益：

- 这 5 次绿后调用里，两次 `typecheck` 是**新写入之后**的重新验收，前一发绿已经因为
  源码变了而作废；把它们算成「重跑已验证的检查」是口径错误。
- 本机用 `createGreenGate('hard')` 实证：`observe(typecheck, true)` 置绿后，即使中间
  有一发成功的 `write_file`，`judgeRerun(typecheck)` 仍依次返回 `refuse: true`（第 1、2 次）
  与 `refuse: true, forced: true`（第 3 次）。`greenSeen` 从不清零，写世界不会作废旧绿。
- 后果：本样本在 hard 下会拒掉第二步、第三步的验收，随之摘工具，模型只能在未验证的
  树上交付——把一个「照用户要求逐阶段验收」的任务判成了重复验收。

裁决：**继续维持 `soft`，且这次不是样本不足，而是机制在长尾形状上确定性误伤**。翻默认
之前必须先补一条判据：任何改动世界的工具调用（写文件/改文件/带副作用的命令）成功后，
本轮已记的绿证据作废，下一次项目验收重新算首次绿。这条是确定性事实（树变了），不需要
猜任务是否完成，与既有「只拦确定性重跑」的设计原则一致。补完并过测试后，再拿本样本
形态复测，收益指标才能用同一批任务量。

测量上的教训：探针的落定判据仍偏弱（本轮 `gui-probe` 在 `replyTail` 还写着「正在生成…」
时就以 `ok:true` 提前退出），真实落定以观测行与 `agent_run` 写入为准；样本产物
（`tinyWords`/`tinyPad` 四文件）已删除，未入仓。

冒烟还暴露并修掉了一处真实缺口（`27b9477`）：引擎拿到的是装配后的 user 文本，
`<task_context>` 里的工具说明含动作词，纯问答曾被判成施工并连推三轮。现在判形
前先剥上下文块与代码块。

## 五、验证与边界

- 本轮为纯审视，无代码改动，未跑 typecheck/测试；引用的 pure 数据为既有证据：复跑报表（`session_1796970953086_3`，2026-12-11 已复算一致）、ab-short-request 判例（2026-11-20）、appwall 判例（`reasoningNudge.ts` 头注释）。
- 三家文档为 2026-12-11 当日检索快照，版本演进后以官方文档为准；OpenCode `prune` 默认关闭，引用时不得说成默认开启。
- P0 三项均为立项建议而非已实施；实施时须按决策边界走机制化（确定性证据判定），不堆提示词。
