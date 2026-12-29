// src-tauri/src/system_info.rs
// 从 lib.rs 按域拆出（P4-1）：系统代理/位置/权限/sys_info。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

/// PURE_* 进程环境变量（GUI 开关通道）：Tauri WebView 没有 Node 的 process.env，
/// 前端启动时先经该命令取回再加载主模块，PURE_DESKTOP_APP_TOOLKIT /
/// PURE_RICH_PRESENTATION / PURE_ENV_* / PURE_WORK_CONTEXT_BUDGET_TOKENS 等开关
/// 才能在 GUI 里同样生效。只透传 PURE_ 前缀，不把其他环境变量暴露给页面。
#[tauri::command]
pub(crate) fn pure_env_flags() -> HashMap<String, String> {
    std::env::vars()
        .filter(|(key, _)| key.starts_with("PURE_"))
        .collect()
}

// ═══════════════════════════════════════════════════════════════════════════════
//  System Info
// ═══════════════════════════════════════════════════════════════════════════════

/// IP-based city geolocation for the Environment section of Settings. No API
/// key, no system permission, city-level accuracy — good enough as the
/// location baseline for tasks like trip planning ("from where I am").
///
/// Backends are probed IN ORDER and the first with a usable city wins, the
/// same degrade-instead-of-fail pattern as web_search: ipapi.co (which returns
/// Chinese names via ?lang=zh) is Cloudflare-gated from many networks, so it
/// is deliberately NOT first. Order: ipwho.is (HTTPS, no key, no challenge) →
/// ipinfo.io (HTTPS fallback) → ip-api.com (Chinese names; HTTP only, so the
/// browser dev fallback skips it).
/// Flatten a reqwest error's cause chain into one readable line. The Display
/// of a request error is just "error sending request for url (…)" — the real
/// reason (connection refused, DNS failure, timeout) lives in the source
/// chain, so surface it instead of leaving the user guessing.
pub(crate) fn reqwest_error_detail(err: &reqwest::Error) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(cause) = current {
        let msg = cause.to_string();
        if !msg.is_empty() && parts.last() != Some(&msg) {
            parts.push(msg);
        }
        current = cause.source();
    }
    parts.join(": ")
}

/// Probe endpoint used to verify a proxy forwards requests. Baidu is chosen
/// because it is reachable from mainland China (google.com/generate_204 is
/// not), so the connectivity test stays meaningful for users on a China
/// network and for proxies that only route domestic traffic.
pub(crate) const PROXY_PROBE_URL: &str = "https://www.baidu.com/";

/// Default connectivity-test endpoints for 测试连接, in probe order. The WebView
/// sends the user-edited list (Settings → 网络代理), so this is only the
/// fallback when the passed list is empty (defensive — the UI blocks this).
pub(crate) const DEFAULT_PROXY_PROBES: &[&str] = &[
    PROXY_PROBE_URL,
    "https://api.deepseek.com",
    "https://ipwho.is/",
];

/// Connectivity check for the proxy config (Settings → 网络代理 → 测试连接).
/// Builds the exact client the LLM / tool paths use and probes the configured
/// endpoints through it — a malformed URL (bad scheme) or a dead proxy is
/// caught HERE instead of silently failing every subsequent request. Returns
/// the first reachable endpoint + latency, or the aggregated failure reasons.
#[tauri::command]
pub(crate) async fn test_proxy(proxy_url: String, probe_urls: Vec<String>) -> Result<String, String> {
    let client = match build_http_client(std::time::Duration::from_secs(6), Some(&proxy_url)) {
        Ok(c) => c,
        Err(e) => return Err(format!("proxy config invalid: {}", e)),
    };
    let mut probes: Vec<String> = probe_urls
        .iter()
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
        .collect();
    if probes.is_empty() {
        probes = DEFAULT_PROXY_PROBES.iter().map(|s| s.to_string()).collect();
    }
    let mut failed: Vec<String> = Vec::new();
    for url in &probes {
        let start = Instant::now();
        let status = match client.get(url.as_str()).header("User-Agent", BROWSER_UA).send().await {
            Ok(r) => r.status(),
            Err(e) => {
                failed.push(format!("{url}: {}", reqwest_error_detail(&e)));
                continue;
            }
        };
        if status.is_success() || status == reqwest::StatusCode::NO_CONTENT {
            return Ok(format!("{url} ({}ms)", start.elapsed().as_millis()));
        }
        failed.push(format!("{url}: HTTP {status}"));
    }
    Err(format!("all probes failed through the proxy: {}", failed.join(" | ")))
}

/// GitHub 加速节点测速（Settings → General → GitHub 加速 → 测速）。
///
/// 所有节点 + 直连并发 HEAD 同一个固定 release 资产。判据刻意宽松：拿到任何
/// HTTP 应答（含 401/403/429/405）就算链路可达——测的是连通性与延迟，不是
/// 鉴权；只有连接失败 / 超时才判不可达。本命令不下载也不校验资产字节：
/// 「镜像活着但吐的内容不对」得由下载侧的内容校验回答，测速只回答哪条路通。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubMirrorProbe {
    prefix: String,
    ok: bool,
    status: Option<u16>,
    latency_ms: u64,
    error: Option<String>,
}

