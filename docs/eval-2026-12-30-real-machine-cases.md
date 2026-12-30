# 三档真机案例复测：CLI 输入失效、验证守卫静默收尾与 Python 验证脚本漏管（2026-12-30）

> 状态：**已复测并修复，修复随 v4.15.6 发布** | 锚：本机纯 CLI 实跑（v4.15.4，WorkBuddy Hy4.1 Flash Free），案例产物在 `/tmp/eval-20261230/`；Freebuff 对照因单会话限制未跑（见 §4）。

## 1. 案例与结果

| 案例 | 输入序列 | 耗时 | 引擎回合 | prompt / completion | 结果 |
|---|---|---:|---:|---:|---|
| 简单 | 单文件 `todo.html` 待办清单（添加/完成/删除/localStorage） | 298s | 25 工具调用 | 694,183 / 6,434 | 交付；浏览器实测增删改与刷新持久化通过 |
| 中等 | 贪吃蛇 `snake.html` → 难度递增+空格暂停 → 暗色霓虹+移动端方向键 | 322 + 214 + 193s | 39 + 38 + 32 | 4,879,070 / 46,388 | 产物通过 `tests/verify_snake.py`（10 组 50+ 断言）；第 2 轮 CLI 以 `❌` 静默收尾（见 §2） |
| 复杂 | 你好 → 打砖块项目（`brick-breaker/` 三文件）→ 北京天气 → 回游戏提速+最高分 → 道具系统 | 7 + 265 + 55 + 80 + 323s | 0/33/3/13/51 | 4,780,644 / 42,875 | 产物通过 `brick-breaker/verify.py`（26 项）；天气走 `web_fetch`/`web_search` 实源回答；第 5 轮 51 回合、2.7M prompt（见 §2） |

说明：中等/复杂案例用同一可执行文件 `--resume` 逐轮续跑（保留会话历史）；简单案例为交互 REPL 单轮。

## 2. 发现的问题与修复

1. **CLI REPL 权限确认后下一轮输入失效**：权限确认临时 `readline` 的 `close()` 会暂停 `process.stdin`，主 REPL 下一次 `rl.question` 只回显不执行。修复：`src/cli_permission.ts` 仅在 REPL 会话内于临时 readline 关闭后 `process.stdin.resume()`（`setCliReplInputActive`）；`src/cliRepl.ts` 在创建主 readline 时置位。新构建 CLI 回归：触发一次 Allow 后第二轮正常执行。
2. **验证守卫 windDown 交接静默且丢转录**：改验证脚本超限触发 handover 时，引擎已写入 handover assistant 消息，但 CLI 不显示、标 `❌` 且不合并 messages。修复：`src/cliRepl.ts` 的 `consumeTurn` 在 `verification_guard_stop` 打印交接正文并视为受控收尾；失败分支同样保留已发生的转录。
3. **Python/shell 验证脚本未纳入验证卫生守卫**：原判据只认 JS/TS 后缀，`brick-breaker/verify.py` 连改 20 次未触发限额；`python3 verify.py` 也不被认作验证命令。修复：`src/shared/verificationHygiene.ts` 扩充 `.py/.sh/.bash/.zsh/.ps1` 与 `python/python3/py` 运行器，并补单测。

## 3. 验证

- `bun run typecheck`、`bun run lint:conventions`、`bun run build` 通过。
- `bun test src/shared/__tests__/verificationHygiene.test.ts src/__tests__/cli-permission.test.ts src/engine/__tests__/AgentLoopEngine.test.ts`：221 pass / 0 fail。
- 三个案例产物独立复跑：`python3 brick-breaker/verify.py` 26 项通过；`python3 tests/verify_snake.py` 通过；`todo.html` 浏览器实测通过。

## 4. Freebuff 对照未完成的原因

本机 Freebuff CLI（0.2.39，DeepSeek V4.1 Flash Efficient）启动后提示：免费/受限账号同一时间只允许一个会话，而当前对话正占用该会话，需「接管」并停止当前会话才能运行。接管会终止当前 agent 进程，因此本次未执行 Freebuff 对照；案例脚本与提示词保留在 `/tmp/eval-20261230/cases.json`，可在结束本会话后用同一组提示词补跑。
