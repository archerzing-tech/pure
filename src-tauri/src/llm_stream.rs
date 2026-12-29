// src-tauri/src/llm_stream.rs
// 从 lib.rs 按域拆出（P4-1）：LLM 流式传输/重试/Anthropic 适配/图像生成。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  LLM Transport (reqwest HTTP/2 SSE → Channel)
// ═══════════════════════════════════════════════════════════════════════════════

#[derive(Deserialize)]
pub(crate) struct ChatStreamArgs {
    messages: Vec<serde_json::Value>,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    protocol: String,
    #[serde(default)]
    tools: Vec<serde_json::Value>,
    model: String,
    #[serde(default, rename = "apiKey")]
    api_key: String,
    #[serde(default, rename = "baseUrl")]
    base_url: String,
    #[serde(default, rename = "secretKey")]
    secret_key: String,
    /// Built-in providers keep their key in `llm.apiKey.<id>`; a setup whose
    /// key predates that layout still lives in the shared `llm.apiKey` slot.
    /// Sending the keyless request instead turns every turn into a 401 that
    /// the GUI reports as a generic stop, so the caller opts into the legacy
    /// fallback (custom/keyless endpoints leave it off).
    #[serde(default, rename = "allowLegacyKeyFallback")]
    allow_legacy_key_fallback: Option<bool>,
    #[serde(default, rename = "extraBody")]
    extra_body: Option<serde_json::Value>,
    #[serde(default, rename = "maxTokens")]
    max_tokens_override: Option<u32>,
    /// Anthropic 扩展思考预算（仅 claude-3.7/4 系）。Rust 负责满足
    /// `max_tokens > budget_tokens` 的硬约束；0/缺省 = 不开启。
    #[serde(default, rename = "thinkingBudget")]
    thinking_budget: Option<u32>,
    #[serde(default)]
    temperature: Option<f64>,
    #[serde(default, rename = "requestId")]
    request_id: String,
    /// P1-c：崩溃打捞用的会话 id。Some 时把本回合的文本增量追加到
    /// ~/.pure/sessions/<id>/turn.journal.jsonl；正常恢复不读它。
    #[serde(default, rename = "journalSessionId")]
    journal_session_id: Option<String>,
    #[serde(default, rename = "proxyUrl")]
    proxy_url: String,
    /// One-shot alternate route for the request-level fallback: "" = direct,
    /// a URL = that proxy. Absent = no fallback. Only sent when a primary
    /// proxy exists (netRouteProxyPair semantics on the TS side).
    #[serde(default, rename = "fallbackProxyUrl")]
    fallback_proxy_url: Option<String>,
    #[serde(default, rename = "proxyBypassProviders")]
    proxy_bypass_providers: Vec<String>,
}

pub(crate) fn proxy_matches(value: &str, patterns: &[String]) -> bool {
    let value = value.trim().to_ascii_lowercase();
    !value.is_empty() && patterns.iter().any(|pattern| {
        let pattern = pattern.trim().to_ascii_lowercase();
        !pattern.is_empty() && (pattern == value || value.contains(&pattern))
    })
}

pub(crate) fn llm_proxy_url(args: &ChatStreamArgs) -> Option<&str> {
    if args.proxy_url.trim().is_empty()
        || proxy_matches(&args.provider, &args.proxy_bypass_providers)
    {
        None
    } else {
        Some(args.proxy_url.trim())
    }
}

/// Resolve the one-shot fallback route for a chat request: None = no
/// fallback; Some("") = direct; Some(url) = that proxy. The TS side only
/// ever sends the OPPOSITE of the primary route (netRouteProxyPair), so a
/// mis-classified host or a system proxy that died mid-session self-heals on
/// the same turn instead of erroring until the user intervenes.
pub(crate) fn llm_fallback_proxy_url(args: &ChatStreamArgs) -> Option<String> {
    if proxy_matches(&args.provider, &args.proxy_bypass_providers) {
        return None;
    }
    let spec = args.fallback_proxy_url.as_deref()?.trim().to_string();
    Some(spec)
}

/// Which route a proxy spec represents: None/"" = direct, a URL = proxy.
/// Reporting only — mirrors effective_proxy_url's empty-is-direct handling so
/// the WebView's learning records the route that ACTUALLY served the turn.
pub(crate) fn route_of(proxy_spec: Option<&str>) -> &'static str {
    match proxy_spec {
        Some(spec) if !spec.trim().is_empty() => "proxy",
        _ => "direct",
    }
}

// Tool-call argument delta emit throttle (ms): forwarding the FULL accumulated
// buffer on every token would be O(n²) over the channel for a giant argument
// (write_file `content`, a whole HTML file). ~10 emits/s keeps the GUI's tool
// row live while bounding the payload volume to a few hundred KB total. The
// UI-side parse throttle (TOOL_CALL_REFRESH_MS, src/ui/chat.ts) sits at 120ms
// on top of this, so the WebView only re-parses roughly every other event.
pub(crate) const TOOL_CALL_EMIT_MS: u128 = 100;

// Past this many accumulated argument bytes the preview switches to the slow
// lane: 1 emit/s (see forward_tool_call_delta).
pub(crate) const TOOL_CALL_EMIT_CAP_BYTES: usize = 64 * 1024;
pub(crate) const TOOL_CALL_EMIT_MS_SLOW: u128 = 1000;

// The preview payload cap in BOTH lanes (char-boundary-safe head cut). The
// tool row only shows name + a partial-content probe, so 8KB of head is
// plenty; the fast lane previously forwarded the FULL accumulated buffer (up
// to 64KB) ten times a second — 640KB/s of main-thread ExecuteScript volume
// during a giant-argument generation, a real contributor to the 2026-11-09
// Windows UI-thread saturation.
pub(crate) const TOOL_CALL_EMIT_PREVIEW_BYTES: usize = 8 * 1024;

