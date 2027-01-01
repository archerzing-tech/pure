// src-tauri/src/file_tools.rs
// 从 lib.rs 按域拆出（P4-1）：文件工具命令（读/写/编辑/搜索/查找/列目录/glob）。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  File Tools
// ═══════════════════════════════════════════════════════════════════════════════

/// `~`/`~\`/`$HOME`/`%USERPROFILE%` 前缀展开为真实主目录——模型常把 shell
/// 习惯带进文件工具参数（真机判例 2026-10-16：read_file "~/Downloads/…" 报
/// os error 2，只因 `~` 没人展开）。跨平台差异在这里收口：home 来源与
/// pure_home_dir 同源（Windows 只设 USERPROFILE 不设 HOME）；`~\` 与
/// `%USERPROFILE%\` 是 Windows 侧惯用写法，光认 `~/` 会漏。`~user`、
/// `$HOMEWORK` 这类非边界前缀按字面不动（展开反而错）。展开产物再走常规
/// 解析，绝对路径全盘可达的契约不变。与 resolve_document_path 的 `~/`/
/// `$HOME` 展开同语义（那边是宽松前缀匹配，这边要求边界）；TS 侧同构函数
/// 在 NodeToolAdapter 的 expandTilde，改必须同步。纯函数注入 home，测试
/// 不碰进程环境，任何平台跑结果一致。
pub(crate) fn expand_tilde_with(path: &str, home: &str) -> String {
    let home = home.trim_end_matches(['/', '\\']);
    let joined = |rest: &str| -> String {
        let rest = rest.trim_start_matches(['/', '\\']);
        if rest.is_empty() {
            home.to_string()
        } else {
            format!("{home}{}{rest}", std::path::MAIN_SEPARATOR)
        }
    };
    let at_boundary = |rest: &str| rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\');
    if path == "~" {
        home.to_string()
    } else if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        joined(rest)
    } else if let Some(rest) = path.strip_prefix("$HOME") {
        if at_boundary(rest) { joined(rest) } else { path.to_string() }
    } else if let Some(rest) = path.strip_prefix("%USERPROFILE%") {
        if at_boundary(rest) { joined(rest) } else { path.to_string() }
    } else {
        path.to_string()
    }
}

pub(crate) fn expand_tilde(path: &str) -> PathBuf {
    PathBuf::from(expand_tilde_with(path, &pure_home_dir()))
}

/// Resolve a tool path below `workspace`.
///
/// Tool schemas describe paths relative to the workspace, but models sometimes
/// echo the selected absolute workspace path back in `path`. `Path::join`
/// treats an absolute second argument as a replacement, so handle that case
/// explicitly and accept it only when it still resolves inside the workspace.
/// The nearest existing ancestor is canonicalized before missing children are
/// appended; this keeps new-file writes safe even when an intermediate
/// directory is a symlink.
pub(crate) fn resolve(workspace: &str, path: &str) -> Result<PathBuf, String> {
    resolve_with_home(workspace, path, &pure_home_dir())
}

/// 同 resolve，但 home 从参数注入：测试并行修改 HOME 时不受其他用例污染。
pub(crate) fn resolve_with_home(workspace: &str, path: &str, home: &str) -> Result<PathBuf, String> {
    let workspace_path = PathBuf::from(workspace.trim());
    if workspace_path.as_os_str().is_empty() {
        return Err("workspace is required".to_string());
    }
    let requested_path = PathBuf::from(expand_tilde_with(path.trim(), home));
    if requested_path.as_os_str().is_empty() {
        return Err("path is required".to_string());
    }
    path_policy::resolve_workspace_path(&workspace_path, &requested_path)
}

pub(crate) fn has_symlink_component(workspace: &str, path: &str) -> bool {
    let base = PathBuf::from(workspace.trim());
    // 与 resolve 同吃 `~` 展开：守卫若不展开，`~/x` 会被 join 到 workspace
    // 下检查，symlink 检查错位形同虚设。
    let requested = expand_tilde(path.trim());
    let candidate = if requested.is_absolute() { requested } else { base.join(requested) };
    let Ok(normalized) = path_policy::normalize_lexical(&candidate) else { return false };
    // Guard against an ACTUAL symlink component in the path itself. Paths
    // inside the workspace are checked relative to the workspace root (catches
    // a middle-component symlink like workspace/link -> elsewhere).
    if let Ok(relative) = normalized.strip_prefix(&base) {
        let mut current = base;
        for component in relative.components() {
            if let std::path::Component::Normal(value) = component {
                current.push(value);
                if fs::symlink_metadata(&current)
                    .map(|metadata| metadata.file_type().is_symlink())
                    .unwrap_or(false)
                {
                    return true;
                }
            }
        }
        false
    } else {
        false
    }
}


// 刀 D1（2026-10-10）read_file 真杠杆的 Rust 镜像常数，TS 侧同款在
// src/shared/readFileHead.ts——改这里必须同步改那边。默认头部行数上限让
// 绝大多数源码文件全文返回零变化；头部字符预算给引擎 40k 截断留足余量，
// 保证脚注（总行数 + 建议范围）在引擎截断下也能存活。
pub(crate) const READ_FILE_HEAD_LINES: usize = 2000;
pub(crate) const READ_FILE_HEAD_MAX_CHARS: usize = 32_000;
// 显式范围（startLine/endLine）输出预算（2026-11-17），TS 侧同款在
// readFileHead.ts（READ_FILE_LINE_MAX_CHARS / READ_FILE_RANGE_MAX_CHARS）：
// 范围请求本身也可能大到撞引擎 40k 盲截，盲截 notice 的「请用
// startLine/endLine」对刚做过这件事的模型是循环指路。
pub(crate) const READ_FILE_LINE_MAX_CHARS: usize = 2_000;
pub(crate) const READ_FILE_RANGE_MAX_CHARS: usize = 32_000;

/// 显式范围的输出预算与行截断。TS 侧单源 readFileHead.ts 的
/// readFileRangeSlice / readFileRangeFooter，常数、行截断标记与续读脚注逐字
/// 镜像，改必须同步：
///  - 小范围（≤32k 字符且无行内超长）逐字返回，与旧版零漂移；
///  - 行内超长（minified JS / 单行 JSON）按 2000 字符截断加标记——整行过桥
///    只会烧 IPC 再被盲截，标记让模型至少知道这行有多长；
///  - 整体超预算按行截断，追加续读脚注（总行数 + 已显示 + 续读起点）。
pub(crate) fn format_numbered_lines(lines: &[String], start_line: usize) -> String {
    let mut out = String::new();
    for (index, line) in lines.iter().enumerate() {
        if index > 0 {
            out.push('\n');
        }
        out.push_str(&format!("{}→{}", start_line + index, line));
    }
    out
}

/// 行首 gutter 的字节长度（含 `→`）。与 TS 侧 /^[ \t]*\d+→/ 同判据。
pub(crate) fn gutter_prefix_len(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    let digits_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start {
        return None;
    }
    if line[i..].starts_with('→') {
        Some(i + '→'.len_utf8())
    } else {
        None
    }
}

/// 整块都带 gutter 才剥离；任一行不带就返回 None（真实内容可能以数字开头）。
pub(crate) fn strip_line_number_gutter(text: &str) -> Option<String> {
    let mut any = false;
    let mut out: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        match gutter_prefix_len(line) {
            Some(prefix) => {
                any = true;
                out.push(&line[prefix..]);
            }
            None if line.is_empty() => out.push(""),
            None => return None,
        }
    }
    if !any {
        return None;
    }
    Some(out.join("\n"))
}

pub(crate) fn line_range_at(text: &str, index: usize, replacement: &str) -> (usize, usize) {
    let cut = index.min(text.len());
    let before = &text[..cut];
    let start_line = before.bytes().filter(|b| *b == b'\n').count() + 1;
    let end_line = start_line + replacement.bytes().filter(|b| *b == b'\n').count();
    (start_line, end_line)
}

/// 改动回显：带行号的 ±3 行窗口，最多 10 行（与 shared/lineGutter.ts 同参数）。
pub(crate) fn format_edit_hunk(text: &str, start_line: usize, end_line: usize) -> String {
    const CONTEXT: usize = 3;
    const MAX_LINES: usize = 10;
    let lines: Vec<&str> = text.split('\n').collect();
    let total = lines.len();
    let from = start_line.saturating_sub(CONTEXT).max(1);
    let mut to = (end_line.max(start_line) + CONTEXT).min(total);
    if to >= from && to - from + 1 > MAX_LINES {
        to = from + MAX_LINES - 1;
    }
    if from > total {
        return String::new();
    }
    let slice: Vec<String> = lines[from - 1..to].iter().map(|line| line.to_string()).collect();
    format_numbered_lines(&slice, from)
}

pub(crate) fn finish_explicit_range(kept: Vec<String>, range_start: usize, line_numbers: bool) -> String {
    let total_lines = kept.len();
    let mut processed: Vec<String> = Vec::with_capacity(total_lines);
    for line in &kept {
        let char_count = line.chars().count();
        if char_count <= READ_FILE_LINE_MAX_CHARS {
            processed.push(line.clone());
            continue;
        }
        let shown: String = line.chars().take(READ_FILE_LINE_MAX_CHARS).collect();
        processed.push(format!(
            "{}…[本行共 {} 字符，已截断；读剩余部分用 execute_command 分段提取]",
            shown, char_count
        ));
    }
    let mut chars = 0usize;
    let mut take = 0usize;
    let mut out_lines: Vec<&str> = Vec::with_capacity(total_lines);
    for p in &processed {
        let len = p.chars().count();
        if take > 0 && chars + len + 1 > READ_FILE_RANGE_MAX_CHARS {
            break;
        }
        chars += len + 1;
        take += 1;
        out_lines.push(p);
    }
    // 行号在预算判定之后加：与 TS 侧 explicitRangeResult 同序，否则同样的
    // 字符预算在开关两档下会切出不同行数。
    let mut out = if line_numbers {
        let numbered: Vec<String> = out_lines.iter().map(|line| (*line).to_string()).collect();
        format_numbered_lines(&numbered, range_start)
    } else {
        out_lines.join("\n")
    };
    if take < total_lines {
        out.push_str(&format!(
            "\n\n[read_file：范围共 {} 行，以上显示前 {} 行（超字符预算，已按行截断）。继续读用 startLine={}（可配 endLine）；定位内容用 code_searcher。]",
            total_lines,
            take,
            range_start + take
        ));
    }
    out
}

/// 后台命令日志的 basename 模式（pure-bg-<id>.log）。与
/// src/shared/backgroundCommand.ts 的 isBackgroundLogPath 同构，改必须同步。
pub(crate) fn is_background_log_path(path: &str) -> bool {
    let base = path.rsplit(['/', '\\']).next().unwrap_or("");
    base.starts_with("pure-bg-") && base.ends_with(".log")
}

#[tauri::command]
pub(crate) async fn read_file(
    workspace: String,
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    head_lines: Option<usize>,
    outline: Option<bool>,
    line_numbers: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || read_file_impl(workspace, path, start_line, end_line, head_lines, outline, line_numbers)).await
}

pub(crate) fn read_file_impl(
    workspace: String,
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    head_lines: Option<usize>,
    outline: Option<bool>,
    line_numbers: Option<bool>,
) -> Result<String, String> {
    // 默认关：内部调用方（撤销快照 / artifact 预览 / overlay 守卫）用 read_file
    // 取原始正文，带行号会把 gutter 写回磁盘。只有模型面向的适配器会传 true。
    let numbered = line_numbers.unwrap_or(false);
    // 倒置范围（startLine > endLine）不能静默返回空片：与 TS 侧同口径报错
    // （2027-01-01 游戏实测 startLine=50,endLine=40）。
    if outline != Some(true) {
        if let (Some(s), Some(e)) = (start_line, end_line) {
            if s > e {
                return Err(format!(
                    "read_file: invalid range startLine={} > endLine={} — both are 1-indexed and endLine must be >= startLine.",
                    s, e
                ));
            }
        }
    }
    let full = resolve(&workspace, &path)?;
    let meta = fs::metadata(&full).map_err(|e| {
        // 后台日志的引用悬空：路径随工具结果写进对话记录成为永久引用，文件却
        // 无任何保留机制——系统定期清临时目录（macOS 每日清 3 天未访问的
        // /tmp）、期间跑过的清理命令都可能移走它（pure 自己从不清）。给模型
        // 结构化出路，别对同一路径反复重试绕圈（E3 真机判例）。文案与
        // backgroundCommand.ts 的 BACKGROUND_LOG_MISS_HINT 同源，改必须同步。
        if e.kind() == std::io::ErrorKind::NotFound && is_background_log_path(&path) {
            return "read_file: 后台命令日志已不存在——临时目录会被系统定期清理（macOS 清 3 天未访问的 /tmp 文件），之前的清理命令也可能删过它。日志消失不代表任务失败：先验证任务实际效果（ps 查进程 / curl 探端口）；确需日志就重跑命令拿新日志，别重试同一路径。".to_string();
        }
        format!("read_file: {}", e)
    })?;
    if meta.is_dir() {
        // 目录不报错（2026-10-22）：模型经常只把 path 精确到目录层——过去
        // 报「是目录，请用 list_files」等于整轮白跑 + 一次空转往返。这里
        // 直接按 list_files_impl 非递归同款格式给出目录内容，一次往返就能
        // 继续。与 NodeToolAdapter.readDirectoryListing 语义一致，改要同步。
        let read_dir = fs::read_dir(&full).map_err(|e| format!("read_file: {}", e))?;
        const DIR_LISTING_MAX: usize = 2000;
        let mut items: Vec<String> = Vec::new();
        let mut truncated = false;
        for entry in read_dir {
            if items.len() >= DIR_LISTING_MAX {
                truncated = true;
                break;
            }
            let entry = entry.map_err(|e| format!("read_file: {}", e))?;
            items.push(entry.file_name().to_string_lossy().to_string());
        }
        items.sort();
        let listing = if items.is_empty() {
            "(empty directory)".to_string()
        } else {
            items.join("\n")
        };
        return Ok(if truncated {
            format!(
                "[read_file：'{}' 是目录，以下为其内容（前 {} 项）；读具体文件请在 path 补全到文件名。]\n\n{}\n\n[截断] 仅显示前 {} 项；目录还有更多内容，请缩小 path 或用 list_files 的 pattern 过滤。",
                path, DIR_LISTING_MAX, listing, DIR_LISTING_MAX
            )
        } else {
            format!(
                "[read_file：'{}' 是目录，以下为其内容；读具体文件请在 path 补全到文件名。]\n\n{}",
                path, listing
            )
        });
    }
    if meta.len() > MAX_READ_BYTES {
        return Err(format!(
            "read_file: 文件 {}MB 超过读取上限 64MB；可以改用 code_searcher 搜索其中的内容，或用 execute_command 分段读取。",
            meta.len() / 1024 / 1024
        ));
    }
    // A3（2026-11-13 性能审计）：显式行范围（start+end）走流式首窗读取——
    // 40MB 日志只取 1000–1200 行时不必整份读/解码。容器格式（pdf/docx/xlsx…）
    // 与二进制仍走整份提取；窗口输出过同一个 finish_explicit_range 预算。
    // outline 是全文语义，跳过窗口捷径（schema 已写明忽略行范围）。
    if outline != Some(true) && start_line.is_some() && end_line.is_some() {
        if let Ok(Some(windowed)) = read_text_range_prefix(&full, start_line, end_line) {
            return Ok(finish_explicit_range(windowed, start_line.unwrap_or(1).max(1), numbered));
        }
    }
    let bytes = fs::read(&full).map_err(|e| format!("read_file: {}", e))?;
    let (text, note) = extract_file_text(&bytes, &full);
    let text = text.trim().to_string();
    if text.is_empty() && !note.is_empty() {
        return Err(format!("read_file: '{}' — {}", path, note));
    }
    if text.is_empty() {
        return Ok("(empty file)".to_string());
    }
    // 符号大纲（2026-11-17）：中大型文件先给结构，模型再决定读哪一段。
    if outline == Some(true) {
        return Ok(symbol_outline(&text, &path));
    }
    slice_read_file_text(text, start_line, end_line, head_lines, numbered)
}