#[tauri::command]
pub(crate) async fn github_mirror_probe(
    prefixes: Vec<String>,
    probe_url: String,
    proxy_url: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<Vec<GithubMirrorProbe>, String> {
    let target = probe_url.trim().to_string();
    if target.is_empty() {
        return Err("github_mirror_probe: probe_url is empty".to_string());
    }
    let timeout =
        std::time::Duration::from_millis(timeout_ms.unwrap_or(8000).clamp(1000, 20_000));
    let proxied_client = build_http_client(timeout, proxy_url.as_deref())?;
    // 「直连」行必须真直连：配了应用代理时，若直连行也走代理 client，
    // 代理到镜像域不通会整版「不可达」，直连的真实可达性被掩盖。
    let direct_client = build_http_client(timeout, None)?;
    let probes = prefixes.into_iter().map(|prefix| {
        let client = if prefix.is_empty() { direct_client.clone() } else { proxied_client.clone() };
        let target = target.clone();
        async move {
            let url = if prefix.is_empty() {
                target.clone()
            } else {
                format!("{}/{}", prefix.trim_end_matches('/'), target)
            };
            let started = Instant::now();
            match client
                .head(&url)
                .header("User-Agent", BROWSER_UA)
                .send()
                .await
            {
                Ok(resp) => GithubMirrorProbe {
                    prefix,
                    ok: true,
                    status: Some(resp.status().as_u16()),
                    latency_ms: started.elapsed().as_millis() as u64,
                    error: None,
                },
                Err(e) => GithubMirrorProbe {
                    prefix,
                    ok: false,
                    status: None,
                    latency_ms: started.elapsed().as_millis() as u64,
                    error: Some(reqwest_error_detail(&e)),
                },
            }
        }
    });
    Ok(futures_util::future::join_all(probes).await)
}

// ── System proxy detection (Settings → 网络代理 → 读取系统代理) ──
// Reads the OS-level proxy (macOS scutil / Windows reg) or the standard proxy
// environment variables, then maps the result onto the settings form's
// scheme/host/port triple so the user never has to hand-type the address when
// Clash / a VPN / a corporate proxy is already active. `source` is a stable
// code (`macos` | `windows` | `env`) the UI localizes; `detail` carries the
// env-var name when the value came from the environment.

#[derive(serde::Serialize)]
pub(crate) struct DetectedProxy {
    scheme: String,
    host: String,
    port: String,
    source: String,
    detail: String,
}

/// Split a proxy URL into the form's (scheme, host, port) fields. Accepts the
/// full `scheme://host:port` form and the scheme-less `host:port` shorthand
/// (assumed http), and recovers a scheme-default port that URL normalization
/// drops (https:443). Returns None for unsupported schemes or an empty host.
pub(crate) fn split_proxy_url(url: &str) -> Option<(String, String, String)> {
    let raw = url.trim();
    if raw.is_empty() {
        return None;
    }
    let candidate = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let parsed = reqwest::Url::parse(&candidate).ok()?;
    let scheme = match parsed.scheme() {
        "http" => "http://",
        "https" => "https://",
        "socks5" => "socks5://",
        "socks5h" => "socks5h://",
        "socks" | "socks4" => "socks5://",
        _ => return None,
    };
    let host = parsed.host_str()?.to_string();
    if host.is_empty() {
        return None;
    }
    let mut port = parsed.port().map(|p| p.to_string()).unwrap_or_default();
    if port.is_empty() {
        // URL normalization drops a scheme-default port; recover it from the
        // raw authority (the last colon of the userinfo-less authority).
        let authority = candidate
            .split("://")
            .nth(1)
            .unwrap_or(&candidate)
            .split(|c: char| matches!(c, '/' | '?' | '#'))
            .next()
            .unwrap_or("");
        if let Some(idx) = authority.rfind(':') {
            let tail = &authority[idx + 1..];
            if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) {
                port = tail.to_string();
            }
        }
    }
    Some((scheme.to_string(), host, port))
}

/// Parse `scutil --proxy` output (macOS) into a (scheme, host, port) triple.
/// Prefers HTTPS, then HTTP, then SOCKS — the order most proxy tools populate.
/// NOTE: `HTTPSProxy` means "proxy for HTTPS traffic", not "a TLS proxy" —
/// the endpoint still speaks plain HTTP (CONNECT tunneling), so it maps to
/// `http://`, never `https://`. Only the SOCKS fields map to a real SOCKS
/// scheme.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_scutil_proxy(output: &str) -> Option<(String, String, String)> {
    fn key_value<'a>(output: &'a str, key: &str) -> Option<&'a str> {
        output.lines().find_map(|line| {
            let (k, v) = line.split_once(':')?;
            (k.trim() == key).then(|| v.trim())
        })
    }
    for (enable_key, proxy_key, port_key, scheme) in [
        ("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http://"),
        ("HTTPEnable", "HTTPProxy", "HTTPPort", "http://"),
        ("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5://"),
    ] {
        if key_value(output, enable_key) != Some("1") {
            continue;
        }
        let host = key_value(output, proxy_key).unwrap_or("").trim();
        if host.is_empty() {
            continue;
        }
        let port = key_value(output, port_key).unwrap_or("").to_string();
        return Some((scheme.to_string(), host.to_string(), port));
    }
    None
}

/// Parse a Windows `ProxyServer` value (`reg query`) into (scheme, host, port).
/// Accepts a bare `host:port`, per-scheme `http=…;https=…;socks=…`, and IPv6
/// bracket hosts. Explicit per-scheme entries win; the bare default maps to http.
/// NOTE: `https=` means "proxy for HTTPS traffic", not a TLS proxy — it still
/// speaks HTTP, so it maps to `http://` like the `http=` entry.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_proxy_server(value: &str) -> Option<(String, String, String)> {
    let entries: Vec<&str> = value.split(';').map(str::trim).filter(|s| !s.is_empty()).collect();
    for (want, scheme) in [
        ("https", "http://"),
        ("http", "http://"),
        ("socks5", "socks5://"),
        ("socks", "socks5://"),
    ] {
        let addr = entries.iter().find_map(|e| {
            let (s, a) = e.split_once('=')?;
            (s.trim() == want).then(|| a.trim())
        });
        if let Some(addr) = addr {
            let (host, port) = split_host_port(addr);
            return Some((scheme.to_string(), host, port));
        }
    }
    let bare = entries.iter().find(|e| !e.contains('='))?;
    let (host, port) = split_host_port(bare);
    Some(("http://".to_string(), host, port))
}

