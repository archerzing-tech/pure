// src-tauri/src/window_ops.rs
// 从 lib.rs 按域拆出（P4-1）：窗口热区与多实例/移动调度。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

/// 灭掉调用方窗口的原生 resize 热区(Windows 专属,其他平台 no-op)。
/// 两层:顶层窗口过程答 HTCLIENT,并把 tauri-runtime-wry 那个铺满客户区的
/// resize 子窗隐藏(顶边 HTTOP 的真实来源,且是每个 WM_SIZE 上
/// SetWindowPos+SetWindowRgn 的落点)。前端每个窗口 boot 时调一次
/// (sessionSidebar 新建窗走同一份 index.html boot,天然覆盖),主窗另有
/// setup 时机兜底。
#[tauri::command]
pub(crate) async fn disable_resize_hotzones(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    hotzone::disable_native_resize_hotzones(&window);
    #[cfg(not(target_os = "windows"))]
    let _ = window;
    Ok(())
}

/// 非模态 resize:前端 pointermove 按帧送来算好的逻辑几何,Windows 上一次
/// 原子 SetWindowPos 落位置+尺寸。绝不发 WM_NCLBUTTONDOWN——tao 的
/// start_resize_dragging 底层就是那条消息,会进 DefWindowProc 的模态 sizing
/// 循环;失去 mouseup 时窗口被钉在循环里,输入全吞且尺寸不再变化(2026-11-24
/// 用户复验:4.10.6 在 Windows 回复中拖窗口仍然整个卡死)。
///
/// 2026-11-25 真机判例补刀:非模态路径在非流式下完全健康,但「流式中拖动
/// 缩放 100% 卡死」——全系统零 CPU 占用(挂起不是饱和)、无巨 DOM 一句话的
/// 回复也复现、4.10.6 的缩放闸门取证正常(dom/native 都到、consulted:true)。
/// 闸门救不了的原因是它只闸得住 JS 侧的活,闸不住 Rust→JS 每 50ms 一条的
/// delta 喂食:渲染进程队列永不空,SetWindowPos→put_Bounds 同步链的应答排
/// 在后面饿死,宿主主线程停泵,窗口「未响应」,所有 invoke 断(save_session
/// 10s 超时是同一死法的轻症)。对策三件:
///   1. 几何合批(2026-11-29 双窗卡顿判例):主线程一旦停泵,逐帧投递只会在
///      它前面越积越深;恢复时积压的每一帧都要连做一次 SetWindowPos→WM_SIZE
///      →put_Bounds→前端 resize 回调,新活又插队尾,永远排不完。改为每窗只留
///      最新几何:队列里最多一次投递、每轮最多一次 SetWindowPos。
///   2. LAST_RESIZE_COMMAND_AT_MS:拖动中(含 settle 后窗口)把 delta 喂食时
///      间闸从 50ms 拉长到 RESIZE_FEED_HOLD_MS(见 delta_flush_gate_ms),
///      给渲染进程留出排空同步链应答的窗口。合批只延迟不清内容,零丢失。
///   3. Windows 原子 SetWindowPos:位置+尺寸一次落地,主线程消息轮次减半。
pub(crate) const RESIZE_FEED_HOLD_WINDOW_MS: u64 = 3_000;
/// hold 期的时间腿永不触发、字节腿放大到 512KB——拖动期渲染管线完全静止,
/// 只在拖动中内容更新批次极大时才放一条(防 OOM,不是节流)。
pub(crate) const RESIZE_FEED_HOLD_TIME_MS: u128 = 1 << 40;
pub(crate) const RESIZE_FEED_HOLD_BYTES: usize = 512 * 1024;
pub(crate) static LAST_RESIZE_COMMAND_AT_MS: AtomicU64 = AtomicU64::new(0);
/// 前端 pointerdown 的预先断粮信号:比第一帧几何 invoke 更早,消掉按下
/// 瞬间 in-flight 批次撞链。false 不清零——hold 窗口按最后活动时间自然
/// 过期,松手后的积压消化期继续被盖住。
pub(crate) static LAST_RESIZE_ARM_AT_MS: AtomicU64 = AtomicU64::new(0);

