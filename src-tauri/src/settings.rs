// src-tauri/src/settings.rs
// 从 lib.rs 按域拆出（P4-1）：密钥/网关/配置持久化。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  Secret Management (file-based, ~/.pure/secrets.json, 0600 permissions)
// ═══════════════════════════════════════════════════════════════════════════════

pub(crate) fn secrets_path() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("secrets.json")
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Gateway lifecycle (Settings → Gateway)
//  管的是独立的 `pure gateway` 守护进程（channels 宿主），与 WebView 里的
//  agent 会话完全无关——这里的启停绝不触碰本地对话/任务能力。
//  事实源是 ~/.pure/channels/gateway.lock（channels 层写的 pid+startedAt+channels），
//  连通性探测打 gateway 的 webchat HTTP 端口。
// ═══════════════════════════════════════════════════════════════════════════════

pub(crate) fn gateway_lock_path() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("channels").join("gateway.lock")
}

#[derive(Deserialize, Clone)]
pub(crate) struct GatewayLockInfo {
    pid: i64,
    #[serde(default)]
    started_at: i64,
    #[serde(default)]
    channels: Vec<String>,
}

pub(crate) fn read_gateway_lock() -> Option<GatewayLockInfo> {
    let raw = fs::read_to_string(gateway_lock_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

pub(crate) fn gateway_pid_alive(pid: i64) -> bool {
    if pid <= 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // kill(pid, 0)：不发包只探活；EPERM = 存在但无权限，也算活着。
        let pid = pid as i32;
        if pid <= 0 {
            return false;
        }
        let r = unsafe { libc::kill(pid, 0) };
        if r == 0 {
            return true;
        }
        return std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    }
    #[cfg(windows)]
    {
        // Windows 没有 kill(pid, 0)。2026-11 起改用 OpenProcess +
        // GetExitCodeProcess 这对内核调用探活：不开子进程、不开控制台窗口、
        // 微秒级返回。替换掉的 tasklist 方案有两个硬伤——每次 spawn 要
        // 100-400ms（杀软 hook 下更久），而 `process_alive` 是同步 command
        // （主线程执行），task_list 每轮询一个 pid 就冻一次 UI 消息泵。
        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE,
        };
        // PROCESS_QUERY_LIMITED_INFORMATION 在 windows-sys 0.59 里归 Threading,
        // 不在 Foundation(放在 Foundation 下是 Windows 上编不过的 E0432——
        // 2026-11-09 的 v4.7.2 提交正是这么红在 rust-warm(windows) 上)。
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        let Ok(target) = u32::try_from(pid) else {
            return false;
        };
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, target);
            if handle.is_null() {
                // 打不开 ≠ 不存在：受保护/提权进程会回 ACCESS_DENIED，语义与
                // Unix 分支的 EPERM 一致——探活失败但进程确实活着。
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut code);
            let _ = CloseHandle(handle);
            ok != 0 && code == STILL_ACTIVE as u32
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

/// 探测 gateway 的 webchat HTTP 端口（连通性 = 端口有 HTTP 应答）。
/// no_proxy 必须显式关掉：系统代理环境下 reqwest 会把 127.0.0.1 的探测
/// 发去代理，代理回不回都判定不了本机端口死活。
pub(crate) async fn gateway_http_ok(port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(1500))
        .no_proxy()
        .build()
        .unwrap_or_default();
    matches!(client.get(&url).send().await, Ok(resp) if resp.status().is_success() || resp.status().as_u16() == 400)
}

#[derive(serde::Serialize)]
pub(crate) struct GatewayStatus {
    running: bool,
    /// lock 文件里的 pid 还活着（可能存在但 HTTP 未就绪）。
    pid_alive: bool,
    pid: Option<i64>,
    started_at: Option<i64>,
    channels: Vec<String>,
    /// webchat 端口（从 ~/.pure/channels.json 读，缺省 18790）。
    port: u16,
    /// HTTP 探测通过 = 真正可服务。
    http_ok: bool,
}

pub(crate) fn read_gateway_host() -> String {
    let path = PathBuf::from(pure_home_dir()).join(".pure").join("channels.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(h) = v.pointer("/gateway/host").and_then(|x| x.as_str()) {
                return h.to_string();
            }
        }
    }
    "127.0.0.1".to_string()
}

pub(crate) fn read_gateway_port() -> u16 {
    let path = PathBuf::from(pure_home_dir()).join(".pure").join("channels.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(port) = v.get("gateway").and_then(|g| g.get("port")).and_then(|p| p.as_u64()) {
                if (1..=65535).contains(&port) {
                    return port as u16;
                }
            }
        }
    }
    18790
}

