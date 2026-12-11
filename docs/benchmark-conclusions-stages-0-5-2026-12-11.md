# 对标改造阶段 0–5：结论汇总（2026-12-11）

> 状态：**阶段结论汇总（2026-12-11 晚）** | 代码状态锚：`ece4537`（本文提交 `8d8428c`，只动文档） | 上游：[benchmark-vs-mature-agents-2026-12-11.md](benchmark-vs-mature-agents-2026-12-11.md)（对标正文与证据索引）
> 范围：只收阶段 0–5 的裁决、默认值与真机读数；三家机制速记与不成熟点清单不在此重复。
> 纪律：本文只陈述有读数的结论。没有读数的判断写成待证，不当成立。

## 一、一句话结论

五件改造里，**阶段 1/3/4 可以按现有默认留在主线**（有真机读数、无已知误伤）；**阶段 2 的 `hard` 档不能翻默认**，原因已经从「样本不足」变成「机制在多阶段验收上确定性误伤」；**阶段 5 因此仍不执行**。阶段 0 是纯度量，已经产出了裁决需要的两个字段，但这两个字段至今只在一个形状上拿到过非缺席值。

## 二、阶段表

| 阶段 | 内容 | 落点 | 提交 | 当前默认 | 状态 |
|---|---|---|---|---|---|
| 0 | 单轮 reasoning 峰值、绿后工具计数进观测 | `promptObservability.ts` | `f64d381` | 总是记录（字段缺席=无数据） | 已落，度量可用 |
| 1 | 思考硬顶（流中截断 + 续跑缝）与会话努力档 | `reasoningNudge.ts`、`AgentLoopEngine.ts`、GUI 设置、CLI `--effort` | `f64d381` | 硬顶 32000 字符（`PURE_REASONING_CAP_CHARS`，0 关）；effort 缺省 auto | 已落，本轮样本从未触达硬顶 |
| 2 | 绿后重复项目验收的硬收口 | `stopAtGreen.ts`、`AgentLoopEngine.ts` | `885627f`、`7726214` | `PURE_GREEN_GATE=off`（v4.13.4 起；soft/hard 显式开） | 误伤已修，**仍不翻 hard** |
| 3 | 落定完整性核查（动手类零动作） | `completionAudit.ts`、`AgentLoopEngine.ts` | `629ca90`、`27b9477`、`be258e0` | 开（`PURE_COMPLETION_AUDIT=0` 关） | 已落；跨轮误判已修 |
| 4 | 过半窗口时旧大工具输出头尾裁剪 | `toolOutputPrune.ts`、`ContextEngine.inputWindowTokens()` | `361d8ad` | 开（`PURE_TOOL_PRUNE=0` 关） | 已落；本轮样本未触达阈值 |
| 5 | 翻默认 | — | — | 未执行 | **阻塞**，见第四节 |

## 三、真机证据台账

### 3.1 三连基线（`session_1796989699355_2`）

贪吃蛇小游戏 / AI agent 技术汇总 / 代码仓审查，三件事各 1 个用户回合，全部落盘
（`index.html` 13.8KB + `verify-snake.cjs` 16/16 PASS、`agent-tech-summary.md` 10.0KB、
`review-pure-repo.md` 10.2KB）。

| 项 | 读数 |
|---|---|
| 总 prompt / 缓存命中 / 输出 | 2,553,476 / 2,452,864（96.1%）/ 44,589 |
| 成本 / 工具调用 | ≈$0.0334 / 67 次 |
| 三件耗时 | 90.6s / 60.3s / 106.3s |
| `maxRoundReasoningChars` | 8889 / 7078 / 5161（硬顶 32000 未触达） |
| `postGreenToolCalls` | 5 条记录全部缺席（验收命令不命中项目级口径） |
| `completion_audit` | 注入 2 次，均在第一件事内；写入已发生仍判零动作，追加 1 轮后放行 |
| 重复命令 | `verify-snake.cjs` 2 次、`verify-doc.py` 3 次；`commandReuseHits=0` |

