# 支级隔离与合并契约 × relay 运行中追加阶段：独立设计稿（2026-12）

> 状态：设计稿（**B-P3a-1/2a 已落 2026-12-04；B-P3a-2b 的原始读口、读写工具 overlay 包装、结算摘要与 GUI 开关已落；B-P3a-3 的 `merge_branch` 出口（权限闸 + 子代理自合拒绝 + 全有或全无 + 临时写/回滚 + CLI Node 与 GUI Tauri 两面原子写端口）已落 2026-12-05；B-P3a-4 的未合并事实披露（工作台「N 个文件待合并 / 支账已全部合并」，合并后刷新）同日已落；B-P3b-1 的支级 git worktree（`isolate: 'worktree'`、上限 2、整支合并、未合并保留）已落 2026-12-05；B-P3c 不做**）。已落：`src/shared/branchChangeSet.ts` + 20 例（三路表全部分支、stale 防护、全有或全无、不改入参），`src/coding-agent/branchWriteLedger.ts` + 16 例（基线/上限/摘要；合并成功后按路径划账、账空回收），`src/shared/branchOverlayPort.ts` + 11 例与两面读口（CLI node:fs / GUI read_file 分块 + 拼接），`src/coding-agent/branchToolOverlay.ts`（读/写/替换落账、命令仍看树），`src/shared/branchMergeCommit.ts` + 7 例（prepare → commit → 倒序回滚）与 `src/coding-agent/branchMergeOutlet.ts` + 7 例（call_id 归属、在飞拒绝、部分合并划账）；活动投影带 `changeSet`，合并成功后再推一拍（`onMergeState`）刷新同一张卡。这些层都不碰会话树。本文只回答「该不该做、做什么」，结论是三拆——**B-P3a 支级写账 + 三路合并契约（推荐先做，纯函数层可测，零行为变化）**、**B-P3b 只有要跑命令的支才开 worktree（条件触发，等真机判例）**、**B-P3c relay 运行中追加阶段（不推荐做，`depends_on` 已覆盖）**。契约与测试就位后才落 `merge_branch`：工具、权限闸、执行面与回滚都在 §3.5 约束内，子代理自合在 overlay 工具面直接拒绝。
> 判据：隔离与合并都属于**物理不变量 + 契约**（[decision-boundary-2026-11.md](decision-boundary-2026-11.md) §四）。「这支的改动要不要落进主树」是模型决策；「怎么落、冲突怎么拦、主树永远不留半成品」是宿主手脚；「指定哪一支要隔离成目录」也只能是模型的显式声明，宿主保物理上限。
> 依赖：[compaction-cache-and-orchestration-design-2026-12.md](compaction-cache-and-orchestration-design-2026-12.md) B-P3 行、[parallel-window-utilization-2026-11.md](archive/parallel-window-utilization-2026-11.md) §三、[multi-agent-self-evolving-architecture.md](multi-agent-self-evolving-architecture.md) 防缠三原则。取数：读本仓库 v4.11.8 源码（会话级 worktree 4.1/4.4、`FileLockManager`、`FileWriteOwnership`、`relayPipeline`）；没有支级 worktree 的真机判例，本文不把「未验证的收益」写成事实。

## 〇、结论先行

| 候选 | 判断 | 理由 |
|---|---|---|
| 默认给每个支开 worktree | **不做** | 依赖 bootstrap（node_modules/构建缓存）成本远大于收益；多数支写不同文件，现有的 per-path 锁 + 写所有权已经挡住丢更新 |
| B-P3a 支级写账 + 三路合并契约 | **先做** | 它给出「这支做了什么」的可合并单位与冲突边界，纯函数可测，不碰依赖、不碰存档；主树在所有路径上都有物理保证 |
| B-P3b 显式声明才开 worktree | **条件做** | 只有「支要跑测试/构建、必须看见自己的改动」时才值得；上限 2 个并发、非 git 工作区诚实拒绝 |
| B-P3c relay 运行中追加阶段 | **不做** | 现在 `depends_on` 已能表达「新阶段等这支结算后起飞」；运行中追加的唯一真增量是「消费部分产出」，那是流式协议，另立文档 |

一句话：**先把「支的改动」变成一份可合并的账（默认不合、模型显式请求），再把「要跑命令的支」按需隔离成目录；relay 不动。**

## 一、现状（带锚）

