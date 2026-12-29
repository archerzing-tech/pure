// src-tauri/src/command_exec.rs
// 从 lib.rs 按域拆出（P4-1）：命令执行（execute_command/run_argv/chrome/artifacts）。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

/// Runs a command body on the tokio blocking pool. Tauri executes sync
/// (`fn`) commands inline on the main thread, so a heavy walkdir search, a
/// large session serialize+fsync, or a synchronous `git log` there freezes
/// the whole WebView. Async commands that delegate their (unchanged) body
/// through this helper keep the identical signature and return shape while
/// moving the work off the UI thread.
pub(crate) async fn run_blocking<T, F>(body: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(body)
        .await
        .map_err(|e| format!("blocking task failed: {e}"))?
}

/// Decide whether to wrap this command in the Seatbelt sandbox: requested via
/// the `sandbox` argument AND actually available on this machine AND the
/// workspace exists (sandbox-exec profiles reference it).
pub(crate) fn sandbox_arg_enabled(workspace: &str, sandbox: Option<bool>) -> bool {
    sandbox.unwrap_or(false)
        && sandbox::seatbelt_available()
        && std::path::Path::new(workspace).is_dir()
}

/// Execute a shell command and return all output at once.
/// Uses tokio::process::Command so it does NOT block the async runtime.
/// Returns structured `{ exitCode, stdout, stderr }` so the frontend can tell
/// a failed command (non-zero exit) apart from a successful one instead of
/// squashing everything into a `success: true` string.
/// Drain a child pipe with a bounded window: after the kill a descendant may
/// still inherit the pipe and hold it open (the stream variant's deadlock
/// note applies here too), so read_to_end is capped — the collected partial
/// is what the timeout salvage returns.
pub(crate) async fn drain_child_pipe<R: tokio::io::AsyncRead + Unpin>(pipe: Option<R>) -> Vec<u8> {
    let mut buf = Vec::new();
    if let Some(mut p) = pipe {
        use tokio::io::AsyncReadExt;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), p.read_to_end(&mut buf)).await;
    }
    buf
}

/// Per-call cwd 解析（电脑端操作能力 P1）：absolute path used as-is (~
/// expanded), relative joined against the workspace; missing/empty cwd
/// defaults to the workspace. Shared by execute_command and the streaming
/// path so both honor the model's cwd identically — the streaming path
/// returning workspace unconditionally was the 2026-12-13 hy4 incident
/// (model ran `bun test` in the workspace root three times).
pub(crate) fn resolve_command_work_dir(workspace: &str, cwd: Option<&str>) -> Result<std::path::PathBuf, String> {
    match cwd.map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => {
            let expanded = expand_home_dir(c);
            let p = std::path::Path::new(&expanded);
            let abs = if p.is_absolute() {
                p.to_path_buf()
            } else {
                std::path::Path::new(workspace).join(p)
            };
            if !abs.is_dir() {
                return Err(format!("cwd does not exist or is not a directory: {}", abs.display()));
            }
            Ok(abs)
        }
        None => Ok(std::path::PathBuf::from(workspace)),
    }
}

/// Unix 下给所有 `sh -c` 入口前置 pipefail：管道里左侧命令失败时把退出码
/// 传出来，不被 tail/head 的 0 掩盖成成功（2026-12-25 复测判例）。
/// sandbox 与流式路径共用同一口径，避免换一条执行分支就漏网。
/// 用 `{ ...; }` 分组而不是裸 `;`：sandbox::wrap_command 会拼成
/// `cd <ws> && <command>`，裸分号会让 `cd` 失败被 `|| true` 吞掉后用户命令
/// 仍在错误目录执行；分组后整个块只在 cd 成功时才跑（2026-12-25 审计）。
#[cfg(unix)]
pub(crate) fn sh_with_pipefail(command: &str) -> String {
    // Linux 的 /bin/sh 可能是 dash：`set -o pipefail` 静默失败，管道仍会把
    // 左侧失败码换成 tail/head 的 0。检测到不支持时退回 bash 执行同一条命令。
    let quoted = command.replace('\'', "'\\''");
    format!(
        "if set -o pipefail 2>/dev/null; then {{ {command}\n}}; else if command -v bash >/dev/null 2>&1; then bash -c 'set -o pipefail; {quoted}'; else {{ {command}\n}}; fi; fi"
    )
}