// ═══════════════════════════════════════════════════════════════════════════════
//  read_file 执行层按文件指纹缓存（2027-01-01，与 src/adapter/node/fileReadCache.ts 同口径）
//  为什么：写别的文件/跑命令不该让无关文件的已读正文失效；是否可复用只看目标文件
//  在磁盘上的形态（mtime + ctime + size + inode）与写入口定向失效。只在内存。
// ═══════════════════════════════════════════════════════════════════════════════

const READ_CACHE_MAX_ENTRIES: usize = 64;
const READ_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;

struct ReadCacheEntry {
    fingerprint: String,
    text: String,
    bytes: usize,
    tick: u64,
}

#[derive(Default)]
struct ReadFileCache {
    entries: std::collections::HashMap<String, ReadCacheEntry>,
    total_bytes: usize,
    tick: u64,
}

fn read_file_cache() -> &'static std::sync::Mutex<ReadFileCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<ReadFileCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(ReadFileCache::default()))
}

/// 规范化绝对路径（含符号链接实际形态）；Windows 折小写，避免大小写差异分桶。
fn read_cache_key(path: &std::path::Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut key = canonical.to_string_lossy().into_owned();
    if cfg!(windows) {
        key = key.to_lowercase();
    }
    key
}

/// 文件指纹：Unix 用 dev+ino+size+mtime+ctime；Windows 标准库稳定 API 没有
/// 文件号与 ctime，保守退回 size+modified+created（同大小同时间戳的原地改写
/// 仍由写入口定向失效兜住）。
fn read_cache_fingerprint(path: &std::path::Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(format!(
            "{}:{}:{}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.len(),
            meta.mtime(),
            meta.mtime_nsec(),
            meta.ctime(),
            meta.ctime_nsec()
        ))
    }
    #[cfg(not(unix))]
    {
        use std::time::UNIX_EPOCH;
        let nanos = |t: std::io::Result<std::time::SystemTime>| {
            t.ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        };
        Some(format!(
            "win:0:{}:{}:{}",
            meta.len(),
            nanos(meta.modified()),
            nanos(meta.created())
        ))
    }
}

fn lookup_read_cache(key: &str, fingerprint: &str) -> Option<String> {
    let mut cache = read_file_cache().lock().ok()?;
    let matched = cache
        .entries
        .get(key)
        .map(|entry| entry.fingerprint == fingerprint)
        .unwrap_or(false);
    if !matched {
        if let Some(removed) = cache.entries.remove(key) {
            cache.total_bytes = cache.total_bytes.saturating_sub(removed.bytes);
        }
        return None;
    }
    cache.tick += 1;
    let tick = cache.tick;
    cache.entries.get_mut(key).map(|entry| {
        entry.tick = tick;
        entry.text.clone()
    })
}

fn remember_read_cache(key: &str, fingerprint: &str, text: &str) {
    let Ok(mut cache) = read_file_cache().lock() else {
        return;
    };
    if let Some(old) = cache.entries.remove(key) {
        cache.total_bytes = cache.total_bytes.saturating_sub(old.bytes);
    }
    cache.tick += 1;
    let entry = ReadCacheEntry {
        fingerprint: fingerprint.to_string(),
        text: text.to_string(),
        bytes: text.len(),
        tick: cache.tick,
    };
    cache.total_bytes += entry.bytes;
    cache.entries.insert(key.to_string(), entry);
    while cache.entries.len() > READ_CACHE_MAX_ENTRIES || cache.total_bytes > READ_CACHE_MAX_BYTES {
        let oldest = cache
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.tick)
            .map(|(key, _)| key.clone());
        let Some(oldest) = oldest else { break };
        if let Some(removed) = cache.entries.remove(&oldest) {
            cache.total_bytes = cache.total_bytes.saturating_sub(removed.bytes);
        }
    }
}

/// 写入口定向失效：写到哪个路径就清哪个路径的缓存（与 Node 侧同名同口径）。
pub(crate) fn invalidate_read_cache_path(path: &std::path::Path) {
    if let Ok(mut cache) = read_file_cache().lock() {
        if let Some(removed) = cache.entries.remove(&read_cache_key(path)) {
            cache.total_bytes = cache.total_bytes.saturating_sub(removed.bytes);
        }
    }
}

pub(crate) fn clear_read_cache() {
    if let Ok(mut cache) = read_file_cache().lock() {
        cache.entries.clear();
        cache.total_bytes = 0;
    }
}

#[derive(serde::Serialize, Clone)]
pub(crate) struct ReadFileCachedResult {
    pub content: String,
    pub cached: bool,
    pub path: String,
}

#[tauri::command]
pub(crate) async fn read_file_cached(
    workspace: String,
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    head_lines: Option<usize>,
    outline: Option<bool>,
    line_numbers: Option<bool>,
) -> Result<ReadFileCachedResult, String> {
    run_blocking(move || {
        read_file_cached_impl(workspace, path, start_line, end_line, head_lines, outline, line_numbers)
    })
    .await
}

/// 模型面向的 read_file 通道：在 read_file_impl 的语义之上加按文件指纹缓存。
/// 内部调用方继续走 read_file_impl 旁路，拿原始正文（lineNumbers 默认关）。
pub(crate) fn read_file_cached_impl(
    workspace: String,
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    head_lines: Option<usize>,
    outline: Option<bool>,
    line_numbers: Option<bool>,
) -> Result<ReadFileCachedResult, String> {
    let numbered = line_numbers.unwrap_or(false);
    // 倒置范围（startLine > endLine）不能静默返回空片：与 TS 侧同口径报错
    // （2027-01-01 游戏实测 startLine=50,endLine=40）。
    if outline != Some(true) {
        if let (Some(s), Some(e)) = (start_line, end_line) {
            if s > e {
                return Err(format!(
                    "read_file: invalid range startLine={} > endLine={} — both are 1-indexed and endLine must be >= startLine.",
                    s, e
                ));
            }
        }
    }
    let full = resolve(&workspace, &path)?;
    let meta = fs::metadata(&full).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound && is_background_log_path(&path) {
            return "read_file: 后台命令日志已不存在——临时目录会被系统定期清理（macOS 清 3 天未访问的 /tmp 文件），之前的清理命令也可能删过它。日志消失不代表任务失败：先验证任务实际效果（ps 查进程 / curl 探端口）；确需日志就重跑命令拿新日志，别重试同一路径。".to_string();
        }
        format!("read_file: {}", e)
    })?;
    let key = read_cache_key(&full);
    if meta.is_dir() {
        let read_dir = fs::read_dir(&full).map_err(|e| format!("read_file: {}", e))?;
        const DIR_LISTING_MAX: usize = 2000;
        let mut items: Vec<String> = Vec::new();
        let mut truncated = false;
        for entry in read_dir {
            if items.len() >= DIR_LISTING_MAX {
                truncated = true;
                break;
            }
            let entry = entry.map_err(|e| format!("read_file: {}", e))?;
            items.push(entry.file_name().to_string_lossy().to_string());
        }
        items.sort();
        let listing = if items.is_empty() { "(empty directory)".to_string() } else { items.join("\n") };
        let content = if truncated {
            format!(
                "[read_file：'{}' 是目录，以下为其内容（前 {} 项）；读具体文件请在 path 补全到文件名。]\n\n{}\n\n[截断] 仅显示前 {} 项；目录还有更多内容，请缩小 path 或用 list_files 的 pattern 过滤。",
                path, DIR_LISTING_MAX, listing, DIR_LISTING_MAX
            )
        } else {
            format!("[read_file：'{}' 是目录，以下为其内容；读具体文件请在 path 补全到文件名。]\n\n{}", path, listing)
        };
        return Ok(ReadFileCachedResult { content, cached: false, path: key });
    }
    if meta.len() > MAX_READ_BYTES {
        return Err(format!(
            "read_file: 文件 {}MB 超过读取上限 64MB；可以改用 code_searcher 搜索其中的内容，或用 execute_command 分段读取。",
            meta.len() / 1024 / 1024
        ));
    }
    let fingerprint = read_cache_fingerprint(&full);
    let cached_text = fingerprint
        .as_deref()
        .and_then(|fp| lookup_read_cache(&key, fp));
    let (text, cached) = if let Some(text) = cached_text {
        (text, true)
    } else {
        if outline != Some(true) && start_line.is_some() && end_line.is_some() {
            if let Ok(Some(windowed)) = read_text_range_prefix(&full, start_line, end_line) {
                let content = finish_explicit_range(windowed, start_line.unwrap_or(1).max(1), numbered);
                return Ok(ReadFileCachedResult { content, cached: false, path: key });
            }
        }
        let bytes = fs::read(&full).map_err(|e| format!("read_file: {}", e))?;
        let (text, note) = extract_file_text(&bytes, &full);
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() && !note.is_empty() {
            return Err(format!("read_file: '{}' — {}", path, note));
        }
        if trimmed.is_empty() {
            ("(empty file)".to_string(), false)
        } else {
            if let Some(fp) = fingerprint.as_deref() {
                remember_read_cache(&key, fp, &trimmed);
            }
            (trimmed, false)
        }
    };
    let content = if text == "(empty file)" {
        text
    } else if outline == Some(true) {
        symbol_outline(&text, &path)
    } else {
        slice_read_file_text(text, start_line, end_line, head_lines, numbered)?
    };
    Ok(ReadFileCachedResult { content, cached, path: key })
}

#[cfg(test)]
mod read_file_cache_tests {
    use super::*;

    // 缓存是进程全局的：各用例并行清空会互相干扰，先串行化。
    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn fixture(name: &str, content: &str) -> (String, std::path::PathBuf) {
        let _ = clear_read_cache();
        let dir = std::env::temp_dir().join(format!("pure-read-cache-{}-{}", std::process::id(), name));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("f.txt");
        fs::write(&path, content).unwrap();
        clear_read_cache();
        (dir.to_string_lossy().to_string(), path)
    }

    fn read(ws: &str, path: &str, start: Option<usize>, end: Option<usize>, line_numbers: Option<bool>) -> ReadFileCachedResult {
        read_file_cached_impl(ws.to_string(), path.to_string(), start, end, None, None, line_numbers).unwrap()
    }

    #[test]
    fn second_read_hits_cache_and_unrelated_write_keeps_it() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (ws, _path) = fixture("hit", "alpha\nbeta\n");
        let first = read(&ws, "f.txt", None, None, Some(true));
        assert!(!first.cached);
        let second = read(&ws, "f.txt", None, None, Some(true));
        assert!(second.cached);
        assert_eq!(second.content, first.content);
        write_file_impl(&ws, "other.txt", "bee", None).unwrap();
        let third = read(&ws, "f.txt", None, None, Some(true));
        assert!(third.cached);
        assert_eq!(third.content, first.content);
    }

    #[test]
    fn writes_invalidate_only_the_written_path() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (ws, path) = fixture("invalidate", "one two\n");
        assert!(!read(&ws, "f.txt", None, None, Some(true)).cached);
        edit_file_impl(&ws, "f.txt", "one", "ONE", None).unwrap();
        let after_edit = read(&ws, "f.txt", None, None, Some(true));
        assert!(!after_edit.cached);
        assert!(after_edit.content.contains("ONE two"));
        assert!(read(&ws, "f.txt", None, None, Some(true)).cached);
        write_file_atomic_impl(&ws, "f.txt", "atomic").unwrap();
        let after_atomic = read(&ws, "f.txt", None, None, Some(true));
        assert!(!after_atomic.cached);
        assert!(after_atomic.content.contains("atomic"));
        assert!(!fs::read_to_string(&path).unwrap().is_empty());
    }

    #[test]
    fn range_read_from_cache_matches_a_fresh_read() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (ws, _path) = fixture("range", "l1\nl2\nl3\nl4\n");
        let _ = read(&ws, "f.txt", None, None, Some(true));
        let cached = read(&ws, "f.txt", Some(2), Some(3), Some(true));
        assert!(cached.cached);
        let cached_plain = read(&ws, "f.txt", Some(2), Some(3), Some(false));
        assert!(cached_plain.cached);
        clear_read_cache();
        let fresh = read(&ws, "f.txt", Some(2), Some(3), Some(true));
        let fresh_plain = read(&ws, "f.txt", Some(2), Some(3), Some(false));
        assert!(!fresh.cached);
        assert_eq!(cached.content, fresh.content);
        assert_eq!(cached_plain.content, fresh_plain.content);
        assert_eq!(cached_plain.content, "l2\nl3");
    }

    #[test]
    fn external_rewrite_preserving_mtime_is_caught_by_ctime() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (ws, path) = fixture("ctime", "old");
        assert!(!read(&ws, "f.txt", None, None, Some(false)).cached);
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, "new").unwrap();
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_times(fs::FileTimes::new().set_modified(before)).unwrap();
        drop(file);
        let after = read(&ws, "f.txt", None, None, Some(false));
        assert!(!after.cached);
        assert_eq!(after.content, "new");
    }
}