/// Split `host:port` (or IPv6 `[host]:port`) into its two parts.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn split_host_port(addr: &str) -> (String, String) {
    let addr = addr.trim();
    if let Some(rest) = addr.strip_prefix('[') {
        if let Some(idx) = rest.find(']') {
            return (rest[..idx].to_string(), rest[idx + 1..].trim_start_matches(':').to_string());
        }
    }
    match addr.rfind(':') {
        Some(idx) => (addr[..idx].to_string(), addr[idx + 1..].to_string()),
        None => (addr.to_string(), String::new()),
    }
}

/// Parse `reg query "HKCU\...\Internet Settings"` output (Windows) into
/// (scheme, host, port). Returns None when the proxy is disabled or unset.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_reg_query(output: &str) -> Option<(String, String, String)> {
    let enabled = output
        .lines()
        .any(|l| l.contains("ProxyEnable") && l.trim_end().ends_with("0x1"));
    if !enabled {
        return None;
    }
    let value = output
        .lines()
        .find(|l| l.contains("ProxyServer"))?
        .split("REG_SZ")
        .nth(1)?
        .trim();
    parse_windows_proxy_server(value)
}

/// Read a proxy from the standard environment variables (HTTPS_PROXY /
/// HTTP_PROXY / ALL_PROXY, plus lowercase variants). Returns the resolved
/// triple and the variable name it came from.
pub(crate) fn env_proxy() -> Option<(String, String, String, String)> {
    for name in [
        "HTTPS_PROXY", "https_proxy",
        "HTTP_PROXY", "http_proxy",
        "ALL_PROXY", "all_proxy",
    ] {
        let Ok(value) = std::env::var(name) else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if let Some((scheme, host, port)) = split_proxy_url(value) {
            return Some((scheme, host, port, name.to_string()));
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub(crate) fn detect_macos_proxy() -> Option<(String, String, String, &'static str)> {
    let out = silent_child(std::process::Command::new("scutil"))
        .args(["--proxy"])
        .output()
        .ok()?;
    parse_scutil_proxy(&String::from_utf8_lossy(&out.stdout))
        .map(|(s, h, p)| (s, h, p, "macos"))
}

#[cfg(target_os = "windows")]
pub(crate) fn detect_windows_proxy() -> Option<(String, String, String, &'static str)> {
    let out = silent_child(std::process::Command::new("reg"))
        .args(["query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"])
        .output()
        .ok()?;
    parse_windows_reg_query(&String::from_utf8_lossy(&out.stdout))
        .map(|(s, h, p)| (s, h, p, "windows"))
}

/// Candidate loopback ports for common local proxy tools (Clash / V2Ray /
/// Shadowsocks / Squid / Privoxy). Ordered by likelihood so the ubiquitous
/// Clash mixed port wins immediately. The list is deliberately short — this
/// fallback only runs when the OS system proxy AND env vars are both unset.
pub(crate) const LOCAL_PROXY_PORTS: &[u16] = &[7897, 7890, 7891, 7893, 1080, 10808, 10809, 8118, 8888, 3128];

/// Fallback detection for when the system proxy is off but a local proxy tool
/// is still running (Clash without "设为系统代理"). First checks which loopback
/// ports are listening (fast TCP connect), then verifies each open port really
/// forwards a request — trying HTTP then SOCKS5 — so a random service on the
/// port is never mistaken for a proxy. Returns (scheme, host, port).
pub(crate) async fn probe_local_proxy() -> Option<(String, String, String)> {
    let open: Vec<u16> = {
        let checks = LOCAL_PROXY_PORTS.iter().map(|&port| async move {
            let addr = format!("127.0.0.1:{port}");
            match tokio::time::timeout(
                std::time::Duration::from_millis(250),
                tokio::net::TcpStream::connect(&addr),
            )
            .await
            {
                Ok(Ok(_)) => Some(port),
                _ => None,
            }
        });
        futures_util::future::join_all(checks)
            .await
            .into_iter()
            .flatten()
            .collect()
    };
    for port in open {
        let host = "127.0.0.1".to_string();
        let port_str = port.to_string();
        for scheme in ["http://", "socks5://"] {
            let url = format!("{scheme}{host}:{port}");
            let Ok(client) = build_http_client(std::time::Duration::from_secs(2), Some(&url)) else {
                continue;
            };
            // A proxy that accepts and forwards the request replies with SOME
            // status (even 4xx/5xx); a non-proxy service can't complete the
            // proxy handshake, so `send()` errors. `is_ok()` is the signal.
            if client
                .get(PROXY_PROBE_URL)
                .header("User-Agent", BROWSER_UA)
                .send()
                .await
                .is_ok()
            {
                return Some((scheme.to_string(), host, port_str));
            }
        }
    }
    None
}

/// Detect the OS-level system proxy, then the standard proxy environment
/// variables, then — as a last resort — probe common local proxy ports (so a
/// Clash / V2Ray instance works even with "设为系统代理" off). Returns the
/// result split into the settings form's scheme/host/port fields; `Ok(None)`
/// means nothing was found. Desktop-only: browser JS cannot read the OS proxy.
#[tauri::command]
pub(crate) async fn detect_system_proxy() -> Result<Option<DetectedProxy>, String> {
    #[cfg(target_os = "macos")]
    let os_proxy = detect_macos_proxy();
    #[cfg(target_os = "windows")]
    let os_proxy = detect_windows_proxy();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let os_proxy: Option<(String, String, String, &'static str)> = None;

    // The Settings probe doubles as a cache refresh: opening the proxy page
    // (which auto-probes) re-seeds the request-path cache with what the OS
    // read just found — or its deliberate absence.
    if let Ok(mut guard) = SYSTEM_PROXY_CACHE.lock() {
        *guard = Some((std::time::Instant::now(), system_proxy_url_from(&os_proxy)));
    }

    if let Some((scheme, host, port, source)) = os_proxy {
        return Ok(Some(DetectedProxy {
            scheme,
            host,
            port,
            source: source.to_string(),
            detail: String::new(),
        }));
    }
    if let Some((scheme, host, port, name)) = env_proxy() {
        return Ok(Some(DetectedProxy {
            scheme,
            host,
            port,
            source: "env".to_string(),
            detail: name,
        }));
    }
    if let Some((scheme, host, port)) = probe_local_proxy().await {
        let detail = format!("{host}:{port}");
        return Ok(Some(DetectedProxy {
            scheme,
            host,
            port,
            source: "local".to_string(),
            detail,
        }));
    }
    Ok(None)
}

#[tauri::command]
pub(crate) async fn detect_location(proxy_url: Option<String>) -> Result<String, String> {
    let backends: &[&str] = &[
        "https://ipwho.is/",
        "https://ipinfo.io/json",
        "http://ip-api.com/json/?lang=zh-CN",
    ];
    let mut failed: Vec<String> = Vec::new();
    for url in backends {
        let client = match build_http_client(std::time::Duration::from_secs(8), proxy_url.as_deref()) {
            Ok(c) => c,
            Err(e) => {
                failed.push(format!("{}: client: {}", url, e));
                continue;
            }
        };
        let body: serde_json::Value = match client
            .get(*url)
            .header("User-Agent", BROWSER_UA)
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => match r.json().await {
                Ok(v) => v,
                Err(e) => {
                    failed.push(format!("{}: read: {}", url, e));
                    continue;
                }
            },
            Ok(r) => {
                failed.push(format!("{}: HTTP {}", url, r.status()));
                continue;
            }
            Err(e) => {
                failed.push(format!("{}: request: {}", url, e));
                continue;
            }
        };
        // Normalize per-backend key differences (ipwho.is/ipinfo: city/region/
        // country; ip-api: city/regionName/country) and reject placeholder
        // "unknown" values.
        let get = |keys: &[&str]| -> Option<String> {
            for k in keys {
                if let Some(v) = body.get(k).and_then(|v| v.as_str()).map(|s| s.trim()) {
                    if !v.is_empty() && v != "unknown" {
                        return Some(v.to_string());
                    }
                }
            }
            None
        };
        let Some(city) = get(&["city"]) else { continue };
        let mut parts: Vec<String> = vec![city];
        if let Some(r) = get(&["region", "regionName"]) {
            parts.push(r);
        }
        if let Some(c) = get(&["country", "country_name"]) {
            parts.push(c);
        }
        return Ok(parts.join(", "));
    }
    Err(format!(
        "all geolocation backends failed: {}",
        failed.join("; ")
    ))
}

// ── System permissions (macOS) ──
// Location / camera / microphone access is gated by the OS. The two commands
// below let the GUI show the current status and trigger the native permission
// dialog (the dialog itself is owned by the system; the app only requests it).
// Status values returned to the frontend: authorized | denied | restricted |
// not_determined | disabled | unsupported.

#[cfg(target_os = "macos")]
#[allow(deprecated)] // class authorizationStatus accessor is deprecated in the bindings; no replacement exists
pub(crate) fn macos_location_status() -> String {
    unsafe {
        if !CLLocationManager::locationServicesEnabled_class() {
            return "disabled".into();
        }
        let s = CLLocationManager::authorizationStatus_class();
        if s == CLAuthorizationStatus::AuthorizedWhenInUse
            || s == CLAuthorizationStatus::AuthorizedAlways
        {
            "authorized"
        } else if s == CLAuthorizationStatus::Denied {
            "denied"
        } else if s == CLAuthorizationStatus::Restricted {
            "restricted"
        } else {
            "not_determined"
        }
        .into()
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_av_media_type(kind: &str) -> Result<&'static AVMediaType, String> {
    unsafe {
        match kind {
            "camera" => AVMediaTypeVideo.ok_or_else(|| "AVMediaTypeVideo unavailable".into()),
            "microphone" => AVMediaTypeAudio.ok_or_else(|| "AVMediaTypeAudio unavailable".into()),
            other => Err(format!("unknown permission kind: {other}")),
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_av_status(media: &AVMediaType) -> String {
    unsafe {
        let s = AVCaptureDevice::authorizationStatusForMediaType(media);
        if s == AVAuthorizationStatus::Authorized {
            "authorized"
        } else if s == AVAuthorizationStatus::Denied {
            "denied"
        } else if s == AVAuthorizationStatus::Restricted {
            "restricted"
        } else {
            "not_determined"
        }
        .into()
    }
}

#[tauri::command]
pub(crate) fn check_system_permission(kind: String) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(match kind.as_str() {
            "location" => macos_location_status(),
            "camera" => macos_av_status(macos_av_media_type("camera")?),
            "microphone" => macos_av_status(macos_av_media_type("microphone")?),
            other => return Err(format!("unknown permission kind: {other}")),
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Ok("unsupported".into())
    }
}

#[tauri::command]
pub(crate) fn request_system_permission(app: tauri::AppHandle, kind: String) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        match kind.as_str() {
            "location" => {
                // CLLocationManager must be touched on the main thread for the
                // system dialog to appear reliably. run_on_main_thread only
                // enqueues the closure, so the standard channel below is
                // woken by the main-thread run loop without deadlocking.
                let (tx, rx) = std::sync::mpsc::channel::<()>();
                app.run_on_main_thread(move || {
                    unsafe {
                        let mgr: Retained<CLLocationManager> =
                            msg_send![CLLocationManager::class(), new];
                        mgr.requestWhenInUseAuthorization();
                        // requestWhenInUseAuthorization has no completion
                        // handler, and Apple requires a strong reference to
                        // the manager until the user answers the prompt.
                        // Leaking keeps it alive for the process lifetime;
                        // this is a one-shot settings action, so it is bounded.
                        std::mem::forget(mgr);
                    }
                    let _ = tx.send(());
                })
                .map_err(|e| e.to_string())?;
                let _ = rx.recv();
                // No completion callback exists for location, so poll the
                // class-level status until the user decides (or 60s elapses).
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
                loop {
                    let status = macos_location_status();
                    if status != "not_determined" || std::time::Instant::now() >= deadline {
                        return Ok(status);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }
            }
            "camera" | "microphone" => {
                let media = macos_av_media_type(&kind)?;
                let (tx, rx) = std::sync::mpsc::channel::<()>();
                let block = RcBlock::new(move |_granted: Bool| {
                    let _ = tx.send(());
                });
                unsafe {
                    AVCaptureDevice::requestAccessForMediaType_completionHandler(media, &block);
                }
                // The framework retains the block; waits until the user
                // answers the system dialog, then reports the final status.
                let _ = rx.recv();
                Ok(macos_av_status(media))
            }
            other => Err(format!("unknown permission kind: {other}")),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, kind);
        Err("system permissions are only supported on macOS".into())
    }
}


/// Directories where user-installed runtimes commonly live, MISSING from the
/// minimal PATH a macOS GUI app inherits from Finder/LaunchServices
/// (/usr/bin:/bin:/usr/sbin:/sbin). Without them, nvm / bun / volta / fnm /
/// asdf / Homebrew installs would all report "not installed" even though the
/// runtimes exist. Windows GUI apps inherit the full system PATH, so this
/// only matters on Unix. Each entry is a best-effort candidate; missing
/// directories are simply skipped by the spawn probe.
#[cfg(unix)]
pub(crate) fn probe_extra_path_dirs() -> Vec<String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut dirs: Vec<String> = vec![
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
        format!("{home}/.bun/bin"),
        format!("{home}/.volta/bin"),
        format!("{home}/.local/bin"),
        format!("{home}/.cargo/bin"),
    ];
    // nvm: ~/.nvm/versions/node/<version>/bin — every installed version.
    if let Ok(entries) = std::fs::read_dir(format!("{home}/.nvm/versions/node")) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                dirs.push(entry.path().join("bin").to_string_lossy().to_string());
            }
        }
    }
    // fnm: ~/.local/share/fnm/node-versions/<version>/installation/bin.
    if let Ok(entries) = std::fs::read_dir(format!("{home}/.local/share/fnm/node-versions")) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                dirs.push(
                    entry
                        .path()
                        .join("installation/bin")
                        .to_string_lossy()
                        .to_string(),
                );
            }
        }
    }
    // asdf: ~/.asdf/installs/{nodejs,bun}/<version>/bin.
    for tool in ["nodejs", "bun"] {
        if let Ok(entries) = std::fs::read_dir(format!("{home}/.asdf/installs/{tool}")) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    dirs.push(entry.path().join("bin").to_string_lossy().to_string());
                }
            }
        }
    }
    dirs
}