### 3.2 阶段 5 专项样本（同一会话，观测行 5278–5308）

| 序号 | 任务与验收 | `postGreenToolCalls` | `maxRoundReasoningChars` | 工具 |
|---|---|---|---:|---:|
| ① | 新增 `tinySlug`，验收为带路径的局部 `bun test` | 缺席 | 418 | 6 |
| ② | 同上补两例，验收先整段 `bun run typecheck`，绿后按任务要求跑局部 `bun test` | **1** | 122 | 5 |
| ③ 样本 A | 新增 `tinyTrim` + 测试，只要求整段 `typecheck`，绿后不加提示 | 缺席 | 69 | 3 |
| ④ 样本 B | 给 `langDetect.test.ts` 追加两例，只要求整段 `typecheck` | 缺席 | 384 | 4 |
| ⑤ 长尾 | 三步任务 4 文件，每步仓根整段 `typecheck`（三次，各约 17s） | **5** | 907 | 7 |

读法要点：

- ①的缺席是口径正确，不是 bug：带测试路径的局部跑不算绿（本机实测
  `isGreenEvidenceCommand('bun test src/shared/__tests__/tinySlug.test.ts')=false`，
  裸 `bun test` 为 `true`）。要命中绿后计数，验收必须是项目级整段命令。
- ②的 1 次是任务明令的第二步复核，属提示词制造，不代表自然行为。
- ③④才是自然行为样本：绿后 0 次调用，模型自己收尾并声明「没跑 `bun test`，断言未验证」。
- ⑤的 5 次同样是任务明令的三步验收，但它暴露了阶段 2 的机制缺陷（见 4.1）。

汇总分布：自然绿后重复 **0/2**，提示词制造 **2/2**，长尾多阶段 **5 次全为任务要求**。

## 四、两条阻塞与取舍

### 4.1 阶段 2 机制缺陷：改世界不作废旧绿（确定性）

`createGate()` 的 `greenSeen` 从不清零。本机实证（`createGreenGate('hard')`）：

```
observe(typecheck, true) → 置绿
judgeRerun(write_file)   → 放行（写世界不重置绿）
judgeRerun(typecheck)    → { refuse: true }            # 第 1 次
judgeRerun(typecheck)    → { refuse: true }            # 第 2 次
judgeRerun(typecheck)    → { refuse: true, forced: true }  # 摘工具
```

后果：样本 ⑤ 这种「写一步、验一步」的任务在 `hard` 下，第二步与第三步的验收会被拒，
随后工具被摘，模型只能在未验证的树上交付——把「照用户要求逐阶段验收」判成了重复验收。

结论：翻默认之前必须先补一条判据——**任何改动世界的工具成功后，本轮已记的绿证据作废，
下一次项目验收重新算首次绿**。这是确定性事实（树变了），不猜任务是否完成，与既有
「只拦确定性重跑」的原则一致。

### 4.1.1 修复与两臂复测（v4.13.4）

修复已落（`7726214`）：成功改世界的结果（绿证据本身除外）先作废旧绿并清零重跑配额，
撤工具与已发提醒不因写入复位；同时把软提醒默认改为 `off`，`soft` 保留为 A/B 臂。

同一份包、同一个长尾任务（三步、每步写完跑整段 `bun run typecheck`），只差环境变量：

| 臂 | 工具 | `postGreenToolCalls` | 思考峰值 | 被拦次数 | note |
|---|---:|---:|---:|---:|---|
| off（默认） | 11 | 6 | 1009 | 0 | 三次验收均真执行 |
| hard | 16 | 8 | 2200 | **0** | 三次验收均真执行，无误伤 |

两条结论：**误伤已消失**（修复前同样形状会拒掉第 2、3 次并摘工具）；**收益依然未测出**——
这个 fixture 每一步都先写作再验收，每次验收都是「首次绿」，`hard` 在结构上不可能触发，
`postGreenToolCalls` 里的绿后调用全是用户明令的步骤验收。要证收益，需要一个「最终绿之后
仍自发重跑」的形状，至今没在真机上出现过。