// ── 符号大纲（read_file outline:true，2026-11-17）─────────────────────────
// 与 src/shared/symbolOutline.ts 同一套判据的 Rust 镜像（GUI 走这里、CLI 走
// 那边）：函数/类/方法/类型声明 + 行号，不解析 AST。规则改了必须两边同步，
// 否则同一文件在 GUI 与 CLI 会给出不同的结构。
static_regex!(outline_js_decl, r"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|interface|type|enum|namespace)\s+[A-Za-z_$]");
static_regex!(outline_js_arrow, r"^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*(?::\s*[^=]+)?=>|function\b)");
static_regex!(outline_js_method, r"^\s{2,}(?:(?:public|private|protected|static|readonly|abstract|async|override|get|set|\*)\s+)*[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^{;]+)?\s*\{");
static_regex!(outline_python, r"^\s*(?:async\s+)?def\s+\w+|^\s*class\s+\w+");
static_regex!(outline_rust_fn, r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+\w+");
static_regex!(outline_rust_decl, r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl|mod|type|const|static|union|macro_rules!)\b");
static_regex!(outline_go, r"^func\s+(?:\([^)]*\)\s*)?\w+|^type\s+\w+");
static_regex!(outline_jvm_decl, r"^\s*(?:(?:public|private|protected|internal|abstract|final|static|sealed|data|open|override|partial)\s+)*(?:class|interface|enum|record|object|struct)\s+\w+");
static_regex!(outline_jvm_method, r"^\s*(?:public|private|protected|internal|static|final|abstract|synchronized|async|open|override|sealed)\s+[\w<>\[\],.? ]+\s+\w+\s*\(");
static_regex!(outline_ruby, r"^\s*(?:def|class|module)\s+\w+");
static_regex!(outline_php, r"^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+\w+|^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait)\s+\w+");

pub(crate) const OUTLINE_MAX_SYMBOLS: usize = 120;
pub(crate) const OUTLINE_MAX_LINE_CHARS: usize = 160;

pub(crate) fn outline_family(path: &str) -> &'static str {
    let base = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let ext = match base.rfind('.') {
        Some(at) => base[at + 1..].to_ascii_lowercase(),
        None => return "none",
    };
    match ext.as_str() {
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "mts" | "cts" => "js",
        "py" | "pyi" => "python",
        "rs" => "rust",
        "go" => "go",
        "java" | "kt" | "kts" | "scala" | "cs" | "swift" => "jvm",
        "rb" => "ruby",
        "php" => "php",
        _ => "none",
    }
}

/// 方法正则按「标识符 + 圆括号」匹配，会误收控制流行；TS 侧同一张排除表。
pub(crate) fn outline_non_declaration(line: &str) -> bool {
    let trimmed = line.trim_start();
    let first: String = trimmed
        .chars()
        .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$')
        .collect();
    matches!(
        first.as_str(),
        "if" | "for" | "while" | "switch" | "catch" | "return" | "else" | "do"
            | "try" | "with" | "new" | "await" | "yield" | "throw" | "typeof"
            | "delete" | "void" | "super" | "this"
    )
}

pub(crate) fn outline_matches(path: &str, line: &str) -> bool {
    match outline_family(path) {
        "js" => {
            outline_js_decl().is_match(line)
                || outline_js_arrow().is_match(line)
                || (outline_js_method().is_match(line) && !outline_non_declaration(line))
        }
        "python" => outline_python().is_match(line),
        "rust" => outline_rust_fn().is_match(line) || outline_rust_decl().is_match(line),
        "go" => outline_go().is_match(line),
        "jvm" => {
            outline_jvm_decl().is_match(line)
                || (outline_jvm_method().is_match(line) && !outline_non_declaration(line))
        }
        "ruby" => outline_ruby().is_match(line),
        "php" => outline_php().is_match(line),
        _ => false,
    }
}

pub(crate) fn symbol_outline(text: &str, path: &str) -> String {
    let total = text.lines().count();
    if outline_family(path) == "none" {
        return format!(
            "[outline: {} — {} lines; no symbol outline for this file type, read a range with startLine/endLine]",
            path, total
        );
    }
    let mut found: Vec<String> = Vec::new();
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() || !outline_matches(path, line) {
            continue;
        }
        let shown: String = line.trim_end().chars().take(OUTLINE_MAX_LINE_CHARS).collect();
        found.push(format!("{}: {}", index + 1, shown));
        if found.len() >= OUTLINE_MAX_SYMBOLS {
            break;
        }
    }
    if found.is_empty() {
        return format!(
            "[outline: {} — {} lines; no declaration lines matched, read a range with startLine/endLine]",
            path, total
        );
    }
    let mut out = format!(
        "[outline: {} — {} lines, {} symbols]\n{}",
        path,
        total,
        found.len(),
        found.join("\n")
    );
    if found.len() >= OUTLINE_MAX_SYMBOLS {
        out.push_str(&format!(
            "\n[outline capped at {} symbols — read a range for the rest]",
            OUTLINE_MAX_SYMBOLS
        ));
    }
    out
}

/// 刀 D1（2026-10-10）read_file 的行范围语义（纯函数，单测锁定）：
///  - 显式范围（start_line/end_line 任一给出）：切片在 IPC 之前——大文件
///    不再整份过桥。小范围逐字给、不加脚注；行内超长 / 超预算按
///    finish_explicit_range 截断加标记脚注（2026-11-17，语义见该函数）。
///    1 基、含端点；起点越过 EOF 返回空串（沿用旧 TS 侧切片的退化语义）。
///  - head_lines：默认读（模型未给范围）只回头部切片 + 总行数 + 建议范围
///    脚注，不做硬截断。不给 head_lines 时全文返回——撤销快照 / artifact
///    预览 / overlay 守卫等内部调用方走这条路，语义与旧版完全一致。
///  - 首行本身超预算（单行 JSON / minified JS / 单行 CSV）：返回首行前缀，
///    不再出现"以上是前 0 行"、正文全丢的旧行为。行号范围表达不了"第 1 行
///    的剩余部分"（startLine=2 会整行跳过），脚注改走字节/字符分段提取。
pub(crate) fn slice_read_file_text(
    text: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    head_lines: Option<usize>,
    line_numbers: bool,
) -> Result<String, String> {
    if start_line.is_none() && end_line.is_none() && head_lines.is_none() {
        if !line_numbers {
            return Ok(text);
        }
        let lines: Vec<String> = text.split('\n').map(|line| line.to_string()).collect();
        return Ok(format_numbered_lines(&lines, 1));
    }
    if start_line.is_some() || end_line.is_some() {
        let lines: Vec<&str> = text.lines().collect();
        let total = lines.len();
        let s = start_line.unwrap_or(1).max(1);
        let e = end_line.unwrap_or(total).min(total);
        if s > e {
            return Ok(String::new());
        }
        let kept: Vec<String> = lines[s - 1..e].iter().map(|l| (*l).to_string()).collect();
        return Ok(finish_explicit_range(kept, s, line_numbers));
    }
    let total = text.lines().count();
    let head = head_lines.unwrap_or(READ_FILE_HEAD_LINES);
    // 预算按字符计（TS 侧同款）：中文行若按字节计，同样 32KB 只能给出约
    // 1/3 的正文，GUI 侧的大文件读取会凭空多出两倍往返。
    // A3（2026-11-13 性能审计）：行数与头部槽位一次扫描算完——旧实现先把整份
    // 文本 collect 成 Vec<&str>（4M 行日志约 32MB 额外内存），现在只留要在正文
    // 里输出的那几行，输出逐字不变。
    let mut take = 0usize;
    let mut chars = 0usize;
    let mut budget_spent = false;
    let mut kept: Vec<&str> = Vec::with_capacity(head.min(READ_FILE_HEAD_LINES));
    for line in text.lines() {
        if take >= head || budget_spent {
            continue;
        }
        let len = line.chars().count();
        if chars + len + 1 > READ_FILE_HEAD_MAX_CHARS {
            budget_spent = true;
            continue;
        }
        chars += len + 1;
        take += 1;
        kept.push(line);
    }
    if take >= total {
        if !line_numbers {
            return Ok(text);
        }
        let lines: Vec<String> = kept.iter().map(|line| (*line).to_string()).collect();
        return Ok(format_numbered_lines(&lines, 1));
    }
    if take == 0 && head > 0 {
        // 首行单独超预算：给前缀 + 专门的出路文案（脚注与 TS 侧逐字一致）。
        let first = text.lines().next().unwrap_or("");
        let shown: String = first
            .chars()
            .take(READ_FILE_HEAD_MAX_CHARS.saturating_sub(1))
            .collect();
        let shown_chars = shown.chars().count();
        return Ok(format!(
            "{}\n\n[read_file：首行过长（共 {} 字符），以上只显示该行前 {} 字符——按行号无法续读这一行的剩余部分。剩余内容请用 execute_command 按字节/字符分段提取（如 tail -c +N），或用 code_searcher 定位。]",
            if line_numbers { format!("1→{}", shown) } else { shown },
            first.chars().count(),
            shown_chars
        ));
    }
    // 脚注格式与 src/shared/readFileHead.ts 的 readFileHeadFooter 保持一致。
    let body = if line_numbers {
        let lines: Vec<String> = kept.iter().map(|line| (*line).to_string()).collect();
        format_numbered_lines(&lines, 1)
    } else {
        kept.join("\n")
    };
    Ok(format!(
        "{}\n\n[read_file：以上是前 {} 行，文件共 {} 行。继续读用 startLine={}（可配 endLine）；定位内容用 code_searcher。]",
        body,
        take,
        total,
        take + 1
    ))
}

/// A3（2026-11-13 性能审计）：显式行范围的流式首窗读取。
///
/// 语义与 `slice_read_file_text` 的行范围分支逐字一致（`text.trim()` 后的 1 基
/// 行号、含端点、起点越界返回空串）。为了在不读完整份文件的前提下保持这个
/// 语义，只在「窗口完全落在 2MB 前缀内，且不碰到首尾 trim 边界」时返回
/// `Some`；任何拿不准的情况（容器格式、二进制、窗口跨出前缀、从第 1 行开始、
/// 前缀全是空白）返回 `None`，调用方回退到原来的整份读取。
pub(crate) const READ_FILE_MAGIC_PROBE_BYTES: usize = 8 * 1024;

/// 这些格式的正文必须整份参与解析（zip 目录 / pdf 流 / rtf / OLE），不能按
/// 行切窗；二进制（含 NUL 的字节）连「按 0x0A 分行」都不成立——包括 UTF-16
/// 文本，它的编码判定依赖整份字节。
pub(crate) fn needs_full_extraction(head: &[u8], ext: &str) -> bool {
    if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") {
        return true;
    }
    if head.starts_with(b"%PDF") || head.starts_with(b"{\\rtf") {
        return true;
    }
    if head.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
        return true;
    }
    if head.contains(&0) {
        return true;
    }
    matches!(
        ext,
        "pdf" | "rtf" | "docx" | "docm" | "xlsx" | "xlsm" | "pptx" | "pptm" | "odt"
            | "ods" | "odp" | "doc" | "xls" | "ppt"
    )
}

