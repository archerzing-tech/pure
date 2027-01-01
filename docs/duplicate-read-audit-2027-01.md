# 重复读与重复调用调查及按文件指纹复用方案（2027-01-01）

> 状态：**已实施（2027-01-01，实现提交 `2d52b29f`）** | 锚：基线提交 `4224b704`（v4.15.12）；落地记录见 §五 | 样本：调查时 `~/.pure/sessions/` 最近 162 个真实会话（3839 次工具调用）+ 7 个引擎对照场景 | 相关：[watchpoints-2026-12.md](watchpoints-2026-12.md) W-2、[跨回合重复命令去重方案-2026-12-06.md](跨回合重复命令去重方案-2026-12-06.md)

## 一、问题

用户反馈：pure 会重复调用、重复读写——同一个文件已经读过一遍，过了一段时间又读一遍。

用两类证据核查：

1. 扫描本机 `~/.pure/sessions/` 下最近 162 个真实会话（3839 次工具调用），统计同文件/同参数的重复读、同内容重复写、同参数重复命令。
2. 写 7 个引擎对照场景，用计数适配器确认真实执行次数（`tmp/repeat-read-probe.test.ts`，本地探针，未入仓库；2027-01-01 修订时复核 7 个场景输出与 §1.2 表一致）。

可复现性说明：扫描脚本为一次性本地脚本、未入仓库，样本取自调查当时的会话目录（此后目录仍在增长，当前已有 204 个）；本表即统计基线。对照场景探针在被 gitignore 的 `tmp/` 下，实施时应转成仓库内正式测试（见 §五）。

### 1.1 真实会话统计

| 类别 | 次数 | 说明 |
|---|---:|---|
| 同参数 `read_file` 重读，中间没有对该文件的写入 | 67（涉及 14 个会话） | 其中文本文件 10 次、图片 57 次 |
| 同文件不同参数重读（中间无写入/命令） | 127 | 121 次是不同行范围的分段读，6 次是整读后再读子区间 |
| 中间没有任何动作的完全重复读 | 0 | 紧邻/同批重复已被现有去重拦住 |
| 完全相同的重复写/编辑（中间没有写入） | 0 | 同文件多次写都是改内容后的迭代编辑 |
| 完全相同的重复命令（中间没有写入或新命令） | 0 | 命令重跑基本都发生在写入之后 |
| 同批重复调用 | 0 | 模型没有在同一批里重复发同一调用 |

73 个多回合会话里有 18 个出现跨回合同文件重读。典型文本文件例子：

- `session_1798196724590_3`（7 回合）：`report.mjs` 在第 1、2、4 回合各读一次；`orders.csv` 在第 1、3、5 回合各读一次；`summary.json` 第 2、4 回合；`report.md` 第 2、3、4、5 回合。期间只改了 `analytics.mjs`、测试脚本等别的文件，目标文件没有变。
- `session_1798251423830_3`（6 回合）：`orders.csv` 第 3、5 回合各读一次，中间只改了 `analytics.mjs` 和 `analytics.test.mjs`。
- 图片的 57 次重读多数是重新截图后的再次查看（命令本身重写了图片），属于合理重读。

### 1.2 对照场景

下表「真实执行次数」指指定场景里 `read_file` 的真实执行次数：

| 场景 | 真实 `read_file` 执行次数 | 结论 |
|---|---:|---|
| 同回合：读 A → 读 B → 再读 A | 1 | 正常复用 |
| 同回合：读 A → 写 B → 再读 A | 2 | 无关写入把 A 的缓存清掉了 |
| 同回合：读 A → 跑命令 → 再读 A | 2 | 任意命令把 A 的缓存清掉了 |
| 跨回合：读 A → 再读 A | 1 | 正常复用 |
| 跨回合：读 A → 写 B → 再读 A | 2 | 无关写入把会话账里的 A 清掉了 |
| 同回合：整读 A → 按行范围读 A | 2 | 参数不同不命中 |
| 同批：并行发两条读 A | 1 | 正常复用 |

## 二、根因

当前文件读复用是按「整个世界有没有变」作废的，不是按文件作废：