/// PATH for runtime probes AND user commands: the inherited PATH plus the
/// user-install directories above (deduplicated, extras first so a user's
/// nvm node wins over the system node). Computed once per process — it is
/// used by every execute_command spawn, so it must not re-scan the home
/// directories per call.
#[cfg(unix)]
pub(crate) fn probe_path() -> String {
    static CACHE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    CACHE
        .get_or_init(|| {
            let inherited: Vec<String> = std::env::var("PATH")
                .map(|p| p.split(':').map(|s| s.to_string()).collect())
                .unwrap_or_default();
            let mut parts: Vec<String> = Vec::new();
            for dir in probe_extra_path_dirs() {
                if !inherited.contains(&dir) && !parts.contains(&dir) {
                    parts.push(dir);
                }
            }
            parts.extend(inherited);
            parts.join(":")
        })
        .clone()
}

/// Probe installed runtime versions (Node.js, Python, Rust) for sys_info.
/// Each is a quick `--version` subprocess; a missing binary yields "not
/// installed" instead of failing the whole sys_info call. python --version
/// prints to stderr, so both streams are checked. On Unix the probe runs with
/// an extended PATH (see probe_path) so runtimes installed via nvm/bun/volta/
/// fnm/asdf/Homebrew are found even though the GUI app's inherited PATH is
/// minimal.
pub(crate) fn detect_runtime_versions() -> Vec<String> {
    #[cfg(unix)]
    let probe_env_path = probe_path();
    let mut out: Vec<String> = Vec::new();
    for (label, args) in [
        ("node", vec!["--version"]),
        ("bun", vec!["--version"]),
        ("python3", vec!["--version"]),
        ("rustc", vec!["--version"]),
        ("git", vec!["--version"]),
    ] {
        let version = {
            #[cfg(unix)]
            {
                silent_child(std::process::Command::new(label))
                    .env("PATH", &probe_env_path)
                    .args(&args)
                    .output()
            }
            #[cfg(not(unix))]
            {
                silent_child(std::process::Command::new(label))
                    .args(&args)
                    .output()
            }
        }
        .ok()
        .filter(|o| o.status.success())
            .map(|o| {
                // Collapse whitespace so multi-line banners cannot break out of
                // the system-prompt sentence (mirrors the Node adapter).
                let stdout = String::from_utf8_lossy(&o.stdout)
                    .trim()
                    .replace(char::is_whitespace, " ");
                let stderr = String::from_utf8_lossy(&o.stderr)
                    .trim()
                    .replace(char::is_whitespace, " ");
                if !stdout.is_empty() {
                    stdout
                } else {
                    stderr
                }
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "not installed".to_string());
        out.push(format!("{}: {}", label, version));
    }
    out
}

/// Summarize the standard proxy environment variables (HTTP_PROXY /
/// HTTPS_PROXY / ALL_PROXY / NO_PROXY plus lowercase variants) as
/// `NAME=value` pairs, or "none" when none are set. Reported raw (unlike
/// env_proxy(), which resolves the first usable triple) so the model sees the
/// full picture — e.g. a NO_PROXY bypass list it should account for.
pub(crate) fn env_proxy_summary() -> String {
    let mut parts: Vec<String> = Vec::new();
    for name in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ] {
        if let Ok(value) = std::env::var(name) {
            let value = value.trim();
            if !value.is_empty() {
                parts.push(format!("{name}={value}"));
            }
        }
    }
    if parts.is_empty() {
        "none".to_string()
    } else {
        parts.join(" ")
    }
}