pub(crate) fn read_text_range_prefix(
    full: &std::path::Path,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> std::io::Result<Option<Vec<String>>> {
    use std::io::{BufRead, Read};
    let (Some(start), Some(end)) = (start_line, end_line) else {
        return Ok(None);
    };
    let ext = full
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    // 探测用独立句柄：探测读掉的字节不能算进下面的行号（用同一个句柄会在
    // 探测处重新开始计行，窗口整体前移）。
    let mut probe = vec![0u8; READ_FILE_MAGIC_PROBE_BYTES];
    let probed = {
        let mut probe_file = fs::File::open(full)?;
        probe_file.read(&mut probe)?
    };
    if needs_full_extraction(&probe[..probed], &ext) {
        return Ok(None);
    }
    let mut file = std::io::BufReader::new(fs::File::open(full)?);
    // ── 开头 trim 的行号偏移：整份文本的 trim() 只可能吃掉开头的空白（含
    // 换行），行号整体前移 dropped 行。用解码后的探测窗口算，Unicode 空白也准。
    let decoded_probe = decode_text_bytes(&probe[..probed]);
    let trimmed_probe = decoded_probe.trim_start();
    let dropped = decoded_probe[..decoded_probe.len() - trimmed_probe.len()]
        .bytes()
        .filter(|b| *b == b'\n')
        .count();
    if trimmed_probe.is_empty() && probed >= READ_FILE_MAGIC_PROBE_BYTES {
        // 前 8KB 全是空白：后续行号无从推断。
        return Ok(None);
    }
    let s = start.max(1);
    if s > end {
        return Ok(Some(Vec::new()));
    }
    // 窗口碰到首行：首行内容可能被 trim() 掉前导空白，逐字比对拿不准。
    if s <= dropped + 1 {
        return Ok(None);
    }
    let from = s - 1 + dropped;
    let to = end + dropped;

    // ── 跳过前 from 行（不保留、不解码），只把窗口内那几行拿出来。
    let mut buf: Vec<u8> = Vec::new();
    let mut line_no = 0usize;
    let mut kept: Vec<String> = Vec::with_capacity((to - from).min(4096));
    loop {
        buf.clear();
        let read = file.read_until(b'\n', &mut buf)?;
        if read == 0 {
            // EOF 在窗口结束之前：尾部的行会被全文路径的 trim() 吃掉，
            // 这里也拿不准 → 回退。
            return Ok(None);
        }
        line_no += 1;
        if line_no <= from {
            continue;
        }
        let line = strip_line_terminator(&buf);
        kept.push(decode_text_bytes(line));
        if line_no >= to {
            break;
        }
    }
    // 返回原始窗口行（未过预算）；调用方统一走 finish_explicit_range。
    Ok(Some(kept))
}

/// `str::lines()` 的字节版：去掉行尾 `\n`，再去掉一个 `\r`。
pub(crate) fn strip_line_terminator(line: &[u8]) -> &[u8] {
    let mut end = line.len();
    if end > 0 && line[end - 1] == b'\n' {
        end -= 1;
    }
    if end > 0 && line[end - 1] == b'\r' {
        end -= 1;
    }
    &line[..end]
}

#[cfg(test)]
mod read_file_slice_tests {
    use super::*;

    /// 造一个临时 workspace + 固定内容文件，返回 workspace 路径。
    fn write_fixture(name: &str, content: &str) -> String {
        let dir = std::env::temp_dir().join(format!("pure-readfile-{}-{}", std::process::id(), name));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("f.txt"), content).unwrap();
        dir.to_string_lossy().to_string()
    }

    /// 测试默认走「无行号」语义：内部调用方（撤销快照 / 预览 / overlay 守卫）
    /// 依赖全文原文，带 gutter 会被写回磁盘。行号是模型面向适配器的显式选择。
    fn read_default(
        ws: String,
        path: String,
        start: Option<usize>,
        end: Option<usize>,
        head: Option<usize>,
        outline: Option<bool>,
    ) -> Result<String, String> {
        read_file_impl(ws, path, start, end, head, outline, None)
    }

    fn slice_default(
        text: String,
        start: Option<usize>,
        end: Option<usize>,
        head: Option<usize>,
    ) -> Result<String, String> {
        slice_read_file_text(text, start, end, head, false)
    }

    #[test]
    fn line_numbers_prefix_each_line_and_keep_the_start_offset() {
        let ws = write_fixture("numbered", "l1\nl2\nl3");
        let all = read_file_impl(ws.clone(), "f.txt".into(), None, None, None, None, Some(true)).unwrap();
        assert_eq!(all, "1→l1\n2→l2\n3→l3");
        let ranged = read_file_impl(ws, "f.txt".into(), Some(2), Some(3), None, None, Some(true)).unwrap();
        assert_eq!(ranged, "2→l2\n3→l3");
    }

    #[test]
    fn edit_file_strips_a_copied_gutter_and_echoes_the_changed_region() {
        let ws = write_fixture("edit-gutter", "const a = 1;\nconst b = 2;\nconst c = 3;\n");
        let out = edit_file_impl(&ws, "f.txt", "2→const b = 2;", "const b = 20;", None).unwrap();
        assert!(out.contains("(now 4 lines)"), "{out}");
        assert!(out.contains("2→const b = 20;"), "{out}");
        assert!(out.contains("1→const a = 1;"), "{out}");
        let written = fs::read_to_string(std::path::Path::new(&ws).join("f.txt")).unwrap();
        assert_eq!(written, "const a = 1;\nconst b = 20;\nconst c = 3;\n");
    }

    #[test]
    fn gutter_stripping_only_touches_a_fully_numbered_block() {
        assert_eq!(
            strip_line_number_gutter("2→const b = 2;").unwrap(),
            "const b = 2;"
        );
        assert!(strip_line_number_gutter("2→a\nplain").is_none());
        assert!(strip_line_number_gutter("plain").is_none());
    }

    #[test]
    fn returns_full_text_when_no_range_or_head_is_given() {
        // 内部调用方（撤销快照 / artifact 预览 / overlay 守卫）依赖全文语义。
        let ws = write_fixture("full", "l1\nl2\nl3");
        let out = read_default(ws, "f.txt".into(), None, None, None, None).unwrap();
        assert_eq!(out, "l1\nl2\nl3");
    }

    // 符号大纲（2026-11-17）：只回声明行 + 行号，控制流行不能混进来。
    #[test]
    fn outline_returns_declarations_with_line_numbers_and_skips_control_flow() {
        let text = "const a = 1;\nexport class Foo {\n  bar() {\n    if (x) { y(); }\n  }\n}\nexport function baz() {}\n";
        let out = symbol_outline(text, "a.ts");
        assert!(out.contains("[outline: a.ts — 7 lines, 3 symbols]"), "{out}");
        assert!(out.contains("2: export class Foo {"), "{out}");
        assert!(out.contains("3:   bar() {"), "{out}");
        assert!(out.contains("7: export function baz() {}"), "{out}");
        assert!(!out.contains("if (x)"), "{out}");
    }

    #[test]
    fn outline_covers_python_and_rust_and_is_honest_for_other_types() {
        assert!(symbol_outline("def f():\n    pass\nclass C:\n    pass\n", "a.py").contains("1: def f():"));
        assert!(symbol_outline("fn a() {}\npub fn b() {}\nimpl X {}\n", "a.rs").contains("3: impl X {}"));
        assert!(symbol_outline("hello", "notes.txt").contains("no symbol outline for this file type"));
    }

    #[test]
    fn slices_explicit_ranges_before_ipc_without_footer() {
        let content = (1..=2500).map(|i| format!("line-{}", i)).collect::<Vec<_>>().join("\n");
        let ws = write_fixture("range", &content);
        let out = read_default(ws, "f.txt".into(), Some(2400), Some(2402), None, None).unwrap();
        assert_eq!(out, "line-2400\nline-2401\nline-2402");
    }

    #[test]
    fn range_starting_past_eof_returns_empty() {
        let ws = write_fixture("past-eof", "l1\nl2");
        let out = read_default(ws, "f.txt".into(), Some(9), None, None, None).unwrap();
        assert_eq!(out, "");
    }

    #[test]
    fn explicit_range_clips_overlong_line_with_marker() {
        // 2026-11-17 显式范围预算：行内超长（单行 JSON / minified JS）整行
        // 过桥只会烧 IPC 再被引擎 40k 盲截——按 2000 字符截断加标记，模型
        // 至少知道这行有多长。TS 侧 readFileRangeSlice 同语义。
        let content = format!("head\n{}\n", "x".repeat(5000));
        let ws = write_fixture("clip-line", &content);
        let out = read_default(ws, "f.txt".into(), Some(2), Some(2), None, None).unwrap();
        assert!(out.starts_with("xxxx"), "clipped prefix: {}", &out[..40.min(out.len())]);
        assert!(out.contains("本行共 5000 字符，已截断"), "length marker: {}", out);
        assert!(out.len() < 3000, "clipped output is bounded: {}", out.len());
        assert!(!out.contains("已按行截断"), "no range footer for a single clipped line");
    }

    #[test]
    fn explicit_range_over_budget_gets_continuation_footer() {
        // 范围请求本身超 32k 预算：按行整体截断 + 续读脚注（总行数 + 已显示
        // + 续读起点），不再整段过桥撞引擎盲截、拿到无尾巴信息的半截。
        // 每行 1900 字符（≤2000，不触发行内截断）×20 行 ≈ 38k > 32k →
        // 取前 16 行（16×1901=30416，加第 17 行 32317 超预算）。
        let content = (1..=20).map(|i| format!("f{}-{}", i, "a".repeat(1897))).collect::<Vec<_>>().join("\n");
        let ws = write_fixture("range-budget", &content);
        let out = read_default(ws, "f.txt".into(), Some(1), Some(20), None, None).unwrap();
        assert!(out.contains("f16-aaa"), "sixteen lines fit: {}", &out[..60.min(out.len())]);
        assert!(!out.contains("f17-aaa"));
        assert!(out.contains("范围共 20 行，以上显示前 16 行"), "range footer: {}", out);
        assert!(out.contains("继续读用 startLine=17"), "continue hint: {}", out);
    }

    #[test]
    fn explicit_range_small_stays_verbatim() {
        // 小范围逐字返回零漂移：行内无超长、总量在预算内时与旧版逐字一致。
        let content = (1..=20).map(|i| format!("row-{i}")).collect::<Vec<_>>().join("\n");
        let ws = write_fixture("range-verbatim", &content);
        let out = read_default(ws, "f.txt".into(), Some(5), Some(7), None, None).unwrap();
        assert_eq!(out, "row-5\nrow-6\nrow-7");
        assert!(!out.contains("read_file："), "no footer on a small range");
    }

    #[test]
    fn head_default_returns_head_plus_total_lines_footer() {
        let content = (1..=2500).map(|i| format!("line-{}", i)).collect::<Vec<_>>().join("\n");
        let ws = write_fixture("head", &content);
        let out = read_default(ws, "f.txt".into(), None, None, Some(2000), None).unwrap();
        assert!(out.starts_with("line-1\n"));
        assert!(out.contains("line-2000\n"));
        assert!(!out.contains("line-2001"));
        assert!(out.contains("以上是前 2000 行，文件共 2500 行。继续读用 startLine=2001"));
    }

    #[test]
    fn head_covering_the_whole_file_returns_text_without_footer() {
        let ws = write_fixture("head-all", "l1\nl2\nl3");
        let out = read_default(ws, "f.txt".into(), None, None, Some(2000), None).unwrap();
        assert_eq!(out, "l1\nl2\nl3");
    }

    #[test]
    fn head_stops_at_the_char_budget_by_whole_lines() {
        // 每行 8000 字符：第 4 行撞上 32000 预算 → 只取前 3 行（行中不截断）。
        let content = (0..10).map(|i| format!("f{}-{}", i, "a".repeat(8000))).collect::<Vec<_>>().join("\n");
        let ws = write_fixture("head-budget", &content);
        let out = read_default(ws, "f.txt".into(), None, None, Some(2000), None).unwrap();
        assert!(out.contains("f2-aaa"));
        assert!(!out.contains("f3-aaa"));
        assert!(out.contains("以上是前 3 行，文件共 10 行。继续读用 startLine=4"));
    }

    #[test]
    fn single_overlong_line_returns_a_prefix_instead_of_nothing() {
        // 单行 JSON / minified JS：旧实现 count=0，正文全丢，模型只看到
        // "以上是前 0 行"。现在给首行前缀 + 行号无法续读的出路文案。
        let content = "x".repeat(40_000);
        let ws = write_fixture("one-line", &content);
        let out = read_default(ws, "f.txt".into(), None, None, Some(2000), None).unwrap();
        assert!(out.starts_with("xxxx"), "prefix present: {}", &out[..16.min(out.len())]);
        assert!(out.contains("首行过长"), "partial notice: {}", out);
        assert!(out.contains("无法续读"), "actionable continuation: {}", out);
        assert!(!out.contains("以上是前 0 行"), "old zero-line footer is gone");
        assert!(out.len() < 40_000, "prefix is bounded by the head budget");
    }

    #[test]
    fn head_budget_counts_characters_not_bytes() {
        // 中文行按字节计会让 32KB 预算只给出约 1/3 的正文；TS 侧按字符计，
        // Rust 镜像必须同口径。每行 3000 个汉字 → 旧口径(char 4 字节)只能取
        // 2 行，新口径能取 10 行。
        let content = (1..=20)
            .map(|i| format!("第{}行{}", i, "汉".repeat(2990)))
            .collect::<Vec<_>>()
            .join("\n");
        let ws = write_fixture("head-cjk", &content);
        let out = read_default(ws, "f.txt".into(), None, None, Some(2000), None).unwrap();
        assert!(out.contains("第10行"), "10 lines fit in 32k chars: {}", &out[..40.min(out.len())]);
        assert!(!out.contains("第11行"));
    }

    #[test]
    fn streamed_range_matches_the_full_read_slice() {
        // A3（2026-11-13 性能审计）：显式行范围走首窗读取，输出必须与「整份
        // 读取后切片」逐字一致。
        let content = (1..=5000).map(|i| format!("line-{i}")).collect::<Vec<_>>().join("\n");
        let ws = write_fixture("stream-range", &content);
        let expected = slice_default(content.trim().to_string(), Some(2400), Some(2402), None).unwrap();
        let actual = read_default(ws.clone(), "f.txt".into(), Some(2400), Some(2402), None, None).unwrap();
        assert_eq!(actual, expected);
        let path = std::path::Path::new(&ws).join("f.txt");
        assert!(
            read_text_range_prefix(&path, Some(2400), Some(2402)).unwrap().is_some(),
            "window inside the prefix must take the streamed path"
        );
    }

    #[test]
    fn streamed_range_keeps_trim_and_crlf_semantics() {
        let mut content = String::from("\n\n  first\nsecond\r\nthird\r\nfourth\r\n");
        content.push_str(&(1..=3000).map(|i| format!("row-{i}\r\n")).collect::<String>());
        let ws = write_fixture("stream-trim", &content);
        for (start, end) in [(1usize, 2usize), (2, 3), (4, 6), (100, 120), (2999, 3002)] {
            let expected = slice_default(content.trim().to_string(), Some(start), Some(end), None).unwrap();
            let actual = read_default(ws.clone(), "f.txt".into(), Some(start), Some(end), None, None).unwrap();
            assert_eq!(actual, expected, "range {start}..{end}");
        }
    }

    #[test]
    fn streamed_range_skips_past_the_probe_window() {
        // 深位窗口（超过 8KB 探测窗口）必须仍与全文切片一致：跳过段不解码、不保留。
        let content = (1..=20_000).map(|i| format!("row-{i}-{}", "x".repeat(12))).collect::<Vec<_>>().join("\n");
        let ws = write_fixture("stream-deep", &content);
        let expected = slice_default(content.trim().to_string(), Some(19_000), Some(19_010), None).unwrap();
        let actual = read_default(ws, "f.txt".into(), Some(19_000), Some(19_010), None, None).unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn streamed_range_refuses_containers_and_binary() {
        let dir = std::env::temp_dir().join(format!("pure-readfile-{}-pk", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut bytes = b"PK\x03\x04".to_vec();
        bytes.extend_from_slice(&[0u8; 64]);
        fs::write(dir.join("book.xlsx"), &bytes).unwrap();
        assert!(read_text_range_prefix(&dir.join("book.xlsx"), Some(2), Some(3)).unwrap().is_none());

        let mut binary = vec![0x89, b'P', b'N', b'G'];
        binary.extend_from_slice(&[0u8; 64]);
        fs::write(dir.join("shot.png"), &binary).unwrap();
        assert!(read_text_range_prefix(&dir.join("shot.png"), Some(2), Some(3)).unwrap().is_none());
    }

    #[test]
    fn reading_a_directory_returns_listing_not_error() {
        // 模型把 path 精确到目录层很常见：报错等于整轮白跑，直接抖出
        // 目录一级内容（与 list_files_impl 非递归同款）让下一步可用。
        let ws = write_fixture("dir", "irrelevant");
        let subdir = std::path::Path::new(&ws).join("subdir");
        fs::create_dir_all(&subdir).unwrap();
        fs::write(subdir.join("b.txt"), "x").unwrap();
        let out = read_default(ws.clone(), "subdir".into(), None, None, None, None).unwrap();
        assert!(out.contains("是目录"), "应自陈是目录：{}", out);
        assert!(out.contains("b.txt"), "应列出文件条目：{}", out);
        assert!(out.contains("补全到文件名"), "应给出下一步出路：{}", out);
    }
}

#[tauri::command]
pub(crate) async fn path_info(workspace: String, path: String) -> Result<serde_json::Value, String> {
    run_blocking(move || path_info_impl(&workspace, &path)).await
}

pub(crate) fn path_info_impl(workspace: &str, path: &str) -> Result<serde_json::Value, String> {
    let full = resolve(workspace, path)?;
    Ok(serde_json::json!({
        "exists": full.exists(),
        "isDirectory": full.is_dir(),
        "size": full.metadata().map(|metadata| metadata.len()).unwrap_or(0),
        "isSymlink": has_symlink_component(workspace, path),
    }))
}

#[tauri::command]
pub(crate) async fn remove_path(workspace: String, path: String, recursive: Option<bool>) -> Result<String, String> {
    run_blocking(move || remove_path_impl(workspace, path, recursive)).await
}

pub(crate) fn remove_path_impl(workspace: String, path: String, recursive: Option<bool>) -> Result<String, String> {
    if has_symlink_component(&workspace, &path) {
        return Err(format!("refusing to remove a symlink path: {}", path));
    }
    let full = resolve(&workspace, &path)?;
    let base = fs::canonicalize(&workspace).map_err(|e| format!("invalid workspace: {}", e))?;
    if full == base {
        return Err("refusing to remove the workspace root".to_string());
    }
    if !full.exists() {
        return Ok(format!("Path already absent: {}", path));
    }
    if full.is_dir() {
        if recursive.unwrap_or(false) {
            fs::remove_dir_all(&full).map_err(|e| format!("remove_path: {}", e))?;
        } else {
            fs::remove_dir(&full).map_err(|e| format!("remove_path: {}", e))?;
        }
    } else {
        fs::remove_file(&full).map_err(|e| format!("remove_path: {}", e))?;
    }
    invalidate_read_cache_path(&full);
    Ok(format!("Removed: {}", path))
}

// File-mutating commands run through run_blocking like the read/search family:
// Tauri executes sync (`fn`) commands inline on the main thread, and on Windows
// (slow NTFS metadata + Defender filtering + CRLF making edit_file do full-file
// passes) a batch of writes there freezes the whole WebView — no input, and the
// CloseRequested handler never runs, so the window cannot even be closed.
#[tauri::command]
pub(crate) async fn write_file(
    workspace: String,
    path: String,
    content: String,
    append: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || write_file_impl(&workspace, &path, &content, append)).await
}

pub(crate) fn write_file_impl(
    workspace: &str,
    path: &str,
    content: &str,
    append: Option<bool>,
) -> Result<String, String> {
    let full = resolve(workspace, path)?;
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    if append.unwrap_or(false) {
        use std::io::Write as _;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&full)
            .map_err(|e| format!("write_file append: {}", e))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("write_file append: {}", e))?;
        drop(file);
        invalidate_read_cache_path(&full);
        // 累计锚点（2026-11-17 大文件分段写判例）：append 分段写是教过的策略，
        // 但结果只报本次字节数——模型续写时不知道文件已有多大。「file now」
        // 就是那个锚（与 NodeToolAdapter 同款）。
        let total = fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
        Ok(format!("Appended {} bytes to {} (file now {} bytes)", content.len(), path, total))
    } else {
        fs::write(&full, &content).map_err(|e| format!("write_file: {}", e))?;
        invalidate_read_cache_path(&full);
        let expected = content.as_bytes().len() as u64;
        let total = fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
        if total != expected {
            return Err(format!(
                "write_file: size mismatch after write (expected {} bytes, file on disk {} bytes): {}",
                expected, total, path
            ));
        }
        Ok(format!("Wrote {} bytes to {} (file now {} bytes)", content.len(), path, total))
    }
}