pub(crate) fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 是否处于拖动喂食 hold 窗口。判定源是「最后一次拖动活动」的两种形态:
/// resize 命令本体(拖动中每帧刷新)与前端 pointerdown 的预先断粮信号
/// (set_resize_drag_active,消除第一帧几何 invoke 之前 in-flight 批次撞链)。
pub(crate) fn resize_feed_holding() -> bool {
    let last = LAST_RESIZE_COMMAND_AT_MS
        .load(Ordering::Relaxed)
        .max(LAST_RESIZE_ARM_AT_MS.load(Ordering::Relaxed));
    last != 0 && unix_millis().saturating_sub(last) < RESIZE_FEED_HOLD_WINDOW_MS
}

/// delta flush 的双闸:拖动中(含 settle 后 3s 窗口,覆盖积压消化期)时间腿
/// 永不触发、字节腿放大——渲染管线完全静止,主线程的 SetWindowPos 同步链
/// 不再与内容更新撞车。
pub(crate) fn delta_flush_gates() -> (u128, usize) {
    if resize_feed_holding() {
        return (RESIZE_FEED_HOLD_TIME_MS, RESIZE_FEED_HOLD_BYTES);
    }
    // 活跃流自适应(2026-11-27 二次判例):4.10.19 的线性缩放是「总量守恒」
    // (双窗各 20/s 减半 → 总量仍 20/s),但真机双窗仍冻且 save_session 10s
    // 超时——说明每条消息的主线程成本随窗口数上升(两套 WebView2 宿主的
    // 呈现/投递竞争),守恒不够。改为按流数二次缩放:双窗时总量砍到 10/s
    // (每条流 5/s、200ms 批),流式观感仍连续。
    let streams = ACTIVE_DELTA_STREAMS.load(Ordering::Relaxed).max(1) as u128;
    (DELTA_FLUSH_MS * streams * streams, DELTA_FLUSH_BYTES)
}

#[tauri::command]
pub(crate) async fn resize_window_nonmodal(
    window: tauri::WebviewWindow,
    width: f64,
    height: f64,
    x: f64,
    y: f64,
) -> Result<(), String> {
    if !width.is_finite() || !height.is_finite() || !x.is_finite() || !y.is_finite()
        || width <= 0.0 || height <= 0.0
    {
        return Err("invalid resize geometry".into());
    }
    let now = unix_millis();
    LAST_RESIZE_COMMAND_AT_MS.store(now, Ordering::Relaxed);
    #[cfg(windows)]
    {
        // 位置+尺寸一次原子 SetWindowPos,主线程执行——SetWindowPos 的消息链
        // 必须落在窗口所属线程;从命令线程(tokio)直接调会把当前线程吊在
        // SendMessage 上,主线程一忙雪上加霜。几何先进合批队列,主线程队列里
        // 因此永远不会排着几十帧过期的尺寸。
        queue_resize(&window, [width, height, x, y]);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let r = window
            .set_position(tauri::LogicalPosition::new(x, y))
            .map_err(|e| e.to_string())
            .and_then(|()| {
                window
                    .set_size(tauri::LogicalSize::new(width, height))
                    .map_err(|e| e.to_string())
            });
        r
    }
}

/// 待落地的窗口几何(每窗最多一份)。拖动帧从命令线程(tokio)来,主线程随时
/// 可能已经不排水——队列必须是有界的,否则积压只会越滚越大。
#[cfg(windows)]
pub(crate) static PENDING_RESIZES: StdMutex<Vec<(String, tauri::WebviewWindow, [f64; 4])>> =
    StdMutex::new(Vec::new());