#[cfg(all(test, unix))]
mod pipefail_tests {
    use super::*;

    #[test]
    fn sh_with_pipefail_keeps_left_exit_code_through_pipeline() {
        let wrapped = sh_with_pipefail("sh -c 'exit 3' | cat");
        let status = std::process::Command::new("sh")
            .arg("-c")
            .arg(wrapped)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(3));
    }

    #[test]
    fn sh_with_pipefail_preserves_single_quotes_in_command() {
        let wrapped = sh_with_pipefail("sh -c 'exit 4' | cat");
        assert!(wrapped.contains("'set -o pipefail; sh -c '\\''exit 4'\\'' | cat'"));
    }
}

#[tauri::command]
pub(crate) async fn execute_command(
    workspace: String,
    command: String,
    proxy_url: Option<String>,
    sandbox: Option<bool>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
    env: Option<HashMap<String, String>>,
) -> Result<serde_json::Value, String> {
    // Per-call cwd (电脑端操作能力 P1，2026-11-08)：解析统一收口到
    // resolve_command_work_dir（与流式路径共用同一口径）。
    let work_dir = resolve_command_work_dir(&workspace, cwd.as_deref())?;
    // Unix shells run `sh -c`, Windows runs PowerShell (whose directory/file
    // commands and quoting rules are the ones the model is instructed to use).
    // When `sandbox` is requested and Seatbelt is available the whole argv is
    // replaced by a sandbox-exec invocation; otherwise run exactly as before.
    // The Seatbelt profile stays workspace-scoped even when cwd overrides the
    // working directory (cwd is a convenience, not an escape hatch).
    let output = {
        #[cfg(unix)]
        let mut cmd = if sandbox_arg_enabled(&workspace, sandbox) {
            let (argv, _wrapped) = sandbox::wrap_command(std::path::Path::new(&workspace), &sh_with_pipefail(&command));
            let mut parts = argv.into_iter();
            let program = parts.next().unwrap_or_else(|| "sh".into());
            let mut c = silent_child_tokio(TokioCommand::new(program));
            c.args(parts.collect::<Vec<_>>());
            c
        } else {
            let mut c = silent_child_tokio(TokioCommand::new("sh"));
            c.arg("-c");
            c.arg(sh_with_pipefail(&command));
            c
        };
        #[cfg(windows)]
        let mut cmd = silent_child_tokio(TokioCommand::new("powershell"));
        #[cfg(windows)]
        {
            cmd.args(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
            // -EncodedCommand (base64 UTF-16LE) bypasses the Windows command-line
            // quoting mangling; the encoding also carries the exit-code wrapper.
            cmd.arg(powershell_encoded_command(&command));
        }
        // A Finder-launched app inherits a minimal PATH; inject the extended
        // probe PATH so `node` / `bun` / `python3` / nvm / Homebrew commands
        // actually resolve (see probe_extra_path_dirs).
        #[cfg(unix)]
        cmd.env("PATH", probe_path());
        cmd.current_dir(&work_dir);
        if let Some(resolved) = effective_proxy_url(proxy_url.as_deref().unwrap_or("")) {
            if !valid_proxy_url(&resolved) {
                return Err("proxy: URL must start with http://, https://, socks5://, or socks5h://".to_string());
            }
            cmd.env("HTTP_PROXY", &resolved)
                .env("HTTPS_PROXY", &resolved)
                .env("ALL_PROXY", &resolved)
                .env("NO_PROXY", "localhost,127.0.0.1,::1");
        }
        // Session-level source switching (switch_package_source) hands its
        // env mapping down here; it applies only to commands run in this
        // session and disappears when the process exits.
        if let Some(env) = env.as_ref() {
            for (key, value) in env {
                cmd.env(key, value);
            }
        }
        // Same bound as the streaming variant: a hung command (daemon, waiter
        // for input) must not leave this future — and its child — alive
        // forever. wait_with_output consumes the child, so on timeout the
        // dropped future takes it along: kill_on_drop makes that drop a
        // SIGKILL, and kill_process_group (pid captured before the move)
        // additionally takes out any descendants the command spawned.
        cmd.kill_on_drop(true);
        // stdin 不喂（PowerShell -NonInteractive / sh -c 都不读）；stdout/
        // stderr 显式 piped（wait_with_output 曾替我们管，这里手动接管）。
        cmd.stdin(std::process::Stdio::null());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("execute_command: {}", e))?;
        let pid = child.id();
        // 超时部分输出保留（2026-11-17 大项目测试超时判例）：wait_with_output
        // 在超时分支连同已产出的 stdout 一起被丢弃——测试跑到 120s 被杀时，
        // 模型拿到的 stdout 是空的，「哪些用例已过、卡在哪一步」全丢。改为
        // wait 单独成任务 + 超时杀进程组后统一读干管道（kill 后写端关闭，
        // read_to_end 立即以已产出的部分输出收尾）——salvage 回给模型。
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let wait_task = tokio::spawn(async move { child.wait().await });
        let wait_out = tokio::time::timeout(command_timeout(timeout_ms), wait_task).await;
        let timed_out = wait_out.is_err();
        if timed_out {
            if let Some(pid) = pid {
                let _ = kill_process_group(pid as i32);
            }
        }
        let (stdout_buf, stderr_buf) = tokio::join!(
            drain_child_pipe(stdout_pipe),
            drain_child_pipe(stderr_pipe),
        );
        let exit_code = if timed_out {
            124
        } else {
            match wait_out {
                Ok(Ok(Ok(status))) => status.code().unwrap_or(-1),
                _ => -1,
            }
        };
        #[cfg(windows)]
        let mut stderr = strip_ansi(&normalize_powershell_stderr(&stderr_buf));
        #[cfg(not(windows))]
        let mut stderr = strip_ansi(&decode_process_output(&stderr_buf));
        if timed_out {
            stderr.push_str(&format!(
                "\n[Command timed out after {}s and was terminated — partial output preserved. For long builds/tests: rerun with background:true (returns pid + logFile immediately, poll with task_list), or pass timeoutMs up to 600000.]",
                command_timeout(timeout_ms).as_secs()
            ));
        }

        Ok(serde_json::json!({
            "exitCode": exit_code,
            "stdout": strip_ansi(&decode_process_output(&stdout_buf)),
            "stderr": stderr,
        }))
    };
    output
}