- **会话级 worktree 已落**（roadmap 4.1/4.4）：第二个会话打开同一仓库时自动得到 linked worktree——`shared/worktreeBinding.ts:50` `resolveSessionWorkspace`（目录 `~/.pure/worktrees/<repo-slug>/<sessionId>`、分支 `pure/session-*`、`describeWorktree` 从 git 元数据读回绑定）；出口是 `shared/worktreeFinish.ts` `mergeWorktreeBack`（脏支先自动提交 → 合入主工作区分支 → 冲突立即 `merge --abort` → worktree/branch 清理尽力而为）。**它的粒度是会话，不是支。**
- **支共用同一份工作区**：`ToolRegistry` 的 `subagentExecutor`（`:135,170`）就是主线同一个工具适配器，子代理的工具调用经 `executeRouted`（`:457`）落进同一棵树；同文件写安全只靠 `engine/FileLockManager.ts:24` 的 per-path 锁（防并发交错）与 `engine/FileWriteOwnership.ts` 的**执行者版本纪律**（换人写必须先读过对方那一版；append 只对自己上一版成立）。
- **relay 是声明式静态链**：`engine/relayPipeline.ts:76` `parseRelayDecl`、`:107` `planRelayLevels`（本批 DAG 起飞顺序）、`:154` `isExternalDep`（指向在飞支时交给编排器排队）；跨批依赖走 `queuedTakeoffs` + `isPending`（`coding-agent/SubagentOrchestrator.ts:430,664`），结算后在批次点起飞。**链在派发时定死，运行中不能追加阶段。**

三处真实缺口：

1. **写可见性**：锁只保证不并发交错；支 A 写了一半、支 B 读到的就是半成品，支 A 的测试看到的也是支 B 的编辑。先后写更会互相覆盖——`FileWriteOwnership` 只能要求「先读过」，读到的也可能已经是对方改过的版本。
2. **没有合并单位**：支的写直接落进会话树，结算时没有「这支改了什么」的账，模型/用户无法在落盘前决定合不合、合哪一部分。
3. **relay 只能派发时定拓扑**：运行中想插一个阶段，今天只能再派一支并声明 `depends_on`。

## 二、为什么不做「默认支级 worktree」

| 维度 | per-path 锁 + 写所有权（现状） | 支级写账 overlay（B-P3a） | 支级 worktree（B-P3b） |
|---|---|---|---|
| 隔离对象 | 无 | 编辑 | 编辑 + 命令（测试/构建） |
| 磁盘 | 0 | 每支每文件一份内容 | 每支一份工作树（≈ 仓库大小；不复制对象库） |
| 依赖 bootstrap | 无 | 无 | **每支都要**（node_modules/构建缓存冷启，分钟级） |
| 合并单位 | 无 | `ChangeSet`（纯文本三路） | git 分支（工具链齐全，但冲突仍是人工） |
| 非 git 工作区 | 可用 | 可用 | **不可用**（诚实拒绝） |
| 自进化写入 | 直写 `~/.pure` | 不受影响（在工作区外） | 不受影响，但 worktree 里写的记忆不会被看见（必须走提案） |

判断：支的绝大多数工作是「读若干文件 + 改不同文件」，worktree 的依赖成本是纯浪费；overlay 把「改了什么」变成可合并单位，成本只有几份文本。**只有要跑命令的支**才需要真正的目录，且必须由委派显式声明，不能默认。

## 三、B-P3a：支级写账与三路合并契约（核心）

### 3.1 形状（纯类型，放 `src/shared/branchChangeSet.ts`）

```ts
export type ChangeKind = 'create' | 'modify' | 'delete';

/** 一支的一笔写：基线版本号来自宿主在支起飞时/首次写时拍的快照。 */
export interface BranchChange {
  path: string;
  kind: ChangeKind;
  /** 基线内容的哈希（起飞后第一次写时拍；用于三路比较）。 */
  baseHash: string;
  /** 支写下的内容哈希（create/modify）；delete 时为 null。 */
  branchHash: string | null;
}

export interface BranchChangeSet {
  callId: string;
  /** 起飞代次：同一路径被不同代的支各写一次时，账不混。 */
  epoch: number;
  changes: BranchChange[];
  /** 账本本身的上限事实（超限即拒绝写，不静默丢弃）。 */
  truncated: boolean;
}

export type MergePlan =
  | { kind: 'clean'; files: BranchChange[] }
  | { kind: 'conflict'; paths: string[]; reason: 'both-changed' | 'delete-vs-modify' }
  | { kind: 'stale'; paths: string[] }
  | { kind: 'empty' };
```

