# wry 0.57.4（本地补丁）

这不是完整 vendor 目录的常规用法，只为一处 macOS 崩溃兜底。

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

升级 wry 时：若新版本已包含 #1856，删除 `src-tauri/Cargo.toml` 里的
`[patch.crates-io]` 与本目录，恢复 crates.io 依赖。