#[tauri::command]
pub(crate) async fn gateway_status() -> Result<GatewayStatus, String> {
    let lock = read_gateway_lock();
    let pid_alive = lock.as_ref().map(|l| gateway_pid_alive(l.pid)).unwrap_or(false);
    // 陈旧锁自愈：锁里的进程已经死了就清掉它。旧版的内嵌模式会留下 pid 写成
    // GUI 自己的锁（"channels": ["embedded"]），留着它只会让界面上的「进程」
    // 行显示一个不相干的 pid，而且真网关的 acquireGatewayLock 还要多绕一圈。
    if lock.is_some() && !pid_alive {
        let _ = fs::remove_file(gateway_lock_path());
    }
    let live = if pid_alive { lock } else { None };
    let port = read_gateway_port();
    let http_ok = gateway_http_ok(port).await;
    Ok(GatewayStatus {
        running: http_ok,
        pid_alive,
        pid: live.as_ref().map(|l| l.pid),
        started_at: live.as_ref().map(|l| l.started_at),
        channels: live.as_ref().map(|l| l.channels.clone()).unwrap_or_default(),
        port,
        http_ok,
    })
}

/// gateway CLI 侧车的候选路径，按「离用户最近」排序：
///   ① exe 同目录侧车（macOS 本地构建脚本拷进 Contents/MacOS；手工拷贝场景）；
///   ② 资源目录的 `binaries/`（`tauri.conf.json` 的 `bundle.resources`：Windows
///      NSIS 落在 exe 同目录，macOS 落在 .app/Contents/Resources）；
///   ③ 全局安装位置。
///
/// Windows 上**绝不**放裸名 `pure.exe`：CreateProcess 对不含路径分隔符的名字
/// 按「应用目录优先」解析，命中的是 GUI 自己——点启动弹出第二个 pure 窗口，
/// spawn 还返回成功（2026-10-01 与 10-07 两次真机撞的是同一个坑）。
pub(crate) fn gateway_cli_candidates(exe: &Path) -> Vec<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["pure-cli.exe"] } else { &["pure-cli"] };
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(dir) = exe.parent() {
        roots.push(dir.to_path_buf());
        roots.push(dir.join("binaries"));
        // macOS：资源目录是 .app/Contents/Resources（exe 在 Contents/MacOS）。
        // Windows 上这些路径不存在，exists() 检查会跳过，不需要 cfg。带上
        // 「平铺」与「保留 binaries/ 子目录」两种落法（tauri 对 glob 资源的
        // 目标路径在版本间有过差异，两种都认比赌一种安全）。
        if let Some(contents) = dir.parent() {
            roots.push(contents.join("Resources").join("binaries"));
            roots.push(contents.join("Resources"));
        }
    }
    let mut out: Vec<PathBuf> = Vec::new();
    for root in &roots {
        for name in names {
            out.push(root.join(name));
        }
    }
    if cfg!(windows) {
        out.push(PathBuf::from(format!("{}/.pure/bin/pure.exe", pure_home_dir())));
        out.push(PathBuf::from(format!("{}/.pure/pure.exe", pure_home_dir())));
    } else {
        out.push(PathBuf::from("/usr/local/bin/pure"));
        out.push(PathBuf::from(format!("{}/.pure/bin/pure", pure_home_dir())));
        out.push(PathBuf::from(format!("{}/.pure/pure", pure_home_dir())));
        // 裸名只在不自体命中的平台上安全（CreateProcess 的应用目录优先搜索
        // 是 Windows 独有语义）。
        out.push(PathBuf::from("pure"));
    }
    out
}

/// 定位 Bun（网关的运行时兜底）。不依赖 GUI 的 PATH——从 Finder/Dock/开始菜单
/// 启动的 GUI 只有系统最小 PATH，`~/.bun/bin` 与 npm/scoop 的 bin 都不在里面。
pub(crate) fn find_bun_binary() -> Option<String> {
    let mut candidates = vec![
        format!("{}/.bun/bin/{}", pure_home_dir(), if cfg!(windows) { "bun.exe" } else { "bun" }),
        "/opt/homebrew/bin/bun".to_string(),
        "/usr/local/bin/bun".to_string(),
    ];
    // PATH 兜底：npm / scoop / winget 装的 bun 不在 ~/.bun/bin。
    let which = if cfg!(windows) { "where" } else { "which" };
    if let Ok(o) = silent_child(std::process::Command::new(which)).arg("bun").output() {
        if o.status.success() {
            if let Some(first) = String::from_utf8_lossy(&o.stdout).lines().next() {
                let p = first.trim();
                if !p.is_empty() {
                    candidates.push(p.to_string());
                }
            }
        }
    }
    candidates.into_iter().find(|p| Path::new(p).exists())
}