/// 主线程队列里是否已有一轮落地在途。用来把「每窗每帧一次投递」压成「一轮一次」。
#[cfg(windows)]
pub(crate) static RESIZE_FLUSH_SCHEDULED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 记下该窗口的最新几何,并保证主线程队列里只有一个落地任务。
#[cfg(windows)]
pub(crate) fn queue_resize(window: &tauri::WebviewWindow, geometry: [f64; 4]) {
    let label = window.label().to_string();
    {
        let mut pending = PENDING_RESIZES.lock().unwrap_or_else(|e| e.into_inner());
        match pending.iter_mut().find(|(l, _, _)| *l == label) {
            Some(slot) => slot.2 = geometry,
            None => pending.push((label, window.clone(), geometry)),
        }
    }
    if RESIZE_FLUSH_SCHEDULED.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = window.app_handle().clone();
    // 投递失败(窗口已关)不报错:下一次拖帧会再试,报错反而打断拖拽节奏。
    let _ = app.run_on_main_thread(flush_pending_resizes);
}

/// 主线程侧:一轮把队列排空,每个窗口最多一次 SetWindowPos。
#[cfg(windows)]
pub(crate) fn flush_pending_resizes() {
    loop {
        let next = {
            let mut pending = PENDING_RESIZES.lock().unwrap_or_else(|e| e.into_inner());
            if pending.is_empty() { None } else { Some(pending.remove(0)) }
        };
        let Some((label, win, fallback)) = next else {
            // 清标志与下一次入队之间存在竞态:清完再看一眼,还有活就自己接着
            // 跑,否则可能没人再投递,几何永远卡在队列里。
            RESIZE_FLUSH_SCHEDULED.store(false, Ordering::Release);
            let idle = {
                let pending = PENDING_RESIZES.lock().unwrap_or_else(|e| e.into_inner());
                pending.is_empty()
            };
            if idle || RESIZE_FLUSH_SCHEDULED.swap(true, Ordering::AcqRel) {
                break;
            }
            continue;
        };
        // 落地期间同一窗口可能又排了新几何:取最新那份,别白做一遍。
        let geometry = {
            let mut pending = PENDING_RESIZES.lock().unwrap_or_else(|e| e.into_inner());
            match pending.iter().position(|(l, _, _)| *l == label) {
                Some(i) => pending.remove(i).2,
                None => fallback,
            }
        };
        unsafe { atomic_resize_win(&win, geometry[0], geometry[1], geometry[2], geometry[3]) };
    }
}

// ═══ Multi-instance registry (2026-12-17) ═══
// 每个 pure 窗口是一台独立实例:主窗 #1,新开的窗口按顺序 #2/#3…。编号只在
// 本次运行内有效,但窗口标题与自绘标题栏都显示它,人(和模型)才能认得出哪扇
// 是哪扇。跨窗操作走 `pure-instance-request` 事件 + 目标前端应答,不依赖屏幕
// 坐标点击,Windows 上也没有辅助功能授权门槛。
#[derive(Clone, serde::Serialize)]
pub(crate) struct PureInstanceInfo {
    instance: u32,
    label: String,
    title: String,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
    minimized: bool,
}

pub(crate) struct PureInstanceEntry {
    instance: u32,
    session_id: Option<String>,
}

#[derive(Default)]
pub(crate) struct PureInstanceRegistry {
    pub(crate) inner: StdMutex<PureInstanceRegistryInner>,
}

#[derive(Default)]
pub(crate) struct PureInstanceRegistryInner {
    /// 下一个可分配编号;1 预留给 main 窗口。
    pub(crate) next: u32,
    pub(crate) by_label: BTreeMap<String, PureInstanceEntry>,
}

#[derive(Default)]
pub(crate) struct PureInstanceRequests {
    pub(crate) inner: StdMutex<BTreeMap<String, tokio::sync::oneshot::Sender<(bool, serde_json::Value)>>>,
}

pub(crate) static INSTANCE_REQUEST_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn pure_instance_title(instance: u32) -> String {
    format!("pure #{instance}")
}

