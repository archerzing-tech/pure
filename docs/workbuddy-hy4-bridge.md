# WorkBuddy Hy4 Flash 免费模型接线（本机固化）

> 状态：已落地并固化（2026-12-24，锚 `323f2bc`；2026-12-28 补 hy4.1 多模型与安装脚本合并）；适用 macOS + 本机已登录的 WorkBuddy 5.13.2。实现与文档冲突时以脚本为准。

## 组成

| 路径 | 职责 |
|---|---|
| `scripts/workbuddy-hy4-bridge.mjs` | OpenAI 兼容本地桥（`127.0.0.1:18491/v1`），按别名表把 `hy4-flash-free` → `hy4flash-free`、`hy4.1-flash-free` → `hy4.1-flash` 映射到 WorkBuddy 上游，直连真流式转发；`/v1/models` 列出两个公开模型 |
| `scripts/workbuddy-hy4-bridge.sh` | 启动器：在 launchd 最小 PATH 下解析 nvm/系统 node |
| `scripts/install-workbuddy-hy4-bridge.sh` | 幂等安装：写 LaunchAgent + 注册并选中 `~/.pure/config.json` 的自定义 provider（注册 `hy4-flash-free` 与 `hy4.1-flash-free`，保留已有自定义模型/名称/预算与默认模型） |
| `~/Library/LaunchAgents/com.pure.workbuddy-hy4-bridge.plist` | 登录自启（`RunAtLoad`）+ 崩溃拉起（`KeepAlive`），日志 `~/.pure/workbuddy-bridge.log` |

## 为什么直连上游而非 WBIPC

早期版本走 WorkBuddy 的 WBIPC `wb.request/http.fetch`，但实测撞上硬限制：单帧 1MB（请求体 base64 膨胀 4/3）、内联响应 640KB、上游超时 50s、32 待握手连接上限。Pure 的真实 agent 请求（系统提示 + 工具清单 + 历史）经常超过 1MB，broker 会直接断链（`write EPIPE`）或返回 413，长思考响应也会超限。

现版本只读本机 WorkBuddy 已登录会话、直连 `https://<domain>/v2/chat/completions`：

- 构建期密钥由 WorkBuddy 自带 Electron 二进制以 `ELECTRON_RUN_AS_NODE=1` 调 `_linkedBinding('electron_browser_workbuddy_storage').loggerGet()` 取得——随 WorkBuddy 升级自动跟随，不硬编码密钥。
- `~/.workbuddy/auth/workbuddy-desktop.info` 里的 `$wbEncrypted` 字段按 `sym-v1` AES-256-GCM + `WB-AAD` 上下文解密；token 仅驻留桥进程内存，不落盘、不写日志。
- 上游 401 时重新读取 auth 文件（WorkBuddy 会自行刷新并回写），无需重启桥。
- 端口固定在 **18491**，避开 WorkBuddy 自己的本地探测端口 `[18488, 18489, 18490]`。

实测 1.4MB 单轮请求成功返回 200，不再有帧上限；流式响应逐块转发给 Pure。

## 重启后的自愈矩阵

- **开机 / 重新登录**：LaunchAgent `RunAtLoad` 自动拉起桥。
- **桥进程崩溃**：`KeepAlive` 自动重启（日志可查）。
- **Pure GUI / CLI 重启**：`~/.pure/config.json` 是 GUI 的启动真源（详见 `src/ui/config.ts` 的 `initConfigFile` / `refreshConfigFromFile`），`WorkBuddy` 自定义 provider 与选中态随盘保留。
- **WorkBuddy 重启 / 重新登录**：桥每次 401/过期时现读 auth 文件，自动拿到新 token。

## 维护命令

```bash
# 重新安装 / 修复（幂等，--no-activate 只注册不改当前选中模型）
scripts/install-workbuddy-hy4-bridge.sh

# 查看状态与日志（/health 同时返回兼容字段 model 与完整列表 models）
launchctl print "gui/$(id -u)/com.pure.workbuddy-hy4-bridge"
curl -s http://127.0.0.1:18491/health
curl -s http://127.0.0.1:18491/v1/models
tail -20 ~/.pure/workbuddy-bridge.log

# 临时停用（配置仍保留）
launchctl bootout "gui/$(id -u)/com.pure.workbuddy-hy4-bridge"
```

## 已知边界

- 需要 WorkBuddy 处于运行且已登录状态；未登录时 `/health` 返回 503，请求返回 502。
- 免费额度、限流由 WorkBuddy 账号侧控制。
- 仅监听 `127.0.0.1`，不对外暴露；WorkBuddy 凭据不落盘复制到 Pure。