纯 API（宿主只喂内容，不读磁盘）：

```ts
export function planMerge(
  changes: readonly BranchChange[],
  current: ReadonlyMap<string, string | null>, // 主树此刻的内容（null = 不存在）
  base: ReadonlyMap<string, string>,           // 基线内容（只在冲突判定用）
  branch: ReadonlyMap<string, string | null>,
): MergePlan;
```

### 3.1a 宿主账本（B-P3a-2a，已落 2026-12-04）

`src/coding-agent/branchWriteLedger.ts` 把「收不收得下」写成可测的契约，仍不读磁盘、不读时钟：树里的那一版由调用方用 `noteRead(path, content | null)` 喂进来（`null` = 读时不存在），写账用 `store(path, content, kind)` 收下，`summary()` 给结算摘要，`toChangeSet()` 产与 `planMerge` 同源哈希的账。

- **基线只拍一次**：支第二次读同一路径（别人改过）不重拍基线——基线是「支第一次看到的那版」，否则合并会把别人的改动当成支的。
- **声明必须与基线自洽**：已存在的文件不能 `create`，不存在不能 `modify`；不自洽一律拒绝，不猜。
- **上限是拒绝、不是截断**：单文件 256KB / 单支 5MB / 200 文件（`BRANCH_OVERLAY_LIMITS`，暂定值），超限一个字节都不收，错误里明说「会话树没被碰过」；基线本身超过 256KB 的路径记 `oversized`，改写时给上限理由，不假装读过。
- **账里没有「被丢掉」的改动**：`toChangeSet().truncated` 恒 false——超限拒绝而不是静默截断。

**接线现状（2026-12-05）**：

1. **读/写工具的 overlay 包装（已落）**：`coding-agent/branchToolOverlay.ts` 在 `runDelegation` 给每支包一层 `ToolAdapter`——`read_file` 先读账，`write_file`/`edit_file`/`replace_files` 落账，`execute_command` 仍交给宿主看会话树；结算体附 `changeSet` 摘要（`notMerged: true`）。开关两面：CLI `PURE_BRANCH_OVERLAY=1`、GUI 设置页 `branchOverlay`（缺省关 = 写透）。
2. **原始文件端口（已落 2026-12-04）**：基线与「支读自己的写」必须拿字节，不能拿带行号的展示文本。`shared/branchOverlayPort.ts` 把「分块 200 行 + 截断对半拆读 + 拼接」写成纯流程：CLI `NodeToolAdapter.readBranchFile` 走 `node:fs`（二进制嗅探、超限拒绝），GUI `TauriToolAdapter.readBranchFile` 先 `path_info` 拿存在/大小，再用 `read_file` 的显式范围 + `lineNumbers:false` 分块拼回。单行 >2000 字符、块本身超预算、二进制/目录都诚实拒绝，不拼半截基线。
3. **结算出口（已落 2026-12-05）**：`merge_branch(call_id[, paths])` 由父模型显式调用，过 `PermissionManager` 写闸后交给 `BranchMergeOutlet`：在飞/排队支拒绝、未知 `call_id` 列出仍有账的 id、conflict/stale 零写；落盘走 `commitMergePlan`（同目录临时文件 + rename，失败按 prepare 读到的原内容倒序回滚），成功后已合路径从账里划掉、账空收回。宿主端口两面同名实现：Node `readCurrent`/`atomicWrite`/`atomicRemove`（`node:fs`），Tauri `read_file_current`/`write_file_atomic`/`remove_file_atomic`（Windows 走 `MoveFileExW(REPLACE_EXISTING)`）。没有端口的主机诚实拒绝，不退化直写；子代理在 overlay 工具面被直接拒绝自合。

### 3.2 基线从哪来

- **支起飞时**宿主记一个会话代次（`epoch`）与该会话树的路径版本表；支第一次写某路径时，宿主把当时的**内容**存进账（上限内）——不在起飞时全量快照（那是第二条 worktree 的成本）。
- 支读某路径时，既有 `notePathRead` 已记「读到的版本」；写账把这一版当作基线，除非该路径在支起飞后已被别人写过（那时基线取「支读到的版本」，冲突判定按三路）。
- 基线内容只用于**冲突摘要**，不用于自动解冲突；超上限（如单文件 256KB / 单支 200 文件 / 5MB）时拒绝记账并诚实报错（「这支的改动太大，合并不安全；请拆小或改用 worktree」）。