/// Run an argv array directly — no shell on any platform. The process
/// primitive for the TS single-executor tool layer (W3/D1=A): tool logic
/// lives once in TS, adapters inject host primitives, and this command is the
/// GUI side's spawn. Mirrors execute_command's skeleton (probed PATH,
/// workspace cwd, kill_on_drop hard timeout, ANSI strip) minus the shell
/// wrapper and the proxy env — argv-level tools (git et al.) are local
/// operations. When `sandbox` is requested and Seatbelt is available,
/// wrap_argv puts sandbox-exec in front of the argv itself.
#[tauri::command]
pub(crate) async fn run_argv(workspace: String, argv: Vec<String>, sandbox: Option<bool>) -> Result<serde_json::Value, String> {
    #[cfg(unix)]
    let full_argv = if sandbox_arg_enabled(&workspace, sandbox) {
        sandbox::wrap_argv(std::path::Path::new(&workspace), argv)
    } else {
        argv
    };
    #[cfg(windows)]
    let full_argv = argv;

    let mut parts = full_argv.into_iter();
    let program = parts.next().ok_or_else(|| "run_argv: argv must not be empty".to_string())?;
    let mut cmd = silent_child_tokio(TokioCommand::new(&program));
    cmd.args(parts.collect::<Vec<_>>());
    // Same PATH injection as execute_command: a Finder-launched app inherits a
    // minimal PATH, and `git` is exactly the kind of binary that needs the
    // probed dirs to resolve.
    #[cfg(unix)]
    cmd.env("PATH", probe_path());
    cmd.current_dir(&workspace);
    // Same hard-timeout discipline as execute_command: wait_with_output
    // consumes the child, so on timeout the dropped future takes it along
    // (kill_on_drop = SIGKILL; kill_process_group additionally takes out any
    // descendants).
    cmd.kill_on_drop(true);
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    let child = cmd.spawn().map_err(|e| format!("run_argv: {}", e))?;
    let pid = child.id();
    let output = match tokio::time::timeout(COMMAND_STREAM_TIMEOUT, child.wait_with_output()).await {
        Ok(result) => result.map_err(|e| format!("run_argv: {}", e))?,
        Err(_) => {
            if let Some(pid) = pid {
                let _ = kill_process_group(pid as i32);
            }
            return Ok(serde_json::json!({
                "exitCode": 124,
                "stdout": "",
                "stderr": format!("Command timed out after {}s and was terminated.", COMMAND_STREAM_TIMEOUT.as_secs()),
            }));
        }
    };

    Ok(serde_json::json!({
        "exitCode": output.status.code().unwrap_or(-1),
        "stdout": strip_ansi(&decode_process_output(&output.stdout)),
        "stderr": strip_ansi(&decode_process_output(&output.stderr)),
    }))
}