/// 给当前窗口分配(或取回)实例编号并设窗口标题。前端启动时调用一次,之后
/// 会话切换只需 update_pure_instance_session。
#[tauri::command]
pub(crate) fn register_pure_instance(window: tauri::WebviewWindow, session_id: Option<String>) -> Result<PureInstanceInfo, String> {
    let label = window.label().to_string();
    let app = window.app_handle().clone();
    let instance = {
        let registry = app.state::<PureInstanceRegistry>();
        let mut inner = registry.inner.lock().map_err(|e| e.to_string())?;
        let instance = match inner.by_label.get_mut(&label) {
            Some(entry) => {
                if session_id.is_some() {
                    entry.session_id = session_id.clone();
                }
                entry.instance
            }
            None => {
                let n = if label == "main" {
                    1
                } else {
                    let n = inner.next.max(2);
                    inner.next = n.saturating_add(1);
                    n
                };
                inner.by_label.insert(label.clone(), PureInstanceEntry { instance: n, session_id: session_id.clone() });
                n
            }
        };
        instance
    };
    let title = pure_instance_title(instance);
    let _ = window.set_title(&title);
    let _ = session_id;
    let info = collect_pure_instance(&app, &label, instance, session_id_from_registry(&app, &label))
        .ok_or_else(|| format!("cannot read geometry of window {label}"))?;
    Ok(info)
}

pub(crate) fn session_id_from_registry(app: &tauri::AppHandle, label: &str) -> Option<String> {
    let registry = app.state::<PureInstanceRegistry>();
    let inner = registry.inner.lock().ok()?;
    inner.by_label.get(label).and_then(|e| e.session_id.clone())
}

#[tauri::command]
pub(crate) fn update_pure_instance_session(window: tauri::WebviewWindow, session_id: Option<String>) -> Result<(), String> {
    let label = window.label().to_string();
    let registry = window.app_handle().state::<PureInstanceRegistry>();
    let mut inner = registry.inner.lock().map_err(|e| e.to_string())?;
    if let Some(entry) = inner.by_label.get_mut(&label) {
        entry.session_id = session_id;
    }
    Ok(())
}

pub(crate) fn collect_pure_instance(
    app: &tauri::AppHandle,
    label: &str,
    instance: u32,
    session_id: Option<String>,
) -> Option<PureInstanceInfo> {
    let win = app.get_webview_window(label)?;
    let factor = win.scale_factor().unwrap_or(1.0);
    let pos = win.outer_position().ok()?;
    let size = win.inner_size().ok()?;
    let title = win.title().unwrap_or_else(|_| pure_instance_title(instance));
    Some(PureInstanceInfo {
        instance,
        label: label.to_string(),
        title,
        session_id,
        x: pos.x as f64 / factor,
        y: pos.y as f64 / factor,
        width: size.width as f64 / factor,
        height: size.height as f64 / factor,
        visible: win.is_visible().unwrap_or(false),
        minimized: win.is_minimized().unwrap_or(false),
    })
}

/// 列出当前所有在线 pure 窗口(自动剔除已销毁窗口),按实例编号排序。
#[tauri::command]
pub(crate) fn list_pure_instances(app: tauri::AppHandle) -> Result<Vec<PureInstanceInfo>, String> {
    let registry = app.state::<PureInstanceRegistry>();
    let entries: Vec<(String, u32, Option<String>)> = {
        let mut inner = registry.inner.lock().map_err(|e| e.to_string())?;
        let stale: Vec<String> = inner
            .by_label
            .keys()
            .filter(|label| app.get_webview_window(label).is_none())
            .cloned()
            .collect();
        for label in stale {
            inner.by_label.remove(&label);
        }
        inner
            .by_label
            .iter()
            .map(|(label, entry)| (label.clone(), entry.instance, entry.session_id.clone()))
            .collect()
    };
    let mut out: Vec<PureInstanceInfo> = entries
        .into_iter()
        .filter_map(|(label, instance, session)| collect_pure_instance(&app, &label, instance, session))
        .collect();
    out.sort_by_key(|info| info.instance);
    Ok(out)
}

