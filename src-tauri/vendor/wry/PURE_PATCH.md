# wry 0.57.4（本地补丁）

这不是完整 vendor 目录的常规用法，只包含两处平台兜底。

## macOS 自定义协议崩溃兜底

- 上游问题：<https://github.com/tauri-apps/wry/issues/1822>
  （同一代码路径的卡死变体：<https://github.com/tauri-apps/wry/issues/1775>）
- 采用的修复：<https://github.com/tauri-apps/wry/pull/1856>（尚未合并）
- 补丁内容：`Cargo.toml` 增加 `dispatch2`，`src/wkwebview/class/url_scheme_handler.rs`
  把 `didReceiveResponse` / `didReceiveData` / `didFinish` 整段 dispatch 回主队列，
  并在投递时重新校验 task 是否仍有效。

仅打 #1856 后仍在 155 轮复现同一栈：入口体里的 Rust panic 也会穿过
`extern "C"` 的 nounwind 边界 abort。因此另加本地兜底：`start_task` 入口用
`catch_unwind` 包住（panic 时丢弃该请求并写 `/tmp/pure-wry-panic.log`），
`WEBVIEW_STATE` 读锁中毒时改取内部值继续服务。

真机判例（2026-12-06）：三次长跑在 `wry::wkwebview::class::url_scheme_handler::start_task`
处以 `panic_cannot_unwind` abort；补丁后需复跑长会话确认不再复现。

## Windows 关闭 WebView2 原生拖拽区

- 判例（2026-12-21 真机日志）：`pure-app` 主线程停在
  `DispatchMessageW → EmbeddedBrowserWebView → NtUserSetWindowPos`，与上游
  WebView2 `UpdateDraggableRegions → ClientWindow::SetBounds` 同形；页面里的
  `-webkit-app-region: drag` 是该路径的触发源。
- 补丁内容：`src/webview2/mod.rs` 把 `ICoreWebView2Settings9::SetIsNonClientRegionSupportEnabled`
  从 `true` 改为 `false`，禁止 WebView2 接管 CSS 拖拽区。pure 的 Windows
  标题栏拖动由 `src/ui/windowChrome.ts` 的逐帧非模态 `SetWindowPos` 负责。
- 应用侧配套：`src/ui/critical.css` 在 `[data-platform="win"]` 下把 `#sidebar`
  覆盖为 `no-drag`（`src/ui/styles.css` 的原生拖拽声明只保留在 Windows 之外）。

升级 wry 时：先核对两处补丁是否仍必要；上游若已包含 #1856 且
`SetIsNonClientRegionSupportEnabled` 默认/上行为 `false`，再删除
`src-tauri/Cargo.toml` 里的 `[patch.crates-io]` 与本目录，恢复 crates.io 依赖。
