> **已过时 · 已归档（2026-12-15）**：2026-12-11 评测复盘快照，事实与判例已归档。本文不再代表当前实现，不作施工依据；以代码与 [docs/README.md](../README.md) 为准。

# GUI 三连任务评测复盘（2026-12）

状态：事实与判例已归档；崩溃归因待复现 | 锚：`1bd8548` | 2026-12-11

这份复盘记录三件事：本轮真机三连任务的调用数据、`providers.ts` 预算修复的前后对照、
以及复跑后 GUI 的崩溃现场。数据全部取自会话落盘与系统崩溃报告，不采信模型自述；
可复跑的命令在最后一节。

## 一、真机调用记录

同一会话 `session_1796970953086_3`，模型 `deepseek-openai`（默认 1M 窗口，无显式窗口），
经 `bun run report:gui --run` 顺序发送三条消息。

| # | 任务 | 耗时 | 首字 | prompt | 输出 | 缓存命中 | 花费 | 产物 |
|---|------|-----:|-----:|-------:|-----:|---------:|-----:|---|
| 1 | 贪吃蛇小游戏 | 172s | 14,177ms | 428,204 | 35,191 | 94.5% | $0.0143 | 637 行 `snake/index.html` + `verify-core.mjs` |
| 2 | AI agent 技术汇总 | 869s | 1,278ms | 1,277,859 | 20,868 | 94.6% | $0.0188 | 24,976B `agent-tech-2026-12.md`，先落 323KB arXiv 原始数据再筛 |
| 3 | providers 预算审查 | 81s | 1,636ms | 0 | 0 | — | — | **无产物**（见下） |

合计：prompt 1,706,063（缓存命中 1,613,696 / 新输入 92,367）、输出 56,059、≈$0.0331。
工具调用 64 次：`execute_command` 26、`write_file` 12、`read_file` 10、`web_fetch` 9、
`edit_file` 5、`web_search` 1、`glob_files` 1。重复命令 0 条。

与上一轮（`session_1796883975352_2`：3,889,806 prompt / 78,562 输出 / ≈$0.0634 / 69 次工具）
不可直接相减：本轮第一条任务的范围更窄（只要求单文件 + 自验），第二条模型研究更深
（869s vs 330s），第三条没有交付。预算修复也不影响这组数字——默认 1M 窗口不走显式窗口
分支，`resolvePromptBudget` 的结果逐字节不变。

**第三条任务的异常收尾**：`turn_settled` 已写出，但 `stats.json` 的该回合没有 usage，
工作区没有 `review-providers.md`。最后一条助手文本停在「探针已经找出两个真实问题……
脚本第 105 行有类型 bug」，没有发出写报告的工具调用就结束了回合。这是回合收尾行为
（模型在没有工具调用的情况下收尾），不是预算改动引起的；中断后没有重发，所以这一条
在本轮算失败样本。

## 二、预算修复前后对照

### 1. 32k 阈值断崖（本次主修）

根因：显式窗口的输出保底 `EXPLICIT_WINDOW_MIN_OUTPUT = 32_768` 与小窗口阈值
`SMALL_WINDOW_TOKENS = 32_768` 同值，判断用 `<`。32767 走小窗口分法，32768 走显式路径，
`max(32768, 窗口×25%)` 被 75% 上限夹到 24576，输入只剩 7168——窗口多 1 token，输入掉 69.6%。

| 窗口 | 修前 输出/输入 | 修后 输出/输入 | 修前输入占比 | 修后输入占比 |
|---:|---:|---:|---:|---:|
| 32,767 | 8,191 / 23,552 | 8,191 / 23,552 | 71.9% | 71.9% |
| 32,768 | 24,576 / 7,168 | 8,192 / 23,552 | 21.9% | 71.9% |
| 32,769 | 24,576 / 7,169 | 8,192 / 23,553 | 21.9% | 71.9% |
| 40,000 | 30,000 / 8,976 | 10,000 / 28,976 | 22.4% | 72.4% |
| 43,690 | 32,767 / 9,899 | 10,922 / 31,744 | 22.7% | 72.7% |