### 3.3 三路合并判定（`planMerge` 的表）

| 主树自基线 | 支 | 动作 |
|---|---|---|
| 未变 | 改 | 落支版本（clean） |
| 已变，且等于支版本 | 改 | no-op（clean） |
| 已变，且不等于支版本 | 改 | **conflict**（both-changed） |
| 已删 | 改 | **conflict**（delete-vs-modify） |
| 已改 | 删 | **conflict**（delete-vs-modify） |
| 未变 | 删 | 删（clean） |
| 不存在 | create | 落支版本（clean） |
| 已存在（同名新建） | create | **conflict**（both-changed） |

规则：**全有或全无**——`planMerge` 返回 conflict/stale 时，宿主一个字节都不写；主树永远不留半成品。合并是宿主逐个 `prepare → commit`（临时文件 + rename），任一步失败回滚已写文件（按基线内容恢复）。

### 3.4 谁决定、谁执行

| 动作 | 归属 |
|---|---|
| 这支的改动要不要合进会话树 | **模型**：结算体附 `ChangeSet` 摘要（路径数、新增/改/删、冲突预判），模型用 `merge_branch(call_id)` 显式请求；不请求就不合（支账保留到会话结束） |
| 合哪些路径 | **模型**：可传 `paths` 子集；宿主按子集做三路判定 |
| 怎么落盘、冲突怎么拦、回滚 | **宿主**：`planMerge` + 临时写 + 回滚；冲突作为诚实错误返回（文件 + 两边摘要），不猜、不自动合并 |
| 不合并 / 丢弃支账 | 不调 `merge_branch` 即不合；账随会话结束消失（本轮没有 `discard_branch` 工具） |
| 上限 / 并发 / 非 git 回退 | **宿主**（物理不变量） |

披露：结算体里只写事实——`change set: 3 files (2 modified, 1 created), not merged`；不写「建议合并」。

### 3.5 失败语义与红线

1. **主树脏只对账内路径生效**：`mergeWorktreeBack` 的「主树脏就拒绝」在支级改成「账内路径被外部改过 → conflict」；账外路径的未提交改动不影响合并（不能把用户正在写的文件当冲突）。
2. **冲突不自动解**：不写「取 ours/theirs」的默认；摘要只给两版哈希与行级 diff 摘要，决定权在模型/用户。
3. **不合并二进制/大文件**：二进制只做相等比较（都改则 conflict）；图片/二进制超过上限拒绝记账。
4. **不做跨支直接合并**：只合到会话树；支 A 与支 B 的冲突由会话树这一层体现，不引入支间 merge。
5. **不碰会话存档**：支账只活在会话进程里；重启后未合并的支按失败/中止处理（与今天丢支一致），`SessionSnapshotV3` 不动。
6. **权限不变**：`merge_branch` 是写动作，必须走 `PermissionManager` 的写闸；子代理不能自己合并（只有父模型/用户能请求）。

### 3.6 与现有锁/所有权的关系

- `FileLockManager` 仍是**并发安全**的唯一来源；overlay 不替代它。
- `FileWriteOwnership` 仍是**同树写纪律**；合并写由宿主以 `main` 身份落盘，属于「接管」，结果里明说来自哪一支。
- overlay 的写**不取树写所有权**：`BranchToolOverlay.getMetadata` 把写类工具报成 `isWrite: false`（引擎因此不取写锁、不记 `FileWriteOwnership`），因为字节只进账、会话树一个字节没变。否则支的「写」会替支认领树的版本，主线或别的支之后的真正写会被判成盲写（2026-12-04 接线用例实测：同路径第二次运行被 `notePathWrite` 在取工具前拒绝，`write_file` 根本没执行）。
- 支的写仍走同一棵会话树？**不是**——B-P3a 的支写落在支账里（overlay 视图：支读自己的写，别人看不到），命令执行仍看会话树（见 3.7 的披露）。这是 overlay 的唯一分叉点，必须在工具说明与 envFacts 里写清。

### 3.7 overlay 的边界：命令看不到支的编辑

