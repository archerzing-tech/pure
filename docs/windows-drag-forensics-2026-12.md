# Windows 标题栏拖动：真机取证清单（2026-12）

> 状态：待真机回填（2026-12-08，锚 `0433097`）。修复见 `6e3cf0c`（v4.12.4 起 Windows 标题栏改走逐帧 `SetWindowPos`，不再进 `WM_NCLBUTTONDOWN` 的模态循环）；台账见 `0433097`。
> 用途：开发机没有 Windows，「拖不动」只在真机出现，而前端能看到的只是一个 `invoke` 成功返回。本文给人照着做，产出是一份能直接判读的 `gui_errors.log` 片段，而不是一段「还是拖不动」的描述。

## 0. 先确认这版里有没有台账

台账提交 `0433097` **晚于** tag `v4.12.6`，所以 v4.12.6 及更早的安装包没有这几条记录——照这份清单跑只会得到空台账，那**不代表拖动正常**。从 `v4.12.7` 起构建的包都含台账。

拿可用构建的两个办法：

- 取 `v4.12.7` 及以后的安装包（Windows 包在 push tag 时由 release 产出）；
- 或在 Windows 机器上本地出包：`bun run gui:build`。

判断手里这个包能不能用，就看第一节的自检行。

## 1. 记录环境（回传必须带）

| 项 | 怎么拿 |
|---|---|
| 应用版本 | 窗口底部状态栏右侧的版本号；或安装包文件名 |
| 系统版本 | `winver`，记到小版本号（如 24H2 / 26100.xxxx） |
| WebView2 运行时 | `(Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}').pv`（按用户安装时改查 `HKCU:` 同一路径） |
| 屏幕与缩放 | 几块屏、各自缩放比例。跨屏拖动是最容易出现「请求位置」与「实际位置」对不上的场景 |
| 故障历史 | 老版本是「长时间用之后才拖不动」还是「一启动就拖不动」；重启应用是否能恢复 |

## 2. 开跑前先清账

台账是 JSONL，写在 `%USERPROFILE%\.pure\gui_errors.log`，超过 1MB 整文件轮转成 `.old`（只保一代）。开跑前先看一眼、再让它让位，免得旧行混进来：

```powershell
$log = "$env:USERPROFILE\.pure\gui_errors.log"
Get-Content $log -Tail 20                     # 先看看里面本来有什么
Copy-Item $log "$log.beforeDrag" -Force       # 先备份，回传时用得上
pure errors --clear                           # 清空；不带 --clear 时只读不删
```

> `--json` / `--clear` 到 2026-12-08 才真正生效（此前被统一 flag 解析吃掉，`pure errors 2 --json` 会静默输出人读格式）。手里的构建较旧时一律用第 3 节的 `Select-String` 取原始行。

## 3. 启动自检（每次装新包只做一次）

启动应用，不要拖任何东西，直接看台账：

```powershell
pure errors 10
# 或不过 CLI：
Select-String -Path "$env:USERPROFILE\.pure\gui_errors.log" -Pattern 'window-chrome|window_drag' | % { $_.Line }
```

应当有且只有一行：

```json
{"ts":...,"source":"webview","kind":"info","message":"[window-chrome] windows non-modal drag installed"}
```

- **没有这一行**：这个包不含台账（回第 0 节），或者台账没装配 / `gui_error_log` 桥断了。两种情况下后面的拖动都无从取证，不必继续。
- 这行是 `kind:"info"` 不是错误：它只说明「这台机器走的确实是新的非模态路径」，是后面所有判读的前提。
- macOS 上永远不会有这行（这条路径只在 Windows 装），别在 mac 上跑这份清单。

## 4. 拖动动作矩阵

每一步做完，立刻 `pure errors 10` 看有没有新行。**没有新行就是通过**——台账只在失败时写。

| # | 动作 | 期望 |
|---|---|---|
| 1 | 正常拖动标题栏空白处约 200px，松手 | 无新行 |
| 2 | 快速连续短拖 3 次（每次 30–50px） | 无新行 |
| 3 | 从主屏拖到副屏、再拖回来（两屏缩放比例不同时必做） | 无新行；若出现 `did not take effect`，把 requested / actual 记下来 |
| 4 | 双击标题栏最大化 → 再双击还原 | 无新行。注意：**最大化时按着标题栏拖是不动的**（`windowChrome.ts` 里 `isMaximized()` 直接放弃这笔手势）——这是设计，不是故障，也不会留下台账 |
| 5 | 长回复流式输出期间拖动 | 无新行；如果这时拖不动，说明前端主线程被占，与 §5 的 `landing check failed` 对读 |
| 6 | 应用放置 10–30 分钟（或睡眠唤醒后）再拖 | 无新行。旧故障是「用久了才拖不动」，这一条是主要复现点 |
| 7 | 锁屏 → 解锁 → 拖动 | 无新行。WebView2 指针状态在锁屏前后最容易丢 |
| 8 | `Win+方向键` 贴边吸附后再拖 | 无新行（吸附是系统行为，不经本路径） |

