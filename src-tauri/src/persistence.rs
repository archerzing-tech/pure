// src-tauri/src/persistence.rs
// 从 lib.rs 按域拆出（P4-1）：会话持久化（sessions/messages/stats/checkpoints）。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  Session Persistence (~/.pure/sessions/)
// ═══════════════════════════════════════════════════════════════════════════════

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct SessionData {
    // 顶层 messages 不再写入（2026-11-13 性能审计 P0-3）：它与
    // snapshot.modelContext.messages 逐字节重复，11MB 会话白占 ~33% 文件/
    // IPC/fsync。只保留字段做旧档兼容（serde default 读旧档的顶层副本，
    // load_session_impl 的无 snapshot 回退仍消费它）；新档序列化时整个跳过，
    // title/message_count 直接从 snapshot 取（save_session_impl）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) messages: Vec<serde_json::Value>,
    #[serde(default)]
    pub(crate) snapshot: Option<serde_json::Value>,
    #[serde(rename = "updatedAt")]
    pub(crate) updated_at: u64,
    #[serde(rename = "messageCount")]
    pub(crate) message_count: usize,
    // Per-session user workspace override (empty = use the application tmp
    // workspace for this session). Serde default keeps older session.json files
    // readable until they are next saved.
    #[serde(default)]
    pub(crate) workspace: String,
    // 会话级模型覆盖（2026-11-06 多窗口各自选模型）：模型跟会话存档走——
    // 窗口是视图、会话是实体，重启后模型随会话回来。空串 = 未覆盖（用全局
    // config 默认）。Serde default 老档可读。
    #[serde(default)]
    pub(crate) model: String,
    #[serde(default)]
    pub(crate) provider: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct SessionMeta {
    pub(crate) id: String,
    pub(crate) title: String,
    #[serde(rename = "createdAt")]
    pub(crate) created_at: u64,
    #[serde(rename = "updatedAt")]
    pub(crate) updated_at: u64,
    #[serde(rename = "messageCount")]
    pub(crate) message_count: usize,
    #[serde(default)]
    pub(crate) workspace: String,
}

pub(crate) static SESSION_PERSISTENCE_LOCK: std::sync::OnceLock<StdMutex<()>> = std::sync::OnceLock::new();

pub(crate) fn session_persistence_lock() -> &'static StdMutex<()> {
    SESSION_PERSISTENCE_LOCK.get_or_init(|| StdMutex::new(()))
}

pub(crate) fn sessions_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("sessions")
}

/// 遥控桥端口发现（docs/remote-session-control-2026-11.md）：网关 start 时把
/// 实际监听端口写进 ~/.pure/channels/bridge.json，GUI 靠它连 localhost WS。
/// 没有网关在跑 / 文件损坏 → None，GUI 如实知道遥控投影不可用，不重试猜端口。
#[tauri::command]
pub(crate) fn bridge_port() -> Option<u64> {
    let path = PathBuf::from(pure_home_dir())
        .join(".pure")
        .join("channels")
        .join("bridge.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.get("port").and_then(|port| port.as_u64())
}

pub(crate) fn validate_session_id(session_id: &str) -> Result<(), String> {
    if session_id.is_empty()
        || session_id.len() > 128
        || !session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("invalid session id".to_string());
    }
    Ok(())
}

pub(crate) fn load_stored_session_revision(session_id: &str) -> Result<u64, String> {
    validate_session_id(session_id)?;
    let path = sessions_dir().join(session_id).join("session.json");
    if !path.exists() {
        return Ok(0);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("read: {}", e))?;
    let data: SessionData = serde_json::from_str(&raw).map_err(|e| format!("parse: {}", e))?;
    Ok(data.snapshot
        .and_then(|snapshot| snapshot.get("revision").and_then(|value| value.as_u64()))
        .unwrap_or(0))
}

/// 旧档里的会话级模型覆盖（旁路保存合并用）：档案不存在或解析失败返回空对。
pub(crate) fn load_stored_session_model_provider(session_id: &str) -> (Option<String>, Option<String>) {
    let path = sessions_dir().join(session_id).join("session.json");
    let Ok(raw) = fs::read_to_string(path) else {
        return (None, None);
    };
    let Ok(data) = serde_json::from_str::<SessionData>(&raw) else {
        return (None, None);
    };
    (
        (!data.model.is_empty()).then_some(data.model),
        (!data.provider.is_empty()).then_some(data.provider),
    )
}

// ── 性能审计 A1（2026-11-13）：会话级小 sidecar（revision / model / provider）──
// 保存链路过去为了读这三样，会把整份 session.json 读+解析两遍（11MB 会话
// ≈16ms CPU + 22MB 磁盘读/次，且在全局保存锁里串行）。meta.json 只有几十
// 字节，保存只读它；旧档没有 meta 时沿用旧解析一次并补写——语义与旧档兼容
// 矩阵见 docs/perf-remediation-plan-2026-11-13.md §8。
pub(crate) const SESSION_META_FILE: &str = "meta.json";

#[derive(serde::Serialize, serde::Deserialize, Default)]
pub(crate) struct SessionMetaSidecar {
    #[serde(default)]
    pub(crate) revision: u64,
    #[serde(default)]
    pub(crate) model: String,
    #[serde(default)]
    pub(crate) provider: String,
}

pub(crate) fn session_meta_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join(SESSION_META_FILE)
}