/// 只接受明确的实例号写法：`2`、`#2`、`pure #2`、`pure 2`（大小写不敏感）。
/// 不能从任意字符串里抽数字拼数——窗口 label 自带时间戳，`pure_xxx_m1b2` 这种
/// 非精确 label 会被拼成别的编号，误命中其他窗口。
pub(crate) fn parse_pure_instance_number(target: &str) -> Option<u32> {
    let trimmed = target.trim();
    let without_hash = trimmed.strip_prefix('#').unwrap_or(trimmed).trim();
    let rest = if without_hash.len() >= 4
        && without_hash.as_bytes()[..4].eq_ignore_ascii_case(b"pure")
    {
        without_hash[4..].trim()
    } else {
        without_hash
    };
    let digits = rest.strip_prefix('#').unwrap_or(rest).trim();
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u32>().ok()
}

#[cfg(test)]
mod pure_instance_target_tests {
    use super::parse_pure_instance_number;

    #[test]
    fn parses_explicit_instance_numbers_only() {
        assert_eq!(parse_pure_instance_number("2"), Some(2));
        assert_eq!(parse_pure_instance_number(" #3 "), Some(3));
        assert_eq!(parse_pure_instance_number("pure #4"), Some(4));
        assert_eq!(parse_pure_instance_number("PURE 5"), Some(5));
        assert_eq!(parse_pure_instance_number("pure_abc_m1b2"), None);
        assert_eq!(parse_pure_instance_number("1 和 2"), None);
        assert_eq!(parse_pure_instance_number("pure #"), None);
    }
}

/// 把 target(实例号 "2" / "#2" / "pure #2" 或窗口 label)解析成窗口 label。
pub(crate) fn resolve_pure_instance_label(app: &tauri::AppHandle, target: &str) -> Result<String, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("target instance is required (use list_pure_instances first)".into());
    }
    let registry = app.state::<PureInstanceRegistry>();
    let inner = registry.inner.lock().map_err(|e| e.to_string())?;
    if inner.by_label.contains_key(trimmed) && app.get_webview_window(trimmed).is_some() {
        return Ok(trimmed.to_string());
    }
    if let Some(wanted) = parse_pure_instance_number(trimmed) {
        if let Some((label, _)) = inner.by_label.iter().find(|(_, e)| e.instance == wanted) {
            if app.get_webview_window(label).is_some() {
                return Ok(label.clone());
            }
        }
        return Err(format!(
            "no open pure instance #{wanted}; call list_pure_instances first"
        ));
    }
    Err(format!("no open pure instance matches \"{target}\"; call list_pure_instances first"))
}

pub(crate) fn layer_pure_instance_window(app: &tauri::AppHandle, label: &str, action: &str) -> Result<serde_json::Value, String> {
    let win = app
        .get_webview_window(label)
        .ok_or_else(|| format!("window {label} is no longer open"))?;
    match action {
        "focus" => {
            let _ = win.show();
            if win.is_minimized().unwrap_or(false) {
                let _ = win.unminimize();
            }
            win.set_focus().map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "focused": true, "label": label }))
        }
        "minimize" => {
            win.minimize().map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "minimized": true, "label": label }))
        }
        "maximize" => {
            win.maximize().map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "maximized": true, "label": label }))
        }
        "restore" => {
            let _ = win.unminimize();
            let _ = win.unmaximize();
            let _ = win.show();
            Ok(serde_json::json!({ "restored": true, "label": label }))
        }
        "close" => {
            win.close().map_err(|e| e.to_string())?;
            Ok(serde_json::json!({ "closed": true, "label": label }))
        }
        _ => Err(format!("unknown window action: {action}")),
    }
}