// ── 支级合并的原子落盘端口（B-P3a-3）─────────────────────────────────
// 契约在 shared/branchMergeCommit.ts：先写同目录临时文件，再 rename 覆盖；
// 失败清理临时文件。直接 fs::write 会在写到一半时留下半份文件，而合并的
// 「全有或全无」正是靠这里兑现的。

#[tauri::command]
pub(crate) async fn read_file_current(workspace: String, path: String) -> Result<Option<String>, String> {
    run_blocking(move || read_file_current_impl(&workspace, &path)).await
}

/// 主树此刻的内容；文件不存在回 None（create 的前像/回滚删除的依据）。
/// 非 UTF-8 诚实拒绝：拿 lossy 结果去对账会让三路判定的哈希对不上。
pub(crate) fn read_file_current_impl(workspace: &str, path: &str) -> Result<Option<String>, String> {
    let full = resolve(workspace, path)?;
    match fs::read(&full) {
        Ok(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| format!("read_file_current: '{}' is not valid UTF-8; the branch merge holds text only", path)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("read_file_current: {}", err)),
    }
}

#[tauri::command]
pub(crate) async fn write_file_atomic(workspace: String, path: String, content: String) -> Result<(), String> {
    run_blocking(move || write_file_atomic_impl(&workspace, &path, &content)).await
}

pub(crate) fn write_file_atomic_impl(workspace: &str, path: &str, content: &str) -> Result<(), String> {
    let full = resolve(workspace, path)?;
    // rename 会替换路径本身而不是它指向的目标：命中 symlink 时诚实拒绝，
    // 不把「写目标文件」悄悄变成「换掉链接」。
    if has_symlink_component(workspace, path) {
        return Err(format!("refusing to write through a symlink path: {}", path));
    }
    let parent = full
        .parent()
        .ok_or_else(|| format!("write_file_atomic: '{}' has no parent directory", path))?;
    fs::create_dir_all(parent).map_err(|e| format!("write_file_atomic mkdir: {}", e))?;
    let name = full
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("file");
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".{}.pure-merge-{}-{}.tmp", name, std::process::id(), nanos));
    if let Err(err) = fs::write(&tmp, content.as_bytes()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write_file_atomic: {}", err));
    }
    if let Err(err) = replace_file(&tmp, &full) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write_file_atomic rename: {}", err));
    }
    invalidate_read_cache_path(&full);
    Ok(())
}

/// 同目录 rename 覆盖。Windows 的 `fs::rename` 不能替换已存在的目标
/// （ERROR_ALREADY_EXISTS），所以 Windows 走 `MoveFileExW(REPLACE_EXISTING)`。
#[cfg(not(target_os = "windows"))]
pub(crate) fn replace_file(tmp: &Path, target: &Path) -> std::io::Result<()> {
    fs::rename(tmp, target)
}

#[cfg(target_os = "windows")]
pub(crate) fn replace_file(tmp: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING};
    let from: Vec<u16> = tmp.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let ok = unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING) };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn remove_file_atomic(workspace: String, path: String) -> Result<(), String> {
    run_blocking(move || remove_file_atomic_impl(&workspace, &path)).await
}

/// 删除（create 的回滚）；文件已不存在视为幂等成功。
pub(crate) fn remove_file_atomic_impl(workspace: &str, path: &str) -> Result<(), String> {
    let full = resolve(workspace, path)?;
    if has_symlink_component(workspace, path) {
        return Err(format!("refusing to remove a symlink path: {}", path));
    }
    match fs::remove_file(&full) {
        Ok(()) => {
            invalidate_read_cache_path(&full);
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("remove_file_atomic: {}", err)),
    }
}

/// Byte-for-byte file copy used by the GUI to snapshot generated files as
/// versioned copies (`-v1`, `-v2`, …). Unlike routing the copy through
/// `write_file` (which re-encodes content as a UTF-8 string and would corrupt
/// binaries such as images), this is a raw `fs::copy` so any file type is
/// preserved. Both paths are resolved the same way `write_file` resolves them,
/// so relative paths join the workspace and absolute paths pass through.
#[tauri::command]
pub(crate) async fn copy_file(workspace: String, src: String, dst: String) -> Result<String, String> {
    run_blocking(move || copy_file_impl(&workspace, &src, &dst)).await
}

pub(crate) fn copy_file_impl(workspace: &str, src: &str, dst: &str) -> Result<String, String> {
    let src_full = resolve(workspace, src)?;
    let dst_full = resolve(workspace, dst)?;
    if !src_full.exists() {
        return Err(format!("copy_file: source does not exist: {}", src));
    }
    if let Some(parent) = dst_full.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    fs::copy(&src_full, &dst_full).map_err(|e| format!("copy_file: {}", e))?;
    invalidate_read_cache_path(&dst_full);
    Ok(format!("Copied {} -> {}", src, dst))
}

/// Write a file with live progress events over a Channel — the GUI tool row
/// shows "正在写入 … 45% (230/512 KB)" instead of a silent "等待输出" wait
/// until the whole (possibly large) write completes. The content is written
/// in 64 KB chunks; after each chunk a JSON `{ "type": "progress",
/// "written", "total" }` event is pushed. Small files emit a single 100%
/// event and finish instantly — the frontend treats it as an immediate status
/// update. The return value mirrors write_file ("Wrote N bytes to path") so
/// callers can't tell the two apart.
#[tauri::command]
pub(crate) async fn write_file_stream(
    workspace: String,
    path: String,
    content: String,
    append: Option<bool>,
    on_progress: Channel<String>,
) -> Result<String, String> {
    run_blocking(move || {
        write_file_stream_inner_blocking(&workspace, &path, &content, append.unwrap_or(false), &on_progress)
    })
    .await
}

/// Core of write_file_stream, split out for unit testing (a Tauri Channel
/// built via Channel::new works in a plain test, but keeping the command
/// wrapper tiny mirrors the execute_command_stream_inner convention).
pub(crate) fn write_file_stream_inner_blocking(
    workspace: &str,
    path: &str,
    content: &str,
    append: bool,
    on_progress: &Channel<String>,
) -> Result<String, String> {
    let full = resolve(workspace, path)?;
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    let bytes = content.as_bytes();
    let total = bytes.len();
    let mut file = if append {
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&full)
            .map_err(|e| format!("create: {}", e))?
    } else {
        fs::File::create(&full).map_err(|e| format!("create: {}", e))?
    };
    use std::io::Write as _;
    const CHUNK: usize = 64 * 1024;
    // Progress events are time-throttled, not per-chunk: on a fast SSD a
    // multi-MB write would otherwise queue thousands of IPC messages into the
    // WebView in a burst (each one a JSON.parse + DOM repaint on the renderer);
    // on a slow disk (Defender scanning, OneDrive sync) the same flood just
    // stretches out. ~10 updates/s reads as live to a human; the FINAL event is
    // always sent so the row never ends below 100%.
    const PROGRESS_EMIT_MS: u128 = 100;
    let mut written = 0usize;
    let mut last_progress =
        Instant::now() - std::time::Duration::from_millis(PROGRESS_EMIT_MS as u64);
    let mut last_sent = 0usize;
    while written < total {
        let end = (written + CHUNK).min(total);
        file.write_all(&bytes[written..end])
            .map_err(|e| format!("write: {}", e))?;
        written = end;
        if last_progress.elapsed().as_millis() >= PROGRESS_EMIT_MS {
            last_progress = Instant::now();
            let evt = serde_json::json!({ "type": "progress", "written": written, "total": total });
            let _ = on_progress.send(evt.to_string());
            last_sent = written;
        }
    }
    if last_sent != total {
        let evt = serde_json::json!({ "type": "progress", "written": total, "total": total });
        let _ = on_progress.send(evt.to_string());
    }
    drop(file);
    invalidate_read_cache_path(&full);
    let on_disk = fs::metadata(&full).map(|m| m.len()).unwrap_or(total as u64);
    if !append && on_disk != total as u64 {
        return Err(format!(
            "write_file: size mismatch after write (expected {} bytes, file on disk {} bytes): {}",
            total, on_disk, path
        ));
    }
    Ok(if append {
        format!("Appended {} bytes to {} (file now {} bytes)", total, path, on_disk)
    } else {
        format!("Wrote {} bytes to {} (file now {} bytes)", total, path, on_disk)
    })
}