/// Detect currently-connected VPN services. macOS: `scutil --nc list` marks
/// connected VPNs with "(Connected)" followed by the service name. Other
/// platforms report "not detected" (Windows has no reliable single source
/// without extra tooling; Linux none at all).
pub(crate) fn detect_vpn_connections() -> String {
    #[cfg(target_os = "macos")]
    {
        let output = silent_child(std::process::Command::new("scutil"))
            .args(["--nc", "list"])
            .output()
            .ok();
        if let Some(output) = output {
            let text = String::from_utf8_lossy(&output.stdout);
            let names: Vec<String> = text
                .lines()
                .filter(|line| line.contains("(Connected)"))
                .filter_map(|line| {
                    line.split("(Connected)").nth(1).map(|s| s.trim().to_string())
                })
                .filter(|s| !s.is_empty())
                .collect();
            if !names.is_empty() {
                return format!("{} (connected)", names.join(", "));
            }
        }
        "none".to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "not detected".to_string()
    }
}

/// Probe DIRECT connectivity (no proxy at all, env proxy vars ignored) to a
/// domestic and an international endpoint, so the model knows which network
/// the machine sits on (mainland China / intranet / open internet). Returns a
/// short "domestic ok, international blocked" style summary; "unknown" when
/// the client itself cannot be built. Timeouts are tight — this runs inside
/// sys_info and the per-session prompt probe.
pub(crate) async fn probe_reachability() -> String {
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .no_proxy()
        .danger_accept_invalid_certs(!tls_verify_enabled())
        .build()
    {
        Ok(c) => c,
        Err(_) => return "unknown".to_string(),
    };
    // The client's own 2s timeout bounds each probe; the requests run in
    // parallel, so the whole check takes ~2s worst case.
    async fn reachable(client: &reqwest::Client, url: &str) -> bool {
        client
            .get(url)
            .header("User-Agent", BROWSER_UA)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }
    let (domestic, international) = tokio::join!(
        reachable(&client, "https://www.baidu.com/"),
        reachable(&client, "https://www.google.com/generate_204"),
    );
    format!(
        "domestic {}, international {}",
        if domestic { "ok" } else { "blocked" },
        if international { "ok" } else { "blocked" }
    )
}