/// 从一扇 pure 窗口操作另一扇:窗口级动作(focus/minimize/maximize/restore/
/// close)就地完成;会话级动作(send_message/open_session/get_state)经
/// `pure-instance-request` 事件发给目标前端并等它应答(15s 超时)。
#[tauri::command]
pub(crate) async fn send_pure_instance_request(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    requests: tauri::State<'_, PureInstanceRequests>,
    target: String,
    action: String,
    payload: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let label = resolve_pure_instance_label(&app, &target)?;
    if matches!(action.as_str(), "focus" | "minimize" | "maximize" | "restore" | "close") {
        return layer_pure_instance_window(&app, &label, &action);
    }
    if !matches!(action.as_str(), "send_message" | "open_session" | "get_state") {
        return Err(format!("unknown action: {action} (expected focus / send_message / open_session / get_state / minimize / maximize / restore / close)"));
    }
    let from_label = window.label().to_string();
    let (from_instance, to_instance) = {
        let registry = app.state::<PureInstanceRegistry>();
        let inner = registry.inner.lock().map_err(|e| e.to_string())?;
        (
            inner.by_label.get(&from_label).map(|e| e.instance),
            inner.by_label.get(&label).map(|e| e.instance),
        )
    };
    let request_id = format!(
        "inst_{}_{}",
        unix_millis(),
        INSTANCE_REQUEST_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut pending = requests.inner.lock().map_err(|e| e.to_string())?;
        pending.insert(request_id.clone(), tx);
    }
    let event = serde_json::json!({
        "requestId": request_id,
        "fromLabel": from_label,
        "fromInstance": from_instance,
        "toInstance": to_instance,
        "toLabel": label,
        "action": action,
        "payload": payload.unwrap_or(serde_json::Value::Null),
    });
    use tauri::Emitter;
    if let Err(err) = app.emit_to(&label, "pure-instance-request", event) {
        if let Ok(mut pending) = requests.inner.lock() {
            pending.remove(&request_id);
        }
        return Err(format!("cannot deliver request to {label}: {err}"));
    }
    // send_message 要等目标窗口把一整轮跑完再把回复带回来，不能用 15s：
    // 长任务会直接被截成超时，调用方看不到结果。
    let timeout_secs: u64 = if action == "send_message" { 900 } else { 15 };
    match tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), rx).await {
        Ok(Ok((true, value))) => Ok(value),
        Ok(Ok((false, value))) => Err(value
            .as_str()
            .map(|s| s.to_string())
            .unwrap_or_else(|| value.to_string())),
        Ok(Err(_)) => Err("target instance dropped the response channel".into()),
        Err(_) => {
            if let Ok(mut pending) = requests.inner.lock() {
                pending.remove(&request_id);
            }
            Err(format!("instance {target} did not answer within {timeout_secs}s"))
        }
    }
}

#[tauri::command]
pub(crate) fn respond_pure_instance_request(
    requests: tauri::State<'_, PureInstanceRequests>,
    request_id: String,
    ok: bool,
    result: serde_json::Value,
) -> Result<(), String> {
    let sender = {
        let mut pending = requests.inner.lock().map_err(|e| e.to_string())?;
        pending.remove(&request_id)
    };
    if let Some(tx) = sender {
        let _ = tx.send((ok, result));
    }
    Ok(())
}

/// Windows 专用:一次 SetWindowPos 落位置+尺寸。失败静默——下一帧会带新
/// 几何再来,单帧失败不该打断拖拽。
#[cfg(windows)]
unsafe fn atomic_resize_win(win: &tauri::WebviewWindow, width: f64, height: f64, x: f64, y: f64) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER};
    let Ok(handle) = win.hwnd() else { return };
    let hwnd = handle.0;
    let dpi = windows_sys::Win32::UI::HiDpi::GetDpiForWindow(hwnd) as f64 / 96.0;
    let (pw, ph) = ((width * dpi).round() as i32, (height * dpi).round() as i32);
    let (px, py) = ((x * dpi).round() as i32, (y * dpi).round() as i32);
    SetWindowPos(hwnd, std::ptr::null_mut(), px, py, pw, ph, SWP_NOZORDER | SWP_NOACTIVATE);
}