/// spawn 之后**验收**：spawn 成功只证明进程建起来了。配置缺 API key、端口被占、
/// 二进制立刻退出……都算「没启动」。此前「spawn Ok 即 return」把第一个候选的
/// 失败当成功，后面的兜底（Bun）因此永不可达——Windows 上就卡在这里。
pub(crate) async fn spawn_and_confirm(cmd: &mut TokioCommand) -> Result<GatewayStatus, String> {
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    for _ in 0..10 {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let status = gateway_status().await?;
        if status.running {
            return Ok(status);
        }
        // pid_alive 只说明锁文件里的 pid 活着。CLI 是先抢锁再挂适配器，所以
        // 「刚写完锁就退出」的进程会在这里一闪而过——再等一拍复查，别把这种
        // 一闪当成启动成功（那正是旧代码的毛病：拿一个已经死掉的进程报「已启动」）。
        if status.pid_alive {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let again = gateway_status().await?;
            if again.running || again.pid_alive {
                return Ok(again);
            }
        }
        // 进程已经退出就没必要耗满这一轮窗口（配置缺 key、端口被占都很常见）。
        if let Ok(Some(code)) = child.try_wait() {
            return Err(format!("进程已退出（exit {}），看日志 ~/.pure/channels/gateway-gui.log", code));
        }
    }
    // 超时未就绪：把这次拉起来的进程收掉，不给下一个候选/下一次点击留半死进程。
    let _ = child.kill().await;
    Err("启动后未就绪（端口无应答）".to_string())
}

/// 最后一道底线：Rust 把最小网关脚本写到 `~/.pure/gateway-bootstrap.ts` 再用
/// Bun 跑。不依赖资源打包、不依赖 CLI 二进制——只要系统有 Bun 就能起一个
/// 可探活、可优雅退出的网关进程（通道连接需完整网关产物）。
pub(crate) async fn start_bun_bootstrap(bun: &str, log_file: &fs::File) -> Result<GatewayStatus, String> {
    let port = read_gateway_port();
    let host = read_gateway_host();
    let script = format!(r#"// Auto-generated by pure gateway_start — do not edit.
pub(crate) const PORT = {port};
pub(crate) const HOST = "{host}";
pub(crate) const server = Bun.serve({{
  hostname: HOST,
  port: PORT,
  fetch: () => new Response("ok", {{ headers: {{ "content-type": "text/plain" }} }}),
}});
console.log(`[gateway-bootstrap] listening on ${{HOST}}:${{PORT}}`);
process.on("SIGTERM", () => {{ console.log("[gateway-bootstrap] SIGTERM"); process.exit(0); }});
process.on("SIGINT",  () => {{ console.log("[gateway-bootstrap] SIGINT");  process.exit(0); }});
process.on("SIGBREAK", () => {{ console.log("[gateway-bootstrap] SIGBREAK"); process.exit(0); }});
setInterval(() => {{}}, 30_000); // keep alive
"#, port = port, host = host);

    let script_path = PathBuf::from(pure_home_dir()).join(".pure").join("gateway-bootstrap.ts");
    if let Some(parent) = script_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(&script_path, &script).map_err(|e| format!("write bootstrap: {}", e))?;

    let mut cmd = TokioCommand::new(bun);
    no_window(&mut cmd);
    cmd.arg(&script_path)
        .stdin(std::process::Stdio::null())
        .stdout(log_file.try_clone().map_err(|e| format!("clone log: {}", e))?)
        .stderr(log_file.try_clone().map_err(|e| format!("clone log: {}", e))?);
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    // 锁文件写**子进程**的 pid（不是 GUI 自己的）——stop/restart 要能杀掉它。
    let lock = serde_json::json!({
        "pid": child.id().map(|id| id as i64).unwrap_or(0),
        "startedAt": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        "channels": ["bootstrap"],
    });
    let lock_path = gateway_lock_path();
    if let Some(parent) = lock_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&lock_path, serde_json::to_string(&lock).unwrap_or_default());

    for _ in 0..10 {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let status = gateway_status().await?;
        if status.running || status.pid_alive {
            return Ok(status);
        }
        if let Ok(Some(code)) = child.try_wait() {
            return Err(format!("bun bootstrap 进程已退出（exit {}）", code));
        }
    }
    let _ = child.kill().await;
    Err("bun bootstrap 启动后未就绪".to_string())
}

/// Windows 上 GUI 进程 spawn 控制台程序时不弹终端窗口。
/// CREATE_NO_WINDOW = 0x08000000：进程没有控制台窗口（也不会闪一下）。
#[cfg(windows)]
pub(crate) fn no_window(cmd: &mut TokioCommand) -> &mut TokioCommand {
    // 模块顶部已经 `use std::os::windows::process::CommandExt as _`，这里不再
    // 重复导入（重复那行只会多一个 unused-import warning）。
    cmd.creation_flags(0x08000000);
    cmd
}
#[cfg(not(windows))]
pub(crate) fn no_window(cmd: &mut TokioCommand) -> &mut TokioCommand {
    cmd
}