/// Save a code block to an absolute path chosen by the user via the GUI's
/// save dialog (see markdown.ts addCodeBlockActions). Unlike write_file this
/// takes the path verbatim — no workspace resolution, no traversal guard —
/// because the dialog path is user-chosen, not LLM-supplied.
#[tauri::command]
pub(crate) async fn save_file(path: String, content: String) -> Result<(), String> {
    run_blocking(move || save_file_impl(&path, &content)).await
}

pub(crate) fn save_file_impl(path: &str, content: &str) -> Result<(), String> {
    let p = PathBuf::from(path);
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
        }
    }
    fs::write(&p, content).map_err(|e| format!("save_file: {}", e))?;
    invalidate_read_cache_path(&p);
    Ok(())
}

/// Write raw bytes (base64-encoded over IPC) to a user-chosen path. Used for
/// PNG image exports, where the payload isn't UTF-8 text. Mirrors save_file's
/// mkdir-parent behavior; the payload is decoded by the same helper that
/// handles pasted screenshots, so malformed input can never persist garbage.
/// Returns the concrete absolute path the file landed on — callers that report
/// a path to the user (create_document's delivery card) must report THIS, not
/// their input, or the card points at a file that does not exist.
///
/// 刀 9 验收发现的坑（2026-10-12 真机判例）：GUI 首页会话没选工作区，模型的
/// 相对路径在这里按进程 cwd 落盘（dev = src-tauri/），「PPT 已生成（工作区根
/// 目录）」而文件在没人找得到的地方 —— 与 2026-10-11 download_file 的
/// 「打开所在文件夹里没有文件」同一类。绝对路径原样（全盘可达契约不变）；
/// 相对路径有工作区锚工作区、没工作区落 ~/Downloads（保相对结构）。
///
/// 不复用 expand_download_path：downloader 的 spec 是 shell 风格（$PWD 必须
/// 显式，裸相对 = 残缺输入，只留 basename 防垃圾嵌套）；create_document 的
/// path 是模型的工作区相对引用，语义就是「相对工作区」，`docs/deck.pptx`
/// 必须保住 docs/ 层。`~/`、`$HOME` 前缀（模型有时写）同款展开。
pub(crate) fn resolve_document_path(spec: &str, workspace: &str, home: &str) -> String {
    let expanded = if let Some(rest) = spec.strip_prefix("$HOME") {
        format!("{home}{rest}")
    } else if let Some(rest) = spec.strip_prefix("~/") {
        format!("{}/{}", home.trim_end_matches('/'), rest)
    } else {
        spec.to_string()
    };
    if std::path::Path::new(&expanded).is_absolute() {
        return expanded;
    }
    let ws = workspace.trim_end_matches(['/', '\\']);
    if ws.is_empty() {
        format!("{home}/Downloads/{expanded}")
    } else {
        format!("{ws}/{expanded}")
    }
}

#[tauri::command]
pub(crate) async fn save_file_binary(
    path: String,
    data_base64: String,
    workspace: Option<String>,
) -> Result<String, String> {
    run_blocking(move || save_file_binary_impl(path, data_base64, workspace)).await
}

pub(crate) fn save_file_binary_impl(
    path: String,
    data_base64: String,
    workspace: Option<String>,
) -> Result<String, String> {
    let bytes = decode_paste_image(&data_base64)?;
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".into());
    let p = PathBuf::from(resolve_document_path(
        &path,
        workspace.as_deref().unwrap_or(""),
        &home,
    ));
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
        }
    }
    fs::write(&p, &bytes).map_err(|e| format!("save_file_binary: {}", e))?;
    invalidate_read_cache_path(&p);
    Ok(p.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) async fn edit_file(
    workspace: String,
    path: String,
    old_string: String,
    new_string: String,
    allow_multiple: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || edit_file_impl(&workspace, &path, &old_string, &new_string, allow_multiple)).await
}

pub(crate) fn edit_file_impl(
    workspace: &str,
    path: &str,
    old_string: &str,
    new_string: &str,
    allow_multiple: Option<bool>,
) -> Result<String, String> {
    let full = resolve(workspace, path)?;
    let text = fs::read_to_string(&full).map_err(|e| format!("read: {}", e))?;

    // 允许模型把带行号的显示层整块复制进来；只有整块都带 gutter 才剥离。
    let old_string = strip_line_number_gutter(old_string).unwrap_or_else(|| old_string.to_string());
    let new_string = strip_line_number_gutter(new_string).unwrap_or_else(|| new_string.to_string());
    let crlf_file = text.contains("\r\n");
    let normalized_old = old_string.replace("\r\n", "\n");
    let line_ending_adjusted = crlf_file
        && old_string.contains('\n')
        && !old_string.contains("\r\n")
        && text.replace("\r\n", "\n").contains(&normalized_old);
    let old_for_match = if line_ending_adjusted {
        normalized_old.replace('\n', "\r\n")
    } else {
        old_string.to_string()
    };

    if !text.contains(&old_for_match) {
        let preview: String = old_string.chars().take(160).collect();
        let preview = preview.replace('\r', "\\r").replace('\n', "\\n");
        return Err(format!(
            "String not found in file: {}. The file may have changed since it was read. Re-read {} and do not retry this identical edit; use a shorter exact context.",
            preview, path
        ));
    }

    let occurrences = text.matches(&old_for_match).count();
    let multi = allow_multiple.unwrap_or(false);

    if occurrences > 1 && !multi {
        return Err(format!(
            "Found {} occurrences. Set allow_multiple:true or provide more context.",
            occurrences
        ));
    }

    let replacement = if crlf_file {
        new_string.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        new_string.to_string()
    };
    let new_text = if multi {
        text.replace(&old_for_match, &replacement)
    } else {
        text.replacen(&old_for_match, &replacement, 1)
    };

    fs::write(&full, &new_text).map_err(|e| format!("write: {}", e))?;
    invalidate_read_cache_path(&full);
    // 改动回显（2026-11-22）：只回「替换了几处」时模型只能再读一遍来确认，
    // 给它带行号的 ±3 行窗口，这一轮就核对得回来。
    let index = if replacement.is_empty() {
        text.find(&old_for_match).unwrap_or(0)
    } else {
        new_text
            .find(&replacement)
            .unwrap_or_else(|| text.find(&old_for_match).unwrap_or(0))
    };
    let (start_line, end_line) = line_range_at(&new_text, index, &replacement);
    let hunk = format_edit_hunk(&new_text, start_line, end_line);
    Ok(format!(
        "Replaced {} occurrence(s) in {} (now {} lines).\nChanged region:\n{}",
        if multi { occurrences } else { 1 },
        path,
        new_text.split('\n').count(),
        hunk
    ))
}

/// Search one file's extracted text for the pattern (literal, optionally
/// case-insensitive). Returns (matches, skipped_reason) — the reason is Some
/// when the file could not be read as text at all.
pub(crate) fn search_one_file(
    entry_path: &std::path::Path,
    search_dir: &std::path::Path,
    needle: &str,
    ignore_case: bool,
    max: usize,
) -> (Vec<String>, Option<String>) {
    let Ok(meta) = fs::metadata(entry_path) else {
        return (Vec::new(), Some("无法读取文件信息".to_string()));
    };
    if !meta.is_file() {
        return (Vec::new(), None);
    }
    if meta.len() > MAX_SEARCH_FILE_BYTES {
        return (
            Vec::new(),
            Some(format!("文件 {:.1}MB 超过搜索上限 32MB", meta.len() as f64 / 1024.0 / 1024.0)),
        );
    }
    let Ok(bytes) = fs::read(entry_path) else {
        return (Vec::new(), Some("无法读取文件".to_string()));
    };
    let (text, note) = extract_file_text(&bytes, entry_path);
    if text.is_empty() && !note.is_empty() {
        return (Vec::new(), Some(note));
    }
    let rel_path = entry_path
        .strip_prefix(search_dir)
        .unwrap_or(entry_path)
        .to_string_lossy()
        .to_string();
    let mut matches: Vec<String> = Vec::new();
    for (line_no, line) in text.lines().enumerate() {
        if matches.len() >= max {
            break;
        }
        let hay = if ignore_case { line.to_lowercase() } else { line.to_string() };
        if hay.contains(needle) {
            matches.push(format!("{}:{}: {}", rel_path, line_no + 1, line.trim()));
        }
    }
    (matches, None)
}

#[tauri::command]
pub(crate) async fn search_files(
    workspace: String,
    pattern: String,
    path: Option<String>,
    file_pattern: Option<String>,
    max_results: Option<usize>,
    case_sensitive: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || search_files_impl(workspace, pattern, path, file_pattern, max_results, case_sensitive)).await
}

pub(crate) fn search_files_impl(
    workspace: String,
    pattern: String,
    path: Option<String>,
    file_pattern: Option<String>,
    max_results: Option<usize>,
    case_sensitive: Option<bool>,
) -> Result<String, String> {
    let search_dir = match &path {
        Some(p) if !p.trim().is_empty() => resolve(&workspace, p)?,
        _ => resolve(&workspace, ".")?,
    };
    if !search_dir.exists() {
        return Err(format!(
            "search_files: '{}' 不存在。若这是 Windows 绝对路径，请确认路径拼写正确且磁盘上确实存在。",
            path.as_deref().unwrap_or(".")
        ));
    }
    let max = max_results.unwrap_or(50).clamp(1, 500);
    let ignore_case = !case_sensitive.unwrap_or(false);
    let needle = if ignore_case {
        pattern.to_lowercase()
    } else {
        pattern.clone()
    };
    let mut results: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();

    // A `path` pointing at a single FILE searches that file directly — models
    // often point search_files at the document they think contains the answer.
    if search_dir.is_file() {
        // Base = parent so the match lines carry the file name, not an empty
        // relative path (strip_prefix against the file itself yields "").
        let base = search_dir.parent().unwrap_or(&search_dir);
        let (matches, reason) = search_one_file(&search_dir, base, &needle, ignore_case, max);
        results.extend(matches);
        if let Some(reason) = reason {
            skipped.push(format!("{}（{}）", search_dir.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default(), reason));
        }
    } else {
        let mut glob_pattern = file_pattern.unwrap_or_else(|| "**/*".to_string());
        // Models echo Windows paths (D:\tmp\*.docx) verbatim; on non-Windows
        // platforms backslashes are literal filename characters, so normalize.
        #[cfg(not(windows))]
        {
            glob_pattern = glob_pattern.replace('\\', "/");
        }
        let glob_pattern = format!("{}/{}", search_dir.to_string_lossy(), glob_pattern);

        for entry in glob::glob(&glob_pattern).map_err(|e| format!("glob: {}", e))? {
            let entry_path = match entry {
                Ok(p) => p,
                Err(_) => continue,
            };
            if results.len() >= max {
                break;
            }
            let (matches, reason) = search_one_file(&entry_path, &search_dir, &needle, ignore_case, max);
            if let Some(reason) = reason {
                skipped.push(format!("{}（{}）", entry_path.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default(), reason));
                continue;
            }
            if results.len() >= max {
                break;
            }
            results.extend(matches);
        }
    }

    let mut out = if results.is_empty() {
        format!("No matches found for \"{}\"", pattern)
    } else {
        results.join("\n")
    };
    if !skipped.is_empty() {
        let mut display: Vec<String> = skipped.iter().take(8).cloned().collect();
        let more = skipped.len().saturating_sub(8);
        if more > 0 {
            display.push(format!("…等共 {} 个", skipped.len()));
        }
        out.push_str(&format!(
            "\n\n[提示] {} 个文件无法解析文本内容（扫描版 PDF / 加密文档 / 旧版二进制 / 超大文件），已跳过：{}\n如需读取这些文件，请单独 read_file 它们查看具体原因。",
            skipped.len(),
            display.join("、")
        ));
    }
    Ok(out)
}

/// CJK single characters that are grammatical particles / pronouns, never
/// content words. Bigrams containing any of these are dropped from find_files
/// queries, so "学历" survives tokenizing "我的学历" while noise pairs
/// ("我的" / "的学") do not. Mirrors `CJK_STOP_CHARS` in NodeToolAdapter.ts.
pub(crate) fn is_cjk_stop_char(c: char) -> bool {
    matches!(
        c,
        '的' | '了' | '在' | '是' | '我' | '你' | '他' | '她' | '它' | '们' | '与' | '和' | '及'
            | '都' | '这' | '那' | '个' | '要' | '就' | '还' | '而' | '或' | '没' | '有' | '不'
            | '把' | '被' | '对' | '从' | '到' | '以' | '中' | '里' | '上' | '下' | '之' | '等'
            | '什' | '么' | '谁'
    )
}

/// Turn a free-form find_files query into searchable needle tokens. Latin
/// queries are lowercased words (len >= 3); CJK queries become length-2
/// bigrams that survive the stop-char filter. Returns sorted, de-duplicated.
/// Mirrors `tokenizeFindQuery` in NodeToolAdapter.ts.
pub(crate) fn tokenize_find_query(query: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut flush = |seg: &str| {
        if seg.is_empty() {
            return;
        }
        if is_chinese_query(seg) {
            if seg.chars().count() >= 2 {
                let lowered = seg.to_lowercase();
                let chars: Vec<char> = lowered.chars().collect();
                for i in 0..chars.len().saturating_sub(1) {
                    let pair: String = chars[i..i + 2].iter().collect();
                    if pair.chars().any(is_cjk_stop_char) {
                        continue;
                    }
                    if !out.contains(&pair) {
                        out.push(pair);
                    }
                }
            }
        } else {
            let word = seg.to_lowercase();
            if word.chars().count() >= 3 || word.chars().any(|c| c.is_ascii_digit()) {
                if !out.contains(&word) {
                    out.push(word);
                }
            }
        }
    };
    for c in query.chars() {
        if c.is_whitespace() || matches!(c, ',' | '，' | '。' | ';' | '；' | ':' | '：' | '、' | '|' | '/' | '\\' | '(' | ')' | '（' | '）' | '"' | '\'') {
            flush(&current);
            current.clear();
        } else {
            current.push(c);
        }
    }
    flush(&current);
    out.sort();
    out
}