每步都记一句「当时窗口在哪块屏、拖的是哪一段标题栏、现象是**完全不动** / **动一下弹回** / **跟手但慢半拍**」。

## 5. 台账行判读

| 行里的内容 | 含义 | 下一步 |
|---|---|---|
| `[window-chrome] non-modal move failed, falling back to native drag: <err>` | `invoke('move_window_nonmodal')` 本身失败，前端已把原生拖拽区还回去，用户还能拖但是走旧路。老壳没有这个命令时也会这样 | `<err>` 是 `command not found` → 包与前端版本不匹配；其他错误按原文排查 |
| `[window-chrome] non-modal move did not take effect: requested (x,y) actual (x,y)` | 消息递到了 Rust，松手后 200ms 实测位置与请求位置差超过 3px。**这是最值钱的一行**：它就是「拖不动」的直接证据 | 先看差值是恒定偏移（DWM 阴影/边框、或某块屏 DPI 换算）还是随机值；差额和两次坐标一起回传 |
| `[window-chrome] non-modal drag landing check failed: <err>` | 松手后读窗口位置/缩放系数失败 | 通常是桥断了，连同应用是否还能响应一起记 |
| `[window-chrome] non-modal drag init failed: <err>` | 按下时读初始位置失败，这笔手势被放弃 | 同上 |
| `{"source":"rust","kind":"window_drag","message":"non-modal move skipped: window handle unavailable"}` | Rust 侧拿不到 hwnd | 罕见，直接回传整行 |
| `{"source":"rust","kind":"window_drag","message":"non-modal move failed: SetWindowPos(x,y) -> (px,py) dpi=…: <os error>"}` | `SetWindowPos` 返回 0。`<os error>` 常见 1400 = 无效句柄，5 = 拒绝访问 | 回传整行（含 dpi 与像素坐标） |

## 6. 回传什么（最小包）

1. 第 1 节的环境五行；
2. 台账里所有含 `window-chrome` 或 `window_drag` 的行（原样，不要转述）；
3. 每一步的观察：第 4 节哪一步、窗口在哪块屏、现象是哪一种；
4. 有录屏就录 10 秒——「弹回」和「完全不动」在视频里一秒就能分辨。

## 7. 这张网盖不住的地方

- **3px 容差**：落点偏差小于 3px 不记。真机上若有肉眼可见的小幅抖动，台账是干净的，这属于没被判定。
- **落点只查第一次失败**：`failureLogged` 是整个会话一支标志，一次运行最多留一条落点不符（带当时的请求/实际坐标）。想抓第二次失败，重启应用再来。
- **松手后 200ms 采样**：比这更慢才落位的慢帧会被记成「没生效」，属于误报方向；看到这行先确认窗口是否在几百毫秒后才追上。
- **Rust 侧 5s 节流**：`window_drag` 每 5 秒最多一条，拖动时 `SetWindowPos` 是逐帧调用，失败是持续状态。
- **回退之后不再查**：一旦触发 `falling back to native drag`，这笔之后不再做落点校验（用户仍在拖，只是走旧路），原因已在上一条里。
- **只认标题栏空白处**：按在按钮 / 输入框 / 链接上不进这条路径；2px 以内的手抖不移动窗口也不记任何东西——这些「台账安静」都是正常的。
- **只覆盖「搬不动」**：拖动跟手时卡顿、掉帧属于渲染侧问题，不在这份清单里。

## 8. 台账干净但仍拖不动时

按可能性排查：

1. 第 3 节的自检行缺失 → 根本没走新路径（包太旧或装配失败），先解决这个；
2. 指针按下的位置落在标题栏按钮上，或窗口当时处于最大化（最大化时不拖是设计；请先双击还原再拖）；
3. 拖动期间收到了 `did not take effect` 之外的行（如 `landing check failed`）→ 桥断了；
4. 以上都不成立：用 `docs/archive/windows-undecorated-freeze-2026-11.md` 第三节的符号化 + 主线程栈采样办法，看主线程当时卡在什么消息上。