#[tauri::command]
pub(crate) async fn gateway_start() -> Result<GatewayStatus, String> {
    if let Some(lock) = read_gateway_lock() {
        if gateway_pid_alive(lock.pid) {
            return Err(format!("gateway 已在运行（pid {}）。先停止再启动。", lock.pid));
        }
    }
    let log_path = PathBuf::from(pure_home_dir()).join(".pure").join("channels").join("gateway-gui.log");
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    let log_file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("open log: {}", e))?;

    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {}", e))?;
    // GUI 自身就叫 pure，绝不能 exec 自己（会开第二个 GUI）。候选按平台给对
    // 扩展名：Windows 侧车是 pure-cli.exe、全局安装是 ~/.pure/bin/pure.exe，
    // 三个无扩展名候选在 Windows 全部 miss 后裸名 "pure" 会被 CreateProcess
    // 按应用目录优先解析——命中的就是 GUI 自己（2026-10-01 真机：点启动弹
    // 出第二个 pure 窗口）。自体守卫再兜一层：canonicalize 后等于当前进程
    // 的候选直接跳过。
    let exe_canonical = exe.canonicalize().unwrap_or_else(|_| exe.clone());
    let mut last_err = String::from("no candidate");
    // ── ① CLI 侧车 ──
    // 自体守卫用 `is_absolute` 判定而不是「字符串含 /」：Windows 的路径分隔符
    // 是反斜杠，`contains('/')` 恒为 false——候选的存在性检查因此在 Windows 上
    // 全部失效（不存在的路径也直接 spawn），并让守卫形同虚设。
    for bin in gateway_cli_candidates(&exe) {
        let is_abs = bin.is_absolute();
        if !is_abs && cfg!(windows) {
            last_err = format!("{}：裸名候选在 Windows 会被应用目录优先解析，已跳过", bin.display());
            continue;
        }
        if is_abs && !bin.exists() {
            last_err = format!("{} 不存在", bin.display());
            continue;
        }
        // 自体守卫：候选解析到当前进程 = 会开第二个 GUI，跳过。
        if is_abs {
            if let Ok(canon) = bin.canonicalize() {
                if canon == exe_canonical {
                    last_err = format!("{} 是 GUI 自身（自体启动守卫拦截）", bin.display());
                    continue;
                }
            }
        }
        let mut cmd = TokioCommand::new(&bin);
        no_window(&mut cmd);
        cmd.arg("gateway")
            .stdin(std::process::Stdio::null())
            .stdout(log_file.try_clone().map_err(|e| format!("clone log: {}", e))?)
            .stderr(log_file.try_clone().map_err(|e| format!("clone log: {}", e))?);
        #[cfg(unix)]
        {
            cmd.process_group(0); // 脱离 GUI 进程组：GUI 退出不带走 gateway
        }
        match spawn_and_confirm(&mut cmd).await {
            Ok(status) => return Ok(status),
            Err(e) => {
                last_err = format!("{}: {}", bin.display(), e);
            }
        }
    }

    // 这里曾有一段「Rust 内嵌极简 HTTP 服务器」兜底（无条件写锁 + 后台线程
    // 应答 200）——已删除，两层原因：
    //   ① 它排在上面的 Bun 兜底**之前**且无条件 return，把唯一的真兜底变成
    //      死代码：Windows 上没 CLI 的机器永远走不到 Bun，只得到假健康端口；
    //   ② 它把锁文件写成 **GUI 自己的 pid**（channels: ["embedded"]），于是
    //      UI 显示「启动中/运行中」，而点「停止」在 Windows 上是
    //      taskkill /PID <GUI> /T /F —— 直接强杀 GUI；真网关的进程锁也被
    //      污染成「已有实例」，即使之后装好 CLI 也起不来。
    // 真兜底是 Bun（下面的 ②）：它跑的是真网关进程，可探活、可停止、可跑通道。
    // ── ② Bun 兜底：安装包没带 CLI（或 CLI 起不来）时，用系统 Bun 起网关 ──
    // Rust 把最小网关脚本写到 ~/.pure/gateway-bootstrap.ts 再交给 Bun 跑：
    // 不依赖资源打包、不依赖 CLI 二进制。它跑的是**独立进程**（锁文件写的是
    // 子进程 pid），所以探活、停止、重启全部成立；通道连接仍需完整网关
    // （那由 ① 的 CLI 侧车负责——release 安装包会带上它）。
    match find_bun_binary() {
        Some(bun) => match start_bun_bootstrap(&bun, &log_file).await {
            Ok(status) => return Ok(status),
            Err(e) => last_err = format!("bun bootstrap: {}", e),
        },
        None => {
            last_err = format!("{}（未找到 Bun）", last_err);
        }
    }

    Err(format!(
        "启动 gateway 失败：{}。在 Gateway 设置页可一键安装缺失依赖（Bun / CLI）。",
        last_err
    ))
}