1. **任何成功写入清空全部读缓存**
   - `AgentLoopEngine.runLoop` 的 `batchChangedWorld` 只要本批出现任意一个成功、非 deferred、非只读、非 `execute_command`、且不是校验脚本写入的工具结果（写入/编辑/MCP 副作用等）就为真（`AgentLoopEngine.ts:2255-2263`）。
   - 为真时 `turnReadRuns.clear()`、`turnWholeFileReads.clear()`、`sessionReuse.bumpWorld()`（`:2290-2295`），所有文件的读记录一起作废。
   - 另有 deferred 委派分支 `batchDispatchedDelegation` 也会推 `turnWorldGen` 并清空三张同回合表（`:2296-2300`），只是不推进会话世界代。
   - 例子：改了 `analytics.mjs`，没改过的 `orders.csv`、`report.md` 的缓存也被清掉。
2. **任何新的 `execute_command` 也清空全部读缓存**
   - 同回合命令记账里，首次出现的命令会把 `turnWorldGen` 加一，清空 `turnCommandRuns` 与 `turnWholeFileReads`，并 `sessionReuse?.bumpWorld()`（`:2323-2328`）。
   - `turnReadRuns` 的 Map 本身没有被 clear，但条目记录的 `worldGen` 与新一代不匹配（命中判据在 `:1934`），效果同样是全部失效。
   - 跑一次验证命令，也会让之前读过的所有文件失去复用资格。
3. **只有校验脚本写了定向作废**
   - `isVerificationScriptWrite` 与 `scriptWrites` 已实现「只作废引用该脚本的记录」，说明按路径作废可行；但普通 `write_file` / `edit_file` 没有用这套口径，仍然走全局清空。
4. **读缓存按完整参数作 key**
   - `callKey(tool, args)` 精确匹配；同文件换行范围/选项就是新 key，不能复用已读正文。
5. **会话账本只在内存**
   - 进程重启后为空；这是次要因素，本次样本里的重复读都发生在同一进程内。

排除项：样本中重复读之前的旧工具结果没有被压缩清理（`prevCleared` 为 0），所以这 67 次不是压缩后重新补读造成的，而是缓存被无关操作清空。其中 10 次文本同参重读各自的具体触发动作未逐条记入本文，验收回放时确认。

## 三、方案（最优）

把「重复读」的判断从「整个世界有没有变」改成「这个文件有没有变」，并让读取工具自己持有缓存。

1. **按文件指纹缓存正文**
   - `read_file` 成功后缓存该文件的解码后完整正文，并记录文件指纹：修改时间、元数据变更时间、大小、文件号（`mtime + ctime + size + inode`）。加 `ctime` 是因为 `cp -p` / `tar -x` / `touch -r` 之类会保留 mtime，单靠 `mtime + size + inode` 看不出内容变化；Windows 上 Rust 标准库稳定 API 没有可直接用的文件号，实现时用平台扩展取文件索引，或退回包含 `ctime` 的保守实现并在代码里注明平台差异。
   - 再次读同一路径时只查一次指纹：
     - 指纹没变：直接返回缓存内容，不再读磁盘。
     - 指纹变了或读不到：真读并更新缓存。
   - 缓存的是原始正文而不是某个视图的成品：`startLine/endLine`、`lineNumbers`、`headLines`、`outline`、默认头部切片都在命中后按现有格式化逻辑重算，输出必须与真读逐字节一致。目录、超过读取上限（64MB）或不可解码的读取不缓存。
   - 缓存 key 用解析并规范化后的绝对路径（含工作区根、符号链接与大小写实际形态），不能只用模型给的相对路径。
   - 图片读取走 `read_image_file` 独立通道，不进本缓存（样本里 57 次图片重读也不属本方案治理范围）。