/// Char-boundary-safe head truncation (locked by a unit test with multi-byte
/// UTF-8: a cut mid-character would corrupt the JSON string).
pub(crate) fn char_boundary_truncate(s: &str, cap: usize) -> &str {
    let mut end = cap.min(s.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Batch window for streamed answer/reasoning tokens (see the chat_stream
/// loop): one message per ~50ms or 16KB instead of one message PER TOKEN.
/// Every Channel message is a main-thread ExecuteScript on WebView2; a giant
/// write_file `content` streams hundreds of tokens per second for minutes,
/// and per-token forwarding stacked on top of parallel command-output floods
/// saturated the Windows UI thread into the 2026-11-09 freeze class.
pub(crate) const DELTA_FLUSH_MS: u128 = 50;
/// 活跃 delta 流计数（chat_stream 入口 +1 / RAII 出口 -1）。多窗口并发
/// 对话时转发闸按流数自适应拉长——宿主主线程是所有窗口 ExecuteScript 的
/// 串行瓶颈，转发总量必须守恒（2026-11-27 双窗口判例：两窗口各 50ms 批
/// = 40 条/秒跨进程注入，主线程饱和，save_session 排队 10s+ 超时）。
pub(crate) static ACTIVE_DELTA_STREAMS: AtomicUsize = AtomicUsize::new(0);
pub(crate) struct DeltaStreamGuard;
impl Drop for DeltaStreamGuard {
    fn drop(&mut self) {
        ACTIVE_DELTA_STREAMS.fetch_sub(1, Ordering::Relaxed);
    }
}
pub(crate) const DELTA_FLUSH_BYTES: usize = 16 * 1024;

/// Delta batch message shape (locked by a unit test): type is "delta" for
/// answer text (kind 1) and "reasoning" for thinking text (kind 2).
pub(crate) fn delta_batch_message(kind: u8, buf: &str) -> serde_json::Value {
    serde_json::json!({
        "type": if kind == 2 { "reasoning" } else { "delta" },
        "content": buf,
    })
}

/// Flush a pending delta batch (if any). Returns Ok(true) when a message went
/// out, Err("cancelled") when the WebView is gone. `kind`/`buf`/`flushed_at`
/// are the loop-local batch state.
/// P1-c — 回合 journal：只用于崩溃打捞，不参与正常恢复。
///
/// 为什么挂在 Rust 而不是 WebView：P0-4 实测主线程冻结时 `save_session` 的
/// 请求要等解冻才到达 Rust（丢写）。journal 必须在 delta 抵达 Rust 的同一侧
/// 落盘，才能在主线程卡住时保住已经生成的内容。
///
/// 每次 open 截断：一个会话同一时刻只跑一个回合，旧内容没有保留价值；
/// 8MB 上限防止异常长的回合把盘写爆。
pub(crate) const TURN_JOURNAL_MAX_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) struct TurnJournal {
    file: std::fs::File,
    written: u64,
    /// 一次 chat_stream 调用一个 id：一个回合可能有多个工具轮，journal
    /// 追加而不是截断，打捞时按 stream 分组取最后一段。
    stream: String,
}

impl TurnJournal {
    fn open(session_id: &str, request_id: &str) -> Option<Self> {
        if validate_session_id(session_id).is_err() {
            return None;
        }
        let dir = sessions_dir().join(session_id);
        std::fs::create_dir_all(&dir).ok()?;
        Self::open_at(dir.join("turn.journal.jsonl"), request_id)
    }

    fn open_at(path: std::path::PathBuf, request_id: &str) -> Option<Self> {
        let existing = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        // 超上限才截断；平时追加，保住同一回合前面工具轮已生成的文本。
        let file = if existing > TURN_JOURNAL_MAX_BYTES {
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&path)
                .ok()?
        } else {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .ok()?
        };
        Some(Self {
            file,
            written: if existing > TURN_JOURNAL_MAX_BYTES { 0 } else { existing },
            stream: request_id.to_string(),
        })
    }

    fn append(&mut self, kind: &str, text: &str) {
        if text.is_empty() || self.written >= TURN_JOURNAL_MAX_BYTES {
            return;
        }
        let line = serde_json::json!({
            "ts": unix_millis(),
            "stream": self.stream,
            "kind": kind,
            "text": text,
        })
        .to_string();
        use std::io::Write;
        if writeln!(self.file, "{}", line).is_ok() {
            self.written += line.len() as u64 + 1;
        }
    }
}

#[cfg(test)]
mod turn_journal_tests {
    use super::*;

    #[test]
    fn appends_one_jsonl_line_per_non_empty_delta() {
        let path = std::env::temp_dir().join(format!(
            "pure-turn-journal-{}-{}.jsonl",
            std::process::id(),
            unix_millis()
        ));
        let _ = std::fs::remove_file(&path);
        let mut journal = TurnJournal::open_at(path.clone(), "req-1").expect("journal open");
        journal.append("content", "hello");
        journal.append("content", "");
        journal.append("reasoning", "think");
        let raw = std::fs::read_to_string(&path).expect("journal read");
        assert_eq!(raw.lines().count(), 2, "empty delta must not write a line");
        assert!(raw.contains("\"stream\":\"req-1\""));
        assert!(raw.contains("\"text\":\"hello\""));
        assert!(raw.contains("\"kind\":\"reasoning\""));
        let _ = std::fs::remove_file(&path);
    }
}

pub(crate) fn flush_delta_batch(
    on_chunk: &Channel<String>,
    kind: &mut u8,
    buf: &mut String,
    flushed_at: &mut Instant,
) -> Result<bool, String> {
    if buf.is_empty() {
        return Ok(false);
    }
    let msg = delta_batch_message(*kind, buf);
    *kind = 0;
    buf.clear();
    *flushed_at = Instant::now();
    on_chunk.send(msg.to_string()).map(|_| true).map_err(|_| "cancelled".to_string())
}

/// True when a pending delta batch is due for the wire (size cap or time
/// gate). Checked where tokens arrive; between chunks the batch just waits —
/// flush happens at the next arrival, the next non-delta send, or stream exit.
pub(crate) fn delta_batch_due(buf: &str, flushed_at: &Instant, time_gate_ms: u128, byte_gate: usize) -> bool {
    !buf.is_empty()
        && (buf.len() >= byte_gate || flushed_at.elapsed().as_millis() >= time_gate_ms)
}

/// Forward the accumulated tool-call arguments buffer to the GUI as a
/// `tool_call_delta` preview. Returns Ok(true) when an event went out, Ok(false)
/// when the throttle gate skipped it, Err("cancelled") when the WebView is gone.
///
/// Why throttled + truncated: a multi-MB write_file `content` previously went
/// out IN FULL on every token — O(n²) over an IPC channel whose WebView2 end
/// (per tauri's own ipc/channel.rs) is the slowest in the fleet — and on
/// Windows that flood saturated the renderer and the main thread into a full
/// window freeze: no input, and the CloseRequested handler never ran, so the
/// window could not even be closed. The GUI's tool row only needs a live
/// preview: its strict parse fails on the cut JSON and its fault-tolerant
/// probe shows path + partial content instead; the engine's real tool calls
/// arrive via the command's return value, never through this preview.
pub(crate) fn forward_tool_call_delta(
    on_chunk: &Channel<String>,
    index: u32,
    name: &str,
    arguments: &str,
    last_emit: &mut Instant,
) -> Result<bool, String> {
    let slow = arguments.len() > TOOL_CALL_EMIT_CAP_BYTES;
    let gate = if slow { TOOL_CALL_EMIT_MS_SLOW } else { TOOL_CALL_EMIT_MS };
    // 拖动 hold 期直接 skip:预览是纯锦上添花(GUI 的 tool row 只需要活预览,
    // 工具调用本体走命令返回值,见下),不值得为它把渲染管线叫醒——残余微卡
    // 的候选源之一(2026-11-25)。skip 时刷新 last_emit,窗口外不瞬间连发。
    if resize_feed_holding() {
        *last_emit = Instant::now();
        return Ok(false);
    }
    if last_emit.elapsed().as_millis() < gate {
        return Ok(false);
    }
    *last_emit = Instant::now();
    let chunk = serde_json::json!({
        "type": "tool_call_delta",
        "index": index,
        "name": name,
        "arguments": char_boundary_truncate(arguments, TOOL_CALL_EMIT_PREVIEW_BYTES),
    });
    on_chunk
        .send(chunk.to_string())
        .map(|_| true)
        .map_err(|_| "cancelled".to_string())
}

pub(crate) const COMMAND_STREAM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

// ── execute_command 超时参数化（电脑端操作能力 P1，2026-11-08）──
// 默认 120s（对齐 CC 的 Bash 默认），模型可传 timeout_ms 放宽到 600s 上限；
// COMMAND_STREAM_TIMEOUT（30s）保留给 run_argv 等内部原语不动。
pub(crate) const COMMAND_TIMEOUT_DEFAULT_MS: u64 = 120_000;
pub(crate) const COMMAND_TIMEOUT_MAX_MS: u64 = 600_000;

pub(crate) fn command_timeout(timeout_ms: Option<u64>) -> std::time::Duration {
    let ms = timeout_ms.unwrap_or(COMMAND_TIMEOUT_DEFAULT_MS).clamp(1_000, COMMAND_TIMEOUT_MAX_MS);
    std::time::Duration::from_millis(ms)
}

#[cfg(test)]
mod command_timeout_tests {
    use super::*;

    #[test]
    fn defaults_to_120s() {
        assert_eq!(command_timeout(None), std::time::Duration::from_millis(120_000));
    }

    #[test]
    fn clamps_to_bounds() {
        assert_eq!(command_timeout(Some(0)), std::time::Duration::from_millis(1_000));
        assert_eq!(command_timeout(Some(500)), std::time::Duration::from_millis(1_000));
        assert_eq!(command_timeout(Some(999_999_999)), std::time::Duration::from_millis(600_000));
        assert_eq!(command_timeout(Some(45_000)), std::time::Duration::from_millis(45_000));
    }

    #[test]
    fn expands_home_prefix_or_passes_through() {
        // HOME is process-global: save/restore or concurrent test threads
        // (sandbox's write_profile_file reads HOME) see our fake value.
        // 这里同时持 test_home_lock，且用平台本地的绝对 home：`/Users/tester`
        // 在 Windows 上既不是绝对路径、又会顺着 HOME 泄给并发用例（gateway
        // 候选表要求绝对路径，2026-11-28 Windows 实测连着红）。
        let _guard = test_home_lock().lock().unwrap();
        let saved = std::env::var_os("HOME");
        let home = std::env::temp_dir().join("pure-home-probe");
        std::env::set_var("HOME", &home);
        assert_eq!(expand_home_dir("~/work"), home.join("work").to_string_lossy());
        assert_eq!(expand_home_dir("/abs/path"), "/abs/path");
        assert_eq!(expand_home_dir("rel"), "rel");
        match saved {
            Some(v) => std::env::set_var("HOME", v),
            None => std::env::remove_var("HOME"),
        }
    }
}

#[cfg(test)]
mod read_image_file_tests {
    use super::*;

    #[tokio::test]
    async fn reads_a_small_png_as_base64() {
        let dir = std::env::temp_dir().join(format!("pure-readimg-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        // 1x1 透明 PNG 的最小字节序列
        let png: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        let file = dir.join("pixel.png");
        fs::write(&file, png).unwrap();
        let out = read_image_file(dir.to_string_lossy().into_owned(), "pixel.png".into()).await.unwrap();
        assert_eq!(out["mimeType"], "image/png");
        assert_eq!(out["sizeBytes"], png.len() as u64);
        let b64 = out["base64"].as_str().unwrap();
        use base64::Engine as _;
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(b64).unwrap(), png);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rejects_unsupported_extensions_and_oversize_files() {
        // 扩展名不再决定能否当图片读：签名判定才是契约（下载失败的错误页常被存成
        // .png 喂给视觉端点）。给一份非图片字节，断言拿到的是签名不匹配而不是
        // 早已删除的「unsupported image extension」文案。
        let dir = std::env::temp_dir().join(format!("pure-readimg-bad-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let text = dir.join("notes.txt");
        fs::write(&text, b"not an image, just text").unwrap();
        let err = read_image_file(dir.to_string_lossy().into_owned(), "notes.txt".into()).await.unwrap_err();
        assert!(err.contains("签名不匹配") || err.contains("不是可解码的图片"), "{err}");
        let _ = fs::remove_dir_all(&dir);

        let dir = std::env::temp_dir().join(format!("pure-readimg-big-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let big = dir.join("huge.png");
        fs::write(&big, vec![0u8; 5 * 1024 * 1024 + 1]).unwrap();
        let err = read_image_file(dir.to_string_lossy().into_owned(), "huge.png".into()).await.unwrap_err();
        assert!(err.contains("5MB"));
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod error_log_tests {
    use super::*;

    #[test]
    fn appends_lines_and_rotates_oversized_log_to_old() {
        let dir = std::env::temp_dir().join(format!("pure-errlog-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("errors.log");
        let path_str = path.to_string_lossy().into_owned();
        // 阈值参数化:用小阈值验证「超限→整文件让位 .old、新行进新文件」。
        append_error_log_line_at("first line", &path_str, 16);
        append_error_log_line_at("second line", &path_str, 16);
        assert_eq!(fs::read_to_string(&path).unwrap(), "first line\nsecond line\n");
        // 23 字节 > 16:整文件让位,新文件只有新行。
        append_error_log_line_at("overflow", &path_str, 16);
        let old = dir.join("errors.log.old");
        assert_eq!(fs::read_to_string(&old).unwrap(), "first line\nsecond line\n");
        assert_eq!(fs::read_to_string(&path).unwrap(), "overflow\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn appends_into_missing_dir_without_panicking() {
        let dir = std::env::temp_dir().join(format!("pure-errlog2-{}", std::process::id()));
        let path = dir.join("errors.log");
        let path_str = path.to_string_lossy().into_owned();
        // 目录不存在时 append 自建(create(true)),不 panic 不报错。
        append_error_log_line_at("bootstrapped", &path_str, 1_000_000);
        assert!(path.exists());
        assert!(!dir.join("errors.log.old").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncates_error_fields_by_chars_not_bytes() {
        // 4000 个 CJK 字符 = 12000 字节:按字节截会切出坏 UTF-8,按字符截保留完整。
        let long = "界".repeat(5000);
        let clipped = truncate_error_field(&long);
        assert_eq!(clipped.chars().count(), ERROR_LOG_FIELD_CAP_CHARS);
        assert_eq!(clipped, "界".repeat(ERROR_LOG_FIELD_CAP_CHARS));
    }
}

/// `~/…` 前缀展开到用户 home（cwd 参数用）。无 HOME 环境变量时原样返回。
pub(crate) fn expand_home_dir(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            return std::path::Path::new(&home).join(rest).to_string_lossy().into_owned();
        }
    }
    path.to_string()
}

/// 通用进程探活的 command 薄壳（task_list 配套：GUI WebView 里没有 process
/// 对象，逐 pid 探活经此）。语义与 gateway_pid_alive 同源（unix kill(0)+EPERM
/// 算活 / windows OpenProcess+GetExitCodeProcess）。async 只是为了让 IPC 不必
/// 占主线程——探活本身在两个平台都是系统调用级开销。
#[tauri::command]
pub(crate) async fn process_alive(pid: i64) -> bool {
    pid > 0 && gateway_pid_alive(pid)
}

/// 停掉一个进程（task_kill 配套）。组杀（kill_process_group：unix 负 pgid /
/// windows taskkill /T /F）——background 的 wrapper 里可能带孙进程（dev
/// server），单杀 wrapper 会留孤儿。进程本来就不在时两边内部都按成功收账
/// （kill_process_group 的 ESRCH / code-128 分支）——「确保它死」语义达成。
/// 必须 async + run_blocking：taskkill 在深进程树上要等几秒，同步 command
/// 会把这几秒原样算在 UI 主线程头上（关窗口/拖窗口全部排队）。
#[tauri::command]
pub(crate) async fn kill_process(pid: i64) -> Result<bool, String> {
    if pid <= 0 || pid > i32::MAX as i64 {
        return Ok(false);
    }
    run_blocking(move || {
        kill_process_group(pid as i32)
            .map(|_| true)
            .map_err(|e| format!("kill_process: {}", e))
    })
    .await
}

/// 把工具输出超量的全文落进系统临时目录（GUI 侧 spill 通道——WebView 没有
/// node:fs；CLI 侧直接 writeFileSync）。name 限定安全字符防路径穿越，返回
/// 落盘绝对路径。
#[tauri::command]
pub(crate) async fn write_temp_file(name: String, content: String) -> Result<String, String> {
    run_blocking(move || {
        if name.is_empty()
            || name.len() > 120
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
        {
            return Err("write_temp_file: name must be 1-120 chars of [A-Za-z0-9._-]".into());
        }
        let path = std::env::temp_dir().join(name);
        fs::write(&path, content.as_bytes()).map_err(|e| format!("write_temp_file: {}", e))?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

/// 读一张本机图片为 base64（read_file 图片视觉输入的 GUI 通道——WebView 没
/// 有 node:fs）。扩展名→MIME 表与 shared/imageFiles.ts 单源对齐，改要同步。
/// 视觉输入直接进模型上下文（base64 膨胀 4/3），上限 5MB 比文本的 64MB 严。
#[tauri::command]
pub(crate) async fn read_image_file(workspace: String, path: String) -> Result<serde_json::Value, String> {
    run_blocking(move || {
        const IMAGE_READ_MAX_BYTES: u64 = 5 * 1024 * 1024;
        let full = resolve(&workspace, &path)?;
        let meta = fs::metadata(&full).map_err(|e| format!("read_image_file: {}", e))?;
        if !meta.is_file() {
            return Err(format!("read_image_file: not a file: {}", path));
        }
        if meta.len() > IMAGE_READ_MAX_BYTES {
            return Err(format!(
                "read_image_file: 图片 {}MB 超过视觉读取上限 5MB。先用 execute_command 压缩再读（macOS sips -Z 1600）。", meta.len() / 1024 / 1024
            ));
        }
        let bytes = fs::read(&full).map_err(|e| format!("read_image_file: {}", e))?;
        // 扩展名只说明「打算读成图片」，内容由签名判定（2026-11-23 大屏 A/B）：
        // 下载失败的错误页常被存成 .png，把这种字节当图片附进请求会被端点以
        // 400 image format 打死整轮。签名不认识就拒绝，让模型改走 read_file
        // 文本路径——错误文本里就写着为什么没下到。
        let mime = detect_image_mime(&bytes).ok_or_else(|| format!(
            "read_image_file: '{}' 的扩展名是图片，但内容不是可解码的图片（签名不匹配；下载失败时错误页常被原样存成图片名）。不要把它当图片发送，用 read_file 读它的文本。",
            path
        ))?;
        use base64::Engine as _;
        Ok(serde_json::json!({
            "base64": base64::engine::general_purpose::STANDARD.encode(&bytes),
            "mimeType": mime,
            "sizeBytes": meta.len(),
            "path": full.to_string_lossy(),
        }))
    })
    .await
}
pub(crate) const COMMAND_TERMINATION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
pub(crate) const COMMAND_PIPE_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

// ── LLM stream cancellation (mirror of the CommandRegistry/kill_command
//    pattern: register a oneshot cancel channel under `requestId`, fire it
//    from cancel_chat_stream on Stop, and select on it in the read loop). ──

/// Register a chat_stream's cancel channel. Split out for testing. Empty ids
/// (legacy callers) skip registration — the stream still runs, uncancellable.
pub(crate) fn register_chat_cancel(
    registry: &ChatStreamRegistry,
    request_id: &str,
) -> tokio::sync::oneshot::Receiver<()> {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    if !request_id.is_empty() {
        if let Ok(mut reg) = registry.lock() {
            reg.insert(request_id.to_string(), tx);
        }
    }
    rx
}

/// Fire a registered stream's cancel channel. Returns whether a live stream
/// was found and signalled (no-op for finished or unknown ids).
pub(crate) fn cancel_chat_stream_inner(registry: &ChatStreamRegistry, request_id: &str) -> bool {
    let tx = match registry.lock() {
        Ok(mut reg) => reg.remove(request_id),
        Err(_) => return false,
    };
    match tx {
        Some(tx) => tx.send(()).is_ok(),
        None => false,
    }
}

/// Removes a chat_stream's registry entry when dropped — on EVERY exit path
/// (normal finish, error, cancel) — so stale ids never accumulate in the map
/// or fire a reused slot.
pub(crate) struct ChatCancelGuard {
    pub(crate) registry: ChatStreamRegistry,
    pub(crate) key: String,
}

impl Drop for ChatCancelGuard {
    fn drop(&mut self) {
        if let Ok(mut reg) = self.registry.lock() {
            reg.remove(&self.key);
        }
    }
}

/// Abort an in-flight chat_stream call (the GUI calls this when the turn is
/// stopped). No-op when the id is unknown — the stream already finished or
/// was never registered.
#[tauri::command]
pub(crate) async fn cancel_chat_stream(
    state: tauri::State<'_, ChatStreamRegistry>,
    request_id: String,
) -> Result<bool, String> {
    Ok(cancel_chat_stream_inner(state.inner(), &request_id))
}

#[cfg(test)]
mod proxy_tests {
    use super::*;

    #[test]
    fn accepts_http_https_and_socks_proxy_schemes() {
        assert!(valid_proxy_url("http://127.0.0.1:7890"));
        assert!(valid_proxy_url("https://proxy.example:8443"));
        assert!(valid_proxy_url("socks5://127.0.0.1:1080"));
        assert!(valid_proxy_url("socks5h://127.0.0.1:1080"));
        assert!(!valid_proxy_url("ftp://127.0.0.1:21"));
    }

    #[test]
    fn injects_the_stored_proxy_password_after_the_username() {
        assert_eq!(
            inject_proxy_password("http://bob@127.0.0.1:7890", Some("p@ss")),
            "http://bob:p%40ss@127.0.0.1:7890/"
        );
        assert_eq!(
            inject_proxy_password("socks5://bob@127.0.0.1:1080", Some("secret")),
            "socks5://bob:secret@127.0.0.1:1080"
        );
    }

    #[test]
    fn leaves_the_proxy_url_untouched_without_username_or_password() {
        assert_eq!(
            inject_proxy_password("http://127.0.0.1:7890", Some("secret")),
            "http://127.0.0.1:7890"
        );
        assert_eq!(
            inject_proxy_password("http://bob@127.0.0.1:7890", None),
            "http://bob@127.0.0.1:7890"
        );
        assert_eq!(
            inject_proxy_password("http://bob@127.0.0.1:7890", Some("")),
            "http://bob@127.0.0.1:7890"
        );
        assert_eq!(
            inject_proxy_password("http://bob:old@127.0.0.1:7890", Some("new")),
            "http://bob:old@127.0.0.1:7890"
        );
    }

    #[test]
    fn provider_match_bypasses_llm_proxy() {
        let mut args = ChatStreamArgs {
            journal_session_id: None,
            messages: Vec::new(),
            provider: "ollama".to_string(),
            protocol: String::new(),
            tools: Vec::new(),
            model: "qwen2.5-coder:7b".to_string(),
            api_key: String::new(),
            base_url: String::new(),
            secret_key: String::new(),
            allow_legacy_key_fallback: None,
            extra_body: None,
            max_tokens_override: None,
            thinking_budget: None,
            temperature: None,
            request_id: String::new(),
            proxy_url: "socks5://127.0.0.1:1080".to_string(),
            fallback_proxy_url: None,
            proxy_bypass_providers: vec!["ollama".to_string()],
        };
        assert!(llm_proxy_url(&args).is_none());
        args.provider = "qwen".to_string();
        args.proxy_bypass_providers.clear();
        assert_eq!(llm_proxy_url(&args), Some("socks5://127.0.0.1:1080"));
    }

    #[test]
    fn llm_fallback_proxy_url_respects_bypass_and_direct_sentinel() {
        let mut args = ChatStreamArgs {
            journal_session_id: None,
            messages: Vec::new(),
            provider: "qwen".to_string(),
            protocol: String::new(),
            tools: Vec::new(),
            model: "deepseek-v4-flash".to_string(),
            api_key: String::new(),
            base_url: String::new(),
            secret_key: String::new(),
            allow_legacy_key_fallback: None,
            extra_body: None,
            max_tokens_override: None,
            thinking_budget: None,
            temperature: None,
            request_id: String::new(),
            proxy_url: String::new(),
            fallback_proxy_url: Some("".to_string()),
            proxy_bypass_providers: Vec::new(),
        };
        // Empty string = the DIRECT route as fallback, preserved as Some("").
        assert_eq!(llm_fallback_proxy_url(&args), Some(String::new()));
        // A URL fallback passes through trimmed.
        args.fallback_proxy_url = Some("  system://  ".to_string());
        assert_eq!(llm_fallback_proxy_url(&args), Some("system://".to_string()));
        // Absent = no fallback.
        args.fallback_proxy_url = None;
        assert_eq!(llm_fallback_proxy_url(&args), None);
        // Bypassed providers never get a fallback either.
        args.fallback_proxy_url = Some("".to_string());
        args.proxy_bypass_providers = vec!["qwen".to_string()];
        assert_eq!(llm_fallback_proxy_url(&args), None);
    }

    #[test]
    fn route_of_reports_direct_for_empty_or_absent_spec() {
        assert_eq!(route_of(None), "direct");
        assert_eq!(route_of(Some("")), "direct");
        assert_eq!(route_of(Some("   ")), "direct");
        assert_eq!(route_of(Some("system://")), "proxy");
        assert_eq!(route_of(Some("http://127.0.0.1:7890")), "proxy");
    }

    #[test]
    fn splits_proxy_urls_into_scheme_host_port() {
        assert_eq!(
            split_proxy_url("http://127.0.0.1:7890"),
            Some(("http://".into(), "127.0.0.1".into(), "7890".into()))
        );
        assert_eq!(
            split_proxy_url("socks5://proxy.example.com:1080"),
            Some(("socks5://".into(), "proxy.example.com".into(), "1080".into()))
        );
        // Scheme-less shorthand defaults to http.
        assert_eq!(
            split_proxy_url("127.0.0.1:7890"),
            Some(("http://".into(), "127.0.0.1".into(), "7890".into()))
        );
        // Scheme-default port (https:443) is recovered from the raw authority.
        assert_eq!(
            split_proxy_url("https://proxy:443"),
            Some(("https://".into(), "proxy".into(), "443".into()))
        );
        assert_eq!(split_proxy_url("ftp://127.0.0.1:21"), None);
        assert_eq!(split_proxy_url(""), None);
    }

    #[test]
    fn parses_scutil_proxy_output() {
        let http_only = "HTTPEnable : 1\nHTTPPort : 7890\nHTTPProxy : 127.0.0.1\nHTTPSEnable : 0\nSOCKSEnable : 0\n";
        assert_eq!(
            parse_scutil_proxy(http_only),
            Some(("http://".into(), "127.0.0.1".into(), "7890".into()))
        );
        // The HTTPS-traffic proxy is preferred over the HTTP one when both
        // are enabled — but it still maps to an http:// scheme (it is an HTTP
        // CONNECT proxy, not a TLS proxy).
        let https_first = "HTTPSEnable : 1\nHTTPSPort : 7890\nHTTPSProxy : 127.0.0.1\nHTTPEnable : 1\nHTTPPort : 8080\nHTTPProxy : 10.0.0.1\n";
        assert_eq!(
            parse_scutil_proxy(https_first),
            Some(("http://".into(), "127.0.0.1".into(), "7890".into()))
        );
        assert_eq!(parse_scutil_proxy("HTTPEnable : 0\nHTTPSEnable : 0\nSOCKSEnable : 0\n"), None);
    }

    #[test]
    fn parses_windows_proxy_server() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7890"),
            Some(("http://".into(), "127.0.0.1".into(), "7890".into()))
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7890"),
            Some(("http://".into(), "127.0.0.1".into(), "7890".into()))
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:7890"),
            Some(("socks5://".into(), "127.0.0.1".into(), "7890".into()))
        );
        assert_eq!(
            split_host_port("[::1]:7890"),
            ("::1".to_string(), "7890".to_string())
        );
    }

    #[test]
    fn parses_windows_reg_query() {
        let enabled = "\n    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:7890\n";
        assert_eq!(
            parse_windows_reg_query(enabled),
            Some(("http://".into(), "127.0.0.1".into(), "7890".into()))
        );
        let disabled = "\n    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7890\n";
        assert_eq!(parse_windows_reg_query(disabled), None);
    }
}

#[cfg(test)]
mod chat_cancel_tests {
    use super::*;

    #[tokio::test]
    async fn register_then_cancel_resolves_the_receiver_and_cleans_up() {
        let reg = ChatStreamRegistry::new(StdMutex::new(BTreeMap::new()));
        let rx = register_chat_cancel(&reg, "req-1");
        assert!(reg.lock().unwrap().contains_key("req-1"));
        assert!(
            cancel_chat_stream_inner(&reg, "req-1"),
            "a live stream must be cancellable"
        );
        assert!(
            rx.await.is_ok(),
            "cancel must resolve the stream's receiver"
        );
        assert!(
            reg.lock().unwrap().is_empty(),
            "the entry must be removed on cancel"
        );
    }

    #[tokio::test]
    async fn cancel_unknown_id_is_a_noop() {
        let reg = ChatStreamRegistry::new(StdMutex::new(BTreeMap::new()));
        assert!(!cancel_chat_stream_inner(&reg, "missing"));
    }

    #[test]
    fn guard_removes_the_entry_when_dropped() {
        let reg = ChatStreamRegistry::new(StdMutex::new(BTreeMap::new()));
        {
            let _rx = register_chat_cancel(&reg, "req-2");
            assert!(reg.lock().unwrap().contains_key("req-2"));
            let _guard = ChatCancelGuard {
                registry: reg.clone(),
                key: "req-2".to_string(),
            };
        }
        assert!(
            reg.lock().unwrap().is_empty(),
            "dropping the guard must unregister the entry"
        );
    }
}

// LLM streaming timeouts. reqwest's bare `Client::new()` applies NO total or
// read timeout — if the upstream stalls (server-side reasoning queue, flaky
// network, half-open connection) or never sends headers, `send()` /
// `bytes_stream()` block forever and the GUI sits frozen on the thinking
// card. Both bounds below are generous: a long reasoning generation streams
// chunks continuously, so every chunk resets the idle clock; the timeouts
// only fire on genuinely dead connections.
pub(crate) const LLM_REQUEST_TIMEOUT_SECS: u64 = 180;
pub(crate) const LLM_STREAM_IDLE_TIMEOUT_SECS: u64 = 180;

// ── Transient-failure retry (2026 provider convention) ──
// One dropped TCP connection, a brief 429, or a 5xx blip must NOT kill an
// entire agent turn. All mainstream SDKs (OpenAI / Anthropic / Gemini)
// retry transient LLM failures with bounded exponential backoff; here the
// same policy applies at the transport level for chat_stream: 2 retries on
// top of the original attempt, honoring Retry-After when the provider sends
// it. Retries happen ONLY before the response body streams — re-sending the
// POST after a failed send/status is always safe (no duplicate output).
pub(crate) const LLM_RETRY_MAX_ATTEMPTS: u32 = 3; // original + 2 retries
// A successful HTTP response can still fail while its SSE body is being read
// (for example, a proxy closes a chunked response after sending the headers).
// Retry only when no SSE event has reached the WebView; once output has been
// emitted, restarting would duplicate visible text or tool-call deltas.
pub(crate) const LLM_STREAM_RETRY_MAX_ATTEMPTS: u32 = 3; // original + 2 retries
pub(crate) const LLM_RETRY_BASE_MS: u64 = 800;
pub(crate) const LLM_RETRY_MAX_MS: u64 = 12_000;

/// Statuses worth retrying at the transport level. Deterministic client
/// errors (400/401/403/404/422) are never retried — the request itself is
/// wrong. 408/409/425 = the server asked us to slow down; 429/5xx = classic
/// transient.
pub(crate) fn retryable_status(code: u16) -> bool {
    code == 408 || code == 409 || code == 425 || code == 429
        || (500..=599).contains(&code)
}

/// Parse a raw `retry-after` header value (seconds; HTTP-date is rare from LLM
/// APIs). Bounded so a huge value cannot stall the turn forever.
pub(crate) fn parse_retry_after_secs(raw: &str) -> Option<std::time::Duration> {
    let secs: u64 = raw.trim().parse().ok()?;
    Some(std::time::Duration::from_secs(secs.min(15)))
}

/// Read `retry-after` from a response and bound it.
pub(crate) fn parse_retry_after(resp: &reqwest::Response) -> Option<std::time::Duration> {
    let raw = resp.headers().get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    parse_retry_after_secs(raw)
}

/// Full-jitter-ish backoff: min(base * 2^(attempt-1), max) plus a small
/// deterministic jitter so N concurrent clients don't all wake at once.
/// Without jitter, every client that hit the rate limit retries in sync and
/// keeps hammering the provider (the classic 429 thundering herd).
/// Compute the delay before retry attempt `attempt` (1-based). Full-jitter-ish:
/// min(base * 2^(attempt-1), max) plus a small deterministic jitter so N
/// concurrent clients don't all wake at once (the 429 thundering herd).
pub(crate) fn should_retry_stream_failure(emitted_output: bool, attempt: u32) -> bool {
    !emitted_output && attempt < LLM_STREAM_RETRY_MAX_ATTEMPTS
}

pub(crate) fn sleep_backoff(attempt: u32, retry_after: Option<std::time::Duration>) -> std::time::Duration {
    let jitter = {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos() as u64)
            .unwrap_or(0);
        nanos % 250
    };
    let base = if let Some(ra) = retry_after {
        ra.as_millis() as u64
    } else {
        let shift = (attempt - 1).min(8) as u32;
        (LLM_RETRY_BASE_MS << shift).min(LLM_RETRY_MAX_MS)
    };
    std::time::Duration::from_millis(base.saturating_add(jitter).min(15_000))
}

/// One line of the SSE stream, classified. Split out so the `[DONE]`
/// termination contract is unit-testable: `[DONE]` must terminate the READ
/// loop (not just the current line batch) — a connection the server keeps
/// open after the terminal frame would otherwise block the outer
/// `stream.next()` forever.
pub(crate) enum SseLine {
    NotData,
    Done,
    Data(serde_json::Value),
}

pub(crate) fn classify_sse_line(line: &str) -> SseLine {
    if !line.starts_with("data: ") {
        return SseLine::NotData;
    }
    let data = line[6..].trim();
    if data == "[DONE]" {
        return SseLine::Done;
    }
    match serde_json::from_str(data) {
        Ok(v) => SseLine::Data(v),
        Err(_) => SseLine::NotData,
    }
}

/// Pull one complete SSE line from a byte buffer without decoding partial
/// network chunks. UTF-8 characters may straddle reqwest byte chunks; decoding
/// each chunk independently turns those boundaries into U+FFFD replacement
/// characters before the JSON parser ever sees them.
pub(crate) fn take_sse_line(buffer: &mut Vec<u8>) -> Option<String> {
    let line_end = buffer.iter().position(|byte| *byte == b'\n')?;
    let line_bytes: Vec<u8> = buffer.drain(..=line_end).collect();
    Some(String::from_utf8_lossy(&line_bytes[..line_bytes.len() - 1]).into_owned())
}

#[cfg(test)]
mod chat_stream_tests {
    use super::*;

    #[test]
    fn sse_done_terminates_the_read_loop() {
        // [DONE] — with and without surrounding whitespace — is the terminal
        // frame. The caller MUST break the outer read loop on it (labeled
        // break), never fall back into stream.next().
        assert!(matches!(classify_sse_line("data: [DONE]"), SseLine::Done));
        assert!(matches!(
            classify_sse_line("data:  [DONE]  "),
            SseLine::Done
        ));
    }

    #[test]
    fn sse_data_lines_parse_to_json() {
        match classify_sse_line(r#"data: {"choices":[{"delta":{"content":"hi"}}]}"#) {
            SseLine::Data(v) => assert_eq!(v["choices"][0]["delta"]["content"], "hi"),
            _ => panic!("expected Data"),
        }
    }

    #[test]
    fn sse_non_data_and_garbage_lines_are_ignored() {
        // Keep-alive comments, non-`data:` events, and malformed JSON all
        // fall through (old behavior: `continue` the line loop).
        assert!(matches!(
            classify_sse_line(": keep-alive"),
            SseLine::NotData
        ));
        assert!(matches!(
            classify_sse_line("event: message"),
            SseLine::NotData
        ));
        assert!(matches!(classify_sse_line(""), SseLine::NotData));
        assert!(matches!(
            classify_sse_line("data: not json {"),
            SseLine::NotData
        ));
    }

    #[test]
    fn sse_utf8_survives_network_chunk_boundaries() {
        let payload = "data: {\"choices\":[{\"delta\":{\"content\":\"西安天气\"}}]}\n";
        let mut buffer = Vec::new();
        let mut lines = Vec::new();
        for byte in payload.as_bytes() {
            buffer.push(*byte);
            if let Some(line) = take_sse_line(&mut buffer) {
                lines.push(line);
            }
        }

        assert_eq!(lines.len(), 1);
        match classify_sse_line(&lines[0]) {
            SseLine::Data(value) => {
                assert_eq!(value["choices"][0]["delta"]["content"], "西安天气");
                assert!(!lines[0].contains('\u{FFFD}'));
            }
            _ => panic!("expected UTF-8 SSE data"),
        }
    }

    #[test]
    fn sse_line_buffer_keeps_incomplete_bytes_until_newline() {
        let mut buffer = "data: 西".as_bytes().to_vec();
        assert!(take_sse_line(&mut buffer).is_none());
        buffer.extend_from_slice("安\n".as_bytes());
        assert_eq!(take_sse_line(&mut buffer).as_deref(), Some("data: 西安"));
        assert!(buffer.is_empty());
    }

    #[test]
    fn sse_line_buffer_handles_crlf_empty_and_malformed_lines() {
        let mut buffer = b"data: {\"ok\":true}\r\n\n".to_vec();
        assert_eq!(
            take_sse_line(&mut buffer).as_deref(),
            Some("data: {\"ok\":true}\r")
        );
        assert_eq!(take_sse_line(&mut buffer).as_deref(), Some(""));
        assert!(buffer.is_empty());

        let mut malformed = b"data: ".to_vec();
        malformed.extend_from_slice(&[0xff, b'\n']);
        assert_eq!(
            take_sse_line(&mut malformed).as_deref(),
            Some("data: �")
        );
    }

    #[test]
    fn resolve_api_key_prefers_explicit_key() {
        let secrets = serde_json::json!({"llm.apiKey": "from-secrets"});
        assert_eq!(resolve_api_key(&secrets, "explicit", "", false), "explicit");
        assert_eq!(
            resolve_api_key(&secrets, "explicit", "llm.apiKey.ollama", true),
            "explicit"
        );
    }

    #[test]
    fn resolve_api_key_reads_default_and_named_secrets() {
        let secrets = serde_json::json!({
            "llm.apiKey": "main-key",
            "llm.apiKey.ollama": "ollama-key",
        });
        // Default key name when the caller doesn't specify one.
        assert_eq!(resolve_api_key(&secrets, "", "", false), "main-key");
        // Custom providers look up their own named secret.
        assert_eq!(
            resolve_api_key(&secrets, "", "llm.apiKey.ollama", true),
            "ollama-key"
        );
        // Missing named secret, no legacy fallback → empty (keyless path).
        assert_eq!(
            resolve_api_key(&secrets, "", "llm.apiKey.missing", false),
            ""
        );
    }

    #[test]
    fn resolve_api_key_falls_back_to_the_shared_slot_only_when_allowed() {
        // 判例（2026-11-02，OpenRouter 全轮「已中断」）：内置 provider 的 key
        // 由 CLI 交接 / 手改 secrets 写入，专属槽有值但 providers 表里没有
        // hasApiKey 标记。旧逻辑回落到全局 llm.apiKey——那是另一家的 key，
        // OpenRouter 每轮回 401。内置 provider 传 allow=true：专属槽优先，
        // 缺失时才退回全局槽（老配置只有全局槽也能活）。
        let secrets = serde_json::json!({
            "llm.apiKey": "glm-key",
            "llm.apiKey.openrouter": "sk-or-key",
        });
        // 专属槽有值：它就是答案，全局槽无关。
        assert_eq!(
            resolve_api_key(&secrets, "", "llm.apiKey.openrouter", true),
            "sk-or-key"
        );
        // 专属槽缺失 + allow → 全局槽（迁移期的老配置）。
        assert_eq!(
            resolve_api_key(&secrets, "", "llm.apiKey.nvidia", true),
            "glm-key"
        );
        // 专属槽缺失 + 不允许回落 → 空（keyless 本地端点不该拿到别人的 key）。
        assert_eq!(resolve_api_key(&secrets, "", "llm.apiKey.ollama", false), "");
    }

    #[test]
    fn resolve_api_key_allows_keyless_providers() {
        // Empty secrets + empty args = no key, but NOT an error: the caller
        // simply omits the Authorization header (Ollama / LM Studio).
        let empty = serde_json::json!({});
        assert_eq!(resolve_api_key(&empty, "", "llm.apiKey.ollama", true), "");
        assert_eq!(resolve_api_key(&empty, "", "", false), "");
    }

    #[test]
    fn apply_auth_headers_omits_auth_for_keyless_local_endpoints() {
        let client = reqwest::Client::new();
        let body = serde_json::json!({});
        let build = |anthropic: bool, key: &str| {
            apply_auth_headers(
                client
                    .post("http://localhost:11434/v1/chat/completions")
                    .header("Content-Type", "application/json")
                    .json(&body),
                anthropic,
                key,
            )
            .build()
            .unwrap()
        };
        // Keyless: NO auth header on either protocol — the anthropic path
        // historically sent `x-api-key: ""` unconditionally, which strict
        // local routers reject.
        let openai_keyless = build(false, "").headers().clone();
        assert!(openai_keyless.get("Authorization").is_none());
        let anthropic_keyless = build(true, "").headers().clone();
        assert!(anthropic_keyless.get("x-api-key").is_none());
        // …but anthropic-version still goes out (servers need it regardless).
        assert!(anthropic_keyless.get("anthropic-version").is_some());
        // Keyed: each protocol carries its header with the real value.
        let openai_keyed = build(false, "sk-test").headers().clone();
        assert_eq!(openai_keyed.get("Authorization").unwrap(), "Bearer sk-test");
        let anthropic_keyed = build(true, "sk-test").headers().clone();
        assert_eq!(anthropic_keyed.get("x-api-key").unwrap(), "sk-test");
    }
}

/// Resolve a provider's key from the secrets store.
///
/// `secret_key` names the provider's own slot (`llm.apiKey.<id>`). Setups
/// written before per-provider slots existed keep their only key in the shared
/// `llm.apiKey` slot, so built-in providers pass `allow_legacy_fallback` and a
/// missing per-provider slot falls back there instead of sending the request
/// keyless. Keyless custom endpoints (Ollama / LM Studio / vLLM) pass false:
/// handing them an unrelated provider's key would be a behaviour change, and
/// the header is supposed to be omitted for them.
pub(crate) fn resolve_api_key(
    secrets: &serde_json::Value,
    arg_key: &str,
    secret_key: &str,
    allow_legacy_fallback: bool,
) -> String {
    if !arg_key.is_empty() {
        return arg_key.to_string();
    }
    let read = |name: &str| -> String {
        secrets
            .get(name)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    if secret_key.is_empty() {
        return read("llm.apiKey");
    }
    let direct = read(secret_key);
    if !direct.is_empty() || !allow_legacy_fallback {
        return direct;
    }
    read("llm.apiKey")
}

/// 8.2 — prompt-cache breakpoints for the anthropic protocol (mirrors the TS
/// `applyAnthropicCacheBreakpoints` in DeepSeekAnthropicAdapter). Mark the
/// stable prefix — system prompt, tools block (last tool carries the marker),
/// and the last content block of the second-to-last message — so providers
/// implementing Anthropic prompt caching bill the prefix at the cache-hit
/// rate from the second request of a session on. At most 4 breakpoints are
/// allowed per request; this scheme spends 3. No-op shapes (single message,
/// empty tools) are left untouched.
pub(crate) fn apply_anthropic_cache_breakpoints(body: &mut serde_json::Value) {
    if let Some(tools) = body.get_mut("tools").and_then(|t| t.as_array_mut()) {
        if let Some(last) = tools.last_mut() {
            if last.is_object() {
                last["cache_control"] = serde_json::json!({ "type": "ephemeral" });
            }
        }
    }
    if let Some(system) = body.get_mut("system") {
        if let Some(text) = system.as_str().map(|s| s.to_string()) {
            if !text.is_empty() {
                *system = serde_json::json!([
                    { "type": "text", "text": text, "cache_control": { "type": "ephemeral" } }
                ]);
            }
        }
    }
    if let Some(messages) = body.get_mut("messages").and_then(|m| m.as_array_mut()) {
        if messages.len() < 2 {
            return;
        }
        let prefix_index = messages.len() - 2;
        let prefix_last = &mut messages[prefix_index];
        match prefix_last.get_mut("content") {
            Some(serde_json::Value::String(text)) => {
                if !text.is_empty() {
                    let text = text.clone();
                    prefix_last["content"] = serde_json::json!([
                        { "type": "text", "text": text, "cache_control": { "type": "ephemeral" } }
                    ]);
                }
            }
            Some(serde_json::Value::Array(blocks)) => {
                if let Some(last) = blocks.last_mut() {
                    if last.is_object() {
                        last["cache_control"] = serde_json::json!({ "type": "ephemeral" });
                    }
                }
            }
            _ => {}
        }
    }
}

/// 多块 system（2026-12 A-P4，镜像 TS `cacheableAnthropicRequestFromBlocks`）：
/// 基础 system 是稳定前缀，压缩摘要 / L3 回填标 internal 排在它后面。断点只落
/// 最后一个稳定块；没有稳定块（只有摘要/回填）时退回最后一块，保持旧行为而
/// 不是丢掉断点。空 text 块直接不发：Anthropic 对空 text 返 400，而断点若落
/// 在空块上整个 system 前缀都白写（TS 适配器的 `filter(b => b.text)` 同口径）。
pub(crate) fn anthropic_system_blocks(parts: &[(String, bool)]) -> Vec<serde_json::Value> {
    let usable: Vec<&(String, bool)> = parts.iter().filter(|(text, _)| !text.is_empty()).collect();
    if usable.is_empty() {
        return Vec::new();
    }
    let breakpoint = usable.iter().rposition(|(_, cacheable)| *cacheable)
        .unwrap_or(usable.len() - 1);
    usable.iter().enumerate().map(|(i, (text, _))| {
        if i == breakpoint {
            serde_json::json!({ "type": "text", "text": text, "cache_control": { "type": "ephemeral" } })
        } else {
            serde_json::json!({ "type": "text", "text": text })
        }
    }).collect()
}

/// 用户消息里的图片以 OpenAI wire 形状传来（TS 面的 mapMessages 把
/// Message.images 折成 {type:"image_url",image_url:{url:…}}，见
/// Anthropic 扩展思考：assistant 历史里的 thinking 块必须排在 text/tool_use
/// 之前原样回传（signature 校验）；缺签名的块不能重发，宁可少一块也不让
/// 整个请求 400。`redacted_thinking` 只带不透明 data。
pub(crate) fn anthropic_thinking_request_blocks(message: &serde_json::Value) -> Vec<serde_json::Value> {
    let mut blocks = Vec::new();
    let Some(thinking) = message.get("thinkingBlocks").and_then(|v| v.as_array()) else {
        return blocks;
    };
    for block in thinking {
        match block.get("type").and_then(|v| v.as_str()) {
            Some("thinking") => {
                if let (Some(text), Some(signature)) = (
                    block.get("thinking").and_then(|v| v.as_str()).filter(|s| !s.is_empty()),
                    block.get("signature").and_then(|v| v.as_str()).filter(|s| !s.is_empty()),
                ) {
                    blocks.push(serde_json::json!({
                        "type":"thinking",
                        "thinking":text,
                        "signature":signature,
                    }));
                }
            }
            Some("redacted_thinking") => {
                if let Some(data) = block.get("data").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    blocks.push(serde_json::json!({"type":"redacted_thinking","data":data}));
                }
            }
            _ => {}
        }
    }
    blocks
}

/// 流结束后的 thinking 结果：按 content block 顺序回传，过滤没有正文/签名的
/// 半截块（重发它们会被签名校验拒绝）。
pub(crate) fn anthropic_thinking_result_blocks(
    blocks: BTreeMap<u32, serde_json::Value>,
) -> Vec<serde_json::Value> {
    blocks
        .into_iter()
        .map(|(_, block)| block)
        .filter(|block| {
            (block.get("type").and_then(|v| v.as_str()) == Some("redacted_thinking")
                && block.get("data").and_then(|v| v.as_str()).map_or(false, |s| !s.is_empty()))
                || (block.get("thinking").and_then(|v| v.as_str()).map_or(false, |s| !s.is_empty())
                    && block.get("signature").and_then(|v| v.as_str()).map_or(false, |s| !s.is_empty()))
        })
        .collect()
}

/// Anthropic 必须满足 max_tokens > budget_tokens；预算开启时把输出上限抬到
/// 预算之上，否则请求在服务端直接被参数校验拒绝。
pub(crate) fn anthropic_max_tokens(base: u32, budget: Option<u32>) -> u32 {
    base.max(budget.map(|b| b.saturating_add(1024)).unwrap_or(0))
}

/// src/adapter/openai/mapping.ts），而 anthropic 原生 API 只认
/// {"type":"image","source":{…}} content block——原样透传等于把非法 block
/// 直发服务端，请求 400 或图被静默丢弃。这里把 data URI
/// （data:image/png;base64,…）改写成 anthropic image block，语义对齐 TS 面
/// parseAnthropicImageSource（DeepSeekAnthropicAdapter）；其余形状（http(s)
/// 直链、畸形 data URI、非 image_url block）保持原样——宁可让服务端报错
/// 也不静默丢图。string content（无图消息）原样返回，其他角色不受影响。
pub(crate) fn anthropic_image_blocks(message: &serde_json::Value) -> serde_json::Value {
    let mut converted = message.clone();
    if let Some(blocks) = converted.get_mut("content").and_then(|c| c.as_array_mut()) {
        for block in blocks.iter_mut() {
            let url = block
                .get("image_url")
                .and_then(|wrapper| wrapper.get("url"))
                .and_then(|value| value.as_str())
                .map(str::to_string);
            let Some(url) = url else { continue };
            if let Some(source) = data_uri_to_anthropic_source(&url) {
                *block = serde_json::json!({ "type": "image", "source": source });
            }
        }
    }
    converted
}

/// W4-2: tool 消息（openai wire 形状）→ anthropic tool_result block。带截图
/// 的 tool 消息由 TS mapMessages 折成 content 数组（text + image_url parts），
/// 这里重排成 tool_result 的 block 数组：text 在前、data URI 图经
/// data_uri_to_anthropic_source 改写为 image block；改写失败的 part 原样保留
/// ——与 anthropic_image_blocks 同一哲学：宁可让服务端报错也不静默丢图。
/// 空文本 part 跳过（anthropic 拒收空 text block）；全部 block 为空时回落空
/// 字符串。纯 string content 保持旧形状。
pub(crate) fn anthropic_tool_result(message: &serde_json::Value) -> serde_json::Value {
    let tool_use_id = message.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or("");
    let content_value = message.get("content").cloned().unwrap_or(serde_json::Value::Null);
    let content = if let Some(parts) = content_value.as_array() {
        let mut blocks: Vec<serde_json::Value> = Vec::new();
        for part in parts {
            if let Some(text) = part.get("text").and_then(|v| v.as_str()) {
                if !text.is_empty() {
                    blocks.push(serde_json::json!({"type":"text","text":text}));
                }
                continue;
            }
            if let Some(url) = part.get("image_url").and_then(|w| w.get("url")).and_then(|v| v.as_str()) {
                match data_uri_to_anthropic_source(url) {
                    Some(source) => blocks.push(serde_json::json!({"type":"image","source":source})),
                    None => blocks.push(part.clone()),
                }
            }
        }
        if blocks.is_empty() {
            serde_json::Value::String(String::new())
        } else {
            serde_json::Value::Array(blocks)
        }
    } else {
        serde_json::Value::String(content_value.as_str().unwrap_or("").to_string())
    };
    serde_json::json!({
        "type":"tool_result",
        "tool_use_id":tool_use_id,
        "content":content,
    })
}

/// data URI（data:<media type>[;base64],<payload>）→ anthropic base64 image
/// source。非 data: 前缀、缺逗号、空 payload 都返回 None，调用方原样保留该
/// block。media type 缺省回落 image/png——TS 面的 mimeType 字段不进 wire，
/// 与 parseAnthropicImageSource 的最终兜底一致。
pub(crate) fn data_uri_to_anthropic_source(url: &str) -> Option<serde_json::Value> {
    let rest = url.strip_prefix("data:")?;
    let comma = rest.find(',')?;
    let payload = &rest[comma + 1..];
    if payload.is_empty() {
        return None;
    }
    let media_type = rest[..comma]
        .split(';')
        .next()
        .filter(|media| !media.is_empty())
        .unwrap_or("image/png");
    Some(serde_json::json!({
        "type": "base64",
        "media_type": media_type,
        "data": payload,
    }))
}

/// 8.2 — translate Anthropic wire usage into the OpenAI-style raw shape the
/// WebView's normalizeTokenUsage already understands (mirrors the TS
/// `anthropicUsageToOpenAI`). Anthropic's `input_tokens` excludes the cached
/// and cache-write portions; total billed prompt is the sum of all three.
/// Cache reads → hit, uncached input (incl. cache writes) → miss.
pub(crate) fn anthropic_usage_to_openai(usage: &serde_json::Value) -> serde_json::Value {
    let num = |v: &serde_json::Value, key: &str| v.get(key).and_then(|x| x.as_f64()).unwrap_or(0.0);
    let input = num(usage, "input_tokens");
    let cache_read = num(usage, "cache_read_input_tokens");
    let cache_write = num(usage, "cache_creation_input_tokens");
    serde_json::json!({
        "prompt_tokens": input + cache_read + cache_write,
        "completion_tokens": num(usage, "output_tokens"),
        "prompt_cache_hit_tokens": cache_read,
        "prompt_cache_miss_tokens": input + cache_write,
    })
}

/// Best-effort wire-lifecycle notice pushed to the WebView channel:
/// `{"type":"status","stage":…,"attempt":…,"maxAttempts":…,"waitMs":…}`. The
/// GUI uses it to label the silent connect window (retry backoff / failover)
/// instead of showing an unchanged 正在思考… — the deepest long-silence source
/// used to be invisible from the UI. Send failures are ignored: the channel
/// is a progress hint, not a contract, and a closed WebView must never turn a
/// transport retry into a request failure.
pub(crate) fn send_status(
    status: Option<&Channel<String>>,
    stage: &str,
    attempt: u32,
    max_attempts: u32,
    wait_ms: u64,
    // 只有 connected 消费：换路成功的 connected 要把「首选路不通」的语境
    // 带上屏，否则用户看到的是每轮无来由的「已连上」。retrying/failover 的
    // GUI 处理不读它，恒传 false。
    after_failover: bool,
) {
    if let Some(ch) = status {
        let payload = serde_json::json!({
            "type": "status",
            "stage": stage,
            "attempt": attempt,
            "maxAttempts": max_attempts,
            "waitMs": wait_ms,
            "afterFailover": after_failover,
        });
        let _ = ch.send(payload.to_string());
    }
}

/// `retry_connection_failures` 决定「连接层失败（连接超时 / 网络错误 / 请求
/// 超时）要不要在**同一条出口上**退避重试」。配了反向路由时传 false：连接层
/// 失败说明这条出口不通，在原路加退避重试只是把换路的时间烧掉——静默丢包时
/// 是 10s 连接超时 × 3 + 退避 ≈ 32s 才轮到代理，而工具出口在第 2 步就换路
/// （netRoute.unblockAttemptPlan 把「首选·重试」排在第 3 步）。状态类失败
/// （429/5xx）仍按原样退避重试：那说明链路是通的，重试才是正解。
/// Auth headers for one outgoing LLM request, keyed by wire protocol.
/// Keyless local endpoints (api_key == "") get NO auth header on either
/// protocol — an empty-valued `x-api-key`/`Authorization` is worse than none:
/// strict servers reject the empty string outright, and the anthropic
/// protocol historically sent `x-api-key: ""` unconditionally. Returns the
/// request so the send loop can keep chaining.
pub(crate) fn apply_auth_headers(
    request: reqwest::RequestBuilder,
    anthropic: bool,
    api_key: &str,
) -> reqwest::RequestBuilder {
    if anthropic {
        let request = request.header("anthropic-version", "2023-06-01");
        if api_key.is_empty() {
            request
        } else {
            request.header("x-api-key", api_key)
        }
    } else if api_key.is_empty() {
        request
    } else {
        request.header("Authorization", format!("Bearer {}", api_key))
    }
}

/// 去掉请求体里的 anthropic 扩展思考开关；没有该字段时返回 None（不重试）。
pub(crate) fn without_thinking(body: &serde_json::Value) -> Option<serde_json::Value> {
    body.get("thinking")?;
    let mut relaxed = body.clone();
    let object = relaxed.as_object_mut()?;
    object.remove("thinking");
    // 关掉 thinking 后，assistant 历史里的 thinking 块也不再合法；一并剥掉，
    // 否则 fallback 请求仍会被同一个端点以“思考块与开关不一致”拒绝。
    if let Some(messages) = object.get_mut("messages").and_then(|m| m.as_array_mut()) {
        for message in messages {
            if let Some(message) = message.as_object_mut() {
                message.remove("thinkingBlocks");
            }
        }
    }
    Some(relaxed)
}

pub(crate) async fn send_chat_request(
    client: &reqwest::Client,
    url: &str,
    body: &serde_json::Value,
    anthropic: bool,
    api_key: &str,
    retry_connection_failures: bool,
    // 本请求是否跑在 failover 换来的备用出口上：connected 上屏带语境用
    //（「首选链路不通，已换备用路连上」vs「重试后已连上」）。
    after_failover: bool,
    // Wire-lifecycle status channel (chat_stream's on_chunk) for
    // retrying/connected notices. None in unit tests and non-interactive
    // callers. Named `status_channel` because the response's HTTP status
    // shadows a plainer name inside the send loop.
    status_channel: Option<&Channel<String>>,
) -> Result<reqwest::Response, String> {
    let mut attempts: u32 = 0;
    // 扩展思考是可选增强：端点（尤其是自称 Claude 的兼容代理）可能不认
    // `thinking` 字段并回 400。首次 400 时去掉该字段重发一次，整回合不因
    // 一个可选能力而失败；去掉后 max_tokens 仍合法（只是输出上限更高）。
    let mut body_without_thinking: Option<serde_json::Value> = None;
    loop {
        attempts += 1;
        let request_body = body_without_thinking.as_ref().unwrap_or(body);
        let base_request = client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream")
            // SSE is already a streaming transport. Asking intermediaries for
            // an identity-encoded body avoids a common failure mode where a
            // proxy truncates gzip/brotli output and reqwest reports only the
            // generic `error decoding response body` from its decompressor.
            .header("Accept-Encoding", "identity")
            .json(request_body);
        let request = apply_auth_headers(base_request, anthropic, api_key);
        let send_result = tokio::time::timeout(
            std::time::Duration::from_secs(LLM_REQUEST_TIMEOUT_SECS),
            request.send(),
        )
        .await;
        match send_result {
            Err(_) => {
                if retry_connection_failures && attempts < LLM_RETRY_MAX_ATTEMPTS {
                    let wait = sleep_backoff(attempts, None);
                    send_status(status_channel, "retrying", attempts, LLM_RETRY_MAX_ATTEMPTS, wait.as_millis() as u64, false);
                    tokio::time::sleep(wait).await;
                    continue;
                }
                return Err(format!(
                    "request timeout: the LLM API did not respond within {}s after {} attempts (network or server issue) — try the turn again.",
                    LLM_REQUEST_TIMEOUT_SECS,
                    attempts
                ));
            }
            Ok(Err(e)) => {
                if retry_connection_failures && attempts < LLM_RETRY_MAX_ATTEMPTS {
                    let wait = sleep_backoff(attempts, None);
                    send_status(status_channel, "retrying", attempts, LLM_RETRY_MAX_ATTEMPTS, wait.as_millis() as u64, false);
                    tokio::time::sleep(wait).await;
                    continue;
                }
                return Err(format!("request: {} (after {} attempts)", e, attempts));
            }
            Ok(Ok(resp)) => {
                let status = resp.status();
                if status.is_success() {
                    // Announce success ONLY after a retry: with no prior
                    // "retrying" the UI never opened a card for this request,
                    // and a "已连上…" flash on every healthy request would be
                    // pure noise (tokens close the card on their own).
                    if attempts > 1 {
                        send_status(status_channel, "connected", attempts, LLM_RETRY_MAX_ATTEMPTS, 0, after_failover);
                    }
                    return Ok(resp);
                }
                let code = status.as_u16();
                if code == 400 && body_without_thinking.is_none() {
                    if let Some(relaxed) = without_thinking(body) {
                        body_without_thinking = Some(relaxed);
                        // 这次 400 是可选能力被拒，不占连接重试预算。
                        attempts = attempts.saturating_sub(1);
                        continue;
                    }
                }
                if retryable_status(code) && attempts < LLM_RETRY_MAX_ATTEMPTS {
                    let retry_after = parse_retry_after(&resp);
                    let wait = sleep_backoff(attempts, retry_after);
                    send_status(status_channel, "retrying", attempts, LLM_RETRY_MAX_ATTEMPTS, wait.as_millis() as u64, false);
                    tokio::time::sleep(wait).await;
                    continue;
                }
                let text = resp.text().await.unwrap_or_default();
                let retried = attempts > 1;
                return Err(format!(
                    "{} {}: {}{}",
                    status.as_u16(),
                    status.canonical_reason().unwrap_or(""),
                    text,
                    if retried {
                        format!(" (已自动重试 {})", attempts - 1)
                    } else {
                        String::new()
                    }
                ));
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn chat_stream(
    state: tauri::State<'_, ChatStreamRegistry>,
    args: ChatStreamArgs,
    on_chunk: Channel<String>,
) -> Result<serde_json::Value, String> {
    ACTIVE_DELTA_STREAMS.fetch_add(1, Ordering::Relaxed);
    let _delta_stream_guard = DeltaStreamGuard;
    // The API key never travels through the WebView: when the frontend omits
    // it, resolve from the secrets store (~/.pure/secrets.json, 0600). Empty is
    // allowed for keyless local providers (Ollama / LM Studio) — the
    // Authorization header is simply omitted below.
    let secrets = load_secrets()?;
    // 预热循环的 busy 信号：请求在飞时 warm tick 直接跳过。RAII 归还。
    LLM_INFLIGHT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let _inflight = LlmInflightGuard;
    let api_key = resolve_api_key(
        &secrets,
        &args.api_key,
        &args.secret_key,
        args.allow_legacy_key_fallback.unwrap_or(false),
    );

    let base_url = if args.base_url.trim().is_empty() {
        "https://api.deepseek.com".to_string()
    } else {
        args.base_url.trim_end_matches('/').to_string()
    };
    let anthropic = args.protocol.eq_ignore_ascii_case("anthropic");
    let url = if anthropic {
        format!("{}/v1/messages", base_url.trim_end_matches("/v1"))
    } else {
        format!("{}/chat/completions", base_url)
    };
    // Streaming client: no total deadline (see build_llm_stream_client_resolved)
    // — the idle timeout in the read loop below is the only connection guard.
    // Cached per resolved route so connection pools survive across calls.
    let client = cached_llm_stream_client(llm_proxy_url(&args))?;
    // Freeze the primary route's spec BEFORE `args` is partially moved into the
    // request body (`args.tools`) — the failover branch needs it later to evict
    // the primary's poisoned connection pool.
    let primary_proxy_spec: Option<String> = llm_proxy_url(&args).map(str::to_string);
    // Capture the route information BEFORE body construction moves pieces of
    // `args` (tools) — the borrow checker forbids reading it afterwards.
    let fallback_spec = llm_fallback_proxy_url(&args);
    let primary_route = route_of(llm_proxy_url(&args));
    let mut body = if anthropic {
        // (text, cacheable)：基础 system 是稳定前缀；L2 摘要 / L3 回填带
        // internal=true，排在稳定段之后但不吃缓存断点（与 TS 适配器同口径）。
        let mut system_parts: Vec<(String, bool)> = Vec::new();
        let mut messages: Vec<serde_json::Value> = Vec::new();
        for message in &args.messages {
            let role = message.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            if role == "system" {
                if let Some(content) = message.get("content") {
                    if let Some(text) = content.as_str() {
                        let internal = message.get("internal").and_then(|v| v.as_bool()).unwrap_or(false);
                        system_parts.push((text.to_string(), !internal));
                    }
                }
                continue;
            }
            if role == "assistant" {
                let mut blocks = Vec::new();
                // thinking 块必须排在 text/tool_use 之前，signature 原样回传。
                blocks.extend(anthropic_thinking_request_blocks(message));
                if let Some(text) = message.get("content").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    blocks.push(serde_json::json!({"type":"text","text":text}));
                }
                if let Some(calls) = message.get("tool_calls").and_then(|v| v.as_array()) {
                    for call in calls {
                        let function = &call["function"];
                        let input = function.get("arguments").and_then(|v| v.as_str())
                            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                            .unwrap_or_else(|| serde_json::json!({}));
                        blocks.push(serde_json::json!({
                            "type":"tool_use",
                            "id":call.get("id").and_then(|v| v.as_str()).unwrap_or("call_0"),
                            "name":function.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                            "input":input,
                        }));
                    }
                }
                messages.push(serde_json::json!({"role":"assistant","content":blocks}));
                continue;
            }
            if role == "tool" {
                let result = anthropic_tool_result(message);
                if let Some(last) = messages.last_mut() {
                    if last.get("role").and_then(|v| v.as_str()) == Some("user") {
                        let content = last.get_mut("content").and_then(|v| v.as_array_mut());
                        if let Some(content) = content { content.push(result); continue; }
                    }
                }
                messages.push(serde_json::json!({"role":"user","content":[result]}));
                continue;
            }
            messages.push(anthropic_image_blocks(message));
        }
        let thinking_budget = args.thinking_budget.filter(|budget| *budget >= 1024);
        let max_tokens = anthropic_max_tokens(args.max_tokens_override.unwrap_or(32768), thinking_budget);
        let mut value = serde_json::json!({
            "model": args.model,
            "messages": messages,
            "max_tokens": max_tokens,
            "stream": true,
        });
        if let Some(budget) = thinking_budget {
            // Anthropic 要求开思考时不自定义 temperature（本分支本来就不发）。
            value["thinking"] = serde_json::json!({"type":"enabled","budget_tokens":budget});
        }
        if !system_parts.is_empty() {
            let blocks = anthropic_system_blocks(&system_parts);
            // 全是空文本时不发 system：分段与断点选择都在纯函数里（与 TS 同口径）。
            if !blocks.is_empty() {
                value["system"] = serde_json::json!(blocks);
            }
        }
        if !args.tools.is_empty() {
            value["tools"] = serde_json::Value::Array(args.tools.iter().map(|tool| serde_json::json!({
                "name": tool["function"]["name"],
                "description": tool["function"]["description"],
                "input_schema": tool["function"]["parameters"],
            })).collect());
        }
        apply_anthropic_cache_breakpoints(&mut value);
        value
    } else {
        serde_json::json!({
            "model": args.model,
            "messages": args.messages,
            // 8192 = DeepSeek 上限正好、大多数 OpenAI-spec 端点 ≥8192 的公共交集；
            // 抬到 32768 会在 DeepSeek 直接 400。4096 时代大文件 write_file 的
            // arguments 生成到一半就触顶，JSON 半截、回合中断。
            "max_tokens": args.max_tokens_override.unwrap_or(8192),
            "stream": true,
            // OpenAI-spec providers (GLM among them) only report usage in a
            // stream when this is set — without it the session stats (cost,
            // cache-hit rate) stayed at zero on the GLM path. DeepSeek sends
            // usage regardless, which is why the gap never showed there.
            // Spec-tolerant local servers (Ollama / LM Studio / llama.cpp)
            // either support the field or ignore it.
            "stream_options": { "include_usage": true },
        })
    };
    if let Some(temp) = args.temperature {
        if !anthropic { body["temperature"] = serde_json::json!(temp); }
    }
    if !args.tools.is_empty() && !anthropic {
        body["tools"] = serde_json::Value::Array(args.tools);
        body["tool_choice"] = serde_json::json!("auto");
    }
    // Provider-specific extras (e.g. GLM's tool_stream: true) merge last so
    // they can override the base fields if needed.
    if let Some(extra) = args.extra_body {
        if let Some(extra_map) = extra.as_object() {
            if let Some(body_map) = body.as_object_mut() {
                for (k, v) in extra_map {
                    body_map.insert(k.clone(), v.clone());
                }
            }
        }
    }

    // Retry request/status failures before the response body starts. A second
    // bounded retry layer below handles a response body that dies after headers.
    // When the primary route exhausts its attempts and a fallback route was
    // supplied, ONE attempt runs on the fallback client — this is what makes a
    // frequently-changing system proxy (or a wrong route classification)
    // self-heal within the same turn instead of surfacing as an error. The
    // route that ACTUALLY served is reported back so the WebView's learning
    // pins what worked.
    // Register the cancel channel BEFORE the request goes out (Stop →
    // cancel_chat_stream → this receiver fires → the select!s below abort the
    // request or the read loop). Previously registration happened only after
    // send_chat_request returned, so a Stop during the connect/retry window
    // (slow proxy, dead endpoint burning retries) found no entry and the
    // request kept running — and billing — until it timed out on its own. The
    // guard removes the entry on ANY exit path — normal finish, error, or
    // cancel — so a stale id can never fire a reused slot.
    let request_id = args.request_id.clone();
    // P1-c：在 Rust 侧开 journal。delta 一到就落盘，不经过 WebView 主线程；
    // 没有 session id 的调用（CLI 评测等）不写。
    let mut turn_journal = args
        .journal_session_id
        .as_deref()
        .and_then(|id| TurnJournal::open(id, &request_id));
    let reg = state.inner().clone();
    let mut cancel_rx = register_chat_cancel(&reg, &request_id);
    let _guard = ChatCancelGuard {
        registry: reg,
        key: request_id,
    };

    let mut resp;
    let served_route: &'static str;
    // 响应头耗时（TCP+TLS+代理协商）——路线质量的干净信号：它不含 prefill
    // 与模型思考，健康直连 ~0.1s、经本地代理 ~0.3s，爬行链路要秒级。随结果
    // 回传给 WebView 的 netRoute 学习面，「慢而不断」的直连不再被当成功钉住。
    let send_started = std::time::Instant::now();
    let headers_ms: u64;
    match tokio::select! {
        biased;
        _ = &mut cancel_rx => return Err("cancelled".into()),
        // 打通优先：有反向路由时，首选出口的连接层失败不原路重试——立刻换路，
        // 与 netRoute.unblockAttemptPlan 的「首选 → 反向 → 首选·重试」同序。
        r = send_chat_request(&client, &url, &body, anthropic, &api_key, fallback_spec.is_none(), false, Some(&on_chunk)) => r,
    } {
        Ok(r) => {
            resp = r;
            served_route = primary_route;
            headers_ms = send_started.elapsed().as_millis() as u64;
        }
        Err(primary_err) => {
            let fallback_client = fallback_spec
                .as_ref()
                .map(|spec| cached_llm_stream_client(Some(spec.as_str())))
                .transpose();
            match fallback_client {
                Ok(Some(fallback)) => {
                    // The UI may be showing a retry label from the primary
                    // route's exhausted attempts — flip it to the failover
                    // wording BEFORE the fallback dials, so the route switch
                    // itself is visible instead of reading as more of the same.
                    send_status(Some(&on_chunk), "failover", 1, 1, 0, false);
                    // The primary just died at the connect layer — evict its
                    // poisoned pool so the NEXT request that picks this route
                    // dials fresh instead of slamming the same dead
                    // connections and failing over again.
                    evict_llm_stream_client(primary_proxy_spec.as_deref());
                    let fallback_started = std::time::Instant::now();
                    resp = tokio::select! {
                        biased;
                        _ = &mut cancel_rx => return Err("cancelled".into()),
                        // 反向出口已是最后一条路：它的连接层失败没有「下一条路」
                        // 可换，退避重试是仅剩的杆杆，保留原有韧性。
                        r = send_chat_request(&fallback, &url, &body, anthropic, &api_key, true, true, Some(&on_chunk)) => r,
                    }
                    .map_err(|fallback_err| format!("{primary_err}\n兜底路由也失败：{fallback_err}"))?;
                    served_route = route_of(Some(fallback_spec.as_deref().unwrap_or("")));
                    headers_ms = fallback_started.elapsed().as_millis() as u64;
                }
                _ => return Err(primary_err),
            }
        }
    }

    let mut stream_attempt: u32 = 0;
    let loop_result = 'stream_attempts: loop {
        stream_attempt += 1;
        let mut stream = resp.bytes_stream();
        // Keep the SSE buffer as bytes until a full line is available. Decoding
        // each chunk separately corrupts UTF-8 when a Chinese character is
        // split across two network chunks.
        let mut buffer: Vec<u8> = Vec::new();
        let mut text = String::new();
        let mut usage: Option<serde_json::Value> = None;
        // 8.2: anthropic reports usage across two events — message_start
        // (input + cache split) then message_delta (final output_tokens).
        // Held here until the delta completes the picture, then translated
        // and forwarded through the same `usage` channel as the openai branch.
        let mut anthropic_usage: Option<serde_json::Value> = None;
        let mut tc_map: BTreeMap<u32, serde_json::Value> = BTreeMap::new();
        // Anthropic thinking 块按 content block index 收集：start 建块、
        // thinking_delta 拼正文、signature_delta 拼签名，结束时按 index 排序回传。
        let mut thinking_blocks: BTreeMap<u32, serde_json::Value> = BTreeMap::new();
        // 刀 3：回合是被说完还是被输出上限砍半。OpenAI `finish_reason: "length"`
        // / Anthropic `stop_reason: "max_tokens"` 都归一为 true——引擎拿它区分
        // 「模型写错 JSON」与「参数被截断」，后者给可自愈的精准文案而不是含糊失败。
        let mut truncated = false;
        let mut stream_emitted = false;
        let mut stream_error: Option<String> = None;
    // Last time a tool-call delta was forwarded to the WebView (throttle
    // below). Streaming a giant argument (e.g. write_file `content`, a whole
    // HTML file) grows the accumulated buffer to tens of KB; forwarding it on
    // every token is O(n²) over the channel.
    let mut last_tool_emit = Instant::now();
    // Answer/reasoning token batch state (see DELTA_FLUSH_MS): kind 0=empty,
    // 1=answer text pending, 2=reasoning pending. A type switch flushes the
    // pending batch first so wire order always matches generation order.
    let mut delta_kind: u8 = 0;
    let mut delta_buf = String::new();
    let mut delta_flushed_at = Instant::now();

        // SSE read loop with a labeled break: the idle timeout (every chunk
        // resets the clock) fails only on genuinely dead connections, and the
        // `[DONE]` terminal frame exits the OUTER loop — not just the inner line
        // loop. Falling back into `stream.next()` after [DONE] would hang forever
        // on endpoints that keep the connection open (previous bug: frozen GUI,
        // no visible answer).
        'stream: loop {
        // Select between the upstream stream (idle-timeout bounded) and the
        // cancel channel: a Stop click aborts the read immediately instead of
        // letting the abandoned task keep generating (and billing tokens)
        // until the idle timeout fires. `biased` prefers the cancel branch.
        let item = tokio::select! {
            biased;
            _ = &mut cancel_rx => {
                return Err("cancelled".into());
            }
            next_chunk = tokio::time::timeout(
                std::time::Duration::from_secs(LLM_STREAM_IDLE_TIMEOUT_SECS),
                stream.next(),
            ) => {
                match next_chunk {
                    Ok(item) => item,
                    Err(_) => {
                        stream_error = Some(format!(
                            "stream stalled: no data from the LLM API for {}s — the connection likely died. Try the turn again.",
                            LLM_STREAM_IDLE_TIMEOUT_SECS
                        ));
                        break 'stream;
                    }
                }
            }
        };
        let Some(chunk_result) = item else { break };
        let chunk = match chunk_result {
            Ok(chunk) => chunk,
            Err(e) => {
                stream_error = Some(format!("stream: {}", e));
                break 'stream;
            }
        };
        buffer.extend_from_slice(&chunk);

        while let Some(line) = take_sse_line(&mut buffer) {

            let json = match classify_sse_line(&line) {
                SseLine::NotData => continue,
                SseLine::Done => {
                    // Terminal frame: flush any pending token batch so the
                    // last <50ms of text reaches the UI before the stream ends.
                    stream_emitted |= flush_delta_batch(
                        &on_chunk,
                        &mut delta_kind,
                        &mut delta_buf,
                        &mut delta_flushed_at,
                    )?;
                    break 'stream;
                }
                SseLine::Data(v) => v,
            };

            // Provider billing usage arrives on the final chunk before [DONE]
            // (OpenAI-style `{"choices":[],"usage":{...}}`; DeepSeek adds
            // prompt_cache_hit_tokens / prompt_cache_miss_tokens). Must be
            // captured BEFORE the delta extraction below, which `continue`s on
            // chunks without a delta (the usage frame has none). Forwarded to
            // the WebView so the GUI can show per-session token totals, cache
            // hit rate, and cost; also returned in the result below.
            if let Some(u) = json.get("usage") {
                if u.is_object() {
                    usage = Some(u.clone());
                    // Keep wire order strict: answer tokens buffered so far go
                    // out before this non-delta event.
                    stream_emitted |= flush_delta_batch(
                        &on_chunk,
                        &mut delta_kind,
                        &mut delta_buf,
                        &mut delta_flushed_at,
                    )?;
                    let chunk = serde_json::json!({ "type": "usage", "usage": u });
                    if on_chunk.send(chunk.to_string()).is_err() {
                        return Err("cancelled".into());
                    }
                }
            }

            if anthropic {
                let event_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match event_type {
                    "message_start" => {
                        if let Some(u) = json.get("message").and_then(|m| m.get("usage")) {
                            if u.is_object() {
                                anthropic_usage = Some(u.clone());
                            }
                        }
                    }
                    "message_delta" => {
                        // Anthropic 的终止原因（max_tokens = 输出上限截断）与 usage
                        // 同乘这一班车——不捕获引擎就分不清「说完」和「砍半」。
                        if json.get("delta")
                            .and_then(|d| d.get("stop_reason"))
                            .and_then(|s| s.as_str())
                            == Some("max_tokens")
                        {
                            truncated = true;
                        }
                        // The single emission point: message_delta arrives once
                        // near the end carrying the final cumulative usage.
                        // Merge EVERY delta key over the message_start usage,
                        // not just output_tokens: official Anthropic keeps
                        // input_tokens in start and deltas only output_tokens,
                        // but GLM's compat endpoint sends `{input_tokens: 0}`
                        // in start and the real counts (input/cache_read) in
                        // the delta — merging only output_tokens zeroed the
                        // whole prompt side of the billing usage there, so
                        // token totals and cost estimates silently
                        // undercounted. Delta wins per key; unknown keys are
                        // ignored by the mapper anyway.
                        if let (Some(start), Some(delta_u)) =
                            (anthropic_usage.as_ref(), json.get("usage"))
                        {
                            if delta_u.is_object() {
                                let mut merged = start.clone();
                                if let (Some(start_obj), Some(delta_obj)) =
                                    (merged.as_object_mut(), delta_u.as_object())
                                {
                                    for (k, v) in delta_obj {
                                        start_obj.insert(k.clone(), v.clone());
                                    }
                                }
                                let mapped = anthropic_usage_to_openai(&merged);
                                usage = Some(mapped.clone());
                                stream_emitted |= flush_delta_batch(
                                    &on_chunk,
                                    &mut delta_kind,
                                    &mut delta_buf,
                                    &mut delta_flushed_at,
                                )?;
                                let chunk = serde_json::json!({ "type": "usage", "usage": mapped });
                                if on_chunk.send(chunk.to_string()).is_err() {
                                    return Err("cancelled".into());
                                }
                            }
                        }
                    }
                    "content_block_delta" => {
                        let delta = &json["delta"];
                        match delta.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                            "text_delta" => {
                                if let Some(content) = delta.get("text").and_then(|v| v.as_str()) {
                                    text.push_str(content);
                                    if let Some(journal) = turn_journal.as_mut() {
                                        journal.append("content", content);
                                    }
                                    // Batch instead of per-token send (see
                                    // DELTA_FLUSH_MS). A pending batch of the
                                    // other type flushes first so wire order
                                    // matches generation order. stream_emitted
                                    // only on a real flush: the retry gate must
                                    // reflect what the UI actually saw.
                                    if delta_kind != 1 && !delta_buf.is_empty() {
                                        stream_emitted |= flush_delta_batch(
                                            &on_chunk,
                                            &mut delta_kind,
                                            &mut delta_buf,
                                            &mut delta_flushed_at,
                                        )?;
                                    }
                                    delta_kind = 1;
                                    delta_buf.push_str(content);
                                    let (gate_ms, gate_bytes) = delta_flush_gates();
                                    if delta_batch_due(&delta_buf, &delta_flushed_at, gate_ms, gate_bytes) {
                                        stream_emitted |= flush_delta_batch(
                                            &on_chunk,
                                            &mut delta_kind,
                                            &mut delta_buf,
                                            &mut delta_flushed_at,
                                        )?;
                                    }
                                }
                            }
                            "thinking_delta" => {
                                if let Some(content) = delta.get("thinking").and_then(|v| v.as_str()) {
                                    let index = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                                    let block = thinking_blocks.entry(index).or_insert_with(|| serde_json::json!({
                                        "type":"thinking", "thinking":"", "signature":""
                                    }));
                                    block["thinking"] = serde_json::Value::String(format!(
                                        "{}{}",
                                        block["thinking"].as_str().unwrap_or(""),
                                        content
                                    ));
                                    if delta_kind != 2 && !delta_buf.is_empty() {
                                        stream_emitted |= flush_delta_batch(
                                            &on_chunk,
                                            &mut delta_kind,
                                            &mut delta_buf,
                                            &mut delta_flushed_at,
                                        )?;
                                    }
                                    delta_kind = 2;
                                    if let Some(journal) = turn_journal.as_mut() {
                                        journal.append("thinking", content);
                                    }
                                    delta_buf.push_str(content);
                                    let (gate_ms, gate_bytes) = delta_flush_gates();
                                    if delta_batch_due(&delta_buf, &delta_flushed_at, gate_ms, gate_bytes) {
                                        stream_emitted |= flush_delta_batch(
                                            &on_chunk,
                                            &mut delta_kind,
                                            &mut delta_buf,
                                            &mut delta_flushed_at,
                                        )?;
                                    }
                                }
                            }
                            "signature_delta" => {
                                if let Some(signature) = delta.get("signature").and_then(|v| v.as_str()) {
                                    let index = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                                    let block = thinking_blocks.entry(index).or_insert_with(|| serde_json::json!({
                                        "type":"thinking", "thinking":"", "signature":""
                                    }));
                                    block["signature"] = serde_json::Value::String(format!(
                                        "{}{}",
                                        block["signature"].as_str().unwrap_or(""),
                                        signature
                                    ));
                                }
                            }
                            "input_json_delta" => {
                                let index = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                                let partial = delta.get("partial_json").and_then(|v| v.as_str()).unwrap_or("");
                                stream_emitted = true;
                                let cur = tc_map.entry(index).or_insert_with(|| serde_json::json!({"id":"","name":"","arguments":""}));
                                cur["arguments"] = serde_json::Value::String(format!("{}{}", cur["arguments"].as_str().unwrap_or(""), partial));
                                // Mirror of the openai branch below: forward the
                                // accumulated arguments buffer (throttled, and
                                // truncated past the cap — forward_tool_call_delta
                                // documents why) so the GUI's tool row grows live
                                // while a giant argument (write_file `content`) is
                                // generated instead of the UI staying empty until
                                // the stream ends. The final id + full args still
                                // arrive only via the returned result, so nothing
                                // is duplicated.
                                if !partial.is_empty()
                                    && !cur["name"].as_str().map_or(true, |n| n.is_empty())
                                {
                                    // Buffered answer tokens go out before the
                                    // tool preview so the wire stays ordered.
                                    stream_emitted |= flush_delta_batch(
                                        &on_chunk,
                                        &mut delta_kind,
                                        &mut delta_buf,
                                        &mut delta_flushed_at,
                                    )?;
                                    if forward_tool_call_delta(
                                        &on_chunk,
                                        index,
                                        cur["name"].as_str().unwrap_or(""),
                                        cur["arguments"].as_str().unwrap_or(""),
                                        &mut last_tool_emit,
                                    )? {
                                        stream_emitted = true;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    "content_block_start" => {
                        let index = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                        let block = &json["content_block"];
                        if block.get("type").and_then(|v| v.as_str()) == Some("thinking") {
                            thinking_blocks.insert(index, serde_json::json!({
                                "type":"thinking", "thinking":"", "signature":""
                            }));
                        }
                        if block.get("type").and_then(|v| v.as_str()) == Some("redacted_thinking") {
                            thinking_blocks.insert(index, serde_json::json!({
                                "type":"redacted_thinking",
                                "data": block.get("data").and_then(|v| v.as_str()).unwrap_or(""),
                            }));
                        }
                        if block.get("type").and_then(|v| v.as_str()) == Some("tool_use") {
                            stream_emitted = true;
                            tc_map.insert(index, serde_json::json!({"id": block["id"], "name": block["name"], "arguments":""}));
                            // OpenAI's first tool delta carries id+name and
                            // forwards immediately; this is the anthropic
                            // equivalent — emit the call's birth (name known,
                            // empty arguments) so the tool card appears the
                            // moment the model starts the call, not when the
                            // first partial_json lands. Same throttle, same
                            // message shape as the input_json_delta forward.
                            if !block["name"].as_str().map_or(true, |n| n.is_empty()) {
                                stream_emitted |= flush_delta_batch(
                                    &on_chunk,
                                    &mut delta_kind,
                                    &mut delta_buf,
                                    &mut delta_flushed_at,
                                )?;
                                if forward_tool_call_delta(
                                    &on_chunk,
                                    index,
                                    block["name"].as_str().unwrap_or(""),
                                    "",
                                    &mut last_tool_emit,
                                )? {
                                    stream_emitted = true;
                                }
                            }
                        }
                    }
                    _ => {}
                }
                continue;
            }

            // finish_reason 常在最后一个 chunk 上且那时 delta 已空——必须在
            // delta 提取（空则 continue）之前捕获，否则截断信号被丢弃。
            if json["choices"][0]["finish_reason"].as_str() == Some("length") {
                truncated = true;
            }

            let delta = match json["choices"][0]["delta"].as_object() {
                Some(d) => d.clone(),
                None => continue,
            };

            // Emit content delta — batched (see DELTA_FLUSH_MS; type switch
            // flushes a pending reasoning batch first; stream_emitted only on
            // a real flush so the retry gate reflects what the UI saw).
            if let Some(content) = delta.get("content").and_then(|c| c.as_str()) {
                text.push_str(content);
                if let Some(journal) = turn_journal.as_mut() {
                    journal.append("content", content);
                }
                if delta_kind != 1 && !delta_buf.is_empty() {
                    stream_emitted |= flush_delta_batch(
                        &on_chunk,
                        &mut delta_kind,
                        &mut delta_buf,
                        &mut delta_flushed_at,
                    )?;
                }
                delta_kind = 1;
                delta_buf.push_str(content);
                let (gate_ms, gate_bytes) = delta_flush_gates();
                                    if delta_batch_due(&delta_buf, &delta_flushed_at, gate_ms, gate_bytes) {
                    stream_emitted |= flush_delta_batch(
                        &on_chunk,
                        &mut delta_kind,
                        &mut delta_buf,
                        &mut delta_flushed_at,
                    )?;
                }
            }

            // Emit reasoning deltas separately from content so the GUI can
            // render a live "thinking" card. DeepSeek/Qwen/GLM stream
            // `reasoning_content`; OpenAI-style responses use `reasoning`
            // (string, or an object with a text-part `content` array). The
            // reasoning text is intentionally NOT appended to `text`, so it
            // never leaks into the final answer or persisted messages.
            let reasoning = delta
                .get("reasoning_content")
                .and_then(|c| c.as_str())
                .map(|s| s.to_string())
                .or_else(|| match delta.get("reasoning") {
                    Some(r) => {
                        if let Some(s) = r.as_str() {
                            Some(s.to_string())
                        } else if let Some(parts) = r.get("content").and_then(|c| c.as_array()) {
                            let mut acc = String::new();
                            for p in parts {
                                if let Some(t) = p.get("text").and_then(|t| t.as_str()) {
                                    acc.push_str(t);
                                }
                            }
                            if acc.is_empty() {
                                None
                            } else {
                                Some(acc)
                            }
                        } else {
                            None
                        }
                    }
                    None => None,
                });
            if let Some(rc) = reasoning {
                if delta_kind != 2 && !delta_buf.is_empty() {
                    stream_emitted |= flush_delta_batch(
                        &on_chunk,
                        &mut delta_kind,
                        &mut delta_buf,
                        &mut delta_flushed_at,
                    )?;
                }
                delta_kind = 2;
                if let Some(journal) = turn_journal.as_mut() {
                    journal.append("reasoning", &rc);
                }
                delta_buf.push_str(&rc);
                let (gate_ms, gate_bytes) = delta_flush_gates();
                                    if delta_batch_due(&delta_buf, &delta_flushed_at, gate_ms, gate_bytes) {
                    stream_emitted |= flush_delta_batch(
                        &on_chunk,
                        &mut delta_kind,
                        &mut delta_buf,
                        &mut delta_flushed_at,
                    )?;
                }
            }

            // Accumulate tool_calls, forwarding throttled argument deltas so
            // the GUI shows the tool row growing live instead of sitting
            // silent while a giant argument (write_file `content`) is
            // generated — otherwise the UI only learns about the call when the
            // entire stream finishes, which reads as a frozen app. The final
            // id + full args still arrive via the returned result below.
            if let Some(tool_calls) = delta.get("tool_calls").and_then(|t| t.as_array()) {
                for tc in tool_calls {
                    let idx = tc["index"].as_u64().unwrap_or(0) as u32;
                    let cur = tc_map.entry(idx).or_insert_with(
                        || serde_json::json!({"id": "", "name": "", "arguments": ""}),
                    );
                    // Only forward when this delta actually added something
                    // (name, or appended arguments) — a delta that merely
                    // carries the id must not re-send an identical buffer.
                    let mut updated = false;
                    stream_emitted = true;
                    // HY4（workbuddy）每个 delta 都明确发 name 字段、后续为
                    // 空串：空串若也算更新会把首块的名字冲掉（2026-12-13 真机
                    // 取证：toolCalls 的 name=""、args 完整，调用因此全丢）。
                    // 只认非空覆盖，已有的 id/name 不许被空串冲掉。
                    if let Some(id) = tc["id"].as_str() {
                        if !id.is_empty() {
                            cur["id"] = serde_json::Value::String(id.to_string());
                        }
                    }
                    if let Some(name) = tc["function"]["name"].as_str() {
                        if !name.is_empty() {
                            cur["name"] = serde_json::Value::String(name.to_string());
                        }
                        updated = true;
                    }
                    if let Some(args) = tc["function"]["arguments"].as_str() {
                        cur["arguments"] = serde_json::Value::String(format!(
                            "{}{}",
                            cur["arguments"].as_str().unwrap_or(""),
                            args
                        ));
                        updated = true;
                    }
                    if updated && !cur["name"].as_str().map_or(true, |n| n.is_empty()) {
                        // Buffered answer tokens go out before the tool
                        // preview so the wire stays ordered.
                        stream_emitted |= flush_delta_batch(
                            &on_chunk,
                            &mut delta_kind,
                            &mut delta_buf,
                            &mut delta_flushed_at,
                        )?;
                        if forward_tool_call_delta(
                            &on_chunk,
                            idx,
                            cur["name"].as_str().unwrap_or(""),
                            cur["arguments"].as_str().unwrap_or(""),
                            &mut last_tool_emit,
                        )? {
                            stream_emitted = true;
                        }
                    }
                }
            }
        }
    }

        if let Some(error) = stream_error {
            if should_retry_stream_failure(stream_emitted, stream_attempt) {
                let wait = sleep_backoff(stream_attempt, None);
                send_status(Some(&on_chunk), "retrying", stream_attempt, LLM_STREAM_RETRY_MAX_ATTEMPTS, wait.as_millis() as u64, false);
                tokio::time::sleep(wait).await;
                // 流中断重试：出口本身刚才是通的（已收到响应头与部分字节），
                // 重试的是「同一个出口上的流」，因而照旧允许原路退避重试。
                resp = send_chat_request(&client, &url, &body, anthropic, &api_key, true, false, Some(&on_chunk)).await?;
                continue 'stream_attempts;
            }
            return Err(format!(                "{} (stream attempt {} of {}; response body failed before output: {})",
                error,
                stream_attempt,
                LLM_STREAM_RETRY_MAX_ATTEMPTS,
                if stream_emitted {
                    "output had already been emitted"
                } else {
                    "no output was emitted"
                },
            ));
        }
        // Stream complete: flush any pending token batch — the last <50ms of
        // text must reach the UI before the final result swaps in. The
        // emitted flag is dead here (the loop exits either way), only the
        // flush (and its cancel propagation) matters.
        let _ =
            flush_delta_batch(&on_chunk, &mut delta_kind, &mut delta_buf, &mut delta_flushed_at)?;
        break (text, usage, tc_map, thinking_blocks, truncated);
    };
    let (text, usage, tc_map, thinking_blocks, truncated) = loop_result;

    // Build tool_calls list
    let mut tool_calls: Vec<serde_json::Value> = Vec::new();
    for (_, tc) in tc_map.iter() {
        if tc["name"].as_str().map_or(false, |n| !n.is_empty()) {
            tool_calls.push(serde_json::json!({
                "id": tc["id"],
                "function": {
                    "name": tc["name"],
                    "arguments": tc["arguments"],
                }
            }));
        }
    }

    let thinking_blocks = anthropic_thinking_result_blocks(thinking_blocks);

    Ok(serde_json::json!({
        "text": text,
        "toolCalls": tool_calls,
        "thinkingBlocks": thinking_blocks,
        "usage": usage,
        "netRoute": served_route,
        "headersMs": headers_ms,
        "truncated": truncated
    }))
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Image Generation (OpenAI-compatible /images/generations)
// ═══════════════════════════════════════════════════════════════════════════════
// The GUI's generate_image tool (see IMAGE_GEN_TOOL_DEF in shared/toolDefs.ts)
// calls this command when the connected provider advertises text-to-image
// support. The API key is resolved from the secrets store like chat_stream — it
// never travels through the WebView. Images are returned as base64 data URLs to
// the frontend (which renders them as <img> cards); only compact metadata is
// ever fed back into the LLM context.

pub(crate) const IMAGE_GEN_TIMEOUT_SECS: u64 = 120;

#[derive(Deserialize)]
pub(crate) struct GenerateImageArgs {
    #[serde(default)]
    provider: String,
    model: String,
    #[serde(default, rename = "apiKey")]
    api_key: String,
    #[serde(default, rename = "baseUrl")]
    base_url: String,
    #[serde(default, rename = "secretKey")]
    secret_key: String,
    prompt: String,
    #[serde(default)]
    n: Option<u32>,
    #[serde(default)]
    size: String,
    #[serde(default, rename = "proxyUrl")]
    proxy_url: String,
    #[serde(default, rename = "proxyBypassProviders")]
    proxy_bypass_providers: Vec<String>,
}

pub(crate) fn image_proxy_url(args: &GenerateImageArgs) -> Option<&str> {
    if args.proxy_url.trim().is_empty()
        || proxy_matches(&args.provider, &args.proxy_bypass_providers)
    {
        None
    } else {
        Some(args.proxy_url.trim())
    }
}

/// 按签名判定图片 MIME；不认识返回 None（与 TS 侧 sniffImageMime 同判据）。
/// 与下方 sniff_image_mime 的区别：那个服务于「确定是图片、只差细分格式」的
/// 场景（生成图占位），不认识时回落 image/png；这里要回答「到底是不是图片」，
/// 所以必须有「不是」这个答案。
pub(crate) fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") && bytes.len() >= 14 {
        Some("image/bmp")
    } else {
        None
    }
}

pub(crate) fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        "image/png"
    }
}

/// P2-3（2026-11-13 性能审计）：从图片字节头读固有尺寸，不解码像素。
/// 生成图卡片在 asset:// 图片下载完成前按这个比例占位；旧快照 / 远程 URL
/// 载荷读不到尺寸时字段缺省，UI 退回原来的「加载后才知道多大」。
pub(crate) fn sniff_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let dims = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        if bytes.get(12..16)? != b"IHDR" {
            return None;
        }
        let w = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
        let h = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
        Some((w, h))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        let w = u16::from_le_bytes(bytes.get(6..8)?.try_into().ok()?) as u32;
        let h = u16::from_le_bytes(bytes.get(8..10)?.try_into().ok()?) as u32;
        Some((w, h))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        webp_dimensions(bytes)
    } else if bytes.starts_with(b"\xff\xd8") {
        jpeg_dimensions(bytes)
    } else {
        None
    };
    dims.filter(|(w, h)| *w > 0 && *h > 0)
}

pub(crate) fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    match bytes.get(12..16)? {
        b"VP8 " => {
            // Lossy: 3-byte frame tag, 3-byte start code, then 14-bit width/height.
            if bytes.get(23..26)? != b"\x9d\x01\x2a" {
                return None;
            }
            let w = u16::from_le_bytes(bytes.get(26..28)?.try_into().ok()?) as u32 & 0x3fff;
            let h = u16::from_le_bytes(bytes.get(28..30)?.try_into().ok()?) as u32 & 0x3fff;
            Some((w, h))
        }
        b"VP8L" => {
            // Lossless: signature byte, then 14+14 bits of (size - 1).
            if *bytes.get(20)? != 0x2f {
                return None;
            }
            let bits = u32::from_le_bytes(bytes.get(21..25)?.try_into().ok()?);
            Some((1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)))
        }
        b"VP8X" => {
            // Extended: flags/reserved, then two 24-bit (canvas size - 1) fields.
            let le24 = |at: usize| -> Option<u32> {
                let b = bytes.get(at..at + 3)?;
                Some(b[0] as u32 | (b[1] as u32) << 8 | (b[2] as u32) << 16)
            };
            Some((1 + le24(24)?, 1 + le24(27)?))
        }
        _ => None,
    }
}

pub(crate) fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 1 < bytes.len() {
        if bytes[i] != 0xff {
            i += 1;
            continue;
        }
        let mut marker_at = i + 1;
        while bytes.get(marker_at) == Some(&0xff) {
            marker_at += 1;
        }
        let marker = *bytes.get(marker_at)?;
        // Standalone markers (RSTn / SOI / EOI / TEM) carry no length field.
        if (0xd0..=0xd9).contains(&marker) || marker == 0x01 {
            i = marker_at + 1;
            continue;
        }
        let len_at = marker_at + 1;
        let len = u16::from_be_bytes(bytes.get(len_at..len_at + 2)?.try_into().ok()?) as usize;
        if len < 2 {
            return None;
        }
        // SOF0-15 carry the frame size; C4/C8/CC are DHT/JPG/DAC, not frames.
        if (0xc0..=0xcf).contains(&marker) && marker != 0xc4 && marker != 0xc8 && marker != 0xcc {
            let h = u16::from_be_bytes(bytes.get(len_at + 3..len_at + 5)?.try_into().ok()?) as u32;
            let w = u16::from_be_bytes(bytes.get(len_at + 5..len_at + 7)?.try_into().ok()?) as u32;
            return Some((w, h));
        }
        i = len_at + len;
    }
    None
}

/// Generated-image disk cache (~/.pure/cache/generated-images). Content-
/// addressed (sha256 prefix): the same bytes never write twice, and the file
/// outlives the session so replay renders from disk. MB-scale base64 used to
/// ride IPC → snapshot → replay three times per image.
pub(crate) fn generated_image_cache_dir() -> PathBuf {
    let base = std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("generated-images")
}

pub(crate) fn store_generated_image(bytes: &[u8], mime: &str) -> Option<PathBuf> {
    let dir = generated_image_cache_dir();
    let path = dir.join(format!("{}.{}", &sha256_hex(bytes)[..16], generated_image_ext(mime)));
    if path.exists() {
        return Some(path);
    }
    fs::create_dir_all(&dir).ok()?;
    fs::write(&path, bytes).ok()?;
    Some(path)
}

pub(crate) fn generated_image_ext(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    }
}

/// Generate images via the provider's OpenAI-compatible `/images/generations`
/// endpoint. Successful b64 payloads are stored to the disk cache and returned
/// as an absolute `path` (the UI renders via asset://); only when the disk
/// write fails does the response degrade to the legacy inline `dataUrl`.
/// Mirror of chat_stream's key resolution + proxy handling; the raw payload
/// never enters the LLM context (the frontend keeps it out of ToolResult.result).
#[tauri::command]
pub(crate) async fn generate_image(args: GenerateImageArgs) -> Result<serde_json::Value, String> {
    let prompt = args.prompt.trim();
    if prompt.is_empty() {
        return Err("generate_image: prompt is required".to_string());
    }
    let n = args.n.unwrap_or(1).clamp(1, 4);

    let secrets = load_secrets()?;
    let api_key = resolve_api_key(&secrets, &args.api_key, &args.secret_key, true);

    let base_url = if args.base_url.trim().is_empty() {
        "https://api.openai.com/v1".to_string()
    } else {
        args.base_url.trim_end_matches('/').to_string()
    };
    let url = format!("{}/images/generations", base_url);
    let client = build_http_client(
        std::time::Duration::from_secs(IMAGE_GEN_TIMEOUT_SECS),
        image_proxy_url(&args),
    )?;

    // dall-e-2/3 accept response_format: b64_json; gpt-image-1 REJECTS it
    // (400) and returns base64 by default — so the field is only sent for
    // legacy models. Providers that answer with a URL are still handled below
    // (the frontend renders the https URL as the <img> src).
    let is_gpt_image = args.model.trim().to_ascii_lowercase().starts_with("gpt-image");
    let mut body = serde_json::json!({ "model": args.model, "prompt": prompt, "n": n });
    if !is_gpt_image {
        body["response_format"] = serde_json::json!("b64_json");
    }
    if !args.size.trim().is_empty() {
        body["size"] = serde_json::json!(args.size.trim());
    }

    let mut request = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&body);
    if !api_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {}", api_key));
    }
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(IMAGE_GEN_TIMEOUT_SECS),
        request.send(),
    )
    .await
    .map_err(|_| {
        format!(
            "generate_image: the image API did not respond within {}s (network or server issue) — try again or fall back to SVG.",
            IMAGE_GEN_TIMEOUT_SECS
        )
    })?
    .map_err(|e| format!("generate_image: request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "generate_image: HTTP {} {}: {}",
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            text
        ));
    }
    let payload: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("generate_image: parse response: {}", e))?;

    let items = payload["data"].as_array().cloned().unwrap_or_default();
    if items.is_empty() {
        return Err("generate_image: the image API returned no images".to_string());
    }

    let mut images: Vec<serde_json::Value> = Vec::new();
    for item in items {
        let mime_hint = item
            .get("mime_type")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        if let Some(b64) = item.get("b64_json").and_then(|v| v.as_str()) {
            let bytes = match base64::engine::general_purpose::STANDARD.decode(b64) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let mime = mime_hint.unwrap_or_else(|| sniff_image_mime(&bytes).to_string());
            let dims = sniff_image_dimensions(&bytes);
            // 落盘 + 回绝对路径:MB 级 base64 不再走 IPC、会话快照、重放三条
            // 链(前端经 asset:// 渲染磁盘文件)。写盘失败才降级回内联 dataUrl,
            // 工具不因 cache 目录不可写而废。
            let mut image = match store_generated_image(&bytes, &mime) {
                Some(path) => serde_json::json!({
                    "path": path.to_string_lossy(),
                    "mimeType": mime,
                    "sizeBytes": bytes.len(),
                }),
                None => serde_json::json!({
                    "dataUrl": format!("data:{};base64,{}", mime, b64),
                    "mimeType": mime,
                    "sizeBytes": bytes.len(),
                }),
            };
            if let (Some((w, h)), Some(object)) = (dims, image.as_object_mut()) {
                object.insert("width".to_string(), serde_json::json!(w));
                object.insert("height".to_string(), serde_json::json!(h));
            }
            images.push(image);
        } else if let Some(url) = item.get("url").and_then(|v| v.as_str()) {
            let mime = mime_hint.unwrap_or_else(|| "image/png".to_string());
            images.push(serde_json::json!({ "dataUrl": url, "mimeType": mime, "sizeBytes": 0 }));
        }
    }
    if images.is_empty() {
        return Err("generate_image: the image API returned no usable images".to_string());
    }
    Ok(serde_json::json!({ "images": images }))
}

#[cfg(test)]
mod generate_image_tests {
    use super::*;

    #[test]
    fn generated_image_ext_matches_mime() {
        assert_eq!(generated_image_ext("image/jpeg"), "jpg");
        assert_eq!(generated_image_ext("image/webp"), "webp");
        assert_eq!(generated_image_ext("image/gif"), "gif");
        assert_eq!(generated_image_ext("image/png"), "png");
        assert_eq!(generated_image_ext(""), "png");
    }

    #[test]
    fn session_ids_are_path_safe() {
        assert!(validate_session_id("session_123-ok").is_ok());
        assert!(validate_session_id("").is_err());
        assert!(validate_session_id("../escape").is_err());
        assert!(validate_session_id("session/name").is_err());
        assert!(validate_session_id("session name").is_err());
        assert!(validate_session_id(&"a".repeat(129)).is_err());
    }

    #[test]
    fn message_sidecar_append_and_tail_rewrite_round_trip() {
        // P0 续（2026-11-30）：messages.jsonl 的追加/尾部重写/读回合并。
        let _guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!(
            "pure-msgsidecar-{}-{}",
            std::process::id(),
            test_tmp_tag()
        ));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        let session_id = format!(
            "msgsidecar{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let message = |content: &str| serde_json::json!({ "role": "user", "content": content });

        save_session_messages_sync(&session_id, 0, vec![message("a"), message("b")], true).unwrap();
        save_session_messages_sync(&session_id, 2, vec![message("c")], false).unwrap();
        let header = serde_json::json!({
            "version": 3,
            "revision": 1,
            "modelContext": { "messages": [] },
            "events": [],
            "transcript": [],
            "uiState": {}
        });
        save_session_with_messages_impl(
            session_id.clone(),
            header,
            Some(String::new()),
            None,
            None,
            Some(3),
            Some("切片会话".to_string()),
        )
        .unwrap();

        let loaded = load_session_impl(session_id.clone()).unwrap().unwrap();
        let messages = loaded["snapshot"]["modelContext"]["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[2]["content"], "c");
        assert_eq!(loaded["snapshot"]["messageStorage"], "jsonl");

        // 尾部替换：从 offset 1 重写，不是再追加一条。
        save_session_messages_sync(&session_id, 1, vec![message("b2")], true).unwrap();
        let rewritten = load_session_impl(session_id.clone()).unwrap().unwrap();
        let messages = rewritten["snapshot"]["modelContext"]["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["content"], "b2");

        // offset 与侧车条数不一致时必须拒绝，避免把账拼错位。
        let error = save_session_messages_sync(&session_id, 9, vec![], false).unwrap_err();
        assert!(error.contains("does not match"), "{error}");

        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn save_session_rejects_stale_revision() {
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-session-revision-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let revision_session_dir = home.join(".pure").join("sessions").join("revisiontest");
        let _ = fs::remove_dir_all(&revision_session_dir);
        let index_path = sessions_dir().join("index.json");
        let _ = fs::remove_file(&index_path);
        let revision_session_id = format!("revisiontest{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let session_dir = sessions_dir().join(&revision_session_id);
        let _ = fs::remove_dir_all(&session_dir);
        fs::create_dir_all(&session_dir).unwrap();
        let snapshot = |revision: u64, content: &str| {
            serde_json::json!({
                "version": 3,
                "revision": revision,
                "modelContext": { "messages": [{ "role": "user", "content": content }] },
                "events": [],
                "transcript": [],
                "uiState": {}
            })
        };
        let first_save = save_session_impl(revision_session_id.clone(), snapshot(2, "new"), Some(String::new()), None, None);
        assert!(first_save.is_ok(), "first save failed: {first_save:?}");
        let error = save_session_impl(revision_session_id.clone(), snapshot(1, "old"), Some(String::new()), None, None).unwrap_err();
        assert_eq!(error, "stale session revision");
        let stored = load_session_impl(revision_session_id).unwrap().unwrap();
        assert_eq!(stored["snapshot"]["revision"], 2);
        assert_eq!(stored["snapshot"]["modelContext"]["messages"][0]["content"], "new");
        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn save_session_drops_top_level_messages_but_keeps_title_and_legacy_readback() {
        // P0-3（2026-11-13 性能审计）：新档不再把 snapshot.modelContext.messages
        // 复制进顶层 messages——文件里只留快照一份；索引 title/message_count
        // 改从 snapshot 取；旧档（顶层 messages + 无 snapshot）的回退读取不受影响。
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-session-p03-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let _ = fs::remove_file(sessions_dir().join("index.json"));
        let session_id = format!("p03test{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let session_dir = sessions_dir().join(&session_id);
        let _ = fs::remove_dir_all(&session_dir);
        fs::create_dir_all(&session_dir).unwrap();
        let snapshot = serde_json::json!({
            "version": 3,
            "revision": 1,
            "modelContext": { "messages": [
                { "role": "user", "content": "纪要标题测试" },
                { "role": "assistant", "content": "好的" }
            ] },
            "events": [],
            "transcript": [],
            "uiState": {}
        });
        save_session_impl(session_id.clone(), snapshot, Some(String::new()), None, None).unwrap();

        // 新档：顶层 messages 整个缺席（skip），快照内消息完好。
        let raw: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(session_dir.join("session.json")).unwrap()).unwrap();
        assert!(raw.get("messages").is_none(), "top-level messages must be skipped, got {:?}", raw.get("messages"));
        assert_eq!(raw["snapshot"]["modelContext"]["messages"].as_array().unwrap().len(), 2);
        assert_eq!(raw["messageCount"], 2);

        // 索引 title 从 snapshot 提取（首条用户消息裁剪）。
        let stored = load_session_impl(session_id.clone()).unwrap().unwrap();
        let index_raw = fs::read_to_string(sessions_dir().join("index.json")).unwrap();
        let index: serde_json::Value = serde_json::from_str(&index_raw).unwrap();
        let entry = index.as_array().unwrap().iter().find(|item| item["id"] == session_id.as_str()).unwrap();
        assert!(entry["title"].as_str().unwrap_or_default().contains("纪要标题"));
        assert_eq!(entry["messageCount"], 2);
        assert_eq!(stored["snapshot"]["modelContext"]["messages"][0]["content"], "纪要标题测试");

        // 旧档回退：顶层 messages + 无 snapshot 的旧 session.json 仍可读——
        // fallback 把顶层副本拼进 v1 形状的 snapshot 返回。
        let legacy = serde_json::json!({
            "messages": [ { "role": "user", "content": "旧档消息" } ],
            "updatedAt": 1_700_000_000_000u64,
            "messageCount": 1,
            "workspace": "",
            "model": "",
            "provider": ""
        });
        fs::write(session_dir.join("session.json"), serde_json::to_string_pretty(&legacy).unwrap()).unwrap();
        let legacy_loaded = load_session_impl(session_id).unwrap().unwrap();
        assert_eq!(legacy_loaded["snapshot"]["messages"][0]["content"], "旧档消息");

        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn corrupt_index_self_heals_from_disk_instead_of_orphaning_sessions() {
        // 2026-11-17 会话索引三锁：index.json 过去裸 fs::write，强杀/断电窗口
        // 内截断损坏 → 读取退化空列表 → 下一次保存只写回当前会话，其余历史
        // 会话从侧栏集体消失（数据在盘上、UI 永久不可达，用户视角即「历史
        // 会话没了」）。三把锁：损坏后读取自愈重建；损坏后保存不再孤儿化
        // 其他会话；索引缺失同样从盘重建。
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-session-idxheal-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let _ = fs::remove_file(sessions_dir().join("index.json"));
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let id_a = format!("idxheala{stamp}");
        let id_b = format!("idxhealb{stamp}");
        let snapshot_for = |content: &str| serde_json::json!({
            "version": 3,
            "revision": 1,
            "modelContext": { "messages": [{ "role": "user", "content": content }] },
            "events": [],
            "transcript": [],
            "uiState": {}
        });
        save_session_impl(id_a.clone(), snapshot_for("会话甲"), Some(String::new()), None, None).unwrap();
        save_session_impl(id_b.clone(), snapshot_for("会话乙"), Some(String::new()), None, None).unwrap();

        let contains_both = |list: &Vec<serde_json::Value>| {
            list.iter().any(|s| s["id"] == id_a.as_str()) && list.iter().any(|s| s["id"] == id_b.as_str())
        };

        // 锁 1：损坏的索引在读取时自愈——列表返回两个会话，盘上索引被写回。
        fs::write(sessions_dir().join("index.json"), "{corrupted json").unwrap();
        let loaded = load_session_list_impl().unwrap();
        assert!(contains_both(&loaded), "healed list must contain both sessions: {loaded:?}");
        let healed: Vec<SessionMeta> =
            serde_json::from_str(&fs::read_to_string(sessions_dir().join("index.json")).unwrap()).unwrap();
        assert_eq!(healed.len(), 2, "index rewritten with both sessions");

        // 锁 2：损坏后的保存不再孤儿化——保存 A 的索引更新以盘上重建为基座，
        // B 仍在索引里（旧实现这里会只剩 A，B 永久消失）。
        fs::write(sessions_dir().join("index.json"), "truncated").unwrap();
        save_session_impl(id_a.clone(), snapshot_for("会话甲二"), Some(String::new()), None, None).unwrap();
        let after_save: Vec<SessionMeta> =
            serde_json::from_str(&fs::read_to_string(sessions_dir().join("index.json")).unwrap()).unwrap();
        assert_eq!(after_save.len(), 2, "save must not orphan the other session");
        assert!(after_save.iter().any(|s| s.id == id_b));

        // 锁 3：索引整个丢失（被清理工具删掉）——读取时从盘重建，不空手。
        let _ = fs::remove_file(sessions_dir().join("index.json"));
        let reloaded = load_session_list_impl().unwrap();
        assert!(contains_both(&reloaded), "missing index must rebuild from disk: {reloaded:?}");

        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn agent_activities_sidecar_roundtrip_overrides_snapshot_and_survives_corruption() {
        // P0-1 根治刀（2026-11-13 性能审计）：活动流写独立 sidecar，读路径
        // 用它覆盖快照内嵌值；缺失回退内嵌、损坏降级内嵌、会话已删不复活。
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-session-p01-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let _ = fs::remove_file(sessions_dir().join("index.json"));
        let session_id = format!("p01test{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let session_dir = sessions_dir().join(&session_id);
        let _ = fs::remove_dir_all(&session_dir);
        fs::create_dir_all(&session_dir).unwrap();
        let snapshot = serde_json::json!({
            "version": 3, "revision": 1,
            "modelContext": { "messages": [{ "role": "user", "content": "hi" }] },
            "events": [], "transcript": [],
            "uiState": { "agentActivities": [{ "callId": "old", "agentName": "researcher" }] }
        });
        save_session_impl(session_id.clone(), snapshot, Some(String::new()), None, None).unwrap();

        // 会话未删时：sidecar 值覆盖快照内嵌值。
        let fresh = serde_json::json!([{ "callId": "new", "agentName": "ui_designer", "state": "active" }]);
        save_session_agent_activities_sync(&session_id, fresh.clone()).unwrap();
        assert!(agent_activities_path(&session_id).exists());
        let loaded = load_session_impl(session_id.clone()).unwrap().unwrap();
        assert_eq!(loaded["snapshot"]["uiState"]["agentActivities"][0]["callId"], "new");

        // 损坏 sidecar：静默回退快照内嵌值，不报错不丢会话。
        fs::write(agent_activities_path(&session_id), "{broken").unwrap();
        let loaded_degraded = load_session_impl(session_id.clone()).unwrap().unwrap();
        assert_eq!(loaded_degraded["snapshot"]["uiState"]["agentActivities"][0]["callId"], "old");

        // 会话已删：sidecar 写入不再复活目录。
        fs::remove_dir_all(&session_dir).unwrap();
        assert!(save_session_agent_activities_sync(&session_id, fresh).is_ok());
        assert!(!agent_activities_path(&session_id).exists());

        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn save_session_reads_meta_sidecar_instead_of_parsing_the_whole_file() {
        // A1（2026-11-13 性能审计）：revision/model/provider 从 meta.json 读，
        // 保存不再解析整份 session.json。反证：磁盘上的 session.json 自称
        // revision 99，若保存仍整份解析，本次保存会被 stale revision 拒绝。
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-session-meta-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let _ = fs::remove_file(sessions_dir().join("index.json"));
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let snapshot = |revision: u64| {
            serde_json::json!({
                "version": 3,
                "revision": revision,
                "modelContext": { "messages": [{ "role": "user", "content": "meta" }] },
                "events": [],
                "transcript": [],
                "uiState": {}
            })
        };

        let session_id = format!("metatest{}", stamp);
        let session_dir = sessions_dir().join(&session_id);
        fs::create_dir_all(&session_dir).unwrap();
        fs::write(
            session_dir.join("session.json"),
            serde_json::json!({
                "messageCount": 1,
                "updatedAt": 1u64,
                "workspace": "",
                "model": "disk-model",
                "provider": "",
                "snapshot": snapshot(99),
            })
            .to_string(),
        )
        .unwrap();
        write_session_meta(
            &session_id,
            &SessionMetaSidecar { revision: 3, model: "meta-model".to_string(), provider: "meta-provider".to_string() },
        )
        .unwrap();

        // revision 5 > meta 的 3：允许保存；model=None 时保留 meta 里的覆盖。
        save_session_impl(session_id.clone(), snapshot(5), Some(String::new()), None, None).unwrap();
        let meta = read_session_meta(&session_id).unwrap();
        assert_eq!(meta.revision, 5);
        assert_eq!(meta.model, "meta-model");
        assert_eq!(meta.provider, "meta-provider");

        // 旧档（无 meta）：仍走一次整份解析，stale 判定照旧；合法保存后补写 meta。
        let legacy_id = format!("metatestlegacy{}", stamp);
        let legacy_dir = sessions_dir().join(&legacy_id);
        fs::create_dir_all(&legacy_dir).unwrap();
        fs::write(
            legacy_dir.join("session.json"),
            serde_json::json!({
                "messageCount": 1,
                "updatedAt": 1u64,
                "workspace": "",
                "model": "legacy-model",
                "provider": "",
                "snapshot": snapshot(7),
            })
            .to_string(),
        )
        .unwrap();
        let stale = save_session_impl(legacy_id.clone(), snapshot(6), Some(String::new()), None, None).unwrap_err();
        assert_eq!(stale, "stale session revision");
        save_session_impl(legacy_id.clone(), snapshot(8), Some(String::new()), None, None).unwrap();
        let legacy_meta = read_session_meta(&legacy_id).unwrap();
        assert_eq!(legacy_meta.revision, 8);
        assert_eq!(legacy_meta.model, "legacy-model", "旧档的模型覆盖必须被带进 meta");

        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn deleting_a_session_removes_only_its_attachments_directory() {
        // A4（2026-11-13 性能审计）：图片附件目录在 sessions 之外，必须随会话
        // 一起删除，否则每删一个会话就留一份孤儿原图。
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-session-attach-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let session_id = format!("attachtest{stamp}");
        let other_id = format!("attachtestother{stamp}");
        fs::create_dir_all(sessions_dir().join(&session_id)).unwrap();
        fs::create_dir_all(sessions_dir().join(&other_id)).unwrap();
        let dir = attachments_dir().join(safe_session_component(&session_id));
        let other_dir = attachments_dir().join(safe_session_component(&other_id));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&other_dir).unwrap();
        fs::write(dir.join("shot.png"), b"x").unwrap();

        cleanup_session_files(&session_id).unwrap();
        assert!(!dir.exists(), "被删会话的附件目录必须一起走");
        assert!(other_dir.exists(), "别的会话的附件不能被误删");

        // delete_all 那一路：附件根整根清空。
        cleanup_all_session_files(&sessions_dir(), &[other_id]).unwrap();
        assert!(!attachments_dir().exists());

        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn checkpoint_save_load_cleanup_roundtrip() {
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-checkpoint-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        let parent = format!("parent{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let branch = format!("sub_{}_researcher_ab12", parent);
        let checkpoint = |turns: u64| serde_json::json!({
            "version": 1,
            "label": "subagent_interrupted",
            "state": { "messages": [{ "role": "user", "content": "cp" }], "turnCount": turns },
            "createdAt": 1
        });
        // 两支各存一档：本名（父回合）+ sub_ 前缀支。
        assert!(save_checkpoint_impl(parent.clone(), checkpoint(3)).is_ok());
        assert!(save_checkpoint_impl(branch.clone(), checkpoint(12)).is_ok());
        let loaded = load_session_checkpoints_impl(parent.clone()).unwrap();
        assert_eq!(loaded.len(), 2, "own + branch checkpoints both load: {loaded:?}");
        let ids: Vec<&str> = loaded.iter().map(|e| e["sessionId"].as_str().unwrap()).collect();
        assert!(ids.contains(&parent.as_str()));
        assert!(ids.contains(&branch.as_str()));
        // 覆写语义：同键重存（FSStore 同款 version 定名）后仍是一份、内容取新。
        assert!(save_checkpoint_impl(branch.clone(), checkpoint(13)).is_ok());
        let reloaded = load_session_checkpoints_impl(parent.clone()).unwrap();
        assert_eq!(reloaded.len(), 2);
        let branch_entry = reloaded.iter().find(|e| e["sessionId"] == serde_json::json!(branch)).unwrap();
        assert_eq!(branch_entry["checkpoint"]["state"]["turnCount"], 13);
        // 别的会话的断点不被串走。
        assert!(load_session_checkpoints_impl("otherparent".to_string()).unwrap().is_empty());
        // 清扫：本名 + 前缀支一起走，别家不动。
        assert!(cleanup_session_checkpoints(&parent).is_ok());
        assert!(load_session_checkpoints_impl(parent.clone()).unwrap().is_empty());
        assert!(save_checkpoint_impl(format!("sub_otherparent_x_y"), checkpoint(1)).is_ok());
        assert!(cleanup_session_checkpoints(&parent).is_ok());
        assert!(!load_session_checkpoints_impl("otherparent".to_string()).unwrap().is_empty());
        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn workspace_override_wins_over_session_snapshot_workspace() {
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!("pure-session-workspace-{}-{}", std::process::id(), test_tmp_tag()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let workspace_session_id = format!("workspacetest{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let session_dir = sessions_dir().join(&workspace_session_id);
        let _ = fs::remove_dir_all(&session_dir);
        fs::create_dir_all(&session_dir).unwrap();
        let existing_session = session_dir.join("session.json");
        let _ = fs::remove_file(existing_session);
        let index_path = sessions_dir().join("index.json");
        let _ = fs::remove_file(&index_path);
        let snapshot = serde_json::json!({
            "version": 3,
            "revision": 1,
            "modelContext": { "messages": [{ "role": "user", "content": "workspace" }] },
            "events": [],
            "transcript": [],
            "uiState": {}
        });
        let first_save = save_session_impl(workspace_session_id.clone(), snapshot, Some("/old/workspace".to_string()), None, None);
        assert!(first_save.is_ok(), "first save failed: {first_save:?}");
        let workspace_save = save_session_workspace_sync(&workspace_session_id, "/new/workspace");
        assert!(workspace_save.is_ok(), "workspace save failed: {workspace_save:?}");
        let loaded = load_session_impl(workspace_session_id.clone()).unwrap().unwrap();
        assert_eq!(loaded["workspace"], "/new/workspace");
        let workspace_path = workspace_override_path(&workspace_session_id);
        assert!(workspace_path.exists());
        assert_eq!(load_session_workspace(&workspace_session_id).unwrap(), "/new/workspace");
        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn sniff_detects_png_jpeg_gif_webp() {
        assert_eq!(sniff_image_mime(b"\x89PNG\r\n\x1a\n...."), "image/png");
        assert_eq!(sniff_image_mime(b"\xff\xd8\xff\xe0...."), "image/jpeg");
        assert_eq!(sniff_image_mime(b"GIF89a...."), "image/gif");
        assert_eq!(sniff_image_mime(b"RIFF....WEBP...."), "image/webp");
        assert_eq!(sniff_image_mime(b"not an image"), "image/png");
    }

    #[test]
    fn sniff_dimensions_reads_png_gif_webp_and_jpeg() {
        // PNG: signature, chunk length, "IHDR", then width/height (big-endian).
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend_from_slice(&[0, 0, 0, 13]);
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&1024u32.to_be_bytes());
        png.extend_from_slice(&768u32.to_be_bytes());
        assert_eq!(sniff_image_dimensions(&png), Some((1024, 768)));

        // GIF: 16-bit little-endian logical screen size.
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&[4, 0, 5, 0, 0, 0, 0]);
        assert_eq!(sniff_image_dimensions(&gif), Some((4, 5)));

        // WebP VP8X: 24-bit little-endian (canvas size - 1) fields.
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&[0, 0, 0, 0]);
        webp.extend_from_slice(b"WEBPVP8X");
        webp.extend_from_slice(&[0, 0, 0, 0]);
        webp.extend_from_slice(&[0, 0, 0, 0]);
        webp.extend_from_slice(&[0xff, 0x03, 0x00]);
        webp.extend_from_slice(&[0xff, 0x02, 0x00]);
        assert_eq!(sniff_image_dimensions(&webp), Some((1024, 768)));

        // WebP VP8L: signature byte + 14-bit (size - 1) pairs.
        let mut lossless = b"RIFF".to_vec();
        lossless.extend_from_slice(&[0, 0, 0, 0]);
        lossless.extend_from_slice(b"WEBPVP8L");
        lossless.extend_from_slice(&[0, 0, 0, 0]);
        lossless.push(0x2f);
        let w = 320u32 - 1;
        let h = 200u32 - 1;
        lossless.extend_from_slice(&(w | (h << 14)).to_le_bytes());
        assert_eq!(sniff_image_dimensions(&lossless), Some((320, 200)));

        // JPEG: skip APP0, then read the SOF0 frame header.
        let mut jpeg = b"\xff\xd8".to_vec();
        jpeg.extend_from_slice(&[0xff, 0xe0, 0x00, 0x10]);
        jpeg.extend_from_slice(&[0u8; 14]);
        jpeg.extend_from_slice(&[0xff, 0xc0, 0x00, 0x11, 0x08]);
        jpeg.extend_from_slice(&480u16.to_be_bytes());
        jpeg.extend_from_slice(&640u16.to_be_bytes());
        jpeg.push(0x03);
        assert_eq!(sniff_image_dimensions(&jpeg), Some((640, 480)));

        // Unknown containers and truncated bytes must not invent a size.
        assert_eq!(sniff_image_dimensions(b"not an image"), None);
        assert_eq!(sniff_image_dimensions(b"\x89PNG\r\n\x1a\n"), None);
        assert_eq!(sniff_image_dimensions(b"\xff\xd8\xff\xe0"), None);
    }

    #[test]
    fn proxy_bypass_matches_provider() {
        let args = GenerateImageArgs {
            provider: "openai".to_string(),
            model: "gpt-image-1".to_string(),
            api_key: String::new(),
            base_url: String::new(),
            secret_key: String::new(),
            prompt: "a puppy".to_string(),
            n: Some(1),
            size: String::new(),
            proxy_url: "socks5://127.0.0.1:1080".to_string(),
            proxy_bypass_providers: vec!["openai".to_string()],
        };
        assert!(image_proxy_url(&args).is_none());
        let args2 = GenerateImageArgs { proxy_bypass_providers: Vec::new(), ..args };
        assert_eq!(image_proxy_url(&args2), Some("socks5://127.0.0.1:1080"));
    }
}