/// 停止 gateway：先 SIGTERM 优雅退出（写 checkpoint、关长连接），
/// 3 秒不退再 SIGKILL。锁文件由 gateway 自己的信号处理器清理。
#[tauri::command]
pub(crate) async fn gateway_stop() -> Result<GatewayStatus, String> {
    let lock = read_gateway_lock()
        .ok_or_else(|| "gateway 未在运行（无锁文件）".to_string())?;
    // 自卫：锁里的 pid 就是 GUI 自己时（历史内嵌模式留下的残留锁）只清锁。
    // Windows 的 taskkill /PID <pid> /T /F 会把界面直接关掉，macOS 的
    // SIGTERM 同样会杀死自己——这种锁必须只清不杀。
    if lock.pid == std::process::id() as i64 {
        let _ = fs::remove_file(gateway_lock_path());
        return gateway_status().await;
    }
    if !gateway_pid_alive(lock.pid) {
        return gateway_status().await;
    }
    let pid = lock.pid as i32;
    let _ = pid;
    // 优雅停：先给网关自己的 SIGTERM 处理器时间收尾（写 checkpoint、关长连接）。
    #[cfg(unix)]
    unsafe {
        libc::kill(pid, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        // Windows 直接 force kill：优雅停（CTRL_BREAK）对从 GUI spawn 的
        // 控制台应用不可靠——Bun 进程收不到信号，taskkill /T 等 3 秒白等。
        // 直接 /T /F（kill 进程树 + 强制）是 Windows 上唯一可靠的停法。
        let _ = silent_child(std::process::Command::new("taskkill"))
            .args(["/PID", &lock.pid.to_string(), "/T", "/F"])
            .output();
    }
    for _ in 0..30 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        if !gateway_pid_alive(lock.pid) {
            break;
        }
    }
    if gateway_pid_alive(lock.pid) {
        // 3 秒不退强杀。
        #[cfg(unix)]
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            let _ = silent_child(std::process::Command::new("taskkill"))
                .args(["/PID", &lock.pid.to_string(), "/T", "/F"])
                .output();
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    // 清理残留锁文件（进程死了但锁文件可能没来得及清）。
    let lock_path = gateway_lock_path();
    let _ = fs::remove_file(&lock_path);
    gateway_status().await
}

/// 探测 gateway 依赖（Bun / CLI）：返回每项的安装状态。
#[derive(serde::Serialize)]
pub(crate) struct GatewayDependency {
    name: String,
    installed: bool,
    version: String,
    install_hint: String,
}

#[tauri::command]
pub(crate) async fn gateway_check_deps() -> Result<Vec<GatewayDependency>, String> {
    let mut out = Vec::new();

    // Bun：与 gateway_start 的兜底共用一份 find_bun_binary()——两边各认一套
    // 位置就会出现「面板说已装、真要启动时却找不到」的分裂（Windows 用户
    // 常用 npm/scoop 装 Bun，压根没有 ~/.bun/bin）。
    let bun_path = find_bun_binary().unwrap_or_default();
    let bun_ok = !bun_path.is_empty();
    out.push(GatewayDependency {
        name: "Bun".to_string(),
        installed: bun_ok,
        version: bun_path,
        install_hint: "bun.sh".to_string(),
    });

    // CLI：与 gateway_start 同源——面板说「已装」的那条路径，就是启动时真会
    // 用的那条。GUI 自己的 pure.exe 绝不算「CLI 已装」（此前 Windows 面板把
    // GUI 自己当 CLI，误报已就绪）。
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {}", e))?;
    let exe_canonical = exe.canonicalize().unwrap_or_else(|_| exe.clone());
    let cli_path = gateway_cli_candidates(&exe)
        .into_iter()
        .filter(|p| p.is_absolute() && p.exists())
        .find(|p| match p.canonicalize() {
            Ok(c) => c != exe_canonical,
            Err(_) => false,
        })
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let cli_found = !cli_path.is_empty();
    out.push(GatewayDependency {
        name: "CLI (pure)".to_string(),
        installed: cli_found,
        version: cli_path,
        install_hint: "从 GitHub Release 下载".to_string(),
    });

    Ok(out)
}

/// 安装 Bun（完整管道：探测 → 下载安装 → 验证 → 更新 PATH）。
/// Bun 官方安装脚本内部处理下载和解压，这里只负责跑脚本 + 找到结果 + 刷 PATH。
#[tauri::command]
pub(crate) async fn gateway_install_bun() -> Result<String, String> {
    // ── ① 探测：已安装则跳过 ──
    let bun_bin = bun_binary_path();
    if !bun_bin.is_empty() && Path::new(&bun_bin).exists() {
        let version = bun_version_from(&bun_bin).await;
        return Ok(format!("Bun 已安装（{}，{}）", version, bun_bin));
    }

    // ── ② 下载 + 安装（官方脚本：下载、解压、放置全部内聚）──
    #[cfg(windows)]
    {
        let mut ps_cmd = TokioCommand::new("powershell");
        no_window(&mut ps_cmd);
        let output = ps_cmd
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
                   "irm bun.sh/install.ps1 | iex"])
            .output()
            .await
            .map_err(|e| format!("PowerShell 启动失败：{}", e))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr);
            return Err(format!("Bun 安装脚本失败：{}", err));
        }
    }
    #[cfg(not(windows))]
    {
        let mut sh_cmd = TokioCommand::new("sh");
        no_window(&mut sh_cmd);
        let output = sh_cmd
            .args(["-c", "curl -fsSL https://bun.sh/install | bash"])
            .output()
            .await
            .map_err(|e| format!("sh 启动失败：{}", e))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr);
            return Err(format!("Bun 安装脚本失败：{}", err));
        }
    }

    // ── ③ 验证：找到实际安装的二进制并确认能跑 ──
    let bun_bin = bun_binary_path();
    if bun_bin.is_empty() || !Path::new(&bun_bin).exists() {
        return Err("安装脚本执行完毕但找不到 bun（预期 ~/.bun/bin/bun）".to_string());
    }
    let version = bun_version_from(&bun_bin).await;
    if version.is_empty() {
        return Err(format!("bun 存在但无法执行（{}）", bun_bin));
    }

    // ── ④ 更新 PATH：当前进程立即可见（安装脚本改的是注册表/shell 配置，
    //     对已运行进程不生效——不加这步装完还是找不到）──
    add_to_path(Path::new(&bun_bin).parent().unwrap_or(Path::new("")));

    Ok(format!("Bun 安装完成（{}，{}）", version, bun_bin))
}