2. **所有落盘写入口统一作废对应路径**
   - 不只 `write_file` / `edit_file`：`replace_files`、Rust 的 `write_file_atomic` / `write_file_stream`、撤销快照恢复、overlay 合并应用等所有落盘写收口到同一失效口；写到哪个路径就清哪个路径的缓存，覆盖「同毫秒内写到相同大小」这种指纹可能不动的场景。
   - 外部修改（命令脚本、别的进程）由指纹检查兜住；无法命中写入口的改动至少靠 `ctime` 兜底。
   - 支级 overlay 的写只进支账、不落盘，不应也不能清磁盘缓存；支内读由 overlay 在缓存之上拦截（见第 5 条）。
3. **分段读复用同一份全文**
   - 同路径的 `startLine/endLine` 读取，指纹没变就从缓存全文切片按原格式输出，不再读磁盘；整读后再读子区间同样命中。
   - 必须保住现有语义细节：行号 gutter、截断脚注，以及 `lineNumbers:false` 的字节精确原文（overlay 基线重建依赖它）。
4. **取消无关操作对读缓存的全局清空**
   - 写别的文件、跑命令不再清别的文件的读缓存；是否命中只看目标文件指纹与写入口定向失效。
   - 引擎侧对 `read_file` 的同回合/跨回合复用一并撤掉，改由执行层缓存唯一裁决，避免两层判定产生双重说明与双重计数；`turnReadRuns` / `sessionReuse` 继续只服务命令、搜索、列目录等非文件读取的保守复用，仍按世界代失效。
   - 校验脚本写入原本靠 `scriptWrites` 定向作废读记录，读缓存下沉后这部分由写入口按路径失效覆盖，引擎侧只保留命令/会话账的定向作废逻辑。
   - 范围只覆盖本地内置 `read_file`；MCP 前缀的同名工具（`xxx__read_file`）不走本地缓存，保持原行为。
5. **放在读取执行层，不放在引擎（含协议与分支约束）**
   - CLI 走 Node 读取工具，用 `fs.stat` 取指纹；桌面端在 Rust 的 `read_file` 里做缓存与指纹检查。
   - **需要协议改动，不能按「不改协议」实施**：Rust `read_file` 目前返回 `Result<String, String>`，要回传命中标记需扩展返回形状（或加旁路查询口）。引擎/宿主再把命中标记转成现有复用说明（`REPEAT_READ_NOTE` / `SESSION_REPEAT_READ_NOTE` 一类）与 `reusedFrom` / `commandReuseHits` 计数；`ToolRegistry`、`BranchToolOverlay`、权限包装等转发层要透传该字段。
   - **内部调用方**：同一 IPC 还被撤销快照、artifact 预览、`inputHistory`、overlay 基线读取（`readBranchFileInChunks` 要求 `lineNumbers:false` 的字节精确原文）调用。缓存要么只作用于模型面向通道（内部调用方 bypass），要么保证对这些调用方语义等价（指纹失效 + 输出逐字节一致）。
   - **分支隔离**：overlay 的 `read_file` 在宿主之上拦截支内改过的路径，未改路径落宿主读取并捕捉基线；缓存位于宿主 `read_file` 内，指纹检查保证基线不会拿到旧正文。worktree 支有独立根目录，绝对路径 key 必须包含各自根，不会互相污染。跨会话/跨子 agent 共享同一进程缓存可以保留，但前提是路径 key 规范化且失效口径（写入口 + `ctime` 指纹）无盲区。
   - 引擎不再用全局世界代管理文件读缓存；缓存只在内存，按体积/LRU 设上限（如 64 个文件 / 16MB），进程重启自然清空，不引入新依赖。
   - Rust 与 Node 两套实现需共用同一套判据与对照测试，避免两端失效口径漂移。
6. **不采用的做法**
   - 按路径版本表 + 猜命令改了哪些文件：命令副作用难以准确判断，猜错会返回旧内容。
   - 参数归一化/模糊匹配：容易把不同范围当成同一请求，拿错内容。
   - 缓存落盘跨重启：增加失效与一致性复杂度，收益有限。
   - 命中时只回短指针不回正文：旧结果可能已被上下文压缩清理，模型会丢内容；本方案明确不做，token 收益不纳入本方案口径。

## 四、必要性