改法：显式窗口一律按窗口 1/4 分输出（族天花板仍封顶），删除 32768 保底。1/4 份额在
131072 以下恒小于 32768，那条保底只可能在窗口 ≥ 131072 生效，而那时 1/4 已够到它——
等于一条永不触发的规则，却在小窗口上反向生效。代价：显式 32k–131k 窗口的输出上限低于
修前（32k 上 8192 vs 24576），换取装配层不再被挤到装不下系统前缀。族配对路径不变
（1M 窗口：输出 131072 / 输入 867904）。

### 2. 三个低优先级缺陷

| 项 | 修前 | 修后 |
|---|---|---|
| 显式窗口「重申」族窗口 | moonshot-v1-8k 填 8192：输出 2048 / 输入 5120（与留空不等价） | 输出 4096 / 输入 3072，与留空逐值一致 |
| 端点比较 | 加尾斜杠或 host 大小写变化 → 983040 的探测读数作废，回落 131072 | 尾斜杠 / host 大小写视为同一端点；换 host、改 path 仍作废 |
| 非法窗口三段和 | `w=0`/`-5` 夹成 1 后 sum=2 > 窗口 | 安全余量让出最后 1 token，sum 精确为 1 |

牵连一处旧断言：显式 reserve 4096 + 2048 窗口，余量由 512 改 511，三段和才等于 2048。
修前那条断言自己也是超窗的（和 2049），属于意图内变化。

### 3. 测试

`providers.test.ts` 70 pass / 0 fail。新增矩阵 guard：13 个窗口（512/1024/2048 极窄段、
32767/32768/32769 阈值邻域、40k/43690/65k/131k）× 3 种预留（缺省/2048/32768）× 2 种余量
（缺省/512）× 全部内置模型，断言三段和、输入 ≥1、同一 (reserve, margin) 下输入随窗口单调
不减、未成对路径不低于 25% 地板。旧 fleet guard 只跑缺省配对，采样点全在安全区，拦不住
阈值邻近的断层。

## 三、崩溃现场

**事实**：`pure-2026-12-11-145532.ips`，进程 `pure`（pid 21278），`EXC_CRASH / SIGABRT`，
`abort() called`。崩溃线程是主线程，栈自顶向下：

```
__pthread_kill → abort
std::process::abort
__rustc::__rust_foreign_exception
__rustc::__rust_panic_cleanup
std::panicking::catch_unwind::do_catch
std::panic::catch_unwind
wry::wkwebview::class::url_scheme_handler::start_task
WebKit::WebURLSchemeHandlerCocoa::platformStartTask
WebKit::WebURLSchemeHandler::startTask
WebKit::WebPageProxy::startURLSchemeTask
```

即：WebKit 请求一个自定义协议资源 → wry 的 `start_task` 入口执行 → 入口内抛出的是
**非 Rust 异常**（ObjC NSException），`catch_unwind` 兜不住，Rust 在 cleanup 阶段直接
`abort`。时间 14:55:32，与第三条任务收尾（14:55:09 落 `turn_settled`）和探针截图前后脚。

**已有补丁为什么没兜住**：`src-tauri/vendor/wry/src/wkwebview/class/url_scheme_handler.rs`
里已有 2026-12-06 的真机判例补丁，把 `start_task_inner` 包进 `catch_unwind`，panic 时丢
请求、写 `/tmp/pure-wry-panic.log`。这次该文件不存在，说明触发的不是 Rust panic，而是
ObjC 异常——`catch_unwind` 的语义边界恰好在「foreign exception」上：它会 abort，而不是
把控制权交回。补丁只覆盖了上游 #1856 那条响应投递竞态，覆盖不到这一层。

**同类记录**：`pure-2026-12-06-124108.ips` 是同一签名（`__rust_foreign_exception` +
`wry::...start_task`），当天另三次 SIGABRT 栈顶不含 wry 帧。说明这不是本轮复跑特有的
一次性事件，至少出现过两次，都发生在自定义协议资源加载路径上。