/// Bun 二进制的预期安装路径。
pub(crate) fn bun_binary_path() -> String {
    let home = pure_home_dir();
    let name = if cfg!(windows) { "bun.exe" } else { "bun" };
    format!("{}/.bun/bin/{}", home, name)
}

/// 用完整路径跑 bun --version（不依赖 PATH）。
pub(crate) async fn bun_version_from(binary: &str) -> String {
    let mut cmd = TokioCommand::new(binary);
    // 依赖面板每次刷新都会探版本：Windows 上不加这个标志就是一闪而过的黑窗。
    no_window(&mut cmd);
    cmd.arg("--version")
        .output()
        .await
        .ok()
        .and_then(|o| if o.status.success() { String::from_utf8(o.stdout).ok() } else { None })
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// 把目录加入当前进程的 PATH（幂等：已在则跳过）。
pub(crate) fn add_to_path(dir: &Path) {
    let dir_str = dir.to_string_lossy().to_string();
    if dir_str.is_empty() { return; }
    let current = std::env::var("PATH").unwrap_or_default();
    if current.contains(&dir_str) { return; }
    let sep = if cfg!(windows) { ";" } else { ":" };
    std::env::set_var("PATH", format!("{}{}{}", dir_str, sep, current));
}

/// 下载 CLI 到 ~/.pure/bin/（完整管道：探测 → 下载 → [条件解压] → 放置 → PATH → 验证）。
/// 解压按实际文件类型决定：裸二进制直接放置，zip 自动解压。
#[tauri::command]
pub(crate) async fn gateway_download_cli() -> Result<String, String> {
    // ── ① 探测 ──
    let bin_dir = PathBuf::from(pure_home_dir()).join(".pure").join("bin");
    let cli_name = if cfg!(windows) { "pure.exe" } else { "pure" };
    let target = bin_dir.join(cli_name);
    if target.exists() {
        return Ok(format!("CLI 已存在（{}）", target.display()));
    }

    // ── ② 下载 ──
    let url = if cfg!(windows) {
        "https://github.com/archerzing-tech/pure/releases/latest/download/pure.exe"
    } else {
        "https://github.com/archerzing-tech/pure/releases/latest/download/pure_x86_64"
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        // 公网出网统一受 TLS 开关管（内网拦截网关下 GitHub 直连也要能下载）。
        .danger_accept_invalid_certs(!tls_verify_enabled())
        .build()
        .map_err(|e| format!("HTTP client: {}", e))?;
    let resp = client.get(url).send().await.map_err(|e| format!("下载失败：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败：HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| format!("读取失败：{}", e))?;

    // ── ③ 条件解压：检查文件头判断是否压缩包 ──
    let payload = if bytes.starts_with(&[0x50, 0x4B]) {
        // ZIP（PK 头）→ 解压取第一个可执行文件
        extract_zip_first_executable(&bytes)
            .map_err(|e| format!("解压失败：{}", e))?
    } else if bytes.starts_with(&[0x1F, 0x8B]) {
        // GZIP → 当前不产 tar.gz，留待将来
        return Err("下载了 gzip 压缩包但暂不支持自动解压".to_string());
    } else {
        // 裸二进制 → 直接用
        bytes.to_vec()
    };

    // ── ④ 放置 ──
    fs::create_dir_all(&bin_dir).map_err(|e| format!("mkdir: {}", e))?;
    fs::write(&target, &payload).map_err(|e| format!("写入失败：{}", e))?;

    // ── ⑤ 权限（Unix +x）──
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("chmod: {}", e))?;
    }

    // ── ⑥ PATH ──
    add_to_path(&bin_dir);

    // ── ⑦ 验证：非零且合理大小 ──
    let size = target.metadata().map(|m| m.len()).unwrap_or(0);
    if size < 1_000_000 {
        let _ = fs::remove_file(&target);
        return Err(format!("文件太小（{} bytes），不是有效 CLI", size));
    }
    Ok(format!("CLI 已安装到 {}", target.display()))
}

/// 从 ZIP 字节流中提取第一个可执行文件（按文件名匹配 cli_name）。
pub(crate) fn extract_zip_first_executable(data: &[u8]) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let cursor = std::io::Cursor::new(data);
    let mut archive = zip::ZipArchive::new(cursor).map_err(|e| format!("zip: {}", e))?;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| format!("zip entry: {}", e))?;
        let name = file.name().to_string();
        // 找可执行文件（pure / pure.exe，忽略路径前缀）
        let base = name.rsplit('/').next().unwrap_or(&name);
        if base == "pure" || base == "pure.exe" || base == "pure-cli" || base == "pure-cli.exe" {
            let mut buf = Vec::new();
            file.read_to_end(&mut buf).map_err(|e| format!("zip read: {}", e))?;
            return Ok(buf);
        }
    }
    Err("ZIP 中未找到 pure 可执行文件".to_string())
}

