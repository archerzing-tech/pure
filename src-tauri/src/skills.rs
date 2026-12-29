// src-tauri/src/skills.rs
// 从 lib.rs 按域拆出（P4-1）：应用技能目录读写与安装。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════
//  App skills directory (~/.pure/skills) — capability-gap auto-loading
//  Skills installed there (manually or by the agent per the capability-gap
//  protocol) are injected into the system prompt like Skill Hub skills.
//  Mirror of src/shared/skillFiles.ts (CLI scans the same dir with node:fs).
// ═══════════════════════════════════════════════════════════════════════════

pub(crate) fn app_skills_dir() -> PathBuf {
    let base = std::env::var("PURE_SKILLS_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("skills")
}

pub(crate) fn parse_skill_markdown(text: &str) -> Option<(String, String, String)> {
    let trimmed = text.trim_start();
    let rest = trimmed.strip_prefix("---")?.trim_start();
    let end = rest.find("\n---")?;
    let frontmatter = &rest[..end];
    let body = rest[end + 4..].trim();
    if body.is_empty() {
        return None;
    }
    let field = |key: &str| -> Option<String> {
        frontmatter.lines().find_map(|line| {
            let rest = line.strip_prefix(key)?;
            let value = rest.strip_prefix(':')?.trim();
            if value.is_empty() { None } else { Some(value.to_string()) }
        })
    };
    let name = field("name")?;
    if name.is_empty() {
        return None;
    }
    let description = field("description").unwrap_or_default();
    Some((name, description, body.to_string()))
}

/// List skills from the app skills directory (~/.pure/skills) plus the
/// workspace's project-local .agents/skills directory (name/description/body),
/// used by the GUI to inject them into the system prompt. Each entry also
/// carries `source` ("user" | "project") and `path` (skill directory) so the
/// Settings → Skills inventory can tell the two directories apart. Mirrors the
/// CLI's loadAppSkills directory order (user skills first, project skills
/// second). Never fails: a missing or unreadable directory yields nothing.
///
/// This runs on EVERY turn (system-prompt assembly), reads one SKILL.md per
/// skill and stats both directories — as a sync command that directory walk was
/// paid by the UI thread. `_impl` keeps the synchronous body for tests; the
/// command hops to the blocking pool.
#[tauri::command]
pub(crate) async fn list_app_skills(workspace: String) -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(move || list_app_skills_impl(workspace))
        .await
        .unwrap_or_default()
}

/// Sidecar 元数据：(来源仓库, 安装时内容 hash)。旧安装或缺失 sidecar 时各自为 None。
pub(crate) fn read_skill_sidecar_meta(dir: &std::path::Path) -> (Option<String>, Option<String>) {
    let Ok(text) = fs::read_to_string(dir.join(SKILL_SIDECAR_FILE)) else { return (None, None); };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else { return (None, None); };
    (
        value.get("source").and_then(|v| v.as_str()).map(str::to_string),
        value.get("hash").and_then(|v| v.as_str()).map(str::to_string),
    )
}

pub(crate) fn list_app_skills_impl(workspace: String) -> Vec<serde_json::Value> {
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut dirs: Vec<(PathBuf, &str)> = vec![(app_skills_dir(), "user")];
    let project = workspace.trim();
    if !project.is_empty() {
        dirs.push((PathBuf::from(project).join(".agents").join("skills"), "project"));
    }
    for (dir, source) in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            // 点开头目录是备份/临时/元数据目录（如 `.backup-<skill>-<date>`）：
            // 与 TS 侧 loadAppSkills、skillHub 同规跳过，避免同名备份重复进技能索引。
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_dir() {
                continue;
            }
            let skill_file = entry.path().join("SKILL.md");
            let Ok(text) = std::fs::read_to_string(&skill_file) else { continue };
            if let Some((name, description, body)) = parse_skill_markdown(&text) {
                // 项目目录的技能不记 sidecar（用户自己放的），只报 user 目录的源头。
                let (repo, hash) = if source == "user" {
                    read_skill_sidecar_meta(&entry.path())
                } else {
                    (None, None)
                };
                out.push(serde_json::json!({
                    "name": name,
                    "description": description,
                    "body": body,
                    "source": source,
                    "path": entry.path().to_string_lossy(),
                    "repo": repo,
                    "hash": hash,
                }));
            }
        }
    }
    out
}

/// 阶段 13.2 (loading half) — external subagent roles. Every `*.json` in
/// `~/.pure/subagents/` is a declarative role manifest; this scans the
/// directory and hands the raw texts to the frontend, where
/// `compileExternalSubagents` (single source of truth, unit-tested in TS)
/// validates and compiles them into SubagentDefinitions. Rust only does IO —
/// the same split as list_app_skills. `PURE_SUBAGENTS_DIR` overrides the
/// directory for tests.
pub(crate) fn external_subagents_dir() -> PathBuf {
    let base = std::env::var("PURE_SUBAGENTS_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("subagents")
}

/// 阶段 13.2 试用制旁挂账的文件名后缀（`<role>.trial.json`，与 manifest 同目录）。
/// 与 TS 侧 `roleTrial` 配对；扫描与写入两侧共用它，避免只改一边就开始互相看不见。
pub const TRIAL_MARKER_SUFFIX: &str = "trial.json";

#[tauri::command]
pub(crate) async fn list_external_subagents() -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(list_external_subagents_impl)
        .await
        .unwrap_or_default()
}

