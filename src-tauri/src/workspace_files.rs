// src-tauri/src/workspace_files.rs
// 从 lib.rs 按域拆出（P4-1）：批量替换/临时工作区/paste/观测日志。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  Replace Files (batch string replacement)
// ═══════════════════════════════════════════════════════════════════════════════

#[tauri::command]
pub(crate) async fn replace_files(
    workspace: String,
    files: Vec<String>,
    old_string: String,
    new_string: String,
    allow_multiple: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || replace_files_impl(&workspace, files, &old_string, &new_string, allow_multiple)).await
}

pub(crate) fn replace_files_impl(
    workspace: &str,
    files: Vec<String>,
    old_string: &str,
    new_string: &str,
    allow_multiple: Option<bool>,
) -> Result<String, String> {
    if files.is_empty() {
        return Err("No files specified".to_string());
    }

    let multi = allow_multiple.unwrap_or(false);
    let mut results: Vec<String> = Vec::new();
    let mut total_occurrences = 0usize;
    let mut errors = 0usize;

    for file_path in &files {
        let full = match resolve(&workspace, file_path) {
            Ok(f) => f,
            Err(e) => {
                results.push(format!("✗ {}: {}", file_path, e));
                errors += 1;
                continue;
            }
        };

        let text = match fs::read_to_string(&full) {
            Ok(t) => t,
            Err(e) => {
                results.push(format!("✗ {}: read failed — {}", file_path, e));
                errors += 1;
                continue;
            }
        };

        let occurrences = text.matches(&old_string).count();

        if occurrences == 0 {
            results.push(format!("− {}: string not found", file_path));
            continue;
        }

        if occurrences > 1 && !multi {
            results.push(format!(
                "✗ {}: found {} occurrences — set allowMultiple:true or narrow match",
                file_path, occurrences
            ));
            errors += 1;
            continue;
        }

        let new_text = if multi {
            text.replace(&old_string, &new_string)
        } else {
            text.replacen(&old_string, &new_string, 1)
        };

        if let Err(e) = fs::write(&full, &new_text) {
            results.push(format!("✗ {}: write failed — {}", file_path, e));
            errors += 1;
        } else {
            crate::file_tools::invalidate_read_cache_path(&full);
            let n = if multi { occurrences } else { 1 };
            results.push(format!("✓ {}: replaced {} occurrence(s)", file_path, n));
            total_occurrences += n;
        }
    }

    let summary = format!(
        "{} file(s) processed, {} replacement(s), {} error(s)",
        files.len(),
        total_occurrences,
        errors
    );

    Ok(format!("{}\n{}", summary, results.join("\n")))
}

// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
//  Application Workspace (~/.pure/workspace/<session-id>/)
// ═══════════════════════════════════════════════════════════════════════════════

/// User home directory. Windows does NOT set `HOME` (only `USERPROFILE`), so
/// checking `HOME` alone would silently fall back to the process CWD and turn
/// every saved path into a CWD-relative path the agent cannot resolve.
pub(crate) fn pure_home_dir() -> String {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string())
}

/// Application-owned space for per-session working directories and input
/// artifacts (pasted text, dropped files). Everything lives under
/// ~/.pure/workspace so the agent can read every attachment with its exact
/// absolute path (the GUI prompt tells the model these paths are valid).
pub(crate) fn application_tmp_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("workspace")
}

pub(crate) fn safe_session_component(session_id: &str) -> String {
    // Encode every byte instead of replacing punctuation with `_`; replacement
    // could make distinct session IDs map to the same temporary directory.
    let encoded: String = session_id.bytes().map(|b| format!("{:02x}", b)).collect();
    if encoded.is_empty() {
        "session".to_string()
    } else {
        encoded
    }
}