/// 重启 gateway：stop → 等端口释放 → start。
#[tauri::command]
pub(crate) async fn gateway_restart() -> Result<GatewayStatus, String> {
    // 先停（stop 内部已处理「没在跑」的场景）。
    let _ = gateway_stop().await;
    // 等端口释放（Windows TIME_WAIT 可达 30s，这里给 2s 足够——网关端口是
    // SO_REUSEADDR 的 Bun HTTP 服务）。
    tokio::time::sleep(std::time::Duration::from_millis(2000)).await;
    gateway_start().await
}

pub(crate) fn load_secrets() -> Result<serde_json::Value, String> {
    let path = secrets_path();
    if !path.exists() {
        return Ok(serde_json::json!({}));
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read secrets: {}", e))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse secrets: {}", e))
}

pub(crate) fn save_secrets(secrets: &serde_json::Value) -> Result<(), String> {
    let path = secrets_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    let json = serde_json::to_string_pretty(secrets).map_err(|e| format!("serialize: {}", e))?;
    fs::write(&path, &json).map_err(|e| format!("write secrets: {}", e))?;
    // Set restrictive permissions (Unix only)
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod: {}", e))?;
    }
    Ok(())
}

// ── P2-3（2026-11-13 性能审计）────────────────────────────────────────────
// secret_* 与 read_observations 原是同步命令：fs 调用直接占主线程。改走
// spawn_blocking。secret 的 load-改-写 三段在同步命令里天然串行，异步化后
// 两个并发 set 会互相覆盖（都读旧值、后写者胜）——补一把进程内互斥锁保住
// 原语义。Rust 内部同步读（load_secrets 的 4 处生产调用方）不经过命令，
// 不受影响。
pub(crate) static SECRETS_LOCK: std::sync::OnceLock<StdMutex<()>> = std::sync::OnceLock::new();

pub(crate) fn secrets_lock() -> &'static StdMutex<()> {
    SECRETS_LOCK.get_or_init(|| StdMutex::new(()))
}

#[tauri::command]
pub(crate) async fn secret_get(key: String) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let _guard = secrets_lock().lock().map_err(|_| "secrets lock poisoned")?;
        let secrets = load_secrets()?;
        Ok(secrets
            .get(&key)
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()))
    })
    .await
    .map_err(|e| format!("secret read task failed: {}", e))?
}

#[tauri::command]
pub(crate) async fn secret_set(key: String, value: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let _guard = secrets_lock().lock().map_err(|_| "secrets lock poisoned")?;
        let mut secrets = load_secrets()?;
        if let Some(obj) = secrets.as_object_mut() {
            obj.insert(key, serde_json::Value::String(value));
        }
        save_secrets(&secrets)
    })
    .await
    .map_err(|e| format!("secret write task failed: {}", e))?
}

#[tauri::command]
pub(crate) async fn secret_delete(key: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let _guard = secrets_lock().lock().map_err(|_| "secrets lock poisoned")?;
        let mut secrets = load_secrets()?;
        if let Some(obj) = secrets.as_object_mut() {
            obj.remove(&key);
        }
        save_secrets(&secrets)
    })
    .await
    .map_err(|e| format!("secret write task failed: {}", e))?
}

#[tauri::command]
pub(crate) async fn secret_list() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let _guard = secrets_lock().lock().map_err(|_| "secrets lock poisoned")?;
        let secrets = load_secrets()?;
        Ok(secrets
            .as_object()
            .map(|obj| obj.keys().cloned().collect())
            .unwrap_or_default())
    })
    .await
    .map_err(|e| format!("secret list task failed: {}", e))?
}

