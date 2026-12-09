# 语言指令接线：中文提问、思考跑英文的根因与判例（2026-12）

> 状态：**落地（2026-12-09）**。基线 `v4.13.1`；本轮改动落在 `8fa01f0d`（此前状态锚 `cc6c2ed8`）。真机数据取自 GLM-5.3-flash（默认模型当日欠费，`403 AccountOverdueError`）。
> 范围：`src/shared/langDetect.ts`、`src/shared/PromptAssembler.ts`、`src/coding-agent/SubagentOrchestrator.ts`、`src/ui/chat.ts`、`scripts/sync-default-agents-md.ts`。
> 源头：用户提问——「看一下哪些约定导致了，用中文提问题，思考过程显示的总是英文」。
> 纪律：本文记判据与证据；与实现冲突时以代码为准。

## 一、结论

**病因不是文案软，是指令根本没进请求。** `replyLanguageDirective` 的唯一生产者在 `compileRequestWorkflow`（`src/shared/requestWorkflow.ts`），而它只被语义路由 `src/coding-agent/turnRoute.ts` 调用；三个真正的装配调用点——GUI（`src/ui/chat.ts`）、CLI（`src/cliRepl.ts`）、通道（`src/channels/prompting.ts`）——都只传 `envFacts` / `protocol` / `plan` 等分区，没有把 `languageDirective` 交给 `PromptAssembler.assemble()`。于是从 11-06「指令搬进 user-turn」那次迁移起，这条指令就长期缺席，模型压根没被要求用中文思考。

判断依据是**可观测的请求体**，不是模型表现：改前一轮中文提问，会话 `messages.jsonl` 里 `用中文思考与输出` 命中 **0** 次；接线后同一路径命中 1 次。指令在不在场，能一眼二分——这也是本次把指令文案改成可核查约束（首句语言、术语照抄、禁止整段换语言）的理由：没有验收条件的文案，改没改好无从判定。

## 二、修法

| 位置 | 改动 | 为什么在这 |
|---|---|---|
| `PromptAssembler.assemble()` | 调用方没给 `languageDirective` 时按 `userText` 兜底注入；显式传入仍优先 | 单一汇合点。放在三个调用点各补一遍，下一个 surface 还会漏——这轮就是漏了三次 |
| `langDetect.replyLanguageDirective()` | 一句祈使 → 三条可核查约束 | 真机判例：单句软指令拦不住 reasoning 换语言，带首句/照抄条件的写法才能回读验收 |
| `SubagentOrchestrator` 的 `userPrompt` | 按委派任务原文判语言，用主回合同一个 `composeUserTurn` 包成 `<task_context>` 放在正文之前 | 子 agent 自建引擎、不走 `turnRoute`；裸拼在正文后面的服从率明显更低（见§三判例 C） |

system 前缀不动：指令随 user-turn 注入件走，语言切换不打断前缀缓存（这条是 11-06 迁移的原始动机，本次延续）。

## 三、真机判例

**判例 A（主回合 · GLM-5.3-flash，同一句「用一句话解释什么是幂等…」）**

- 改前：`The user asks a simple concept question in Chinese: "用一句话解释什么是幂等…"` → 首句英文，后半段滑进中文。
- 改后 · 问答回合：`这是一个纯知识问答，不需要任何工具调用。用中文简洁回答即可。`
- 改后 · 动手回合（写 `notes.md` + 读回确认）：`用户要求在 tmp/lang-probe 下写 notes.md，内容是 3 条…`

**判例 B（子 agent · 5 次采样，复刻真实 systemPrompt＝人格内核＋角色 prompt）**

| 形态 | 首句中文率 |
|---|---|
| 带指令（当前代码） | **3/5** |
| 不带指令（改前形态） | **0/5** |

指令在子 agent 路径**有效但不保证**：两次采样仍从英文起句，且模型在 reasoning 里显式提到「要求用中文思考和输出」却继续用英文推理。

**判例 C（同一探针，找装配位置 · 各 6 次采样）**

判据是「跟随输入语言」：中文任务→中文思考，英文任务→英文思考（不是恒中文）。

| 形态 | 中文任务首句中文 | 英文任务首句英文 |
|---|---|---|
| 裸拼在正文后面（首次落地） | 8/24（四组：2/6、1/6、2/6、3/6） | 6/6 |
| `composeUserTurn` 包 `<task_context>`、放在正文前 | **24/30**（五组：5/6、5/6、4/6、6/6、4/6） | 6/6 |

同题对照里，`system` 末尾追加指令（2/5）、`system`+`user` 双处（2/5）都不如 `task_context`（5/5）；更硬的措辞（「不得先用英文搭框架」）反而掉到 2/6，加重罚条款（「出现成段英文视为失败」）与基准持平（6/6 对 6/6、4/6 对 4/6）——所以最终只改位置与外壳，不改措辞。

英文方向 12/12 不受影响，说明这条指令不会把英文任务拖成中文。

## 四、连带修掉的 AGENTS v4 乒乓

同日排查「每次启动 CLI 都打印『默认约定已更新到 v4』」，根因是两处叠加：

1. `scripts/sync-default-agents-md.ts` 用 `new URL('../', import.meta.url).pathname` 解析根目录，Windows 上得到 `/D:/...` 前缀，脚本直接 ENOENT——**模板改了，`src-tauri/AGENTS.md` 这份 gitignore 的打包孪生文件从没被重新生成**。
2. GUI 侧把默认文本先 `stripDefaultMarkers` 再交给 `upgradeSeededAgentsMd`，头部版本标记被剥掉，基线版本写成 0。

于是 GUI 每次启动按旧版孪生把 `~/.pure/AGENTS.md` 降级回 v0，下一次 CLI 又升到 v4，两边来回拉锯，基线文件每次都被重写。修法：脚本改用 `fileURLToPath`，GUI 传未剥标记的原文（升级函数内部自己剥）。验证：CLI → 重启 GUI → CLI 连跑，基线 `mtime` 不动、不再打印升级提示。

## 五、剩余挂账

- 子 agent 的思考语言从 8/24 抬到 24/30（仍非 100%）。再往上需要更强机制（provider 侧参数、或按 reasoning 首句做一次自动重说），不在本刀范围；措辞加强已被判例 C 否决。
- 判例 C 的样本量是每组 6 次、单模型（GLM-5.3-flash），小样本；换模型后需重测。
- 只在 GLM-5.3-flash 上取样。默认模型（`custom002 / deepseek-v4-1-flash-261017`）当日欠费，未覆盖；换模型后首句中文率需重测。
- CLI 一次性 `-p` 不打印 thinking，CLI 路径只验证了「同一处 `assemble` 兜底」的代码路径，没有 CLI 侧的语言对比数据。
- `replyLanguageDirective` 的英文档未被非中文用户实测，当前只是与中文档对称。
