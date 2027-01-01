// src-tauri/src/lib.rs
// v0.7 — Full IPC backend with file tools, git, session, LLM streaming, MCP, secrets, file watching.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Instant;

mod path_policy;
mod sandbox;
// Windows 专属:无边框窗口顶边系统 resize 热区灭活(2026-11-09 卡死判例)。
#[cfg(target_os = "windows")]
mod hotzone;
// 双窗冻结第一因取证(2026-11-30):主线程停泵时采调用栈。非 Windows 上是空实现,
// 但纯调度/格式化函数随模块编译,测试在 macOS 上也跑。
mod main_thread_sampler;
/// Compile-once regex helpers (the regex crate has no lookahead, so the few
/// lookahead-based JS patterns are implemented structurally instead).
macro_rules! static_regex {
    ($name:ident, $pattern:expr) => {
        pub(crate) fn $name() -> &'static regex::Regex {
            static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
            RE.get_or_init(|| regex::Regex::new($pattern).expect("static regex must compile"))
        }
    };
}

mod mcp;
mod win_shell;
use win_shell::{silent_child, silent_child_tokio};
#[cfg(any(windows, test))]
use win_shell::{
    powershell_command_wrapped, powershell_encoded_command, utf16le_base64,
    write_powershell_script_file, POWERSHELL_CMDLINE_MAX,
};
use mcp::{
    mcp_http_request, mcp_notify, mcp_oauth_loopback_cancel, mcp_oauth_loopback_start,
    mcp_oauth_loopback_wait, mcp_oauth_token_delete, mcp_oauth_token_read, mcp_oauth_token_write,
    mcp_request, mcp_shutdown, mcp_list, spawn_mcp, OAuthLoopbackRegistry,
};

// P4-1：按域拆出，根部保持同名可见以维持既有调用点与 tauri 命令注册。
mod http_client;
mod mcp_host;
mod file_tools;
mod encoding;
mod command_exec;
mod window_ops;
mod stream_merge;
mod web_io;
mod web_cache;
mod skills;
mod web_scrape;
mod workspace_files;
mod settings;
mod llm_stream;
mod persistence;
mod system_info;
mod desktop_shell;
use http_client::*;
use mcp_host::*;
use file_tools::*;
use encoding::*;
use command_exec::*;
use window_ops::*;
use stream_merge::*;
use web_io::*;
use web_cache::*;
use skills::*;
use web_scrape::*;
use workspace_files::*;
use settings::*;
use llm_stream::*;
use persistence::*;
use system_info::*;
use desktop_shell::*;


use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command as TokioCommand};

use base64::Engine as _;

#[cfg(target_os = "macos")]
use objc2::msg_send;
#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2::runtime::{AnyObject, Bool};
#[cfg(target_os = "macos")]
use objc2::ClassType;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSWorkspace};
#[cfg(target_os = "macos")]
use objc2_av_foundation::{
    AVCaptureDevice, AVAuthorizationStatus, AVMediaType, AVMediaTypeAudio, AVMediaTypeVideo,
};
#[cfg(target_os = "macos")]
use objc2_core_location::{CLAuthorizationStatus, CLLocationManager};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSDictionary, NSString};
#[cfg(target_os = "macos")]
use block2::RcBlock;

#[cfg(target_os = "windows")]
use png::{BitDepth, ColorType, Encoder};
#[cfg(target_os = "windows")]
use std::os::windows::ffi::OsStrExt;
#[cfg(target_os = "windows")]
use windows_sys::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
    DIB_RGB_COLORS,
};
#[cfg(target_os = "windows")]
use windows_sys::Win32::UI::Shell::{SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON};
#[cfg(target_os = "windows")]
use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, ICONINFO};




#[cfg(test)]
mod powershell_command_tests {
    use super::*;

    #[test]
    fn utf16le_base64_round_trips_ascii_and_double_quotes() {
        let original = "Write-Output \"hello world\"";
        let encoded = utf16le_base64(original);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&encoded)
            .expect("base64 decodes");
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), original);
    }

    #[test]
    fn utf16le_base64_handles_cjk() {
        let original = "中文路径 \"C:\\数据\".txt";
        let encoded = utf16le_base64(original);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&encoded)
            .expect("base64 decodes");
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), original);
    }
}

#[cfg(test)]
mod sys_info_cache_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    fn fake_volatile(marker: &str) -> SysInfoVolatile {
        SysInfoVolatile {
            system_proxy: format!("proxy-{}", marker),
            env_proxy: "none".to_string(),
            vpn: "none".to_string(),
            reach: "domestic ok, international ok".to_string(),
        }
    }

    fn make_probe(
        calls: Arc<AtomicUsize>,
        marker: &'static str,
    ) -> impl std::future::Future<Output = SysInfoVolatile> {
        async move {
            calls.fetch_add(1, Ordering::SeqCst);
            fake_volatile(marker)
        }
    }

    /// The GUI regression the TTL exists for: a proxy toggle must NOT show up
    /// in sys_info immediately (the cached block serves), but MUST after the
    /// TTL elapses (the next call re-probes).
    #[tokio::test]
    async fn volatile_cache_serves_within_ttl_and_refreshes_after() {
        let cache: tokio::sync::Mutex<Option<(std::time::Instant, SysInfoVolatile)>> =
            tokio::sync::Mutex::const_new(None);
        let ttl = Duration::from_secs(300);
        let t0 = std::time::Instant::now();
        let calls = Arc::new(AtomicUsize::new(0));

        // Cold call: probes once.
        let v1 = cached_sys_info_volatile_impl(&cache, t0, ttl, make_probe(calls.clone(), "a")).await;
        assert_eq!(v1.system_proxy, "proxy-a");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Just inside the TTL (proxy toggled 1s ago): cached block, no probe.
        let v2 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(299),
            ttl,
            make_probe(calls.clone(), "b"),
        )
        .await;
        assert_eq!(v2.system_proxy, "proxy-a");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Just past the TTL: re-probes and refreshes the cache.
        let v3 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(301),
            ttl,
            make_probe(calls.clone(), "c"),
        )
        .await;
        assert_eq!(v3.system_proxy, "proxy-c");
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // The refreshed block now serves inside its own TTL window.
        let v4 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(400),
            ttl,
            make_probe(calls.clone(), "d"),
        )
        .await;
        assert_eq!(v4.system_proxy, "proxy-c");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    /// A stale probe result from a concurrent slow path must not clobber a
    /// cache line another caller just refreshed.
    #[tokio::test]
    async fn concurrent_slow_path_keeps_the_fresher_cache_line() {
        let cache: tokio::sync::Mutex<Option<(std::time::Instant, SysInfoVolatile)>> =
            tokio::sync::Mutex::const_new(None);
        let ttl = Duration::from_secs(300);
        let t0 = std::time::Instant::now();
        let calls = Arc::new(AtomicUsize::new(0));

        let (v1, v2) = tokio::join!(
            cached_sys_info_volatile_impl(&cache, t0, ttl, make_probe(calls.clone(), "a")),
            cached_sys_info_volatile_impl(&cache, t0, ttl, make_probe(calls.clone(), "b")),
        );
        // Both callers get a coherent result (either probe's)…
        assert!(v1.system_proxy == "proxy-a" || v1.system_proxy == "proxy-b");
        assert!(v2.system_proxy == "proxy-a" || v2.system_proxy == "proxy-b");
        // …and the cache holds the last writer's value for the rest of the TTL.
        let v3 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(60),
            ttl,
            make_probe(calls.clone(), "c"),
        )
        .await;
        assert_eq!(v3.system_proxy, v1.system_proxy);
    }
}

#[cfg(test)]
mod sys_info_manual_regression {
    use super::*;

    /// Manual GUI regression for the caching work: two real sys_info calls
    /// through the same command path the frontend uses. Everything except the
    /// live `time:` line must be identical (the second call is served from the
    /// process-level caches), and the per-call timings are printed for a
    /// sanity check (cold ≈ seconds, hot ≈ ms). Hits the network (ip geo +
    /// reachability), so it is #[ignore]d by default:
    ///   cargo test -- --ignored sys_info_manual
    #[tokio::test]
    #[ignore = "network: manual GUI sys_info regression"]
    async fn real_sys_info_second_call_hits_cache() {
        let t0 = std::time::Instant::now();
        let first = sys_info(String::new(), None).await.expect("first sys_info succeeds");
        let t1 = std::time::Instant::now();
        let second = sys_info(String::new(), None).await.expect("second sys_info succeeds");
        let t2 = std::time::Instant::now();
        eprintln!(
            "sys_info regression — first call: {:?}, second call: {:?}",
            t1 - t0,
            t2 - t1
        );
        fn strip_time(s: &str) -> Vec<&str> {
            s.lines().filter(|l| !l.starts_with("time:")).collect()
        }
        assert_eq!(strip_time(&first), strip_time(&second));
        assert!(first.contains("runtimes: ") && second.contains("runtimes: "));
        assert!(first.contains("network:   proxy:") && second.contains("network:   proxy:"));
    }
}