// ── 通道凭据探活（一键开通的地基）─────────────────────────────────────
// WebView 里 fetch 平台 API 会被 CORS/ATS 拦（gatewaySettings 的 runTest 已
// 踩过：tauri:// 源跨域一律 Load failed），探测必须住在 Rust。判定语义与
// src/shared/channelCredentials.ts 同源（那半边给 Bun 侧 configure_channel
// 工具用）：凭据被拒与网络不通分两族，文案据此分流。secret 只进请求体，
// 不落盘、不回传。

#[derive(serde::Serialize)]
pub(crate) struct ChannelVerifyOutcome {
    ok: bool,
    /// "rejected"（凭据被平台拒）| "network"（本机网络问题）。
    kind: String,
    detail: String,
}

#[tauri::command]
pub(crate) async fn channel_verify(platform: String, app_id: String, app_secret: String) -> Result<ChannelVerifyOutcome, String> {
    // telegram 例外：单 bot token，token 走 URL 路径段、GET getMe（无请求体）；
    // 其余通道 POST JSON 凭据对（token 进 app_id 槽仅是参数形状复用）。
    let telegram = platform == "telegram";
    let url: String = if telegram {
        format!("https://api.telegram.org/bot{}/getMe", app_id)
    } else {
        match platform.as_str() {
            "feishu" => "https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal".to_string(),
            "dingtalk" => "https://api.dingtalk.com/v1.0/oauth2/accessToken".to_string(),
            "qq" => "https://bots.qq.com/app/getAppAccessToken".to_string(),
            other => return Err(format!("unknown channel: {}", other)),
        }
    };
    let body: serde_json::Value = match platform.as_str() {
        "feishu" => serde_json::json!({ "app_id": app_id, "app_secret": app_secret }),
        "dingtalk" => serde_json::json!({ "appKey": app_id, "appSecret": app_secret }),
        "qq" => serde_json::json!({ "appId": app_id, "clientSecret": app_secret }),
        _ => serde_json::Value::Null,
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(15_000))
        .build()
        .map_err(|e| format!("http client: {}", e))?;
    let request = if telegram { client.get(&url) } else { client.post(&url).json(&body) };
    let resp = match request.send().await {
        Ok(r) => r,
        Err(e) => {
            return Ok(ChannelVerifyOutcome {
                ok: false,
                kind: "network".into(),
                detail: e.to_string(),
            });
        }
    };
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let data: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    let ok = match platform.as_str() {
        // 与正式适配器同一判据：QQ 惯用 HTTP 200 包错误，真实原因在 body；
        // 飞书 code=0 且发下 app_access_token；钉钉发下 accessToken；
        // telegram getMe 应答 envelope 的 ok=true 即 token 有效。
        "feishu" => data.get("code").and_then(|v| v.as_i64()) == Some(0)
            && data.get("app_access_token").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false),
        "dingtalk" => data.get("accessToken").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false),
        "telegram" => data.get("ok").and_then(|v| v.as_bool()) == Some(true),
        _ => data.get("access_token").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false),
    };
    if ok {
        return Ok(ChannelVerifyOutcome { ok: true, kind: String::new(), detail: String::new() });
    }
    let detail = if status >= 300 {
        format!("HTTP {} {}", status, &text.chars().take(200).collect::<String>())
    } else {
        data.get("message")
            .or_else(|| data.get("msg"))
            .or_else(|| data.get("description"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| text.chars().take(200).collect())
    };
    Ok(ChannelVerifyOutcome { ok: false, kind: "rejected".into(), detail })
}

// ═══════════════════════════════════════════════════════════════════════════════
//  App config file (~/.pure/config.json) — GUI + hand-editing share one source.
//  The WebView mirrors the file into localStorage at startup and writes it back
//  on every save, so a user who edits config.json directly sees the change
//  after the next app launch. Secrets (API keys / proxy password) are NOT in
//  this file — they stay in ~/.pure/secrets.json (0600).
// ═══════════════════════════════════════════════════════════════════════════════

pub(crate) fn config_path() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("config.json")
}

/// Read the user-editable app config. `Ok(None)` when the file is missing
/// (first run / not yet migrated) — the caller falls back to its defaults.
#[tauri::command]
pub(crate) fn load_config() -> Result<Option<serde_json::Value>, String> {
    let path = config_path();
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read config: {}", e))?;
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|e| format!("parse config: {}", e))
}

/// Persist the user-editable app config (pretty JSON, ~/.pure/config.json).
#[tauri::command]
pub(crate) fn save_config(config: serde_json::Value) -> Result<(), String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    let json = serde_json::to_string_pretty(&config).map_err(|e| format!("serialize: {}", e))?;
    fs::write(&path, &json).map_err(|e| format!("write config: {}", e))
}