1. **现有规则与复用目标不符，问题已真实发生**
   - 复用目标是「读过的没改过就别重读」（复用提示与用户预期），现有实现却按「世界有没有变」整表作废——代码注释把这种保守作废视为有意设计，但代价真实落在没改过的文件上。
   - 真实会话里已出现 10 次同一文本文件没被修改却重读；其中由无关写入/命令触发缓存清空的部分，修好后会消失。剩余是否命中取决于参数形态是否相同，回放时按具体触发动作确认。
2. **不改会在长任务里持续放大浪费（省的是磁盘 I/O 与壁钟时间，不省上下文 token）**
   - 写代码最常见的循环是「改一个文件 → 跑测试 → 看另一个文件」。每次写入/命令都会清空所有已读文件，模型只能反复重读没改过的规格、数据、参考文件，重新走磁盘读取与解码。
   - 收益边界要说清：命中后仍把缓存正文作为 tool result 回传，那一整份内容的上下文 token 照付。本方案省的是重复磁盘读取与读取链路等待，不是模型输入 token；要省 token 需短指针 + 压缩态回退，属另案。
   - 因此收益随文件体积、分段读次数和会话长度放大（121 次分段读、整读后读子区间都受益），对 10 次小文本同参重读本身收益有限。
3. **改动代价可控、收益以实测为准**
   - 读取时多查一次文件元数据，不引入新依赖，不改用户可见界面；但需小幅协议与统计接线（见 §三.5），并在 Rust / Node 两端各实现一套。
   - 分段读（121 次）也能避免重复读磁盘；是否复用看磁盘真实文件与写入口失效，不会把旧内容当新内容。
4. **不做的风险仅是继续浪费，不是正确性事故**
   - 这是省重复工作，不是修数据错误；因此可按优先级排期。
   - 行为更符合复用预期、对照场景明确、回归风险小；是否优先落地按实测等待/I/O 成本评估。

## 五、验收计划与落地记录（2027-01-01）

### 5.1 已实施

- **Node 执行层缓存**：`src/adapter/node/fileReadCache.ts`（规范化绝对路径 key、mtime+ctime+size+inode 指纹、64 文件/16MB LRU、写入口定向失效）；`handleReadFile` 在建缓存前先查指纹，命中后从缓存全文重算 `startLine/endLine`、`outline`、行号 gutter 与 `lineNumbers:false` 视图；目录/图片/超限/不可解码不缓存。写入口 `write_file`、`edit_file`、`replace_files`、`create_document`、原子写删除、撤销恢复均已接线失效。
- **Rust 桌面端缓存**：`file_tools.rs` 新增同口径缓存与 `read_file_cached` 命令（返回 `{ content, cached, path }`）；模型面向的 `TauriToolAdapter` 走该命令并透传命中标记；内部调用方（撤销快照、artifact 预览、overlay 基线）继续走原 `read_file` 旁路。`write_file`、`edit_file`、`write_file_stream`、`write_file_atomic`、`remove_file_atomic`、`remove_path`、`replace_files`、`copy_file`、`save_file`、`save_file_binary` 均接线定向失效。
- **引擎去读缓存**：本地 `read_file` 不再走 `turnReadRuns` / 会话读账，改由执行层唯一裁决；引擎只在适配器回传 `readCacheHit` 时补 `REPEAT_READ_NOTE` / `SESSION_REPEAT_READ_NOTE` 与跨回合 `reusedFrom:'session'`，同回合按规范化路径区分文案，不重复计数。MCP 前缀 `xxx__read_file` 保持原引擎行为。
- **测试**：7 个对照场景转为仓库内正式测试 `src/engine/__tests__/readRepeatScenarios.test.ts`（真实 Node 适配器 + 引擎）；新增 `src/adapter/node/__tests__/fileReadCache.test.ts`（命中、无关写入保留、定向失效、同大小同 mtime 写入、外部命令改 A/改 B、保留 mtime 外部改写靠 ctime、删后重建、范围/大纲/无行号逐字节一致、目录不缓存、大文件头部复用）；Rust `read_file_cache_tests` 增加 4 个用例。
- **验证结果（2027-01-01）**：`bun run typecheck` 通过；相关 JS 测试 302 pass / 2 skip / 0 fail（含 `AgentLoopEngine`、`NodeToolAdapter`、`fileReadCache`、`readRepeatScenarios`、`branchToolOverlay`、`tauriToolAdapter` 等）；`cargo test read_file_cache_tests` 4 passed；`cargo check` 通过；`bun run lint:conventions` 通过。