/// Best-effort OS timezone (IANA name). macOS/Linux symlink /etc/localtime
/// into …/zoneinfo/<TZ>; the tail is the IANA name (Asia/Shanghai). Falls back
/// to the TZ env var (rarely set for macOS GUI apps) and finally "unknown".
pub(crate) fn detect_timezone() -> String {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        if let Ok(target) = std::fs::read_link("/etc/localtime") {
            let target = target.to_string_lossy();
            if let Some(idx) = target.rfind("zoneinfo/") {
                return target[idx + "zoneinfo/".len()..].to_string();
            }
        }
    }
    std::env::var("TZ")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

/// Best-effort OS language/locale (zh_CN, en_US, …). macOS reads the global
/// AppleLocale preference (locale env vars are unset for GUI apps); other
/// platforms fall back to the standard locale env vars set in most terminals.
pub(crate) fn detect_language() -> String {
    #[cfg(target_os = "macos")]
    {
        let output = silent_child(std::process::Command::new("defaults"))
            .args(["read", "-g", "AppleLocale"])
            .output()
            .ok();
        if let Some(output) = output {
            let v = String::from_utf8_lossy(&output.stdout)
                .trim()
                .trim_matches('"')
                .to_string();
            if !v.is_empty() {
                return v;
            }
        }
    }
    std::env::var("LANG")
        .or_else(|_| std::env::var("LC_ALL"))
        .or_else(|_| std::env::var("LC_CTYPE"))
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

/// Character encoding implied by the locale (en_US.UTF-8 → UTF-8). macOS and
/// modern Linux default to UTF-8; Windows ANSI code pages are not probed here.
pub(crate) fn detect_encoding(locale: &str) -> String {
    if let Some(enc) = locale.split('.').nth(1) {
        let enc = enc.trim();
        if !enc.is_empty() {
            return enc.to_uppercase();
        }
    }
    "UTF-8".to_string()
}

/// Public IP + city-level geolocation result for sys_info.
#[derive(Clone)]
pub(crate) struct IpGeo {
    ip_masked: String,
    city: String,
    region: String,
    country: String,
    timezone: String,
}

/// Public-IP geolocation is fetched ONCE per process and cached. It is the only
/// network round-trip in sys_info that never changes meaningfully mid-session
/// (a public IP is city-stable for the app's lifetime), so repeated sys_info
/// calls must not re-pay the up-to-three-backend probe. The `time:` and
/// `network reach:` lines stay live because they DO change.
pub(crate) static IP_GEO_CACHE: tokio::sync::OnceCell<Option<IpGeo>> = tokio::sync::OnceCell::const_new();

/// Cached wrapper around fetch_ip_geo: the first call probes the backends,
/// later calls return the cached city-level result without touching the network.
pub(crate) async fn detect_ip_geo() -> Option<IpGeo> {
    IP_GEO_CACHE.get_or_init(fetch_ip_geo).await.clone()
}

/// Fetch the public IP + city geolocation for sys_info. The RAW IP is
/// privacy-sensitive (sys_info text is injected into the LLM system prompt, so
/// it would be sent to the model provider), therefore only a MASKED form is
/// kept (last IPv4 octet / IPv6 hextets redacted). City/region/country/timezone
/// are the parts that matter for geographic judgment and are not sensitive at
/// city granularity.
pub(crate) async fn fetch_ip_geo() -> Option<IpGeo> {
    let backends: &[&str] = &[
        "https://ipwho.is/",
        "https://ipinfo.io/json",
        "http://ip-api.com/json/?lang=zh-CN",
    ];
    for url in backends {
        let client = match build_http_client(std::time::Duration::from_secs(3), None) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let body: serde_json::Value = match client
            .get(*url)
            .header("User-Agent", BROWSER_UA)
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => match r.json().await {
                Ok(v) => v,
                Err(_) => continue,
            },
            _ => continue,
        };
        let get = |keys: &[&str]| -> String {
            for k in keys {
                if let Some(v) = body.get(k).and_then(|v| v.as_str()).map(|s| s.trim()) {
                    if !v.is_empty() && v != "unknown" {
                        return v.to_string();
                    }
                }
            }
            String::new()
        };
        let city = get(&["city"]);
        let region = get(&["region", "regionName"]);
        let country = get(&["country", "country_name"]);
        let timezone = get(&["timezone"]);
        let ip = get(&["ip", "query"]);
        if city.is_empty() && timezone.is_empty() {
            continue;
        }
        return Some(IpGeo {
            ip_masked: mask_ip(&ip),
            city,
            region,
            country,
            timezone,
        });
    }
    None
}