/// 非模态移动(2026-12-07 Windows 判例):长时间使用后按住标题栏拖不动窗口,
/// 其余输入(输入框、缩放、窗口键)全部正常。tauri 的 drag region 走的是
/// start_dragging → WM_NCLBUTTONDOWN(HTCAPTION),即 DefWindowProc 的模态
/// 移动循环——与 11-09/11-24 那两起 resize 卡死是同一条链路,只是这次没有
/// 全窗卡死,而是那个入口静默失效。resize 侧早就换成逐帧 SetWindowPos,这里
/// 把拖拽也接到同一条非模态路径上:只改位置,不发任何 NC 消息。
#[tauri::command]
pub(crate) async fn move_window_nonmodal(window: tauri::WebviewWindow, x: f64, y: f64) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("invalid window position".into());
    }
    #[cfg(windows)]
    {
        // 等主线程真正执行完 SetWindowPos 再返回：invoke resolve 只代表已入队
        // 时，前端的落点校验会把「主线程还忙、还没搬」误报成拖拽失败。
        let (tx, rx) = tokio::sync::oneshot::channel();
        queue_move(&window, [x, y], Some(tx))?;
        rx.await.map_err(|_| "window move cancelled before flush".to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        window
            .set_position(tauri::LogicalPosition::new(x, y))
            .map_err(|e| e.to_string())
    }
}

/// 待落地的窗口位置(每窗最多一份),与 resize 队列同构:主线程不排水时逐帧
/// 投递只会在它前面越积越深。waiters 是等这次 flush 完成后才 resolve 的
/// invoke 确认通道(多个请求合并到同一窗时一起放行)。
#[cfg(windows)]
pub(crate) struct PendingMove {
    label: String,
    window: tauri::WebviewWindow,
    position: [f64; 2],
    waiters: Vec<tokio::sync::oneshot::Sender<()>>,
}

#[cfg(windows)]
pub(crate) static PENDING_MOVES: StdMutex<Vec<PendingMove>> = StdMutex::new(Vec::new());
#[cfg(windows)]
pub(crate) static MOVE_FLUSH_SCHEDULED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
pub(crate) fn queue_move(
    window: &tauri::WebviewWindow,
    position: [f64; 2],
    waiter: Option<tokio::sync::oneshot::Sender<()>>,
) -> Result<(), String> {
    let label = window.label().to_string();
    {
        let mut pending = PENDING_MOVES.lock().unwrap_or_else(|e| e.into_inner());
        match pending.iter_mut().find(|slot| slot.label == label) {
            Some(slot) => {
                slot.position = position;
                if let Some(waiter) = waiter {
                    slot.waiters.push(waiter);
                }
            }
            None => pending.push(PendingMove {
                label,
                window: window.clone(),
                position,
                waiters: waiter.into_iter().collect(),
            }),
        }
    }
    if MOVE_FLUSH_SCHEDULED.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    let app = window.app_handle().clone();
    if let Err(err) = app.run_on_main_thread(flush_pending_moves) {
        MOVE_FLUSH_SCHEDULED.store(false, Ordering::Release);
        // 调度失败时排空队列并放行等待者,否则 invoke 会永远挂在确认通道上。
        let drained = {
            let mut pending = PENDING_MOVES.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *pending)
        };
        for slot in drained {
            for waiter in slot.waiters {
                let _ = waiter.send(());
            }
        }
        return Err(format!("schedule window move failed: {err}"));
    }
    Ok(())
}