### 5.2 真机验证与待复核

- **CLI 真机（2027-01-01）**：临时 HOME + 工作区（`a.txt` 已存在），`bun run cli --workspace … --provider WorkBuddy --model hy4.1-flash-free -p "依次读 a.txt → 写 b.txt → 再读 a.txt"`：三次工具调用顺序执行，`b.txt` 成功创建，第二次 `read_file a.txt` 显示 `0ms` 并带 `⟳ 同参复用：这份内容本回合刚读过、工作区没再变，没有重读`，输出 `完成`（8.4s）。
- **桌面端（2027-01-01）**：`PURE_DEPLOY_LOCAL=1 bun run build:gui:mac` 构建成功并替换 `/Applications/pure.app`；`bun run smoke:gui-write --timeout=240000 --settle-wait=45000` 通过（`ok:true`、`fileWritten:true`、10335 chars、toolCard/artifact/noDialectLeak/noteLabelSeen 均 true）。
- **桌面端整机复验（2027-01-01，重启后运行二进制与安装包哈希一致）**：`smoke:gui-write` 再次通过（`fileWritten:true`、7789 chars，各界面检查项均 true）；界面级重复读验证通过：真机 GUI 新对话按「读 `tmp/gui-repeat/a.txt` → 写 `tmp/gui-repeat/b.txt` → 再读 `a.txt`」执行，`b.txt` 落盘内容 `done`，工具卡出现「同参复用」，无方言泄漏（见 `tmp/gui-repeat-read.log` 与 `tmp/gui-repeat/repeat-final.png`）。Rust 侧重复读缓存行为另由 `read_file_cache_tests` 与 JS 对照测试覆盖。
- 10 次真实会话文本同参重读尚未逐条回放（需要旧会话目录与回放脚本；修复侧缓存已能覆盖无关写入/命令导致的失效，参数形态不同者仍需回放时逐条注明）。

### 5.3 原验收清单（保留对照）

- 对照场景全部满足：
  - 读 A → 写 B → 读 A：A 不再重读，B 正常写入。
  - 读 A → 跑命令改 B → 读 A：A 不再重读。
  - 读 A → 跑命令改 A → 读 A：A 必须重读。
  - 读 A → 写 A → 读 A：A 必须重读（覆盖 `write_file` / `edit_file` / `replace_files` / 原子写 / 流式写各入口）。
  - 整读 A → 按范围读 A：命中全文缓存。
  - 同批并行重复读 A：只真读一次。
- 指纹与失效边界：
  - 外部修改保留 mtime（如 `touch -r` 模拟）仍由 `ctime` 兜住；删后重建同路径不命中旧缓存。
  - 缓存命中下 `startLine/endLine`、`lineNumbers:false`、`outline`、默认头部输出与真读逐字节一致。
  - 目录、超大（>64MB）与不可解码文件不误缓存。
- 分支与内部调用方：
  - overlay 支编辑路径读自己的版本，未编辑路径基线正确；worktree 支不同根目录路径不串缓存。
  - 撤销快照、artifact 预览、overlay 基线读取不受缓存影响。
- 命中说明与统计：命中说明（复用 notice）与 `reusedFrom` / `commandReuseHits` 接线正确，不重复计数。
- 真实会话回放：对 10 次文本同参重读逐条回放，同一文本文件的无变化重读次数应为 0（参数形态不同导致不命中的条目逐条注明）。
- 7 个对照场景从 `tmp/repeat-read-probe.test.ts` 转成仓库内正式测试；现有读复用/跨回合复用测试按新口径更新并通过；`bun run typecheck`、相关 `bun test`、`bun run lint:conventions` 通过；Rust 侧相关测试通过。
- CLI 与桌面端各做一次真机写读验证（构建替换后）。