static_regex!(
    devtools_port_line,
    r"DevTools listening on ws://127\.0\.0\.1:(\d+)/"
);

pub(crate) fn which_in_path(name: &str) -> Option<String> {
    let path_env = std::env::var("PATH").ok()?;
    let names = executable_names(name);
    std::env::split_paths(&path_env)
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

/// 裸命令名 → 可执行文件名的候选。Windows 必须自己套 PATHEXT（进程内拼路径
/// 不会像 cmd/where 那样自动补 `.exe`）：否则 `chrome`、`msedge` 这类裸名在
/// Windows 上永远不是文件，browser/screenshot 会误报「没有可用 Chrome」。
pub(crate) fn executable_names(name: &str) -> Vec<String> {
    #[cfg(windows)]
    if !name.contains('.') {
        let raw = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
        let mut names = vec![name.to_string()];
        names.extend(
            raw.split(';')
                .filter(|ext| !ext.is_empty())
                .map(|ext| format!("{name}{}", ext.to_ascii_lowercase())),
        );
        return names;
    }
    vec![name.to_string()]
}

/// 展开 Windows 候选路径里的 `%VAR%`（用户级安装点如 `%LOCALAPPDATA%`）。
/// lookup 注入是为了保持纯函数、跨平台可测；查不到原样保留。
pub(crate) fn expand_percent_vars(raw: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    if !raw.contains('%') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else {
            out.push('%');
            out.push_str(after);
            return out;
        };
        match lookup(&after[..end]) {
            Some(value) => out.push_str(&value),
            None => {
                out.push('%');
                out.push_str(&after[..end]);
                out.push('%');
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod chrome_lookup_tests {
    use super::*;

    #[test]
    fn expand_percent_vars_expands_known_and_keeps_unknown() {
        let lookup = |name: &str| {
            (name == "LOCALAPPDATA").then(|| "C:\\Users\\me\\AppData\\Local".to_string())
        };
        assert_eq!(
            expand_percent_vars("%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe", lookup),
            "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"
        );
        assert_eq!(expand_percent_vars("%NOPE%\\x.exe", lookup), "%NOPE%\\x.exe");
        assert_eq!(expand_percent_vars("/usr/bin/chromium", lookup), "/usr/bin/chromium");
        // 落单的 % 不能吞掉后面的内容。
        assert_eq!(expand_percent_vars("%LOCALAPPDATA", lookup), "%LOCALAPPDATA");
    }

    #[test]
    fn executable_names_keeps_bare_names_outside_windows() {
        let names = executable_names("chromium");
        assert_eq!(names[0], "chromium");
        #[cfg(not(windows))]
        assert_eq!(names.len(), 1);
    }
}

/// Linux 上的「系统默认打开方式」。不下死 `/usr/bin/xdg-open`：NixOS、Flatpak
/// 沙箱、极简安装里它常常不在那个位置，先按 PATH 找，找不到再回退旧路径。
#[cfg(target_os = "linux")]
pub(crate) fn linux_opener() -> String {
    which_in_path("xdg-open").unwrap_or_else(|| "/usr/bin/xdg-open".to_string())
}

/// Windows 打开默认程序：走 ShellExecuteW，不拼 `cmd /C start`。后者把目标
/// 交给 cmd 解析，路径里带 `&` `^` `(` 会被当成命令分隔符（"R&D" 这种目录
/// 直接炸），而 start 的退出码也不可信。ShellExecuteW 的返回值 >32 才算成功，
/// 与退出码不是一个刻度，所以这里直接返回 Result。
#[cfg(windows)]
pub(crate) fn shell_open(target: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let operation: Vec<u16> = "open\0".encode_utf16().collect();
    let file: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
    let rc = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if rc as isize > 32 {
        Ok(())
    } else {
        Err(format!("open failed: {}", target))
    }
}

/// First existing candidate: absolute paths checked as-is, bare names
/// resolved against PATH. The candidates list is the platform UNION
/// single-sourced in the TS rasterizer module (allChromeCandidates) —
/// existence probing is naturally platform-blind, so this stays a dumb
/// exists/PATH walk with no platform logic.
#[tauri::command]
pub(crate) async fn find_chrome(candidates: Vec<String>) -> Result<Option<String>, String> {
    run_blocking(move || {
        for candidate in &candidates {
            if candidate.is_empty() {
                continue;
            }
            let expanded = expand_percent_vars(candidate, |name| std::env::var(name).ok());
            if expanded.contains('/') || expanded.contains('\\') {
                if std::path::Path::new(&expanded).exists() {
                    return Ok(Some(expanded));
                }
            } else if let Some(found) = which_in_path(&expanded) {
                return Ok(Some(found));
            }
        }
        Ok(None)
    })
    .await
}

/// Spawn a headless Chrome for the browser tools (W4): the host prepends a
/// throwaway user-data-dir and binds `--remote-debugging-port=0` — the
/// kernel picks a loopback port, never an external debugging port. The
/// "DevTools listening on ws://127.0.0.1:<port>/" line is parsed off stderr
/// with a 30s deadline (deadline bounds the reads themselves, mirroring
/// readDevToolsPort in src/channels/rasterize/headlessChrome.ts — one-line
/// regex, comment-linked). Returns {port, pid} or null when Chrome exits
/// before reporting; a background task reaps the process and removes the
/// profile dir after exit (Browser.close from the CDP side is the normal
/// teardown path).
#[tauri::command]
pub(crate) async fn launch_chrome(chrome_path: String, args: Vec<String>) -> Result<Option<serde_json::Value>, String> {
    let profile = std::env::temp_dir().join(format!(
        "pure-browser-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&profile).map_err(|e| format!("launch_chrome: mkdir: {}", e))?;
    let mut cmd = silent_child_tokio(TokioCommand::new(&chrome_path));
    cmd.args(&args);
    cmd.arg(format!("--user-data-dir={}", profile.display()));
    // Same PATH injection as execute_command: Finder-launched apps inherit a
    // minimal PATH; Chrome itself is passed as an absolute path but its
    // helpers may want the probed dirs. Windows inherits a full PATH already.
    #[cfg(unix)]
    cmd.env("PATH", probe_path());
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::null());
    cmd.stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("launch_chrome: {}", e))?;
    let pid = child.id().unwrap_or(0);
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "launch_chrome: stderr unavailable".to_string())?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    let mut buffer = String::new();
    let mut chunk = [0u8; 4096];
    let mut port: Option<u32> = None;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, stderr.read(&mut chunk)).await {
            Err(_) => break,          // deadline while a read hung
            Ok(Err(_)) => break,      // stream error
            Ok(Ok(0)) => break,       // EOF — Chrome died before reporting
            Ok(Ok(n)) => {
                buffer.push_str(&String::from_utf8_lossy(&chunk[..n]));
                if let Some(captures) = devtools_port_line().captures(&buffer) {
                    port = captures.get(1).and_then(|m| m.as_str().parse::<u32>().ok());
                    if port.is_some() {
                        break;
                    }
                }
            }
        }
    }

    match port {
        Some(port) => {
            let profile_for_cleanup = profile.clone();
            // Reap + drain in the background: the exit path is CDP
            // Browser.close from the tool layer, not anything here.
            tokio::spawn(async move {
                let mut child = child;
                if let Some(mut stderr) = child.stderr.take() {
                    let mut sink = [0u8; 8192];
                    loop {
                        match stderr.read(&mut sink).await {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {}
                        }
                    }
                }
                let _ = child.wait().await;
                let _ = std::fs::remove_dir_all(&profile_for_cleanup);
            });
            Ok(Some(serde_json::json!({ "port": port, "pid": pid })))
        }
        None => {
            let _ = child.kill().await;
            let _ = std::fs::remove_dir_all(&profile);
            Ok(None)
        }
    }
}

pub(crate) fn sanitize_artifact_segment(seg: &str) -> String {
    seg.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '-' })
        .collect()
}