/// 非模态拖动失败台账的节流时间戳。拖动时 SetWindowPos 每帧一次,失败是
/// 持续状态而不是每帧一个新事故——5s 内只留一条,否则台账会被刷没。
#[cfg(windows)]
pub(crate) static MOVE_LOG_LAST_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 落一行 `kind:"window_drag"` 到四源错误台账(~/.pure/gui_errors.log)。
/// 真机判例(2026-12-07):Windows 长时间使用后标题栏拖不动,而前端 invoke
/// 一切正常——只有 Rust 侧看得到 SetWindowPos 到底成没成。永不 panic。
#[cfg(windows)]
pub(crate) fn record_move_log(message: &str) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let last = MOVE_LOG_LAST_MS.load(Ordering::Acquire);
    if now.saturating_sub(last) < 5_000 {
        return;
    }
    MOVE_LOG_LAST_MS.store(now, Ordering::Release);
    let line = serde_json::json!({
        "ts": now,
        "source": "rust",
        "kind": "window_drag",
        "message": message,
    })
    .to_string();
    let path = format!("{}/.pure/gui_errors.log", pure_home_dir());
    append_error_log_line(&line, &path);
}

/// 主线程侧:一轮把队列排空,每个窗口最多一次 SetWindowPos。
#[cfg(windows)]
pub(crate) fn flush_pending_moves() {
    loop {
        let next = {
            let mut pending = PENDING_MOVES.lock().unwrap_or_else(|e| e.into_inner());
            if pending.is_empty() { None } else { Some(pending.remove(0)) }
        };
        let Some(mut slot) = next else {
            MOVE_FLUSH_SCHEDULED.store(false, Ordering::Release);
            let idle = {
                let pending = PENDING_MOVES.lock().unwrap_or_else(|e| e.into_inner());
                pending.is_empty()
            };
            if idle || MOVE_FLUSH_SCHEDULED.swap(true, Ordering::AcqRel) {
                break;
            }
            continue;
        };
        let (position, extra_waiters) = {
            let mut pending = PENDING_MOVES.lock().unwrap_or_else(|e| e.into_inner());
            match pending.iter().position(|item| item.label == slot.label) {
                Some(i) => {
                    let newer = pending.remove(i);
                    (newer.position, newer.waiters)
                }
                None => (slot.position, Vec::new()),
            }
        };
        slot.waiters.extend(extra_waiters);
        unsafe { move_win(&slot.window, position[0], position[1]) };
        // SetWindowPos 已执行,放行等待确认的 invoke:前端据此才判定「已落位」。
        for waiter in slot.waiters {
            let _ = waiter.send(());
        }
    }
}

#[cfg(windows)]
unsafe fn move_win(win: &tauri::WebviewWindow, x: f64, y: f64) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    };
    let Ok(handle) = win.hwnd() else {
        record_move_log("non-modal move skipped: window handle unavailable");
        return;
    };
    let hwnd = handle.0;
    let dpi = windows_sys::Win32::UI::HiDpi::GetDpiForWindow(hwnd) as f64 / 96.0;
    let (px, py) = ((x * dpi).round() as i32, (y * dpi).round() as i32);
    let moved = SetWindowPos(
        hwnd,
        std::ptr::null_mut(),
        px,
        py,
        0,
        0,
        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
    );
    if moved == 0 {
        record_move_log(&format!(
            "non-modal move failed: SetWindowPos({:.0},{:.0}) -> ({px},{py}) dpi={dpi:.2}: {}",
            x,
            y,
            std::io::Error::last_os_error()
        ));
    }
}

/// 前端 pointerdown 的预先断粮信号:比第一帧几何 invoke 更早(几何要先过
/// 3 次只读 IPC + 越阈值 move),按下瞬间就拉长 delta 闸,消掉 in-flight
/// 批次撞链。active=false 不清零——hold 窗口按最后活动时间自然过期,松手
/// 后的积压消化期继续被盖住。
#[tauri::command]
pub(crate) fn set_resize_drag_active(active: bool) {
    if active {
        LAST_RESIZE_ARM_AT_MS.store(unix_millis(), Ordering::Relaxed);
    }
}