pub(crate) fn list_external_subagents_impl() -> Vec<serde_json::Value> {
    let mut out: Vec<serde_json::Value> = Vec::new();
    let dir = external_subagents_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return out;
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().map(|ft| ft.is_file()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".json"))
        // `.trial.json` is the 13.2 bookkeeping sidecar, not a manifest. Leaving
        // it in made every app start log a bogus "name must match…" warning, and
        // a hand-written marker carrying manifest fields would have been
        // compiled into a real role.
        .filter(|n| !n.ends_with(&format!(".{}", TRIAL_MARKER_SUFFIX)))
        .collect();
    names.sort();
    for name in names {
        let Ok(text) = std::fs::read_to_string(dir.join(&name)) else {
            continue;
        };
        // 阶段 13.2 试用制：旁挂账 `<name>.trial.json` 与 manifest 同目录。**读不到
        // 就是「在试用中」**——手写的 manifest 与模型起草的在盘上长得一样，而我们有
        // 任何办法知道手写那个是否被验证过。没被证明过的，就还在试用里。
        // 故意不改 manifest 本身：那是用户可编辑的角色定义。
        let trial_path = dir.join(name.replace(".json", &format!(".{}", TRIAL_MARKER_SUFFIX)));
        let trial = std::fs::read_to_string(&trial_path).ok();
        out.push(serde_json::json!({
            "file": name,
            "text": text,
            "trialMarker": trial,
        }));
    }
    out
}

/// 阶段 13.3 — persona overlays. Every `*.overlay.md` in `~/.pure/personas/`
/// is an evolution overlay for one subagent role; this scans the directory and
/// hands the raw texts to the frontend, where `compilePersonaOverlays`
/// (single source of truth, unit-tested in TS) validates them. Rust only does
/// IO — the same split as list_external_subagents. `PURE_PERSONAS_DIR`
/// overrides the directory for tests.
pub(crate) fn persona_overlays_dir() -> PathBuf {
    let base = std::env::var("PURE_PERSONAS_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("personas")
}

/// 阶段 13.4 — external script tools. Every `~/.pure/tools/<name>/TOOL.json`
/// is a potential tool; Rust does the scan, the TS compiler validates.
/// PURE_TOOLS_DIR env override (tests).
///
/// The quarantine marker's filename lives here as the single source: TS exports
/// the same string, and a rename that only touched one side would silently stop
/// the gate (every read misses, every write creates a file nobody looks at).
pub const QUARANTINE_MARKER_FILE: &str = "QUARANTINED.json";

#[tauri::command]
pub(crate) async fn list_external_tools() -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(list_external_tools_impl)
        .await
        .unwrap_or_default()
}

pub(crate) fn list_external_tools_impl() -> Vec<serde_json::Value> {
    let dir = std::env::var("PURE_TOOLS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(pure_home_dir()).join(".pure").join("tools"));
    let mut out: Vec<serde_json::Value> = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return out;
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().map(|ft| ft.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    for name in names {
        let manifest = dir.join(&name).join("TOOL.json");
        let Ok(text) = std::fs::read_to_string(&manifest) else {
            continue;
        };
        // 阶段 13.4 停用门：QUARANTINED.json 与 TOOL.json 同级（删工具目录即连带
        // 删掉它，「删文件即消失」不变）。**无论停没停用都要把标记原样带出去**——
        // 未停用标记里存的是连续失败计数，而计数正是「跨回合连续」的载体；只发已
        // 停用的那个，等于每次装载都把计数清零，这道门就永远只在同一回合内成立。
        // 读取失败一律当没停用：标记坏了不该让一个工具永久死掉，那比不禁用更糟。
        let quarantine_path = dir.join(&name).join(QUARANTINE_MARKER_FILE);
        let marker = std::fs::read_to_string(&quarantine_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .filter(|value| value.is_object());
        let quarantined = marker
            .as_ref()
            .and_then(|value| value.get("quarantined"))
            .and_then(|v| v.as_bool())
            == Some(true);
        out.push(serde_json::json!({
            "file": format!("{}/TOOL.json", name),
            "text": text,
            "quarantined": quarantined,
            "quarantineMarker": marker,
        }));
    }
    out
}

/// What `set_tool_quarantined` should do. **An explicit operation, not an
/// inferred one.** The previous shape overloaded `reason: None` to mean both
/// "no reason to record" and "reinstate, delete the file" — and TS sent the
/// former while Rust read the latter, so every counter write was silently
/// consumed as a delete. One enum, three meanings, no collision.
#[derive(serde::Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum QuarantineOp {
    /// Persist the counters only; the file is created or rewritten.
    Record,
    /// Same, plus mark the tool stopped and store the reason.
    Quarantine,
    /// Remove the marker entirely (byte-identical to never having been stopped).
    Reinstate,
}

/// 阶段 13.4 — write (or clear) a tool's quarantine marker. One command for all
/// three operations because they are one file: two commands would let a counter
/// write and a stop write race each other into a marker that says one thing and
/// counts another.
#[tauri::command]
pub(crate) fn set_tool_quarantined(
    name: String,
    op: QuarantineOp,
    reason: Option<String>,
    state: Option<serde_json::Value>,
) -> Result<(), String> {
    let dir = std::env::var("PURE_TOOLS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(pure_home_dir()).join(".pure").join("tools"));
    set_tool_quarantined_in(&dir, &name, op, reason, state)
}

/// Same as the command, with the root injected so it can be unit tested against a
/// sandbox directory (a Tauri command can't be constructed inside a plain test).
///
/// `name` is untrusted: it crosses the Tauri IPC boundary and the reinstate branch
/// **deletes** a file. `dir.join("../../.ssh")` escapes the tools dir, and `join`
/// with an absolute path replaces the whole prefix — so a raw join would let a
/// caller write (and delete) `QUARANTINED.json` anywhere the user can write.
/// `file_name()` reduces it to one component first (the same trick
/// `sanitize_paste_name` uses), then the parent check re-verifies the result: a
/// bare lexical `starts_with` does NOT catch `tools/../../x`.
pub(crate) fn set_tool_quarantined_in(
    dir: &std::path::Path,
    name: &str,
    op: QuarantineOp,
    reason: Option<String>,
    state: Option<serde_json::Value>,
) -> Result<(), String> {
    let safe_name = std::path::Path::new(name)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "tool name is empty".to_string())?;
    let tool_dir = dir.join(&safe_name);
    if tool_dir.parent() != Some(dir) {
        return Err(format!("invalid tool name: {}", name));
    }
    if !tool_dir.is_dir() {
        return Err(format!("tool directory not found: {}", tool_dir.display()));
    }
    // A symlinked tool dir passes the lexical check above but still points
    // somewhere else, and `is_dir`/`write` both follow links — so the write would
    // land outside. Canonicalize and re-check before touching anything.
    if let Ok(real_dir) = std::fs::canonicalize(dir) {
        if let Ok(real_tool) = std::fs::canonicalize(&tool_dir) {
            if real_tool.parent() != Some(real_dir.as_path()) {
                return Err(format!("tool directory escapes {}: {}", real_dir.display(), name));
            }
        }
    }
    let marker = tool_dir.join(QUARANTINE_MARKER_FILE);
    if op == QuarantineOp::Reinstate {
        return match std::fs::remove_file(&marker) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("failed to clear quarantine marker: {}", err)),
        };
    }
    let mut value = state
        .filter(|v| v.is_object())
        .ok_or_else(|| "quarantine state must be an object".to_string())?;
    value["quarantined"] = serde_json::Value::Bool(op == QuarantineOp::Quarantine);
    match op {
        QuarantineOp::Quarantine => {
            let text = reason.ok_or_else(|| "quarantine requires a reason".to_string())?;
            value["reason"] = serde_json::Value::String(text);
        }
        _ => {
            value.as_object_mut().map(|o| o.remove("reason"));
        }
    }
    // No timestamp is invented here: the caller owns the clock, and a marker
    // written with a made-up time would make the dashboard's "quarantined
    // since" disagree with the card the user actually saw.
    let text = serde_json::to_string_pretty(&value)
        .map_err(|err| format!("failed to serialize quarantine marker: {}", err))?;
    std::fs::write(&marker, format!("{}\n", text))
        .map_err(|err| format!("failed to write quarantine marker: {}", err))
}