- overlay 只隔离**编辑**。支跑 `execute_command`（测试/构建）时看到的是会话树，**看不见自己未合并的编辑**——这必须作为事实告诉模型：`branch edits are not merged yet; commands run on the session tree`。
- 实现（2026-12-04）：开启时子代理 system prompt 尾部附 `[branch overlay]` 事实（开关缺席时这段为空，逐字节不变）；每条 `write_file`/`edit_file`/`replace_files` 结果也带同一句「未合并」。
- 需要「测试看见自己的改动」的支，显式声明 `isolate: 'worktree'`（B-P3b），不靠 overlay 假装。
- 非 git 工作区一样能 overlay（纯文本账），worktree 请求则诚实拒绝。

### 3.8 与自进化（记忆/课程）的关系

- 记忆与课程写在 `~/.pure`（宿主级），不在工作区，overlay/worktree 都不覆盖——支的 lesson 仍走既有的提案/确认通道，不能借支账「合进」共享记忆。
- 支改写工作区里的 `AGENTS.md` 属于普通文件，走同一套合并/冲突；它不会被自动应用（否则一个支能悄悄改掉全局规矩）。

## 四、B-P3b：需要跑命令的支才开 worktree

**落地形状（B-P3b-1，2026-12-05）**：`src/coding-agent/branchWorktree.ts` 的 `BranchWorktreeManager` 负责建树/交工具面/合并/保留；编排器只加一条 `isolate` 声明与「结算带未合并事实」。宿主端口缺席时 `isolate` 根本不进 schema（存在旧委派复放带它，则受理前诚实拒绝）。超上限选「诚实拒绝」而不是排队（设计稿允许二选一：排队要改受理通道，收益不如一个说得清的错误）；工作树未合并时**不自动删**，`unmerged()` 如实交出清单，会话结束不静默销毁。git 全走注入的 argv 原语（CLI 用 `NodeToolAdapter.runArgv`，GUI 用 `workspace.ts` 那条 execute_command 通路），不经 shell。

- 触发：委派参数显式 `isolate: 'worktree'`（缺省 `'overlay'`）；宿主只在它是 git 仓库时接受，非 git 诚实报错。
- 命名：沿用会话级约定——目录 `~/.pure/worktrees/<repo-slug>/<sessionId>/<callId>`，分支 `pure/branch-<session>-<callId>`；`describeWorktree` 读回 `mainBranch`。
- 上限：**并发 2 个支级 worktree**（会话级 worktree 不计入）；超限时排队（沿用 `queued` 语义）或诚实拒绝，不顶掉在飞支。
- 依赖：**不自动复制/链接 node_modules**。命令在冷 worktree 里失败就如实报（「依赖未安装；先在该 worktree 里安装，或改用 overlay + 主线测试」），不静默回退到共享树。
- 合并：worktree 的出口复用 `mergeWorktreeBack`（自动提交脏支 → 合并 → 冲突 abort → 清理尽力而为）；合并后该支账作废（内容已经在分支/会话树里）。
- 隔离生效范围：读、写、命令都在 worktree 里；主线与其它支看不到它，直到合并。
- 清理：支结算后不自动删 worktree（保留可复查/可重试）；会话结束时按 `mergeWorktreeBack`/`discardWorktree` 的规则清理，未合并的保留并如实披露。

## 五、B-P3c：relay 运行中追加阶段——不做

- 今天的表达已经够：新阶段在派发时写 `relay.depends_on: ['<在飞支 call_id>']`，受理收执照旧 `deferred:true`，依赖结算后由宿主调度起飞（`planRelayLevels` + `queuedTakeoffs`）。这就是「追加到链尾」。
- 运行中追加的唯一真增量是**消费部分产出**（新阶段不等结算就读中间结果）。那会引入「未结算的产出」这一新事实类型，需要流式协议、取消语义与配对规则——不是 relay 的拓扑问题，另立文档，不塞进 B-P3。
- 如果未来真出现「链中途要变拓扑」的判例，只允许 **append-only 到链尾**：宿主重新做 DAG 校验，已起飞阶段不动，排队语义沿用 `queued`，失败不自动重派；不允许改已声明阶段、不允许插到中间。
- 现在**不加** `append_stage` / `relay.add` 一类的工具：加上去等于给模型一个「改已发拓扑」的机械手，收益是零（`depends_on` 已覆盖），风险是拓扑与账本分叉。

## 六、分期与验收