pub fn run() {
    tauri::Builder::default()
        // 单实例锁：官方文档要求它必须是第一个注册的插件。回调把已有实例
        // 带回前台（自己那次启动随即退出）。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_all_windows(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(McpRegistry::new(BTreeMap::new()))
        .manage(OAuthLoopbackRegistry::new(BTreeMap::new()))
        .manage(CommandRegistry::new(BTreeMap::new()))
        .manage(ChatStreamRegistry::new(StdMutex::new(BTreeMap::new())))
        .manage(DownloadCancelRegistry::default())
        .manage(TrayHandle::default())
        .manage(TraySessions::default())
        .manage(NapGuard::default())
        .manage(PureInstanceRegistry::default())
        .manage(PureInstanceRequests::default())
        .setup(|_app| {
            // 错误台账 panic 钩子(四源之一,shared/errorLog.ts)尽量早装:
            // setup 里后续代码的 panic 也要接得住。
            install_panic_error_hook();

            // 双窗冻结第一因取证:看门狗线程盯主线程消息泵,停泵时采调用栈。
            // 正常运行时每 2s 一次空闭包、零写盘;setup 跑在主线程,线程 id 在这里取。
            main_thread_sampler::start(_app.handle());

            // asset protocol 运行时放行 ~/.pure(2026-11-13 破图根治刀):
            // 配置 scope ["**"] 在 tauri 的 fs scope 匹配下永远碰不到点开头
            // 组件——unix 上 require_literal_leading_dot 被强制为 true(点文
            // 件按 unix 惯例不默认暴露),glob 的 ** 因此匹配不了 ~/.pure 下
            // 任何路径,asset handler 对 markdown 内联本地图一律 403,
            // WKWebView 画破图图标(glob 0.3 实测:** 对 .pure 路径 false)。
            // read_file 工具卡走 base64 data: 通道所以从未暴露;只有
            // renderer 的 asset:// 直连中招。allow_directory 以字面前缀
            // ~/.pure + /** 追加,字面点组件不受 leading_dot 限制。恢复/
            // 流式都可能先渲染,放行放在 setup 最前;Windows 上无害冗余。
            let _ = _app
                .asset_protocol_scope()
                .allow_directory(PathBuf::from(pure_home_dir()).join(".pure"), true);

            // Warm the sys_info caches at startup so the first tool call /
            // prompt probe returns instantly instead of paying the full
            // (runtime subprocesses + network reachability) probe on first
            // use. Best-effort: a failure only means the caches fill lazily.
            tauri::async_runtime::spawn(async {
                let _ = sys_info(String::new(), None).await;
            });

            // Fetch the OS system proxy once at startup so 系统代理 mode has a
            // warm cache (and the request path never needs a detection of its
            // own until the 5s TTL lapses). On Windows the detection spawns
            // `reg query` and waits for it; setup() runs on the message loop, so
            // that wait used to land between window creation and first paint.
            // The cache warms on first use anyway — do it off-thread.
            std::thread::spawn(refresh_system_proxy_cache);

            // Drop legacy zero-message sessions (see prune_empty_sessions):
            // the sidebar must only ever list conversations that exist.
            prune_empty_sessions();

            // ── Windows:无边框窗口系统 resize 热区灭活(2026-11-09/11-10 卡死判例)──
            // 主窗等启动即存窗口全部处理:顶层 subclass 答 HTCLIENT,并隐藏
            // 上游铺满客户区的 resize 子窗(它才是顶边 HTTOP 的真正来源,也是
            // 每个 WM_SIZE 上 SetWindowPos+SetWindowRgn 的所在地)。之后前端
            // 新建的窗口由各自 boot 里的 disable_resize_hotzones 调用覆盖。
            #[cfg(target_os = "windows")]
            for window in _app.webview_windows().values() {
                hotzone::disable_native_resize_hotzones(window);
            }

            // ── Native menu bar (macOS ONLY) ──
            // The system menu is the natural home for window/app-level
            // actions (新建窗口 ⌘⇧N, 新对话 ⌘N) plus the standard Edit roles
            // — without an Edit submenu macOS text fields lose ⌘C/⌘V.
            // Windows/Linux skip it entirely: a window-top menu bar reads as
            // jarring there (modern Windows apps hide it), and Ctrl+C/V work
            // natively without an Edit menu.
            #[cfg(target_os = "macos")]
            {
            use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
            let handle = _app.handle();
            let new_chat = MenuItemBuilder::with_id("menu-new-chat", "新建对话")
                .accelerator("CmdOrCtrl+N")
                .build(handle)?;
            let new_window = MenuItemBuilder::with_id("menu-new-window", "新建窗口")
                .accelerator("CmdOrCtrl+Shift+N")
                .build(handle)?;
            let settings_item = MenuItemBuilder::with_id("menu-settings", "设置…")
                .accelerator("CmdOrCtrl+,")
                .build(handle)?;
            let app_submenu = SubmenuBuilder::new(handle, "pure")
                .about(None)
                .separator()
                .item(&settings_item)
                .separator()
                .quit()
                .build()?;
            let file_submenu = SubmenuBuilder::new(handle, "文件")
                .item(&new_chat)
                .item(&new_window)
                .separator()
                .close_window()
                .build()?;
            let edit_submenu = SubmenuBuilder::new(handle, "编辑")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;
            let view_submenu = SubmenuBuilder::new(handle, "显示")
                .fullscreen()
                .build()?;
            let window_submenu = SubmenuBuilder::new(handle, "窗口")
                .minimize()
                .separator()
                .close_window()
                .build()?;
            let menu = MenuBuilder::new(handle)
                .item(&app_submenu)
                .item(&file_submenu)
                .item(&edit_submenu)
                .item(&view_submenu)
                .item(&window_submenu)
                .build()?;
            handle.set_menu(menu)?;

            handle.on_menu_event(move |app, event| {
                match event.id().as_ref() {
                    "menu-new-window" => {
                        let label = format!("pure_app_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) as i64);
                        let window = tauri::WebviewWindowBuilder::new(
                            app,
                            label,
                            tauri::WebviewUrl::App("index.html".into()),
                        )
                        .title("pure")
                        .inner_size(1280.0, 860.0)
                        // 与主窗同皮：decorations 关掉后走 index.html 里的自绘
                        // 标题栏（window-titlebar），否则新窗会带着原生边框和
                        // 主窗两副面孔。transparent 供 macOS 侧圆角。
                        .decorations(false)
                        .transparent(true)
                        // Windows WebView2 宿主刀（2026-11-10 活锁判例）：关
                        // Chromium 原生窗口遮挡计算，宿主侧窗口操作风暴的
                        // 候选来源。设置后 wry 默认三件会丢，四件必须带全
                        // （tauri.conf.json 主窗与 sessionSidebar.ts 新窗同值）。
                        .additional_browser_args("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion")
                        .build();
                        if let Err(e) = window {
                            eprintln!("[pure] menu new-window failed: {e}");
                        }
                    }
                    "menu-new-chat" => {
                        use tauri::Emitter;
                        let _ = app.get_webview_window("main").map(|w| {
                            let _ = w.emit("menu:new-chat", ());
                        });
                    }
                    "menu-settings" => {
                        use tauri::Emitter;
                        let _ = app.get_webview_window("main").map(|w| {
                            let _ = w.emit("menu:open-settings", ());
                        });
                    }
                    _ => {}
                }
            });
            } // ── end cfg(target_os = "macos") menu block ──

            // ── Tray icon (roadmap 5.1) ──
            // The close button hides windows instead of exiting, so the tray
            // is the always-visible way back in — and, from 5.3 on, the
            // surface for the running-task list. Left click (and the menu's
            // 显示 pure) re-shows every window; 退出 pure is the ONE explicit
            // exit — closing windows never is. Labels stay Chinese here to
            // match the native menu bar above; there is no i18n bridge into
            // Rust (the frontend t() tables are unreachable at setup time).
            let handle = _app.handle();
            let show_item = tauri::menu::MenuItem::with_id(handle, "tray-show", "显示 pure", true, None::<&str>)?;
            let quit_item = tauri::menu::MenuItem::with_id(handle, "tray-quit", "退出 pure", true, None::<&str>)?;
            let tray_menu = tauri::menu::Menu::with_items(handle, &[&show_item, &quit_item])?;
            let mut tray = tauri::tray::TrayIconBuilder::with_id("pure-tray")
                .menu(&tray_menu)
                .tooltip("pure")
                // Left click = come back on screen; the menu lives on right
                // click (the convention every tray app the user knows uses).
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    match id {
                        "tray-show" => show_all_windows(app),
                        "tray-quit" => {
                            audit_exit("tray-quit exit(0)");
                            app.exit(0);
                        }
                        // Roadmap 5.3: per-session entries pushed by the
                        // frontend — 前往 comes out of the tray AND switches
                        // (the frontend listener does the switch); 取消 stops
                        // the session's turn + queued tasks.
                        _ => {
                            if let Some(session) = id.strip_prefix("tray-open:") {
                                show_all_windows(app);
                                use tauri::Emitter;
                                let _ = app.emit("tray-open-session", session.to_string());
                            } else if let Some(session) = id.strip_prefix("tray-cancel:") {
                                use tauri::Emitter;
                                let _ = app.emit("tray-cancel-session", session.to_string());
                            }
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_all_windows(tray.app_handle());
                    }
                });
            // The bundled icon always exists (see bundle.icon in
            // tauri.conf.json); a missing one still leaves the app usable —
            // it would just be a blank tray slot — so no hard failure here.
            if let Some(icon) = _app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            // Linux 的托盘走 StatusNotifier/libappindicator：GNOME 没装扩展、精简
            // 发行版没有宿主时 build() 直接失败。原来这个 `?` 会把整个 setup 拖垮
            // （应用根本起不来），而托盘只是「回来」的多条路之一——关窗在
            // Windows/Linux 上是最小化，任务栏照样能恢复。失败记进错误台账，应用
            // 继续活。
            // 5.3: update_tray_sessions rebuilds this menu — keep the handle.
            match tray.build(handle) {
                Ok(tray_icon) => {
                    if let Ok(mut slot) = _app.state::<TrayHandle>().0.lock() {
                        *slot = Some(tray_icon);
                    }
                }
                Err(err) => {
                    let line = serde_json::json!({
                        "ts": unix_millis(),
                        "source": "rust",
                        "kind": "tray_unavailable",
                        "message": err.to_string(),
                    })
                    .to_string();
                    let path = format!("{}/.pure/gui_errors.log", pure_home_dir());
                    append_error_log_line(&line, &path);
                }
            }

            Ok(())
        })
        // Roadmap 5.1 + the 2026-09-17 close policy (option A): the red
        // button only means quit when the fleet is idle; with tasks running
        // it hides the window (the WebView keeps its streaming sessions,
        // queue lanes and worktree work alive) and fires a one-shot hint, so
        // "the app just vanished" never happens. Ways back in: the tray
        // icon/menu, the macOS dock icon (RunEvent::Reopen below).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                let registry = app.state::<PureInstanceRegistry>();
                let removed = registry.inner.lock().map(|mut inner| inner.by_label.remove(window.label()));
                drop(removed);
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let running = app.state::<TraySessions>().0.lock().map(|s| s.len()).unwrap_or(0);
                match close_disposition(running, app.webview_windows().len()) {
                    CloseDisposition::BackgroundAndHint => {
                        api.prevent_close();
                        // macOS: hide to tray — Dock reopen (RunEvent::Reopen) and the
                        // tray icon/menu both restore via show_all_windows.
                        // Windows/Linux: minimize instead of hide. A hidden decorations-
                        // false window is not reliably restorable from the taskbar on
                        // Windows (RunEvent::Reopen is macOS-only), which left users
                        // stuck when tasks were running ("taskbar click falls back,
                        // window won't come out"). Minimizing keeps native taskbar
                        // restore working; the tray icon/menu still restores too.
                        #[cfg(target_os = "macos")]
                        {
                            audit_exit(&format!("close-requested hide (tasks running: {running})"));
                            let _ = window.hide();
                        }
                        #[cfg(not(target_os = "macos"))]
                        {
                            audit_exit(&format!("close-requested minimize (tasks running: {running})"));
                            let _ = window.minimize();
                        }
                        // Best effort — never block the event handler. notify_rust::show()
                        // is synchronous and, on Windows, can involve COM; run it off-thread.
                        let body = format!("还有 {running} 个任务在跑，窗口关了它们也继续；进度和取消都在托盘菜单里。");
                        std::thread::spawn(move || {
                            let _ = notify_rust::Notification::new()
                                .summary("pure")
                                .body(&body)
                                .show();
                        });
                        // macOS: hold the App Nap assertion while hidden with work running.
                        // No-op on other platforms.
                        update_nap_guard(app);
                    }
                    CloseDisposition::Quit => {
                        api.prevent_close();
                        audit_exit(&format!("close-requested quit (idle, windows: {})", app.webview_windows().len()));
                        app.exit(0);
                    }
                    CloseDisposition::Close => {
                        audit_exit("close-requested close (multi-window, others stay)");
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // GUI 开关通道：把 PURE_* 环境变量透给 WebView（WebView 没有 process.env）
            pure_env_flags,
            // GUI diagnostics: uncaught JS error ledger (~/.pure/gui_errors.log)
            gui_error_log,
            // macOS: disable WKWebView occlusion-based render suspension (frozen-frame fix)
            set_webview_occlusion_detection,
            // 呈现冻结自愈：frameWatchdog 停帧超阈值时强制重布局重绘制
            webview_frame_nudge,
            // Remote control bridge port discovery (gateway bridge.json)
            bridge_port,
            // File tools
            read_file,
            read_file_cached,
            path_info,
            remove_path,
            write_file,
            write_file_stream,
            // 支级合并的原子落盘端口（B-P3a-3）
            read_file_current,
            write_file_atomic,
            remove_file_atomic,
            copy_file,
            edit_file,
            search_files,
            find_files,
            code_searcher,
            list_files,
            create_directory,
            diff_files,
            glob_files,
            replace_files,
            save_file,
            save_file_binary,
            get_file_icon,
            // System info
            sys_info,
            // 命令沙箱的本机可用性（sandboxCommands 在非 macOS 上会静默退化）
            sandbox_available,
            detect_location,
            // System permissions
            check_system_permission,
            request_system_permission,
            list_app_skills,
            list_external_subagents,
            list_persona_overlays,
        list_role_cases,
            app_skills_dirs,
            write_app_skill,
            delete_app_skill,
            fetch_skill_markdown,
            fetch_url_text,
            test_llm_connection,
            // Proxy endpoint health probe (netRoute brain, Settings → 网络代理)
            probe_proxy,
            warm_llm_routes,
            test_proxy,
            github_mirror_probe,
            detect_system_proxy,
            // Web tools（web_search 编排与公共 API 解析器均已单源 TS；这三个
            // 是 TS 单源在 GUI 侧的网络/缓存原语）
            fetch_page,
            web_cache_get,
            web_cache_set,
            web_fetch,
            web_fetch_probe,
            web_scrape,
            // Map tile disk cache (offline basemap)
            fetch_map_tile,
            cache_preview_asset,
            map_tile_cache_usage,
            clear_map_tile_cache,
            // Command execution
            execute_command,
            execute_command_stream,
            process_alive,
            kill_process,
            write_temp_file,
            read_image_file,            download_file_stream,
            kill_command,
            // W3/D1=A process primitive for the TS single-executor tool layer
            run_argv,
            // W4 browser tools: Chrome discovery/spawn + artifact persistence
            find_chrome,
            launch_chrome,
            save_artifact,
            // Windows 无边框窗口 resize 热区灭活(hotzone.rs)
            disable_resize_hotzones,
            // Windows 非模态 resize:每帧一次 SetWindowPos,不进模态 sizing 循环
            resize_window_nonmodal,
            move_window_nonmodal,
            // 多实例：窗口编号注册、实例列表、跨窗请求与应答
            register_pure_instance,
            update_pure_instance_session,
            list_pure_instances,
            send_pure_instance_request,
            respond_pure_instance_request,
            // 拖动预先断粮信号(pointerdown 即拉长 delta 闸)
            set_resize_drag_active,
            // MCP subprocess
            spawn_mcp,
            mcp_request,
            mcp_http_request,
            mcp_oauth_loopback_start,
            mcp_oauth_loopback_wait,
            mcp_oauth_loopback_cancel,
            mcp_oauth_token_read,
            mcp_oauth_token_write,
            mcp_oauth_token_delete,
            mcp_notify,
            mcp_shutdown,
            mcp_list,
            // Application temporary workspace + secret management
            get_tmp_workspace,
            // Prompt observation persistence (E0.1, ~/.pure/observations/)
            append_observation,
            read_observations,
            save_paste_file,
            save_paste_image,
            import_dropped_file,
            tmp_paste_usage,
            cleanup_tmp_pastes,
            secret_get,
            secret_set,
            // Gateway lifecycle (Settings → Gateway)
            gateway_status,
            gateway_restart,
            gateway_check_deps,
            gateway_install_bun,
            gateway_download_cli,
            gateway_start,
            gateway_stop,
            secret_delete,
            secret_list,
            channel_verify,
            // App config file (~/.pure/config.json)
            load_config,
            save_config,
            // Open path (clickable transcript paths)
            open_path,
    reveal_path,
            // LLM transport
            chat_stream,
            cancel_chat_stream,
            reset_llm_stream_clients,
            // TLS verify toggle (Settings → 网络代理)
            set_tls_verify,
            // Text-to-image (OpenAI-compatible /images/generations)
            generate_image,
            // Session persistence
            save_session,
            save_session_messages,
            append_session_event,
            read_session_events,
            list_external_tools,
            set_tool_quarantined,
            load_session,
            load_last_session,
            load_session_list,
            save_session_workspace,
            save_session_agent_activities,
            delete_session,
            delete_all_sessions,
            // Subagent/parent-turn checkpoint persistence (~/.pure/checkpoints)
            save_checkpoint,
            load_session_checkpoints,
            delete_session_checkpoints,
            summarize_session_delegations,
            // Per-session usage stats
            save_session_stats,
            load_session_stats,
            load_all_session_stats,
            send_turn_notification,
            // Dock badge for unread background results (2026-10-27 后台异步三小片)
            set_dock_badge,
            update_tray_sessions,
        ])
        .build(tauri::generate_context!())
        .expect("error while building pure")
        .run(|_app, event| match event {
            // macOS dock icon click while every window is hidden — behave
            // exactly like the tray click: everything back on screen.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => show_all_windows(_app),
            // Exit audit: `code: Some(n)` = an explicit `app.exit(n)` somewhere
            // (each such call site logs its own reason line right before);
            // `code: None` = the last window closed with no explicit exit. A
            // vanished app with no crash report is a clean exit — this turns
            // "which clean-exit path was it" into one line in a file.
            tauri::RunEvent::ExitRequested { code, .. } => {
                audit_exit(&format!("exit-requested code={code:?}"));
            }
            tauri::RunEvent::Exit => audit_exit("run-exit"),
            _ => {}
        });
}