/// Redact the identifying tail of an IP so sys_info never leaks the exact
/// public address to the model backend. IPv4 → last octet; IPv6 → last hextet.
pub(crate) fn mask_ip(ip: &str) -> String {
    if ip.is_empty() {
        return "unknown".to_string();
    }
    if ip.contains(':') {
        match ip.split(':').next() {
            Some(first) if !first.is_empty() => format!("{first}:…"),
            _ => "unknown".to_string(),
        }
    } else {
        match ip.rsplit_once('.') {
            Some((head, _)) => format!("{head}.x"),
            None => "unknown".to_string(),
        }
    }
}

/// Current local time as "YYYY-MM-DD HH:MM:SS TZ" for sys_info. Kept LIVE on
/// every call (it is the one field that must be current) — the subprocess is
/// cheap (~ms) next to the runtime/network probes that ARE cached below.
pub(crate) fn detect_current_time() -> String {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        std::process::Command::new("date")
            .arg("+%Y-%m-%d %H:%M:%S %Z")
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_else(|_| "unknown".to_string())
    }
    // Windows has no `date` binary; PowerShell formats the local time. The
    // fixed command goes through -EncodedCommand like every other PowerShell
    // invocation, so its quoting never touches the Windows command line.
    #[cfg(windows)]
    {
        silent_child(std::process::Command::new("powershell"))
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand"])
            .arg(utf16le_base64("Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'"))
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_else(|_| "unknown".to_string())
    }
}

/// Human OS version string for sys_info (macOS via sw_vers, Linux via uname,
/// Windows from compile-time constants).
pub(crate) fn detect_os_version() -> String {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .map(|o| {
                let ver = String::from_utf8_lossy(&o.stdout).trim().to_string();
                let arch = std::env::consts::ARCH;
                format!("macOS {} ({})", ver, arch)
            })
            .unwrap_or_else(|_| "macOS (unknown version)".to_string())
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("uname")
            .args(["-srm"])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_else(|_| "Linux (unknown version)".to_string())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        format!("{} {}", std::env::consts::OS, std::env::consts::ARCH)
    }
}

// ── sys_info caching ──
// Probing the full sys_info on EVERY tool call costs 5+ subprocess spawns
// (runtime --version) and a 2s network round-trip (reachability) per call.
// Most fields cannot change mid-session, so they are split into two tiers:
//   * static   — OS, language, timezone, runtimes: computed ONCE per process.
//   * volatile — system/env proxy, VPN, live reachability: refreshed on a TTL
//                (they legitimately change, e.g. proxy toggled or VPN joined).
// `time:` stays live on every call. The cache is warmed at app startup (see
// run()) so the first tool call / prompt probe returns instantly.
#[derive(Clone)]
pub(crate) struct SysInfoStatic {
    pub(crate) lang: String,
    pub(crate) encoding: String,
    pub(crate) tz: String,
    pub(crate) os_version: String,
    pub(crate) runtimes: String,
}

#[derive(Clone)]
pub(crate) struct SysInfoVolatile {
    pub(crate) system_proxy: String,
    pub(crate) env_proxy: String,
    pub(crate) vpn: String,
    pub(crate) reach: String,
}

pub(crate) static SYS_INFO_STATIC: tokio::sync::OnceCell<SysInfoStatic> = tokio::sync::OnceCell::const_new();
pub(crate) static SYS_INFO_VOLATILE: tokio::sync::Mutex<Option<(std::time::Instant, SysInfoVolatile)>> =
    tokio::sync::Mutex::const_new(None);
pub(crate) const SYS_INFO_VOLATILE_TTL: std::time::Duration = std::time::Duration::from_secs(300);

pub(crate) async fn probe_sys_info_static() -> SysInfoStatic {
    let lang = detect_language();
    let encoding = detect_encoding(&lang);
    let mut tz = detect_timezone();
    // Timezone fallback: the geo backend reports a city timezone when the OS
    // gives nothing (e.g. /etc/localtime unreadable).
    if tz == "unknown" {
        if let Some(g) = detect_ip_geo().await {
            if !g.timezone.is_empty() {
                tz = g.timezone.clone();
            }
        }
    }
    // Five `--version` subprocesses, each spawned and waited for serially: that
    // is hundreds of ms of blocking work hiding inside an async fn, i.e. on a
    // tokio worker that other commands share. Push it to the blocking pool.
    let runtimes = tokio::task::spawn_blocking(detect_runtime_versions)
        .await
        .unwrap_or_default()
        .join("  ");
    SysInfoStatic {
        lang,
        encoding,
        tz,
        os_version: detect_os_version(),
        runtimes,
    }
}