| 期 | 内容 | 验收判据 |
|---|---|---|
| B-P3a-1（已落 2026-12-04） | `shared/branchChangeSet.ts` 纯函数 + 单测（无接线，20 例） | 三路表全部分支（clean/conflict/delete-vs-modify/stale/empty、同名新建、二进制相等）；不读时钟、不读磁盘、不改入参 |
| B-P3a-2a（已落 2026-12-04） | 支级写账的账本（基线/上限/摘要，无接线，16 例） | 基线只拍第一次读到的版本；声明与基线不自洽时拒绝；单文件 256KB / 单支 5MB / 200 文件超限拒绝且明说会话树没被碰；账里无静默截断 |
| B-P3a-2b（已落 2026-12-05） | 接线：读写工具的 overlay 包装 + 结算摘要 + GUI overlay 开关；原始读口（`shared/branchOverlayPort.ts` + 两面实现） | 支写不落会话树；无支时零开销；`FileLockManager`/`FileWriteOwnership` 行为不变；既有委派用例零回归；开关缺省关 = 写透 |
| B-P3a-3（已落 2026-12-05） | `merge_branch` 工具（显式请求 + 权限闸 + 全有或全无 + 临时写/回滚）与两面原子写端口 | 两支写同一文件：先合 clean、后合 conflict 且主树逐字节不变；running/排队支上调用 → 诚实错误；中途写失败倒序回滚；子代理自合被拒；Node 与 Tauri 端口各自通过单测 |
| B-P3a-4（已落 2026-12-05） | 披露与 UI（结算摘要、未合并事实）：工作台卡显示「N 个文件待合并 / 支账已全部合并」，合并后刷新 | 结算体/活动卡都只说事实；模型侧走 `ToolResult`/内部消息；rail 四行卡契约不动 |
| B-P3b-1（已落 2026-12-05） | 委派 `isolate` 声明 + worktree 创建/上限/合并/清理（`coding-agent/branchWorktree.ts`，8 例 + 编排器接线 7 例） | 真 git 仓库（临时仓库真实路径验证）：工作树内写与命令互见、会话树零字节改动；非 git 拒绝；并发上限 2 诚实拒绝；`mergeWorktreeBack` 冲突 abort，脏主树拒绝合并且记录保留 |
| B-P3c | 不做 | 不加工具；`depends_on` 行为零变化 |

回滚：B-P3a 默认**不合**（没有 `merge_branch` 请求就没有行为变化）；overlay 账本只活在进程内，不落存档；B-P3b 由 `isolate` 声明控制，缺省 overlay。

## 七、风险

1. **基线缺失导致误合并**：支在起飞前读过、别人又改过，基线取错会给出错误的 clean。缓解：基线一律取「支读到的版本」，且账内路径每次写都重拍当前内容；缺基线时按 conflict（宁可问，不可猜）。
2. **overlay 与命令可见性分叉**：模型以为测试看见自己的改动。缓解：工具说明 + envFacts 明写；需要测试的支显式 worktree。
3. **合并把主树留成半成品**：任何部分成功都不可接受。缓解：全有或全无 + 临时文件 rename + 失败回滚；冲突立即停。
4. **磁盘/依赖成本**：worktree 冷依赖导致「跑不起来」。缓解：上限 2、诚实报错、不自动复制依赖；真机判例前不提高上限。
5. **自进化被隔离拆碎**：支的记忆写入进不了共享记忆，或借支账混进全局规矩。缓解：记忆/课程只在宿主级，走提案；工作区文件按普通合并处理。
6. **UI 当模型反馈**：冲突/未合并只在面板显示。缓解：全部走 `ToolResult` 与内部消息；面板只是人看。

## 八、未决问题（开工前必须回答）

1. 支账在父回合之间是否保留？本文取「保留到会话结束」，因为模型可能跨回合决定合并。若真机证明模型从不延迟合并，可改成「结算即过期」。
2. `history` 类大文件（如本仓库的 `lib.rs`）来回改时，账的上限会不会频繁触发？需要一次真机判例定上限（本文暂定单文件 256KB / 单支 5MB / 200 文件）。
3. 会话级 worktree 与支级 worktree 同时存在时，`~/.pure/worktrees` 的清理责任归谁？本文取「各自清理，会话结束先清支级」。
4. 合并是否需要 `git` 参与（对 git 工作区用 `git diff` 做摘要）？本文取「不依赖 git」——纯文本账在所有工作区一致；git 只用于 `isolate: 'worktree'`。
