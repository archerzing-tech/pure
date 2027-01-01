# Changelog

All notable changes to **Pure**. Each release's section is shown as the GitHub
release summary when publishing (see `.github/workflows/release.yml`).
v3.3.5 – v3.3.14 的逐版明细见 git tag 历史；本文件自 v3.3.15 起按产品线补齐。

## v4.15.13

**CLI 非交互验证授权、验证脚本周转与 `read_file` 行范围校验**

- **非交互模式可跑工作区验证脚本**：非交互授权补上工作区自建验证脚本（`python3 verify.py`、`node tests/verify.mjs`、`python3 evidence/verify.py baseline`，含工作区内绝对路径），支持 `cd <工作区>` 前缀、`for` 验证循环、`node --check` 语法检查、只读探路命令（`node -v && pwd`、`git status` 等）与写入 `/tmp` 的验证输出重定向；绝对路径、`..`、内联代码（`-c/-e`）、命令替换与其它写盘仍拒绝。
- **验证脚本编辑限额修正**：验证脚本首次创建不占配额（同一产品状态下最多新建 3 个脚本文件），产品文件成功改写后重置脚本编辑配额，单轮改写上限由 3 提到 8；不再把「改产品 → 补断言 → 改产品 → 修断言」或修一轮 harness 错堵死，只反复改测试不动产品的循环仍会被拦。
- **`read_file` 倒置行范围报错**：`startLine > endLine` 不再静默返回空内容；Node 与 Rust 两侧同步返回明确错误，提示两者均为 1 起始且 `endLine` 必须不小于 `startLine`。
- **回归案例**：新增 `verify:game-audit-fixes` live 案例，在空工作区跑「游戏 + 3 轮单点优化」，校验非交互验证命令可执行、脚本编辑不被误拒、三轮优化落地。

验证：`bun run typecheck`、`bun run lint:conventions`、相关定向测试 66 pass、`cargo check --lib` 与本案例通过。

## v4.15.12

**固定上下文观测、粘贴修复与真机多轮验证**

- **固定上下文逐请求观测与基线报告**：把 `cache_creation` 从 miss 中单列，按请求记录 system/inject 分段估算、usage 费用、时间戳与相邻间隔，并新增 `report:fixed-context` 聚合脚本；总量与缓存读写以 provider usage 为准。
- **缓存读写口径修正**：仅在 `cache_creation > 0` 时采用读写口径计算命中率，否则回退 `hit/(hit+miss)`，避免端点显式上报 `cache_creation=0` 时把命中率误算成 100%。
- **稳定前缀与环境事实锁测试**：补齐同会话连续两轮 system/tools 序列化逐字节一致、deferred 工具只追加尾部、跨重启静态环境事实归一化与相邻回合间隔分布测试；GUI/CLI 环境事实拼装统一到 `shared/environmentProbe`，prefix 观测新增 `environmentHash`。
- **修复 Word/PPT 短文本粘贴**：剪贴板同时带纯文本与图片预览时改为文本优先，十来字短文本直接进入输入框，只有无纯文本时才保存为图片附件。
- **GUI 真机多轮验证**：用 `hy4` 与 `hy4.1` 各跑任务看板和记账本两个三续轮案例，全部通过模型自测脚本与独立 Playwright 验收。

验证：`bun run typecheck`、固定上下文/前缀稳定性/粘贴 chip 相关定向测试通过。

## v4.15.11

**联网检索效率改造批次 1：结构化快路、live 工具面与失败噪音收口**

本版同时包含未单独打 tag 的 v4.15.10 验证脚本、工作区约定与交接卡修正。

- **天气结构化快路可用**：`extractLocation` 清洗日期、未来 N 天/一周、实时/走势与口语问法，英文保留多词地名；地点归一全角标点、国家后缀并把 `xian` 映射为 `Xi'an`，geocode 多候选按名称精确匹配再取人口最大，提取失败回退默认城市。天气结果扩到 7 天逐日，缓存按归一城市 + 天数命中，真机「今天天气如何 → 未来 7 天走势」第二问零网络命中。
- **live 档真正拿到联网工具**：`filterToolsForProfile` 为 live 档补回 deferred 的 `researcher_web` / `researcher_docs` / `web_public_api`，追加在常驻工具之后保持稳定顺序。
- **相关性门收紧**：中文 bigram 去掉叠字（如「天天」），并要求同时覆盖 ≥2 个 bigram 且覆盖率 ≥50%，不再放行「西安 + 实时路况」这类 2/6 命中的垃圾结果。
- **失败噪音收口**：`web_search` 无结果/全失败文案压到 ≤300 字符；工具结果已自带 do-not-retry 指令时，`netFailureHint` 不再叠加同义中文说明，`AgentLoopEngine` 也不再追加重复错误摘要。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun test`（7011 pass / 4 skip / 0 fail）。

## v4.15.10

**真机会话对照后的四处验证与上下文收口**

- **验证脚本改动后真跑新增断言**：此前改写 `verify.mjs` 补检查项后，复用守卫仍按产品文件指纹命中旧通过输出并回放、拒绝重跑，新增断言从未执行。现在脚本改写作废本回合「已通过」结论，让新检查真跑一次；重复验证计数口径不变，继续拦只修测试 stub 的循环。
- **工作区外的 AGENTS.md 不再漏进会话**：真读触发下层约定的路径过滤原先只看 `..`，工作区外的绝对路径被放行，模型读到宿主目录里的技能文档时会把 `~/.pure/AGENTS.md` 这类宿主应用自身的开发约定灌进无关会话。现在 GUI 与 CLI 统一只认工作区内相对路径。
- **并行提醒不再把验收脚本算作产品体量**：20KB 单文件作品加 5KB `verify.mjs` 凑过 24KB 阈值会误报「零委派」，现在验收脚本与测试脚手架的写入不计入主线直写体量。
- **交接卡摘录只认真人请求**：跨回合交接卡此前直接截取 user 消息前 120 字，Harness 的 `<session_memory>` 等注入头会把真正请求挤出卡片。现在先剥掉宿主注入块再摘录。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun test`（7002 pass / 0 fail）、`bun run build`。

## v4.15.9

**内置供应商卡片可删除，删除后可恢复**

- **内置供应商卡片可删除**：此前内置供应商卡片没有删除按钮，`removeProvider()` 遇到内置 id 也直接返回，造成“点不了 ×”或“删了又回来”。现在内置卡片和自定义卡片一样可删：删除时把内置 id 记入 `hiddenProviders`，并清理其覆盖配置、模型库、模型名和已保存密钥；删的是当前默认供应商时自动切到下一个可见供应商。
- **恢复内置供应商**：隐藏后网格底部出现“恢复内置供应商”按钮，一键恢复全部隐藏的内置卡片。`hiddenProviders` 默认空数组，加载时只保留合法内置 id 并去重。

验证：`bun run typecheck`、`bun run lint:conventions`、`modelEditorLayout` / `configMigration` 定向测试（41 pass / 0 fail）。

## v4.15.8

**实时问法优先拿到精简工具面，并记录每轮工具面档位**

- **实时问法工具面优先级**：「帮我查一下西安天气」「看看今天天气怎么样」「搜一下今天的热点新闻」这类带只读动作的实时问法，此前先命中 `action-read`，仍拿到完整 35 工具面（工具 schema 约 1.2 万 token）。现在实时领域词命中且其余命中项只有只读动作时优先走 `live`（4 个工具，schema 约 0.15 万 token）；同时出现工程对象或产物动作（文件、项目、接口、写/保存等）时仍走完整工具面。实测单请求固定成本从约 1.8 万降到约 0.7 万 token。
- **观测记录工具面档位**：`agent_run` 观测新增 `toolProfile` 字段，事后可审计每轮实际走的是 `live` 还是 `full`；旧记录缺席按无数据处理。

验证：`bun run typecheck`、`bun run lint:conventions`、`contextMode` / `contextModeReplay` / `promptObservability` 定向测试（133 pass / 0 fail）；GUI 真机用 `WorkBuddy hy4.1-flash-free` 对照复测同一组问法与编码任务，live 固定前缀不变、编码任务固定前缀不变，`帮我查一下西安天气` 由 35 工具面 61,189 prompt token 降至 live 4 工具面 38,105。

## v4.15.7

**实时问答上下文瘦身、JSON 紧凑返回，并补齐追问档位与验证守卫边界**

- **实时问答只带必要工具与上下文**：天气/航班/行情/日期这类实时提问被判入任务档后，此前每次模型调用都重发完整 35 个工具 schema（约 1.2 万 token）、仓库 AGENTS.md 约定与完整 `<session_memory>`，一次 6 轮天气问答累计约 15 万 token。新增 `toolProfile: 'live'`：模型只看到联网搜索/抓取、`ask_user` 与 `presentation_guide`，跳过项目约定、技能索引、完整记忆注入、MCP/后台压缩/漂移探针；GUI 与 CLI 同源接线。每次请求固定成本从约 1.8 万降到约 0.8 万 token。
- **JSON 抓取结果紧凑返回**：`web_fetch`/`web_scrape` 不再把 JSON 缩进美化，`wttr.in j1` 这类载荷字符数约降四成，减少同一份数据在多轮请求里的重复 prefill。
- **任务档追问档位补口**：追问规则改为记录会话内最近一次任务档（而非只看上一回合），任务→寒暄→追问仍留在任务档，不再掉回轻聊并裁掉工具结果。
- **验证守卫补口**：补齐 shell/Python 验证脚本运行识别与路径归一化（`cd`/绝对/相对路径归到同一签名），等价写法无法再绕过重复验证守卫；验证守卫 `Interrupted` 事件显式携带本次 handover 正文，CLI 不再从历史反向取到上一回合 assistant 消息重印成结论。

验证：`bun run typecheck`、`bun run lint:conventions`、contextMode/Harness/接线/prompt 预算/Node web 工具定向测试（351 pass / 0 fail）、`cargo test --manifest-path src-tauri/Cargo.toml web_scrape`（40 pass / 0 fail）；全量 `bun test` 6991 pass / 4 skip（修正一条历史源码文本断言后定向复验通过）。

## v4.15.6

**真机三案例复测修复：CLI 权限确认后输入失效、验证守卫交接静默失败与 Python 验证脚本漏管**

本机用三档案例（待办清单、贪吃蛇两轮修改、问候→打砖块项目→天气→回游戏两轮修改）实测，发现并修复三类问题：

- **CLI REPL 权限确认后下一轮输入失效**：权限确认临时创建的 readline 在 close 时暂停了 process.stdin，主 REPL 下一次 `rl.question` 只回显不执行（真机表现：第一次 Allow? 后，第二轮指令永远不启动）。现在仅在 REPL 会话内于临时 readline 关闭后恢复 stdin，一次性 CLI 行为不变。
- **验证守卫 windDown 交接静默且丢失转录**：验证脚本改写超限触发交接时，引擎已生成 handover 总结，但 CLI 不展示、把回合标成 `❌` 且不合并 messages，用户看不到结论、下一轮还丢上下文。现在 CLI 展示交接总结、将验证守卫停止视为受控收尾并保留本轮转录；其它失败回合也保留已发生的转录。
- **Python/shell 验证脚本未纳入守卫**：原判据只认 JS/TS 后缀，实战里模型对 `brick-breaker/verify.py` 连改 20 次未触发限额（单轮 51 回合、2.7M prompt）。现在 `.py/.sh/.bash/.zsh/.ps1` 验证脚本与 `python3 verify.py` 命令都计入脚本改写限额与重复验证守卫。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun test src/shared/__tests__/verificationHygiene.test.ts src/__tests__/cli-permission.test.ts src/engine/__tests__/AgentLoopEngine.test.ts`（221 pass / 0 fail）；三个案例产物脚本独立复跑通过（待办 HTML、`tests/verify_snake.py`、`brick-breaker/verify.py` 26 项检查）。

## v4.15.5

**修复任务回合后的追问被误判为轻聊档**

同一会话里先问候、再让纯合并文档，随后追问「这个 knowledge-cli 是什么？」时，上一版把它判成轻聊档：轻聊档零工具、历史投影会裁掉工具结果，模型看不到上一轮文档内容而答非所问。现在 `resolveContextMode` 接收上一回合档位，任务档之后的追问只要指代上一轮内容（这个/刚才/上面/第X段/结果里……）或点名具体标识符（反引号、引号、带连字符的名字）就留在任务档；纯寒暄、致谢、翻译与通用知识问答仍走轻聊。GUI 与 CLI REPL 均传入上一回合档位。

同步补齐回放样本与单测（含句首寒暄后仍在追问、纯致谢带指代词、英文翻译与告别短语等边界）；`work-follow-up` 判据已写入本机 `/Applications/pure.app`。

验证：`bun run typecheck`、`bun run lint:conventions`、`contextMode` / `contextModeReplay` / `contextModeWiring` / `HarnessContextMode` 定向测试（106 pass / 0 fail）通过。

## v4.15.4

**富呈现优先设置项、技能更新反馈与 Windows 测试隔离修复**

- **富文本呈现优先成为可见设置**：设置 → 通用新增「富文本呈现优先」开关，默认开启；开启时图表/图示/卡片等富形式优先于纯文本，关闭则退回基础 Markdown、表格与文件卡。设置热更新到运行时，下一回合即生效，无需重启（环境变量 `PURE_RICH_PRESENTATION=0/false/off` 仍可覆盖未保存该设置时的默认行为）。
- **技能更新可见反馈**：更新按钮显示转圈与「更新中…」，更新失败可恢复；更新成功或确认已是最新后，按钮替换为「已是最新」徽标，不再继续显示可点击的更新按钮（重新打开设置面板可再次检查更新）。
- **Windows CI 测试隔离**：`resolve_sends_tilde_paths_outside_the_workspace` 改用注入 home 的 `resolve_with_home`，避免并行测试修改进程 `HOME` 造成随机失败；同步放宽 CLIXML 测试所需的 `stream_merge` 条目可见性。

验证：`bun run typecheck`、`bun run lint:conventions`、`presentationPack` / `skillActionButtonStyle` / `appSkillUpdateToast` / `configMigration` 定向测试（44 pass / 0 fail）、`cargo test resolve_sends_tilde_paths_outside_the_workspace` 与 `cargo check --tests --target x86_64-pc-windows-gnu` 通过。

## v4.15.3

**2026-12 收敛与优化计划 P0–P4 落地：上下文切换收敛、压缩升级、功能面外置与巨石拆分**

- **观测与基线**：上下文档位决策入 `agent_run` 观测；L2 摘要成本经 `onSummaryUsage` 入压缩账并与统计面板对账；新增工具使用面聚合与 `bun run report:tools`。
- **上下文切换收敛**：动态能力工具改由 `discover_tools` 延迟激活且只尾部追加以稳住前缀缓存；误判回放集锁定分类并补英文个人寒暄修复；轻聊档可用 `<switch_to_task/>` 升级到任务档自动重跑；前缀稳定性报表 `bun run report:prefix`。
- **压缩升级**：结构化任务状态块（改动文件/验证命令/失败原文/未决问句）、发送前压缩摘要后台化、已驱逐历史只读归档与 `recall_history` 回取、无收益压缩自动停手与窗口水位旋钮、记忆复注压成精简摘要。
- **功能面收敛**：桌面逆向工具链、自进化/睡眠反思改为显式开关 opt-in；富呈现默认开启并提高优先级（富文本呈现是 pure 与人交互的一大特色，用户喜欢直接看到图表/示意图/卡片，富视觉优先于纯文本、表格与 ASCII 图；需要退回纯文本时设 `PURE_RICH_PRESENTATION=0` 关闭）；WorkBuddy 桥 / GitHub 加速 / 网络路由三环境适配集中登记并可显式关闭；`web_scrape`/`glob_files` 并入 `web_fetch`/`list_files`，长尾工具退回延迟目录。
- **工程与验证**：拆 `lib.rs` 为 17 个模块、`NodeToolAdapter.ts` 按域拆分；新增同模型 `pure` / `bare-loop` 对照脚本 `bun run eval:harness`。
- **搜索与命令容错**：搜索后端冷却、成功率与延迟写入共享缓存（7 天 TTL）跨进程保留，失败后端重启后仍跳过，并按健康度优先排序，全失败文案附带健康摘要；命令失败按输出补充机械归因提示（命令/路径不存在、权限不足、端口占用、磁盘满、网络超时、超时截断），只提示不自动重跑。
- **跨平台修复**：GUI 启动经 `pure_env_flags` 把 Rust 进程的 `PURE_*` 变量注入 WebView（并用 `hostEnv()` 绕开 Vite 构建期把 `process.env` 替换成常量的问题），`PURE_DESKTOP_APP_TOOLKIT` / `PURE_RICH_PRESENTATION` / `PURE_ENV_*` / 窗口水位等开关在桌面端同样生效；`compare-harness-arms.ts` 用 `fileURLToPath` 取仓库根；`list_files(pattern)` 归一化路径分隔符，Rust 返回相对路径在 Windows 统一用 `/`；macOS 桥脚本用例在 Windows 跳过。

验证：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`、`cargo test --lib` 与各阶段定向测试通过。

## v4.15.2

**验证守卫、思考控制与上下文效率四项返工，并补齐近期边界修复**

- **写入预算前移**：移除执行前的 `write_file` 体积拒绝闸，改为生成前按本轮 `outputReserveTokens` 动态改写 `write_file` 描述的字符上限（区分英文/代码与中文换算），不再等生成中途截断后才补救；截断预警与 salvage 保留。
- **验证守卫收口**：已通过的验证命令首次命中直接回放缓存输出，之后再坚持重跑则连续拒绝，达上限由引擎发 handover 并以 `verification_guard_stop` 收尾；验证脚本改写单独限额 3 次，只改测试脚本仍不重置产品指纹与重复计数。
- **模型侧思考控制**：适配器新增按轮只降不升的 reasoning ceiling，优先用 `reasoning_effort` / Anthropic thinking budget 控制思考（未命中名单模型也会尝试发送，端点拒收自动撤参）；不可用时才回落到 10K/6K/4K 字符兜底，生效时只留 32K 极端失控线。
- **请求构成观测与裁剪**：每发请求新增 system / 工具 schema / 历史 / 工具结果 / reasoning 分账（落 `agent_run` 与 `turnTimings.requestCompositions`）；据此压缩机器级教训常驻注入（240 字符摘要、去重、上限 4 条）、多组核心与动态工具描述，并把旧工具输出裁剪水位 60K→40K token、最小体量 4000→3000 字符。
- **同期边界修复**：`web_fetch` 内容协商与直连抓取、Unix `sh` 管道退出码透传、系统上下文判定与 PowerShell/路径边界、WorkBuddy 桥接多模型别名、实时疑问词边界修复。

验证：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`（修正描述锚后定向复跑通过）与 `bun run build` 通过。

## v4.15.1

**修复实时查询被误判轻聊档导致模型声称没有联网能力**

智能上下文切换的轻聊/任务分类补齐实时事实问法：天气、气温、空气质量、航班、汇率、股价等不带「天气」二字的同类查询不再落进无工具的轻聊档；新增「实时指代 + 疑问句式」机械兜底（如「今天适合穿什么」「现在几点」「最新的模型是哪个」），分类在宿主侧完成，不给轻聊档增加任何上下文 token。任务档输出规则补一句 20 token 提醒：`web_search`/`web_fetch` 可用时直接用它们查询实时信息，不要先声称没有联网能力。

验证：`bun run typecheck`、`bun run lint:conventions`、`contextMode` / `contextModePrompt` / `PromptAssembler` 定向测试（86 pass / 0 fail）通过；轻聊档 system prompt 实测 507 字符（约 124 token），未增加 token。

## v4.15.0

**新增桌面应用智能：只读侦察、动态观测、副本验证闭环，以及 .NET/Java 只读反编译与 Ghidra 回退**

新增桌面应用智能工具链（`app_probe` / `app_runtime` / `app_extend`）：只读识别已安装应用形态（Electron/Tauri/.NET/Java/Unity/Flutter/Qt 等）、清单、扩展缝与 AppMap 缓存；运行态观测窗口、交互节点与截图；扩展前在 `~/.pure/appmap/<slug>/work/` 副本里做 T2/T3 修改并保留快照与回滚脚本。给已编译应用加能力时先侦察再改的请求闸门接入提示词；配套桌面应用扩展 skill 与设计/模板文档。对话流不再显示「已附仓库骨架图」探索卡片，骨架图只继续注入环境事实。

`binary_query` 深度查询接入 Ghidra headless 回退，并补齐 `.dll`/`.exe`（ilspycmd）与 `.jar`/`.class`/`.apk`/`.dex`/`.aar`（jadx）只读反编译：类型列表、单类型反编译、原始输出落 AppMap probes/、selector 白名单校验与工具缺席时的诚实降级。修复外部命令经管道截行时退出码被 `head` 覆盖导致的失败误报，以及 `.exe` 的 nm 报错被当成符号列表；Tauri 的 `save_artifact` 允许 appmap 空占位，修复 GUI 下 Java 反编译无法分配输出路径。LLM 额外请求体配置改为独立 JSON 代码编辑器卡片。

验证：`bun run typecheck`、`bun run lint:conventions`、`verify:app-extension` / `verify:app-deep` / `verify:app-managed`、`appProbe` 定向单测通过；重建替换本机 `/Applications/pure.app` 后，在 GUI 用自编 `.dll`/`.jar` 与假 `ilspycmd`/`jadx` 验证 `.NET` 类型列表/反编译与 Java 反编译成功，并确认仓库骨架图卡片不再出现。

## v4.14.5

**长任务复测修复：压缩后不丢回合、冷缓存压缩不抖动、工作后续请求不再误判轻聊，并补齐验证脚本反馈与反思用量分账**

回合内同步压缩（cold-floor / stale-write / 摘要）后，`chat.ts` 现在逐拍累计本回合消息进度，压缩把当前用户请求压进摘要时也能靠尾段重叠续写，不再出现整回合转录从持久化历史里消失；首回合压缩后 system 前缀同样保留。`cache-cold` 排期改为直接压到目标水位（42K），不再是每次只清到 60K 触发线、下一步又越线造成一轮十几次压缩。`contextMode.ts` 扩充口语化改动动词与界面/配色/关卡等对象词，工作会话里的后续 UI/关卡请求不再被判成没有工具的轻聊档。

验证守卫与反馈：成功写入后重置重复调用计数，改一次跑一次验证不再触发 `repeated_call`；只改验证脚本不重置重复验证计数也不清「已通过」结论，避免模型反复修自写测试 stub 再跑（拒绝文案说明测试脚本改动不改变产品行为）；验证脚本越线后每再涨 2KB 再提醒一次；`no_write` 提示改为「连续 N 个回合无成功写入」。非流式 `complete()` 回报 usage，反思/旁答辅助调用按 `auxUsage` 独立落账；思考硬顶收紧为首轮规划 16K / 执行 8K、软提醒 6K；终态落盘顺序改为 turn_messages → 会话快照 → turn_settled → 释放流式态，避免 UI 已完成而磁盘停更。

验证：`bun run typecheck`、`bun run lint:conventions`、全量 `bun test`（6749 pass / 4 skip / 0 fail）通过；重建替换 `/Applications/pure.app` 后完成原四轮贪吃蛇真机复测（131 turns、6 次压缩、转录完整持久化，终态磁盘先于界面释放流式态落盘），数据记录在审计文档 §7.14–§7.16。

## v4.14.4

**对话内支持 Lottie 矢量动画（`.lot` / `.lottie`）与 WebP 图片显示**

模型在回复里输出 Lottie 动画文件，或用 `write_file` 把动画写到工作区时，气泡里现在直接播放（此前只有破图或普通文件卡）。对话 Markdown 图片认 `.lot`（IANA 注册的 Lottie JSON 扩展名）与 `.lottie`（dotLottie zip 包），通过按需加载的 lottie-web SVG 播放器渲染，加载失败显示明确错误态；同一消息重渲染时保留正在播放的节点，不从头重播。文件卡预览扩展到 `.lot` / `.lottie` 动画和 WebP 等位图缩略图。

本地动画优先走 asset 协议按字节读取（dotLottie 单文件包是 zip 二进制），取不到时回退到 `read_file` 读 JSON 文本；`tauri.conf.json` 的 `connect-src` 补上 `asset:` 放行。播放器与 dotLottie 解压只在首次需要时加载，不进首屏包；动画离开视口自动暂停，节点移除后销毁，长会话不留下后台 rAF。

验证：`bun run typecheck`、相关单元测试（markdown / artifactCards / lottiePlayer）与 `bun run lint:conventions` 通过；在本机已安装的 macOS 应用中确认 `.lot`、dotLottie 动画与 WebP 图片在对话里正常显示。

## v4.14.3

**收紧验证与只读判定；模型切换提醒 4 秒退场并可恢复；技能与 MCP 可更新；修复额外请求体、MCP 更新与设置草稿校验**

真机六轮业务会话里出现两处绕路：模型交替跑 `node src/analytics.mjs`（跑程序）与 `node --test tests/analytics.test.mjs`，普通 shell 命令成功一次就把同一套测试的重复验证计数清零，同一套测试跨轮真跑 4 次没被拦；复用提示「已通过」后，模型换 `node --test 'tests/*.test.mjs'` 又真跑一次。现在重复验证计数只被真实写文件的操作作废（重定向写、`tee`、`sed -i`、`mv`/`cp`/`rm`/`mkdir` 等），`node --test …` / `bun test …` 的测试文件选择归到同一运行器签名，`isVerificationScriptCommand` 认整个测试运行器调用。

同时堵住上一批审计判据的对抗测试缺口：只读判定要求否定点到整体对象（文件/代码/工作区/项目）或整句就是否定，「不要写注释」「不要修改测试，只改实现」不再被当成只读而跳过落定核查；宽搜索守卫拦相对 `..`、剥 `bash -c`/`cmd /c`/`powershell -Command` 包装与子壳、先折叠路径里的 `..`、补 `tree`/`where /r` 与 `cd` 向上爬；验证落点拒写认按独立段出现的验证词（`run_tests.mjs`、`my-verify.js`）与 `cp`/`mv`/`ln`/`copy`/`Copy-Item` 搬运，并认 `$TMPDIR`/`%TEMP%`/`$env:TEMP`。跨平台同一张表：`~/..`、`%USERPROFILE%\..` 不被折叠消掉，Windows `cd /d` 的 `/d` 不算目标，盘符路径按绝对路径归一。验证命令签名保留测试文件、通配与过滤范围，不同范围不再互相复用或累加；写文件判定改为引号感知的重定向扫描并补齐 git 改写、构建脚本、下载与内联解释器写文件等命令。

会话内模型切换提醒精简为「模型已切换：a → b」，同供应商只列模型名、跨供应商才带供应商名，显示 4 秒后淡出并从状态行账本销账，不再随快照落盘或回放复活；恢复按钮在这几秒内可点，点恢复只写本会话覆盖表，不改全局配置。

技能与 MCP 更新不再装一次就永远停在那一版：设置 → 技能里的磁盘技能按 sidecar 记的来源仓库回源重拉 SKILL.md，内容变才覆盖（错保留，hash 相同如实说已是最新）；Skill Hub 已装技能卡片加了「更新」按钮并保留启停开关；技能更新/安装/删除按钮统一为主题令牌样式，亮暗主题都清晰可辨。MCP 卡片给包管理器拉起的 stdio 服务器（npx/bunx/pnpx/uvx）加「更新到最新」按钮：npm 系包规格加/改 `@latest`，uvx/uv 去掉精确版本 pin 并补 `--refresh`，改完重新探测工具列表；已是最新时不显示按钮，缺同名配置时明确提示，toast 文案与实际探测行为一致。

其他修复：自定义供应商支持额外请求体透传；落定核查的只读判定先剥离只读片段，剩余文本还有施工动作就照常核查；旧后端 `write_app_skill` 只回字符串路径时按已写入如实提示，不再伪造「— → —」版本对比；额外请求体草稿不合法时保存/收起/切页/关闭设置统一校验拦截，防抖保存不再落盘或重绘掉草稿与错误提示。

验证：`bun run typecheck`、`bun run lint:conventions` 与全量 `bun test` 通过（6673 pass / 4 skip / 0 fail）。

## v4.14.2

**修后台回合界面卡在「正在生成…」、补会话内模型切换披露与恢复、收紧验证脚本绕路写 /tmp，并解决只读核查逼重跑、宽搜索扫家目录与重复回复**

App Nap 断言改为只要会话在跑就持有，不再等窗口隐藏；回合落定后在前台恢复、页面可见与定时巡检时对照控制器状态重画流式界面，流式回调抛错只记错误台账，不再带走落盘。会话内相邻两轮实际发出的模型不同时，在对话里写一条状态行并挂「恢复」按钮，恢复只写本会话覆盖表，不改全局配置。验证脚本落点拒写覆盖 shell 重定向与自定义写工具，引擎同时接入「已通过复用」，避免同一结论反复真跑。

只读请求不再执行 `completion_audit` 落定核查，对话合并与回答气泡折叠相邻重复终态回复；空工作区下拦截扫家目录/根目录以及向上列应用临时工作区祖先目录的宽搜索，让模型改问用户或选工作区；交付契约明确禁止数据特例硬编码，要求按权威来源实现并指出需求与测试冲突；验证命令签名保留多段 `&&` 链并忽略 `echo`/`exit` 等尾巴。

验证：`bun run typecheck`、`bun run lint:conventions`、`cargo check` 通过；相关单元测试通过；在已安装的 macOS 应用中验证落点拦截（含自定义写工具）、模型切换披露与恢复、后台回合完成后界面与落盘完整；在 Windows 新构建 GUI 中同一业务项目连续 7 轮复测通过，空工作区宽搜索拦截重测通过。WorkBuddy 网关低缓存命中属网关侧，保留会话小结告警。

## v4.14.1

**修 ask_user / present_options 交互卡与其他工具卡并排时布局变形**

ask 交互卡改为挂到工具网格之外独占一整行，卡片存活期间网格切为单列，其他并行工具卡各占一整行，不再被挤成 1/3 列宽度。

验证：`bun run typecheck` 通过；`bun test src/ui/__tests__/statsPanelUsage.test.ts` 通过；在已安装的 macOS 应用中并行调用 `ask_user` 与 `web_search`，确认两卡各占整行。

## v4.14.0

**修观测日志全量读与压缩、记忆元信息互相覆盖、路径索引旧结果回写、非模态拖拽误报，并收紧图示对比预算**

观测日志读取改为从文件尾按块倒读，只解析最近 maxRecords 条有效记录，不再每次整份读取最多 64MB 的 JSONL；超过字节预算压缩时同时按记录数与字节预算裁剪最旧记录，避免保留记录本身超预算后每追加一条就重写整份文件。

路径索引预热按正在进行的 promise 身份判断是否过期，A→B→A 快速往返时旧构建晚到不再覆盖新索引；`force` 刷新遇到同工作区已有构建在跑时改为真正重建，不再返回旧 promise。

FSMemoryStore 的 `meta.json` 改为每次读写前现读磁盘再合并，多个实例或进程共享同一存储目录时不再用旧缓存覆盖迁移标记与衰减统计；目录桶缓存按哈希目录键直接查表，去掉遍历时的重复哈希。

Windows 非模态拖拽的 Rust 命令等到主线程执行完 SetWindowPos 才返回，前端不再把主线程繁忙时尚未落位误报为拖拽失败；调度失败时排空队列并返回错误，退回原生拖拽。

图示修复对比的 LCS 上限从 400 万格降到 100 万格，避免 2000×2000 边界仍分配约 400 万单元格造成卡顿。

验证：`bun run typecheck` 通过；观测日志、路径索引、FSMemoryStore、windowChrome、markdown 定向测试通过。

## v4.13.22

**修超长图示修复对比冻结界面，并修输入历史重复落盘与路径索引预热竞态**

图示修复浮层的逐行对比此前对任意长度源码都构建 O(n·m) 的 LCS 表，几千行图示会把表撑到千万级单元格冻结界面；超过预算后改为逐行位置对拍，仍给出可读的红绿对照。

输入历史内核在「空串 / 与最近一条相同」时原本仍返回新数组，导致 GUI 历史仓库的引用相等判断永远不成立、重复或空输入也重写磁盘；现在无变化时原样返回引用。工作区路径索引预热在切换或清空工作区时，旧构建的收尾会抹掉新构建的进行中标记、还可能回写旧索引；现在只清理自身构建并拦住过期结果。

验证：`bun run typecheck` 通过；`bun test` 全量 6519 通过、4 跳过、0 失败；`markdown`、`inputHistory`、`pathIndex` 定向测试通过。

## v4.13.21

**修复 CLI 布尔开关吞掉提问、工作区横幅显示当前目录，以及记忆模型下载卡住单次执行的问题**

`pure --workspace <目录> --yes "问题"` 这类把布尔开关放在提问前的写法，之前会把提问当成 `--yes` 的值吃掉，结果进入空 REPL 既不报错也不执行。现在 `--yes`、`--auto-approve`、`--prompt-on-tool` 只置真，不再消费后面的位置参数。

CLI 启动横幅里的工作区之前打印的是进程当前目录，不是 `--workspace` 实际生效的目录；one-shot 和 REPL 都已改为显示真实工作区路径。

编译版 CLI 的记忆语义检索首次加载模型时，下载 `fetch` 没有超时；当 huggingface.co 或镜像跳转不可达时，回合已经显示完成，进程却会一直挂着不退出。现在资源下载带空闲超时（8 秒，收到字节会重置），超时后继续尝试下一个端点或退回关键词检索。

验证：`bun run typecheck` 通过；`cliArgs`、`OrtWebEmbedder` 与 `WASMEmbeddingStore` 定向测试通过；本机真机复测 CLI 写文件、读文件、`--yes` 前置参数和进程退出均正常。

## v4.13.20

**修复插话丢失粘贴文件与图片；记忆与失败教训不再混入上下文外壳；收紧机器级教训注入**

流式生成时按回车插话现在走与普通发送同一套附件装配：大段粘贴转成的临时文件、粘贴图片和其他附件都会随插话提交，不再只发输入框里的裸文本；纯附件无文字也能插话。长文本自动转临时文件的阈值从 500 字符调到 800 字符。

记忆检索、策略分类与失败教训 Symptom 改用剥掉 `<task_context>` 外壳后的用户原话，发给模型的输入保持不变；工具失败降级提示只保留前 300 字符错误摘要，完整内容留在工具结果里。机器级教训只接受明确提到本机环境、网络、平台或工具链的条目，任务型经验留在项目作用域，存量误标条目也不再进入无条件注入通道。

验证：`bun run typecheck` 通过；`AgentLoopEngine.test.ts`、`Harness.test.ts`、`LessonReflector.test.ts`、`sleepTimeOrchestrator.test.ts`、`chat.test.ts` 与粘贴相关单测通过。

## v4.13.19

**统一下拉菜单样式；修复模型改名后出现两个模型、无需 Key 仍提示填 Key，以及卡片标题换行与宽屏超过 3 列**

定时任务与设置页的全部下拉框改用统一的应用内弹层样式，保留原有取值与变更事件；默认模型菜单同步同一套视觉。

LLM 配置选择「无需 Key」后，连通性验证不再提示先填 API Key。模型行改名保存时以行内输入为准，不再把旧模型名当默认模型补回来，避免出现新旧两个模型。

工具、控制台与子 agent 卡片的标题不再换行，窗口再宽也最多显示 3 列。

验证：`bun run typecheck`、`bun run lint:conventions` 与相关单测通过；本机已编译替换验证。

## v4.13.18

**跨窗发消息会带回对方回复并在本窗显示；新增多方案选择卡，等用户拍板后再继续**

`control_pure_instance` 的 `send_message` 现在等目标窗口整轮结束，并把最终回复作为 `result.reply` 返回，本窗对话直接显示对方回复原文；`get_state` 同时返回 `lastAssistantMessage`。窗口间请求改为窗口级监听并校验目标 label，修掉多个窗口同时抢答导致的 target 误判。

新增 `present_options` 工具：模型在分析设计或落地方案时列出多个可行选项，用 `recommended: true` 标出且只标一个自己的推荐，卡片带「推荐」徽标和推荐理由；用户选择并提交前工具不返回，选完模型按所选方案继续。

验证：`bun run typecheck`、`cargo check`、`bun run lint:conventions` 通过；Rust 实例号解析测试与交互工具相关单测通过；本机双窗口实测 `#1` 向 `#2` 发消息能读回并显示回复，方案卡选择后能继续。

## v4.13.17

**多窗口支持实例互相识别与操作；修复多窗忙碌时拖动落点被误报为「没生效」**

每个 pure 窗口现在是一台独立实例：主窗口为 #1，新开窗口依次 #2、#3……。窗口标题和自绘标题栏徽标都显示编号，Rust 侧维护实例注册表，并新增带应答的跨窗请求通道。模型新增两个工具：`list_pure_instances` 列出所有打开的 pure 窗口（实例号、当前会话、位置尺寸、是否最小化）；`control_pure_instance` 对指定实例执行聚焦、发消息、切会话、读状态、最小化、最大化、还原或关闭。任一窗口的 agent 都可以操作另一窗口，双向互通；控制走应用内通道而非屏幕坐标点击，Windows 上不需要辅助功能授权。

多窗口同时跑任务、读写本地文件时，主线程忙会让拖动后的窗口落位晚于固定的 200ms 采样窗口，旧逻辑据此写下「non-modal move did not take effect」误导性台账。现在落点校验先等发送队列排空，未对上时间隔 120ms 最多补查 4 次，仍不符才记录。

验证：`bun run typecheck`、`cargo check --manifest-path src-tauri/Cargo.toml` 通过；工具契约、桌面工具包与 deferred 工具相关单测 33 个通过。多窗口互操作与拖动尚未在 Windows 真机上验证，建议打包后用 3 个窗口实际试一遍。

## v4.13.16

**补齐 CLI 侧旧 token 上限清理、供应商 ID 字符校验与密钥搬迁失败提示；对话标尺只在鼠标停在对话窗口时显示**

上一版把模型行里的手填「最大上下文/最大输出」删掉、token 上限改自动取值，但清旧值的逻辑只挂在 GUI 的配置加载上，只用终端的用户在 `~/.pure/config.json` 里留下的旧 `modelBudgets` 窗口/输出覆盖仍会压过自动档。这次把清理抽到共享层，GUI 与 CLI 共用：终端加载配置时同样清掉这类旧覆盖（保留思考深度与安全边距），并回写文件；供应商级的手工调参口保留不动。

自定义供应商 ID 新增字符校验：只许字母、数字、连字符和下划线，必须以字母或数字开头，最长 64 个字符。此前带空格、斜杠或冒号的 ID 也能保存，会污染桌面密钥槽（`llm.apiKey.<id>`）、探测缓存键（`<id>::<模型>`）和代理直连名单。改名时密钥槽搬迁失败也不再只打控制台日志，会直接提示用户到该供应商设置里重新填一次 Key，旧槽里的 Key 仍保留在原处。

对话左侧的刻度标尺原来只在鼠标离开整个应用窗口时隐藏，现收紧为鼠标离开对话窗口（`#chat-view` 含标尺列）就隐藏：移到侧边栏、设置页或输入区立刻收起，移回对话区才重新显示；内容超过三屏才出现的门槛不变。触摸端没有精细指针，仍常驻显示（只受三屏门槛控制）。

验证：`bun run typecheck`、`bun run lint:conventions` 通过；定向测试 `providers`、`configMigration`、`cli-config-scrub`、`cli-config-wizard`、`transcriptOutline`（131 pass）通过。界面未在本机打开查看，建议在设置页确认改名校验提示，并在长对话里把鼠标移出对话区确认标尺收起。

## v4.13.15

**LLM 配置三处收口：Key 要求改两段式选择、模型 token 上限自动取最优、自定义供应商 ID 可改并校验唯一**

API Key 旁原先是一个开关：关闭时写着「必须」，打开才变成「非必须」——「开 = 不需要」与直觉相反，第一次配置容易看反。现改为两段式单选「需要 Key / 无需 Key」，选中的一项直接就是当前语义；本地预设或 loopback 端点天生免 key，控件自动选中「无需 Key」并锁定。眼睛按钮也不再单独占一格，改为贴在输入框内侧右端，点击仍可切换明文/密文。落盘语义不变：无须 Key 写 `keyRequired: false`，需要 Key 删除该字段。

每个模型行的「最大上下文」「最大输出」两个 token 输入框删掉，用户不再需要判断数字。token 上限改为自动取值：优先用内置模型能力清单的族上限，清单无档时用连通性测试从端点探测到的窗口，再退回保守默认值；加载配置时会清掉旧版 UI 留在 `modelBudgets` 里的手填窗口/输出覆盖（保留思考深度），避免旧值继续压过最优默认。模型行只保留模型 ID、可选名称与思考深度。

自定义供应商 ID 仍由系统生成默认值（如 `custom001`），现在允许用户修改；提交时校验非空且不能与内置或其他自定义供应商重复，非法输入会标红并阻止保存。改名成功会同步迁移活跃供应商、代理直连名单、探测缓存、模型列表相关键与桌面端密钥槽，避免改名后配置失联或丢 Key。内置供应商 ID 固定不可改。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun test src/ui/__tests__/configModels.test.ts src/ui/__tests__/modelEditorLayout.test.ts src/ui/__tests__/configMigration.test.ts src/shared/__tests__/providers.test.ts`（135 pass）通过。界面未在本机重新打开查看，建议在设置页确认。

## v4.13.14

**UI 令牌化：字号/间距/圆角/行高/z-index/状态色收拢为变量，外观页的字号与密度设置全站生效**

界面样式里字号、间距、圆角、行高、层级和状态色此前散落为写死的数值，导致外观页改字号或密度只影响少数元素，圆角与行高各写各的、同一种状态色在多处各配一份。这次不改用户看到的外观，只把重复的写法收拢成变量：三份样式表里的 font-size、padding/margin/gap、border-radius、等宽字体栈、焦点环阴影、line-height、z-index 与重复状态色统一走令牌，默认档数值与改前完全一致；字号与间距以 --font-size / --spacing 为基准等比缩放，三档字号与密度设置从此全局生效。行高 14 种归并为 5 档（1 / 1.3 / 1.45 / 1.5 / 1.6），部分值合并后有轻微视觉变化；z-index 只换成令牌、数值不变；语法高亮、终端配色与一次性组件色值保留。

同时处理审计中的一致性问题：hover 规则统一收进 @media (hover: hover)，触屏不再留下粘滞悬停态；补 :focus-visible 零优先级兜底环，键盘焦点在自定义控件上可见；正文加 overflow-wrap: break-word，长链接与长词不再撑破布局；平台差异只保留 critical.css 的 Windows 分支，macOS 的共用基准加注释说明。清理 11 处指向未定义变量的引用，收为既有令牌（--agent-host-bottom 与 --paint-aspect 由 JS 运行时注入，保留 fallback）；约定检查新增 5 条 CSS 令牌规则（字号、间距、圆角、行高、z-index），防止写死像素回潮。附设计记录 docs/gui-slot-design-2026-12.md，settings.ts 的 bindActions 按页拆为 11 个方法。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun test src/ui/__tests__`（2044 pass / 2 skip / 0 fail）、`vite build`、`scripts/e2e-evolution-dashboard.ts` 通过；字号与密度设置用 CDP 读数确认计算值随设置变化，未逐页目视界面，行高档位归并与深色主题状态色建议在应用内确认。

## v4.13.13

**README 使用说明前置：下载、LLM 配置、搜索 Key 申请成为开篇四步；右侧边栏展开时收起钮保持高亮**

新人最先遇到的三个问题——去哪儿下、装好先填什么、搜索怎么开——此前散在快速开始与配置两章末尾，且下载名与徽章都已过期。这次把它们提成开篇第 1–4 步：下载表按真实发布文件名列齐（`pure_<版本>_x64.dmg`、`pure_<版本>_x64-setup.exe`、`pure_x86_64`、`pure.exe`），LLM 配置点明必须先做，并给出桌面端设置、CLI `pure config` 与环境变量三种写法；搜索一节明确落点是设置→工具→Web 工具里点「免费 Key ↗」去 serper.dev / tavily.com 申请后粘贴，没有 Key 也走内置免费后端；配置章保留深度表并回链到快速开始。供应商表按代码注册表更正为 8 家，并删去文档中代码并不支持的两行（DeepSeek Anthropic 兼容端点与对应环境变量），避免用户照着配错。

右侧边栏（项目上下文面板）展开时，其收起按钮此前只翻转箭头、两种状态外观相同，看着像未激活的惰性页签。现给打开态加一条强调样式（强调色字、浅强调色底、强调色边框，与 hover 一致并提高特异性以免悬停闪烁），收起态与箭头翻转逻辑不动。

验证：`bun run typecheck`、`bun run lint:conventions`、`vite build` 通过；README 两份标题锚点校验无坏链。界面高亮未在本机打开查看。

## v4.13.12

**进化仪表盘补四项可证伪的读数：经验贡献、形态对照、评测逐版趋势、旧能力退化报警**

仪表盘此前只量运行质量：完成率、步数、失败密度全是自选任务上的前后半段对照。学到的东西有没有用、能力有没有真往上走、进步是不是「后半段题更简单」、旧能力有没有悄悄坏掉，这四个问题都答不了。四项逐一定口径，能用同一份已有数据回答的都直接上屏。

记忆与技能贡献表：棘轮淘汰与漂移报警早就在用 memoryInjection 归因，但页面上看不到。现按「在场 run 的完成/失败率」列出前 8 条，页面只消费 `summarizeInjectionContributions`，不重算一份口径，免得与淘汰公式漂；未注入的运行不进表，没到场不该被记功也不该被记过。

形态 × 前后半段：观测记录里没有 prompt 正文，也没有项目目录字段，给任务贴语义标签只能靠猜。改成可复现的代理信号——每轮按工具名取主导族（改文件 / 跑命令 / 读与查 / 派子代理），过半才算该形态，平票按固定顺序落前者，不够一半是 mixed。任一侧样本少于 3 次不给变化值：1 次 run 的 100% 不是结论。页面写明它是推断，不是任务标签。

评测基线逐版趋势：`eval:snapshot` 现在把每次成绩追加进 `evals/baseline-history.json`，并生成 `src/shared/baselineHistoryData.ts` 供页面静态进口。同一（套件, fixture 指纹, provider, 模型）连成一条线，换了题就断开；单点只陈述「还看不出趋势」，不把单个点画成水平线冒充稳定。

旧能力退化报警：历史点现在还存每行通过的题 id。检测只比较同一个（套件, fixture 指纹, provider, 模型）相邻两次带逐题结果的评测，覆盖率 = 上一版通过的题这一版仍通过的比例，分母是上一版通过数。低于 90% 判退化并在页面顶部出报警卡、列出具体题名，90% 以上只记 watch——分两档是为了让单题抖动不冒充大面积退化，也让真退化不被当成抖动。新修好的题单列，不抵消退化。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun run check:imports`（910 files）通过；定向测试 81 pass（新增 `capabilityRegression` 一套单测与渲染层断言）；`vite build` 与本地 GUI 打包通过。当前历史里只有一个带逐题结果的评测点，所以回归表先显示「还没有两个带逐题结果的评测点」——下一次 `eval:snapshot` 后才有对照。界面未在本机打开查看。

## v4.13.11

**收内存泄漏与拆巨型文件：会话事件表按会话回收、导入大小写进 CI 硬门、chat 与 Rust 外壳分片**

上一版（4.13.10）发布后按 clean code 标准做了一次整体审视，根因逐项量化后修掉四处实锤与三处债务。

会话事件表无界增长：`chat.ts` 的 `sessionEventSinks` 只在建立时写入、摘除会话时没人删，长时间开多会话后表只涨不跌。现新增 `dropSessionEventSink`，在会话销毁的同一处回收；`store.ts` 的 `deleteSession`/`deleteAllSessions` 同步补删 `sessionSnapshotBytes`，删会话不再留半截快照计数。`PermissionManager` 的「记住本次选择」表同样无界，现加 `MAX_REMEMBERED = 256`，超限淘汰最旧。

导入大小写没有门：`tauriToolAdapter.ts` 与 `TauriToolAdapter.ts` 的路径差只在 Linux 上炸（macOS 大小写不敏感，本地永远复现不了），上一版就是栽在这里。现新增 `scripts/check-import-case.ts` 走 `src/` 全量相对导入核对真实文件名，`bun run check:imports` 可在本地跑，CI 的 Conventions 之后加同样一步。

两个巨型文件分片：`chat.ts` 中断文案与气泡逻辑机械搬到 `chatText.ts`（224 行）、`chatBubbles.ts`（185 行），原导入路径继续转出口；`lib.rs` 的静默子进程与 PowerShell 编码/落盘搬到 `win_shell.rs`，Windows 专属导入补 `#[cfg(any(windows, test))]`，Rust 侧测试照旧在 `lib.rs` 锁命令行文本。顶层三个杂目录（`UI_design`、`guitest`、`personal-site`）移入 `docs/archive/`。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun run check:imports`（903 files OK）通过；定向 `bun test`（chat、sessionChatManager、coding-agent、tauriToolAdapter）859 pass；`cargo check --locked` 与 `cargo test --locked powershell` 通过。全量测试与三平台 CI 由本次标签触发的流水线跑。

## v4.13.10

**流式命令丢 cwd、PowerShell 读侧仍乱码、经验提炼重复落库、大文件反复整读：HY4 三案例四项效率账收口**

用 HY4 在 GUI 跑了计算器、飞机大战、学生系统三个长案例（42 回合、命令 44 条 8 失败、读 14 写 12，总输入约 483 万词元）。业务推理本身恰当——该跑测试的跑了、该要接口的要了——过火全在系统手脚这一层，四项逐一定根并收口。

流式命令路径不认 cwd：模型每次都带 `cwd=案例目录` 跑 `bun test`，缓冲路径认、流式路径丢，命令在工作区根连报三遍「No tests found!」。现 Rust 侧把 cwd 解析抽成 `resolve_command_work_dir`，缓冲与流式三条链共用同一口径（绝对路径直用、`~` 展开、相对拼工作区、目录不存在即报错）；TS 流式调用点补传 `cwd`，与缓冲分支同形。

PowerShell 编码前导只兜了写侧：`Get-Content 文件` 不带 `-Encoding utf8` 时仍按 ANSI 读 UTF-8 文件乱码。前导新增一行 `Get-Content:Encoding` 缺省，两侧文本继续由全串与行索引测试双面锁；壳层提示补两句——自写 `.ps1`（UTF-8 无 BOM）再 `powershell -File` 时宿主前导管不到嵌套进程，中文写内容优先用 write_file 工具、脚本里中文走 ASCII 转义，嵌套读带 `-Encoding utf8`。

经验提炼反复落同一观点：单次推理 1.5 万–2.5 万字、27–51 秒，反复纠结同一句「收尾只说一个入口」，查重键是 sessionId+prompt 拼接，换个措辞就重复落库。现提示词要求 symptom/prevention 各一句短句（≤180 字符，立即出 JSON 不许长篇推理）、解析层上限 symptom 220/prevention 240；落库键改内容哈希（symptom+prevention 规范化），同观点跨会话同键，由记忆层按 dedupeKey 挡重，sessionId 仍单列字段留出处。清洗口径同步 Harness 与 sleep-time 编排器两处调用点与编排器的已反思判定。

大文件变体整读绕过同参复用：`Get-Content -Raw` 后接不同处理脚本整读同一文件 4 次，参数全异、老复用全不命中。引擎新增整文件读表：同回合同世界代内再整读同一路径（Get-Content/cat/type，含 `$p = '...'` 变量形态）直接复用首读正文并挂 `whole-file-read-this-turn` 通知，分段读（-TotalCount/-Tail/Select-Object 分片）不进表，正文超 8k 或带截断标记的整读也不进表——拿半截当全文去重等于骗模型。换代口径与命令表一致：任意成功写入整表作废。

验证：`bun run typecheck`、`bun run lint:conventions` 通过；定向回归 engine/harness/evolution/adapter/shared 790 + 1900 pass（其中一条超时用例在全量并行负载下抖动一次，单跑通过，与本次改动无关）；`bun test src/engine` 新增 whole-file 变体复用与分段读不进表两例，LessonReflector 新增内容哈希同键与解析限长两例，tauriToolAdapter 新增流式 cwd 透传源码锁一例，modelNoteVocabulary/modelNoteLabel 同步新 reason。上一版按 4.13.11 推送后，GitHub CI 的 Linux 测试只红一例：新增的流式 cwd 源码锁测试用小写路径读 `tauriToolAdapter.ts`，实际文件名是 `TauriToolAdapter.ts`，macOS 大小写不敏感认得、Linux 找不到文件直接 ENOENT。已把测试路径改成实际大小写，并全仓核对同类读源码路径无其他残留。这次按 4.13.10 一次发布，内容包含下面附的原 4.13.10 节。

**HY4 工具调用被空名字冲掉、空轮磨到通用中断：修流式合并，并给验证连败一个诚实停机口**

HY4（WorkBuddy 端点）流式发工具调用时只在首个分片带上函数名，后续分片明确发空串。本地 Rust 合并把空串也当覆盖，名字被冲成空，上层按空名过滤后整轮只剩空输出，验证器同一句空输出连败到 8 次才停，最终只落一句通用「已中断」，真因被吞。现改为只认非空覆盖，已有的 id/名字不许被空串冲掉；直连原始流坐实过服务端发了名，问题只在本地合并。

验证失败没有可隔离的调用，此前只能磨到同一调用的上限再落通用文案。现在同错验证连败 5 次确定性停机，失败卡片直接给出验证原文，并排在同参上限之前判，避免验证失败误标成同一调用重复。

另有两处同批收口：交接轮改为只入账、不再流式发一遍，同一段文字不再在存档里出现两条；模型误把工具调用写进思考正文时，引擎能从思考里还原成真调用接着跑，不必当空轮反复重问。

验证：`bun run typecheck` 通过；FailurePolicy / AgentLoopEngine / chat 定向 353 pass；重编译 pure_4.13.10 并替换本机 app 后，用 HY4 在 GUI 跑长案例（读两文件、跑测试见红、按数量改小计、复跑全绿），5 回合正常收尾、无中断，手动复核 `bun test` 5 pass / 0 fail。

## v4.13.9

**测试的网络状态清理收敛成一个助手，CI 不再看文件顺序脸色**

进程级网络状态有四份：netRoute 学习表、网络账本、netGuard 熔断、GitHub 镜像健康。`bun test` 在同一进程里跑完所有文件，这四份跨文件真共享；断言「无证据就直连先行」的用例只要漏清其中一份，就会被前一个文件的残留翻面，而文件顺序在不同平台与 runner 上并不一致。CI 的 `windows` job 从 4.13.5 起连红三个版本，本地全量偶尔也会红一条代理路由用例——都是同一个成因：`download_file` 的 auto 镜像决策在 netRoute 无结论时把账本当第二证据源，`beforeEach` 却只清了学习表。

现新增 `shared/network/testSupport.ts` 的 `resetNetworkStateForTests()`，一次清完四份；七个会读这些状态的测试文件（tauriToolAdapter 的镜像决策与入账组、githubAccel 的三个组、fetchFallback 的出口路由组、NodeToolAdapter 的入账组，以及 netRoute / ledger / posture 自身的契约测试）统一在 `beforeEach` 调它，不再各清一两份。

另做了一轮非网络单例盘点：`resetSessionMessageCacheForTests`、config 缓存、`globalThis.fetch` 模拟、`process.env` 改写等位置逐个核对——前两者要么走 Tauri 路径（测试未触发）、要么调用点已显式 `invalidateConfigCache`，其余都有成对恢复，未发现新的顺序依赖。

验证：`bun run typecheck`、`bun run lint:conventions` 通过；`bun test --timeout 10000` 全量 6416 pass / 0 fail；把 440 个测试文件按逆序重跑一遍同样 6415 pass / 0 fail；推送后 CI `windows` / `test` / `rust` 全绿。

## v4.13.8

**通道接入去掉了配对门槛：粘贴凭据即可开通，发消息即对话**

过去接入一个通道要在设置页填 ID/Key、在平台里给机器人发条消息、等回一个配对码，再回 PC 执行 `pure channels approve <code>`——三道门每一步都能卡住人。现在 `dmPolicy` 缺省为 `open`：没有显式声明策略的通道，私信直接进 agent，不再产生配对码，也不需要批准。`PairingGate` 没有被拆掉，只是不再是默认路径——显式写 `pairing` / `allowlist` 的通道照旧拦截并回码，设置页的一键批准与 CLI `pure channels approve` 都保留，供想收紧的配置使用。

设置页补上企业微信卡片，开通后自动拉网关联调、卡片头显示待批准数并 3 秒轮询，GUI 与 CLI 两条 `configure_channel` 路径都不再写入 `dmPolicy`（用户手写过就原样保留）。没有 HTTP 探活端点的通道（企业微信）不再假装验过凭据，跳过探活直写盘，文案如实写「连接结果以网关日志为准」。

粘贴凭据的解析重写为一轮容错归一：NFKC 全半角、智能引号、零宽字符与 BOM 先清掉，然后 Telegram 形状扫描 → JSON（含围栏与嵌套下探）→ 标签扫描 → 裸值兜底四路互补，只认出一半也不提前返回。标签大小写不敏感、下划线/连字符/空格等价、同一行并排多标签、说明文里夹带一行都能认；值剥引号与尾随标点；只剩裸值时挑「像 ID 的那个 + 最长的」，说明性英文词与中文整句进停用表挡住。

顺带修掉一个真机端口冲突：遥控桥与 WebChat 都去抢网关主端口，桥先起则 WebChat 后绑必然 `EADDRINUSE`，整条 WebChat 通道消失。主端口现在专属 WebChat / 健康应答器（Rust 探针与手机页面打的就是它），桥改从 `gateway.port + 1000` 起试并最多顺延 8 个端口，实际端口仍写 `bridge.json` 由 GUI 发现。Telegram 出站发图接上 `sendPhoto`，`canDeliverImages` 由 transport 是否实现 `sendImage` 决定，不再写死。

设置侧另有两处改动：导航里的「工具」改为「工具&搜索」（英文 `Tools & Search`），页面标题同步；新安装的默认外观改为暗色——`defaults()` 与首帧 `data-theme` 都写暗色，用户显式选过的亮色/跟随系统仍然优先。

验证：`bun run typecheck` 通过；`bun run lint:conventions` 通过；通道与桥定向测试 74 pass；`verify:channel-feishu` / `verify:channel-wecom` / `verify:channel-dingtalk` 在三家 mock transport 上各跑真实 gateway + 遥控桥均 PASS。缺省放行用全新临时目录、空 `peers.json`、从未批准过的 peer 做了三态对照（缺省直达并回话、显式 `pairing` 被挡并发码、批准后恢复直达）；真实网关进程上启用 WebChat 时主端口 18790 与桥端口 19790 同时就绪。真实平台侧仍需用未批准过的账号各发一条消息做最终确认。

## v4.13.7

**企业微信入站媒体解密落地，通道验收与文档一致性补上机器闸门**

企业微信长连接回调里的附件 URL 带**每个 URL 独立**的 aeskey，此前只能回一句「附件能力未接入」。现在收到图片/文件/语音/视频即下载、AES-256-CBC 解密（IV 取 aeskey 前 16 字节）、按 32 字节块自行去 PKCS#7 填充（Node 默认按 16 字节块判定，pad>16 的合法数据会被误判），再按魔数修正 mime、清洗文件名后落到临时目录，把本地路径写进消息正文交给 agent；下载/解密失败只降级成一行提示，不影响文字回合，日志里 URL 替换成 `<url>`（URL 本身就是一次性凭据）。出站发图仍未接，`canDeliverImages` 保持 false。

新增 `verify:channel-wecom`：mock 长连接 transport 上跑真实 gateway/适配器/遥控桥，断言流式一轮只开一条气泡、节流快照原位替换、final 同一条气泡 finish 且不重复发 markdown，以及表格列表 + 模板卡片按钮 → attach → 暂停中「继续」inject → 终点推送 → `/stop`。另新增能力声明文档一致性测试：解析 `cn-im-channels.md` 的四份能力块（飞书/企微/钉钉/Telegram）逐字段对比适配器导出值，缺字段或值漂移直接失败；文档补上企微 `markdownTables` 与 Telegram 能力对照节。

验证：`bun run typecheck` 通过；`bun test src/channels src/adapter/channels src/ui/__tests__/chat.test.ts` 485 pass；`bun run lint:conventions` 通过；`verify:channel-wecom` 与 `verify:channel-feishu` 均 PASS。真实飞书/企微机器人仍未真机联调（缺凭据）。

## v4.13.6

**手机遥控监督闭环落地，企业微信长连接与 Telegram 富消息补齐**

手机不再只是收回答的窗口：聊天里问「有哪些会话在跑」即可拿到列表，列表带平台按钮（飞书卡片 action、Telegram inline keyboard、企微模板卡片），点一下等于手打 `/attach <sessionId>`。附着后进入监督——桌面跑动中发消息就是插话，暂停/空闲时发「继续」就是新回合；暂停态只认 GUI 上报的事实（磁盘事件里暂停与正常落定同形），冷会话先回灌存档再指挥，且全程不切换桌面当前视图。自然语言入口整句锚定，「看 2 / 退出 / 让 2 继续」都走同一条命令解析，带谓词的正经需求仍落回 agent。

新增企业微信「智能机器人」长连接适配器（BotID + Secret，无需公网回调与 EncodingAESKey）：出站 `aibot_send_msg` 主动推送，正文 markdown 支持 GFM 表格并按 6000 字符分片，按钮走 `button_interaction` 模板卡片（`event_key` 即命令原文），回答流式走 `aibot_respond_msg` 的 stream 气泡——首帧挂在回调 `req_id` 上占位以满足 5 秒首响，后续节流快照原位全量替换，final `finish:true` 收尾；没有新鲜回调或气泡过期时回退普通 markdown，内容不丢。会话列表按 `markdownTables` 能力分流，只有声明支持的通道才用表格排版。

Telegram 的最终回答改用 Rich Messages（GFM + 表格 + 32k 字符），通知与审批保持纯文本以免被误解析；超长或服务端不支持时回退原有分片纯文本。

验证：`bun run typecheck` 通过；`bun test src/channels src/adapter/channels src/ui/__tests__/chat.test.ts` 472 pass；`bun run lint:conventions` 通过；`bun run verify:channel-feishu` 在 mock transport + 真实遥控桥/RemoteControl 上跑通「列表 → 按钮 attach → 暂停中 /status → 继续 inject → 回合终点推送 → /stop」。真实飞书与企业微信机器人仍未做真机联调（缺凭据），企业微信媒体附件（aeskey AES 解密）未接。

## v4.13.5

**GitHub 下载加速多途径化，并只认实测网络现状、不认地区**

大陆不可达 GitHub 时，原链路只有「直连失败后再换镜像」，声明序首位的公共节点 ghfast.top 与 gh-proxy.com 已全部超时，每次下载先烧两跳完整超时。公共节点寿命以周计生死轮换，编译期顺序注定与实测脱节。现改为官方等价端点、用户代理、公共前缀代理链（健康延迟 EMA 排序、死节点沉底、复活回升、跨会话落盘）、直连兜底与 updater 多端点五条途径，每跳失败自动落下一条，全灭列账；用户显式选直连永不被自动策略改写，显式节点恒排链头。

同时把网络现状识别独立成只读模块 `src/shared/network/posture.ts`：聚合 netRoute 学习表、网络账本与代理健康，只回答直连/代理的可用度档位与命中的判据，不选路、不发探测。曾引入的大陆时区先验已整批撤销——人在哪里不决定走哪条路，没测过就如实标 unknown，测过且死才降档。GitHub 判定顺序为直连死→镜像先行、直连活→短路、代理活→直连先行、慢直连（账本或 EMA 任一证据超 4s）→镜像先行、无证据→直连先行。

第二个消费面已落地：双端 `diagnose_network` 在探测报告末尾附一行 `formatNetworkPostureLine` 摘要（formatting 单源、两端同口径），让模型能区分「从没通过」与「刚还活着、这一次抽风」；只读拼接，不改探测与归因。LLM / web_fetch 选路与 Rust 侧 `install_cli` 各有选路脑，未强接。

验证：`bun run typecheck` 通过；posture、githubAccel、netRoute、tauriToolAdapter 定向 244 pass、NodeToolAdapter 91 pass（2 skip，既有）。公共代理无 SLA，代码只能保证「任一途径可用即成功」；长期稳定仍需用户侧自有中继、自定义镜像或可用代理。

## v4.13.4

**绿后收口把「写一步验一步」判成重复验收：改世界作废旧绿，验收即停提醒退为 A/B 臂**

长尾真机样本（三步任务、每步写完都在仓根跑整段 `bun run typecheck`，`postGreenToolCalls=5`）揭出一个确定性缺陷：硬档的绿信号只在观察器生命周期内单调置位，写新文件不会作废它。于是第二步、第三步的验收被当成「重跑已绿的检查」连续拒掉，配额用尽后再撤工具，模型只能在未验证的树上交付。本机用 `createGreenGate('hard')` 复现：`observe(typecheck, true)` 之后即使有一发成功的 `write_file`，`judgeRerun(typecheck)` 仍依次返回拒绝、第二次拒绝、第三次拒绝并强制落定。

修复：成功改世界的结果（绿证据本身除外，否则验收会把自己的绿抹掉）先作废旧绿并清零重跑配额，写后的验收重新算「首次绿」；已撤的工具与已发的收束提醒不因写入复位。引擎与观察器各自只认确定性事实（工具是否改了世界、命令是否项目级验收），不猜任务是否完成。

同时把「验收即停」软提醒默认关闭（`PURE_GREEN_GATE=off`，`soft` 保留为 A/B 臂）。唯一受控 A/B（300 文件 fixture，两臂各 2 次）里两臂绿后回合都是 1，提醒没有改变行为；而它随会话持久化、绿点之后每轮重付，文本里的 `no extra tests` 还会和用户明令的多步验收冲突——长尾样本第一步绿时就吃到了这条。观测字段 `postGreenToolCalls` 由事件侧独立计数，默认关闭不影响度量。修复后同包两臂复测同一长尾任务：off 11 工具 / `postGreenToolCalls=6` / 被拦 0，hard 16 工具 / 8 / 被拦 0——误伤消失，但这个形状每步先写再验、每次验收都是首次绿，`hard` 结构上无法触发，收益仍未被证明，所以默认不切 `hard`。

验证：`bun run typecheck` 通过；`stopAtGreen` + `AgentLoopEngine` 147 pass（新增「改世界作废旧绿」「作废不复位撤工具与提醒」「写一步验一步被真执行」三例）；`lint:conventions` 通过。

## v4.13.3

**新会话发一句 hello 就弹「上下文用得比较多」：小窗口预算被输出预留吃光**

真机判例（自定义/本地端点，新会话无工作区，只发 hello，端点随后返回 403）：4k–16k 窗口在 `resolvePromptBudget` 里继承了出厂 8192 或族天花的输出预留，再扣 1024 安全余量后可用输入只剩 1–1024 token。装配层把提示词填到这个“预算”，85% 软线被结构性越过，于是每回合弹「上下文用得比较多，正在腾挪空间」；可压缩削不掉系统提示词与工具清单，压完仍是同一份超线载荷。

两处修复。**预算分配**：没有被成对声明的输出预留在小窗口（<32k）上只拿 25%（1024 地板），成对声明（显式 reserve、族配对、端点探测自带 reserve）逐字节不变，大窗口行为不变。**主动压缩判据**：转录里只有「系统 + 当前用户回合」时不再报压缩——没有可淘汰历史时它无从下手，单条超大用户消息仍由 provider 拒绝后的反应式路径处理。

同时给 4k 级窗口加一条诚实提示（每会话一次）：窗口装不下系统提示词与工具清单时说明窗口与已用预算两个数字、建议换 32k 以上的模型，而不是让用户以为模型不守规则。

验证：`typecheck` 通过；`providers` / `AgentLoopEngine` 187 pass，`chat` + `i18n` 186 pass（新增小窗口预算、新会话不报压缩、提示接线三条回归）。端点 403 的归因（真实网关 / 服务商边缘 / 鉴权）不在本批，待响应体原文再判。

**Hub 技能从全文常驻改为索引 + 按需读取，并给 prompt 装配加按段预算快照**

Skill Hub 装的是「开关即注入」的全文：`config.hubSkills[].body` 里每个启用技能每回合整段进 system。三份仓库内真实 SKILL.md（30,481 字符）按旧方式内联实测技能段 7,998 tok——若三条都启用，hello 回合系统提示约六成是技能正文。现在 hub 条目与盘上技能一样只出索引行（`<skill name="…" source="hub">description</skill>`，描述 160 字封顶），正文由新工具 `read_agent_skill(name)` 在任务命中时按需取回；装到盘上的技能仍走 `read_file(path)`。两条读取通道按正文所在位置分工：hub body 在 config.json（同文件带 apiKey），路径永远不交给模型。GUI 与 CLI 执行器同语义：只认已启用条目、未知或禁用同名返回可读名单、30k 字符截断（与 `install_agent_skill` 一致）。

同一组三技能实测：技能段 7,998 → 240 tok，新增工具 schema 151 tok，净省 ≈7,607 tok/回合（每技能 ≈2.5k）。空 hub 时索引段为空，装配零变化。

另加 `src/shared/__tests__/promptBudgetSnapshot.test.ts`：用 2026-12-10 实测值给 GUI hello（system 5,599 / 工具 schema 1,812 tok）与 workspace 编码回合（4,369 / 11,587 tok）逐段设上限（约 8% 余量），未知 fragment id 直接失败——以后往常驻 prompt 加体积必须显式改表评审，而不是悄悄膨胀。

验证：`typecheck` 通过；`PromptAssembler` 70 pass、快照 4 pass、`cliCapabilityTools` + `SubagentOrchestrator` 全过。

## v4.13.2

**中文提问、思考跑英文：修的是接线，不是措辞**

语言指令的生产者是 `compileRequestWorkflow`，但 GUI / CLI / 通道三个装配点谁都没把 `languageDirective` 传给 `assemble`——11-06 把指令搬进 user-turn 之后，它就再没进过请求。这版在 `PromptAssembler.assemble` 兜底注入（显式传入仍优先），子 agent 不走装配层，按委派原文单独判一次语言。指令文案也从一句祈使改成可核查约束（首句语言、术语照抄、禁止整段换语言），没有验收条件的文案改没改好无从判定。

子 agent 侧进一步改用主回合同一个 `composeUserTurn`，把指令包进 `<task_context>` 放在委派正文之前：同一 systemPrompt、同题对照，中文任务首句中文从 8/24 抬到 24/30，英文任务 12/12 不受影响（判据是跟随输入语言，不是恒中文）。试过但否决的写法都记在文档里：system 末尾追加、`system`+`user` 双处、更硬的措辞（「不得先用英文搭框架」反而掉到 2/6）。仍非 100%，挂账写在文档。

顺带修掉「每次启动都打印默认约定已更新到 v4」：同步脚本用 `URL.pathname` 取根目录，Windows 上拼出 `/D:/` 前缀直接 ENOENT，打包孪生文件 `src-tauri/AGENTS.md` 因此从没随模板重生；GUI 侧又把默认文本先剥掉版本标记再升级，基线被写成 v0。两边来回拉锯、基线文件每次被重写。改用 `fileURLToPath`，GUI 传未剥标记的原文，并补了两条回归用例。

验证：`typecheck`、`lint:conventions` 通过；`conventions` 49 pass、`chat` 183 pass、`SubagentOrchestrator` 70 pass、语言相关三文件 151 pass。真机验证用 GLM-5.3-flash（默认模型当日欠费），主回合问答与动手回合的 thinking 首句已随输入语言切换。根因与判例见 `docs/language-directive-wiring-2026-12.md`。

## v4.13.1

**双通道边界从「已落地」收紧到「契约与实现一致」**

两轮独立审计逐条比对代码后，把文档里说得比实现满的地方收窄，并补上真实缺口：`parallel` 提醒被回合节流吞掉时不再先读清结构通知；回放里已经落盘的 `toolExec.resultText` 同样过一遍方言去尾，旧档不再绕过；`BudgetWarning` 在 GUI 接上状态气泡，与事件级 `audience='user'` 的契约对齐；字符串路径的未知通知域改为可辨认占位而不是静默丢弃。`audience='model'` 明确降级为预留字段，跟做率计数先看它，免得未来的纯模型私语被算成一次投递。

写入通知的事件侧补了引擎回归测试，GUI 冒烟把「无方言泄漏」扩到工具卡的 `controls` 并把通知译文上屏纳入硬断言。边界定稿另立 `docs/adr-model-voice-dual-channel-2026-12.md`；审计文档的基线、行号、测试例数与旧代码块全部校正，§九列出仍挂账项（CLI/IM 不采集效果度量、grammar 未写、GUI 冒烟真机回归未跑）。

随后审计 ADR 落地时又发现：渲染矩阵把 `StateChange` / `FailurePolicyDecision` / `ContextCompactRetry` / `YieldControl` 与纯内部事件并列为「不渲染」，但 GUI 实际用它们驱动 thinking 卡阶段、重试/压缩文案与回合计数。矩阵按「事件正文」和「状态信号」拆行，决策 4 明确 `audience` 只管内容可见性、不管消费权；`engineEventAudience` 的一行注释同步收窄，测试例数按实际 15 例校正。这轮只动文档与注释，不改运行时行为。

验证：`typecheck`、`lint:conventions` 通过；12 个相关文件 477 pass / 0 fail，ADR 修正后三个方言测试文件 28 pass / 0 fail；全量 `bun test` 9 例 Harness 超时（单跑该文件全绿），与本次改动无关。

## v4.13.0

**模型侧通知改说方言，界面只出人话；提醒有没有被跟做现在能看数**

### 两套语言分开走

引擎写给模型的运行时通知（同参复用、写入成本、拆分建议）收敛成一行键值方言：短、可枚举、每字段一个事实。界面不再逐行扫描正文去猜哪一行是通知——通知以结构随 `ToolResult.notes` 与 `ModelNote` 事件到达，译文由单一注册表按 tag 产出，未知 tag 给可辨认占位而不是静默丢弃。这样既不会把恰好长得像通知的真实输出误吞，也不会让三个界面各自重新解释一遍字段。

`write` 与 `parallel` 两条通知此前只进模型上下文，人永远看不到；现在它们也是人类可见的过程事件。IM 按平台消息成本保持静默，但契约对等：谁愿意渲染都能拿到同一份结构。

### 提醒值不值，有数了

统计面板新增「提醒跟做」：一条通知投递后 3 次工具调用内，模型是否改用 `edit_file` / `append`、是否真的委派。只记计数不记内容，随会话统计落盘并进 JSON / Markdown / CSV 导出。样本为 0 时写「尚无提醒」而不是 0%——一条提醒就得出 100% 比不给结论更误导。

### 人话不再藏在大段 INPUT 下面

工具卡的译文改到摘要行第二行，折叠态也可见。写入卡的 INPUT 动辄几千字符，把提醒顶到视口外等于没写；真机核对时折叠态只剩一行参数，得展开再往下翻才看得到「这次贵在哪」。译文随会话快照持久化，重放直接继承。

### 护栏

新增 `bun run smoke:gui-write`：固定输入跑一轮写文件任务，按文件落盘截工具卡、截终态，并断言「文件真的写过 6000 字符闸门 / 无方言泄漏」。方言字段新增词表测试，按三个域的真实生产者比对 key 与顺序——改字段名会让界面参数悄悄变空串，这条测试先红。审计过程与两套语言的边界记在 `docs/model-voice-dual-channel-audit-2026-12.md`。

v4.12.7 的进化/统计面板人话摘要与两处 CLI 开关解析修复没有单独发版，一并包含在本版安装包里。

验证：`typecheck`、`lint:conventions` 通过；`shared` + `engine` 2039 例、UI 相关 214 例通过；`smoke:gui-write` 真机一轮 ok（文件落盘 6311 字符、工具卡与产物卡上屏、转录无方言原文）；未跑全量 `bun test`。

## v4.12.7

**进化页与统计面板不再只堆数字：一段人话说明「这段窗口 / 这次会话变了什么」**

### 两处摘要

设置 → 进化 顶部新增摘要：把评价窗口按时间对半切，比较后半段与前期的完成率、步数、每单失败数，给出「有得有失」这类结论并列出变化幅度；任一半不足 3 个样本时只陈述现象、不下结论。右侧统计面板在同一位置加了「本会话小结」：命令按先后对半分，比较失败率说清这次跑得顺不顺，连同复用命中、改动文件数、压缩次数一起列出。

两处都不打分。一个「智能指数」不可证伪，还会把「2 次全成功」与「200 次 89%」说成同一件事；所以只给方向与样本量，结论靠语气徽标（变好 / 变差 / 好坏相反）而不是字号抢注意力，配色沿用面板既有的状态色。样本不足时也不做百分比对照——「前一后一」被算成「0% → 100%」比不给结论更误导。

### 顺手修掉的两处 CLI 解析

`pure errors --json` / `--clear` 与 `pure salvage --out` / `--keep-thinking` 此前会被全局 flag 解析整段吃掉：子命令按默认路径跑，用户以为开关没生效。现在子命令只切走自己的位置参数，其余开关原样透传。

### 其他

统计面板的「复用命中」从同级灰色小字改成 accent 标牌——它说的是「列表里这些命令没真执行」，比任何一行命令都更该先被看见。新增 `docs/windows-drag-forensics-2026-12.md`，记录 Windows 标题栏拖动的真机取证清单与台账判读口径；本版安装包起内含台账行。

验证：`typecheck`、`lint:conventions` 通过；新增 15 个单测（`evolutionNarrative` 8、`sessionNarrative` 7）与 `cliErrorLog` 8 例通过；未跑全量 `bun test`。真机核对：dev 实例深色/浅色下进化摘要卡、统计面板小结均正常渲染，跑真实任务 6 条命令时徽标为「后半段出错变多」，失败率 0% → 66.7%。

## v4.12.6

**等待提示的状态判据收严，并说清首字等待的真实上界**

v4.12.5 把「链路已恢复」改成显式状态后，预告回指的优先级压过了失败/恢复态：重试中若模型刚预告过下一步，提示会说「暂未发现请求失败」，和同卡「模型请求未成功，正在重试」打架。现在顺序固定为诊断 > 恢复态 > 重试态 > 预告回指 > 默认文案，模型真正开口时清掉恢复态，避免同一张卡下一轮静默继续念上一轮的连接通知。

同时更正 v4.12.5 发布说明里过乐观的「最坏约三分钟」：那只在首块超时触发压缩救援（≥5 万 token、无摘要压缩）时成立；未触发救援时重试首块线仍翻倍，空卡等待的保守上界是 **3–4.5 分钟**（首次 90s + 重试 90s/180s，两次后如实停机）。功能收窄的是原来 5 + 10 分钟的无声长等，不是把整个回合压进三分钟——发送前的主动压缩摘要与后续工具轮仍另计。

验证：`typecheck`、`lint:conventions`、`bun run build`、`check:worker` 通过；`thinkingCard` 30 例、相关 4 文件 348 例通过；全量测试 6221 pass / 4 skip / 1 fail，唯一失败为 `Harness.test.ts` 的 5s 负载超时，单跑该文件 65 pass。

## v4.12.5

**空闲一两小时后再提新需求，不再对着「还在等模型开口」空等五分钟**

大项目完成后的会话上下文动辄几十万 token，静置一两小时后前缀缓存可能已冷，服务端预填充迟迟不给首块。主线程的首字等待上限此前是 5 分钟，重试再放宽到 10 分钟，而这段时间思考卡里没有任何文本，界面只能显示「还在等模型开口——通常是深度思考或服务排队……」。现在默认档降到 90 秒，与子代理同档；超时即走引擎已有的激进压缩重发救援，并且压小过 payload 后重试不再翻倍——最坏约三分钟就如实停机，90 秒时卡片会显示重试标签与已压缩说明，不再是无声长等。正常有推理增量流出的回合不受影响，可显式配置 `firstTokenTimeoutMs` 回到长档。

同时修掉等待提示里一处自相矛盾：链路抖过又连上时，卡片标签写「重试后已连上」，提示却仍按标签里的「重试」二字判成失败态、显示「上一阶段未成功，正在自动调整处理方式」。现在连接恢复由显式状态决定，文案改为「链路已恢复，正在等模型这轮开口」，下一次失败决策才翻回失败态。

验证：`typecheck`、引擎与 UI 相关 346 例测试、`lint:conventions` 通过；重建并部署本机 GUI，打开 712 条消息的历史长会话提增量需求，首字 2.9 秒，无长空等。

## v4.12.4

**少跑一遍：重复读、重复命令与委派出去的测试都不再白烧墙钟；Windows 标题栏拖动改走非模态**

### 跨回合与委派路径的去重

灰度开关有了面板入口：**设置 → 通用 → 跨回合命令去重**，改动即时落盘，新建或切换会话时生效（此前只能手改 `config.json`）。

子 agent 现在共享父会话的命令账本。真机判例：测试、构建这类最贵的命令大多喂给 `bash_executor` 一类子 agent，而子 agent 自建 `EngineContext` 时账本是空的——父会话刚跑过 `bun test`，派个 verifier 又跑一遍。共享后父与子互相看得见对方的成功执行；分支自己的写入照旧在同一份账上换代。

同时修掉一处换代口径：后台委派的受理收执（`success` + `deferred`）此前被当成「改世界」，于是派发瞬间账本就被清空，分支真正起跑时无可复用。现在后台委派只作废本回合的两张表（分支在并行写，父会话不该拿批前缓存当最新证据），共享账本留给分支。

命中按来源分栏：`stats.json` 新增 `subagentCommandReuseHits`，统计面板「命令执行」下方与 Markdown / CSV 导出各有一行——子 agent 的命中发生在分支自己的引擎里，宿主的工具结果观测面看不到它。

CLI 新增 `--auto-approve`（别名 `--yes`）：终端默认立场来自活跃性格内核，确认倾向的内核在台上时每条命令都弹 y/n/a，脚本化多回合会被卡死。该开关只压过内核默认，`danger` 档仍走交互门——`execute_command` 本身是 danger 档，所以脚本化跑命令的可行通路仍是「非 TTY + 项目验证命令授权」（实测：两回合 `bun run typecheck`，首回合 15896ms，次回合 0ms 且标 `⟳ 复用会话早前输出`）。

### Windows：标题栏拖不动

长时间使用后按住标题栏拖不动窗口、而输入与缩放都正常——那是 tauri 的 `start_dragging` 走 `WM_NCLBUTTONDOWN(HTCAPTION)` 的**模态移动循环**，与此前两起 resize 卡死同一条链路。Windows 上现在摘掉 `data-tauri-drag-region`，改由前端逐帧算位置、Rust 侧一次 `SetWindowPos`（只改位置，`SWP_NOSIZE`），与 resize 同一条非模态路径；双击最大化仍由自己接，命令缺席时回退原生拖拽。

### 真机灰度数据（GUI 4.12.4）

同一会话两回合跑同一条 `sleep 3; echo …`：关闭去重时 `commands` 3 条、第二回合 12.7s；开启后 `commands` 1 条、`commandReuseHits` 1、第二回合 3.3s。委派场景（父跑一次 + `bash_executor` 跑同一条）：`commands` 1、主线命中 1、子 agent 命中 1。瞬时命令（`echo`）省不出时间——这条只对长命令有意义。

---

**少跑一遍：重复读在同一回合内短路，压缩后还记得「哪些验证已经跑过」**

只读工具此前只有「紧邻同参」会去重：`read_file` 返回完整正文后，隔两步再用 `wc`/`tail` 复核同一文件、或重新 `read_file` 一次，都会原样重跑。现在 `read_file` / `code_searcher` / `list_files` / `glob_files` 共用一张本回合账：成功读过即记，任何成功写入换代作废；命中复用上次结果并带 `[repeat-read]` 说明。失败调用与分支结算（暂停/停止）不入账——重试与断点续跑必须真执行。顺带修掉只读名单里的工具名漂移：`code_searcher`/`list_files`/`glob_files` 此前一直被当成「会改世界」，每次搜索成功都把命令账本作废。

压缩侧补一张收执：压缩把工具结果清掉后，模型常把「已经验证过」一起忘掉，回头再跑同一个 `bun test`。回填块现在列出本会话已跑过且成功的命令（最多 8 条），失败命令与已清空的占位结果不进单——重跑失败是合法重试。

同时收口多平台审计：GUI 外部工具在执行引号参数时不再因 `process.platform` 在 WebView 不存在而抛错；`sandboxCommands` 在非 macOS 上会明确提示「本机没有可用的 sandbox-exec」而不是静默失效；Windows 的 MCP PATH 注入改用 `pure_home_dir()` 并补 `~\.bun\bin`、`%APPDATA%\npm`、`~\scoop\shims`；快捷键提示在 Windows 上显示 `Ctrl+` 而不是 `⌘`。

验收：`AgentLoopEngine` 120 pass（新增 3 例重复读）、`ContextEngine` 68 pass（新增压缩收执）、`externalTools`/`i18n` 23 pass、`typecheck`、`cargo check --release`、`check:worker`、`lint:conventions` 全过；Windows CI 绿。跨回合复制灰度已在真机上可开（`crossTurnDedupe`）。

## v4.12.3

**跨回合命令复用接线：重复的验证与测试重跑不再白烧一遍墙钟（灰度默认关闭）**

此前只有「同一回合内」按成功命令短路，回合结束 `turnCommandRuns`/`turnWorldGen` 就丢——上一回合真跑过的 `bun test`、验证脚本换回合照样重跑，三案例里重复的 verifier 与测试正是这一层。这一版把账本与工作区代际提到会话级：宿主持有（GUI 挂在 chat 实例、CLI 在 harness 建一次），引擎经 `EngineContext.commandReuse` 查询、入账、换代，换代口径与同回合短路完全一致（成功的非只读工具、或新执行的成功命令都换代；失败 / background / deferred 不入账）。复用结果带 `reusedFrom:'session'` 标记，UI 与遥测能和真实执行分开看。

灰度默认关闭，默认行为与 4.12.2 逐字节一致：CLI 用 `PURE_CROSS_TURN_DEDUPE=1`，桌面端改 `config.json` 的 `crossTurnDedupe: true`（无面板开关，沿用 `sandboxCommands` 的约定）。开启后复用的结果**不计入** `stats.json` 的 `commands`（「跑了几条命令」仍是真实执行条数），单独记 `commandReuseHits`；导出的 Markdown/CSV 与 CLI 工具行都标出命中。

验收：`bun run typecheck`、`bun run lint:conventions`、`bun run build`（vite + CLI 打包）通过；账本与引擎跨回合用例（命中 / 写后失效 / 失败不入账 / background 不复用）与 store 落盘用例全绿。真机三案例复跑未做：需要真实凭据与桌面会话，数据出来前保持默认关闭。

## v4.12.2

**三案例实测暴露的确定性缺陷收口，并把「图卡住」变成可量化的问题**

Windows GUI 上跑完西安→郑州骑行计划、多平台国漫汇总、3D 网络监控大屏三个任务后，按证据收口了几处能定位的根因：项目目录卡把绝对路径拼成 `D:\tmp\walltest/D:`（`computeProjectDir` 先看工作区再取顶层子目录，新构建复验已显示正确路径）；「正在消化 Write 的结果」把模型刚写出去的正文误说成在消化读回材料，且同一等待因在一回合里反复重播（写入等待因独立表达、开卡即清，不再拼进重试文案）；清理过期写入正文的门槛改为窗口 10%／下限 8000 token，避免为小收益反复断缓存。

`execute_command` 的工具描述补上 Windows 现实：`curl` 是 `Invoke-WebRequest` 别名、heredoc / `VAR=x cmd` 不解析，长命令先写临时 `.mjs`/`.ps1` 再执行；失败策略现在也会识别 PowerShell 解析错误并直接给出临时脚本改法，而不是让模型再原样试一次。常驻纪律补三条：思考只装决策与验证（不复述工具细节）、同一失败路线最多两次、长任务里程碑把「已完成/已验证/下一步」写进现有笔记或设计文件。图示渲染加了 `loading→终态` 的耗时埋点（`[perf] diagram`，只记慢图）；新构建上短 chart 任务 4 秒完成、未复现长时间「正在渲染图形…」，因此图表阻塞维持中优先级待量化，不做分片改造。

验收：`bun run typecheck` 通过；`bun test src/ui/__tests__/chat.test.ts src/ui/__tests__/artifactCards.test.ts src/harness/__tests__/ContextEngine.test.ts`（292 pass）、markdown 相关 350 pass；`PURE_SKIP_UPDATER_SIGN=1 bun run gui:build` 成功并替换本机 exe。三案例的逐项数据与结论见 `docs/三案例实测问题总结-2026-12-06.md`。

## v4.12.1

**Windows 上的 MCP 从「能配不能跑」修到全链路可用**

这一版把 agent-desktop 真机测出来的 MCP 问题按根因修完：设置页「查看工具」报 `spawn bunx: program not found`，同一行配置在 CLI 里却能跑——CLI 走 shell、shell 补 PATHEXT，Rust 的 CreateProcess 不补。现在 spawn 前先用同一份注入 PATH 按 PATHEXT 解析，命中 `.cmd/.bat` 走 `cmd /C`，并跳过 nvm 目录里那只无扩展名的 unix 脚本；`augmented_mcp_path` 也改成按平台取分隔符（Windows 用 `;`，旧实现恒用 `:` 让整串被当成一个目录，注入的运行时目录全部失效）。内置 web-search 在 Windows 上改用 `npx`（bun 1.4.3 的 bunx 垫片解析不了 `#!/usr/bin/env -S`），只迁「仍是旧默认」的那条命令，用户改过的不动，config 版本 18。

工具结果不再是一句 `[object Object]`：MCP 的 `tools/call` 返回 `{content:[…]}`，取文本的链条按 `content[].text` 拼正文，拼不出来才退回 JSON。

界面两处：MCP 卡片改为按内容撑高（列表有 420px 上限且是 flex 列，卡片默认会被压扁，探到 75 个工具的服务器高度算到 124px、内容要 209px，多出的部分直接画到下一张卡上），内边距一并放宽；左栏对话大纲刻度尺的出场门槛从两屏提到三屏（严格大于）。另给 MCP / 已安装技能列表加了按文本过滤的搜索，入口这一版先隐藏，逻辑与文案已就位。

验收：`bun run typecheck`、`bun test src/ui/__tests__/transcriptOutline.test.ts`（13 pass）、`bun test src/ui/__tests__/configMigration.test.ts`（29 pass）、`cargo test mcp::resolve_tests`（4 pass）通过；重建 Windows release 包后真机复核：设置页 web-search 3 个工具、agent-desktop 75 个工具，卡片无溢出/重叠，`~/.pure/config.json` 由 v17 迁到 v18。

## v4.12.0

**要跑测试的支有了自己的 git 工作树**

4.11.9 给的是「编辑隔离」：overlay 里的支写只进支账，但支跑 `execute_command`（测试/构建）时看见的仍是会话树——它无法验证自己的改动。这一版补上 B-P3b-1：委派可以显式声明 `isolate: 'worktree'`，宿主在 `~/.pure/worktrees` 下给这一支建真实 git 工作树（分支 `pure/branch-*`），读、写、命令都在里面执行；默认仍是 overlay，不开这个开关的会话一切照旧。

- 委派 schema 新增 `isolate: 'overlay' | 'worktree'`：只有宿主提供了工作树端口时才出现；非法值在受理之前就被拒，不会先给收执再失败。
- 建树走注入的 git argv 原语（不经 shell）：非 git 工作区、超过 2 个并发支级工作树、git 报错都诚实拒绝，绝不静默退回写透。
- 工具面按「工作树适配器认识的工具」分流：读/写/编辑/命令/git 在工作树里跑，MCP 与动态能力工具仍交给宿主原适配器。
- 结算体与活动卡都带上未合并事实（`[branch worktree]`、文件计数），`merge_branch` 对工作树支走整支 git 合并（可传 `paths` 的只有文本账支）；合并成功后工作树与分支按 `mergeWorktreeBack` 的规则清理，未合并的保留在磁盘上并如实披露。
- 版本号 4.12.0（桌面端 Cargo/Tauri 同步）。

验收：`bun run typecheck`、支级 worktree 单测（建树/上限/幂等/工具面路由/合并/脏主树拒绝）与编排器接线测试通过；另用临时真 git 仓库跑了一遍真实路径（真 `NodeToolAdapter` + 真编排器）：工作树内写入与 `cat` 可见、会话树零字节改动、`merge_branch` 后文件落到主分支且工作树/分支被清理，16 项检查全过。

## v4.11.9

**支级写账有了合并出口：子代理的改动可以显式合回会话树**

此前 overlay 打开后，子代理的编辑只停在支账里，没有工具能把它们落进会话树；桌面端也缺原子写通道，开关只能靠 CLI 环境变量。这一版补齐 B-P3a 的合并链路与两面端口：

- `merge_branch` 工具：父模型显式请求并按 `call_id` 取账，可传 `paths` 子集；写动作过权限闸，在飞/排队中的支拒绝合并，冲突/stale 一个字节都不写。
- 落盘全有或全无：先读原内容，再写同目录临时文件 + rename，任一步失败倒序回滚；CLI（node:fs）与桌面端（Tauri IPC）各自实现端口，Windows 用 `MoveFileExW(REPLACE_EXISTING)` 覆盖已有文件。
- 合并成功后已合路径从账里划掉、账空收回；子代理在 overlay 工具面被拒绝自合，只有父模型能请求。
- 桌面端 Settings → General 新增 branch overlay 开关，与 `PURE_BRANCH_OVERLAY=1` 同义；工具适配器包装层补透传读口与原子写端口。
- 未合并事实进入活动投影：Agent 工作台显示「N 个文件待合并 / 支账已全部合并」，合并后实时刷新。
- 文档同步 B-P3a-2b/3/4 的状态行与分期表；补齐 4.11.9 的 Cargo/Tauri 版本号。

验收：`bun run typecheck`、`bun run lint:conventions`、`cargo check`、原子端口单测与 `bun run build` 通过；全量 `bun test` 6145 pass / 4 skip / 1 例并发超时（`term_alias draft` 单跑 45ms 通过，属已知负载抖动）。

## v4.11.8

**压缩改看命中而不是死守水位；委派能声明依赖并排队起飞**

这一版把压缩调度从固定 85%/70% 改成观测驱动：连续命中就推迟，首次 miss、硬预算或 stale-write 才压，压后按发送轮次冷却。稳定 system 的缓存断点只落在最后一个稳定块，压缩摘要/回填作为独立块重发，不再因为一次压缩把工具定义与基础提示词的前缀缓存整段作废。真机 20 轮基线命中率 92.6%–96.3%；1M 窗口冷启到第 ~131 轮才有第一次压缩，稳态每 100 轮约 4 次。

- 统计面板按回合拆开缓存命中率：命中率掉 ≥15 个百分点的回合带 ⚠，能直接看出哪一回合把前缀打掉；命中率明细与本轮用量各有一个复制钮。端点不报 usage 时显示「—」，不再画成 0；CLI 同步补上 ttft 读数。
- 发送前执行器与 GUI/CLI 三个 idle 槽都采纳排期的绝对水位（触发线 = 窗口上限 − 硬预留），小窗口里不会出现「85% 没到、硬线先到」的白等；`PURE_CACHE_WINDOW_DEFER=0` 可单独关掉推迟，回到旧行为。
- 委派账本 `live_branches` 把在飞支的 call_id / 角色 / 状态 / 已跑时长 / token / 任务片段交给模型，模型点名停支或改向不必再靠用户转述。
- `steer_branch` 支持运行中改向；回执只承诺「已排入队列」，结算时未被读到会明确写 `[steer not delivered]`。
- 委派可传 `budget`（maxTurns / maxTokens / maxWallMs），宿主只向下钳制并逐项回告，模型能分配但不能越过硬上限。
- `relay.depends_on` 支持本批 DAG 与跨批排队：依赖还在飞/已排队的支时，受理收执照旧 deferred 并交出 call_id；依赖结算后宿主调度起飞，失败或被停不自动重派；watchdog 与硬预算从真正起飞起算。排队支的结算消息会带上「排队等待 X 后起飞，执行 Y」，模型能量化等待。
- 修复对话期间模型下拉框弹层跳到窗口中间；统一文生图开关文案；会话复制标签改用显示名与真实回合数。
- Rust 代理不再把空 system 段发成空 text 块（Anthropic 会直接 400），断点选择收敛到纯函数并有单测。
- Windows CI 的思考卡计时测试不再用固定 sleep 卡阈值；Release body 的 eval 读数改由 publish 从 eval-smoke 的 outputs 取，发布流水线不再因为拿不到输出而写错读数。

验收：`bun run typecheck`、`bun run lint:conventions` 通过；`bun test src/coding-agent src/engine` 744 pass、`bun test src/harness` 307 pass。全量并发跑仍有 9 条 Harness 记忆/课程反射用例在 5000ms 超时（单跑 65 pass），不记作回归通过。

## v4.11.7

**截图不再永久占着上下文，容量掐断的回合自己接着跑**

一次 `@dashi-ppt` 会话 26 分钟、123 轮、1617 万 prompt token，拆开看：成品第 4 分钟就生成了，后面二十多分钟在逐页截图验收，而十张 slide 的 PNG 一旦读进上下文就再也没被淘汰，之后每一轮都重新传一遍。这一版给工具截图加了上下文预算：`read_file` 读到的图片只保留最近 3 张原图，更早的折成一句带路径的说明（原图仍在磁盘，模型要复核时重新读同一路径即可）；用户自己发的截图沿用既有策略，最近 2 条保留原图、更早的降级成缩略图。折叠逻辑收在 `trimHistoricalImages`，`config.trimHistoricalImages = false` 一条就能整段回退。

- 容量上限掐断的回合改走自动续跑：预算、步数、时间上限是宿主的物理参数，不是人的决定——续一轮还有机会做完。此前只有带计划卡的回合能续，技能回合（`@skill` 直跑，没有计划卡）永远停在「已暂停/已停止」等用户手打「继续」，第二轮还要把整份上下文重发一次。现在无计划卡的回合也进同一条有界链：受「单条消息最大续跑轮数」（默认 20）与「连续两轮无进展即停」双重约束；用户按的暂停（Esc / ⏹）和模型末句在提问都不续。
- 输入框的 `/` 与 `@`：`/` 在行首或空白后触发，列出全部命令与已发现的 MCP 模板；`@` 列出已启用 Hub 技能与已安装的 app 技能，选中插入 `@名字 `。两者选中后都只填进输入框，回车才执行；`/model` 的模型列表改为锚在当前输入框的模型芯片下方。
- 类型诊断改走真实 tsserver：`edit_file` / `write_file` 成功后立即把当前文件的增量诊断拼进返回体（Python/Go/Rust 分别回退 pyright / go vet / cargo check），没有诊断时不追加任何内容；交付闸的 verify 失败也会用同一套诊断补充可定位信息，模型不必再跑一遍 typecheck 才知道改坏了什么。

验收：`bun test ./src/ui/__tests__`（1974 pass / 2 skip / 0 fail）、`bun run typecheck`、`bun run lint:conventions` 均通过。

## v4.11.6

**ask 交互卡视觉收口：单/多选、日期与操作区都更清楚**

原生 radio/checkbox 在 WebView2 里只有 15px、明暗主题下发灰，长列表里选中态不够明确。这一版把单/多选改成 16px 自绘控件，整行 hover、键盘焦点与选中都有边界和底色反馈；多选在题头实时显示已选数量，必填星标单独着色。

- 题目区与操作区分开：操作区成为卡片底部浅色带，题目再多也不用滚到底才能确认；快捷键提示改成 kbd 胶囊，窄屏自动换行。
- 日历按钮补 hover 背景与点击热区；文本输入统一 38px 高，带 hover 边框与焦点环。
- 本版包含 4.11.5 的会话保存增量落盘与长会话主线程优化。

## v4.11.5

**长会话保存不再整份过主线程：消息账独立增量落盘，10MB + 4 支并发实测 0 个长任务**

每次回合保存过去把 `modelContext.messages` 整份 stringify 后过 IPC，10MB 级会话单次 150–330ms，越聊越卡。这一版把消息账拆到 `messages.jsonl`：正常追加只发新尾巴，compaction 从第一个不同处重写，按 512KB 分块；`session.json` 只留元数据与有字节预算的 transcript/events。读回时 Rust 合并侧车，旧档不受影响；offset 对不上（旧档首次保存 / 双窗同会话）自动整段重写一次，不会卡在保存失败。

- 子 agent 活动流同样改为节流增量写，切会话/新对话先 flush；活动条目上限 60，重启后仍在跑的卡能恢复。
- 上下文预算估算不再在 5MB 输入上逐字符跑正则（46ms → ~9ms）；字符数下界已超预算时直接短路，长会话发回合前不再出现 100ms+ 的估算长任务。
- 新增 `bun run verify:gui-perf`：10MB 夹具可自动生成/清理，分 4 支并发与收尾两段采样，`--assert` 把长任务门槛锁在 100ms。

验收（Windows WebView2，10MB 夹具，4 支 code_editor）：fanout 与 settle 均 0 个长任务，帧最大 40ms，漂移 p99 3ms 级；侧车 127 行 / 2.76MB，`session.json` 5.68MB（改造前单文件 18.7MB）。

## v4.11.4

**对话内 ask_user 交互卡：需要用户拍板的问题不再靠纯文字来回复述**

模型需要用户做选择时，一次工具调用就在对话流里画出一张一整行的卡片：单选、多选、文本、日历按上游请求出现，题目区固定高度可滚动，确认/取消常驻底部。确认后整卡消失，作答以逐项文字留在对话与工具结果里；关闭卡片表示这次不需要这些配置，取消则按上游给的默认值继续。卡片有阴影、走明暗主题变量，不遮挡对话里的其他内容；交互端口只由桌面端注入，CLI / 通道 / 子 agent 的清单里没有这个工具。

**采样链的断点找到了：windows-sys 的 CONTEXT 只有 8 字节对齐，GetThreadContext 直接回 998**

4.11.7-beta 的真机自测给出 `failedAt:"context"`、`lastError:998`（`ERROR_NOACCESS`），而 `pingsAnswered:3` 说明主线程活着，断在取寄存器现场这一步。原因是 windows-sys 0.59 在 x64 上把 `CONTEXT` 的对齐声明成 8（win32metadata #1412），而 `GetThreadContext` 要求缓冲区 16 字节对齐，否则拒绝写入——同一份代码是否失败取决于当时的栈布局，所以不是「这台机器不支持」。

- 采样缓冲区改成显式 `#[repr(C, align(16))]` 的包装，并在模块里留了一条编译期断言；对齐不再靠运气。
- 自测行在失败时也带上请求的 `contextFlags`，下次读日志能区分「没请求」与「取失败」。
- 其余行为不变：1.5s 停泵判据、快采 10 + 慢采 8、512 KiB 写盘配额、15 分钟交互超时都保持原样。

装过 4.11.7-beta 的机器直接覆盖安装；先跑自测确认 `ok:true` 且帧数 ≥3，再做双窗复现。

## v4.11.7-beta

**4.11.6-beta 的真机自测取到空栈：这一版先把断点钉出来**

4.11.6-beta 在 Windows 真机上回传 `ok:false`、`frames:[]`，但 `pingsAnswered:3`——事件循环活着，断在采样链内部，且失败点被吞掉了。这一版不猜，先把坐标补齐：

- `CONTEXT` 改取全量（`CONTROL|INTEGER|FLOATING_POINT`），排除「dbghelp 要全量上下文」这一格。
- `main_thread_sampler_selftest` 同一行新增 `failedAt`（`not-ready` / `suspend` / `context` / `walk` / `walk-pc`）、`lastError`（Win32 错误码）、`contextFlags`、`rip` / `rsp` / `rbp` / `ripModuleBase`。展不开栈时 `frames` 至少保留主线程 RIP 一帧，能直接看出它停在哪个模块。
- 冻结期的 `main_thread_stack` 在失败时同样附 `failedAt` / `lastError` / `rip`，不再只落一个空数组。

判读：`failedAt:context` 看错误码（5 = 权限不足，6 = 句柄失效）；`walk` 且 `ripModuleBase:0` = dbghelp 模块表里没有 RIP 所在模块；`walk` 且模块基址非 0 = 上下文或调用参数问题。采样时机、频率、配额、自测开关均与 4.11.6-beta 相同。

## v4.11.6-beta

**Windows 双窗冻结：停泵时采主线程栈，把「卡在哪个等待上」变成证据**

这一版只加取证面，不改运行时行为（Windows x64 之外是空实现）。装到 Windows 上复现双窗卡顿后，`~/.pure/gui_errors.log` 会带上主线程调用栈，不用再靠计时探针猜。

一、**主线程栈采样**。看门狗线程每 2s 往主线程投一个空闭包，1.5s 内没执行就判停泵，用 dbghelp 采主线程栈：快采 10 张（250ms 间隔）抓住「刚卡住」的形态，仍停再慢采 8 张（3s 间隔）证明一直卡在同一个等待上。`SuspendThread` 只包住 `GetThreadContext` 取一致的寄存器现场，走栈在恢复之后——`StackWalk64` 会分配内存，长挂起撞上被挂线程持有的堆锁会把看门狗自己钉死。
- 日志三类行：`main_thread_stall_begin` / `main_thread_stack`（帧为 `模块名+0x偏移`，exe 旁有 PDB 或设了 `_NT_SYMBOL_PATH` 时附 `(函数名)`）/ `main_thread_stall_end`。正常运行时每 2s 一次空闭包、零写盘。
- 每进程写盘配额 512 KiB：抖动恢复约 3.5s 就能起一个新 episode，不限量会把 1MB 的台账几分钟刷穿、把先前那次长冻结挤掉；超预算后停采样也停写，只留一行 `main_thread_sampler_quota_exhausted`。
- 真机自测：`PURE_SAMPLER_SELFTEST=1` 启动 GUI，约 5s 后落 `main_thread_sampler_selftest`；`ok:true` 且帧数 ≥3 就说明挂起→取现场→走栈在本机可用，不用先造冻结。

二、**符号还原脚本**。`bun run symbols:gui -- --exe <pure.exe> --latest`（或 `--run <gh-run-id>`）从 `gui-windows-pdb` workflow artifact 取同版本 PDB，调用 `llvm-symbolizer` 把 `pure.exe+偏移` 标成函数名，产物是 `gui_errors.symbolized.log`，另给带 `文件:行` 的偏移表。exe 取自故障机安装目录（NSIS 默认 `%LOCALAPPDATA%\pure\pure.exe`），必须与 PDB 同一次构建；需要 LLVM ≥ 14。

三、**判读**。栈顶几帧决定归因：`NtUserMessageCall` / `SendMessageTimeout` = 同步窗口消息等待；`NtWaitForSingleObject` / `WaitForMultipleObjects` = 句柄等待；`RtlEnterCriticalSection` / `RtlpWaitForCriticalSection` = 临界区竞争；`GetMessage` 而闭包仍不执行 = 消息泵被上层阻塞。system DLL 帧不在脚本里解析，用微软符号服务器另看。

**复现清单（Windows）**：开两个窗口各跑一个流式长任务 → 等卡顿出现 → 卡住后停 30 秒以上再关窗口 → 发 `~/.pure/gui_errors.log` 和对应构建的 `gui-windows-pdb` artifact。装过 4.11.3 / 4.11.5-beta 的机器都能在 updater 里看到这一版（4.11.6-beta 高于两者）。

## v4.11.3

**三平台可用性修复 + Windows 双窗卡顿从「排队」改成「有界」**

> 版本号按发布口径定为 4.11.3；代码内容等于 v4.11.3-beta 至 v4.11.5-beta 三版 beta 的全部改动加上本次平台盘点修复。装过 4.11.4/4.11.5-beta 的机器在 updater 里不会把这一版当成升级（4.11.3 < 4.11.5-beta），需要手动装一次。

一、**Windows 双窗卡顿：切断不可恢复的积压路径**。4.11.5-beta 真机日志把判据钉死：`main_thread_stall` 大量 `answered:false`、`latencyMs` 恒 3s、同期 `window_count` 与文件写入仍然正常、`thread_time` 同时断流——主线程不是慢，是泵停了，且连续 540 秒没有恢复。两处收紧：
- 拖动几何合批：前端单飞（同一时刻只有一次 `resize_window_nonmodal` 在飞，期间只留最新一拍），Rust 每窗只存最新几何、主线程一轮最多一次 `SetWindowPos`。积压的每一帧不再各自触发一轮 `WM_SIZE → put_Bounds → 前端 resize 回调`，新活插队尾的死循环因此断掉。
- Windows 帧停 nudge 不再抖窗口尺寸：`SetWindowPos` 在 WebView2 已经不健康时正好会走进 `put_Bounds` 的同步应答等待，把要救的主线程钉死；改为只投 `InvalidateRect`/`RedrawWindow` 重绘请求，不阻塞、不产生 resize 语义。
- 停泵的第一因仍未证（需要主线程栈样本，不是再加计时探针）；这一版先把「积压越消化越多」这条路径关掉。

二、**性能取证面整体移除，只留错误台账**。`threadTime` / `perfLog` / worker 探针 / save 探针 / Rust 主线程心跳与拖动监控线程 / `delta_stats` / `big_invoke` / `gui_perf.log` 全部下线；保留帧停自愈、窗口缩放期总闸、遮挡重试与 `~/.pure/gui_errors.log`。

三、**三平台可用性**：
- Windows 现在能找到非管理员安装（`%LOCALAPPDATA%`）的 Chrome 与常在场的 Edge，进程内 PATH 查找也会套 PATHEXT（`chrome` / `msedge` 裸名不再永远不命中）——`browser` / `screenshot` 不再误报「没有可用 Chrome」。
- Windows `open_path` 改走 `ShellExecuteW`：路径里的 `&` `^` `(` 不再被 `cmd /C start` 当成命令分隔符。
- Linux「打开所在文件夹」现在真的打开文件夹（xdg-open 无「选中」语义，传文件会拿默认应用打开文件）；`xdg-open` 按 PATH 解析，不写死 `/usr/bin`。
- Linux 托盘创建失败（GNOME 无 appindicator 宿主、精简发行版）不再把 setup 拖垮导致应用起不来，改为记错误台账继续运行。

四、**平台链路（继承 beta 线）**：Tauri 2.12.7 全家升级；macOS 关掉 WKWebView 遮挡检测并保留帧停 nudge；Windows 保留无边框窗口热区灭活、原子 `SetWindowPos`、非模态拖动；双窗 delta 转发按流数二次缩放。

**Linux 说明**：本版发行物仍是 Windows + macOS（x64），Linux 只过了 CI 的 `cargo check` / `cargo test` 与前端测试，没有安装包，也没有 updater 条目。

## v4.11.5-beta

**双窗冻结取证包（Windows 真机用）**

这一版只动取证面，不改运行时行为：一次带全三条线的构建，让「双窗到底堵在哪」可以判。

一、**主线程忙时分桶（M1 计量）**：新增 `thread_time` 行，每 10s 一条——定时器滞后采样出主线程忙时（基准自校准，后台/最小化窗口的节流不计入），再按能夹住的同步段（markdown 流式渲染、快照构建）扣减，残余记作 **M1 上界**；滞后 ≥250ms 时另落一条 `thread_stall`。只在 beta 包或 `?thread_time=1` 下运行，正式包不写。

二、**判读口径**（与已有心跳、delta_stats 三条线对齐）：冻结期间 `thread_time` 每 10s 照常落行且 `beats≈100` = JS 活着，堵在原生侧（再用 `delta_stats.avgMs` 分 M2/M3）；`thread_time` 断行或 `beats` 掉到个位数 = JS 计时器自己饿死（M1 侧，Worker 才有意义）；`big_invoke` >256KB 且慢 = 快照写是洪水源。

三、**两处取证修正**：① 每次 boot 必落的一对假帧停（首拍未立基准，把 `lastFrames=-1` 当成上一拍 0 帧）已除——日志里那对 `frame_resume stalledMs:2000` 不是停过帧；② worker 探针改为按会话索引取最长会话做 checkpoint 克隆，不再一律用合成样本，Windows 的真实体量数字这次能拿到。

四、**修 `isTauriRuntime` 的缓存坑**：原来「不是 Tauri」也被缓存，bun 单进程跑整包时先跑的用例文件把 `false` 写死，后面的 UI 用例即使注入了 `__TAURI_INTERNALS__` 也读不回来（Linux CI 上 resizeZones 九例全红，本机单文件跑却全绿）。现在只缓存「是」，并留了一条子进程隔离的回归用例。

五、**文档**：把 4.11.3-beta 双窗日志的判例写进计划，并把「双窗冻结已定案 M2」降回推断——`Channel::send` 在主线程做 ExecuteScript 且要等 JS 跑完，所以「JS 忙」与「投递洪水」在心跳线上同形。

**复现清单（Windows）**：开两个窗口各跑一个流式长任务 → 等卡顿出现 → 卡住后停 30 秒以上再关窗口 → 发 `~/.pure/gui_perf.log`。重点是 `main_thread_stall` / `thread_time` / `thread_stall` / `delta_stats` / `big_invoke` 这几类行，尤其是冻结窗口那几分钟内的。

## v4.11.4-beta

**Tauri 升级到 2.12.7 全家 + 双窗主线程堵因取证**

一、Tauri 升级：`tauri 2.11.5 → 2.12.7`、`tauri-build 2.7.6`、`tauri-runtime-wry 2.12.5`、`wry 0.55.1 → 0.57.4`、`tao 0.35.3 → 0.37.3`、`webview2-com 0.39.1`、`window-vibrancy 0.8.1`；插件同步（dialog 2.8.4 / shell 2.6.0 / process 2.4.0 / single-instance 2.5.5 / updater 2.14.1），npm 侧对齐（api 2.12.5 / cli 2.12.6 / dialog 2.8.4 / process 2.4.0 / updater 2.14.1）。

二、取证：上一份 beta3 日志定案 **M2**——双窗时主线程被真堵（空闭包 3 秒都执行不了、`answered:false` 持续数分钟，不是慢而是队列灌死），且单窗口六分钟零 stall。两条薄刀点名堵因：`delta_stats` 测 `Channel::send` 自身耗时（每 10s 一行：条数/均毫秒/单条最大）；`big_invoke` 记 `save_session` 参数体积与耗时（>256KB）。两条与 `main_thread_stall` 时间轴对齐即可定案——send 变慢 = 投递是主嫌；send 正常而 big_invoke 大 = MB 级快照是主嫌。

**注意**：tao 0.35→0.37 跨大版本，macOS 原生 resize 路径（`startResizeDragging`）需真机复验；Windows 侧已不走该路径，不受影响。


## v4.11.3-beta

**双窗转发总量二次缩放（M2 下一刀）+ 取证自证（日志自带版本）**

分诊：上一份真机日志里 `save_session LINK TIMEOUT`（10 秒）证明 IPC 回执被积压堵死 = **M2 未解除**；而日志里没有 `window_count` / `main_thread_stall`——心跳线程根本不在那个包里（跑的多半仍是 4.11.1-beta），「探针行缺失」被误读成「主线程没堵」。取证本身必须先能自证。

两刀：① **取证自证**——JS boot 落 `version` 行，Rust 心跳线程首行落 `main_thread_heartbeat_started`，以后「探针缺失」两选一即判；② **M2 二次缩放**——4.10.19 的线性缩放是总量守恒（双窗仍 20 条/秒），但真机双窗仍冻，说明每条消息的主线程成本随窗口数上升（两套 WebView2 宿主竞争），守恒不够。改为按流数二次缩放：双窗时总量砍到 10 条/秒（每流 5/s、200ms 批），流式观感仍连续。

验证：`cargo check` 双平台绿、`cargo test --lib delta_batch` 绿、typecheck 绿。


## v4.11.2-beta

**主线程心跳诊断（双窗口冻结分诊专用预发布）**

beta 复验：Windows 双窗口并发对话（A 流式中「+」开 B 对话）仍冻结。现有取证只有 JS 侧 `frame_stall`，而 JS 探针同样走主线程队列——主线程被 IPC 投递堵死时它也停摆，「主线程堵（M2/M3）」与「呈现停帧（M4）」分不出来，两者的解完全不同：nudge 自愈只对 M4 有效（它的 invoke 本身也要走主线程）。

本版加 Rust 侧主线程心跳：监控线程每 500ms 向主线程投递空闭包并测队列延迟，≥500ms 落 `main_thread_stall`（每秒一行，带 `answered`）；每 5s 落 `window_count`（验证多 WebView2 宿主假设）。判读：心跳延迟秒级 + `frame_stall` = 主线程真堵；心跳毫秒级而 `frame_stall` 在 = 呈现停帧。

Windows 真机矩阵已回填（四路 worker 全通、1MB 克隆 0.7–0.8ms、408KB checkpoint 0.2–0.4ms、后台 timer maxDrift ~9.8ms）；P2-c 开工判定解除。


## v4.11.1-beta

**Windows 真机矩阵回填专用 beta（预发布）：worker 探针随包自动跑**

给 Windows 真机的预发布包：安装启动后 **boot 约 2.5 秒自动执行 worker 探针**（四路加载：asset/blob × classic/module；1MB 与 408KB checkpoint 的结构化克隆成本；后台窗口 timer 间隔），结果落 `~/.pure/gui_perf.log` 的 `worker_probe` 行并 toast 显示——为引擎 Worker 化（方案 2）回填 Windows 真机矩阵。正式包（版本号无 beta）不跑探针，行为与 4.11.0 一致。

另含 4.11.0 之后的三刀：双窗口并发卡死的转发自适应合批与 occlusion 平台闸（v4.10.19）、Windows 呈现冻结自愈（HWND 尺寸抖动 nudge，v4.10.18 对称落地）、文档修订判据与打捞 CLI。

**取证清单（复现双窗口卡死时收集）**：① 任务管理器 → 详细信息 → `pure.exe` 状态列（是否「未响应」）与 `msedgewebview2` 各进程 CPU；② `~/.pure/gui_perf.log` 尾部的 `frame_stall` / `frame_nudge` / `worker_probe` 行；③ 等待 60 秒观察是否自愈。数据发回后回填方案 2 的 §3.8 双平台矩阵。


## v4.11.0

**引擎 Worker 化 P0/P1：卡死取证、会话恢复与日志增量、chat_stream journal**

P0 取证：新增 `check:worker` 静态依赖闸门（引擎图 108 模块、0 静态阻断）；wasm 基准 URI 可注入；macOS 探针实测 asset/blob × classic/module 四路全通（加载 3–99ms，1MB 克隆 1.1–2.4ms，408KB checkpoint 0.75–1.25ms）。`save_session` 冻结探针判定主线程冻结时写请求要等解冻才到达 Rust——是**丢写**而非只丢回执，因此 Rust `chat_stream` 增加 `journalSessionId`，在 Rust 侧把文本增量落到 `turn.journal.jsonl`（8MB 上限，只用于崩溃打捞）。

P1 数据安全：会话恢复读 1MB 日志尾并按 `foldedThrough` 合并；检查点按游标写 `turn_messages` + `transcript_delta`（有界、图片有 path 不带 base64），回合落定复用游标不重复；恢复后推进水位，连续恢复不再重复追加。

P2：`EngineHost` 驱动面抽壳 + Worker 协议纯核（seq 缺口 resync、重放幂等、preview 背压）。P2-c–P4（Worker 宿主、三条桥、租约、全量切换）**未开工**：M1 占比与 Windows 真机数据未齐，按计划停止条件不切默认引擎。

验证：`bunx tsc --noEmit`、相关 `bun test`、`bun run lint:conventions`、`bun run check:worker`、`cargo check --lib`、`cargo test turn_journal_tests` 绿；macOS 探针真机跑过，Windows 列待真机。

## v4.10.19

**Windows 双窗口并发对话双卡死：转发自适应合批 + occlusion 重试平台闸**

真机判例（2026-11-27）：窗口 A 流式中经「+」开窗口 B 开始对话，两窗全冻。日志判读：`save_session LINK TIMEOUT` ×4 连发（invoke 10s 级堵死）+ `occlusion_retry` ×8 全败。机制：宿主主线程是所有窗口所有 ExecuteScript 的串行瓶颈，双窗口各 50ms 批 = 40 条/秒跨进程注入，饱和后 save_session 排队 10s+，双窗帧全停。单窗口一条流（20 条/秒）扛得住——与「单窗口无此问题」吻合。

两刀：**活跃流自适应合批**——`ACTIVE_DELTA_STREAMS` 原子计数（chat_stream 入口 +1 / RAII 出口 -1），delta flush 闸按流数缩放（双窗 100ms、三窗 150ms），转发总量守恒，主线程不再随窗口数线性挨打。**occlusion 重试平台闸**——该开关 macOS 专属（非 macOS 恒 false），Windows 上重试一个不存在的开关纯噪声，非 macOS 一次即停。

验证：`cargo check` 双平台（含 Windows target）绿；typecheck 绿。


## v4.10.18

**Windows 呈现冻结自愈对称落地：HWND 尺寸抖动强制 WebView2 重排重合成**

`webview_frame_nudge` 此前非 macOS 返回 false——Windows 上呈现冻结（`frame_stall frames=0`，进程全活全空闲的「卡死」形态）没有兜底唤醒。Windows 分支：对窗口 HWND 做一次宽度抖动（+1px 来回）——wry 在 WM_SIZE 里 put_Bounds，WebView2 被迫重排+重合成，自家平台的强制唤醒路径；`run_on_main_thread` 执行（跨线程 SetWindowPos 会把命令线程吊在 SendMessage 上）。

背景：Windows 双窗口并发对话双卡死的新案取证中，先落对称自愈兜底；根因刀等现场取证（任务管理器进程状态 + `gui_perf.log` 的 frame_stall 行）。


## v4.10.17

4.10.16 二次复测仍失败（判据 fragment 在场验证过，模型仍整篇重写 7,782→2,846）——挖到**结构性根因**：`writeFeedback` 实例按 run 存活，文档「生成」与「修订」几乎总是分处两个 run（用户看到结果后才提修订），修订 run 的新实例把写入记成「首次」，重写提示**结构性不触发**。`getWriteFeedbackWatch()` 单例：路径维度记账跨 run 累积，同一路径反复整写跨 run 依然触发「from scratch again」提示（工具结果紧贴决策，比 system 判据硬），缩小型重写带 shrink 措辞；`reset()` 保留给新会话/换工作区。engine 两个用例显式 reset 做测试隔离。


## v4.10.16

**文档修订判据：修订请求在回合开场就给出「逐节编辑」的形态**

4.10.15 复测如实记录：生成设计文档后说「简化设计文档」，pure 仍整篇重写（4,220 → 2,201 字符），静默删掉整个接口子节（3.1–3.5）。机制核查表明工具描述引导与重写后的提示都送到了，缺的是**决策点（动手前）的判据**——模型把「简化」理解成「逐段改写文字」，整篇重发比逐节编辑便宜，顺手丢掉了可见性。

`detectDocumentRevision` 闸门 + `DOCUMENT_REVISION_PROMPT`：文档修订请求（简化/精简/缩短/删减/改写 + 文档/说明/报告/README/md）的回合开场就讲清形态——先重读目标文件（上下文里的正文可能已漂移、`edit_file` 需要精确 oldString），逐节 `edit_file` 删/缩、未改动章节逐字节保持（让 diff 显示改了什么），只有大部分章节真变才整篇重发且保留事实不得静默丢节，改完一次范围读验证。

验证：typecheck 绿；闸门 5 例（含真机原话「文档太复杂了，简化设计文档。」）与装配 2 例绿。


## v4.10.15

**文档修订不再静默整篇重写：重写反馈解耦 6k 早退；工具描述补删减形态**

真机判例：生成设计文档后说「文档太复杂了，简化设计文档」，pure 整篇重写而非编辑。机制核查：整份重写硬闸只拦「改动 ≤25% 的局部编辑」，删改过半的简化按设计放行（这是对的——重写大部分内容时整篇发送确实比几十次 edit 便宜）；真 bug 在 `writeFeedback` 的重写提示被挂在 6k 早退之后：**1.2k–6k 的中等文档（设计文档/说明页的典型体量）重写时，模型一条成本信号都收不到**，`REWRITE_MIN_CHARS`（1.2k）这个阈值形同虚设。

两刀：**重写反馈与 6k 早退解耦**——只看「文件里已有内容」（累计 ≥1.2k）与本次体量（≥1.2k，防几百字符补丁误判），缩小型重写额外点明「逐节删除可保住未改动部分原文」；给事实与可选动作，不替模型裁决。**`write_file` 描述补文档修订的具体形态**——修订请求是删改集合，逐节用 `edit_file` 删除、未改动文字逐字节保持，让读者看得见改了什么；只有重写大部分章节的结构性重构才整篇重发。这是决策点上的常驻判据。

验证：typecheck 绿；writeFeedback 13 例绿（新增中等文档重写 2 例）；shared 全量 1545 例绿。


## v4.10.14

**工具/子代理报错治理三刀：URL 清洗、诊断分道、台账写原子化**

真机复验盘点 pure 测试会话的报错，把「总有子 agent、工具执行报错」拆成三类：**任务固有试错**（npm 半途超时、无 key 401 探测、端点不可达——agent 从中恢复继续，不是故障）、**环境差异**（Windows PowerShell 语法、国内线路）、**pure 自身机制 bug**（要修的）。本轮修掉三类机制 bug：

1. **open 链接失败**（`Launcher "http://127.0.0.1:5188（当前"`）：模型生成的 URL 带中文尾注，open 把整串当 URL。`resolvePathForOpen` 对 http(s) 链接截断到第一个非法 URL 字符（空白/全角标点/CJK），ASCII 半角括号视为合法保留。
2. **错误台账 JSON 损坏**（字段名截断成 `"sourcind"`）：append 旧实现把 line 与换行分两次 write，多命令并发调 `gui_error_log`/`gui_perf_log` 时行交错。行+换行拼一次 `write_all`（append 单次 syscall 原子）+ 进程内锁。
3. **诊断与错误混排**（ctx-shape 门禁取证 14 条进错误台账，毁对账信噪比）：`setGuiDiagnosticSink` 目标从错误台账改走 `gui_perf.log`。

另两类不修、如实记录：Spread TypeError / `t.steps` undefined 三条是旧 bundle 时代的运行时错误（stack 指向旧 minified hash），新版本观察；`save_session LINK TIMEOUT` 与呈现冻结同源，4.10.13 自愈后观察缓解。

验证：typecheck、`cargo check` 绿；pathLink 24 例绿（新增 URL 清洗 3 例：CJK 尾注截断、半角括号保留、非 URL 不动）。



## v4.10.13

**呈现冻结自愈：WKWebView 停帧不再需要强杀重启**

真机挂死案（本机 4.10.12）完整取证定案：流式长任务中「渲染内容不见了 → 整机无响应」——四进程（宿主/渲染/GPU/网络）**全活全空闲**、AX 可读完整 DOM、JS 可跑（watchdog 在落日志）、CPU 全零——**不是死锁不是过载，是 WKWebView 呈现管线冻结**：rAF/BeginFrame 停了（`frame_stall frames=0` 长达 368 秒），画面冻在旧帧，事件链看似死实则活。触发面：boot 时 occlusion 禁用补丁 `applied:false`（WKWebView 视图尚浅，递归找不到响应 selector 的层，禁用没打上）→ 窗口被覆盖触发 render suspension 且不自动恢复。

两刀：**occlusion 补丁指数重试**（boot 失败后 2s/8s/20s/45s 重试直至真正打上，每次落 `occlusion_retry` 行）——治本，补丁在位则挂起不触发。**呈现冻结自愈**（frameWatchdog 升级）：帧停超 12s 自动发原生 `webview_frame_nudge`（对 NSView 强制重布局重绘制，强制重合成的已知唤醒法），15s 节流、连发 3 次无效落 `frame_nudge_exhausted` 升级信号——把「冻结需强杀重启」降级为「十几秒自动唤醒」。nudge 决策抽纯函数（`shouldNudge`，不看 mut：mut>0 且 frames=0 的「更新了却不画」恰是最强断链信号）。

验证：typecheck 绿；`cargo check` 绿；nudge 决策 6 例绿；transcriptProjection 26 例绿。

## v4.10.12

**分析/调研类任务方法论判据：pure vs Claude 行为对拍的落地刀**

真机判例：同题「分析三方软件 Freebuff，找到隐藏的免费模型 API」——Claude 的行为序列是「启动应用看形态 → 识别技术栈（Electron → app.asar 可解包可 grep）→ 解包定位端点 → 识别本质（codebuff 桌面壳）→ 官方通道优先（api-key 页/开源仓库/官方 CLI）→ 凭证边界自觉」；pure 则绕道文件系统乱翻。差距不在工具面（execute_command 全盘可用），在**方法论没有判据承载**：workflow 五条全是编码语境，分析/调研/逆向类任务零引导；模型知识面也补不了这条路径（不认识 codebuff 生态就不会有「识别出 codebuff → 找官方通道」的跳跃）。

`detectInvestigationTask` 闸门 + `INVESTIGATION_PROMPT`：启动应用看形态先于翻文件、按技术栈选工具、双线数据源（安装目录 + 用户数据目录）、端点目标先找官方通道、内部凭证提取不做（服务条款边界，指向官方路径）。判据答「怎么分析」，闸门管何时在场——与模拟数据判据同形态。

验证：freebuff 任务原话命中闸门、编码任务不命中；typecheck 与 promptLayers/PromptAssembler 共 118 例绿。


## v4.10.11

**项目未完成的会话历史拉起不再显示产物卡（用户定案：产物卡必须项目结束才显示）**

实时层本有闸——回合 completion 带 `interrupted` 标志时，产物卡的渲染与持久化都会被拦住。洞在回放投影：`entry.artifacts` 为空时从工具执行记录无条件兜底重建卡片，连「transcript 以 tool result 结尾的中断会话」也专门重建（旧注释称卡片不能静默丢）——被暂停的回合 persist 走中间态（不持久化 artifacts），兜底却从工具记录把卡片原样重建回来，于是「实时不显示、历史拉起反而出现」。回放语义收敛为：**产物卡只认显式持久化的 artifacts**（实时侧 `deliveredThisTurn` 的产物，=「该回合通过交付判定」的唯一可靠记录）。模型自报的「## 产物已就绪」markers 改为回合级攒存，flush 时按回合级交付判定统一并入——未完成回合的中间态文本（可能已自报「已就绪」）不可信，不显示。后台会话投影同语义处理，三处兜底与死数据流一并清除。已存在的旧会话里若有过往误持久化的卡片，本版起按新语义自然不再重建。

验证：typecheck、`lint:conventions` 绿；transcriptProjection 26 例（旧「中断会话发卡」用例翻转为新语义 + 新增 markers 抑制用例）、transcript 相关面 31 例全绿。

## v4.10.10

**追掉残余微卡：工具预览流挂拖动感知；按下瞬间预先断粮**

4.10.9 复验挂死已根治（微卡、快速缓解），这一版把两个残余候选源也收掉。**工具预览流挂拖动感知**：`tool_call_delta` 预览是纯锦上添花（工具卡的活预览，工具调用本体走命令返回值），拖动 hold 期直接 skip——不为它把渲染管线叫醒；skip 时刷新节拍，窗口外不瞬间连发。**pointerdown 预先断粮**：新增 `set_resize_drag_active` 命令，前端按下瞬间就拉长 delta 闸，不等第一帧几何 invoke（那要先过 3 次只读 IPC + 越阈值 move）——按下前的最后一批在途 delta 不再撞链；松手信号不清零，hold 窗口按最后活动时间自然过期，积压消化期继续被盖住。两个判定源统一进 `resize_feed_holding()`，delta 转发与工具预览闸共用。

验证：`cargo test --lib` 绿；`x86_64-pc-windows-gnu` 交叉 check（--tests）绿；typecheck 与 resizeZones 16 例绿。微卡是否归零以 Windows 真机复验为准。

## v4.10.9

**Windows 拖动挂起第二刀：流式中拖窗口时喂食全停（渲染管线完全静止）；取证升级为队列/执行分段测量**

一、4.10.8 复验仍卡，但用户观察拼上最后一块：「松手后 UI 还在滞后地继续拖动」——主线程队列积压的直接目击。模型闭环：流式中每帧 invoke 的 resize 闭包进主线程队列，执行 SetWindowPos 时 WebView2 的 bounds 变更同步链要等浏览器进程应答，而浏览器进程正消化流式内容更新（4.10.8 的 400ms 批仍在活动），应答秒级延迟 → 主线程挂几秒（停泵 = 窗口「无响应」标记）→ 恢复后逐个执行积压闭包 = 窗口滞后地继续动。此前全部观察一次解释：JS 活（gate 行落盘，invoke 慢但通）、渲染进程收不到 bounds（`dom:0`）、每次拖动只落地一帧（`native:1`）、无巨 DOM 也复现（应答延迟来自流式管线在动，与文档大小无关）。

二、**喂食全停**：拖动窗口（含停手后 3 秒，覆盖积压消化期）内，delta 转发的时间腿永不触发、字节腿放大到 512KB（只防 OOM）——拖动期渲染管线**完全静止**，主线程的 SetWindowPos 同步链不再与内容更新撞车。窗口外恢复 16KB/50ms，积压由既有机制自然消化。合批只延迟不清内容，零丢失。

三、**取证升级**：修正 4.10.8 探针的结构性盲区——`run_on_main_thread` 是异步投递，命令函数立即返回、监控原子归零，真正执行的闭包时段从来不在监控窗口内（所以 4.10.8 从未落过 `resize_stuck`）。换成 queued/exec 双原子分段测量：**到达→执行之间 = 主线程队列深度**（滞后执行的直接测量），**闭包内 = SetWindowPos 执行时长**。下次卡死，`resize_queue_stuck` / `resize_exec_stuck` 两类行直接判案——队列堵还是执行挂，二选一有坐标，不再隔空推演。

验证：`cargo test --lib` 绿（delta 双闸新用例：hold 期时间腿不触发、512KB OOM 防线仍在）；`x86_64-pc-windows-gnu` 交叉 check（--tests）绿。Windows 真机复验挂账。

## v4.10.8

**Windows 流式中拖动缩放挂起收口：拖动感知喂食降频；应用学会在挂死时给自己写尸检报告**

一、真机判据补全，真凶锁定。4.10.7 复验两分支：非流式拖动完全健康（非模态路径成立），流式中拖动缩放 100% 卡死——且是**挂起不是饱和**：全系统零 CPU 占用、无巨 DOM（一句话的回复）也复现、缩放闸门取证正常（dom/native 都到、`consulted:true`）。三个「显然嫌疑人」（闸门失效 / JS 流式渲染饱和 / 巨 DOM 重排）全被证据洗清。结构性真凶：4.10.5 的缩放闸门只闸得住 JS 侧的活，闸不住 Rust→JS 每 50ms 一条的 delta 喂食——渲染进程队列永不空，非模态拖动的 `SetWindowPos→put_Bounds` 同步链的应答排在后面饿死，宿主主线程停泵，窗口「未响应」，所有 invoke 断（`save_session` 10 秒超时是同一死法的轻症）。挂起而非饱和，正是 4.10.5/4.10.6 两刀都打不中的原因。

二、对策三件。**拖动感知喂食降频**：`resize_window_nonmodal` 被调用 = 拖动进行中（Rust 侧原子时间戳），delta flush 时间闸从 50ms 拉长到 400ms（含停手后 1.5 秒窗口），给渲染进程留出排空同步链应答的窗口；合批只延迟不清内容，零丢失——v4.6.1「打字优先」的同构推广：操作优先于展示。**Windows 原子 SetWindowPos**：位置+尺寸一次落地（`run_on_main_thread`，`GetDpiForWindow` 按窗口当前 DPI 实时换算），主线程消息轮次减半。**JS 侧同步降帧**：非模态拖帧按帧计数节流到 15fps，指针停住时断链零 invoke。前端不再依赖 60fps 拖拽——resize 不需要那个帧率，撞链频率才是生死线。

三、挂起态自取证。新增监控线程每 500ms 巡检：主线程在 resize 命令内逗留超 2 秒即落 `resize_stuck` 行（每秒一条），恢复时落 `resize_unstuck`——挂死时主线程写不了自己的尸检报告，监控线程替它写。下次再卡，`gui_perf.log` 直接量出「卡在命令内多久、是否恢复」，不再需要用户口述复现条件。

验证：`cargo test --lib` 绿（含拖动感知闸新用例）；`x86_64-pc-windows-gnu` 交叉 check（--tests）绿；typecheck 与 resizeZones 16 例绿。Windows 真机复验挂账：流式中拖动缩放（一句话回复即可），若仍卡，`resize_stuck` 行直接给挂起时长与恢复性。

## v4.10.7

**Windows 流式中拖窗口不再卡死（resize 弃模态循环改非模态）；页面交付底线自检与模拟数据判据随写随附**

一、Windows 流式回复中拖动窗口导致的整机卡死根治。自绘边缘热区此前调用的 `startResizeDragging`，底层是 tao 的 `PostMessageW(WM_NCLBUTTONDOWN)`——自绘只是换了个入口钻进 DefWindowProc 的模态 sizing 循环，3px 阈值只挡「投递后等不到抬起」的连点，真拖拽照样进；流式期间主线程被 IPC 洪水与重布局压饱和，循环里的输入处理被饿死，表现就是「尺寸不再变化、输入全吞」（11-24 真机复验 4.10.6 仍卡死）。现在 Windows 走非模态路径：pointerdown 用 setPointerCapture 抓住指针，rAF 合帧按屏幕坐标算几何，每帧一次 IPC 把完整逻辑几何交给新增 Rust 命令 `resize_window_nonmodal` 直接 `set_position`+`set_size`（主线程事件队列 FIFO，先 position 后 size 顺序有保证；顺带不给前端开 `core:window` 的 set-size/set-position 授权面）。收尾五路全幂等（pointerup/pointercancel/blur/buttons=0/lostpointercapture）。macOS 没有这条循环，维持原生路径。最小尺寸在前端夹持——tao 的 minmax 只在模态循环消费，程序化 SetWindowPos 不受它管，前端是唯一闸，测试把它与 tauri.conf.json 锁在一起。顺带修掉 `isWindowsPlatform` 判据地雷：`/Win/i` 会把 "Darwin" 判成 Windows（happy-dom 测试环境实锤，生产 mac 靠 MacIntel 侥幸不中），收紧为显式 Windows/Win32/Win64。

二、pure vs Claude 三案对拍（个人主页/登录页/网络监控大屏，各自产品原生形态裸跑）暴露的差距落地为两机制。**页面底线自检**（`pageBaselineCheck`）：HTML/CSS 写入时机械检查交互页 aria 标注、outline 抹掉无 `:focus-visible` 替代、动效无 prefers-reduced-motion 降级、同规则块 color+background 对比度（WCAG，<3:1 硬 / <4.5:1 软，解一层 var 引用；渐变/低透明/不成对一律跳过）——发现附加在 write_file 返回体，GUI/CLI 双端接线；感知非闸门，修不修由模型裁决。判据「宁缺勿滥」是这条通道的生命线：误报会教会模型忽略整个通道。对拍里 pure 大屏交付 aria 归零（T2 尚有 17 处）正是「任务一大、底线就滑、靠模型自觉记不住」的证据。**模拟数据物理语义判据**（`SIMULATED_DATA_PROMPT` 随 `detectSimulationRequest` 闸门）：监控大屏/仪表盘/mock 数据类请求才随附「均值回归+慢周期+突发衰减、状态翻转联动聚合与事件流、滚动历史窗口」——对拍里 Claude 的数据引擎赢在这里，pure 是直白随机跳变；按请求闸门装配，答怎么做不答何时做。

三、对照面如实记录：真渲染验证闭环（headless Chrome 截图读回自检）、大任务速度与 token 效率、验证脚手架自造，这三样对拍里 pure 已领先，未引入。

验证：`bun run typecheck`、`bun run lint:conventions`、`bun run build:vite` 绿；resize 侧 cargo check 绿；本刀相关面 358 tests 全绿（底线自检 19、闸门/装配/双端适配器接线）。Windows 非模态 resize 与页面底线自检的 Windows 真机复验挂账。

## v4.10.6

**流式渲染期间拖动窗口不再叠加全转录布局；缩放闸门自带真机取证**

一、拖窗口时重活整段停掉。11-20 把每条 resize/RO 回调各自合帧到一帧一次，但拖动时仍有六条回调与流式渲染交替读写布局：composer 量高、大纲尺子、窗口键 IPC、泊车占位重测、图表 refit、流式 markdown 渲染，每条都触发一次全转录强制布局。新增全局缩放闸门（`windowResizeGate.ts`）：从第一条 resize 到最后一条之间 `isWindowResizing()` 恒为真，重活整段挂起，停手 220ms 后统一补一次——补的是最终宽度，中间值本来没有意义。挂起的是流式 markdown 渲染、大纲尺子的 ResizeObserver 与 MutationObserver 刷新、钉底 `scrollTop` 写入、泊车组逐帧重测、composer `offsetHeight` 量高（顺带把同拍里的读/写顺序调成先读后写）。

二、闸门自带取证。真机压测发现一次拖动里 DOM `resize` 只到 1–4 条——原生 sizing 循环期间 WebKit 把事件压掉了，此前没有任何日志能证明闸门当时是否真的把重活停掉。现在每次拖动结束落一行 `resize_gate`：dom/native 各多少条、持续多久、有没有热点真的来问过闸。下次卡死能直接分开「闸没装上 / 没被问过」与「闸生效了但仍然卡」。同时接入 Tauri `onResized`：实测它给出的条数与 DOM 通道完全相等，保留只为兜住 DOM 事件被整段吞掉的情形（Windows 模态 sizing 的 11-09 判例即此类）。

三、未验证的部分如实说明。用 `cliclick` 做真实鼠标拖拽（右边缘每 14ms 移 5px，接近 60Hz），在流式输出期间连拖十几轮：帧停摆 0 次、AX 查询 0 失败、拖动中 AX 往返 p50 687–755ms（空闲基线 478ms）、回合全部正常收尾。但未修复版本在同一脚本下几乎一模一样（p50 713ms、零失败、零停摆），说明这套合成压测没有命中用户报告的长转录场景——测试会话只有 1–3 轮，没有折叠组和几百个刻度点。因此本次不能宣称「已修复用户报告的卡死」，只能宣称「拖窗口期间的重活确实被停掉了，并且留下了可判读的取证」。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；相关面 54 pass / 0 fail（闸门双通道、settle 续期、一次性订阅、既有接线锁）。真机三组拖动压测见上。

## v4.10.5

**大写入正文不再每轮重发；已有文件只改一小段时，整份写入会被挡下并逼回 edit_file**

一、写入正文进的是 assistant 的 `write_file` 工具调用参数，而 L1 微压缩此前只清工具结果正文——那段 1.2 万字符的 `content` 于是原样留在转录里，后面每一轮都要重新发给模型。这正是「正在消化 write_file 的结果（1.2 万字符）」等待卡的成本来源。现在 L1b 会把过期正文换成保留 path 的合法 JSON 占位符（提示从磁盘读取），最近一段不动。触发条件与窗口压力解耦：实测 4×12k 写入约 1.6 万 token，32k 窗口的 85% 触发线 2.7 万永远到不了，只按预算判断会让这条优化完全不发生；因此「正文过期」独立成为触发器，清完即止。真机连写 4 个大文件时回收 9314 / 10320 / 8942 est-token，零消息驱逐，工具配对完整。

二、整份重写既有硬闸补上另一侧。原有的「未读先写」门只挡没读过的文件，模型传 `overwrite:true` 即可绕过，然后照样把几乎一样的全文重发一遍。现在 GUI 与 CLI 两处适配器在拿到撤销快照里的磁盘旧内容后比对公共首尾：改动不超过全文 25% 视为局部编辑，拒绝整份 `write_file`，错误里直接指向 `edit_file`（或 `append:true`）；真正整体重写、新建文件和追加照常放行，子代理共用同一判据。真机判据：250 行文件只改首行（45 字符 / 0.37%）被拒，模型改用 `edit_file` 后完成，日志只留一条 `op:"edit"`。

期间抓出并修掉一个边界 bug：Rust `read_file` 会 trim 掉旧内容末尾换行，而模型写入通常带尾换行，首尾同时失配会把 45 字符的改动误判为「改动 99.97%」的整体重写而放行。比较前统一归一末尾空白，并补了回归测试。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；相关面 88 pass / 2 skip / 0 fail（正文压缩触发条件、判据边界、两处适配器接线）。全量 `bun test` 仍有 12 个与本改动无关的 5 秒超时失败，单独重跑对应文件全过。

## v4.10.4

**一次性 CLI 的七条真机缺陷收口：项目自证命令可执行、浏览器会话不再吊住进程、写入与风险提示落到决策点**

一、非交互模式有了可执行的验证通道。`-p` / 管道 stdin 没有 TTY，命令类操作按规则永不自动批准，修复类任务只能「手算」——模型的结论没被任何一次真实执行验证过，还会把手算当成交付证据。现在项目自己的验收入口（test / typecheck / build / lint / check，含 `node --test`）在非交互会话里按本次运行的授权执行，管道写法（`npm test 2>&1 | tail -30`）同样放行；边界与交付闸一致：第一段必须是自证命令，后段只允许另一条自证或只读过滤器，写盘重定向、`rm`/`mv`/`cp`、`git push`、安装类一律不授权。真机复跑：`npm run test 2>&1 | tail -30` → ✓ 508ms，答复里的「4/4、exitCode 0」来自真实退出码。

二、用过 browser 的一次性会话不再挂住。浏览器会话是「每进程一份、空闲 5 分钟关闭」，CDP websocket 在 Chrome 退出前一直占着事件循环，一次性模式答完还要挂几分钟（实测 260s、170s 均未退出）。现在一次性路径收尾时显式 `shutdownBrowserSession()`：等 `Browser.close` 真的发出去再关 ws。真机复跑：56.5s 正常退出。

三、开工前的能力边界讲清出口。envFacts 从「命令全拒」改成「项目自证已授权、其余仍拒」，并把「有测试就跑，别手算」「没有验收入口时只改断言或需求点到的东西」写成事实；实测拒绝次数从 3 次（两个通道试探）降到 1 次。

四、只改一处仍整写的事实送到模型眼前。`write_file` 覆盖本会话读过的已有文件时，结果尾部明说这是一次整份重写，下一次定向改动用 `edit_file`（只给事实，不拦，重写仍有正当场景）。

五、空工作区不再按「危险改动」开场。任务级「删除」在空工作区里指的是待写的功能，不是磁盘上的既有对象：风险条与「先只读探查」都不再出现，操作级毁灭词不受影响；CLI 一次性路径先探一次 profile 并复用。

未奏效：给工作流提示加的「按需求名逐项验证、一个行为一条证据」没有改变自证广度（19 次 browser / 24 turn / 87.9s，修复前 18/22/81.5s），留在账上。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；相关面 410 pass / 4 skip / 0 fail（新增非交互授权边界、空工作区文案、写入提示、`node --test` 识别共 14 例）。真机三跑：bug 修复 18.9s 且真实测试绿、浏览器任务 56.5s 退出、空目录建页 113.9s 退出且产物 13,680 字节。

## v4.10.3

**坏下载物不再被当图片打死整轮；非交互模式不再必然判「不交付」；并行 worker 与主线不再共写同一个文件**

一、图片按签名判，不按扩展名判。大屏 A/B 里下载失败的错误页被原样存成 `oss.png`（395 字节 XML），`read_file` 按扩展名当图片附进请求，端点回 400 image format 直接终止整轮；案头还把这条 400 报成「服务拒绝了你的 API key」——错误体尾部 Request id 里的 `403` 被裸子串匹配当成了状态码。现在判据是文件头签名（TS `sniffImageMime` / Rust `detect_image_mime`），签名不认识就按文本读，错误体本身往往就写着为什么没下到；归因把 401/403 收紧到独立 token，并新增 `image` 失败类与专门止损文案（不是 key、也不是上下文长度，重发同一张图不会变）。

二、非交互模式先讲清能力边界。stdin 非 TTY 时把「命令通道与交付闸都拿不到确认」写进开工前的 envFacts——实测探测次数从连环试错降到一次；`PURE_USAGE_REPORT=1` 另打印本回合聚合用量（端点不报 usage 时按转写估算，实测每轮固定重发约 1.2 万 token）。

三、交付闸有了可执行的确认路径。闸自己发起的验证命令带 `ToolCall.hostAuthorized` 宿主戳（只从模型的 name/arguments 重建，模型伪造不了），权限层只对这类调用跳过确认，模型回合里发的命令照旧过闸；CLI 打印一行 🔐 说明授权范围。顺带修掉三条让闸必然判不过的前置缺陷：闸前重新 `discoverWorkspace`（回合开始前的 profile 看不见本回合刚建的项目）、清单读取关掉行号 gutter、`test/` 这类约定目录本身就算可发现的测试入口。

四、写入反馈落到决策点。拆分阈值从 ~5k 抬到接近真实输出上限（~24k）——把 12k 的文件切成三次，每次都是一整轮模型往返；首次大写入与同路径重写的体量随工具结果送回，并行提醒的回合账从 GUI 事件流与 CLI 包装收口到引擎一份。

五、文件级写所有权。并行委派时主线程与 worker 先后写同一路径，会落盘成两套内部约定拼接的残片。现在每条路径记住最后写它的人：同一个执行者反复写零摩擦；换人必须先读过对方写下的那一版，盲写拒绝、读过再覆盖允许并明说接管；append 只对「自己上一版」成立。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；`delivery` / `projectQualityGate` / `PermissionFlow` / `ToolExecutionCoordinator` 与 CLI 权限面 130 例全过（2 skip 为 Windows 专项）；图片签名改动 `cargo check` 通过。真机：坏图片定点复现不再打死整轮；非交互跑交付闸得到 `✅ 项目允许交付`（13.976s）。同题 A/B 读数见 `docs/evals/pure-vs-freebuff-bigscreen-2026-11-23.md`：修复后能交付，但 900s 仍未收尾，收尾纪律与并行共写之外的膨胀仍在账上。

## v4.10.2

**编码回合不再走弯路：读到的有行号、改完有 diff、验证命令由项目自己给出，检索入口只剩一个**

说明：本版是编码/项目构建效率改造（清单见 `docs/coding-efficiency-plan-2026-11.md`）。beta 期的真机采样已完成，读数见文末。

一、动手面补信息。`read_file` 在模型面向的路径上带 `N→` 行号 gutter，`edit_file` 回显改动的 hunk，`write_file` 在目标已存在且本会话没读过时要求先读——按错行、改错处、覆盖未读文件这三类返工从源头削减。gutter 只在整块每个非空行都带前缀时才剥离，撤销快照与预览拿到的仍是原始正文。

二、验证入口机械化。首轮读一次根目录清单，按 `package.json` / `pyproject.toml` / `Cargo.toml` / `go.mod` / `Makefile` 取项目自己声明的命令（包管理器由 lockfile 判定），注入 envFacts；识别不到就什么都不注入，绝不拼一条猜出来的命令。

三、探索面收口。`code_searcher` 成为唯一内容检索入口，`find_files` 退回文档主题定位，`search_files` 退成隐藏工具（执行面保留兼容）；未知工具的错误改成指向 `discover_tools` 的恢复路径，不再列一份混着隐藏工具的可用清单。`git_status` / `git_diff` / `git_commit` 回常驻，提交前不再先白付一轮发现。

四、并行委派按规模触发。完整的委派指令只在任务规模命中时注入，单文件信号一票否决；常驻只留一句范围提示，小任务不再为多文件场景预付首轮开销。

五、绿信号只认退出码由验收本身决定的命令。beta 真机案例撞上假绿：`npm run test 2>&1 | tail -30` 输出明确 1 fail，管道却把退出码换成 `tail` 的 0，收束提醒在红测试上触发。现在只认「整条命令的最后一段就是项目验收」；管道、`; echo "EXIT=$?"`、`|| true` 这类把退出码换走的形式都不算确定性证据。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；新增 `verificationEntry`、`lineGutter` 用例，相关面 512 pass / 2 skip，CLI 侧 42 pass；`cargo test --lib` 326 pass / 1 ignored；`stopAtGreen` 10 例。真机采样（结算样本，单文件 bug，火山引擎）：两轮 15.0s / 13.2s，各 1 次编辑、0 次委派、编辑后零重读；`<project_verification>` 命中并让模型直接跑 `npm run test`；行号 gutter 与 edit hunk 均出现在结果里。`code_searcher` 的检索收益在 6 文件小仓库里无检索需求，未采到读数。

## v4.10.1

**撤回 4.11.0，并把真机复验暴露的四个问题收口：验收绿后真的会收手、预算耗尽不再伪装成端点故障、外部工具不再被标签截胡、macOS 画面冻结有了预防与取证**

说明：v4.11.0 的发布已撤回，其内容并入本版；本版同时包含 4.11.0 之后的三刀与两处 UI 修复。

一、验收绿后收束。`stopAtGreen` 认 `node scripts/verify.mjs` / `bun scripts/verify.ts` / `npx tsx scripts/e2e.ts` / `node --test` 这类自建验收；切命令前剥掉 heredoc 正文，`/tmp` 等临时目录的一次性 smoke 不再冒充项目验收。真机小样（单页 + 3 断言）在 `===== 3/3 通过 =====` 那一刻注入收束提醒，模型随即收手：37 秒完成、绿后零额外工具调用。此前大屏复验因 heredoc 误报消费掉一次性信号，绿后仍跑了多轮验收。

二、预算耗尽讲真话。子 agent 的 600s 硬预算到点时，最后一步只剩 1ms 流窗口，旧版重试两次并报「模型在 0s 内没有输出第一个内容块」——把预算用尽讲成了端点故障，诱导重派刚干完活的 worker。现在剩余窗口不足 5s 直接报 `time_budget_exhausted`，UI 有专门话术并说明已写文件与结果都在。

三、外部工具按所有权路由。内建 `browser` / `task_kill` 带 EXTERNAL 标签（外部可见动作的分类），曾被外部脚本执行器按标签截胡，主线程与 worker 都收到 "has no exec template"；现在执行器只接管自己真有 exec 模板的工具名。

四、macOS 画面冻结。真机出现「DOM 在更新、屏幕停在旧帧」：关掉 WKWebView 的遮挡检测（私有开关，未提供时降级空操作），并加帧停摆探针：每 2s 对比 rAF 与 DOM 变更，可见且聚焦时 rAF 连续为 0 落 `frame_stall`、恢复落 `frame_resume`，不自动重载（引擎住在渲染进程里）。

五、两处 UI 反馈。会话记录「全量删除」第一次不生效：异步列表渲染没有代际检查，删除前发起的读盘结果会把旧列表写回；现在每次渲染领号、写 DOM 前对号。LLM 模型库删除一行后仍显示一行空输入框：去掉「至少两行」的补位，真实模型一行一行渲染，空库才给一行空白入口。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；`stopAtGreen` 8 例、`AgentLoopEngine` 97 例、工具路由、`chat`、`FailurePolicy`（修正了锁旧文案的断言）全过。真机：火山引擎端点两端可用；预算文案、`occlusion applied:true`、模型行删除即时消失均已实测；全量删除为代码修复 + 代际检查，未做破坏性真机验证。

## v4.11.0

**CLI 认密钥库里的自定义 provider key；「打转」提醒按事实与指令分流；桌面 GUI 有了可复用的真机探针**

一、自定义 provider 的 key 从密钥库回退。CLI 之前只认 `config.json` 明文里的 `apiKey`，而桌面端把 key 存在 `~/.pure/secrets.json` 的 `llm.apiKey.<id>` 下：同一份配置 GUI 能跑、CLI 直接 401。现在明文缺失时回退密钥库，火山引擎这类自定义 provider 两端行为一致。

二、提醒分两类。事实类（同一个成功调用重复 N 次、连续 N 轮没有写入）照发；可重复的指令类同文 K 轮只发一次，长任务里不再逐轮刷同一句「你已经打转了」。

三、回合级无进展判据。成功重复 3 次、连续 6 轮无写入各提醒一次。真机基线（`docs/evals/turn-progress-baseline-2026-11-21.md`）显示：成功重复几乎不存在，真正常见的形态是无写入连。

四、桌面 GUI 真机探针。macOS 的 Tauri 跑在 WKWebView 里没有 CDP，探针改走辅助功能：`scripts/lib/axDump.swift` 直连 AX API 取窗口里的文字与输入框（约 100ms，替代 60s 的 AppleScript 遍历），`scripts/gui-probe.ts` 负责抢前台、清草稿、贴 prompt、回车、按 `--expect` 判「比回显多出现一次」并截图回读。用法 `bun run probe:gui --prompt "…" --expect …`。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；`probe:gui` 在打包 app 上连跑普通对话、工具调用、失败恢复与回归共 4 例（火山引擎 deepseek-v4-1-flash-261017）。本轮未在本机重打包 GUI；构建、签名与 `latest.json` 由 tag 发布流水线完成。

## v4.10.0

**大仓库先给骨架图再动手；跑通全量验证后提醒收尾；骨架图在探索气泡里可见**

一、仓库符号地图。中大型仓库里模型此前每回合都要自己 list/glob/grep 摸结构，摸不出来就绕路：现在动手类回合随上下文附一张 `<repo_map>`——一次递归清单挑出入口文件优先的候选，最多 16 个文件读 `outline` 取符号，压成「关键文件声明 + 目录骨架」，预算 3200 字符。采集走工具面（GUI 无 `node:fs`，工具面是两端唯一成立的读路径），按清单指纹 + 60 秒窗口缓存，热回合零成本；仓库不足 60 个源文件时不注入。地图头明确写它是回合开始时的扫描快照，避免模型拿它当存在性核对而否认刚写的文件。

二、验收即停。回合内首次跑通项目级验证（`bun test`、`tsc --noEmit`、`go test ./...` 这类；带测试路径的局部跑不算）时，在工具结果配平点注入一次收尾提醒。判据是确定性证据（进程 exit 0）而不是模型自述，是否还有用户真正要的交付物仍归模型裁决。`PURE_STOP_AT_GREEN=0` 可关闭。

三、探索气泡显示骨架图。地图进上下文的同一时刻追加一行状态气泡（扫了多少源文件、几个文件带符号、多少字符），点开是完整地图原文，与模型拿到的是同一份字符串。状态行账只记摘要，回放不会重铺整张图。

四、提示词收紧。既有库里先看 `outline`、改签名前查调用点，一次定向后只读要改的文件，不重读刚改过的文件、不重跑本轮已通过的检查。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；`repoMap` 12 例、`stopAtGreen` 6 例、`AgentLoopEngine` 94 例、`chat` 176 例、`cli-intent`/`worldStateRender`/`promptLayers` 62 例全过。真机 A/B（`scripts/ab-stop-at-green.ts`，300 文件 fixture，两臂各 2 次）两臂绿后回合都是 1，**本次未测出验收即停的收益**，全量读数是单失败任务上根本没有绿后巡游可收，记录见 `docs/evals/ab-stop-at-green-2026-11-21.md`。未在本机采样 GUI 或打包；构建、签名与 `latest.json` 由 tag 发布流水线完成。

## v4.9.7

**窗口拖动与侧栏开合不再每帧强制重排；工作台转场不再叠两份活跃 DOM；折叠组泊车占位跟着宽度重算**

一、窗口 resize 合帧。拖窗口时 resize 事件按帧连发：最大化态同步每事件一次 `isMaximized()` IPC 与 body class 写入，agent rail 的布局同步每事件读一次 `inputBar.offsetHeight`——两者都把强制布局和系统 resize 挤在同一帧。现在二者各自合帧到一帧一次，值没变就不写 class / 自定义属性；IPC 在飞时只记脏标记，落地后补一拍取最新值。

二、图表 refit 停手才做。echarts 实例此前给每个图表挂裸 `ResizeObserver(() => chart.resize())`，SVG renderer 下容器宽度每变一帧就重建整棵 SVG；地图与画板早已有防抖/合帧，唯独图表裸奔。改成 150ms 尾沿防抖（与地图同款），拖动期间由 CSS 拉满容器，停手后 refit 一次；销毁时清定时器并校验目标仍在册。

三、工作台渲染闸不再靠 transitionend。旧实现等滑入动画的 `transitionend` 才挂起 chat 流式渲染，整段滑入期间被覆盖的转写照常重排，转场被打断时事件还可能永不来；关闭时又立刻解除，追平那一帧正好压在滑出动画上。改成打开即挂起、关闭后等滑出走完才解除（transitionend + 定时器兜底），两份 DOM 不再同时重排，追平的那一帧落在转场之后。

四、折叠组泊车占位跟着宽度重算。`park()` 记下的 `min-height` 是旧宽度量的像素值，拖窗口/开关侧栏后窄了占位偏矮、宽了留大段空白，滚动几何抖动还会让观察器二次重入。现在宽度停手 200ms 后把泊车组逐个「临时挂载 → 量新高度 → 再泊回」，一帧一个；脱离文档的组顺手从表里摘掉，避免反复切会话时无界增长。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；受影响 UI 套件 387 例全过。全量 `bun test` 另有 10 项已知失败（9 项 Harness 用例仅在全量并行负载下超时、单跑全过；1 项 FailurePolicy 文案锁与当前提示词不一致，本次未改），与本次改动无关。未在本机采样 GUI 或打包；构建、签名与 `latest.json` 由 tag 发布流水线完成。

## v4.9.6

**委派在写第一行前就决策；首块超时先压缩再重试（子 agent 同样生效）；卡内预览的外部资源落本地缓存；滚动路径不再每帧强制重排**

一、委派拆分时点前移。多 agent 不够果断的根因不是模型不会拆，而是判断出现得太晚：体量提醒等到主线累计直写 60KB 才亮，那时通常已经连写四五个模块，剩余工作要么太少、要么已被自己的实现细节绑死。现在 `parallel_first` 与 artifact 协议都明确「先定拆分再写第一个文件」，提醒阈值降到 24KB——两三个中等模块正是还有活可拆的窗口。提醒仍只递事实，单干与否归模型裁决。

二、首块超时先压缩再重试。原样重发同一个大 payload 是确定性重败：请求与失败那次一字不差，服务端拥塞或上下文超限不会因为多等一次而消失。上下文 ≥50k token 时先做一次无摘要的激进压缩再重试，让第二次请求实质不同；小上下文不压缩，避免为概率性救援丢掉现场。子代理此前完全没有 `contextEngine`，引擎这条救援在委派分支上空转——现在只把 `compact` 压缩面接给它，窗口取子代理自己的 `maxTotalTokens`（≤100k），不接主动压缩闸。

三、网络失败给可执行阶梯。「换源或跳过」原来只是抽象建议：模型知道该绕，却不知道按什么顺序绕、绕到什么程度算够，真机表现为构建卡在一个 3D 瓦片或 CDN 资源上反复重试。分类级提示与单次失败提示统一为「换等价来源/镜像 → 内联或本地替代（占位、简化数据、离线副本）→ 跳过并继续」，并明确构建类任务里一个资源拿不到不能让整条构建停下。

四、卡内预览资源落本地缓存。```html 卡此前完全依赖运行时 CDN：离线、CDN 被墙或代理只覆盖部分路由时，瓦片/模型请求悬着，整张卡停在半加载。卡跑在 sandbox 的不透明源里，Cache Storage 与 CORS 都给不了可靠副本，所以缓存放宿主：新增 `cache_preview_asset` 按 URL 哈希落到 `~/.pure/cache/preview-assets`，sidecar 记扩展名与 mime（asset 协议按扩展名出 Content-Type），无扩展名瓦片端点靠字节嗅探补；512MB 预算最旧优先，复用瓦片缓存的代理路由，并拒绝内网/本机地址，避免模型生成的页面拿宿主当内网探针。卡内注入加载器把 `fetch` / XHR / `img.src` 的资源请求经 postMessage 交给宿主，换成已落盘的 `asset://` URL；宿主取不到时原 URL 直连一次，再失败图片落透明占位、其余交给调用方，单个资源不会拖住整页。卡片源码展示仍是原文。

五、滚动路径去重排。左栏刻度尺原来在滚动处理里每帧读 `scrollHeight`/`clientHeight` 再写滑块 `top`/`height`，读写交替等于每帧逼一次整列重排；现在盒子度量只在 refresh 时读一次并缓存，滚动只读 `scrollTop`，滑块走 `transform`，刻度重测改到停手 180ms 后一次，钉底跟直播时完全不重测。回归用例锁住「滚动帧零行盒读取、滑块不写 top、停手后才重量」。

六、Windows PowerShell 写中文不再按 ANSI 落盘。PS 5.1 的 `Set-Content`/`Add-Content`/`Out-File` 缺省按系统代码页写文件，zh-CN 机器上就是 GBK——模型用 `execute_command` 写中文，落盘字节当场就是坏码，事后教学救不回来。在 spawn 处加编码前导，把三个 cmdlet 的缺省编码兜到 UTF-8（不覆盖显式 `-Encoding`），同时治 Console 与 native 管道乱码；行文本抽成 `shared/powershellEncoding.ts` 单一源，工具入口与 user hook 共用，Rust wrapper 孪生同刀。

七、写入尺寸锚与文档对齐。简单单文件任务不走并行教学闸，`write_file` 描述是模型唯一在场的教学面；补 ~5k 字符的单次调用尺寸锚（远低于写入截断线），并挂钩分段 append、并行批次与委派 worker，`edit_file` 补「发增量不重发全文件」判据。README 版本/平台徽章与 docs 索引对齐实际发布状态（只发 macOS/Windows、三项并行档已全落）。

验证：`bun run typecheck`、`bun run lint:conventions` 绿；Rust `cargo check` 与 4 个预览缓存用例通过；受影响 TS 套件 335 例（引擎/委派/提示/网络/预览）与 UI 240 例（markdown/toolRow）全过。未在本机跑全量 `bun test` 与 GUI 打包；构建、签名与 `latest.json` 由 tag 发布流水线完成。

## v4.9.5

**对话左栏大纲刻度尺；子 agent 工作台改滑入覆盖层，切换不再重排整条转写**

一、对话左栏大纲刻度尺。长会话里「回到刚才那段」原本只能滚——右下角那个双向箭头只能首尾跳，中间哪段讲什么全靠命。现在正文左侧留出一条低对比刻度尺：一个回合一道刻度，超过两屏才出现，点哪道就落到哪一回合。默认很淡（整尺 75% 不透明度、刻度只取三级文字色 40%），hover 才提亮，因为它是导航工具、不是内容，压着正文抢眼就是失败。刻度只认 DOM（用户气泡 + 已泊车的转写历史组），组内 DOM 不在文档里时按组给粗刻度，组挂载后逐轮接管；端点两枚 cap 回开头 / 到最新，中段滑块报阅读位置。跳转是单次 `scrollTop` 赋值，靠既有 fling 判据拦掉途中挂载（否则「跳过去」变成「顺着往上滚了一路」），折叠组用 `min-height` 占位保证落点准。重测 350ms 节流，钉底跟直播时不重测，MutationObserver 只盯 childList 与 `hidden`（换会话只翻 hidden）。顺带修掉折叠组被列 flex 压成 2px 边框的老毛病（`flex: 0 0 auto`）。

二、工作台转场。此前工作台是 flex 同排 width 0%↔100%：对话列宽度每帧都在变，几千行的转写跟着每帧重排，切回来时那段顿挫就是它；而且 `#chat-view` 的 width 在 0↔auto 之间根本不插值（实测 transitionend 只收到子元素冒泡），节奏也不可控。改成绝对定位覆盖层 + `transform: translateX(100%→0)`、0.32s 滑入滑出：对话列尺寸全程不变，转场只走合成器（实测开/关全程 chat 宽恒为 1400，只有工作台自身在滑）。收起后 `visibility: hidden` 延到动画结束，滑出期间仍可见、结束后不再参与命中测试与绘制。

三、rail 卡不再抢在正文前面。关闭工作台时左上/右上角钮立刻回来（属于窗口 chrome），右侧 rail 卡必须等工作台滑出完成再放回——否则「主界面还没显示，rail 卡先显示了」。信号挂在 `#agent-view` 的 `transform` 过渡终上（过渡被禁用/后台标签页时用同长度定时器兜底），中途重开则作废这次放回。

四、不显示的页面停渲染。工作台全开时挂起 chat 流式 markdown 渲染（既有闸），新增 rail 卡片 DOM 更新也挂起：`mountAgentActivityPanel` 见到工作台可见就只把快照喂给它、不建卡不刷卡，关闭后经 `onClosed` 钩子补画一次，挂起期间到达的活动不会丢。工作台关闭态本来就不养 DOM、计时器停，切回来时才按快照重建。

五、快速翻动时的滚动路径去重排。刻度尺的滚动处理原来每帧读 `scrollHeight`/`clientHeight` 再写滑块 `top`/`height`——读跟上一帧的写交替，等于每帧逼一次整列重排；现在盒子度量只在 refresh 时读一次并缓存，滚动只读 `scrollTop`，滑块位置走 `transform`、两个值都先比较再写。刻度重测也从「滚动中每 350ms 量一轮」改成「停手 180ms 后量一次」：滚动本身不改变任何刻度位置，甩动中重量只是把上千次 rect 读塞进移动里（每次读都可能接着流式写入触发整列重排）。MutationObserver 的刷新同样并到一帧一次。Chromium 同构 A/B 里两种写法都是 p95 17ms（说明这里在 Chromium 上不是瓶颈），去掉的是 WKWebView 更贵的那类强制重排与无意义扫描。

## v4.9.4

**后台委派：派出去就接着干，主 agent 不再被自己的子 agent 堵住；直播渲染有界化与两端跳转**

一、委派从同步等待改成工具层 detach（档二，真瓶颈在批次屏障而非执行池）。此前委派工具必须等子引擎跑完才返回，整批工具因此在那一支上排队——主 agent 的读写、验证、整合全部空转；档一（读池与带路径写重叠）只买到墙钟，不解决「主线继续干活」。现在委派调用立刻返回受理收执（`deferred: true`），子引擎在后台继续跑，主线拿收执继续自己的 THINK 与工具调用。不做引擎状态机重写：工具一旦立刻返回，批次照常清空，回合制配对点、失败恢复批次语义、插话与 relay 拓扑全部不动。

二、结果送达与终局闸。结算在工具配平点（`TurnCheckpoint` 之前）取走，作为 internal user 消息进转录 + 一条 `backgroundSettle` 的 ToolResult 事件（宿主据此把委派卡从「后台运行中」结算成真结果，不新开卡）。收尾前若还有支在飞，终局闸拦住「带着自己派出去的支收尾」——那会把后台产出永久丢在回合外、最终汇总还把没跑完的活说成完成；等待期间暂停/硬停即时打断，45 分钟活性兜底，送达后重入 THINK 让模型拿真产出重写答复。被放弃：静默放弃在飞支、或让宿主自己猜结果何时到。

三、边界与回滚。同参重派按 stableSessionId 认出去在飞的那支，回来一份指向原 callId 的收执（不重复派工——两支同写一份断点存档）；发布前审查修掉两处同参重派断点（deferred 收执不再被同轮去重当复用锚跳过、结算携带 alias callId 一并清卡）；relay 链成员、`detach:false`、后台支并发上限 6 走同步；`config.detachDelegations === false` 与 `PURE_DETACHED_DELEGATION=0` 是 kill switch。执行池切片 0：写结果与读池一起 race、随完成即吐（此前压到读池排空后按批次序吐，卡片空转整个窗口）。委派受理收执不进失败账、不作同轮复用锚、不当成功去重游标。提示词补一句「收执不是产出」+ Background delegation 教学（不轮询、不重派，下一步依赖产出时 `detach:false`）+ 交活时说清「空档里我做什么」（只给形状不给句式，假并行叙事比沉默更糟）。

四、崩溃恢复与两态补齐。后台腿活在父进程里，进程一死产出就没了，而转录里还留着「已受理」的收执——恢复会话时模型会以为活干完了或还在跑，两种都把汇总写假。判据不另设存档字段：收执的工具消息带 `deferred: true`，送达时置 false，所以最后一份 TurnCheckpoint 里「还挂着 true 的收执」就是丢了的那批；恢复时刻（GUI 载入、`Harness.run` 恢复分支与 `continueTurn`）由 `shared/detachedResume.ts` 就地把那条工具结果改写成 `[detached resume]` 通告（没回来、别当完成、要就同参重派走子代理断点续跑）；恢复后的委派卡渲染灰态「⛔ 已中断 · 产出未回来」（判定放投影期，认两个 durable 判据：快照里仍挂 deferred 的收执 callId 与结果文本里的通告标记）。选就地改写而不是另插 internal 消息：工具结果是配对契约的一部分，且落盘走的就是这条消息（另插的在合并转录时会被当成回合前历史丢掉，于是每轮重喊）。不做自动重派——重派花的是用户的 token，被中断的那半可能已经不要了。另两处：批级 reader 之外补 THINK 与终局等待的读收（后台支的活动不再在批次之间失明），CLI 补两态（收执 `⏳ 后台运行中`、结算 `⤷ 后台结果已送达`，此前收执被印成 ✓）。

五、后台委派默认开修正（GUI 默认路径）。config.json 无 detachDelegations 键（undefined）时旧判 `!== true` 把后台委派静默关死——注释三面都写「默认开，显式 false 才关」，唯独编排器是 opt-in 语义。收正：编排器保持保守 opt-in（程序化消费方依赖隐式同步委派），「默认开」移到宿主解析层兑现（chat.ts 传 `!== false`），三面语义一致。

六、直播渲染有界化与滚动导航。直播体量折叠防卡死三刀：活跃 turn 体量观察器（MutationObserver 增量估算，文本×2+图片 src 全长）、越 1.5MB 帽把老节点部分折叠进泊车组、折叠剥 base64 截图换轻占位（原图在盘上与快照里）。流式期禁泊车→泊车回归两阶段定案：泊车/重挂载的重 paint 源是 base64 巨串与位图解码，剥图后重挂载=纯文本挂载（与恢复路径同形状，实测安全），回归折后即泊；泊车高度保持（占位 min-height 不塌滚动几何，分级虚拟化收口——react-virtuoso 的两条关键经验由此等价获得，item 级虚拟化因 WKWebView 空白行疾病前科不采纳）。转录图片 src 走盘上 asset URL+lazy（十余张 1.7MB data 巨串不再常驻直播 DOM）。工作台补丁守卫修复（引用相等守卫被每事件新对象击穿→版本键判定，5-20Hz 全量重渲染卡顿源）。快速滚动：滚轮连发窗口判据（200ms 累计 ≥360px 视为 fling——滚轮每档 ~120px 到不了触屏惯性单事件阈值，fling 抑制从不生效的残余缺口）+ 回到两端互斥 FAB（深处 ↑ 近顶 ↓，点击直跳对应端，途中不挂载不绘制）。

验证：typecheck、lint:conventions 绿；全量 5589 例 5584 过 / 4 skip（Harness lesson reflector 既有跨文件抖动单跑过）；promptLayers / PromptAssembler 107 例、SubagentOrchestrator.detach 11 例（含 config 缺省语义锁）、引擎后台委派、执行池档一三态、崩溃恢复、UI 回放与存档往返全过。真机四轮同题复测 + run8 双支后台委派（受理收执×2 + 产物交付）生产实证。

## v4.9.3

**工程回合编排权归还模型 + 并行委派机制包 + 直播渲染有界化**

一、人为工作顺序规定退役，编排权归模型（ded376d、b195a34、a0277ba）。设计先行阶段整体退役（design.html 停等闸、预览卡确认、自动续跑硬停三处机器全拆）——四轮同题真机复测证明它是中型工程串行化与「渲染一半」体验的最大病灶；测试先行令（「实现前先建测试设施」）从落盘协议与增量构建教学两处退役，测试存在性改由交付管线完成标准一处承载；交付管线补验证循环停点（全部通过即收尾，断言打磨/环境抖动/审美微调三分类出口，打磨续跑由用户决定）。

二、LLM 参数拒绝自愈（dedd8bb，DeepSeek V4.1 真机 400 判例）。DeepSeek V4.1 的 chat_template_kwargs 不收 reasoning_effort=medium，auto 档发的 medium 直接把整回合打成「连续多次尝试均失败」。两层防线：词表挡已知（DeepSeek V4.x 只发 low/high，缺档撤参——端点默认档就是 medium 的最近解释）；paramRejectionHeal 兜未知（任何端点拒收 extraBody 里 pure 注入的键→进程级 sticky 记账→原地撤参重试一次，回合不中断；重试仍败原样上抛走引擎既有止损阶梯）。被放弃：真请求前探活测词表（探活通过≠推理可用、探针保证花钱而 400 近乎免费）、解析报错合法值做翻译（值语义各家不明）。

三、并行委派机制包（edc7f9d、cc5b144、43b191d、8f1450b，四轮真机复测判例串）。parallelNudge 感知手脚：主线 write_file 累计 60KB 且本回合零委派→一次性处方送达「你已经直写了多少、剩余工作值不值得批量委派」——run4 判例证明 envFacts 通道对单 send 长回合失效，补引擎中途通道（每次工具配平点拉取，internal user 消息递话）。run6 构建路径首次真委派：code_editor 写 ECharts 面板交回带风险/遗留账，主线原话「先并行派出去写，我同时收事件编排」。Map-reduce 泛化教学：共享引擎族（3D 场景族/图表族/多页样式/平台变体）按成本维度（单实例循环成本×实例数×引擎可冻结性×协调开销）裁决逐实例调优并行，金标准先行+引擎冻结+端口/文件围栏。档一执行池三池制：带路径写与读池重叠开跑（并发上限 3，委派窗口不再空转），FileLockManager 改进程级共享单例（旧排空顺序下主/子代理同路径写无锁保护全靠顺序侥幸），无路径写保持串行。

四、稳定与渲染（8f1450b、f702532、e965e4b）。会话保存链单节 60s 看门狗：tauriSave invoke 永不 settle 时整条串行链饿死（真机快照停更 46 分钟），超时弃笔续链进错误台账。直播流体量折叠：21MB 单回合巨物（模型读自己截图产生的 base64 内嵌图）让 WKWebView 合成器弃画早期图层（「渲染一半、糊成一片」判例）——活跃 turn 挂 MutationObserver 增量估算体量，越 1.5MB 帽把老节点部分折叠进泊车组（滚回恢复与恢复路径同机制），尾部 4 节点留挂直播流；没钉底不折、单巨气泡不折两道闸。UI：代码块与 html 卡 header 底边分割线移除（底色差已是分界）。

验证：typecheck、lint:conventions 绿；engine+shared+ui 3539 过（含参数自愈三锁、撤参词表、nudge 中途注入、体量折叠四态、写入重叠三态）。四轮同题真机复测总账：最优轮 18.1 分钟/277 万 prompt tokens（基线 65-78 分钟/1500 万+），33/33 全绿后立即收口；构建路径委派破冰。

## v4.9.2

**工程回合先读真实代码再规划，交付物从对话搬回磁盘；压缩层保住已读文件与任务态**

一、压缩层保住已读文件与任务态（3b034f8）。L3 重水化原来只认「改过的文件」且只在发生驱逐时触发；长阅读型任务里丢内容的主路径其实是 L1 把 read_file 结果清成占位符（不驱逐），模型只看到「需要就重跑工具」，于是整文件重读、一轮轮把预算再花回去。修复：候选扩到读工具并按「每个文件最新一次访问」判定是否真丢了（后来读过且内容还在窗口就不补）；读过的文件只回符号大纲（5 个 / 800 字符 / 合计 3000），改过的文件仍回正文；只被 L1 清空的回合也补一份且不搬回正文；计划/待办在两条路径都重新声明；回填块若会把窗口再推过墙则不加，estimatedTokens 如实计入。实测四个大文件读后压缩：回填块 2988 字符（≈747 tokens）覆盖三个文件的符号大纲与计划，对照同样内容整读约 80 万字符。

二、规划前先采真实代码证据（ecba6d5）。出卡前 gatherPlanEvidence 采根目录 + package.json scripts + 请求点名文件的头部，解析时 parsePlanJsonWithMeta 回 unresolvedPaths，只把「路径在不在快照里」作为事实 handed back，不替模型猜、不改写计划。list_files/glob_files 回到常驻工具，read_file 增加 outline（src/shared/symbolOutline.ts + Node/Tauri 适配器 + Rust 侧镜像），中大型仓库先看结构再读区间，避免逐页翻。规划证据只交实采快照，是因为替模型猜「哪些文件相关」正是它编路径的来源。

三、构建回合交付物从对话搬到磁盘（ecba6d5）。no-dump 规则原来只在 user turn 的 buildProtocol 分区，被世界状态 diff 成指针、又可能被压缩淘汰，长时间构建里经常看不到；system 侧新增 build_deliverable（598 字符）由流程闸门 needsDeliveryGate 每轮随装配，GUI 与 CLI 同源。构建回合（原型/应用/项目）也被推成编码回合：紧凑语气与紧凑输出格式、不带信息价值原则与可视指针，常驻预算 17271→13181 字符（−23.7%）。coding 输出纪律第一条改成交付契约；artifact_output_rule 新增 Reply shape，把「整文件贴出 = 违规」写成可判定违例的句子。人格内核与表达投影不动。

验证：typecheck、lint:conventions 绿；shared/ui/cli/coding-agent/harness 4020 pass / 2 skip / 0 fail。

## v4.9.1

**命令超时部分输出保留、截断 write_file 救援落盘、html 卡流式水合 + 代码看板累计预算**

一、命令超时保留部分输出并给机制出路（c282934，大项目测试超时判例）。三条缺口：CLI 侧超时只回一句 timed out、测试跑到 120s 已产出的输出（哪些用例已过、卡在哪一步）全丢；Rust 非流式路径超时返回 stdout 空串；超时错误不教出路。修复：CLI 侧流 promise 提到 try 外持引用，超时/中止先组杀再给部分输出一个 2s 窗口落袋随结果回给模型——孙进程（npm test 的子测试/sleep）攥着管道写端时只杀直接子进程管道迟迟不关，spawn detached 自成组后组杀不伤自身（与 Rust kill_process_group 同一物理）；Rust 非流式改 wait 单独成任务 + 超时杀组后统一读干管道；两处超时错误带机制出路（background:true 立即返回 pid+日志轮询，或 timeoutMs 上限 600000）。

二、截断 write_file 救援落盘（c282934，大写入判例）。2w-3w 字符的 write_file 在 8192 token 输出预留下是必然截断区——参数 JSON 被砍半、按旧口径整笔隔离不执行，已生成的几千字符前缀全损、重试再烧一整轮输出。新刀截断救援：引擎从被砍半的参数里补闭合符解析（截断点挂转义符先剥孤悬反斜杠），抢救出 path + 已生成的 content 前缀（<50 字符不值写盘交回隔离口径），走正常 write_file 执行面写盘——pathPolicy/撤销快照守卫全套在——以原 call.id 发单一配对结果，模型拿 file now 锚点用 append:true 续写。截断从「全损」变「首段免费落盘」。写入结果双侧（Node/Rust 流式+非流式）带累计锚点 file now N bytes——分段续写有锚。

三、html 卡流式水合 gate + 外部引用提示 + 代码看板累计预算（0b4f1cd，原型会话真机三连判例）。html 卡转圈到暂停才渲染：地图/图表都有「fence 闭合即水合」的流式 gate，html 槽漏了——水合只在 settle 的完整渲染里跑，暂停即 Interrupted 结算才触发。补 streamingHtmlGate：闭合即 kick 落盘+iframe 加载，hold 到 ready/error（15s 保险丝同款）。html 卡「像没加载样式」：多文件原型把 CSS/JS 当独立代码块贴对话里、从不写盘——卡片 iframe 只含自身，link/script 指向的本地文件不存在；检测到相对路径引用即亮提示行指路完整形态（write_file 落盘 + 浏览器打开）。代码看板：v4.8.7 的单块折叠阈值挡不住「很多个边界块拼成看板」（真机一条气泡 9 块 203 行，5 折 4 裸）——补每气泡累计预算：完成态渲染累计展开 40 行后其余块收进折叠壳（壳可展开不丢内容；流式期不收，完成态统一收拢）。

验证：typecheck、lint:conventions 绿；engine 89 过（截断救援解析五锁）、adapter 159 过（真实 spawn 超时救援锁：echo&&sleep 撞 1s 杀后部分输出必须回来）、markdownBubbleFold 六锁（累计预算三态/gate 闭合即 kick/开放围栏不 kick）、cargo test --lib 313 全过（超时救援真进程锁 + write 锚点更新）。真机闭环：编译替换部署核验出路指引串在包内。

## v4.9.0

**读写工具与还原韧性三刀 + 图表错误类分容错（偶发挂死根治）**

一、read_file 显式范围加预算与行截断，撤销快照超预算不再拒写（86a545e）。读侧旧语义「显式范围原样给、不加脚注」只对小范围成立：范围请求本身大到数百 KB 时整段过桥、被引擎 40k 盲截，而盲截 notice 只会循环指路「请用 startLine/endLine」——模型刚做过这件事，拿到半截还不知道尾巴有多长。现在显式范围走 32k 预算（头部切片同款哲学，给引擎截断留余量）：超预算按行整体截断并追加续读脚注（范围总行数 + 已显示 + 续读起点），行内超长（单行 JSON / minified JS）按 2000 字符截断加长度标记；小范围逐字返回零漂移。顺手消掉既有双端分叉：范围=整个文件时 Node 掉头部路径、Rust 走显式路径，现在统一为给了范围即显式分支。写侧：撤销快照过去超预算直接 throw 把整次写入拒掉——append 到大日志被「Snapshot too large」硬拦是写入中断类，Node 还会为算预算整份读盘；降级为跳过该文件的快照、写入照做并注记「未提供撤销快照」，undo 批次过滤无旧内容条目并加防御守卫（防拿 undefined 当旧内容把文件清空）。被放弃的方案是保留拒写当保险：撤销是脚手架不是闸门。性能：CLI 侧显式范围补流式首窗（Rust A3 同刀同判据），40MB 日志取一段不再整份读入内存。

二、会话索引原子写 + 损坏自愈（0b53ecc）。index.json 过去裸 fs::write——强杀/断电窗口内截断损坏后，读取退化成空列表，下一次保存只把当前会话写回索引，其余历史会话从侧栏集体消失（数据在盘上、UI 永久不可达）。修复三面：索引写改 temp+sync+rename（session.json 同款）；读取侧在索引缺失/损坏/空三态从盘扫描重建并写回（正常路径零额外成本，自愈路径全量解析是一次性修复代价）；保存与删除的索引更新同样以重建为基座——不再把「索引损坏」升级成「索引只剩当前会话」。

三、对话窗口 400→800，渲染史改走独立体量预算（5d69652）。400 条消息上限是「历史会话还原不全」的源头：直播数组与持久化快照同上限，长会话约 30-50 个工作回合后头部回合在直播层就被裁掉，快照无从保存。模型上下文的真实约束是引擎内的 token 预算修剪（每回合过闸，超阈触发摘要压缩），条数只是粗护栏——放宽到 800 让渲染史活得久一倍，发送侧不因此烧上下文。消息窗口放宽后渲染史不许跟着无界膨胀（11MB 判例不许复辟）：transcript/events 改走自己的条目数（2400）+字节（5MB）双预算，超限尾留、起点对齐回合头，字节预算触发时边界前移带 25% 松弛护栏（巨物回合不因对齐被整个拖回）；成本估计用字段长度求和不用 stringify——每次保存都跑，主线程时间不白付。LS 降级副本预算随消息窗口等比缩。

四、图表/地图按错误类分容错：echarts 实例泄漏闭环，确定性失败不再给假重试（755e92c + 9e7024c，真机闭环验证）。主刀实例泄漏——偶发图挂死且重试点不通的真凶：echarts 的实例注册表以 dom 为键，pure 的 WeakMap 只是旁账，init 成功后 setOption 抛错的半程实例既不入旁账也没回收，之后每一次 init 都撞「instance already initialized」确定性抛错，错误卡的重试永远原地复发。mountEchart 现在 init 前防御回收在册实例、半程失败就地回收再上抛；重试点击与渲染缓存命中两处清 DOM 前显式回收（innerHTML 清空不解除 echarts 注册，僵尸实例的 ResizeObserver 会继续打火）。按错误类分容错（七类）：empty/truncated/missing/encoding/format 五类确定性失败不再给重试按钮（真机判例「重试被连环点击无成效」），按类给具体出路文案——截断用「串尾括号深度不闭合」的结构信号判定且必须排在错误消息匹配之前（截断 JSON 掉进兜底行解析器后抛的是「缺数据行」，错误措辞会说谎），乱码（U+FFFD 结构证据）再排在截断之前（断引号型乱码让括号深度整体失真，按截断报会误导），可修复的格式类由修复层处理并挂「已自动修复」徽章；错误卡一律不再显示 340px 空占位框；重试按钮默认不出现，仅图表模块加载失败保留（瞬时网络失败的唯一自愈入口），文案带重启指引。map 侧已有分法（瓦片静默重试阶梯+毒记忆作废+parse 无重试）不触动。

验证：typecheck、lint:conventions 绿；readFileHead/NodeToolAdapter/tauriToolAdapter/promptLayers 测试全过（行截断标记、预算脚注、流式窗、大文件 append 与覆盖照常成功等锁）；cargo test --lib 312 全过（改 Rust 签名按判例跑全量，含索引自愈三段锁）；store/chat/sessionReplayFidelity 241 全过（渲染史预算五锁）；markdown.test 143 全过（分类器八锁）。真机闭环：编译替换 + 注入六夹具会话（对照/截断/缺数据/乱码/格式/pie 全零）逐卡截图核对——对照图正常渲染、三张确定性错误卡紧凑无按钮、格式夹具修复渲染挂徽章、pie 全零归 missing；坐实「前端替换后必须清 ~/Library/WebKit/com.pure.agent 才不吃旧缓存」部署判例。

## v4.8.7

**「上下文快到顶了」每回合弹的预算错配修复 + 长代码块折叠 + 关闭态流式改块级渲染**

一、预算错配（本版核心，真机判例：custom001 deepseek）。用户给自定义 provider 只设 `contextWindowTokens=150000`，`resolvePromptBudget` 没设预留时继承了能力清单 deepseek 家族的 `131072` 输出预留——那是配 1M 家族窗口的——被 75% 上限夹到 112500 后可用输入只剩 36476，85% 触发线每回合都被真实载荷（1.9–2.6 万 prompt tokens）越过，主动压缩每回合开闸，「上下文快到顶了，正在压缩历史」刷屏。预留的一个值两个角色（发送侧 max_tokens + 输入扣减）是错位根源，修复把两个角色分开：显式窗口（用户表达的是输入预算）不再整体继承族/探测预留——输出侧仍取族天花板（砍输入不该砍输出能力），但夹到窗口 1/4（32k 保底、只封顶不抬底），`输入+max_tokens ≤ 窗口` 的严格校验不变量照旧成立；没有显式窗口时族配对逐字节不变；显式成对给的照旧成对生效。`resolvePromptBudget` 是 GUI/CLI/通道/子 agent 的唯一漏斗，全量审计 10 条预算规则确认族默认自身配对全部健康（最高 minimax 64%），错位只发生在这一处交叉。出厂兜底同步升到 2026 基线（131072/8192）：原 32k/4096 让未知托管模型的压缩在 2 万 token 开闸（xingchen free 判例）、输出 4096 会让思考型未知模型把预算烧在暗推理上可见回答为空；乐观误判代价有界——context 类拒绝现场解析真实上限当轮自愈，连通性测试写 capabilityProbes，本地运行时另有保守规则不受影响。UI 文案轻重分开：主动预压缩（软模式清工具结果，秒级）不再念「含一次摘要，可能要一两分钟」的重话，那句留给 provider 拒绝后的被动压缩。

二、聊天里超长代码块默认折叠（L1 界面硬约束 + L2 提示词双层）。原型/建项目类任务生成大文件时整屏滚源码、进度与决策点被淹没（用户判例）。渲染器层给超 20 行或 1200 字符的代码块包 `.code-fold` 壳——头一行「语言 · N 行 · 展开全部」，正文限高 240px + 底部渐隐，点开才铺满；代码始终在 DOM 里，复制/保存/高亮照常，展开开关走文档级事件委托（流式每拍重建节点不丢事件），流式与完成态同形。模板「代码生成与界面呈现」节同步教模型：对话是思路/计划/进度/关键决策的场所不是代码看板，确需展示只贴与决策直接相关的十几行片段；用户明确要代码的豁免条款保留。模板版本 3→4。

三、关闭「流式渲染」改为低频块级渲染。旧关闭态语义是每 token `textContent = 全文`：长消息每拍整条重排（O(N²)），且全程一屏源码、Completed 才一次性格式化。新语义：已闭合的块按正常 marked/diff 管线渲染（每闭合一块渲染一次，400ms 合并窗口；围栏收尾行即边界，代码块不用等空行），未闭合尾段保持原文逐 token 增量追加，段收口/完成时 flush + 全量重绘兜底。默认（开）路径一行未动。

四、markdown 渲染失败局部降级（497aba2 补记）。完成态全量渲染任一后处理阶段抛错曾被 loader catch-all 把整条气泡打回源码；现在 7 个后处理阶段逐段隔离（katex 失败不连累），流式单块 raw fallback，最终兜底走 `renderMarkdownFallback` 最小渲染。

验证：typecheck、lint:conventions 绿；ui+shared 3232 pass（新增 closedBlockPrefix/scheduleBlockRender 11 条、预算解析 4 组、折叠壳既有 renderer.code 直连断言全过）、engine/harness/adapter/channels/coding-agent 1709 pass，0 fail。真机以本版重建并替换 `/Applications/pure.app`（4.8.7）。

## v4.8.6

**长任务并行与流超时恢复修复（bug1–4）+ 委派面板完善**

一、并行判断权归还模型（bug3 + bug1，同一根因的观测面与执行面）。计划 JSON 里模型自declared 的 `parallel` 字段被 `parsePlanJsonCore` 的字段白名单静默丢弃，⫲ 标注只剩五个只读角色的域关键词表在猜——实现/测试/多模块这类最典型的可并行步永远标不出来，plan 卡的 stage 协议于是把长任务拖成一步一步派；同时委派卡（rail onStart）压在权限闸之后才出生，同批第二张卡跟着用户审批动作冒出来。真机合起来就是「说好两个 agent 并行，卡片却一张一张出现」。修复分五处：解析层收下 `parallel`；规划提示词教模型给互不依赖的步标 `parallel: true`；`parallelRule` 去掉 read-only 限制（委派工具事实永远在并发池里跑，写不同文件的委派共享同批是安全的，旧文案反而在教模型串行）；`multi_agent_mechanics` 优先级 58→59（58 排在预算裁剪的牺牲区，长任务恰是最容易把它挤掉的回合）；agent 类工具在权限闸前先亮 `lifecycle: 'queued'` 的「已受理、待批准」卡，agentId 同时预分配、`execute()` 复用同一枚 run id，拒绝时以 `cancelled` 结算（只收自己出过的卡，未注册委派不留幽灵行）。`bash_executor` 的 rail 过滤保持既有定案（工具不是 agent）。

二、流超时中途停住（bug4）。「输出中途停了 2m（连续 2 次，每次都是新建连接）」的真实形态是中转/服务端在流中静默或大 JSON 参数攒批：第一次 2m 没渡过，重试仍卡同一个 120s 上限必然重蹈。块间空闲上限参数化并随重试放宽一倍（120s→240s，与既有「重试时首块上限放宽一倍」同一物理校准），首轮保持快速反馈、真死链由总 deadline 兜底。另修致命停路径不 flush 部分正文：UI 已显示的草稿只在 TokenDelta 里出现过，存档和「继续」的下一回合都拿不到它。

三、markdown 源码显示残留（bug2）。`markdownLoader` 的 catch-all 把渲染管线自身异常与模块加载失败一同吞掉（气泡静默变回源码、无日志、不再重试）；异常从事件 handler 浮出落进外层 catch 时 Completed/Interrupted 的终渲染都没跑，气泡停在流式 lexer 降级的 stream-raw 源码帧。两处补齐：兜底留 `console.error` 现场；旁路终态按已积累文本补一次终渲染（终态走默认批序，不占活渲染 serial 契约）。

四、委派面板。rail 完成卡显示 `起 – 止`（编排器终态事件只带 durationMs，计时起点是 startedAt，止 = startedAt + durationMs；活跃卡只报介入时刻，老存档不造假终点）；工作台 chips 的变更键此前不含当前选中项，切换 agent 时 early-return 让 `.active` 停在旧 chip 上——把 `currentCallId` 并进 key。

五、生成产物不再自动加 v1/v2 版本副本。此前 GUI 每写一次文件就额外往磁盘复制一份「名字-v1.html」「名字-v2.html」，产物卡再按写入次数打 v1/v2 徽标——版本化是宿主替模型做的决定：项目/页面目录里凭空多出用户没要的文件，模型下一轮还会在目录里看到它们、继续沿用 vN 命名。整条链路移除（磁盘快照、写入计数、卡片徽标与样式）；要不要留历史版本是模型对任务本身的判断，不是界面层的物理副作用。

验证：`tsc` 绿；`lint:conventions` OK；定向测试（coding-agent 全目录 462、Planner/plan/promptLayers/PromptAssembler/streamDeadline/AgentLoopEngine 等 436、UI 全量 1818）全过；全量 `bun test` 5436 pass / 12 fail / 4 skip，12 个失败全部是全量并发下的 5s 超时（逐条隔离重跑通过），另 `paintStreaming`「cut 不前移的跨拍生长」单跑也失败但在干净树上同样复现（既有问题，与本轮无关）。真机以本版重建并替换 `/Applications/pure.app`（4.8.6）。

## v4.8.5

**会话侧栏选中态回归：`setActive` 的同 id 早退把 `.active` 高亮一起吞掉**

一、现象与根因（2026-11-16 用户反馈）：点击会话卡后，切换中的旋转指示/微光按预期亮起，但收尾摘掉它时选中高亮从未挂上；发送结束后 `refresh()` 整段重建列表，高亮同样消失。根因在 `SessionSidebar.setActive`：`load()` 开头会把目标会话 id 预登记进 `currentActiveId`（这是为了让 load 自己经 `openSession→activeSessionCb` 回调进来的同 id 不被误判成「换了会话」而自杀），于是收尾的 `setActive(id)` 永远是「同 id」，直接 `return` 把后面的 DOM 同步一并跳过；`renderList` 收尾的 `setActive(currentActiveId)` 在重建后的新节点上同理。

二、修复：把「是否换代」与「DOM 同步」拆开。`sessionSwitchSeq` 只在 id 真的变化时自增（在飞 load 的 stale 判定语义不变），无论换不换代都按 id 重算所有卡片的 `.active`。

验证：新增 DOM 用例覆盖真实点击链路与 `renderList` 重建两条路径；`bun test src/ui/__tests__/sessionSidebar.test.ts` 15 pass / 0 fail；`tsc` 绿；全量 `bun test`（bun 1.3.14）5433 pass / 8 fail / 4 skip，8 个失败全部是 full-suite 并发下的 5s 超时（`Harness.test.ts` + `LessonReflector.test.ts` 单独跑 98 pass / 0 fail），与本轮改动无关。

## v4.8.4

**启动卡死在 boot splash 根治：Node 全局 `Buffer` 混进 GUI bundle + 兜底依赖了被兜底的对象**

一、根因（2026-11-15 真机判例，完整复盘见 `docs/incident-2026-11-15-boot-splash.md`）：`9678d43` 把 `src/shared/defaultAgentsMd.ts` 改成 `Buffer.from(B64,"base64")`。该模块被 `src/ui/chat.ts` 直接 import，因而进入 GUI 的 webview bundle——浏览器没有 `Buffer`，模块求值期抛 `ReferenceError`，整个主 chunk 起不来，`main.ts` 一行都没执行，窗口永远停在 splash。修复：内嵌改回纯字符串字面量（`JSON.stringify` 生成，`agents:sync` 可复现、零 diff）。构建期能拦住 `import 'node:*'`，Node 全局溜得过去、只在运行期炸——这是本次最贵的教训。

二、兜底不能依赖被兜底的对象：6s 无 JS failsafe 原来写在 `styles.css`，而它是 JS 动态注入的，主模块挂掉时根本不存在。移到 `critical.css`（`index.html` 静态 `<link>`），并删掉 `styles.css` 里那份重复的 `@keyframes`（两份同名会让后注入的静默覆盖，单源丢失）。

三、启动取证缺口：错误台账在 `main.ts` 里才安装，模块求值期崩溃时它还没上岗，`gui_errors.log` 一条不留。新增 `gui_perf.log` 的 boot 行（`{"kind":"boot","ms":…,"splash":"dismissed"|"forced"}`），写在撤场决策点而非 `requestAnimationFrame`——窗口在后台时 rAF 会被节流，否则"没有这一行"会被误判成崩溃。真机验证：`ms: 969`、`splash: dismissed`。

四、去掉排障期的 `withBootTimeout` 包装：它把"卡住"换成了"静默用错主题/人格"（`applySoulOverrideFromDisk` 超时会违反"覆盖必须在 `applySavedCharacterProfile` 之前落位"的契约），根因既已修掉，收益不成立。10s 强制撤场保留，作为"某个 invoke 永不回包"的最后一道。

验证：`tsc` 绿；生产 bundle 在 Chromium 里进得去主界面、0 console error；真机 `/Applications/pure.app 4.8.4` 启动落 boot 行。

五、并行是默认姿态，不再由用户措辞解锁（2026-11-15 用户定调"能并行的就不要串行"）：真机判例——用户说「从多个平台帮我快速的整理一下最新的国漫上新剧集」，模型手里有 `researcher` 却连打 6 个 `web_search`。根因是并行规则挂在关键词闸门后（词表只认"分别/各自/对比/盘点/多个方向"，不认"多个平台"），机制段没进提示词，只剩工具描述里一句短触发语。两刀：① 闸门词表补上来源集合（多个/各/不同平台、跨平台、多渠道、多个站点/网站/社区/论坛、多家、各家），fan-out 规则显式写进来源维度并点明"并行只读调研比自己逐个查更快、更不容易漏源"；② 新增常驻 `<parallel_first>`，只要委派工具在场就注入、**不做任何匹配**——并行是默认，串行必须说出依赖关系，N 个来源/主题/文件 = 同一批发 N 个调用。装配接线带反向断言：它一旦被挂回关键词闸门，测试直接失败。产品默认约定同步落一条（模板版本 2→3，`agents:sync` 已重生成）。

验证：`tsc` 绿；`src/shared` 全量 1404 pass / 0 fail（`promptLayers` 44 pass）；打包产物含常驻指令；引擎侧 `runBatch` 本就是逐调用完成即回流，缺的只是"决定拆路"这一步。

## v4.8.3

**Windows shell 执行链根治四连：退出码透传、后台链炸点、CLIXML 报错解包补齐、32K 命令行守卫 + 更新端点 GitHub fallback + 思考卡版式修正（重发）**

一、自动更新端点 GitHub 直连 fallback（update-relay.vercel.app 域名国内被 DNS 污染 + SNI 阻断，2026-11-14 真机实测：relay 服务本身健康、网络层不可达）。updater endpoints 按序 failover（源码核实：失败记 last_error 继续下一个），追加 GitHub releases 直连第二端点，relay 被墙时检查更新自动落第二端点。

二、退出码透传 wrapper 重构（Rust/TS 同刀，六条真机判例钉死）：旧 wrapper `if ($?) { exit $LASTEXITCODE } else { exit 1 }` 把一切非零压成 1——与良性 exit-1 白名单（grep/git diff 的「无匹配」豁免）叠加后，128 类真实失败被标成 success；且 PS 5.1 在 `2>&1` 下把 stderr 非空的成功 native 命令的 `$?` 打成 false（NativeCommandError），成功被报失败。新 wrapper 三刀：换行拼接（单行 `; ` 拼接下命令尾部 `# 注释` 会吞掉整段 wrapper、here-string `"@` 收尾炸解析）；`$ProgressPreference='SilentlyContinue'` 源头关进度流；`$__pure_prev` 记命令前 $LASTEXITCODE 基线——cmdlet 不动它、native exe/bat 一定改它，改动即「本条是 native」，透传真实退出码。真机对拍：native exit 3 透传、`git diff` 128 透传、`2>&1`+stderr 成功归 0、cmdlet 失败归 1。

三、GUI 后台通道 ParserError 根治（Windows 判例：GUI 后台任务此前从未真正启动过）：detach 咒语第一步 `$__f=$env:TEMP\...` 裸赋值在 PS 里就是 ParserError（变量后跟 `\裸词`）；wrapper `*>> '$env:TEMP\...'` 单引号里 `$env:TEMP` 不展开，重定向砸出字面 `'$env:TEMP'` 目录。修复：赋值与日志路径全部双引号；wrapper 落盘带 BOM 的 UTF-8（PS 5.1 对无 BOM .ps1 按 ANSI(GBK) 解码，中文后台命令整段乱码）；`Start-Process -ArgumentList` 嵌引号防 TEMP 空格劈开 `-File`；cmd wrapper（Node 适配器路径）首行前置 `chcp 65001`（cmd 按 OEM 码页逐行读批处理，zh-CN 下 UTF-8 写盘的中文命令行必乱）。端到端真机验证：后台进程启动、PID 回传、日志中文完好。

四、CLIXML Error record 解包补齐（CLI 非流式 + Rust 流式）：PS 5.1 在 stderr 被重定向时把真实报错序列化成 `<Objs>` XML 包裹——CLI 侧 `stripPowerShellStartupProgress` 原来见到 `<S S="Error">` 整段保留原始 XML（模型收到一整段带 `_x000D__x000A_` 转义的标记），改为抽取流记录文本（转义与五个 XML 实体解码，envelope 外输出保留，unknown shape/截断保守透传）；Rust 流式路径（execute_command_stream）原来只有裸解码，新增 `StreamClixmlFilter` 把被切行拆开的头行+文档行攒到 `</Objs>` 落地再整段解包（截断/超 1MB 止损透传），`send_line_batch` 统一 strip_ansi 与非流式对称；`unwrap_clixml` 补无头定位（envelope 占满开头才认，命令中段打印的 XML 不被吃）。真机对拍：同一条 stderr 在 GUI/CLI 呈现一致的干净文本。

五、32K 命令行上限守卫（真机对照判例：14243 字符命令 → base64 37984 > 32767 → spawn 直接 ENAMETOOLONG，进程起不来）：超阈值（编码产物 >32000，直接测权威长度）自动落盘 `pure-cmd-*.ps1` 走 `-File` + ExecutionPolicy Bypass——wrapper 明文两条路径共用一份，写盘带 BOM，尾部自删 + finally 清理双兜底。真机判例：14k ASCII（exit 5 透传）与 16k 中文（BOM 下完好）均经 -File 正常执行，TEMP 无残留；短命令仍走 -EncodedCommand。

六、指令层补课：`shellEnv` 翻译表补 5 类（`where` → `where.exe`、`2>/dev/null` → `2>$null`、`>` 重定向 UTF-16LE 陷阱、`cmd1 && cmd2`、`export`/`set` 环境变量无效需 `$env:NAME`）；SubagentOrchestrator 的 bash_executor 子代理注入 Windows PowerShell 5.1 约定段；SERVING_PREVIEW 探测命令改 `curl.exe -s -o NUL`（Windows）/`curl -s -o /dev/null`（POSIX）双形态。

七、思考卡版式修正（重发补入，2026-11-15 真机判例）：模型在一条回复里先说一句正文、再继续思考时，续写分支用 `appendChild` 把已收尾的思考卡搬到正文下方，而后续正文仍长在上面同一个气泡里，屏幕上读成「结果都显示完了，再显示思考」。改为原地 reopen（不再搬动节点），并让工具行/计划卡接管（handoff）与撤卡两条分支清空续写指针——此前指针未作废，下一轮迭代的 reasoning 会把旧卡抓回来续写，把两次独立迭代的思考并成一张，而旧的搬家逻辑恰好把这条错误路径掩盖住了。验证：`tsc` 绿；`bun test src/ui` 1827 pass / 0 fail；DOM 级对拍（真实 `thinkingCard` + happy-dom，交错序列 reasoning→content→reasoning）修正后 `THINKING → BUBBLE`、旧行为 `BUBBLE → THINKING`；真机自测通过。

验证：全量 `bun test`（bun 1.4.3）5398 pass / 3 fail / 2 skip（3 fail 为基线共有环境类，零新增）；`cargo test --lib` 失败名单与基线完全一致（21 个既有 Windows 平台债务，零回归）；`tsc` 绿；真机 2 任务判例（exit 128/7 透传、中文 stderr 完好、stderr 无 XML 残留）、后台链端到端、`-File` 三判例 + ENAMETOOLONG 对照判例全过。

## v4.8.2

**Windows 4.8.0 自测判例三刀 + 工具链对齐（详见 docs/windows-4.8.0-selfcheck-2026-11-14.md）+ 连通性测试 404 降级**

一、通道审批超时失效根治（Bun/Windows 判例）：审批超时计时器 `unref()` 后，pending 期间网关进程再无其他 ref 句柄，Bun 的事件循环不再被唤醒——超时永不触发、`await` 永不返回，「无人确认自动拒绝」整个失效，`bun test` 也因此整链卡死只能强杀。修复删掉 unref（三个出口都有 clearTimeout，不拖住退出），并留回归哨兵测试（unref 回归时 5s guard 报错而非无声挂死）。

二、`read_file` UTF-16 破图根治：PowerShell `>` 重定向产物是 UTF-16LE，ASCII 段高字节全 0，`looks_binary` 按「含 NUL」把它判成二进制（真机判例：verify.txt 被拒读，模型多跑一轮改写）。修复 `extract_file_text` 在二进制判定前先认 `FF FE`/`FE FF` BOM 解码（LE/BE 契约测试锁定）；无 BOM 的 UTF-16 无从可靠识别，维持启发式。

三、CLIXML 进度对象淹没报错根治（Rust/TS 三入口同刀）：PS 5.1 在 stderr 被重定向时把进度流也序列化成 CLIXML 粘进 stderr，zh-CN 首次模块加载的「正在准备首次使用模块」就是纯进度 envelope——`strip_powershell_startup_progress` 只认英文文案兜不住，真实报错被 `<Objs…>` 淹没（真机 gui_errors.log 判例三条）。修复：`powershell_command_wrapped`（Rust）/ `encodePowerShellCommand`（TS）/ `userHookRunner`（hook veto 链）统一前置 `$ProgressPreference='SilentlyContinue'` 源头关掉进度流；Rust `unwrap_clixml` 重写支持「真实报错在前 + progress envelope 粘尾」形态，无流记录的 envelope 整体丢弃、识别不了的结构透传不吞。集成测试 `runs Windows audit and verification without CLIXML`（zh-CN 场景真跑 PowerShell）从基线必失败转绿。

四、错误台账信噪比：设计内正常路径（`[ctx-shape] 交付门禁进入` / `修复轮启动`）曾以 `kind:"error"` + 完整 stack 灌进 gui_errors.log，与真 panic/tool_error 混排。台账新增 `kind:"info"` + 模块级诊断通道，两处正常路径改走 info（不带 stack）；非数组守卫两处是真异常信号，保持 error。

五、连通性测试 404 降级（火山 Agent Plan 判例）：Agent Plan 专属网关（`/api/plan/v3`）不暴露 `/models`（404 空 body）而 `chat/completions` 200——「连通性验证」判活依据恰是 `GET {base}/models` 2xx，于是测试永远 ✗、聊天完全正常。修复 `probe_llm_endpoint`（Rust）与 browser 镜像同刀：404 单独分支报 `degraded:true`（ok 保持 false，能力自探测不跑），设置页按钮显示 ⚠「端点可达（无 /models）」而非红色 ✗，等待卡网络诊断对 degraded 短路——此刻聊天流量正走同一端点，报「连接有困难」是撒谎；降级结果跳过反向路由重试（404 是确定性回答，重试只是白等）。

验证：全量 `bun test`（bun 1.4.3）5381 pass / 3 fail / 2 skip（3 个 fail 为基线共有的环境类问题，与本轮无关；基线对拍净减 1、零新增）；`cargo test --lib` 与基线失败名单完全一致（21 个既有 Windows 平台测试债务，本轮零回归）；`tsc` 绿；火山 plan 网关真机对拍（/models 404 ↔ chat/completions 200）由连通性降级用例钉死。

## v4.8.1

**mac 巨会话恢复致死根治 + 交付裁决呈现交还模型（收尾轮）**

一、巨会话重开致死（mac 真机 2/2 复现）。死亡签名：3.5M tok 巨会话重开后正常收尾，10-50 秒后 WebContent 被 WebKit 静默终止（无崩溃报告/jetsam/RunningBoard 记录），RSS 冻结在峰值 ~498MB，进程变 XPC 空壳，冻结帧=正常收尾终态；引擎无恙、回合全落盘零丢失。根因在恢复路径：历史分组建骨架没带 `parkOffscreen`，恢复自上而下渲染时转写还短，每个分组都路过视口被 IntersectionObserver 物化又不停靠，巨会话全量 DOM 永久挂载（恢复后 RSS 350-400MB，下一个流式回合的渲染压力把 WebKit 推过静默终止线）。修复一行：restore 的 `createHistoryGroup` 补 `parkOffscreen:true`（park 只 detach 滚出视口正文，回入即挂载，与 live 路径同一套机制）。真机同会话同语料第三轮对拍 PASS：恢复 RSS 350→294MB（park 生效静态证据）、收尾后 4 分钟存活、输入探针有效；对照判据同步换血——线程数判活已死，存活三联=输入探针+RSS 微漂+帧对比。

二、交付裁决呈现交还模型（收尾轮，用户定案「需要显示什么、用什么显示都是 LLM 的事情」）。预制裁决 chip（✅ 交付验证通过 / ⛔ 项目暂不交付）退役，门禁机制不变（verify → 修复轮 → 拦截），跑完后把证据作为内部消息喂回模型（收尾轮）：说不说、说什么、怎么措辞由模型自决；证据消息 `internal:true` 落账、转写不渲染；收尾轮跑不成（中断/出错/换代）时回退注入，保证机制事实至少活在下一轮上下文；空收尾不落空泡。真机冒烟 PASS：终态无任何预制标签，模型收尾话即全部呈现；门禁运行记录卡（命令·耗时）保留——它记录「跑了什么」，不是「结论怎么讲」。

三、Windows CI 假红修：fenceRegistry math 钉子自备 `ensureKatex` 前置，测试不再依赖其他用例的预热时序。

## v4.8.0

**markdown 内联本地图破图根治：asset protocol 放行点目录（~/.pure）**

模型回复里的 `![alt](/Users/…/.pure/workspace/…/valley_dusk.png)` 内联本地图全部渲染成破图图标，而同回合 read_file 工具卡里的同一张图显示正常——差异在加载通道：工具卡走 `read_image_file` base64 `data:` 通道从不落 asset 协议，markdown 渲染器则把本机绝对路径经 `convertFileSrc` 转成 `asset://localhost/%2FUsers%2F…` 直连。取证的怪处在于静态链路全绿：DOMPurify 配置带 `ADD_URI_SAFE_ATTR: ['src']`（src 保住了）、CSP img-src 放行 `asset:`、装包二进制里 CSP 逐字在、tauri asset handler 对两种 URL 形态都能解码、wry 的 `absoluteString` 保真 `%2F`——用独立 WKWebView 程序完整复刻（custom-scheme 主帧 + CSP + lazy）图片加载成功。最后在 tauri 的 fs scope 匹配里找到根因：unix 上 `require_literal_leading_dot` 被强制为 true（点文件按惯例不默认暴露），glob 语义下 `**` 通配因此匹配不了任何含点开头组件的路径——而 pure 的生成图全住在 `~/.pure/...`，配置 scope `["**"]` 对它们形同虚设，asset handler 一律 403，WKWebView 画破图图标（glob 0.3 实测：`**` 对 `.pure` 路径 false、对普通路径 true）。

修复一刀：setup 里 `asset_protocol_scope().allow_directory(~/.pure, recursive)` 运行时追加字面前缀 + `/**` 模式——字面点组件不受 leading_dot 限制，放行精确覆盖 pure 数据目录且不越界（Windows 上无害冗余）。新增契约单测钉死 glob 语义（通配碰不了点组件、字面放行覆盖 `~/.pure` 且不越界），tauri/glob 升级若改语义此处先红。

验证：`cargo test --lib` 306 pass（含新契约用例）；装机实测「渲染正常」会话恢复后内联破图转正常显示（asset:// 加载链路端到端走通）。

## v4.7.9

**GUI 第三种「卡死」定案根治：最小化→Dock 唤回键盘焦点死锁**

真机取证（双进程 sample 主线程全空闲、AX 焦点链检查、键盘注入探针）定案：窗口点「—」最小化后从 Dock 唤回，窗口回来了但打字/快捷键全部无响应，且点击窗口、Cmd+Tab 切换、再 reopen 都救不回来——与流式活锁（v4.7.8 刀②）、消息形状崩溃（v4.7.8 刀①）并列为第三种「界面看似正常实际不可操作」。根因是确定性拦截不是概率竞态：`deminiaturize` 是异步动画，动画期间 `NSWindow.isMiniaturized` 恒为 true，而 tao 的 `set_focus` 带 guard（`!is_minimized && is_visible` 才 makeKey），`show_all_windows` 里紧跟 `unminimize()` 的那刀 `set_focus` 在这条路径上 100% 被拦成 no-op——窗口没有 key 状态，WebView 拿不到 first responder，键盘无处路由。雷埋数月才爆的原因：关窗（×）走 hide 路径同步无动画不受影响，只有「—」最小化再从 Dock 唤回必炸。

修复两刀：①Rust `show_all_windows` 轮询等动画落地（`is_minimized` 翻 false，50ms×20 上限 1s）再补 `set_focus`，不赌动画时长；②前端 `window focus` 事件兜底——焦点恢复后若 DOM 焦点不在可见输入框（最小化前没点过输入框的边角）则主动聚焦。

验证：复现路径全过（「—」最小化→reopen→打字上屏；Finder 前台只发 reopen 的严格场景同样过）；三场景矩阵全 PASS——最小化→唤回、二次启动单例回调、流式期间最小化→后台流式持续出数（p50 19→107ms@27k，远低于活锁期 500ms/拍）→唤回→打字+拖窗跟手→28,334 字符全文落盘；bun test 全量 5363 pass 0 fail、`cargo test --lib` 298 pass、typecheck 绿。取证判例一条：WKWebView 下 AX 焦点标记不可靠（AXFocused=false 但键盘实际已通），行为判据（打字上屏）才是金标准。

## v4.7.8

**GUI 两次卡死定案根治：消息形状崩溃防御 + 流式渲染活锁三刀**

一、消息形状崩溃（界面聋死假流式）。引擎偶发送出非数组 `messages` 坏值穿透消费点触发 spread 崩溃，`unhandledrejection` 后界面看似存活实际不再处理任何事件——「界面上依然显示但无法操作」。修复三层封堵：五处消费点 `Array.isArray` 收紧（非数组一律回退 `this.messages` / 空数组 / 跳过，堵死 `continueTurn` spread 崩链）→ Harness `guardMessagesShape` 守卫降级 → `unhandledrejection` 250ms 后自动 cancel 翻面。四处 `[ctx-shape]` 诊断打点留证——坏值动态来源未点名，打点触发即进错误台账，下一轮按现场追。

二、流式渲染活锁（点击/输入/拖窗全饿死）。真机取证（webview sample 358/2033 样本在 `DOMTimer→JSC`，15 样本在 Yarr 正则回溯）定案：长流式（81k 字符）期间 `diffStreaming` 每拍三件 O(N) 重活（`normalizeMapFence` 每 tick `new RegExp` + 32K 全文 replace、fence 计数正则扫 49K、lexer 全量重 lex），叠加节流自适应被 `min(220,…)` 封死——单拍实测 500ms 下一拍仍 220ms 就跑，timer 队列无限堆积、占空比饱和、主线程无喘息。修复三刀：①`normalizeMapFence` pattern 模块级缓存（mapTags 变化才重建）+ 无 `:::` 直接短路，普通流式输出正则成本归零；②`streamingViewSlice` fence 计数换单遍手写扫描，不再把 49K 前缀喂给 Yarr（与旧正则 1000 组随机对拍全一致，含切点落行中截断的 edge 对齐）；③`streamRenderThrottleMs` 成本感知——上一拍实测成本直接抬高下一拍节流窗口（cap 1s 防摆尾），队列不再堆积，与「打字优先退避」同思路（实测值参与，不封死自适应）。真机复验两轮：145,813 字符长流式期间打字实时上屏、拖窗正常，收尾全文落盘 fence 220 条全配平；流式高峰主线程 89% mach_msg 空闲等待（修复前活锁现场同类操作全部无响应）。lexer 每拍全量重 lex 是残留成本大头（重而不死），增量化留作下一刀。

**渲染性能埋点（gui_perf.log）**

三、新增 `~/.pure/gui_perf.log` 性能台账（Rust `gui_perf_log` 命令，与错误台账同机制、文件分开——错误语义不污染 `pure errors` 对账）。两个观察点：`stream`=流式每拍渲染实测成本+文本长度分位（p50/p90/max，100 拍或 60s 聚合一行）——lexer 增量化刀的前后对比基线；`settle`=`renderMarkdown` 全文管线单次成本（完成态/恢复态共用，20 条聚合）——145k 收尾一次性停顿的量化。写盘频率与热路径拍数解耦，桥不可用静默丢——埋点永远不能成为新的性能问题（写盘根治判例的逆向应用）。

验证：bun test 全量 5359 pass 0 fail（含 perfLog 聚合器/分位/静默契约用例 ×5、throttle 成本感知契约用例、手写 fence 扫描 1000 组随机对拍）、`cargo test --lib` 298 pass（新增 perf 台账 append/空批用例）、typecheck 绿；活锁修复装机后 GUI 压测两轮全过（145,813 / 49,414 字符，交互全活、结构零截断）。

## v4.7.7

**大文件读取修复：单行文件不再读空、表格不再静默为空**

一、单行超长文件读成空（P0-1）。真机判例：0.89MB 的单行 JSON / minified JS，`read_file` 返回 0 字符正文，模型只看到「以上是前 0 行，文件共 1 行」——压缩数据、单行 CSV 一律不可读。根因是头部切片按整行累加，首行本身超 32k 预算时 `count=0` 且正文为空。修复：首行超预算改为返回首行前缀（按码点边界截断，不切 surrogate pair）+ 专用脚注——行号范围表达不了「第 1 行的剩余部分」，改指 `execute_command` 按字节/字符分段提取或 `code_searcher`。Rust 侧同款，同时把头部预算从字节改为字符：中文文件此前在 GUI 只能拿到约 1/3 的正文。

二、xlsx 静默空文件（P0-2）。旧实现只读 `xl/sharedStrings.xml`，SheetJS 默认写 inlineStr、数字单元格也不在 sharedStrings 里，于是一张有内容的表被提取成 0 字符，`read_file` 再把它当 `(empty file)`——不报错、数据全丢。TS 侧改走 SheetJS（`sheet_to_csv`，覆盖 sharedStrings / inlineStr / 数字 / 公式缓存值，保留工作表名），SheetJS 拒绝的容器回退到 `xl/**.xml` 文本扫描；Rust 侧新增原生抽取器（sharedStrings + 每张 worksheet 的 `t="s"` / `inlineStr` / 数字 / 实体解码），旧 sharedStrings 路径保留为兜底。无文本时返回明确 note，不再静默成空文件。

**子 agent skill 索引注入（渐进披露）+ rail/工作台 UI 四刀**

三、子 agent skill 索引注入。此前子 agent 只有工具面（read_file / search_agent_skills 在继承 registry 里）没有 skill 索引——模型不知道有哪些 skill 可用，工具形同虚设。注入段由 `PromptAssembler.buildSkills` 单一出典导出：主对话走 fragment 管道，子 agent spawn 时直接拼同一函数，三档条目语义（path 索引行 / hub 全文内联 / 知晓行）与头部指令同主对话逐字节一致（对齐 Anthropic Agent Skills 渐进披露三层模型）。skillsProvider 由宿主在 spawn 时实时解析（GUI=hubSkills+app skills(workspace)，CLI=hub 收窄三字段+app skills），同回合安装的 skill 在 30s TTL 内即见；检索抛错降级为不注入，委派 prompt 回到逐字节不变的现状。注入位置=人格内核之后、角色 prompt 之前：三支并行 spawn 共享「内核+索引」缓存前缀，provider 隐式 context cache 前缀命中最大化。A/B 评测流刻意不接，评测基线不动。

四、rail/工作台 UI 四刀（2026-11-12 真机反馈）。①rail 卡 id 独占一行：收窄后内联在名字行的 id chip 被省略号截掉半个——拆到独立一行居中 pill（卡契约三行改四行，无 id 时整行隐藏）；②工作台 Windows 可读性：正文大量 10-11px mono 在 ClearType 下发虚——产出段 11→12.5px、任务正文 12→13px、轨迹/错误 11→12px、pill 类统一 10.5px、职责描述色 tertiary→secondary；③idchip 挪位：与标题同行在 Windows 下把行高撑高——挪进任务卡底部独立一行（flag 同款安静 pill，点击复制保留），header 行只剩纯文本与状态 pill，行高任何平台稳定；④rail 动效 opacity 化：active 青色呼吸与 retrying 琥珀脉冲从 border-color/box-shadow（paint 层动画，每帧重绘边框，活跃卡多时开销成倍）挪进 `::before` 叠层只动 opacity——合成器直跑、主线程零帧（拉长动画周期省不了：浏览器仍按显示刷新率逐帧重绘）；reduced-motion 下静止给静态半亮。

验证：大文件读取——bun test 全量 5346 pass（1 fail 为 `paintStreaming` 全量负载下的 5s 时序抖动，单跑 10 pass）、`cargo test --lib` 295 pass、typecheck 绿，新增单行超长（TS/Rust）、中文头部预算、inlineStr / sharedStrings xlsx 用例；skill 注入 + UI 四刀——bun test 全量 5342 例（1 fail 为 markdown 流式时序用例全量负载超时抖动，单跑 129 pass 全绿定案）、typecheck 与 build:vite 绿，新增子 agent skill 注入用例 ×5（含注入位置/抛错降级/缺席逐字节一致/实时解析/三宿主接线源级锁）。

## v4.7.6

**Agent 工作台（子 agent 详情页）落地 + 会话切换竞态根治（workspace 错位）+ rail 收窄让位主对话**

一、Agent 工作台。2026-11-12 设计定稿（`docs/agent-workbench-2026-11.md`）把子 agent 呈现定成两层：对话委派卡=主要内容摘要，工作台=详情页显示全部。新增 `#agent-view` 整页工作台（与 settings 同款挤压机制）：头部（agent 名/职责/短 id chip/状态徽标——自愈重试次数与已用时长在场）+ chip 切换条横跳换人 + 任务描述 + 工具轨迹（≤20 条界内全量小重建）+ 产出段增量追加。产出全文：运行期钩子命中时工作台直显全文（突破 2000 字存档镜像），「完整产出见对话委派卡，跳过去 ↗」退役（详情页不踢皮球）；钩子未命中（历史回放）如实显示 2000 字存档镜像并注明。空间门（纯函数谓词）：视口宽 <1080 或 context panel 展开时 rail 整条让位；工作台打开期间 chrome 隐藏（角钮×2 + 侧栏把手 + rail），关闭恢复、Esc 先关工作台再关设置（双整页互斥）；全开时 chat 流式渲染挂起（transitionend 判定半开期不挂起），关闭解除，markdown 重试拍兜底追平。委派卡三落点挂 `↗` 入口（纯图标、语义走 title），点击按 callId 寻址进工作台。rail 收窄（2026-11-12 用户反馈）：`clamp(120px, 9.2vw, 148px)`（原 140/10.5vw/168）、≤1280px 段 128→112，给主对话让位；卡内 agent 名/时间戳显示不下改单行省略号（旧「id 全显换行」契约废除，窄卡不再被撑高）。附带同批 UI 反馈：委派卡间距统一、rail 卡 hover 手型（--clickable）、委派卡 header 与 body 颜色分层（--bg-card）。

二、会话切换竞态根治（workspace 错位）。真机定案（2026-11-12）：大会话 `loadSession` 读盘的秒级窗口内点「+ 新对话」并发出首问，慢 load 返回后 `presentSession` 无条件把旧卡 workspace 灌给彼时的 current 新会话——任务跑在错误工作区、落盘也错。修复=单调会话更替代（`sessionSwitchSeq`）：`setActive` 是所有可见会话更替的必经点（点卡/点新对话/发首问懒创建/回 landing/托盘导航），id 变化才 bump 换代；`load()` 进入即预登记目标 id（自身 `openSession→activeSessionCb` 同 id 回调不误杀在飞校验），`isLoadStale` 双代校验（点击代 ∧ 更替代），慢返回撞上任何真更替即整体作废——不 openSession、不渲染、不抢焦点、不灌 workspace。真机复验：复刻同序列（点 1.7M tok 大卡 → 点 + → 发首问），新会话落盘 workspace 干净（修复前落成旧卡的 usetest）。附回归用例 ×2（真更替作废 / 自身回填链不自杀）。

验证：bun test 全量 5337 例 5332 pass（1 fail 为 markdown 流式时序用例全量负载超时抖动，单跑 129 pass 全绿定案）、typecheck 绿、build:vite 绿（新模块 agentWorkbench 进 WebView）。

## v4.7.5

**Windows 第四轮卡死定案：Windows 全线关透明，断 WebView2 宿主透明辅助窗消息风暴的存在理由（mac 侧零变化）**

一、根因（4.7.4 真机取证，RIP 采样定案）。`transparent:true` 窗使 WebView2 宿主（EmbeddedBrowserWebView.dll，微软闭源，pure 无修改权）常驻 16 个 `Chrome_WidgetWin_0` 透明辅助窗（WS_EX_TRANSPARENT），宿主在主线程对它们逐个同步 `SetWindowPos` + `SendMessage(WM_NCPAINT)` + `ShowWindow(SW_SHOWNOACTIVATE)`；流式重排喂料→循环再触发重排，自激不收敛→消息泵停转 hung——这就是「窗口操作即卡死」的机理。窗口矩形恒定排除尺寸震荡，栈 20+ 帧全在宿主 DLL；公开 issue 库无同款签名，属未上报死角。

二、修复：Windows 一律不透明方角，mac 保留透明圆角。主窗走 `tauri.windows.conf.json` 平台覆盖（`transparent:false`；RFC 7396 数组整体替换语义，平台文件带完整窗定义，base 保持 mac 语义）；侧栏「+」新窗 `transparent:!isWindows`；critical.css 给 win 下 body 铺底 + `#window-root`/`#boot-splash` 方角（不透明窗口下圆角四角会垫白）；菜单「新建窗口」整段 `#[cfg(target_os = "macos")]` Windows 不编译，实证无需改动。契约测试 ×5 锁漂移：平台文件镜像主窗全部字段（transparent 除外）、四件 browser args 三建窗路径同值、平台文件不得丢 v4.7.3 的 `mainBinaryName:"pure-app"`（ms-gamingoverlay 根治）与 NSIS 安装器钩子、lib.rs 不得出现第二个 `.transparent(`。诚实边界与代价：Windows 版窗口从 6px 圆角变方角（不透明窗口的固有代价）；喂料源侧现成应急开关为设置内「流式渲染」关闭（纯文本流 + 完成整段渲染）。

验证：bun test 全量 5307 例 0 fail（含平台配置契约新用例）、typecheck 与 build:vite 绿、x86_64-pc-windows-gnu 交叉 check 绿 + 破坏性探针实证平台配置真被编译期消费（坏 JSON 在 `generate_context!` 处报 unable to parse）。

## v4.7.4

**模型列表拆探测门禁改「配置即列表」（opencode/claude-code 式）+ API Key 必须/非必须 toggle**

一、拆可用性探测门禁。真机定案（2026-11-10）：v4.7.3 的可用性门禁让模型列表出现探测等待空窗——启动探测潮未落地时列表空挂「检查中」，端点慢时模型迟迟不出现，「等待时间太长」方案不可行。改为**配置即列表**：providerHasKey 一条缝（已配置 apiKey ∪ 本地免 key 供应商 ∪ 勾了「非必须」的供应商）全量直显，零等待零判断。`llmModelAvailability` 整模块退役（净删 626 行）：启动/周期/退避探测潮、预热与回合失败信号接线、「检查中」空态、侧栏 ⚠ 横幅全部拆除；设置页「连通性验证」按钮保留（手动、用户发起）。诚实边界：列表不再替用户把关连通性——选了打不通的模型回合内报错，判断权交还用户，这是 opencode/claude-code 方式的固有取舍。

二、API Key 必须/非必须 toggle。设置面板 API Key 行内新增开关（「必须/非必须」文案随勾选翻转），落盘 `keyRequired:false`（自定义供应商与内置 override 都支持）；**非必须 = 没有 key 也进模型列表、可发起回合，请求不带鉴权头**；必须（缺省）= 没配 key 不进列表。`providerHasKey` / `hasConfiguredKey` 全部接新判据，发送就绪与列表口径一致。附带修复一个真 bug：`providerOverrideFor` 的空 override 墓碑折叠名单漏了 `keyRequired`——「只勾非必须、其余全空」的 override 被当墓碑丢弃、toggle 静默失效；false 是用户决策不是墓碑，已修 + 契约测试锁定。

验证：bun test 全量 5303 例 0 fail（含墓碑折叠与 keyRequired 契约新用例）、typecheck 与 build:vite 绿。

## v4.7.3

**Windows 流式活锁第三轮定案（流式 DOM 封顶 + 关 Chromium 遮挡计算）、GUI 主二进制改名根治 ms-gamingoverlay 弹窗、模型列表可用性门禁、冷启动「检查中」空态**

一、流式活锁两刀（37b648d）。v4.7.2 真机取证（107KB 消息流式卡死 70 分钟）：渲染进程每拍对全文跑 lexer + 生长中末块全量重渲染而饱和，WebView2 宿主主线程同时对 20 个透明辅助窗口做 show/hide 同步消息循环——两把火的共同燃料是「巨型流式 DOM 反复变异」，而既有节流（100/160/220ms）只降频不降复杂度。刀一：流式 DOM 封顶——超过 32K 字符只渲染末尾窗口（双换行块边界切 + 围栏奇偶判定补合成围栏），切掉的开头用省略条交代去向（「前 N KB 已省略——流式期间只渲染末尾，完成后展示全文」），完成渲染照常走全文管线；32K 以内的常规消息零行为变化，lexer 降级路径同受窗口约束。刀二：`CalculateNativeWinOcclusion` 进 `additionalBrowserArgs` 关闭名单（宿主侧窗口操作风暴的候选来源，诚实标注为排除刀）；设置后 wry 默认三件会丢，四件必须带全，主窗配置、菜单新窗、侧栏新窗三条建窗路径同值。诚实边界：宿主侧活锁无法从 mac 断点，若 renderer 降温后宿主循环仍自持（真机复验可知），下一候选刀是关 `transparent` 的合成路径。附带判例：`additionalBrowserArgs` 在 @tauri-apps/api 的 TS 类型镜像缺失，但运行时经 Rust `WindowConfig` 反序列化真实生效，TS 侧 cast 即可。

二、GUI 主二进制改名 pure-app.exe（d01675d）。Windows「ms-gamingoverlay」空白弹窗根因：微软 `KnownGameList.bin` 内置游戏 PURE 与 `pure.exe` 文件名撞名，GameDVR 按名单对匹配进程发启动提示，卸掉 Xbox Game Bar 的机器没有协议处理程序，ShellExecute 落空出空窗。匹配键就是 exe 文件名，改 Windows GUI 主二进制名即根治（CLI 身份与 Rust 代码零改动）；NSIS POSTINSTALL 钩子清孤儿旧 exe，PDB 上传 glob 兜两种改名行为。

三、模型列表可用性门禁（ccadc2a + 5c3a92b + f0f70b3）。模型列表只显示「已配置 ∧ 可访问」的服务与模型：探测走 Rust `test_llm_connection`（GET models，协议分流），快照 localStorage 只持久化 ok:true，失败模型不再占列表坑位；模型选择器 showPicker 加空态守卫（全被门禁挡下时不再弹空面板）；冷启动探测窗口给「检查中」空态——区分「没结论」与「检查过全灭」，不再把首启的几秒空列表误读成「服务全下线」。附带真机判例：探测通过≠对话可用（glm key 能列模型、对话 401），门禁只保证列表可信，不替代回合内止损。

## v4.7.2

**Windows 专项 + 无边框窗口卡死二轮定案：主线程阻塞清零、命令输出乱码与 CLIXML 噪音根治、路径修复器不再误伤 Windows 绝对路径、原生 resize 子窗灭活、边缘 resize 真拖拽闸门、发版带 PDB 符号**

起因是同一条判据被逐条对照：Tauri v2 的非 async command 在窗口消息循环里内联执行，所以任何同步命令里的一次子进程等待、一次 fsync、一次大 JSON 解析，都会原样变成「窗口点不动、拖不动、关不掉」。同一台真机 11-10 又一次卡死（主线程 `Running`、指令指针在 win32u 的 `NtUserSetWindowPos`/`NtUserMessageCall`/`NtUserShowWindow` 三点往复、`RSP` 同深度、内存与句柄全程平稳），复盘 11-09 那轮为何没拦住，于是后三笔把窗口消息链路本身也收干净。

一、主线程上的子进程。进程探活的 Windows 分支原来 spawn `tasklist` 并等它退出（100–400ms，杀软 hook 下更久），而 `process_alive` 是同步命令、`task_list` 工具逐 pid 轮询——每个 pid 冻一次消息泵。改用 `OpenProcess` + `GetExitCodeProcess`（内核调用、不开子进程、不闪控制台窗），`ACCESS_DENIED` 按「活着」处理以对齐 Unix 的 EPERM 语义；`process_alive` 转 async。`kill_process` 的 `taskkill /T /F` 在深进程树上要等几秒，移入 `run_blocking`。通知的 `notify_rust::show()` 在 Windows 走 WinRT/COM、每个后台 settle 一次，同样移入阻塞池——`on_window_event` 里对同一个调用早就这么做了并写明了理由，这条命令此前没照做。

二、每回合重复的主线程 IO。每回合组装 system prompt 都会调 `list_app_skills`（逐个读 SKILL.md），连同 `list_external_subagents` / `list_external_tools` / `list_persona_overlays` / `list_role_cases` 一起转 `spawn_blocking`。`load_last_session`（启动解析最新 session.json，长会话数 MB）、`load_session_list`、`summarize_session_delegations`（打开删除确认卡时解析整个 session.json）、`save_session_stats`（每回合写 + `sync_all` + rename，Windows fsync 受杀软影响可到数百 ms）、`load_session_stats`、`web_cache_get/set`（首次解析、每次全量重写，上限 200×180KB≈36MB）、粘贴落盘（≤10MB base64 解码）、地图瓦片缓存统计与清理、tmp 粘贴统计与清理，一并转 async + `run_blocking`。`setup()` 里的 `refresh_system_proxy_cache()` 在 Windows spawn `reg query` 并等待，而 `setup()` 跑在消息循环上——正好卡在建窗与首帧之间——改到后台线程。

三、命令输出乱码与 CLIXML。PowerShell 5.1 重定向输出用控制台 OEM 代码页（简中为 GBK），代码却用 `from_utf8_lossy` 解码，于是每条中文报错都成 `����`（gui_errors.log 里成片的 `<S S="Error">����λ�� ��:1`）。新增 `decode_process_output()`：Windows 走仓库既有的文件解码链（UTF-8 严格 → GB18030 → Big5 → lossy），接入 `execute_command`、`run_argv` 与流式输出的行解码器；新增 `unwrap_clixml()` 把 `<S S="…">` 里的文本取出来并解 `_xHHHH_` 转义，模型不再看到 `RefId` 信封；`strip_powershell_startup_progress` 原来只认英文「Preparing modules for first use.」，简中的「正在准备首次使用模块。」永远清不掉——改为「信封里没有 `<S>` 记录就清空」。

四、前端路径修复器。`pathIndex.ts` 的分词正则不含 `:` 与 `\`，`D:\work\src\ui\mian.ts` 被拆成 `D` / `work` / … / `mian.ts`，破坏了该模块「绝对路径永不改写」的契约（`https://` 也被拆成两半）。分词类补上 `:` 与 `\` 让 Windows 路径保持单 token，`looksLikePath` 排除盘符路径与 UNC；新增 `splitLineSuffix()` 保证 `src/ui/mian.ts:42` 只修路径段、行号原样保留。

五、无边框窗口 resize 热区：11-09 那刀修在了错的对象上。顶边那条原生 resize 热区不是顶层窗口答的，而是 `decorations: false` 时 tauri-runtime-wry 塞进来的 `TAURI_DRAG_RESIZE_BORDERS` 子窗——它铺满客户区、区域挖掉中间只留边条，由自己的 `WM_NCHITTEST` 答 `HTTOP`，顶层窗口过程的 `WM_NCHITTEST` 根本收不到，所以 11-09 的「顶层一律答 `HTCLIENT`」从未命中热区，11-10 原样复发。修法：`hotzone.rs` 把该子窗整个隐藏——隐藏窗不参与命中测试，`HTTOP` 无从产生；它同时是每个 `WM_SIZE` 上 `SetWindowPos` + `CreateRectRgn/CombineRgn/SetWindowRgn` 的落点（tauri#15569 记的正是这段的 `WM_SIZE` 吞吐逐帧退化，上游 #15614 才把 `SetWindowRgn` 降频），隐藏后这段重修落在一个不可见窗上，重绘与区域失效一并消失。不销毁：tauri 的 subclass 数据里存着这个子窗句柄，销毁后每帧仍会拿死句柄调 `SetWindowPos`/`SetWindowRgn`，句柄被 WebView2 新建窗复用时就会误改别人的窗，而那条 subclass 无法从外部摘除。灭活落空（上游改类名/标题）或隐藏失败，写一行 `kind:"resize_hotzone"` 进四源台账，不让「已灭活」变成无头案。

六、边缘 resize 加了「真拖拽」闸门。自绘热区原先按下即 `startResizeDragging`，而 tao 的 `begin_resize_drag` 是 `PostMessageW(WM_NCLBUTTONDOWN, HT方向, 光标点)` 异步投递——连点时上一次投递还没被分发、鼠标已抬起，模态循环拿到的是一次「按着却永远等不到抬起」的 sizing，窗口就此钉死在 `WM_ENTERSIZEMOVE` 里（「只有 pure 死、其他应用正常」）。现在按下只登记起点，位移超过 3px 才进模态循环，纯点击/连点/手抖永远不进；一次拖拽只发起一次，松手/左键已抬即拆监听。阈值与闸门有 8 例单测钉住（点击、抖动、迟到 move、非左键、方向透传、boot 调灭活命令）。

七、两笔可查性。通知：`show()` 离开主线程之外，失败也落一行台账（`kind:"notification_error"`）——「没通知我」这种报障原先只有控制台一句 Err，离线现场谁也看不到。符号：卡死取证里 `pure.exe+0x406F80` 这类偏移此前无从解析，没有同版 PDB「落在 tao/wry 窗口过程还是某个 tauri 命令里」就永远定不下来，而这正是下一刀往哪切的唯一分岔口；Windows job 现在上传 `gui-windows-pdb`（`src-tauri/target/release/pure.pdb`，只作 workflow artifact，不进公开 Release），判例文档同步补齐解析命令与取证步骤（`docs/windows-undecorated-freeze-2026-11.md`）。顺带修掉一个 Windows 编译红：`PROCESS_QUERY_LIMITED_INFORMATION` 在 windows-sys 0.59 归 `Win32::System::Threading`（远端 v4.7.2 提交正是红在 rust-warm(windows) 的 E0432），进程探活那条新路径此前的 MSVC/gnu 编译都没过。

验证：bun test 全量 5286 例 0 fail（4 例真机环境跳过）、cargo test --lib 288 例 0 fail、macOS host 与 x86_64-pc-windows-gnu 交叉 check 双绿（Windows 侧含新进程探活路径）、typecheck 与 conventions lint 过；Windows 真机复验（副屏顶边连点 20 次、四边八角拖动、Aero snap、最大化/还原、透明圆角外观、长回复流式期间打字/滚动、`pure errors` 无 `resize_hotzone` 行）待跑。

## v4.7.1

**Windows 流畅度四刀 + 稳定度三刀 + 主线程洪水四刀：通知不再卡死、关窗可从任务栏唤回、阻塞 I/O 清零、大文件流式写入不卡界面、窗口连点卡死根治、强杀不丢会话、HTML 卡补齐呈现层、项目工程生成卡死根治**

七刀同一工作台——真机报障驱动，现象各不相同，修法各按现场落点。

流畅度四刀：任务运行中关闭窗口后无法从任务栏恢复，根因是通知回调阻塞主线程；修为通知发送走后台，窗口隐藏/恢复链路不再被通知卡住。create_directory、write_file_stream、write_temp_file、read_image_file、write_app_skill、delete_app_skill 等文件类 Tauri 命令整体迁入 run_blocking 后台线程池，主线程不再碰磁盘。主修一刀：Windows 上让 agent 写 5000+ 行大文件，流式生成期间界面周期性卡顿（卡一会→好→反复）。定案：卡顿不在写入那一秒（写入已是后台线程+节流进度，150KB 不足一秒写完），而在模型流式生成 content 参数的一两分钟里——工具参数流的行头反馈链有四层 O(N) 全量重复工作（找不到 name 键的探测正则每个增量对累积 buffer 全量扫描到尾、半截 JSON 每轮白付一次必然失败的严格解析、容错探针全量扫描+解码、字节数文案每轮全量 UTF-8 编码），成本随 buffer 线性变贵，后半段每秒吃掉上百毫秒主线程；模型生成是脉冲式的，吐的时段卡、间歇的时段恢复，正是「反复」的节奏来源。三笔修：探测正则切片锚定头部（O(N)→O(1)）；末尾快判——未闭合的 buffer 直接走容错探针，省掉白付的严格解析，可能闭合时才先严格后探针，行为逐分支等价；大 buffer（>64KB）行头反馈降为约 1 秒一跳，人眼无感，扫描解码总量砍 8 倍。

稳定度三刀（同一台 Windows 真机后续报障）：其一，窗口连点卡死根治——流式输出中连点界面，窗口假死：光标变上下双箭头、不可移动/不可输入/不可关闭，但流式内容照常显示。定案：pure 是无边框窗口，tauri 默认 shadow 会在客户区顶部注入一条 ~4-8px 的系统 resize 热区，连点落进系统模态 sizing 循环，输入全被循环吞掉，而 WebView2 渲染在独立进程照常出帧——五个现象同源；macOS 走 AppKit 无此消息链，天然免疫。修两层：Rust 侧 subclass 窗口过程把 WM_NCHITTEST 一律答 HTCLIENT，系统热区从根上灭活；前端自绘四边四角热区走 startResizeDragging，与原生热区同一条消息链，零新增行为面，顺带修掉 Windows 下左右下边从未生效的旧缺陷；Aero snap 与最大化行为不受影响。其二，强杀不丢会话——卡死强杀后重开，历史会话只剩用户最初输入。根因是会话只在回合收尾落盘，流式期间零增量写盘，整回合产物只活在渲染进程内存。修：引擎在工具结果配平进消息账后发回合检查点，界面 3 秒一拍节流落盘，强杀最多丢最后一个工具批之后 3 秒的进度。其三，HTML 卡呈现层补完——```html 逃生卡上线时只有管线没有样式：转圈永挂（没有 ready 隐藏规则，即使落盘和加载全部成功也永挂）、按钮裸原生样式、源码切换只翻文案，全平台缺陷；补齐状态机样式（对齐地图卡语言）并加 iframe 10 秒加载超时兜底，不再无声空白。

主线程洪水四刀（复验报障「还是卡」的第二轮定案）：项目工程生成场景——多工具并行+大文件读写——窗口转圈圈、无法输入无法关闭、渐进式加重直至完全卡死，但内容照常显示，其他应用不受影响。定案：光标形状换成了转圈圈（系统忙等）而非上下双箭头（sizing 光标），是另一个机制——**Rust 主线程被 IPC 洪水灌饱和**。tauri Channel 的每条消息在 WebView2 上都是一次主线程 ExecuteScript（wry 必须跳 UI/STA 线程），>8KB 的大载荷还要走「eval 触发 JS 回调 fetch→同步 fetch 命令跑主线程」的回拉链；invoke 请求体（写文件 content、检查点全量快照）的 JSON 解析同样发生在主线程。此前 11-06 只节流了 tool_call_delta 一个源头，剩下三个源头照灌：命令输出逐行转发（npm/cargo 爆行×并行工具=每秒几百次）、答案/思考流逐 token 转发（大文件生成期每秒 200-400 次持续数分钟）、tool_call_delta 快车道 8→64KB 全量×10 次/秒，叠加检查点全量快照每 3s 一拍的主线程解析——每秒上千次穿越把消息泵饿死，队列越积越重（正是「有缓和→再卡→完全卡死」的渐进式）。WebView2 的 eval/WebMessage 通道是全平台最慢的（tauri 源码自注），WKWebView 便宜一个量级，这就是 macOS 免疫、Windows 独卡的非对称根源。四刀：命令输出按 100ms/8KB 合批（progress 重绘行永不入批，JS 侧拆回单行，下游 ToolResult/预览零改动）；答案/思考 token 按 50ms/16KB 合批（工具预览/usage 前与流出口强制冲批，线序不乱，重试门只认真冲出的批次）；tool_call_preview 双通道一律截 8KB 头部（带宽 ≤80KB/s）；检查点快照双档（体量累计 ≥512KB 时 3s→12s，强杀保护仍在）。主线程穿越量从每秒上千次压到约 50 次以内。

验证：bun test 全量 5276 例 0 fail、cargo test --lib 288 例 0 fail、macOS check 与 Windows x86_64-pc-windows-gnu 交叉 check 双绿、typecheck 过；Windows 真机复验（工程生成场景：并行工具+大文件不再转圈卡死、流式期间打字/滚动流畅度、连点不再死窗、四边八角 resize、Aero snap、强杀后会话恢复）与 macOS 真机复验（HTML 卡状态/按钮/源码切换）。

## v4.7.0

**手机遥控 MVP：手机端盯着桌面跑会话，也能随时插手**

定调一句话：桌面跑业务，手机当遥控器——不新做 app，已接入的通道就是客户端。附着（attach）模型三层访问：/sessions 瞄一眼（磁盘总览+编号锁快照，10 分钟 TTL 防动态排序下编号漂移）；/attach 盯住看（订阅+附着即回填最近动态，GUI 离线也成立）；发消息指挥（跑动中=插话、空闲=新回合；/stop 与桌面按钮同款两段式——第一段暂停，再发一次硬停）。控制词五个：/sessions /attach /detach /status /stop，附着注册表落盘 attach.json 重启恢复。

架构关键事实：通道网关是独立 Bun 守护进程，GUI（WebView）与网关此前零 IPC、只共享 ~/.pure 磁盘。MVP 的新缝是一条 localhost WebSocket（网关 /internal/bridge）：GUI 作为 WS client 连入，引擎事件流在 chat.ts 循环里单行 tap 挂缝组帧——status/tool 帧可丢（IM 刷屏防线），turn/error 帧走可靠队列重试；投影复用 richOutput 纯文本降级链（chart/map/paint 围栏转 ASCII+「完整源码见桌面端」注脚）。凭据类工具（configure_channel/set_secret/update_config）参数在投影层只出工具名——「不记参数值」纪律在投影面同锁死。Rust 壳只加一个 bridge_port 端口发现命令，网关实际端口写 ~/.pure/channels/bridge.json（Bun.serve 两档退让，port:0 的 server.port 返回 0 不可靠，随机档不做）。多窗口都连桥时 inject 用 localStorage 幂等集去重（同源共享天然跨窗口）。

指挥注入零新机制：落点就是 ChatController.interject 内部的空闲/跑动分流；桌面离线时 /stop 如实回「尚未接通」、附着指令如实回「未执行」——状态真话红线贯穿整条链（参照 Claude Code Remote Control 三教训：状态必须真话、指挥链路独立可用、不做隐式远程）。

验证：bun test 全量 5268 例 0 fail、cargo test --lib 281 例全过、typecheck/lint 零错、vite 构建过；真机验收四条（列表/投影推送/插话改向/远程停止）待跑。

## v4.6.1

**输入体验三笔：启动即聚焦、底栏融入正文、流式输出给打字让路**

三笔都从一个观察长出来：真机测试发现 agent 流式回复期间打字一卡一顿。根因是流式重渲染（每 100ms 一 tick 的全文 lexer + 逐块 diff + 重排）与打字共享同一条主线程。修法是「打字优先」的退避策略：composer 收到键入后 900ms 窗口内，流式重渲染窗口从 100ms 拉宽到 300ms——渲染永远带最新文本，停手一个窗口内立即追平，不打字时零影响。数据零丢失是底线：退避只改「什么时候渲染」，不改「渲染什么」。

另两笔是观感收口（用户定调）：底部状态栏去掉分割线、背景与聊天区同色，footer 与 body 融为一体；侧栏分割线弱化一档（--border → --border-light），分隔感交给背景色差本身。启动后焦点自动落进输入框——打开 pure 就能直接打字，boot splash 只是视觉覆盖层，焦点早已落好。

验证：bun test 定向 150 例（流式渲染四 suite）全过、typecheck 零错、真机部署复验（打字流畅度、footer 无线视觉、启动聚焦）。

## v4.6.0

**电脑端操作能力增强：图片视觉内化进 read_file，鼠标键盘走插件形态**

本期定调一句话：内化最基础、最关键的部分，其余能力以插件形态提供、可集成第三方。三笔施工都从这条线长出来。

execute_command 从「参数薄」补成可依赖的地基：cwd 与 timeoutMs 参数化（默认 120s，钳制 1–600s）；良性 exit 1 白名单——grep/find/diff 这类「无匹配即 1」的命令不再被当成失败，命中时加注说明语义；输出超 30k 自动全文落盘、头尾 2000 预览带回路径；后台任务登记表落地，task_list 探活列任务、task_kill unix 组杀/Windows taskkill /T，停止指引同步指向新工具。read_file 学会看图：png/jpg/gif/webp/bmp 经 ToolResult.images 通道以视觉附件进上下文，5MB 上限防 base64 膨胀，超限报错直接给出 sips 压缩出路——真机验证模型会照着提示自愈（9MB 截屏→缩图→读入→描述与真实屏幕逐项吻合）。桌面截屏不做专工具，shell screencapture + read_file 即闭环。

鼠标键盘走 install_desktop_control 动态工具：一键往 ~/.pure/tools/ 落三个外部工具 manifest（desktop_click / desktop_type / desktop_key，cliclick 驱动），复用既有 externalTools 与 MCP 两条接缝、不新建插件系统；cliclick 探测与辅助功能授权前置如实写进返回体，Windows 无预置方案时指路 register_mcp_server。manifest 模板以编译契约测试上锁——装了过不了编译器等于白装。顺手修掉 externalTools 执行器的存量 bug：manifest 超时以 snake_case 下发、适配器读 camelCase，超时从未生效过。

错误台账从单源扩成四源：~/.pure/gui_errors.log 原本只收 WebView 的未捕获异常，现在 webview / rust（panic 钩子）/ tool（工具调用失败）/ cli 四路同落一个 JSONL 文件，一行一条、1MB 整文件让位 .old 保一代。设计上克制：工具失败只记工具名+错误文本+耗时，**绝不记参数值**——configure_channel 的参数里就是凭据明文，台账落盘即泄漏；权限拒绝不过账（用户说不，是预期交互流，记账即噪音）；台账自身永不成为故障源，写入失败静默。读取入口是 `pure errors [N] [--json|--clear]`——人读模式带总数头、detail 缩进次行，旧格式行标 legacy 不丢。

施工判例两枚。其一，伪绿二连：`gh run watch --exit-status` 的退出码被管道尾的 tail 吞掉报了假绿，靠 gh run list 交叉核对才翻案；同一段里全量测试的 mid-stream fail 行被 tail 窗口截掉，汇总 3 fail 只看见 2 条就误归属环境 flake，第三条实为新契约下没同步的旧断言——计数对不上必须核到底。其二，改字段名必须 grep 断言面：修 snake/camel 错位时，锁着旧字段形状的测试没同步，CI 两平台齐红才暴露。真机依赖测试（headless Chrome）全量并发下的冷启动超时用三步定案放行：干净树复现同样红、改动树单跑全绿、失败集中在真机依赖文件。

验证：bun test 全量 5231 例（唯真机 Chrome 环境性超时，定案放行）、typecheck 零错、cargo test --lib 278 例全过、vite 生产构建过、CI 两平台绿、macOS 真机部署复验（截屏→看图→安装→落盘全链通过）。

## v4.5.0

**新增 Telegram 通道：单 token 长轮询，零公网依赖**

通道族第五个成员。Telegram 的接入形态与现有四通道都不同：@BotFather 只发一个 bot token（本身即密钥），getUpdates 长轮询出站连接无需公网 IP 与 TLS 回调。凭据三面（GUI 开通卡 / configure_channel 工具 / `channels verify`）为此走 secretOnly 分支——token 只进 secrets.json，channels.json 落 tokenRef 指针，明文不进通道配置；粘贴解析用 token 形状正则先行（裸 token 里的冒号会被通用 key:value 行解析劈成两半）；探活用 getMe 的 ok 判据，TS 与 Rust 两侧同源，「已开通」照旧永远意味着「凭据已被平台验证过」。传输层纯 REST：启动先 deleteWebhook 清积压防老消息重灌，getMe 捕获 bot 用户名供群聊 @ 判定，offset 确认消费、网络错误指数退避；群聊默认仅 @ 触发（BotFather privacy mode 保持默认即可），审批卡沿用文字双轨词表。通道硬编码的五个面全部收齐——含此前未收编进共享凭据表的 WebView 侧 configure_channel 镜像实现。

施工判例三枚。其一：类型验证跑了裸 `tsc`（按 tsconfig outDir 把整棵测试树 emit 进 dist），bun test 全量扫到 dist 里的旧测试读源码路径 ENOENT，铸出 180+ 假红横跨几十个存量 suite——大面积 ENOENT 假红先清 dist 再归因，类型验证只用 `bun run typecheck`（--noEmit 纪律版）。其二：长轮询循环在 mock 回包（同步 resolve）下所有 await 都是 microtask，循环退化成纯 microtask 链把 event loop 饿死、进程假死——循环每轮让出一帧 macrotask，真网请求自带 I/O 延迟不踩。其三：写盘函数里旧的无条件 writeFileSync 残留在分支逻辑之前，secretOnly 分支改了内存不再重写，盘上停在空值——流程 success 而盘上值空，读盘断言当场抓出。

验证：bun test 5202 例全过、typecheck 零错、cargo check 零警告、vite 生产构建过。


**通道接入收敛为一键开通**

主刀起于一个用户视角的定调：接入一个新通道，应该「1 步配置，点击提交就开通」，能全自动更好。此前接飞书/钉钉/QQ 要在配置文件里手写凭据、重启、自己试错，每一步都在劝退。物理边界是各平台建机器人、拿凭据 pure 代劳不了；这一刀把凭据之后的一切收敛成一条链：粘贴凭据 → 解析 → 平台探活 → 落盘生效 → 网关热载，全程不碰命令行。

工程上五件事。粘贴解析做成纯函数（GUI 与模型工具同源：两行 key:value、JSON、代码围栏、裸两值启发式全认）；平台探活住 Rust 侧（WebView 发平台 API 被 CORS/ATS 拦，同款判例再次实证）——且探活通过才落盘，「已开通」从此永远意味着「凭据已被平台验证过」，被拒时一个字节都不写；网关 watch 配置文件热载（改动即生效无需重启，reload=整体重启适配器+换路由引用；端口迁移与 limits 不热载）；配对从复制粘贴命令行改成卡内一键批准；新增 configure_channel 动态能力工具，模型在对话里被问到通道配置时自决调用——被平台拒绝时回讲人话、给具体动作指引、不盲目重试。另有 `pure channels verify <通道>` 诊断命令。

UI 按真机反馈收敛：粘贴框钉 60px 两行高带内间距——真凶判例是全局 setting-input 归一化的 flex-basis 220px 落进纵向 flex 容器变成高 220px，且 flex-basis 优先于 height 属性，只写 height 恒不生效；「去平台拿凭据 ↗」直达各平台控制台。

能力验证走了完整闭环：探活双绿 → GUI 启动网关 → 飞书长连接+QQ websocket 就绪 → QQ 真机入站路由 → agent 回合完成 → QQ 收到回复。其二是 CI 测试基建清场：persist 型单例经 localStorage 重灌通道在二平台同红，reset 关死重灌通道根治。

验证：bun test 5173 例全过、tsc 零错。

## v4.3.3

**工具失败通知三层塌陷根治 + 网络兜底链不再拖死状态码**

主刀起于 404 修复刀的真机复验：GUI 三轮发同一 404 案例，模型三轮只看到 "Error: undefined"，宿主通知降级成 "unknown error"，失败策略拿到 "Unknown" 无法分类——三层通知塌进同一个空缺。根因是引擎契约错位：CLI 适配器把失败文案放 ToolResult.error 字段，GUI 适配器把人类可读的失败提示（状态码、重试指引）放在 result 字段而 error 缺位，引擎四处消费点却只认 error。修法是引擎侧统一回退——error 缺位时取 result 里的文本形态，适配器两侧不动契约。

其二是兜底链两刀：GUI 真机 404 案例里 direct 明明亲见了 404 状态码，最终报错却是代理连接失败——因为 Jina 兜底层一旦网络失败（超时/拒绝），`?` 把它透传成整个 web_fetch 的错误，direct 的状态码永远走不到「全灭后报 HTTP 404」那一行，前端把综合错误吞成网络类，白白换路重试、把直连正常的站点翻去走代理。修法：兜底层各自失败只结束那一层，全灭才给上层综合错误。顺带修 Jina 对目标 4xx 返回 200+警告文本被当可读内容采纳——那是「页面不存在」的回答，采纳它会让上层把 404 误判成劫持页，只认 Jina 自己的警告前缀且只看开头一段。

其三是账本字段落地：Attempt 契约里一直有 status/failure 字段，但入账构造 Stat 时从来没写过，「404 入账带 status」在账本层落空。现在失败样本随行留痕（lastStatus/lastFailure），纯诊断观测面不参与选路——读侧仍只认成功样本续命。

验证：bun test 5148 例全过、tsc 零错、cargo check 零警告。

## v4.3.2

**回合预判层退役 + 缓存地基收口**

主刀是回合预判层退役。此前每个回合发出主请求之前，都要先雇一次 LLM 路由调用判定「这轮是什么」（1.2-3 秒起，慢时段白等更久，还要和主请求挤同一个端点的并发窗口，忙时连坐更慢）。三家对照（Claude Code / opencode / Codebuff）均无回合前预判层——模式显式切换或模型流内自决。退役后回合流程由三类零成本判据编译：机械事实（显式模式 / 已批准流程的接续）、形态判据（代码块 / 长文 / 短寒暄 / 工程创作——只决定「走哪个流程」，绝不回答「这轮是什么」）、词表安全闸（只在毁灭性操作上抬闸，规则只升不降）。hello 这类寒暄从「路由判定后放行」变成零预判直发；判错的代价收敛到「多付一次当着用户的思考」，不再有词表 floor 那种「判闲聊→打发」的答非所问形状。工程创作形态保住交付闸 / 探针 / 落盘协议 / 规划评审全链（行为与退役前的 build 分类等价，全量测试当场抓出三处判据缺口并收口）；思考档位改由形态落定——寒暄轻档，工作句凭路径 / 域名形态机械保主档。观察面的 routeMs（隐藏路由耗时）随路由一起退役，统计面板不再有恒为空的死行。

其二是缓存地基收口：记忆块与时间戳搬出 system 前缀（回合级事实改由 user-turn 注入件接管），GUI 每回合重建 agent 导致的注入重拼改看历史标记——端点前缀缓存命中实测 82-88%，首字不再每回合付全量预填充。

顺带：会话切换时模型选择器与侧栏同步跟随当前会话实际生效的模型（显示链此前停留在全局值，选择器显示 A 实跑 B 的脱节收口）。

验证：bun test 5106 例全过、tsc 零错；退役后回合流程编译为同步零 LLM 调用（全量测试含 <50ms 性能断言）。

## v4.3.1

**多窗口各自选模型收口 + 凭证被拒首轮止损讲人话**

两个主刀，各有真机出处。其一，多窗口/多会话各自选模型，三轮真机打回后三刀收口：窗口级模型覆盖替代全局单值（模型下拉写自己窗口的会话表，不再全应用共写一个值——A 窗口 deepseek、B 窗口 glm 互不串线）；模型跟会话存档走（重启后模型随 session.json 回来，老档无字段时保持原行为）；窗口级常驻兜底（「新对话」换会话 id 不丢选择，窗口里最近一次选择对新会话生效）；首发定型（从没选过模型的会话不再跟共享全局串线——别的窗口换模型写盘全局，本会话每回合跟着变；首次发送把当时生效值钉进会话表，显式换模型权最高）。LLM 预热目标同步跟窗口模型覆盖走，预热的是你正要用的那个模型。

其二，模型服务拒绝 API key（HTTP 401/403）时首轮即止损：凭证类失败与对话内容零相关，key 不换重试一百次也是同一个 401，不再磨满 5 连败阶梯、不再白烧一轮压缩（旧账是 38 秒后才开口，卡片首行还是「连续多次尝试均失败」）；中断卡首行讲人话先答「到底能不能访问」——网络是通的、服务能连上，但这个 key 不能用于对话（含管理型/provisioning key 只能管账号不能发起对话的提示），服务端原话留失败原因段；顺带修错误串经序列化后引号转义被误判成网关拦截的排除失配。

顺带：会话事件与观测日志三命令挪出主线程——Windows 写文件冻结根治的漏网面，长时间会话在 Windows 上不再因观测写盘冻住窗口。

验证：bun test 5138 例全过、tsc 零错、cargo test 272 例全过、七笔提交 CI 全绿。

## v4.3.0

**人格运行时可编辑 + Windows 写文件冻结根治 + 插话死循环根治**

本版三刀各有真机出处，共同点是都发生在「系统替用户/模型把死了一扇门」的地方。其一，人格从编译期常量变成盘上可编辑：内置人格一直是 TS 源句表，改一个字要重发版——人格本质是产品对「怎么做事、怎么说话」的立场，立场该随用户与场景演化，不该锁死在发布物里。SOUL.md 覆盖层两层落地（~/.pure/SOUL.md 全局层、工作区 SOUL.md 工作区层，同块后者整份覆盖前者，不拼接——两份人格拼起来是精神分裂），启动读一次、会话内冻结（system prompt 惯例），块级容忍（缺哪块不覆盖哪块），内核级生效（任一面校验失败整内核回退内置，半个内核覆盖同样是精神分裂），派生完整性（覆盖后源句表必须仍覆盖 decisionDerivation 与 derivedFrom 引用的全部 id，断裂即拒绝）、红线负向锁（谄媚/陪伴话术清单对覆盖文本同样生效，红线是产品物理定律不因用户编辑豁免）、注入文本同上限 <2000 字符。GUI 经 Tauri invoke 读盘、拒绝走 toast 明示，CLI 直读盘；生效点唯一 activeCharacterProfile()，PromptAssembler 与子代理继承三路全通。同步修掉校验链上的静默真凶：「空数组=通过」契约被 if(fatal) 真值判定打穿，所有覆盖曾被无声丢弃——调用处必须判 .length。

其二，Windows 实机 v4.2.3 长时间写文件整窗冻死（无法输入无法关闭）三层根因全是 macOS 不可感知、Windows 放大的平台差异：Tauri sync 命令内联跑主线程，重活在上=整个 WebView 冻结、消息泵停摆连 CloseRequested 都不跑（read/search/git/session 族早已转 async+run_blocking，写系六命令漏掉——补齐 write_file/edit_file/replace_files/path_info/copy_file/save_file）；tool_call 预览每 100ms 全量重发累积参数是 O(n²) IPC 洪泛（超 64KB 走慢车道：1s 一次+字符边界截断，引擎真实调用走 done 事件不经预览通道，截断零功能影响）；write_file_stream 进度事件每 64KB 一条=快盘短时排队上千条（改 100ms 时间节流，终态 100% 必达）。

其三，Windows 实机工具执行中插话后工具反复输出同样文字、按停停不住、只能打断整个会话。复活环链路：插话落工具执行中时未到 THINK 边界留在 steer 账，用户按停后收尾派发照常跑，leftoverSteers 把残留插话原话重入新回合，模型重发同工具，再停再复活，唯一断链是开新会话。修法=「停止即终局」闸：cancel() 武装 RoundClosePlane，下一拍 dispatch 拦截态只清账不复活（残留 steer 弃、残账转账进队列等下一自然派发点），插话掐流重入同样让路。判例两条：武装态读探针必须只读不清位，清位权归 dispatch 拦截态（否则宿主 finally 提前消费、拦截失效）；引擎重放复用只覆盖紧邻同参情形，插话引发的非紧邻重发是真执行、属于模型决策权不动，配套子代理 stall tick 的恒定 waiting 文案加相邻同文折叠（展示层不再把同一行堆成「工具反复输出」的假象）。

验证：bun test 5116 例全过、tsc 零错、cargo test 272 例全过、Windows 交叉编译绿（x86_64-pc-windows-gnu）、新增 soulOverride 15 用例与 roundClosePlane「停止即终局」4 用例。

## v4.2.3

**语义路由判定前移：九字段即判，散文不再压在临界路径上**

真机归因判例：同端点 opencode 每轮首字 4-5s 体感理想、pure 每轮 7-10s，逐轮拆账锁定 pure 侧固定开销=语义路由这一跳——GLM 端点 15 轮 routeMs 里 11 轮撞满 3s 超时线、判定成功率恰好 ~50%，超时轮 3 秒纯白等按保守档推进。根因不是等待线数值而是判定迟到：路由 JSON 的 decode 大头是 impact/recommendation 两段散文，完整 JSON 闭合要 3.7-5.8s（晚间时段实测），turbo/air/flash 三个候选模型无一能在 3s 线内交齐（decode 速度是瓶颈，换模型无解）。刀分三面：其一，路由 prompt 的 JSON 键序机械重排——intent/complexity/mode/requiresPlan/needsDeliveryGate 与 assessment 的四个门禁枚举（riskLevel/reversibility/requiresProbe/requiresConfirmation）先出、散文殿后，requiresConfirmation 保持先于散文在场是安全前提（rm -rf 类操作的确认门禁不因前移而失明）。其二，新增 parseSemanticRouteEarly 流式前缀判定：九字段齐即构成合法 SemanticRouteDecision 提前交付（散文占位空串防下游 trim 炸），confidence/subagents 缺席走既有缺省语义，模型不守键序时 early 通道空转、完整版兜底无损降级。其三，streamUntilParsed 加 early 通道——early 命中即 resolve 不等流收尾，流尾散文转入后台 drain 原位补进同一对象（评估卡/风险条后读即得全量），超时线只守「判定未出」阶段、caller abort（停轮）即刻放手不吞超时线白等、无 early 在途时掐流防计费的既有语义保留。判定时刻从完整闭合的 3.7-5.8s 拉回「首字节+判定字段 decode」≈2s 量级，3s 线内判定成功率从掷硬币回到常态，plan/probe 门禁恢复每轮在场。turnRoute 侧 preRoute 注释同步说明 early 对象会被后台补全的形态。

验证：bun test 5088 例全过、tsc 零错（新增三用例：九字段即判含门禁缺一不判的安全锁、early 即返+后台原位补全散文/subagents/confidence 的同一引用断言、caller abort 即刻返回不等超时线）。

## v4.2.2

**流超时三刀 + 路由等待线压缩 + 地图瓦片链毒记忆根治（重发布补全）**

真机判例：三个大文档写一个 PPT，模型把文档读进上下文后请求输入巨大，服务端预填充确定性变慢，首块等满 300s 上限超时；重试原样重发同一巨大请求再撞同一条线，两次烧满后中断——重试对确定性慢是无效形状，白烧一次预填充计费。旧中断卡把两种不同的超时混成一句「输出内容过大或输入文件过大」的猜测文案，且「拆小任务」的建议是说给模型的方法、用户做不了；模型下一回合也不知道上次死在等首块，点「继续」可能原样再撞一次。三刀全是机制不是教做事：其一，两种 TimeoutError 按 err.message 的流层 label 分开讲——「等不到第一个块」（大请求预处理慢或端点卡死）与「中途停顿」（链路卡）各自精准散文与独立 reasonCode（stream_timeout_first_token / stream_timeout_midstream，旧码兜底保留），中断卡透传等待时长与次数、细节段透传引擎散文。其二，重试首块线放宽一倍（300s→600s）——第一次保持快速反馈，重试已证明端点未死（块间 120s 线会先咬住死链），物理参数校准不替模型决策。其三，中断时把现场事实（等的是什么、等满多久、重试几次、上下文约多少 k token）作为 internal 消息注入续跑上下文随存档走——怎么继续（先摘要/分批读/直接重试）仍归模型裁决。三刀同步补源码结构锁（三处断言仍锚旧散文旧码，锁件与实码一起上）。

路由侧两刀同批落地：语义路由等待线 8s 压到 3s——hello 这类一句话白等路由 8 秒撞满首块线是 TTFT 回归根因，等待线是路由探针的预算不是首块的（7c8c2eb 判例）；路由缺席轮改中性承载——不再强制探针与注入词表猜测，选路由缺证据时说真话而不是编路。顺带堵一个已知浪费：代理健康行记着死期（7897 死端口 failStreak 238），直连优先主机的代理兜底却照打——瓦片一格几十块，每块对着已知死端口白等一次满超时；现在死期内兜底直接跳过（proxy-first 主机死期翻直连形态保留兜底，直连必败回头撞代理值得）。

地图连日「一直转圈圈」定案与根治：真凶是瓦片源记忆（pure_map_tile_source）只记成功、永不记失败——8 月 carto 直连成功写入起点 5，网络环境变化后 carto 直连死透（恒定 8s 满超时），链每轮都从记忆起点起，直连通着的 amap/tencent/esri 永远轮不到，grid 里命中旧磁盘缓存的 carto 瓦片还 settle 成功持续给「源活着」续命，八轮静默重试全部重演同一结局。修法=链走到头全灭即作废记忆，下一轮从链头重探（同一次渲染内自愈）；记忆从此只记「最近真正成功过的源」。配套诊断三刀让这类问题从猜变读：失败详情全程保留第一跳就回流（不再只留最后一次覆盖前面各源）、fetch_map_tile 逐跳落盘 tile-fetch-debug.log（cache-hit/ok/fail+host+proxy+耗时+err，256KB 封顶轮换）、渲染 throw 补诊断不再空吞。

另修 create_document 报告路径归一：Windows 下 this.resolve 保留输入正斜杠，报告变成 C:\…\docs/报表.xlsx 混分隔符（CI Windows 连红真凶），报告文案统一 normalize 成平台原生形态，落盘语义不变。

验证：bun test 5064 例全过、tsc 零错。

## v4.2.1

**停支执行通路补齐：stop_branch 分支控制工具 + v4.2.0 发布后审视收口**

v4.2.0 的 A2 裁定（复核失败 passthrough 化）把停支裁决权交还模型后，留下「裁决权已交、机械手未配」的缺口：父引擎工具面没有停支工具，模型裁决「该停」时只能软消化（不采纳/不再等/叙述交代），硬停支仍需下一句插话或用户手停。本版补上执行通路——stop_branch 分支控制工具，严格按四分归属切分：何时停归模型（决策），怎么停归工具（机制）。定义与执行住 SubagentOrchestrator（branches 账本私有，call_id 从父引擎自己的委派 tool_call id 或插话附注精确取，同一 id 源）；有在飞支时才进模型清单（branchControlToolDefs 条件在场，GUI CodingAgent 与 CLI cliHarness 两处合并点接入）；pause（默认，断点存档可续）与 abort（终态，产出不入账）走既有点名通路；call_id 不命中回诚实错误并附在飞清单让模型自纠；停支不设权限卡（非破坏，与插话链宿主缝 stopBranchByCallId 同口径）。同版落地发布后审视收口：三路 fresh-context 审视 0 条运行时 bug，唯一功能缺口已补——模型失效处方链的 CLI 生产端断链（此前 CLI 只有消费端读处方，纯 CLI 跑模型失效处方永不入账）：cliRepl 的 Interrupted 臂在 failure_policy_stop 时同判同记，三个调用点全透传，处方经 envFacts 下回合送达模型。另清一批注释失真（providerSelfHeal 头注旧口径、recheckCovered doc 旧口径、直投附注快照语义、promptLayers 死文本与四条失真）并补 modelSelfHeal 测试三覆盖（上限 8 弹旧保新/跨 provider 不误合并/no-next 整行形状）+ 每用例读即清场防御。验证：bun test 5060 例全过、tsc 零错。

## v4.2.0

**决策边界改革首期：触发门槛与流程规则归位「LLM 决策、系统执行」**

网络路由（42 条静态名单）与文件写入（v4.1.5 三刀）已证明同一病根：系统替模型持有决策。本次把判据通用化并清掉两族存量，判据本体（四分归属表+准入铁律：新机制只准回答「怎么做成」，不准回答「何时做」——例外仅物理不变量与交互契约）沉淀为 docs/decision-boundary-2026-11.md。prompt 侧六刀：workflow 段七条步骤流程瘦为四条原则+契约（session_memory 复用/失败换路线/验证与常识核查/危险动作问询，「先读后改」四重重复归一到 edit_file 描述与 work_invariant 交付契约）；output_style 的「Call web_search FIRST」步骤句与「用户嫌结果差五件套配方」退役（never-invent 原则保留并迁 web_search 描述）；task_mode 分阶段方法句退役（BUILD 留交付契约、PLAN 留模式标注）。常驻段纯问答轮 4654→约 4450 tk、动手轮 5185→约 4740 tk。运行时侧四刀：模型失效自愈从静默落盘改配置（5856e63 被否的闭环形状）反转为处方事件——宿主只识别「模型没了」并记处方，下回合经 envFacts 送达模型（GUI/CLI 双面），模型自己改模型库接续或转告用户；插话复核没结论从「宿主代停 covered 支+沉默」改为原话直投父引擎+callId 现场事实随附，与同链路超时 passthrough 口径对齐，两个裁判宕机不再一个直投一个代裁；读图词表覆写（正则强制 question/yolo）退役——它把「分析这张截图并改前端」类复合请求压成只读问答，正是越位的现实代价；策略面五档打法指令（探索/验证/委派/恢复/自主的命令式 prose）改为纯事实件（路由分类+证据行+角色名录「a roster, not an order」+现成方案提示），档位计算保留做观测分类、策略→效果仪表盘语义不变。验证：bun test 5052 例全过、tsc 零错、lint:conventions 过。挂账（未点名不做）：workShapedFallback 口径分叉写明、偏好收割语义改写、研究收束令与 continueGuard 措辞降级、schema 摘工具披露行。

## v4.1.5

**大文件写入中断根治三刀：截断信号透传 + append 分段原语 + 精准截断文案**

真机主诉「写大文件经常直接中断」的真凶不在写入在生成：整个文件内容作为 tool call 的 arguments 由模型逐 token 生成，OpenAI-spec 链（DeepSeek/GLM 等国内常用全走此链）的 max_tokens 默认只有 4096，大文件必然在半路触顶——JSON 参数不完整，回合中断。引擎对半截 tool call 放弃本是对的（半截 JSON 无法安全续写），错在截断后模型只拿到含糊的 invalid-arguments：不知道真因就原样重试再撞一次。工具描述里早已写了分段建议，但劝导对自信模型空转，机械上限才是根因——修法全是机制不是教做事。刀 1：OpenAI 链默认抬到 8192（DeepSeek 上限正好、大多数端点的公共交集，32768 会在 DeepSeek 直接 400）。刀 2：write_file 新增 append 参数双端落地（Rust OpenOptions 追加写 + 流式进度同支持 + CLI appendFile），大文件可分段写入合并，append 时 diff 视图=旧全文+追加段、撤销快照天然兼容。刀 3：Rust 流透传截断信号（finish_reason=length / stop_reason=max_tokens 归一；截断标记常在最后一个 chunk 且彼时 delta 已空，必须先于 delta 提取捕获），引擎对「截断 + 参数 JSON 解析失败」的调用不进执行池，合成结果直接写明出路（用 append 分段），空参数算合法无参调用不误判。验证：cargo test 272 全过（新增 append 行为锁：续写不覆盖/缺文件新建/非流式同语义）、bun test 5053 全过。

## v4.1.4

**执行器线收官（P2-3~P2-5 五刀）+ 插话诊断三单清账 + 注入面围栏卫生**

执行器线三刀连落：截图进上下文（ToolResult.images 通道四处接线，视觉回环闭合）、呈现逃生舱（```html 围栏卡落盘 asset:// iframe 渲染，无 node 依赖 WebView 与 Bun 同码跑）、本地无 key API 服务全链打通（isLocalEndpoint 判定单源 + 空头净除）。P2-5 绞杀者三子刀收官：劫持检测跨语言双锁（数据锁比对 Rust 源码表 + 行为锁两侧同 fixtures）→ web_search 执行单源化（TS 单源编排 + 原语注入双端接线）→ 公共 API 解析器收敛（web_public_api.rs 1318 行全删，消费者图谱保三留守函数）→ path_policy 注入点上移（impl/pathPolicy.ts 单源 + PathPolicyFs 原语注入，三真实分叉收 Rust 权威语义，行为锁平台结构按语言可达性定：posix 段全平台、windowsOnly 段 TS 全跑/Rust cfg(windows)、expandTilde Rust cfg(unix)）。诊断面清账三单：replay 脚本 import 已删导出（离线通道随机械路径退役，--llm 契约遵守率通道保留）；passthrough 原话直投在诊断面板被误标成「裁决器」徽章（独立成桶细分文案，不把没判说成判了）；收割按钮恒收 0 不是 bug 而是正确终态没被 UI 跟上（审计疑点家族 2026-10-28 退役后 auditInsertionDecision 恒空）——按钮/疑点标签/趋势区/模块/CLI 脚本整链退役，存量收割语料资产保留。注入面围栏卫生：压缩摘要/rehydrate/记忆条目的长度截断可能停在 ``` 围栏中途，未闭合围栏会把之后的提示词吞进代码块读（渲染侧同族判例 0b5679f 的另一半）——补收栏修法内容无损，session_memory 逐条入口判定防条目间假配对。

## v4.1.3

**双腿 P0+P1 八刀 + P2 执行器前两刀：模型自知、度量门、执行归一起步**

「双腿走路」蓝图（docs/two-legs-plan-2026-11.md）P0 全落、P1 落其六、P2 开工两刀，余项（W1b-3 Responses 真机、W2b-2 矩阵真实 key、长时程 fixture）全被真机或真实 key 阻塞而非代码未完。自知腿（W1）：模型代际知识收进能力 manifest、manifest 空档由端点 /models 元数据自探测补齐（读数按 provider::model 缓存、换端点即失效）、能力事实走事件驱动 envFacts 注入无常驻行、预算档补已退役 moonshot-v1 系（窗口真值由模型 id 自描述）、内置 Anthropic 官方 provider。度量腿（W2）：评测报告补过程指标；发布门加 sanity 档——LLM 冒烟读数必进 release body（可见性门而非数字门，生效需 repo 设 PURE_EVAL_API_KEY）；frontier 档首两 fixture 落独立套件（装自我验证与契约传播，v5 基线表不动）。信噪比：web 工具提炼层两端接线、搜索 snippet 加帽、缓存截断不再静默。执行器线（W3/W4，D1 拍板=A=TS 单执行器）：git 五工具归一 TS 单源、run_argv 原语落地（Rust 面 3→1，契约测试单份两端生效）；browser/screenshot 工具落单源实现层——零 node 依赖 WebView 与 Bun 同码跑，共享 headless Chrome 会话常驻、5min 空闲关闭、死会话自愈，ToolRuntime 原语面扩到四（run_argv/resolveExecutable/launchHeadlessChrome/writeArtifact），Rust 新增 find_chrome/launch_chrome/save_artifact，不做 SSRF 拒绝与文件工具同契约、唯一纪律是不绑外部调试端口。W4 视觉闭环的执行面就位，截图进上下文（P2-3）为下一刀。

## v4.1.2

**提示词审计 A/B/C 三批落地：真 bug 修复 + 教学搬进决策点 + 常驻面去重**

提示词全面审计（双 agent 产出 A/B/C 三档）本批全落。A 档三件真 bug：adaptive 策略卡的委派信号脱钩——roles 行在 delegation=none 时照排、research/design 角色不看复杂度、路由自声明 simple 仍给人选，简单单线程任务被过度编排（文案改判据教学、roles 行与 delegation 联动、信号层复杂度门三层修）；「用用户语言」教学散落八处——独立调用点（插话答复/确认问/语义路由）是唯一载体保留，主会话冗余六处删，思考语言仍走动态 tag 机械通道（3c069dd 实证静态教学拦不住，不采信审计的判删意见）；session_memory 注入面策展——模板 lesson 双写在例行成功回合写样板噪音，压单行事实、procedure 只在反常回合写。B 档：capabilities 块的工具一行简介整体退役——与 toolDefs 的 description 两份同源，且对 deferred 工具教调用语法而模型看不见（2026-10-31「教模型调用看不见的工具」同款形状反向）；教学全部住工具 description（选工具时恰在眼前），deferred 存在线索由 discover_tools 常驻描述承载；public API 目录常驻段退役迁 web_public_api/web_fetch description（数据查找失败那一刻模型正看着这两个工具）；workflow 删三处与其他面重复的教学。C 档：ledger「先查账再开口/动手/立计划」时机判据焊进 session_ledger_facts 注入头——素材到场的一刻才是决策点，判据机械在场，稳定区 protocol 保持双通道。附带：lesson 落库截断卫生——字段级预算取代整行硬切，不再词中腰斩直达模型。

## v4.1.1

**块级串行时序 + 桌面贴图断链修复 + 提示词判据两刀**

时序定调收敛为通用块级串行不变量：对话流内任意相邻块 a→b，不管 a 是文字、图片、图表还是地图，a 在 UI 显示完成（含渲染终态）才轮到 b。完成面此前按形式分批渲染（svg 全部→chart→map→…），形式间乱序、同形式多块也不保序——改为文档序 dispatcher，逐块「claim→渲染→落终态→放行下一块」；流式面补上最后一个缺口：图片 gate（img load/error 前后块不上滚，图加载完才撑开布局，不再跳屏）。冷会话恢复与回放保持整屏批序——用户不在观看生成过程，逐块严格等待是纯开销。桌面 anthropic 协议直连时用户贴图断链（OpenAI image_url 块没有转 anthropic base64 图片块，模型看不见图）——补双辅助转换，非 data URI 或畸形输入原样透传不静默丢。提示词两刀：落盘禁令换成交付判据（旧禁令把「脚本产图→内联引用」这条活通道整个压死，改为判据——图必须可见在回复里，脚本产物以 `![desc](绝对路径)` 内联引用）；图表选型补人类读图判据（趋势/时间序列→折线——人眼沿折线读趋势、不跨柱读；类别比较→柱状；占比→饼图；两变量联动→散点），判据随 DSL 同源在场，卡与随附层一处改两面生效。

## v4.1.0

**表现形式库全套（刀 3–6）+ 感知手脚 + 时序硬保证 + 瓦片路由脑**

表现形式库两刀连落（蓝图 `docs/presentation-capability-library.md`）。刀 3 组合式自定义：`~/.pure/config.json` 写 `presentationCards` 键即注册自定义视觉形式——`{ id, base, 只写想改的字段 }` 得到一张完整卡（判据/交付/细则全继承 base），自定义围栏 tag 挂 base 既有渲染管线（零新渲染器）；真实源在盘上 config.json，agent 可语义自加卡、GUI 回合活检热生效，真机验证 agent 自加卡全程自愈（缩进写错归因重试、写后实测解析）。刀 4 投影降级器：chart/map/paint 在 CLI 与外部渠道不再裸 JSON 直出——新增 `formProjections` 三投影器（bar/hbar/pie → ASCII 条形图、map → 标记/航线清单、paint → 形状清单），解析失败一律回退源码（绝不产出错图）；CLI 流式与一次性转换、渠道 text 降级、目录 surfaces 文案三方同源锁（卡声明 textFallback ↔ 投影注册表 ↔ surfaces 文案），测试当场抓到 charts/leaflet 别名无投影的真缺口。版本笔含 4.1.0 五件套。

## v4.0.3

**委派编排补体量拆路触发 + 文档资产对齐**

借鉴 Claude Code「量检测→拆路并行→只收结论」编排形态：fan-out 规则补体量触发（素材量大到主线自己消化会刷屏 → 拆自包含只读子块并发派、主线只收结论），闸门正则补盘点/通读/批量类请求；回流格式纪律核实已在（subagentReportNote 全角色挂载）。同版完成文档资产整理：32 份被超越的老旧设计归档 `docs/archive/`（取代链与归档规则见 archive/README.md）、新增 docs/README.md 活文档索引、README 版本徽章与供应商清单对齐、CHANGELOG 补齐 v3.3.15→v4.0.2。

## v4.0.2

**内网网关拦截讲真话终点：SWG/代理阻断不再读作「程序中断」**

真机判例：公司 NetentSec SWG 策略阻断 LLM 请求（403 + 网关自产页），重试阶梯磨完后终点只说「连续多次尝试均失败」，用户误读成 pure 出故障——实际源站从未被够到。四层修复：`netGuard` 新增 gateway 分类（403/401/451 锚 + 网关特征词，置于 network/auth 之前防抢类；API JSON 403 仍归凭证问题）；gateway 类连续 2 次即定性止损、不再空磨 8 轮阶梯；中断终点出专属拟人文案（被谁拦、能做什么：拆小任务/减附件/换网络/找管理员放行）；拦截页线索剥 HTML 后随文案透出。

## v4.0.1

**死路退避指数化 + 「已连上模型服务」语境化**

「一直出现已连上模型服务，等它开口」根因闭环：固定 5min 死路 TTL 让真死路每轮被选回首选 → 每请求 failover + 退避重试 → connected（重试后才发的信号）每轮点亮，呈现上读作无来由等待。两刀：死路退避 5min×2ⁿ 封顶 4h、成功清账、失败连击跨路共享；connected 文案带重试语境（「链路抖了一下，重试后已连上」/「首选链路不通，已换备用路连上」），不再无声闪现。

## v4.0.0

**框架改革四期全落：prompt 只留原则，方法论改载体，裁决权下放模型**

沿框架改革 v2 蓝图（`docs/framework-reform-2026-11.md`）一次收口：形态判定归还语义路由，删 250 行形态正则族，宿主不再用词表猜用户想干什么；引擎收执话术全族退役，宿主动作交给面板呈现、叙述归还模型；常驻段分流转载体——教条不删，住进工具描述与按需闸门；工具 deferred 化——常驻工具表只带日常回路，长尾与 MCP 走 `discover_tools`；失败恢复深改——count 混账分型 + repeats≥5 强制隔离；世界状态分区化 diff 渲染，状态不变只发一行指针。

## v3.6.x（3.6.0 – 3.6.7）

**韧性五刀、设置全链路对齐、渲染提速、框架改革 v2 蓝图**

- 工具 schema 上线前清洗 + 被拒不死（rea 坏 pattern 400 判例）；工具错误不再放大成任务停止（审查判例五刀：context 只数 llm_error、relaySkip 不入账、rate-limit 退避、stop 带理由码）
- 设置必须被遵守：权限与工具开关全链路对齐；GitHub 加速测速跨 IPC 字段归位；设置面板全面 agent 可操作（盘上 config.json 为真实源，写前字段级合并 + 回合边界活检）
- 渲染三类提速：地图池化熔断、图表 SVG 缓存、生成图落盘；地图半截围栏截断卫生；编辑重发让位；思考卡续写不裂卡；子代理 watchdog 不再误杀自愈静默
- 插话直投不掐断在飞委派；流超时分类结构化 + 重试退避；任务级破坏词不再弹确认卡

## v3.5.x（3.5.0 – 3.5.4）

**网络智能层四期全落**（`docs/network-intelligence-2026-10.md`）

自主找路 / 代理降候选 / 过程静默真话终点：路由脑接管选路、预热池 + 谁快用谁、web 抓取后提炼层（超长页面压成要点再进主上下文）、本机绝对路径图片走 asset protocol 渲染、GitHub 加速默认智能 auto（证据驱动，尸检覆盖 + 同路成功清死标）。

## v3.4.x（3.4.0 – 3.4.9）

**插话架构 v2 全落地 + 框架改革一期 + 会话楔死根治**

- 插话 v2：软暂停闸、九类 relation、taskState 结构化、真暂停链、收执现场化、重入静默化
- 框架改革一期：插话薄机制（字面网全删、收执随裁决走）、插话端口契约 `interjectionPort.ts`、UX 三刀（首响 2.5s 上限、回显呼吸点、随时插话）
- 会话楔死根治：结构性发送失败压小重试、真窗口学习、止损抢救转录
- 路由学习死路半边 + failover 事件落学习表 + 快速救场静默；输出预留占满窗口时钳回 75%；断网首字静默说真话
- 图标回归 macOS 规范边距；外观设置「显示思考过程」开关

## v3.3.15

**差距分析（截至 2026-10）与提示词分层审计入库；mermaid 12.2.0 升级**

## v3.3.4

**蓝图第 3 期开刀：待办队列随快照走 + 缺口②机械排除 + 现场收执 + 观测埋点**

插话框架审计之后的「最小化改进」落在三刀上：E6 让重启不再丢排队与押账的活，缺口②把「已收工支被点名取消」从提示词约束升为宿主数据移除，收执则从放之四海皆准的固定话术改由裁决器结合现场写。另一路在飞的观测埋点与路由 advisory 信号同期收进本版。

**持久性（E6 最小核心）**
- 待办队列与押账插话随会话快照走：`RoundClosePlane.snapshot()/restore()` 深拷贝出账、只装空账（非空拒收，宁可丢一份旧话也不养双真相），`SessionUiState.pendingQueue` 以可选字段向后兼容；重启后按「继续」条同拍重建队列卡，押账不建卡（d0c2da4）
- 顺带堵两处既有缺口：切会话不再把上一会话排队的活带进本会话收尾派发、也不再把重建的卡渲染进已脱管节点（d0c2da4）

**插话协议**
- 缺口②机械排除：已收工支被点名取消时产出整体离场——按 `toolCallId` 定位那路的工具结果换墓碑，引擎上下文看不到产出，界面委派卡与转写不动；`strip` 落空按没剔处理，不预支「已剔除」的说法（2469be2）
- 现场收执：裁决器判的那一刻顺手写好给用户看的一两句（点名实际对象、手头的怎么办、接下来怎么做），解析非空才收、封顶 240 字，固定口径降为兜底——停支没停成、已早派这类只有宿主知道的事实仍由固定口径压过现场话术（d092dd8）

**观测与路由**
- 委派启动与插话阻塞埋点进 evolution trace、工具结果摘要走旁路收集，不改现有 UI 文案与呈现（8bdc369）
- 文件改动 × 多 agent 的 advisory 信号 `fileMutateWithSubagents`：只做轻微倾向标记，不改路由判定本身（34b5084）

## v3.3.3

**常驻提示词大头切片 + GUI 生产构建闸 + 任务类型打点**

把每轮都在付的常驻上下文瘦身：capability_gap 与 multi_agent 两块大头改成「守门常驻 + 细则按需」。同时补上 GUI 生产构建闸——v3.3.3 首轮 release 三平台全红暴露的流程缺口，bun test 全在 node 侧跑、ci.yml 不跑 vite build，浏览器图的污染只有 tag 时点才踩到。

**常驻切片（capability_gap / multi_agent）**
- 安装路径梯与委派机制段改为尾区按需装配，常驻只留行为的守门句（拒绝禁令、触发测试与例外）；切片与原文逐字相等有测试锁，闸门补「装＋空格＋英文工具名」高频漏型（487f9dd）
- 同口径四树 A/B 实测：普通请求系统头 -4.75k（CLI）/ -7.0k（GUI），要装/要识别的请求几乎回到旧全量口径；同批随入 turn 路由硬化与 GLM 判类走关暗思考（487f9dd）

**构建与 CI**
- trace.ts 改浏览器安全：演化痕迹打点原静态引入 node:fs/node:path 被卷进浏览器 bundle，vite 具名导入判死；改动态引入 + process 守卫，node 侧行为不变、WebView 静默 no-op（92a3b8c）
- ci.yml 补 GUI 生产构建闸，放在 ubuntu job 的 typecheck/conventions 之后（33d44d6）
- 真跑用例显式 60s 超时、`{ timeout }` 归位到 fn 之后（bun-types 契约是 `(label, fn, options)`）（cbea1b0、3cf871d）

**最小化改进**
- 任务类型识别（taskKind，通用任务保守降级）、演化痕迹只读打点、大结果摘要 toolDigest（502f49c）
- 工具消化窗口从泛化等待细化为「点名工具 + 体量 + 秒数」，read_file/read_files 补长读实时行头（ee62061）

## v3.3.2

**能力面审计三缺口全修 + Windows CI 五连红清零 + 评估卡确认闸**

自获/自修摸底之后，能力面三处缺口一次补齐（CLI 装载外部脚本工具、GUI MCP stdio 运行期自愈、skill 安装版本戳），随批把「高风险确认」从发送前弹窗挪回对话里等一句。发布前后则清掉了 Windows 上连红五轮的根因。

**能力面（审计三缺口 + 两小遗留）**
- CLI 装载 `~/.pure/tools` 外部脚本工具，补齐与 GUI 同一能力面；`getTools()` 顺带给 EXTERNAL 开可见性口（13af027）
- GUI MCP stdio 传输补运行期自愈：Rust 侧判死丢句柄、TS 侧摘 spawned 闩，子进程死后下次 send 懒重生（42a4a8f）
- skill 安装加版本戳（正文 sha256 前 12 位，TS/Rust 同算法），三入口统一「同名即更新」：同 hash 说未改动、异 hash 报旧→新（25bf140）
- 换源：全 5xx 选优时 warnings 说破口径；工具链脚本不再 `bun upgrade` 浮动，改走安装器 `bun-v` 参数（fb73f82、d6834ac）

**评估卡与确认闸**
- 节点内容全部取自这次分析自己的结论（impact/recommendation），代码只出结构标签；高风险回合先把判断与影响摆在屏幕上、停在对话里等一句回复再继续；发送前的本地关键词模态窗下线（58fea99）

**Windows CI**
- 两枚真凶：`createTools` 的 workspace 绝对性判断改平台感知 `isAbsolute()`；测试里假 `invoke` 对未列举命令改抛错，掐掉跨文件 mock 污染（68e2ba4）
- 沿途加固：Windows 内建 shell 走系统目录绝对路径、`execute_command` 迁 node 子进程 API、skillHub 四处 AbortSignal 补特性检测回退（44b6541、f64a25b、f8a2c5d）

## v3.3.1

**MCP 动态能力工具补 register + 插话资源提醒与收执纪律 + PPT 等待反馈与评审边界**

在 3.3.0 六批审计之后，一批真机判例驱动的小刀：MCP 走出「搜不到候选就无路可走」，插话收执不再写死模板，长内容生成的空档有可读反馈，非代码产物不再被套上代码评审。

**MCP**
- 新增 `register_mcp_server`：name+transport+command/url 直接注册、持久化进 `config.mcpServers`、当场连接，无需候选命中（0d2a440）
- 治本发现：`ToolRegistry.getTools()` 的纯公开名过滤把动态能力五工具与 MCP 发现工具全滤掉——workspace 模式的模型清单走这条路，「没有工具」在那种模式下是实话；开口为 `isPublicToolName || isDynamicCapabilityTool || Tags.MCP`（222913a）
- CLI 接线动态能力工具：`CliCapabilityToolAdapter` 组合适配器 + skill/MCP 搜索复用既有出口，与 GUI 对称（222913a）

**插话协议**
- 资源提醒按「方法切换」处理：分类器新增 `method_switch`、硬要求 `cancels_part` 对它 OFF，宿主走专属路（在飞支 PAUSE 存档、押账重入），收执绝不碰取消话术（00c7c9b）
- 收执去解释化、协议层立「怎么说」总规则：回话要续着本场对话说、点名它碰到的具体那件事，反模板硬句收尾（47dc0d8）

**真机判例**
- PPT 判例两刀：长静默 hint 回指模型正文最后一句预告并原地升级时间预期（守否定性弱断言纪律）；语义路由补 `code_reviewer` 的 `involvesCode` 门，非代码产物不再被派代码评审（f48024b、5ce6c1e）

**CI**
- 外部下载器 stdio 无人读导致 Bun 1.4.3 Linux 下 child 'close' 永不触发：三处 spawn 后排干两侧管道（07c2b40）
- 换源测速用例按「有效响应」契约重写坏候选、去掉时序依赖（35515f3）；钩子用例把 Windows 冷启动烧在断言外（9df0565）；CI 的 Bun 版本钉死 1.4.3、5xx 源垫底参赛（7105c74、713f5ec）

## v3.3.0

**人格轨道六刀落地 + 真跑错误清单收口 + 代码审计六批**

人格轨道从立项走到可分档做事：内核、表达、判例、第二内核、分量判读依次落地。同期把一份真跑错误清单里的断档逐条修掉（错误学习、失败产出抢救、队列搁浅），并对全仓做了一轮分七批的独立代码审计。

**人格轨道**
- 性格内核落 v3.3.0：CharacterProfile 收拢散落旋钮（默认值 = 现行为原样）+ 内核叙事与表达面两条注入通道（`character_core` / `character_expression` 两张 fragment）（7e08441）
- 人格判例集：行为探针替代金句匹配，`eval:character` 上任（b7b2769）
- 第二内核「工匠慢线」：决策面刻意不等于快线，选择器接通 GUI/CLI，漂移探针上岗（7ba1f62）
- 分量判读（刀 6）：draft/spike/production 三档做事方式 + 交付直达卡，轻档不进全量交付闸（9a0c815、c7b67d7、ba9a657、ebb821c、7cff9ca）
- 反问-答复断点的会话级档位携带（刀 7）（d9bfd17）
- 轻轮次思考 ghost 撤除（刀 8）（2f575d3）
- 产物形态信号：轻档交付标记与任务类型识别，让「做个 PPT」不吃全量交付链（刀 9）（e2660d5）

**真跑错误清单修复**
- 子代理失败结算体带回部分产出，失败卡不再吞掉跑到的内容（b943494）
- 错误学习三缺口收口：教训即时落库、transient 豁免收窄到同参、探索性失败不配教训（c216ebf）
- 机器级教训通道：环境/网络类教训跨项目可见，大 repo 安装策略成第一条种子（3ed6dce）
- 待办队列搁浅：auto-continue 链每个死亡出口都补派发一刀（df4ac10）
- 回合落定赶在收尾派发前提交，队列接替不再吞掉主任务的 SETTLED（57f8b93）
- save_file_binary 路径收口：相对路径锚工作区，报告与写入同一路径（0bea3ec）
- 后台日志「引用悬空」给结构化出路、排队文案改「自动处理」、插话协议补「注记是指令不是措辞」（728f34a、a7cb41a、bd4ff95）

**代码审计（六批）**
- P0 四缺陷：web 缓存截断落非字符边界 panic、Exa 日期字节切片、分块下载 fd 泄漏双写、工具执行协调器误释放他人锁（57a4698）
- 分块下载完整性三缺口与锁接口签名（4606f79）
- 悬挂定时器 ×10 收编共享 `settleWithin`/`withTimeout`（3d5f4df）
- 内存泄露六项收口：冷会话回收、Leaflet 地图持有、approvals / 委派账 / taskScript / MCP 子进程（1151899）
- 逻辑 bug ×8：权限门把 MCP/外部脚本判只读最重，另含外部工具裸插值、机器教训漏 confidence 闸等（aca276a）
- P1×4：headlessChrome 启动截止、userHook 孙进程扣住超时、cli 入口吞错退 0、二次 Ctrl-C 被吞（3976db2）

## v3.2.0

**手机只读会话总览 + 频道密钥断桥修复 + 下载卡片路径收口**

3.1.2 之后的四笔真机修复与新页面，外加 README 补上 Windows 与通道网关叙事。

**手机只读会话总览**
- gateway 事件账本落盘 + webchat「会话」栏与只读端点：`eventSinkFor` 透传、`sessionViews` 状态推导、`GET /sessions` 与 timeline（6394845）

**通道与凭据**
- 频道密钥断桥修复：GUI 落 secret 时同步补账户 Ref 指针（channelSettings.ts 一处，三家通道同刀）——此前 gateway 只认明文或 Ref，两头断桥直接跳过通道（8143452）
- QQ 取 token 报错带响应体：HTTP 200 包错误不再丢真因（4a9492b）

**下载路径收口**
- 下载卡片报的路径必须就是写入的路径：`expand_download_path` 抽成可测纯函数，`reveal_path` 返回 `{opened, stale}`，`resolveDownloadOutDir` 对齐 GUI 口径（8bdcd25）
- downloadOutDir 测试归一 Windows 路径：期望值由 `node:path` 推导（85ceef1）

**文档**
- 版本定稿 3.2.0：四处版本号同步，README 双语补 Windows（NSIS）与 IM 通道网关叙事（476e59d）

## v3.1.2

**设置页合并与打磨 + 自绘窗口皮肤 + 人格轨道立项**

窗口与设置面的一批体感收拾，加上 CI 发布闸门修复与人格轨道立项。

**设置页**
- 频道与 Gateway 两页合一（菜单更名「网关&频道」、状态三列、返回按钮贴左），header 左右内边距、依赖项区块、定时任务页、网关页去卡套卡逐处收口（f98bb15、92f4844、56c86d1、362eb11、a1e56b9、448a05d、9567228、b0f4e1f）
- 计划裸 JSON 上屏修复、插话决策日志动作组溢出卡片边界修复（73893e6、28ab3a3）

**窗口皮肤**
- 换自绘皮肤：去原生边框，统一标题栏与三枚窗口键；标题栏与 body 融为一体、整窗圆角收到 4px→6px，补 Tauri 能力授权与 capabilities 再生成；标识去紫（墨蓝夜色底 + 冰蓝钻石），图标位图重出（d85ca1b、87cf967、f3187b9、3a53de0、cd91eca、5b00c1d、fe43d8b、6a71f98）

**人格轨道**
- 立项：性格内核蓝图落 `docs/persona-core-upgrade.md`——第 0 层性格内核 → 双投影，刀序列五刀、红线五条，调研证据来源全部核实（e2f3f46）

**CI**
- 发布闸门修复与版本定稿：CI 自 2026-10-09 起连红（bun `latest` 浮动 + Windows 独有病灶），学习表跨文件污染改一次性 host、四处 Windows 路径病改 `fileURLToPath`/posix 归一，产品代码零改动（94057e3、6884987）

## v3.1.2-alpha

**网络打通（诊断 + 换源 + 镜像改写 + 统一出口预算）+ 执行效率改造八刀**

本窗口先以 3.2.0-alpha 开线，做的是网络打通与执行效率两批结构改造，收版时按「3.1 线上的效率与编排打磨」改回 3.1.2-alpha。网络面从根因诊断走到统一出口预算，效率面把执行链上的八处病灶逐一收掉。

**网络打通**
- 路由层修复：`HOST_CLASS_RULES` 三层分类 + 后缀卡点边界、学习键归一 + 30min TTL、全部出口统一走 `runRouted`；另落 `diagnose_network` 四步分层诊断与 `switch_package_source`（chsrc 核心能力做成工具，journal 先于写入）（5d4aea1、afb6ed1）
- S2 单请求改写：`sourceRewrite.ts` 只做字节一致改写（GitHub→codeload、npm→npmmirror、PyPI→阿里云、Go→goproxy.cn、HF→ModelScope），下载链网络类失败后自动换镜像重跑一次（1a84b18）
- 改写扩表：Maven Central / crates.io / nodejs.org 三条，逐条用全文件 sha256 比对原站与镜像（963619a）
- 方向修正：镜像退为兜底、打通优先——出口路线 × 退避重试展开四步、预算 75% 后切镜像（89c167f），撤销「入口即切镜像」（27fdead）
- 打通预算推到全部 HTTP 出口：GUI `runRouted`/`runRoutedSurface` 三步、CLI `cliFetch` 同口径且只对幂等方法重试（7a0db40）
- 出口分类面两处缺陷修复、MCP HTTP 出口纳入统一出口、LLM 连接层失败立刻换路、修掉刀 2 的 POST 回归（7eafbc5、e7b8fdf）

**执行效率改造（附-6 八刀）**
- 刀 2.2 插话追加早派：挂号即派，汇合等待从串行叠加变并行取 max（a3e1fa6）
- 刀 1.2+1.5 修复轮失败步起重跑其后全部 + 验证超时分档（b443987）
- 刀 1.1 验证清单：计划声明、宿主白名单把关、按参数执行（5be1be3，8e8e989 补 typecheck）
- 刀 D1 read_file 真杠杆：默认头 N 行 + 总行数 + 建议范围，Rust 入口补行范围参数（cd9b098）
- 刀 4.1 缓存固化：插话判例 system 逐字稳定，现场投影移 user 消息（245f15a）
- 刀 3.1 事件驱动攒批：思考窗重想在飞不掐流，收口一次带上全部（cd36cf6）
- 刀 4.2 判例轻档：插话分类 / 聚焦点名 / 语义路由接 `phaseModels.judge` 轻模型（9a10313）
- 刀 1.4 工作区探针会话内缓存：机械指纹不变直接复用（0443519）

**插话与权限**
- 取消类插话真正停住在飞支：单支兜底、匹配面补 role、收执诚实化（0917428），随后重做为「模型指认 callId、宿主执行」，删尽宿主侧停支文本匹配（a34c04b）
- 权限立场不再随请求风险翻转，高危护栏移到操作分级的 danger 档（e7b3752）

## v3.1.1

**自进化飞轮首圈转通 + 插话协议第 3/4 期收官（持久性 + 会话账本）+ 上下文 9.1 反应式压缩与重注水 + 真机体验修复**

beta 毕业为正式版后又走了两期插话与一刀上下文：第 3 期把断点与暂停态真正落盘，重启不再丢续跑档；第 4 期「账本」给「不重复问、不重复做、不重复规划」配上能跨回合跨重启翻的三本账；上下文侧补齐被 provider 拒收时的原地反应式压缩，以及压缩之后按盘上真身重注水。进化闭环同期在真实项目上第一次完整走通——收割→起草→多数票门→A/B→落盘，首个 overlay 真实 ALLOW。

**进化轨道**
- P1-1 首次真实 ALLOW 达成：收割→起草→门→A/B→落盘全环转通，code_reviewer overlay 首个落盘（2d49513）
- 收割器补断点续收：盘上已过门的案例不覆盖不重收，编号接着排（15b2060）
- overlay 驱动器显式 --provider 时跳过 config 顶层 model：别家的模型名喂过来就是 400（34556ca）

**对话智能（插话协议第 2 期）**
- 分支级继续收口：续跑收执诚实二分——命中存档明说「从存档断点（第 N 轮）接上」，没命中老实说「没找到存档，会重新跑一遍」，不再悄悄从头跑（d2d20bc）
- 中止产出剥离从教学升为机制强制：被中止支的三路中止结算体剥离 finalOutput，父上下文没有材料可入账；失败路不动（d2d20bc）
- 观测收口：分支账进统计面板与导出报告、turn_settled 带逐条分支明细；relay 上游被起飞闸拦下时下游不再误报「执行失败」，改说「派出前已被用户收掉」；模型侧回放器补 2 条分支止损判例（TC-10/11）

**真机体验**
- 内置 provider 卡不再渲染删不掉的 × 删除钮（原「删不掉却弹已删除」是说谎的 UI）
- 设置面板返回箭头顺收回方向翻转；附件预览关闭钮放大到可点清
- 思考语言机制化：按用户输入的主要文字判定语言，显式指令幂等挂 system prompt 尾部——中英混杂看主要文字，思考不再习惯性跑英文（3c069dd）
- 下载卡片「打开所在文件夹」改为整路径 reveal，修掉路径错打开（dfe6ba5）

**对话智能（插话协议第 3 期：持久性）**
- 子代理断点落盘：GUI 换 TauriCheckpointStore，重启不再丢续跑档（c0658df）
- 暂停态落盘，重启后重建「继续」条（49afa0c）
- 整树续跑出对话流回执，接断点还是重跑一眼可见（85261aa）
- 血缘号 runCount 落盘，续跑第几次跨重启数得清（3a7e4ae）

**对话智能（第 4 期：账本）**
- 三账数据核 asked/done/plans 落地：澄清指纹对空白尾标点不敏感、动作指纹对参数键序不敏感，模型有了能跨回合翻的账（e7bf897）
- 账本接线进真实交互流：委派结算记 done、计划卡两分支记 plans 状态链、旁答与澄清问记 asked，澄清回答由 logDecision 窄启发式回收（8c92f82）
- 账本协议进 L1 稳定区，素材走 user-turn 注入并随快照持久化——预算压力下被丢的恰是「用户答过什么、做过什么」，丢了模型就该重问重做（51f5918）

**上下文工程（9.1）**
- 压缩估算计入工具调用参数，修掉压缩后确定性 400 的会话死锁：长任务请求体的大头是工具参数，估算只看正文就会裁剪失明（c0bc88e）
- 反应式压缩：provider 明确报上下文超限时，轮内比预算更狠地压一轮并重发同一轮，有界两次；真压不下去的仍按原措辞停止，重试对用户透明（6b4a8de）
- L3 压缩后重注水：压缩丢掉的消息里混着本会话写过的文件，压缩后重读盘上真身并重述活跃计划/todo，模型不再对着摘要的记忆改（6b4a8de）

**测试基建**
- notify 测试的 DOM 探测从 window 换成 document：残留 window 让 ubuntu CI 连红（c3b2b1b）

## v3.1.1-beta

**双宿主全量测试集收官 + 产品核两 bug 修复 + 收割门结构断言化**

alpha 之后：44 条 Agent 测试集在 CLI 全量 91 会话与 GUI 真壳 10 条精选两面跑完（零崩溃、红线零 FAIL），收割自洽门在真实数据首跑暴露的脆断言问题修掉。

**测试抓出的产品核修复**
- 空白输入不再炸提示词装配：fragment 空内容契约在装配层收口+占位符兜底（109a5bf）
- 自动续跑的代劳「继续」不再在恢复的历史里冒充用户发言：internal 标记穿引擎轮入、落到存档，补运行时守卫（a866036、51609bc）

**进化轨道**
- P1-2 overlay 回退护栏收尾：CLI 判定/出卡/恢复面板三缝补齐，装载侧双层错位修复（d7c3de2）
- P1-3 held-out 留出集建成：8+1 题，进化主张有了样本外读数（13036c7）
- 收割自洽门改结构断言 + K 次多数票：措辞级断言在原文支撑预滤处毙掉（不再白烧 base 重跑），门跑 `--gate-runs` 次过半收录、与判定 LLM 抖动对冲（ede3c79）

**控制面（S2 收官）**
- 暂停宽限收口 upgradeToHardStop：暂停信号可升级硬停，控制面抽出七步完结（21435ac）

**测试资产**
- Agent 测试集三件套入库：44 条用例表 + CLI 回放器 + GUI 真壳驱动器（e0ad852）

## v3.1.1-alpha

**13.2「编制」闭环 + 呈现去话术 + 停用门**

3.1.0 之后的四天：角色的生成与退役这一列补齐（五类进化产物至此都能自造、可度量、可裁决、可退役），对话呈现撤掉仪式性话术，生成工具补上说门狗，进化主张补上样本外读数。

**13.2 完结（角色生成 → 准入 → 归档）**
- 模型起草角色 manifest（与确定性草稿共用三道门：同一校验器 / 同名拒覆盖 / 落盘前确认）
- 观测切片可注入可委派角色面——生成角色的委派记录此前一条都进不了建议卡/阵容表/成本视图
- 试用制准入：旁挂账记父角色，拿父角色自己的战绩当基线，父子任一方不足 5 次委派一律不裁决；够格转正在阵容表点确认
- 归档：样本够且不达标 → 空闲进化循环自动退役（**隔离不删文件**，从可委派面移除，仪表盘可重新启用；重新启用 = 一段新试用期）

**13.4 停用门**
- 连续「命令压根跑不起来」（静默 + 退出码 126/127）的生成工具自动停用出卡；Stop/超时/有输出的非零一律不计

**呈现去话术（期 1–4）**
- 计划控制行从执行前置条件降为精度辅助（代价已实测：一回合走完多阶段时卡片滞后，账本仍认定完成）
- 每步收尾必须交代「多出来的是什么、拿什么验证的」，且不许复用模板句式
- 任务剧本：真实产出/验证/委派结局进账本，进会话快照活过重启，作为事实素材（不是稿子）喂给完成回合

**可观测与评测**
- T4 成本视图（角色 × provider × model）、held-out 留出集（只观测不阻断）、reads 并发池上限

**Windows gateway：点「启动」起不来（四条根因一次收掉）**
- 候选表删掉 Windows 裸名 `pure.exe`：CreateProcess 按应用目录优先解析裸名，命中的是 GUI 自己——spawn 成功、网关没起；自体守卫用 cwd 相对 canonicalize，拦不住这条路
- spawn 之后改「验收」：进程没起来/端口没应答就继续试下一个候选，被「假网关」挡死的 Bun 真兜底恢复可达
- 删掉 Rust 内嵌「假网关」（无条件写锁 + 后台线程应答 200）：它把锁文件写成 GUI 自己的 pid，点「停止」= taskkill 自己，而界面显示「运行中」
- 端口契约补齐第三态：未配置 webchat 时由极简应答器监听（此前网关健康却零端口，探针永远「连通性失败 (port 18790)」）
- 顶层 `channels.enabled` 语义对齐：GUI 勾通道时同步写它，CLI 对历史配置容错（此前网关打印一行警告即退出）
- CLI 侧车递送恢复（Windows/macOS 两侧 CI + `resources`/`binaries` 占位归位，装完即用）；gateway 相关子进程全部静默，不再闪终端窗
- 顺带：运行中的网关若一个通道都没接上会明确标出（此前空列表读起来像「没事」），陈旧锁文件自愈

**生成角色读取端补齐（审计取证：写入端做完、读取端没跟上）**
- 委派记账恢复：构造 CodingAgent 的 config 从来没有 `observability` 键，`config.observability?.…` 于是整体静默 no-op；`delegations[]` 的写入闸就卡在那一个 predicate 上——真机 32 条 `agent_run` 里 `delegations` 出现 **0 次**，成本视图（T4）与 13.2 试用制裁决读的都是空数据
- 收割面不再只认内建七角色：生成角色是能委派的，它的样本同样收得回来（此前样本源恒空 → `MIN_ROLE_CASES=5` 结构上永不满足）
- 删除会话的「N 条委派存档」计数不再漏掉生成角色（此前 Rust 侧名单硬编码内建七角色，删除代价提示偏低）
- overlay 入口不再只在内建名单里找角色：生成角色上不会再出现一颗点下去必报「无效」的按钮
- 四处统一到「内建 ∪ 盘上真实角色面」，角色名单只留一份真相
- 归档角色补上「彻底删除」（manifest + 旁挂账；已收割样本保留在 `~/.pure/roles/`）——此前「不想留」只写在行内文案里，等于让用户自己去翻目录

**控制面抽出收官（S2 绞杀者序，架构评审 v2 → P3-2）**
- 插话分类编排出 chat.ts：五类裁决序（置信门 / 思考窗吸收 / 点名停支与续跑 / 去重收执 / 判定落地补派）与序列化链迁成宿主无关模块，chat.ts 从裁决者退为缝宿主（读数注入 + 引擎动作 + 投影三组绑定）；纯裁决下沉 inputDecision
- CLI 同接：真缝 delegation / roundClose / steer 转达，send/abort/投影休眠并如实注明——插话输入路落地时一次接上
- 暂停宽限收口：宽限窗里再叫停升级为硬停（`upgradeToHardStop`，判定先于 abort 保住暂停记账——断点照存、卡片如实标 ⏸；工具协调器宽限定时器当场作废），这十行判定不再焊在 GUI 的 cancel() 里
- 守卫随刀迁移并变异抽查：两处迁移后失锚（分支候选过滤被同文串糊掉、编排器补派无锚）补 scoped 切片与计数锚，mutant 击杀验证过

**设计文档**
- 五份设计稿的落地状态按 git 证据逐行重建（此前状态表落后半个月，已两次误导判断）
- 更正 `multi-agent-self-evolving-architecture.md` 里「新角色同样进观测记账与建议卡」那条**已被推翻的断言**（它此前只在进度记录里更正过，设计稿漏改）

## v3.1.0

**自进化全组件就位 + Windows gateway 生命周期根本修**

3.1.0 是「可自进化的多 agent 智能体系统」的架构里程碑：五类进化产物（记忆/skill/prompt/角色/工具）全链路就位，事件日志为唯一事实源，控制面抽出启动（转向队列 + 委派控制面；插话分类等主裁决当时仍在 UI 层，3.1.1-alpha 收官），Windows gateway 三层启动递进 + 生命周期根本修。

**进化批（P0 + P1 + P2）**
- P0 焊缝：反思器纳入进化总开关、sleep-time 接 REFLECT 便宜通道、两柱焊点（子代理记忆注入——经验到得了干活的人）
- P1 飞轮首转：S1 真实样本收割落袋 researcher 六条过门槛、overlay 以真实失败画像经全真 A/B 判 ALLOW 首次落盘、overlay 回退护栏（快照+meta 标记+装载过滤）
- P2 工具自进化：13.4 装载半边（TOOL.json 编译+ToolRegistry 注册+执行适配器）+ 生成半边（procedure→起草→试跑→确认→写盘）+ GUI 按钮 + sleep-time 自动触发 + CLI 接线

**架构批（A1 + S2）**
- A1 事件日志四刀：O_APPEND 纯核 → 五事件词汇表+时间线投影 → 转录增量+有界尾读 → fold 水位+合并读取面——「事件日志为唯一事实源、快照为物化视图」
- S2 控制面抽出三刀：SteerBus（转向队列）+ DelegationControlPlane（起飞闸+点名停支）+ chat.ts 全量消费——CLI/通道接线即得远程遥控

**通道与更新**
- QQ 官方机器人通道（原生 WebSocket + REST v2 被动回复，零公网暴露）
- 自动更新中继上线 Vercel（update-relay.vercel.app）——3.1.0 起安装的包自动更新真实可用
- 频道页拆开渲染（Windows 空端口探测不再白屏 5s）

**Windows gateway 根本修**
- `gateway_pid_alive` 在 Windows 恒 false（cfg(not(unix)) { false }）——所有生命周期判定失效
- `gateway_stop` 的 SIGTERM/SIGKILL 只编译在 unix——Windows 上是空操作
- 修法：tasklist 探活 + taskkill 优雅/强杀 + 原子 `gateway_restart` 命令
- 三层启动递进：CLI 侧车（NSIS 打包）→ 系统路径 → Bun 兜底（不依赖打包成功）
- CLI 侧车打进安装包（release workflow 产 pure-cli.exe 进 binaries/）

**结构债**
- lib.rs 拆分两刀：web_public_api.rs（~1300 行）+ mcp.rs（~410 行），17410→15716 行

## v3.0.4

**网关连通性三层修复（发布后真机撞出）**

① 端口契约：探活打 gateway.host:port，而端口唯一绑定者是 webchat 适配器——禁用 webchat 的网关（只跑飞书）探针无门可敲，设置页误报「端口未就绪」。端口契约改为网关在跑就必答 `/healthz`（webchat 启用时由它的服务器答、禁用时由极简应答器答——对所有路径答 200，包括 Rust 探针真实请求的根路径）。② CLI 侧车嵌入本地构建链：本地 `build:gui:mac` 从不构建 CLI、app 包里从没有 `pure-cli` 侧车——GUI 永远回退到 PATH 上的旧二进制跑网关（本机是七月的手装符号链接），换多少次 app 都与网关无关。构建链现在把 `cli:build` 产物拷进 bundle 的 `MacOS/pure-cli`（签名前），本地构建自洽。③ Windows 自体启动守卫：三个路径候选在 Windows 全部 miss（都不带 `.exe`），裸名 `pure` 被 CreateProcess 按应用目录优先解析——命中的是 GUI 自己的 `pure.exe`，点启动弹出第二个 pure 窗口。候选按平台给对扩展名 + 自体守卫（canonicalize 等于当前进程即跳过）+ 裸名从 Windows 候选移除。

**会话事件日志（架构评审 v2 A1 四刀）**

会话持久层向「事件日志为唯一事实源、快照降为压缩视图」迁移：Rust `append_session_event` O_APPEND 行写（多进程并发追加只交错过界不互相覆盖）；TS 纯核（串行化保事件顺序、行容错解析、一次性熔断——日志失败永远不挡回合）；五条事件（user_input 带来源标注 / turn_settled / receipt / insertion_classified / delegation_settled / turn_messages 转录增量）；时间线投影（一行一条摘要，手机 digest 的读取地基）；`read_session_events` 有界尾读；快照 `foldedThrough` 水位 + `mergeFoldWithLog` 合并读取面（首个消费者：sleep-time 编排器）。GUI 热路径零改动。

**控制面抽出（架构评审 v2 A2 前半，P3-2 / 蓝图第 8 期）**

转向队列（SteerBus）与委派控制面（DelegationControlPlane：起飞闸挂号簿 / 点名停支 / 委派参数捕获）从 chat.ts 抽成宿主无关模块——匹配口径单一真相保持在 steerTargeting，模块只是有状态容器加派发缝。chat.ts 四本账全量切 plane 消费，字段退役。CLI/通道接线即得远程遥控能力（通道输入路落地时一次接上）。

**QQ 通道落地，撤掉企微占位**

QQ 官方机器人通道：原生 WebSocket 入站（Identify + 心跳 + 断线退避重连，无 SDK 依赖）+ REST v2 被动回复出站，出站长连接模型与钉钉 Stream 同型、零公网暴露。能力按降级矩阵诚实声明：无卡片流式、纯文本回复、审批按钮文字双轨（y/n/a）、群聊天然仅 @ 触达。设置页通道清单加 QQ 卡片，撤掉企业微信的 planned 占位。

**自动更新中继上线（Vercel）**

updater 端点此前指着从未存在的占位域名，自动更新从未通过。新增 services/update-relay 并部署 Vercel（update-relay.vercel.app）：/latest.json 从 GitHub Releases 实时拉目录、资产 URL 重写为 307 重定向。端点已写入 tauri.conf——**从 3.0.4 起安装的应用自动更新链路真实可用**。

**进化批：总开关补洞 + REFLECT 便宜通道 + 两柱焊点 + overlay 回退护栏 + S1 飞轮首转**

E1.1 反思器纳入进化总开关（关掉即零反思调用）；sleep-time 进化循环接 REFLECT 相位便宜通道；两柱焊点——子代理记忆注入（每委派起飞时检索一次相关经验拼进该支 prompt，进块条目 id 随观测落盘供归因）；overlay 回退护栏（落盘快照 + meta 标记回退 + 装载侧过滤，手写文件结构性豁免）；S1 飞轮首转——真实样本收割落袋 researcher 六条过门槛、overlay 以真实失败画像起草并经六例两侧全真 A/B 判 ALLOW 首次落盘，随附收割器两处真机修复（断言起草超时 60s→300s、空目录重跑杀死文件依赖型样本）。

**lib.rs 拆分两刀**

Tier-2 解析器栈（约 1300 行）与 MCP 命令层（12 个 command，约 410 行）从 17,410 行的 lib.rs 整段搬入独立模块。机械移动零语义变化，cargo test 全绿，lib.rs 降至 15,716 行。

**设置页折行治理 + 频道页状态真相统一**

设置页描述摘掉人为宽度帽并收紧五条恰在换行边缘的中文文案（孤字换行不再）；频道页的 gateway 状态从 webview 裸 fetch（跨源被 CORS 拒）改为 Rust gateway_status 同源真相。

## v3.0.3

**进化总开关补洞：反思器纳入管辖（P0-1）**

E1.1 回合内反思器此前不受进化总开关管辖——用户在设置里关掉「进化」（或 CLI 设 `PURE_EVOLUTION_DISABLED=1`）后，回合末的反思 LLM 调用与结构化 lesson 落库照旧发生，与「关掉后行为与纯运行时一致」的红线冲突。收口在 Harness 构造点：`evolutionEnabled: false` 压过 reflection 自身的配置，无论宿主怎么调反思参数，回合末都零反思调用、落回同步模板写入（即 E1.1 诞生前的行为）。GUI / CLI / 通道三个宿主传的是同一个布尔，一处收口零漂移；记忆注入等现状行为不受影响。

**sleep-time 进化循环接 REFLECT 便宜通道（P0-2）**

GUI 空闲循环与 CLI oneshot/exit 路径此前给 sleep-time 编排器绑的都是主模型——反思与 overlay 起草的成本护栏只剩调用次数预算，单次价格没降，与纯核注释声明的 E0.3 REFLECT 契约不符。新增 `reflectModelFor` 共享解析（与回合内反思器同一份相位路由规则）：配了按阶段模型路由的 REFLECT 档，sleep-time 的反思/起草就建便宜模型 adapter；没配回退主模型，行为不变、零新配置面。

**两柱焊点：子代理记忆注入（P0-3）**

多 agent 与自进化两根柱子此前没有焊上——编排器直接驱动引擎，子代理拿不到记忆库，进化产物里数量最大的 lessons/procedures 只到父 agent、到不了干活的人。现在每个委派在起飞时以「角色 + 委派参数」检索一次相关经验（已验证打法优先、错误教训次之，k=6、整块 ≤1600 字符），拼进该支 system prompt 尾部：每支只此一次（与父会话「会话内冻结」同一决策）、检索失败或超时降级为不注入、confidence:'low' 照 E1.1 纪律不进。进块条目 id 随委派结果落进观测（`DelegationObservation.memoryInjected`），将来贡献统计才能回答「给子代理的记忆有没有用」。进化总开关关闭时整段缺席，委派 prompt 与焊点诞生前逐字节一致。GUI / CLI / 通道三个宿主同一份装配。

**lib.rs 拆分第一刀：Web Public API 解析器栈独立成模块（P3-1）**

Tier-2 结构化直查的整个解析器栈（意图分类器 + 天气/空气质量/地理编码/新闻/wiki/IP/汇率/股价/GitHub/世界银行各 resolver + `web_public_api` 命令，约 1300 行）从 17,410 行的 lib.rs 整段搬入新模块 `src-tauri/src/web_public_api.rs`。机械移动零语义变化：响应缓存与 L1 搜索兜底留在 lib.rs，模块经 `crate::` 反向引用；对 lib.rs 只暴露命令与四个消费面（`try_direct_public_api` / `PublicApiOutcome` / `IntentKind` / `parse_rss_items`）；`static_regex!` 宏上提到文件顶供两侧共用；内嵌测试留在原地补显式导入。lib.rs 17410 → 16117 行。

**lib.rs 拆分第二刀：MCP 命令层独立成模块（P3-1）**

MCP 的 12 个 tauri command（子进程 spawn / HTTP 转发 / JSON-RPC request / notify / shutdown / list + 6.4 OAuth loopback 接收器与令牌库，约 410 行）搬入新模块 `src-tauri/src/mcp.rs`。切缝是「命令层」与「子进程传输层」的分界：`McpHandle` / `McpRegistry` / `mcp_call_inner` 等底层传输与投毒扫描留在 lib.rs，模块反向引用；对 lib.rs 暴露 12 个命令与 `OAuthLoopbackRegistry`（run() 的 `.manage` 用）。机械移动零语义变化，cargo test 231 测全绿，lib.rs 16117 → 15716 行。

**S1 飞轮首转：真实样本收割 + overlay 首次 ALLOW 落盘（P1-1）**

自进化回路第一次在真实数据上转完一圈：两轮 GLM 真实多 agent 会话（五主题并行调研 → 5 路 researcher 委派；buggy 仓库评审 → 1 路 code_reviewer 委派），收割器落袋 researcher 6 条真实样本（断言由便宜模型起草、自洽门 base 重跑通过才收录），13.3 overlay 起草流以真实失败画像（30 天 151 派发 / 8 失败 / 主导 tool_error / 均耗时 206s）起草 → 编译校验 → 回归 A/B（6 例 × 两侧，4/6 ≥ 4/6）→ ALLOW → `~/.pure/personas/researcher.overlay.md` 落盘，重启后随系统提示并入 researcher 角色。新增 `scripts/s1-real-session.ts`（CLI 侧真实会话驱动器，按 GUI 存档格式落档使收割可回收）与 `scripts/s1-overlay-flow.ts`（overlay 流 headless 驱动，复用产品同一编排核心）。

**S1 撞出来的两处收割器修复**

真机跑 S1 暴露两个让收割器形同虚设的缺陷并修复：① 断言起草超时 60s 在推理型 flash 模型上每条必超时（glm-5.3-flash 深思档实测 165s）——放宽到 300s，收割是批量后台活，总墙钟由候选数上界兜底；② 收割与 A/B 重跑都在空临时目录里跑，文件依赖型角色的样本（code_reviewer 评审 `src/` 下的文件）永远过不了自洽门——评审对象不在那里。fixture 现在携带会话工作区（`RoleCaseFixture.workspace`），目录还在就原地重跑，没了如实退回空目录（不假装）。

**QQ 通道落地，撤掉企微占位**

QQ 官方机器人通道成军：原生 WebSocket 入站（Identify + 心跳 + 断线退避重连，无 SDK 依赖）+ REST v2 被动回复出站（引用 msg_id、msg_seq 递增、单锚五次上限），出站长连接模型与钉钉 Stream 同型、零公网暴露。能力按降级矩阵诚实声明：无卡片流式（只发最终结果）、纯文本回复、审批按钮文字双轨（y/n/a 短指令，中英词表与钉钉同套）、群聊天然仅 @ 触达；图片出站走 /files + 富媒体。设置页通道清单加 QQ 卡片（appId/appSecret，secret 走 qq.appSecret），同时撤掉企业微信的 planned 占位——它只有设计稿没有后端。协议实测项照 cn-im-channels.md 纪律标注。

**自动更新中继上线（Vercel），updater 端点首次真实可达**

updater 端点此前指着从未存在的占位域名 releases.pure.app，自动更新从未通过。新增 services/update-relay 并部署 Vercel（update-relay.vercel.app）：/latest.json 从 GitHub Releases 实时拉目录、资产 URL 重写为 307 重定向（仓库公开无需令牌、二进制不经手、文件名白名单防滥用）；端点已写入 tauri.conf——**从 3.0.4 起安装的应用自动更新链路真实可用**。relay-smoke 工作流（GitHub Actions 外部视角）冒烟通过，发版后可复跑。国内直连 vercel.app 不稳：后续自有域名 CNAME 到 vercel-dns 一行升级。

**overlay 回退护栏：落盘快照 + meta 标记回退 + 装载侧过滤**

13.3 的 overlay 此前是"起草 → A/B 一次 → allow 即落盘"的单候选爬坡，落盘后若角色持续回归只有人工删文件。护栏三件套：落盘写手同刻快照前版进 .bak、把 E1.4 画像的真实基线写进 meta；周期判定（挂 decay/棘轮同窗）发现落盘后派发满八次且失败率较基线恶化绝对 0.2 又 1.5 倍时打 revertedAt 并归档原文，完全可逆；GUI/CLI 两侧装载按 meta 决定装正文、前版还是回 base。手写 overlay 无 meta 即结构性豁免——自动机制永远不动用户手上的东西。收尾缝补齐：CLI 侧判定挂在 sleep 循环同一退出路径（角色清单自扫 personas，records 与技能闸同源 cli.jsonl）；回退发生时 GUI 出卡（decay 定时器带出卡缝，main 注入 toast）；设置页进化面板新增「已回退的角色 overlay」节——回退证据、装载去向、一键恢复（删 meta 回退标记即回到 overlay 正文），与停用工具/归档角色同口径（总开关关时整节隐藏）。

## v3.0.3

**图表放大视图与文件列表：真机撞出来的一批修复**

3.0.3 随版修复批，三处都来自真实使用：暗色模式放大图表文字消失、放大视图白色方块、列目录报「找不到路径」。不新增能力，只把撞出来的毛边磨平。

**图表放大视图**

- 暗色模式下双击放大折线图/柱状图，标题、坐标轴、图例全看不见：图表颜色在渲染时烤进 SVG（暗色主题烤进近白文字），放大视图的底卡却写死 `#ffffff`——近白文字落纯白卡。底卡改跟主题 token（`--bg-card`）：暗色 `#222222` 与聊天里的内联图表卡同色，亮色 `#FBFAF9` 视觉与原白色无异；PNG 导出底衬本来就是这把尺子，三处从此对齐同一契约。mermaid / puml / svg 块放大同样受益。
- 双击放大 echarts 图表时左上角钉着一个孤立的白色小方块：echarts（zrender SVG painter）在 svg 根上带内联 `position:absolute`，克隆进放大查看器后图表脱离常规流，白色底卡 shrink-wrap 只剩 40px padding。克隆根 svg 强制拉回常规流后底卡正常包裹整图。

**文件列表**

- 已设置用户空间，pure 第一次列目录却报「找不到路径」（path is required）：模型按工具 schema「默认列根目录」的语义常显式传 `path:""`（部分 provider 会把可选参数自动补成空串），GUI 适配器的 `?? '.'` 只拦 null/undefined，空串原样穿到 Rust 被拒。list_files 补上 search_files / find_files / glob_files 早就在用的空串兜底——空串按工作区根目录列出，回归测试覆盖空串与纯空白。

## v3.0.2

**成本视图：这支团队贵在哪**

3.0.2 正式版。主菜是把早就落盘的委派用量真正用起来——此前委派只说「跑了多少 token」，钱花在谁身上要看别处；现在设置页「进化」多一张成本卡，按 角色 × provider × 模型 直接回答这个问题。配菜是一批体感卡壳的修复（见「卡壳点修复」）。

**成本视图**

- 七列：角色 / provider / 模型 / 派发 / token / 估算成本 / 占比。已定价的桶按成本降序排在前，未定价与无数据的桶排末尾——第一眼看的是真实最贵的那条链，而不是被空行挤掉头名的假结果。
- 占比的分母是「已定价成本合计」：未定价的行不进分母。否则真实花费会被虚低的百分比稀释，看起来处处便宜。
- provider 与模型取自委派所属那次运行的记录：子代理跑在父轮同一个 adapter 上，这一对天然共享，既不必给每条委派新增字段，也不开新的跨层通道。
- 「0」和「$0 元」是两件事：没有 token 拆分的派发显示「无数据」，provider 不在价目表里的显示「未定价」，两者都不冒充 0；T1 之前的旧记录退回匿名计数，另起一行说明有多少条无法计价——不静默丢弃，也不假装算过。
- 价目表和评测基线卡共用同一把尺子（同一个「这个 provider 有没有价目表」的判定），两处不会对同一个 provider 给出两种结论。

**卡壳点修复**（2026-09-29 反馈）

- 「生成建议」按钮点下去先是长时间毫无反应、最后吐出「[object Object]」：现在点击立即给出活的阶段行（读文件 → 逐文件审查 → 汇总，完成附耗时），正文改从子代理结果对象里解包输出字段——不再有对象被字符串化的哑弹。
- 项目交付完成后说一句「启动服务，打开浏览器看看」，却被上一轮的构建身份拉进交付门禁、强制重新规划：交付完成的瞬间就摘掉「接续构建」门闩，交付后的接话按它自己的意思路由（运营是运营，新构建才是新构建）。
- 前提修正掐掉在飞委派时，三支并行调研结算成三个红 ✗ 假失败，把模型吓退到降级自扛：取消≠失败，被掐的支按「已暂停·可续跑」结算（灰 ⏸、存档保留、reason 告诉父模型怎么续），不再制造失败证据。
- 会话切换点击后冷加载几秒毫无反馈，像没点上：点击瞬间挂上切换中状态（旋转 + 微光），加载完成或点击落空时摘掉。
- 调研类委派总拿训练语料的旧时间当「现在」：子代理看不到父回合的环境行，时间基准改为现算注入研究员角色提示词（不写死日期、不做任务话术匹配）。

**顺手修**

- 团队阵容卡此前只在代码里留了中文兜底（`t()` 的回退链是 zh → en → fallback），英文界面上整张花名册都显示中文——补齐这些 en 键，并让浏览器 e2e 新增「切英文重开」一段直接盯住这条回退链，防止再漏。

**回归覆盖**

- `e2e:evolution` 新增三段断言（真实 Chromium + CDP，无 playwright）：团队卡 2 个角色行、成本卡 3 个成本桶齐 7 列且卡片真实可见、未定价那一行不含任何 `$` 金额；切英文后两张卡取自 en 表。
- 全量 `bun test` 2938 过 0 挂（成本视图本批新增 10 例：聚合器 7 + 渲染 3；其余为切换态、时间基准等批次与测试契约更新）；`bunx tsc --noEmit` 干净。

**评测基线**（pure-coding-baseline-v5，fixtureHash 6087e3be）

- 15 个 fixture：控制组全部按种子失败、金标准解全部通过（无 LLM 完整性自检，CI 门禁 `eval:sanity`）。

**sleep-time 进化编排 + 棘轮治理**（P0 双刀，2026-09-29 随版追加）

- 进化不再只靠零散时机：会话末/空闲时由 sleep-time 编排器把 观测→反思→建议→起草→13.3 A/B 门禁→落盘 串成循环——GUI 空闲循环（10 分钟轮询、30 分钟最小间隔）、CLI oneshot 与 /exit 直喂，预算 90s/30s/10s 三档，超预算存游标下轮续。门禁 allow 自动落盘，deny 记账 7 天退避，绝不重试风暴。
- 进化产物有了棘轮：记忆容量封顶（项目 300/全局 120 等防御性边界，对现有任何用户都从不触发）、按实测贡献+健康度+新近度淘汰（`correction:` 永不自动淘汰）、漂移报警盯贡献统计。总开关 `config.skills.evolution` / `PURE_EVOLUTION_DISABLED=1`，关掉即与旧版逐字节一致。
- mock provider 全链路 e2e（反思落库→建议增量→overlay A/B allow→自动落盘→游标推进→幂等回放）。

**历史会话还原修复**（2026-09-29 随版追加）

- 切到历史会话，开头第一句一定是你的输入：规划叙述排进请求之前的旧账，用载入同款规则把盘上数据一次治平（25 个历史会话全部回写）；被容量裁剪掉头部的长会话诚实保留裁剪后开头，不冒充完整对话。
- 会话列表标题必须是用户的话：引擎 internal 消息（失败重试注）与 `<task_context>` 协议壳都不配当标题——此前列表出现过「Tool call execute_command failed…」「<task_…」这样的标题，TS 与 Rust 两侧同一规则根治。
- 插话收执标签不再压顶：开局第一回合插话改前提时，收执行「前提变了……」曾被拼成历史会话第一行——病根是首回合消息未入账时锚点算出 -1，拼接层把 -1 排最前；现在锚点跟用户输入走、载入时把旧账里压在输入前面的状态行一并搬正（v2 旧账派生时静默丢账本的同场补上）。

## v3.0.2-beta

**回话只说场景里真实发生的事**

v3.0.2-alpha 的真机反馈：单任务里插话「不用测试了」，收执却回「还没派的不会派出去，也不会进最终的汇总」——判定是对的，话术错了：那是多路调研案例留下的模板，机制在这个场景里根本不存在。这一版把固定话术全清掉，回话从实际情形和实际做的事里长出来。

- 出生前取消的收执只说砍了什么（「好——“测试”这项不做了。」），派/汇总/支这类机制词汇从可能没有委派的场景里清零，测试加了硬锁防回流。
- 取消框架不再逼模型「复述原规划几路」——计划里有分路就数剩下的，没分路就不许提分路。
- 停支收执不预设那支在调研还是写码（「已经查到的」→「它的产出」）；「在跑的几路都收到了」按真实在飞数目说，一支就说「那路」；单任务 steer 收执不再说「已转达」——话进的是 pure 自己下个思考边界，没有收件人。

## v3.0.2-alpha

**插话被认真接住 + 卡片自己跟到底**

这一版把插话决策整个重造：判定的不再是一串关键词，而是一个懂时机的裁决器——你在它思考时插话，有影响的话当场掐断推倒重想，无关的话安静落好不丢；决策全程记账，判错了能看见它当时在什么场景、怎么判的。顺带修掉子 agent 卡片流式输出不跟底的体感问题。

**思考中的纠错当场生效**

- 规划阶段插进来的事实纠错（jev 案例）不再等思考跑完：纠错直接进思考窗，推倒重想带着对的重新想，跑偏的方向不再被派出。
- 裁决提速：GLM 暗推理让裁决静默 8–28s、约一半插话没到裁决器就兜底——裁决专用关思考适配器降到 1.1–6.5s，判定几乎总能跑赢思考。

**单一裁决器，正则降为安全网**

- 插话判定只留三类命令快路径（整停/点名停支/点名续支），其余全走裁决器：按阶段 × 内容影响综合判断「统筹兼顾顺势而为」还是「及时停下改方向」。
- 裁决器补 stop 档：非字面软停（「先缓一缓」）不再被判成继续干（与意思相反）。
- 字面规则只在裁决器倒下时兜底（fallback 记录在案，绝不冒充判断）。

**插话决策看得见了**

- 设置页「插话决策日志」：每个决策记三来源徽章（judge / rule / net）、类别→动作、置信、时刻、原话与现场上下文（正在思考 / 在飞 N / 执行中），可复制导出 JSONL 回放。
- 真插话句进语料库离线断言（kind 准确率 48/50），遵守率趋势柱条事后抓漏；收割把判错现场一起收进语料。
- 协议停条款改宿主分工口径，取消话术单一事实来源（insertionMessaging），一致性契约测试封死旧话术回流。

**子 agent 卡片流式输出跟到最新**

- 委派卡输出面板跟的是真正在长的盒子（输出区自身 240px 内滚曾让外层白跟，滚动条从头到尾不动）。
- 上翻回读变成 3 秒租约：空闲超窗自动续跟，收工的面板回读照旧安静。
- 底部无效写不再留幽灵标记（旧标记会吞你下一次真实滚动，随后又被拽回底）。
- 500 行直播上限从冻结改丢头保尾，长任务不再停在旧内容上。

## v3.0.1

**计划当着你想出来 + 插话按时机各归各位 + 回放忠实实况**

计划不再是规则生成的卡片：模型把思考流式地讲给你听，讲完从同一段回复里拿出自己承诺的步骤清单。你在它思考时插的话按时机各归各位——约束类的话推倒重想，不相关的活排队不丢，回放与你当时看到的完全一致。

**计划当着用户想出来**

- 复杂任务先让模型流式思考、直接进对话气泡，形状模型自己定（不再套规则提纲）；讲完从同一条回复末尾解析它自己承诺的步骤清单。
- 首字更快：规划走关暗思考的适配器（GLM 首字 97.7s → 1.4s），气泡懒创建，第一个可见字落屏才收思考卡——安静期由思考卡顶着，绝不出现没人说话的空档。
- 流式活跃期的停顿不算安静：看门狗看「流活动保鲜戳」，burst 间停顿不再闪「正在思考下一步…」卡。

**插话按时机各归各位：吸收即推倒重想**

- 思考途中补一句"往正在产出的那一件东西里加内容"（画鸟时补云、调研五位时加两位、诗句里一定要出现明月）：不再排队拆成两件事——话并进请求，思考推倒重开，连续 N 句就重开 N 轮，约束长进构图里，第一版产出就带上。
- 修掉排队丢活的三层根因：分类器看不到正在跑的请求、加内容全被路由成排队、收尾代码断了派发定时器队列就再也不扫——现在落到空闲这个事实本身就是扫除信号。
- 输出已开始后才到的加活，照旧先做完手里的、再做排队的——两件事都跑完，一件不丢。
- 窗外取消一部分（"X 那个不用查了"）照旧折入不跑，绝不反向执行。

**回放与实况对得上**

- 修掉回放时序颠倒：规划叙述不再抢在用户请求前面——切历史会话不再出现"pure 先思考、人的话在后头"。
- 状态行叙述持久化：暂停/继续等提示行回放时与实况一致，不再凭空多出或消失一句。
- 修掉中断回合双并丢账：中断与完成两个分支不再把同一份 payload 并两遍（用户消息进两份、回合回复被顶掉）。

**分支级中断与续跑**

- 点名把某支接着跑完：按分支锚找到已暂停/已停的那支，用原始参数同参重派，命中 checkpoint 续跑，不从头做。
- 第 2 期第四刀：分支中断的观测面与起飞闸加固。

**体感一批**

- 暂停按钮给到 Esc 的双档语义：第一下宽限收尾、第二下立即硬停。
- 会话列表平铺：一个会话就是一个会话，不再按工作目录折叠。
- 子 Agent 卡片内部滚动面板跟着最新内容走。

## v3.0.1-beta

**插话快过委派 + 中断按用户的意思记账 + 多会话体感一批修**

对话智能升格前两期落地版。插话从"转达"升级为"当场兑现"：话到即达、点名直达、停即真停、出生前就能拦；所有用户发起的中断（暂停一支、停掉一支、派出前收掉一个方向）不再被记账成任务失败，账本和卡面都按你的真实意图落。

**插话快过委派（对话智能升格第 1、2 期）**

- 委派在飞时点名某支，话直达那一支的引擎，其余照跑；不点名才广播。
- 委派还没出生时收掉一个方向：取消话挂上"起飞闸"，委派批次出生的瞬间按区分词拦下那一支——它根本不出生，卡面明写「⏹ 未派出·已取消」，计划的叙述当场缩（"规划了三个方向，你收掉了一个，我实际派两个"），收执也从你原话里点出被收掉的话题。
- 中途问一句（旁答）：答完继续跑，问答对入账不打断主任务。
- 暂停真即时：Esc 暂停给在飞的活一个收尾宽限，到点真掐；Esc 第二下立即升级硬停。
- 分支生命周期状态机落地：点名暂停一支/停掉一支都真停，且父模型不再自作主张替你续跑被你亲手停掉的支。

**中断按你的意思记账，不再记成失败**

- Esc 暂停后宽限到点被掐的活、排队还没开跑就被跳过的活、升级硬停掐掉的活：一律按"暂停"结算——不再弹「Error: 已暂停」、不进"连续失败跳过"的失败策略、卡片灰 ⏸ 不染红。
- 被你收掉的委派支：既不是失败也不是"照常跑完"，卡面与汇总口径都是"用户收掉、不进汇总"。

**多会话与侧栏的一批体感修复**

- 新会话首条消息一提交就落盘出卡（带 6 字标题、即时选中）；运行中切走再切回，转写完整不丢。
- 删掉选中的会话 = 落到新空白会话并聚焦输入框；侧栏空白卡点进去必有落点；删卡后切其他在跑会话正常显示。
- 「有新内容」提示不再跨会话串台；插话回执次序固定为"你的原话在上、pure 的回话在下"，终稿回执转普通气泡。

## v3.0.1-alpha

**首字更快收尾 + 输入框斜杠命令 + 插话协议按案例集定稿**

延迟专项收官版。首 token 之前的最后两类暗等待（环境探针、长会话摘要）移出关键路径；输入框支持斜杠命令；插话协议按 11 例跨领域案例集三层固化，并用 30 例增强测试集全量回放验证（438/450，30/30 过线，严重错误 0）。

**首回复更快**

- 环境探针改软等待：send 只等 1.5 秒，冷启动/失败冷却重探不再扣住首字，本轮先出话、探针后台跑完供后续轮次用。
- 长会话恢复后立刻在空闲窗口做上下文预压实：首次发送不再同步等 trim/LLM 摘要（最长 60 秒）。预算内的会话整条链路零成本跳过，连适配器都不建。
- GLM 流式用量统计修复（usage=0），首 token 延迟观测进右面板统计页，可导出 JSON/MD——后续"路由接便宜模型"有真数可看。
- Rust 侧 HTTP client 按代理键缓存复用，不再每轮新建；capabilities 片段挪到系统提示尾部，缓存前缀更稳。

**输入框斜杠命令**

- `/model`（无参弹下拉、带参直接切）、`/compact`（手动压实）、`/help`，输入时带补全。

**插话协议定稿**

- 按 11 例跨领域中途插话案例集三层固化：`<insertion_protocol>` 进稳定提示词层、分类提示词补整体判/按最后意图走、插话注入带轻框架；冲突时以案例集为准。
- 30 例增强测试集全量回放揪出三处缺口并已修：转向要交代停了什么资源（停了/保留/改派）、互斥需求不擅自二选一（挂起等裁决）、"错了算我的"也不能跳过不可逆确认（风险与被跳过的安全步骤同行点名）。

## v3.0.0

**追加的活系统替你跑 + 输入路由一条线 + 对话流像同事 + 图随写随画**

3.0.0 正式版。gma 之后的大头是插话链路的最后一公里：任务跑着时追加的事不再靠"转达"，系统自己在汇合边界派活跑完；输入路由收敛成一条可解释的决策线；对话流的每条回执都按同事说话的方式落位；带图的消息图随写随画，顺序感跟人写的一样。

**插话追加的活，系统直接替你跑**

- 任务跑着的时候说一句"再补一个平台"，不再只是把话转达给在飞的子任务：到了汇合边界，系统直接派一个补跑委派把追加项跑完，主任务收齐所有结果一起交付。对话流里补跑卡、活动明细、收尾一应俱全（和正常委派完全同源），回执就落在你那句话的正下方，不再压在原话头上。
- 一句话推翻任务前提（"别调研腾讯了，改查字节"）当场止损：正在跑的活停下、说清为什么停、按新前提重新出发，不再傻跑到头才发现方向错了。
- 插话路由收敛成一条决策线：共享词汇表 + 置信门 + 可重放日志，每次分类为什么这么判都有据可查。破坏性的操作没把握时先问你一句再动手，而不是猜错方向硬来。

**体感性能：首字更快，长对话不掉帧**

- 首 token 之前的暗等待大幅削减：MCP 工具提前预热、AGENTS.md 走 TTL 缓存。长转录的工具卡加了滚动隔离，刷屏不再拖累整个窗口的渲染。
- 转录历史折叠的实时视图与恢复视图共用一个模型，折叠结果不再来回变。
- 输入里说了时间就按点出发（"明早九点跑"→ 排期到点宿主准时启动），到点会说一声。

**对话流像同事**

- 接了插话先回执、待办队列有活卡、排期到点有宣告；方案交付时把没定的事项和确认后要做什么自然说一句，简单回答不带尾巴。整套行为用行为测试集（TC-01..09，12 维评分卡）逐条回放验证过，均分 ≈4.7；六类日常对话样本也在真实管线上回放全绿。

**进化仪表盘：看得住这支团队**

- 新增团队卡：花名册 + 每个角色的样本库存一眼看清；委派观测带上角色身份，谁干的查得到；删会话前先告诉你删掉会损失什么。
- 技能门槛类建议一键应用，事后能回看当时的建议和应用结果。

**GUI 修整**

- 带图的消息（mermaid / puml / echarts / svg）图随写随画：代码块一闭合就开渲染，图画完之前后面的文字等一等——不再整条消息出完才见图；消息收尾不重画已经画好的图，也没有"画好→转圈→又画好"的闪烁。
- 多 agent 活动浮动栏显示会话 ID（点击复制），位置抬到输入框上方，不再遮住输入。
- 右下角的并行任务浮窗拆掉了：哪个会话还在跑，侧边栏的运行点就是唯一答案，不再放第二份重复信息（想停后台会话就切过去停）。
- 会话卡的删除按钮挪到右上角；输入历史 ↑/↓ 按会话分开记忆。

**其余**

- 子 Agent 角色可从真实委派记录里收割回归用例、起草新角色（角色自扩展 13.3 收尾）；DeepSeek 默认模型切到 deepseek-flash；评测基线新增 deepseek-flash 与 NVIDIA NIM 两列；修浏览器 dev harness 里 DeepSeek 适配器构造即挂的问题。

## v3.0.0-gma

**输入纠错 + 三方件出圈 + 并行执行 + MCP OAuth 登录 + 接力流水线 + 全家桶视觉修整**

alpha、beta 之后的一轮大步子：这版加上了 MCP 服务器一键登录、串行任务接力一条链跑完、插话直达干活的人、暂停续跑，外加团队角色可以自己长。

**MCP 服务器 OAuth 登录**

- 受 OAuth 保护的 HTTP MCP 服务器（Linear、Notion 这类）现在能在 设置 → MCP 里一键登录：配置里给服务器加上 auth，点「OAuth 登录」拉起浏览器授权，回来就能用。服务器要求登录时，连接错误会明说「要求 OAuth 登录」，不再是笼统的连接失败。
- 授权走标准流程（发现 → 动态注册 → PKCE），token 落在 `~/.pure/mcp/oauth/`（0600 权限，同密钥文件待遇），重启不用重登；token 过期自动刷新，刷新失败才需要重新点登录。
- 登录只在你点按钮时发生——干活中途绝不会弹出浏览器。

**接力流水线：串行任务一条链跑完**

- 串行依赖的任务（先研究、再规划、再实现）不再逐跳回主会话中转：委派参数多了保留字段 relay，模型一次声明整条链，运行时按序交接，上游产出直接灌进下游的输入。中间产出不再刷屏主会话——被下游完整接走的产出只留一行收据，全文在活动卡和存档里。
- 出事不丢原料：下游环节失败时，上游完整产出会原样交还主会话做重规划；上游失败则下游自动跳过并说明死因。声明写错（阶段重名、引用不存在的阶段、成环）会得到明确的错误说明，不会无声吞掉。

**插话直达干活的人**

- 任务跑着的时候插一句纠偏（「顺便把 X 也改了」），不再推倒重来：只有叫停和改目标才会打断，其余插话直接递到正在干活的子 Agent 手里，它下一轮就照办，卡片上有一条「收到你的插话」的回执。话只到干活的人那里，父任务不会在委派结束后把同一句话再执行一遍。

**暂停续跑**

- 对话中途按 Esc 暂停，出现一条「继续」入口，点击从断点接着跑，而不是从头再来。委派出去的子任务同样存档：重新委派同一件事，会接着上次的进度干。

**外部角色与角色草稿**

- 手写 `~/.pure/subagents/*.json` 就能给团队加角色（照设置页角色草稿的格式），重启生效，模型就能委派它。
- 跑出角色建议卡后可以一键生成收窄版角色草稿，改两笔就能上岗。建议仍然只建议，不自动改。

**多主题派活与稳定性**

- 「分别研究 A、B、C」这类任务现在一次派出 N 个子 Agent 同时干，不再一个包办全部主题。
- 卡死的模型连接 90 秒快速失败进自动重试；子 Agent 在等模型时会显示「在等模型响应（可能是限流排队）」，不再一声不吭地灰着。
- 每个子 Agent 有了短 ID（ag- 开头），报错行带 ID，出问题可以直接引用定位。

**对话窗口收拾**

- 会话窗子 Agent 卡片不再挂 ID 角标（ID 只留在浮动卡和报错行）；浮动卡去掉（1）（2）（3）实例编号。
- 对话内表格改直角：圆角和表格边框相撞会把四个角裁没。
- 被打断没跑完的调用会自解释：卡片补一行「本轮输出在此中断，该调用未执行完成」，不再留一张谜之残卡。

**外观新增「工具卡片」开关**

- 对话里的工具卡片（read / bash / 搜索…）以前一出现就自动展开，任务一长一屏全是执行记录。现在 设置 → 外观 里可以关掉：新卡片只留一行摘要，点一下照样展开看详情。默认开着，想盯过程的人什么都不用改。
- 关掉的瞬间，当前对话里还开着的卡片立即折起，不用刷新；重新打开只影响之后的新卡片，不会强行掀开你手动折起的行。对话直播和会话回放走同一套逻辑，表现一致。

**并行子代理：先完成的先亮相**

- 一个批次里并行跑多个子 Agent 时，以前所有结果都攥到最慢的那个跑完才一起吐——先完成的子 Agent 卡片空着、转圈圈，看起来像卡死。现在每个子 Agent 一完成，它的卡片当场定格出结果，其余的继续跑它们的。
- 子 Agent 卡片补上了"问的是什么"：并行派两个同类子 Agent 时，以前光看名字分不清哪个是哪个，现在卡片标题带上各自的任务摘要（prompt / task / plan…，截断到一行）。
- 委派卡片不再是黑盒：子 Agent 干活时的内部轨迹（接了什么活、在读哪个文件、跑完哪个工具、交付用时）现在实时直播到卡片输出面板，边跑边出字，不用等它跑完才见分晓。这条轨迹也进了会话记录，重开会话回放时照原样重现；引擎事件流从此原生携带子 Agent 活动，评测与 CLI 同享这份数据。
- 同一轮里工具卡和子 Agent 卡不再挤成一排：先 sys_info 查位置、再并行派三个调研 Agent 时，以前四张卡一字排开，看不出谁是前置、谁是并行。现在工具卡单独一行，并行的 Agent 卡另起一行并排——前置步骤和并行兵团一目了然。一行摆几张由窗口宽度自然计算，放不下时卡片在同类网格内部换行，绝不会跨类型混排；分类也不重排时间顺序：模型若是先派 Agent 后调工具，工具卡照样显示在下面。会话回放用同一条规则。
- 浅色模式下子 Agent 的输出能看了：调研类子 Agent 走的是 Web 调研那张淡蓝卡片，而卡片内的活动轨迹用的还是黑底终端那套近白色文字，白字压在淡蓝底上（对比度 1.1:1）等于没写。现在淡蓝卡片上的轨迹用该表面的深墨色（8.1:1），错误行也从亮红改成可读的深红（4.6:1）。
- 并行子 Agent 的名字不再被挤成竖排：一行摆三张卡时每张只剩 255px，带「子 Agent」徽章的表头把名字挤到每行一个字（实测 11.8px × 68px），参数摘要也被压成 0。现在名字不再让位（最多截断到 12 个字符宽），让位的是参数摘要；Agent 卡片的最小列宽也按实测表头预算抬到 280px，三张卡在常规窗口宽度下仍并排一行，更窄就换行而不是硬挤。

- 委派卡片左侧那条 3px 青色粗边去掉了：本意是标记整行，看着却像多出一道阴影。现在和普通工具卡一样是 1px 边框，靠青色调边框、「子 Agent」徽章和摘要底色区分身份。
- 完成的卡片 header 不再刷绿底（调研卡连边框翻绿也一并去掉）：成功与否看状态栏的 ✓ 就够了，✓ 依旧是绿色；失败照旧红框红底警示。
- 浮动子 Agent 卡的「Agent」徽章配色修了：完成态绿底上原本压着近黑的字（3.1:1），亮色下看不清。实心胶囊现在统一走主题的对比色 token——亮色白字（5.2:1）、暗色深字（11.8:1）；失败红底同样的毛病一并照此修。
- 浮动子 Agent 卡整体下移 8px，不再贴着右上角的设置按钮。

**输入纠错：错字不再放大成事故（阶段 11.1 + 11.2）**

- 拼音打错的破坏性说法现在拦得住：「把缓存目录**闪除**」以前因字面不匹配被判低风险直接放行，现在发送前的风险门会把同音/近形错字展开成规范词再读一遍，取两读中更高的风险档——宁可多弹一次确认，不放过一次误删。你的原话不会被改写，确认框会说明是哪个字被读成了哪个。
- 口语化的破坏性说法补进了底线：清空、删了/删掉、覆盖掉、重置这些拼对了也拦不住的说法现在也算高危；工程语境的良性用法（清空输入框、重置密码、提覆盖率）刻意挡在门外，不会因此多弹确认。
- 工作区路径打错一两个字符，pure 会照着真实存在的路径理解：只有索引里有、且唯一近距命中才替换——双候选不动、正在新建的路径不动、代码块里的不动。气泡下方一行小注说明按什么理解，点「用我的原话」一键把原文放回输入框。
- 发送前先做无损归一化：全角字母数字、零宽字符、怪空格折叠成等价半角，中文标点原样保留，粘贴代码的缩进不受影响。

**输入法组字不再误触补全**

- 拼音组字时那个 Enter 是确认候选字的，以前会被自动补全弹窗当成「采纳」，把一条三百字的历史命令插进正在打的句子；现在组字期间弹窗闭嘴，键盘归输入法。
- 补全弹窗自己弹出来时，直接回车是发送、不是采纳；只有方向键或鼠标点进列表之后，Enter 才代表选中（Tab 依旧无条件采纳）。

**三方件默认不在理解范围**

- 让 pure 审计、调研、理解一个项目时，依赖安装目录（node_modules、venv/site-packages、vendor、Pods、target、dist/build 等）不再参与：列目录、glob、文件搜索默认跳过它们，递归列一个 JS 项目不会再把几万个 node_modules 条目灌进上下文；四个内置搜索工具和三个调研子 Agent（code_reviewer / project_auditor / researcher）共享同一份排除口径。
- 「默认」不是「禁止」：排查依赖 bug 就是要读 node_modules 里的包。任务明确指名某个依赖目录（path / pattern 本身落在里面）时照样放行，用户明确要求把三方件纳入审计时子 Agent 也会进去看——门一直在，只是不再误入。
- 范围约定按 persona 语言写进了调研子 Agent 的提示词：理解项目以它自己的代码和清单/锁文件为准，不钻依赖安装目录。

**并行工具真正并行**

- 一批里派四个子 Agent（比如四个 bash_executor 分别扫四个目录），以前是一个跑完下一个才开始——执行池把"有副作用"一刀切进了串行池，而跑命令、改文件的角色全算"有副作用"，恰恰把派发子 Agent 最想要的扇出干掉了。现在只有真正写文件的内置工具（write_file / edit_file 等）保持串行；带命令、带副作用的委派一律并发跑，谁先做完谁先上屏。
- 同一时刻并行的两个子 Agent 要写同一个文件怎么办？这层安全没有丢：所有子 Agent 共享同一套按路径的文件锁，真正落盘的那一下（write_file / edit_file）同路径自动排队，不同路径互不等待。串行的是"写同一个文件的那一下"，不再是"整个子 Agent"。

**设置页视觉修整**

- 按阶段模型路由的输入框不再被撑成 220px 高的柱子（回归 38px）。
- Serper / Tavily / SearXNG 三行输入框左缘对齐，语言切换导致的链接宽度变化不再把输入框推来推去。
- 技能页四卡去掉外边框，与工具页同款"平时透明、悬停浅底"的行样式。
- 代理地址一行的操作按钮加上主题色填充，不再和旁边的输入框长得一模一样。

## v3.0.0-alpha

**自进化闭环 + 插话像个人 + 一次实测有效的省钱路由**

这版跨过了里程碑：E 轨道自进化全部落地（模型开始自己攒经验），评测基线第一次把三个 provider 拉开差距，插话处理彻底重做成"人"的方式。

**插话重构：别动不动推倒重来**

- 任务跑着的时候插一句话，老逻辑只有"相关/不相关"两桶，而且凡相关一律中断重规划——一句"记得跑测试"也要杀掉手头的活；一句"哈哈"反而被排队当任务。现在按人的方式分五类处理：
- **纠偏**（提醒/约束/小修小补）→ 进引擎转向通道，下一个思考轮顺路带上，**手头的活不停**；**提问**（"跑到哪了"）→ 侧路回答一句，主循环毫无感知；**闲聊** → 气泡上屏即可；只有**叫停**和**方向掀了**才真正停下。分类不可用时保守按纠偏处理：话一定送到，活绝不重启。
- 注入点选在每个思考轮边界——前一轮工具结果已就位、消息序列协议干净（用户消息永远不会插在工具调用和它的结果之间，这是会吃 400 的雷区）。CLI/子 Agent 不接通道，行为与旧版逐字节一致。

**按阶段模型路由（实测有效）**

- THINK / HANDOVER / REFLECT 三个阶段可各自指定模型（设置页 + CLI `--think-model` 等旗标，留空跟主模型走）。实测 `glm-4.5-flash` 把 THINK 交给 `glm-5.3-flash`：**15/15 全过**（基线 13/15，两格 extreme 超时全救回）、均耗时 **−61%**（236.2s → 91.8s）、成本 **−26%**——省下的空转轮次远多于贵的思考调用。矩阵里性价比最高的一次质量跃升。
- 评测报告新增 `agent.turns` 与中断原因字段（`max_turns` / `Budget exceeded`…），哪格是被哪条预算上限掐死的，报告自己说清楚，不再靠字符数反推。

**评测基线 v5：极端档终于拉开差距**

- 15 个 fixture（9 core + 4 hard + 2 extreme），extreme 档（仓库级检索 + 伸缩比 perf）第一次把模型分开：DeepSeek 15/15、GLM 5.3 15/15、GLM 4.5 13/15。未连通 provider 不再误判为"做了但失败"（整锅 0 分、秒完成、零成本的假基线从此绝迹）。Qwen 格按决定永久留白。

**自进化 E 轨道收官**

- 反思器在每轮结束后沉淀有证据的教训；重复的工具失败聚成纠错建议；用户的纠正聚成"可确认的约定"草稿；常用流程蒸馏成自动前缀技能；派发结果反推子 Agent 角色建议；计划层把独立步骤标并行、批量派发。
- **进化仪表盘**：周/月趋势、错误聚类、按维度切片的策略聚合——模型做得好不好，有地方看了。
- 提示词观测落盘（GUI Rust 侧 + CLI JSONL 镜像）；编译版 CLI 拿到本地语义记忆（onnxruntime MiniLM，免 Python）。

**上下文与缓存（阶段 8）**

- 历史压缩按 token 预算"能装多少装多少"，不再一刀切；Anthropic 协议加 prompt-cache 断点与计费口径；usage 旁边带缓存命中标记。

**其余**

- MCP 工具发现时过一遍投毒扫描，发现落在服务端错误上；`on_turn_complete` 用户 hook 只在 Completed 事件触发；命令连接阶段可取消、阻塞池加了文件/会话锁；设置页滚动条重做、双主题对比度整改。

## v2.2.6-alpha

**发布修复：Windows 上 9 个测试把整个 Release 卡死**

- v2.2.6-alpha 的 Release 工作流在 Windows 上先跑 `bun test`，9 例失败导致发布中断（macOS/Linux 的 CI 全绿）。根因分两轮修完（第二轮是新加的 Windows 作业在 main 上抓出来的）：
  1. **PowerShell 的 CLIXML 噪声混进了 hook 的 stderr**：Windows 上 hook 走 `powershell.exe`，它会把自己的模块预热进度记录以 CLIXML 写到 stderr（`#< CLIXML … Preparing modules for first use.`）。`on_pre_tool` 否决理由取的是 stderr，于是模型看到的“理由”是一段 XML，而 hook 真正写的消息被整个盖掉。现在 hook 的 stdout/stderr 都过共享的 `stripPowerShellStartupProgress`（从 `NodeToolAdapter` 提到 `shared/powershellOutput.ts`，两条链路共用），只摘掉 blob、命令自己的输出无论先后都保留，真错误记录也不会被吞。
  2. **git 在 Windows 输出正斜杠路径**：`rev-parse --show-toplevel` / `worktree list` 给出 `C:/Users/…`，而 `repoRoot` 要和用户选的本机路径比较、还会被存进“最近工作区”。`worktreeBinding` 现在统一转回本机分隔符（不引入 `node:path` —— 这个模块要进浏览器包，靠盘符/反斜杠特征判断），worktree 目录名的 basename 也改成按两种分隔符切。
  3. **测试 fixture 被 core.autocrlf 改写**：Windows git 默认 `core.autocrlf=true`，checkout（`worktree add`、合并）时把 LF fixture 改成 CRLF，内容断言随之失败。两个 worktree 测试在自己的临时仓库里 pin `core.autocrlf=false`。
  4. **捕获到的 stderr 可能只剩一行 `#< CLIXML`**：PowerShell 的 wrapper 分两段写 —— 流被重定向时先写头行，记录序列化时再写 `<Objs>` 文档 —— 进程退出途中这两段会各自落单。原来的清理只认完整的预热文档，于是裸头行照旧当成“否决理由”送到模型面前。现在完整文档、被截断在大尾巴上的文档、没有文档跟随的裸头行三种形态都会被摘掉，而判不了归属的 CLIXML（既非预热记录、也无错误记录）整段保留。
  5. **hook 不读 stdin 时 EPIPE 会把结果变成异常**：`proc.stdin.write/end` 在子进程已先退出时抛 `EPIPE: broken pipe` —— 任何“只看不动 stdin”的 hook（`command -v prettier` 这类探针）都会撞上，runner 的“永不抛异常”契约随之失效。Linux 每次必挂（bash 约 2ms 就退出，写入还在路上），macOS 很难复现，所以本地一直没看到。现在写入失败被吞掉，hook 的退出码与自己的输出仍是唯一事实来源。
- hook runner 的测试改为平台原生写法（`pwd` / `cat` / `yes|head` 在 PowerShell 里没有对应物），断言意图不变：cwd 绑定改用“相对路径找到标记文件”证明，不再比较路径字符串（Windows 同一临时目录会报 8.3 短名或长名两种形态）。
- CI 新增 Windows 作业（typecheck + `bun test`），与 Release 的 Windows 前置检查一致：平台特有问题应在 main 上就暴露，而不是等到打 tag 那一刻。

**MCP prompt 模板可在输入框直接调用**

- 新增 `/mcp-prompt <服务器__模板名> [参数=值 …]` 命令：在输入框敲出即可把 MCP 服务器发布的 prompt 模板展开成本轮任务（GUI 与 CLI REPL 同一条语法）。参数支持引号（`path="a b.md"`）；必填参数缺失、模板名不存在（会列出可用项）、服务器报错，都直接在输入框旁提示，**草稿不会被吃掉**（展开成功才会清空）。
- 输入框自动补全新增 MCP 模板候选（⚡ 图标，标签带描述与参数名），选中即插入命令骨架让人填参数。候选只读已连接客户端已知的模板，**绝不因打字而拉起第三方子进程**。
- CLI REPL 新增 `/prompts` 列出已连接服务器的全部模板（含参数说明与必填标记）。
- 模板正文里的二进制内容（image/audio/blob 资源）不进提示词，而是以 `[image omitted: image/png]` 这类标记显式占位，模型不会误以为自己看过图；assistant 角色的块带 `[assistant]` 标注，混合角色的模板仍可读。

**MCP resources 进上下文：服务器发布的只读文档自动可见**

- 连接 MCP 服务器时，若服务器在 initialize 握手声明了 `resources` 能力，客户端会列目录并读取内容（`resources/list` + `resources/read`），渲染成 `<mcp_resources>` 片段随系统提示一起发给模型 —— 服务器发布的文档（笔记、项目约定、数据集说明）不再要靠用户手动粘贴。根因：此前 pure 只消费 MCP 的 tools，资源的发现与读取整条链路缺失，模型对已连接服务器里的文档一无所知。
- 注入有硬上限：每个服务器最多 10 条、单条最多 2000 字符（超出截断并标注 `…[truncated]`）、单连接合计最多 8000 字符；只有文本类型（`text/*` 与 json/xml/yaml/javascript 等，MIME 缺失时按文本处理）会进提示词，只带 base64 `blob` 的二进制资源一律跳过。片段优先级与 skills 同为 30，预算紧张时最先被裁。
- 读取是连接完成后的后台预取，等待上限 3 秒，慢服务器不会拖住连上之后的第一轮；`resources/list` / `resources/read` 失败只记一条警告并放弃该服务器的资源，工具注册与连接状态不受影响（单个话痨/故障服务器不能拖垮整条连接）。
- 资源正文来自第三方服务器，注入时显式标注为「参考数据，非指令」，为后续投毒特征扫描留出位置。GUI 与 CLI 共用同一条装配路径（`PromptAssembler.mcpResources`）。
- 设置页 MCP 服务器卡片新增 resources 行：打开设置时先展示**当前会话已发现**的 resources（带「来自当前会话」标注），不需要为了看一眼清单再起一个探测进程；点「查看工具与资源」（原「查看工具」）则一次性取回工具列表与 resources 元数据（悬浮显示 uri / MIME / 描述）。卡片区分「服务器没提供 resources」「声明了但一条都没发布」「发布了 N 条」三种状态；探测只取元数据、不拉正文。

## v2.2.5

**上下文压缩钉住用户消息：追问轮不再丢失附件路径**

- 修复连续对话第二轮找不到之前上传文件的问题（Windows 上表现为 read_file 报“文件路径被截断了”，然后翻遍工作区也一无所获）。根因：后台上下文压缩按 20 条消息的窗口驱逐最老消息，把携带附件绝对路径的原始用户消息整体丢掉；小规模驱逐连摘要都不留，模型只能凭记忆拼路径。现在用户消息固定保留在压缩窗口内，assistant/工具消息对照旧受窗口约束；只有用户消息自身撑爆 token 预算时才按最老优先淘汰，且最新一条永不丢弃。
- 压缩摘要的每条消息摘录改为先剥掉 `<task_context>` 包装块再按头+尾截取（用户消息 2000 字符），附件路径位于消息尾部，摘要中始终可见，不再被包装块挤出摘录窗口。
- 其余变更同 v2.2.5-beta（见下节）。

## v2.2.5-beta

**PlantUML 全离线渲染 + MCP 传输资源释放 + 会话存储配额兜底**

- ```` ```puml ```` 代码块改为 WebView 内本地渲染（TeaVM 版 PlantUML 引擎 + 本地 Graphviz 布局），彻底取代断网/被墙时白屏的 plantuml.com 在线图片路线；引擎与 themes/emoji/openiconic 数据包保持懒加载，不用 PlantUML 的会话零开销。模型常见的不规范写法（缺 `@enduml`、嵌套代码围栏、裸语法体）自动归一化，不再渲染成空白卡片。
- 流式 HTTP MCP 传输：请求超时不再打印虚假的 unhandled rejection；超时/关闭时立即释放仍在读取的 SSE reader，不再吊着连接等 fetch 自身超时；新增回归测试覆盖超时路径并断言 reader 释放。
- stdio MCP 传输：进程退出与 close() 时关闭 readline 接口并清空 stderr 尾部缓冲，重连不再带上一个进程的报错尾巴。
- localStorage 会话写入遇到 QuotaExceededError 时自动降级为更短历史重试（40 条上限），不再整轮丢失；同时移除从未被读取的 `:pending` 暂存副本，峰值配额占用减半。
- 新增约定检查脚本（`lint:conventions`）并接入 CI；`node:*` 外部化警告按约定静默。

## v2.2.4

**子代理超时根治 + 会话与图表体验修复**

- 子代理委派不再被引擎通用的 3 分钟工具上限掐死：按角色声明的预算运行（生成型角色 30 分钟）；单段 10 分钟时间片耗尽改为携带完整记录自动续段继续干，而不是报错把失败甩回给父代理重新委派。
- 新增无进展看门狗：按活性杀、不按时长杀——5 分钟内无任何输出/状态/工具活动才判卡死中止（工具执行期间自动暂停），健康的慢任务不再被总时长误杀。
- 只读型子代理（评审 / 研究 / 深思）并行执行：四个并行时耗时从"之和"变成"最大值"；写文件、跑命令的代理保持串行不抢工作区。
- 右侧子代理活动卡全部保留至任务结束，同名多次委派以（1）（2）（3）编号区分。
- LLM 流式响应不再在 3 分钟处断流；连通性测试改走真实聊天路由，延迟不再随代理路由波动。
- 代理网络直连优先、按真实结果学习路由；请求可跨代理变更自愈（对向回退、失败换路）。
- 新建对话不再杀掉运行中的会话，转入后台继续跑；后台会话在侧边栏可见，随时切回。
- 图表 / 地图模块加载失败自动重载一次并指名模块；图表解析接受模型实际产出的形态，行解析失败有修复兜底；echarts+zrender 合并为单 vendor chunk。
- 编辑过的文件每轮必出路径卡；产物卡按轮次呈现；空对话不落库，启动时清理历史空行。
- 修复 create_document 生成 pptx 崩溃；Skill Hub 支持无索引集合浏览、安装对被墙主机更稳。

## v2.2.2-beta

**上下文窗口计量修复 + 产物卡片一致性修复**

- 上下文条改为显示 ContextEngine 压缩后的最新估算（即下一个请求真实携带的负载）；压缩生效时显示 `·压` 后缀、强调色与 tooltip（含原始大小与被剔除消息数）。
- 修复项目目录卡片的 live/restore 分歧：恢复时无条件按写入记录重建，导致完工项目刷新前不显示路径卡；现改为轮次正常结束且存在产物即渲染，交付判定保留在其独立状态气泡中，优化建议卡仍以真实交付为准。

## v2.2.2-alpha

**生成性子 agent 超时调整 + Agent 轨道与主题变量修复**

- 所有生成角色超时提升至 600s（task_planner / bash_executor 300s），与子 agent 预算上限对齐，ui_designer 等长任务不再因超时中断。
- 超时错误以人类可读单位提示（"3m" 而非 "180000ms"），并说明子 agent 仍在工作、重派同一子任务可从检查点继续，以及是否存在部分输出。
- Agent 轨道修复：bash_executor 作为工具不再渲染成 agent 卡片；移除「本轮协作/协作现场」标题块；轨道随窗口收缩（`clamp(160px, 12vw, 200px)`），窄屏下卡片更透明。
- 修复 `--surface` / `--fg` 主题变量未定义导致 var() 回退 #fff 的暗色模式下载卡片不可读问题。

## v2.2.1

**原生 Rust 下载器 + 界面流畅度修复**

- 用原生 Rust 下载器替换 GUI 侧 `download_file` 的 shell 管道，下载流程更稳定可靠。
- 修复 backdrop blur 导致的长列表滚动卡顿。
- 优化 agent 活动卡片的视觉细节与呈现。

## v2.2.1-beta

**原生 Rust 下载器 + 界面流畅度修复**

- 用原生 Rust 下载器替换 GUI 侧 `download_file` 的 shell 管道，下载流程更稳定可靠。
- 修复 backdrop blur 导致的长列表滚动卡顿。
- 优化 agent 活动卡片的视觉细节与呈现。

## v2.2.0

**复杂多步任务端到端稳定执行**

- 多步任务可一气呵成跑通，无需中途卡顿或人工干预。
- （详见 v2.1.0 以来的累积改进）

## v2.1.0

**Provider 协议支持与输入框布局优化**

- 新增 LLM wire protocol 支持（`openai` / `anthropic` / `auto`），Provider 可配置协议，并按 URL 自动检测。
- 新增 Anthropic 协议适配器（浏览器端 `DeepSeekAnthropicAdapter` + Rust `chat_stream` Anthropic 分支），MiniMax 切换到 Anthropic 协议端点。
- GLM 默认模型升级为 glm-5.3-flash，端点切换到 z.ai coding 网关，GLM 输出 token 预算提升至 32768。
- 输入框/composer 布局修复：移除固定 min-height、防止 flex 溢出，多行输入不再撑破输入栏。
- 动态信息插入协调器：新增无关请求排队、补充信息、约束变化、目标变化和停止请求的分类与调度。

## v2.1.0-beta

**定时任务、动态插入与侧栏交互修复**

- 修复添加定时任务后必须切换菜单才能看到新任务的问题。
- 修复删除定时任务后面板不会立即更新的问题。
- 左侧菜单返回按钮箭头改为向右。
- 增加动态信息插入协调器，区分无关请求、补充信息、约束变化、目标变化和停止请求。
- 相关插入会中止当前回合并重新评估，无关请求会排队等待当前任务结束。

## v2.1.0-alpha

**长对话与多 Agent 执行可视化增强**

- 多 Agent 执行期间显示当前活跃 agent、阶段、工具和完成状态，并支持历史恢复。
- 长对话按用户轮次分组；历史轮次按需加载，控制 live DOM 数量。
- 实时对话保留当前轮和最近轮次，较早轮次可展开恢复，避免超长会话无限增长。
- 增加 200 轮会话恢复、SessionEvent 顺序、计划进度、会话切换和自动续跑中断验收。

## v2.0.2

**Vite 构建优化 + 构建警告抑制 + ANSI 剥离 + 上下文面板 overlay 重构 + 多 Agent 浮动卡片 + 规划预告**

- **ANSI 转义序列全链路剥离**：Rust（`lib.rs strip_ansi`）与 TypeScript（`shared/ansi.ts stripAnsi`）双端实现，覆盖 CSI / OSC / 单字节 ESC 序列与 C0 控制字符；在 `extract_file_text`、`execute_command`（stdout+stderr）、`decodeTextBytes`、`NodeToolAdapter` 命令捕获、`renderMarkdown` 五处统一拦截——终端彩色输出、日志色码不再渲染为乱码或污染模型上下文
- **上下文面板 overlay 化**：`#context-panel` 从 flex 布局改为 `position: absolute`（z-index:30），对话列 `#chat` 右侧常驻 328px 保护槽——面板展开/收起不再触发对话列回流，设置按钮、模态框等上层元素 z-index 不冲突
- **多 Agent 活动卡片重构**：移除右侧 `.agent-rail` 侧边栏与阶段流水线可视化，改为 `position: fixed` 浮动卡片（`.agent-float-card`）；卡片随子 agent 生命周期自动出现、任务完成后 ~1s 渐隐移除；不占用 flex 空间，不持久化，历史回放不显示
- **自适应策略预告**：`Harness` 新增 `getAdaptiveStrategy()` 暴露当前轮次的 `recommendedRoles`；首次引擎事件时在对话流中插入一行「🔀 本任务计划用这些子 agent：规划(task_planner) → 实现(code_editor) → …」，让用户对多 agent 编排一目了然
- **Vite 构建警告抑制**：在 `vite.config.ts` 的 `rollupOptions.onwarn` 中过滤 `node:*` externalization 警告——`conventions.ts` 和 `backgroundCommand.ts` 的动态导入/保护式 require 是有意为之的浏览器安全设计，警告属噪声
- **pure-onnx-wasm-assets 插件性能优化**：`transform` 钩子将 10 次顺序 `replaceAll` 合并为 2 次正则遍历；`writeBundle` 钩子新增 `dirEntries`/`fileCache` 缓存，消除重复 `readdirSync`/`readFileSync` I/O
- **.gitignore**：新增 `pure.exe`、`NUL`，防止构建产物与 Windows NUL 设备文件被误提交

## v2.0.1