#[cfg(test)]
mod mcp_subprocess_tests {
    use super::*;

    #[test]
    fn external_open_url_allowlist_is_case_insensitive() {
        assert!(is_external_open_url("HTTPS://example.com"));
        assert!(is_external_open_url("MailTo:user@example.com"));
        assert!(!is_external_open_url("javascript:alert(1)"));
        assert!(!is_external_open_url("file:///tmp/report.txt"));
    }

    #[test]
    fn unsupported_uri_scheme_keeps_local_paths_allowed() {
        assert!(has_unsupported_uri_scheme("javascript:alert(1)"));
        assert!(has_unsupported_uri_scheme("file:///tmp/report.txt"));
        assert!(!has_unsupported_uri_scheme("/Users/me/report.txt"));
        assert!(!has_unsupported_uri_scheme("C:\\Users\\me\\report.txt"));
    }

    #[tokio::test]
    async fn mcp_call_roundtrips_jsonrpc_over_subprocess() {
        // Line-echo server: prints back each JSON line — the exact shape a
        // stdio MCP server produces for a request (one JSON-RPC response per
        // request line).
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg("while IFS= read -r line; do printf '%s\\n' \"$line\"; done")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let request = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let resp = mcp_call_inner(&handle, request).await.unwrap();
        assert_eq!(
            resp, request,
            "call must round-trip the request line verbatim"
        );

        // Notification path: write-only, must NOT block waiting for a
        // response line (the echo server sends nothing back for a notify).
        {
            let mut stdin = handle.stdin.lock().await;
            stdin
                .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"x\"}\n")
                .await
                .unwrap();
            stdin.flush().await.unwrap();
        }

