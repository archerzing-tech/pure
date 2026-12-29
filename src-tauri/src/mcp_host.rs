// src-tauri/src/mcp_host.rs
// 从 lib.rs 按域拆出（P4-1）：MCP 子进程管理器宿主辅助。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  MCP Subprocess Manager
// ═══════════════════════════════════════════════════════════════════════════════

pub(crate) struct McpHandle {
    pub(crate) child: tokio::sync::Mutex<Child>,
    pub(crate) stdin: tokio::sync::Mutex<tokio::process::ChildStdin>,
    pub(crate) stdout: tokio::sync::Mutex<BufReader<tokio::process::ChildStdout>>,
}

pub(crate) type McpRegistry = tokio::sync::Mutex<BTreeMap<String, Arc<McpHandle>>>;

pub(crate) fn mcp_key(session_id: &str, name: &str) -> String {
    format!("{}:{}", session_id, name)
}

/// Augment a PATH with the common per-user runtime dirs (bun, npm global,
/// Homebrew, nvm/cargo/volta/fnm/asdf installs) plus the system defaults. A
/// Finder-launched app inherits a minimal PATH (/usr/bin:/bin:…) that omits
/// per-user runtimes, so MCP servers launched with bunx/npx would fail to
/// spawn without this. `existing` is the caller-supplied or inherited PATH to
/// preserve as the base.
pub(crate) fn augmented_mcp_path(existing: Option<&str>) -> String {
    let home = pure_home_dir();
    let mut dirs = vec![
        format!("{}/.bun/bin", home),
        format!("{}/.npm-global/bin", home),
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
        "/usr/bin".to_string(),
        "/bin".to_string(),
        "/usr/sbin".to_string(),
        "/sbin".to_string(),
    ];
    // nvm / cargo / volta / fnm / asdf installs — the minimal PATH misses
    // these too (see probe_extra_path_dirs). Unix-only: Windows GUI apps
    // inherit the full system PATH.
    #[cfg(unix)]
    dirs.extend(probe_extra_path_dirs());
    // Windows 没有 Homebrew，但 per-user 安装点同样会漏：bun 装到
    // %USERPROFILE%\.bun\bin、npm -g 默认落 %APPDATA%\npm、Scoop 在
    // ~\scoop\shims。从开始菜单启动的 GUI 一般继承得到用户 PATH，被裁剪的
    // 会话（服务、受限登录、某些安装器）就只剩系统 PATH——按 Unix 同口径补
    // （2026-12-07 多平台审计：此前这里只认 HOME，Windows 上那是空串，留下
    // 的 `/.bun/bin` 这类盘根路径纯属噪音）。
    #[cfg(windows)]
    {
        dirs.push(format!("{}\\.bun\\bin", home));
        dirs.push(format!("{}\\.npm-global\\bin", home));
        dirs.push(format!("{}\\.local\\bin", home));
        dirs.push(format!("{}\\scoop\\shims", home));
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.is_empty() {
                dirs.push(format!("{}\\npm", appdata));
            }
        }
    }
    if let Some(base) = existing.filter(|s| !s.is_empty()) {
        dirs.push(base.to_string());
    }
    // Dedupe while preserving priority order (first occurrence wins).
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    // 分隔符必须按平台：Windows 的 PATH 用 ';'。旧实现恒用 ':'，整串在
    // Windows 上被当成**一个**目录——注入的 bun/npm 目录全部失效，只剩尾部
    // 继承来的那份还能查（MCP 裸命令名解析与设置页探针都靠它，出问题时
    // 表现是「CLI 能跑的命令在 GUI 里找不到」）。
    dirs.join(if cfg!(windows) { ";" } else { ":" })
}

/// Hard deadline for one stdio MCP round trip. This is a wedge-guard, not a
/// tool timeout: the JS side enforces the per-server `requestTimeoutMs`
/// (default 30s, heavy servers configure minutes). When the JS timer fires it
/// abandons the pending invoke, but the Rust future keeps holding the stdout
/// mutex — without a deadline here, ONE wedged server deadlocks every later
/// call on it. 10 minutes sits above any sane per-request timeout while still
/// guaranteeing the mutex eventually frees.
pub(crate) const MCP_RESPONSE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(600);

pub(crate) async fn mcp_call_inner(handle: &McpHandle, request: &str) -> Result<String, String> {
    mcp_call_inner_with_deadline(handle, request, MCP_RESPONSE_DEADLINE).await
}

pub(crate) async fn mcp_call_inner_with_deadline(
    handle: &McpHandle,
    request: &str,
    deadline: std::time::Duration,
) -> Result<String, String> {
    // Write request to stdin. A BrokenPipe here is the server dying BEFORE it
    // ever saw the request — the same death the stdout-EOF path reports, just
    // noticed earlier (CI 判例 2026-10-19: `sh -c "exit 0"` 子进程在调度慢的
    // 机器上先于写入退出,原始 EPIPE 漏给了上层)。归类口径必须一致,否则
    // 同一种死亡因竞态时机不同报两种话。
    {
        let mut stdin = handle.stdin.lock().await;
        const SERVER_DEAD: &str = "MCP server closed stdout (process exited)";
        let classify = |e: std::io::Error, what: &str| -> String {
            if e.kind() == std::io::ErrorKind::BrokenPipe {
                SERVER_DEAD.to_string()
            } else {
                format!("{}: {}", what, e)
            }
        };
        stdin
            .write_all(request.as_bytes())
            .await
            .map_err(|e| classify(e, "write stdin"))?;
        stdin
            .write_all(b"\n")
            .await
            .map_err(|e| classify(e, "write newline"))?;
        stdin
            .flush()
            .await
            .map_err(|e| classify(e, "flush stdin"))?;
    }

    // A server's stdout is shared traffic: progress notifications and plain
    // log lines interleave with responses on the same pipe. Blindly returning
    // "the next line" desynced every later call the moment a server emitted a
    // single notification — so read until the response whose id MATCHES the
    // request arrives, skipping everything else (log noise, server→client
    // notifications, late answers to already-abandoned calls).
    let request_id: Option<serde_json::Value> = serde_json::from_str::<serde_json::Value>(request)
        .ok()
        .and_then(|v| v.get("id").cloned());
    let read_matching = async {
        let mut stdout = handle.stdout.lock().await;
        let mut line = String::new();
        loop {
            line.clear();
            let n = stdout
                .read_line(&mut line)
                .await
                .map_err(|e| format!("read stdout: {}", e))?;
            if n == 0 {
                return Err("MCP server closed stdout (process exited)".to_string());
            }
            let trimmed = line.trim();
            let Ok(frame) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue; // not JSON — server log noise on stdout
            };
            let Some(frame_id) = frame.get("id") else {
                continue; // no id — a server→client notification
            };
            match &request_id {
                Some(want) if frame_id == want => return Ok(trimmed.to_string()),
                Some(_) => continue, // response to an abandoned call — skip
                None => return Ok(trimmed.to_string()), // request carried no id
            }
        }
    };
    match tokio::time::timeout(deadline, read_matching).await {
        Ok(result) => result,
        Err(_) => {
            // Kill the wedged server: its late response must never be served
            // to the NEXT caller — a misrouted answer is worse than a clean
            // death (later calls then fail fast on a closed pipe).
            let mut child = handle.child.lock().await;
            let _ = child.kill().await;
            Err(format!(
                "MCP server did not respond within {}s — killed the wedged process",
                deadline.as_secs()
            ))
        }
    }
}