#[tauri::command]
pub(crate) async fn list_persona_overlays() -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(list_persona_overlays_impl)
        .await
        .unwrap_or_default()
}

pub(crate) fn list_persona_overlays_impl() -> Vec<serde_json::Value> {
    let mut out: Vec<serde_json::Value> = Vec::new();
    let dir = persona_overlays_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return out;
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().map(|ft| ft.is_file()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".overlay.md"))
        .collect();
    names.sort();
    for name in names {
        let Ok(text) = std::fs::read_to_string(dir.join(&name)) else {
            continue;
        };
        out.push(serde_json::json!({
            "file": name,
            "text": text,
        }));
    }
    out
}

/// 阶段 13.3 part 3 — role regression fixtures at runtime. The repo's
/// `evals/roles/<role>/` is dev-only; a packaged GUI reads harvested cases from
/// `~/.pure/roles/<role>/` (written by `bun run eval:harvest`). Path safety:
/// the role is validated to a single safe segment before any join.
/// `PURE_ROLES_DIR` overrides the directory for tests.
pub(crate) fn role_cases_dir(role: &str) -> Option<PathBuf> {
    let safe = !role.is_empty()
        && role.len() <= 64
        && role.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && role.as_bytes()[0].is_ascii_lowercase();
    if !safe {
        return None;
    }
    let base = std::env::var("PURE_ROLES_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    Some(PathBuf::from(base).join("roles").join(role))
}

#[tauri::command]
pub(crate) async fn list_role_cases(role: String) -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(move || list_role_cases_impl(role))
        .await
        .unwrap_or_default()
}

pub(crate) fn list_role_cases_impl(role: String) -> Vec<serde_json::Value> {
    let Some(dir) = role_cases_dir(&role) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().map(|ft| ft.is_file()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("case-") && n.ends_with(".json"))
        .collect();
    names.sort();
    let mut out: Vec<serde_json::Value> = Vec::new();
    for name in names {
        let Ok(text) = std::fs::read_to_string(dir.join(&name)) else {
            continue;
        };
        out.push(serde_json::json!({
            "file": name,
            "text": text,
        }));
    }
    out
}

/// Directories the app reads skills from, for the Settings → Skills "open
/// folder" affordance. `project` is null when no workspace is set, so the
/// frontend never has to expand `~` or join workspace paths itself.
#[tauri::command]
pub(crate) fn app_skills_dirs(workspace: String) -> serde_json::Value {
    let project = workspace.trim();
    serde_json::json!({
        "user": app_skills_dir().to_string_lossy(),
        "project": if project.is_empty() {
            None
        } else {
            Some(PathBuf::from(project).join(".agents").join("skills").to_string_lossy().into_owned())
        },
    })
}

// ── Skill install version stamp ──
// 三个安装入口（CLI 工具、GUI 工具、Settings Hub）的同一语义：同名即更新而
// 非拒绝。落盘的两路在技能目录里写一份 .pure-skill.json sidecar（Settings
// Hub 存配置，hash 记在 HubSkill 记录上），重装时比对内容 hash——相同就不动
// 并如实报告，不同就覆盖并回传旧 hash → 新 hash。hash 口径与 TS 侧
// skillContentHash 一致：对去掉 frontmatter 的正文 trim 后取 sha256 前 12 位
// 十六进制（CLI 存原始文件、Rust 重建 frontmatter，磁盘字节本就不同，正文才
// 是所有路径共同哈希、共同注入提示词的东西）。