/// find_files: smartly locate files most likely to contain a topic/keyword
/// without reading every file. Strategy (mirrors NodeToolAdapter.handleFindFiles):
/// 1) filename scan first (cheap — no content extraction), 2) ranked content
/// scan of filename-matches first, then smallest files, with a scan budget,
/// 3) return top files each with up to 3 snippet lines (never full content),
/// 4) actionable fallback guidance when nothing matches.
#[tauri::command]
pub(crate) async fn find_files(
    workspace: String,
    query: String,
    path: Option<String>,
    file_pattern: Option<String>,
    max_results: Option<usize>,
    case_sensitive: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || find_files_impl(workspace, query, path, file_pattern, max_results, case_sensitive)).await
}

pub(crate) fn find_files_impl(
    workspace: String,
    query: String,
    path: Option<String>,
    file_pattern: Option<String>,
    max_results: Option<usize>,
    case_sensitive: Option<bool>,
) -> Result<String, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err("find_files: query 不能为空。请给出要查找的主题词，例如 \"学历\" 或 \"education\"。".to_string());
    }
    let search_dir = match &path {
        Some(p) if !p.trim().is_empty() => resolve(&workspace, p)?,
        _ => resolve(&workspace, ".")?,
    };
    if !search_dir.exists() {
        return Err(format!(
            "find_files: '{}' 不存在。若这是 Windows 绝对路径，请确认路径拼写正确且磁盘上确实存在。",
            path.as_deref().unwrap_or(".")
        ));
    }

    let max = max_results.unwrap_or(10).clamp(1, 30);
    let ignore_case = !case_sensitive.unwrap_or(false);
    let needles = tokenize_find_query(&query);
    if needles.is_empty() {
        return Err(format!(
            "find_files: 无法从查询 \"{}\" 中提取有效关键词（只剩助词/停用词）。请换更具体的词，例如 \"学历\"、\"毕业证\" 或 \"education\"。",
            query
        ));
    }

    struct Candidate {
        rel: String,
        name_score: usize,
        hits: usize,
        snippets: Vec<String>,
        skip_note: Option<String>,
    }

    // Scan one file for content hits, capturing up to 3 snippet lines. Never
    // returns full file content — that's what read_file is for.
    fn scan_one_file(
        entry_path: &std::path::Path,
        base: &std::path::Path,
        needles: &[String],
        ignore_case: bool,
    ) -> Option<Candidate> {
        let meta = fs::metadata(entry_path).ok()?;
        if !meta.is_file() {
            return None;
        }
        let rel_path = entry_path
            .strip_prefix(base)
            .unwrap_or(entry_path)
            .to_string_lossy()
            .to_string();
        let file_name = entry_path
            .file_name()
            .map(|f| f.to_string_lossy().into_owned())
            .unwrap_or_default();
        let folded_name = if ignore_case { file_name.to_lowercase() } else { file_name.clone() };
        let name_score = needles.iter().filter(|n| folded_name.contains(n.as_str())).count();

        if meta.len() > MAX_SEARCH_FILE_BYTES {
            let note = format!("文件 {:.1}MB 超过搜索上限 32MB", meta.len() as f64 / 1024.0 / 1024.0);
            return Some(Candidate {
                rel: rel_path,
                name_score,
                hits: 0,
                snippets: Vec::new(),
                skip_note: Some(note),
            });
        }
        let bytes = fs::read(entry_path).ok()?;
        let (text, note) = extract_file_text(&bytes, entry_path);
        if text.is_empty() && !note.is_empty() {
            return Some(Candidate {
                rel: rel_path,
                name_score,
                hits: 0,
                snippets: Vec::new(),
                skip_note: Some(note),
            });
        }
        let mut hits = 0usize;
        let mut snippets: Vec<String> = Vec::new();
        for (idx, line) in text.lines().enumerate() {
            let hay = if ignore_case { line.to_lowercase() } else { line.to_string() };
            if needles.iter().any(|n| hay.contains(n.as_str())) {
                hits += 1;
                if snippets.len() < 3 {
                    snippets.push(format!("{}:{}: {}", rel_path, idx + 1, line.trim().chars().take(200).collect::<String>()));
                }
            }
        }
        Some(Candidate {
            rel: rel_path,
            name_score,
            hits,
            snippets,
            skip_note: None,
        })
    }

    // Consider one file as a candidate: skip if already seen or if `max`
    // candidates are already collected; otherwise scan and keep it when it has
    // content hits or a filename match (recording skip reasons otherwise).
    fn consider(
        entry_path: &std::path::Path,
        base: &std::path::Path,
        candidates: &mut Vec<Candidate>,
        seen: &mut std::collections::HashSet<std::path::PathBuf>,
        skipped: &mut Vec<String>,
        needles: &[String],
        ignore_case: bool,
        max: usize,
    ) {
        if candidates.len() >= max {
            return;
        }
        if !seen.insert(entry_path.to_path_buf()) {
            return;
        }
        match scan_one_file(entry_path, base, needles, ignore_case) {
            Some(cand) => {
                let skip_note = cand.skip_note.clone();
                let is_empty_hit = cand.snippets.is_empty() && cand.hits == 0 && cand.name_score == 0;
                if cand.hits > 0 || cand.name_score > 0 {
                    candidates.push(cand);
                }
                if is_empty_hit {
                    if let Some(note) = skip_note {
                        skipped.push(format!("{}（{}）", entry_path.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default(), note));
                    }
                }
            }
            None => {}
        }
    }

    let mut candidates: Vec<Candidate> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<std::path::PathBuf> = std::collections::HashSet::new();
    let budget = max * 6 + 20;

    // A `path` pointing at a single FILE searches that file directly.
    if search_dir.is_file() {
        let base = search_dir.parent().unwrap_or(&search_dir).to_path_buf();
        consider(&search_dir, &base, &mut candidates, &mut seen, &mut skipped, &needles, ignore_case, max);
    } else {
        let mut glob_pattern = file_pattern.unwrap_or_else(|| "**/*".to_string());
        #[cfg(not(windows))]
        {
            glob_pattern = glob_pattern.replace('\\', "/");
        }
        let glob_pattern = format!("{}/{}", search_dir.to_string_lossy(), glob_pattern);
        let mut all_files: Vec<(std::path::PathBuf, usize)> = Vec::new();
        for entry in glob::glob(&glob_pattern).map_err(|e| format!("glob: {}", e))? {
            let entry_path = match entry {
                Ok(p) => p,
                Err(_) => continue,
            };
            // find_files is about FILES — skip directories so they cannot
            // consume scan-budget slots or leak into filename hints (matches
            // NodeToolAdapter's files-only Bun.Glob.scan default).
            if !entry_path.is_file() {
                continue;
            }
            let file_name = entry_path
                .file_name()
                .map(|f| f.to_string_lossy().into_owned())
                .unwrap_or_default();
            let folded_name = if ignore_case { file_name.to_lowercase() } else { file_name.clone() };
            let name_score = needles.iter().filter(|n| folded_name.contains(n.as_str())).count();
            all_files.push((entry_path, name_score));
        }
        // 1) Filename matches only — content-scan just the files whose NAME
        //    contains a needle (typically a handful). The long tail is left to
        //    the budgeted phase below, so a no-match query can never degenerate
        //    into a full-tree content scan.
        all_files.sort_by(|a, b| b.1.cmp(&a.1));
        for (p, score) in &all_files {
            if candidates.len() >= max || *score == 0 {
                break;
            }
            consider(p, &search_dir, &mut candidates, &mut seen, &mut skipped, &needles, ignore_case, max);
        }
        // 2) Fall back to scanning until budget exhausts, size-ascending so
        //    cheap files are checked before slow multi-MB documents.
        let mut unscanned: Vec<&std::path::PathBuf> = all_files
            .iter()
            .filter(|(p, _)| !seen.contains(p))
            .map(|(p, _)| p)
            .collect();
        unscanned.sort_by_key(|p| fs::metadata(p.as_path()).map(|m| m.len()).unwrap_or(u64::MAX));
        for p in unscanned {
            if candidates.len() >= max || seen.len() >= budget {
                break;
            }
            consider(p, &search_dir, &mut candidates, &mut seen, &mut skipped, &needles, ignore_case, max);
        }
        // Content-hit files first (strongest proof), then filename-only
        // matches; within a tier, more hits wins.
        candidates.sort_by(|a, b| {
            let a_proof = if a.hits > 0 { 1 } else { 0 };
            let b_proof = if b.hits > 0 { 1 } else { 0 };
            b_proof.cmp(&a_proof).then(b.hits.cmp(&a.hits)).then(a.rel.cmp(&b.rel))
        });
        candidates.truncate(max);
    }

    let mut out = if candidates.is_empty() {
        let mut s = format!("find_files \"{}\": 在 {} 未找到匹配文件。", query, search_dir.to_string_lossy());
        s.push_str(&format!("\n已扫描 {} 个文件（{} 个无法解析文本，已跳过）。", seen.len(), skipped.len()));
        s.push_str(&format!(
            "\n[兜底建议] 换更宽泛的关键词（如 \"学历\" 的同类词：毕业证/学位/education），关闭大小写（caseSensitive:false），或用 filePattern 缩小范围（如 \"*.{{docx,pdf,txt}}\"）；若文件在子目录，可先 list_files 查看目录结构。"
        ));
        s
    } else {
        let mut s = format!("find_files \"{}\": 找到 {} 个候选文件（扫描 {} 个文件，{} 个跳过）。以下为最可能包含 \"{}\" 的文件，按相关度排序，每个仅附前 3 行命中片段：", query, candidates.len(), seen.len(), skipped.len(), query);
        for (i, c) in candidates.iter().enumerate() {
            let tag = if c.hits > 0 {
                format!("{} 处命中", c.hits)
            } else {
                "仅文件名命中".to_string()
            };
            let name_tag = if c.name_score > 0 { " · 文件名包含关键词" } else { "" };
            s.push_str(&format!("\n\n{}. {}（{}{}）", i + 1, c.rel, tag, name_tag));
            for snip in &c.snippets {
                s.push_str(&format!("\n   {}", snip));
            }
            if c.snippets.is_empty() {
                s.push_str(&format!("\n   （{}）", c.skip_note.clone().unwrap_or_else(|| "文件名包含关键词，但内容无命中".to_string())));
            }
        }
        s.push_str("\n\n[提示] 需查看完整内容时，用 read_file 读取以上文件（可用 startLine/endLine 只读片段）。");
        s
    };

    if !skipped.is_empty() {
        let mut display: Vec<String> = skipped.iter().take(8).cloned().collect();
        let more = skipped.len().saturating_sub(8);
        if more > 0 {
            display.push(format!("…等共 {} 个", skipped.len()));
        }
        out.push_str(&format!(
            "\n\n[提示] {} 个文件无法解析文本内容（扫描版 PDF / 加密文档 / 旧版二进制 / 超大文件），已跳过：{}\n如需读取这些文件，请单独 read_file 它们查看具体原因。",
            skipped.len(),
            display.join("、")
        ));
    }

    Ok(out)
}

#[tauri::command]
pub(crate) async fn code_searcher(
    workspace: String,
    query: String,
    path: Option<String>,
    globs: Option<Vec<String>>,
    case_sensitive: Option<bool>,
    max_results: Option<usize>,
    global_max_results: Option<usize>,
    timeout_seconds: Option<u64>,
) -> Result<String, String> {
    let timeout = timeout_seconds.unwrap_or(10).clamp(1, 30);
    tokio::time::timeout(
        std::time::Duration::from_secs(timeout),
        code_searcher_inner(
            workspace,
            query,
            path,
            globs,
            case_sensitive,
            max_results,
            global_max_results,
            Some(timeout),
        ),
    )
    .await
    .map_err(|_| format!("code_searcher timed out after {}s", timeout))?
}