pub(crate) async fn cached_sys_info_static() -> SysInfoStatic {
    SYS_INFO_STATIC.get_or_init(probe_sys_info_static).await.clone()
}

/// The live probe behind the volatile cache (system/env proxy, VPN,
/// reachability) — kept separate so tests can inject a fake probe.
pub(crate) async fn probe_sys_info_volatile() -> SysInfoVolatile {
    SysInfoVolatile {
        system_proxy: resolve_system_proxy_url().unwrap_or_else(|| "none".to_string()),
        env_proxy: env_proxy_summary(),
        vpn: detect_vpn_connections(),
        reach: probe_reachability().await,
    }
}

/// TTL cache core, clock- and probe-injectable for tests. A call within the
/// TTL of the last probe returns the cached block; after the TTL it probes
/// again and refreshes. The slow path probes OUTSIDE the lock (an await in
/// the lock would block other callers for the whole 2s reachability probe),
/// then re-checks the TTL under the lock so a concurrent caller that just
/// refreshed wins and the stale probe result is discarded.
pub(crate) async fn cached_sys_info_volatile_impl(
    cache: &tokio::sync::Mutex<Option<(std::time::Instant, SysInfoVolatile)>>,
    now: std::time::Instant,
    ttl: std::time::Duration,
    probe: impl std::future::Future<Output = SysInfoVolatile>,
) -> SysInfoVolatile {
    // Fast path: a fresh-enough cached block.
    {
        let guard = cache.lock().await;
        if let Some((at, cached)) = &*guard {
            if now.duration_since(*at) < ttl {
                return cached.clone();
            }
        }
    }
    // Slow path: probe outside the lock, then re-check the TTL so concurrent
    // callers don't each store a fresh block when another just refreshed.
    let fresh = probe.await;
    let mut guard = cache.lock().await;
    if let Some((at, cached)) = &*guard {
        if now.duration_since(*at) < ttl {
            return cached.clone();
        }
    }
    *guard = Some((now, fresh.clone()));
    fresh
}

pub(crate) async fn cached_sys_info_volatile() -> SysInfoVolatile {
    cached_sys_info_volatile_impl(
        &SYS_INFO_VOLATILE,
        std::time::Instant::now(),
        SYS_INFO_VOLATILE_TTL,
        probe_sys_info_volatile(),
    )
    .await
}

/// 命令沙箱（macOS Seatbelt）在本机是否真的可用。`sandboxCommands` 只在这
/// 一件事为真时才包命令：Windows / Linux 上 seatbelt_available() 恒 false，
/// 新版 macOS 移除 sandbox-exec 后也会退化——退化时不报一声，用户会以为命令
/// 已被内核级约束（2026-12-07 多平台审计）。桌面端口只负责如实回话，决定怎么
/// 提示是界面的事。
#[tauri::command]
pub(crate) fn sandbox_available() -> bool {
    sandbox::seatbelt_available()
}

#[tauri::command]
pub(crate) async fn sys_info(_workspace: String, location: Option<String>) -> Result<String, String> {
    // Static fields come from the process-wide cache (warmed at startup),
    // volatile network fields from the TTL cache; only `time:` is live.
    // Joined so the first (cold) call pays the runtime + reachability probes
    // in parallel, like the pre-caching implementation did.
    let (static_info, volatile) = tokio::join!(cached_sys_info_static(), cached_sys_info_volatile());
    let ip_geo = detect_ip_geo().await;
    let time = detect_current_time();

    let loc = location
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| format!("{} (user-set)", s))
        .unwrap_or_else(|| "not set".to_string());

    let ip_line = match &ip_geo {
        Some(g) => {
            let mut parts: Vec<String> = vec![g.ip_masked.clone()];
            let mut loc_parts: Vec<String> = Vec::new();
            for p in [&g.city, &g.region, &g.country] {
                if !p.is_empty() {
                    loc_parts.push(p.clone());
                }
            }
            if !loc_parts.is_empty() {
                parts.push(loc_parts.join(", "));
            }
            if !g.timezone.is_empty() {
                parts.push(g.timezone.clone());
            }
            parts.join(" · ")
        }
        None => "unknown (offline or all geolocation backends blocked)".to_string(),
    };

    let info = format!(
        "timezone:  {}\nlanguage:  {}\nencoding:  {}\nip:        {}\ntime:      {}\nos:        {}\nlocation:  {}\nruntimes:  {}\nnetwork:   proxy: {}; env: {}; vpn: {}; reach: {}",
        static_info.tz,
        static_info.lang,
        static_info.encoding,
        ip_line,
        time,
        static_info.os_version,
        loc,
        static_info.runtimes,
        volatile.system_proxy,
        volatile.env_proxy,
        volatile.vpn,
        volatile.reach,
    );
    Ok(info)
}

#[cfg(test)]
mod sys_info_tests {
    use super::*;

    #[test]
    fn masks_ipv4_last_octet() {
        assert_eq!(mask_ip("58.246.12.34"), "58.246.12.x");
        assert_eq!(mask_ip("8.8.8.8"), "8.8.8.x");
    }

    #[test]
    fn masks_ipv6_beyond_first_hextet() {
        assert_eq!(mask_ip("2001:db8::1"), "2001:…");
    }

    #[test]
    fn mask_ip_handles_empty_and_malformed() {
        assert_eq!(mask_ip(""), "unknown");
        assert_eq!(mask_ip("not-an-ip"), "unknown");
    }

    #[test]
    fn detects_encoding_from_locale_suffix() {
        assert_eq!(detect_encoding("en_US.UTF-8"), "UTF-8");
        assert_eq!(detect_encoding("zh_CN.GBK"), "GBK");
        assert_eq!(detect_encoding("zh_CN"), "UTF-8");
    }
}