/// 读 meta sidecar。文件缺失/损坏一律 None —— 调用方回退到一次旧解析，绝不
/// 把「读不到」当成「revision 为 0」以外的任何语义。
pub(crate) fn read_session_meta(session_id: &str) -> Option<SessionMetaSidecar> {
    let raw = fs::read_to_string(session_meta_path(session_id)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 写 meta sidecar（tmp + rename）。刻意不 fsync：这个小文件丢了只会退化成
/// 一次旧解析，不影响任何用户可见语义。
pub(crate) fn write_session_meta(session_id: &str, meta: &SessionMetaSidecar) -> Result<(), String> {
    let path = session_meta_path(session_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir meta: {}", e))?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string(meta).map_err(|e| format!("serialize meta: {}", e))?;
    fs::write(&tmp, body).map_err(|e| format!("write meta: {}", e))?;
    fs::rename(&tmp, &path).map_err(|e| format!("replace meta: {}", e))
}

// ── 架构评审 v2 A1：会话事件日志（events.jsonl，只追加）──
// 每会话一行一事件的唯一事实源（快照降为压缩视图，见
// docs/remote-office-bridge-design.md §2）。O_APPEND 单行写是日志原语的安全
// 语义：多进程并发追加只交错过界、不互相覆盖。事件体由 TS 侧序列化（schema
// 在 src/shared/sessionEventLog.ts），这里只管原子落行；坏 JSON 不在这层拦
// ——读取侧按行容错（parseSessionEvents 跳过坏行）。
#[tauri::command]
pub(crate) async fn append_session_event(session_id: String, event: String) -> Result<(), String> {
    // 任务运行期每个事件行 invoke 一次，两窗口并发时频率翻倍——sync 版跑主
    // 线程，Windows 上每次开文件都过 Defender 过滤驱动，消息泵被高频小写饿
    // 死=整窗冻结（0f476c6 写系三刀的漏网命令，2026-11-06 多窗口卡死真机）。
    run_blocking(move || append_session_event_impl(&session_id, &event)).await
}

pub(crate) fn append_session_event_impl(session_id: &str, event: &str) -> Result<(), String> {
    use std::io::Write as _;
    validate_session_id(session_id)?;
    let line = event.trim_end();
    if line.is_empty() || line.contains('\n') {
        return Err("event must be a single non-empty line".to_string());
    }
    let dir = sessions_dir().join(session_id);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {}", e))?;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("events.jsonl"))
        .map_err(|e| format!("open events.jsonl: {}", e))?;
    writeln!(file, "{}", line).map_err(|e| format!("append: {}", e))
}

/// 有界尾读（消费侧读取通路）：默认尾部 16MB（观测 dump 同款量级），从头被
/// 截断时从下一整行开始（不吐半行）。文件不存在返回空串（没有事件是正常态）。
pub(crate) const SESSION_EVENT_TAIL_BYTES: u64 = 16 * 1024 * 1024;

#[tauri::command]
pub(crate) async fn read_session_events(session_id: String, tail_bytes: Option<u64>) -> Result<String, String> {
    // 16MB 尾读不该发生在主线程（NTFS 读 + Defender 全文扫描一次几百 ms，
    // 读期间整窗无响应）——与 append 同批挪进阻塞池。
    run_blocking(move || read_session_events_impl(&session_id, tail_bytes)).await
}

pub(crate) fn read_session_events_impl(session_id: &str, tail_bytes: Option<u64>) -> Result<String, String> {
    validate_session_id(session_id)?;
    let path = sessions_dir().join(session_id).join("events.jsonl");
    if !path.exists() {
        return Ok(String::new());
    }
    let bound = tail_bytes.unwrap_or(SESSION_EVENT_TAIL_BYTES).clamp(1, 64 * 1024 * 1024);
    let size = path.metadata().map_err(|e| format!("stat: {}", e))?.len();
    let start = size.saturating_sub(bound);
    let mut file = fs::File::open(&path).map_err(|e| format!("open: {}", e))?;
    use std::io::{Read, Seek, SeekFrom};
    if start > 0 {
        file.seek(SeekFrom::Start(start)).map_err(|e| format!("seek: {}", e))?;
    }
    let mut raw = String::new();
    file.take(bound).read_to_string(&mut raw).map_err(|e| format!("read: {}", e))?;
    // 头部被截断时丢掉第一行（可能是半行；非 UTF-8 边界概率极低，坏行由
    // TS 解析侧行容错兜住）。
    if start > 0 {
        if let Some(nl) = raw.find('\n') {
            raw.drain(..=nl);
        } else {
            raw.clear();
        }
    }
    Ok(raw)
}

#[cfg(test)]
mod session_event_log_tests {
    use super::*;

    fn with_temp_home<T>(f: impl FnOnce() -> T) -> T {
        let _home_guard = test_home_lock().lock().unwrap();
        let home = std::env::temp_dir().join(format!(
            "pure-session-events-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(home.join(".pure").join("sessions")).unwrap();
        let old_home = std::env::var_os("HOME");
        std::env::set_var("HOME", &home);
        let out = f();
        if let Some(old) = old_home {
            std::env::set_var("HOME", old);
        }
        let _ = fs::remove_dir_all(&home);
        out
    }

    #[test]
    fn appends_single_lines_and_creates_the_file() {
        with_temp_home(|| {
            let sid = format!("events{}", std::process::id());
            append_session_event_impl(&sid, r#"{"kind":"user_input"}"#).unwrap();
            append_session_event_impl(&sid, r#"{"kind":"turn_settled"}"#).unwrap();
            let raw = fs::read_to_string(sessions_dir().join(&sid).join("events.jsonl")).unwrap();
            let lines: Vec<&str> = raw.trim_end().lines().collect();
            assert_eq!(lines, vec![r#"{"kind":"user_input"}"#, r#"{"kind":"turn_settled"}"#]);
        });
    }

    #[test]
    fn rejects_multiline_events_and_bad_session_ids() {
        with_temp_home(|| {
            assert!(append_session_event_impl("s1", "a\nb").is_err());
            assert!(append_session_event_impl("", "{}").is_err());
            assert!(append_session_event_impl("bad/../id", "{}").is_err());
        });
    }

    #[test]
    fn reads_back_events_and_drops_the_partial_head_line_when_tailed() {
        with_temp_home(|| {
            let sid = format!("events{}", std::process::id());
            for i in 0..5 {
                append_session_event_impl(&sid, &format!(r#"{{"n":{}}}"#, i)).unwrap();
            }
            // 全量读：五行都在。
            let full = read_session_events_impl(&sid, None).unwrap();
            assert_eq!(full.trim_end().lines().count(), 5);

            // 尾读预算 1 字节：只有半行 ⇒ 清空（不吐半行）。预算含余量
            //（start>0 时首行无条件丢弃——无法区分整行与半行，标准 tail 语义：
            // 预算 = 目标行数 + 起行余量）。
            let tiny = read_session_events_impl(&sid, Some(1)).unwrap();
            assert_eq!(tiny, "");
            let last_line_len = full.trim_end().lines().last().unwrap().len() as u64;
            let tail = read_session_events_impl(&sid, Some(last_line_len + 4)).unwrap();
            assert_eq!(tail.trim_end().lines().count(), 1);
            assert!(tail.contains(r#""n":4"#));

            // 没有日志的会话：空串（没有事件是正常态，不是错误）。
            assert_eq!(read_session_events_impl("absent_session", None).unwrap(), "");
        });
    }
}

pub(crate) fn workspace_override_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join("workspace.txt")
}

pub(crate) fn write_workspace_override(session_id: &str, workspace: &str) -> Result<(), String> {
    validate_session_id(session_id)?;
    fs::write(workspace_override_path(session_id), workspace)
        .map_err(|e| format!("write workspace: {}", e))
}

// ── 消息切片（2026-11-30，P0 续）────────────────────────────────────────────
// 旧保存链路把 snapshot.modelContext.messages 整份过 IPC：10MB 级会话每次
// stringify/clone 都落在主线程，实测单个长任务 150–330ms。消息是 append-only
// 的账本，单独落 messages.jsonl；前端只发「从哪个 offset 起的新增/重写」，
// session.json 只留元数据与有字节预算的 transcript/events。
pub(crate) const SESSION_MESSAGES_FILE: &str = "messages.jsonl";
pub(crate) const SESSION_MESSAGES_COUNT_FILE: &str = "messages.count";

pub(crate) fn session_messages_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join(SESSION_MESSAGES_FILE)
}

pub(crate) fn session_messages_count_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join(SESSION_MESSAGES_COUNT_FILE)
}

/// 侧车消息条数。计数文件缺失（旧档/强杀在写计数前）时退化为数行：这条
/// 回退路径只在一次保存里付费，正常 append 是 O(1) 读一个小文件。
pub(crate) fn read_session_messages_count(session_id: &str) -> usize {
    if let Ok(raw) = fs::read_to_string(session_messages_count_path(session_id)) {
        if let Ok(count) = raw.trim().parse::<usize>() {
            return count;
        }
    }
    fs::read_to_string(session_messages_path(session_id))
        .map(|raw| raw.lines().filter(|line| !line.trim().is_empty()).count())
        .unwrap_or(0)
}

pub(crate) fn write_session_messages_count(session_id: &str, count: usize) -> Result<(), String> {
    let path = session_messages_count_path(session_id);
    let temp = path.with_extension("tmp");
    fs::write(&temp, count.to_string()).map_err(|e| format!("write messages count: {}", e))?;
    fs::rename(&temp, &path).map_err(|e| format!("replace messages count: {}", e))?;
    Ok(())
}

/// 坏行跳过而不是整份失败：强杀可能留下半行，丢一条也比打不开整个会话好。
pub(crate) fn read_session_messages(session_id: &str) -> Vec<serde_json::Value> {
    let Ok(raw) = fs::read_to_string(session_messages_path(session_id)) else {
        return Vec::new();
    };
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

pub(crate) fn remove_session_messages_sidecar(session_id: &str) {
    let _ = fs::remove_file(session_messages_path(session_id));
    let _ = fs::remove_file(session_messages_count_path(session_id));
}

/// 写一段消息：`reset` = 用 items 重写从 offset 起的尾巴（compaction / 尾部
/// 消息被替换），否则只在 offset 处追加。offset 必须等于当前条数——不匹配
/// 说明有另一个写者或计数损坏，前端会收到错误并回落整段重写，绝不拼接
/// 一条错位的消息账。
pub(crate) fn save_session_messages_sync(
    session_id: &str,
    offset: usize,
    items: Vec<serde_json::Value>,
    reset: bool,
) -> Result<usize, String> {
    validate_session_id(session_id)?;
    let _guard = session_persistence_lock().lock().map_err(|_| "session persistence lock poisoned".to_string())?;
    let dir = sessions_dir().join(session_id);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {}", e))?;
    let path = session_messages_path(session_id);
    let current = read_session_messages_count(session_id);

    let count = if reset {
        if offset > current {
            return Err(format!("message offset {} beyond sidecar {}", offset, current));
        }
        let mut body = String::new();
        if offset > 0 {
            let raw = fs::read_to_string(&path).map_err(|e| format!("read messages: {}", e))?;
            let mut kept = 0usize;
            for line in raw.lines() {
                if kept >= offset {
                    break;
                }
                body.push_str(line);
                body.push('\n');
                kept += 1;
            }
            if kept < offset {
                return Err(format!("message sidecar has {} lines, need {}", kept, offset));
            }
        }
        for item in &items {
            body.push_str(&serde_json::to_string(item).map_err(|e| format!("serialize message: {}", e))?);
            body.push('\n');
        }
        let temp = dir.join("messages.jsonl.tmp");
        fs::write(&temp, &body).map_err(|e| format!("write messages temp: {}", e))?;
        let file = fs::OpenOptions::new().write(true).open(&temp).map_err(|e| format!("open messages temp: {}", e))?;
        file.sync_all().map_err(|e| format!("sync messages: {}", e))?;
        fs::rename(&temp, &path).map_err(|e| format!("replace messages: {}", e))?;
        offset + items.len()
    } else {
        if offset != current {
            return Err(format!("message offset {} does not match sidecar {}", offset, current));
        }
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("open messages: {}", e))?;
        for item in &items {
            use std::io::Write;
            let line = serde_json::to_string(item).map_err(|e| format!("serialize message: {}", e))?;
            file.write_all(line.as_bytes()).map_err(|e| format!("append message: {}", e))?;
            file.write_all(b"\n").map_err(|e| format!("append message: {}", e))?;
        }
        file.sync_all().map_err(|e| format!("sync messages: {}", e))?;
        current + items.len()
    };

    write_session_messages_count(session_id, count)?;
    Ok(count)
}

#[tauri::command]
pub(crate) async fn save_session_messages(
    session_id: String,
    offset: usize,
    items: Vec<serde_json::Value>,
    reset: bool,
) -> Result<usize, String> {
    run_blocking(move || save_session_messages_sync(&session_id, offset, items, reset)).await
}

#[tauri::command]
pub(crate) async fn save_session(
    session_id: String,
    snapshot: serde_json::Value,
    workspace: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    message_count: Option<usize>,
    title: Option<String>,
) -> Result<usize, String> {
    run_blocking(move || {
        save_session_with_messages_impl(session_id, snapshot, workspace, model, provider, message_count, title)
    })
    .await
}

/// 兼容入口：整份快照保存（测试、旁路调用、前端回落）。消息仍内嵌在快照里。
pub(crate) fn save_session_impl(
    session_id: String,
    snapshot: serde_json::Value,
    workspace: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<usize, String> {
    save_session_with_messages_impl(session_id, snapshot, workspace, model, provider, None, None)
}

pub(crate) fn save_session_with_messages_impl(
    session_id: String,
    snapshot: serde_json::Value,
    workspace: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    message_count: Option<usize>,
    title: Option<String>,
) -> Result<usize, String> {
    // P0-2（2026-11-13 性能审计）：返回落盘字节数——前端 checkpoint 节流闸
    // 的度量对象从「回合内新增增量」（下界估计，大会话永远走 3s 快档）换成
    // 「上一份已落盘快照的真实字节」。JS 侧拿不到 IPC 序列化字节，Rust 顺手给。

    validate_session_id(&session_id)?;
    let _guard = session_persistence_lock().lock().map_err(|_| "session persistence lock poisoned".to_string())?;
    let dir = sessions_dir().join(&session_id);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {}", e))?;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    // Frontend always sends the current session workspace; older callers omit
    // it, in which case we preserve the previously stored override (if any).
    let workspace = match workspace {
        Some(w) => w,
        None => load_session_workspace(&session_id).unwrap_or_default(),
    };

    // A1（性能审计）：三样元数据先读小 sidecar；旧档没有 meta 才回退到整份
    // 解析（仅首次，写入成功后立刻补上 meta）。
    let stored_meta = read_session_meta(&session_id);
    let revision = snapshot.get("revision").and_then(|value| value.as_u64()).unwrap_or(0);
    let existing_revision = match &stored_meta {
        Some(meta) => meta.revision,
        None => load_stored_session_revision(&session_id).unwrap_or(0),
    };
    if revision < existing_revision {
        return Err("stale session revision".to_string());
    }

    // 消息切片分支：前端已经把 messages 写进 messages.jsonl，这里只校验
    // 条数并把快照里的数组清空（session.json 因此不随会话线性膨胀）。
    // 整份分支：保持旧语义，删除可能残留的侧车，避免下次读回旧消息。
    let mut snapshot = snapshot;
    let (message_count, resolved_title) = if let Some(declared) = message_count {
        let stored = read_session_messages_count(&session_id);
        if stored != declared {
            return Err(format!("message sidecar count mismatch: {} != {}", stored, declared));
        }
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("messageStorage".to_string(), serde_json::json!("jsonl"));
            if let Some(context) = object.get_mut("modelContext").and_then(|value| value.as_object_mut()) {
                context.insert("messages".to_string(), serde_json::json!([]));
            }
        }
        let resolved = title.filter(|value| !value.trim().is_empty()).unwrap_or_else(|| "New chat".to_string());
        (declared, resolved)
    } else {
        remove_session_messages_sidecar(&session_id);
        let messages = snapshot
            .get("modelContext")
            .and_then(|context| context.get("messages"))
            .and_then(|messages| messages.as_array())
            .cloned()
            .unwrap_or_default();
        let resolved = title
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| extract_title(&messages));
        (messages.len(), resolved)
    };
    // 会话级模型覆盖：None = 调用方不关心（read-modify-write 的旁路保存），
    // 保留旧档值，别让旁路保存把用户选的模型洗掉。
    let existing = match &stored_meta {
        Some(meta) => (
            (!meta.model.is_empty()).then(|| meta.model.clone()),
            (!meta.provider.is_empty()).then(|| meta.provider.clone()),
        ),
        None => load_stored_session_model_provider(&session_id),
    };
    let resolved_model = model.or_else(|| existing.0.clone()).unwrap_or_default();
    let resolved_provider = provider.or_else(|| existing.1.clone()).unwrap_or_default();
    let data = SessionData {
        message_count,
        updated_at: now,
        workspace: workspace.clone(),
        model: resolved_model.clone(),
        provider: resolved_provider.clone(),
        // P0-3：顶层副本不再落盘（skip_serializing_if 整个跳过）——快照里
        // 的 modelContext.messages 是唯一消息账。title/message_count 用上面
        // 提取的数组（同一数据），旧档顶层副本仅在读取侧兼容。
        messages: Vec::new(),
        snapshot: Some(snapshot),
    };

    let data_path = dir.join("session.json");
    let temp_path = dir.join("session.json.tmp");
    let serialized = serde_json::to_string_pretty(&data).map_err(|e| format!("serialize: {}", e))?;
    fs::write(&temp_path, &serialized).map_err(|e| format!("write temp: {}", e))?;
    let file = fs::OpenOptions::new().read(true).write(true).open(&temp_path)
        .map_err(|e| format!("open temp: {}", e))?;
    file.sync_all().map_err(|e| format!("sync temp: {}", e))?;
    fs::rename(&temp_path, &data_path).map_err(|e| format!("replace session: {}", e))?;
    // Keep the mutable workspace override in a tiny sidecar as well. Changing
    // folders should not require the picker path to rewrite this potentially
    // very large session.json, while older sessions remain readable through
    // the embedded field below. Do not overwrite an existing sidecar: a
    // workspace selection can be persisted concurrently with a turn that was
    // already in flight, and the newer user choice must win.
    let override_path = workspace_override_path(&session_id);
    if let Some(parent) = override_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir workspace: {}", e))?;
    }
    if !override_path.exists() {
        write_workspace_override(&session_id, &workspace)?;
    }
    let effective_workspace = load_session_workspace(&session_id).unwrap_or(workspace);

    // P0-3：title 由调用方给（消息在侧车，快照里取不到）；旁路整份保存
    // 仍在上面回退到 extract_title。
    update_sessions_index(&session_id, &resolved_title, data.message_count, now, effective_workspace)?;

    // A1：session.json 已落盘之后才写 meta。写失败只让下一次保存退化到旧解析，
    // 不改变保存语义，也不报错。
    let _ = write_session_meta(
        &session_id,
        &SessionMetaSidecar {
            revision,
            model: resolved_model,
            provider: resolved_provider,
        },
    );

    Ok(serialized.len())
}

#[tauri::command]
pub(crate) async fn load_session(session_id: String) -> Result<Option<serde_json::Value>, String> {
    run_blocking(move || load_session_impl(session_id)).await
}

pub(crate) fn load_session_impl(session_id: String) -> Result<Option<serde_json::Value>, String> {
    validate_session_id(&session_id)?;
    let path = sessions_dir().join(&session_id).join("session.json");
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read: {}", e))?;
    let data: SessionData = serde_json::from_str(&raw).map_err(|e| format!("parse: {}", e))?;
    let mut snapshot = data.snapshot.unwrap_or_else(|| serde_json::json!({
        "version": 1,
        "messages": data.messages,
    }));
    // P0 续（2026-11-30）：消息在 messages.jsonl 时，快照里的数组恒为空，
    // 读侧在这里拼回去。旧档没有标记，仍用内嵌 messages（兼容矩阵不变）。
    if snapshot.get("messageStorage").and_then(|value| value.as_str()) == Some("jsonl") {
        let messages = read_session_messages(&session_id);
        if let Some(object) = snapshot.as_object_mut() {
            if let Some(context) = object.get_mut("modelContext").and_then(|value| value.as_object_mut()) {
                context.insert("messages".to_string(), serde_json::Value::Array(messages));
            }
        }
    }
    // P0-1 根治刀：活动 sidecar 比快照内嵌的 uiState.agentActivities 新
    // （活动流只写 sidecar，快照只在回合边界写）。存在且合法时覆盖，缺失/
    // 损坏时回退内嵌值（旧档、sidecar 写失败的会话）。
    if let Some(activities) = load_agent_activities_override(&session_id) {
        let ui_state = snapshot.as_object_mut()
            .map(|object| object.entry("uiState").or_insert_with(|| serde_json::json!({})));
        if let Some(ui_object) = ui_state.and_then(|value| value.as_object_mut()) {
            ui_object.insert("agentActivities".to_string(), activities);
        }
    }
    let workspace = load_session_workspace(&session_id).unwrap_or_else(|_| data.workspace.clone());
    Ok(Some(serde_json::json!({
        "sessionId": session_id,
        "snapshot": snapshot,
        "updatedAt": data.updated_at,
        "messageCount": data.message_count,
        "workspace": workspace,
        "model": data.model,
        "provider": data.provider,
    })))
}

/// Read the stored workspace override for a session ("" when absent).
pub(crate) fn load_session_workspace(session_id: &str) -> Result<String, String> {
    validate_session_id(session_id)?;
    let override_path = workspace_override_path(session_id);
    if override_path.exists() {
        return fs::read_to_string(override_path).map_err(|e| format!("read workspace: {}", e));
    }
    let path = sessions_dir().join(session_id).join("session.json");
    if !path.exists() {
        return Ok(String::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read: {}", e))?;
    let data: SessionData = serde_json::from_str(&raw).map_err(|e| format!("parse: {}", e))?;
    Ok(data.workspace)
}

// ── Per-session usage stats (~/.pure/sessions/<id>/stats.json) ──
// Written by the right panel's 统计 tab. Lives INSIDE the session directory so
// delete_session / delete_all_sessions clean it up together with session.json.
// The frontend keeps an in-memory mirror for synchronous reads; these commands
// are the durable backing store (the browser-localStorage path is only used in
// plain Vite dev where there is no filesystem).

/// Written every turn from the right panel. The body does write + `sync_all()`
/// + rename; on Windows that fsync (and the antivirus hook on it) is tens to
/// hundreds of ms, which as a sync command was billed to the UI thread each
/// turn. `_impl` stays synchronous for the tests.
#[tauri::command]
pub(crate) async fn save_session_stats(session_id: String, stats: serde_json::Value) -> Result<(), String> {
    run_blocking(move || save_session_stats_impl(&session_id, &stats)).await
}

pub(crate) fn save_session_stats_impl(session_id: &str, stats: &serde_json::Value) -> Result<(), String> {
    validate_session_id(session_id)?;
    let _guard = session_persistence_lock().lock().map_err(|_| "session persistence lock poisoned".to_string())?;
    let dir = sessions_dir().join(session_id);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {}", e))?;
    let path = dir.join("stats.json");
    let temp = dir.join("stats.json.tmp");
    let serialized = serde_json::to_string_pretty(stats).map_err(|e| format!("serialize: {}", e))?;
    fs::write(&temp, serialized).map_err(|e| format!("write temp: {}", e))?;
    let file = fs::OpenOptions::new().read(true).write(true).open(&temp)
        .map_err(|e| format!("open temp: {}", e))?;
    file.sync_all().map_err(|e| format!("sync temp: {}", e))?;
    fs::rename(&temp, &path).map_err(|e| format!("replace stats: {}", e))
}

#[tauri::command]
pub(crate) async fn load_session_stats(session_id: String) -> Result<Option<serde_json::Value>, String> {
    run_blocking(move || load_session_stats_impl(&session_id)).await
}

pub(crate) fn load_session_stats_impl(session_id: &str) -> Result<Option<serde_json::Value>, String> {
    validate_session_id(session_id)?;
    let path = sessions_dir().join(session_id).join("stats.json");
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read: {}", e))?;
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|e| format!("parse: {}", e))
}

/// Bulk-load the stats of every session in one IPC round-trip (the session
/// sidebar shows a per-session token/cost summary line and would otherwise do
/// one invoke per row). Returns { sessionId: stats } for sessions that have a
/// stats.json; sessions without one are simply absent from the map.
///
/// `session_ids` optionally narrows the read to a specific set of sessions:
/// the sidebar only displays the 30 most recent ones, so passing its visible
/// ids avoids stat-ing + reading every session's stats.json on every refresh
/// (hundreds of files on a long-lived install). None = the full sweep (the
/// "export all as ZIP" path needs every session).
#[tauri::command]
pub(crate) async fn load_all_session_stats(session_ids: Option<Vec<String>>) -> Result<serde_json::Value, String> {
    run_blocking(move || load_all_session_stats_impl(session_ids)).await
}

pub(crate) fn load_all_session_stats_impl(session_ids: Option<Vec<String>>) -> Result<serde_json::Value, String> {
    if let Some(ids) = &session_ids {
        for id in ids {
            validate_session_id(id)?;
        }
    }
    let dir = sessions_dir();
    let mut out = serde_json::Map::new();
    if !dir.exists() {
        return Ok(serde_json::Value::Object(out));
    }
    let wanted: Option<std::collections::HashSet<String>> =
        session_ids.map(|ids| ids.into_iter().collect());
    for entry in fs::read_dir(&dir).map_err(|e| format!("read dir: {}", e))? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let session_id = entry.file_name().to_string_lossy().to_string();
        if let Some(wanted) = &wanted {
            if !wanted.contains(&session_id) {
                continue;
            }
        }
        let stats_path = entry.path().join("stats.json");
        if !stats_path.exists() {
            continue;
        }
        let raw = match fs::read_to_string(&stats_path) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            out.insert(session_id, v);
        }
    }
    Ok(serde_json::Value::Object(out))
}

/// Startup path: reads the index, then parses the newest session.json — several
/// megabytes for a long conversation. As a sync command that parse ran on the
/// message loop while the window was still painting, i.e. a visible launch stall.
#[tauri::command]
pub(crate) async fn load_last_session() -> Result<Option<serde_json::Value>, String> {
    run_blocking(|| {
        let index_path = sessions_dir().join("index.json");
        if !index_path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&index_path).map_err(|e| format!("read: {}", e))?;
        let list: Vec<SessionMeta> = serde_json::from_str(&raw).unwrap_or_default();
        let latest = list.iter().max_by_key(|s| s.updated_at);
        match latest {
            Some(s) => load_session_impl(s.id.clone()),
            None => Ok(None),
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn load_session_list() -> Result<Vec<serde_json::Value>, String> {
    run_blocking(|| load_session_list_impl()).await
}

pub(crate) fn load_session_list_impl() -> Result<Vec<serde_json::Value>, String> {
    let index_path = sessions_dir().join("index.json");
    let parsed: Option<Vec<SessionMeta>> = if !index_path.exists() {
        None
    } else {
        match fs::read_to_string(&index_path) {
            Ok(raw) => serde_json::from_str::<Vec<SessionMeta>>(&raw).ok(),
            Err(_) => None,
        }
    };
    // 索引自愈（2026-11-17）：缺失 / 损坏 / 空-but-盘上有会话目录时从盘重建
    // 并把索引写回。正常路径（索引完好非空）零额外成本；自愈路径全量解析
    // 每份 session.json，是一次性的修复代价，不是常驻开销。真没会话时重建
    // 也返回空，行为不变。
    let list = match parsed {
        Some(existing) if !existing.is_empty() => existing,
        _ => {
            let rebuilt = rebuild_sessions_index_from_disk();
            if !rebuilt.is_empty() {
                let _ = write_sessions_index_atomic(&rebuilt);
            }
            rebuilt
        }
    };
    Ok(list
        .iter()
        .map(|s| {
            serde_json::json!({
                "id": s.id,
                "title": s.title,
                "createdAt": s.created_at,
                "updatedAt": s.updated_at,
                "messageCount": s.message_count,
                "workspace": s.workspace,
            })
        })
        .collect())
}

/// 索引原子写（2026-11-17）：index.json 过去裸 fs::write——强杀/断电窗口内
/// 截断损坏后，读取侧 from_str 失败退化成空列表，下一次保存只把当前会话写
/// 回索引，其余历史会话从侧栏集体消失（数据还在盘上、UI 永久不可达）。
/// 与 session.json 同款 temp+sync+rename。
pub(crate) fn write_sessions_index_atomic(list: &[SessionMeta]) -> Result<(), String> {
    let dir = sessions_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {}", e))?;
    let index_path = dir.join("index.json");
    let temp_path = dir.join("index.json.tmp");
    let serialized = serde_json::to_string_pretty(list).map_err(|e| format!("serialize: {}", e))?;
    fs::write(&temp_path, &serialized).map_err(|e| format!("write temp: {}", e))?;
    let file = fs::OpenOptions::new().read(true).write(true).open(&temp_path)
        .map_err(|e| format!("open temp: {}", e))?;
    file.sync_all().map_err(|e| format!("sync temp: {}", e))?;
    fs::rename(&temp_path, &index_path).map_err(|e| format!("replace index: {}", e))?;
    Ok(())
}

/// 索引重建（2026-11-17 自愈地基）：扫 sessions 目录里带 session.json 的会话
/// 目录，从盘上元数据重建列表。半截/解析失败的目录跳过——一份坏档不该把
/// 整个列表拖死。workspace 取 workspace.txt sidecar，回退档内字段；title 与
/// message_count 的取数口径与 save_session_impl 一致（新档从 snapshot 取，
/// 旧档回退顶层 messages 副本）。
pub(crate) fn rebuild_sessions_index_from_disk() -> Vec<SessionMeta> {
    let dir = sessions_dir();
    let Ok(entries) = fs::read_dir(&dir) else { return Vec::new() };
    let mut list: Vec<SessionMeta> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(id) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if validate_session_id(id).is_err() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(path.join("session.json")) else { continue };
        let Ok(data) = serde_json::from_str::<SessionData>(&raw) else { continue };
        // 消息切片会话的消息在侧车；索引自愈是罕见路径，在这里多读一次
        // messages.jsonl 换回正确标题，比让侧栏出现一排 New chat 划算。
        let sliced = data
            .snapshot
            .as_ref()
            .and_then(|s| s.get("messageStorage"))
            .and_then(|v| v.as_str())
            == Some("jsonl");
        let messages = if sliced {
            read_session_messages(id)
        } else {
            data.snapshot
                .as_ref()
                .and_then(|s| s.get("modelContext"))
                .and_then(|c| c.get("messages"))
                .and_then(|m| m.as_array())
                .cloned()
                .unwrap_or_else(|| data.messages.clone())
        };
        let title = extract_title(&messages);
        let workspace = load_session_workspace(id).unwrap_or_else(|_| data.workspace.clone());
        list.push(SessionMeta {
            id: id.to_string(),
            title,
            created_at: data.updated_at,
            updated_at: data.updated_at,
            message_count: data.message_count,
            workspace,
        });
    }
    list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
    list
}

/// Update ONLY the workspace override of an already-saved session (used when
/// the user edits the workspace chip without sending a new message, so the
/// change survives an app restart). The mutable value lives in a small sidecar
/// instead of rewriting the complete session snapshot. No-op when the session
/// has never been persisted; its workspace is captured on first save_session.
#[tauri::command]
pub(crate) async fn save_session_workspace(session_id: String, workspace: String) -> Result<(), String> {
    validate_session_id(&session_id)?;
    tokio::task::spawn_blocking(move || save_session_workspace_sync(&session_id, &workspace))
        .await
        .map_err(|e| format!("workspace save task failed: {}", e))??;
    Ok(())
}

// ── 子 agent 活动 sidecar（2026-11-13 性能审计 P0-1 根治刀）─────────────────
// 子 agent 事件 5–20Hz，旧链路每次尾沿都 loadSession→saveSession 整份快照
// 读-改-写（11MB 会话 ≈74ms 主线程 + 18ms 磁盘 + Rust 重序列化），只为更新
// uiState.agentActivities 这几 KB。改走独立 sidecar：写路径永不碰 session.json，
// 读路径（load_session_impl）在 sidecar 存在且合法时用它覆盖快照内嵌值，
// 旧档/未写过 sidecar 的会话自然回退快照内嵌。

pub(crate) fn agent_activities_path(session_id: &str) -> std::path::PathBuf {
    sessions_dir().join(session_id).join("agent_activities.json")
}

#[tauri::command]
pub(crate) async fn save_session_agent_activities(session_id: String, activities: serde_json::Value) -> Result<(), String> {
    validate_session_id(&session_id)?;
    tokio::task::spawn_blocking(move || save_session_agent_activities_sync(&session_id, activities))
        .await
        .map_err(|e| format!("agent activities save task failed: {}", e))??;
    Ok(())
}

pub(crate) fn save_session_agent_activities_sync(session_id: &str, activities: serde_json::Value) -> Result<(), String> {
    validate_session_id(session_id)?;
    let _guard = session_persistence_lock().lock().map_err(|_| "session persistence lock poisoned".to_string())?;
    let dir = sessions_dir().join(session_id);
    // 与 workspace sidecar 同款守卫：会话文件已被删（清空全部会话等）时不再
    // 凭空复活一个只有活动的会话目录。
    if !dir.join("session.json").exists() {
        return Ok(());
    }
    let serialized = serde_json::to_string(&activities).map_err(|e| format!("serialize: {}", e))?;
    let data_path = agent_activities_path(session_id);
    let temp_path = dir.join("agent_activities.json.tmp");
    fs::write(&temp_path, serialized).map_err(|e| format!("write temp: {}", e))?;
    let file = fs::OpenOptions::new().read(true).write(true).open(&temp_path)
        .map_err(|e| format!("open temp: {}", e))?;
    file.sync_all().map_err(|e| format!("sync temp: {}", e))?;
    fs::rename(&temp_path, &data_path).map_err(|e| format!("replace agent activities: {}", e))?;
    Ok(())
}

/// 读回子 agent 活动 sidecar：合法数组才采纳；缺失/损坏一律 None（调用方
/// 回退快照内嵌值）。sidecar 写失败不该拖垮整个会话读取。
pub(crate) fn load_agent_activities_override(session_id: &str) -> Option<serde_json::Value> {
    let path = agent_activities_path(session_id);
    let raw = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    if value.is_array() {
        Some(value)
    } else {
        None
    }
}

pub(crate) fn save_session_workspace_sync(session_id: &str, workspace: &str) -> Result<(), String> {
    validate_session_id(session_id)?;
    let _guard = session_persistence_lock().lock().map_err(|_| "session persistence lock poisoned".to_string())?;
    let dir = sessions_dir().join(session_id);
    let data_path = dir.join("session.json");
    if data_path.exists() {
        // The sidecar is authoritative for this mutable field. Avoid reading,
        // parsing and rewriting the complete session snapshot on every folder
        // selection; long conversations can make that file several megabytes.
        write_workspace_override(session_id, workspace)?;
    }

    let index_path = sessions_dir().join("index.json");
    if index_path.exists() {
        let raw = fs::read_to_string(&index_path).unwrap_or_default();
        let mut list: Vec<SessionMeta> = serde_json::from_str(&raw).unwrap_or_default();
        if let Some(meta) = list.iter_mut().find(|s| s.id == session_id) {
            meta.workspace = workspace.to_string();
        }
        fs::write(
            &index_path,
            serde_json::to_string_pretty(&list).unwrap_or_default(),
        )
        .map_err(|e| format!("write: {}", e))?;
    }
    Ok(())
}

/// Team observability T2 — read-only delegation stats for one session, shown
/// on the delete confirmation card. The archive is the only place role
/// delegation args/outputs live, so deleting it silently destroys harvestable
/// samples; surfacing the count lets the user decide with eyes open. Reads
/// the session.json messages and counts assistant toolCalls whose function
/// name is a registered role (single pass, no schema parsing beyond that).
/// Runs when the delete-confirmation card opens. It parses the WHOLE
/// session.json — a long session's archive is several megabytes — so as a sync
/// command it stalled the UI thread for the duration of that parse.
#[tauri::command]
pub(crate) async fn summarize_session_delegations(
    session_id: String,
    roles: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    run_blocking(move || summarize_session_delegations_impl(&session_id, roles)).await
}

pub(crate) fn summarize_session_delegations_impl(
    session_id: &str,
    roles: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    validate_session_id(session_id)?;
    let path = sessions_dir().join(session_id).join("session.json");
    let Ok(raw) = fs::read_to_string(&path) else {
        // No archive (live-only session) — nothing to lose, no warning.
        return Ok(serde_json::json!({ "delegationCount": 0, "byRole": {} }));
    };
    let parsed: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Ok(serde_json::json!({ "delegationCount": 0, "byRole": {} })),
    };
    let roster = subagent_role_names(roles);
    // 消息切片后 session.json 里没有消息，委派样本在侧车。删除提示不能因此
    // 告诉用户「没有可回收的样本」。
    let messages = if parsed
        .get("snapshot")
        .and_then(|s| s.get("messageStorage"))
        .and_then(|v| v.as_str())
        == Some("jsonl")
    {
        read_session_messages(session_id)
    } else {
        parsed_messages(&parsed)
    };
    let by_role = count_role_delegations(&messages, &roster);
    let delegation_count: u64 = by_role.values().sum();
    Ok(serde_json::json!({ "delegationCount": delegation_count, "byRole": by_role }))
}

/// The role roster as plain names, shared by summarize_session_delegations.
///
/// The caller passes the live surface (`~/.pure/subagents/` included) because
/// Rust cannot know which manifests the TS compiler accepted: a manifest named
/// after a built-in tool is rejected there and must not be counted here, and the
/// manifest's own `name` field is only trustworthy after that compile. The
/// built-in seven stay as the fallback, so a caller that passes nothing gets the
/// pre-13.2 answer instead of an empty one — and 13.2's generated roles, which
/// used to be missing from this list, now reach the count that tells the user
/// what a session delete would throw away.
pub(crate) fn subagent_role_names(extra: Option<Vec<String>>) -> std::collections::HashSet<String> {
    // Keep in sync with BUILT_IN_SUBAGENTS + CODING_AGENT_ROLES + the
    // external-role loader's tag whitelist (non-delegable names excluded).
    let mut names: std::collections::HashSet<String> = [
        "researcher", "code_reviewer", "project_auditor", "task_planner",
        "code_editor", "deep_thinker", "ui_designer",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    for name in extra.unwrap_or_default() {
        if !name.is_empty() {
            names.insert(name);
        }
    }
    names
}

#[cfg(test)]
mod delegation_summary_tests {
    use super::*;

    #[test]
    fn summary_counts_role_delegations_and_ignores_plain_tools() {
        let session = serde_json::json!({
            "messages": [
                { "role": "assistant", "toolCalls": [
                    { "id": "c1", "function": { "name": "researcher", "arguments": "{}" } },
                    { "id": "c2", "function": { "name": "read_file", "arguments": "{}" } },
                    { "id": "c3", "function": { "name": "code_reviewer", "arguments": "{}" } },
                    { "id": "c4", "function": { "name": "researcher", "arguments": "{}" } }
                ] },
                { "role": "assistant", "content": "no calls here" }
            ]
        });
        let dir = std::env::temp_dir().join(format!("pure-delsum-{}", std::process::id()));
        let session_dir = dir.join("session_delsum_test");
        fs::create_dir_all(&session_dir).unwrap();
        fs::write(session_dir.join("session.json"), serde_json::to_string(&session).unwrap()).unwrap();
        // Point sessions_dir at the temp tree for this check.
        // sessions_dir() resolves via pure_home_dir(); use the real command
        // path but with an isolated home through PURE_HOME if available.
        let count = count_role_delegations(&parsed_messages(&session), &subagent_role_names(None));
        assert_eq!(count.get("researcher"), Some(&2));
        assert_eq!(count.get("code_reviewer"), Some(&1));
        assert!(!count.contains_key("read_file"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn role_roster_matches_the_registered_subagent_roles() {
        let roles = subagent_role_names(None);
        for role in ["researcher", "code_reviewer", "project_auditor", "task_planner", "code_editor", "deep_thinker", "ui_designer"] {
            assert!(roles.contains(role), "roster missing {role}");
        }
        assert!(!roles.contains("bash_executor"), "bash_executor is a tool, not a role");
    }

    #[test]
    fn caller_supplied_roles_join_the_roster_and_the_count() {
        // 13.2：生成角色落进 `~/.pure/subagents/` 后可委派，它的委派也是删会话会
        // 丢掉的原料。硬编码名单把这条计数落掉，删除代价提示因此偏低。名单由调用方
        // 传入（TS 侧那份唯一的扫描），Rust 不自己读盘猜编译器收不收。
        let session = serde_json::json!({
            "messages": [
                { "role": "assistant", "toolCalls": [
                    { "id": "g1", "function": { "name": "researcher_focused", "arguments": "{}" } },
                    { "id": "g2", "function": { "name": "researcher", "arguments": "{}" } }
                ] }
            ]
        });
        let bare = count_role_delegations(&parsed_messages(&session), &subagent_role_names(None));
        assert_eq!(bare.get("researcher_focused"), None, "fallback roster must not invent roles");
        let live = subagent_role_names(Some(vec!["researcher_focused".to_string()]));
        let counted = count_role_delegations(&parsed_messages(&session), &live);
        assert_eq!(counted.get("researcher_focused"), Some(&1));
        assert_eq!(counted.get("researcher"), Some(&1));
    }
}

pub(crate) fn parsed_messages(session: &serde_json::Value) -> Vec<serde_json::Value> {
    session
        .get("messages")
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn count_role_delegations(
    messages: &[serde_json::Value],
    roles: &std::collections::HashSet<String>,
) -> std::collections::BTreeMap<String, u64> {
    let mut by_role = std::collections::BTreeMap::new();
    for message in messages {
        let Some(calls) = message.get("toolCalls").and_then(|c| c.as_array()) else { continue };
        for call in calls {
            let Some(name) = call.get("function").and_then(|f| f.get("name")).and_then(|n| n.as_str()) else { continue };
            if roles.contains(name) {
                *by_role.entry(name.to_string()).or_insert(0) += 1;
            }
        }
    }
    by_role
}

#[tauri::command]
pub(crate) fn delete_session(session_id: String) -> Result<(), String> {
    validate_session_id(&session_id)?;
    // Drop the session from the index synchronously so the sidebar refreshes
    // immediately; the heavier filesystem cleanup (session dir + tmp workspace)
    // runs on a background thread and must not block the UI.
    remove_session_from_index(&session_id)?;
    let id = session_id.clone();
    std::thread::spawn(move || {
        let _ = cleanup_session_files(&id);
    });
    Ok(())
}

pub(crate) fn remove_session_from_index(session_id: &str) -> Result<(), String> {
    let index_path = sessions_dir().join("index.json");
    if !index_path.exists() {
        return Ok(());
    }
    let raw = fs::read_to_string(&index_path).unwrap_or_default();
    // 损坏基座同刀（2026-11-17）：索引损坏时先从盘重建再删行——否则删除
    // 一条会话会把「索引已损坏」升级成「索引只剩零星条目」，其余会话跟着
    // 从侧栏消失。
    let mut list: Vec<SessionMeta> = match serde_json::from_str::<Vec<SessionMeta>>(&raw) {
        Ok(existing) if !existing.is_empty() => existing,
        _ => rebuild_sessions_index_from_disk(),
    };
    list.retain(|s| s.id != session_id);
    write_sessions_index_atomic(&list)
}

/// Remove one session's durable files: the session directory and the
/// application tmp workspace (generated files + pasted/dropped inputs).
pub(crate) fn cleanup_session_files(session_id: &str) -> Result<(), String> {
    let dir = sessions_dir().join(session_id);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("remove: {}", e))?;
    }
    let tmp_dir = application_tmp_dir().join(safe_session_component(session_id));
    if tmp_dir.exists() {
        fs::remove_dir_all(&tmp_dir).map_err(|e| format!("remove tmp workspace: {}", e))?;
    }
    // A4（性能审计）：图片原图/缩略图的附件目录在 sessions 以外（~/.pure/
    // attachments/<hex(id)>）——不随会话目录删除就会永远留成孤儿。只删应用
    // 自己维护的目录，用户原始文件不在里面。
    let attachments = attachments_dir().join(safe_session_component(session_id));
    if attachments.exists() {
        let _ = fs::remove_dir_all(&attachments);
    }
    // 子代理/父回合的 checkpoint 不住在 sessions 目录（独立根，见下方
    // checkpoints_dir），会话删除时一并扫走——不留盘上幽灵断点。
    let _ = cleanup_session_checkpoints(session_id);
    Ok(())
}

// ── 第 3 期持久性：子代理 checkpoint 落盘（~/.pure/checkpoints/）──
// GUI 的 WebView 没有 node:fs，进不了 CLI 那份 FSStore，落盘走这三条命令
// （TS 侧镜像 store 见 src/ui/checkpointStore.ts）。目录布局与 FSStore 同
// 构：<root>/<sessionId>/checkpoints/v%03d.json——键是稳定派生的支
// sessionId（sub_<父会话>_<tool>_<hash>，字符安全同 validate_session_id），
// 外加父回合 checkpoint 用会话本名。随会话删除按「本名 + sub_<id>_ 前缀」
// 清扫，delete_all 清整根。

pub(crate) fn checkpoints_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("checkpoints")
}

pub(crate) fn save_checkpoint_impl(session_id: String, checkpoint: serde_json::Value) -> Result<(), String> {
    validate_session_id(&session_id)?;
    let version = checkpoint.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
    let dir = checkpoints_dir().join(&session_id).join("checkpoints");
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {}", e))?;
    let serialized = serde_json::to_string(&checkpoint).map_err(|e| format!("serialize: {}", e))?;
    // tmp + rename 原子落盘（session.json 同款）：半截 checkpoint 比没有更
    // 糟——它会被续跑当真断点喂给引擎。
    let final_path = dir.join(format!("v{:03}.json", version));
    let temp_path = dir.join(format!("v{:03}.json.tmp", version));
    fs::write(&temp_path, serialized).map_err(|e| format!("write temp: {}", e))?;
    fs::rename(&temp_path, &final_path).map_err(|e| format!("rename: {}", e))
}

#[tauri::command]
pub(crate) async fn save_checkpoint(session_id: String, checkpoint: serde_json::Value) -> Result<(), String> {
    run_blocking(move || save_checkpoint_impl(session_id, checkpoint)).await
}

pub(crate) fn load_session_checkpoints_impl(parent_session_id: String) -> Result<Vec<serde_json::Value>, String> {
    validate_session_id(&parent_session_id)?;
    let root = checkpoints_dir();
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(&root) else {
        return Ok(out);
    };
    let own_prefix = format!("sub_{}_", parent_session_id);
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(|s| s.to_string()) else { continue };
        let owned = name == parent_session_id || name.starts_with(&own_prefix);
        if !owned {
            continue;
        }
        let cp_dir = entry.path().join("checkpoints");
        let Ok(files) = fs::read_dir(&cp_dir) else { continue };
        // version 升序排（FSStore 同语义：排尾是最新断点）。
        let mut versions: Vec<(u64, std::path::PathBuf)> = files
            .flatten()
            .filter_map(|f| {
                let n = f.file_name().to_str()?.to_string();
                let v = n.strip_prefix('v')?.strip_suffix(".json")?.parse::<u64>().ok()?;
                Some((v, f.path()))
            })
            .collect();
        versions.sort();
        for (_, path) in versions {
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                    out.push(serde_json::json!({ "sessionId": name, "checkpoint": value }));
                }
            }
        }
    }
    Ok(out)
}

/// openSession 预热用：一次把某会话名下（本名 + sub_ 前缀支）的全部断点
/// 拉回。GUI 的 IStateStore.loadSession 是同步签名，异步盘 IO 只能靠预热
/// 一次换平。
#[tauri::command]
pub(crate) async fn load_session_checkpoints(parent_session_id: String) -> Result<Vec<serde_json::Value>, String> {
    run_blocking(move || load_session_checkpoints_impl(parent_session_id)).await
}

pub(crate) fn cleanup_session_checkpoints(session_id: &str) -> Result<(), String> {
    validate_session_id(session_id)?;
    let root = checkpoints_dir();
    let Ok(entries) = fs::read_dir(&root) else {
        return Ok(());
    };
    let prefix = format!("sub_{}_", session_id);
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else { continue };
        if name == session_id || name.starts_with(&prefix) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn delete_session_checkpoints(session_id: String) -> Result<(), String> {
    run_blocking(move || cleanup_session_checkpoints(&session_id)).await
}

/// A conversation the user never talked to is not a session. Older versions
/// could persist an untouched chat, leaving a "New chat" index row with zero
/// messages; the frontend no longer saves empty sessions, so this one
/// best-effort sweep at startup clears out the legacy rows (and their files).
/// Idempotent and cheap: after the first run there is nothing left to prune.
pub(crate) fn prune_empty_sessions() {
    let Ok(_guard) = session_persistence_lock().lock() else { return };
    let index_path = sessions_dir().join("index.json");
    let Ok(raw) = fs::read_to_string(&index_path) else { return };
    let list: Vec<SessionMeta> = match serde_json::from_str(&raw) {
        Ok(list) => list,
        Err(_) => return,
    };
    let empty_ids: Vec<String> = list
        .iter()
        .filter(|s| s.message_count == 0)
        .map(|s| s.id.clone())
        .collect();
    if empty_ids.is_empty() {
        return;
    }
    let kept: Vec<SessionMeta> = list.into_iter().filter(|s| s.message_count > 0).collect();
    if fs::write(&index_path, serde_json::to_string_pretty(&kept).unwrap_or_default()).is_err() {
        return;
    }
    drop(_guard);
    std::thread::spawn(move || {
        for id in empty_ids {
            let _ = cleanup_session_files(&id);
        }
    });
}

#[tauri::command]
pub(crate) fn delete_all_sessions() -> Result<(), String> {
    let dir = sessions_dir();
    if !dir.exists() {
        return Ok(());
    }

    let index_path = dir.join("index.json");
    let session_ids: Vec<String> = if index_path.exists() {
        let raw = fs::read_to_string(&index_path).unwrap_or_default();
        serde_json::from_str::<Vec<SessionMeta>>(&raw)
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.id)
            .collect()
    } else {
        vec![]
    };

    // Empty the index synchronously (sidebar updates at once), then remove the
    // directories in the background. Only tmp workspaces of persisted sessions
    // are removed; the tmp root itself is left alone because an active or
    // unsaved session may still be using another temporary directory.
    fs::write(&index_path, "[]").map_err(|e| format!("write: {}", e))?;
    std::thread::spawn(move || {
        let _ = cleanup_all_session_files(&dir, &session_ids);
    });
    Ok(())
}

pub(crate) fn cleanup_all_session_files(dir: &std::path::Path, session_ids: &[String]) -> Result<(), String> {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
    for session_id in session_ids {
        let tmp_dir = application_tmp_dir().join(safe_session_component(session_id));
        if tmp_dir.exists() {
            let _ = fs::remove_dir_all(&tmp_dir);
        }
    }
    // A4（性能审计）：附件根整根清空（与上面 session 目录一起走）。
    let attachments_root = attachments_dir();
    if attachments_root.exists() {
        let _ = fs::remove_dir_all(&attachments_root);
    }
    // 断点整根清空（checkpoint 键与快照目录解耦，不在上面被扫到的集合里）。
    let cp_root = checkpoints_dir();
    if let Ok(entries) = fs::read_dir(&cp_root) {
        for entry in entries.flatten() {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    Ok(())
}

// 标题取首条用户消息前 6 个字（超长加省略号）——与 TS 侧 extractTitle 同一
// 规则（2026-09-26 用户定调），两侧不一致会出现落盘前后标题跳变。
pub(crate) fn extract_title(messages: &[serde_json::Value]) -> String {
    // 标题必须是用户的话。两类「第一句不是用户输入」的脏形状都不配当标题：
    // 引擎注入的 internal 消息（失败重试注、接续指令——真实案例 B 会话列表
    // 出现「Tool call execute_command failed…」）与 <task_context> 协议壳
    // （壳里是给模型看的上下文，用户的话在壳外——真实案例 A 会话标题成了
    // 「<task_…」）。跳过/剥壳，剥完为空继续向后找，实在没有才落 New chat
    // （2026-09-29，与前端 extractTitle 同一规则）。
    for m in messages {
        if m.get("role").and_then(|r| r.as_str()) != Some("user") {
            continue;
        }
        if m.get("internal").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        let Some(content) = m.get("content").and_then(|c| c.as_str()) else {
            continue;
        };
        let stripped = strip_task_context(content).trim();
        if stripped.is_empty() {
            continue;
        }
        let title: String = stripped.chars().take(6).collect();
        return if stripped.chars().count() > 6 {
            format!("{}…", title)
        } else {
            title
        };
    }
    "New chat".to_string()
}

/// 剥掉 <task_context>…</task_context> 协议壳，只留壳外用户原话（与前端
/// stripUserTurnContext 同一规则：壳是给模型看的上下文，回放/标题只认壳外；
/// 壳不完整时原样返回）。
pub(crate) fn strip_task_context(content: &str) -> &str {
    const OPEN: &str = "<task_context>";
    const CLOSE: &str = "</task_context>";
    let Some(open) = content.find(OPEN) else {
        return content;
    };
    let close = content[open + OPEN.len()..]
        .find(CLOSE)
        .map(|offset| open + OPEN.len() + offset);
    match close {
        Some(close) => content[close + CLOSE.len()..].trim_start_matches('\n'),
        None => content,
    }
}

pub(crate) fn update_sessions_index(
    session_id: &str,
    title: &str,
    message_count: usize,
    updated_at: u64,
    workspace: String,
) -> Result<(), String> {
    let dir = sessions_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {}", e))?;

    let index_path = dir.join("index.json");
    // 损坏感知基座（2026-11-17）：索引读不出（截断/损坏）或读成空但盘上有
    // 会话目录时，不再从空列表起底——那会把其余历史会话从索引里永久孤儿化
    // （只剩当前会话可见）。从盘扫描重建基座，再 upsert 当前会话。
    let mut list: Vec<SessionMeta> = if index_path.exists() {
        let raw = fs::read_to_string(&index_path).unwrap_or_default();
        match serde_json::from_str::<Vec<SessionMeta>>(&raw) {
            Ok(existing) if !existing.is_empty() => existing,
            _ => rebuild_sessions_index_from_disk(),
        }
    } else {
        Vec::new()
    };

    let existing = list.iter().position(|s| s.id == session_id);
    let meta = SessionMeta {
        id: session_id.to_string(),
        title: title.to_string(),
        created_at: existing.map(|i| list[i].created_at).unwrap_or(updated_at),
        updated_at,
        message_count,
        workspace,
    };

    if let Some(i) = existing {
        list[i] = meta;
    } else {
        list.push(meta);
    }

    write_sessions_index_atomic(&list)
}