pub(crate) async fn code_searcher_inner(
    workspace: String,
    query: String,
    path: Option<String>,
    globs: Option<Vec<String>>,
    case_sensitive: Option<bool>,
    max_results: Option<usize>,
    global_max_results: Option<usize>,
    timeout_seconds: Option<u64>,
) -> Result<String, String> {
    let search_timeout = std::time::Duration::from_secs(timeout_seconds.unwrap_or(10).clamp(1, 30));
    let deadline = Instant::now() + search_timeout;
    let search_dir = match &path {
        Some(p) if !p.is_empty() => resolve(&workspace, p)?,
        _ => resolve(&workspace, ".")?,
    };
    let workspace_root =
        fs::canonicalize(&workspace).map_err(|e| format!("invalid workspace: {}", e))?;
    let expression = regex::RegexBuilder::new(&query)
        .case_insensitive(!case_sensitive.unwrap_or(true))
        .build()
        .map_err(|e| format!("invalid regular expression: {}", e))?;
    let per_file = max_results.unwrap_or(15).clamp(1, 100);
    let global_max = global_max_results.unwrap_or(250).clamp(1, 1000);
    let mut include_globs: Vec<glob::Pattern> = Vec::new();
    let mut exclude_globs: Vec<glob::Pattern> = Vec::new();
    for raw in globs.unwrap_or_default() {
        let pattern = raw.trim();
        if pattern.is_empty() {
            continue;
        }
        let (exclude, pattern) = pattern
            .strip_prefix('!')
            .map_or((false, pattern), |p| (true, p));
        let compiled = glob::Pattern::new(pattern)
            .map_err(|e| format!("invalid glob '{}': {}", pattern, e))?;
        if exclude {
            exclude_globs.push(compiled);
        } else {
            include_globs.push(compiled);
        }
    }

    let scope = search_dir
        .strip_prefix(&workspace_root)
        .unwrap_or(&search_dir)
        .to_string_lossy()
        .replace('\\', "/");
    let scope = if scope.is_empty() {
        ".".to_string()
    } else {
        scope
    };
    const MAX_SEARCH_FILE_BYTES: u64 = 8 * 1024 * 1024;
    let mut matches: Vec<serde_json::Value> = Vec::new();
    let mut diagnostics: Vec<String> = Vec::new();
    let mut truncated = false;

    for entry in walkdir::WalkDir::new(&search_dir)
        .into_iter()
        .filter_map(|entry| entry.ok())
    {
        if Instant::now() >= deadline {
            truncated = true;
            break;
        }
        if matches.len() >= global_max {
            truncated = true;
            break;
        }
        let entry_path = entry.into_path();
        if !entry_path.is_file() {
            continue;
        }
        let relative = entry_path
            .strip_prefix(&workspace_root)
            .unwrap_or(&entry_path)
            .to_string_lossy()
            .replace('\\', "/");
        let metadata = match fs::metadata(&entry_path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if metadata.len() > MAX_SEARCH_FILE_BYTES {
            truncated = true;
            diagnostics.push(format!(
                "Skipped {}: file exceeds the 8 MB search limit",
                relative
            ));
            continue;
        }
        if relative
            .split('/')
            .any(|part| matches!(part, ".git" | "node_modules" | "dist" | "build" | "target"))
        {
            continue;
        }
        let matches_glob = |pattern: &glob::Pattern| {
            pattern.matches(&relative)
                || relative
                    .rsplit('/')
                    .next()
                    .map_or(false, |name| pattern.matches(name))
        };
        if include_globs.iter().any(|pattern| !matches_glob(pattern))
            || exclude_globs.iter().any(matches_glob)
        {
            continue;
        }
        let content = match tokio::fs::read_to_string(&entry_path).await {
            Ok(content) => content,
            Err(_) => continue,
        };
        let mut file_matches = 0usize;
        for (line_no, line) in content.lines().enumerate() {
            tokio::task::yield_now().await;
            if Instant::now() >= deadline {
                truncated = true;
                break;
            }
            if let Some(found) = expression.find(line) {
                if file_matches >= per_file {
                    truncated = true;
                    break;
                }
                matches.push(serde_json::json!({
                    "path": relative,
                    "line": line_no + 1,
                    "column": found.start() + 1,
                    "text": line,
                }));
                file_matches += 1;
                if matches.len() >= global_max {
                    truncated = true;
                    break;
                }
            }
        }
        if truncated {
            break;
        }
    }

    Ok(serde_json::json!({
        "kind": "code_search",
        "query": query,
        "scope": scope,
        "matches": matches,
        "truncated": truncated,
        "diagnostics": diagnostics,
        "fileSizeLimitBytes": MAX_SEARCH_FILE_BYTES,
        "searchedAt": format!("{:?}", std::time::SystemTime::now()),
    })
    .to_string())
}

#[cfg(test)]
mod code_searcher_tests {
    use super::*;

    #[tokio::test]
    async fn returns_regex_matches_with_scope_and_global_cap() {
        let workspace =
            std::env::temp_dir().join(format!("pure-code-search-{}", std::process::id()));
        fs::create_dir_all(&workspace).expect("create test workspace");
        fs::write(
            workspace.join("app.ts"),
            "const answer = 1;\nconst answerAgain = 2;\nconst other = 3;\n",
        )
        .expect("write test file");

        let result = code_searcher(
            workspace.to_string_lossy().to_string(),
            "answer".to_string(),
            None,
            None,
            Some(true),
            Some(10),
            Some(1),
            None,
        )
        .await
        .expect("code search succeeds");
        let payload: serde_json::Value = serde_json::from_str(&result).expect("valid result JSON");
        assert_eq!(payload["matches"].as_array().map(Vec::len), Some(1));
        assert_eq!(payload["matches"][0]["path"], "app.ts");
        assert_eq!(payload["matches"][0]["line"], 1);
        assert_eq!(payload["matches"][0]["column"], 7);
        assert_eq!(payload["truncated"], true);

        fs::remove_dir_all(&workspace).expect("remove test workspace");
    }
}

#[cfg(test)]
mod find_files_tests {
    use super::*;

    fn seed_workspace(name: &str) -> (std::path::PathBuf, String) {
        let ws = std::env::temp_dir().join(format!("pure-find-files-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&ws);
        fs::create_dir_all(ws.join("docs")).expect("create test workspace");
        fs::write(ws.join("学历证明.pdf"), "certificate of education").expect("write file");
        fs::write(ws.join("docs/resume.txt"), "我的学历：清华大学硕士\n工作经历：五年\n").expect("write file");
        fs::write(ws.join("docs/notes.txt"), "无相关内容").expect("write file");
        let ws_str = ws.to_string_lossy().to_string();
        (ws, ws_str)
    }

    #[test]
    fn finds_content_hit_after_stripping_cjk_stop_words() {
        let (ws, workspace) = seed_workspace("cjk");
        let result = find_files_impl(workspace.clone(), "我的学历".to_string(), None, None, None, None).expect("find_files succeeds");
        assert!(result.contains("resume.txt"), "content hit listed: {}", result);
        assert!(result.contains("1 处命中"), "hit count shown: {}", result);
        fs::remove_dir_all(&ws).expect("remove test workspace");
    }

    #[test]
    fn ranks_content_hit_above_filename_only_match() {
        let (ws, workspace) = seed_workspace("rank");
        let result = find_files_impl(workspace.clone(), "学历".to_string(), None, None, None, None).expect("find_files succeeds");
        assert!(result.contains("resume.txt"), "content hit listed: {}", result);
        assert!(result.contains("仅文件名命中"), "filename-only tier labeled: {}", result);
        let content_idx = result.find("resume.txt").expect("resume.txt present");
        let name_idx = result.find("学历证明.pdf").expect("pdf present");
        assert!(content_idx < name_idx, "content hit ranks above filename-only: {}", result);
        fs::remove_dir_all(&ws).expect("remove test workspace");
    }

    #[test]
    fn reports_fallback_when_nothing_matches() {
        let (ws, workspace) = seed_workspace("miss");
        let result = find_files_impl(workspace.clone(), "太空旅行".to_string(), None, None, None, None).expect("find_files succeeds");
        assert!(result.contains("未找到匹配文件"), "fallback headline: {}", result);
        assert!(result.contains("兜底建议"), "fallback guidance: {}", result);
        fs::remove_dir_all(&ws).expect("remove test workspace");
    }

    #[test]
    fn rejects_empty_query() {
        let (ws, workspace) = seed_workspace("empty");
        let err = find_files_impl(workspace.clone(), "   ".to_string(), None, None, None, None).unwrap_err();
        assert!(err.contains("query 不能为空"), "empty-query message: {}", err);
        fs::remove_dir_all(&ws).expect("remove test workspace");
    }

    #[test]
    fn rejects_query_that_tokenizes_to_only_stop_words() {
        let (ws, workspace) = seed_workspace("stops");
        let err = find_files_impl(workspace.clone(), "的的的".to_string(), None, None, None, None).unwrap_err();
        assert!(err.contains("无法从查询"), "stop-word message: {}", err);
        fs::remove_dir_all(&ws).expect("remove test workspace");
    }
}

#[cfg(test)]
mod tokenize_find_query_tests {
    use super::tokenize_find_query;

    fn check(input: &str, expected: &[&str]) {
        assert_eq!(
            tokenize_find_query(input),
            expected.iter().map(|s| s.to_string()).collect::<Vec<String>>(),
            "tokenize_find_query({:?})",
            input
        );
    }

    #[test]
    fn matches_node_tokenize_find_query() {
        check("我的学历", &["学历"]);
        check("毕业证", &["业证", "毕业"]);
        check("太空旅行", &["太空", "旅行", "空旅"]);
        check("education", &["education"]);
        check("Education", &["education"]);
        check("abc", &["abc"]);
        check("ab", &[]);
        check("a1", &["a1"]);
        check("123", &["123"]);
        check("发票 学历", &["发票", "学历"]);
        check("的的的", &[]);
        check("abc学历", &["ab", "bc", "c学", "学历"]);
    }
}

#[tauri::command]
pub(crate) async fn list_files(
    workspace: String,
    path: String,
    recursive: Option<bool>,
    max_results: Option<usize>,
    pattern: Option<String>,
) -> Result<String, String> {
    run_blocking(move || list_files_impl(workspace, path, recursive, max_results, pattern)).await
}

pub(crate) fn list_files_impl(
    workspace: String,
    path: String,
    recursive: Option<bool>,
    max_results: Option<usize>,
    pattern: Option<String>,
) -> Result<String, String> {
    const DEFAULT_MAX_LIST_RESULTS: usize = 2000;
    const ABSOLUTE_MAX_LIST_RESULTS: usize = 5000;
    // `path: ""` means "the workspace root" (schema default) — models emit an
    // empty string instead of omitting the argument, and the GUI adapter's
    // `args.path ?? '.'` only rewrites null/undefined. Same guard as
    // search_files / find_files / glob_files below.
    let dir = if path.trim().is_empty() {
        resolve(&workspace, ".")?
    } else {
        resolve(&workspace, &path)?
    };
    if dir.is_file() {
        return Err(format!(
            "list_files: '{}' 是文件而不是目录——读取文件内容请用 read_file，按名字/模式查找请用 list_files 的 pattern 参数。",
            path
        ));
    }
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}（路径不存在或不是目录）", path));
    }

    let max = max_results
        .unwrap_or(DEFAULT_MAX_LIST_RESULTS)
        .clamp(1, ABSOLUTE_MAX_LIST_RESULTS);

    // P3-5：合并旧 glob_files 入口——带 pattern 时只返回匹配文件，路径相对
    // 搜索目录（与旧 glob_files 契约一致）。
    if let Some(pattern) = pattern.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()) {
        let mut pattern = pattern;
        #[cfg(not(windows))]
        {
            pattern = pattern.replace('\\', "/");
        }
        let glob_pattern = format!("{}/{}", dir.to_string_lossy(), pattern);
        let mut results: Vec<String> = Vec::new();
        let mut truncated = false;
        for entry in glob::glob(&glob_pattern).map_err(|e| format!("glob: {}", e))? {
            if results.len() >= max {
                truncated = true;
                break;
            }
            let entry_path = match entry {
                Ok(p) => p,
                Err(_) => continue,
            };
            if !entry_path.is_file() {
                continue;
            }
            let rel_path = entry_path
                .strip_prefix(&dir)
                .unwrap_or(&entry_path)
                .to_string_lossy()
                .to_string();
            // 跨平台输出一致：Windows 的 Path 分隔符是 `\`，统一成 `/` 与 POSIX 对齐。
            #[cfg(windows)]
            let rel_path = rel_path.replace('\\', "/");
            results.push(rel_path);
        }
        results.sort();
        if results.is_empty() {
            return Ok(format!("No files matching \"{}\"", pattern));
        }
        let listing = results.join("\n");
        return Ok(if truncated {
            format!(
                "{}\n\n[截断] 仅显示前 {} 项；请缩小 pattern 或提高 maxResults。",
                listing, max
            )
        } else {
            listing
        });
    }

    let mut items: Vec<String> = Vec::new();
    let mut truncated = false;

    if recursive.unwrap_or(false) {
        for entry in walkdir::WalkDir::new(&dir)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if items.len() >= max {
                truncated = true;
                break;
            }
            let rel = entry.path().strip_prefix(&dir).unwrap_or(entry.path());
            items.push(rel.to_string_lossy().to_string());
        }
    } else {
        let read_dir = fs::read_dir(&dir).map_err(|e| format!("read_dir: {}", e))?;
        for entry in read_dir {
            if items.len() >= max {
                truncated = true;
                break;
            }
            let entry = entry.map_err(|e| format!("entry: {}", e))?;
            items.push(entry.file_name().to_string_lossy().to_string());
        }
    }

    items.sort();
    if items.is_empty() {
        Ok("(empty directory)".to_string())
    } else {
        let listing = items.join("\n");
        if truncated {
            Ok(format!(
                "{}\n\n[截断] 仅显示前 {} 项；目录还有更多内容，请缩小 path 或用 list_files 的 pattern 过滤。",
                listing, max
            ))
        } else {
            Ok(listing)
        }
    }
}

#[tauri::command]
pub(crate) async fn glob_files(
    workspace: String,
    pattern: String,
    path: Option<String>,
    max_results: Option<usize>,
) -> Result<String, String> {
    run_blocking(move || glob_files_impl(workspace, pattern, path, max_results)).await
}

pub(crate) fn glob_files_impl(
    workspace: String,
    pattern: String,
    path: Option<String>,
    max_results: Option<usize>,
) -> Result<String, String> {
    let search_dir = match &path {
        Some(p) if !p.is_empty() => resolve(&workspace, p)?,
        _ => resolve(&workspace, ".")?,
    };

    // Models echo Windows paths (D:\tmp\**) verbatim; on non-Windows platforms
    // backslashes are literal filename characters, so normalize.
    let mut pattern = pattern;
    #[cfg(not(windows))]
    {
        pattern = pattern.replace('\\', "/");
    }
    let glob_pattern = format!("{}/{}", search_dir.to_string_lossy(), pattern);
    let max = max_results.unwrap_or(200);

    let mut results: Vec<String> = Vec::new();

    for entry in glob::glob(&glob_pattern).map_err(|e| format!("glob: {}", e))? {
        if results.len() >= max {
            break;
        }
        let entry_path = match entry {
            Ok(p) => p,
            Err(_) => continue,
        };
        // Only include files, skip directories
        if !entry_path.is_file() {
            continue;
        }
        let rel_path = entry_path
            .strip_prefix(&search_dir)
            .unwrap_or(&entry_path)
            .to_string_lossy()
            .to_string();
        // 跨平台输出一致：Windows 的 Path 分隔符是 `\`，统一成 `/` 与 POSIX 对齐。
        #[cfg(windows)]
        let rel_path = rel_path.replace('\\', "/");
        results.push(rel_path);
    }

    results.sort();
    if results.is_empty() {
        Ok(format!("No files matching \"{}\"", pattern))
    } else {
        Ok(results.join("\n"))
    }
}