**尚未定位**：报告里没有 `lastExceptionBacktrace`，只有 `abort() called`，所以不知道
具体是哪一句 objc2 调用抛的；候选是 `start_task_inner` 里对 `WKURLSchemeTask` /
`NSURLRequest` / header 字典的消息发送（任务已被 `stop_task` 收走后继续用同一个 task 是
最像的触发条件）。

**已做的收口（2026-12-11）**：`src-tauri/vendor/wry/src/wkwebview/class/url_scheme_handler.rs`
的 `start_task` 现在套两层兜底，顺序不能反：

```rust
catch_unwind(|| objc2::exception::catch(|| start_task_inner(...)))
```

外层接 Rust panic（原有 12-06 补丁），内层 `@try` 接 ObjC 异常。反过来写成
`objc2 catch(catch_unwind(inner))` 就是这次崩溃：foreign exception 先撞上
`catch_unwind` 的 landing pad，`__rust_foreign_exception` 直接 abort。两类失败现都翻成
「丢弃该请求 + 写 `/tmp/pure-wry-panic.log`」，进程继续活；日志里带 URI。

URI 来源：新增 `LAST_SCHEME_URI`，在 `start_task_inner` 拿到 `url.absoluteString()` 后立刻
记录（异常一旦发生，现场就只剩这条 URI 可查）。异常分支从它取 URI；若异常发生在取 URL 之前，
日志会写「uri unknown」。不默认打印每次请求（一个回合几十上百条，日志会被洗掉）。

**验证**：
- `cargo test --no-default-features catching_objc_exceptions_works_in_this_build` 通过
  （新增于 `src-tauri/src/lib.rs` 的 `objc_exception_guard_contract`）。这条真的抛一个
  NSException 再断言 `catch` 返回 Err——退化形态（panic=abort、objc2 的 `exception`
  特性没开）不是编译错误而是运行期 abort，所以必须有这条。
- `cargo check --no-default-features` 通过；`bun run gui` 重建后进程正常拉起
  （PID 31035，15:31 构建）。
- **崩溃本身未复现**：按上次条件（同一会话的第三件任务收尾 + 探针交互）重发一次，
  消息落在重启后新建的空会话上、正常落盘结束，没有触发异常，`/tmp/pure-wry-panic.log`
  没生成。竞态窗口没撞上，所以「哪条自定义协议 URL」仍未确认；下一次复现会自动把
  URI 记进那个日志。

**下一步**：
1. 再复现时直接读 `/tmp/pure-wry-panic.log` 的 `uri:` 字段，而不是再猜调用点。
2. 如果拿到 URI，判断是资源已被 `stop_task` 收走后的迟到任务，还是响应侧 `didFinish`
   重入——前者可以在入口先比对 task uuid 直接返回，后者要改 `respond_with_404` 分支。
3. 改 vendored crate 的补丁要连同上面的判例注释一起留着，`wg` 升级时对比上游 diff。

## 四、未验证与挂账

- 第三条任务的完整交付路径没跑通（`--run` 本轮止步于回合提前收尾）。
- 崩溃的触发调用未定位；上面三条下一步都还没做。
- `report:gui --run` 的「回合结束」判据本轮已从 `stats.json.turnTimings` 改为
  `events.jsonl` 的 `turn_settled`（前者会在 usage 落盘前出现条目，导致提前发下一条），
  改动只在本轮复跑中实际走过一次成功路径（第一、二条）。

## 五、复跑方法

```bash
bun run gui                                   # 另开终端，GUI 必须先起
bun run report:gui --run                      # 三连任务 + 报告（会先播种审查夹具）
bun run report:gui --session <session_id>     # 只出报告
bun run report:gui --json                     # 机器可读
bun test src/shared/__tests__/providers.test.ts
```

产物落在 GUI 自己的沙箱工作区：`~/.pure/workspace/<会话 id 的 hex>/tmp/pure-eval/`。
会话数据在 `~/.pure/sessions/<session_id>/`（`stats.json`、`events.jsonl`、`messages.jsonl`）。