测量上的补充判例：模型会把验收写成 `bun run typecheck; echo "EXIT=$?"`，分号尾巴换掉退出码，
按 11-22 口径正确地不算绿——第一臂因此一度得到缺席值。提示词必须明令「命令原样、不许
任何尾巴」，否则测的不是机制而是模型的输出习惯。

### 4.2 阶段 2 软提醒：无收益证据，且有指令冲突

唯一受控 A/B（`docs/evals/ab-stop-at-green-2026-11-21.md`，`8175fa8`，300 文件 fixture，n=2）：
两臂绿后回合都是 1，回合 6.0 vs 5.5、工具 6.0 vs 7.5、token 差异落在噪声里。原话是
「这一刀没有改变行为」，「任何『验收即停省了 N 轮』的说法都不成立」。

而提醒文本（`renderStopAtGreen`）含 `no extra tests`，样本 ⑤ 第 1 步绿时就注入，与用户
明确要求的多步验收直接冲突（强模型按用户继续了，弱模型可能照办而少跑验收）。它还是
一条随会话持久化的 internal user 消息，绿点之后每轮都要重付。

`postGreenToolCalls` 由 `ToolResult` 事件独立计数（`promptObservability.ts:503–516`），
不经过 `greenWatch`，所以**删除注入不影响观测**。

## 五、翻默认的判据（未满足）

阶段 5 要翻 `PURE_GREEN_GATE=hard`，需要同时满足：

1. ✅ 4.1 的「改世界作废旧绿」判据已落地并有测试锁定（`7726214`）；
2. ✅ 软提醒的取舍已定：默认关、保留 `PURE_GREEN_GATE=soft` 做 A/B 臂；
3. ⏳ 长尾 fixture 上 off / hard 两臂对照：已跑通一轮（各 1 次，被拦 0 / 0），但该 fixture
   每步先写作再验收，`hard` 结构上无法触发；需换成「最终绿之后仍自发重跑」的形状，
   每臂 ≥3 次。

现有证据能证明「不再误伤」，仍不能证明收益——绿后硬收口目前是一个安全但没被证明有用的
机制，所以保持非默认。

## 六、工程判例（这轮踩到并值得留下）

1. **绿口径**：带测试路径的局部跑不算项目级绿；管道、分号尾巴、`|| true` 都不算（退出码
   被换走）。写验收提示词时必须明令「整段、不要管道」。
2. **模型有截断输出的强倾向**：首轮 4 条 `execute_command` 里 3 条带 `| head` / `2>&1; echo`
   / `$(ls …)`，只有验收命令是干净整段。
3. **GUI 探针落定判据偏弱**：`gui-probe` 会在任务仍在生成时以 `ok:true` 提前退出
   （`replyTail` 里还写着「正在生成…」）。真实落定只以观测行与 `agent_run` 写入为准，
   超时不重发。
4. **观测文件必须逐行容错解析**：`~/.pure/observations/app.jsonl` 有非标准行，整文件
   `json.loads` 会 `JSONDecodeError: Extra data`。
5. **同题跨轮不可比**：提示词里把「绿后还要跑 X」写明，测到的就是提示词，不是模型行为。
   自然行为样本必须让绿后的动作留空。

## 七、验证状态

本文为文档整理；配套代码改动见 `7726214`（`bun run typecheck` 通过，`stopAtGreen` + `AgentLoopEngine`
147 pass，`lint:conventions` 通过），两臂真机读数见 4.1.1。文中所有 pure 侧读数均来自
`~/.pure/observations/app.jsonl` 与既有评测记录；三家对照以官方文档 2026-12-11 快照为准。
`PURE_GREEN_GATE=hard`、`PURE_REASONING_CAP_CHARS`、`PURE_TOOL_PRUNE`、`PURE_COMPLETION_AUDIT`
均可用环境变量改变行为，复测须同码两臂，不用两个构建。