#[tauri::command]
pub(crate) fn get_tmp_workspace(session_id: String) -> Result<String, String> {
    if session_id.trim().is_empty() {
        return Err("session id is required".to_string());
    }
    let workspace = application_tmp_dir().join(safe_session_component(&session_id));
    fs::create_dir_all(&workspace).map_err(|e| format!("create tmp workspace: {}", e))?;
    Ok(workspace.to_string_lossy().to_string())
}

/// Reduce a paste-provided filename to its final path component so a name can
/// never escape the session tmp dir (`../../evil.txt` → `evil.txt`).
pub(crate) fn sanitize_paste_name(name: &str) -> String {
    std::path::Path::new(name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "pasted.txt".to_string())
}

/// Write a large pasted snippet into the session's tmp workspace and return
/// the absolute path. Split out for unit testing (a Tauri command can't be
/// constructed inside a plain test).
pub(crate) fn write_paste_file(dir: &std::path::Path, name: &str, content: &str) -> Result<String, String> {
    write_paste_bytes(dir, name, content.as_bytes())
}

/// Write raw pasted bytes (image payloads) into the session's tmp workspace.
pub(crate) fn write_paste_bytes(dir: &std::path::Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    let path = dir.join(sanitize_paste_name(name));
    fs::write(&path, bytes).map_err(|e| format!("write paste file: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Prompt observation persistence (~/.pure/observations/app.jsonl) — E0.1
// ═══════════════════════════════════════════════════════════════════════════════
//  The TS promptObservability singleton historically wrote to an in-process
//  ring buffer with zero product readers ("只写不读"). The GUI sink mirrors
//  every finished record here as one JSONL line. Records arrive as opaque
//  JSON so this side never couples to TS schema drift. Rotation is
//  size-gated (one stat per append) and keeps the most recent records.

pub(crate) const OBSERVATION_ROTATE_BYTES: u64 = 64 * 1024 * 1024;
pub(crate) const OBSERVATION_KEEP_RECORDS: usize = 50_000;

pub(crate) fn observations_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("observations")
}

pub(crate) fn append_observation_to(dir: &std::path::Path, record_json: &str, rotate_bytes: u64, keep_records: usize) -> Result<(), String> {
    let trimmed = record_json.trim();
    if trimmed.is_empty() {
        return Err("observation record is required".to_string());
    }
    fs::create_dir_all(dir).map_err(|e| format!("create observations dir: {}", e))?;
    let path = dir.join("app.jsonl");
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > rotate_bytes {
            let content = fs::read_to_string(&path).map_err(|e| format!("read observations: {}", e))?;
            let lines: Vec<&str> = content.lines().filter(|l| !l.trim().is_empty()).collect();
            let start = lines.len().saturating_sub(keep_records);
            let mut retained = String::with_capacity(content.len() / 2);
            for line in &lines[start..] {
                retained.push_str(line);
                retained.push('\n');
            }
            let tmp = dir.join("app.jsonl.tmp");
            fs::write(&tmp, retained).map_err(|e| format!("write observations tmp: {}", e))?;
            fs::rename(&tmp, &path).map_err(|e| format!("rotate observations: {}", e))?;
        }
    }
    let mut file = fs::OpenOptions::new().create(true).append(true).open(&path)
        .map_err(|e| format!("open observations file: {}", e))?;
    use std::io::Write as _;
    writeln!(file, "{}", trimmed).map_err(|e| format!("append observation: {}", e))?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn append_observation(record_json: String) -> Result<(), String> {
    // 与 append_session_event 同批：任务期高频写盘 + 64MB 轮换重命名，
    // 主线程上任何一次轮换都是秒级冻结。
    run_blocking(move || {
        append_observation_to(&observations_dir(), &record_json, OBSERVATION_ROTATE_BYTES, OBSERVATION_KEEP_RECORDS)
    })
    .await
}

/// Default read budget for the dashboard: 16MB of JSONL is tens of thousands of
/// records — enough for a 30-day window at real usage — while staying well below
/// the 64MB the log is allowed to grow to.
pub(crate) const OBSERVATION_DUMP_TAIL_BYTES: u64 = 16 * 1024 * 1024;

/// E4.2 — the evolution dashboard's read side. Returns the TAIL of the log so a
/// long-lived install never ships a 64MB string across the IPC boundary; the
/// caller sees how much was actually read in `readBytes` / `truncated` and can
/// say so in the UI instead of silently under-reporting.
#[derive(Serialize)]
pub(crate) struct ObservationDump {
    #[serde(rename = "path")]
    path: String,
    #[serde(rename = "totalBytes")]
    total_bytes: u64,
    #[serde(rename = "readBytes")]
    read_bytes: u64,
    #[serde(rename = "truncated")]
    truncated: bool,
    #[serde(rename = "text")]
    text: String,
}

/// Tail-read the JSONL log. Split out from the command so it is testable
/// without a Tauri app. Two edge cases matter: seeking into the middle of a
/// line (the partial head line is dropped, otherwise the caller would parse
/// half a record), and bytes landing mid-UTF-8 character (decoded lossily
/// first, then the broken head line is dropped with the rest of it).
pub(crate) fn read_observation_tail(dir: &std::path::Path, tail_bytes: u64) -> Result<ObservationDump, String> {
    let path = dir.join("app.jsonl");
    let display = path.to_string_lossy().to_string();
    let empty = |total_bytes: u64| ObservationDump {
        path: display.clone(),
        total_bytes,
        read_bytes: 0,
        truncated: false,
        text: String::new(),
    };
    let total_bytes = match fs::metadata(&path) {
        Ok(meta) => meta.len(),
        // A machine that has not recorded anything yet is not an error.
        Err(_) => return Ok(empty(0)),
    };
    let start = total_bytes.saturating_sub(tail_bytes.max(1));
    let mut file = fs::File::open(&path).map_err(|e| format!("open observations file: {}", e))?;
    if start > 0 {
        use std::io::Seek as _;
        file.seek(std::io::SeekFrom::Start(start)).map_err(|e| format!("seek observations: {}", e))?;
    }
    let mut buffer = Vec::new();
    {
        use std::io::Read as _;
        file.read_to_end(&mut buffer).map_err(|e| format!("read observations: {}", e))?;
    }
    let read_bytes = buffer.len() as u64;
    let mut text = String::from_utf8_lossy(&buffer).into_owned();
    if start > 0 {
        match text.find('\n') {
            Some(index) => {
                text.drain(..=index);
            }
            // No newline in the whole window: every byte here is a fragment of
            // one long line — nothing parseable to hand back.
            None => text.clear(),
        }
    }
    Ok(ObservationDump {
        path: display,
        total_bytes,
        read_bytes,
        truncated: start > 0,
        text,
    })
}

// P2-3（2026-11-13 性能审计）：16MB 尾读是本命令最重的一笔磁盘 IO，不能
// 占主线程。纯读无竞态，spawn_blocking 即可；read_observation_tail 保持
// 同步纯函数签名，测试直接打它。
#[tauri::command]
pub(crate) async fn read_observations(tail_bytes: Option<u64>) -> Result<ObservationDump, String> {
    let tail = tail_bytes.unwrap_or(OBSERVATION_DUMP_TAIL_BYTES);
    tokio::task::spawn_blocking(move || read_observation_tail(&observations_dir(), tail))
        .await
        .map_err(|e| format!("observations read task failed: {}", e))?
}

#[cfg(test)]
mod observation_tests {
    use super::*;

    #[test]
    fn rejects_an_empty_record() {
        let dir = std::env::temp_dir().join(format!("pure-obs-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert!(append_observation_to(&dir, "  ", u64::MAX, 10).is_err());
        assert!(!dir.join("app.jsonl").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn appends_jsonl_and_rotates_keeping_the_most_recent_records() {
        let dir = std::env::temp_dir().join(format!("pure-obs-rotate-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        // 15 bytes is below one record line ("{"traceId":"a"}\n" = 16), so every
        // append after the first trips rotation; keeping the most recent 1 record
        // then appending the new line leaves exactly [b, c].
        let tiny_rotate = 15u64;
        append_observation_to(&dir, r#"{"traceId":"a"}"#, tiny_rotate, 1).unwrap();
        append_observation_to(&dir, r#"{"traceId":"b"}"#, tiny_rotate, 1).unwrap();
        append_observation_to(&dir, r#"{"traceId":"c"}"#, tiny_rotate, 1).unwrap();
        let content = fs::read_to_string(dir.join("app.jsonl")).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines, vec![r#"{"traceId":"b"}"#, r#"{"traceId":"c"}"#]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_an_empty_or_missing_log_as_an_empty_dump() {
        let dir = std::env::temp_dir().join(format!("pure-obs-read-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let missing = read_observation_tail(&dir, 1024).unwrap();
        assert_eq!(missing.total_bytes, 0);
        assert_eq!(missing.read_bytes, 0);
        assert!(!missing.truncated);
        assert!(missing.text.is_empty());

        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("app.jsonl"), "").unwrap();
        let empty = read_observation_tail(&dir, 1024).unwrap();
        assert_eq!(empty.total_bytes, 0);
        assert!(empty.text.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn returns_the_whole_log_when_it_fits_the_budget() {
        let dir = std::env::temp_dir().join(format!("pure-obs-read-all-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let first = r#"{"traceId":"a"}"#;
        let second = r#"{"traceId":"b"}"#;
        append_observation_to(&dir, first, u64::MAX, 10).unwrap();
        append_observation_to(&dir, second, u64::MAX, 10).unwrap();
        let dump = read_observation_tail(&dir, 1024).unwrap();
        assert!(!dump.truncated);
        assert_eq!(dump.text, format!("{}\n{}\n", first, second));
        assert_eq!(dump.total_bytes, dump.read_bytes);
        let _ = fs::remove_dir_all(&dir);
    }

    /// E4.2 的端到端面：GUI 点开「进化」就是走这条路径 —— HOME 解析 → 尾巴读 →
    /// IPC 字段名。Rust 侧的守护测试，因为它盯的是「桌面版会不会一直显示浏览器
    /// 模式的提示」这个只有真实运行时才露头的失败。
    #[test]
    fn read_observations_serves_the_dashboard_from_the_real_home_dir() {
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!(
            "pure-obs-home-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        let _ = fs::remove_dir_all(&home);
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);

        let first = r#"{"schemaVersion":1,"type":"agent_run","traceId":"a"}"#;
        let second = r#"{"schemaVersion":1,"type":"prompt_assembly","traceId":"b"}"#;
        append_observation_to(&observations_dir(), first, u64::MAX, 10).unwrap();
        append_observation_to(&observations_dir(), second, u64::MAX, 10).unwrap();

        // 命令本体已 async+spawn_blocking（P2-3），单测打同步纯函数——async
        // 壳只包 spawn_blocking，无独立逻辑可测。
        let dump = read_observation_tail(&observations_dir(), OBSERVATION_DUMP_TAIL_BYTES).unwrap();
        assert!(dump.text.contains("agent_run"));
        assert!(dump.text.contains("prompt_assembly"));
        assert_eq!(dump.total_bytes, dump.read_bytes);
        assert!(!dump.truncated);
        let normalized = dump.path.replace('\\', "/");
        assert!(normalized.ends_with("/.pure/observations/app.jsonl"), "unexpected path: {}", dump.path);

        // IPC 契约：字段名逐个与 src/ui/observationSource.ts 读的一致（改一边要改两边）。
        let value = serde_json::to_value(&dump).unwrap();
        let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, vec!["path", "readBytes", "text", "totalBytes", "truncated"]);
        assert!(value["totalBytes"].is_u64());

        match old_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn tail_read_drops_the_partial_head_line_and_flags_truncation() {
        let dir = std::env::temp_dir().join(format!("pure-obs-read-tail-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let first = r#"{"traceId":"aaaaaaaaaa"}"#;
        let second = r#"{"traceId":"bbbbbbbbbb"}"#;
        append_observation_to(&dir, first, u64::MAX, 10).unwrap();
        append_observation_to(&dir, second, u64::MAX, 10).unwrap();
        // Budget lands inside the first line, so only the second survives intact.
        let dump = read_observation_tail(&dir, second.len() as u64 + 5).unwrap();
        assert!(dump.truncated);
        assert_eq!(dump.text, format!("{}\n", second));
        // Every returned line stays parseable JSON.
        for line in dump.text.lines() {
            assert!(serde_json::from_str::<serde_json::Value>(line).is_ok());
        }
        let _ = fs::remove_dir_all(&dir);
    }
}

/// Decode a base64 image payload sent over IPC (split out for unit tests).
/// Whitespace-only payloads decode to zero bytes under the STANDARD engine
/// (it ignores whitespace) — reject them explicitly so we never persist an
/// empty image file.
pub(crate) fn decode_paste_image(data_base64: &str) -> Result<Vec<u8>, String> {
    let trimmed = data_base64.trim();
    if trimmed.is_empty() {
        return Err("empty image payload".to_string());
    }
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("decode paste image: {}", e))
}

/// Resolve where a pasted long-text file lands. When the session already has a
/// user-selected workspace the file goes there; otherwise it falls back to the
/// application-owned per-session tmp dir (~/.pure/workspace/<hex-session-id>/).
pub(crate) fn paste_save_dir(session_id: &str, workspace_dir: Option<&str>) -> PathBuf {
    if let Some(dir) = workspace_dir.map(str::trim).filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    application_tmp_dir().join(safe_session_component(session_id))
}

/// The GUI turns oversized text input (see pasteChip.ts, 500-char threshold)
/// into a file chip instead of stuffing hundreds of KB into the textarea.
/// The file lands in the user-selected session workspace when one was chosen
/// before the overflow, otherwise under ~/.pure/workspace/<session-id>/; the
/// chip double-click viewer reads it back from memory (path kept for reference).
#[tauri::command]
pub(crate) async fn save_paste_file(
    session_id: String,
    name: String,
    content: String,
    workspace_dir: Option<String>,
) -> Result<String, String> {
    run_blocking(move || {
        if session_id.trim().is_empty() {
            return Err("session id is required".to_string());
        }
        let dir = paste_save_dir(&session_id, workspace_dir.as_deref());
        fs::create_dir_all(&dir).map_err(|e| format!("create paste dir: {}", e))?;
        write_paste_file(&dir, &name, &content)
    })
    .await
}

/// The GUI turns pasted screenshots/images (see pasteChip.ts) into a thumbnail
/// chip and persists the raw bytes here under ~/.pure/workspace/<session-id>/.
/// Up to 10 MB of base64 arrive here per pasted screenshot: decoding that plus
/// the write is a visible hitch if it runs on the message loop.
#[tauri::command]
pub(crate) async fn save_paste_image(
    session_id: String,
    name: String,
    data_base64: String,
) -> Result<String, String> {
    run_blocking(move || {
        if session_id.trim().is_empty() {
            return Err("session id is required".to_string());
        }
        let bytes = decode_paste_image(&data_base64)?;
        // P0-4（2026-11-13 性能审计）：从应用临时目录改到 ~/.pure/attachments/
        // <session-id>/ 稳定目录——临时目录会被系统清理（/private/tmp 定期
        // 清扫），图片原图必须活过快照里留的 path。历史会话的旧 tmp path
        // 不迁移：回放显示走快照内的 dataUrl/缩略图，不依赖 path 存在。
        let dir = attachments_dir().join(safe_session_component(&session_id));
        fs::create_dir_all(&dir).map_err(|e| format!("create paste dir: {}", e))?;
        write_paste_bytes(&dir, &name, &bytes)
    })
    .await
}

pub(crate) fn attachments_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("attachments")
}

// Upload limits: only text / images / document files may be imported (a
// binary archive or executable is useless to the agent and only bloats the
// session tmp dir). Per-file caps bound the IPC payload + tmp usage.
pub(crate) const DROPPED_FILE_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const DROPPED_IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const DROPPED_TEXT_PREVIEW_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn dropped_file_mime(name: &str, bytes: &[u8]) -> String {
    let ext = std::path::Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    // Binary-archive/executable extensions are rejected regardless of content:
    // a ZIP header is valid UTF-8, so the UTF-8 fallback below would otherwise
    // misclassify archives as text.
    const BINARY_EXTENSIONS: &[&str] = &[
        "zip", "rar", "7z", "gz", "tgz", "bz2", "xz", "tar", "zst", "exe", "msi", "dmg", "pkg",
        "bin", "iso", "img", "so", "dll", "dylib", "apk", "ipa", "deb", "rpm", "jar", "class",
        "wasm", "woff", "woff2", "ttf", "otf",
    ];
    if BINARY_EXTENSIONS.contains(&ext.as_str()) {
        return "application/octet-stream".to_string();
    }
    let known = match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "pdf" => Some("application/pdf"),
        "doc" | "docx" | "rtf" | "odt" => Some("application/msword"),
        "xls" | "xlsx" => Some("application/vnd.ms-excel"),
        "ppt" | "pptx" => Some("application/vnd.ms-powerpoint"),
        "json" => Some("application/json"),
        "xml" => Some("application/xml"),
        "txt" | "log" | "md" | "csv" | "tsv" | "js" | "ts" | "jsx" | "tsx" | "html" | "css"
        | "py" | "rs" | "go" | "java" | "c" | "cpp" | "h" | "sql" | "sh" => Some("text/plain"),
        _ => None,
    };
    if let Some(mime) = known {
        return mime.to_string();
    }
    if std::str::from_utf8(bytes).is_ok() {
        "text/plain".to_string()
    } else {
        "application/octet-stream".to_string()
    }
}

pub(crate) fn dropped_file_kind(mime: &str) -> &'static str {
    if mime.starts_with("image/") {
        "image"
    } else if mime.starts_with("text/") || mime == "application/json" || mime == "application/xml" {
        "text"
    } else if mime == "application/pdf"
        || mime.starts_with("application/vnd.")
        || mime == "application/msword"
    {
        "doc"
    } else {
        "binary"
    }
}

pub(crate) fn unique_tmp_file(dir: &std::path::Path, name: &str, attempt: u32) -> PathBuf {
    let safe = sanitize_paste_name(name);
    if attempt == 0 {
        return dir.join(safe);
    }
    let stem = std::path::Path::new(&safe)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("dropped-file");
    let ext = std::path::Path::new(&safe)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s))
        .unwrap_or_default();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dir.join(format!("{}-{}-{}{}", stem, stamp, attempt, ext))
}

pub(crate) fn import_dropped_file_inner(
    tmp_dir: &std::path::Path,
    source: &std::path::Path,
) -> Result<serde_json::Value, String> {
    let metadata =
        fs::symlink_metadata(source).map_err(|e| format!("inspect dropped path: {}", e))?;
    if metadata.is_dir() {
        return Ok(
            serde_json::json!({ "isDirectory": true, "name": source.file_name().and_then(|s| s.to_str()).unwrap_or("folder") }),
        );
    }
    if !metadata.is_file() {
        return Err("dropped path is not a regular file".to_string());
    }
    if metadata.len() > DROPPED_FILE_MAX_BYTES {
        return Err(format!(
            "dropped file exceeds {} MB",
            DROPPED_FILE_MAX_BYTES / (1024 * 1024)
        ));
    }
    let name = source
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("dropped-file")
        .to_string();
    let bytes = fs::read(source).map_err(|e| format!("read dropped file: {}", e))?;
    if bytes.len() as u64 > DROPPED_FILE_MAX_BYTES {
        return Err(format!(
            "dropped file exceeds {} MB",
            DROPPED_FILE_MAX_BYTES / (1024 * 1024)
        ));
    }
    let mime = dropped_file_mime(&name, &bytes);
    let kind = dropped_file_kind(&mime);
    if kind == "image" && bytes.len() as u64 > DROPPED_IMAGE_MAX_BYTES {
        return Err(format!(
            "dropped image exceeds {} MB",
            DROPPED_IMAGE_MAX_BYTES / (1024 * 1024)
        ));
    }
    if kind == "binary" {
        return Err(
            "binary files are not supported — attach text, images, or documents only".to_string(),
        );
    }
    fs::create_dir_all(tmp_dir).map_err(|e| format!("create dropped-file dir: {}", e))?;

    use std::io::Write as _;
    let stored_name = format!("dropped-{}", sanitize_paste_name(&name));
    let (destination, mut file) = (0..1000)
        .map(|attempt| unique_tmp_file(tmp_dir, &stored_name, attempt))
        .find_map(|candidate| {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(file) => Some((candidate, file)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => None,
                Err(_) => None,
            }
        })
        .ok_or_else(|| "could not allocate a unique temporary filename".to_string())?;
    if let Err(e) = file.write_all(&bytes) {
        let _ = fs::remove_file(&destination);
        return Err(format!("copy dropped file: {}", e));
    }

    let mut record = serde_json::json!({
        "isDirectory": false,
        "name": name,
        "path": destination.to_string_lossy(),
        "size": bytes.len(),
        "kind": kind,
        "mime": mime,
        "content": "",
        "dataUrl": "",
    });
    if kind == "image" {
        use base64::Engine as _;
        let data_url = format!(
            "data:{};base64,{}",
            record["mime"]
                .as_str()
                .unwrap_or("application/octet-stream"),
            base64::engine::general_purpose::STANDARD.encode(&bytes)
        );
        record["dataUrl"] = serde_json::Value::String(data_url);
    } else if kind == "text" {
        let preview =
            String::from_utf8_lossy(&bytes[..bytes.len().min(DROPPED_TEXT_PREVIEW_BYTES)])
                .to_string();
        record["content"] = serde_json::Value::String(preview);
        record["truncated"] = serde_json::Value::Bool(bytes.len() > DROPPED_TEXT_PREVIEW_BYTES);
    }
    Ok(record)
}

/// Copy a user-dropped file into the application-owned session tmp directory.
/// The source path comes from the OS drag/drop API, while the destination is
/// always sanitized and collision-safe inside ~/.pure/workspace/<session-id>/.
#[tauri::command]
pub(crate) async fn import_dropped_file(
    session_id: String,
    source_path: String,
) -> Result<serde_json::Value, String> {
    run_blocking(move || import_dropped_file_impl(session_id, source_path)).await
}

pub(crate) fn import_dropped_file_impl(
    session_id: String,
    source_path: String,
) -> Result<serde_json::Value, String> {
    if session_id.trim().is_empty() {
        return Err("session id is required".to_string());
    }
    let source = PathBuf::from(&source_path);
    let tmp_dir = application_tmp_dir().join(safe_session_component(&session_id));
    import_dropped_file_inner(&tmp_dir, &source)
}

// ═══════════════════════════════════════════════════════════════════════════
//  Temp paste-file cleanup (Settings → General → 清理临时文件)
// ═══════════════════════════════════════════════════════════════════════════
// Only `pure-*`, `pasted-*` and `dropped-*` files (our own input artifacts) are
// ever deleted — project files the agent wrote into a session tmp workspace (no
// user workspace selected) are left alone. Input files live at <tmp>/<session-id>/
// root, so the scan walks the session dirs one level deep.

pub(crate) const PASTE_PREFIXES: &[&str] = &["pasted-", "dropped-", "pure-"];

pub(crate) struct PasteFileInfo {
    pub(crate) path: std::path::PathBuf,
    pub(crate) size: u64,
    pub(crate) modified: std::time::SystemTime,
}

/// Non-recursive scan of `dir` for `pasted-*` FILES (dirs with the prefix are
/// ignored). Split out for unit testing.
pub(crate) fn scan_paste_files_in(dir: &std::path::Path) -> Vec<PasteFileInfo> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !PASTE_PREFIXES.iter().any(|prefix| name.starts_with(prefix)) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified = meta
            .modified()
            .unwrap_or_else(|_| std::time::SystemTime::now());
        out.push(PasteFileInfo {
            path: entry.path(),
            size: meta.len(),
            modified,
        });
    }
    out
}

/// Scan the app tmp root AND each session dir (one level deep).
pub(crate) fn scan_all_paste_files(tmp: &std::path::Path) -> Vec<PasteFileInfo> {
    let mut out = scan_paste_files_in(tmp);
    if let Ok(entries) = fs::read_dir(tmp) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                out.extend(scan_paste_files_in(&entry.path()));
            }
        }
    }
    out
}

/// Age check: strictly older than `days` days (so fresh files are never
/// deleted, even with days = 0). Pure — synthetic times testable.
pub(crate) fn older_than(modified: std::time::SystemTime, now: std::time::SystemTime, days: u64) -> bool {
    let cutoff = days.saturating_mul(24 * 60 * 60);
    now.duration_since(modified)
        .map(|d| d.as_secs() >= cutoff)
        .unwrap_or(false)
}

/// Delete paste files older than `days` days, then remove session dirs that
/// became empty. Returns `(deleted_count, freed_bytes)`. Split out for tests.
pub(crate) fn cleanup_paste_files_in(dir: &std::path::Path, days: u64) -> Result<(u64, u64), String> {
    let now = std::time::SystemTime::now();
    let mut deleted = 0u64;
    let mut freed = 0u64;
    for f in scan_all_paste_files(dir) {
        if older_than(f.modified, now, days) {
            match fs::remove_file(&f.path) {
                Ok(()) => {
                    deleted += 1;
                    freed += f.size;
                }
                Err(e) => eprintln!("cleanup: remove {}: {}", f.path.display(), e),
            }
        }
    }
    // Remove session dirs left empty by the cleanup — only when something was
    // actually deleted, so an active-but-empty session dir is never disturbed.
    if deleted > 0 {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir()
                    && fs::read_dir(&p)
                        .map(|mut it| it.next().is_none())
                        .unwrap_or(false)
                {
                    let _ = fs::remove_dir(&p);
                }
            }
        }
    }
    Ok((deleted, freed))
}

/// Settings → General: current paste-file footprint (files + bytes).
#[tauri::command]
pub(crate) async fn tmp_paste_usage() -> Result<serde_json::Value, String> {
    run_blocking(|| {
        let files = scan_all_paste_files(&application_tmp_dir());
        let bytes: u64 = files.iter().map(|f| f.size).sum();
        Ok(serde_json::json!({ "files": files.len(), "bytes": bytes }))
    })
    .await
}

/// Settings → General: delete paste files older than `days` days.
#[tauri::command]
pub(crate) async fn cleanup_tmp_pastes(days: u64) -> Result<serde_json::Value, String> {
    run_blocking(move || {
        let days = days.clamp(1, 365);
        let (deleted, freed_bytes) = cleanup_paste_files_in(&application_tmp_dir(), days)?;
        Ok(serde_json::json!({ "deleted": deleted, "freedBytes": freed_bytes }))
    })
    .await
}