/// 逐段净化 artifact 相对路径；`.` / `..` 必须丢掉，否则 join 后会逃出
/// ~/.pure/{appmap,cache} 基目录（与 Node 侧 artifactRelativeSegments 同规则）。
pub(crate) fn artifact_path_segments(basename: &str) -> Result<Vec<String>, String> {
    let segments: Vec<String> = basename
        .split(|c| c == '/' || c == '\\')
        .filter(|s| !s.is_empty())
        .map(sanitize_artifact_segment)
        .filter(|s| !s.is_empty() && s != "." && s != "..")
        .collect();
    if segments.is_empty() {
        return Err("save_artifact: basename must not be empty".into());
    }
    Ok(segments)
}

pub(crate) fn decode_artifact_bytes(kind: &str, data_base64: &str) -> Result<Vec<u8>, String> {
    // appmap 允许空内容占位：Java 反编译先要落一个空 .java 路径交给 jadx 覆盖，
    // 若像图片那样拒绝空负载，GUI 会报 could not allocate a probe output path。
    if data_base64.trim().is_empty() && kind == "appmap" {
        return Ok(Vec::new());
    }
    decode_paste_image(data_base64)
}

/// Persist tool artifacts (screenshots) under ~/.pure/cache/<kind>/ — the
/// directory rule mirrors writeArtifact on the CLI side
/// (NodeToolAdapter.writeArtifact).
#[tauri::command]
pub(crate) async fn save_artifact(kind: String, basename: String, data_base64: String) -> Result<String, String> {
    // 'card' = W4-3 呈现逃生舱的 ```html 卡落盘（asset:// iframe 加载的宿主）。
    // 'appmap' = 桌面应用探索产物（~/.pure/appmap/<slug>/...），basename 允许
    // `<slug>/manifest.json` 这种相对嵌套，逐段净化后落盘；与 Node 侧
    // writeArtifact 同规则。
    if kind != "screenshot" && kind != "card" && kind != "appmap" {
        return Err(format!("save_artifact: unsupported kind {}", kind));
    }
    let segments = artifact_path_segments(&basename)?;
    let bytes = decode_artifact_bytes(&kind, &data_base64)?;
    run_blocking(move || {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_else(|_| ".".into());
        let base = if kind == "appmap" {
            PathBuf::from(home).join(".pure").join("appmap")
        } else {
            PathBuf::from(home).join(".pure").join("cache").join(&kind)
        };
        let mut path = base;
        for seg in &segments {
            path.push(seg);
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("save_artifact: mkdir: {}", e))?;
        }
        fs::write(&path, &bytes).map_err(|e| format!("save_artifact: {}", e))?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

#[cfg(test)]
mod save_artifact_tests {
    use super::*;

    #[test]
    fn strips_dot_segments_from_artifact_basename() {
        assert_eq!(artifact_path_segments("../outside.txt").unwrap(), vec!["outside.txt"]);
        assert_eq!(artifact_path_segments("slug/./a/../b.json").unwrap(), vec!["slug", "a", "b.json"]);
        assert_eq!(artifact_path_segments("slug\\a b.json").unwrap(), vec!["slug", "a-b.json"]);
        assert!(artifact_path_segments(".").is_err());
        assert!(artifact_path_segments("../..").is_err());
        assert!(artifact_path_segments("").is_err());
    }

    #[test]
    fn appmap_accepts_empty_placeholder_payload() {
        assert_eq!(decode_artifact_bytes("appmap", "").unwrap(), Vec::<u8>::new());
        assert_eq!(decode_artifact_bytes("appmap", "  \n").unwrap(), Vec::<u8>::new());
        assert_eq!(decode_artifact_bytes("appmap", "AQID").unwrap(), vec![1, 2, 3]);
    }

    #[test]
    fn image_and_card_artifacts_still_reject_empty_payload() {
        assert!(decode_artifact_bytes("screenshot", "").is_err());
        assert!(decode_artifact_bytes("card", "   ").is_err());
    }
}