/// Sidecar file name — shared with TS cliSkillStore.SKILL_SIDECAR_NAME.
pub(crate) const SKILL_SIDECAR_FILE: &str = ".pure-skill.json";

/// What write_app_skill reports back: `updated` is true whenever SKILL.md was
/// (re)written; `previousHash` is None when there was no readable sidecar
/// record (fresh install, or an install that predates version stamping).
#[derive(serde::Serialize)]
pub(crate) struct AppSkillWriteOutcome {
    path: String,
    hash: String,
    #[serde(rename = "previousHash")]
    previous_hash: Option<String>,
    updated: bool,
}

/// Textbook FIPS 180-4 SHA-256, lowercase hex. Deliberately dependency-free —
/// same reasoning as src/shared/sha256.ts on the TS side, and both sides must
/// agree byte-for-byte since a skill installed via the CLI is later
/// reinstalled via write_app_skill and the hashes have to match.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (bytes.len() as u64).wrapping_mul(8);
    let mut msg = bytes.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for block in msg.chunks_exact(64) {
        for (i, word) in w.iter_mut().take(16).enumerate() {
            *word = u32::from_be_bytes([block[4 * i], block[4 * i + 1], block[4 * i + 2], block[4 * i + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj).wrapping_add(temp1);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp2;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

/// skillContentHash on the TS side — sha256 of the trimmed body, shortened to
/// 12 hex chars. Keep the two in lockstep.
pub(crate) fn skill_content_hash(body: &str) -> String {
    sha256_hex(body.trim().as_bytes())[..12].to_string()
}

/// UTC RFC 3339 timestamp (`1970-01-01T00:00:00Z` shape) from unix seconds —
/// no chrono dependency, civil-from-days per Hinnant's algorithm.
pub(crate) fn rfc3339_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe as i64 + era * 400 + if month <= 2 { 1 } else { 0 };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60
    )
}

pub(crate) fn unix_secs_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Read a skill directory's install sidecar hash — None when absent or
/// unreadable, which just means "no known previous version".
pub(crate) fn read_skill_sidecar_hash(dir: &std::path::Path) -> Option<String> {
    let text = fs::read_to_string(dir.join(SKILL_SIDECAR_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value.get("hash")?.as_str().map(str::to_string)
}

/// Persist a downloaded skill into the application-owned skills directory.
/// The name is deliberately limited to one safe directory component so a
/// community catalog cannot turn an install into an arbitrary file write.
/// Same-name installs are updates, not rejections: the previous sidecar hash
/// decides between "identical content, touch nothing" and "overwrite and
/// report old → new". The hash covers the instruction body only, so a
/// description-only difference is not treated as a new version.
#[tauri::command]
pub(crate) async fn write_app_skill(name: String, description: String, body: String, source: Option<String>) -> Result<AppSkillWriteOutcome, String> {
    run_blocking(move || {
        let name_trim = name.trim();
        if name_trim.is_empty()
            || name_trim.len() > 120
            || name_trim == "."
            || name_trim == ".."
            || !name_trim.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err("skill name must contain only letters, numbers, '-', '_' or '.'".to_string());
        }
        if body.trim().is_empty() || body.len() > 2 * 1024 * 1024 {
            return Err("skill body is empty or exceeds the 2MB limit".to_string());
        }
        let hash = skill_content_hash(&body);
        let dir = app_skills_dir().join(name_trim);
        let previous_hash = read_skill_sidecar_hash(&dir);
        if previous_hash.as_deref() == Some(hash.as_str()) {
            // Same content as the recorded install — rewrite nothing (the sidecar's
            // installedAt staying put is the observable proof the write was
            // skipped), the caller relays "already at this version".
            return Ok(AppSkillWriteOutcome {
                path: dir.to_string_lossy().into_owned(),
                hash,
                previous_hash: previous_hash.clone(),
                updated: false,
            });
        }
        fs::create_dir_all(&dir).map_err(|e| format!("create skill directory: {}", e))?;
        let description_clean = description.trim().replace('\r', " ").replace('\n', " ");
        let markdown = format!("---\nname: {}\ndescription: {}\n---\n\n{}\n", name_trim, description_clean, body.trim());
        fs::write(dir.join("SKILL.md"), markdown).map_err(|e| format!("write SKILL.md: {}", e))?;
        let sidecar = serde_json::json!({
            "source": source.filter(|s| !s.trim().is_empty()),
            "hash": hash,
            "installedAt": rfc3339_utc(unix_secs_now()),
        });
        let sidecar_text = serde_json::to_string_pretty(&sidecar).unwrap_or_default();
        fs::write(dir.join(SKILL_SIDECAR_FILE), format!("{sidecar_text}\n"))
            .map_err(|e| format!("write {} : {}", SKILL_SIDECAR_FILE, e))?;
        Ok(AppSkillWriteOutcome {
            path: dir.to_string_lossy().into_owned(),
            hash,
            previous_hash,
            updated: true,
        })
    })
    .await
}

/// Remove a skill directory from the app-owned skills directory. Same
/// single-safe-component validation as write_app_skill (a crafted name must
/// never escape via PathBuf::join). E2.2: distilled skills surface a delete
/// button in Settings → Skills; only `auto-` prefixed ones show it in the UI,
/// but the command itself accepts any valid name so future callers decide.
#[tauri::command]
pub(crate) async fn delete_app_skill(name: String) -> Result<String, String> {
    run_blocking(move || {
        let name_trim = name.trim();
        if name_trim.is_empty()
            || name_trim.len() > 120
            || name_trim == "."
            || name_trim == ".."
            || !name_trim.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err("skill name must contain only letters, numbers, '-', '_' or '.'".to_string());
        }
        let dir = app_skills_dir().join(name_trim);
        if !dir.is_dir() {
            return Err(format!("skill directory not found: {}", dir.display()));
        }
        fs::remove_dir_all(&dir).map_err(|e| format!("remove skill directory: {}", e))?;
        Ok(dir.to_string_lossy().into_owned())
    })
    .await
}

/// A SKILL.md fetched from a GitHub repo, plus the route that actually
/// delivered it — the caller surfaces `via` so the user (and the model) can
/// see how the bytes arrived instead of guessing.
#[derive(serde::Serialize)]
pub(crate) struct SkillMarkdownFetch {
    path: String,
    body: String,
    via: String,
}

/// One lean proxy-aware GET: browser UA, forced HTTP/1.1 (see
/// build_http_client), short timeout, no rendering tiers — skill fetching
/// must fail fast so the next transport in the ladder gets its turn. Callers
/// pass 20 for single files; the zip tier passes 60 (multi-MB archives).
pub(crate) async fn fetch_skill_url(url: &str, accept: &str, proxy_url: Option<&str>, timeout_secs: u64) -> Result<(u16, Vec<u8>), String> {
    let client = build_http_client(std::time::Duration::from_secs(timeout_secs), proxy_url)?;
    let resp = client
        .get(url)
        .header("User-Agent", BROWSER_UA)
        .header("Accept", accept)
        .send()
        .await
        .map_err(|e| format!("GET {url}: {e}"))?;
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.map_err(|e| format!("read {url}: {e}"))?.to_vec();
    Ok((status, bytes))
}

/// Lean proxied GET for plain text/JSON resources (hub index probes, raw
/// files). Deliberately does NOT reuse web_fetch: a 404 here must cost one
/// fast round trip, never a Jina/Wayback/Firecrawl detour — hub discovery
/// probes several deliberately-missing paths per repo and relies on skipping
/// them quickly, which is exactly the normal-network behavior to preserve.
#[tauri::command]
pub(crate) async fn fetch_url_text(
    url: String,
    accept: Option<String>,
    proxy_url: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<String, String> {
    let url = url.trim().to_string();
    if !url.starts_with("https://") {
        return Err("fetch_url_text: only https:// URLs are allowed".to_string());
    }
    let accept = accept.unwrap_or_else(|| "text/plain, application/json".to_string());
    let (status, bytes) = fetch_skill_url(&url, &accept, proxy_url.as_deref(), timeout_secs.unwrap_or(10)).await?;
    if status != 200 {
        return Err(format!("HTTP {status}"));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Candidate repo-relative paths a skill's SKILL.md may sit at, HEAD probed
/// before main (mirrors the TS-side fetchSkillBody candidates): the hub
/// layout (`skills/<name>/`), a repo-that-is-the-skill (`<name>/`), and a
/// single-skill repo (root).
pub(crate) fn skill_md_paths(skill: &str) -> Vec<String> {
    let files = [
        format!("skills/{skill}/SKILL.md"),
        format!("{skill}/SKILL.md"),
        "SKILL.md".to_string(),
    ];
    files
        .iter()
        .flat_map(|file| [format!("HEAD/{file}"), format!("main/{file}")])
        .collect()
}

/// Scan a repository zip for the skill's SKILL.md: prefer `…/{skill}/SKILL.md`
/// (the standard layout), then a root SKILL.md, then any SKILL.md whose
/// frontmatter `name:` matches. GitHub zips nest everything under
/// `<repo>-<ref>/`, so matching works on path suffixes, never exact names.
pub(crate) fn find_skill_md_in_zip(bytes: &[u8], skill: &str) -> Option<String> {
    use std::io::Read as _;
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(cursor).ok()?;
    let suffix = format!("/{skill}/SKILL.md");
    let mut frontmatter_match: Option<String> = None;
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).ok()?;
        let name = file.name().to_string();
        if !(name == "SKILL.md" || name.ends_with("/SKILL.md")) {
            continue;
        }
        let mut text = String::new();
        if file.read_to_string(&mut text).is_err() || text.trim().is_empty() {
            continue;
        }
        if name.ends_with(&suffix) {
            return Some(text);
        }
        if name == "SKILL.md" {
            return Some(text);
        }
        if frontmatter_match.is_none() {
            if let Some((fm_name, _, _)) = parse_skill_markdown(&text) {
                if fm_name == skill {
                    frontmatter_match = Some(text);
                }
            }
        }
    }
    frontmatter_match
}

/// Fetch a skill's SKILL.md from a GitHub repo through a transport ladder, so
/// one blocked host never kills an install the user explicitly asked for:
///   1. raw.githubusercontent.com (per-candidate paths, HEAD then main)
///   2. api.github.com contents endpoint (raw Accept) — a different edge that
///      often stays reachable when the raw CDN is not
///   3. the repo zip from codeload.github.com, scanned for the skill
///      directory — also the only route that finds SKILL.md at nonstandard
///      depths (e.g. document-skills/pdf/SKILL.md)
/// All hops share the app's proxy-aware HTTP client. Accepts `main`/`master`
/// branch zips; GitHub's default branch is main for every current skills repo.
#[tauri::command]
pub(crate) async fn fetch_skill_markdown(
    repo: String,
    skill: String,
    proxy_url: Option<String>,
) -> Result<SkillMarkdownFetch, String> {
    let repo = repo.trim().trim_matches('/').to_string();
    let skill = skill.trim().to_string();
    if !repo.contains('/') || repo.split('/').any(|part| part.is_empty()) || skill.is_empty() {
        return Err("fetch_skill_markdown: repo must be owner/repo and skill must not be empty".to_string());
    }
    let proxy = proxy_url.as_deref();
    let mut last_err = String::new();

    for path in skill_md_paths(&skill) {
        let raw_url = format!("https://raw.githubusercontent.com/{repo}/{path}");
        match fetch_skill_url(&raw_url, "text/plain", proxy, 20).await {
            Ok((200, bytes)) => {
                if let Ok(text) = String::from_utf8(bytes) {
                    if !text.trim().is_empty() {
                        return Ok(SkillMarkdownFetch {
                            path,
                            body: text,
                            via: "raw.githubusercontent.com".into(),
                        });
                    }
                }
            }
            Ok(_) => {}
            Err(e) => last_err = e,
        }
        // api.github.com serves file contents raw with this Accept header and
        // is a separate edge from the raw CDN. HEAD is not a valid `ref` here,
        // so only the main-branch path is probed (default branch = main).
        if let Some(file_path) = path.strip_prefix("main/") {
            let api_url = format!("https://api.github.com/repos/{repo}/contents/{file_path}");
            match fetch_skill_url(&api_url, "application/vnd.github.raw", proxy, 20).await {
                Ok((200, bytes)) => {
                    if let Ok(text) = String::from_utf8(bytes) {
                        if !text.trim().is_empty() {
                            return Ok(SkillMarkdownFetch {
                                path: file_path.to_string(),
                                body: text,
                                via: "api.github.com".into(),
                            });
                        }
                    }
                }
                Ok(_) => {}
                Err(e) => last_err = e,
            }
        }
    }

    for branch in ["main", "master"] {
        let zip_url = format!("https://codeload.github.com/{repo}/zip/refs/heads/{branch}");
        match fetch_skill_url(&zip_url, "application/zip", proxy, 60).await {
            Ok((200, bytes)) => {
                if let Some(body) = find_skill_md_in_zip(&bytes, &skill) {
                    return Ok(SkillMarkdownFetch {
                        path: format!("{skill}/SKILL.md"),
                        body,
                        via: format!("codeload zip ({branch})"),
                    });
                }
            }
            Ok(_) => {}
            Err(e) => last_err = e,
        }
    }

    let last = if last_err.is_empty() { String::new() } else { format!(" Last error: {last_err}") };
    Err(format!("fetch_skill_markdown: SKILL.md for {repo}/{skill} not reachable via any route (raw CDN / api.github.com / repo zip).{last}"))
}

#[cfg(test)]
mod app_skills_tests {
    use super::*;
    use std::sync::Mutex;

    // Two tests below mutate the process-global PURE_SKILLS_DIR; serialize
    // them so parallel test threads can't read each other's temp directory.
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn parses_frontmatter_name_description_body() {
        let text = "---\nname: vision-ocr\ndescription: Extract text from images\n---\nDo OCR on images.\n";
        let parsed = parse_skill_markdown(text).expect("parses");
        assert_eq!(parsed.0, "vision-ocr");
        assert_eq!(parsed.1, "Extract text from images");
        assert_eq!(parsed.2, "Do OCR on images.");
    }

    #[test]
    fn rejects_missing_frontmatter_or_empty_body() {
        assert!(parse_skill_markdown("just prose").is_none());
        assert!(parse_skill_markdown("---\nname: x\n---\n   \n").is_none());
        assert!(parse_skill_markdown("---\ndescription: no name\n---\nbody").is_none());
    }

    #[tokio::test]
    async fn write_app_skill_rejects_path_traversal_names() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-write-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);

        // `..` and `.` would escape the skills directory via PathBuf::join.
        assert!(write_app_skill("..".to_string(), "d".to_string(), "body".to_string(), None).await.is_err());
        assert!(write_app_skill(".".to_string(), "d".to_string(), "body".to_string(), None).await.is_err());
        // Slashes are rejected (single safe directory component only).
        assert!(write_app_skill("a/b".to_string(), "d".to_string(), "body".to_string(), None).await.is_err());
        // A normal name still installs.
        assert!(write_app_skill("vision-ocr".to_string(), "d".to_string(), "body".to_string(), None).await.is_ok());
        let installed = app_skills_dir().join("vision-ocr").join("SKILL.md");
        assert!(installed.exists());

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn delete_app_skill_removes_only_valid_installed_dirs() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-delete-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);

        // Traversal names are rejected before any filesystem access.
        assert!(delete_app_skill("..".to_string()).await.is_err());
        assert!(delete_app_skill("a/b".to_string()).await.is_err());
        // A missing but well-formed name is an honest error, not a panic.
        assert!(delete_app_skill("auto-nope".to_string()).await.is_err());
        // Install → delete round trip removes the whole directory.
        assert!(write_app_skill("auto-demo".to_string(), "d".to_string(), "body".to_string(), None).await.is_ok());
        assert!(app_skills_dir().join("auto-demo").join("SKILL.md").exists());
        let removed = delete_app_skill("auto-demo".to_string()).await.expect("deletes");
        assert!(removed.ends_with("auto-demo"));
        assert!(!app_skills_dir().join("auto-demo").exists());

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn role_cases_dir_rejects_unsafe_role_names() {
        // 13.3 part 3 — a role name must be a single safe directory segment.
        for bad in ["", "..", "../x", "Upper", "a/b", "a.b", "-lead", "x y"] {
            assert!(role_cases_dir(bad).is_none(), "should reject {bad:?}");
        }
        assert!(role_cases_dir(&"x".repeat(65)).is_none());
        assert!(role_cases_dir("code_reviewer").is_some());
        assert!(role_cases_dir("r2").is_some());
    }

    #[test]
    fn tolerates_crlf_and_extra_metadata_lines() {
        let text = "---\r\nname: pdf-extract\r\ndescription: Parse PDFs\r\nlicense: MIT\r\n---\r\nExtract text.\r\n";
        let parsed = parse_skill_markdown(&text).expect("parses");
        assert_eq!(parsed.0, "pdf-extract");
        assert_eq!(parsed.2, "Extract text.");
    }

    #[test]
    fn lists_only_valid_skills_from_the_directory() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        // PURE_SKILLS_DIR is the BASE dir; skills live in <base>/skills/<name>/SKILL.md.
        let skills_dir = base.join("skills");
        let good = skills_dir.join("ocr").join("SKILL.md");
        std::fs::create_dir_all(good.parent().unwrap()).unwrap();
        std::fs::write(&good, "---\nname: ocr\ndescription: OCR tool\n---\nUse tesseract.\n").unwrap();
        let bad = skills_dir.join("not-a-skill").join("SKILL.md");
        std::fs::create_dir_all(bad.parent().unwrap()).unwrap();
        std::fs::write(&bad, "no frontmatter here").unwrap();
        // 备份目录里可能是完整可解析的 SKILL.md，但点开头目录不进索引。
        let backup = skills_dir
            .join(".backup-ocr-20261101-102800")
            .join("SKILL.md");
        std::fs::create_dir_all(backup.parent().unwrap()).unwrap();
        std::fs::write(&backup, "---\nname: ocr\ndescription: Old OCR backup\n---\nOld backup body.\n").unwrap();

        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);
        let list = list_app_skills_impl(String::new());
        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "ocr");
        assert_eq!(list[0]["description"], "OCR tool");
        assert!(list[0]["body"].as_str().unwrap().contains("tesseract"));
        assert_eq!(list[0]["source"], "user");
    }

    #[test]
    fn lists_project_dot_agents_skills_when_workspace_is_given() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-agents-skills-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let skill = base.join(".agents").join("skills").join("find-skills").join("SKILL.md");
        std::fs::create_dir_all(skill.parent().unwrap()).unwrap();
        std::fs::write(&skill, "---\nname: find-skills\ndescription: Skill discovery\n---\nUse npx skills.\n").unwrap();

        // Empty user-skills dir so only the project directory contributes.
        let empty_home = base.join("empty-home");
        std::fs::create_dir_all(&empty_home).unwrap();
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &empty_home);

        let list = list_app_skills_impl(base.to_string_lossy().into_owned());

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "find-skills");
        assert_eq!(list[0]["description"], "Skill discovery");
        assert!(list[0]["body"].as_str().unwrap().contains("npx skills"));
        assert_eq!(list[0]["source"], "project");
    }

    #[test]
    fn app_skills_dirs_reports_user_and_optional_project() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-dirs-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);

        // No workspace: only the user directory, project stays null.
        let dirs = app_skills_dirs(String::new());
        assert!(dirs["project"].is_null());
        assert!(dirs["user"].as_str().unwrap().ends_with("skills"));

        // With a workspace the project skill directory is joined on.
        let ws = base.join("some-workspace");
        let dirs = app_skills_dirs(ws.to_string_lossy().into_owned());

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(
            dirs["project"].as_str().unwrap(),
            ws.join(".agents").join("skills").to_string_lossy().as_ref()
        );
    }

    #[test]
    fn sha256_matches_known_vectors() {
        // NIST FIPS 180-4 vectors; must agree byte-for-byte with the TS
        // sha256Hex (src/shared/sha256.ts) — a CLI-installed skill is later
        // reinstalled through write_app_skill and the two hashes meet.
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // 448-bit boundary (padding crosses a block).
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // The short form both install paths actually store.
        assert_eq!(skill_content_hash("abc"), "ba7816bf8f01");
        // Trim-insensitive, matching skillContentHash's body.trim().
        assert_eq!(skill_content_hash("  abc\n"), "ba7816bf8f01");
    }

    #[test]
    fn rfc3339_utc_formats_known_timestamps() {
        assert_eq!(rfc3339_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339_utc(1_000_000_000), "2001-09-09T01:46:40Z");
        assert_eq!(rfc3339_utc(1_700_000_000), "2023-11-14T22:13:20Z");
        // Leap-year day (2024-02-29).
        assert_eq!(rfc3339_utc(1_709_164_800), "2024-02-29T00:00:00Z");
    }

    #[tokio::test]
    async fn write_app_skill_stamps_sidecar_and_reports_fresh_install() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-stamp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);

        let outcome = write_app_skill(
            "vision-ocr".to_string(),
            "Extract text".to_string(),
            "Do OCR on images.".to_string(),
            Some("vercel-labs/agent-skills".to_string()),
        )
        .await
        .expect("installs");
        assert!(outcome.updated);
        assert_eq!(outcome.previous_hash, None);
        assert_eq!(outcome.hash.len(), 12);
        assert!(outcome.hash.chars().all(|c| c.is_ascii_hexdigit()));

        let sidecar: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(app_skills_dir().join("vision-ocr").join(SKILL_SIDECAR_FILE)).unwrap(),
        )
        .unwrap();
        assert_eq!(sidecar["hash"], outcome.hash.as_str());
        assert_eq!(sidecar["source"], "vercel-labs/agent-skills");
        // RFC 3339 UTC, e.g. 2026-10-14T08:30:00Z.
        let stamp = sidecar["installedAt"].as_str().unwrap();
        assert!(stamp.ends_with('Z') && stamp.len() == 20, "unexpected installedAt: {stamp}");

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn write_app_skill_same_content_is_a_noop() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-noop-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);

        let first = write_app_skill(
            "same-skill".to_string(),
            "d".to_string(),
            "stable body".to_string(),
            Some("owner/repo".to_string()),
        )
        .await
        .expect("first install");
        // Hand-mangle SKILL.md under the recorded hash: a real rewrite would
        // heal it, the no-op path must leave it exactly as-is.
        let skill_file = app_skills_dir().join("same-skill").join("SKILL.md");
        std::fs::write(&skill_file, "hand-edited, should survive a no-op reinstall").unwrap();

        let second = write_app_skill(
            "same-skill".to_string(),
            "d".to_string(),
            "stable body".to_string(),
            Some("owner/repo".to_string()),
        )
        .await
        .expect("second install");
        assert!(!second.updated, "identical content must not rewrite");
        assert_eq!(second.previous_hash.as_deref(), Some(first.hash.as_str()));
        assert_eq!(std::fs::read_to_string(&skill_file).unwrap(), "hand-edited, should survive a no-op reinstall");

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn write_app_skill_changed_content_reports_previous_hash() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);

        let first = write_app_skill(
            "growing-skill".to_string(),
            "d".to_string(),
            "version one body".to_string(),
            Some("owner/repo".to_string()),
        )
        .await
        .expect("first install");
        let second = write_app_skill(
            "growing-skill".to_string(),
            "d".to_string(),
            "version two body".to_string(),
            Some("owner/repo".to_string()),
        )
        .await
        .expect("second install");
        assert!(second.updated);
        assert_eq!(second.previous_hash.as_deref(), Some(first.hash.as_str()));
        assert_ne!(second.hash, first.hash);
        // A record-less install (pre-sidecar skill on disk) also counts as an
        // update and reports the new hash with no previous one.
        std::fs::remove_file(app_skills_dir().join("growing-skill").join(SKILL_SIDECAR_FILE)).unwrap();
        let third = write_app_skill(
            "growing-skill".to_string(),
            "d".to_string(),
            "version two body".to_string(),
            Some("owner/repo".to_string()),
        )
        .await
        .expect("third install");
        assert!(third.updated);
        assert_eq!(third.previous_hash, None);

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn list_app_skills_ignores_the_install_sidecar() {
        let _guard = ENV_LOCK.lock().unwrap();
        let base = std::env::temp_dir().join(format!("pure-skills-sidecar-load-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prev = std::env::var("PURE_SKILLS_DIR").ok();
        std::env::set_var("PURE_SKILLS_DIR", &base);

        write_app_skill(
            "sidecar-skill".to_string(),
            "Sidecar tolerance".to_string(),
            "Body for the sidecar tolerance check.".to_string(),
            Some("owner/repo".to_string()),
        )
        .await
        .expect("installs");
        assert!(app_skills_dir().join("sidecar-skill").join(SKILL_SIDECAR_FILE).is_file());

        // The loader must keep seeing exactly one valid skill: the sidecar is
        // a plain file inside the skill directory and SKILL.md still parses.
        let list = list_app_skills_impl(String::new());
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "sidecar-skill");
        assert_eq!(list[0]["description"], "Sidecar tolerance");
        assert!(list[0]["body"].as_str().unwrap().contains("sidecar tolerance check"));

        match prev {
            Some(v) => std::env::set_var("PURE_SKILLS_DIR", v),
            None => std::env::remove_var("PURE_SKILLS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn skill_md_paths_match_the_ts_candidate_list() {
        let paths = skill_md_paths("pdf");
        assert_eq!(paths, vec![
            "HEAD/skills/pdf/SKILL.md".to_string(),
            "main/skills/pdf/SKILL.md".to_string(),
            "HEAD/pdf/SKILL.md".to_string(),
            "main/pdf/SKILL.md".to_string(),
            "HEAD/SKILL.md".to_string(),
            "main/SKILL.md".to_string(),
        ]);
    }

    /// Build an in-memory zip mimicking GitHub's codeload layout: everything
    /// nested under `<repo>-<ref>/`.
    fn repo_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(cursor);
        for (name, body) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut zip, body.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn zip_scan_prefers_the_named_skill_directory() {
        let bytes = repo_zip(&[
            ("skills-main/template/SKILL.md", "---\nname: template\ndescription: t\n---\nbody"),
            ("skills-main/skills/pdf/SKILL.md", "---\nname: pdf\ndescription: PDF\n---\nUse pypdf."),
            ("skills-main/README.md", "readme"),
        ]);
        let found = find_skill_md_in_zip(&bytes, "pdf").expect("finds pdf skill");
        assert!(found.contains("Use pypdf."));
    }

    #[test]
    fn zip_scan_falls_back_to_frontmatter_name_match() {
        // Nonstandard depth (document-skills/…) — no path suffix matches, so
        // the frontmatter `name:` decides.
        let bytes = repo_zip(&[
            ("skills-main/document-skills/pdf/SKILL.md", "---\nname: pdf\ndescription: PDF\n---\nDeep path."),
            ("skills-main/other/SKILL.md", "---\nname: other\ndescription: o\n---\nnope"),
        ]);
        let found = find_skill_md_in_zip(&bytes, "pdf").expect("finds by frontmatter name");
        assert!(found.contains("Deep path."));
        // A zip with no matching skill at all yields None.
        assert!(find_skill_md_in_zip(&bytes, "xlsx").is_none());
        // Garbage bytes never panic.
        assert!(find_skill_md_in_zip(b"not a zip", "pdf").is_none());
    }
}