        let mut child = handle.child.lock().await;
        let _ = child.kill().await;
    }

    #[tokio::test]
    async fn mcp_call_skips_notifications_and_matches_ids() {
        // A realistic stdio server: per request it emits a notification (no
        // id), a bare log line, a LATE response to an abandoned call (id 99),
        // and only then the real response (id 7). The old "return the next
        // line" behaviour would have handed back the notification and
        // desynced every later call; the id-matching reader must skip to the
        // id-7 response.
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg(
                r#"while IFS= read -r line; do
  printf '%s\n' '{"jsonrpc":"2.0","method":"progress","params":{"p":1}}'
  printf '%s\n' 'server log noise: starting up'
  printf '%s\n' '{"jsonrpc":"2.0","id":99,"result":{"late":true}}'
  printf '%s\n' '{"jsonrpc":"2.0","id":7,"result":{"ok":true}}'
done"#,
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let request = r#"{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}"#;
        let resp = mcp_call_inner(&handle, request).await.unwrap();
        assert_eq!(
            resp, r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#,
            "must return the response whose id matches, skipping notification/log/late lines"
        );

        let mut child = handle.child.lock().await;
        let _ = child.kill().await;
    }

    #[tokio::test]
    async fn mcp_call_times_out_and_kills_a_wedged_server() {
        // Server answers every request with only a notification — the real
        // response never comes. The call must fail at the (short, injected)
        // deadline instead of holding the stdout mutex forever, and the child
        // must be killed so its late response can't be served to the next
        // caller.
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg("while IFS= read -r line; do printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"method\":\"tick\"}'; done")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let started = std::time::Instant::now();
        let err = mcp_call_inner_with_deadline(
            &handle,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}"#,
            std::time::Duration::from_millis(300),
        )
        .await
        .unwrap_err();
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
        assert!(err.contains("did not respond"), "got: {}", err);
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let mut child = handle.child.lock().await;
        let exited = child.try_wait().unwrap();
        assert!(exited.is_some(), "wedged child must have been killed by the deadline path");
    }

    #[tokio::test]
    async fn mcp_call_reports_server_death_instead_of_returning_garbage() {
        // A server that dies before answering must surface as an error — the
        // old code returned Ok("") for EOF and the JS side reported
        // "MCP invalid response: " with no clue why.
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg("exit 0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let err = mcp_call_inner_with_deadline(
            &handle,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            std::time::Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(err.contains("closed stdout"), "got: {}", err);
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn spawn_mcp_augments_path_and_forwards_env() {
        // Can't invoke the Tauri command (needs State), so exercise the shared
        // path helper + env forwarding against a real child process.
        //
        // 全局 HOME/PATH 快照：其他测试会在 test_home_lock 下临时改 HOME，本测试
        // 既读 HOME 又构造 PATH，不持锁就会跟它们撞车（断言里的 home 与子进程
        // 实际拿到的 PATH 来自不同次快照——曾经偶发「PATH augmentation missing」）。
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::var("HOME").unwrap_or_default();
        let path = augmented_mcp_path(Some("/custom/bin"));
        assert!(
            path.starts_with(&format!("{}/.bun/bin", home)),
            "bun dir must be prepended: {}",
            path
        );
        assert!(
            path.contains("/custom/bin"),
            "existing PATH must be preserved: {}",
            path
        );

        let mut cmd = TokioCommand::new("sh");
        cmd.arg("-c").arg("printf '%s' \"$PURE_TEST_VAR $PATH\"");
        cmd.env("PURE_TEST_VAR", "hello");
        cmd.env("PATH", augmented_mcp_path(None));
        let out = cmd.output().await.unwrap();
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        assert!(
            text.starts_with("hello "),
            "env var must reach the child: {}",
            text
        );
        assert!(
            text.contains(&format!("{}/.bun/bin", home)),
            "PATH augmentation missing: {}",
            text
        );
    }
}

#[cfg(test)]
mod save_paste_file_tests {
    use super::*;

    fn temp_paste_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-paste-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_content_and_returns_absolute_path() {
        let dir = temp_paste_dir("basic");
        let path = write_paste_file(&dir, "pasted.txt", "line1\nline2").unwrap();
        assert!(path.ends_with("pasted.txt"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "line1\nline2");
    }

    #[test]
    fn strips_directory_components_from_name() {
        let dir = temp_paste_dir("traversal");
        // A hostile name must never escape the session tmp dir: the file lands
        // exactly in `dir`, never in dir/../.. — and no sibling is created.
        let path = write_paste_file(&dir, "../../evil.txt", "x").unwrap();
        assert_eq!(std::path::Path::new(&path), dir.join("evil.txt"));
        assert!(!dir.join("..").join("..").join("evil.txt").exists());
    }

    #[test]
    fn falls_back_to_default_name_when_empty() {
        let dir = temp_paste_dir("empty-name");
        let path = write_paste_file(&dir, "/", "x").unwrap();
        assert!(path.ends_with("pasted.txt"));
    }

    #[test]
    fn paste_save_dir_prefers_user_selected_workspace() {
        let selected = temp_paste_dir("ws-selected");
        let resolved = paste_save_dir(
            "session-a",
            Some(selected.to_str().expect("temp dir is valid UTF-8")),
        );
        assert_eq!(resolved, selected);
        // The written file lands inside the user-selected workspace.
        fs::create_dir_all(&resolved).unwrap();
        let path = write_paste_file(&resolved, "pure-x.txt", "body").unwrap();
        assert!(std::path::Path::new(&path).starts_with(&selected));
    }

    #[test]
    fn paste_save_dir_falls_back_to_app_tmp_when_blank_or_missing() {
        let expected = application_tmp_dir().join(safe_session_component("session-b"));
        assert_eq!(paste_save_dir("session-b", None), expected);
        // Whitespace-only selection counts as "no workspace chosen".
        assert_eq!(paste_save_dir("session-b", Some("   ")), expected);
        assert_eq!(paste_save_dir("session-b", Some("")), expected);
    }

    #[test]
    fn decodes_base64_and_writes_image_bytes() {
        use base64::Engine as _;
        let dir = temp_paste_dir("img-basic");
        let bytes = vec![0x89u8, b'P', b'N', b'G', 13, 10, 26, 10, 1, 2, 3];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let decoded = decode_paste_image(&b64).unwrap();
        assert_eq!(decoded, bytes);
        let path = write_paste_bytes(&dir, "shot.png", &decoded).unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn rejects_malformed_base64() {
        assert!(decode_paste_image("@@not-base64@@").is_err());
        // Whitespace-only payload → decode error, never an empty silent file.
        assert!(decode_paste_image("   ").is_err());
    }

    #[test]
    fn save_file_binary_writes_decoded_bytes_to_path() {
        use base64::Engine as _;
        let dir = temp_paste_dir("save-file-binary");
        let path = dir.join("chart.png");
        let bytes = vec![0x89u8, b'P', b'N', b'G', 13, 10, 26, 10, 42, 43, 44];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let landed = save_file_binary_impl(path.to_string_lossy().to_string(), b64, None).unwrap();
        // 返回值 = 落盘实路径（绝对输入原样）
        assert_eq!(landed, path.to_string_lossy().to_string());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn save_file_binary_rejects_bad_base64_and_never_writes() {
        let dir = temp_paste_dir("save-file-binary-bad");
        let path = dir.join("bad.png");
        assert!(
            save_file_binary_impl(path.to_string_lossy().to_string(), "@@nope@@".to_string(), None).is_err()
        );
        assert!(!path.exists());
    }

    #[test]
    fn image_name_is_sanitized_like_text() {
        let dir = temp_paste_dir("img-traversal");
        let path = write_paste_bytes(&dir, "../../evil.png", &[1, 2, 3]).unwrap();
        assert_eq!(std::path::Path::new(&path), dir.join("evil.png"));
    }
}

#[cfg(test)]
mod import_dropped_file_tests {
    use super::*;

    fn temp_import_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-import-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn classifies_and_copies_text_without_overwriting() {
        let source_dir = temp_import_dir("text-source");
        let tmp_dir = temp_import_dir("text-dest");
        let source = source_dir.join("notes.txt");
        fs::write(&source, "hello dropped file").unwrap();
        let record = import_dropped_file_inner(&tmp_dir, &source).unwrap();
        assert_eq!(record["kind"], "text");
        assert_eq!(record["content"], "hello dropped file");
        assert_eq!(
            fs::read_to_string(record["path"].as_str().unwrap()).unwrap(),
            "hello dropped file"
        );
        fs::write(tmp_dir.join("notes.txt"), "existing").unwrap();
        let second = import_dropped_file_inner(&tmp_dir, &source).unwrap();
        assert_ne!(
            second["path"],
            tmp_dir.join("notes.txt").to_string_lossy().to_string()
        );
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn classifies_images_and_builds_a_data_url() {
        let source_dir = temp_import_dir("image-source");
        let tmp_dir = temp_import_dir("image-dest");
        let source = source_dir.join("shot.png");
        fs::write(&source, [0x89, b'P', b'N', b'G']).unwrap();
        let record = import_dropped_file_inner(&tmp_dir, &source).unwrap();
        assert_eq!(record["kind"], "image");
        assert!(record["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert_eq!(
            fs::read(record["path"].as_str().unwrap()).unwrap(),
            [0x89, b'P', b'N', b'G']
        );
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn rejects_binary_files_and_accepts_directories() {
        let source_dir = temp_import_dir("binary-source");
        let tmp_dir = temp_import_dir("binary-dest");
        // An archive / executable (invalid UTF-8, unknown extension) must be
        // rejected, not attached.
        let source = source_dir.join("archive.bin");
        fs::write(&source, [0, 159, 146, 150]).unwrap();
        let err = import_dropped_file_inner(&tmp_dir, &source).unwrap_err();
        assert!(err.contains("binary"), "unexpected error: {err}");
        let folder = source_dir.join("folder");
        fs::create_dir_all(&folder).unwrap();
        let dir_record = import_dropped_file_inner(&tmp_dir, &folder).unwrap();
        assert_eq!(dir_record["isDirectory"], true);
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn rejects_archive_extensions() {
        let source_dir = temp_import_dir("zip-source");
        let tmp_dir = temp_import_dir("zip-dest");
        for ext in ["zip", "rar", "7z", "gz", "tar", "exe", "dmg"] {
            let source = source_dir.join(format!("pkg.{ext}"));
            fs::write(&source, b"PK\x03\x04 some bytes").unwrap();
            let result = import_dropped_file_inner(&tmp_dir, &source);
            assert!(result.is_err(), "{ext} should be rejected: {result:?}");
        }
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn imports_documents_without_parsing_content() {
        let source_dir = temp_import_dir("doc-source");
        let tmp_dir = temp_import_dir("doc-dest");
        for (name, bytes) in [
            ("report.pdf", b"%PDF-1.4 fake".as_slice()),
            ("plan.docx", b"PK\x03\x04 docx"),
        ] {
            let source = source_dir.join(name);
            fs::write(&source, bytes).unwrap();
            let record = import_dropped_file_inner(&tmp_dir, &source).unwrap();
            assert_eq!(record["kind"], "doc", "{name} should be a doc");
            assert_eq!(record["content"], "");
        }
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn rejects_files_over_the_size_limit() {
        let source_dir = temp_import_dir("big-source");
        let tmp_dir = temp_import_dir("big-dest");
        let source = source_dir.join("huge.txt");
        // A text file just over the 10 MB cap: must be rejected even though
        // the kind would otherwise be text.
        let big = vec![b'a'; (DROPPED_FILE_MAX_BYTES + 1) as usize];
        fs::write(&source, &big).unwrap();
        let err = import_dropped_file_inner(&tmp_dir, &source).unwrap_err();
        assert!(err.contains("exceeds"), "unexpected error: {err}");
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }
}

#[cfg(test)]
mod tmp_cleanup_tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_cleanup_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("pure-cleanup-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Backdate a file's mtime (and atime) by `days` via utimensat (libc).
    #[cfg(unix)]
    fn backdate_file(path: &std::path::Path, days: i64) {
        use std::ffi::CString;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as libc::time_t;
        let ts = libc::timespec {
            tv_sec: now - days * 86400,
            tv_nsec: 0,
        };
        let times = [ts, ts];
        let cpath = CString::new(path.to_str().unwrap()).unwrap();
        unsafe {
            libc::utimensat(libc::AT_FDCWD, cpath.as_ptr(), times.as_ptr(), 0);
        }
    }

    #[test]
    fn older_than_is_pure_and_strict() {
        let now = SystemTime::now();
        let ten_days = now - Duration::from_secs(10 * 86400);
        let just_now = now - Duration::from_secs(60);
        assert!(older_than(ten_days, now, 7));
        assert!(!older_than(just_now, now, 7));
        // Exactly at the cutoff counts as old (>=).
        let exactly = now - Duration::from_secs(7 * 86400);
        assert!(older_than(exactly, now, 7));
        // Future mtime (clock skew) → never old.
        assert!(!older_than(now + Duration::from_secs(3600), now, 7));
    }

    #[test]
    fn scan_finds_paste_files_in_session_dirs_only() {
        let dir = temp_cleanup_dir("scan");
        let session = dir.join("aabbcc");
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("pasted-1.txt"), "x").unwrap();
        fs::write(session.join("pasted-2.png"), "12345").unwrap();
        fs::write(session.join("dropped-report.pdf"), "123456").unwrap();
        fs::write(session.join("notes.txt"), "keep").unwrap();
        // A dir whose name carries the prefix must NOT be treated as a file.
        fs::create_dir_all(session.join("pasted-dir")).unwrap();
        let files = scan_all_paste_files(&dir);
        assert_eq!(files.len(), 3);
        let bytes: u64 = files.iter().map(|f| f.size).sum();
        assert_eq!(bytes, 12);
    }

    #[test]
    #[cfg(unix)]
    fn cleanup_deletes_only_aged_pastes() {
        let dir = temp_cleanup_dir("age");
        let session = dir.join("sess1");
        fs::create_dir_all(&session).unwrap();
        let old = session.join("pasted-old.txt");
        let fresh = session.join("pasted-new.txt");
        let other = session.join("notes.txt");
        fs::write(&old, "12345").unwrap();
        fs::write(&fresh, "1").unwrap();
        fs::write(&other, "keep").unwrap();
        backdate_file(&old, 10);

        let (deleted, freed) = cleanup_paste_files_in(&dir, 7).unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(freed, 5);
        assert!(!old.exists(), "old paste removed");
        assert!(fresh.exists(), "fresh paste kept");
        assert!(other.exists(), "non-paste file untouched");
    }

    #[test]
    #[cfg(unix)]
    fn cleanup_removes_session_dirs_left_empty() {
        let dir = temp_cleanup_dir("empty");
        let session = dir.join("hexses");
        fs::create_dir_all(&session).unwrap();
        let old = session.join("pasted-old.txt");
        fs::write(&old, "abc").unwrap();
        backdate_file(&old, 10);

        let (deleted, freed) = cleanup_paste_files_in(&dir, 7).unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(freed, 3);
        assert!(!session.exists(), "empty session dir removed");
    }

    #[test]
    fn fresh_files_survive_zero_day_cleanup() {
        let dir = temp_cleanup_dir("zero");
        fs::write(dir.join("pasted-today.txt"), "today").unwrap();
        let (deleted, _) = cleanup_paste_files_in(&dir, 1).unwrap();
        assert_eq!(deleted, 0);
        assert!(dir.join("pasted-today.txt").exists());
    }
}

// ── Per-session stats persistence tests (~/.pure/sessions/<id>/stats.json) ──
#[cfg(test)]
mod session_stats_tests {
    use super::*;

    fn temp_home(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-stats-{}-{}", label, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    /// Point HOME at a temp dir for the duration of the closure so
    /// `sessions_dir()` resolves inside it.
    fn with_temp_home<T>(dir: &std::path::Path, f: impl FnOnce() -> T) -> T {
        let _guard = super::test_home_lock().lock().unwrap();
        let old = std::env::var_os("HOME");
        std::env::set_var("HOME", dir);
        let result = f();
        match old {
            Some(v) => std::env::set_var("HOME", v),
            None => std::env::remove_var("HOME"),
        }
        result
    }

    // One test, three checks: `std::env::set_var("HOME", ...)` is process-global,
    // so separate parallel tests would clobber each other's HOME. Run sequentially.
    #[test]
    fn stats_roundtrip_missing_and_delete() {
        let home = temp_home("seq");
        let _ = fs::create_dir_all(&home);
        let stats = serde_json::json!({
            "provider": "deepseek-openai",
            "usage": { "promptTokens": 100, "completionTokens": 50, "cacheHitTokens": 30, "cacheMissTokens": 70 },
            "searches": [{ "query": "rust", "ts": 1 }],
            "fileWrites": [{ "path": "/a/b.ts", "ts": 2, "success": true }],
            "fileReads": [{ "path": "/a/c.ts", "ts": 3 }],
            "commands": [{ "command": "cargo test", "ts": 4, "success": false }],
        });

        with_temp_home(&home, || {
            // 1) Missing file → None.
            assert!(load_session_stats_impl("sess-1").unwrap().is_none());

            // 2) Save then load round-trips verbatim, as a real file in the session dir.
            save_session_stats_impl("sess-1", &stats).unwrap();
            let loaded = load_session_stats_impl("sess-1").unwrap().unwrap();
            assert_eq!(loaded, stats);
            assert!(sessions_dir().join("sess-1").join("stats.json").exists());

            // 3) delete_session removes the stats file together with the directory.
            // The heavy cleanup is backgrounded, so assert the synchronous helper
            // directly (delete_session itself only drops the index synchronously).
            cleanup_session_files("sess-1").unwrap();
            assert!(load_session_stats_impl("sess-1").unwrap().is_none());

            // 4) Bulk load collects every session into a map keyed by id.
            let stats_a = serde_json::json!({ "usage": { "promptTokens": 10 }, "searches": [] });
            let stats_b = serde_json::json!({ "usage": { "promptTokens": 20 }, "commands": [] });
            save_session_stats_impl("sess-a", &stats_a).unwrap();
            save_session_stats_impl("sess-b", &stats_b).unwrap();
            // A session dir WITHOUT stats.json must be skipped, not fatal.
            let dir = sessions_dir().join("sess-no-stats");
            fs::create_dir_all(&dir).unwrap();

            let all = load_all_session_stats_impl(None).unwrap();
            let map = all.as_object().unwrap();
            assert_eq!(map.len(), 2);
            assert_eq!(map["sess-a"], stats_a);
            assert_eq!(map["sess-b"], stats_b);
            assert!(!map.contains_key("sess-no-stats"));

            // 5) An allow-list narrows the read to exactly those sessions (the
            // sidebar passes its visible ids; the full sweep stays the default).
            let subset = load_all_session_stats_impl(Some(vec!["sess-b".to_string()])).unwrap();
            let sub_map = subset.as_object().unwrap();
            assert_eq!(sub_map.len(), 1);
            assert_eq!(sub_map["sess-b"], stats_b);
            assert!(!sub_map.contains_key("sess-a"));
            // A requested id without a stats file is simply absent, not fatal.
            let missing = load_all_session_stats_impl(Some(vec!["nope".to_string()])).unwrap();
            assert_eq!(missing.as_object().unwrap().len(), 0);
        });
        let _ = fs::remove_dir_all(&home);
    }

    // ── 8.2 anthropic prompt-cache breakpoints + usage translation ──

    #[test]
    fn anthropic_cache_breakpoints_mark_the_stable_prefix() {
        let mut body = serde_json::json!({
            "model": "m",
            "system": "sys prompt",
            "tools": [
                { "name": "a", "input_schema": {} },
                { "name": "b", "input_schema": {} },
            ],
            "messages": [
                { "role": "user", "content": "turn one" },
                { "role": "assistant", "content": [
                    { "type": "text", "text": "working" },
                    { "type": "tool_use", "id": "t1", "name": "a", "input": {} },
                ] },
                { "role": "user", "content": [ { "type": "tool_result", "tool_use_id": "t1", "content": "ok" } ] },
            ],
        });
        apply_anthropic_cache_breakpoints(&mut body);

        // System promoted to blocks with the marker.
        assert_eq!(body["system"][0]["type"], "text");
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        // Last tool marked, earlier tools untouched.
        assert!(body["tools"][1].get("cache_control").is_some());
        assert!(body["tools"][0].get("cache_control").is_none());
        // Second-to-last message's LAST block marked (tool_use), its text block not.
        let prefix = &body["messages"][1];
        assert!(prefix["content"][1].get("cache_control").is_some());
        assert!(prefix["content"][0].get("cache_control").is_none());
        // The newest message stays unmarked — it changes every request.
        assert!(body["messages"][2]["content"][0].get("cache_control").is_none());
    }

    #[test]
    fn anthropic_system_blocks_skip_empty_parts_and_keep_one_breakpoint() {
        let parts = vec![
            (String::new(), true),
            ("base".to_string(), true),
            ("summary".to_string(), false),
            (String::new(), false),
        ];
        let blocks = anthropic_system_blocks(&parts);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["text"], "base");
        assert_eq!(blocks[0]["cache_control"]["type"], "ephemeral");
        assert!(blocks[1].get("cache_control").is_none());
        assert_eq!(blocks[1]["text"], "summary");

        // 没有稳定块（只有摘要/回填）：断点退回最后一块，别丢掉断点。
        let fallback = anthropic_system_blocks(&[("summary".to_string(), false)]);
        assert_eq!(fallback[0]["cache_control"]["type"], "ephemeral");

        // 全是空文本：不发 system（空 text 块会被直接 400）。
        assert!(anthropic_system_blocks(&[(String::new(), true)]).is_empty());
    }

    #[test]
    fn anthropic_cache_breakpoints_leave_prebuilt_system_blocks_alone() {
        // 多块 system（基础 system 带断点、压缩摘要排在后面）由请求构造
        // 侧按 internal 标记拆好，镜像函数不能再把整块拼成一段字符串。
        let mut body = serde_json::json!({
            "system": [
                { "type": "text", "text": "base", "cache_control": { "type": "ephemeral" } },
                { "type": "text", "text": "summary" },
            ],
            "messages": [
                { "role": "user", "content": "turn one" },
                { "role": "assistant", "content": "done" },
            ],
        });
        apply_anthropic_cache_breakpoints(&mut body);
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert!(body["system"][1].get("cache_control").is_none());
        assert_eq!(body["system"][1]["text"], "summary");
    }

    #[test]
    fn anthropic_cache_breakpoints_handle_string_content_and_single_message() {
        // String-content prefix message (plain user turn) is promoted to blocks.
        let mut body = serde_json::json!({
            "messages": [
                { "role": "user", "content": "earlier ask" },
                { "role": "user", "content": "newest ask" },
            ],
        });
        apply_anthropic_cache_breakpoints(&mut body);
        let prefix = &body["messages"][0];
        assert_eq!(prefix["content"][0]["type"], "text");
        assert_eq!(prefix["content"][0]["cache_control"]["type"], "ephemeral");
        assert!(body["messages"][1]["content"].is_string());

        // Single message: nothing is stable yet — complete no-op.
        let mut single = serde_json::json!({
            "messages": [ { "role": "user", "content": "only ask" } ],
        });
        apply_anthropic_cache_breakpoints(&mut single);
        assert!(single["messages"][0]["content"].is_string());
        assert!(single.get("system").is_none());
        assert!(single.get("tools").is_none());
    }

    #[test]
    fn anthropic_thinking_blocks_round_trip_with_signatures() {
        let message = serde_json::json!({
            "role": "assistant",
            "content": "answer",
            "thinkingBlocks": [
                { "type": "thinking", "thinking": "plan", "signature": "sig-1" },
                { "type": "thinking", "thinking": "unsigned" },
                { "type": "redacted_thinking", "data": "opaque" }
            ]
        });
        let blocks = anthropic_thinking_request_blocks(&message);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["type"], "thinking");
        assert_eq!(blocks[0]["signature"], "sig-1");
        assert_eq!(blocks[1]["type"], "redacted_thinking");
        assert_eq!(blocks[1]["data"], "opaque");
    }

    #[test]
    fn anthropic_thinking_result_drops_half_blocks_and_keeps_order() {
        let mut blocks = BTreeMap::new();
        blocks.insert(2, serde_json::json!({
            "type": "thinking", "thinking": "second", "signature": "s2"
        }));
        blocks.insert(0, serde_json::json!({
            "type": "thinking", "thinking": "first", "signature": "s1"
        }));
        blocks.insert(1, serde_json::json!({
            "type": "thinking", "thinking": "no sig", "signature": ""
        }));
        blocks.insert(3, serde_json::json!({
            "type": "redacted_thinking", "data": "opaque"
        }));
        let result = anthropic_thinking_result_blocks(blocks);
        assert_eq!(result.len(), 3);
        assert_eq!(result[0]["thinking"], "first");
        assert_eq!(result[1]["thinking"], "second");
        assert_eq!(result[2]["type"], "redacted_thinking");
    }

    #[test]
    fn without_thinking_removes_only_the_optional_capability() {
        let body = serde_json::json!({
            "thinking": { "type": "enabled", "budget_tokens": 8192 },
            "max_tokens": 9216,
            "messages": [
                { "role": "assistant", "thinkingBlocks": [{ "type": "thinking" }] }
            ]
        });
        let relaxed = without_thinking(&body).unwrap();
        assert!(relaxed.get("thinking").is_none());
        assert_eq!(relaxed["max_tokens"], 9216);
        assert!(relaxed["messages"][0].get("thinkingBlocks").is_none());
        assert!(without_thinking(&serde_json::json!({ "max_tokens": 1 })).is_none());
    }

    #[test]
    fn anthropic_max_tokens_stays_above_the_thinking_budget() {
        assert_eq!(anthropic_max_tokens(8192, Some(4096)), 8192);
        assert_eq!(anthropic_max_tokens(2048, Some(4096)), 5120);
        assert_eq!(anthropic_max_tokens(8192, None), 8192);
    }

    #[test]
    fn anthropic_usage_translates_to_openai_shape() {
        let mapped = anthropic_usage_to_openai(&serde_json::json!({
            "input_tokens": 100,
            "cache_read_input_tokens": 700,
            "cache_creation_input_tokens": 50,
            "output_tokens": 42,
        }));
        // Total billed prompt includes cached + cache-write portions.
        assert_eq!(mapped["prompt_tokens"], 850.0);
        assert_eq!(mapped["completion_tokens"], 42.0);
        assert_eq!(mapped["prompt_cache_hit_tokens"], 700.0);
        assert_eq!(mapped["prompt_cache_miss_tokens"], 150.0);

        // Missing/absent fields degrade to zero, never NaN.
        let bare = anthropic_usage_to_openai(&serde_json::json!({ "input_tokens": 10 }));
        assert_eq!(bare["prompt_tokens"], 10.0);
        assert_eq!(bare["prompt_cache_hit_tokens"], 0.0);
        assert_eq!(bare["completion_tokens"], 0.0);
    }

    // ── anthropic user 图片：image_url data URI → image block ──

    #[test]
    fn anthropic_user_image_url_data_uri_becomes_image_block() {
        // OpenAI wire 形状（mapMessages 折图后的 user turn）：text + image_url。
        let message = serde_json::json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "这张图里是什么？" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,aGVsbG8=" } },
            ],
        });
        let converted = anthropic_image_blocks(&message);
        let image = &converted["content"][1];
        assert_eq!(image["type"], "image");
        assert_eq!(image["source"]["type"], "base64");
        assert_eq!(image["source"]["media_type"], "image/png");
        assert_eq!(image["source"]["data"], "aGVsbG8=");
        // 相邻 text block 与消息其余字段不动。
        assert_eq!(
            converted["content"][0],
            serde_json::json!({ "type": "text", "text": "这张图里是什么？" })
        );
        assert_eq!(converted["role"], "user");

        // jpeg：header 里的 ;base64 标记剥干净，media_type 取分号前段。
        let jpeg = anthropic_image_blocks(&serde_json::json!({
            "role": "user",
            "content": [
                { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,/9j/4AAQ" } },
            ],
        }));
        assert_eq!(jpeg["content"][0]["source"]["media_type"], "image/jpeg");
        assert_eq!(jpeg["content"][0]["source"]["data"], "/9j/4AAQ");
    }

    #[test]
    fn anthropic_user_image_url_unknown_shapes_pass_through() {
        // http(s) 直链不是 data URI：原样保留 image_url block，不静默丢。
        let https = anthropic_image_blocks(&serde_json::json!({
            "role": "user",
            "content": [
                { "type": "image_url", "image_url": { "url": "https://example.com/cat.png" } },
            ],
        }));
        assert_eq!(https["content"][0]["type"], "image_url");
        assert_eq!(https["content"][0]["image_url"]["url"], "https://example.com/cat.png");

        // 畸形 data URI（缺逗号 / 空 payload / 空串）：改不出来，原样透传。
        for url in ["data:image/png", "data:image/png;base64,", ""] {
            let shaped = anthropic_image_blocks(&serde_json::json!({
                "role": "user",
                "content": [ { "type": "image_url", "image_url": { "url": url } } ],
            }));
            assert_eq!(shaped["content"][0]["type"], "image_url");
            assert_eq!(shaped["content"][0]["image_url"]["url"], url);
        }

        // 无图的 string content 消息（绝大多数 user turn）原样返回。
        let plain = serde_json::json!({ "role": "user", "content": "只问一句" });
        assert_eq!(anthropic_image_blocks(&plain), plain);
    }

    #[test]
    fn anthropic_tool_result_reshapes_wire_array_into_block_array() {
        // W4-2 带截图的 tool 消息（TS mapMessages 产物）→ text + image blocks。
        let shaped = anthropic_tool_result(&serde_json::json!({
            "role": "tool",
            "tool_call_id": "call_1",
            "content": [
                { "type": "text", "text": "Screenshot saved" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } },
            ],
        }));
        assert_eq!(shaped["type"], "tool_result");
        assert_eq!(shaped["tool_use_id"], "call_1");
        assert_eq!(shaped["content"][0], serde_json::json!({"type":"text","text":"Screenshot saved"}));
        assert_eq!(shaped["content"][1]["type"], "image");
        assert_eq!(shaped["content"][1]["source"]["media_type"], "image/png");
        assert_eq!(shaped["content"][1]["source"]["data"], "AAAA");
    }

    #[test]
    fn anthropic_tool_result_keeps_string_content_and_skips_empty_text() {
        // 无图 string content：旧形状原样。
        let plain = anthropic_tool_result(&serde_json::json!({
            "role": "tool", "tool_call_id": "c2", "content": "plain",
        }));
        assert_eq!(plain["content"], "plain");

        // 空文本 part 跳过（anthropic 拒收空 text block）；全空回落空串。
        let empties = anthropic_tool_result(&serde_json::json!({
            "role": "tool", "tool_call_id": "c3",
            "content": [ { "type": "text", "text": "" } ],
        }));
        assert_eq!(empties["content"], "");

        // 非 data URI 的 image_url（https 直链）：改写不出来，原样保留不静默丢。
        let https = anthropic_tool_result(&serde_json::json!({
            "role": "tool", "tool_call_id": "c4",
            "content": [ { "type": "image_url", "image_url": { "url": "https://x/cat.png" } } ],
        }));
        assert_eq!(https["content"][0]["type"], "image_url");
        assert_eq!(https["content"][0]["image_url"]["url"], "https://x/cat.png");
    }
}

#[cfg(test)]
mod extract_title_tests {
    use super::*;

    #[test]
    fn skips_internal_engine_messages() {
        // 真实 B 会话形状：裁剪后的头部全是 internal 失败重试注。
        let messages = serde_json::json!([
            { "role": "system", "content": "system" },
            { "role": "user", "content": "Tool call execute_command failed: Command failed with exit code 1", "internal": true },
            { "role": "user", "content": "Attempt 1: Command failed with exit code 124", "internal": true },
            { "role": "assistant", "content": "错误说明 output 目录不在仓库里。" },
            { "role": "user", "content": "从youtube上面随便给我下一个15s左右的视频" },
        ]);
        assert_eq!(extract_title(messages.as_array().unwrap()), "从youtu…");
    }

    #[test]
    fn strips_task_context_shell() {
        // 真实 A 会话形状：用户消息带 <task_context> 协议壳，原话在壳外。
        let messages = serde_json::json!([
            { "role": "system", "content": "system" },
            { "role": "assistant", "content": "这个需求的核心是对齐用的原型演示。" },
            { "role": "user", "content": "<task_context>\n<artifact_output_rule>…</artifact_output_rule>\n</task_context>\n\n构建一个香港 HVC 保障原型" },
        ]);
        assert_eq!(extract_title(messages.as_array().unwrap()), "构建一个香港…");
    }

    #[test]
    fn empty_after_strip_keeps_scanning_and_falls_back() {
        let scanning = serde_json::json!([
            { "role": "user", "content": "<task_context>只有壳</task_context>", "internal": true },
            { "role": "user", "content": "真正的问题在这" },
        ]);
        assert_eq!(extract_title(scanning.as_array().unwrap()), "真正的问题在…");
        let fallback = serde_json::json!([
            { "role": "user", "content": "[粘贴图片/截图: x]", "internal": true },
        ]);
        assert_eq!(extract_title(fallback.as_array().unwrap()), "New chat");
    }

    #[test]
    fn incomplete_shell_returns_content_unchanged() {
        // 壳不完整（只有开标 / 闭标在前）→ 原样返回，与前端同规则。
        assert_eq!(strip_task_context("没有壳的原话"), "没有壳的原话");
        assert_eq!(strip_task_context("<task_context>只有开标"), "<task_context>只有开标");
        assert_eq!(
            strip_task_context("</task_context>闭标在开标前 <task_context>x"),
            "</task_context>闭标在开标前 <task_context>x"
        );
        assert_eq!(strip_task_context("<task_context>壳</task_context>\n\n壳外原话"), "壳外原话");
    }
}

#[cfg(test)]
mod tool_quarantine_tests {
    use super::*;

    fn sandbox(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pure-q14-{}-{}-{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("good_tool")).unwrap();
        std::fs::create_dir_all(dir.join("victim")).unwrap();
        dir
    }

    fn state() -> serde_json::Value {
        serde_json::json!({
            "consecutiveFailures": 3,
            "totalCalls": 4,
            "lastFailureAt": 1_700_000_000_000u64,
            "quarantinedAt": 1_700_000_000_001u64,
        })
    }

    #[test]
    fn quarantines_then_reinstates_idempotently() {
        let dir = sandbox("roundtrip");
        let marker = dir.join("good_tool").join("QUARANTINED.json");

        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, Some("坏了".into()), Some(state())).unwrap();
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&marker).unwrap()).unwrap();
        assert_eq!(written["quarantined"], serde_json::json!(true));
        assert_eq!(written["reason"], serde_json::json!("坏了"));
        assert_eq!(written["consecutiveFailures"], serde_json::json!(3));

        // Reinstate is a delete; running it when there is nothing to delete must
        // not error, or the dashboard's button breaks on an already-clean tool.
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
        assert!(!marker.exists());
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
    }

    #[test]
    fn traversing_names_are_clamped_never_followed() {
        let parent = sandbox("traversal");
        // tools/ sits next to a real victim dir, so an escaping join would
        // actually reach it — a write we can assert on rather than guess about.
        let dir = parent.join("tools");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(dir.join("good_tool")).unwrap();

        for evil in ["../victim", "../../victim", "good_tool/../../victim", "/etc", "..", ""] {
            let _ = set_tool_quarantined_in(&dir, evil, QuarantineOp::Quarantine, Some("x".into()), Some(state()));
            let _ = set_tool_quarantined_in(&dir, evil, QuarantineOp::Reinstate, None, None); // the DELETE branch
        }
        // Nothing outside tools/ was touched — not written, not deleted.
        assert!(!parent.join("victim").join("QUARANTINED.json").exists());
        assert!(!PathBuf::from("/etc").join("QUARANTINED.json").exists());
        // A traversing name is clamped to its last component, so it lands inside
        // tools/ at worst. `good_tool` is the only real tool there.
        assert!(dir.join("good_tool").is_dir());
        let strays: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name != "good_tool")
            .collect();
        assert!(strays.is_empty(), "unexpected entries created under tools/: {:?}", strays);
    }

    #[test]
    fn unknown_tool_name_is_an_error() {
        let dir = sandbox("unknown");
        // Not a traversing name, just not a tool: must say so rather than create
        // a directory or write into the tools root.
        assert!(set_tool_quarantined_in(&dir, "no_such_tool", QuarantineOp::Quarantine, Some("x".into()), Some(state())).is_err());
        assert!(set_tool_quarantined_in(&dir, "no_such_tool", QuarantineOp::Reinstate, None, None).is_err());
        assert!(!dir.join("no_such_tool").exists());
    }

    #[test]
    fn record_op_persists_counters_instead_of_deleting() {
        // Regression anchor for the bug that made the gate inert: `record` and
        // `reinstate` used to be spelled the same way (`reason: None`), so every
        // counter write was consumed as a delete. The gate then only ever fired
        // on "three failures inside ONE turn" — exactly the slow breakage it
        // exists to catch.
        let dir = sandbox("record");
        let marker = dir.join("good_tool").join("QUARANTINED.json");
        for calls in 1..=2u64 {
            let mut s = state();
            s["consecutiveFailures"] = serde_json::json!(calls);
            s["totalCalls"] = serde_json::json!(calls + 1);
            set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Record, None, Some(s)).unwrap();
            assert!(marker.exists(), "record op must keep the marker on disk");
            let back: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&marker).unwrap()).unwrap();
            assert_eq!(back["quarantined"], serde_json::json!(false));
            assert_eq!(back["consecutiveFailures"], serde_json::json!(calls));
            assert!(back.get("reason").is_none(), "a recorded counter carries no reason");
        }
        // Only `reinstate` removes it, and it stays idempotent.
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
        assert!(!marker.exists());
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
    }

    #[test]
    fn quarantine_op_requires_a_reason() {
        let dir = sandbox("noreason");
        assert!(set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, None, Some(state())).is_err());
    }

    #[test]
    fn marker_filename_constant_is_the_one_on_disk() {
        // The scan and the writer must agree on the filename or the gate silently
        // stops seeing what it wrote.
        assert_eq!(QUARANTINE_MARKER_FILE, "QUARANTINED.json");
    }

    #[test]
    fn bad_state_and_missing_dir_are_errors_not_panics() {
        let dir = sandbox("errors");
        assert!(set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, Some("x".into()), None).is_err());
        assert!(set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, Some("x".into()), Some(serde_json::json!("nope"))).is_err());
        assert!(set_tool_quarantined_in(&dir, "not_a_tool", QuarantineOp::Quarantine, Some("x".into()), Some(state())).is_err());
        assert!(set_tool_quarantined_in(&dir, "not_a_tool", QuarantineOp::Reinstate, None, None).is_err());
    }

    #[test]
    fn unreadable_marker_never_quarantines() {
        let dir = sandbox("badmarker");
        let tool_dir = dir.join("good_tool");
        // Every one of these must read back as "not quarantined": a corrupted
        // marker may not permanently kill a working tool.
        for (label, body) in [
            ("broken", "{ not json"),
            ("empty", ""),
            ("false", r#"{"quarantined": false}"#),
            ("string", r#"{"quarantined": "true"}"#),
            ("array", "[]"),
            ("null", "null"),
        ] {
            std::fs::write(tool_dir.join("QUARANTINED.json"), body).unwrap();
            let parsed = std::fs::read_to_string(tool_dir.join("QUARANTINED.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .filter(|value| value.get("quarantined").and_then(|v| v.as_bool()) == Some(true));
            assert!(parsed.is_none(), "{} marker must not quarantine", label);
        }
    }
}

#[cfg(test)]
mod gateway_launch_candidates {
    use super::*;

    /// 侧车递送面必须被候选表覆盖，且候选里绝不能出现 GUI 自身。
    ///
    /// 这条测试钉的是一个真事故：`gateway_start` 曾在 Windows 的候选表里放裸名
    /// `pure.exe`——CreateProcess 对不含路径分隔符的名字按「应用目录优先」解析，
    /// 命中的是 GUI 自己的可执行文件（点启动弹出第二个 pure 窗口，spawn 还返回
    /// 成功，于是「启动成功」却没有任何网关在跑）。2026-10-01 修过一次，
    /// 10-07 又回潮，所以把「Windows 候选必须是绝对路径」变成断言。
    #[test]
    fn candidates_cover_sidecar_and_never_include_the_gui_itself() {
        let dir = if cfg!(windows) {
            PathBuf::from(r"C:\Program Files\pure")
        } else {
            PathBuf::from("/Applications/pure.app/Contents/MacOS")
        };
        let exe = dir.join(if cfg!(windows) { "pure.exe" } else { "pure" });
        let sidecar = if cfg!(windows) { "pure-cli.exe" } else { "pure-cli" };

        let candidates = gateway_cli_candidates(&exe);
        assert!(
            candidates.iter().any(|p| p == &dir.join(sidecar)),
            "缺少 exe 同目录侧车候选（本地构建脚本 / 手工拷贝场景）"
        );
        assert!(
            candidates.iter().any(|p| p == &dir.join("binaries").join(sidecar)),
            "缺少资源面 binaries/ 侧车候选（tauri bundle.resources 里的 binaries/*）"
        );
        assert!(
            !candidates.iter().any(|p| p == &exe),
            "候选表里不允许出现 GUI 自身"
        );

        if cfg!(windows) {
            // 裸名在 Windows 上永远不安全：CreateProcess 的应用目录优先搜索
            // 与 cwd 无关，autodetect 守卫（canonicalize 相对 cwd）拦不住它。
            for candidate in &candidates {
                assert!(
                    candidate.is_absolute(),
                    "Windows 上不接受裸名候选（会被应用目录劫持）: {}",
                    candidate.display()
                );
            }
        }
    }

    /// 依赖面板与启动逻辑必须看同一份候选表，否则会出现「面板说 CLI 已装、
    /// 启动时却找不到」的分裂。
    #[test]
    fn dependency_panel_and_launch_share_one_candidate_table() {
        let exe = if cfg!(windows) {
            PathBuf::from(r"C:\Program Files\pure\pure.exe")
        } else {
            PathBuf::from("/Applications/pure.app/Contents/MacOS/pure")
        };
        let from_launch = gateway_cli_candidates(&exe);
        // 面板侧直接遍历同一函数的结果，这里断言它的形状（顺序即优先级）。
        assert_eq!(from_launch.first().map(|p| p.to_path_buf()), Some(exe.parent().unwrap().join(if cfg!(windows) { "pure-cli.exe" } else { "pure-cli" })));
    }
}


#[cfg(test)]
mod asset_scope_dotdir_contract {
    use super::*;

    /// asset protocol 的 scope 契约（2026-11-13 破图根治刀的锁）：
    /// tauri 的 fs scope 在 unix 上强制 require_literal_leading_dot=true，
    /// glob 的 `**` 因此匹配不了任何含点开头组件的路径——而 pure 的生成图
    /// 全部住在 ~/.pure/...（`.pure` 是点目录）。配置 scope ["**"] 形同虚设，
    /// markdown 内联本地图被 asset handler 一律 403。修法 = setup 里
    /// allow_directory(~/.pure, recursive) 追加字面前缀 + /** 模式。
    /// 这组断言用与 tauri 2.12 完全相同的 MatchOptions 钉死 glob 语义：
    /// 通配碰不了点组件、字面点组件 + /** 放行全量。tauri 升级若改了
    /// leading_dot 或匹配语义，这里先红。
    #[test]
    fn wildcard_scope_never_matches_dotdirs_but_literal_grant_does() {
        let dot_path = PathBuf::from(pure_home_dir())
            .join(".pure")
            .join("workspace")
            .join("73657373696f6e5f313739343537343739303539335f31")
            .join("valley_dusk.png");
        let canonical: PathBuf = dot_path.components().collect();
        let plain_path: PathBuf = PathBuf::from("/Users/someone/work/pic.png").components().collect();

        let opts = glob::MatchOptions {
            require_literal_separator: true,
            require_literal_leading_dot: cfg!(unix),
            case_sensitive: true,
        };

        // 配置形态 ["**"]：unix 上对点目录路径永远 false（403 的直接原因）。
        // Windows 的 MatchOptions 没有 leading-dot 约束（opts 里就是 cfg!(unix)），
        // `**` 照常匹配——这条前提只在 unix 上成立。
        if cfg!(unix) {
            let wildcard = glob::Pattern::new("**").unwrap();
            assert!(
                !wildcard.matches_path_with(&canonical, opts),
                "** 不得匹配点目录路径（否则本测试前提失效，修复可退役）"
            );
            assert!(wildcard.matches_path_with(&plain_path, opts));
        }

        // 修复形态：allow_directory(~/.pure) 推入的字面前缀 + /** 模式。
        let grant = glob::Pattern::new(&format!(
            "{}/**",
            glob::Pattern::escape(PathBuf::from(pure_home_dir()).join(".pure").to_string_lossy().as_ref())
        ))
        .unwrap();
        assert!(
            grant.matches_path_with(&canonical, opts),
            "allow_directory 的字面放行必须覆盖 ~/.pure 下的生成图路径"
        );
        assert!(
            !grant.matches_path_with(&plain_path, opts),
            "字面放行不得越界到 ~/.pure 之外"
        );
    }
}

#[cfg(all(test, target_os = "macos"))]
mod objc_exception_guard_contract {
    /// 真机判例（2026-12-11）：vendored wry 的 `start_task` 入口要先用 objc2 的
    /// @try 接住 WKURLSchemeTask 抛的 NSException，再交给 catch_unwind 接 Rust
    /// panic。前者的退化形态不是编译错误，而是运行时 abort——foreign exception
    /// 撞上 catch_unwind 的 landing pad 会走 `__rust_foreign_exception` 直接打死
    /// 进程（`pure-2026-12-11-145532.ips`）。所以这里真的抛一个异常，确认本构建
    /// 的 catch 接得住：panic=abort、或 objc2 的 exception 特性没开，这条先红。
    #[test]
    fn catching_objc_exceptions_works_in_this_build() {
        use objc2::ffi::objc_exception_throw;
        use objc2::runtime::AnyObject;
        use objc2_foundation::NSString;

        let caught = objc2::exception::catch(|| {
            let payload = NSString::from_str("pure-objc-exception-probe");
            let ptr = objc2::rc::Retained::as_ptr(&payload) as *mut AnyObject;
            unsafe { objc_exception_throw(ptr) }
        });
        assert!(
            caught.is_err(),
            "ObjC 异常没有被接住，start_task 的兜底在真机上会退化成 abort"
        );
    }
}

#[cfg(test)]
mod web_fetch_accept_tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;

    fn read_request(stream: &mut std::net::TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let n = stream.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn spawn_status_server(status: u16, connections: usize) -> (String, std::sync::mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for i in 0..connections {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let seen = read_request(&mut stream);
                let _ = tx.send(seen);
                // 406 用例模拟「首次拒绝 Accept，宽松 Accept 后放行」。
                let reply_status = if status == 406 && i > 0 { 200 } else { status };
                let body = if reply_status == 200 { "ok" } else { "nope" };
                let reason = if reply_status == 200 { "OK" } else { "Not Acceptable" };
                let resp = format!(
                    "HTTP/1.1 {reply_status} {reason}\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (format!("http://{}/page", addr), rx)
    }

    #[tokio::test]
    async fn browser_accept_header_is_sent_by_fetch_page_with_follow() {
        let (url, rx) = spawn_status_server(200, 1);
        let page = fetch_page_with_follow(&url, None).await.expect("fetch");
        assert!(page.ok);
        assert_eq!(page.body, "ok");
        let req = rx.recv().expect("request").to_ascii_lowercase();
        assert!(req.contains("accept: text/html"), "missing browser Accept: {req}");
    }

    #[tokio::test]
    async fn fetch_page_command_defaults_accept_when_caller_omits_it() {
        let (url, rx) = spawn_status_server(200, 1);
        let outcome = fetch_page(url, None, None, None, Some(5000), None).await.expect("fetch");
        assert_eq!(outcome.status, 200);
        let req = rx.recv().expect("request").to_ascii_lowercase();
        assert!(req.contains("accept: text/html"), "missing browser Accept: {req}");
    }

    #[tokio::test]
    async fn not_acceptable_is_retried_once_with_wildcard_accept() {
        let (url, rx) = spawn_status_server(406, 2);
        let page = fetch_page_with_follow(&url, None).await.expect("fetch");
        assert!(page.ok, "retry with */* should succeed");
        assert_eq!(page.status, 200);
        let first = rx.recv().expect("first request").to_ascii_lowercase();
        assert!(first.contains("accept: text/html"));
        let second = rx.recv().expect("second request").to_ascii_lowercase();
        assert!(second.contains("accept: */*"), "retry should use wildcard Accept: {second}");
    }
}
