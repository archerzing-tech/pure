// src-tauri/src/lib.rs
// v0.7 — Full IPC backend with file tools, git, session, LLM streaming, MCP, secrets, file watching.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Instant;

mod path_policy;
mod sandbox;
// Windows 专属:无边框窗口顶边系统 resize 热区灭活(2026-11-09 卡死判例)。
#[cfg(target_os = "windows")]
mod hotzone;
// 双窗冻结第一因取证(2026-11-30):主线程停泵时采调用栈。非 Windows 上是空实现,
// 但纯调度/格式化函数随模块编译,测试在 macOS 上也跑。
mod main_thread_sampler;
/// Compile-once regex helpers (the regex crate has no lookahead, so the few
/// lookahead-based JS patterns are implemented structurally instead).
macro_rules! static_regex {
    ($name:ident, $pattern:expr) => {
        fn $name() -> &'static regex::Regex {
            static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
            RE.get_or_init(|| regex::Regex::new($pattern).expect("static regex must compile"))
        }
    };
}

mod mcp;
mod win_shell;
use win_shell::{silent_child, silent_child_tokio};
#[cfg(any(windows, test))]
use win_shell::{
    powershell_command_wrapped, powershell_encoded_command, utf16le_base64,
    write_powershell_script_file, POWERSHELL_CMDLINE_MAX,
};
use mcp::{
    mcp_http_request, mcp_notify, mcp_oauth_loopback_cancel, mcp_oauth_loopback_start,
    mcp_oauth_loopback_wait, mcp_oauth_token_delete, mcp_oauth_token_read, mcp_oauth_token_write,
    mcp_request, mcp_shutdown, mcp_list, spawn_mcp, OAuthLoopbackRegistry,
};

#[cfg(test)]
static TEST_HOME_LOCK: std::sync::OnceLock<StdMutex<()>> = std::sync::OnceLock::new();

#[cfg(test)]
fn test_home_lock() -> &'static StdMutex<()> {
    TEST_HOME_LOCK.get_or_init(|| StdMutex::new(()))
}

/// 测试临时目录名用的标签：线程名在 Windows 上是 `模块::用例`，冒号属非法文件
/// 名（Os error 123）——直接拿去拼目录，这一族的会话落盘测试全红，还会毒化
/// test_home_lock 级联出 PoisonError（2026-11-28 Windows 实测 8 例）。
#[cfg(test)]
fn test_tmp_tag() -> String {
    std::thread::current()
        .name()
        .unwrap_or("test")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

fn build_http_client(timeout: std::time::Duration, proxy_url: Option<&str>) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .timeout(timeout)
        // Bound the CONNECT/TLS handshake separately: without this a hung
        // proxy (killed app that left the OS setting behind, half-dead node)
        // holds the full request timeout — 180s of "很慢" — before the retry
        // layer ever gets a turn. 10s is ample for any real proxy handshake.
        .connect_timeout(std::time::Duration::from_secs(10))
        // Force HTTP/1.1: corporate TLS-intercepting gateways (netentsec et al.)
        // frequently break ALPN-negotiated HTTP/2, while plain HTTP/1.1 CONNECT
        // + streaming works everywhere. curl speaks HTTP/1.1 by default, which
        // is exactly why it succeeds through such proxies where the h2 client
        // fails.
        .http1_only();
    finalize_http_client(builder, proxy_url)
}

/// Build with an ALREADY-RESOLVED proxy URL (system:// expanded, auth
/// injected). Deliberately NO total timeout: reqwest's client `timeout` spans
/// the whole request INCLUDING reading the streamed body, so a timeout here
/// killed perfectly healthy long generations at exactly the 3-minute mark —
/// every big-project analysis turn streams longer than that, and the cut lands
/// mid-answer ("上一条回复输出中断了"). Dead connections are already bounded by
/// the SSE idle timeout in chat_stream's read loop
/// (LLM_STREAM_IDLE_TIMEOUT_SECS with no data ⇒ error), which is the only
/// guard a live stream needs.
fn build_llm_stream_client_resolved(resolved_proxy: Option<&str>) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .http1_only()
        // Keep pool connections visibly alive: intranet NAT/firewalls silently
        // reclaim idle TCP sessions (often well under a minute), and the next
        // THINK round then writes onto a half-open connection and stalls —
        // the "first reply fine, second reply dead" intranet report. A 15s
        // keepalive probe keeps the path warm through the idle gap.
        .tcp_keepalive(std::time::Duration::from_secs(15))
        .danger_accept_invalid_certs(!tls_verify_enabled());
    let builder = if let Some(url) = resolved_proxy {
        if !valid_proxy_url(url) {
            return Err("proxy: URL must start with http://, https://, socks5://, or socks5h://".to_string());
        }
        let proxy = reqwest::Proxy::all(url).map_err(|e| format!("proxy: {}", e))?;
        builder.proxy(proxy)
    } else {
        builder
    };
    builder.build().map_err(|e| format!("client: {}", e))
}

/// Reused streaming clients, keyed by the RESOLVED proxy URL ("direct" when
/// none). reqwest pools connections inside one client, so caching it turns
/// every THINK round after the first into a warm TLS session instead of a
/// fresh DNS+TCP+TLS handshake — previously a brand-new client was built per
/// `chat_stream` call and every pool connection died with it. Keyed on the
/// RESOLVED url (system:// already expanded), so a mid-session system-proxy
/// change simply lands in a new entry instead of silently reusing a dead route.
fn llm_stream_clients(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, reqwest::Client>> {
    static CLIENTS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, reqwest::Client>>> =
        std::sync::OnceLock::new();
    CLIENTS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// TLS certificate verification toggle (Settings → 网络代理).
/// Default OFF = certificates are NOT verified: corporate intranets routinely
/// TLS-intercept outbound traffic with a self-signed root that never made it
/// into the OS trust store, and a strict default turns every external LLM call
/// into "certificate verify failed". Switching it ON restores MITM protection
/// for users on a direct public-internet link. Applies to every reqwest
/// client (finalize_http_client + the stream builder); `set_tls_verify`
/// drops the cached stream clients so no client keeps the previous policy.
static TLS_VERIFY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn tls_verify_enabled() -> bool {
    TLS_VERIFY.load(std::sync::atomic::Ordering::Relaxed)
}

fn clear_llm_stream_client_cache() {
    if let Ok(mut map) = llm_stream_clients().lock() {
        map.clear();
    }
}

/// Settings → 网络代理: the WebView owns the persisted config (localStorage /
/// config.json), so it pushes the flag at startup and on every save.
#[tauri::command]
fn set_tls_verify(enabled: bool) -> Result<(), String> {
    TLS_VERIFY.store(enabled, std::sync::atomic::Ordering::Relaxed);
    // The client cache key doesn't include the TLS flag — drop the pools so
    // the next chat_stream / tile fetch builds clients under the new policy.
    clear_llm_stream_client_cache();
    if let Ok(mut map) = map_tile_clients().lock() {
        map.clear();
    }
    Ok(())
}

/// Drop every cached LLM stream client. Called by the TS adapter after a
/// network-class stream error: the pooled connections are likely half-open
/// (NAT/firewall silently reclaimed them during the idle gap between turns),
/// and reqwest would otherwise hand the SAME dead pool to every THINK-round
/// retry — 5 identical failures ⇒ "已中断：连续多次尝试失败".
#[tauri::command]
fn reset_llm_stream_clients() -> Result<(), String> {
    clear_llm_stream_client_cache();
    Ok(())
}

fn cached_llm_stream_client(proxy_spec: Option<&str>) -> Result<reqwest::Client, String> {
    let resolved = effective_proxy_url(proxy_spec.unwrap_or(""));
    let key = resolved.clone().unwrap_or_else(|| "direct".to_string());
    let mut map = llm_stream_clients()
        .lock()
        .map_err(|_| "llm client cache poisoned".to_string())?;
    if let Some(client) = map.get(&key) {
        return Ok(client.clone());
    }
    let client = build_llm_stream_client_resolved(resolved.as_deref())?;
    map.insert(key, client.clone());
    Ok(client)
}

/// Drop ONE cached LLM stream client by its proxy-spec key — the failover
/// path's hygiene. When the primary route dies at the connect layer, its
/// pooled connections are dead (NAT/firewalls reclaim idle TCP), and every
/// later request that picks that route first slams the same dead pool before
/// failing over again — the flapping loop where each turn pays one failed
/// dial plus a full re-dial before the first token. The adapter's kill switch
/// (`reset_llm_stream_clients`) only fires when the WHOLE request errors; a
/// request rescued by failover never cleaned its primary's pool.
fn evict_llm_stream_client(proxy_spec: Option<&str>) {
    let resolved = effective_proxy_url(proxy_spec.unwrap_or(""));
    let key = resolved.unwrap_or_else(|| "direct".to_string());
    if let Ok(mut map) = llm_stream_clients().lock() {
        map.remove(&key);
    }
}

/// Shared tail of every client builder: apply the optional proxy, then build.
fn finalize_http_client(mut builder: reqwest::ClientBuilder, proxy_url: Option<&str>) -> Result<reqwest::Client, String> {
    // One place so LLM / search / tool traffic all honor the same toggle and
    // the same keepalive policy (see build_llm_stream_client_resolved).
    builder = builder
        .tcp_keepalive(std::time::Duration::from_secs(15))
        .danger_accept_invalid_certs(!tls_verify_enabled());
    if let Some(url) = effective_proxy_url(proxy_url.unwrap_or("")) {
        if !valid_proxy_url(&url) {
            return Err("proxy: URL must start with http://, https://, socks5://, or socks5h://".to_string());
        }
        let proxy = reqwest::Proxy::all(&url).map_err(|e| format!("proxy: {}", e))?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|e| format!("client: {}", e))
}

/// The sentinel the WebView sends in "system proxy" mode (mirrors
/// SYSTEM_PROXY_MARKER on the TS side). It is resolved here at request time
/// and must never be treated as a real URL.
const SYSTEM_PROXY_MARKER: &str = "system://";

/// Resolve a WebView proxy spec into a concrete, auth-injected proxy URL, or
/// None for direct. Empty → None (reqwest / child processes then fall back to
/// the standard proxy env vars automatically). `system://` → the OS system
/// proxy (macOS scutil / Windows registry), or None when unset. Anything else
/// → the literal manual URL. Auth injection reuses resolve_proxy_auth so a
/// manual username/password still applies; the OS proxy URL carries no
/// username, so it passes through untouched.
fn effective_proxy_url(spec: &str) -> Option<String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return None;
    }
    let resolved = if spec == SYSTEM_PROXY_MARKER {
        resolve_system_proxy_url()?
    } else {
        spec.to_string()
    };
    Some(resolve_proxy_auth(&resolved))
}

/// Read the OS system proxy (macOS `scutil --proxy` / Windows WinINET registry)
/// as a `scheme://host:port` URL. Env-var proxies are intentionally NOT read
/// here: reqwest already honors HTTP(S)_PROXY/NO_PROXY when no explicit proxy
/// is configured, so returning None lets those apply naturally.
fn system_proxy_url_from(os: &Option<(String, String, String, &'static str)>) -> Option<String> {
    let (scheme, host, port, _) = os.as_ref()?;
    Some(if port.is_empty() {
        format!("{scheme}{host}")
    } else {
        format!("{scheme}{host}:{port}")
    })
}

fn detect_system_proxy_url_uncached() -> Option<String> {
    #[cfg(target_os = "macos")]
    let os = detect_macos_proxy();
    #[cfg(target_os = "windows")]
    let os = detect_windows_proxy();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let os: Option<(String, String, String, &'static str)> = None;
    system_proxy_url_from(&os)
}

/// Detection spawns a `scutil` subprocess (or reads the registry) — doing that
/// on EVERY proxied request is both wasteful and exactly the "太频繁" pattern
/// to avoid. The cache throttles detection to one read per TTL: refreshed
/// eagerly once at app startup, re-read lazily past the TTL, and the Settings
/// probe (detect_system_proxy) re-seeds it whenever the user opens the proxy
/// page. So the OS proxy is picked up at launch, on menu open, and at most
/// every 5s in between — never more often.
static SYSTEM_PROXY_CACHE: std::sync::Mutex<Option<(std::time::Instant, Option<String>)>> = std::sync::Mutex::new(None);
const SYSTEM_PROXY_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);

fn resolve_system_proxy_url() -> Option<String> {
    if let Ok(guard) = SYSTEM_PROXY_CACHE.lock() {
        if let Some((at, url)) = guard.as_ref() {
            if at.elapsed() < SYSTEM_PROXY_CACHE_TTL {
                return url.clone();
            }
        }
    }
    let detected = detect_system_proxy_url_uncached();
    if let Ok(mut guard) = SYSTEM_PROXY_CACHE.lock() {
        *guard = Some((std::time::Instant::now(), detected.clone()));
    }
    detected
}

/// Force a fresh OS read into the cache (startup + Settings probe path).
fn refresh_system_proxy_cache() {
    let detected = detect_system_proxy_url_uncached();
    if let Ok(mut guard) = SYSTEM_PROXY_CACHE.lock() {
        *guard = Some((std::time::Instant::now(), detected));
    }
}

#[cfg(test)]
mod system_proxy_cache_tests {
    use super::*;

    #[test]
    fn refresh_seeds_a_fresh_cache_entry() {
        refresh_system_proxy_cache();
        // The contract is the ENTRY, not the URL: on any platform the value
        // may legitimately be None (no OS proxy), but an explicit refresh
        // must leave a fresh timestamped entry for the request path to serve.
        let guard = SYSTEM_PROXY_CACHE.lock().unwrap();
        let (at, _) = guard.as_ref().expect("cache seeded by refresh");
        assert!(at.elapsed() < SYSTEM_PROXY_CACHE_TTL);
    }
}

fn valid_proxy_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    ["http://", "https://", "socks5://", "socks5h://"].iter().any(|prefix| lower.starts_with(prefix))
}

/// Rust secret slot holding the proxy password (desktop only). The username
/// travels with the proxy URL from the WebView; the password never does — it
/// is stored in ~/.pure/secrets.json and injected here just before use.
const PROXY_PASSWORD_SECRET_KEY: &str = "proxy.password";

/// Fill the missing password into a proxy URL whose username is already
/// embedded (`scheme://user@host:port` → `scheme://user:pass@host:port`).
/// Leaves the URL untouched when it already carries a password, has no
/// username, or no password is stored. reqwest percent-decodes the embedded
/// credentials, so reserved characters round-trip correctly.
fn resolve_proxy_auth(proxy_url: &str) -> String {
    let trimmed = proxy_url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let secrets = load_secrets().unwrap_or_else(|_| serde_json::json!({}));
    let password = secrets
        .get(PROXY_PASSWORD_SECRET_KEY)
        .and_then(|v| v.as_str());
    inject_proxy_password(trimmed, password)
}

/// Pure URL edit: fill a missing password into a username-bearing proxy URL.
/// Split from resolve_proxy_auth so it is unit-testable without touching the
/// on-disk secrets file.
fn inject_proxy_password(proxy_url: &str, password: Option<&str>) -> String {
    let mut url = match reqwest::Url::parse(proxy_url) {
        Ok(u) => u,
        Err(_) => return proxy_url.to_string(),
    };
    if url.password().is_some() || url.username().is_empty() {
        return proxy_url.to_string();
    }
    let Some(password) = password.filter(|p| !p.is_empty()) else {
        return proxy_url.to_string();
    };
    if url.set_password(Some(password)).is_ok() {
        return url.to_string();
    }
    proxy_url.to_string()
}

// ── LLM connection probe (Settings → LLM → 测试连接) ──
// Desktop probing goes through the SAME Rust network path as real chat_stream
// calls (reqwest + the configured proxy + secrets resolution), so a provider
// that works in chat can never fail the test — and a test failure is a real
// failure of the exact path the app will use. The WebView-fetch fallback stays
// for browser dev mode, where CORS is not an issue for the user.

// 跨 IPC 字段名与 TS 消费面对齐（camelCase）：此前三个探测结构体都按
// Rust 默认 snake_case 序列化，TS 侧读 latencyMs 恒为 undefined——测速
// 面板显示「undefined ms」、代理时延 EMA 学不到数（2026-10-31 判例）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LlmConnectionProbe {
    ok: bool,
    status: Option<u16>,
    latency_ms: u64,
    error: String,
    /// 404 降级：端点拿到了 HTTP 响应（连通层活着），只是不暴露 /models
    /// 列表——火山 Agent Plan 专属网关（/api/plan/v3）只开放推理端点，
    /// 实测 404 而 chat/completions 200。ok 保持 false（/models 判活语义
    /// 不动，下游能力探测不跑），UI 按 degraded 显示 ⚠ 而非 ✗。
    #[serde(default)]
    degraded: bool,
}

/// Models-list URL for one endpoint, by wire protocol. OpenAI-compatible
/// endpoints expose `{base}/models`; Anthropic-protocol paths put it under
/// `/v1/models` — a base already ending in /v1 (api.anthropic.com/v1) takes
/// the shortcut, a bare anthropic-compat base (minimaxi.com/anthropic) gets
/// /v1/models appended. 探测 URL 必须按协议构造：anthropic 端点上 /models
/// 可能根本不存在（404 会被误判成端点死）。
fn models_url_for(base_url: &str, anthropic: bool) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if anthropic {
        if base.ends_with("/v1") {
            format!("{}/models", base)
        } else {
            format!("{}/v1/models", base)
        }
    } else {
        format!("{}/models", base)
    }
}

/// GET {models URL} with the resolved key; 2xx is the only success. Split out
/// of the command so tests can drive it against a local mock server. Auth
/// headers go through apply_auth_headers — the SAME per-protocol split real
/// chats use (anthropic: x-api-key + anthropic-version; openai: Bearer). A
/// probe that only ever sent Bearer judged every anthropic/minimax endpoint
/// 401-dead while real chats worked — the capabilityProbe 前科, again.
async fn probe_llm_endpoint(
    client: reqwest::Client,
    url: &str,
    api_key: &str,
    anthropic: bool,
) -> LlmConnectionProbe {
    let started = std::time::Instant::now();
    let request = apply_auth_headers(client.get(url), anthropic, api_key)
        .header("User-Agent", BROWSER_UA);
    let response = match request.send().await {
        Ok(r) => r,
        Err(e) => {
            return LlmConnectionProbe {
                ok: false,
                status: None,
                latency_ms: started.elapsed().as_millis() as u64,
                error: format!("network error: {}", e),
                degraded: false,
            };
        }
    };
    let status = response.status().as_u16();
    let latency_ms = started.elapsed().as_millis() as u64;
    if status >= 200 && status < 300 {
        LlmConnectionProbe { ok: true, status: Some(status), latency_ms, error: String::new(), degraded: false }
    } else if status == 401 || status == 403 {
        LlmConnectionProbe {
            ok: false,
            status: Some(status),
            latency_ms,
            error: format!("HTTP {} — API key rejected", status),
            degraded: false,
        }
    } else if status == 404 {
        // 404 ≠ 端点死：拿到响应说明 TCP/TLS/HTTP 全通，只是这个端点不提供
        // /models（火山 Agent Plan 专属网关实测：/models 404 空 body 而
        // chat/completions 200）。降级上报，别把能聊天的端点判成连不上。
        LlmConnectionProbe {
            ok: false,
            status: Some(status),
            latency_ms,
            error: "HTTP 404 — endpoint does not expose /models (inference may still work)".to_string(),
            degraded: true,
        }
    } else {
        LlmConnectionProbe {
            ok: false,
            status: Some(status),
            latency_ms,
            error: format!("HTTP {}", status),
            degraded: false,
        }
    }
}

/// Test an LLM endpoint exactly like chat_stream would use it: same client
/// builder (timeout + proxy), same key resolution (explicit key wins, else the
/// named secret, legacy shared slot per allow_legacy_key_fallback), same
/// per-protocol auth headers, same proxy bypass rules. The GUI shows the probe
/// result and the model-availability ledger records it.
#[tauri::command]
async fn test_llm_connection(
    base_url: String,
    api_key: Option<String>,
    secret_key: Option<String>,
    proxy_url: Option<String>,
    fallback_proxy_url: Option<String>,
    proxy_bypass_providers: Option<Vec<String>>,
    provider: Option<String>,
    protocol: Option<String>,
    allow_legacy_key_fallback: Option<bool>,
) -> Result<LlmConnectionProbe, String> {
    let api_key = api_key.unwrap_or_default();
    let secret_key = secret_key.unwrap_or_default();
    let proxy_url = proxy_url.unwrap_or_default();
    let proxy_bypass_providers = proxy_bypass_providers.unwrap_or_default();
    let provider = provider.unwrap_or_default();
    let anthropic = protocol.unwrap_or_default().eq_ignore_ascii_case("anthropic");
    let secrets = load_secrets()?;
    let resolved_key =
        resolve_api_key(&secrets, &api_key, &secret_key, allow_legacy_key_fallback.unwrap_or(true));
    let effective_proxy = if proxy_url.trim().is_empty()
        || proxy_matches(&provider, &proxy_bypass_providers)
    {
        None
    } else {
        Some(proxy_url.trim())
    };
    let client = build_http_client(std::time::Duration::from_secs(8), effective_proxy)?;
    let url = models_url_for(&base_url, anthropic);
    let probe = probe_llm_endpoint(client, &url, &resolved_key, anthropic).await;
    // One-shot opposite-route fallback, mirroring chat_stream: a probe that
    // failed on the primary route gets exactly one attempt on the alternate
    // route before the result is reported. Without this the button measures
    // a dead route while real chats would have self-healed. A 404-degraded
    // result skips the retry — the endpoint's answer is deterministic (no
    // /models regardless of route), a second request only doubles the wait.
    if probe.ok || probe.degraded {
        return Ok(probe);
    }
    let fallback_spec = fallback_proxy_url.as_deref().map(str::trim);
    // "" = direct; skip when the alternate route IS the primary route.
    let alternate = match fallback_spec {
        Some("") => None,
        Some(spec) => Some(spec),
        None => return Ok(probe),
    };
    if alternate == effective_proxy {
        return Ok(probe);
    }
    let fallback_client = build_http_client(std::time::Duration::from_secs(8), alternate)?;
    Ok(probe_llm_endpoint(fallback_client, &url, &resolved_key, anthropic).await)
}

/// 代理 endpoint 健康探测（期2 路由脑，2026-10-30）：经代理请求一个轻量
/// 稳定端点，拿到任何 HTTP 响应头 = 代理全链路活着（TCP+代理协议+外联）；
/// 连接层失败 = 死。用户口径：代理是可选工具，配置挂了要及时识别，但不该
/// 让真实对话流量去交学费——3s 总超时，由 UI 在启动/定期/失败后触发。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ProxyProbe {
    ok: bool,
    latency_ms: u64,
    error: String,
}

#[tauri::command]
async fn probe_proxy(proxy_url: String) -> Result<ProxyProbe, String> {
    let url = proxy_url.trim().to_string();
    if url.is_empty() {
        return Err("proxy url is empty".into());
    }
    let client = build_http_client(std::time::Duration::from_secs(3), Some(url.as_str()))?;
    let started = std::time::Instant::now();
    // generate_204：轻、稳、无副作用。「拿到响应」就证明代理在工作，状态码
    // 不参与判定——就算目标端点被目标网络屏蔽，经代理拿到响应仍证代理活着。
    match client.get("https://www.gstatic.com/generate_204").send().await {
        Ok(resp) => Ok(ProxyProbe {
            ok: true,
            latency_ms: started.elapsed().as_millis() as u64,
            error: format!("HTTP {}", resp.status().as_u16()),
        }),
        Err(e) => Ok(ProxyProbe {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            error: e.to_string(),
        }),
    }
}

/// 预热一条 LLM 物理路（direct 或 proxy）的 TCP+TLS 会话：对端点 base 发一个
/// 5s 封顶的 GET。拿到任何响应（200/401/404 皆可）= 握手完成、连接已归还
/// client 的池——下一个真实请求复用同 origin 的热连接，省掉整段
/// DNS+TCP+TLS 握手。零 token 零计费，只有传输层被暖到。尽力而为：失败只
/// 返回 false，不进学习表（GET / 的失败不证路由死，判定权留给真实请求）。
async fn warm_llm_route(proxy_spec: Option<&str>, base_url: &str) -> Option<u128> {
    let client = match cached_llm_stream_client(proxy_spec) {
        Ok(c) => c,
        Err(_) => return None,
    };
    let url = base_url.trim().trim_end_matches('/');
    if url.is_empty() {
        return None;
    }
    // 耗时留痕（网络层蓝图 P0 前移刀）：warm 采样从纯探活升级为证据——
    // TS 侧把两路毫秒写进 warmPrior，冷启动选路按它定首选。GET 失败仍
    // 不证路由死：只丢样本，不产死期，判定权留给真实请求。
    let started = std::time::Instant::now();
    match client
        .get(url)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
    {
        Ok(_) => Some(started.elapsed().as_millis()),
        Err(_) => None,
    }
}

/// 在飞的 LLM 流式请求计数：预热循环跳过在飞 tick——真实请求本来就在锻炼
/// 同一个连接池，预热 GET 只会跟它抢连接。
static LLM_INFLIGHT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn llm_inflight() -> usize {
    LLM_INFLIGHT.load(std::sync::atomic::Ordering::SeqCst)
}

/// RAII 计数守卫：chat_stream 的每一条退出路径（正常完成/错误/取消）都经
/// Drop 归还计数，与 ChatCancelGuard 同纪律。
struct LlmInflightGuard;

impl Drop for LlmInflightGuard {
    fn drop(&mut self) {
        LLM_INFLIGHT.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// 预热 tick 的跳过判定（纯函数，可单测）：在飞流式请求存在时让路；没配
/// 端点（初始化早期）无事可做。
fn warm_skip_reason(inflight: usize, base_url: &str) -> Option<&'static str> {
    if inflight > 0 {
        return Some("inflight");
    }
    if base_url.trim().is_empty() {
        return Some("no-endpoint");
    }
    None
}

/// 后台预热两条物理路（直连 + 当前配置的代理）：TS 侧预热循环每 30s 调一次。
/// 池 idle 90s > 周期，热连接永不过期。流式中跳过（busy guard）。
/// 返回两路各自的毫秒耗时（失败为 null）——供 TS 侧 warmPrior 采样本。
#[tauri::command]
async fn warm_llm_routes(
    base_url: String,
    proxy_url: Option<String>,
) -> Result<serde_json::Value, String> {
    if let Some(reason) = warm_skip_reason(llm_inflight(), &base_url) {
        return Ok(serde_json::json!({ "skipped": reason }));
    }
    let direct_ms = warm_llm_route(None, &base_url).await;
    let proxy_ms = match proxy_url.as_deref().map(str::trim) {
        Some(spec) if !spec.is_empty() => warm_llm_route(Some(spec), &base_url).await,
        _ => None,
    };
    Ok(serde_json::json!({
        "direct": direct_ms.map(|ms| serde_json::json!({ "ok": true, "ms": ms })),
        "proxy": proxy_ms.map(|ms| serde_json::json!({ "ok": true, "ms": ms })),
    }))
}

#[cfg(test)]
mod llm_retry_tests {
    use super::*;

    #[tokio::test]
    async fn probe_proxy_rejects_empty_url_without_touching_the_network() {
        // 空地址是前端漏配的直接信号：显式 Err 而不是一次注定失败的网络探测。
        assert!(probe_proxy("   ".into()).await.is_err());
    }

    #[tokio::test]
    async fn warm_llm_routes_reports_unreachable_routes_as_null() {
        // 不可达端点：预热是尽力而为，耗时样本为 null 而不是 Err——循环不该被
        // 单次失败打断。GET 失败不证路由死，TS 侧不为此写任何学习行。
        let r = warm_llm_routes("http://127.0.0.1:1".into(), None).await.unwrap();
        assert!(r["direct"].is_null());
        assert!(r["proxy"].is_null());
    }

    #[test]
    fn warm_skip_reason_covers_busy_and_missing_endpoint() {
        // 并行测试共享全局计数器，busy 分支在纯函数上钉，不碰 LLM_INFLIGHT。
        assert_eq!(warm_skip_reason(1, "https://api.deepseek.com"), Some("inflight"));
        assert_eq!(warm_skip_reason(0, "   "), Some("no-endpoint"));
        assert_eq!(warm_skip_reason(0, "  https://api.z.ai  "), None);
        assert_eq!(warm_skip_reason(3, ""), Some("inflight"));
    }

    #[test]
    fn retryable_status_classifies_transient_codes() {
        for code in [408u16, 409, 425, 429, 500, 502, 503, 504, 599] {
            assert!(retryable_status(code), "{code} should be retryable");
        }
        for code in [200u16, 301, 400, 401, 403, 404, 405, 422, 499] {
            assert!(!retryable_status(code), "{code} must NOT be retried");
        }
    }

    #[test]
    fn backoff_grows_exponentially_and_caps() {
        let d1 = sleep_backoff(1, None).as_millis();
        let d2 = sleep_backoff(2, None).as_millis();
        let d3 = sleep_backoff(3, None).as_millis();
        // ~800 / ~1600 / ~3200 with jitter ±250ms.
        assert!((d1 as u64) >= 800 && (d1 as u64) <= 1_050, "d1: {d1}");
        assert!((d2 as u64) >= 1_600 && (d2 as u64) <= 1_900, "d2: {d2}");
        assert!((d3 as u64) >= 3_200 && (d3 as u64) <= 3_450, "d3: {d3}");
        // Far-out attempts cap at LLM_RETRY_MAX_MS + jitter.
        let far = sleep_backoff(20, None).as_millis() as u64;
        assert!(far <= LLM_RETRY_MAX_MS + 250, "far: {far}");
    }

    #[test]
    fn retry_after_header_wins_and_is_bounded() {
        assert_eq!(parse_retry_after_secs("3"), Some(std::time::Duration::from_secs(3)));
        // Bounded: a 60s retry-after stalls only ~15s at most.
        assert_eq!(parse_retry_after_secs("60"), Some(std::time::Duration::from_secs(15)));
        assert_eq!(parse_retry_after_secs("abc"), None);
        assert_eq!(parse_retry_after_secs(""), None);
    }

    #[test]
    fn backoff_honors_retry_after() {
        let via_header = sleep_backoff(2, Some(std::time::Duration::from_secs(4))).as_millis() as u64;
        assert!(via_header >= 4_000 && via_header <= 4_250, "via_header: {via_header}");
    }

    #[test]
    fn stream_failure_retries_only_before_any_output() {
        assert!(should_retry_stream_failure(false, 1));
        assert!(should_retry_stream_failure(false, 2));
        assert!(!should_retry_stream_failure(false, 3));
        assert!(!should_retry_stream_failure(true, 1));
    }
}

#[cfg(test)]
mod llm_route_switch_tests {
    use super::*;
    use std::io::Read as _;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// 一个「接受连接、读完请求后立刻断开」的服务器：客户端拿到的是连接层
    /// 错误（而不是某个状态码），正是「这条出口不通」在代码里的样子。
    fn spawn_dropping_server() -> (std::net::SocketAddr, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let accepted = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&accepted);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                counter.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
            }
        });
        (addr, accepted)
    }

    fn chat_client() -> reqwest::Client {
        build_llm_stream_client_resolved(None).expect("client")
    }

    fn chat_body() -> serde_json::Value {
        serde_json::json!({"model": "m", "messages": [], "stream": true})
    }

    /// 配了反向路由时，首选出口的连接层失败必须立刻换路，而不是在原出口上
    /// 退避重试（静默丢包下那是 10s 连接超时 × 3 + 退避 ≈ 32s 才轮到代理）。
    #[tokio::test]
    async fn connection_failure_switches_route_instead_of_retrying_the_dead_route() {
        let (addr, accepted) = spawn_dropping_server();
        let url = format!("http://{}/chat/completions", addr);
        let result = send_chat_request(&chat_client(), &url, &chat_body(), false, "k", false, false, None).await;
        assert!(result.is_err(), "a dropped connection must fail");
        assert_eq!(
            accepted.load(Ordering::SeqCst),
            1,
            "有反向路由时不应在原出口上重试"
        );
    }

    /// 只有一条出口（没配代理）时保留原有的退避重试阶梯——没有别的路可换。
    #[tokio::test]
    async fn single_route_keeps_the_backoff_retry_ladder() {
        let (addr, accepted) = spawn_dropping_server();
        let url = format!("http://{}/chat/completions", addr);
        let result = send_chat_request(&chat_client(), &url, &chat_body(), false, "k", true, false, None).await;
        assert!(result.is_err());
        assert_eq!(
            accepted.load(Ordering::SeqCst),
            LLM_RETRY_MAX_ATTEMPTS as usize,
            "只有一条出口时保留退避重试"
        );
    }
}

#[cfg(test)]
mod tls_verify_tests {
    use super::*;

    /// 四例共享全局流客户端池与 TLS 开关，并行时互相清池打爆断言
    /// （CI 上 evict 断言 len==2 与 set_tls_verify 的清池并发赛跑），
    /// 串行锁强制同一时刻只有一例在动共享状态。
    static SERIAL: std::sync::OnceLock<StdMutex<()>> = std::sync::OnceLock::new();
    fn serial() -> &'static StdMutex<()> {
        SERIAL.get_or_init(|| StdMutex::new(()))
    }


    /// 开关默认关闭（不校验证书）：内网 TLS 拦截网关的自签根证书不在系统
    /// 信任库里，严格校验会让每个外部 LLM 调用直接 "certificate verify
    /// failed"——这是设置项选默认不校验的动机（用户口径：默认打开=不校验）。
    #[test]
    fn tls_verification_is_off_by_default() {
        let _serial = serial().lock().unwrap();
        // 先显式归位，避免与其他测试的写入顺序耦合。
        TLS_VERIFY.store(false, std::sync::atomic::Ordering::Relaxed);
        assert!(!tls_verify_enabled());
        // builder 在默认策略下必须能构建出客户端（danger_accept_invalid_certs(true)）。
        let client = build_llm_stream_client_resolved(None).expect("client builds under default (no-verify)");
        let _ = client;
        let client2 = finalize_http_client(reqwest::Client::builder(), None).expect("finalize builds under default");
        let _ = client2;
    }

    /// 切到「校验」后客户端仍可构建，且 set_tls_verify 必须清空流客户端缓存
    /// ——缓存 key 不含 TLS 标志，不清池的话旧 client 会继续带着旧策略。
    #[test]
    fn set_tls_verify_clears_the_stream_client_cache() {
        let _serial = serial().lock().unwrap();
        TLS_VERIFY.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(tls_verify_enabled());
        let _ = finalize_http_client(reqwest::Client::builder(), None).expect("verify mode builds too");

        // 填充缓存（direct 项），开关一翻必须被清掉。
        let _ = cached_llm_stream_client(None).expect("populate cache");
        assert!(!llm_stream_clients().lock().unwrap().is_empty(), "cache holds the client before the toggle");

        set_tls_verify(false).expect("set_tls_verify");
        assert!(llm_stream_clients().lock().unwrap().is_empty(), "cache must be cleared so new clients pick up the new policy");
        assert!(!tls_verify_enabled());

        // 复位为默认，不污染后续测试。
        TLS_VERIFY.store(false, std::sync::atomic::Ordering::Relaxed);
    }

    /// reset_llm_stream_clients 单独可用（adapter 网络错误后的自救路径）。
    #[test]
    fn reset_llm_stream_clients_clears_the_cache() {
        let _serial = serial().lock().unwrap();
        let _ = cached_llm_stream_client(None).expect("populate cache");
        assert!(!llm_stream_clients().lock().unwrap().is_empty());
        reset_llm_stream_clients().expect("reset");
        assert!(llm_stream_clients().lock().unwrap().is_empty());
    }

    /// failover 卫生（2026-10-29）：evict 只按 key 精确清 primary 的池，
    /// 另一条路（刚被 clone 出来正要拨号的 fallback）不受牵连。
    #[test]
    fn evict_llm_stream_client_drops_only_the_targeted_route() {
        let _serial = serial().lock().unwrap();
        let _ = cached_llm_stream_client(None).expect("populate direct");
        let _ = cached_llm_stream_client(Some("http://127.0.0.1:9")).expect("populate proxy");
        assert_eq!(llm_stream_clients().lock().unwrap().len(), 2, "both routes cached");

        evict_llm_stream_client(None);
        let map = llm_stream_clients().lock().unwrap();
        assert!(!map.contains_key("direct"), "primary's dead pool is gone");
        assert!(map.contains_key("http://127.0.0.1:9"), "fallback's entry survives");
        drop(map);

        // 复位，不污染后续测试。
        reset_llm_stream_clients().expect("cleanup");
    }
}

#[cfg(test)]
mod llm_probe_tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;

    /// Minimal one-shot HTTP server serving a canned status line + JSON body.
    fn spawn_mock_server(status_line: &'static str, body: &'static str) -> (std::net::SocketAddr, std::thread::JoinHandle<()>) {
        let (addr, handle) = spawn_mock_server_capture(status_line, body);
        // Discard the captured request — callers that don't assert on it still
        // get the same serve-then-close behavior.
        let handle = std::thread::spawn(move || {
            let _ = handle.join();
        });
        (addr, handle)
    }

    /// Same as spawn_mock_server, but the thread RETURNS the raw request bytes
    /// so tests can assert on the headers the probe actually sent (auth-header
    /// parity with chat_stream is the whole point of the split).
    fn spawn_mock_server_capture(status_line: &'static str, body: &'static str) -> (std::net::SocketAddr, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = std::thread::spawn(move || {
            for stream in listener.incoming().take(1) {
                if let Ok(mut s) = stream {
                    // Read the request first (the client waits for its bytes to
                    // be consumed before trusting the response), then reply.
                    let mut buf = [0u8; 8192];
                    let n = s.read(&mut buf).unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).to_string();
                    let resp = format!(
                        "{}\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                        status_line,
                        body.len(),
                        body
                    );
                    let _ = s.write_all(resp.as_bytes());
                    let _ = s.shutdown(std::net::Shutdown::Write);
                    return request;
                }
            }
            String::new()
        });
        (addr, handle)
    }

    #[tokio::test]
    async fn reports_2xx_as_ok_with_latency() {
        let (addr, handle) = spawn_mock_server("HTTP/1.1 200 OK", "{\"data\":[]}");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(client, &format!("http://{}/v1/models", addr), "sk-test", false).await;
        handle.join().unwrap();
        assert!(probe.ok, "probe error: {}", probe.error);
        assert_eq!(probe.status, Some(200));
        assert!(probe.error.is_empty());
    }

    #[tokio::test]
    async fn reports_401_as_key_rejected() {
        let (addr, handle) = spawn_mock_server("HTTP/1.1 401 Unauthorized", "{}");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(client, &format!("http://{}/v1/models", addr), "sk-bad", false).await;
        handle.join().unwrap();
        assert!(!probe.ok, "probe error: {}", probe.error);
        assert_eq!(probe.status, Some(401));
        assert!(probe.error.contains("API key rejected"));
        assert!(!probe.degraded);
    }

    /// 404 降级（2026-11-14）：火山 Agent Plan 专属网关 /api/plan/v3 不暴露
    /// /models（404 空 body）而 chat/completions 200——端点连通层活着，
    /// 只是没有模型列表。必须报 degraded 而非普通失败，UI 才能显示 ⚠。
    #[tokio::test]
    async fn reports_404_as_degraded_not_dead() {
        // 空 body（火山实测形态）与 JSON body 都按降级算：404 的语义由状态
        // 码决定，与响应体无关。
        let (addr, handle) = spawn_mock_server("HTTP/1.1 404 Not Found", "");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(client, &format!("http://{}/v1/models", addr), "sk-test", false).await;
        handle.join().unwrap();
        assert!(!probe.ok);
        assert!(probe.degraded);
        assert_eq!(probe.status, Some(404));
        assert!(probe.error.contains("/models"));

        let (addr, handle) = spawn_mock_server("HTTP/1.1 404 Not Found", "{\"error\":\"no route\"}");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(client, &format!("http://{}/v1/models", addr), "sk-test", false).await;
        handle.join().unwrap();
        assert!(probe.degraded, "probe error: {}", probe.error);
    }

    #[tokio::test]
    async fn reports_5xx_and_network_errors_as_failures() {
        let (addr, handle) = spawn_mock_server("HTTP/1.1 500 Internal Server Error", "{}");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(client, &format!("http://{}/v1/models", addr), "sk-test", false).await;
        handle.join().unwrap();
        assert!(!probe.ok);
        assert_eq!(probe.status, Some(500));

        // Connection refused → network error, no status.
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(client, "http://127.0.0.1:1/models", "sk-test", false).await;
        assert!(!probe.ok);
        assert_eq!(probe.status, None);
        assert!(probe.error.contains("network error"));
    }

    #[tokio::test]
    async fn resolves_key_from_secrets_when_not_passed() {
        // The command-level resolution (resolve_api_key) must prefer the
        // explicit key and fall back to the named secret — mirroring chat_stream.
        let secrets = serde_json::json!({ "llm.apiKey": "secret-key" });
        assert_eq!(resolve_api_key(&secrets, "", "", false), "secret-key");
        assert_eq!(resolve_api_key(&secrets, "explicit", "", false), "explicit");
        assert_eq!(resolve_api_key(&secrets, "", "llm.apiKey.custom", false), "");
        let secrets2 = serde_json::json!({ "llm.apiKey.custom": "custom-key" });
        assert_eq!(resolve_api_key(&secrets2, "", "llm.apiKey.custom", true), "custom-key");
    }

    /// 协议分流（v2 阻塞项回归锁）：anthropic 协议探测必须发 x-api-key +
    /// anthropic-version、不发 Bearer——此前恒发 Bearer，anthropic/minimax
    /// 端点被探成 401-dead 而真实对话全通。
    #[tokio::test]
    async fn anthropic_probe_sends_x_api_key_not_bearer() {
        let (addr, handle) =
            spawn_mock_server_capture("HTTP/1.1 200 OK", "{\"data\":[]}");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(
            client,
            &format!("http://{}/v1/models", addr),
            "sk-anthropic",
            true,
        )
        .await;
        let request = handle.join().unwrap();
        assert!(probe.ok, "probe error: {}", probe.error);
        let lower = request.to_lowercase();
        assert!(lower.contains("x-api-key: sk-anthropic"), "request: {}", request);
        assert!(lower.contains("anthropic-version"), "request: {}", request);
        assert!(!lower.contains("authorization: bearer"), "request: {}", request);
    }

    /// openai 协议保持 Bearer；空 key 两种协议都不带头（与 apply_auth_headers
    /// 一致：空值头比缺头更糟）。
    #[tokio::test]
    async fn openai_probe_sends_bearer_and_empty_key_sends_none() {
        let (addr, handle) =
            spawn_mock_server_capture("HTTP/1.1 200 OK", "{\"data\":[]}");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(
            client,
            &format!("http://{}/v1/models", addr),
            "sk-test",
            false,
        )
        .await;
        let request = handle.join().unwrap();
        assert!(probe.ok, "probe error: {}", probe.error);
        let lower = request.to_lowercase();
        assert!(lower.contains("authorization: bearer sk-test"), "request: {}", request);

        let (addr, handle) =
            spawn_mock_server_capture("HTTP/1.1 200 OK", "{\"data\":[]}");
        let client = build_http_client(std::time::Duration::from_secs(5), None).unwrap();
        let probe = probe_llm_endpoint(client, &format!("http://{}/v1/models", addr), "", true).await;
        let request = handle.join().unwrap();
        assert!(probe.ok, "probe error: {}", probe.error);
        let lower = request.to_lowercase();
        assert!(!lower.contains("x-api-key:"), "request: {}", request);
        assert!(!lower.contains("authorization:"), "request: {}", request);
        assert!(lower.contains("anthropic-version"), "request: {}", request);
    }

    /// models URL 按协议构造：/v1 结尾走捷径，裸 anthropic 路径补 /v1/models，
    /// openai 沿用 {base}/models。
    #[test]
    fn models_url_follows_protocol() {
        assert_eq!(
            models_url_for("https://api.anthropic.com/v1", true),
            "https://api.anthropic.com/v1/models"
        );
        assert_eq!(
            models_url_for("https://api.minimaxi.com/anthropic", true),
            "https://api.minimaxi.com/anthropic/v1/models"
        );
        assert_eq!(
            models_url_for("https://api.anthropic.com/v1/", true),
            "https://api.anthropic.com/v1/models"
        );
        assert_eq!(
            models_url_for("https://api.deepseek.com", false),
            "https://api.deepseek.com/models"
        );
        assert_eq!(
            models_url_for("https://api.moonshot.cn/v1", false),
            "https://api.moonshot.cn/v1/models"
        );
    }
}

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command as TokioCommand};

use base64::Engine as _;

#[cfg(target_os = "macos")]
use objc2::msg_send;
#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2::runtime::{AnyObject, Bool};
#[cfg(target_os = "macos")]
use objc2::ClassType;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSWorkspace};
#[cfg(target_os = "macos")]
use objc2_av_foundation::{
    AVCaptureDevice, AVAuthorizationStatus, AVMediaType, AVMediaTypeAudio, AVMediaTypeVideo,
};
#[cfg(target_os = "macos")]
use objc2_core_location::{CLAuthorizationStatus, CLLocationManager};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSDictionary, NSString};
#[cfg(target_os = "macos")]
use block2::RcBlock;

#[cfg(target_os = "windows")]
use png::{BitDepth, ColorType, Encoder};
#[cfg(target_os = "windows")]
use std::os::windows::ffi::OsStrExt;
#[cfg(target_os = "windows")]
use windows_sys::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
    DIB_RGB_COLORS,
};
#[cfg(target_os = "windows")]
use windows_sys::Win32::UI::Shell::{SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON};
#[cfg(target_os = "windows")]
use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, ICONINFO};

// ═══════════════════════════════════════════════════════════════════════════════
//  MCP Subprocess Manager
// ═══════════════════════════════════════════════════════════════════════════════

struct McpHandle {
    child: tokio::sync::Mutex<Child>,
    stdin: tokio::sync::Mutex<tokio::process::ChildStdin>,
    stdout: tokio::sync::Mutex<BufReader<tokio::process::ChildStdout>>,
}

type McpRegistry = tokio::sync::Mutex<BTreeMap<String, Arc<McpHandle>>>;

fn mcp_key(session_id: &str, name: &str) -> String {
    format!("{}:{}", session_id, name)
}

/// Augment a PATH with the common per-user runtime dirs (bun, npm global,
/// Homebrew, nvm/cargo/volta/fnm/asdf installs) plus the system defaults. A
/// Finder-launched app inherits a minimal PATH (/usr/bin:/bin:…) that omits
/// per-user runtimes, so MCP servers launched with bunx/npx would fail to
/// spawn without this. `existing` is the caller-supplied or inherited PATH to
/// preserve as the base.
fn augmented_mcp_path(existing: Option<&str>) -> String {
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
const MCP_RESPONSE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(600);

async fn mcp_call_inner(handle: &McpHandle, request: &str) -> Result<String, String> {
    mcp_call_inner_with_deadline(handle, request, MCP_RESPONSE_DEADLINE).await
}

async fn mcp_call_inner_with_deadline(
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
fn expand_tilde_with(path: &str, home: &str) -> String {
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

fn expand_tilde(path: &str) -> PathBuf {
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
fn resolve(workspace: &str, path: &str) -> Result<PathBuf, String> {
    let workspace_path = PathBuf::from(workspace.trim());
    if workspace_path.as_os_str().is_empty() {
        return Err("workspace is required".to_string());
    }
    let requested_path = expand_tilde(path.trim());
    if requested_path.as_os_str().is_empty() {
        return Err("path is required".to_string());
    }
    path_policy::resolve_workspace_path(&workspace_path, &requested_path)
}

fn has_symlink_component(workspace: &str, path: &str) -> bool {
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
const READ_FILE_HEAD_LINES: usize = 2000;
const READ_FILE_HEAD_MAX_CHARS: usize = 32_000;
// 显式范围（startLine/endLine）输出预算（2026-11-17），TS 侧同款在
// readFileHead.ts（READ_FILE_LINE_MAX_CHARS / READ_FILE_RANGE_MAX_CHARS）：
// 范围请求本身也可能大到撞引擎 40k 盲截，盲截 notice 的「请用
// startLine/endLine」对刚做过这件事的模型是循环指路。
const READ_FILE_LINE_MAX_CHARS: usize = 2_000;
const READ_FILE_RANGE_MAX_CHARS: usize = 32_000;

/// 显式范围的输出预算与行截断。TS 侧单源 readFileHead.ts 的
/// readFileRangeSlice / readFileRangeFooter，常数、行截断标记与续读脚注逐字
/// 镜像，改必须同步：
///  - 小范围（≤32k 字符且无行内超长）逐字返回，与旧版零漂移；
///  - 行内超长（minified JS / 单行 JSON）按 2000 字符截断加标记——整行过桥
///    只会烧 IPC 再被盲截，标记让模型至少知道这行有多长；
///  - 整体超预算按行截断，追加续读脚注（总行数 + 已显示 + 续读起点）。
fn format_numbered_lines(lines: &[String], start_line: usize) -> String {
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
fn gutter_prefix_len(line: &str) -> Option<usize> {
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
fn strip_line_number_gutter(text: &str) -> Option<String> {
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

fn line_range_at(text: &str, index: usize, replacement: &str) -> (usize, usize) {
    let cut = index.min(text.len());
    let before = &text[..cut];
    let start_line = before.bytes().filter(|b| *b == b'\n').count() + 1;
    let end_line = start_line + replacement.bytes().filter(|b| *b == b'\n').count();
    (start_line, end_line)
}

/// 改动回显：带行号的 ±3 行窗口，最多 10 行（与 shared/lineGutter.ts 同参数）。
fn format_edit_hunk(text: &str, start_line: usize, end_line: usize) -> String {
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

fn finish_explicit_range(kept: Vec<String>, range_start: usize, line_numbers: bool) -> String {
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
fn is_background_log_path(path: &str) -> bool {
    let base = path.rsplit(['/', '\\']).next().unwrap_or("");
    base.starts_with("pure-bg-") && base.ends_with(".log")
}

#[tauri::command]
async fn read_file(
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

fn read_file_impl(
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

const OUTLINE_MAX_SYMBOLS: usize = 120;
const OUTLINE_MAX_LINE_CHARS: usize = 160;

fn outline_family(path: &str) -> &'static str {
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
fn outline_non_declaration(line: &str) -> bool {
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

fn outline_matches(path: &str, line: &str) -> bool {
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

fn symbol_outline(text: &str, path: &str) -> String {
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
fn slice_read_file_text(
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
const READ_FILE_MAGIC_PROBE_BYTES: usize = 8 * 1024;

/// 这些格式的正文必须整份参与解析（zip 目录 / pdf 流 / rtf / OLE），不能按
/// 行切窗；二进制（含 NUL 的字节）连「按 0x0A 分行」都不成立——包括 UTF-16
/// 文本，它的编码判定依赖整份字节。
fn needs_full_extraction(head: &[u8], ext: &str) -> bool {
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

fn read_text_range_prefix(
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
fn strip_line_terminator(line: &[u8]) -> &[u8] {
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
async fn path_info(workspace: String, path: String) -> Result<serde_json::Value, String> {
    run_blocking(move || path_info_impl(&workspace, &path)).await
}

fn path_info_impl(workspace: &str, path: &str) -> Result<serde_json::Value, String> {
    let full = resolve(workspace, path)?;
    Ok(serde_json::json!({
        "exists": full.exists(),
        "isDirectory": full.is_dir(),
        "size": full.metadata().map(|metadata| metadata.len()).unwrap_or(0),
        "isSymlink": has_symlink_component(workspace, path),
    }))
}

#[tauri::command]
async fn remove_path(workspace: String, path: String, recursive: Option<bool>) -> Result<String, String> {
    run_blocking(move || remove_path_impl(workspace, path, recursive)).await
}

fn remove_path_impl(workspace: String, path: String, recursive: Option<bool>) -> Result<String, String> {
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
    Ok(format!("Removed: {}", path))
}

// File-mutating commands run through run_blocking like the read/search family:
// Tauri executes sync (`fn`) commands inline on the main thread, and on Windows
// (slow NTFS metadata + Defender filtering + CRLF making edit_file do full-file
// passes) a batch of writes there freezes the whole WebView — no input, and the
// CloseRequested handler never runs, so the window cannot even be closed.
#[tauri::command]
async fn write_file(
    workspace: String,
    path: String,
    content: String,
    append: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || write_file_impl(&workspace, &path, &content, append)).await
}

fn write_file_impl(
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
        // 累计锚点（2026-11-17 大文件分段写判例）：append 分段写是教过的策略，
        // 但结果只报本次字节数——模型续写时不知道文件已有多大。「file now」
        // 就是那个锚（与 NodeToolAdapter 同款）。
        let total = fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
        Ok(format!("Appended {} bytes to {} (file now {} bytes)", content.len(), path, total))
    } else {
        fs::write(&full, &content).map_err(|e| format!("write_file: {}", e))?;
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
async fn read_file_current(workspace: String, path: String) -> Result<Option<String>, String> {
    run_blocking(move || read_file_current_impl(&workspace, &path)).await
}

/// 主树此刻的内容；文件不存在回 None（create 的前像/回滚删除的依据）。
/// 非 UTF-8 诚实拒绝：拿 lossy 结果去对账会让三路判定的哈希对不上。
fn read_file_current_impl(workspace: &str, path: &str) -> Result<Option<String>, String> {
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
async fn write_file_atomic(workspace: String, path: String, content: String) -> Result<(), String> {
    run_blocking(move || write_file_atomic_impl(&workspace, &path, &content)).await
}

fn write_file_atomic_impl(workspace: &str, path: &str, content: &str) -> Result<(), String> {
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
    Ok(())
}

/// 同目录 rename 覆盖。Windows 的 `fs::rename` 不能替换已存在的目标
/// （ERROR_ALREADY_EXISTS），所以 Windows 走 `MoveFileExW(REPLACE_EXISTING)`。
#[cfg(not(target_os = "windows"))]
fn replace_file(tmp: &Path, target: &Path) -> std::io::Result<()> {
    fs::rename(tmp, target)
}

#[cfg(target_os = "windows")]
fn replace_file(tmp: &Path, target: &Path) -> std::io::Result<()> {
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
async fn remove_file_atomic(workspace: String, path: String) -> Result<(), String> {
    run_blocking(move || remove_file_atomic_impl(&workspace, &path)).await
}

/// 删除（create 的回滚）；文件已不存在视为幂等成功。
fn remove_file_atomic_impl(workspace: &str, path: &str) -> Result<(), String> {
    let full = resolve(workspace, path)?;
    if has_symlink_component(workspace, path) {
        return Err(format!("refusing to remove a symlink path: {}", path));
    }
    match fs::remove_file(&full) {
        Ok(()) => Ok(()),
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
async fn copy_file(workspace: String, src: String, dst: String) -> Result<String, String> {
    run_blocking(move || copy_file_impl(&workspace, &src, &dst)).await
}

fn copy_file_impl(workspace: &str, src: &str, dst: &str) -> Result<String, String> {
    let src_full = resolve(workspace, src)?;
    let dst_full = resolve(workspace, dst)?;
    if !src_full.exists() {
        return Err(format!("copy_file: source does not exist: {}", src));
    }
    if let Some(parent) = dst_full.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    fs::copy(&src_full, &dst_full).map_err(|e| format!("copy_file: {}", e))?;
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
async fn write_file_stream(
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
fn write_file_stream_inner_blocking(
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
async fn save_file(path: String, content: String) -> Result<(), String> {
    run_blocking(move || save_file_impl(&path, &content)).await
}

fn save_file_impl(path: &str, content: &str) -> Result<(), String> {
    let p = PathBuf::from(path);
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
        }
    }
    fs::write(&p, content).map_err(|e| format!("save_file: {}", e))?;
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
fn resolve_document_path(spec: &str, workspace: &str, home: &str) -> String {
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
async fn save_file_binary(
    path: String,
    data_base64: String,
    workspace: Option<String>,
) -> Result<String, String> {
    run_blocking(move || save_file_binary_impl(path, data_base64, workspace)).await
}

fn save_file_binary_impl(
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
    Ok(p.to_string_lossy().into_owned())
}

#[tauri::command]
async fn edit_file(
    workspace: String,
    path: String,
    old_string: String,
    new_string: String,
    allow_multiple: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || edit_file_impl(&workspace, &path, &old_string, &new_string, allow_multiple)).await
}

fn edit_file_impl(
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
fn search_one_file(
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
async fn search_files(
    workspace: String,
    pattern: String,
    path: Option<String>,
    file_pattern: Option<String>,
    max_results: Option<usize>,
    case_sensitive: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || search_files_impl(workspace, pattern, path, file_pattern, max_results, case_sensitive)).await
}

fn search_files_impl(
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
fn is_cjk_stop_char(c: char) -> bool {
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
fn tokenize_find_query(query: &str) -> Vec<String> {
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
async fn find_files(
    workspace: String,
    query: String,
    path: Option<String>,
    file_pattern: Option<String>,
    max_results: Option<usize>,
    case_sensitive: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || find_files_impl(workspace, query, path, file_pattern, max_results, case_sensitive)).await
}

fn find_files_impl(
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
async fn code_searcher(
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

async fn code_searcher_inner(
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
async fn list_files(
    workspace: String,
    path: String,
    recursive: Option<bool>,
    max_results: Option<usize>,
    pattern: Option<String>,
) -> Result<String, String> {
    run_blocking(move || list_files_impl(workspace, path, recursive, max_results, pattern)).await
}

fn list_files_impl(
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
async fn glob_files(
    workspace: String,
    pattern: String,
    path: Option<String>,
    max_results: Option<usize>,
) -> Result<String, String> {
    run_blocking(move || glob_files_impl(workspace, pattern, path, max_results)).await
}

fn glob_files_impl(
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
        results.push(rel_path);
    }

    results.sort();
    if results.is_empty() {
        Ok(format!("No files matching \"{}\"", pattern))
    } else {
        Ok(results.join("\n"))
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Format-aware file text extraction
//  ═══════════════════════════════════════════════════════════════════════════════
//  read_file / search_files used to run bare fs::read_to_string: every non-UTF-8
//  file (GBK-encoded txt on Chinese Windows, UTF-16 exports) errored, and binary
//  formats (pdf / docx / xlsx) were either unreadable or silently skipped in
//  search. This module extracts human-readable text from the common local
//  formats so the model can actually read and search the user's files.

/// Hard cap for read_file. A file above this gets an actionable error (search
/// or a shell one-liner) instead of a multi-hundred-MB dump into the prompt.
const MAX_READ_BYTES: u64 = 64 * 1024 * 1024;
/// search_files skips files above this size (they would dominate the scan).
const MAX_SEARCH_FILE_BYTES: u64 = 32 * 1024 * 1024;

fn hex_digit(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        b'A'..=b'F' => b - b'A' + 10,
        _ => 16,
    }
}

/// Strip ANSI escape sequences and C0 control characters (keep \n \r \t) from
/// text that came out of a terminal or a log — color codes, clear-line, and OSC
/// sequences otherwise render as mojibake in the GUI and pollute the context.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            // ESC → consume an ANSI sequence (CSI `[5*…final`, OSC/DCS/APC/SOS/PM
            // `]…BEL/ST` string sequences, or a single following char).
            '\u{1b}' => {
                match chars.peek().copied() {
                    Some('[') => {
                        chars.next();
                        // CSI: params `[0-?]*`, intermediates `[ -/]*`, then a single final `[@-~]`.
                        while let Some(&n) = chars.peek() {
                            if n >= '\u{30}' && n <= '\u{3f}' { chars.next(); } else { break; }
                        }
                        while let Some(&n) = chars.peek() {
                            if n >= '\u{20}' && n <= '\u{2f}' { chars.next(); } else { break; }
                        }
                        chars.next(); // final byte
                    }
                    Some(']') | Some('P') | Some('_') | Some('^') | Some('X') => {
                        chars.next();
                        // OSC (`]`), DCS (`P`), APC (`_`), SOS (`^`), PM (`X`) —
                        // string sequences terminated by BEL (\u{07}) or ST (ESC \).
                        while let Some(&n) = chars.peek() {
                            if n == '\u{07}' || n == '\u{1b}' { break; }
                            chars.next();
                        }
                        if chars.peek() == Some(&'\u{07}') { chars.next(); }
                        else if chars.peek() == Some(&'\u{1b}') { chars.next(); chars.next(); }
                    }
                    _ => { chars.next(); }
                }
            }
            '\n' | '\r' | '\t' => out.push(c),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => { /* other C0 control → drop */ }
            other => out.push(other),
        }
    }
    out
}

/// Decode plain-text bytes with BOM detection and a CJK-friendly fallback
/// chain: UTF-8 strict → GB18030 (covers GBK, the ANSI default on Chinese
/// Windows) → Big5 → lossy Latin-1. encoding_rs decode never fails, so the
/// GB18030 step effectively catches every legacy-CJK file.
fn decode_text_bytes(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let (cow, used, had_errors) = encoding_rs::GB18030.decode(bytes);
    if !had_errors || used == encoding_rs::GB18030 {
        return cow.into_owned();
    }
    let (cow, _, _) = encoding_rs::BIG5.decode(bytes);
    cow.into_owned()
}

/// Collect the text content inside every `<tag>…</tag>` element of an XML
/// document (docx `<w:t>`, xlsx `<t>`, pptx `<a:t>`, odt `<text:p>`). Nested
/// tags are flattened; XML entities are decoded; paragraphs joined with \n.
fn xml_text_in_tag(xml: &str, tag: &str) -> String {
    use quick_xml::events::Event;
    use quick_xml::Reader;
    let mut reader = Reader::from_str(xml);
    let mut out: Vec<String> = Vec::new();
    let mut in_tag = false;
    let mut depth = 0usize;
    let mut pending = String::new();
    let mut buf = Vec::new();
    // quick-xml 0.38+ does NOT decode entities in the reader: `&amp;` arrives
    // as its own Event::GeneralRef and splits the surrounding text into
    // separate Text events. Accumulate fragments + refs verbatim and unescape
    // once per tag close, or the entity is lost entirely.
    let flush = |pending: &mut String, out: &mut Vec<String>| {
        let raw = std::mem::take(pending);
        let text = quick_xml::escape::unescape(&raw)
            .map(|cow| cow.into_owned())
            .unwrap_or(raw);
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }
    };
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                if e.name().as_ref() == tag.as_bytes() {
                    in_tag = true;
                    depth = 1;
                } else if in_tag {
                    depth += 1;
                }
            }
            Ok(Event::End(_)) => {
                if in_tag {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        in_tag = false;
                        flush(&mut pending, &mut out);
                    }
                }
            }
            Ok(Event::Text(t)) => {
                if in_tag {
                    if let Ok(text) = t.decode() {
                        pending.push_str(&text);
                    }
                }
            }
            Ok(Event::GeneralRef(r)) => {
                if in_tag {
                    // BytesRef carries only the entity NAME (`amp`, `#x1F`) —
                    // delimiters stripped. Normalize to `&name;` so the
                    // flush-time unescape can decode it.
                    let mut name = String::from_utf8_lossy(&r).into_owned();
                    if name.starts_with('&') {
                        name.remove(0);
                    }
                    if name.ends_with(';') {
                        name.pop();
                    }
                    pending.push('&');
                    pending.push_str(&name);
                    pending.push(';');
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    if in_tag {
        flush(&mut pending, &mut out);
    }
    out.join("\n")
}

/// Extract text from a single named XML entry of a ZIP container (docx/xlsx).
fn zip_entry_xml_text(bytes: &[u8], entry: &str, tag: &str) -> Option<String> {
    use std::io::Read as _;
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(cursor).ok()?;
    let mut file = archive.by_name(entry).ok()?;
    let mut xml = String::new();
    file.read_to_string(&mut xml).ok()?;
    Some(xml_text_in_tag(&xml, tag))
}

/// Extract text from every XML entry whose name matches `predicate` (pptx
/// slides, odt content). Returns None when the archive or all entries fail.
fn zip_entries_xml_text(bytes: &[u8], predicate: impl Fn(&str) -> bool, tag: &str) -> Option<String> {
    use std::io::Read as _;
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(cursor).ok()?;
    let mut out = String::new();
    let mut any = false;
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).ok()?;
        let name = file.name().to_string();
        if !predicate(&name) {
            continue;
        }
        let mut xml = String::new();
        if file.read_to_string(&mut xml).is_err() {
            continue;
        }
        let text = xml_text_in_tag(&xml, tag);
        if !text.trim().is_empty() {
            out.push_str(&text);
            out.push('\n');
            any = true;
        }
    }
    if any {
        Some(out)
    } else {
        None
    }
}

/// Read one ZIP entry as UTF-8 text (xlsx workbook / sheet / sharedStrings).
fn zip_read_text<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    entry: &str,
) -> Option<String> {
    use std::io::Read as _;
    let mut file = archive.by_name(entry).ok()?;
    let mut xml = String::new();
    file.read_to_string(&mut xml).ok()?;
    Some(xml)
}

/// quick-xml 0.38+ delivers entities as their own event; re-serialize as
/// `&name;` so a single unescape at cell/string close decodes them.
fn push_xml_ref(bytes: &[u8], out: &mut String) {
    let mut name = String::from_utf8_lossy(bytes).into_owned();
    if name.starts_with('&') {
        name.remove(0);
    }
    if name.ends_with(';') {
        name.pop();
    }
    out.push('&');
    out.push_str(&name);
    out.push(';');
}

fn unescape_xml(raw: &str) -> String {
    quick_xml::escape::unescape(raw)
        .map(|cow| cow.into_owned())
        .unwrap_or_else(|_| raw.to_string())
}

/// `<si>` entries of sharedStrings.xml, rich-text runs joined.
fn xlsx_shared_strings(xml: &str) -> Vec<String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut in_si = false;
    let mut in_t = false;
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => match e.name().as_ref() {
                b"si" => {
                    in_si = true;
                    current.clear();
                }
                b"t" if in_si => in_t = true,
                _ => {}
            },
            Ok(Event::End(e)) => match e.name().as_ref() {
                b"si" => {
                    out.push(unescape_xml(current.trim()));
                    current.clear();
                    in_si = false;
                }
                b"t" => in_t = false,
                _ => {}
            },
            Ok(Event::Text(t)) => {
                if in_t {
                    if let Ok(text) = t.decode() {
                        current.push_str(&text);
                    }
                }
            }
            Ok(Event::GeneralRef(r)) => {
                if in_t {
                    push_xml_ref(&r, &mut current);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    out
}

/// Sheet names in workbook order (`<sheet name="…" .../>`).
fn xlsx_sheet_names(xml: &str) -> Vec<String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut names: Vec<String> = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) if e.name().as_ref() == b"sheet" => {
                for attr in e.attributes().flatten() {
                    if attr.key.as_ref() == b"name" {
                        if let Ok(value) = attr.normalized_value(quick_xml::XmlVersion::Implicit1_0) {
                            names.push(value.into_owned());
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    names
}

/// One worksheet → one line per row, cells tab-separated. Covers shared
/// strings (`t="s"`), inline strings (`t="inlineStr"`, SheetJS's default),
/// numeric cells and cached formula values.
fn xlsx_sheet_text(xml: &str, shared: &[String]) -> String {
    use quick_xml::events::Event;
    use quick_xml::Reader;
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut rows: Vec<String> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell_type = String::new();
    let mut value = String::new();
    let mut in_value = false;
    let mut in_text = false;
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => match e.name().as_ref() {
                b"c" => {
                    cell_type.clear();
                    value.clear();
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref() == b"t" {
                            cell_type = String::from_utf8_lossy(&attr.value).into_owned();
                        }
                    }
                }
                b"v" => in_value = true,
                b"t" => in_text = true,
                _ => {}
            },
            Ok(Event::Text(t)) => {
                if in_value || in_text {
                    if let Ok(text) = t.decode() {
                        value.push_str(&text);
                    }
                }
            }
            Ok(Event::GeneralRef(r)) => {
                if in_value || in_text {
                    push_xml_ref(&r, &mut value);
                }
            }
            Ok(Event::End(e)) => match e.name().as_ref() {
                b"v" => in_value = false,
                b"t" => in_text = false,
                b"c" => {
                    let raw = unescape_xml(value.trim());
                    let text = if cell_type == "s" {
                        raw.parse::<usize>()
                            .ok()
                            .and_then(|index| shared.get(index))
                            .cloned()
                            .unwrap_or_default()
                    } else {
                        raw
                    };
                    if !text.is_empty() {
                        row.push(text);
                    }
                    value.clear();
                    cell_type.clear();
                }
                b"row" => {
                    if !row.is_empty() {
                        rows.push(std::mem::take(&mut row).join("\t"));
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    if !row.is_empty() {
        rows.push(row.join("\t"));
    }
    rows.join("\n")
}

/// `xl/worksheets/sheet<N>.xml` → N (workbook order = sheet order in practice).
fn worksheet_entry_index(name: &str) -> Option<usize> {
    name.strip_prefix("xl/worksheets/sheet")?
        .strip_suffix(".xml")?
        .parse()
        .ok()
}

/// Extract text from an xlsx/xlsm workbook. The old sharedStrings-only path
/// missed inline strings (SheetJS writes those by default) and numeric cells,
/// so those workbooks came back as an empty file. Reads every worksheet and
/// keeps the sheet name ahead of its rows.
fn xlsx_extract_text(bytes: &[u8]) -> (String, String) {
    const MAX_TEXT_CHARS: usize = 4_000_000;
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = match zip::ZipArchive::new(cursor) {
        Ok(archive) => archive,
        Err(_) => {
            return (
                String::new(),
                "XLSX 解析失败：不是有效的 ZIP/XLSX 文件。".to_string(),
            )
        }
    };
    let shared = zip_read_text(&mut archive, "xl/sharedStrings.xml")
        .map(|xml| xlsx_shared_strings(&xml))
        .unwrap_or_default();
    let names = zip_read_text(&mut archive, "xl/workbook.xml")
        .map(|xml| xlsx_sheet_names(&xml))
        .unwrap_or_default();
    let mut entries: Vec<(usize, String)> = (0..archive.len())
        .filter_map(|index| archive.by_index(index).ok().map(|file| file.name().to_string()))
        .filter_map(|name| worksheet_entry_index(&name).map(|index| (index, name)))
        .collect();
    entries.sort_by_key(|(index, _)| *index);
    if entries.is_empty() {
        // 非标准/部分损坏的容器：至少把 sharedStrings 里的文本交出去，
        // 不让旧版能读到的东西在改造后变成硬失败。
        let shared_text = shared
            .iter()
            .filter(|item| !item.trim().is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        if !shared_text.trim().is_empty() {
            return (shared_text, String::new());
        }
        return (
            String::new(),
            "XLSX 未提取到文本内容：找不到工作表（文件可能损坏，或不是有效的 Excel 文件）。"
                .to_string(),
        );
    }
    let mut out = String::new();
    for (position, (_, entry)) in entries.iter().enumerate() {
        let Some(xml) = zip_read_text(&mut archive, entry) else {
            continue;
        };
        let text = xlsx_sheet_text(&xml, &shared);
        if text.trim().is_empty() {
            continue;
        }
        if let Some(sheet_name) = names.get(position) {
            if !sheet_name.is_empty() {
                out.push_str(&format!("[工作表: {}]\n", sheet_name));
            }
        }
        out.push_str(&text);
        out.push('\n');
        if out.chars().count() >= MAX_TEXT_CHARS {
            out.push_str(&format!(
                "[... 表格内容超过 {} 字符，仅提取到这里]\n",
                MAX_TEXT_CHARS
            ));
            break;
        }
    }
    let text = out.trim().to_string();
    if text.is_empty() {
        (
            String::new(),
            "XLSX 未提取到文本内容（工作表可能只含图片/图表，或数据在图片里）。可用 execute_command 转换后读取，或截图后按图片读取。"
                .to_string(),
        )
    } else {
        (text, String::new())
    }
}

/// Locate every `stream … endstream` body in a PDF byte buffer (raw scan —
/// the lossy-string conversion would corrupt binary stream data).
fn pdf_streams(bytes: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 6 <= bytes.len() {
        if &bytes[i..i + 6] == b"stream" {
            let mut j = i + 6;
            if j < bytes.len() && bytes[j] == b'\r' {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'\n' {
                j += 1;
            }
            let start = j;
            if let Some(rel) = bytes[j..]
                .windows(9)
                .position(|w| w == b"endstream")
            {
                let mut end = j + rel;
                while end > start && matches!(bytes[end - 1], b'\n' | b'\r') {
                    end -= 1;
                }
                out.push(bytes[start..end].to_vec());
                i = j + rel + 9;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// Inflate a PDF stream: try zlib-wrapped first, then raw deflate (some
/// producers skip the zlib header).
fn inflate_pdf_stream(stream: &[u8]) -> Option<Vec<u8>> {
    use flate2::read::{DeflateDecoder, ZlibDecoder};
    use std::io::Read as _;
    let mut out = Vec::new();
    if ZlibDecoder::new(stream).read_to_end(&mut out).is_ok() && !out.is_empty() {
        return Some(out);
    }
    out.clear();
    if DeflateDecoder::new(stream).read_to_end(&mut out).is_ok() && !out.is_empty() {
        return Some(out);
    }
    None
}

fn is_ascii_text(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(|&b| b == b'\n' || b == b'\r' || b == b'\t' || (0x20..=0x7E).contains(&b))
}

fn looks_like_pdf_content(text: &str) -> bool {
    text.contains("Tj") || text.contains("TJ") || text.contains("BT") || text.contains("Tf")
}

fn hex_to_units(hex: &str) -> Vec<u16> {
    let bytes: Vec<u8> = hex.as_bytes().to_vec();
    let mut units = Vec::new();
    let mut i = 0usize;
    // Two hex chars = one byte; two bytes = one big-endian code unit (CID
    // codes and UTF-16BE mappings are 2-byte units, e.g. <C4E3> → 0xC4E3).
    // A trailing lone byte (odd count) becomes a unit on its own.
    let mut pending: Option<u8> = None;
    while i + 1 < bytes.len() {
        let hi = hex_digit(bytes[i]);
        let lo = hex_digit(bytes[i + 1]);
        if hi < 16 && lo < 16 {
            let byte = (hi << 4) | lo;
            match pending.take() {
                Some(first) => units.push(((first as u16) << 8) | byte as u16),
                None => pending = Some(byte),
            }
        }
        i += 2;
    }
    if let Some(b) = pending {
        units.push(b as u16);
    }
    units
}

fn parse_pdf_cmap(data: &[u8]) -> BTreeMap<u16, Vec<u16>> {
    let text = String::from_utf8_lossy(data);
    let mut map: BTreeMap<u16, Vec<u16>> = BTreeMap::new();
    let re_bfchar = regex::Regex::new(r"(?s)beginbfchar(.*?)endbfchar").unwrap();
    for caps in re_bfchar.captures_iter(&text) {
        let pair = regex::Regex::new(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>").unwrap();
        for m in pair.captures_iter(&caps[1]) {
            if let Some(src) = hex_to_units(&m[1]).first().copied() {
                map.insert(src, hex_to_units(&m[2]));
            }
        }
    }
    let re_bfrange = regex::Regex::new(r"(?s)beginbfrange(.*?)endbfrange").unwrap();
    let range = regex::Regex::new(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])").unwrap();
    for caps in re_bfrange.captures_iter(&text) {
        for m in range.captures_iter(&caps[1]) {
            let Some(lo) = hex_to_units(&m[1]).first().copied() else { continue };
            let Some(hi) = hex_to_units(&m[2]).first().copied() else { continue };
            if let Some(single) = m.get(3) {
                let mut dst = hex_to_units(single.as_str());
                let mut code = lo;
                while code <= hi {
                    map.insert(code, dst.clone());
                    // dst increments as a big-endian number for the next code
                    for unit in dst.iter_mut().rev() {
                        let next = unit.wrapping_add(1);
                        *unit = next;
                        if next != 0 {
                            break;
                        }
                    }
                    code = code.wrapping_add(1);
                }
            } else if let Some(arr) = m.get(4) {
                let list = regex::Regex::new(r"<([0-9A-Fa-f]+)>").unwrap();
                for (k, item) in list.captures_iter(arr.as_str()).enumerate() {
                    let code = lo.wrapping_add(k as u16);
                    if code <= hi {
                        map.insert(code, hex_to_units(&item[1]));
                    }
                }
            }
        }
    }
    map
}

/// Read one PDF string starting at `i` (`(` literal or `<` hex). Returns the
/// decoded text and the index just past the closing delimiter.
fn read_pdf_string(bytes: &[u8], i: usize, cmaps: &[BTreeMap<u16, Vec<u16>>]) -> (String, usize) {
    if bytes[i] == b'(' {
        let mut out = Vec::new();
        let mut j = i + 1;
        while j < bytes.len() {
            match bytes[j] {
                b'\\' => {
                    j += 1;
                    if j >= bytes.len() {
                        break;
                    }
                    match bytes[j] {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'0'..=b'7' => {
                            let mut octal = 0u32;
                            for _ in 0..3 {
                                if j < bytes.len() && (b'0'..=b'7').contains(&bytes[j]) {
                                    octal = octal * 8 + (bytes[j] - b'0') as u32;
                                    j += 1;
                                } else {
                                    break;
                                }
                            }
                            out.push(octal as u8);
                            j -= 1;
                        }
                        other => out.push(other),
                    }
                    j += 1;
                }
                b')' => return (String::from_utf8_lossy(&out).into_owned(), j + 1),
                other => {
                    out.push(other);
                    j += 1;
                }
            }
        }
        return (String::from_utf8_lossy(&out).into_owned(), j);
    }
    // hex string <…> — codes map through the document's ToUnicode CMaps
    let close = bytes[i..]
        .iter()
        .position(|&b| b == b'>')
        .map(|rel| i + rel)
        .unwrap_or(bytes.len());
    let hex = String::from_utf8_lossy(&bytes[i + 1..close]);
    let units = hex_to_units(&hex);
    let mut out = String::new();
    let mut k = 0usize;
    while k < units.len() {
        let code = units[k];
        if let Some(mapped) = cmaps.iter().find_map(|cmap| cmap.get(&code)) {
            if mapped.len() >= 2 && (0xD800..=0xDBFF).contains(&mapped[0]) && (0xDC00..=0xDFFF).contains(&mapped[1]) {
                let cp = 0x10000 + (((mapped[0] - 0xD800) as u32) << 10) + (mapped[1] - 0xDC00) as u32;
                out.push(char::from_u32(cp).unwrap_or('\u{FFFD}'));
                k += 2;
                continue;
            }
            for &u in mapped {
                out.push(char::from_u32(u as u32).unwrap_or('\u{FFFD}'));
            }
            k += 1;
            continue;
        }
        if code < 256 {
            out.push(code as u8 as char);
        }
        k += 1;
    }
    (out, close + 1)
}

/// Extract the text of one PDF content stream: literal `(…)` and hex `<…>`
/// strings, TJ arrays, with newlines at positioning operators (Td/TD/T*/Tm)
/// and block boundaries (BT/ET).
fn pdf_content_text(content: &[u8], cmaps: &[BTreeMap<u16, Vec<u16>>]) -> String {
    let mut out = String::new();
    let mut line = String::new();
    let flush = |line: &mut String, out: &mut String| {
        if !line.is_empty() {
            out.push_str(line);
            out.push('\n');
            line.clear();
        }
    };
    let mut i = 0usize;
    let n = content.len();
    while i < n {
        let b = content[i];
        match b {
            b'(' | b'<' => {
                let (text, next) = read_pdf_string(content, i, cmaps);
                line.push_str(&text);
                i = next;
            }
            b'[' => {
                // TJ array: strings (and kerning numbers) until the closing ]
                i += 1;
                while i < n && content[i] != b']' {
                    if content[i] == b'(' || content[i] == b'<' {
                        let (text, next) = read_pdf_string(content, i, cmaps);
                        line.push_str(&text);
                        i = next;
                    } else {
                        i += 1;
                    }
                }
                if i < n {
                    i += 1;
                }
            }
            b'A'..=b'Z' | b'a'..=b'z' => {
                let start = i;
                while i < n && content[i].is_ascii_alphabetic() {
                    i += 1;
                }
                let op = &content[start..i];
                // positioning operators end the current visual line
                if matches!(op, b"Tj" | b"TJ" | b"Td" | b"TD" | b"T*" | b"Tm" | b"TL" | b"BT" | b"ET" | b"'" | b"\"") {
                    flush(&mut line, &mut out);
                }
            }
            _ => i += 1,
        }
    }
    flush(&mut line, &mut out);
    out
}

/// Best-effort PDF text extraction. Collects streams, separates ToUnicode
/// CMaps from content streams, inflates both, and extracts strings (CID fonts
/// resolve through the CMaps — the usual way Chinese PDFs encode text).
/// Returns (text, note) where note is only set when nothing usable was found.
fn pdf_extract_text(bytes: &[u8]) -> (String, String) {
    let streams = pdf_streams(bytes);
    let mut cmaps: Vec<BTreeMap<u16, Vec<u16>>> = Vec::new();
    let mut contents: Vec<Vec<u8>> = Vec::new();
    for raw in &streams {
        let inflated = inflate_pdf_stream(raw).filter(|data| !data.is_empty()).or_else(|| {
            if is_ascii_text(raw) {
                Some(raw.clone())
            } else {
                None
            }
        });
        let Some(data) = inflated else { continue };
        let text = String::from_utf8_lossy(&data);
        if text.contains("beginbfchar") || text.contains("beginbfrange") {
            cmaps.push(parse_pdf_cmap(&data));
        } else if looks_like_pdf_content(&text) {
            contents.push(data);
        }
    }
    let mut extracted = String::new();
    for content in &contents {
        extracted.push_str(&pdf_content_text(content, &cmaps));
    }
    let text = extracted.trim().to_string();
    if text.is_empty() {
        (
            String::new(),
            "PDF 未提取到文本：可能是扫描/图片型 PDF（无文本层），或使用了无法解析的字体编码。可尝试用 OCR 工具，或把 PDF 转成文本/图片后再读取。".to_string(),
        )
    } else {
        (text, String::new())
    }
}

/// Extract readable text from RTF (Chinese WordPad/WPS RTF escapes text as
/// `\'hh` GBK bytes; newer files use `\uN` unicode escapes — both handled).
fn rtf_extract_text(bytes: &[u8]) -> String {
    let mut ansi_bytes: Vec<u8> = Vec::new();
    let mut unicode: String = String::new();
    let mut is_gbk = false;
    let mut i = 0usize;
    let n = bytes.len();
    while i < n {
        match bytes[i] {
            b'\\' => {
                i += 1;
                if i >= n {
                    break;
                }
                if bytes[i] == b'\'' {
                    i += 1;
                    if i + 1 < n {
                        let hi = hex_digit(bytes[i]);
                        let lo = hex_digit(bytes[i + 1]);
                        if hi < 16 && lo < 16 {
                            ansi_bytes.push(hi * 16 + lo);
                        }
                        i += 2;
                    }
                } else if bytes[i] == b'u' {
                    i += 1;
                    let mut sign = 1i64;
                    if i < n && bytes[i] == b'-' {
                        sign = -1;
                        i += 1;
                    }
                    let mut num = 0i64;
                    while i < n && bytes[i].is_ascii_digit() {
                        num = num * 10 + (bytes[i] - b'0') as i64;
                        i += 1;
                    }
                    let mut cp = num * sign;
                    if cp < 0 {
                        cp += 65536;
                    }
                    if let Some(c) = char::from_u32(cp as u32) {
                        unicode.push(c);
                    }
                    // `\uN?` — the single ANSI fallback char follows; skip it
                    if i < n && bytes[i] != b'\\' {
                        i += 1;
                    }
                } else {
                    let start = i;
                    while i < n && bytes[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    let word = &bytes[start..i];
                    let mut arg = 0i64;
                    if i < n && bytes[i] == b'-' {
                        i += 1;
                    }
                    while i < n && bytes[i].is_ascii_digit() {
                        arg = arg * 10 + (bytes[i] - b'0') as i64;
                        i += 1;
                    }
                    if word == b"ansicpg" && arg == 936 {
                        is_gbk = true;
                    }
                    // delimiter space is part of the control word
                    if i < n && bytes[i] == b' ' {
                        i += 1;
                    }
                }
            }
            b'{' | b'}' | b'\r' => i += 1,
            _ => {
                ansi_bytes.push(bytes[i]);
                i += 1;
            }
        }
    }
    let mut decoded = if is_gbk || std::str::from_utf8(&ansi_bytes).is_err() {
        let (cow, _, _) = encoding_rs::GB18030.decode(&ansi_bytes);
        cow.into_owned()
    } else {
        String::from_utf8_lossy(&ansi_bytes).into_owned()
    };
    if !unicode.is_empty() {
        if !decoded.trim().is_empty() {
            decoded.push('\n');
        }
        decoded.push_str(&unicode);
    }
    decoded.trim().to_string()
}

/// True when the bytes are a NUL-heavy or mostly non-printable blob (i.e. a
/// binary file rather than any text encoding).
fn looks_binary(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let sample_len = bytes.len().min(8192);
    let sample = &bytes[..sample_len];
    if sample.contains(&0) {
        return true;
    }
    let printable = sample
        .iter()
        .filter(|&&b| b == b'\n' || b == b'\r' || b == b'\t' || (0x20..=0x7E).contains(&b) || b >= 0x80)
        .count();
    printable * 10 < sample_len * 9
}

fn describe_binary(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG") {
        "PNG 图片"
    } else if bytes.starts_with(b"\xFF\xD8") {
        "JPEG 图片"
    } else if bytes.starts_with(b"GIF8") {
        "GIF 图片"
    } else if bytes.starts_with(b"\x89JFIF") || bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        "TIFF 图片"
    } else if bytes.starts_with(b"\x1F\x8B") {
        "GZIP 压缩文件"
    } else if bytes.starts_with(b"7z\xBC\xAF\x27\x1C") {
        "7z 压缩文件"
    } else if bytes.starts_with(b"Rar!") {
        "RAR 压缩文件"
    } else if bytes.starts_with(b"\x00\x00\x01\x00") {
        "ICO 图片"
    } else if bytes.starts_with(b"\x25\x50\x44\x46") {
        "PDF"
    } else if bytes.starts_with(b"PK") {
        "ZIP 压缩包（可能是 .docx/.xlsx 或普通压缩文件）"
    } else if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]) {
        "OLE2 复合文档（旧版 .doc/.xls）"
    } else {
        "未知二进制文件"
    }
}

/// The main dispatcher: turn a local file's bytes into readable text.
/// Returns (text, note) — note is ONLY set when nothing usable was extracted
/// and carries an actionable hint (conversion suggestion / OCR advice) instead
/// of the old bare UTF-8 error.
fn extract_file_text(bytes: &[u8], path: &std::path::Path) -> (String, String) {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    // ZIP-based office formats (docx / xlsx / pptx / odt…)
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        if matches!(ext.as_str(), "xlsx" | "xlsm") {
            return xlsx_extract_text(bytes);
        }
        let (text, note): (Option<String>, String) = match ext.as_str() {
            "docx" | "docm" => (zip_entry_xml_text(bytes, "word/document.xml", "w:t"), String::new()),
            "pptx" | "pptm" => (zip_entries_xml_text(bytes, |name| name.starts_with("ppt/slides/slide") && name.ends_with(".xml"), "a:t"), String::new()),
            "odt" | "ods" | "odp" => (zip_entries_xml_text(bytes, |name| name == "content.xml", "text:p"), String::new()),
            _ => (None, format!("文件扩展名 .{} 不是支持的文档格式（支持 docx/xlsx/pptx/odt/ods/odp）。", ext)),
        };
        match text {
            Some(t) if !t.trim().is_empty() => return (t, String::new()),
            Some(_) => return (String::new(), format!("{} 未提取到文本内容（文档可能为空或内容为图片）。", ext.to_uppercase())),
            None => return (String::new(), note),
        }
    }
    // PDF
    if bytes.starts_with(b"%PDF") {
        return pdf_extract_text(bytes);
    }
    // RTF
    if bytes.starts_with(b"{\\rtf") {
        return (rtf_extract_text(bytes), String::new());
    }
    // OLE2 compound documents (.doc / .xls) — not directly parseable
    if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]) {
        let name = path.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
        return (
            String::new(),
            format!("{} 是旧版二进制文档（.doc/.xls），无法直接解析文本。请用 Word/WPS 另存为 .docx/.xlsx/.txt，或执行转换命令（例如 soffice --headless --convert-to txt \"{}\"）。", name, name),
        );
    }
    // Everything else: text with encoding detection, or a clear binary note
    // UTF-16 BOM（FF FE / FE FF）先于二进制判定（Windows 判例 2026-11-14）：
    // PowerShell `>` 重定向产物是 UTF-16LE，ASCII 段高字节全 0，looks_binary
    // 按「含 NUL」把它判成二进制，decode_text_bytes 的 BOM 分支永远轮不到。
    // 带 BOM 的文本先行解码；无 BOM 的 UTF-16 无从可靠识别，维持启发式原样。
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return (strip_ansi(&decode_text_bytes(bytes)), String::new());
    }
    if looks_binary(bytes) {
        return (String::new(), format!("二进制文件（{}），不是文本文件，无法读取内容。", describe_binary(bytes)));
    }
    // Strip ANSI escape sequences so logs / colored output read as plain text
    // in the GUI (see strip_ansi).
    (strip_ansi(&decode_text_bytes(bytes)), String::new())
}
// ═══════════════════════════════════════════════════════════════════════════════

/// Decode a child process's captured stdout/stderr into text.
///
/// On Windows, PowerShell 5.1 writes redirected output in the console's OEM code
/// page (CP936/GBK on zh-CN), not UTF-8. `String::from_utf8_lossy` therefore
/// turned every Chinese message into `����` — exactly what the tool-error ledger
/// shows (`#< CLIXML … ����λ�� ��:1 …`). Windows reuses the file-read chain
/// (UTF-8 strict → GB18030 → Big5 → lossy); other platforms keep lossy UTF-8,
/// which is correct there because their tooling emits UTF-8.
fn decode_process_output(bytes: &[u8]) -> String {
    #[cfg(windows)]
    {
        decode_text_bytes(bytes)
    }
    #[cfg(not(windows))]
    {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// PowerShell 5.1 serializes its non-success streams as CLIXML whenever stderr
/// is redirected (`#< CLIXML\n<Objs …>`). Two shapes reach us (Windows 判例
/// 2026-11-14): the whole stderr is one envelope (error stream), or a real
/// error message comes first with an engine progress envelope stuck to the
/// tail — `<Obj S="progress">` blobs that bury the actual failure. Pull the
/// text back out of the `<S S="…">…</S>` stream records only (`<S N="…">`
/// property nodes inside progress objects carry no user-visible text); an
/// envelope with no stream records at all is pure progress/verbose noise and
/// is dropped, while any output before it is kept. Anything we cannot
/// recognize as an envelope is passed through untouched rather than dropped.
#[cfg(windows)]
fn unwrap_clixml(stderr: String) -> String {
    let pos = match stderr.find("#< CLIXML") {
        Some(p) => p,
        // 无头形态：流式下 `#< CLIXML` 头行与 `<Objs>` 文档行被流式切行拆开，
        // 文档可能单独送进解包。此时要求 envelope 占满开头（head 全空白）才
        // 认——命令自己打印的 XML（写在错误中段的）不能被当 envelope 吃掉。
        None => match stderr.find("<Objs") {
            Some(p) if stderr[..p].trim().is_empty() => p,
            _ => return stderr,
        },
    };
    let (head, blob) = stderr.split_at(pos);
    let mut out = String::new();
    let head_trim = head.trim_end();
    if !head_trim.is_empty() {
        out.push_str(head_trim);
        out.push('\n');
    }
    let mut extracted = String::new();
    let mut rest = blob;
    while let Some(start) = rest.find("<S S=\"") {
        let after = &rest[start..];
        let (Some(gt), Some(end)) = (after.find('>'), after.find("</S>")) else {
            break;
        };
        if end <= gt {
            break;
        }
        let text = decode_clixml_escapes(after[gt + 1..end].trim());
        if !text.trim().is_empty() {
            extracted.push_str(text.trim());
            extracted.push('\n');
        }
        rest = &after[end + "</S>".len()..];
    }
    if extracted.trim().is_empty() {
        // No stream records: drop the blob only when it really is a CLIXML
        // envelope (pure progress/verbose noise; the old zh-CN startup case
        // 「正在准备首次使用模块。」included). Unrecognizable bytes pass through.
        if !blob.contains("</Objs>") {
            return stderr;
        }
        return out.trim_end().to_string();
    }
    out.push_str(extracted.trim());
    out
}

/// CLIXML escapes what XML cannot carry: `_xHHHH_` for control characters
/// (notably `_x000D__x000A_` for CRLF) plus the five XML entities.
#[cfg(windows)]
fn decode_clixml_escapes(text: &str) -> String {
    static_regex! { clixml_escape_re, r"_x([0-9A-Fa-f]{4})_" }
    let unescaped = clixml_escape_re().replace_all(text, |caps: &regex::Captures| {
        u32::from_str_radix(&caps[1], 16)
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string())
            .unwrap_or_default()
    });
    unescaped
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Windows stderr pipeline: OEM bytes → text → CLIXML envelope removed
/// (including the progress-only kind; startup-progress noise is just that
/// case with an empty payload, see unwrap_clixml).
#[cfg(windows)]
fn normalize_powershell_stderr(bytes: &[u8]) -> String {
    unwrap_clixml(decode_process_output(bytes))
}

#[cfg(all(test, windows))]
mod clixml_tests {
    use super::*;

    #[test]
    fn unwraps_error_nodes_and_decodes_escapes() {
        let raw = concat!(
            "#< CLIXML\n",
            "<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\">",
            "<S S=\"Error\">所在位置 行:1 字符: 1_x000D__x000A_+ &lt;bad&gt;</S>",
            "<S S=\"Info\">info line</S>",
            "</Objs>"
        )
        .to_string();
        let out = unwrap_clixml(raw);
        assert!(out.contains("所在位置 行:1 字符: 1"), "{}", out);
        assert!(out.contains("<bad>"), "{}", out);
        assert!(out.contains("info line"), "{}", out);
        assert!(!out.contains("CLIXML"), "{}", out);
        assert!(!out.contains("Objs"), "{}", out);
    }

    #[test]
    fn leaves_plain_stderr_alone() {
        let raw = "Command failed with exit code 1".to_string();
        assert_eq!(unwrap_clixml(raw.clone()), raw);
    }

    #[test]
    fn keeps_real_error_and_drops_trailing_progress_envelope() {
        // Windows 判例 2026-11-14：真实报错在前，引擎的 progress envelope
        // 粘在尾部——错误正文被 <Objs…><Obj S="progress"> 淹没，要翻半天。
        // head 必须保留；progress blob（无 <S S=" 流记录）整体丢弃。
        let raw = concat!(
            "verify.ps1 : 脚本输出错误\r\n",
            "At line:1 char:1\r\n",
            "#< CLIXML\n",
            "<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\">",
            "<Obj S=\"progress\" RefId=\"0\"><MS><I N=\"Id\">1</I><I N=\"P\">10</I>",
            "<S N=\"T\">Completed</S><S N=\"S\">Done</S></MS></Obj></Objs>"
        )
        .to_string();
        let out = unwrap_clixml(raw);
        assert!(out.contains("脚本输出错误"), "{}", out);
        assert!(out.contains("At line:1"), "{}", out);
        assert!(!out.contains("CLIXML"), "{}", out);
        assert!(!out.contains("Objs"), "{}", out);
        assert!(!out.contains("Completed"), "{}", out);
    }

    #[test]
    fn drops_pure_progress_envelope_with_no_head() {
        // 旧 zh-CN 启动噪声判例（「正在准备首次使用模块。」）的现代表达：
        // 整条 stderr 就是一个无流记录的 envelope → 丢弃。
        let raw = concat!(
            "#< CLIXML\n",
            "<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\">",
            "<Obj S=\"progress\" RefId=\"0\"><MS><S N=\"T\">InProgress</S></MS></Obj></Objs>"
        )
        .to_string();
        assert_eq!(unwrap_clixml(raw), "");
    }

    #[test]
    fn passes_through_unrecognizable_clixml_prefixed_bytes() {
        // 有 #< CLIXML 前缀但识别不出 envelope 结构：透传，不吞任何东西。
        let raw = "#< CLIXML\ngarbage without any envelope structure".to_string();
        assert_eq!(unwrap_clixml(raw.clone()), raw);
    }

    #[test]
    fn headless_envelope_midstream_is_never_eaten() {
        // 无头 <Objs> 只在占满开头时才认 envelope——命令自己打印在错误中段
        // 的 XML 是用户数据，无头定位绝不能把它当 wrapper 吃掉。
        let raw = "command wrote this\n<Objs><S S=\"Error\">user XML</S></Objs>".to_string();
        assert_eq!(unwrap_clixml(raw.clone()), raw);
    }

    #[test]
    fn wrapper_uses_line_separated_exit_resolution() {
        // 换行拼接（4.9.0 判例）：单行 `; ` 拼接下命令尾部 `# 注释` 会把整个
        // wrapper 吞进注释，here-string `"@` 收尾会炸解析。wrapper 必须是
        // 独立行：# 注释只吞它自己那一行。编码前导（2026-11-20 判例）六行
        // 逐行锁文本——与 TS shared/powershellEncoding.ts 必须逐字一致。
        let wrapped = powershell_command_wrapped("cmd /c exit 3 # trailing comment");
        let lines: Vec<&str> = wrapped.lines().collect();
        assert_eq!(lines[0], "try { [Console]::InputEncoding = [Text.UTF8Encoding]::new($false) } catch { }", "{}", wrapped);
        assert_eq!(lines[1], "try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { }", "{}", wrapped);
        assert_eq!(lines[2], "$OutputEncoding = [Text.UTF8Encoding]::new($false)", "{}", wrapped);
        assert_eq!(lines[3], "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'", "{}", wrapped);
        assert_eq!(lines[4], "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'", "{}", wrapped);
        assert_eq!(lines[5], "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'", "{}", wrapped);
        assert_eq!(lines[6], "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'", "{}", wrapped);
        assert_eq!(lines[7], "$ProgressPreference='SilentlyContinue'", "{}", wrapped);
        assert_eq!(lines[8], "$__pure_prev = $LASTEXITCODE", "{}", wrapped);
        assert_eq!(lines[9], "cmd /c exit 3 # trailing comment", "{}", wrapped);
        assert!(lines[10].starts_with("if (($null -ne $LASTEXITCODE)"), "{}", wrapped);
        assert_eq!(lines[11], "if ($?) { exit 0 }", "{}", wrapped);
        assert_eq!(lines[12], "exit 1", "{}", wrapped);
    }

    #[test]
    fn wrapper_passes_through_native_exit_code_without_compressing_to_one() {
        // 真实码透传：native 命令改 $LASTEXITCODE（≠基线），wrapper 必须
        // exit $LASTEXITCODE 而非压成 1——压码与良性 exit-1 白名单叠加会把
        // git diff 的 128 类真失败标成 success。
        let wrapped = powershell_command_wrapped("cmd /c exit 3");
        assert!(wrapped.contains("{ exit $LASTEXITCODE }"), "{}", wrapped);
        assert!(!wrapped.contains("else { exit 1 }"), "{}", wrapped);
    }

    #[test]
    fn decodes_oem_bytes_instead_of_replacement_chars() {
        // "你好" as GBK bytes: invalid UTF-8, valid GB18030.
        let bytes = [0xC4, 0xE3, 0xBA, 0xC3];
        assert_eq!(decode_process_output(&bytes), "你好");
    }

    fn sl(line: &str) -> StreamLine {
        StreamLine { line: line.to_string(), progress: false }
    }

    fn lines_text(chunks: Vec<StreamLine>) -> String {
        chunks.iter().map(|c| c.line.as_str()).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn stream_filter_reassembles_split_error_envelope() {
        // 真机形态（Windows 判例 2026-11-14 任务 2）：error envelope 以
        // 「头行 + 文档行」两行抵达流式 stderr——按行清洗会把 XML 切碎；
        // 过滤器攒行到 </Objs> 落地再整段解包，抽取文本按行还原。
        let mut f = StreamClixmlFilter::new(true);
        let out = f.feed(vec![
            sl("#< CLIXML"),
            sl("<Objs Version=\"1.1.0.1\"><S S=\"Error\">boom_x000D__x000A_second line</S></Objs>"),
            sl("plain line"),
        ]);
        assert_eq!(lines_text(out), "boom\r\nsecond line\nplain line");
        assert!(f.flush().is_empty());
    }

    #[test]
    fn stream_filter_passes_plain_lines_and_progress_through() {
        let mut f = StreamClixmlFilter::new(true);
        let out = f.feed(vec![
            sl("normal stderr"),
            StreamLine { line: "33%".to_string(), progress: true },
        ]);
        assert_eq!(out.len(), 2);
        assert!(out[1].progress);
        assert_eq!(lines_text(out), "normal stderr\n33%");
        assert!(f.flush().is_empty());
    }

    #[test]
    fn stream_filter_flushes_truncated_envelope_unchanged() {
        // 流在 envelope 中途结束（无 </Objs>、无完整 <S> 记录）：flush 走
        // unwrap_clixml 原样返回，截断字节保持可见。
        let mut f = StreamClixmlFilter::new(true);
        f.feed(vec![sl("#< CLIXML"), sl("<Objs><S S=\"Error\">cut off")]);
        let out = f.flush();
        assert_eq!(lines_text(out), "#< CLIXML\n<Objs><S S=\"Error\">cut off");
    }

    #[test]
    fn stream_filter_unwraps_error_then_drops_trailing_progress_envelope() {
        // 错误 envelope 在前、引擎 progress envelope 粘尾（两段式判例）：
        // 错误抽取，progress 包整体丢弃。
        let mut f = StreamClixmlFilter::new(true);
        let out = f.feed(vec![
            sl("<Objs><S S=\"Error\">real failure</S></Objs>"),
            sl("#< CLIXML"),
            sl("<Objs><Obj S=\"progress\"><MS><S N=\"T\">InProgress</S></MS></Obj></Objs>"),
        ]);
        assert_eq!(lines_text(out), "real failure");
        assert!(f.flush().is_empty());
    }

    #[test]
    fn stream_filter_is_inert_for_stdout() {
        // stdout 不做 CLIXML 聚合——命令自己打印的 XML 行必须原样流过。
        let mut f = StreamClixmlFilter::new(false);
        let out = f.feed(vec![sl("<Objs><S S=\"Error\">just printed text</S></Objs>")]);
        assert_eq!(lines_text(out), "<Objs><S S=\"Error\">just printed text</S></Objs>");
    }

    #[test]
    fn oversized_command_script_file_has_bom_wrapper_and_selfdelete() {
        // -File 落盘三要素：BOM（PS 5.1 无 BOM 按 ANSI 解码，中文必乱）、
        // wrapper 明文与 EncodedCommand 同一份、尾部自删兜底。
        let path = write_powershell_script_file("echo 长命令判例").expect("write");
        let bytes = std::fs::read(&path).expect("read back");
        assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF], "missing UTF-8 BOM");
        let text = String::from_utf8_lossy(&bytes[3..]).into_owned();
        // 与 EncodedCommand 用的 wrapper 同一份（单一来源），再加尾部自删。
        // 旧断言把 `$ProgressPreference` 钉在首行，包装后来在前面加了编码收口
        // 三行，这条就一直是红的——而它只在本模块（cfg(windows)）里跑，ubuntu
        // 门禁看不见（2026-11-28 实测）。
        let expected = format!(
            "{}\nRemove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue\n",
            powershell_command_wrapped("echo 长命令判例")
        );
        assert_eq!(text, expected);
        let _ = std::fs::remove_file(&path);
    }
}

#[cfg(test)]
mod powershell_command_tests {
    use super::*;

    #[test]
    fn utf16le_base64_round_trips_ascii_and_double_quotes() {
        let original = "Write-Output \"hello world\"";
        let encoded = utf16le_base64(original);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&encoded)
            .expect("base64 decodes");
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), original);
    }

    #[test]
    fn utf16le_base64_handles_cjk() {
        let original = "中文路径 \"C:\\数据\".txt";
        let encoded = utf16le_base64(original);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&encoded)
            .expect("base64 decodes");
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), original);
    }
}

#[cfg(test)]
mod sys_info_cache_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    fn fake_volatile(marker: &str) -> SysInfoVolatile {
        SysInfoVolatile {
            system_proxy: format!("proxy-{}", marker),
            env_proxy: "none".to_string(),
            vpn: "none".to_string(),
            reach: "domestic ok, international ok".to_string(),
        }
    }

    fn make_probe(
        calls: Arc<AtomicUsize>,
        marker: &'static str,
    ) -> impl std::future::Future<Output = SysInfoVolatile> {
        async move {
            calls.fetch_add(1, Ordering::SeqCst);
            fake_volatile(marker)
        }
    }

    /// The GUI regression the TTL exists for: a proxy toggle must NOT show up
    /// in sys_info immediately (the cached block serves), but MUST after the
    /// TTL elapses (the next call re-probes).
    #[tokio::test]
    async fn volatile_cache_serves_within_ttl_and_refreshes_after() {
        let cache: tokio::sync::Mutex<Option<(std::time::Instant, SysInfoVolatile)>> =
            tokio::sync::Mutex::const_new(None);
        let ttl = Duration::from_secs(300);
        let t0 = std::time::Instant::now();
        let calls = Arc::new(AtomicUsize::new(0));

        // Cold call: probes once.
        let v1 = cached_sys_info_volatile_impl(&cache, t0, ttl, make_probe(calls.clone(), "a")).await;
        assert_eq!(v1.system_proxy, "proxy-a");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Just inside the TTL (proxy toggled 1s ago): cached block, no probe.
        let v2 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(299),
            ttl,
            make_probe(calls.clone(), "b"),
        )
        .await;
        assert_eq!(v2.system_proxy, "proxy-a");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Just past the TTL: re-probes and refreshes the cache.
        let v3 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(301),
            ttl,
            make_probe(calls.clone(), "c"),
        )
        .await;
        assert_eq!(v3.system_proxy, "proxy-c");
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // The refreshed block now serves inside its own TTL window.
        let v4 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(400),
            ttl,
            make_probe(calls.clone(), "d"),
        )
        .await;
        assert_eq!(v4.system_proxy, "proxy-c");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    /// A stale probe result from a concurrent slow path must not clobber a
    /// cache line another caller just refreshed.
    #[tokio::test]
    async fn concurrent_slow_path_keeps_the_fresher_cache_line() {
        let cache: tokio::sync::Mutex<Option<(std::time::Instant, SysInfoVolatile)>> =
            tokio::sync::Mutex::const_new(None);
        let ttl = Duration::from_secs(300);
        let t0 = std::time::Instant::now();
        let calls = Arc::new(AtomicUsize::new(0));

        let (v1, v2) = tokio::join!(
            cached_sys_info_volatile_impl(&cache, t0, ttl, make_probe(calls.clone(), "a")),
            cached_sys_info_volatile_impl(&cache, t0, ttl, make_probe(calls.clone(), "b")),
        );
        // Both callers get a coherent result (either probe's)…
        assert!(v1.system_proxy == "proxy-a" || v1.system_proxy == "proxy-b");
        assert!(v2.system_proxy == "proxy-a" || v2.system_proxy == "proxy-b");
        // …and the cache holds the last writer's value for the rest of the TTL.
        let v3 = cached_sys_info_volatile_impl(
            &cache,
            t0 + Duration::from_secs(60),
            ttl,
            make_probe(calls.clone(), "c"),
        )
        .await;
        assert_eq!(v3.system_proxy, v1.system_proxy);
    }
}

#[cfg(test)]
mod sys_info_manual_regression {
    use super::*;

    /// Manual GUI regression for the caching work: two real sys_info calls
    /// through the same command path the frontend uses. Everything except the
    /// live `time:` line must be identical (the second call is served from the
    /// process-level caches), and the per-call timings are printed for a
    /// sanity check (cold ≈ seconds, hot ≈ ms). Hits the network (ip geo +
    /// reachability), so it is #[ignore]d by default:
    ///   cargo test -- --ignored sys_info_manual
    #[tokio::test]
    #[ignore = "network: manual GUI sys_info regression"]
    async fn real_sys_info_second_call_hits_cache() {
        let t0 = std::time::Instant::now();
        let first = sys_info(String::new(), None).await.expect("first sys_info succeeds");
        let t1 = std::time::Instant::now();
        let second = sys_info(String::new(), None).await.expect("second sys_info succeeds");
        let t2 = std::time::Instant::now();
        eprintln!(
            "sys_info regression — first call: {:?}, second call: {:?}",
            t1 - t0,
            t2 - t1
        );
        fn strip_time(s: &str) -> Vec<&str> {
            s.lines().filter(|l| !l.starts_with("time:")).collect()
        }
        assert_eq!(strip_time(&first), strip_time(&second));
        assert!(first.contains("runtimes: ") && second.contains("runtimes: "));
        assert!(first.contains("network:   proxy:") && second.contains("network:   proxy:"));
    }
}

/// Runs a command body on the tokio blocking pool. Tauri executes sync
/// (`fn`) commands inline on the main thread, so a heavy walkdir search, a
/// large session serialize+fsync, or a synchronous `git log` there freezes
/// the whole WebView. Async commands that delegate their (unchanged) body
/// through this helper keep the identical signature and return shape while
/// moving the work off the UI thread.
async fn run_blocking<T, F>(body: F) -> Result<T, String>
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
fn sandbox_arg_enabled(workspace: &str, sandbox: Option<bool>) -> bool {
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
async fn drain_child_pipe<R: tokio::io::AsyncRead + Unpin>(pipe: Option<R>) -> Vec<u8> {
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
fn resolve_command_work_dir(workspace: &str, cwd: Option<&str>) -> Result<std::path::PathBuf, String> {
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
fn sh_with_pipefail(command: &str) -> String {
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
async fn execute_command(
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
async fn run_argv(workspace: String, argv: Vec<String>, sandbox: Option<bool>) -> Result<serde_json::Value, String> {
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

fn which_in_path(name: &str) -> Option<String> {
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
fn executable_names(name: &str) -> Vec<String> {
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
fn expand_percent_vars(raw: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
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
fn linux_opener() -> String {
    which_in_path("xdg-open").unwrap_or_else(|| "/usr/bin/xdg-open".to_string())
}

/// Windows 打开默认程序：走 ShellExecuteW，不拼 `cmd /C start`。后者把目标
/// 交给 cmd 解析，路径里带 `&` `^` `(` 会被当成命令分隔符（"R&D" 这种目录
/// 直接炸），而 start 的退出码也不可信。ShellExecuteW 的返回值 >32 才算成功，
/// 与退出码不是一个刻度，所以这里直接返回 Result。
#[cfg(windows)]
fn shell_open(target: &str) -> Result<(), String> {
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
async fn find_chrome(candidates: Vec<String>) -> Result<Option<String>, String> {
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
async fn launch_chrome(chrome_path: String, args: Vec<String>) -> Result<Option<serde_json::Value>, String> {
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

fn sanitize_artifact_segment(seg: &str) -> String {
    seg.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '-' })
        .collect()
}

/// 逐段净化 artifact 相对路径；`.` / `..` 必须丢掉，否则 join 后会逃出
/// ~/.pure/{appmap,cache} 基目录（与 Node 侧 artifactRelativeSegments 同规则）。
fn artifact_path_segments(basename: &str) -> Result<Vec<String>, String> {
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

fn decode_artifact_bytes(kind: &str, data_base64: &str) -> Result<Vec<u8>, String> {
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
async fn save_artifact(kind: String, basename: String, data_base64: String) -> Result<String, String> {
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

/// 灭掉调用方窗口的原生 resize 热区(Windows 专属,其他平台 no-op)。
/// 两层:顶层窗口过程答 HTCLIENT,并把 tauri-runtime-wry 那个铺满客户区的
/// resize 子窗隐藏(顶边 HTTOP 的真实来源,且是每个 WM_SIZE 上
/// SetWindowPos+SetWindowRgn 的落点)。前端每个窗口 boot 时调一次
/// (sessionSidebar 新建窗走同一份 index.html boot,天然覆盖),主窗另有
/// setup 时机兜底。
#[tauri::command]
async fn disable_resize_hotzones(window: tauri::WebviewWindow) -> Result<(), String> {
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
const RESIZE_FEED_HOLD_WINDOW_MS: u64 = 3_000;
/// hold 期的时间腿永不触发、字节腿放大到 512KB——拖动期渲染管线完全静止,
/// 只在拖动中内容更新批次极大时才放一条(防 OOM,不是节流)。
const RESIZE_FEED_HOLD_TIME_MS: u128 = 1 << 40;
const RESIZE_FEED_HOLD_BYTES: usize = 512 * 1024;
static LAST_RESIZE_COMMAND_AT_MS: AtomicU64 = AtomicU64::new(0);
/// 前端 pointerdown 的预先断粮信号:比第一帧几何 invoke 更早,消掉按下
/// 瞬间 in-flight 批次撞链。false 不清零——hold 窗口按最后活动时间自然
/// 过期,松手后的积压消化期继续被盖住。
static LAST_RESIZE_ARM_AT_MS: AtomicU64 = AtomicU64::new(0);

fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 是否处于拖动喂食 hold 窗口。判定源是「最后一次拖动活动」的两种形态:
/// resize 命令本体(拖动中每帧刷新)与前端 pointerdown 的预先断粮信号
/// (set_resize_drag_active,消除第一帧几何 invoke 之前 in-flight 批次撞链)。
fn resize_feed_holding() -> bool {
    let last = LAST_RESIZE_COMMAND_AT_MS
        .load(Ordering::Relaxed)
        .max(LAST_RESIZE_ARM_AT_MS.load(Ordering::Relaxed));
    last != 0 && unix_millis().saturating_sub(last) < RESIZE_FEED_HOLD_WINDOW_MS
}

/// delta flush 的双闸:拖动中(含 settle 后 3s 窗口,覆盖积压消化期)时间腿
/// 永不触发、字节腿放大——渲染管线完全静止,主线程的 SetWindowPos 同步链
/// 不再与内容更新撞车。
fn delta_flush_gates() -> (u128, usize) {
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
async fn resize_window_nonmodal(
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
static PENDING_RESIZES: StdMutex<Vec<(String, tauri::WebviewWindow, [f64; 4])>> =
    StdMutex::new(Vec::new());
/// 主线程队列里是否已有一轮落地在途。用来把「每窗每帧一次投递」压成「一轮一次」。
#[cfg(windows)]
static RESIZE_FLUSH_SCHEDULED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 记下该窗口的最新几何,并保证主线程队列里只有一个落地任务。
#[cfg(windows)]
fn queue_resize(window: &tauri::WebviewWindow, geometry: [f64; 4]) {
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
fn flush_pending_resizes() {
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
struct PureInstanceInfo {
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

struct PureInstanceEntry {
    instance: u32,
    session_id: Option<String>,
}

#[derive(Default)]
struct PureInstanceRegistry {
    inner: StdMutex<PureInstanceRegistryInner>,
}

#[derive(Default)]
struct PureInstanceRegistryInner {
    /// 下一个可分配编号;1 预留给 main 窗口。
    next: u32,
    by_label: BTreeMap<String, PureInstanceEntry>,
}

#[derive(Default)]
struct PureInstanceRequests {
    inner: StdMutex<BTreeMap<String, tokio::sync::oneshot::Sender<(bool, serde_json::Value)>>>,
}

static INSTANCE_REQUEST_SEQ: AtomicU64 = AtomicU64::new(0);

fn pure_instance_title(instance: u32) -> String {
    format!("pure #{instance}")
}

/// 给当前窗口分配(或取回)实例编号并设窗口标题。前端启动时调用一次,之后
/// 会话切换只需 update_pure_instance_session。
#[tauri::command]
fn register_pure_instance(window: tauri::WebviewWindow, session_id: Option<String>) -> Result<PureInstanceInfo, String> {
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

fn session_id_from_registry(app: &tauri::AppHandle, label: &str) -> Option<String> {
    let registry = app.state::<PureInstanceRegistry>();
    let inner = registry.inner.lock().ok()?;
    inner.by_label.get(label).and_then(|e| e.session_id.clone())
}

#[tauri::command]
fn update_pure_instance_session(window: tauri::WebviewWindow, session_id: Option<String>) -> Result<(), String> {
    let label = window.label().to_string();
    let registry = window.app_handle().state::<PureInstanceRegistry>();
    let mut inner = registry.inner.lock().map_err(|e| e.to_string())?;
    if let Some(entry) = inner.by_label.get_mut(&label) {
        entry.session_id = session_id;
    }
    Ok(())
}

fn collect_pure_instance(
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
fn list_pure_instances(app: tauri::AppHandle) -> Result<Vec<PureInstanceInfo>, String> {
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
fn parse_pure_instance_number(target: &str) -> Option<u32> {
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
fn resolve_pure_instance_label(app: &tauri::AppHandle, target: &str) -> Result<String, String> {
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

fn layer_pure_instance_window(app: &tauri::AppHandle, label: &str, action: &str) -> Result<serde_json::Value, String> {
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
async fn send_pure_instance_request(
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
fn respond_pure_instance_request(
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
async fn move_window_nonmodal(window: tauri::WebviewWindow, x: f64, y: f64) -> Result<(), String> {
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
struct PendingMove {
    label: String,
    window: tauri::WebviewWindow,
    position: [f64; 2],
    waiters: Vec<tokio::sync::oneshot::Sender<()>>,
}

#[cfg(windows)]
static PENDING_MOVES: StdMutex<Vec<PendingMove>> = StdMutex::new(Vec::new());
#[cfg(windows)]
static MOVE_FLUSH_SCHEDULED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
fn queue_move(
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
static MOVE_LOG_LAST_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 落一行 `kind:"window_drag"` 到四源错误台账(~/.pure/gui_errors.log)。
/// 真机判例(2026-12-07):Windows 长时间使用后标题栏拖不动,而前端 invoke
/// 一切正常——只有 Rust 侧看得到 SetWindowPos 到底成没成。永不 panic。
#[cfg(windows)]
fn record_move_log(message: &str) {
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
fn flush_pending_moves() {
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
fn set_resize_drag_active(active: bool) {
    if active {
        LAST_RESIZE_ARM_AT_MS.store(unix_millis(), Ordering::Relaxed);
    }
}

/// Track running shell commands (keyed by the LLM tool-call id) so the GUI can
/// cancel one mid-run: execute_command_stream registers the child pid when it
/// starts and removes it when it exits; kill_command SIGKILLs the process
/// group. The child is spawned with process_group(0), so its pgid equals its
/// pid and killing the group takes down sh plus any grandchildren (npm
/// install, cargo build, …) instead of orphaning them.
type CommandRegistry = StdMutex<BTreeMap<String, u32>>;

// Track in-flight LLM streaming requests (keyed by a per-call request id) so
// the GUI can abort one mid-stream: chat_stream registers a oneshot cancel
// Sender under `requestId` when it starts and removes it when it finishes
// (via ChatCancelGuard, which fires on every exit path); a Stop click calls
// cancel_chat_stream, which sends on that channel. The stream loop then
// selects on it and bails out of the SSE read immediately — instead of the
// abandoned task lingering (generating AND billing output tokens) until the
// idle timeout. Mirror of the CommandRegistry pattern above.
type ChatStreamRegistry = Arc<StdMutex<BTreeMap<String, tokio::sync::oneshot::Sender<()>>>>;

// Track in-flight native downloads (download_file_stream, keyed by the LLM
// tool-call id) so a Stop can abort the transfer: a download has no child pid
// to SIGKILL, so the registry holds a oneshot cancel channel instead and the
// download's request/chunk awaits select on it. kill_command checks this
// registry after CommandRegistry, so the GUI keeps a single kill entry point.
// A NEWTYPE over the same map shape as ChatStreamRegistry (the register/
// cancel helpers are shared): tauri's manage() is keyed by concrete type, so
// managing a second instance of the bare alias would panic at startup.
type CancelMap = ChatStreamRegistry;
#[derive(Clone, Default)]
struct DownloadCancelRegistry(CancelMap);

/// Spawn `sh -c <command>` in its own process group (Unix) so a cancellation
/// can kill the whole command tree. process_group(0) makes the child its own
/// group leader (pgid == pid), which is what kill_process_group targets.
fn spawn_shell_command(
    workspace: &str,
    command: &str,
    proxy_url: Option<&str>,
    sandbox: Option<bool>,
    cwd: Option<&str>,
    env: Option<&HashMap<String, String>>,
) -> std::io::Result<Child> {
    // 解析口径与 execute_command 同源（resolve_command_work_dir）；非法 cwd
    // 直接以 io::Error 上抛，调用方翻译成命令失败 —— 流式路径没有 Result
    // 可返回的余地，这是唯一不撒谎的报错面。
    let work_dir = resolve_command_work_dir(workspace, cwd)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    // Unix shells run `sh -c`, Windows runs PowerShell (whose directory/file
    // commands and quoting rules are the ones the model is instructed to use).
    // With `sandbox` requested + Seatbelt available the whole argv becomes a
    // sandbox-exec invocation (write-confined to the workspace, outbound-only
    // network); otherwise the command runs exactly as before.
    #[cfg(unix)]
    let mut cmd = if sandbox_arg_enabled(workspace, sandbox) {
        let (argv, _wrapped) = sandbox::wrap_command(std::path::Path::new(workspace), &sh_with_pipefail(command));
        let mut parts = argv.into_iter();
        let program = parts.next().unwrap_or_else(|| "sh".into());
        let mut c = silent_child_tokio(TokioCommand::new(program));
        c.args(parts.collect::<Vec<_>>());
        c
    } else {
        let mut c = silent_child_tokio(TokioCommand::new("sh"));
        c.arg("-c");
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        // -EncodedCommand (base64 UTF-16LE) bypasses the Windows command-line
        // quoting mangling; the encoding also carries the exit-code wrapper.
        // 超长命令的 base64 会撞 CreateProcess 32K 命令行硬上限（spawn 直接
        // 失败，模型无路可走）——落盘 .ps1（带 BOM UTF-8，PS 5.1 无 BOM 按
        // ANSI 解码）走 -File + Bypass，wrapper 明文与 EncodedCommand 同一份
        // （与 TS powershellNeedsFileLaunch 同刀，阈值两侧一致）。
        let encoded_command = powershell_encoded_command(command);
        if encoded_command.len() > POWERSHELL_CMDLINE_MAX {
            let script = write_powershell_script_file(command)
                .map_err(|e| std::io::Error::new(e.kind(), format!("script file: {}", e)))?;
            let mut c = silent_child_tokio(TokioCommand::new("powershell"));
            c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
            c.arg(&script);
            c
        } else {
            let mut c = silent_child_tokio(TokioCommand::new("powershell"));
            c.args(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
            c.arg(&encoded_command);
            c
        }
    };
    // 非 sandbox 的 sh -c 分支：命令在这里作为 -c 的参数传入；sandbox 分支
    // 的 argv 已含完整命令，不再追加（否则会多一个孤儿参数）。
    #[cfg(not(windows))]
    if !sandbox_arg_enabled(workspace, sandbox) {
        cmd.arg(sh_with_pipefail(command));
    }
    // A Finder-launched app inherits a minimal PATH; inject the extended
    // probe PATH so `node` / `bun` / `python3` / nvm / Homebrew commands
    // actually resolve (see probe_extra_path_dirs).
    #[cfg(unix)]
    cmd.env("PATH", probe_path());
    cmd.current_dir(&work_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    if let Some(resolved) = effective_proxy_url(proxy_url.unwrap_or("")) {
        if !valid_proxy_url(&resolved) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "proxy URL must start with http://, https://, socks5://, or socks5h://"));
        }
        cmd.env("HTTP_PROXY", &resolved)
            .env("HTTPS_PROXY", &resolved)
            .env("ALL_PROXY", &resolved)
            .env("NO_PROXY", "localhost,127.0.0.1,::1");
    }
    if let Some(env) = env {
        for (key, value) in env {
            cmd.env(key, value);
        }
    }
    cmd.spawn()
}

/// Send SIGKILL to the process group led by `pid` (negative pgid kills the
/// whole group on Unix — the child was spawned with process_group(0), so its
/// pgid equals its pid).
#[cfg(unix)]
fn kill_process_group(pid: i32) -> std::io::Result<()> {
    let ret = unsafe { libc::kill(-pid, libc::SIGKILL) };
    if ret == 0 {
        Ok(())
    } else {
        let err = std::io::Error::last_os_error();
        // ESRCH: the process already exited (normal race between command
        // completion and a kill arriving) — nothing to kill, treat as success.
        if err.kind() == std::io::ErrorKind::NotFound {
            Ok(())
        } else {
            Err(err)
        }
    }
}

#[cfg(windows)]
fn kill_process_group(pid: i32) -> std::io::Result<()> {
    // Windows has no POSIX process groups; terminate the whole command tree
    // (/T) forcibly (/F) via taskkill. A missing process (normal race between
    // command completion and a kill arriving) is treated as success.
    let status = silent_child(std::process::Command::new("taskkill"))
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .status()?;
    if status.success() {
        Ok(())
    } else if status.code() == Some(128) {
        // ERROR_PROC_NOT_FOUND: the process already exited (normal race between
        // command completion and a kill arriving) — treat as success, mirroring
        // the Unix ESRCH handling.
        Ok(())
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            format!("taskkill exit {:?}", status.code()),
        ))
    }
}

/// Splits a byte stream into live-streamable chunks for execute_command_stream.
///
/// BufReader::read_line segments ONLY on `\n`, so pip/npm/bun in-place progress
/// bars — which redraw in place with a bare carriage return and no newline —
/// accumulate inside one growing "line" and emit nothing until the command
/// exits. The GUI then sits on a static spinner for the whole install and reads
/// as frozen (假死).
///
/// This splitter treats `\r` as a boundary too: `\r\n` and `\n` yield a normal
/// line, a LONE `\r` yields a `progress` chunk that the GUI renders by redrawing
/// the previous progress line (terminal-style), and whatever trails at EOF is
/// flushed as a final normal line. Only ASCII `\r`/`\n` bytes are ever used as
/// boundaries, so a chunk split across a UTF-8 codepoint still slices cleanly.
struct StreamLineSplitter {
    pending: Vec<u8>,
}

/// One streamed chunk: `progress` marks a lone-`\r` redraw (the GUI replaces its
/// last progress line) vs a normal `\n`-terminated line (the GUI appends).
struct StreamLine {
    line: String,
    progress: bool,
}

fn trim_trailing_ws(slice: &[u8]) -> &[u8] {
    let mut end = slice.len();
    while end > 0 {
        match slice[end - 1] {
            b' ' | b'\t' | b'\r' | b'\n' => end -= 1,
            _ => break,
        }
    }
    &slice[..end]
}

impl StreamLineSplitter {
    fn new() -> Self {
        Self { pending: Vec::new() }
    }

    /// Feed freshly-read bytes; returns the complete chunks they produced.
    fn push(&mut self, bytes: &[u8]) -> Vec<StreamLine> {
        self.pending.extend_from_slice(bytes);
        let mut out = Vec::new();
        let len = self.pending.len();
        let mut scan = 0;
        loop {
            // Find the earliest boundary. The scan stops at the first `\n`, so
            // `cr` (first `\r`) is always strictly before that newline — exactly
            // the ambiguity that decides lone-`\r` (progress) vs `\r\n` (normal).
            let mut newline: Option<usize> = None;
            let mut cr: Option<usize> = None;
            for (i, &b) in self.pending[scan..len].iter().enumerate() {
                if b == b'\n' {
                    newline = Some(scan + i);
                    break;
                }
                if b == b'\r' && cr.is_none() {
                    cr = Some(scan + i);
                }
            }
            match (cr, newline) {
                (Some(r), Some(n)) if r + 1 == n => {
                    // \r\n terminator — a normal line, consumed through the \n.
                    let trimmed = trim_trailing_ws(&self.pending[scan..r]);
                    if !trimmed.is_empty() {
                        out.push(StreamLine {
                            line: decode_process_output(trimmed),
                            progress: false,
                        });
                    }
                    scan = n + 1;
                }
                (Some(r), _) => {
                    // Lone \r — an in-place progress redraw, streamed live.
                    let trimmed = trim_trailing_ws(&self.pending[scan..r]);
                    if !trimmed.is_empty() {
                        out.push(StreamLine {
                            line: decode_process_output(trimmed),
                            progress: true,
                        });
                    }
                    scan = r + 1;
                }
                (None, Some(n)) => {
                    let trimmed = trim_trailing_ws(&self.pending[scan..n]);
                    if !trimmed.is_empty() {
                        out.push(StreamLine {
                            line: decode_process_output(trimmed),
                            progress: false,
                        });
                    }
                    scan = n + 1;
                }
                (None, None) => break,
            }
            if scan >= len {
                break;
            }
        }
        if scan > 0 {
            self.pending.drain(..scan);
        }
        out
    }

    /// Flush whatever is still buffered when the stream ends — a final line
    /// with no trailing newline — or nothing.
    fn finish(&mut self) -> Vec<StreamLine> {
        if self.pending.is_empty() {
            return Vec::new();
        }
        let trimmed = trim_trailing_ws(&self.pending).to_vec();
        self.pending.clear();
        if trimmed.is_empty() {
            Vec::new()
        } else {
            vec![StreamLine {
                line: decode_process_output(&trimmed),
                progress: false,
            }]
        }
    }
}

/// Time/size batching for streamed command lines. Every Channel message costs
/// one main-thread ExecuteScript on WebView2 (wry must hop to the UI/STA
/// thread); a build command (npm/cargo/pip) emits hundreds of lines per second
/// and project builds run several tools in parallel, so per-line forwarding
/// saturated the Windows UI thread into the 2026-11-09 freeze class (busy
/// cursor, input dead, progressive hang). Consecutive non-progress lines ride
/// out together joined by '\n'; the WebView splits them back into one event
/// per line (TauriToolAdapter onmessage), so downstream — collected result,
/// live preview — still sees exactly one event per line. Progress (\r
/// in-place redraw) lines must stay lone (each replaces the previous progress
/// line on the GUI): a pending batch is flushed before one, and a progress
/// line never joins a batch.
const COMMAND_LINE_FLUSH_MS: u128 = 100;
const COMMAND_LINE_FLUSH_BYTES: usize = 8 * 1024;

struct LineBatch {
    buf: String,
    last_flush: Instant,
}

impl LineBatch {
    fn new() -> Self {
        Self { buf: String::new(), last_flush: Instant::now() }
    }

    /// Append one line; returns the joined batch when it is due for the wire
    /// (size cap or time gate). The separator goes BETWEEN lines, never
    /// trailing, so the WebView's split('\n') reproduces the exact line list
    /// (empty lines included).
    fn push(&mut self, line: &str) -> Option<String> {
        if !self.buf.is_empty() {
            self.buf.push('\n');
        }
        self.buf.push_str(line);
        if self.buf.len() >= COMMAND_LINE_FLUSH_BYTES
            || self.last_flush.elapsed().as_millis() >= COMMAND_LINE_FLUSH_MS
        {
            return Some(self.take());
        }
        None
    }

    fn take(&mut self) -> String {
        self.last_flush = Instant::now();
        std::mem::take(&mut self.buf)
    }
}

/// Send one (possibly multi-line) batch or a lone progress line in the
/// execute_command_stream envelope. `progress` is omitted (JS defaults it to
/// false) — only genuine in-place redraw lines carry it. ANSI escapes are
/// stripped here — the last stop before the wire — so streamed colored output
/// reads as plain text exactly like the non-streamed path does; a sequence
/// split across a batch boundary leaves a rare fragment behind, which beats
/// the old behavior of forwarding every escape verbatim.
fn send_line_batch(ch: &Channel<String>, kind: &str, content: &str, progress: bool) -> bool {
    let content = strip_ansi(content);
    let msg = if progress {
        serde_json::json!({ "type": kind, "content": content, "progress": true })
    } else {
        serde_json::json!({ "type": kind, "content": content })
    };
    ch.send(msg.to_string()).is_ok()
}

/// Non-Windows has no CLIXML at all (a PowerShell-only serialization), so the
/// streamed filter below needs an identity unwrap there to compile.
fn unwrap_clixml_if_windows(text: String) -> String {
    #[cfg(windows)]
    {
        unwrap_clixml(text)
    }
    #[cfg(not(windows))]
    {
        text
    }
}

/// Split an unwrapped CLIXML payload back into streamable lines. An empty
/// payload (a pure progress envelope was dropped) produces no events at all.
fn clixml_lines(text: String) -> Vec<StreamLine> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split('\n')
        .map(|line| StreamLine { line: line.to_string(), progress: false })
        .collect()
}

/// Guard against a document that never closes (a tool that merely prints
/// lines starting with `<Objs` would otherwise buffer the whole stream).
const CLIXML_STREAM_BUFFER_CAP: usize = 1024 * 1024;

/// Streamed stderr's CLIXML reassembler. PS 5.1 serializes error records as
/// `#< CLIXML` header line + `<Objs …>…</Objs>` document — per-line cleanup
/// would cut the XML to ribbons, so the envelope's lines are gathered until
/// `</Objs>` lands, then unwrapped whole (unwrap_clixml) and re-split into
/// clean text lines. Pass-through everywhere else:
/// - lines outside an envelope stream through untouched;
/// - a lone-`\r` progress redraw can never be part of an envelope and is
///   never buffered;
/// - a stream that ends mid-envelope flushes whatever accumulated through
///   the unwrap (a truncated document without stream records comes back as
///   itself, so the raw bytes stay visible);
/// - over the cap, the buffer is forwarded as-is (stop-loss).
/// On non-Windows (and on stdout) the filter is inert.
struct StreamClixmlFilter {
    stderr: bool,
    pending: Option<String>,
}

impl StreamClixmlFilter {
    fn new(stderr: bool) -> Self {
        #[cfg(not(windows))]
        let stderr = false;
        Self { stderr, pending: None }
    }

    fn feed(&mut self, chunks: Vec<StreamLine>) -> Vec<StreamLine> {
        if !self.stderr {
            return chunks;
        }
        let mut out = Vec::with_capacity(chunks.len());
        for chunk in chunks {
            if chunk.progress {
                out.push(chunk);
                continue;
            }
            let trimmed = chunk.line.trim_start();
            match self.pending.take() {
                Some(mut buf) => {
                    buf.push('\n');
                    buf.push_str(&chunk.line);
                    if buf.contains("</Objs>") {
                        out.extend(clixml_lines(unwrap_clixml_if_windows(buf)));
                    } else if buf.len() > CLIXML_STREAM_BUFFER_CAP {
                        out.extend(clixml_lines(buf));
                    } else {
                        self.pending = Some(buf);
                    }
                }
                None => {
                    if trimmed.starts_with("#<") && trimmed.contains("CLIXML")
                        || trimmed.starts_with("<Objs")
                    {
                        let buf = chunk.line;
                        if buf.contains("</Objs>") {
                            out.extend(clixml_lines(unwrap_clixml_if_windows(buf)));
                        } else {
                            self.pending = Some(buf);
                        }
                    } else {
                        out.push(chunk);
                    }
                }
            }
        }
        out
    }

    fn flush(&mut self) -> Vec<StreamLine> {
        match self.pending.take() {
            Some(buf) => clixml_lines(unwrap_clixml_if_windows(buf)),
            None => Vec::new(),
        }
    }
}

/// Drain one command pipe through StreamLineSplitter, pushing lines to the
/// Channel batched (see LineBatch) as `{ "type": <kind>, "content": ... }`.
async fn stream_pipe_lines<R>(raw: R, ch: Channel<String>, kind: &'static str)
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut reader = BufReader::new(raw);
    let mut splitter = StreamLineSplitter::new();
    let mut batch = LineBatch::new();
    let mut buf = vec![0u8; 4096];
    let mut clixml = StreamClixmlFilter::new(kind == "stderr");
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                for chunk in clixml.feed(splitter.push(&buf[..n])) {
                    if chunk.progress {
                        // In-place redraw: flush any pending batch first so
                        // wire order matches pipe order, then send lone.
                        if !batch.buf.is_empty()
                            && !send_line_batch(&ch, kind, &batch.take(), false)
                        {
                            return;
                        }
                        if !send_line_batch(&ch, kind, &chunk.line, true) {
                            return;
                        }
                    } else if let Some(joined) = batch.push(&chunk.line) {
                        if !send_line_batch(&ch, kind, &joined, false) {
                            return;
                        }
                    }
                }
            }
            Err(_) => break,
        }
    }
    let mut tail = clixml.feed(splitter.finish());
    tail.extend(clixml.flush());
    for chunk in tail {
        let progress = chunk.progress;
        if progress {
            if !batch.buf.is_empty() && !send_line_batch(&ch, kind, &batch.take(), false) {
                break;
            }
            if !send_line_batch(&ch, kind, &chunk.line, true) {
                break;
            }
        } else if let Some(joined) = batch.push(&chunk.line) {
            if !send_line_batch(&ch, kind, &joined, false) {
                break;
            }
        }
    }
    if !batch.buf.is_empty() {
        let joined = batch.take();
        let _ = send_line_batch(&ch, kind, &joined, false);
    }
}

#[cfg(test)]
mod stream_line_splitter_tests {
    use super::*;

    fn lines(chunks: &[&str]) -> Vec<(String, bool)> {
        let mut splitter = StreamLineSplitter::new();
        let mut out = Vec::new();
        for c in chunks {
            for chunk in splitter.push(c.as_bytes()) {
                out.push((chunk.line, chunk.progress));
            }
        }
        for chunk in splitter.finish() {
            out.push((chunk.line, chunk.progress));
        }
        out
    }

    #[test]
    fn newline_terminated_lines_are_normal() {
        let out = lines(&["foo\nbar\n"]);
        assert_eq!(out, vec![("foo".to_string(), false), ("bar".to_string(), false)]);
    }

    #[test]
    fn crlf_is_a_normal_line_terminator() {
        let out = lines(&["foo\r\nbar\r\n"]);
        assert_eq!(out, vec![("foo".to_string(), false), ("bar".to_string(), false)]);
    }

    #[test]
    fn lone_cr_streams_progress_rewrites_live() {
        // pip-style in-place progress bar: no newlines until the very end. Each
        // lone \r closes the previous rewrite; the final 100% is \n-terminated
        // (a normal line). Leading spaces are preserved (bars often indent).
        let out = lines(&["Collecting requests\r  10%\r  45%\r100%\nDone\n"]);
        assert_eq!(
            out,
            vec![
                ("Collecting requests".to_string(), true),
                ("  10%".to_string(), true),
                ("  45%".to_string(), true),
                ("100%".to_string(), false),
                ("Done".to_string(), false),
            ]
        );
    }

    #[test]
    fn progress_before_a_later_newline_is_split_first() {
        // "a\rb\nc": the lone \r is a progress boundary even though a \n follows.
        let out = lines(&["a\rb\nc"]);
        assert_eq!(
            out,
            vec![("a".to_string(), true), ("b".to_string(), false), ("c".to_string(), false)]
        );
    }

    #[test]
    fn chunks_split_across_calls_preserve_the_tail() {
        let mut splitter = StreamLineSplitter::new();
        let first = splitter.push(b"Downloading 10%\r");
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].line, "Downloading 10%");
        assert!(first[0].progress);
        let second = splitter.push(b"Downloading 20%\r");
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].line, "Downloading 20%");
        assert!(second[0].progress);
        let done = splitter.push(b"Downloading 100%\n");
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].line, "Downloading 100%");
        assert!(!done[0].progress);
        assert!(splitter.finish().is_empty());
    }

    #[test]
    fn trailing_tail_flushes_on_finish() {
        let mut splitter = StreamLineSplitter::new();
        let done_line = splitter.push(b"Successfully installed requests\n");
        assert_eq!(done_line.len(), 1);
        assert_eq!(done_line[0].line, "Successfully installed requests");
        assert!(!done_line[0].progress);
        // A tail with no trailing newline sits in the buffer until finish().
        assert!(splitter.push(b"done ").is_empty());
        let tail = splitter.finish();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].line, "done");
        assert!(!tail[0].progress);
    }

    #[test]
    fn multibyte_utf8_split_across_chunks_survives() {
        let mut splitter = StreamLineSplitter::new();
        let s = "安装依赖中…\n";
        let bytes = s.as_bytes();
        // Feed the first two bytes only — mid-codepoint.
        assert!(splitter.push(&bytes[..2]).is_empty());
        let out = splitter.push(&bytes[2..]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].line, "安装依赖中…");
        assert!(!out[0].progress);
    }

    #[test]
    fn empty_and_whitespace_only_rewrites_emit_nothing() {
        let mut splitter = StreamLineSplitter::new();
        assert!(splitter.push(b"\r\r\n  \r").is_empty());
        assert!(splitter.finish().is_empty());
    }
}

#[cfg(test)]
mod stream_line_batch_tests {
    use super::*;

    #[test]
    fn batch_joins_with_separator_never_trailing() {
        let mut batch = LineBatch::new();
        assert!(batch.push("line1").is_none());
        assert!(batch.push("line2").is_none());
        // An empty line is a real line: separator before it, nothing after.
        assert!(batch.push("").is_none());
        assert!(batch.push("line4").is_none());
        let joined = batch.take();
        assert_eq!(joined, "line1\nline2\n\nline4");
    }

    #[test]
    fn split_round_trip_reproduces_the_line_list() {
        // The WebView splits batched content with split('\n'); this is the
        // round-trip contract with TauriToolAdapter's onmessage handler.
        let mut batch = LineBatch::new();
        for line in ["a", "", "b"] {
            let _ = batch.push(line);
        }
        let joined = batch.take();
        assert_eq!(joined.split('\n').collect::<Vec<_>>(), vec!["a", "", "b"]);
    }

    #[test]
    fn size_gate_flushes_the_whole_batch() {
        let mut batch = LineBatch::new();
        assert!(batch.push(&"x".repeat(100)).is_none());
        // Cross COMMAND_LINE_FLUSH_BYTES: everything so far rides out at once.
        let joined = batch
            .push(&"y".repeat(COMMAND_LINE_FLUSH_BYTES))
            .expect("size cap must flush");
        assert_eq!(joined.len(), 100 + 1 + COMMAND_LINE_FLUSH_BYTES);
        assert!(joined.starts_with("xxxx"));
        assert!(joined.ends_with(&"y".repeat(8)));
        // After the flush the batch restarts empty.
        assert!(batch.push("next").is_none());
        assert_eq!(batch.buf, "next");
    }

    #[test]
    fn progress_lines_stay_out_of_batches_contract() {
        // stream_pipe_lines flushes the batch before a progress line and sends
        // the progress line lone — this test locks the shape of both messages
        // (progress flag only on the lone line, batched messages omit it).
        let batched = serde_json::json!({ "type": "stdout", "content": "a\nb" });
        assert_eq!(batched["progress"], serde_json::Value::Null);
        let lone = serde_json::json!({ "type": "stdout", "content": "10%", "progress": true });
        assert_eq!(lone["progress"], serde_json::Value::Bool(true));
    }
}

#[cfg(test)]
mod delta_batch_tests {
    use super::*;

    #[test]
    fn delta_batch_message_shape_by_kind() {
        let answer = delta_batch_message(1, "hello");
        assert_eq!(answer["type"], "delta");
        assert_eq!(answer["content"], "hello");
        let thinking = delta_batch_message(2, "hmm");
        assert_eq!(thinking["type"], "reasoning");
        assert_eq!(thinking["content"], "hmm");
        // kind 0 must never reach the wire with content — flush_delta_batch
        // guards on an empty buffer; shape-fallback is "delta" regardless.
        assert_eq!(delta_batch_message(0, "x")["type"], "delta");
    }

    #[test]
    fn delta_batch_size_gate_thresholds() {
        // Below cap: not due on size alone... but due on time is faked via a
        // stale Instant; here lock the size leg only.
        let small = "a".repeat(DELTA_FLUSH_BYTES - 1);
        // Windows 的 Instant 是开机后的 QPC，减 1h 在刚开机的机器上直接 panic
        // （overflow when subtracting duration from instant，2026-11-28 实测）；
        // 时间腿只需要「已超过阈值」，退而求其次减刚过阈值一点点就够。
        let now = Instant::now();
        let stale = now
            .checked_sub(std::time::Duration::from_secs(3600))
            .or_else(|| now.checked_sub(std::time::Duration::from_millis((DELTA_FLUSH_MS + 1) as u64)))
            .expect("a stale instant at least one flush window in the past");
        assert!(delta_batch_due(&small, &stale, DELTA_FLUSH_MS, DELTA_FLUSH_BYTES)); // time leg
        let fresh = Instant::now();
        assert!(!delta_batch_due(&small, &fresh, DELTA_FLUSH_MS, DELTA_FLUSH_BYTES)); // neither leg
        let big = "a".repeat(DELTA_FLUSH_BYTES);
        assert!(delta_batch_due(&big, &fresh, DELTA_FLUSH_MS, DELTA_FLUSH_BYTES)); // size leg
        assert!(!delta_batch_due("", &stale, DELTA_FLUSH_MS, DELTA_FLUSH_BYTES)); // empty never flushes
        // 拖动感知全停(2026-11-25 真机判例:滞后执行=主线程队列积压):hold 期
        // 时间腿永不触发、字节腿放大到 512KB——渲染管线完全静止。
        assert!(!delta_batch_due(&small, &stale, RESIZE_FEED_HOLD_TIME_MS, RESIZE_FEED_HOLD_BYTES));
        let huge = "a".repeat(RESIZE_FEED_HOLD_BYTES);
        assert!(delta_batch_due(&huge, &fresh, RESIZE_FEED_HOLD_TIME_MS, RESIZE_FEED_HOLD_BYTES)); // OOM 防线仍在
        // 非拖动期窗口外:字节数腿按常规 16KB 生效。
        assert!(delta_batch_due(&big, &fresh, DELTA_FLUSH_MS, DELTA_FLUSH_BYTES));
    }

    #[test]
    fn char_boundary_truncate_cuts_on_codepoint_edges() {
        let s = "西安天气很好";
        // Exact byte cut inside a 3-byte CJK char backs up to the boundary.
        let cut = char_boundary_truncate(s, 4);
        assert_eq!(cut, "西"); // 3 bytes for 西, 4th byte is mid-安
        assert_eq!(char_boundary_truncate(s, 3), "西");
        assert_eq!(char_boundary_truncate(s, 6), "西安");
        assert_eq!(char_boundary_truncate(s, 0), "");
        assert_eq!(char_boundary_truncate("abc", 100), "abc");
    }
}

/// Core of execute_command_stream, split out for unit testing (a Tauri
/// CommandRegistry State can't be constructed inside a plain test).
async fn execute_command_stream_inner(
    registry: &StdMutex<BTreeMap<String, u32>>,
    id: &str,
    workspace: &str,
    command: &str,
    on_output: &Channel<String>,
    proxy_url: Option<&str>,
    sandbox: Option<bool>,
    timeout_ms: Option<u64>,
    cwd: Option<&str>,
    env: Option<&HashMap<String, String>>,
) -> Result<i32, String> {
    let mut child = spawn_shell_command(workspace, command, proxy_url, sandbox, cwd, env).map_err(|e| format!("spawn: {}", e))?;

    // Take the pipes BEFORE registering so an early return on a missing pipe
    // (practically impossible with Stdio::piped, but the API allows it) can't
    // leave a stale pid in the registry.
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;

    // Register the running process under the tool-call id so the GUI can
    // cancel it mid-run (kill_command). An empty id (legacy callers) skips
    // registration — the command still runs, just uncancellable.
    let pid = child.id().unwrap_or(0);
    if !id.is_empty() {
        let mut reg = registry.lock().map_err(|e| format!("lock: {}", e))?;
        reg.insert(id.to_string(), pid);
    }

    let ch_stdout = on_output.clone();
    let ch_stderr = on_output.clone();

    // Drain both pipes through the \r-aware splitter (see StreamLineSplitter) so
    // npm/bun/pip in-place progress bars stream live instead of holding the GUI
    // on a static spinner until the command exits.
    let mut stdout_task = tokio::spawn(async move {
        stream_pipe_lines(stdout, ch_stdout, "stdout").await;
    });

    let mut stderr_task = tokio::spawn(async move {
        stream_pipe_lines(stderr, ch_stderr, "stderr").await;
    });

    // Wait for the shell first. A background server may keep inherited pipes
    // open after the shell exits, so waiting for EOF before waiting for the
    // child would deadlock the tool forever.
    let wait_result = tokio::time::timeout(command_timeout(timeout_ms), child.wait()).await;
    let timed_out = wait_result.is_err();
    if timed_out && pid != 0 {
        let _ = kill_process_group(pid as i32);
    }
    let exit_status = match wait_result {
        Ok(Ok(status)) => status.code().unwrap_or(-1),
        Ok(Err(_)) => -1,
        Err(_) => tokio::time::timeout(COMMAND_TERMINATION_TIMEOUT, child.wait())
            .await
            .ok()
            .and_then(|result| result.ok())
            .and_then(|status| status.code())
            .unwrap_or(-1),
    };

    // Drain normal output briefly, but never let a descendant that inherited
    // the pipes hold the tool open after the shell has finished. Abort a
    // reader that outlives the drain window instead of detaching it forever.
    let (stdout_done, stderr_done) = tokio::join!(
        tokio::time::timeout(COMMAND_PIPE_DRAIN_TIMEOUT, &mut stdout_task),
        tokio::time::timeout(COMMAND_PIPE_DRAIN_TIMEOUT, &mut stderr_task),
    );
    if stdout_done.is_err() {
        stdout_task.abort();
    }
    if stderr_done.is_err() {
        stderr_task.abort();
    }

    if timed_out {
        let timeout_line = serde_json::json!({
            "type": "stderr",
            "content": format!("Command timed out after {}s and was terminated — partial output preserved. For long builds/tests: rerun with background:true (returns pid + logFile immediately, poll with task_list), or pass timeoutMs up to 600000.", command_timeout(timeout_ms).as_secs()),
        });
        let _ = on_output.send(timeout_line.to_string());
    }

    // Always unregister, even when wait failed (the process may already be
    // gone) — a stale entry would make a later kill_command target a reused
    // pid and kill an unrelated process.
    if !id.is_empty() {
        let mut reg = registry.lock().map_err(|e| format!("lock: {}", e))?;
        reg.remove(id);
    }

    let done = serde_json::json!({ "type": "exit", "code": if timed_out { 124 } else { exit_status } });
    let _ = on_output.send(done.to_string());

    Ok(if timed_out { 124 } else { exit_status })
}

/// Execute a shell command with streaming output via Channel (safe concurrent reader pattern).
/// Uses independent reader tasks so stdout and stderr are drained concurrently — no data
/// loss when one pipe closes before the other. The command is registered in the
/// CommandRegistry under `id` while it runs, so the GUI can cancel it (kill_command) when
/// the user stops the turn.
#[cfg(test)]
mod execute_command_timeout_tests {
    use super::*;

    /// 超时部分输出保留（2026-11-17 大项目测试超时判例）：echo 先产出、sleep
    /// 撞超时——kill 后管道关闭，stdout 必须带着已产出的部分回来，stderr 带
    /// 出路指引；不再是一句 timed out 配空 stdout。
    #[tokio::test]
    async fn timeout_preserves_partial_output_and_guides_exit_paths() {
        let workspace = std::env::temp_dir().join(format!("pure-cmd-timeout-{}", std::process::id()));
        fs::create_dir_all(&workspace).unwrap();
        // 用 `;` 而不是 `&&`：Windows 走 PowerShell 5.1，`&&` 是 7.x 才有的
        // 语法（5.1 直接语法错、命令立刻结束，等不到超时）。`sleep` 两边都有。
        let result = execute_command(
            workspace.to_string_lossy().to_string(),
            "echo partial-marker-kept; sleep 30".to_string(),
            None,
            None,
            None,
            // 下限是 1000ms（command_timeout 夹紧），而 Windows 上 powershell
            // 冷启动本身就能吃掉一秒多；CI runner 负载高时 2.5s 也会在 echo
            // 产出前就撞超时（2026-12-09 判例：stdout 恒空、假红）。给 6s 既
            // 留出冷启动余量，又远小于 30s 的 sleep，超时语义不变。
            Some(6_000),
            None,
        )
        .await
        .unwrap();
        let stdout = result["stdout"].as_str().unwrap_or_default();
        let stderr = result["stderr"].as_str().unwrap_or_default();
        assert!(stdout.contains("partial-marker-kept"), "partial stdout preserved: {stdout:?}");
        assert!(stderr.contains("background:true"), "exit-path guidance: {stderr:?}");
        assert_eq!(result["exitCode"], 124);
        fs::remove_dir_all(&workspace).ok();
    }
}

#[tauri::command]
async fn execute_command_stream(
    state: tauri::State<'_, CommandRegistry>,
    id: String,
    workspace: String,
    command: String,
    on_output: Channel<String>,
    proxy_url: Option<String>,
    sandbox: Option<bool>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
    env: Option<HashMap<String, String>>,
) -> Result<i32, String> {
    execute_command_stream_inner(&state, &id, &workspace, &command, &on_output, proxy_url.as_deref(), sandbox, timeout_ms, cwd.as_deref(), env.as_ref()).await
}

/// Expand the downloader's path spec into a concrete absolute file path.
/// `$HOME` / `$PWD` are the WebView's shell-style specs; `~/` is what the
/// model sometimes writes through. `workspace` gives `$PWD` its meaning.
/// Anything that still lands on a non-absolute path falls back to
/// `~/Downloads/<basename>`: the GUI's CWD is not the workspace (launched
/// from Finder it is `/`), so a CWD-relative write would silently create the
/// file somewhere the card's reported path never points at — the 2026-10-11
/// 「打开所在文件夹里没有文件」 bug class. Reports and writes must share one
/// path, so this is the single expansion both sides go through.
fn expand_download_path(spec: &str, workspace: &str, home: &str) -> String {
    let ws = workspace.trim_end_matches(['/', '\\']);
    let expanded = if let Some(rest) = spec.strip_prefix("$HOME") {
        format!("{home}{rest}")
    } else if let Some(rest) = spec.strip_prefix("$PWD") {
        if ws.is_empty() {
            format!("{home}/Downloads{rest}")
        } else {
            format!("{ws}{rest}")
        }
    } else if let Some(rest) = spec.strip_prefix("~/") {
        format!("{}/{}", home.trim_end_matches('/'), rest)
    } else {
        spec.to_string()
    };
    if std::path::Path::new(&expanded).is_absolute() {
        return expanded;
    }
    let name = std::path::Path::new(&expanded)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "download".into());
    format!("{home}/Downloads/{name}")
}

/// Native downloader for the GUI's download_file tool. Replaces the fragile
/// POSIX shell pipeline (curl HEAD probes + awk field parsing + stat polling —
/// broken on Windows, blind to the app's proxy config, one shot with no
/// resume) with reqwest: proxy-aware via build_http_client (including the
/// corporate HTTP/1.1 CONNECT workaround), browser UA + same-origin Referer
/// (hotlink protection), Range resume from the partial file, bounded retries
/// with backoff, and the SAME JSON progress-line protocol
/// (`{"type":"dl"|"done",…}`) the WebView already parses.
///
/// `$HOME` / `$PWD` in `path` are expanded from the environment / `workspace`
/// — the WebView cannot know the real home dir. Returns 0 on success, 1 when
/// every attempt failed (the last error rides the final done line), and -1
/// when the GUI cancelled the transfer (kill_command fired the cancel
/// channel): the partial file stays on disk for a later resume.
#[tauri::command]
async fn download_file_stream(
    state: tauri::State<'_, DownloadCancelRegistry>,
    url: String,
    path: String,
    workspace: String,
    on_output: Channel<String>,
    proxy_url: Option<String>,
    max_attempts: Option<u32>,
    id: Option<String>,
) -> Result<i32, String> {
    use futures_util::StreamExt;
    use std::io::Write;

    // Stop wiring: the GUI calls kill_command(toolCall id) when the turn is
    // aborted. There is no child pid here to SIGKILL — the cancel channel is
    // the whole kill — and every long await below selects on it, so a stopped
    // download exits in milliseconds instead of finishing in the background
    // (burning bandwidth and writing a file nobody is waiting for). The guard
    // drops the registry entry on every exit path so stale ids never
    // accumulate; empty ids (legacy callers) skip registration entirely.
    let cancel_id = id.as_deref().unwrap_or("").to_string();
    let mut cancel_rx = register_chat_cancel(&state.inner().0, &cancel_id);
    let _cancel_guard = ChatCancelGuard { registry: state.inner().0.clone(), key: cancel_id };
    let mut cancelled = false;

    // ── Path expansion ($HOME / $PWD / ~) + parent dirs ──
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".into());
    let file_path = expand_download_path(&path, &workspace, &home);
    if let Some(parent) = std::path::Path::new(&file_path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let filename = std::path::Path::new(&file_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "download".into());

    let emit = |line: String| {
        // The WebView's channel parser expects the execute_command_stream
        // envelope: {type:"stdout", content:<progress json line>}.
        let _ = on_output.send(serde_json::json!({"type":"stdout","content": line}).to_string());
    };

    let attempts = max_attempts.unwrap_or(3).clamp(1, 5);
    let mut last_err = String::from("unknown error");
    'attempts: for attempt in 1..=attempts {
        // Resume: keep the partial file from a previous attempt and ask the
        // server for the remainder. A 200 answer (no Range support) restarts
        // from zero; a 206 appends.
        let existing = std::fs::metadata(&file_path).map(|m| m.len()).unwrap_or(0);

        let client = match build_http_client(std::time::Duration::from_secs(120), proxy_url.as_deref()) {
            Ok(c) => c,
            Err(e) => {
                last_err = e;
                break;
            }
        };
        let mut req = client.get(&url).header("User-Agent", BROWSER_UA);
        if let Ok(parsed) = reqwest::Url::parse(&url) {
            let origin = parsed.origin().ascii_serialization();
            if origin.starts_with("http") {
                req = req.header("Referer", origin);
            }
        }
        if existing > 0 {
            req = req.header("Range", format!("bytes={existing}-"));
        }

        let resp = match tokio::select! {
            biased;
            _ = &mut cancel_rx => { cancelled = true; break 'attempts; }
            r = req.send() => r,
        } {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("{e}");
                if attempt < attempts {
                    tokio::time::sleep(std::time::Duration::from_millis(600 * attempt as u64)).await;
                }
                continue;
            }
        };
        let status = resp.status();
        // 4xx (except 429) are terminal — the server answered, retrying the
        // same URL cannot help.
        if status.is_client_error() && status != reqwest::StatusCode::TOO_MANY_REQUESTS {
            last_err = format!("HTTP {}", status.as_u16());
            break;
        }
        if !status.is_success() && status != reqwest::StatusCode::PARTIAL_CONTENT {
            last_err = format!("HTTP {}", status.as_u16());
            if attempt < attempts {
                tokio::time::sleep(std::time::Duration::from_millis(800 * attempt as u64)).await;
            }
            continue;
        }
        let resuming = status == reqwest::StatusCode::PARTIAL_CONTENT && existing > 0;
        let base = if resuming { existing } else { 0 };
        let total = resp.content_length().map(|l| l + base);

        let file = if resuming {
            std::fs::OpenOptions::new().append(true).open(&file_path)
        } else {
            std::fs::File::create(&file_path)
        };
        let mut file = match file {
            Ok(f) => f,
            Err(e) => {
                last_err = format!("open {}: {e}", file_path);
                break;
            }
        };

        let mut downloaded = base;
        let mut last_emit = std::time::Instant::now() - std::time::Duration::from_millis(400);
        let mut stream_err: Option<String> = None;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = tokio::select! {
            biased;
            _ = &mut cancel_rx => { cancelled = true; break 'attempts; }
            chunk = stream.next() => chunk,
        } {
            match chunk {
                Ok(bytes) => {
                    downloaded += bytes.len() as u64;
                    if let Err(e) = file.write_all(&bytes) {
                        stream_err = Some(format!("disk write: {e}"));
                        break;
                    }
                    if last_emit.elapsed() >= std::time::Duration::from_millis(300) {
                        last_emit = std::time::Instant::now();
                        emit(
                            serde_json::json!({"type":"dl","downloaded":downloaded,"total":total.unwrap_or(0),"filename":filename,"via":"native"})
                                .to_string(),
                        );
                    }
                }
                Err(e) => {
                    stream_err = Some(format!("{e}"));
                    break;
                }
            }
        }
        drop(file);

        match stream_err {
            None => {
                emit(
                    serde_json::json!({"type":"done","code":0,"path":file_path,"filename":filename,"size":downloaded,"via":"native"})
                        .to_string(),
                );
                return Ok(0);
            }
            Some(e) => {
                // Keep the partial file — the next attempt resumes from it.
                last_err = e;
                if attempt < attempts {
                    tokio::time::sleep(std::time::Duration::from_millis(800 * attempt as u64)).await;
                }
            }
        }
    }

    if cancelled {
        // The GUI stopped the turn: report a distinct exit code so the WebView
        // surfaces "cancelled" instead of a download failure (and never falls
        // back to the shell chain). The partial file stays for a later resume.
        emit(
            serde_json::json!({"type":"done","code":-1,"error":"cancelled","via":"native"})
                .to_string(),
        );
        return Ok(-1);
    }

    emit(
        serde_json::json!({"type":"done","code":1,"error":last_err,"via":"native"})
            .to_string(),
    );
    Ok(1)
}

/// Kill a running command started via execute_command_stream, or cancel an
/// in-flight native download started via download_file_stream. The GUI calls
/// this when the turn is cancelled (Stop button): shell trees are SIGKILLed
/// as a process group so grandchildren don't survive as background orphans;
/// downloads hold no child pid, so their registered cancel channel is fired
/// instead and the transfer loop bails out of its next await. No-op when the
/// id is unknown (already exited or never registered).
#[tauri::command]
async fn kill_command(
    state: tauri::State<'_, CommandRegistry>,
    downloads: tauri::State<'_, DownloadCancelRegistry>,
    id: String,
) -> Result<(), String> {
    let pid = {
        let mut reg = state.lock().map_err(|e| format!("lock: {}", e))?;
        reg.remove(&id)
    };
    if let Some(pid) = pid {
        kill_process_group(pid as i32).map_err(|e| format!("kill: {}", e))?;
    }
    // A live download never has a pid entry and a shell command never has a
    // cancel entry, so checking both is race-free.
    let _ = cancel_chat_stream_inner(&downloads.inner().0, &id);
    Ok(())
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Create Directory
// ═══════════════════════════════════════════════════════════════════════════════

#[tauri::command]
async fn create_directory(workspace: String, path: String) -> Result<String, String> {
    run_blocking(move || {
        let full = resolve(&workspace, &path)?;
        fs::create_dir_all(&full).map_err(|e| format!("mkdir: {}", e))?;
        Ok(format!("Created directory: {}", path))
    })
    .await
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Diff Files
// ═══════════════════════════════════════════════════════════════════════════════

#[tauri::command]
async fn diff_files(workspace: String, path_a: String, path_b: String) -> Result<String, String> {
    run_blocking(move || diff_files_impl(workspace, path_a, path_b)).await
}

fn diff_files_impl(workspace: String, path_a: String, path_b: String) -> Result<String, String> {
    let full_a = resolve(&workspace, &path_a)?;
    let full_b = resolve(&workspace, &path_b)?;

    // Windows ships no `diff` binary; fall back to `git diff --no-index` (Git
    // for Windows ships git.exe) which reports differences with the same
    // exit-code convention (0 identical / 1 differs).
    let output = match silent_child(std::process::Command::new("diff"))
        .arg("-u")
        .arg(&full_a)
        .arg(&full_b)
        .output()
    {
        Ok(o) => o,
        Err(_) => silent_child(std::process::Command::new("git"))
            .args(["diff", "--no-index", "--"])
            .arg(&full_a)
            .arg(&full_b)
            .output()
            .map_err(|e| format!("diff: {}", e))?,
    };

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    match output.status.code() {
        Some(0) => Ok("(files are identical)".to_string()),
        Some(1) => Ok(if stdout.is_empty() { stderr } else { stdout }),
        _ => Err(if stderr.is_empty() {
            "diff failed".to_string()
        } else {
            stderr
        }),
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Web Search (multi-backend, Chinese-priority: cn.bing.com → DuckDuckGo → Bing)
// ═══════════════════════════════════════════════════════════════════════════════
// DuckDuckGo is unreachable on some networks (connection timeouts / blocks),
// which used to make EVERY search fail with a generic request error — the
// agent then saw a wall of identical failures with no way out. The search now
// tries backends in order and stops at the first one that yields results, so
// a dead backend degrades to a working one instead of a hard failure.
// CJK queries get a Chinese-priority order: international Bing frequently
// serves a block page and DuckDuckGo returns IRRELEVANT results for Chinese
// (tested: "西安到重庆 机票" → unrelated education/tax sites), which pushed
// the agent into repeated searches. cn.bing.com returns real Chinese results
// with the SAME b_algo markup, so it is tried FIRST for CJK queries. A
// browser User-Agent + redirect following keeps the endpoints responsive.
// Platform-appropriate: Windows IP sending a macOS UA is a contradiction
// signal that advanced bot detection (Cloudflare, etc.) flags.
// Chrome version tracks current stable (verified via Google versionhistory API).
#[cfg(target_os = "windows")]
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.54 Safari/537.36";

#[cfg(not(target_os = "windows"))]
const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.54 Safari/537.36";

// 浏览器式 Accept：reqwest 不像 curl/undici 那样自带 `Accept: */*`，缺了它
// 部分站点（内容协商严格的站点、反爬网关）会直接回 406 Not Acceptable。
const BROWSER_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,text/plain;q=0.7,*/*;q=0.5";
// ── Charset-aware HTTP body decoding ──
// `Response::text()` only honors a Content-Type charset when one is declared
// and silently assumes UTF-8 otherwise — GBK/GB2312 pages (common on Chinese
// sites) then decode as mojibake. The charset is resolved in priority order:
// Content-Type header charset → HTML <meta> charset sniff → UTF-8. Mirrors
// readResponseText in src/adapter/node/NodeToolAdapter.ts.

/// Extract the charset parameter from a Content-Type header, if declared.
fn charset_from_content_type(content_type: &str) -> Option<String> {
    let lower = content_type.to_lowercase();
    let idx = lower.find("charset")?;
    // Skip whitespace around the `=` (nonstandard `charset = gb2312` headers)
    // so the Rust parse mirrors the Node regex `charset\s*=\s*`.
    let after_eq = lower[idx + "charset".len()..]
        .trim_start()
        .strip_prefix('=')?;
    let mut rest = after_eq.trim_start();
    if rest.starts_with('"') || rest.starts_with('\'') {
        rest = &rest[1..];
    }
    let end = rest.find([';', '"', '\'']).unwrap_or(rest.len());
    let label = rest[..end].trim();
    if label.is_empty() {
        None
    } else {
        Some(label.to_string())
    }
}

/// Sniff `<meta charset=…>` / `<meta http-equiv="Content-Type" content="…charset=…">`
/// from the first bytes of an HTML page. The meta tag is ASCII, so scanning a
/// lossily-UTF-8-decoded head slice is safe even when the body is GBK.
fn sniff_html_charset(head: &[u8]) -> Option<String> {
    let lower = String::from_utf8_lossy(head).to_lowercase();
    let start = lower.find("<meta")?;
    let tag_end = lower[start..].find('>')? + start;
    let tag = &lower[start..tag_end];
    let cs = tag.find("charset=")?;
    let after = &tag[cs + "charset=".len()..];
    let stop = after
        .find(|c: char| c == '"' || c == '\'' || c == ' ' || c == ';' || c == '/')
        .unwrap_or(after.len());
    let label: String = after[..stop]
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if label.is_empty() {
        None
    } else {
        Some(label)
    }
}

/// Decode bytes with a resolved charset label, falling back to UTF-8.
/// encoding_rs normalizes WHATWG labels (gb2312/gb_2312-80 → GBK), so the
/// declared label is passed through; utf-8-family and latin1 labels (the
/// common mislabel for actually-UTF-8 pages) skip re-decoding to avoid
/// regressions. A leading BOM is stripped on both paths (mirrors the Node
/// TextDecoder and the old reqwest .text() behavior).
fn decode_bytes_with_label(bytes: &[u8], label: Option<&str>) -> String {
    let encoding = label
        .filter(|l| !is_utf8_family_label(l))
        .and_then(|l| encoding_rs::Encoding::for_label(l.as_bytes()));
    let (decoded, _) = match encoding {
        Some(enc) => enc.decode_with_bom_removal(bytes),
        None => encoding_rs::UTF_8.decode_with_bom_removal(bytes),
    };
    decoded.into_owned()
}

async fn response_text_with_charset(resp: reqwest::Response) -> Result<String, String> {
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = resp.bytes().await.map_err(|e| format!("read: {}", e))?;
    let label = charset_from_content_type(&content_type)
        .or_else(|| sniff_html_charset(&bytes[..bytes.len().min(2048)]));
    Ok(decode_bytes_with_label(&bytes, label.as_deref()))
}

fn is_utf8_family_label(label: &str) -> bool {
    matches!(
        label.to_ascii_lowercase().as_str(),
        "utf-8" | "utf8" | "us-ascii" | "ascii" | "iso-8859-1" | "iso8859-1" | "latin1" | "latin-1"
    )
}

/// True when the query contains CJK ideographs (CJK Unified Ideographs, CJK
/// Extension A, and CJK Compatibility Ideographs) — the trigger for routing a
/// search through the China Bing backend (cn.bing.com) first. Mirrored by
/// NodeToolAdapter.ts `containsCJK`; both sides have matching tests.
fn is_chinese_query(query: &str) -> bool {
    query.chars().any(|c| {
        matches!(c as u32,
            0x3400..=0x4DBF   // CJK Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
        )
    })
}

// ── TS 单源原语（tools/impl/webSearch / impl/publicApi，P2-5）──
// web_search 编排与公共 API 解析器全部单源在 TS（双端同码），GUI 侧只提供
// 三个无逻辑原语：fetch_page（reqwest 透传 + 学习到的 proxyUrl）、
// web_cache_get/set（与 CLI 共盘同键的 WebCache）。

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PageFetchOutcome {
    status: u16,
    /// redirect follow 后落点（cookie 域归属与劫持检测要用）。
    final_url: String,
    content_type: String,
    /// 原始 Set-Cookie 头（多值逗号连接）：jar 的管理权在 TS 侧——本原语
    /// 不带 cookie store（reqwest 默认即无），否则两侧 jar 会打架。
    set_cookie: Option<String>,
    /// body 字节 base64 过 IPC（charset 解码在 TS 单源——GBK 页必须活着过桥）。
    body_base64: String,
}

/// Bare page-fetch primitive for the TS web-search single source.
#[tauri::command]
async fn fetch_page(
    url: String,
    headers: Option<std::collections::HashMap<String, String>>,
    method: Option<String>,
    body: Option<String>,
    timeout_ms: Option<u64>,
    proxy_url: Option<String>,
) -> Result<PageFetchOutcome, String> {
    let timeout = std::time::Duration::from_millis(timeout_ms.unwrap_or(10_000));
    let client = build_http_client(timeout, proxy_url.as_deref())?;
    let method = method.unwrap_or_else(|| "GET".to_string());
    let upper = method.to_ascii_uppercase();
    let mut req = if upper == "POST" {
        client.post(&url)
    } else if upper == "PUT" {
        client.put(&url)
    } else {
        client.get(&url)
    };
    let mut has_accept = false;
    if let Some(hs) = &headers {
        for (k, v) in hs {
            if k.eq_ignore_ascii_case("accept") {
                has_accept = true;
            }
            req = req.header(k, v);
        }
    }
    if !has_accept {
        req = req.header("Accept", BROWSER_ACCEPT);
    }
    if let Some(b) = body {
        req = req.body(b);
    }
    let resp = req.send().await.map_err(|e| format!("fetch: {}", e))?;
    let status = resp.status().as_u16();
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let set_cookie = {
        let values: Vec<String> = resp
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok().map(|s| s.to_string()))
            .collect();
        if values.is_empty() { None } else { Some(values.join(", ")) }
    };
    let bytes = resp.bytes().await.map_err(|e| format!("read: {}", e))?;
    Ok(PageFetchOutcome {
        status,
        final_url,
        content_type,
        set_cookie,
        body_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

/// 共享盘上 web-cache（~/.pure/cache/web-cache.json，与 CLI 同 key 方案）的
/// 读写原语：缓存的 key 归一/TTL 语义在 TS 单源，这里只管存取。
/// The first get parses the whole cache file (up to 200 entries × 180 KB), and
/// every set re-serializes and rewrites all of it. Both used to run on the UI
/// thread as sync commands — during a web-heavy turn that is a multi-megabyte
/// read/write per tool call at the message loop's expense.
#[tauri::command]
async fn web_cache_get(key: String) -> Option<String> {
    run_blocking(move || Ok(web_cache().lock().unwrap().get(&key)))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
async fn web_cache_set(key: String, value: String, ttl_ms: u64) {
    let _ = run_blocking(move || {
        web_cache().lock().unwrap().set(&key, &value, ttl_ms);
        Ok::<(), String>(())
    })
    .await;
}

/// Minimal percent-encoding for URL path/query components (RFC 3986 unreserved
/// + %XX for the rest). web_scrape 的 wayback 兜底在用；此前住搜索栈旁边
/// 被连带删过一轮，实际是 scrape 链的依赖。
fn urlencoding(s: &str) -> String {
    let mut encoded = String::new();
    for byte in s.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(*byte as char);
            }
            b' ' => encoded.push_str("%20"),
            _ => encoded.push_str(&format!("%{:02X}", byte)),
        }
    }
    encoded
}

fn html_decode(s: &str) -> String {
    let named = s
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&nbsp;", " ")
        .replace("&ensp;", " ");
    decode_numeric_entities(&named)
}

/// Decode `&#\d+;` numeric character references (common in Bing snippets,
/// e.g. `&#0183;` for a middle dot) into their actual characters.
fn decode_numeric_entities(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '&' && i + 1 < chars.len() && chars[i + 1] == '#' {
            let mut j = i + 2;
            let mut digits = String::new();
            while j < chars.len() && chars[j].is_ascii_digit() {
                digits.push(chars[j]);
                j += 1;
            }
            if j < chars.len() && chars[j] == ';' && !digits.is_empty() {
                if let Some(c) = digits.parse::<u32>().ok().and_then(char::from_u32) {
                    result.push(c);
                    i = j + 1;
                    continue;
                }
            }
        }
        result.push(chars[i]);
        i += 1;
    }
    result
}

#[cfg(test)]
mod web_search_tests {
    // 本模块只剩留守函数的测试（CJK 检测 / charset 嗅探 / meta-refresh /
    // 劫持行为锁）；搜索后端与公共 API 解析器的测试已随 P2-5 收敛刀退役，
    // 对应行为的锁搬去了 TS 单源（tools/impl/__tests__）。
    use super::*;

    #[test]
    fn web_cache_flag_matches_the_node_semantics() {
        // 与 Node webCacheEnabled（webCache.ts）逐值同语义：unset=开、显式
        // 空串=关（`PURE_WEB_CACHE=` 是用户主动关，与 unset 是两个值）、
        // off/0/false=关（大小写与首尾空白不敏感）、其余=开。
        assert!(web_cache_enabled_with(None));
        assert!(!web_cache_enabled_with(Some("")));
        assert!(!web_cache_enabled_with(Some("  ")));
        assert!(!web_cache_enabled_with(Some("off")));
        assert!(!web_cache_enabled_with(Some("OFF")));
        assert!(!web_cache_enabled_with(Some("0")));
        assert!(!web_cache_enabled_with(Some("false")));
        assert!(web_cache_enabled_with(Some("on")));
        assert!(web_cache_enabled_with(Some("1")));
        assert!(web_cache_enabled_with(Some("yes")));
    }


    #[test]
    fn chinese_query_detection_mirrors_node() {
        // The CJK detection that routes Chinese queries to cn.bing.com FIRST.
        // NodeToolAdapter.ts `containsCJK` must agree on every case.
        assert!(is_chinese_query("查机票，从西安到重庆"));
        assert!(is_chinese_query("西安到重庆 机票 航班 价格"));
        assert!(is_chinese_query("繁體中文"));
        assert!(!is_chinese_query("flights Xi'an to Chongqing"));
        assert!(!is_chinese_query("rust programming language"));
        assert!(!is_chinese_query(""));
    }

    #[test]
    fn charset_from_content_type_extracts_declared_charset() {
        // The Content-Type header charset is the first authority for decoding
        // a fetched page — mirrors Node charsetFromContentType (including the
        // `charset = x` spacing tolerance and quoted values).
        assert_eq!(
            charset_from_content_type("text/html; charset=gb2312").as_deref(),
            Some("gb2312")
        );
        assert_eq!(
            charset_from_content_type("text/html; charset = gb2312").as_deref(),
            Some("gb2312")
        );
        assert_eq!(
            charset_from_content_type("text/html; charset=\"utf-8\"").as_deref(),
            Some("utf-8")
        );
        assert_eq!(charset_from_content_type("text/html").as_deref(), None);
    }

    #[test]
    fn sniff_html_charset_finds_meta_tag() {
        // Pages without a header charset (very common on Chinese sites) are
        // decoded via their <meta> tag — mirrors Node sniffHtmlCharset.
        let head = br#"<html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"></head>"#;
        assert_eq!(sniff_html_charset(head).as_deref(), Some("gb2312"));
        assert_eq!(
            sniff_html_charset(br"<meta charset=UTF-8>").as_deref(),
            Some("utf-8")
        );
        assert_eq!(
            sniff_html_charset(b"<html><body>no meta</body></html>").as_deref(),
            None
        );
    }

    #[test]
    fn gbk_body_decodes_to_chinese() {
        // 中文 in GBK — the exact bytes a Sogou-style GBK page carries. UTF-8
        // decoding these bytes is mojibake; the charset-aware decode must not
        // be (this is the mechanism behind web_fetch / fetch_search_page).
        let bytes: &[u8] = &[0xd6, 0xd0, 0xce, 0xc4];
        assert_eq!(decode_bytes_with_label(bytes, Some("gb2312")), "中文");
        // utf-8-family labels skip re-decoding (a latin1 mislabel must not
        // garble an actually-UTF-8 page into windows-1252 mojibake).
        assert_eq!(
            decode_bytes_with_label(bytes, Some("utf-8")),
            String::from_utf8_lossy(bytes)
        );
        assert!(is_utf8_family_label("utf-8"));
        assert!(is_utf8_family_label("iso-8859-1"));
        assert!(!is_utf8_family_label("gb2312"));
        assert!(!is_utf8_family_label("big5"));
    }

    #[test]
    fn utf8_bom_is_stripped_on_decode() {
        // A UTF-8 BOM must not leak into the output — mirrors the Node
        // TextDecoder (strips per spec) and the old reqwest .text() path.
        let bytes: &[u8] = &[0xEF, 0xBB, 0xBF, b'h', b'i'];
        assert_eq!(decode_bytes_with_label(bytes, None), "hi");
        assert_eq!(decode_bytes_with_label(bytes, Some("utf-8")), "hi");
    }

    #[test]
    fn detects_meta_refresh_redirect_targets() {
        assert_eq!(
            extract_meta_refresh_url(r#"<meta http-equiv="refresh" content="0; url=https://example.com/new" />"#).as_deref(),
            Some("https://example.com/new")
        );
        assert_eq!(
            extract_meta_refresh_url(r#"<meta content="0;url=https://a.com/" http-equiv="refresh">"#).as_deref(),
            Some("https://a.com/")
        );
        assert_eq!(extract_meta_refresh_url("<html><body>plain</body></html>"), None);
        assert_eq!(extract_meta_refresh_url(r#"<meta http-equiv="refresh" content="5">"#), None);
    }

    /// P2-5b 锁 2（行为锁）：劫持判定与 TS detectResponseHijack 同源 fixtures
    /// —— src/shared/__fixtures__/hijackFixtures.json 由两侧测试同源消费，
    /// 一侧改判定另一侧立刻现红。锁 1（数据锁：static_regex 全表/后缀表/阈值
    /// 与 TS 常量逐条比对）在 TS 侧 netGuard.test.ts。
    #[test]
    fn detect_response_hijack_matches_shared_fixtures() {
        let raw = include_str!("../../src/shared/__fixtures__/hijackFixtures.json");
        let fixtures: serde_json::Value = serde_json::from_str(raw).expect("parse hijackFixtures.json");
        let cases = fixtures["cases"]
            .as_array()
            .expect("cases array");
        assert!(cases.len() >= 15, "fixture coverage shrank");
        for case in cases {
            let probe = HijackProbe {
                request_url: case["requestUrl"].as_str().unwrap_or(""),
                final_url: case["finalUrl"].as_str().unwrap_or(""),
                content_type: case["contentType"].as_str().unwrap_or(""),
                body: case["body"].as_str().unwrap_or(""),
            };
            let expected = case["expectSignal"].as_str();
            let actual = detect_response_hijack(&probe).map(|v| v.signal);
            assert_eq!(
                actual,
                expected,
                "case \"{}\" diverges from the shared fixture",
                case["name"].as_str().unwrap_or("?")
            );
        }
    }
}

#[cfg(test)]
mod resolve_tests {
    use super::*;

    /// P2-5 path_policy 刀的行为锁：expandTilde 输入输出表与 TS 单源
    /// （src/tools/impl/pathPolicy.ts 的 expandTilde）同源消费
    /// src/shared/__fixtures__/pathPolicyFixtures.json。cfg(unix)：展开产物
    /// 的拼接分隔符随 MAIN_SEPARATOR，Windows 形状会漂——那边已有行为断言
    /// 单测兜底（expands_tilde_prefixes_with_injected_home），posix 形状在
    /// unix 上精确锁死。
    #[test]
    #[cfg(unix)]
    fn expand_tilde_matches_shared_fixture_table() {
        let raw = include_str!("../../src/shared/__fixtures__/pathPolicyFixtures.json");
        let fixtures: serde_json::Value = serde_json::from_str(raw).expect("parse pathPolicyFixtures.json");
        let rows = fixtures["expandTilde"].as_array().expect("expandTilde array");
        assert!(rows.len() >= 10, "fixture coverage shrank");
        for row in rows {
            let input = row["input"].as_str().expect("input");
            let home = row["home"].as_str().expect("home");
            let output = row["output"].as_str().expect("output");
            assert_eq!(expand_tilde_with(input, home), output, "input: {input}");
        }
    }

    fn temp_workspace(name: &str) -> String {
        let dir =
            std::env::temp_dir().join(format!("pure-resolve-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // resolve() canonicalizes the workspace base (macOS /var → /private/var);
        // the assertion must compare against the same canonical base.
        let canonical = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        canonical.to_str().unwrap().to_string()
    }

    #[test]
    fn path_info_and_remove_path_are_safe_for_snapshot_restore() {
        let ws = temp_workspace("snapshot");
        let file = PathBuf::from(&ws).join("new.txt");
        fs::write(&file, "agent").unwrap();
        let info = path_info_impl(&ws, "new.txt").unwrap();
        assert_eq!(info["exists"], true);
        assert_eq!(info["isDirectory"], false);
        remove_path_impl(ws.clone(), "new.txt".into(), Some(false)).unwrap();
        assert!(!file.exists());
        assert!(remove_path_impl(ws.clone(), ".".into(), Some(true)).is_err());
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn path_info_rejects_a_deleted_workspace_root() {
        // The GUI's send-time workspace guard relies on this: once the folder
        // is gone, path_info must REJECT (canonicalize fails) rather than
        // report exists=false — rejection is the detection signal.
        let ws = temp_workspace("gone");
        let info = path_info_impl(&ws, ".").unwrap();
        assert_eq!(info["exists"], true);
        assert_eq!(info["isDirectory"], true);
        fs::remove_dir_all(&ws).unwrap();
        assert!(path_info_impl(&ws, ".").is_err());
    }

    #[test]
    fn joins_without_doubling_the_workspace_path() {
        // Regression: the old implementation re-joined the absolute path
        // components onto the base, doubling every path. The resolved path
        // must be exactly base.join(path).
        let ws = temp_workspace("nodouble");
        let r = resolve(&ws, "sub/dir/file.txt").unwrap();
        assert_eq!(r, PathBuf::from(&ws).join("sub/dir/file.txt"));
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn collapses_dot_dot_segments() {
        let ws = temp_workspace("dots");
        let r = resolve(&ws, "a/../b.txt").unwrap();
        assert_eq!(r, PathBuf::from(&ws).join("b.txt"));
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn accepts_absolute_paths_inside_workspace() {
        let ws = temp_workspace("absolute");
        let absolute = PathBuf::from(&ws).join("src/新 文件.txt");
        let r = resolve(&ws, absolute.to_str().unwrap()).unwrap();
        assert_eq!(r, absolute);
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn accepts_new_files_below_a_workspace_with_spaces() {
        let ws = temp_workspace("空 格");
        let r = resolve(&ws, "src/中文 文件.ts").unwrap();
        assert_eq!(r, PathBuf::from(&ws).join("src/中文 文件.ts"));
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn expands_tilde_prefixes_with_injected_home() {
        // 纯函数注入 home，不碰进程环境——任何平台跑结果一致。
        let home = "/Users/tester";
        // 产物用平台分隔符（join 语义），所以精确串按 MAIN_SEPARATOR 拼。
        let sep = std::path::MAIN_SEPARATOR;
        assert_eq!(expand_tilde_with("~", home), home);
        assert_eq!(expand_tilde_with("~/Downloads/a.md", home), format!("/Users/tester{sep}Downloads/a.md"));
        assert_eq!(expand_tilde_with("$HOME", home), home);
        assert_eq!(expand_tilde_with("$HOME/doc.txt", home), format!("/Users/tester{sep}doc.txt"));
        // home 带尾分隔符时不得产生双分隔符。
        assert_eq!(expand_tilde_with("~/a", "/Users/tester/"), format!("/Users/tester{sep}a"));
        // `~\` 的展开产物含平台分隔符，非 Windows 上反斜杠是合法文件名字符，
        // 精确串会随平台漂移——只锁行为（落在 home 下且内容没丢）。
        let backslashed = expand_tilde_with("~\\Downloads\\a.md", home);
        assert!(backslashed.starts_with(home), "{}", backslashed);
        assert!(backslashed.contains("Downloads"), "{}", backslashed);
        assert!(backslashed.contains("a.md"), "{}", backslashed);
        let win_profile = expand_tilde_with("%USERPROFILE%\\doc.txt", home);
        assert!(win_profile.starts_with(home), "{}", win_profile);
        assert!(win_profile.contains("doc.txt"), "{}", win_profile);
        // 非边界与未知形式按字面不动。
        assert_eq!(expand_tilde_with("~user/x", home), "~user/x");
        assert_eq!(expand_tilde_with("$HOMEWORK/x", home), "$HOMEWORK/x");
        assert_eq!(expand_tilde_with("relative/a.txt", home), "relative/a.txt");
    }

    #[test]
    fn resolve_sends_tilde_paths_outside_the_workspace() {
        // `~` 必须展开成主目录而不是 workspace 下的字面 `~` 目录。
        let ws = temp_workspace("tilde");
        let sep = std::path::MAIN_SEPARATOR;
        let r = resolve(&ws, &format!("~{sep}pure-tilde-probe.txt")).unwrap();
        assert!(r.is_absolute(), "{}", r.display());
        // Windows 的 canonicalize 会给绝对路径加 `\\?\` 前缀，拿纯 HOME 直接
        // starts_with 会假红；两边都归一掉 verbatim 前缀再比（2026-11-28 实测）。
        let strip_verbatim = |p: &str| p.trim_start_matches(r"\\?\").to_string();
        assert!(
            strip_verbatim(&r.to_string_lossy()).starts_with(&strip_verbatim(&pure_home_dir())),
            "{}",
            r.display()
        );
        assert!(r.ends_with("pure-tilde-probe.txt"), "{}", r.display());
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn list_files_caps_results_and_reports_truncation() {
        let ws = temp_workspace("list-cap");
        for name in ["a.txt", "b.txt", "c.txt"] {
            fs::write(PathBuf::from(&ws).join(name), "").unwrap();
        }
        let output = list_files_impl(ws.clone(), ".".into(), Some(false), Some(2), None).unwrap();
        assert!(output.contains("[截断]"));
        assert_eq!(
            output.split("\n\n[截断]").next().unwrap().lines().count(),
            2
        );
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn list_files_treats_empty_path_as_workspace_root() {
        // Models that want the workspace root sometimes emit `path: ""` instead
        // of omitting the argument (the schema says "Default: workspace root",
        // and the GUI adapter's `args.path ?? '.'` only catches null/undefined,
        // so "" reaches Rust verbatim). Normalize it like search_files /
        // find_files / glob_files already do.
        let ws = temp_workspace("list-empty-path");
        fs::write(PathBuf::from(&ws).join("hello.txt"), "").unwrap();
        let output = list_files_impl(ws.clone(), String::new(), Some(false), None, None).unwrap();
        assert!(output.contains("hello.txt"));
        let ws_output = list_files_impl(ws.clone(), "  ".into(), Some(false), None, None).unwrap();
        assert!(ws_output.contains("hello.txt"));
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn list_files_pattern_returns_matching_files_only() {
        // P3-5：旧 glob_files 入口并入 list_files(pattern)，路径相对搜索目录。
        let ws = temp_workspace("list-pattern");
        fs::create_dir_all(PathBuf::from(&ws).join("src")).unwrap();
        fs::write(PathBuf::from(&ws).join("src/a.ts"), "").unwrap();
        fs::write(PathBuf::from(&ws).join("src/b.js"), "").unwrap();
        let output =
            list_files_impl(ws.clone(), ".".into(), None, None, Some("src/**/*.ts".into()))
                .unwrap();
        assert!(output.contains("src/a.ts"), "{}", output);
        assert!(!output.contains("src/b.js"), "{}", output);
        let empty = list_files_impl(
            ws.clone(),
            ".".into(),
            None,
            None,
            Some("**/*.none".into()),
        )
        .unwrap();
        assert!(empty.contains("No files matching"), "{}", empty);
        fs::remove_dir_all(&ws).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn allows_reads_through_a_symlink_outside_workspace() {
        let ws = temp_workspace("symlink");
        let outside =
            std::env::temp_dir().join(format!("pure-resolve-outside-{}", std::process::id()));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("evil.txt"), "x").unwrap();
        std::os::unix::fs::symlink(&outside, PathBuf::from(&ws).join("linked")).unwrap();
        // Absolute-path confinement is removed; the symlink resolves to its
        // real target and the read passes through (mirrors the Node adapter).
        // Compare against the CANONICAL target — resolve() canonicalizes
        // existing ancestors (macOS /var → /private/var).
        let r = resolve(&ws, "linked/evil.txt").unwrap();
        assert_eq!(r, fs::canonicalize(outside.join("evil.txt")).unwrap());
        fs::remove_dir_all(&outside).unwrap();
        fs::remove_dir_all(&ws).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_new_files_through_a_dangling_symlink() {
        let ws = temp_workspace("dangling-symlink");
        let link = PathBuf::from(&ws).join("linked");
        std::os::unix::fs::symlink("/definitely/missing/outside", &link).unwrap();
        assert!(resolve(&ws, "linked/evil.txt").is_err());
        assert!(!PathBuf::from(&ws).join("linked/evil.txt").exists());
        fs::remove_file(link).unwrap();
        fs::remove_dir_all(&ws).unwrap();
    }

    #[test]
    fn accepts_absolute_paths_outside_the_workspace() {
        let ws = temp_workspace("absolute-outside");
        let outside =
            std::env::temp_dir().join(format!("pure-resolve-absout-{}", std::process::id()));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        let target = outside.join("note.txt");
        fs::write(&target, "outside").unwrap();
        // Global file reads: absolute paths target any location on disk.
        let r = resolve(&ws, target.to_str().unwrap()).unwrap();
        assert_eq!(r, fs::canonicalize(&target).unwrap());
        fs::remove_dir_all(&outside).unwrap();
        fs::remove_dir_all(&ws).unwrap();
    }
}

#[cfg(test)]
mod file_text_extraction_tests {
    use super::*;
    use std::io::Write as _;



    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-filetext-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_docx_bytes() -> Vec<u8> {
        let xml = "<?xml version=\"1.0\"?><w:document><w:body><w:p><w:r><w:t>公司名称：北极星科技有限公司</w:t></w:r></w:p><w:p><w:r><w:t>地址：北京市</w:t></w:r></w:p></w:body></w:document>";
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        writer
            .start_file("word/document.xml", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(xml.as_bytes()).unwrap();
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn decode_text_bytes_handles_gbk_utf16_and_utf8() {
        // GBK (Chinese Windows ANSI default): 你好 = C4E3 BAC3
        let gbk = [0xC4u8, 0xE3, 0xBA, 0xC3];
        assert_eq!(decode_text_bytes(&gbk), "你好");
        // UTF-16LE with BOM
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in "Hello 你好".encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(decode_text_bytes(&utf16), "Hello 你好");
        // plain UTF-8
        assert_eq!(decode_text_bytes("公司".as_bytes()), "公司");
    }

    #[test]
    fn xml_text_in_tag_extracts_docx_paragraphs() {
        let text = xml_text_in_tag(
            "<w:document><w:p><w:r><w:t>第一段&amp;内容</w:t></w:r></w:p><w:p><w:t>第二段</w:t></w:p></w:document>",
            "w:t",
        );
        assert!(text.contains("第一段&内容"));
        assert!(text.contains("第二段"));
    }

    #[test]
    fn zip_entry_extracts_docx_text() {
        let bytes = make_docx_bytes();
        let text = zip_entry_xml_text(&bytes, "word/document.xml", "w:t").unwrap();
        assert!(text.contains("北极星科技有限公司"));
    }

    fn make_xlsx_bytes() -> Vec<u8> {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let mut put = |name: &str, body: &str| {
            writer
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(body.as_bytes()).unwrap();
        };
        put(
            "xl/workbook.xml",
            "<?xml version=\"1.0\"?><workbook><sheets><sheet name=\"报表\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>",
        );
        put(
            "xl/sharedStrings.xml",
            "<?xml version=\"1.0\"?><sst><si><t>共享文本</t></si></sst>",
        );
        put(
            "xl/worksheets/sheet1.xml",
            "<?xml version=\"1.0\"?><worksheet><sheetData>\
             <row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>北极星科技</t></is></c><c r=\"B1\"><v>1234</v></c></row>\
             <row r=\"2\"><c r=\"A2\" t=\"s\"><v>0</v></c><c r=\"B2\" t=\"inlineStr\"><is><t>研发&amp;产品</t></is></c></row>\
             </sheetData></worksheet>",
        );
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn xlsx_extracts_inline_strings_numbers_and_shared_strings() {
        // 旧实现只读 xl/sharedStrings.xml：SheetJS 默认写 inlineStr，整个表格
        // 返回空文本（read_file 侧当成 "(empty file)"），数字也不进上下文。
        let (text, note) = xlsx_extract_text(&make_xlsx_bytes());
        assert!(note.is_empty(), "note should be empty: {}", note);
        assert!(text.contains("[工作表: 报表]"), "sheet name kept: {}", text);
        assert!(text.contains("北极星科技"), "inlineStr extracted: {}", text);
        assert!(text.contains("1234"), "numeric cell extracted: {}", text);
        assert!(text.contains("共享文本"), "shared string extracted: {}", text);
        assert!(text.contains("研发&产品"), "XML entity decoded: {}", text);
    }

    #[test]
    fn xlsx_without_sheets_returns_an_actionable_note() {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        writer
            .start_file("docProps/app.xml", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"<Properties/>").unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        let (text, note) = xlsx_extract_text(&bytes);
        assert!(text.is_empty());
        assert!(note.contains("没有工作表") || note.contains("找不到工作表"), "{}", note);
    }

    #[test]
    fn pdf_extract_text_handles_literal_and_cid_strings() {
        // Uncompressed content stream + a ToUnicode CMap (C4E3→你, BAC3→好)
        let pdf = concat!(
            "%PDF-1.4\n",
            "1 0 obj\n<< /Type /Catalog >>\nendobj\n",
            "2 0 obj\n<< /Length 400 >>\nstream\n",
            "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n",
            "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n",
            "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
            "1 beginbfchar\n<C4E3> <4F60>\nendbfchar\n",
            "1 beginbfrange\n<BAC3> <BAC3> <597D>\nendbfrange\n",
            "endcmap\nend\nend\nendstream\nendobj\n",
            "3 0 obj\n<< /Length 120 >>\nstream\n",
            "BT\n/F1 12 Tf\n(Hello) Tj\nT*\n<C4E3BAC3> Tj\nET\n",
            "endstream\nendobj\n%%EOF\n",
        );
        let (text, note) = pdf_extract_text(pdf.as_bytes());
        assert!(note.is_empty(), "note should be empty: {}", note);
        assert!(text.contains("Hello"));
        assert!(text.contains("你好"), "CID text should map through ToUnicode: {}", text);
    }

    #[test]
    fn pdf_extract_text_notes_scanned_pdf() {
        let pdf = b"%PDF-1.4\n1 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n%%EOF";
        let (text, note) = pdf_extract_text(pdf);
        assert!(text.is_empty());
        assert!(note.contains("PDF"), "scanned/empty PDF gets an actionable note");
    }

    #[test]
    fn rtf_extract_text_decodes_gbk_escapes_and_unicode() {
        // \'c4\'e3\'ba\'c3 = 你好 (GBK); \u20013 = 中
        let rtf = b"{\\rtf1\\ansi\\ansicpg936 {\\fonttbl {\\f0 \\'cb\\'ce\\'cc\\'e5;}}\\f0\\pard Hello \\'c4\\'e3\\'ba\\'c3\\u20013?\\par}";
        let text = rtf_extract_text(rtf);
        assert!(text.contains("Hello"));
        assert!(text.contains("你好"), "GBK escapes decode: {}", text);
        assert!(text.contains("中"), "unicode escapes decode: {}", text);
    }

    #[test]
    fn extract_file_text_detects_binary_and_ole() {
        let png: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let (text, note) = extract_file_text(&png, std::path::Path::new("logo.png"));
        assert!(text.is_empty());
        assert!(note.contains("PNG"));
        let ole: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
        let (text, note) = extract_file_text(&ole, std::path::Path::new("old.doc"));
        assert!(text.is_empty());
        assert!(note.contains("doc"), "OLE note suggests conversion: {}", note);
    }

    #[test]
    fn extract_file_text_decodes_utf16_bom_before_binary_verdict() {
        // Windows 判例 2026-11-14：PowerShell `>` 重定向产物是 UTF-16LE
        // （"verify" + CRLF，ASCII 段高字节全 0），looks_binary 按「含 NUL」
        // 曾把它判成二进制。带 BOM 的文本必须先解码。
        let mut utf16le: Vec<u8> = vec![0xFF, 0xFE];
        for unit in "hello 你好\r\n".encode_utf16() {
            utf16le.extend_from_slice(&unit.to_le_bytes());
        }
        let (text, note) = extract_file_text(&utf16le, std::path::Path::new("verify.txt"));
        assert!(note.is_empty(), "UTF-16 BOM text must not be judged binary: {}", note);
        assert!(text.contains("hello 你好"), "{}", text);
        // UTF-16BE BOM 同理。
        let mut utf16be: Vec<u8> = vec![0xFE, 0xFF];
        for unit in "big-endian".encode_utf16() {
            utf16be.extend_from_slice(&unit.to_be_bytes());
        }
        let (text, note) = extract_file_text(&utf16be, std::path::Path::new("be.txt"));
        assert!(note.is_empty(), "UTF-16BE BOM text must not be judged binary: {}", note);
        assert!(text.contains("big-endian"), "{}", text);
    }

    #[test]
    fn search_files_finds_content_inside_docx_and_reports_skips() {
        let dir = temp_dir("search-docx");
        fs::write(dir.join("notes.docx"), make_docx_bytes()).unwrap();
        fs::write(dir.join("report.txt"), "公司名称：北极星科技有限公司\n其他内容").unwrap();
        // Old .doc (OLE magic) — must be skipped with a hint, not silently
        let ole: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
        fs::write(dir.join("legacy.doc"), ole).unwrap();

        let ws = dir.to_string_lossy().into_owned();
        let result = search_files_impl(ws.clone(), "北极星".into(), None, None, None, None).unwrap();
        assert!(result.contains("notes.docx"), "docx content searchable: {}", result);
        assert!(result.contains("report.txt"));
        assert!(result.contains("legacy.doc"), "skipped binary listed in hint: {}", result);
        assert!(result.contains("无法解析") || result.contains("已跳过"), "skip hint present: {}", result);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn search_files_case_sensitive_flag() {
        let dir = temp_dir("search-case");
        fs::write(dir.join("upper.txt"), "Apple Pie").unwrap();
        fs::write(dir.join("lower.txt"), "apple pie").unwrap();
        let ws = dir.to_string_lossy().into_owned();
        let loose = search_files_impl(ws.clone(), "apple".into(), None, None, None, None).unwrap();
        assert!(loose.contains("upper.txt") && loose.contains("lower.txt"));
        let strict = search_files_impl(ws.clone(), "apple".into(), None, None, None, Some(true)).unwrap();
        assert!(strict.contains("lower.txt"));
        assert!(!strict.contains("upper.txt"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn search_files_accepts_a_single_file_path() {
        let dir = temp_dir("search-file");
        let file = dir.join("target.docx");
        fs::write(&file, make_docx_bytes()).unwrap();
        let ws = dir.to_string_lossy().into_owned();
        let result = search_files_impl(ws.clone(), "北极星".into(), Some(file.to_string_lossy().into_owned()), None, None, None).unwrap();
        assert!(result.contains("target.docx"), "single-file search: {}", result);
        fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod write_file_stream_tests {
    use super::*;

    // Channel::send serializes the String payload as a JSON string, exactly
    // what the JS side receives (JSON.parse(raw)) — so the test callback
    // mirrors the adapter: deserialize to String, then parse the JSON.
    fn capturing_channel(events: &Arc<StdMutex<Vec<serde_json::Value>>>) -> Channel<String> {
        let events = Arc::clone(events);
        Channel::new(move |body| {
            if let Ok(s) = body.deserialize::<String>() {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) {
                    events.lock().unwrap().push(v);
                }
            }
            Ok(())
        })
    }

    fn temp_workspace(name: &str) -> String {
        let dir =
            std::env::temp_dir().join(format!("pure-write-stream-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // resolve() canonicalizes the workspace base (macOS /var → /private/var);
        // the test must read back through the SAME canonical path, or the
        // read misses the file the command wrote.
        let canonical = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        canonical.to_str().unwrap().to_string()
    }

    #[tokio::test]
    async fn streams_chunked_progress_and_writes_the_file() {
        let workspace = temp_workspace("chunked");
        // 128 KB + 1 byte forces 3 chunks (64 KB each). Progress events are
        // time-throttled (~10/s, final event always sent), so a same-instant
        // 3-chunk write legitimately collapses to ONE mid-stream event + the
        // guaranteed final event; the contract here is: at least one event,
        // monotonic counts, and the last one reports the FULL write.
        let content = "x".repeat(128 * 1024 + 1);
        let events: Arc<StdMutex<Vec<serde_json::Value>>> = Arc::new(StdMutex::new(Vec::new()));
        let ch = capturing_channel(&events);

        let msg = write_file_stream_inner_blocking(&workspace, "sub/dir/app.js", &content, false, &ch)
            .unwrap();
        assert!(msg.contains("131073 bytes"), "msg: {}", msg);
        assert!(msg.contains("sub/dir/app.js"));

        // File landed with the exact content (parent dirs auto-created).
        let dir = PathBuf::from(&workspace);
        let written = fs::read_to_string(dir.join("sub/dir/app.js")).unwrap();
        assert_eq!(written.len(), content.len());

        let events = events.lock().unwrap();
        assert!(
            !events.is_empty(),
            "expected at least one progress event, got none"
        );
        let mut last = 0usize;
        for ev in events.iter() {
            assert_eq!(ev["type"], "progress");
            let written = ev["written"].as_u64().unwrap() as usize;
            let total = ev["total"].as_u64().unwrap() as usize;
            assert_eq!(total, content.len());
            assert!(written >= last && written <= total);
            last = written;
        }
        assert_eq!(last, content.len(), "final event must report full write");
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[tokio::test]
    async fn small_file_emits_a_single_full_event() {
        let workspace = temp_workspace("small");
        let events: Arc<StdMutex<Vec<serde_json::Value>>> = Arc::new(StdMutex::new(Vec::new()));
        let ch = capturing_channel(&events);

        let msg = write_file_stream_inner_blocking(&workspace, "hi.txt", "hello", false, &ch)
            .unwrap();
        assert_eq!(msg, "Wrote 5 bytes to hi.txt (file now 5 bytes)");

        let events = events.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["written"], 5);
        assert_eq!(events[0]["total"], 5);
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[tokio::test]
    async fn empty_content_writes_zero_bytes() {
        let workspace = temp_workspace("empty");
        let events: Arc<StdMutex<Vec<serde_json::Value>>> = Arc::new(StdMutex::new(Vec::new()));
        let ch = capturing_channel(&events);

        let msg = write_file_stream_inner_blocking(&workspace, "empty.txt", "", false, &ch)
            .unwrap();
        assert_eq!(msg, "Wrote 0 bytes to empty.txt (file now 0 bytes)");
        assert_eq!(
            fs::read_to_string(PathBuf::from(&workspace).join("empty.txt")).unwrap(),
            ""
        );
        // No chunks → no events (nothing to report for a zero-byte write).
        assert!(events.lock().unwrap().is_empty());
        fs::remove_dir_all(&workspace).unwrap();
    }

    /// 刀 2 行为锁：append=true 续写不覆盖；目标不存在时新建。大文件分段
    /// 写入的机械兜底——模型撞输出上限后的可自愈出路。
    #[tokio::test]
    async fn append_continues_and_creates_missing_file() {
        let workspace = temp_workspace("append");
        let events: Arc<StdMutex<Vec<serde_json::Value>>> = Arc::new(StdMutex::new(Vec::new()));
        let ch = capturing_channel(&events);
        let dir = PathBuf::from(&workspace);

        // 第一段正常写。
        write_file_stream_inner_blocking(&workspace, "big.txt", "part-1", false, &ch)
            .unwrap();
        // 追加第二段：原文保留 + Appended 口径文案。
        let msg = write_file_stream_inner_blocking(&workspace, "big.txt", "part-2", true, &ch)
            .unwrap();
        assert_eq!(msg, "Appended 6 bytes to big.txt (file now 12 bytes)");
        assert_eq!(fs::read_to_string(dir.join("big.txt")).unwrap(), "part-1part-2");

        // 追加到不存在的文件 = 新建（分段写的第一段用 append 起笔也合法）。
        let msg = write_file_stream_inner_blocking(&workspace, "fresh/nested.txt", "seed", true, &ch)
            .unwrap();
        assert_eq!(msg, "Appended 4 bytes to fresh/nested.txt (file now 4 bytes)");
        assert_eq!(fs::read_to_string(dir.join("fresh/nested.txt")).unwrap(), "seed");

        // 非流式 write_file 的 append 同语义。
        let msg = write_file_impl(&workspace, "big.txt", "part-3", Some(true)).unwrap();
        assert_eq!(msg, "Appended 6 bytes to big.txt (file now 18 bytes)");
        assert_eq!(
            fs::read_to_string(dir.join("big.txt")).unwrap(),
            "part-1part-2part-3"
        );
        fs::remove_dir_all(&workspace).unwrap();
    }

    /// B-P3a-3 合并落盘：临时文件 + rename 覆盖已有文件，临时文件不残留；
    /// 删除幂等；不存在读回 None。
    #[test]
    fn atomic_merge_port_replaces_and_cleans_up() {
        let workspace = temp_workspace("merge-port");
        let dir = PathBuf::from(&workspace);
        fs::write(dir.join("a.txt"), "old").unwrap();

        assert_eq!(read_file_current_impl(&workspace, "a.txt").unwrap(), Some("old".to_string()));
        assert_eq!(read_file_current_impl(&workspace, "missing.txt").unwrap(), None);

        write_file_atomic_impl(&workspace, "a.txt", "new").unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "new");
        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".pure-merge-"))
            .collect();
        assert!(leftovers.is_empty(), "temporary files left behind: {:?}", leftovers);

        // 新文件 + 嵌套目录。
        write_file_atomic_impl(&workspace, "nested/created.txt", "body").unwrap();
        assert_eq!(fs::read_to_string(dir.join("nested/created.txt")).unwrap(), "body");

        remove_file_atomic_impl(&workspace, "a.txt").unwrap();
        assert!(!dir.join("a.txt").exists());
        // 已不存在视为幂等成功（回滚可能重复删）。
        remove_file_atomic_impl(&workspace, "a.txt").unwrap();

        fs::remove_dir_all(&workspace).unwrap();
    }
}

#[cfg(test)]
mod execute_command_tests {
    use super::*;

    #[tokio::test]
    async fn reports_success_with_zero_exit() {
        let out = execute_command(".".to_string(), "echo hello".to_string(), None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(out["exitCode"], 0);
        assert!(out["stdout"].as_str().unwrap().contains("hello"));
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn reports_failure_with_nonzero_exit_and_stderr() {
        let out = execute_command(".".to_string(), "echo boom >&2; exit 3".to_string(), None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(out["exitCode"], 3);
        assert!(out["stderr"].as_str().unwrap().contains("boom"));
    }

    #[tokio::test]
    async fn keeps_stdout_even_when_command_fails() {
        let out = execute_command(".".to_string(), "echo partial; exit 2".to_string(), None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(out["exitCode"], 2);
        assert!(out["stdout"].as_str().unwrap().contains("partial"));
    }

    #[tokio::test]
    async fn passes_session_env_to_child() {
        let mut env = HashMap::new();
        env.insert("PURE_SESSION_TEST".to_string(), "mirror-ok".to_string());
        #[cfg(windows)]
        let command = "Write-Output $env:PURE_SESSION_TEST";
        #[cfg(not(windows))]
        let command = "printf '%s' \"$PURE_SESSION_TEST\"";
        let out = execute_command(
            ".".to_string(),
            command.to_string(),
            None,
            None,
            None,
            None,
            Some(env),
        )
        .await
        .unwrap();
        assert_eq!(out["exitCode"], 0);
        assert!(out["stdout"].as_str().unwrap().contains("mirror-ok"));
    }
}

#[cfg(test)]
mod command_cancel_tests {
    use super::*;

    #[tokio::test]
    async fn kill_process_group_terminates_shell_tree() {
        #[cfg(unix)]
        {
            let mut child = TokioCommand::new("sh")
                .arg("-c")
                .arg("sleep 30")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0)
                .spawn()
                .unwrap();
            let pid = child.id().unwrap() as i32;

            kill_process_group(pid).unwrap();

            let status = tokio::time::timeout(std::time::Duration::from_secs(5), child.wait())
                .await
                .expect("killed process should exit within the timeout")
                .unwrap();
            assert!(!status.success(), "killed process must not report success");
        }
    }

    #[tokio::test]
    async fn stream_registers_then_unregisters_running_command() {
        let registry = StdMutex::new(BTreeMap::<String, u32>::new());
        let ch = Channel::new(|_: tauri::ipc::InvokeResponseBody| Ok(()));
        let code = execute_command_stream_inner(
            &registry,
            "test-call-1",
            ".",
            "echo hello",
            &ch,
            None,
            None,
            None,
            None,
            None,
        )
        .await
            .unwrap();
        assert_eq!(code, 0);
        let reg = registry.lock().unwrap();
        assert!(
            !reg.contains_key("test-call-1"),
            "registry must be cleaned up after the command finishes"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn returns_when_a_background_child_inherits_the_output_pipes() {
        let registry = StdMutex::new(BTreeMap::<String, u32>::new());
        let ch = Channel::new(|_: tauri::ipc::InvokeResponseBody| Ok(()));
        let marker = std::env::temp_dir().join(format!("pure-stream-pipe-{}.pid", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let escaped = marker.to_string_lossy().replace('\'', "'\\''");
        let command = format!("sleep 30 & echo $! > '{}'; echo ready", escaped);
        let started = std::time::Instant::now();
        let code = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            execute_command_stream_inner(&registry, "background-pipe", ".", &command, &ch, None, None, None, None, None),
        )
        .await
        .expect("a shell that exits must not be held open by a background child")
        .unwrap();
        assert_eq!(code, 0);
        assert!(started.elapsed() < std::time::Duration::from_secs(4));
        if let Ok(pid) = std::fs::read_to_string(&marker).map(|text| text.trim().parse::<i32>()) {
            if let Ok(pid) = pid {
                let _ = unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
        let _ = std::fs::remove_file(marker);
    }

    #[tokio::test]
    async fn kill_command_terminates_a_registered_streaming_command() {
        let registry = Arc::new(StdMutex::new(BTreeMap::<String, u32>::new()));
        let ch = Channel::new(|_: tauri::ipc::InvokeResponseBody| Ok(()));
        let id = "test-call-kill".to_string();
        let reg_for_task = Arc::clone(&registry);
        let ch_for_task = ch.clone();
        let id_for_task = id.clone();
        let task = tokio::spawn(async move {
            execute_command_stream_inner(&reg_for_task, &id_for_task, ".", "sleep 30", &ch_for_task, None, None, None, None, None)
                .await
                .unwrap_or(-1)
        });

        // Give the command a moment to spawn and register itself.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        let pid = {
            let reg = registry.lock().unwrap();
            reg.get(&id).copied()
        };
        assert!(
            pid.is_some(),
            "running command must be registered while alive"
        );
        kill_process_group(pid.unwrap() as i32).unwrap();

        let code = tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("killed command should exit promptly")
            .unwrap();
        assert_ne!(code, 0, "killed command must report a non-zero exit code");

        let reg = registry.lock().unwrap();
        assert!(
            !reg.contains_key(&id),
            "registry must be cleaned up after the kill"
        );
    }

    #[tokio::test]
    async fn download_cancel_fires_and_clean_up_its_registry_entry() {
        let downloads = DownloadCancelRegistry::default();
        let rx = register_chat_cancel(&downloads.0, "dl-call-1");
        // kill_command's cancel path fires the registered channel…
        assert!(
            cancel_chat_stream_inner(&downloads.0, "dl-call-1"),
            "a live download must be signalled"
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), rx)
                .await
                .is_ok(),
            "cancelled download's channel must resolve promptly"
        );
        // …is a no-op for unknown and legacy (empty) ids…
        assert!(!cancel_chat_stream_inner(&downloads.0, "dl-call-1"));
        assert!(!cancel_chat_stream_inner(&downloads.0, ""));
        // …and the guard drops the entry on every exit path.
        {
            let rx2 = register_chat_cancel(&downloads.0, "dl-call-2");
            let _guard = ChatCancelGuard {
                registry: downloads.0.clone(),
                key: "dl-call-2".to_string(),
            };
            drop(rx2);
        }
        assert!(
            !downloads
                .0
                .lock()
                .unwrap()
                .contains_key("dl-call-2"),
            "guard must remove the entry on drop"
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Web tool result cache (~/.pure/cache/web-cache.json)
//  Shared TTL cache for web_search / web_public_api / web_scrape / web_fetch
//  results — the SAME file and key scheme as the Node CLI (src/adapter/node/
//  webCache.ts, FNV-1a over the same key parts), so CLI and GUI share warm
//  results instead of each paying the free-tier quota. Bounded (200 entries,
//  oldest-first eviction, per-value size cap), corrupt-file tolerant,
//  PURE_WEB_CACHE=off disables, PURE_CACHE_DIR overrides the base dir.
// ═══════════════════════════════════════════════════════════════════════════════

const WEB_CACHE_MAX_ENTRIES: usize = 200;
/// 180_000 bytes = the largest UTF-8 shape 60k all-CJK chars can produce —
/// the TS mirror caps at MAX_VALUE_CHARS = 60_000 (UTF-16 units), so both
/// sides of the shared cache file accept the same page without re-truncating
/// each other. A shortened value carries TRUNCATION_MARKER (kept inside the
/// cap) instead of passing silently as the full page.
const WEB_CACHE_MAX_VALUE_BYTES: usize = 180_000;
const WEB_CACHE_TRUNCATION_MARKER: &str = "\n\n[cache copy truncated - re-run the tool for the full text]";
const PAGE_TTL_MS: u64 = 60 * 60 * 1000;

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct CacheRecord {
    v: String,
    /// Epoch ms when the record was written.
    t: u64,
    /// TTL in ms — records past t+ttl are expired.
    ttl: u64,
}

/// FNV-1a 64-bit — byte-identical to the Node side's fnv1a64 (webCache.ts) so
/// CLI and GUI produce the same cache keys for the same query/URL.
fn fnv1a64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    h
}

fn cache_hash_key(parts: &[&str]) -> String {
    format!("{:x}", fnv1a64(&parts.join("\0")))
}

fn web_cache_file() -> PathBuf {
    let base =
        std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("web-cache.json")
}

fn web_cache_enabled() -> bool {
    web_cache_enabled_with(std::env::var("PURE_WEB_CACHE").ok().as_deref())
}

/** The flag semantics, pure so tests can pin it without touching process env
 *  (env is process-global; parallel tests must not race on it). Enabled by
 *  default; an EXPLICIT empty string disables — `PURE_WEB_CACHE=` is the user
 *  turning it off on purpose, which is a different value from unset. This
 *  matches the Node webCacheEnabled (`flag !== ''` guard); the previous
 *  `unwrap_or_default` flattened unset and empty into one value and silently
 *  diverged from Node on the empty case (2026-11-08 两端分叉盘点刀 ⑧). */
fn web_cache_enabled_with(flag: Option<&str>) -> bool {
    match flag {
        None => true,
        Some(f) => {
            let f = f.trim().to_ascii_lowercase();
            !f.is_empty() && f != "off" && f != "0" && f != "false"
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  Map tile disk cache (~/.pure/cache/map-tiles) — serves fetched tiles from
//  disk so previously-viewed areas render offline. Tiles are immutable at a
//  given z/x/y, so there is no TTL: the cache is bounded by a byte budget
//  (Settings → General) with oldest-first eviction instead. Fetched through
//  reqwest (honoring the app proxy) so the WebView never has to worry about
//  tile-server CORS.
// ═══════════════════════════════════════════════════════════════════════════

const MAP_TILE_CACHE_DEFAULT_MAX_BYTES: u64 = 200 * 1024 * 1024;

fn map_tile_cache_dir() -> PathBuf {
    let base = std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("map-tiles")
}

fn map_tile_cache_path(url: &str) -> PathBuf {
    map_tile_cache_dir().join(format!("{:x}.png", fnv1a64(url)))
}

const MAP_TILE_MAX_BYTES: usize = 8 * 1024 * 1024;

fn map_tile_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

#[derive(serde::Serialize)]
struct MapTilePayload {
    data: String,
    mime: String,
}

fn map_tile_payload(bytes: &[u8]) -> Result<MapTilePayload, String> {
    let Some(mime) = map_tile_mime(bytes) else {
        return Err("tile response was not a supported image".to_string());
    };
    Ok(MapTilePayload {
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
        mime: mime.to_string(),
    })
}

/// Remove the oldest files (by mtime) until the cache fits the byte budget.
/// Shared by the tile and preview-asset caches; they only differ in directory
/// and budget, not in eviction policy.
fn evict_dir_oldest_first(dir: &PathBuf, max_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = Vec::new();
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let size = meta.len();
        let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        total += size;
        files.push((mtime, size, path));
    }
    if total <= max_bytes {
        return;
    }
    files.sort_by_key(|(mtime, _, _)| *mtime);
    for (_, size, path) in files.into_iter() {
        if total <= max_bytes {
            break;
        }
        let _ = std::fs::remove_file(&path);
        total = total.saturating_sub(size);
    }
}

/// Tile-cache entry point kept separate so the map cache tests and callers
/// keep naming the thing they evict.
fn evict_map_tile_cache(dir: &PathBuf, max_bytes: u64) {
    evict_dir_oldest_first(dir, max_bytes)
}

/// Reused map-tile clients, keyed by the RESOLVED proxy URL ("direct" when
/// none). One map generation fires 30+ concurrent tile fetches; building a
/// fresh client per call threw away every pooled connection and paid a full
/// DNS+TCP+TLS handshake per tile (worst case behind a proxy/gateway). Same
/// precedent as llm_stream_clients. Cleared together with it on TLS-verify
/// changes so no client keeps the previous policy.
fn map_tile_clients(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, reqwest::Client>> {
    static CLIENTS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, reqwest::Client>>> =
        std::sync::OnceLock::new();
    CLIENTS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Throttle for the O(n) directory eviction scan: one full read_dir+metadata
/// pass per written tile stalls the async runtime on caches with tens of
/// thousands of files (200MB budget). Every 64th miss runs the scan instead —
/// worst-case overshoot is 64 tiles ≈ a few MB against a 200MB budget.
fn map_tile_evict_tick() -> bool {
    static WRITES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 64 == 0
}

/// Fetch one map tile, serving it from the local disk cache when available and
/// otherwise fetching + caching it. Only real image bytes are cached, so an HTML
/// block page or JSON error can never poison the offline tile cache.
#[tauri::command]
async fn fetch_map_tile(
    url: String,
    proxy_url: Option<String>,
    max_bytes: Option<u64>,
) -> Result<MapTilePayload, String> {
    let path = map_tile_cache_path(&url);
    if let Ok(bytes) = std::fs::read(&path) {
        if !bytes.is_empty() {
            if let Ok(payload) = map_tile_payload(&bytes) {
                map_tile_debug_log(&url, proxy_url.as_deref(), "cache-hit", 0, "");
                return Ok(payload);
            }
            let _ = std::fs::remove_file(&path);
        }
    }
    let key = proxy_url.clone().unwrap_or_else(|| "direct".to_string());
    let client = {
        let mut map = map_tile_clients().lock().map_err(|_| "tile client lock")?;
        if let Some(cached) = map.get(&key) {
            cached.clone()
        } else {
            let built = build_http_client(std::time::Duration::from_secs(8), proxy_url.as_deref())?;
            map.insert(key, built.clone());
            built
        }
    };
    let started = std::time::Instant::now();
    let outcome = async {
        let resp = client
            .get(&url)
            .header("User-Agent", BROWSER_UA)
            .send()
            .await
            .map_err(|e| format!("tile fetch: {}", e))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("tile HTTP {}", status.as_u16()));
        }
        if resp.content_length().is_some_and(|size| size > MAP_TILE_MAX_BYTES as u64) {
            return Err("tile response exceeded 8 MB".to_string());
        }
        let bytes = resp.bytes().await.map_err(|e| format!("tile read: {}", e))?;
        if bytes.len() > MAP_TILE_MAX_BYTES {
            return Err("tile response exceeded 8 MB".to_string());
        }
        let payload = map_tile_payload(&bytes)?;
        let dir = map_tile_cache_dir();
        if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&path, &bytes).is_ok() {
            if map_tile_evict_tick() {
                evict_map_tile_cache(&dir, max_bytes.unwrap_or(MAP_TILE_CACHE_DEFAULT_MAX_BYTES));
            }
        }
        Ok(payload)
    }
    .await;
    let ms = started.elapsed().as_millis() as u64;
    match &outcome {
        Ok(_) => map_tile_debug_log(&url, proxy_url.as_deref(), "ok", ms, ""),
        Err(e) => map_tile_debug_log(&url, proxy_url.as_deref(), "fail", ms, e),
    }
    outcome
}

// ═══════════════════════════════════════════════════════════════════════════
//  Preview asset disk cache (~/.pure/cache/preview-assets) — 2026-11-20
//  ```html 卡里的瓦片/模型/纹理由卡内加载器转给宿主，取回后落盘，卡再从
//  asset:// 读。缓存按 URL 哈希命名，sidecar 记住真实扩展名与 mime（asset
//  协议按扩展名出 Content-Type；无扩展名的瓦片端点需要靠字节嗅探补上）。
//  同一 URL 第二次预览不再碰网络；字节预算与瓦片缓存同款最旧优先，独立
//  目录避免一张大模型挤掉整片地图。
// ═══════════════════════════════════════════════════════════════════════════

const PREVIEW_ASSET_CACHE_DEFAULT_MAX_BYTES: u64 = 512 * 1024 * 1024;
const PREVIEW_ASSET_MAX_BYTES: usize = 64 * 1024 * 1024;
const PREVIEW_ASSET_FETCH_TIMEOUT_SECS: u64 = 30;

fn preview_asset_cache_dir() -> PathBuf {
    let base = std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("preview-assets")
}

fn preview_asset_base(url: &str) -> String {
    format!("{:x}", fnv1a64(url))
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PreviewAssetMeta {
    file: String,
    mime: String,
}

/// Cache hit = sidecar exists AND the named file is still on disk. A sidecar
/// whose file was evicted just means "refetch", never a broken path.
fn preview_asset_cached(url: &str) -> Option<(PathBuf, String)> {
    let dir = preview_asset_cache_dir();
    let raw = std::fs::read(dir.join(format!("{}.meta.json", preview_asset_base(url)))).ok()?;
    let meta: PreviewAssetMeta = serde_json::from_slice(&raw).ok()?;
    if meta.file.is_empty() || meta.file.contains('/') || meta.file.contains('\\') {
        return None;
    }
    let path = dir.join(&meta.file);
    path.is_file().then_some((path, meta.mime))
}

/// Pick an extension the asset protocol can serve with a useful Content-Type.
/// Bytes win over the URL: tile endpoints are often extensionless.
fn preview_asset_extension(url: &str, mime: &str, bytes: &[u8]) -> String {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "png".to_string();
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return "jpg".to_string();
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "gif".to_string();
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return "webp".to_string();
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis") {
        return "avif".to_string();
    }
    let from_url = reqwest::Url::parse(url).ok().and_then(|u| {
        let name = u.path().rsplit('/').next()?;
        let (_, ext) = name.rsplit_once('.')?;
        let ext = ext.to_ascii_lowercase();
        (ext.len() <= 8 && ext.chars().all(|c| c.is_ascii_alphanumeric())).then_some(ext)
    });
    if let Some(ext) = from_url {
        return ext;
    }
    match mime {
        "model/gltf-binary" => "glb",
        "model/gltf+json" => "gltf",
        "application/json" | "application/geo+json" => "json",
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "font/woff2" => "woff2",
        "font/woff" => "woff",
        _ => "bin",
    }
    .to_string()
}

fn preview_asset_mime(url: &str, content_type: Option<&str>) -> String {
    let header = content_type
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !header.is_empty() && header != "application/octet-stream" && header != "binary/octet-stream" {
        return header;
    }
    let ext = reqwest::Url::parse(url)
        .ok()
        .and_then(|u| {
            let name = u.path().rsplit('/').next()?;
            let (_, ext) = name.rsplit_once('.')?;
            Some(ext.to_ascii_lowercase())
        })
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "glb" => "model/gltf-binary",
        "gltf" => "model/gltf+json",
        "json" => "application/json",
        "ktx2" => "image/ktx2",
        _ => "application/octet-stream",
    }
    .to_string()
}

/// A CDN error page returned with 200 must never be cached as the asset.
fn preview_asset_is_html(bytes: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(256)])
        .trim_start()
        .to_ascii_lowercase();
    head.starts_with("<!doctype html") || head.starts_with("<html")
}

/// Only public http(s) targets. The card is model-generated code running in a
/// privileged bridge; without this it could use the host to reach the user's
/// router, metadata endpoint or local services. Redirects are followed by
/// reqwest, so this is a literal-address guard, not a DNS-rebinding defense.
fn preview_asset_url_allowed(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else { return false };
    if url.scheme() != "http" && url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return false;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                !(v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast())
            }
            std::net::IpAddr::V6(v6) => {
                let head = v6.segments()[0];
                !(v6.is_loopback()
                    || v6.is_unspecified()
                    || (head & 0xfe00) == 0xfc00
                    || (head & 0xffc0) == 0xfe80)
            }
        };
    }
    true
}

fn preview_asset_evict_tick() -> bool {
    static WRITES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 32 == 0
}

/// Cache one preview asset and return its absolute path. The WebView converts
/// that path to asset:// itself (assetUrlFor), so the bytes never cross IPC.
#[tauri::command]
async fn cache_preview_asset(
    url: String,
    proxy_url: Option<String>,
    max_bytes: Option<u64>,
) -> Result<String, String> {
    if !preview_asset_url_allowed(&url) {
        return Err("preview asset: only public http(s) URLs are supported".to_string());
    }
    if let Some((path, _)) = preview_asset_cached(&url) {
        return Ok(path.to_string_lossy().into_owned());
    }
    let key = proxy_url.clone().unwrap_or_else(|| "direct".to_string());
    let client = {
        let mut map = map_tile_clients().lock().map_err(|_| "preview asset client lock")?;
        if let Some(cached) = map.get(&key) {
            cached.clone()
        } else {
            let built = build_http_client(
                std::time::Duration::from_secs(PREVIEW_ASSET_FETCH_TIMEOUT_SECS),
                proxy_url.as_deref(),
            )?;
            map.insert(key, built.clone());
            built
        }
    };
    let resp = client
        .get(&url)
        .header("User-Agent", BROWSER_UA)
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|e| format!("preview asset fetch: {}", e))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("preview asset HTTP {}", status.as_u16()));
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let cap = max_bytes
        .unwrap_or(PREVIEW_ASSET_MAX_BYTES as u64)
        .min(PREVIEW_ASSET_MAX_BYTES as u64);
    if resp.content_length().is_some_and(|n| n > cap) {
        return Err(format!("preview asset exceeded {} bytes", cap));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("preview asset read: {}", e))?;
    if bytes.len() > cap as usize {
        return Err(format!("preview asset exceeded {} bytes", cap));
    }
    if bytes.is_empty() {
        return Err("preview asset was empty".to_string());
    }
    let mime = preview_asset_mime(&url, content_type.as_deref());
    if mime == "text/html" || preview_asset_is_html(&bytes) {
        return Err("preview asset response was HTML, not an asset".to_string());
    }
    let dir = preview_asset_cache_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("preview asset mkdir: {}", e))?;
    let base = preview_asset_base(&url);
    let ext = preview_asset_extension(&url, &mime, &bytes);
    let file = format!("{}.{}", base, ext);
    let path = dir.join(&file);
    std::fs::write(&path, &bytes).map_err(|e| format!("preview asset write: {}", e))?;
    let meta = PreviewAssetMeta { file, mime };
    let meta_bytes = serde_json::to_vec(&meta).map_err(|e| format!("preview asset meta: {}", e))?;
    std::fs::write(dir.join(format!("{}.meta.json", base)), meta_bytes)
        .map_err(|e| format!("preview asset meta write: {}", e))?;
    if preview_asset_evict_tick() {
        evict_dir_oldest_first(&dir, PREVIEW_ASSET_CACHE_DEFAULT_MAX_BYTES);
    }
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod preview_asset_tests {
    use super::*;

    #[test]
    fn url_guard_blocks_private_and_local_targets() {
        assert!(preview_asset_url_allowed("https://tiles.example/3/4/5.png"));
        assert!(!preview_asset_url_allowed("http://127.0.0.1:8080/a.png"));
        assert!(!preview_asset_url_allowed("http://localhost/a.glb"));
        assert!(!preview_asset_url_allowed("http://192.168.1.2/a.glb"));
        assert!(!preview_asset_url_allowed("http://169.254.169.254/latest/meta-data"));
        assert!(!preview_asset_url_allowed("file:///tmp/a.glb"));
        assert!(!preview_asset_url_allowed("https://user:pass@example.com/a.glb"));
    }

    #[test]
    fn extension_prefers_bytes_over_an_extensionless_url() {
        let png = [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        assert_eq!(
            preview_asset_extension("https://tile.example/1/2/3", "image/png", &png),
            "png"
        );
        assert_eq!(
            preview_asset_extension("https://cdn.example/model.glb", "application/octet-stream", b"glTF"),
            "glb"
        );
        assert_eq!(
            preview_asset_extension("https://cdn.example/1/2/3", "application/octet-stream", b"abc"),
            "bin"
        );
    }

    #[test]
    fn mime_maps_model_extensions_when_the_server_says_octet_stream() {
        assert_eq!(preview_asset_mime("https://cdn.example/m.glb", None), "model/gltf-binary");
        assert_eq!(
            preview_asset_mime("https://cdn.example/tileset.json", Some("application/json; charset=utf-8")),
            "application/json"
        );
    }

    #[test]
    fn html_error_pages_are_not_cached_as_assets() {
        assert!(preview_asset_is_html(b"  <!DOCTYPE html><html>blocked</html>"));
        assert!(!preview_asset_is_html(b"glTF"));
    }
}

/// One-line-per-fetch debug log for the tile chain (2026-11-05 field
/// regression): the WebView layer keeps only the LAST failure and the silent
/// retry keeps the card dark by design, so a whole grid's real per-source
 /// outcomes were unobservable from the outside. Append-only, size-capped;
 /// diagnostics can read it straight from disk after a repro.
fn map_tile_debug_log(url: &str, proxy_url: Option<&str>, outcome: &str, ms: u64, err: &str) {
    use std::io::Write;
    let dir = map_tile_cache_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("tile-fetch-debug.log");
    let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) else {
        return;
    };
    let host = url.split("://").nth(1).and_then(|h| h.split('/').next()).unwrap_or("?");
    let line = format!(
        "{} {} {} proxy={} {}ms{}\n",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
        outcome,
        host,
        proxy_url.unwrap_or("none"),
        ms,
        if err.is_empty() { String::new() } else { format!(" err={}", err.chars().take(180).collect::<String>()) },
    );
    let _ = f.write_all(line.as_bytes());
    // 尺寸封顶：超 256KB 截断重来，诊断日志不该无限生长。
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 256 * 1024 {
            let _ = std::fs::rename(&path, dir.join("tile-fetch-debug.log.old"));
        }
    }
}

/// Settings → General: current offline basemap tile cache footprint. Also
/// returns the on-disk directory so the panel can show it and open it in the
/// file manager.
#[tauri::command]
async fn map_tile_cache_usage() -> Result<serde_json::Value, String> {
    run_blocking(map_tile_cache_usage_impl).await
}

fn map_tile_cache_usage_impl() -> Result<serde_json::Value, String> {
    let dir = map_tile_cache_dir();
    let mut files: u64 = 0;
    let mut bytes: u64 = 0;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_file() {
                files += 1;
                bytes += meta.len();
            }
        }
    }
    Ok(serde_json::json!({ "files": files, "bytes": bytes, "dir": dir.to_string_lossy() }))
}

/// Settings → General: clear the offline basemap tile cache.
#[tauri::command]
async fn clear_map_tile_cache() -> Result<serde_json::Value, String> {
    run_blocking(clear_map_tile_cache_impl).await
}

fn clear_map_tile_cache_impl() -> Result<serde_json::Value, String> {
    let dir = map_tile_cache_dir();
    let mut deleted: u64 = 0;
    let mut freed_bytes: u64 = 0;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            if std::fs::remove_file(&path).is_ok() {
                deleted += 1;
                freed_bytes += meta.len();
            }
        }
    }
    Ok(serde_json::json!({ "deleted": deleted, "freedBytes": freed_bytes }))
}

#[cfg(test)]
mod map_tile_cache_tests {
    use super::*;

    /// Serializes the env-dependent tests below: PURE_CACHE_DIR is process-global
    /// and the test runner executes tests on parallel threads.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-maptile-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_tile_with_mtime(dir: &PathBuf, name: &str, size: usize, age_secs: u64) {
        let path = dir.join(name);
        std::fs::write(&path, vec![0u8; size]).unwrap();
        let mtime = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(age_secs);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(mtime))
            .unwrap();
    }

    #[test]
    fn tile_payload_rejects_non_image_bytes_and_preserves_supported_mime() {
        assert!(map_tile_payload(b"<html>blocked</html>").is_err());
        let jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 1];
        let payload = map_tile_payload(&jpeg).unwrap();
        assert_eq!(payload.mime, "image/jpeg");
        assert_eq!(payload.data, base64::engine::general_purpose::STANDARD.encode(jpeg));
    }

    #[test]
    fn evict_removes_oldest_first_until_within_budget() {
        let dir = temp_dir("evict-oldest");
        write_tile_with_mtime(&dir, "oldest.png", 10, 100);
        write_tile_with_mtime(&dir, "middle.png", 20, 200);
        write_tile_with_mtime(&dir, "newest.png", 30, 300);
        // 60 bytes total, 35-byte budget: oldest (10) then middle (20) go,
        // leaving only the newest 30-byte tile.
        evict_map_tile_cache(&dir, 35);
        let remaining: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(remaining, vec!["newest.png".to_string()]);
        assert_eq!(std::fs::metadata(dir.join("newest.png")).unwrap().len(), 30);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn evict_keeps_everything_when_under_budget() {
        let dir = temp_dir("evict-under");
        write_tile_with_mtime(&dir, "a.png", 10, 100);
        write_tile_with_mtime(&dir, "b.png", 20, 200);
        evict_map_tile_cache(&dir, 100);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn evict_clears_all_when_budget_is_zero() {
        let dir = temp_dir("evict-zero");
        write_tile_with_mtime(&dir, "a.png", 10, 100);
        write_tile_with_mtime(&dir, "b.png", 20, 200);
        evict_map_tile_cache(&dir, 0);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn evict_ignores_missing_directory() {
        let dir = temp_dir("evict-missing");
        let missing = dir.join("nope");
        evict_map_tile_cache(&missing, 10);
        assert!(!missing.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_path_is_stable_hashed_and_unique_per_url() {
        let _guard = ENV_LOCK.lock().unwrap();
        let dir = temp_dir("path");
        std::env::set_var("PURE_CACHE_DIR", &dir);
        let p1 = map_tile_cache_path("https://tile.example/1/2/3.png");
        let p2 = map_tile_cache_path("https://tile.example/1/2/3.png");
        let p3 = map_tile_cache_path("https://tile.example/1/2/4.png");
        assert_eq!(p1, p2);
        assert_ne!(p1, p3);
        assert_eq!(p1.extension().and_then(|e| e.to_str()), Some("png"));
        assert!(p1.starts_with(map_tile_cache_dir()));
        std::env::remove_var("PURE_CACHE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fetch_map_tile_serves_disk_cache_without_network() {
        let _guard = ENV_LOCK.lock().unwrap();
        let dir = temp_dir("fetch-hit");
        std::env::set_var("PURE_CACHE_DIR", &dir);
        let url = "https://tile.example/1/2/3.png";
        let path = map_tile_cache_path(url);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let png = [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
        std::fs::write(&path, &png).unwrap();
        let got = fetch_map_tile(url.to_string(), None, None).await.unwrap();
        assert_eq!(got.data, base64::engine::general_purpose::STANDARD.encode(&png));
        assert_eq!(got.mime, "image/png");
        std::env::remove_var("PURE_CACHE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_counts_files_and_bytes() {
        let _guard = ENV_LOCK.lock().unwrap();
        let dir = temp_dir("usage");
        std::env::set_var("PURE_CACHE_DIR", &dir);
        let cache = map_tile_cache_dir();
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("a.png"), vec![0u8; 3]).unwrap();
        std::fs::write(cache.join("b.png"), vec![0u8; 5]).unwrap();
        std::fs::write(cache.join("ignored.txt"), vec![0u8; 7]).unwrap();
        let v = map_tile_cache_usage_impl().unwrap();
        assert_eq!(v["files"], 3);
        assert_eq!(v["bytes"], 15);
        assert_eq!(v["dir"], cache.to_string_lossy().as_ref());
        std::env::remove_var("PURE_CACHE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_removes_all_tiles_and_reports_freed_bytes() {
        let _guard = ENV_LOCK.lock().unwrap();
        let dir = temp_dir("clear");
        std::env::set_var("PURE_CACHE_DIR", &dir);
        let cache = map_tile_cache_dir();
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("a.png"), vec![0u8; 4]).unwrap();
        std::fs::write(cache.join("b.png"), vec![0u8; 6]).unwrap();
        let res = clear_map_tile_cache_impl().unwrap();
        assert_eq!(res["deleted"], 2);
        assert_eq!(res["freedBytes"], 10);
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
        std::env::remove_var("PURE_CACHE_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  App skills directory (~/.pure/skills) — capability-gap auto-loading
//  Skills installed there (manually or by the agent per the capability-gap
//  protocol) are injected into the system prompt like Skill Hub skills.
//  Mirror of src/shared/skillFiles.ts (CLI scans the same dir with node:fs).
// ═══════════════════════════════════════════════════════════════════════════

fn app_skills_dir() -> PathBuf {
    let base = std::env::var("PURE_SKILLS_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("skills")
}

fn parse_skill_markdown(text: &str) -> Option<(String, String, String)> {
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
async fn list_app_skills(workspace: String) -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(move || list_app_skills_impl(workspace))
        .await
        .unwrap_or_default()
}

/// Sidecar 元数据：(来源仓库, 安装时内容 hash)。旧安装或缺失 sidecar 时各自为 None。
fn read_skill_sidecar_meta(dir: &std::path::Path) -> (Option<String>, Option<String>) {
    let Ok(text) = fs::read_to_string(dir.join(SKILL_SIDECAR_FILE)) else { return (None, None); };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else { return (None, None); };
    (
        value.get("source").and_then(|v| v.as_str()).map(str::to_string),
        value.get("hash").and_then(|v| v.as_str()).map(str::to_string),
    )
}

fn list_app_skills_impl(workspace: String) -> Vec<serde_json::Value> {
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
fn external_subagents_dir() -> PathBuf {
    let base = std::env::var("PURE_SUBAGENTS_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("subagents")
}

/// 阶段 13.2 试用制旁挂账的文件名后缀（`<role>.trial.json`，与 manifest 同目录）。
/// 与 TS 侧 `roleTrial` 配对；扫描与写入两侧共用它，避免只改一边就开始互相看不见。
pub const TRIAL_MARKER_SUFFIX: &str = "trial.json";

#[tauri::command]
async fn list_external_subagents() -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(list_external_subagents_impl)
        .await
        .unwrap_or_default()
}

fn list_external_subagents_impl() -> Vec<serde_json::Value> {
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
fn persona_overlays_dir() -> PathBuf {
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
async fn list_external_tools() -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(list_external_tools_impl)
        .await
        .unwrap_or_default()
}

fn list_external_tools_impl() -> Vec<serde_json::Value> {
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
enum QuarantineOp {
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
fn set_tool_quarantined(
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
fn set_tool_quarantined_in(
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
async fn list_persona_overlays() -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(list_persona_overlays_impl)
        .await
        .unwrap_or_default()
}

fn list_persona_overlays_impl() -> Vec<serde_json::Value> {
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
fn role_cases_dir(role: &str) -> Option<PathBuf> {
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
async fn list_role_cases(role: String) -> Vec<serde_json::Value> {
    tokio::task::spawn_blocking(move || list_role_cases_impl(role))
        .await
        .unwrap_or_default()
}

fn list_role_cases_impl(role: String) -> Vec<serde_json::Value> {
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
fn app_skills_dirs(workspace: String) -> serde_json::Value {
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
const SKILL_SIDECAR_FILE: &str = ".pure-skill.json";

/// What write_app_skill reports back: `updated` is true whenever SKILL.md was
/// (re)written; `previousHash` is None when there was no readable sidecar
/// record (fresh install, or an install that predates version stamping).
#[derive(serde::Serialize)]
struct AppSkillWriteOutcome {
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
fn sha256_hex(bytes: &[u8]) -> String {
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
fn skill_content_hash(body: &str) -> String {
    sha256_hex(body.trim().as_bytes())[..12].to_string()
}

/// UTC RFC 3339 timestamp (`1970-01-01T00:00:00Z` shape) from unix seconds —
/// no chrono dependency, civil-from-days per Hinnant's algorithm.
fn rfc3339_utc(secs: u64) -> String {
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

fn unix_secs_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Read a skill directory's install sidecar hash — None when absent or
/// unreadable, which just means "no known previous version".
fn read_skill_sidecar_hash(dir: &std::path::Path) -> Option<String> {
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
async fn write_app_skill(name: String, description: String, body: String, source: Option<String>) -> Result<AppSkillWriteOutcome, String> {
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
async fn delete_app_skill(name: String) -> Result<String, String> {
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
struct SkillMarkdownFetch {
    path: String,
    body: String,
    via: String,
}

/// One lean proxy-aware GET: browser UA, forced HTTP/1.1 (see
/// build_http_client), short timeout, no rendering tiers — skill fetching
/// must fail fast so the next transport in the ladder gets its turn. Callers
/// pass 20 for single files; the zip tier passes 60 (multi-MB archives).
async fn fetch_skill_url(url: &str, accept: &str, proxy_url: Option<&str>, timeout_secs: u64) -> Result<(u16, Vec<u8>), String> {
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
async fn fetch_url_text(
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
fn skill_md_paths(skill: &str) -> Vec<String> {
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
fn find_skill_md_in_zip(bytes: &[u8], skill: &str) -> Option<String> {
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
async fn fetch_skill_markdown(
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

/// Key for URL content (web_scrape / web_fetch) — selector and the maxChars
/// bucket are part of the cache identity because they change the output.
fn page_cache_key(url: &str, selector: Option<&str>, max_chars: usize) -> String {
    let bucket = if max_chars <= 20000 {
        "20k"
    } else if max_chars <= 50000 {
        "50k"
    } else {
        "big"
    };
    cache_hash_key(&["page", url.trim(), selector.unwrap_or(""), bucket])
}

struct WebCache {
    records: std::collections::HashMap<String, CacheRecord>,
    file: PathBuf,
    loaded: bool,
}

impl WebCache {
    fn new(file: PathBuf) -> Self {
        WebCache {
            records: std::collections::HashMap::new(),
            file,
            loaded: false,
        }
    }

    fn load(file: PathBuf) -> Self {
        let mut cache = WebCache::new(file);
        cache.reload();
        cache
    }

    fn reload(&mut self) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        if !web_cache_enabled() {
            return;
        }
        let raw = match std::fs::read_to_string(&self.file) {
            Ok(s) => s,
            Err(_) => return,
        };
        let parsed: Option<std::collections::HashMap<String, CacheRecord>> = serde_json::from_str(&raw).ok();
        if let Some(map) = parsed {
            self.records = map;
        }
    }

    /// Fresh value for `key`, or None (expired entries are dropped).
    fn get(&mut self, key: &str) -> Option<String> {
        if !web_cache_enabled() {
            return None;
        }
        self.reload();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        match self.records.get(key) {
            Some(rec) if rec.t + rec.ttl > now => Some(rec.v.clone()),
            Some(_) => {
                self.records.remove(key);
                None
            }
            None => None,
        }
    }

    /// Store `value` under `key` for `ttl_ms`; oldest entries are evicted when
    /// the cache is over the cap. Persisted best-effort.
    fn set(&mut self, key: &str, value: &str, ttl_ms: u64) {
        if !web_cache_enabled() {
            return;
        }
        self.reload();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut value = value.to_string();
        if value.len() > WEB_CACHE_MAX_VALUE_BYTES {
            // String::truncate 只能落在字符边界。中英混排（真实网页的常态）
            // 会切进多字节字符中间 panic——且发生在全局锁内，mutex 中毒后
            // 所有 web_cache().lock().unwrap() 永久 panic，web 工具瘫痪到
            // 重启。标记字节量留在帽内，缩短的缓存副本不再冒充全文。
            let mut end = WEB_CACHE_MAX_VALUE_BYTES - WEB_CACHE_TRUNCATION_MARKER.len();
            while !value.is_char_boundary(end) {
                end -= 1;
            }
            value.truncate(end);
            value.push_str(WEB_CACHE_TRUNCATION_MARKER);
        }
        self.records.insert(
            key.to_string(),
            CacheRecord {
                v: value,
                t: now,
                ttl: ttl_ms,
            },
        );
        while self.records.len() > WEB_CACHE_MAX_ENTRIES {
            let oldest = self
                .records
                .iter()
                .min_by_key(|(_, rec)| rec.t)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    self.records.remove(&k);
                }
                None => break,
            }
        }
        self.save();
    }

    fn save(&self) {
        if !web_cache_enabled() {
            return;
        }
        if let Some(dir) = self.file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string(&self.records) {
            let _ = std::fs::write(&self.file, json);
        }
    }
}

/// Process-wide cache. Env vars are read at first init only.
static WEB_CACHE: std::sync::OnceLock<StdMutex<WebCache>> = std::sync::OnceLock::new();

fn web_cache() -> &'static StdMutex<WebCache> {
    WEB_CACHE.get_or_init(|| StdMutex::new(WebCache::load(web_cache_file())))
}

// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
//  Web Scrape (Tier-3) — known-URL extraction
//  Mirrors src/adapter/node/webScrape.ts: noise-tag stripping, optional
//  #id/.class/tag selector, RSS/JSON auto-formatting, then Jina Reader
//  (free, no key) fallback for blocked, JS-heavy, or binary pages.
// ═══════════════════════════════════════════════════════════════════════════════

/// Block-level noise tags removed before text extraction (nav/header/footer/
/// aside/form/button/script/style/iframe/svg/canvas/noscript/template/dialog).
/// The JS original uses a backreference regex; the regex crate has none, so
/// this is a manual case-insensitive scan that removes each block up to its
/// OWN matching close tag (first `</tag>` occurrence).
fn strip_noise_tags(html: &str) -> String {
    const NOISE: &[&str] = &[
        "nav", "header", "footer", "aside", "form", "button", "script", "style", "iframe", "svg", "canvas", "noscript", "template", "dialog",
    ];
    let chars: Vec<char> = html.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' {
            let mut matched: Option<&str> = None;
            for tag in NOISE {
                let t: Vec<char> = tag.chars().collect();
                if i + 1 + t.len() <= chars.len()
                    && chars[i + 1..i + 1 + t.len()].iter().zip(t.iter()).all(|(a, b)| a.eq_ignore_ascii_case(b))
                    && chars.get(i + 1 + t.len()).map_or(true, |c| matches!(c, '>' | ' ' | '\t' | '\n' | '\r'))
                {
                    matched = Some(tag);
                    break;
                }
            }
            if let Some(tag) = matched {
                let close: Vec<char> = format!("</{}>", tag).chars().collect();
                let mut j = i + 1;
                let mut end: Option<usize> = None;
                while j + close.len() <= chars.len() {
                    if chars[j] == '<'
                        && chars[j..j + close.len()].iter().zip(close.iter()).all(|(a, b)| a.eq_ignore_ascii_case(b))
                    {
                        end = Some(j + close.len());
                        break;
                    }
                    j += 1;
                }
                if let Some(end) = end {
                    i = end;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// Extract the inner HTML of elements matching a simple selector: `#id`,
/// `.class`, or a bare tag name (`article`, `main`). Regex-based by design —
/// mirrors src/adapter/node/webScrape.ts. Returns [] when nothing matches so
/// callers fall back to whole-page extraction.
fn extract_by_selector(html: &str, selector: &str) -> Vec<String> {
    let sel = selector.trim();
    if sel.is_empty() {
        return vec![];
    }
    let is_id = sel.starts_with('#');
    let is_class = sel.starts_with('.');
    let token: String = if is_id || is_class { sel[1..].to_string() } else { String::new() };
    if (is_id || is_class) && (token.is_empty() || token.chars().any(|c| !c.is_alphanumeric() && c != '-' && c != '_')) {
        return vec![];
    }
    if !is_id && !is_class && !sel.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return vec![];
    }
    let chars: Vec<char> = html.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() && out.len() < 8 {
        if chars[i] == '<' {
            let mut j = i + 1;
            let mut name = String::new();
            while j < chars.len() && name.len() < 64 && (chars[j].is_ascii_alphanumeric() || chars[j] == '-') {
                name.push(chars[j]);
                j += 1;
            }
            if name.is_empty() {
                i += 1;
                continue;
            }
            let mut attr = String::new();
            let mut k = j;
            while k < chars.len() && chars[k] != '>' {
                attr.push(chars[k]);
                k += 1;
            }
            if k >= chars.len() {
                i += 1;
                continue;
            }
            let attr_lower = attr.to_lowercase();
            let attr_matches = if is_id {
                attr_lower.contains(&format!("id=\"{}\"", token)) || attr_lower.contains(&format!("id='{}'", token))
            } else if is_class {
                attr_lower.contains(&format!("class=\"")) && attr_lower.contains(&token)
            } else {
                sel.eq_ignore_ascii_case(&name)
            };
            if attr_matches {
                let close: Vec<char> = format!("</{}>", name).chars().collect();
                let mut m = k + 1;
                let mut end: Option<usize> = None;
                while m + close.len() <= chars.len() {
                    if chars[m] == '<'
                        && chars[m..m + close.len()].iter().zip(close.iter()).all(|(a, b)| a.eq_ignore_ascii_case(b))
                    {
                        end = Some(m);
                        break;
                    }
                    m += 1;
                }
                if let Some(end) = end {
                    out.push(chars[k + 1..end].iter().collect());
                    i = end + close.len();
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

/// Tag-strip to readable text (mirrors the Node webScrape.ts stripHtml —
/// script/style removal, <br> and block closers as breaks, whitespace
/// collapse; entities are decoded separately by decode_basic_entities).
fn strip_html_scrape(html: &str) -> String {
    let chars: Vec<char> = html.chars().collect();
    let mut kept: Vec<char> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let mut skipped = false;
        for tag in ["script", "style"] {
            let t: Vec<char> = tag.chars().collect();
            if chars[i] == '<'
                && i + 1 + t.len() <= chars.len()
                && chars[i + 1..i + 1 + t.len()].iter().zip(t.iter()).all(|(a, b)| a.eq_ignore_ascii_case(b))
                && chars.get(i + 1 + t.len()).map_or(true, |c| matches!(c, '>' | ' ' | '\t' | '\n' | '\r'))
            {
                let close: Vec<char> = format!("</{}>", tag).chars().collect();
                let mut j = i + 1;
                let mut end: Option<usize> = None;
                while j + close.len() <= chars.len() {
                    if chars[j] == '<'
                        && chars[j..j + close.len()].iter().zip(close.iter()).all(|(a, b)| a.eq_ignore_ascii_case(b))
                    {
                        end = Some(j + close.len());
                        break;
                    }
                    j += 1;
                }
                if let Some(end) = end {
                    i = end;
                    skipped = true;
                }
                break;
            }
        }
        if skipped {
            continue;
        }
        kept.push(chars[i]);
        i += 1;
    }
    let cleaned: String = kept.iter().collect();
    static_regex!(br_re, r"(?i)<br\s*/?\s*>");
    static_regex!(p_close_re, r"(?i)</p\s*>");
    static_regex!(block_close_re, r"(?i)</(?:div|h[1-6]|li|tr|section|article)\s*>");
    static_regex!(any_tag_re, r"(?i)<[^>]+>");
    static_regex!(triple_nl_re, r"\n{3,}");
    let mut step = br_re().replace_all(&cleaned, "\n").to_string();
    step = p_close_re().replace_all(&step, "\n\n").to_string();
    step = block_close_re().replace_all(&step, "\n").to_string();
    step = any_tag_re().replace_all(&step, "").to_string();
    step = triple_nl_re().replace_all(&step, "\n\n").to_string();
    step.split('\n')
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Decode the common HTML entities (mirrors webScrape.ts decodeEntities).
fn decode_basic_entities(s: &str) -> String {
    let mut out = s
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&nbsp;", " ");
    static_regex!(numeric_entity_re, r"&#(\d+);");
    out = numeric_entity_re()
        .replace_all(&out, |caps: &regex::Captures| {
            caps[1]
                .parse::<u32>()
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| caps[0].to_string())
        })
        .to_string();
    out
}

/// Full HTML extraction: noise strip → optional selector scope → readable
/// text with entities decoded (mirrors extractScrapeText).
fn extract_scrape_text(html: &str, selector: Option<&str>) -> String {
    let cleaned = strip_noise_tags(html);
    let mut body = cleaned.clone();
    if let Some(sel) = selector {
        let scoped = extract_by_selector(&cleaned, sel).join("\n\n");
        if !scoped.trim().is_empty() {
            body = scoped;
        }
    }
    decode_basic_entities(&strip_html_scrape(&body)).trim().to_string()
}

/// True when the body looks like an RSS/Atom feed (has item/entry blocks).
fn is_feed_body(body: &str) -> bool {
    static_regex!(feed_check_re, r"(?is)<(item|entry)>[\s\S]*?</(item|entry)>");
    feed_check_re().is_match(body)
}

// ── RSS parsing (原住 web_public_api.rs，P2-5 收敛刀随模块退役搬回本文件：
//    搜索编排与公共 API 解析器已单源 TS，只有 web_scrape 的 feed 格式化
//    还在 Rust 侧消费它) ──

struct RssItem {
    title: String,
    link: String,
    date: String,
    description: String,
}

fn clean_xml_text(s: &str) -> String {
    static_regex!(cdata_re, r"<!\[CDATA\[|\]\]>");
    static_regex!(tag_re, r"<[^>]+>");
    tag_re().replace_all(&cdata_re().replace_all(s, ""), "").trim().to_string()
}

/// Parse RSS/Atom <item>/<entry> blocks (no XML dependency, mirrors the
/// regex-based parsers in src/tools/impl/webSearch.ts).
fn parse_rss_items(xml: &str, max: usize) -> Vec<RssItem> {
    static_regex!(feed_block_re, r"(?is)<(item|entry)>([\s\S]*?)</(item|entry)>");
    let mut out: Vec<RssItem> = Vec::new();
    for caps in feed_block_re().captures_iter(xml) {
        if out.len() >= max {
            break;
        }
        let block = &caps[2];
        let pick = |tag: &str| -> String {
            let re = regex::Regex::new(&format!(r"(?is)<{}[^>]*>([\s\S]*?)</{}>", tag, tag)).ok();
            re.and_then(|r| r.captures(block))
                .map(|c| clean_xml_text(&c[1]))
                .unwrap_or_default()
        };
        let title = pick("title");
        if title.is_empty() {
            continue;
        }
        let mut date = pick("pubDate");
        if date.is_empty() {
            date = pick("published");
        }
        if date.is_empty() {
            date = pick("updated");
        }
        let mut description = pick("description");
        if description.is_empty() {
            description = pick("summary");
        }
        out.push(RssItem {
            title,
            link: pick("link").trim().to_string(),
            date,
            description,
        });
    }
    out
}

/// Format a feed body as a numbered list (title / date / link / description).
fn format_feed_text(body: &str) -> String {
    let items = parse_rss_items(body, 8);
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let mut line = format!("{}. {}", i + 1, item.title);
            if !item.date.is_empty() {
                line.push_str(&format!("\n   {}", item.date));
            }
            line.push_str(&format!("\n   {}", item.link));
            if !item.description.is_empty() {
                line.push_str(&format!("\n   {}", item.description));
            }
            line
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Pretty-print a JSON body (capped by the caller). Falls back to the raw
/// body when it is not valid JSON.
fn format_json_body(body: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(v) => serde_json::to_string_pretty(&v).unwrap_or_else(|_| body.to_string()),
        Err(_) => body.to_string(),
    }
}

/// Cap a string at maxChars with a truncation marker.
fn truncate_text(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_string();
    }
    let head: String = chars[..max_chars].iter().collect();
    format!("{}\n\n[truncated]", head)
}

/// Jina Reader fallback: `https://r.jina.ai/<url>` renders any page
/// (including PDFs and JS-heavy SPAs) as readable text. Free tier works
/// without a key; PURE_JINA_API_KEY raises the rate limits.
async fn scrape_via_jina(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
    let client = build_http_client(std::time::Duration::from_secs(25), proxy_url)?;
    let mut req = client
        .get(format!("https://r.jina.ai/{}", url))
        .header("User-Agent", BROWSER_UA)
        .header("Accept", "text/plain");
    if let Ok(key) = std::env::var("PURE_JINA_API_KEY") {
        if !key.trim().is_empty() {
            req = req.header("Authorization", format!("Bearer {}", key.trim()));
        }
    }
    let resp = req.send().await.map_err(|e| format!("request: {}", e))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    let text = resp.text().await.map_err(|e| format!("read: {}", e))?;
    // Jina 对目标 4xx 返回 200 + 警告文本（"Warning: Target URL returned error
    // code 404"）。那是「页面不存在」的回答，不是可读内容——采纳它会让上层把
    // 404 误判成劫持页（内容不匹配 → 网络类 → 换路翻面，GUI 真机三案例实证）。
    // 只认 Jina 自己的警告前缀且只看开头一段，避免误伤正文里讨论 404 的正常页面。
    let head: String = text.chars().take(400).collect();
    if head.contains("Target URL returned error code") {
        return Ok(None);
    }
    Ok((!text.trim().is_empty()).then_some(text))
}

/// Wayback Machine fallback: locate the closest snapshot of `url` and fetch its
/// captured HTML. Tries the archive.org availability API first, then the latest
/// snapshot timegate directly. Returns None when no snapshot exists or the
/// fetch fails — callers fall through to the next tier.
async fn scrape_via_wayback(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
    let client = build_http_client(std::time::Duration::from_secs(20), proxy_url)?;
    // 1) archive.org availability API → closest snapshot.
    let avail_url = format!("https://archive.org/wayback/available?url={}", urlencoding(url));
    let resp = client
        .get(&avail_url)
        .header("User-Agent", BROWSER_UA)
        .send()
        .await
        .map_err(|e| format!("request: {}", e))?;
    if resp.status().is_success() {
        if let Ok(body) = resp.json::<serde_json::Value>().await {
            let closest = body.get("archived_snapshots").and_then(|s| s.get("closest"));
            let status_ok = closest
                .and_then(|c| c.get("status"))
                .and_then(|s| s.as_str())
                .map_or(true, |s| s == "200");
            if let Some(snap) = closest.and_then(|c| c.get("url")).and_then(|u| u.as_str()) {
                if status_ok {
                    let page = client.get(snap).header("User-Agent", BROWSER_UA).send().await;
                    if let Ok(p) = page {
                        if p.status().is_success() {
                            let text = p.text().await.unwrap_or_default();
                            if !text.trim().is_empty() {
                                return Ok(Some(text));
                            }
                        }
                    }
                }
            }
        }
    }
    // 2) Latest snapshot timegate (redirects to the newest capture).
    let timegate = format!("https://web.archive.org/web/{}", urlencoding(url));
    if let Ok(p) = client
        .get(&timegate)
        .header("User-Agent", BROWSER_UA)
        .send()
        .await
    {
        if p.status().is_success() {
            let text = p.text().await.unwrap_or_default();
            if !text.trim().is_empty() {
                return Ok(Some(text));
            }
        }
    }
    Ok(None)
}

/// Firecrawl fallback (opt-in FIRECRAWL_API_KEY): server-side rendering + clean
/// markdown for the hardest anti-bot / JS-heavy pages. Returns None without a
/// key (that tier is simply skipped) or on any failure.
async fn scrape_via_firecrawl(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
    let key = std::env::var("FIRECRAWL_API_KEY").ok().filter(|k| !k.is_empty());
    let Some(key) = key else {
        return Ok(None);
    };
    let client = build_http_client(std::time::Duration::from_secs(30), proxy_url)?;
    let resp = client
        .post("https://api.firecrawl.dev/v1/scrape")
        .header("Authorization", format!("Bearer {}", key))
        .header("Content-Type", "application/json")
        .json(&serde_json::json!({ "url": url, "formats": ["markdown"] }))
        .send()
        .await
        .map_err(|e| format!("request: {}", e))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    let body: serde_json::Value = resp.json().await.map_err(|e| format!("read: {}", e))?;
    let ok = body.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
    let md = body
        .get("data")
        .and_then(|d| d.get("markdown"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if ok && !md.is_empty() {
        Ok(Some(md))
    } else {
        Ok(None)
    }
}

/// The multi-tier fallback chain for web_fetch / web_scrape, tried in order:
/// Jina Reader (r.jina.ai) → Wayback Machine → Firecrawl (opt-in key). Returns
/// the first tier that yields content, or None when all fail.
async fn scrape_fallback(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
    // 兜底层各自的网络失败只结束那一层，不结束整个请求：Jina 超时曾经 `?`
    // 直接把 web_fetch 拖死成 Err("request: ... timed out")——direct 亲见的
    // 404 状态码反而没机会走到下面 Err(HTTP 404) 那一行，前端词表把综合
    // 错误吞成网络类 → 白换路重试 → 把直连正常的 host 翻去走代理。
    if let Ok(Some(text)) = scrape_via_jina(url, proxy_url).await {
        return Ok(Some(text));
    }
    if let Ok(Some(text)) = scrape_via_wayback(url, proxy_url).await {
        return Ok(Some(text));
    }
    scrape_via_firecrawl(url, proxy_url).await
}

/// Detect a `<meta http-equiv="refresh" content="0; url=…">` redirect
/// (either attribute order, quoted/unquoted URL) as (delay_secs, target).
/// Returns None when absent.
///
/// 延迟秒数是给劫持判定层用的：0-3 秒的站外跳转是中间设备的典型形态，而站点自己
/// 的「我们搬家了」页通常给 5 秒以上并且带正文。只取 URL 的老调用方走下面的
/// `extract_meta_refresh_url`。
fn extract_meta_refresh(html: &str) -> Option<(u32, String)> {
    let re = regex::Regex::new(r#"(?is)<meta[^>]*>"#).ok()?;
    for caps in re.captures_iter(html) {
        let tag = &caps[0];
        if !tag.to_lowercase().contains("http-equiv") || !tag.to_lowercase().contains("refresh") {
            continue;
        }
        // The value delimiter must match the OPENING quote — a double-quoted
        // value may contain single quotes (e.g. url='/rel/path') and vice versa.
        let content = regex::Regex::new(r#"(?is)content\s*=\s*(?:"([^"]*)"|'([^']*)')"#)
            .ok()?
            .captures(tag)
            .and_then(|c| c.get(1).or_else(|| c.get(2)))
            .map(|m| m.as_str().to_string());
        let content = match content {
            Some(c) => c,
            None => continue,
        };
        let um = regex::Regex::new(r#"(?is)(?:^|;)\s*url\s*=\s*(.+)"#)
            .ok()?
            .captures(&content);
        // 这里必须 continue 而不是 `?`：`<meta http-equiv="refresh" content="5">`
        // 这种没有 url= 的标签会命中 captures=None，老代码的 `?` 会让整个函数当场
        // 返回 None，后面真正的跳转目标再也扫不到。
        let Some(um) = um else { continue };
        let Some(target) = um.get(1).map(|m| m.as_str().trim().to_string()) else {
            continue;
        };
        let trimmed = target
            .strip_prefix('\'')
            .and_then(|t| t.strip_suffix('\''))
            .or_else(|| target.strip_prefix('"').and_then(|t| t.strip_suffix('"')))
            .unwrap_or(&target);
        if !trimmed.is_empty() {
            return Some((
                meta_refresh_delay_secs(&content),
                decode_basic_entities(trimmed),
            ));
        }
    }
    None
}

/// The `content` of a meta refresh starts with the delay in seconds, then an
/// optional `;` or `,` separator, then the url. No digits means "immediately".
fn meta_refresh_delay_secs(content: &str) -> u32 {
    let digits: String = content.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().unwrap_or(0)
}

/// Redirect target only — the follow loop has no use for the delay.
fn extract_meta_refresh_url(html: &str) -> Option<String> {
    extract_meta_refresh(html).map(|(_, target)| target)
}

/// Resolve a possibly-relative meta-refresh target against the page URL.
fn resolve_redirect_target(base: &str, target: &str) -> String {
    if target.starts_with("http://") || target.starts_with("https://") {
        return target.to_string();
    }
    if target.starts_with('/') {
        if let Some((scheme, rest)) = base.split_once("://") {
            if let Some(host) = rest.split('/').next() {
                return format!("{}://{}{}", scheme, host, target);
            }
        }
    }
    target.to_string()
}

// ═══════════════════════════════════════════════════════════════════════════════
//  应答劫持判定：DNS 污染 / 中间设备把请求改写成 200 广告页或 403 挡板页
// ═══════════════════════════════════════════════════════════════════════════════
// 为什么必须在这一层判：只有 Rust 能同时拿到「follow 之后的 final_url」「原始
// Content-Type」和**未经抽取的原始 body**。JS 侧拿到的已经是抽好的纯文本，meta
// refresh 与 title 全被丢掉了，只能靠残留的 HTML 特征做双保险（src/shared/
// netGuard.ts 的 detectHijack，抓不到就放过）。
// 为什么这一类失败最毒：这里历史上只判 status.is_success()，于是被改写的 200 广告
// 页被当成真内容交给模型（模型会把广告当事实写进答案），更糟的是上层 JS 看到这个
// 「成功」就 recordNetOutcome(direct, true) 把 direct 路由钉死——proxy 那条能救的
// 路再也翻不回来，至少污染一个 TTL 窗口。其他网络失败至少会报错，只有这种失败
// **伪装成成功**。
// 取向：宁可漏判不可误判。误判的代价是让本来能成功的抓取变成网络失败——触发兜底
// 重试（多烧一个超时）并 unlearn 一条其实没问题的路由，正常的镜像/代理路径被无故
// 跳过；漏判的代价只是这一次没抓到。所以每条判据都是多条信号叠加，单条弱信号绝不
// 下判定。

/// 可见正文短于这个字符数才算「正文小」。与 JS 侧 detectHijack 的 200 刻意对齐：
/// 两层用同一阈值，口径漂移会让「Rust 放过、JS 判死」在排查时变成玄学。
const HIJACK_VISIBLE_TEXT_MAX_CHARS: usize = 200;

/// meta refresh 延迟 ≤ 这个秒数才算「立即跳转」。劫持页用 0；站点自己的「我们搬家
/// 了」页通常给 5 秒以上并且带正文。
const HIJACK_META_REFRESH_MAX_DELAY_SECS: u32 = 3;

/// JS 跳转赋值只在文档头部这么多个字符内找。劫持页的跳转脚本紧跟 <head>；正文
/// 中间的 location.href 更可能是正常站点自己的跳转或分享控件。
const HIJACK_JS_SCAN_CHARS: usize = 4096;

/// 多标签公共后缀表。默认规则是「最后一段是公共后缀」（`*.tld`），这在
/// `github.co.uk` vs `evil.co.uk` 上会把两个不同站点算成同一个 registrable
/// domain，从而漏判后缀拼接钓鱼；表里的条目让这些需要多切一段。
///
/// 收录标准：只收**确定**属于公共后缀的域。宁可不收（漏判，安全方向），也不误收
/// （把同一个站点拆成不同 registrable domain，造成误杀）。不引 psl crate 是为了
/// 不给判定层增加依赖面——这里越少依赖越好审计，表的规模本来也只有几十条。
const MULTI_LABEL_PUBLIC_SUFFIXES: &[&str] = &[
    // ── ccTLD 下的二级公共后缀（缺了它们，最常见的钓鱼拼接就判不出来）──
    "co.uk", "org.uk", "me.uk", "ac.uk", "gov.uk", "net.uk", "sch.uk", "ltd.uk", "plc.uk",
    "co.jp", "or.jp", "ne.jp", "ac.jp", "go.jp", "co.kr", "or.kr", "re.kr",
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
    "com.hk", "org.hk", "net.hk", "edu.hk", "gov.hk", "idv.hk",
    "com.tw", "org.tw", "net.tw", "edu.tw", "gov.tw", "idv.tw",
    "com.au", "net.au", "org.au", "edu.au", "gov.au", "asn.au", "id.au",
    "co.nz", "net.nz", "org.nz", "govt.nz", "ac.nz", "school.nz",
    "co.za", "org.za", "net.za", "gov.za", "ac.za", "web.za",
    "co.in", "net.in", "org.in", "gov.in", "ac.in", "edu.in", "firm.in",
    "com.br", "net.br", "org.br", "gov.br", "edu.br",
    "com.mx", "net.mx", "org.mx", "gob.mx", "edu.mx",
    "com.ar", "net.ar", "org.ar", "gob.ar", "edu.ar",
    "com.tr", "net.tr", "org.tr", "gov.tr", "edu.tr", "bel.tr",
    "com.pl", "net.pl", "org.pl", "gov.pl", "edu.pl", "waw.pl",
    "com.ua", "net.ua", "org.ua", "gov.ua", "edu.ua", "in.ua", "kiev.ua",
    "co.il", "org.il", "net.il", "ac.il", "gov.il", "muni.il",
    "com.sg", "net.sg", "org.sg", "edu.sg", "gov.sg", "per.sg",
    "com.my", "net.my", "org.my", "gov.my", "edu.my",
    "co.th", "in.th", "ac.th", "go.th", "or.th",
    "co.id", "or.id", "web.id", "go.id", "ac.id",
    "com.es", "org.es", "nom.es", "gob.es", "edu.es",
    "com.pt", "com.vn", "net.vn", "org.vn", "gov.vn", "edu.vn",
    "com.ru", "net.ru", "org.ru", "msk.ru", "spb.ru",
    "com.pe", "com.ec", "com.uy", "com.ve", "com.bo", "com.py",
    "com.do", "com.gt", "com.cy", "com.mt", "com.ee", "com.lv", "com.hr",
    "com.ro", "com.eg", "com.sa", "com.ng", "com.gh", "com.pk", "com.bd",
    "com.kh", "com.la", "com.mm", "com.np", "com.lk", "com.co",
    "co.zm", "co.zw", "co.tz", "co.ke", "co.ug", "co.mz",
    // ── 托管平台：每个子目录/子桶都是独立站点，不能按同一个 registrable domain
    //    看待，否则 A 信号在这些平台上永远为假 ──
    "github.io", "gitlab.io", "blogspot.com", "herokuapp.com", "appspot.com",
    "cloudfront.net", "s3.amazonaws.com", "azurewebsites.net", "web.app",
    "firebaseapp.com", "vercel.app", "netlify.app", "pages.dev", "workers.dev",
    "r2.dev", "surge.sh", "gitbook.io", "notion.site", "readthedocs.io",
    "sourceforge.io", "repl.co", "replit.dev", "glitch.me", "neocities.org",
];

// nginx 默认 403 挡板：部分劫持设备直接把它当应答吐回来。
static_regex!(hijack_403_title_re, r"(?is)<title>\s*403\s+Forbidden\s*</title>");
static_regex!(hijack_403_h1_re, r"(?is)<h1>\s*403\s+Forbidden\s*</h1>");
// 运营商 / 云厂商的「访问受限」模板。
static_regex!(hijack_cn_blocked_re, r"(网页无法打开|该页面暂时无法访问|访问被拒绝|您的访问被拒绝)");
static_regex!(hijack_cn_blocked_why_re, r"(?s)由于以下原因.{0,120}无法访问");
// Cloudflare / Akamai 人机墙。正常站点偶尔也会弹出来，所以只在正文几乎为空时
// 才采信（见 detect_response_hijack 的 C && B 组合）。
static_regex!(hijack_cf_title_re, r"(?is)<title>\s*Just a moment\.\.\.\s*</title>");
static_regex!(hijack_cf_checking_re, r"(?i)Checking your browser before accessing");
static_regex!(hijack_cf_cookies_re, r"(?i)Enable JavaScript and cookies to continue");
// 脚本立即跳站外：location.href = "https://ad.example/" 等。
static_regex!(hijack_js_assign_re, r#"(?is)(?:window\.)?location(?:\.href)?\s*=\s*["']?(https?://[^"'\s<>]+)"#);
static_regex!(hijack_js_replace_re, r#"(?is)(?:window\.)?location\.replace\(\s*["']?(https?://[^"'\s<>]+)"#);

/// 已知挡板/拦截页指纹。要求组合出现——单个词（"无法访问"、"403"）会误伤正常
/// 页面，所以这里每条都是「标签 + 文案」或「短语」这种正常页面几乎不会原样长出
/// 来的形态。
fn hijack_blockpage_patterns() -> &'static [&'static regex::Regex] {
    static PATTERNS: std::sync::OnceLock<Vec<&'static regex::Regex>> = std::sync::OnceLock::new();
    PATTERNS.get_or_init(|| {
        vec![
            hijack_403_title_re(),
            hijack_403_h1_re(),
            hijack_cn_blocked_re(),
            hijack_cn_blocked_why_re(),
            hijack_cf_title_re(),
            hijack_cf_checking_re(),
            hijack_cf_cookies_re(),
        ]
    })
}

/// 判定输入。单独抽出来是为了单元测试能不联网直接构造每一组信号。
pub struct HijackProbe<'a> {
    /// 工具请求的原始 URL。
    pub request_url: &'a str,
    /// follow（HTTP 重定向 + meta refresh）之后的最终 URL。
    pub final_url: &'a str,
    /// 最后一跳响应的原始 Content-Type 头。
    pub content_type: &'a str,
    /// 最后一跳响应的原始 body（未经抽取，meta refresh 与 title 都在里面）。
    pub body: &'a str,
}

pub struct HijackVerdict {
    /// 触发的信号名，进错误信息便于排查。
    pub signal: &'static str,
    /// 一句话说明这一组信号为什么足以定罪。
    pub why: &'static str,
}

impl HijackVerdict {
    /// 面向模型/上层的错误文案。
    ///
    /// 这里**必须**出现 `network` 这个词：上层 netGuard 的 `isNetworkError` 与
    /// `classifyFailure` 都靠它把这次失败归类成网络类，才会去跑兜底路由重试并
    /// `recordNetOutcome(路由, false)`。靠错误文本传递分类是隐式契约，所以下面
    /// 的测试把它钉死。
    fn error_message(&self, probe: &HijackProbe) -> String {
        format!(
            "Network interception (hijack: {}): {}. Requested {} but the response was served by {} (content-type: {}). This is NOT the content the site would serve — do not trust it and do not retry the same URL directly: retry through the configured proxy, use a mirror, or switch to another source.",
            self.signal,
            self.why,
            probe.request_url,
            probe.final_url,
            if probe.content_type.is_empty() {
                "(none)"
            } else {
                probe.content_type
            },
        )
    }
}

/// 取出 URL 的 host（小写、去端口、去尾点、去掉 userinfo）。非 http(s) 或解析不
/// 出来时返回 None——判定层拿不到 host 就等于拿不到 A 信号，按「没有这个信号」
/// 处理（宁可漏判）。
fn url_host(url: &str) -> Option<String> {
    let (_, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // userinfo 里的 @ 也会出现在 authority 里，取最后一个 @ 之后的部分。
    let host_port = authority.rsplit('@').next().unwrap_or("");
    if host_port.is_empty() {
        return None;
    }
    // IPv6 字面量：[::1]:8080 —— 方括号内整体是 host。
    let host = match host_port.find(']') {
        Some(end) => &host_port[..=end],
        None => host_port.split(':').next().unwrap_or(""),
    };
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// 可注册域（registrable domain）= 公共后缀 + 其上的那一个标签。跨可注册域才可能
/// 是劫持，跨子域不算（`github.com` → `api.github.com` 是站点自己的事）。
fn registrable_domain(host: &str) -> String {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return String::new();
    }
    let labels: Vec<&str> = host.split('.').filter(|l| !l.is_empty()).collect();
    if labels.len() <= 1 {
        return labels.join(".");
    }
    // host 本身就是一条公共后缀时（`s3.amazonaws.com`），它就是可注册域。
    if MULTI_LABEL_PUBLIC_SUFFIXES.contains(&host.as_str()) {
        return host;
    }
    // 从最长后缀往回找；命中后取后缀之上的那一个标签。`github.com.evil.net` 走不到
    // 任何一条表项，落到下面的「最后两段」兜底 → `evil.net`，与 `github.com` 不同，
    // 后缀拼接钓鱼因此判得出来。
    for i in 0..labels.len() {
        if i == 0 {
            continue; // 公共后缀之上至少要还有一个标签
        }
        let suffix = labels[i..].join(".");
        if MULTI_LABEL_PUBLIC_SUFFIXES.contains(&suffix.as_str()) {
            return labels[i - 1..].join(".");
        }
    }
    labels[labels.len() - 2..].join(".")
}

/// 两个 host 是否属于同一个可注册域。解析不出 host、或任一侧是 IP 字面量时一律
/// 返回 true（视为同站）：A 信号缺失不能被当成「跨域」，否则会把内网地址、CDN 的
/// IP 直连等等正常请求误杀。
fn same_registrable_site(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return true;
    }
    if a.parse::<std::net::IpAddr>().is_ok() || b.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    registrable_domain(a) == registrable_domain(b)
}

/// text/html 与 xhtml；**空的 Content-Type 也算 html**——与 `is_textual_content_type`
/// 「缺头不当二进制」的口径一致，而挡板页几乎必然带 text/html，缺头不该成为漏网
/// 的理由。
fn is_html_content_type(content_type: &str) -> bool {
    let main = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    main.is_empty() || main == "text/html" || main == "application/xhtml+xml"
}

/// 可见正文长度：剥掉 script/style/标签、折叠空白之后还剩多少字符。用
/// strip_html_full 而不是自己再写一套，是为了让「正文多短」这个数和真正交给模型
/// 的文本口径一致。
fn visible_text_len(html: &str) -> usize {
    strip_html_full(html).chars().count()
}

/// 判定一个「2xx 成功」响应是否其实是被劫持/挡板页。返回 None 表示放过。
///
/// 四条信号（全部满足才算数，单条弱信号绝不下判定）：
///
/// ```text
/// A 跨可注册域      final_url 的 registrable domain ≠ request host 的
/// B 短 html 正文   content-type 是 html/xhtml 且可见正文 < 200 字符
/// C 挡板指纹       正文命中已知拦截/劫持页的组合正则
/// D 立即跳站外      meta refresh(延迟 ≤ 3s) 或头部脚本里的 location 指向站外域
///
/// 判定为劫持：C && B            挡板页（人机墙/403 模板，同域出现即可定罪）
///             A && (B || C)    跨可注册域 + 正文小或命中指纹
///             A && D            跨可注册域 + 立即跳站外
/// 其余一律放过。
/// ```
///
/// 为什么 D 必须配 A：正常站点做跨站跳转是常事（短链展开、SSO、合并后的品牌
/// 改名），单看「文档里有站外跳转」会误杀。只在**应答本身就来自另一个可注册域**
/// 的前提下，D 才说明这次应答有问题。
pub fn detect_response_hijack(probe: &HijackProbe) -> Option<HijackVerdict> {
    let request_host = url_host(probe.request_url);
    let final_host = url_host(probe.final_url);
    let base_host = request_host
        .clone()
        .or_else(|| final_host.clone())
        .unwrap_or_default();
    let cross_site = match (&request_host, &final_host) {
        (Some(r), Some(f)) => !same_registrable_site(r, f),
        _ => false,
    };
    let html = is_html_content_type(probe.content_type);
    let short = html && visible_text_len(probe.body) < HIJACK_VISIBLE_TEXT_MAX_CHARS;
    let fingerprint = html && hijack_blockpage_patterns().iter().any(|re| re.is_match(probe.body));
    let offsite = cross_site && immediate_offsite_redirect_host(probe, &base_host).is_some();

    let verdict = if fingerprint && short {
        HijackVerdict {
            signal: "blockpage-fingerprint",
            why: "命中已知拦截/挡板页指纹，且可见正文几乎为空——正常内容页不会长这样",
        }
    } else if cross_site && (short || fingerprint) {
        let (signal, why) = if fingerprint {
            (
                "cross-domain-blockpage",
                "应答来自另一个可注册域，且命中已知拦截/挡板页指纹",
            )
        } else {
            (
                "cross-domain-short-html",
                "应答来自另一个可注册域，且是一张几乎空白的 html 页面",
            )
        };
        HijackVerdict { signal, why }
    } else if offsite {
        HijackVerdict {
            signal: "cross-domain-immediate-redirect",
            why: "应答来自另一个可注册域，且文档自身要求立即跳转到站外地址",
        }
    } else {
        return None;
    };
    Some(verdict)
}

/// 文档里的「立即跳站外」目标 host：延迟够短的 meta refresh，或文档头部的
/// location 赋值。只认绝对 URL——相对跳转必然同站，没有判定价值。
fn immediate_offsite_redirect_host(probe: &HijackProbe, base_host: &str) -> Option<String> {
    if let Some((delay, target)) = extract_meta_refresh(probe.body) {
        if delay <= HIJACK_META_REFRESH_MAX_DELAY_SECS {
            if let Some(host) = url_host(&target) {
                if !same_registrable_site(&host, base_host) {
                    return Some(host);
                }
            }
        }
    }
    let head: String = probe.body.chars().take(HIJACK_JS_SCAN_CHARS).collect();
    for re in [hijack_js_assign_re(), hijack_js_replace_re()] {
        for caps in re.captures_iter(&head) {
            if let Some(host) = caps.get(1).and_then(|m| url_host(m.as_str())) {
                if !same_registrable_site(&host, base_host) {
                    return Some(host);
                }
            }
        }
    }
    None
}

/// 一次 direct fetch 的完整结果。
///
/// 为什么不是老的 `(body, content_type, ok)` 三元组：三元组把 `final_url` 扔在了
/// 函数内部，而它恰恰是判定「应答是不是从另一个域来的」的唯一依据。判定层要用它，
/// JS 侧的 detectHijack 双保险也要用它，所以它必须跟着结果一起出来。
pub struct FetchedPage {
    pub body: String,
    pub content_type: String,
    /// HTTP 重定向 + meta refresh 都走完之后的最终 URL。
    pub final_url: String,
    /// 最后一跳是否为 2xx。
    pub ok: bool,
    /// 最后一跳的 HTTP 状态码。错误文案带上它：404 是「页面不存在」（内容层
    /// 的回答），不该被上层当成「路挂了」去翻路由记忆。
    pub status: u16,
    /// 命中劫持判定时的裁决；None 表示未命中。
    pub hijack: Option<HijackVerdict>,
}

/// Direct fetch with browser-like headers, one transient-error retry, and
/// meta-refresh redirect following (up to 3 hops). `ok` is whether the last
/// response was 2xx; non-2xx bodies are returned as-is so callers can fall
/// through to the rendering tiers.
///
/// A 2xx response that the hijack verdict layer condemns comes back with
/// `ok: false` and `hijack: Some(..)` — the body is still returned so callers can
/// log it, but every caller must check `hijack` **before** touching `body`: a
/// rewritten 200 ad page must never reach the model or the page cache.
async fn fetch_page_with_follow(
    url: &str,
    proxy_url: Option<&str>,
) -> Result<FetchedPage, String> {
    let client = build_http_client(std::time::Duration::from_secs(30), proxy_url)?;
    let mut current = url.to_string();
    let mut hops = 0u8;
    let mut retried = false;
    let mut retried_not_acceptable = false;
    let mut accept = BROWSER_ACCEPT;
    loop {
        let mut req = client
            .get(&current)
            .header("User-Agent", BROWSER_UA)
            .header("Accept", accept)
            .header("Accept-Language", "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7");
        // 同站 Referer：部分站点对无来源直连回 403/406；Node 的 fetchWithRetry 一直带。
        if let Ok(u) = reqwest::Url::parse(&current) {
            if let Some(host) = u.host_str() {
                let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
                req = req.header("Referer", format!("{}://{}{}/", u.scheme(), host, port));
            }
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("request: {}", e))?;
        let status = resp.status();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        // reqwest 的默认策略已经把 HTTP 重定向链走完了，resp.url() 就是最后一跳
        // 真正落地的 URL——中间设备把请求改写到别处时，这里就是现场。
        let final_url = resp.url().to_string();
        let body = response_text_with_charset(resp).await.map_err(|e| format!("read: {}", e))?;
        // Retry transient 429/5xx once.
        if (status.as_u16() == 429 || status.as_u16() >= 500) && !retried {
            retried = true;
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            continue;
        }
        // 406 是内容协商拒绝：换最宽松的 `Accept: */*` 再试一次，别直接让
        // 页面落到兜底链后仍报同一个 406。
        if status.as_u16() == 406 && !retried_not_acceptable {
            retried_not_acceptable = true;
            accept = "*/*";
            continue;
        }
        if status.is_success() {
            if let Some(target) = extract_meta_refresh_url(&body) {
                let next = resolve_redirect_target(&current, &target);
                if next != current && hops < 3 {
                    current = next;
                    hops += 1;
                    continue;
                }
            }
            let probe = HijackProbe {
                request_url: url,
                final_url: &final_url,
                content_type: &content_type,
                body: &body,
            };
            if let Some(hijack) = detect_response_hijack(&probe) {
                return Ok(FetchedPage {
                    body,
                    content_type,
                    final_url,
                    ok: false,
                    status: status.as_u16(),
                    hijack: Some(hijack),
                });
            }
        }
        return Ok(FetchedPage {
            body,
            content_type,
            final_url,
            ok: status.is_success(),
            status: status.as_u16(),
            hijack: None,
        });
    }
}

#[tauri::command]
async fn web_scrape(
    _workspace: String,
    url: String,
    selector: Option<String>,
    max_chars: Option<usize>,
    proxy_url: Option<String>,
) -> Result<String, String> {
    let url = url.trim().to_string();
    if url.is_empty() {
        return Err("web_scrape url must not be empty".to_string());
    }
    let selector = selector.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let max = max_chars.unwrap_or(20000).min(50000);

    // Page cache: same URL + selector + maxChars bucket within the hour.
    let page_key = page_cache_key(&url, selector.as_deref(), max);
    if let Some(hit) = web_cache().lock().unwrap().get(&page_key) {
        return Ok(hit);
    }

    let fetched = fetch_page_with_follow(&url, proxy_url.as_deref()).await?;
    // 劫持判定排在一切之前：被改写的 200 广告页既不能进正文，也不能进缓存，否则
    // 上层会 recordNetOutcome(direct, true) 把这条错路钉死。也不去试兜底渲染层
    // ——那次请求的失败原因已经确定（路由不对，不是页面难抓），兜底该由上层的
    // 反向路由重试来接，它还能顺带 unlearn 这条错路。
    if let Some(hijack) = fetched.hijack.as_ref() {
        return Err(hijack.error_message(&HijackProbe {
            request_url: &url,
            final_url: &fetched.final_url,
            content_type: &fetched.content_type,
            body: &fetched.body,
        }));
    }
    let FetchedPage {
        body,
        content_type,
        final_url: _,
        ok,
        status,
        hijack: _,
    } = fetched;

    if !ok {
        // Blocked / anti-bot / removed page: the rendering tiers.
        if let Some(fallback) = scrape_fallback(&url, proxy_url.as_deref()).await? {
            let page = truncate_text(&fallback, max);
            web_cache().lock().unwrap().set(&page_key, &page, PAGE_TTL_MS);
            return Ok(page);
        }
        // 状态码随行（同 web_fetch）：上层靠它区分「页面不存在」与「路不对」。
        return Err(format!(
            "HTTP {status} — no readable content could be obtained from {} on any tier (direct / Jina Reader / Wayback / Firecrawl); the page is blocked, removed, or requires interactive rendering. Do NOT retry web_scrape on this URL; use web_search to find a mirror or a different page.",
            url
        ));
    }

    if !is_textual_content_type(&content_type) {
        // Binary payloads (PDFs, images) still read via the rendering tiers.
        if let Some(fallback) = scrape_fallback(&url, proxy_url.as_deref()).await? {
            let page = truncate_text(&fallback, max);
            web_cache().lock().unwrap().set(&page_key, &page, PAGE_TTL_MS);
            return Ok(page);
        }
        return Err(format!(
            "Unsupported content type: {} — the URL serves a non-text payload, so web_scrape cannot extract readable text from it. Do NOT retry web_scrape on this URL; use web_search to find a text/HTML page with the information, or pick a different URL.",
            content_type
        ));
    }

    let text = if is_feed_body(&body) {
        format_feed_text(&body)
    } else if content_type.to_lowercase().contains("json")
        || body.trim_start().starts_with('{')
        || body.trim_start().starts_with('[')
    {
        format_json_body(&body)
    } else {
        extract_scrape_text(&body, selector.as_deref())
    };
    let text = text.trim().to_string();
    if text.is_empty() {
        // JS-heavy or blank page: the static HTML carried no readable text.
        if let Some(fallback) = scrape_fallback(&url, proxy_url.as_deref()).await? {
            let page = truncate_text(&fallback, max);
            web_cache().lock().unwrap().set(&page_key, &page, PAGE_TTL_MS);
            return Ok(page);
        }
        return Err(format!(
            "No readable text could be extracted from {} on any tier (direct / Jina Reader / Wayback / Firecrawl) — the page is likely JavaScript-rendered or blank. Do NOT retry web_scrape on this URL; use web_search to find the information elsewhere.",
            url
        ));
    }
    let page = truncate_text(&text, max);
    web_cache().lock().unwrap().set(&page_key, &page, PAGE_TTL_MS);
    Ok(page)
}

#[cfg(test)]
mod web_tier_2_3_tests {
    // P2-5 收敛刀：分类器/10 resolver 的测试已随解析器单源 TS 迁去
    // tools/impl/__tests__；本模块只剩 Rust 留守面（WebCache 本体、
    // web_scrape 的噪声剥离/选择器/feed 格式化）。
    use super::*;

    #[test]
    fn cache_serves_fresh_value_and_expires_after_ttl() {
        let dir = std::env::temp_dir().join(format!("pure-cache-test-ttl-{}", std::process::id()));
        let file = dir.join("web-cache.json");
        let mut c = WebCache::new(file.clone());
        c.set("k", "v", 40);
        assert_eq!(c.get("k"), Some("v".to_string()));
        std::thread::sleep(std::time::Duration::from_millis(80));
        assert_eq!(c.get("k"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_persists_and_reloads_from_disk() {
        let dir = std::env::temp_dir().join(format!("pure-cache-test-persist-{}", std::process::id()));
        let file = dir.join("web-cache.json");
        {
            let mut c = WebCache::new(file.clone());
            c.set("k1", "hello", 60_000);
        }
        let mut c2 = WebCache::load(file.clone());
        assert_eq!(c2.get("k1"), Some("hello".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_tolerates_corrupt_file_and_caps_values() {
        let dir = std::env::temp_dir().join(format!("pure-cache-test-corrupt-{}", std::process::id()));
        let file = dir.join("web-cache.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&file, "{not json!!").unwrap();
        let mut c = WebCache::load(file.clone());
        assert_eq!(c.get("k1"), None);
        let big = "x".repeat(WEB_CACHE_MAX_VALUE_BYTES + 10_000);
        c.set("big", &big, 60_000);
        assert!(c.get("big").map(|v| v.len() <= WEB_CACHE_MAX_VALUE_BYTES).unwrap_or(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_truncation_lands_on_a_char_boundary_for_mixed_scripts() {
        // 回归（2026-10 审计 P0）：30_000 字节上限对 3 字节 CJK 恰好整除，纯
        // 中文/纯 ASCII 都撞不上非边界截断；中英混排（真实网页的常态）才会
        // panic，且发生在全局锁内 → mutex 中毒瘫痪。这里让 ASCII 前缀把
        // 截断点推进多字节字符内部，旧行为必崩。
        let dir = std::env::temp_dir().join(format!("pure-cache-test-boundary-{}", std::process::id()));
        let file = dir.join("web-cache.json");
        let mut c = WebCache::new(file.clone());
        for over in 1..3usize {
            let body = format!("{}{}", "x".repeat(WEB_CACHE_MAX_VALUE_BYTES - over), "中".repeat(10));
            c.set(&format!("k{}", over), &body, 60_000);
            let stored = c.get(&format!("k{}", over)).expect("value must survive truncation");
            assert!(stored.len() <= WEB_CACHE_MAX_VALUE_BYTES);
            assert!(stored.is_char_boundary(stored.len()));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_evicts_oldest_first_over_the_entry_cap() {
        let dir = std::env::temp_dir().join(format!("pure-cache-test-evict-{}", std::process::id()));
        let file = dir.join("web-cache.json");
        let mut c = WebCache::new(file.clone());
        for i in 0..(WEB_CACHE_MAX_ENTRIES + 10) {
            c.set(&format!("key-{}", i), &format!("value-{}", i), 60_000);
        }
        assert_eq!(c.get("key-0"), None); // oldest evicted
        assert_eq!(
            c.get(&format!("key-{}", WEB_CACHE_MAX_ENTRIES + 9)),
            Some(format!("value-{}", WEB_CACHE_MAX_ENTRIES + 9))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_keys_normalize_and_match_the_node_scheme() {
        // Cross-language constants (locked against webCache.test.ts):
        // fnv1a64("a\0b") and the CJK key hash — if these break, the CLI and
        // GUI no longer share cache keys. 查询归一与 publicapi/page 键序的
        // 语义锁在 TS 单源（tools/impl/__tests__）；这里只锁 fnv1a64 本体。
        assert_eq!(cache_hash_key(&["a", "b"]), "e5d29919042666b2");
        assert_eq!(cache_hash_key(&["publicapi", "", "京", ""]), "bcf7740e6f3298ee");
        // Page keys include selector and maxChars bucket.
        assert_eq!(
            page_cache_key("https://a.com/x", None, 20000),
            page_cache_key("https://a.com/x", None, 15000)
        );
        assert_ne!(
            page_cache_key("https://a.com/x", None, 20000),
            page_cache_key("https://a.com/x", Some("#main"), 20000)
        );
        assert_ne!(
            page_cache_key("https://a.com/x", None, 20000),
            page_cache_key("https://a.com/x", None, 50000)
        );
    }

    #[test]
    fn rss_items_parse_title_link_date_description() {
        let xml = r#"<?xml version="1.0"?><rss><channel>
            <item><title>First story</title><link>https://example.com/1</link><pubDate>Mon, 11 Aug 2026 10:00:00 GMT</pubDate><description>Lead paragraph one.</description></item>
            <item><title>Second story</title><link>https://example.com/2</link><pubDate>Tue, 12 Aug 2026 09:00:00 GMT</pubDate><description>Lead paragraph two.</description></item>
        </channel></rss>"#;
        let items = parse_rss_items(xml, 8);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "First story");
        assert_eq!(items[0].link, "https://example.com/1");
        assert!(items[0].date.contains("2026"));
        assert_eq!(items[1].description, "Lead paragraph two.");
    }

    #[test]
    fn noise_tags_are_stripped_including_nested_blocks() {
        let html = "<nav><a>menu</a></nav><header>brand</header><article><p>Real content</p></article><footer>© 2026</footer>";
        let cleaned = strip_noise_tags(html);
        assert!(!cleaned.contains("menu"));
        assert!(!cleaned.contains("brand"));
        assert!(!cleaned.contains("© 2026"));
        assert!(cleaned.contains("Real content"));
        let nested = "<div><nav><div><span>deep</span></div></nav><p>kept</p></div>";
        assert_eq!(strip_noise_tags(nested), "<div><p>kept</p></div>");
    }

    #[test]
    fn selector_extraction_scopes_by_id_class_and_tag() {
        let html = "<div id=\"main\"><p>Main content</p></div><div id=\"sidebar\"><p>Side</p></div>";
        assert_eq!(extract_by_selector(html, "#main"), vec!["<p>Main content</p>"]);
        let classed = "<div class=\"content\">A</div><div class=\"sidebar\">B</div>";
        assert_eq!(extract_by_selector(classed, ".content"), vec!["A"]);
        let tagged = "<article>One</article><p>x</p><article>Two</article>";
        assert_eq!(extract_by_selector(tagged, "article"), vec!["One", "Two"]);
        assert!(extract_by_selector(html, "#nope").is_empty());
        assert!(extract_by_selector(html, "a[b]").is_empty());
        assert!(extract_by_selector(html, "").is_empty());
    }

    #[test]
    fn feed_detection_and_formatting() {
        let rss = r#"<rss><channel><item><title>First story</title><link>https://example.com/1</link><pubDate>Mon, 11 Aug 2026 10:00:00 GMT</pubDate><description>Lead one.</description></item></channel></rss>"#;
        assert!(is_feed_body(rss));
        assert!(!is_feed_body("<html><body>not a feed</body></html>"));
        let text = format_feed_text(rss);
        assert!(text.contains("1. First story"));
        assert!(text.contains("https://example.com/1"));
        assert!(text.contains("Lead one."));
    }

    #[test]
    fn json_body_pretty_prints_and_passes_through_invalid() {
        assert_eq!(format_json_body("{\"a\":1}"), "{\n  \"a\": 1\n}");
        assert_eq!(format_json_body("not json"), "not json");
    }

    #[test]
    fn truncate_caps_at_char_count() {
        assert_eq!(truncate_text("abc", 5), "abc");
        assert_eq!(truncate_text("abcdefghij", 5), "abcde\n\n[truncated]");
    }

    #[test]
    fn scrape_text_extracts_scoped_readable_text() {
        let html = "<nav>menu</nav><main><h1>Story</h1><p>First &amp; second.</p></main>";
        assert_eq!(
            extract_scrape_text(html, Some("#story")),
            "Story\nFirst & second."
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Web Fetch (URL → readable text)
// ═══════════════════════════════════════════════════════════════════════════════
#[tauri::command]
async fn web_fetch(
    _workspace: String,
    url: String,
    selector: Option<String>,
    max_chars: Option<usize>,
    proxy_url: Option<String>,
) -> Result<String, String> {
    let selector = selector.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let max = max_chars.unwrap_or(20000).min(50000);

    // Page cache: same URL + selector + maxChars bucket within the hour.
    let page_key = page_cache_key(&url, selector.as_deref(), max);
    if let Some(hit) = web_cache().lock().unwrap().get(&page_key) {
        return Ok(hit);
    }

    let fetched = fetch_page_with_follow(&url, proxy_url.as_deref()).await?;
    // 见 web_scrape：劫持判定优先于一切，且不去烧兜底渲染层。
    if let Some(hijack) = fetched.hijack.as_ref() {
        return Err(hijack.error_message(&HijackProbe {
            request_url: &url,
            final_url: &fetched.final_url,
            content_type: &fetched.content_type,
            body: &fetched.body,
        }));
    }
    let FetchedPage {
        body: html,
        content_type,
        final_url: _,
        ok,
        status,
        hijack: _,
    } = fetched;

    if !ok {
        // Blocked / anti-bot / removed page: the rendering tiers.
        if let Some(fallback) = scrape_fallback(&url, proxy_url.as_deref()).await? {
            let page = truncate_text(&fallback, max);
            web_cache().lock().unwrap().set(&page_key, &page, PAGE_TTL_MS);
            return Ok(page);
        }
        // 状态码必须随行：404 是「页面不存在」的回答（内容层），403/503 才是
        // 「换条路可能有用」。上层 runRouted 靠 `HTTP nnn` 前缀区分这两族。
        return Err(format!(
            "HTTP {status} — fetch failed on all tiers (direct / Jina Reader / Wayback / Firecrawl); the page is blocked, removed, or requires interactive rendering. Do NOT retry web_fetch on this URL; use web_search to find a mirror or a different source."
        ));
    }

    // Accept any text-ish media type so the model doesn't hit the same
    // "unsupported content type" wall repeatedly on JSON/XML/JS/CSV pages or
    // when a server omits the header. Only clearly binary payloads (images,
    // media, archives, PDFs, octet-stream) are rejected — and the error tells
    // the model how to recover instead of just what failed.
    if !is_textual_content_type(&content_type) {
        // Empty content-type never reaches this branch (helper returns true),
        // so content_type is always a non-empty binary type here. Binary
        // payloads (PDFs, images) can still be read via the rendering tiers.
        if let Some(fallback) = scrape_fallback(&url, proxy_url.as_deref()).await? {
            let page = truncate_text(&fallback, max);
            web_cache().lock().unwrap().set(&page_key, &page, PAGE_TTL_MS);
            return Ok(page);
        }
        return Err(format!(
            "Unsupported content type: {} — the URL serves a non-text payload, so web_fetch cannot extract readable text from it. Do NOT retry web_fetch on this URL; instead use web_search to find a text/HTML page with the information, or pick a different URL.",
            content_type
        ));
    }

    // P3-5：web_fetch 吸收旧 web_scrape 的 feed/JSON/selector 能力；未带
    // selector 且非 feed/JSON 时保持既有的 strip_html_full 输出不变。
    let text = if is_feed_body(&html) {
        format_feed_text(&html)
    } else if content_type.to_lowercase().contains("json")
        || html.trim_start().starts_with('{')
        || html.trim_start().starts_with('[')
    {
        format_json_body(&html)
    } else if selector.is_some() {
        extract_scrape_text(&html, selector.as_deref())
    } else {
        strip_html_full(&html)
    };

    let safe_end = text
        .char_indices()
        .nth(max)
        .map(|(i, _)| i)
        .unwrap_or(text.len());
    let truncated = if text.len() > safe_end {
        format!("{}\n\n[truncated]", &text[..safe_end])
    } else {
        text.to_string()
    };

    if truncated.trim().is_empty() {
        // JS-heavy or blank page: the static HTML carried no readable text.
        if let Some(fallback) = scrape_fallback(&url, proxy_url.as_deref()).await? {
            let page = truncate_text(&fallback, max);
            web_cache().lock().unwrap().set(&page_key, &page, PAGE_TTL_MS);
            return Ok(page);
        }
        web_cache().lock().unwrap().set(&page_key, "(empty page)", PAGE_TTL_MS);
        Ok("(empty page)".to_string())
    } else {
        web_cache().lock().unwrap().set(&page_key, &truncated, PAGE_TTL_MS);
        Ok(truncated)
    }
}

/// `web_fetch` 的**信号探针**：抓同一个 URL，但把 `finalUrl` / `contentType` /
/// `hijackSignal` 一并回传，供 JS 侧的 `detectHijack` 双保险使用——它拿到的纯文本
/// 已经丢掉了 meta refresh 与 title，只能看残留特征。
///
/// 为什么是新增命令而不是改 `web_fetch` 的返回类型：`TauriToolAdapter` 把结果
/// `as Promise<string>` 直接塞进 `ToolResult.result`，改成对象会静默改变交给模型的
/// 形状，而那个文件正由另一个 worker 改动。既有命令的签名一个都没动，兼容性零风险；
/// 想用这两个信号的调用方自己切到这个命令。
///
/// 这是探针不是替代品：只走 direct 一层，不跑 Jina / Wayback / Firecrawl 兜底，也
/// 不写页面缓存。判出劫持时返回 `hijackSignal` 且 `text` 为空——被劫持的正文绝不
/// 从这里流出去。
#[tauri::command]
async fn web_fetch_probe(
    _workspace: String,
    url: String,
    max_chars: Option<usize>,
    proxy_url: Option<String>,
) -> Result<serde_json::Value, String> {
    let max = max_chars.unwrap_or(20000).min(50000);
    let fetched = fetch_page_with_follow(&url, proxy_url.as_deref()).await?;
    let usable = fetched.hijack.is_none()
        && fetched.ok
        && is_textual_content_type(&fetched.content_type);
    let text = if usable {
        truncate_text(&strip_html_full(&fetched.body), max)
    } else {
        String::new()
    };
    Ok(serde_json::json!({
        "url": url,
        "finalUrl": fetched.final_url,
        "contentType": fetched.content_type,
        "statusOk": fetched.ok,
        "hijackSignal": fetched.hijack.map(|h| h.signal),
        "text": text,
    }))
}

/// True when a Content-Type header is a text-like payload web_fetch can read.
/// Accepts text/* and common text-bearing application subtypes (JSON, XML,
/// JavaScript, SVG, RSS/Atom, form data); a missing/empty header is treated as
/// text so the fetch still works on servers that omit it. Rejects only clearly
/// binary payloads (images, audio/video, fonts, archives, PDF, octet-stream).
fn is_textual_content_type(content_type: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    let main = ct.split(';').next().unwrap_or("").trim();
    if main.is_empty() {
        return true;
    }
    if main.starts_with("text/") {
        return true;
    }
    if main.ends_with("+json") || main.ends_with("+xml") {
        return true;
    }
    matches!(
        main,
        "application/json"
            | "application/xml"
            | "application/xhtml+xml"
            | "application/javascript"
            | "application/x-javascript"
            | "application/x-www-form-urlencoded"
            | "application/svg+xml"
            | "application/rss+xml"
            | "application/atom+xml"
    )
}

fn strip_html_full(html: &str) -> String {
    // Remove scripts and styles
    let mut s = String::new();
    let mut in_skip = false;
    let mut skip_tag = String::new();
    let mut i = 0;
    let chars: Vec<char> = html.chars().collect();

    while i < chars.len() {
        // Case-insensitive open-tag detection (<SCRIPT>/<Style> count too),
        // mirroring the Node stripHtml regexes' /gi flag. Both script and
        // style are ASCII, so eq_ignore_ascii_case is safe. The tag-name
        // boundary (next char is '>', whitespace, or EOF) rejects tags like
        // <scripture> that merely START with "script" — matching the Node
        // side, which only enters skip mode for a real <script …> opening.
        if i + 6 < chars.len()
            && chars[i..i + 7]
                .iter()
                .collect::<String>()
                .eq_ignore_ascii_case("<script")
            && matches!(
                chars.get(i + 7).copied(),
                None | Some('>') | Some(' ') | Some('\t') | Some('\n') | Some('\r')
            )
        {
            in_skip = true;
            skip_tag = "script".to_string();
        } else if i + 5 < chars.len()
            && chars[i..i + 6]
                .iter()
                .collect::<String>()
                .eq_ignore_ascii_case("<style")
            && matches!(
                chars.get(i + 6).copied(),
                None | Some('>') | Some(' ') | Some('\t') | Some('\n') | Some('\r')
            )
        {
            in_skip = true;
            skip_tag = "style".to_string();
        }

        if in_skip {
            let close_tag = format!("</{}>", skip_tag);
            if i + close_tag.len() <= chars.len()
                && chars[i..i + close_tag.len()]
                    .iter()
                    .collect::<String>()
                    .eq_ignore_ascii_case(&close_tag)
            {
                in_skip = false;
                skip_tag.clear();
                i += close_tag.len();
                continue;
            }
            i += 1;
            continue;
        }

        s.push(chars[i]);
        i += 1;
    }

    // Now strip all HTML tags
    let mut result = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        if c == '<' {
            in_tag = true;
            // Add newlines for block-level breaks
            result.push('\n');
        } else if c == '>' {
            in_tag = false;
        } else if !in_tag {
            result.push(c);
        }
    }

    // Collapse whitespace
    let lines: Vec<&str> = result
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    html_decode(&lines.join("\n"))
}

// Mirrors the Node web_fetch text extractor (NodeToolAdapter.ts stripHtml) —
// both must produce IDENTICAL results on the common core: tag stripping,
// script/style removal, <br> and block tags as line breaks, whitespace
// collapsed to trimmed non-empty lines. KNOWN INTENTIONAL DIVERGENCES (each
// side pinned in the tests below, do NOT "unify" blindly):
// 1. Entities — this side html-decodes (&amp; → &); the Node side keeps raw
//    entities because its stripHtml feeds the DDG/Bing parsers which decode
//    AFTER stripping.
// 2. Tag boundaries — this side inserts a line break at EVERY tag boundary
//    ("Hello\nworld", "A\nB" for table cells); the Node side only breaks on
//    <br> and the block closers </p>, </div>, </h1-6>, </li>, </tr>, </section>,
//    </article>, removing every other tag (inline <b>/<span>, <td>/<th> cells,
//    attribute-bearing <br class="…">) without a break ("Hello world", "AB").
#[cfg(test)]
mod web_fetch_tests {
    use super::*;

    // ── Common core: identical fixtures + identical assertions on both sides ──

    #[test]
    fn passes_plain_text_through() {
        assert_eq!(strip_html_full("Hello world"), "Hello world");
    }

    #[test]
    fn strips_tags_and_collapses_block_layout_to_lines() {
        assert_eq!(
            strip_html_full("<h1>Title</h1><p>Hello world</p>"),
            "Title\nHello world"
        );
    }

    #[test]
    fn turns_paragraphs_into_separate_lines() {
        let html = "<div><p>First paragraph.</p><p>Second paragraph.</p></div>";
        assert_eq!(strip_html_full(html), "First paragraph.\nSecond paragraph.");
    }

    #[test]
    fn treats_br_as_a_line_break() {
        assert_eq!(strip_html_full("a<br>b"), "a\nb");
    }

    #[test]
    fn drops_script_and_style_blocks_entirely() {
        let html = "<script>var x = 1;</script><style>.c { color: red }</style><p>Clean</p>";
        assert_eq!(strip_html_full(html), "Clean");
    }

    #[test]
    fn strips_uppercase_and_mixed_case_script_style() {
        // Case-insensitive like the Node regexes (/gi) — <SCRIPT>/<ScRiPt>
        // and </STYLE> are stripped too, not kept as text.
        assert_eq!(strip_html_full("<SCRIPT>var x=1;</SCRIPT><p>Ok</p>"), "Ok");
        assert_eq!(
            strip_html_full(
                "<ScRiPt type=\"text/javascript\">var y=2;</ScRiPt><Style>.a{}</Style><p>Hi</p>"
            ),
            "Hi"
        );
    }

    #[test]
    fn treats_script_like_tags_as_plain_tags() {
        // <scripture> only STARTS with "script" — the tag-name boundary check
        // keeps it out of skip mode, so it is stripped like any other tag
        // (matching the Node side; without the check this would swallow to
        // EOF and drop the whole page).
        assert_eq!(strip_html_full("<scripture>foo</scripture>"), "foo");
    }

    #[test]
    fn collapses_indentation_but_keeps_inner_spacing() {
        let html = "<div>\n  <p>  Indented  text  </p>\n</div>";
        assert_eq!(strip_html_full(html), "Indented  text");
    }

    // ── Documented divergences (each side pinned; see module header) ──

    #[test]
    fn decodes_html_entities() {
        // Node stripHtml keeps &amp; raw — intentional (see header). The Node
        // web_fetch pipeline (extractReadableText) decodes AFTER trim, same
        // as here.
        assert_eq!(strip_html_full("<p>Tom &amp; Jerry</p>"), "Tom & Jerry");
    }

    #[test]
    fn decodes_nbsp_after_trim_keeping_trailing_space() {
        // Locks the trim-then-decode ordering: &nbsp; is literal text at trim
        // time, so it survives to decode and becomes a trailing space. The
        // Node extractReadableText mirrors this (same "a " result).
        assert_eq!(strip_html_full("<p>a&nbsp;</p>"), "a ");
    }

    #[test]
    fn splits_at_inline_tag_boundaries() {
        // Node stripHtml keeps inline content on one line — intentional (see header).
        assert_eq!(strip_html_full("<p>Hello <b>world</b></p>"), "Hello\nworld");
    }

    #[test]
    fn splits_table_cells_into_separate_lines() {
        // Node stripHtml merges <td> cells ("AB\nC") — <td>/<th> are outside
        // its block list; only </tr> separates rows there. Intentional (see
        // module header).
        let html = "<table><tr><td>A</td><td>B</td></tr><tr><td>C</td></tr></table>";
        assert_eq!(strip_html_full(html), "A\nB\nC");
    }

    #[test]
    fn splits_at_attribute_bearing_br() {
        // Node stripHtml only matches bare/self-closed <br> ("ab" for
        // <br class="…">); this side breaks at every tag. Intentional (see
        // module header).
        assert_eq!(strip_html_full("a<br class=\"x\">b"), "a\nb");
    }
}

#[cfg(test)]
mod net_hijack_tests {
    use super::*;

    fn probe<'a>(request: &'a str, final_url: &'a str, ct: &'a str, body: &'a str) -> HijackProbe<'a> {
        HijackProbe {
            request_url: request,
            final_url,
            content_type: ct,
            body,
        }
    }

    fn verdict<'a>(p: &HijackProbe) -> Option<&'static str> {
        detect_response_hijack(p).map(|v| v.signal)
    }

    const SHORT_HTML: &str = "<html><body><div>请下载我们的APP</div></body></html>";
    const LONG_HTML: &str = "<html><body><p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.</p></body></html>";

    // ── 可注册域计算 ──

    #[test]
    fn registrable_domain_handles_multi_level_suffixes() {
        assert_eq!(registrable_domain("github.com"), "github.com");
        assert_eq!(registrable_domain("api.github.com"), "github.com");
        assert_eq!(registrable_domain("www.example.co.uk"), "example.co.uk");
        assert_eq!(registrable_domain("example.co.uk"), "example.co.uk");
        assert_eq!(registrable_domain("deep.sub.example.co.uk"), "example.co.uk");
        assert_eq!(registrable_domain("bucket.s3.amazonaws.com"), "bucket.s3.amazonaws.com");
        // host 本身就是一条公共后缀时没有「之上的一级」，它自己就是可注册域。
        assert_eq!(registrable_domain("s3.amazonaws.com"), "s3.amazonaws.com");
        assert_eq!(registrable_domain("user.github.io"), "user.github.io");
    }

    #[test]
    fn same_site_covers_subdomains_and_refuses_ip_literals() {
        assert!(same_registrable_site("github.com", "api.github.com"));
        assert!(same_registrable_site("example.co.uk", "api.example.co.uk"));
        assert!(!same_registrable_site("example.co.uk", "evil.co.uk"));
        assert!(!same_registrable_site("github.com", "example.com"));
        assert!(!same_registrable_site("github.com", "github.com.evil.net"));
        // 拿不到域语义时视为同站：宁可不判，也不把内网/CDN 直连误杀。
        assert!(same_registrable_site("192.168.1.1", "10.0.0.1"));
        assert!(same_registrable_site("", "github.com"));
    }

    #[test]
    fn url_host_strips_userinfo_port_case_and_trailing_dot() {
        assert_eq!(url_host("https://user:pw@GitHub.COM:443/a?b#c").as_deref(), Some("github.com"));
        assert_eq!(url_host("http://example.com./").as_deref(), Some("example.com"));
        assert_eq!(url_host("https://[::1]:8080/x").as_deref(), Some("[::1]"));
        assert_eq!(url_host("mailto:a@b.com"), None);
        assert_eq!(url_host("not a url"), None);
    }

    // ── 判定规则：必须多信号叠加 ──

    #[test]
    fn same_registrable_domain_hop_is_not_hijack() {
        // github.com → api.github.com：站点自己的子域，正文短也不判。
        assert_eq!(verdict(&probe("https://github.com/a", "https://api.github.com/a", "text/html; charset=utf-8", SHORT_HTML)), None);
        // 多级公共后缀下的子域同理。
        assert_eq!(verdict(&probe("https://example.co.uk/a", "https://api.example.co.uk/a", "text/html", SHORT_HTML)), None);
    }

    #[test]
    fn cross_registrable_domain_with_short_html_is_hijack() {
        assert_eq!(
            verdict(&probe("https://github.com/a", "https://ad.example.net/promo", "text/html", SHORT_HTML)),
            Some("cross-domain-short-html")
        );
    }

    #[test]
    fn cross_registrable_domain_with_real_content_is_left_alone() {
        // 防误判的核心用例：短链展开、SSO、跨站合并都会让 final_url 换域，但
        // 正常内容页的正文长度不会过阈值，单凭 A 信号绝不能定罪。
        assert_eq!(
            verdict(&probe("https://github.com/a", "https://blog.example.net/post", "text/html", LONG_HTML)),
            None
        );
    }

    #[test]
    fn suffix_splicing_phishing_is_hijack() {
        // github.com.evil.net 的可注册域是 evil.net，不是 github.com——按最后两段
        // 切和按整串比较都容易在这里放过。
        assert_eq!(
            verdict(&probe("https://github.com/a", "https://github.com.evil.net/login", "text/html", SHORT_HTML)),
            Some("cross-domain-short-html")
        );
        // 同一条多级后缀规则也让 co.uk 这类后缀钓鱼成立：按最后两段切会把
        // github.co.uk 与 evil.co.uk 都算成 co.uk，从而漏判。
        assert_eq!(
            verdict(&probe("https://github.co.uk/a", "https://evil.co.uk/a", "text/html", SHORT_HTML)),
            Some("cross-domain-short-html")
        );
        // 但真正的子域（evil.github.co.uk 是 github.co.uk 的子域）仍按同站放过。
        assert_eq!(
            verdict(&probe("https://github.co.uk/a", "https://evil.github.co.uk/a", "text/html", SHORT_HTML)),
            None
        );
    }

    #[test]
    fn short_non_html_response_is_not_hijack() {
        assert_eq!(
            verdict(&probe("https://api.github.com/x", "https://api.github.com/x", "application/json", r#"{"ok":true}"#)),
            None
        );
        assert_eq!(
            verdict(&probe("https://api.github.com/x", "https://api.github.com/x", "text/plain", "404 not found")),
            None
        );
        // 挡板文案出现在非 html 载荷里也不采信：C 信号要求 html。
        assert_eq!(
            verdict(&probe("https://api.github.com/x", "https://api.github.com/x", "text/plain", "<title>403 Forbidden</title>")),
            None
        );
    }

    #[test]
    fn same_domain_blockpage_fingerprint_is_hijack() {
        // Cloudflare 人机墙不换域，只靠 C && B 抓。
        let cf = "<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing</body></html>";
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://example.com/a", "text/html", cf)),
            Some("blockpage-fingerprint")
        );
        let nginx = "<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1><p>nginx</p></body></html>";
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://example.com/a", "text/html", nginx)),
            Some("blockpage-fingerprint")
        );
        let cn = "<html><body>您访问的页面因违规被屏蔽。该页面暂时无法访问。</body></html>";
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://example.com/a", "text/html", cn)),
            Some("blockpage-fingerprint")
        );
    }

    #[test]
    fn fingerprint_without_empty_body_is_left_alone() {
        // 正常文章里引用一句挡板文案不是被劫持——C 必须配 B。
        let article = format!("<html><body><p>{}</p><p>Just a moment...</p></body></html>", "正文内容".repeat(100));
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://example.com/a", "text/html", &article)),
            None
        );
    }

    #[test]
    fn immediate_offsite_redirect_needs_a_cross_domain_response() {
        // 这组夹具都用长正文，好把 D 从 A && B 那条臂里单独拎出来测。
        fn long_body(head: &str) -> String {
            format!(
                "<html><head>{}</head><body><p>{}</p></body></html>",
                head,
                "这是一段足够长的正常正文，用来把可见正文长度顶到阈值以上。"
                    .repeat(20)
            )
        }
        // A && D：应答已经在别的域，且文档自己要求 0 秒跳走。
        let meta = long_body(
            r#"<meta http-equiv="refresh" content="0; url=https://ad.example.net/y">"#,
        );
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://ad.example.net/x", "text/html", &meta)),
            Some("cross-domain-immediate-redirect")
        );
        // 同站的 0 秒跳转是站点自己的事。
        let same_site = long_body(
            r#"<meta http-equiv="refresh" content="0; url=https://www.example.com/b">"#,
        );
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://example.com/a", "text/html", &same_site)),
            None
        );
        // 延迟够长的「我们搬家了」页不算立即跳转。
        let slow = long_body(r#"<meta http-equiv="refresh" content="30; url=https://ad.example.net/y">"#);
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://ad.example.net/x", "text/html", &slow)),
            None
        );
        // 头部脚本里的 location 赋值同 D。
        let js = long_body(r#"<script>window.location.href="https://ad.example.net/y";</script>"#);
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://ad.example.net/x", "text/html", &js)),
            Some("cross-domain-immediate-redirect")
        );
        // 相对跳转必然同站，不参与判定。
        let relative = long_body(r#"<meta http-equiv="refresh" content="0; url=/real">"#);
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://ad.example.net/x", "text/html", &relative)),
            None
        );
        // 正文中间（头部窗口之外）的站外跳转不算「立即」。
        let deep_js = format!(
            "<html><head><title>t</title></head><body><p>{}</p><script>window.location=\"https://ad.example.net/y\"</script></body></html>",
            "占位正文。".repeat(2000)
        );
        assert_eq!(
            verdict(&probe("https://example.com/a", "https://ad.example.net/x", "text/html", &deep_js)),
            None
        );
    }

    #[test]
    fn visible_text_len_matches_what_the_model_would_see() {
        // script/style 不算可见正文，否则一个塞满 JS 的挡板页会被当成「有内容」。
        let js_only = "<html><script>var a=1;</script><style>.x{}</style><body> </body></html>";
        assert!(visible_text_len(js_only) < HIJACK_VISIBLE_TEXT_MAX_CHARS);
        assert!(visible_text_len(LONG_HTML) >= HIJACK_VISIBLE_TEXT_MAX_CHARS);
    }

    #[test]
    fn hijack_error_message_is_classified_as_a_network_failure() {
        // 上层 netGuard 的 isNetworkError / classifyFailure 靠这个 token 把失败归到
        // network 类，才会触发兜底路由重试并 recordNetOutcome(route, false)。
        // 改文案时这条测试会红。
        let p = probe("https://github.com/a", "https://ad.example.net/x", "text/html", SHORT_HTML);
        let msg = detect_response_hijack(&p).unwrap().error_message(&p);
        assert!(msg.contains("network") || msg.contains("Network"), "{}", msg);
        assert!(msg.contains("cross-domain-short-html"), "{}", msg);
        assert!(msg.contains("https://ad.example.net/x"), "{}", msg);
    }

    #[test]
    fn meta_refresh_keeps_past_a_delay_only_refresh_tag() {
        // 老实现用 `?` 直接从函数返回：前面一个没有 url= 的 refresh 标签会把后面
        // 真正的跳转目标一起吃掉。
        let html = r#"<meta http-equiv="refresh" content="5"><meta http-equiv="refresh" content="0; url=https://a.com/x">"#;
        assert_eq!(extract_meta_refresh(html), Some((0, "https://a.com/x".to_string())));
        assert_eq!(extract_meta_refresh_url(html).as_deref(), Some("https://a.com/x"));
        assert_eq!(meta_refresh_delay_secs("12; url=/x"), 12);
        assert_eq!(meta_refresh_delay_secs("; url=/x"), 0);
        assert_eq!(extract_meta_refresh(r#"<meta http-equiv="refresh" content="5">"#), None);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Replace Files (batch string replacement)
// ═══════════════════════════════════════════════════════════════════════════════

#[tauri::command]
async fn replace_files(
    workspace: String,
    files: Vec<String>,
    old_string: String,
    new_string: String,
    allow_multiple: Option<bool>,
) -> Result<String, String> {
    run_blocking(move || replace_files_impl(&workspace, files, &old_string, &new_string, allow_multiple)).await
}

fn replace_files_impl(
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
fn application_tmp_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("workspace")
}

fn safe_session_component(session_id: &str) -> String {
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
fn get_tmp_workspace(session_id: String) -> Result<String, String> {
    if session_id.trim().is_empty() {
        return Err("session id is required".to_string());
    }
    let workspace = application_tmp_dir().join(safe_session_component(&session_id));
    fs::create_dir_all(&workspace).map_err(|e| format!("create tmp workspace: {}", e))?;
    Ok(workspace.to_string_lossy().to_string())
}

/// Reduce a paste-provided filename to its final path component so a name can
/// never escape the session tmp dir (`../../evil.txt` → `evil.txt`).
fn sanitize_paste_name(name: &str) -> String {
    std::path::Path::new(name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "pasted.txt".to_string())
}

/// Write a large pasted snippet into the session's tmp workspace and return
/// the absolute path. Split out for unit testing (a Tauri command can't be
/// constructed inside a plain test).
fn write_paste_file(dir: &std::path::Path, name: &str, content: &str) -> Result<String, String> {
    write_paste_bytes(dir, name, content.as_bytes())
}

/// Write raw pasted bytes (image payloads) into the session's tmp workspace.
fn write_paste_bytes(dir: &std::path::Path, name: &str, bytes: &[u8]) -> Result<String, String> {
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

const OBSERVATION_ROTATE_BYTES: u64 = 64 * 1024 * 1024;
const OBSERVATION_KEEP_RECORDS: usize = 50_000;

fn observations_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("observations")
}

fn append_observation_to(dir: &std::path::Path, record_json: &str, rotate_bytes: u64, keep_records: usize) -> Result<(), String> {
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
async fn append_observation(record_json: String) -> Result<(), String> {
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
const OBSERVATION_DUMP_TAIL_BYTES: u64 = 16 * 1024 * 1024;

/// E4.2 — the evolution dashboard's read side. Returns the TAIL of the log so a
/// long-lived install never ships a 64MB string across the IPC boundary; the
/// caller sees how much was actually read in `readBytes` / `truncated` and can
/// say so in the UI instead of silently under-reporting.
#[derive(Serialize)]
struct ObservationDump {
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
fn read_observation_tail(dir: &std::path::Path, tail_bytes: u64) -> Result<ObservationDump, String> {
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
async fn read_observations(tail_bytes: Option<u64>) -> Result<ObservationDump, String> {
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
fn decode_paste_image(data_base64: &str) -> Result<Vec<u8>, String> {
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
fn paste_save_dir(session_id: &str, workspace_dir: Option<&str>) -> PathBuf {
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
async fn save_paste_file(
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
async fn save_paste_image(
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

fn attachments_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("attachments")
}

// Upload limits: only text / images / document files may be imported (a
// binary archive or executable is useless to the agent and only bloats the
// session tmp dir). Per-file caps bound the IPC payload + tmp usage.
const DROPPED_FILE_MAX_BYTES: u64 = 10 * 1024 * 1024;
const DROPPED_IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;
const DROPPED_TEXT_PREVIEW_BYTES: usize = 2 * 1024 * 1024;

fn dropped_file_mime(name: &str, bytes: &[u8]) -> String {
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

fn dropped_file_kind(mime: &str) -> &'static str {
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

fn unique_tmp_file(dir: &std::path::Path, name: &str, attempt: u32) -> PathBuf {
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

fn import_dropped_file_inner(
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
async fn import_dropped_file(
    session_id: String,
    source_path: String,
) -> Result<serde_json::Value, String> {
    run_blocking(move || import_dropped_file_impl(session_id, source_path)).await
}

fn import_dropped_file_impl(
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

const PASTE_PREFIXES: &[&str] = &["pasted-", "dropped-", "pure-"];

struct PasteFileInfo {
    path: std::path::PathBuf,
    size: u64,
    modified: std::time::SystemTime,
}

/// Non-recursive scan of `dir` for `pasted-*` FILES (dirs with the prefix are
/// ignored). Split out for unit testing.
fn scan_paste_files_in(dir: &std::path::Path) -> Vec<PasteFileInfo> {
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
fn scan_all_paste_files(tmp: &std::path::Path) -> Vec<PasteFileInfo> {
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
fn older_than(modified: std::time::SystemTime, now: std::time::SystemTime, days: u64) -> bool {
    let cutoff = days.saturating_mul(24 * 60 * 60);
    now.duration_since(modified)
        .map(|d| d.as_secs() >= cutoff)
        .unwrap_or(false)
}

/// Delete paste files older than `days` days, then remove session dirs that
/// became empty. Returns `(deleted_count, freed_bytes)`. Split out for tests.
fn cleanup_paste_files_in(dir: &std::path::Path, days: u64) -> Result<(u64, u64), String> {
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
async fn tmp_paste_usage() -> Result<serde_json::Value, String> {
    run_blocking(|| {
        let files = scan_all_paste_files(&application_tmp_dir());
        let bytes: u64 = files.iter().map(|f| f.size).sum();
        Ok(serde_json::json!({ "files": files.len(), "bytes": bytes }))
    })
    .await
}

/// Settings → General: delete paste files older than `days` days.
#[tauri::command]
async fn cleanup_tmp_pastes(days: u64) -> Result<serde_json::Value, String> {
    run_blocking(move || {
        let days = days.clamp(1, 365);
        let (deleted, freed_bytes) = cleanup_paste_files_in(&application_tmp_dir(), days)?;
        Ok(serde_json::json!({ "deleted": deleted, "freedBytes": freed_bytes }))
    })
    .await
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Secret Management (file-based, ~/.pure/secrets.json, 0600 permissions)
// ═══════════════════════════════════════════════════════════════════════════════

fn secrets_path() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("secrets.json")
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Gateway lifecycle (Settings → Gateway)
//  管的是独立的 `pure gateway` 守护进程（channels 宿主），与 WebView 里的
//  agent 会话完全无关——这里的启停绝不触碰本地对话/任务能力。
//  事实源是 ~/.pure/channels/gateway.lock（channels 层写的 pid+startedAt+channels），
//  连通性探测打 gateway 的 webchat HTTP 端口。
// ═══════════════════════════════════════════════════════════════════════════════

fn gateway_lock_path() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("channels").join("gateway.lock")
}

#[derive(Deserialize, Clone)]
struct GatewayLockInfo {
    pid: i64,
    #[serde(default)]
    started_at: i64,
    #[serde(default)]
    channels: Vec<String>,
}

fn read_gateway_lock() -> Option<GatewayLockInfo> {
    let raw = fs::read_to_string(gateway_lock_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn gateway_pid_alive(pid: i64) -> bool {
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
async fn gateway_http_ok(port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(1500))
        .no_proxy()
        .build()
        .unwrap_or_default();
    matches!(client.get(&url).send().await, Ok(resp) if resp.status().is_success() || resp.status().as_u16() == 400)
}

#[derive(serde::Serialize)]
struct GatewayStatus {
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

fn read_gateway_host() -> String {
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

fn read_gateway_port() -> u16 {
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
async fn gateway_status() -> Result<GatewayStatus, String> {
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
fn gateway_cli_candidates(exe: &Path) -> Vec<PathBuf> {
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
fn find_bun_binary() -> Option<String> {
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
async fn spawn_and_confirm(cmd: &mut TokioCommand) -> Result<GatewayStatus, String> {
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
async fn start_bun_bootstrap(bun: &str, log_file: &fs::File) -> Result<GatewayStatus, String> {
    let port = read_gateway_port();
    let host = read_gateway_host();
    let script = format!(r#"// Auto-generated by pure gateway_start — do not edit.
const PORT = {port};
const HOST = "{host}";
const server = Bun.serve({{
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
fn no_window(cmd: &mut TokioCommand) -> &mut TokioCommand {
    // 模块顶部已经 `use std::os::windows::process::CommandExt as _`，这里不再
    // 重复导入（重复那行只会多一个 unused-import warning）。
    cmd.creation_flags(0x08000000);
    cmd
}
#[cfg(not(windows))]
fn no_window(cmd: &mut TokioCommand) -> &mut TokioCommand {
    cmd
}

#[tauri::command]
async fn gateway_start() -> Result<GatewayStatus, String> {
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
async fn gateway_stop() -> Result<GatewayStatus, String> {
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
struct GatewayDependency {
    name: String,
    installed: bool,
    version: String,
    install_hint: String,
}

#[tauri::command]
async fn gateway_check_deps() -> Result<Vec<GatewayDependency>, String> {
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
async fn gateway_install_bun() -> Result<String, String> {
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
fn bun_binary_path() -> String {
    let home = pure_home_dir();
    let name = if cfg!(windows) { "bun.exe" } else { "bun" };
    format!("{}/.bun/bin/{}", home, name)
}

/// 用完整路径跑 bun --version（不依赖 PATH）。
async fn bun_version_from(binary: &str) -> String {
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
fn add_to_path(dir: &Path) {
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
async fn gateway_download_cli() -> Result<String, String> {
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
fn extract_zip_first_executable(data: &[u8]) -> Result<Vec<u8>, String> {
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
async fn gateway_restart() -> Result<GatewayStatus, String> {
    // 先停（stop 内部已处理「没在跑」的场景）。
    let _ = gateway_stop().await;
    // 等端口释放（Windows TIME_WAIT 可达 30s，这里给 2s 足够——网关端口是
    // SO_REUSEADDR 的 Bun HTTP 服务）。
    tokio::time::sleep(std::time::Duration::from_millis(2000)).await;
    gateway_start().await
}

fn load_secrets() -> Result<serde_json::Value, String> {
    let path = secrets_path();
    if !path.exists() {
        return Ok(serde_json::json!({}));
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read secrets: {}", e))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse secrets: {}", e))
}

fn save_secrets(secrets: &serde_json::Value) -> Result<(), String> {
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
static SECRETS_LOCK: std::sync::OnceLock<StdMutex<()>> = std::sync::OnceLock::new();

fn secrets_lock() -> &'static StdMutex<()> {
    SECRETS_LOCK.get_or_init(|| StdMutex::new(()))
}

#[tauri::command]
async fn secret_get(key: String) -> Result<Option<String>, String> {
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
async fn secret_set(key: String, value: String) -> Result<(), String> {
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
async fn secret_delete(key: String) -> Result<(), String> {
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
async fn secret_list() -> Result<Vec<String>, String> {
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
struct ChannelVerifyOutcome {
    ok: bool,
    /// "rejected"（凭据被平台拒）| "network"（本机网络问题）。
    kind: String,
    detail: String,
}

#[tauri::command]
async fn channel_verify(platform: String, app_id: String, app_secret: String) -> Result<ChannelVerifyOutcome, String> {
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

fn config_path() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("config.json")
}

/// Read the user-editable app config. `Ok(None)` when the file is missing
/// (first run / not yet migrated) — the caller falls back to its defaults.
#[tauri::command]
fn load_config() -> Result<Option<serde_json::Value>, String> {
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
fn save_config(config: serde_json::Value) -> Result<(), String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    let json = serde_json::to_string_pretty(&config).map_err(|e| format!("serialize: {}", e))?;
    fs::write(&path, &json).map_err(|e| format!("write config: {}", e))
}

// ═══════════════════════════════════════════════════════════════════════════════
//  LLM Transport (reqwest HTTP/2 SSE → Channel)
// ═══════════════════════════════════════════════════════════════════════════════

#[derive(Deserialize)]
struct ChatStreamArgs {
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

fn proxy_matches(value: &str, patterns: &[String]) -> bool {
    let value = value.trim().to_ascii_lowercase();
    !value.is_empty() && patterns.iter().any(|pattern| {
        let pattern = pattern.trim().to_ascii_lowercase();
        !pattern.is_empty() && (pattern == value || value.contains(&pattern))
    })
}

fn llm_proxy_url(args: &ChatStreamArgs) -> Option<&str> {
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
fn llm_fallback_proxy_url(args: &ChatStreamArgs) -> Option<String> {
    if proxy_matches(&args.provider, &args.proxy_bypass_providers) {
        return None;
    }
    let spec = args.fallback_proxy_url.as_deref()?.trim().to_string();
    Some(spec)
}

/// Which route a proxy spec represents: None/"" = direct, a URL = proxy.
/// Reporting only — mirrors effective_proxy_url's empty-is-direct handling so
/// the WebView's learning records the route that ACTUALLY served the turn.
fn route_of(proxy_spec: Option<&str>) -> &'static str {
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
const TOOL_CALL_EMIT_MS: u128 = 100;

// Past this many accumulated argument bytes the preview switches to the slow
// lane: 1 emit/s (see forward_tool_call_delta).
const TOOL_CALL_EMIT_CAP_BYTES: usize = 64 * 1024;
const TOOL_CALL_EMIT_MS_SLOW: u128 = 1000;

// The preview payload cap in BOTH lanes (char-boundary-safe head cut). The
// tool row only shows name + a partial-content probe, so 8KB of head is
// plenty; the fast lane previously forwarded the FULL accumulated buffer (up
// to 64KB) ten times a second — 640KB/s of main-thread ExecuteScript volume
// during a giant-argument generation, a real contributor to the 2026-11-09
// Windows UI-thread saturation.
const TOOL_CALL_EMIT_PREVIEW_BYTES: usize = 8 * 1024;

/// Char-boundary-safe head truncation (locked by a unit test with multi-byte
/// UTF-8: a cut mid-character would corrupt the JSON string).
fn char_boundary_truncate(s: &str, cap: usize) -> &str {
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
const DELTA_FLUSH_MS: u128 = 50;
/// 活跃 delta 流计数（chat_stream 入口 +1 / RAII 出口 -1）。多窗口并发
/// 对话时转发闸按流数自适应拉长——宿主主线程是所有窗口 ExecuteScript 的
/// 串行瓶颈，转发总量必须守恒（2026-11-27 双窗口判例：两窗口各 50ms 批
/// = 40 条/秒跨进程注入，主线程饱和，save_session 排队 10s+ 超时）。
static ACTIVE_DELTA_STREAMS: AtomicUsize = AtomicUsize::new(0);
struct DeltaStreamGuard;
impl Drop for DeltaStreamGuard {
    fn drop(&mut self) {
        ACTIVE_DELTA_STREAMS.fetch_sub(1, Ordering::Relaxed);
    }
}
const DELTA_FLUSH_BYTES: usize = 16 * 1024;

/// Delta batch message shape (locked by a unit test): type is "delta" for
/// answer text (kind 1) and "reasoning" for thinking text (kind 2).
fn delta_batch_message(kind: u8, buf: &str) -> serde_json::Value {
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
const TURN_JOURNAL_MAX_BYTES: u64 = 8 * 1024 * 1024;

struct TurnJournal {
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

fn flush_delta_batch(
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
fn delta_batch_due(buf: &str, flushed_at: &Instant, time_gate_ms: u128, byte_gate: usize) -> bool {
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
fn forward_tool_call_delta(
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

const COMMAND_STREAM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

// ── execute_command 超时参数化（电脑端操作能力 P1，2026-11-08）──
// 默认 120s（对齐 CC 的 Bash 默认），模型可传 timeout_ms 放宽到 600s 上限；
// COMMAND_STREAM_TIMEOUT（30s）保留给 run_argv 等内部原语不动。
const COMMAND_TIMEOUT_DEFAULT_MS: u64 = 120_000;
const COMMAND_TIMEOUT_MAX_MS: u64 = 600_000;

fn command_timeout(timeout_ms: Option<u64>) -> std::time::Duration {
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
fn expand_home_dir(path: &str) -> String {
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
async fn process_alive(pid: i64) -> bool {
    pid > 0 && gateway_pid_alive(pid)
}

/// 停掉一个进程（task_kill 配套）。组杀（kill_process_group：unix 负 pgid /
/// windows taskkill /T /F）——background 的 wrapper 里可能带孙进程（dev
/// server），单杀 wrapper 会留孤儿。进程本来就不在时两边内部都按成功收账
/// （kill_process_group 的 ESRCH / code-128 分支）——「确保它死」语义达成。
/// 必须 async + run_blocking：taskkill 在深进程树上要等几秒，同步 command
/// 会把这几秒原样算在 UI 主线程头上（关窗口/拖窗口全部排队）。
#[tauri::command]
async fn kill_process(pid: i64) -> Result<bool, String> {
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
async fn write_temp_file(name: String, content: String) -> Result<String, String> {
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
async fn read_image_file(workspace: String, path: String) -> Result<serde_json::Value, String> {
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
const COMMAND_TERMINATION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const COMMAND_PIPE_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

// ── LLM stream cancellation (mirror of the CommandRegistry/kill_command
//    pattern: register a oneshot cancel channel under `requestId`, fire it
//    from cancel_chat_stream on Stop, and select on it in the read loop). ──

/// Register a chat_stream's cancel channel. Split out for testing. Empty ids
/// (legacy callers) skip registration — the stream still runs, uncancellable.
fn register_chat_cancel(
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
fn cancel_chat_stream_inner(registry: &ChatStreamRegistry, request_id: &str) -> bool {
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
struct ChatCancelGuard {
    registry: ChatStreamRegistry,
    key: String,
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
async fn cancel_chat_stream(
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
const LLM_REQUEST_TIMEOUT_SECS: u64 = 180;
const LLM_STREAM_IDLE_TIMEOUT_SECS: u64 = 180;

// ── Transient-failure retry (2026 provider convention) ──
// One dropped TCP connection, a brief 429, or a 5xx blip must NOT kill an
// entire agent turn. All mainstream SDKs (OpenAI / Anthropic / Gemini)
// retry transient LLM failures with bounded exponential backoff; here the
// same policy applies at the transport level for chat_stream: 2 retries on
// top of the original attempt, honoring Retry-After when the provider sends
// it. Retries happen ONLY before the response body streams — re-sending the
// POST after a failed send/status is always safe (no duplicate output).
const LLM_RETRY_MAX_ATTEMPTS: u32 = 3; // original + 2 retries
// A successful HTTP response can still fail while its SSE body is being read
// (for example, a proxy closes a chunked response after sending the headers).
// Retry only when no SSE event has reached the WebView; once output has been
// emitted, restarting would duplicate visible text or tool-call deltas.
const LLM_STREAM_RETRY_MAX_ATTEMPTS: u32 = 3; // original + 2 retries
const LLM_RETRY_BASE_MS: u64 = 800;
const LLM_RETRY_MAX_MS: u64 = 12_000;

/// Statuses worth retrying at the transport level. Deterministic client
/// errors (400/401/403/404/422) are never retried — the request itself is
/// wrong. 408/409/425 = the server asked us to slow down; 429/5xx = classic
/// transient.
fn retryable_status(code: u16) -> bool {
    code == 408 || code == 409 || code == 425 || code == 429
        || (500..=599).contains(&code)
}

/// Parse a raw `retry-after` header value (seconds; HTTP-date is rare from LLM
/// APIs). Bounded so a huge value cannot stall the turn forever.
fn parse_retry_after_secs(raw: &str) -> Option<std::time::Duration> {
    let secs: u64 = raw.trim().parse().ok()?;
    Some(std::time::Duration::from_secs(secs.min(15)))
}

/// Read `retry-after` from a response and bound it.
fn parse_retry_after(resp: &reqwest::Response) -> Option<std::time::Duration> {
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
fn should_retry_stream_failure(emitted_output: bool, attempt: u32) -> bool {
    !emitted_output && attempt < LLM_STREAM_RETRY_MAX_ATTEMPTS
}

fn sleep_backoff(attempt: u32, retry_after: Option<std::time::Duration>) -> std::time::Duration {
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
enum SseLine {
    NotData,
    Done,
    Data(serde_json::Value),
}

fn classify_sse_line(line: &str) -> SseLine {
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
fn take_sse_line(buffer: &mut Vec<u8>) -> Option<String> {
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
fn resolve_api_key(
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
fn apply_anthropic_cache_breakpoints(body: &mut serde_json::Value) {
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
fn anthropic_system_blocks(parts: &[(String, bool)]) -> Vec<serde_json::Value> {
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
fn anthropic_thinking_request_blocks(message: &serde_json::Value) -> Vec<serde_json::Value> {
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
fn anthropic_thinking_result_blocks(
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
fn anthropic_max_tokens(base: u32, budget: Option<u32>) -> u32 {
    base.max(budget.map(|b| b.saturating_add(1024)).unwrap_or(0))
}

/// src/adapter/openai/mapping.ts），而 anthropic 原生 API 只认
/// {"type":"image","source":{…}} content block——原样透传等于把非法 block
/// 直发服务端，请求 400 或图被静默丢弃。这里把 data URI
/// （data:image/png;base64,…）改写成 anthropic image block，语义对齐 TS 面
/// parseAnthropicImageSource（DeepSeekAnthropicAdapter）；其余形状（http(s)
/// 直链、畸形 data URI、非 image_url block）保持原样——宁可让服务端报错
/// 也不静默丢图。string content（无图消息）原样返回，其他角色不受影响。
fn anthropic_image_blocks(message: &serde_json::Value) -> serde_json::Value {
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
fn anthropic_tool_result(message: &serde_json::Value) -> serde_json::Value {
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
fn data_uri_to_anthropic_source(url: &str) -> Option<serde_json::Value> {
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
fn anthropic_usage_to_openai(usage: &serde_json::Value) -> serde_json::Value {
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
fn send_status(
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
fn apply_auth_headers(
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
fn without_thinking(body: &serde_json::Value) -> Option<serde_json::Value> {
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

async fn send_chat_request(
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
async fn chat_stream(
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

const IMAGE_GEN_TIMEOUT_SECS: u64 = 120;

#[derive(Deserialize)]
struct GenerateImageArgs {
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

fn image_proxy_url(args: &GenerateImageArgs) -> Option<&str> {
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
fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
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

fn sniff_image_mime(bytes: &[u8]) -> &'static str {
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
fn sniff_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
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

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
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

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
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
fn generated_image_cache_dir() -> PathBuf {
    let base = std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("generated-images")
}

fn store_generated_image(bytes: &[u8], mime: &str) -> Option<PathBuf> {
    let dir = generated_image_cache_dir();
    let path = dir.join(format!("{}.{}", &sha256_hex(bytes)[..16], generated_image_ext(mime)));
    if path.exists() {
        return Some(path);
    }
    fs::create_dir_all(&dir).ok()?;
    fs::write(&path, bytes).ok()?;
    Some(path)
}

fn generated_image_ext(mime: &str) -> &'static str {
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
async fn generate_image(args: GenerateImageArgs) -> Result<serde_json::Value, String> {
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

// ═══════════════════════════════════════════════════════════════════════════════
//  Session Persistence (~/.pure/sessions/)
// ═══════════════════════════════════════════════════════════════════════════════

#[derive(Serialize, Deserialize, Clone)]
struct SessionData {
    // 顶层 messages 不再写入（2026-11-13 性能审计 P0-3）：它与
    // snapshot.modelContext.messages 逐字节重复，11MB 会话白占 ~33% 文件/
    // IPC/fsync。只保留字段做旧档兼容（serde default 读旧档的顶层副本，
    // load_session_impl 的无 snapshot 回退仍消费它）；新档序列化时整个跳过，
    // title/message_count 直接从 snapshot 取（save_session_impl）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    messages: Vec<serde_json::Value>,
    #[serde(default)]
    snapshot: Option<serde_json::Value>,
    #[serde(rename = "updatedAt")]
    updated_at: u64,
    #[serde(rename = "messageCount")]
    message_count: usize,
    // Per-session user workspace override (empty = use the application tmp
    // workspace for this session). Serde default keeps older session.json files
    // readable until they are next saved.
    #[serde(default)]
    workspace: String,
    // 会话级模型覆盖（2026-11-06 多窗口各自选模型）：模型跟会话存档走——
    // 窗口是视图、会话是实体，重启后模型随会话回来。空串 = 未覆盖（用全局
    // config 默认）。Serde default 老档可读。
    #[serde(default)]
    model: String,
    #[serde(default)]
    provider: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct SessionMeta {
    id: String,
    title: String,
    #[serde(rename = "createdAt")]
    created_at: u64,
    #[serde(rename = "updatedAt")]
    updated_at: u64,
    #[serde(rename = "messageCount")]
    message_count: usize,
    #[serde(default)]
    workspace: String,
}

static SESSION_PERSISTENCE_LOCK: std::sync::OnceLock<StdMutex<()>> = std::sync::OnceLock::new();

fn session_persistence_lock() -> &'static StdMutex<()> {
    SESSION_PERSISTENCE_LOCK.get_or_init(|| StdMutex::new(()))
}

fn sessions_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("sessions")
}

/// 遥控桥端口发现（docs/remote-session-control-2026-11.md）：网关 start 时把
/// 实际监听端口写进 ~/.pure/channels/bridge.json，GUI 靠它连 localhost WS。
/// 没有网关在跑 / 文件损坏 → None，GUI 如实知道遥控投影不可用，不重试猜端口。
#[tauri::command]
fn bridge_port() -> Option<u64> {
    let path = PathBuf::from(pure_home_dir())
        .join(".pure")
        .join("channels")
        .join("bridge.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.get("port").and_then(|port| port.as_u64())
}

fn validate_session_id(session_id: &str) -> Result<(), String> {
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

fn load_stored_session_revision(session_id: &str) -> Result<u64, String> {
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
fn load_stored_session_model_provider(session_id: &str) -> (Option<String>, Option<String>) {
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
const SESSION_META_FILE: &str = "meta.json";

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct SessionMetaSidecar {
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    model: String,
    #[serde(default)]
    provider: String,
}

fn session_meta_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join(SESSION_META_FILE)
}

/// 读 meta sidecar。文件缺失/损坏一律 None —— 调用方回退到一次旧解析，绝不
/// 把「读不到」当成「revision 为 0」以外的任何语义。
fn read_session_meta(session_id: &str) -> Option<SessionMetaSidecar> {
    let raw = fs::read_to_string(session_meta_path(session_id)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 写 meta sidecar（tmp + rename）。刻意不 fsync：这个小文件丢了只会退化成
/// 一次旧解析，不影响任何用户可见语义。
fn write_session_meta(session_id: &str, meta: &SessionMetaSidecar) -> Result<(), String> {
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
async fn append_session_event(session_id: String, event: String) -> Result<(), String> {
    // 任务运行期每个事件行 invoke 一次，两窗口并发时频率翻倍——sync 版跑主
    // 线程，Windows 上每次开文件都过 Defender 过滤驱动，消息泵被高频小写饿
    // 死=整窗冻结（0f476c6 写系三刀的漏网命令，2026-11-06 多窗口卡死真机）。
    run_blocking(move || append_session_event_impl(&session_id, &event)).await
}

fn append_session_event_impl(session_id: &str, event: &str) -> Result<(), String> {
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
const SESSION_EVENT_TAIL_BYTES: u64 = 16 * 1024 * 1024;

#[tauri::command]
async fn read_session_events(session_id: String, tail_bytes: Option<u64>) -> Result<String, String> {
    // 16MB 尾读不该发生在主线程（NTFS 读 + Defender 全文扫描一次几百 ms，
    // 读期间整窗无响应）——与 append 同批挪进阻塞池。
    run_blocking(move || read_session_events_impl(&session_id, tail_bytes)).await
}

fn read_session_events_impl(session_id: &str, tail_bytes: Option<u64>) -> Result<String, String> {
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

fn workspace_override_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join("workspace.txt")
}

fn write_workspace_override(session_id: &str, workspace: &str) -> Result<(), String> {
    validate_session_id(session_id)?;
    fs::write(workspace_override_path(session_id), workspace)
        .map_err(|e| format!("write workspace: {}", e))
}

// ── 消息切片（2026-11-30，P0 续）────────────────────────────────────────────
// 旧保存链路把 snapshot.modelContext.messages 整份过 IPC：10MB 级会话每次
// stringify/clone 都落在主线程，实测单个长任务 150–330ms。消息是 append-only
// 的账本，单独落 messages.jsonl；前端只发「从哪个 offset 起的新增/重写」，
// session.json 只留元数据与有字节预算的 transcript/events。
const SESSION_MESSAGES_FILE: &str = "messages.jsonl";
const SESSION_MESSAGES_COUNT_FILE: &str = "messages.count";

fn session_messages_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join(SESSION_MESSAGES_FILE)
}

fn session_messages_count_path(session_id: &str) -> PathBuf {
    sessions_dir().join(session_id).join(SESSION_MESSAGES_COUNT_FILE)
}

/// 侧车消息条数。计数文件缺失（旧档/强杀在写计数前）时退化为数行：这条
/// 回退路径只在一次保存里付费，正常 append 是 O(1) 读一个小文件。
fn read_session_messages_count(session_id: &str) -> usize {
    if let Ok(raw) = fs::read_to_string(session_messages_count_path(session_id)) {
        if let Ok(count) = raw.trim().parse::<usize>() {
            return count;
        }
    }
    fs::read_to_string(session_messages_path(session_id))
        .map(|raw| raw.lines().filter(|line| !line.trim().is_empty()).count())
        .unwrap_or(0)
}

fn write_session_messages_count(session_id: &str, count: usize) -> Result<(), String> {
    let path = session_messages_count_path(session_id);
    let temp = path.with_extension("tmp");
    fs::write(&temp, count.to_string()).map_err(|e| format!("write messages count: {}", e))?;
    fs::rename(&temp, &path).map_err(|e| format!("replace messages count: {}", e))?;
    Ok(())
}

/// 坏行跳过而不是整份失败：强杀可能留下半行，丢一条也比打不开整个会话好。
fn read_session_messages(session_id: &str) -> Vec<serde_json::Value> {
    let Ok(raw) = fs::read_to_string(session_messages_path(session_id)) else {
        return Vec::new();
    };
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn remove_session_messages_sidecar(session_id: &str) {
    let _ = fs::remove_file(session_messages_path(session_id));
    let _ = fs::remove_file(session_messages_count_path(session_id));
}

/// 写一段消息：`reset` = 用 items 重写从 offset 起的尾巴（compaction / 尾部
/// 消息被替换），否则只在 offset 处追加。offset 必须等于当前条数——不匹配
/// 说明有另一个写者或计数损坏，前端会收到错误并回落整段重写，绝不拼接
/// 一条错位的消息账。
fn save_session_messages_sync(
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
async fn save_session_messages(
    session_id: String,
    offset: usize,
    items: Vec<serde_json::Value>,
    reset: bool,
) -> Result<usize, String> {
    run_blocking(move || save_session_messages_sync(&session_id, offset, items, reset)).await
}

#[tauri::command]
async fn save_session(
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
fn save_session_impl(
    session_id: String,
    snapshot: serde_json::Value,
    workspace: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<usize, String> {
    save_session_with_messages_impl(session_id, snapshot, workspace, model, provider, None, None)
}

fn save_session_with_messages_impl(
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
async fn load_session(session_id: String) -> Result<Option<serde_json::Value>, String> {
    run_blocking(move || load_session_impl(session_id)).await
}

fn load_session_impl(session_id: String) -> Result<Option<serde_json::Value>, String> {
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
fn load_session_workspace(session_id: &str) -> Result<String, String> {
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
async fn save_session_stats(session_id: String, stats: serde_json::Value) -> Result<(), String> {
    run_blocking(move || save_session_stats_impl(&session_id, &stats)).await
}

fn save_session_stats_impl(session_id: &str, stats: &serde_json::Value) -> Result<(), String> {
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
async fn load_session_stats(session_id: String) -> Result<Option<serde_json::Value>, String> {
    run_blocking(move || load_session_stats_impl(&session_id)).await
}

fn load_session_stats_impl(session_id: &str) -> Result<Option<serde_json::Value>, String> {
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
async fn load_all_session_stats(session_ids: Option<Vec<String>>) -> Result<serde_json::Value, String> {
    run_blocking(move || load_all_session_stats_impl(session_ids)).await
}

fn load_all_session_stats_impl(session_ids: Option<Vec<String>>) -> Result<serde_json::Value, String> {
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
async fn load_last_session() -> Result<Option<serde_json::Value>, String> {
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
async fn load_session_list() -> Result<Vec<serde_json::Value>, String> {
    run_blocking(|| load_session_list_impl()).await
}

fn load_session_list_impl() -> Result<Vec<serde_json::Value>, String> {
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
fn write_sessions_index_atomic(list: &[SessionMeta]) -> Result<(), String> {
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
fn rebuild_sessions_index_from_disk() -> Vec<SessionMeta> {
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
async fn save_session_workspace(session_id: String, workspace: String) -> Result<(), String> {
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

fn agent_activities_path(session_id: &str) -> std::path::PathBuf {
    sessions_dir().join(session_id).join("agent_activities.json")
}

#[tauri::command]
async fn save_session_agent_activities(session_id: String, activities: serde_json::Value) -> Result<(), String> {
    validate_session_id(&session_id)?;
    tokio::task::spawn_blocking(move || save_session_agent_activities_sync(&session_id, activities))
        .await
        .map_err(|e| format!("agent activities save task failed: {}", e))??;
    Ok(())
}

fn save_session_agent_activities_sync(session_id: &str, activities: serde_json::Value) -> Result<(), String> {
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
fn load_agent_activities_override(session_id: &str) -> Option<serde_json::Value> {
    let path = agent_activities_path(session_id);
    let raw = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    if value.is_array() {
        Some(value)
    } else {
        None
    }
}

fn save_session_workspace_sync(session_id: &str, workspace: &str) -> Result<(), String> {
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
async fn summarize_session_delegations(
    session_id: String,
    roles: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    run_blocking(move || summarize_session_delegations_impl(&session_id, roles)).await
}

fn summarize_session_delegations_impl(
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
fn subagent_role_names(extra: Option<Vec<String>>) -> std::collections::HashSet<String> {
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

fn parsed_messages(session: &serde_json::Value) -> Vec<serde_json::Value> {
    session
        .get("messages")
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default()
}

fn count_role_delegations(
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
fn delete_session(session_id: String) -> Result<(), String> {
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

fn remove_session_from_index(session_id: &str) -> Result<(), String> {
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
fn cleanup_session_files(session_id: &str) -> Result<(), String> {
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

fn checkpoints_dir() -> PathBuf {
    PathBuf::from(pure_home_dir()).join(".pure").join("checkpoints")
}

fn save_checkpoint_impl(session_id: String, checkpoint: serde_json::Value) -> Result<(), String> {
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
async fn save_checkpoint(session_id: String, checkpoint: serde_json::Value) -> Result<(), String> {
    run_blocking(move || save_checkpoint_impl(session_id, checkpoint)).await
}

fn load_session_checkpoints_impl(parent_session_id: String) -> Result<Vec<serde_json::Value>, String> {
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
async fn load_session_checkpoints(parent_session_id: String) -> Result<Vec<serde_json::Value>, String> {
    run_blocking(move || load_session_checkpoints_impl(parent_session_id)).await
}

fn cleanup_session_checkpoints(session_id: &str) -> Result<(), String> {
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
async fn delete_session_checkpoints(session_id: String) -> Result<(), String> {
    run_blocking(move || cleanup_session_checkpoints(&session_id)).await
}

/// A conversation the user never talked to is not a session. Older versions
/// could persist an untouched chat, leaving a "New chat" index row with zero
/// messages; the frontend no longer saves empty sessions, so this one
/// best-effort sweep at startup clears out the legacy rows (and their files).
/// Idempotent and cheap: after the first run there is nothing left to prune.
fn prune_empty_sessions() {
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
fn delete_all_sessions() -> Result<(), String> {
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

fn cleanup_all_session_files(dir: &std::path::Path, session_ids: &[String]) -> Result<(), String> {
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
fn extract_title(messages: &[serde_json::Value]) -> String {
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
fn strip_task_context(content: &str) -> &str {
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

fn update_sessions_index(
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
fn reqwest_error_detail(err: &reqwest::Error) -> String {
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
const PROXY_PROBE_URL: &str = "https://www.baidu.com/";

/// Default connectivity-test endpoints for 测试连接, in probe order. The WebView
/// sends the user-edited list (Settings → 网络代理), so this is only the
/// fallback when the passed list is empty (defensive — the UI blocks this).
const DEFAULT_PROXY_PROBES: &[&str] = &[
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
async fn test_proxy(proxy_url: String, probe_urls: Vec<String>) -> Result<String, String> {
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
struct GithubMirrorProbe {
    prefix: String,
    ok: bool,
    status: Option<u16>,
    latency_ms: u64,
    error: Option<String>,
}

#[tauri::command]
async fn github_mirror_probe(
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
struct DetectedProxy {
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
fn split_proxy_url(url: &str) -> Option<(String, String, String)> {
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
fn parse_scutil_proxy(output: &str) -> Option<(String, String, String)> {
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
fn parse_windows_proxy_server(value: &str) -> Option<(String, String, String)> {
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
fn split_host_port(addr: &str) -> (String, String) {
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
fn parse_windows_reg_query(output: &str) -> Option<(String, String, String)> {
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
fn env_proxy() -> Option<(String, String, String, String)> {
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
fn detect_macos_proxy() -> Option<(String, String, String, &'static str)> {
    let out = silent_child(std::process::Command::new("scutil"))
        .args(["--proxy"])
        .output()
        .ok()?;
    parse_scutil_proxy(&String::from_utf8_lossy(&out.stdout))
        .map(|(s, h, p)| (s, h, p, "macos"))
}

#[cfg(target_os = "windows")]
fn detect_windows_proxy() -> Option<(String, String, String, &'static str)> {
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
const LOCAL_PROXY_PORTS: &[u16] = &[7897, 7890, 7891, 7893, 1080, 10808, 10809, 8118, 8888, 3128];

/// Fallback detection for when the system proxy is off but a local proxy tool
/// is still running (Clash without "设为系统代理"). First checks which loopback
/// ports are listening (fast TCP connect), then verifies each open port really
/// forwards a request — trying HTTP then SOCKS5 — so a random service on the
/// port is never mistaken for a proxy. Returns (scheme, host, port).
async fn probe_local_proxy() -> Option<(String, String, String)> {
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
async fn detect_system_proxy() -> Result<Option<DetectedProxy>, String> {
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
async fn detect_location(proxy_url: Option<String>) -> Result<String, String> {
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
fn macos_location_status() -> String {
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
fn macos_av_media_type(kind: &str) -> Result<&'static AVMediaType, String> {
    unsafe {
        match kind {
            "camera" => AVMediaTypeVideo.ok_or_else(|| "AVMediaTypeVideo unavailable".into()),
            "microphone" => AVMediaTypeAudio.ok_or_else(|| "AVMediaTypeAudio unavailable".into()),
            other => Err(format!("unknown permission kind: {other}")),
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_av_status(media: &AVMediaType) -> String {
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
fn check_system_permission(kind: String) -> Result<String, String> {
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
fn request_system_permission(app: tauri::AppHandle, kind: String) -> Result<String, String> {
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
fn probe_extra_path_dirs() -> Vec<String> {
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
fn probe_path() -> String {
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
fn detect_runtime_versions() -> Vec<String> {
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
fn env_proxy_summary() -> String {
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
fn detect_vpn_connections() -> String {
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
async fn probe_reachability() -> String {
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
fn detect_timezone() -> String {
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
fn detect_language() -> String {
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
fn detect_encoding(locale: &str) -> String {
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
struct IpGeo {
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
static IP_GEO_CACHE: tokio::sync::OnceCell<Option<IpGeo>> = tokio::sync::OnceCell::const_new();

/// Cached wrapper around fetch_ip_geo: the first call probes the backends,
/// later calls return the cached city-level result without touching the network.
async fn detect_ip_geo() -> Option<IpGeo> {
    IP_GEO_CACHE.get_or_init(fetch_ip_geo).await.clone()
}

/// Fetch the public IP + city geolocation for sys_info. The RAW IP is
/// privacy-sensitive (sys_info text is injected into the LLM system prompt, so
/// it would be sent to the model provider), therefore only a MASKED form is
/// kept (last IPv4 octet / IPv6 hextets redacted). City/region/country/timezone
/// are the parts that matter for geographic judgment and are not sensitive at
/// city granularity.
async fn fetch_ip_geo() -> Option<IpGeo> {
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
fn mask_ip(ip: &str) -> String {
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
fn detect_current_time() -> String {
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
fn detect_os_version() -> String {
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
struct SysInfoStatic {
    lang: String,
    encoding: String,
    tz: String,
    os_version: String,
    runtimes: String,
}

#[derive(Clone)]
struct SysInfoVolatile {
    system_proxy: String,
    env_proxy: String,
    vpn: String,
    reach: String,
}

static SYS_INFO_STATIC: tokio::sync::OnceCell<SysInfoStatic> = tokio::sync::OnceCell::const_new();
static SYS_INFO_VOLATILE: tokio::sync::Mutex<Option<(std::time::Instant, SysInfoVolatile)>> =
    tokio::sync::Mutex::const_new(None);
const SYS_INFO_VOLATILE_TTL: std::time::Duration = std::time::Duration::from_secs(300);

async fn probe_sys_info_static() -> SysInfoStatic {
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

async fn cached_sys_info_static() -> SysInfoStatic {
    SYS_INFO_STATIC.get_or_init(probe_sys_info_static).await.clone()
}

/// The live probe behind the volatile cache (system/env proxy, VPN,
/// reachability) — kept separate so tests can inject a fake probe.
async fn probe_sys_info_volatile() -> SysInfoVolatile {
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
async fn cached_sys_info_volatile_impl(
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

async fn cached_sys_info_volatile() -> SysInfoVolatile {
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
fn sandbox_available() -> bool {
    sandbox::seatbelt_available()
}

#[tauri::command]
async fn sys_info(_workspace: String, location: Option<String>) -> Result<String, String> {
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

// ═══════════════════════════════════════════════════════════════════════════════
//  Open Path (clickable transcript paths → Finder / default app)
// ═══════════════════════════════════════════════════════════════════════════════/// True for the URL schemes that should be handed to the system browser or
/// mail client. Keep this allowlist narrow: `open_path` is exposed to the
/// WebView and must not become a generic URI launcher.
fn is_external_open_url(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

/// Reject unsupported URI schemes while allowing normal POSIX paths and
/// Windows drive paths (`C:\\...`).
fn has_unsupported_uri_scheme(raw: &str) -> bool {
    let Some(colon) = raw.find(':') else {
        return false;
    };
    if colon == 1
        && raw
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic())
    {
        return false;
    }
    let scheme = &raw[..colon];
    !scheme.is_empty()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

/// Open a URL, file, or directory with the OS default application. URLs are
/// handed to the default browser; directories open in the file manager and
/// files open with their default app. Absolute OS command paths are deliberate:
/// Finder-launched Tauri apps inherit a minimal PATH that may not contain
/// `/usr/bin`, so invoking `open` by name can silently fail in the packaged GUI.
#[cfg(target_os = "linux")]
fn decode_file_uri_path(value: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(value.len());
    let raw = value.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' {
            if i + 2 >= raw.len() {
                return None;
            }
            let hex = |digit: u8| -> Option<u8> {
                match digit {
                    b'0'..=b'9' => Some(digit - b'0'),
                    b'a'..=b'f' => Some(digit - b'a' + 10),
                    b'A'..=b'F' => Some(digit - b'A' + 10),
                    _ => None,
                }
            };
            bytes.push(hex(raw[i + 1])? * 16 + hex(raw[i + 2])?);
            i += 3;
        } else {
            bytes.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8(bytes).ok()
}

#[cfg(target_os = "linux")]
fn parse_linux_icon_value(value: &str) -> Option<String> {
    let value = value.trim();
    let value = value.strip_prefix("GThemedIcon:").unwrap_or(value).trim();
    let value = value.strip_prefix("GFileIcon:").unwrap_or(value).trim();
    let value = value
        .split(',')
        .next()?
        .trim()
        .trim_matches(['[', ']', '(', ')', '"']);
    if let Some(path) = value.strip_prefix("file://") {
        let path = path.strip_prefix("localhost").unwrap_or(path);
        return decode_file_uri_path(path);
    }
    (!value.is_empty()).then(|| value.to_string())
}

#[cfg(target_os = "linux")]
fn linux_theme_icon_path(name: &str) -> Option<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(home) = std::env::var("HOME") {
        roots.push(PathBuf::from(&home).join(".icons"));
        roots.push(PathBuf::from(&home).join(".local/share/icons"));
    }
    if let Ok(data_home) = std::env::var("XDG_DATA_HOME") {
        roots.push(PathBuf::from(data_home).join("icons"));
    }
    let data_dirs = std::env::var("XDG_DATA_DIRS")
        .unwrap_or_else(|_| "/usr/local/share:/usr/share".to_string());
    for root in data_dirs.split(':').filter(|root| !root.is_empty()) {
        roots.push(PathBuf::from(root).join("icons"));
    }
    roots.push(PathBuf::from("/usr/share/pixmaps"));

    let names = [name, "text-x-generic", "application-octet-stream"];
    for root in roots {
        if !root.is_dir() {
            continue;
        }
        for entry in walkdir::WalkDir::new(&root)
            .max_depth(6)
            .into_iter()
            .filter_map(Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let Some(stem) = path.file_stem().and_then(|value| value.to_str()) else {
                continue;
            };
            if !names.iter().any(|candidate| *candidate == stem) {
                continue;
            }
            if matches!(
                path.extension().and_then(|value| value.to_str()),
                Some("png" | "svg" | "svgz")
            ) {
                return Some(path.to_path_buf());
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn linux_icon_data(path: &str) -> Result<String, String> {
    let output = std::process::Command::new("gio")
        .args([
            "info",
            "--attributes=standard::icon",
            "--nofollow-symlinks",
            path,
        ])
        .output()
        .map_err(|e| format!("gio unavailable: {}", e))?;
    if !output.status.success() {
        return Err(format!(
            "gio info failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let icon_name = String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| line.strip_prefix("standard::icon:"))
        .and_then(parse_linux_icon_value)
        .ok_or_else(|| "gio did not return a file icon".to_string())?;
    let icon_path = if icon_name.starts_with('/') {
        PathBuf::from(icon_name)
    } else {
        linux_theme_icon_path(&icon_name)
            .ok_or_else(|| format!("icon theme entry not found: {}", icon_name))?
    };
    let bytes = fs::read(&icon_path).map_err(|e| format!("read icon: {}", e))?;
    let mime = match icon_path.extension().and_then(|value| value.to_str()) {
        Some("svg") | Some("svgz") => "image/svg+xml",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        _ => "image/png",
    };
    Ok(format!(
        "data:{};base64,{}",
        mime,
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[cfg(target_os = "windows")]
fn windows_icon_data(path: &str) -> Result<String, String> {
    let wide: Vec<u16> = std::ffi::OsStr::new(path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut info: SHFILEINFOW = unsafe { std::mem::zeroed() };
    let result = unsafe {
        SHGetFileInfoW(
            wide.as_ptr(),
            0,
            &mut info,
            std::mem::size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON,
        )
    };
    if result == 0 || info.hIcon.is_null() {
        return Err("SHGetFileInfoW returned no icon".to_string());
    }
    let hicon = info.hIcon;
    let mut icon_info: ICONINFO = unsafe { std::mem::zeroed() };
    if unsafe { GetIconInfo(hicon, &mut icon_info) } == 0 {
        unsafe {
            DestroyIcon(hicon);
        }
        return Err("GetIconInfo failed".to_string());
    }
    let color_bitmap = icon_info.hbmColor;
    let mask_bitmap = icon_info.hbmMask;
    if color_bitmap.is_null() {
        unsafe {
            if !mask_bitmap.is_null() {
                DeleteObject(mask_bitmap);
            }
            DestroyIcon(hicon);
        }
        return Err("GetIconInfo returned no color bitmap".to_string());
    }
    let mut bitmap: BITMAP = unsafe { std::mem::zeroed() };
    let object_size = unsafe {
        GetObjectW(
            color_bitmap,
            std::mem::size_of::<BITMAP>() as i32,
            &mut bitmap as *mut BITMAP as *mut std::ffi::c_void,
        )
    };
    let width = bitmap.bmWidth;
    let height = bitmap.bmHeight.abs();
    if object_size == 0 || width <= 0 || height <= 0 {
        unsafe {
            DeleteObject(color_bitmap);
            if !mask_bitmap.is_null() {
                DeleteObject(mask_bitmap);
            }
            DestroyIcon(hicon);
        }
        return Err("invalid Windows icon bitmap".to_string());
    }
    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    let mut bitmap_info: BITMAPINFO = unsafe { std::mem::zeroed() };
    bitmap_info.bmiHeader = BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: width,
        biHeight: -height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: 0,
        biSizeImage: 0,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0,
    };
    let hdc = unsafe { GetDC(std::ptr::null_mut()) };
    if hdc.is_null() {
        unsafe {
            DeleteObject(color_bitmap);
            if !mask_bitmap.is_null() {
                DeleteObject(mask_bitmap);
            }
            DestroyIcon(hicon);
        }
        return Err("GetDC failed".to_string());
    }
    let copied = unsafe {
        GetDIBits(
            hdc,
            color_bitmap,
            0,
            height as u32,
            pixels.as_mut_ptr() as *mut std::ffi::c_void,
            &mut bitmap_info,
            DIB_RGB_COLORS,
        )
    };
    unsafe {
        ReleaseDC(std::ptr::null_mut(), hdc);
        DeleteObject(color_bitmap);
        DestroyIcon(hicon);
    }
    if copied == 0 {
        unsafe {
            if !mask_bitmap.is_null() {
                DeleteObject(mask_bitmap);
            }
        }
        return Err("GetDIBits could not read the icon bitmap".to_string());
    }
    let mut rgba = pixels;
    let alpha_is_uniform = rgba.chunks_exact(4).all(|pixel| pixel[3] == 0)
        || rgba.chunks_exact(4).all(|pixel| pixel[3] == 0xff);
    if alpha_is_uniform && !mask_bitmap.is_null() {
        let mut mask_bitmap_info: BITMAP = unsafe { std::mem::zeroed() };
        let mask_object_size = unsafe {
            GetObjectW(
                mask_bitmap,
                std::mem::size_of::<BITMAP>() as i32,
                &mut mask_bitmap_info as *mut BITMAP as *mut std::ffi::c_void,
            )
        };
        let mask_height = mask_bitmap_info.bmHeight.abs().min(height);
        let mask_stride = ((width as usize + 31) / 32) * 4;
        if mask_object_size != 0 && mask_height > 0 {
            let mut mask_pixels = vec![0u8; mask_stride * mask_height as usize];
            let mut mask_info: BITMAPINFO = unsafe { std::mem::zeroed() };
            mask_info.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -(mask_height),
                biPlanes: 1,
                biBitCount: 1,
                biCompression: 0,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            };
            let mask_copied = unsafe {
                let mask_dc = GetDC(std::ptr::null_mut());
                if mask_dc.is_null() {
                    0
                } else {
                    let copied = GetDIBits(
                        mask_dc,
                        mask_bitmap,
                        0,
                        mask_height as u32,
                        mask_pixels.as_mut_ptr() as *mut std::ffi::c_void,
                        &mut mask_info,
                        DIB_RGB_COLORS,
                    );
                    ReleaseDC(std::ptr::null_mut(), mask_dc);
                    copied
                }
            };
            if mask_copied != 0 {
                for y in 0..height as usize {
                    for x in 0..width as usize {
                        let mask_byte = y.min(mask_height as usize - 1) * mask_stride + x / 8;
                        let transparent = (mask_pixels[mask_byte] & (0x80 >> (x % 8))) != 0;
                        rgba[(y * width as usize + x) * 4 + 3] = if transparent { 0 } else { 0xff };
                    }
                }
            }
        }
    }
    unsafe {
        if !mask_bitmap.is_null() {
            DeleteObject(mask_bitmap);
        }
    }
    for pixel in rgba.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }

    let mut png = Vec::new();
    {
        let mut encoder = Encoder::new(&mut png, width as u32, height as u32);
        encoder.set_color(ColorType::Rgba);
        encoder.set_depth(BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("PNG header: {}", e))?;
        writer
            .write_image_data(&rgba)
            .map_err(|e| format!("PNG data: {}", e))?;
    }
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    ))
}

#[tauri::command]
async fn get_file_icon(path: String) -> Result<String, String> {
    let path = path.trim().to_string();
    if path.is_empty() {
        return Err("get_file_icon: path is empty".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        let path_string = NSString::from_str(&path);
        let icon = NSWorkspace::sharedWorkspace().iconForFile(&path_string);
        let tiff = icon
            .TIFFRepresentation()
            .ok_or("icon has no TIFF representation")?;
        let bitmap = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("unable to decode icon")?;
        let properties = NSDictionary::<NSString, AnyObject>::new();
        let png = unsafe {
            bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties)
        }
        .ok_or("unable to encode icon")?;
        return Ok(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(unsafe { png.as_bytes_unchecked() })
        ));
    }
    #[cfg(target_os = "linux")]
    {
        return tokio::task::spawn_blocking(move || linux_icon_data(&path))
            .await
            .map_err(|e| format!("linux icon task failed: {}", e))?;
    }
    #[cfg(target_os = "windows")]
    {
        return windows_icon_data(&path);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        Err("native icons are unavailable on this platform".to_string())
    }
}

#[cfg(target_os = "linux")]
#[cfg(test)]
mod linux_icon_tests {
    use super::parse_linux_icon_value;
    #[test]
    fn parses_gio_icon_values() {
        assert_eq!(
            parse_linux_icon_value("GThemedIcon: [text-x-generic, text-plain]"),
            Some("text-x-generic".to_string())
        );
        assert_eq!(
            parse_linux_icon_value("GFileIcon: /usr/share/pixmaps/file.png"),
            Some("/usr/share/pixmaps/file.png".to_string())
        );
        assert_eq!(
            parse_linux_icon_value("GFileIcon: file:///tmp/file%20name.png"),
            Some("/tmp/file name.png".to_string())
        );
        assert_eq!(
            parse_linux_icon_value("GFileIcon: file://localhost/tmp/file.png"),
            Some("/tmp/file.png".to_string())
        );
    }
}

#[tauri::command]
async fn open_path(path: String) -> Result<(), String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("open_path: path is empty".to_string());
    }
    if raw.contains('\0') {
        return Err("open_path: path contains NUL".to_string());
    }
    if !is_external_open_url(raw) && has_unsupported_uri_scheme(raw) {
        return Err(format!("open_path: unsupported URI scheme: {}", raw));
    }

    let is_url = is_external_open_url(raw);

    let mut expanded = raw.to_string();
    if expanded.starts_with("~/") {
        if let Ok(home) = std::env::var("HOME") {
            expanded = format!("{}/{}", home.trim_end_matches('/'), &expanded[2..]);
        }
    }

    let target = if is_url {
        expanded
    } else {
        let p = PathBuf::from(&expanded);
        if p.exists() {
            expanded
        } else {
            p.parent()
                .filter(|pp| pp.exists())
                .map(|pp| pp.to_string_lossy().to_string())
                .unwrap_or(expanded)
        }
    };

    // Async so a slow launcher never blocks the main thread. Keep the command
    // path explicit for packaged apps launched from Finder.
    #[cfg(target_os = "macos")]
    let outcome = TokioCommand::new("/usr/bin/open")
        .arg(&target)
        .status()
        .await
        .map_err(|e| format!("open_path: {}", e))?
        .success()
        .then_some(())
        .ok_or_else(|| format!("open failed: {}", target));
    #[cfg(target_os = "linux")]
    let outcome = TokioCommand::new(linux_opener())
        .arg(&target)
        .status()
        .await
        .map_err(|e| format!("open_path: {}", e))?
        .success()
        .then_some(())
        .ok_or_else(|| format!("open failed: {}", target));
    #[cfg(target_os = "windows")]
    let outcome = shell_open(&target);

    outcome
}

/// What `reveal_path` hands the OS: the path itself when it exists, else the
/// NEAREST EXISTING ANCESTOR (walk all the way up, not one level — a stale
/// download card must still land the user in a recognizable folder instead of
/// erroring out).
fn reveal_target(raw: &str) -> Option<String> {
    let p = PathBuf::from(raw);
    if p.exists() {
        return Some(raw.to_string());
    }
    let mut cur = p.as_path();
    while let Some(parent) = cur.parent() {
        if parent.exists() {
            return Some(parent.to_string_lossy().to_string());
        }
        cur = parent;
    }
    None
}

/// What `reveal_path` did, so the download card can say「文件已不在原位置」
/// instead of silently opening a folder that reads as a bug (2026-10-11 user
/// report: the card's path was right when the file was written; the asset was
/// later cleaned up and the ancestor fallback opened a folder without it).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RevealOutcome {
    opened: String,
    /// True when the requested path itself no longer exists and the nearest
    /// surviving ancestor was opened instead.
    stale: bool,
}

/// Reveal a file in its containing folder (download card's 打开所在文件夹).
/// Unlike `open_path` (which opens the file in its default app), this always
/// lands on the FOLDER: existing file → Finder reveal + select; stale path →
/// open the nearest surviving ancestor directory and report it as `stale` so
/// the card can say so. The card passes the full file path — the old
/// string-strip-then-open-a-guessed-dir flow is gone.
#[tauri::command]
async fn reveal_path(path: String) -> Result<RevealOutcome, String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("reveal_path: path is empty".to_string());
    }
    if raw.contains('\0') {
        return Err("reveal_path: path contains NUL".to_string());
    }
    // Same expansion as open_path: `~/…` written by the model must reach the
    // real home; `$HOME…` is the downloader's own vocabulary and cards can
    // carry it, so expand it identically instead of treating it as relative.
    let mut expanded = raw.to_string();
    if let Some(rest) = expanded.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            expanded = format!("{}/{}", home.trim_end_matches('/'), rest);
        }
    } else if let Some(rest) = expanded.strip_prefix("$HOME") {
        if let Ok(home) = std::env::var("HOME") {
            expanded = format!("{home}{rest}");
        }
    }
    let stale = !std::path::Path::new(&expanded).exists();
    let target = reveal_target(&expanded)
        .ok_or_else(|| format!("reveal_path: nothing exists along {}", expanded))?;
    let is_dir = std::path::Path::new(&target).is_dir();

    // 各平台统一成「是否成功」的布尔：mac/Linux 看退出码，Windows 目录走
    // ShellExecuteW（没有退出码），文件走 explorer /select。
    #[cfg(target_os = "macos")]
    let ok = if is_dir {
        // A directory: open it (−R would select it in the grandparent instead).
        TokioCommand::new("/usr/bin/open").arg(&target).status().await
    } else {
        // A file: reveal it in its folder with selection.
        TokioCommand::new("/usr/bin/open").arg("-R").arg(&target).status().await
    }
    .map_err(|e| format!("reveal_path: {}", e))?
    .success();
    // xdg-open 没有「选中」语义：传文件会拿默认应用把它打开，那和 open_path
    // 一样，从「打开所在文件夹」的按钮点过去是错的。文件就落到它的父目录。
    #[cfg(target_os = "linux")]
    let ok = {
        let dir_target = if is_dir {
            target.clone()
        } else {
            std::path::Path::new(&target)
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| target.clone())
        };
        TokioCommand::new(linux_opener())
            .arg(&dir_target)
            .status()
            .await
            .map_err(|e| format!("reveal_path: {}", e))?
            .success()
    };
    #[cfg(target_os = "windows")]
    let ok = if is_dir {
        shell_open(&target).is_ok()
    } else {
        silent_child_tokio(TokioCommand::new("explorer"))
            .arg("/select,")
            .arg(&target)
            .status()
            .await
            .map_err(|e| format!("reveal_path: {}", e))?
            .success()
    };

    ok.then_some(RevealOutcome { opened: target.clone(), stale })
        .ok_or_else(|| format!("reveal failed: {}", target))
}

#[cfg(test)]
mod reveal_path_tests {
    use super::*;

    #[test]
    fn reveal_target_walks_up_to_nearest_existing_ancestor() {
        let base = std::env::temp_dir().join(format!("pure_reveal_{}", std::process::id()));
        let deep = base.join("a").join("b").join("gone.png");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("a").join("b")).unwrap();
        // 文件不存在：应落到最近存在的祖先（b 目录），而不是更上层
        assert_eq!(reveal_target(deep.to_str().unwrap()), Some(base.join("a").join("b").to_string_lossy().to_string()));
        // 文件存在：原样返回（Finder -R 定位选中）
        std::fs::write(&deep, b"x").unwrap();
        assert_eq!(reveal_target(deep.to_str().unwrap()), Some(deep.to_string_lossy().to_string()));
        // 目录本身：原样返回（plain open）
        assert_eq!(reveal_target(base.join("a").to_str().unwrap()), Some(base.join("a").to_string_lossy().to_string()));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    // 刀 9 验收真机判例（2026-10-12）：「做个 PPT」没选工作区，模型给的相对
    // 路径按进程 cwd 落盘（dev = src-tauri/），交付卡报「工作区根目录」而文件
    // 在没人找得到的地方。save_file_binary 必须收口到可预期的落点，并把落盘
    // 实路径返回给调用方去报。
    fn save_file_binary_impl_anchors_relative_paths_and_reports_the_real_one() {
        let base = std::env::temp_dir().join(format!("pure_sfb_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let ws = base.to_string_lossy().to_string();
        // 相对路径锚进 workspace（保相对结构），返回值就是落盘实路径
        let landed = save_file_binary_impl(
            "docs/deck.pptx".into(),
            "aGVsbG8=".into(), // "hello"
            Some(ws.clone()),
        )
        .unwrap();
        assert_eq!(landed, format!("{ws}/docs/deck.pptx"));
        assert_eq!(std::fs::read(&landed).unwrap(), b"hello");
        // 绝对路径原样落盘，返回同一路径
        let abs = base.join("直接.pptx").to_string_lossy().to_string();
        let landed2 = save_file_binary_impl(abs.clone(), "aGVsbG8=".into(), None).unwrap();
        assert_eq!(landed2, abs);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 平台本地绝对根：两个函数靠 `Path::is_absolute` 判「已展开成绝对路径」。
    /// 拿 `/ws/dir` 这种 unix 形状喂它，Windows 上没盘符就不算绝对，会再拼一层
    /// 前缀（2026-11-28 实测：`/Users/tester/Downloads//Users/tester/Documents/…`）。
    /// 这里按平台造绝对路径，行为与两条平台上的真实输入一致。
    fn native_abs(parts: &[&str]) -> String {
        if cfg!(windows) {
            format!("C:\\{}", parts.join("\\"))
        } else {
            format!("/{}", parts.join("/"))
        }
    }

    #[test]
    fn resolve_document_path_matches_the_delivery_semantics() {
        let home = native_abs(&["Users", "tester"]);
        let ws = native_abs(&["ws", "dir"]);
        // 有工作区：相对路径锚工作区，子目录结构保留
        assert_eq!(resolve_document_path("docs/deck.pptx", &ws, &home), format!("{ws}/docs/deck.pptx"));
        // 工作区尾斜杠不拼出双斜杠
        assert_eq!(resolve_document_path("a.pptx", &format!("{ws}/"), &home), format!("{ws}/a.pptx"));
        // 没工作区：落 ~/Downloads（保结构），绝不落进程 cwd
        assert_eq!(resolve_document_path("docs/deck.pptx", "", &home), format!("{home}/Downloads/docs/deck.pptx"));
        // `~/` 前缀展开到真实 home，不许落字面量 `~` 目录
        assert_eq!(resolve_document_path("~/Documents/r.docx", "", &home), format!("{home}/Documents/r.docx"));
        // `$HOME` 前缀同款
        assert_eq!(resolve_document_path("$HOME/Downloads/a.xlsx", &ws, &home), format!("{home}/Downloads/a.xlsx"));
        // 绝对路径原样（全盘可达契约）
        let abs = native_abs(&["data", "a.pptx"]);
        assert_eq!(resolve_document_path(&abs, &ws, &home), abs);
    }

    #[test]
    fn expand_download_path_never_lands_on_a_cwd_relative_literal() {
        let home = native_abs(&["Users", "tester"]);
        let ws = native_abs(&["ws", "dir"]);
        // 常规 $HOME / $PWD 展开
        assert_eq!(expand_download_path("$HOME/Downloads/a.png", "", &home), format!("{home}/Downloads/a.png"));
        assert_eq!(expand_download_path("$PWD/a.png", &ws, &home), format!("{ws}/a.png"));
        assert_eq!(expand_download_path("$PWD/a.png", &format!("{ws}/"), &home), format!("{ws}/a.png"));
        // 模型写 `~/`：展开到真实 home，不许落到字面量 `~` 目录
        assert_eq!(expand_download_path("~/Downloads/a.png", "", &home), format!("{home}/Downloads/a.png"));
        // 空 workspace + $PWD：宁可落 Downloads，也不拼出 `/a.png` 这种根路径
        assert_eq!(expand_download_path("$PWD/a.png", "", &home), format!("{home}/Downloads/a.png"));
        // 绝对路径原样通过
        let abs = native_abs(&["data", "a.png"]);
        assert_eq!(expand_download_path(&abs, &ws, &home), abs);
        // 兜底：任何剩余的非绝对 spec 都折回 ~/Downloads/<名>，
        // 报出去的路径必须就是写入的路径
        assert_eq!(expand_download_path("relative/a.png", "", &home), format!("{home}/Downloads/a.png"));
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  System notifications (roadmap 5.2)
// ═══════════════════════════════════════════════════════════════════════════════

// A tiny in-house surface instead of the notification plugin: the plugin's
// JS-side click events are unreliable inside macOS WKWebView, while
// notify-rust lets us wait for the click and emit the session id back to the
// frontend (`notification-clicked`) so one click jumps straight to the
// conversation. macOS first notification triggers the standard system
// permission prompt once; there is no pre-request flow (matching the
// friction-averse default everywhere else).
#[derive(serde::Deserialize)]
struct TurnNotification {
    title: String,
    body: String,
    session_id: String,
}

// 通知的 `show()` 在 Windows 上是同步 WinRT/COM(shell 跨进程 RPC),而同步命令
// 跑在 WebView 的 IPC 回调线程(= 主线程)上——2026-09-17 关窗提示那条判例只把
// `wait_for_action` 挪进了线程,`show()` 漏在主线程。现在两段都离开主线程:
// `show()` 走阻塞池(async 命令本身也不占主线程),`wait_for_action`(会阻塞到
// 用户点掉通知)独占一条线程——句柄在哪个线程创建就在哪里等待,跨线程 Send 问题
// 也不存在。失败既回给 JS,也落四源台账(kind:"notification_error"):
// 「没通知我」这种报障得有行可查,静默吞掉才是真丢信息。
#[tauri::command]
async fn send_turn_notification(app: tauri::AppHandle, notification: TurnNotification) -> Result<(), String> {
    let (title, body, session_id) = (notification.title, notification.body, notification.session_id);
    let shown = tokio::task::spawn_blocking(move || {
        notify_rust::Notification::new()
            .summary(&title)
            .body(&body)
            .show()
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("notification task failed: {e}"))?;
    let handle = match shown {
        Ok(handle) => handle,
        Err(e) => {
            record_notification_error(&format!("show: {e}"));
            return Err(e);
        }
    };
    // wait_for_action consumes the handle and BLOCKS the calling thread until
    // the user interacts with the notification — so it runs on a thread of
    // its own, never inside this command. The thread is the click callback's
    // lease: only a real body click ("default"; dismissal is "__closed")
    // means "take me there", and the frontend does the session switch.
    std::thread::spawn(move || {
        use tauri::Emitter;
        handle.wait_for_action(move |action| {
            if action == "default" {
                let _ = app.emit("notification-clicked", session_id.clone());
            }
        });
    });
    Ok(())
}

/// 通知失败的落账口(四源台账,source:"rust"):通知是最容易「静默失踪」的
/// 一环——用户没看到提示只会说「没通知我」,没有行可查就成了无头案。
/// 永不 panic,写入失败也静默(台账自身不得成为故障源)。
fn record_notification_error(message: &str) {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let line = serde_json::json!({
        "ts": ts,
        "source": "rust",
        "kind": "notification_error",
        "message": truncate_error_field(message),
    })
    .to_string();
    let path = format!("{}/.pure/gui_errors.log", pure_home_dir());
    append_error_log_line(&line, &path);
}

// ═══ Dock badge (2026-10-27 后台异步三小片) ═══
// 未读的后台结果数打到 macOS Dock 图标上——「派活走人」回来时有一眼可见的
// 回看抓手。徽标只是呈现，账在前端（localStorage 的 pure_unread_settles）。
// 非 macOS 没有对等语义（任务栏不挂数字），空操作。
#[tauri::command]
fn set_dock_badge(app: tauri::AppHandle, count: u32) {
    #[cfg(target_os = "macos")]
    {
        // NSApp/dockTile 只许在主线程上摸：命令线程不定，甩过去。
        let _ = app.run_on_main_thread(move || {
            use objc2_app_kit::NSApplication;
            use objc2_foundation::NSString;
            let Some(mtm) = objc2::MainThreadMarker::new() else { return };
            let dock = NSApplication::sharedApplication(mtm).dockTile();
            if count > 0 {
                dock.setBadgeLabel(Some(&NSString::from_str(&count.to_string())));
            } else {
                dock.setBadgeLabel(None);
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, count);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Tray session list (roadmap 5.3)
// ═══════════════════════════════════════════════════════════════════════════════

#[derive(Clone, serde::Deserialize)]
struct TraySessionItem {
    id: String,
    title: String,
}

// The tray icon handle lives in managed state so the menu can be rebuilt
// (set_menu) whenever the running-session set changes. The frontend owns the
// session state; Rust only renders what it is handed.
#[derive(Default)]
struct TrayHandle(StdMutex<Option<tauri::tray::TrayIcon>>);

// Mirror of the latest pushed running-session snapshot (the same pushes that
// rebuild the menu). The close handler (on_window_event below) reads it to
// decide hide-vs-quit without owning session state itself.
#[derive(Default)]
struct TraySessions(StdMutex<Vec<TraySessionItem>>);

// ═══ App Nap guard (2026-10-27 后台异步三小片) ═══
// macOS 的 App Nap 会压低 WKWebView 的定时器节流上限（auto-continue 的
// 1.2s 排程、收尾派发的 40ms 拍、流式渲染都住在 webview JS 里）——「后台继续
// 跑」就成了碰运气。只要还有会话在跑就持一份 user-initiated activity 断言
// （UserInitiatedAllowingIdleSystemSleep：只免 App Nap，不拦系统息屏），任务
// 清空即释放。非 macOS 没有 App Nap，全是空操作。
//
// 2026-12-24 复测判例：旧条件只认「窗口不可见 && 有任务」。窗口可见但被别的
// App 遮住/用户切走时 App 照样会 Nap——那一轮后台跑了 17 分钟，思考计时停在
// 11s、画面停在「正在生成…」，回合其实早已落定。App Nap 的判据本来就是
// 「非前台 + 无可见内容更新 + 无 NSProcessInfo 断言」，所以断言必须跟着任务走，
// 不能跟着窗口可见性走（NSAppSleepDisabled 不足为凭：真机多例证明 macOS 不认）。
#[cfg(target_os = "macos")]
struct NapToken(objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>);
// SAFETY：activity token 是 NSProcessInfo 颁发的透明句柄，beginActivity/
// endActivity 本身线程安全；跨线程持有只为配对释放，不借它碰任何 UI 对象。
// （tauri 的 manage 要求 Send+Sync，而 Retained<ProtocolObject> 默认两者皆无。）
#[cfg(target_os = "macos")]
unsafe impl Send for NapToken {}
#[cfg(target_os = "macos")]
unsafe impl Sync for NapToken {}
#[cfg(not(target_os = "macos"))]
type NapToken = ();

#[derive(Default)]
struct NapGuard(StdMutex<Option<NapToken>>);

fn update_nap_guard(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
        let running = app.state::<TraySessions>().0.lock().map(|s| s.len()).unwrap_or(0);
        let guard = app.state::<NapGuard>();
        let Ok(mut slot) = guard.inner().0.lock() else { return };
        if running > 0 {
            if slot.is_none() {
                let token = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                    NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                    &NSString::from_str("pure background turn"),
                );
                *slot = Some(NapToken(token));
            }
        } else if let Some(token) = slot.take() {
            unsafe { NSProcessInfo::processInfo().endActivity(&token.0) };
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

/// What a window-close press means (2026-09-17 close policy, user option A):
/// tasks running → hide to tray with a one-shot hint (5.1's async core
/// survives); idle + last window → really quit; idle + secondary window →
/// close just that window.
enum CloseDisposition {
    BackgroundAndHint,
    Quit,
    Close,
}

/// One append-only line per shutdown decision into ~/.pure/exit_audit.log
/// (epoch-ms, same clock as the session ledger). A crash leaves an .ips; a
/// clean exit leaves nothing — this is the nothing-catcher, so a "pure 闪退"
/// report can be answered by reading one file instead of unified-log
/// archaeology. Never panics, never blocks shutdown on failure.
fn audit_exit(reason: &str) {
    let line = format_audit_line(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        reason,
    );
    let path = format!("{}/.pure/exit_audit.log", pure_home_dir());
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        use std::io::Write;
        let _ = f.write_all(line.as_bytes());
    }
}

fn format_audit_line(ts_ms: u128, reason: &str) -> String {
    format!("{ts_ms} {reason}\n")
}

/// GUI 未捕获异常台账:JS 侧 window.onerror / unhandledrejection 的第一手栈
/// 只有页面内能接住——WebContent 进程活着时外面读不到它的 console,「快速
/// 甩动后按钮全死、窗口空白」这类僵尸态事故就靠这份落盘对账。批量 append,
/// 永不 panic;行内容由 TS 侧 errorLedger 序列化,Rust 不解析。
///
/// v4.6.0 起该文件扩成四源运行时错误台账(见 shared/errorLog.ts):webview
/// (本命令)/ rust(panic 钩子)/ tool(TS 执行闸口记账)/ cli(node:fs 直写),
/// 调测入口 `pure errors`。
#[tauri::command]
fn gui_error_log(entries: Vec<String>) {
    if entries.is_empty() {
        return;
    }
    let path = format!("{}/.pure/gui_errors.log", pure_home_dir());
    for line in entries {
        append_error_log_line(&line, &path);
    }
}

/// 关掉 WKWebView 的遮挡检测（2026-11-21 画面冻结判例）。macOS 上窗口被
/// 遮挡/隐藏后，WebKit 的遮挡检测会暂停渲染；恢复正常后偶发不再提交帧——
/// 进程、JS、DOM 都活着，只有屏幕停在旧帧（AX 读到的新内容比画面多）。
/// Windows 侧早已用 `CalculateNativeWinOcclusion` 关掉同类机制，这里用
/// WKWebView 的私有开关做对称处理。代价是窗口被遮挡时仍持续渲染：对一个
/// 后台长跑、用户切走再切回的编码 agent，这个取舍比回来看见冻住的画面划算。
/// 私有 selector 不存在时返回 false（老 WebKit 只是白调一次，不影响启动）。
/// 在 NSView 子树里找真正响应 `_setWindowOcclusionDetectionEnabled:` 的对象
/// （WKWebView 本体，通常被容器 NSView 包着）。深度上限防环。
#[cfg(target_os = "macos")]
unsafe fn try_set_occlusion_on_view(view: *mut objc2::runtime::AnyObject, enabled: bool) -> bool {
    unsafe fn at_depth(view: *mut objc2::runtime::AnyObject, enabled: bool, depth: usize) -> bool {
        if view.is_null() || depth > 5 {
            return false;
        }
        let sel = objc2::sel!(_setWindowOcclusionDetectionEnabled:);
        let responds: objc2::runtime::Bool = objc2::msg_send![view, respondsToSelector: sel];
        if responds.as_bool() {
            let flag = if enabled { objc2::runtime::Bool::YES } else { objc2::runtime::Bool::NO };
            let _: () = objc2::msg_send![view, _setWindowOcclusionDetectionEnabled: flag];
            return true;
        }
        let subviews: *mut objc2::runtime::AnyObject = objc2::msg_send![view, subviews];
        if subviews.is_null() {
            return false;
        }
        let count: usize = objc2::msg_send![subviews, count];
        for i in 0..count.min(64) {
            let child: *mut objc2::runtime::AnyObject = objc2::msg_send![subviews, objectAtIndex: i];
            if at_depth(child, enabled, depth + 1) {
                return true;
            }
        }
        false
    }
    unsafe { at_depth(view, enabled, 0) }
}

#[tauri::command]
fn set_webview_occlusion_detection(window: tauri::WebviewWindow, enabled: bool) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let ptr = window.ns_view().map_err(|e| e.to_string())?;
        if ptr.is_null() {
            return Ok(false);
        }
        let obj = ptr as *mut objc2::runtime::AnyObject;
        unsafe {
            let direct = try_set_occlusion_on_view(obj, enabled);
            if direct {
                return Ok(true);
            }
            // ns_view 可能是包裹层而不是 WKWebView 本体：从 NSWindow 的
            // contentView 再向下找一层。真机第一版就是这样漏掉的（selector
            // 在 ws_view 上 respondsToSelector=false，日志 applied:false）。
            let win_ptr = window.ns_window().map_err(|e| e.to_string())?;
            if win_ptr.is_null() {
                return Ok(false);
            }
            let win = win_ptr as *mut objc2::runtime::AnyObject;
            let content: *mut objc2::runtime::AnyObject = objc2::msg_send![win, contentView];
            Ok(try_set_occlusion_on_view(content, enabled))
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, enabled);
        Ok(false)
    }
}

/// 呈现冻结自愈（2026-11-26 真机判例）：WKWebView 呈现管线冻结——四进程
/// 全活全空闲、AX 可读 DOM、JS 可跑（watchdog 在落日志），但 rAF/BeginFrame
/// 不再来（frame_stall frames=0 长达 368s），画面冻在旧帧。触发面是 occlusion
/// 补丁缺位（boot 时 applied:false）时窗口被遮挡触发 render suspension 且
/// 不自动恢复。本命令对 WKWebView 的 NSView 强制重布局重绘制——把「冻结
/// 需要强杀重启」降级为「watchdog 12s 自动唤醒」。
#[tauri::command]
fn webview_frame_nudge(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let ptr = window.ns_view().map_err(|e| e.to_string())?;
        if ptr.is_null() {
            return Ok(false);
        }
        let obj = ptr as *mut objc2::runtime::AnyObject;
        unsafe {
            let _: () = objc2::msg_send![obj, setNeedsDisplay: objc2::runtime::Bool::YES];
            let _: () = objc2::msg_send![obj, setNeedsLayout];
            let _: () = objc2::msg_send![obj, layoutSubtreeIfNeeded];
        }
        Ok(true)
    }
    #[cfg(windows)]
    {
        // Windows 对称自愈（2026-11-27 双窗口挂起判例）：对窗口 HWND 做一次
        // 宽度抖动（±1px 来回）——wry 在 WM_SIZE 里 put_Bounds，WebView2 被迫
        // 重排+重合成，呈现冻结的已知强制唤醒路径。必须在主线程执行：跨线程
        // SetWindowPos 会把命令线程吊在 SendMessage 上。与 mac 的 NSView
        // setNeedsDisplay 同位，各自是自家 WebKit/WebView2 的强制重绘法。
        let win = window.clone();
        let posted = window.run_on_main_thread(move || {
            unsafe { nudge_webview_frame(&win) };
        });
        let _ = posted;
        Ok(true)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = window;
        Ok(false)
    }
}

/// Windows 专用：只投一次重绘请求，绝不动窗口几何。2026-11-29 判例：这里
/// 原来是宽度 ±1px 抖动（两次 SetWindowPos）——WebView2 已经不健康时，
/// SetWindowPos 会走进 put_Bounds 的同步应答等待，恰好把想救的主线程钉死；
/// 而抖动本身还制造一轮 WM_SIZE→前端 resize 回调，噪声大过收益。重绘请求
/// 不阻塞、不产生 resize 语义，救不活也只是白跑一次，下一轮 watchdog 会再试。
#[cfg(windows)]
unsafe fn nudge_webview_frame(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::Foundation::RECT;
    // 0.59 里两个重绘 API 都挂在 Gdi 下，不在 WindowsAndMessaging。
    use windows_sys::Win32::Graphics::Gdi::{
        InvalidateRect, RedrawWindow, RDW_ALLCHILDREN, RDW_INVALIDATE, RDW_NOERASE,
    };
    let Ok(handle) = win.hwnd() else { return };
    let hwnd = handle.0;
    let rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    // 不带 RDW_UPDATENOW：同步 WM_PAINT 等于在主线程上再等一次绘制，正是要躲的。
    InvalidateRect(hwnd, &rect, 0);
    // hrgnupdate 是 *mut HRGN:null_mut,不是 null。
    RedrawWindow(hwnd, std::ptr::null(), std::ptr::null_mut(), RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_NOERASE);
}

/// 台账轮转阈值——与 TS 侧 shared/errorLog.ts 的 ERROR_LOG_ROTATE_BYTES 同值。
/// 跨语言共享一个常量的机制成本大于收益,两侧各自实现同一数字(1MB)。
const ERROR_LOG_ROTATE_BYTES: u64 = 1_000_000;
/// 字段截断上限——与 TS 侧 ERROR_LOG_FIELD_CAP 同值(4000)。
const ERROR_LOG_FIELD_CAP_CHARS: usize = 4000;

/// 超限整文件让位给 .old(同名 .old 直接覆盖,只保一代)。失败静默——轮转
/// 永远不能阻断写入主路径。
fn rotate_error_log_if_needed_max(path: &str, max_bytes: u64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() <= max_bytes {
        return;
    }
    let old = format!("{path}.old");
    let _ = std::fs::remove_file(&old);
    let _ = std::fs::rename(path, &old);
}

/// 台账单行 append(命令与 panic 钩子共用):先轮转再追加,永不 panic。
pub(crate) fn append_error_log_line(line: &str, path: &str) {
    append_error_log_line_at(line, path, ERROR_LOG_ROTATE_BYTES);
}

/// 测试可见的参数化变体:轮转阈值注入,小阈值即可验证轮转路径。
fn append_error_log_line_at(line: &str, path: &str, max_bytes: u64) {
    rotate_error_log_if_needed_max(path, max_bytes);
    // create(true) 只建文件不建父目录;~/.pure 未建时(panic 钩子可能跑在
    // 极早期)先补建,失败则 open 自然失败,同样静默。
    if let Some(parent) = std::path::Path::new(path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // 单次 write + 进程内锁(2026-11-26 判例):旧实现 line 与换行分两次
    // write,多命令并发调 gui_error_log 时行交错,日志里出现
    // "sourcind" 这类字段名截断的损坏 JSON。行+换行拼一次 write_all,
    // append 模式下单次 syscall 原子;进程内锁再挡住不同命令线程的并发面。
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        use std::io::Write;
        static LOG_APPEND_LOCK: StdMutex<()> = StdMutex::new(());
        let _guard = LOG_APPEND_LOCK.lock();
        let mut buf = line.as_bytes().to_vec();
        buf.push(b'\n');
        let _ = f.write_all(&buf);
    }
}

/// 按字符数截断(非字节):JSON 序列化前把超长 panic 消息压到台账字段上限。
fn truncate_error_field(s: &str) -> String {
    s.chars().take(ERROR_LOG_FIELD_CAP_CHARS).collect()
}

/// 错误台账四源之一:Rust panic 落同一份 JSONL(source:"rust")。GUI 进程里
/// Rust 侧的崩溃此前只有 console/系统日志,调测时与页面错误对不上账;钩子
/// 在 setup 里进程级安装一次。台账自身永不 panic:全 best-effort,序列化
/// 失败退化成固定占位行。
fn install_panic_error_hook() {
    let path = format!("{}/.pure/gui_errors.log", pure_home_dir());
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-string panic payload".to_string());
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_default();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let line = serde_json::json!({
            "ts": ts,
            "source": "rust",
            "kind": "panic",
            "message": truncate_error_field(&message),
            "stack": truncate_error_field(&location),
        })
        .to_string();
        append_error_log_line(&line, &path);
    }));
}

fn close_disposition(running_sessions: usize, open_windows: usize) -> CloseDisposition {
    if running_sessions > 0 {
        CloseDisposition::BackgroundAndHint
    } else if open_windows <= 1 {
        CloseDisposition::Quit
    } else {
        CloseDisposition::Close
    }
}

#[cfg(test)]
mod close_disposition_tests {
    use super::*;

    #[test]
    fn hide_with_tasks_quit_when_idle_on_last_window_else_just_close() {
        assert!(matches!(close_disposition(2, 1), CloseDisposition::BackgroundAndHint));
        assert!(matches!(close_disposition(0, 1), CloseDisposition::Quit));
        assert!(matches!(close_disposition(0, 2), CloseDisposition::Close));
    }

    #[test]
    fn audit_line_is_epoch_ms_space_reason_newline() {
        assert_eq!(format_audit_line(1792296470373, "tray-quit exit(0)"), "1792296470373 tray-quit exit(0)\n");
    }
}

#[tauri::command]
fn update_tray_sessions(
    app: tauri::AppHandle,
    tray: tauri::State<'_, TrayHandle>,
    mirror: tauri::State<'_, TraySessions>,
    sessions: Vec<TraySessionItem>,
) -> Result<(), String> {
    // Refresh the close handler's mirror FIRST — a failed menu rebuild must
    // not leave a stale running count behind for the next close press.
    if let Ok(mut slot) = mirror.0.lock() {
        *slot = sessions.clone();
    }
    // 在跑任务集合变了就重算 Nap 断言：任务清空要立刻放回去，不能一直占着
    // user-initiated 名额。
    update_nap_guard(&app);
    // The menu is rebuilt WHOLESALE on every push — menu items belong to
    // their menu, so the static entries (显示 / 退出) are recreated here too
    // rather than threaded through as partial state.
    let show_item = tauri::menu::MenuItem::with_id(&app, "tray-show", "显示 pure", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit_item = tauri::menu::MenuItem::with_id(&app, "tray-quit", "退出 pure", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<tauri::Wry>>> = vec![Box::new(show_item), Box::new(quit_item)];
    if sessions.is_empty() {
        let idle = tauri::menu::MenuItem::with_id(&app, "tray-idle", "没有运行中的会话", false, None::<&str>)
            .map_err(|e| e.to_string())?;
        items.push(Box::new(idle));
    } else {
        let separator = tauri::menu::PredefinedMenuItem::separator(&app).map_err(|e| e.to_string())?;
        items.push(Box::new(separator));
        for session in sessions.iter() {
            let jump = tauri::menu::MenuItem::with_id(&app, format!("tray-open:{}", session.id), "前往", true, None::<&str>)
                .map_err(|e| e.to_string())?;
            let cancel = tauri::menu::MenuItem::with_id(&app, format!("tray-cancel:{}", session.id), "取消", true, None::<&str>)
                .map_err(|e| e.to_string())?;
            let sub = tauri::menu::Submenu::with_id_and_items(
                &app,
                format!("tray-session:{}", session.id),
                session.title.clone(),
                true,
                &[&jump, &cancel],
            )
            .map_err(|e| e.to_string())?;
            items.push(Box::new(sub));
        }
    }
    let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = items.iter().map(|item| item.as_ref()).collect();
    let menu = tauri::menu::Menu::with_items(&app, &refs).map_err(|e| e.to_string())?;
    let slot = tray.0.lock().map_err(|_| "tray state poisoned".to_string())?;
    if let Some(icon) = slot.as_ref() {
        icon.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Tauri App Entry
// ═══════════════════════════════════════════════════════════════════════════════

// Roadmap 5.1 — bring every window back on screen (tray "显示 pure", tray icon
// left click, macOS dock reopen). The close button only ever HIDES windows
// (see on_window_event below): every window is a full app instance whose
// streaming sessions, queue lanes and worktree work live in its WebView, so
// showing them again is all it takes — nothing needs restarting.
fn show_all_windows(app: &tauri::AppHandle) {
    let mut restored_from_dock = false;
    for (_, window) in app.webview_windows() {
        let _ = window.show();
        if window.is_minimized().unwrap_or(false) {
            restored_from_dock = true;
            let _ = window.unminimize();
        }
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.set_focus();
        if restored_from_dock {
            // 最小化→Dock 唤回的键盘焦点修复（2026-11-13「又卡死」定案）：
            // deminiaturize 是异步动画，动画期间 NSWindow.isMiniaturized 恒为
            // true，而 tao 的 set_focus 带 guard（isMiniaturized 为 true 时整
            // 个 makeKey 跳过）——上面那刀 set_focus 在这条路径上必然被拦成
            // no-op：窗口回来但没有 key 状态，WebView 拿不到 first responder，
            // 打字/快捷键全部无响应（点击、activate、再 reopen 也救不回）。
            // 轮询等动画落地（is_minimized 翻 false）再补焦点，不赌动画时长。
            let w = main.clone();
            std::thread::spawn(move || {
                for _ in 0..20 {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    if !w.is_minimized().unwrap_or(true) {
                        break;
                    }
                }
                let _ = w.set_focus();
            });
        }
    }
    // 回到前台时重算 Nap 断言（任务还在跑就继续持有——断言跟任务走，不跟
    // 窗口可见性走）。
    update_nap_guard(app);
}

pub fn run() {
    tauri::Builder::default()
        // 单实例锁：官方文档要求它必须是第一个注册的插件。回调把已有实例
        // 带回前台（自己那次启动随即退出）。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_all_windows(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(McpRegistry::new(BTreeMap::new()))
        .manage(OAuthLoopbackRegistry::new(BTreeMap::new()))
        .manage(CommandRegistry::new(BTreeMap::new()))
        .manage(ChatStreamRegistry::new(StdMutex::new(BTreeMap::new())))
        .manage(DownloadCancelRegistry::default())
        .manage(TrayHandle::default())
        .manage(TraySessions::default())
        .manage(NapGuard::default())
        .manage(PureInstanceRegistry::default())
        .manage(PureInstanceRequests::default())
        .setup(|_app| {
            // 错误台账 panic 钩子(四源之一,shared/errorLog.ts)尽量早装:
            // setup 里后续代码的 panic 也要接得住。
            install_panic_error_hook();

            // 双窗冻结第一因取证:看门狗线程盯主线程消息泵,停泵时采调用栈。
            // 正常运行时每 2s 一次空闭包、零写盘;setup 跑在主线程,线程 id 在这里取。
            main_thread_sampler::start(_app.handle());

            // asset protocol 运行时放行 ~/.pure(2026-11-13 破图根治刀):
            // 配置 scope ["**"] 在 tauri 的 fs scope 匹配下永远碰不到点开头
            // 组件——unix 上 require_literal_leading_dot 被强制为 true(点文
            // 件按 unix 惯例不默认暴露),glob 的 ** 因此匹配不了 ~/.pure 下
            // 任何路径,asset handler 对 markdown 内联本地图一律 403,
            // WKWebView 画破图图标(glob 0.3 实测:** 对 .pure 路径 false)。
            // read_file 工具卡走 base64 data: 通道所以从未暴露;只有
            // renderer 的 asset:// 直连中招。allow_directory 以字面前缀
            // ~/.pure + /** 追加,字面点组件不受 leading_dot 限制。恢复/
            // 流式都可能先渲染,放行放在 setup 最前;Windows 上无害冗余。
            let _ = _app
                .asset_protocol_scope()
                .allow_directory(PathBuf::from(pure_home_dir()).join(".pure"), true);

            // Warm the sys_info caches at startup so the first tool call /
            // prompt probe returns instantly instead of paying the full
            // (runtime subprocesses + network reachability) probe on first
            // use. Best-effort: a failure only means the caches fill lazily.
            tauri::async_runtime::spawn(async {
                let _ = sys_info(String::new(), None).await;
            });

            // Fetch the OS system proxy once at startup so 系统代理 mode has a
            // warm cache (and the request path never needs a detection of its
            // own until the 5s TTL lapses). On Windows the detection spawns
            // `reg query` and waits for it; setup() runs on the message loop, so
            // that wait used to land between window creation and first paint.
            // The cache warms on first use anyway — do it off-thread.
            std::thread::spawn(refresh_system_proxy_cache);

            // Drop legacy zero-message sessions (see prune_empty_sessions):
            // the sidebar must only ever list conversations that exist.
            prune_empty_sessions();

            // ── Windows:无边框窗口系统 resize 热区灭活(2026-11-09/11-10 卡死判例)──
            // 主窗等启动即存窗口全部处理:顶层 subclass 答 HTCLIENT,并隐藏
            // 上游铺满客户区的 resize 子窗(它才是顶边 HTTOP 的真正来源,也是
            // 每个 WM_SIZE 上 SetWindowPos+SetWindowRgn 的所在地)。之后前端
            // 新建的窗口由各自 boot 里的 disable_resize_hotzones 调用覆盖。
            #[cfg(target_os = "windows")]
            for window in _app.webview_windows().values() {
                hotzone::disable_native_resize_hotzones(window);
            }

            // ── Native menu bar (macOS ONLY) ──
            // The system menu is the natural home for window/app-level
            // actions (新建窗口 ⌘⇧N, 新对话 ⌘N) plus the standard Edit roles
            // — without an Edit submenu macOS text fields lose ⌘C/⌘V.
            // Windows/Linux skip it entirely: a window-top menu bar reads as
            // jarring there (modern Windows apps hide it), and Ctrl+C/V work
            // natively without an Edit menu.
            #[cfg(target_os = "macos")]
            {
            use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
            let handle = _app.handle();
            let new_chat = MenuItemBuilder::with_id("menu-new-chat", "新建对话")
                .accelerator("CmdOrCtrl+N")
                .build(handle)?;
            let new_window = MenuItemBuilder::with_id("menu-new-window", "新建窗口")
                .accelerator("CmdOrCtrl+Shift+N")
                .build(handle)?;
            let settings_item = MenuItemBuilder::with_id("menu-settings", "设置…")
                .accelerator("CmdOrCtrl+,")
                .build(handle)?;
            let app_submenu = SubmenuBuilder::new(handle, "pure")
                .about(None)
                .separator()
                .item(&settings_item)
                .separator()
                .quit()
                .build()?;
            let file_submenu = SubmenuBuilder::new(handle, "文件")
                .item(&new_chat)
                .item(&new_window)
                .separator()
                .close_window()
                .build()?;
            let edit_submenu = SubmenuBuilder::new(handle, "编辑")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;
            let view_submenu = SubmenuBuilder::new(handle, "显示")
                .fullscreen()
                .build()?;
            let window_submenu = SubmenuBuilder::new(handle, "窗口")
                .minimize()
                .separator()
                .close_window()
                .build()?;
            let menu = MenuBuilder::new(handle)
                .item(&app_submenu)
                .item(&file_submenu)
                .item(&edit_submenu)
                .item(&view_submenu)
                .item(&window_submenu)
                .build()?;
            handle.set_menu(menu)?;

            handle.on_menu_event(move |app, event| {
                match event.id().as_ref() {
                    "menu-new-window" => {
                        let label = format!("pure_app_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) as i64);
                        let window = tauri::WebviewWindowBuilder::new(
                            app,
                            label,
                            tauri::WebviewUrl::App("index.html".into()),
                        )
                        .title("pure")
                        .inner_size(1280.0, 860.0)
                        // 与主窗同皮：decorations 关掉后走 index.html 里的自绘
                        // 标题栏（window-titlebar），否则新窗会带着原生边框和
                        // 主窗两副面孔。transparent 供 macOS 侧圆角。
                        .decorations(false)
                        .transparent(true)
                        // Windows WebView2 宿主刀（2026-11-10 活锁判例）：关
                        // Chromium 原生窗口遮挡计算，宿主侧窗口操作风暴的
                        // 候选来源。设置后 wry 默认三件会丢，四件必须带全
                        // （tauri.conf.json 主窗与 sessionSidebar.ts 新窗同值）。
                        .additional_browser_args("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion")
                        .build();
                        if let Err(e) = window {
                            eprintln!("[pure] menu new-window failed: {e}");
                        }
                    }
                    "menu-new-chat" => {
                        use tauri::Emitter;
                        let _ = app.get_webview_window("main").map(|w| {
                            let _ = w.emit("menu:new-chat", ());
                        });
                    }
                    "menu-settings" => {
                        use tauri::Emitter;
                        let _ = app.get_webview_window("main").map(|w| {
                            let _ = w.emit("menu:open-settings", ());
                        });
                    }
                    _ => {}
                }
            });
            } // ── end cfg(target_os = "macos") menu block ──

            // ── Tray icon (roadmap 5.1) ──
            // The close button hides windows instead of exiting, so the tray
            // is the always-visible way back in — and, from 5.3 on, the
            // surface for the running-task list. Left click (and the menu's
            // 显示 pure) re-shows every window; 退出 pure is the ONE explicit
            // exit — closing windows never is. Labels stay Chinese here to
            // match the native menu bar above; there is no i18n bridge into
            // Rust (the frontend t() tables are unreachable at setup time).
            let handle = _app.handle();
            let show_item = tauri::menu::MenuItem::with_id(handle, "tray-show", "显示 pure", true, None::<&str>)?;
            let quit_item = tauri::menu::MenuItem::with_id(handle, "tray-quit", "退出 pure", true, None::<&str>)?;
            let tray_menu = tauri::menu::Menu::with_items(handle, &[&show_item, &quit_item])?;
            let mut tray = tauri::tray::TrayIconBuilder::with_id("pure-tray")
                .menu(&tray_menu)
                .tooltip("pure")
                // Left click = come back on screen; the menu lives on right
                // click (the convention every tray app the user knows uses).
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    match id {
                        "tray-show" => show_all_windows(app),
                        "tray-quit" => {
                            audit_exit("tray-quit exit(0)");
                            app.exit(0);
                        }
                        // Roadmap 5.3: per-session entries pushed by the
                        // frontend — 前往 comes out of the tray AND switches
                        // (the frontend listener does the switch); 取消 stops
                        // the session's turn + queued tasks.
                        _ => {
                            if let Some(session) = id.strip_prefix("tray-open:") {
                                show_all_windows(app);
                                use tauri::Emitter;
                                let _ = app.emit("tray-open-session", session.to_string());
                            } else if let Some(session) = id.strip_prefix("tray-cancel:") {
                                use tauri::Emitter;
                                let _ = app.emit("tray-cancel-session", session.to_string());
                            }
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_all_windows(tray.app_handle());
                    }
                });
            // The bundled icon always exists (see bundle.icon in
            // tauri.conf.json); a missing one still leaves the app usable —
            // it would just be a blank tray slot — so no hard failure here.
            if let Some(icon) = _app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            // Linux 的托盘走 StatusNotifier/libappindicator：GNOME 没装扩展、精简
            // 发行版没有宿主时 build() 直接失败。原来这个 `?` 会把整个 setup 拖垮
            // （应用根本起不来），而托盘只是「回来」的多条路之一——关窗在
            // Windows/Linux 上是最小化，任务栏照样能恢复。失败记进错误台账，应用
            // 继续活。
            // 5.3: update_tray_sessions rebuilds this menu — keep the handle.
            match tray.build(handle) {
                Ok(tray_icon) => {
                    if let Ok(mut slot) = _app.state::<TrayHandle>().0.lock() {
                        *slot = Some(tray_icon);
                    }
                }
                Err(err) => {
                    let line = serde_json::json!({
                        "ts": unix_millis(),
                        "source": "rust",
                        "kind": "tray_unavailable",
                        "message": err.to_string(),
                    })
                    .to_string();
                    let path = format!("{}/.pure/gui_errors.log", pure_home_dir());
                    append_error_log_line(&line, &path);
                }
            }

            Ok(())
        })
        // Roadmap 5.1 + the 2026-09-17 close policy (option A): the red
        // button only means quit when the fleet is idle; with tasks running
        // it hides the window (the WebView keeps its streaming sessions,
        // queue lanes and worktree work alive) and fires a one-shot hint, so
        // "the app just vanished" never happens. Ways back in: the tray
        // icon/menu, the macOS dock icon (RunEvent::Reopen below).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                let registry = app.state::<PureInstanceRegistry>();
                let removed = registry.inner.lock().map(|mut inner| inner.by_label.remove(window.label()));
                drop(removed);
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let running = app.state::<TraySessions>().0.lock().map(|s| s.len()).unwrap_or(0);
                match close_disposition(running, app.webview_windows().len()) {
                    CloseDisposition::BackgroundAndHint => {
                        api.prevent_close();
                        // macOS: hide to tray — Dock reopen (RunEvent::Reopen) and the
                        // tray icon/menu both restore via show_all_windows.
                        // Windows/Linux: minimize instead of hide. A hidden decorations-
                        // false window is not reliably restorable from the taskbar on
                        // Windows (RunEvent::Reopen is macOS-only), which left users
                        // stuck when tasks were running ("taskbar click falls back,
                        // window won't come out"). Minimizing keeps native taskbar
                        // restore working; the tray icon/menu still restores too.
                        #[cfg(target_os = "macos")]
                        {
                            audit_exit(&format!("close-requested hide (tasks running: {running})"));
                            let _ = window.hide();
                        }
                        #[cfg(not(target_os = "macos"))]
                        {
                            audit_exit(&format!("close-requested minimize (tasks running: {running})"));
                            let _ = window.minimize();
                        }
                        // Best effort — never block the event handler. notify_rust::show()
                        // is synchronous and, on Windows, can involve COM; run it off-thread.
                        let body = format!("还有 {running} 个任务在跑，窗口关了它们也继续；进度和取消都在托盘菜单里。");
                        std::thread::spawn(move || {
                            let _ = notify_rust::Notification::new()
                                .summary("pure")
                                .body(&body)
                                .show();
                        });
                        // macOS: hold the App Nap assertion while hidden with work running.
                        // No-op on other platforms.
                        update_nap_guard(app);
                    }
                    CloseDisposition::Quit => {
                        api.prevent_close();
                        audit_exit(&format!("close-requested quit (idle, windows: {})", app.webview_windows().len()));
                        app.exit(0);
                    }
                    CloseDisposition::Close => {
                        audit_exit("close-requested close (multi-window, others stay)");
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // GUI diagnostics: uncaught JS error ledger (~/.pure/gui_errors.log)
            gui_error_log,
            // macOS: disable WKWebView occlusion-based render suspension (frozen-frame fix)
            set_webview_occlusion_detection,
            // 呈现冻结自愈：frameWatchdog 停帧超阈值时强制重布局重绘制
            webview_frame_nudge,
            // Remote control bridge port discovery (gateway bridge.json)
            bridge_port,
            // File tools
            read_file,
            path_info,
            remove_path,
            write_file,
            write_file_stream,
            // 支级合并的原子落盘端口（B-P3a-3）
            read_file_current,
            write_file_atomic,
            remove_file_atomic,
            copy_file,
            edit_file,
            search_files,
            find_files,
            code_searcher,
            list_files,
            create_directory,
            diff_files,
            glob_files,
            replace_files,
            save_file,
            save_file_binary,
            get_file_icon,
            // System info
            sys_info,
            // 命令沙箱的本机可用性（sandboxCommands 在非 macOS 上会静默退化）
            sandbox_available,
            detect_location,
            // System permissions
            check_system_permission,
            request_system_permission,
            list_app_skills,
            list_external_subagents,
            list_persona_overlays,
        list_role_cases,
            app_skills_dirs,
            write_app_skill,
            delete_app_skill,
            fetch_skill_markdown,
            fetch_url_text,
            test_llm_connection,
            // Proxy endpoint health probe (netRoute brain, Settings → 网络代理)
            probe_proxy,
            warm_llm_routes,
            test_proxy,
            github_mirror_probe,
            detect_system_proxy,
            // Web tools（web_search 编排与公共 API 解析器均已单源 TS；这三个
            // 是 TS 单源在 GUI 侧的网络/缓存原语）
            fetch_page,
            web_cache_get,
            web_cache_set,
            web_fetch,
            web_fetch_probe,
            web_scrape,
            // Map tile disk cache (offline basemap)
            fetch_map_tile,
            cache_preview_asset,
            map_tile_cache_usage,
            clear_map_tile_cache,
            // Command execution
            execute_command,
            execute_command_stream,
            process_alive,
            kill_process,
            write_temp_file,
            read_image_file,            download_file_stream,
            kill_command,
            // W3/D1=A process primitive for the TS single-executor tool layer
            run_argv,
            // W4 browser tools: Chrome discovery/spawn + artifact persistence
            find_chrome,
            launch_chrome,
            save_artifact,
            // Windows 无边框窗口 resize 热区灭活(hotzone.rs)
            disable_resize_hotzones,
            // Windows 非模态 resize:每帧一次 SetWindowPos,不进模态 sizing 循环
            resize_window_nonmodal,
            move_window_nonmodal,
            // 多实例：窗口编号注册、实例列表、跨窗请求与应答
            register_pure_instance,
            update_pure_instance_session,
            list_pure_instances,
            send_pure_instance_request,
            respond_pure_instance_request,
            // 拖动预先断粮信号(pointerdown 即拉长 delta 闸)
            set_resize_drag_active,
            // MCP subprocess
            spawn_mcp,
            mcp_request,
            mcp_http_request,
            mcp_oauth_loopback_start,
            mcp_oauth_loopback_wait,
            mcp_oauth_loopback_cancel,
            mcp_oauth_token_read,
            mcp_oauth_token_write,
            mcp_oauth_token_delete,
            mcp_notify,
            mcp_shutdown,
            mcp_list,
            // Application temporary workspace + secret management
            get_tmp_workspace,
            // Prompt observation persistence (E0.1, ~/.pure/observations/)
            append_observation,
            read_observations,
            save_paste_file,
            save_paste_image,
            import_dropped_file,
            tmp_paste_usage,
            cleanup_tmp_pastes,
            secret_get,
            secret_set,
            // Gateway lifecycle (Settings → Gateway)
            gateway_status,
            gateway_restart,
            gateway_check_deps,
            gateway_install_bun,
            gateway_download_cli,
            gateway_start,
            gateway_stop,
            secret_delete,
            secret_list,
            channel_verify,
            // App config file (~/.pure/config.json)
            load_config,
            save_config,
            // Open path (clickable transcript paths)
            open_path,
    reveal_path,
            // LLM transport
            chat_stream,
            cancel_chat_stream,
            reset_llm_stream_clients,
            // TLS verify toggle (Settings → 网络代理)
            set_tls_verify,
            // Text-to-image (OpenAI-compatible /images/generations)
            generate_image,
            // Session persistence
            save_session,
            save_session_messages,
            append_session_event,
            read_session_events,
            list_external_tools,
            set_tool_quarantined,
            load_session,
            load_last_session,
            load_session_list,
            save_session_workspace,
            save_session_agent_activities,
            delete_session,
            delete_all_sessions,
            // Subagent/parent-turn checkpoint persistence (~/.pure/checkpoints)
            save_checkpoint,
            load_session_checkpoints,
            delete_session_checkpoints,
            summarize_session_delegations,
            // Per-session usage stats
            save_session_stats,
            load_session_stats,
            load_all_session_stats,
            send_turn_notification,
            // Dock badge for unread background results (2026-10-27 后台异步三小片)
            set_dock_badge,
            update_tray_sessions,
        ])
        .build(tauri::generate_context!())
        .expect("error while building pure")
        .run(|_app, event| match event {
            // macOS dock icon click while every window is hidden — behave
            // exactly like the tray click: everything back on screen.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => show_all_windows(_app),
            // Exit audit: `code: Some(n)` = an explicit `app.exit(n)` somewhere
            // (each such call site logs its own reason line right before);
            // `code: None` = the last window closed with no explicit exit. A
            // vanished app with no crash report is a clean exit — this turns
            // "which clean-exit path was it" into one line in a file.
            tauri::RunEvent::ExitRequested { code, .. } => {
                audit_exit(&format!("exit-requested code={code:?}"));
            }
            tauri::RunEvent::Exit => audit_exit("run-exit"),
            _ => {}
        });
}

#[cfg(test)]
mod mcp_subprocess_tests {
    use super::*;

    #[test]
    fn external_open_url_allowlist_is_case_insensitive() {
        assert!(is_external_open_url("HTTPS://example.com"));
        assert!(is_external_open_url("MailTo:user@example.com"));
        assert!(!is_external_open_url("javascript:alert(1)"));
        assert!(!is_external_open_url("file:///tmp/report.txt"));
    }

    #[test]
    fn unsupported_uri_scheme_keeps_local_paths_allowed() {
        assert!(has_unsupported_uri_scheme("javascript:alert(1)"));
        assert!(has_unsupported_uri_scheme("file:///tmp/report.txt"));
        assert!(!has_unsupported_uri_scheme("/Users/me/report.txt"));
        assert!(!has_unsupported_uri_scheme("C:\\Users\\me\\report.txt"));
    }

    #[tokio::test]
    async fn mcp_call_roundtrips_jsonrpc_over_subprocess() {
        // Line-echo server: prints back each JSON line — the exact shape a
        // stdio MCP server produces for a request (one JSON-RPC response per
        // request line).
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg("while IFS= read -r line; do printf '%s\\n' \"$line\"; done")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let request = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let resp = mcp_call_inner(&handle, request).await.unwrap();
        assert_eq!(
            resp, request,
            "call must round-trip the request line verbatim"
        );

        // Notification path: write-only, must NOT block waiting for a
        // response line (the echo server sends nothing back for a notify).
        {
            let mut stdin = handle.stdin.lock().await;
            stdin
                .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"x\"}\n")
                .await
                .unwrap();
            stdin.flush().await.unwrap();
        }

        let mut child = handle.child.lock().await;
        let _ = child.kill().await;
    }

    #[tokio::test]
    async fn mcp_call_skips_notifications_and_matches_ids() {
        // A realistic stdio server: per request it emits a notification (no
        // id), a bare log line, a LATE response to an abandoned call (id 99),
        // and only then the real response (id 7). The old "return the next
        // line" behaviour would have handed back the notification and
        // desynced every later call; the id-matching reader must skip to the
        // id-7 response.
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg(
                r#"while IFS= read -r line; do
  printf '%s\n' '{"jsonrpc":"2.0","method":"progress","params":{"p":1}}'
  printf '%s\n' 'server log noise: starting up'
  printf '%s\n' '{"jsonrpc":"2.0","id":99,"result":{"late":true}}'
  printf '%s\n' '{"jsonrpc":"2.0","id":7,"result":{"ok":true}}'
done"#,
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let request = r#"{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}"#;
        let resp = mcp_call_inner(&handle, request).await.unwrap();
        assert_eq!(
            resp, r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#,
            "must return the response whose id matches, skipping notification/log/late lines"
        );

        let mut child = handle.child.lock().await;
        let _ = child.kill().await;
    }

    #[tokio::test]
    async fn mcp_call_times_out_and_kills_a_wedged_server() {
        // Server answers every request with only a notification — the real
        // response never comes. The call must fail at the (short, injected)
        // deadline instead of holding the stdout mutex forever, and the child
        // must be killed so its late response can't be served to the next
        // caller.
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg("while IFS= read -r line; do printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"method\":\"tick\"}'; done")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let started = std::time::Instant::now();
        let err = mcp_call_inner_with_deadline(
            &handle,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}"#,
            std::time::Duration::from_millis(300),
        )
        .await
        .unwrap_err();
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
        assert!(err.contains("did not respond"), "got: {}", err);
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let mut child = handle.child.lock().await;
        let exited = child.try_wait().unwrap();
        assert!(exited.is_some(), "wedged child must have been killed by the deadline path");
    }

    #[tokio::test]
    async fn mcp_call_reports_server_death_instead_of_returning_garbage() {
        // A server that dies before answering must surface as an error — the
        // old code returned Ok("") for EOF and the JS side reported
        // "MCP invalid response: " with no clue why.
        let mut child = TokioCommand::new("sh")
            .arg("-c")
            .arg("exit 0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let handle = McpHandle {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            stdout: tokio::sync::Mutex::new(BufReader::new(stdout)),
        };

        let err = mcp_call_inner_with_deadline(
            &handle,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            std::time::Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(err.contains("closed stdout"), "got: {}", err);
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn spawn_mcp_augments_path_and_forwards_env() {
        // Can't invoke the Tauri command (needs State), so exercise the shared
        // path helper + env forwarding against a real child process.
        //
        // 全局 HOME/PATH 快照：其他测试会在 test_home_lock 下临时改 HOME，本测试
        // 既读 HOME 又构造 PATH，不持锁就会跟它们撞车（断言里的 home 与子进程
        // 实际拿到的 PATH 来自不同次快照——曾经偶发「PATH augmentation missing」）。
        let _home_guard = super::test_home_lock().lock().unwrap();
        let home = std::env::var("HOME").unwrap_or_default();
        let path = augmented_mcp_path(Some("/custom/bin"));
        assert!(
            path.starts_with(&format!("{}/.bun/bin", home)),
            "bun dir must be prepended: {}",
            path
        );
        assert!(
            path.contains("/custom/bin"),
            "existing PATH must be preserved: {}",
            path
        );

        let mut cmd = TokioCommand::new("sh");
        cmd.arg("-c").arg("printf '%s' \"$PURE_TEST_VAR $PATH\"");
        cmd.env("PURE_TEST_VAR", "hello");
        cmd.env("PATH", augmented_mcp_path(None));
        let out = cmd.output().await.unwrap();
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        assert!(
            text.starts_with("hello "),
            "env var must reach the child: {}",
            text
        );
        assert!(
            text.contains(&format!("{}/.bun/bin", home)),
            "PATH augmentation missing: {}",
            text
        );
    }
}

#[cfg(test)]
mod save_paste_file_tests {
    use super::*;

    fn temp_paste_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-paste-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_content_and_returns_absolute_path() {
        let dir = temp_paste_dir("basic");
        let path = write_paste_file(&dir, "pasted.txt", "line1\nline2").unwrap();
        assert!(path.ends_with("pasted.txt"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "line1\nline2");
    }

    #[test]
    fn strips_directory_components_from_name() {
        let dir = temp_paste_dir("traversal");
        // A hostile name must never escape the session tmp dir: the file lands
        // exactly in `dir`, never in dir/../.. — and no sibling is created.
        let path = write_paste_file(&dir, "../../evil.txt", "x").unwrap();
        assert_eq!(std::path::Path::new(&path), dir.join("evil.txt"));
        assert!(!dir.join("..").join("..").join("evil.txt").exists());
    }

    #[test]
    fn falls_back_to_default_name_when_empty() {
        let dir = temp_paste_dir("empty-name");
        let path = write_paste_file(&dir, "/", "x").unwrap();
        assert!(path.ends_with("pasted.txt"));
    }

    #[test]
    fn paste_save_dir_prefers_user_selected_workspace() {
        let selected = temp_paste_dir("ws-selected");
        let resolved = paste_save_dir(
            "session-a",
            Some(selected.to_str().expect("temp dir is valid UTF-8")),
        );
        assert_eq!(resolved, selected);
        // The written file lands inside the user-selected workspace.
        fs::create_dir_all(&resolved).unwrap();
        let path = write_paste_file(&resolved, "pure-x.txt", "body").unwrap();
        assert!(std::path::Path::new(&path).starts_with(&selected));
    }

    #[test]
    fn paste_save_dir_falls_back_to_app_tmp_when_blank_or_missing() {
        let expected = application_tmp_dir().join(safe_session_component("session-b"));
        assert_eq!(paste_save_dir("session-b", None), expected);
        // Whitespace-only selection counts as "no workspace chosen".
        assert_eq!(paste_save_dir("session-b", Some("   ")), expected);
        assert_eq!(paste_save_dir("session-b", Some("")), expected);
    }

    #[test]
    fn decodes_base64_and_writes_image_bytes() {
        use base64::Engine as _;
        let dir = temp_paste_dir("img-basic");
        let bytes = vec![0x89u8, b'P', b'N', b'G', 13, 10, 26, 10, 1, 2, 3];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let decoded = decode_paste_image(&b64).unwrap();
        assert_eq!(decoded, bytes);
        let path = write_paste_bytes(&dir, "shot.png", &decoded).unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn rejects_malformed_base64() {
        assert!(decode_paste_image("@@not-base64@@").is_err());
        // Whitespace-only payload → decode error, never an empty silent file.
        assert!(decode_paste_image("   ").is_err());
    }

    #[test]
    fn save_file_binary_writes_decoded_bytes_to_path() {
        use base64::Engine as _;
        let dir = temp_paste_dir("save-file-binary");
        let path = dir.join("chart.png");
        let bytes = vec![0x89u8, b'P', b'N', b'G', 13, 10, 26, 10, 42, 43, 44];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let landed = save_file_binary_impl(path.to_string_lossy().to_string(), b64, None).unwrap();
        // 返回值 = 落盘实路径（绝对输入原样）
        assert_eq!(landed, path.to_string_lossy().to_string());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn save_file_binary_rejects_bad_base64_and_never_writes() {
        let dir = temp_paste_dir("save-file-binary-bad");
        let path = dir.join("bad.png");
        assert!(
            save_file_binary_impl(path.to_string_lossy().to_string(), "@@nope@@".to_string(), None).is_err()
        );
        assert!(!path.exists());
    }

    #[test]
    fn image_name_is_sanitized_like_text() {
        let dir = temp_paste_dir("img-traversal");
        let path = write_paste_bytes(&dir, "../../evil.png", &[1, 2, 3]).unwrap();
        assert_eq!(std::path::Path::new(&path), dir.join("evil.png"));
    }
}

#[cfg(test)]
mod import_dropped_file_tests {
    use super::*;

    fn temp_import_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-import-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn classifies_and_copies_text_without_overwriting() {
        let source_dir = temp_import_dir("text-source");
        let tmp_dir = temp_import_dir("text-dest");
        let source = source_dir.join("notes.txt");
        fs::write(&source, "hello dropped file").unwrap();
        let record = import_dropped_file_inner(&tmp_dir, &source).unwrap();
        assert_eq!(record["kind"], "text");
        assert_eq!(record["content"], "hello dropped file");
        assert_eq!(
            fs::read_to_string(record["path"].as_str().unwrap()).unwrap(),
            "hello dropped file"
        );
        fs::write(tmp_dir.join("notes.txt"), "existing").unwrap();
        let second = import_dropped_file_inner(&tmp_dir, &source).unwrap();
        assert_ne!(
            second["path"],
            tmp_dir.join("notes.txt").to_string_lossy().to_string()
        );
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn classifies_images_and_builds_a_data_url() {
        let source_dir = temp_import_dir("image-source");
        let tmp_dir = temp_import_dir("image-dest");
        let source = source_dir.join("shot.png");
        fs::write(&source, [0x89, b'P', b'N', b'G']).unwrap();
        let record = import_dropped_file_inner(&tmp_dir, &source).unwrap();
        assert_eq!(record["kind"], "image");
        assert!(record["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert_eq!(
            fs::read(record["path"].as_str().unwrap()).unwrap(),
            [0x89, b'P', b'N', b'G']
        );
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn rejects_binary_files_and_accepts_directories() {
        let source_dir = temp_import_dir("binary-source");
        let tmp_dir = temp_import_dir("binary-dest");
        // An archive / executable (invalid UTF-8, unknown extension) must be
        // rejected, not attached.
        let source = source_dir.join("archive.bin");
        fs::write(&source, [0, 159, 146, 150]).unwrap();
        let err = import_dropped_file_inner(&tmp_dir, &source).unwrap_err();
        assert!(err.contains("binary"), "unexpected error: {err}");
        let folder = source_dir.join("folder");
        fs::create_dir_all(&folder).unwrap();
        let dir_record = import_dropped_file_inner(&tmp_dir, &folder).unwrap();
        assert_eq!(dir_record["isDirectory"], true);
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn rejects_archive_extensions() {
        let source_dir = temp_import_dir("zip-source");
        let tmp_dir = temp_import_dir("zip-dest");
        for ext in ["zip", "rar", "7z", "gz", "tar", "exe", "dmg"] {
            let source = source_dir.join(format!("pkg.{ext}"));
            fs::write(&source, b"PK\x03\x04 some bytes").unwrap();
            let result = import_dropped_file_inner(&tmp_dir, &source);
            assert!(result.is_err(), "{ext} should be rejected: {result:?}");
        }
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn imports_documents_without_parsing_content() {
        let source_dir = temp_import_dir("doc-source");
        let tmp_dir = temp_import_dir("doc-dest");
        for (name, bytes) in [
            ("report.pdf", b"%PDF-1.4 fake".as_slice()),
            ("plan.docx", b"PK\x03\x04 docx"),
        ] {
            let source = source_dir.join(name);
            fs::write(&source, bytes).unwrap();
            let record = import_dropped_file_inner(&tmp_dir, &source).unwrap();
            assert_eq!(record["kind"], "doc", "{name} should be a doc");
            assert_eq!(record["content"], "");
        }
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }

    #[test]
    fn rejects_files_over_the_size_limit() {
        let source_dir = temp_import_dir("big-source");
        let tmp_dir = temp_import_dir("big-dest");
        let source = source_dir.join("huge.txt");
        // A text file just over the 10 MB cap: must be rejected even though
        // the kind would otherwise be text.
        let big = vec![b'a'; (DROPPED_FILE_MAX_BYTES + 1) as usize];
        fs::write(&source, &big).unwrap();
        let err = import_dropped_file_inner(&tmp_dir, &source).unwrap_err();
        assert!(err.contains("exceeds"), "unexpected error: {err}");
        let _ = fs::remove_dir_all(source_dir);
        let _ = fs::remove_dir_all(tmp_dir);
    }
}

#[cfg(test)]
mod tmp_cleanup_tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_cleanup_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("pure-cleanup-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Backdate a file's mtime (and atime) by `days` via utimensat (libc).
    #[cfg(unix)]
    fn backdate_file(path: &std::path::Path, days: i64) {
        use std::ffi::CString;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as libc::time_t;
        let ts = libc::timespec {
            tv_sec: now - days * 86400,
            tv_nsec: 0,
        };
        let times = [ts, ts];
        let cpath = CString::new(path.to_str().unwrap()).unwrap();
        unsafe {
            libc::utimensat(libc::AT_FDCWD, cpath.as_ptr(), times.as_ptr(), 0);
        }
    }

    #[test]
    fn older_than_is_pure_and_strict() {
        let now = SystemTime::now();
        let ten_days = now - Duration::from_secs(10 * 86400);
        let just_now = now - Duration::from_secs(60);
        assert!(older_than(ten_days, now, 7));
        assert!(!older_than(just_now, now, 7));
        // Exactly at the cutoff counts as old (>=).
        let exactly = now - Duration::from_secs(7 * 86400);
        assert!(older_than(exactly, now, 7));
        // Future mtime (clock skew) → never old.
        assert!(!older_than(now + Duration::from_secs(3600), now, 7));
    }

    #[test]
    fn scan_finds_paste_files_in_session_dirs_only() {
        let dir = temp_cleanup_dir("scan");
        let session = dir.join("aabbcc");
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("pasted-1.txt"), "x").unwrap();
        fs::write(session.join("pasted-2.png"), "12345").unwrap();
        fs::write(session.join("dropped-report.pdf"), "123456").unwrap();
        fs::write(session.join("notes.txt"), "keep").unwrap();
        // A dir whose name carries the prefix must NOT be treated as a file.
        fs::create_dir_all(session.join("pasted-dir")).unwrap();
        let files = scan_all_paste_files(&dir);
        assert_eq!(files.len(), 3);
        let bytes: u64 = files.iter().map(|f| f.size).sum();
        assert_eq!(bytes, 12);
    }

    #[test]
    #[cfg(unix)]
    fn cleanup_deletes_only_aged_pastes() {
        let dir = temp_cleanup_dir("age");
        let session = dir.join("sess1");
        fs::create_dir_all(&session).unwrap();
        let old = session.join("pasted-old.txt");
        let fresh = session.join("pasted-new.txt");
        let other = session.join("notes.txt");
        fs::write(&old, "12345").unwrap();
        fs::write(&fresh, "1").unwrap();
        fs::write(&other, "keep").unwrap();
        backdate_file(&old, 10);

        let (deleted, freed) = cleanup_paste_files_in(&dir, 7).unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(freed, 5);
        assert!(!old.exists(), "old paste removed");
        assert!(fresh.exists(), "fresh paste kept");
        assert!(other.exists(), "non-paste file untouched");
    }

    #[test]
    #[cfg(unix)]
    fn cleanup_removes_session_dirs_left_empty() {
        let dir = temp_cleanup_dir("empty");
        let session = dir.join("hexses");
        fs::create_dir_all(&session).unwrap();
        let old = session.join("pasted-old.txt");
        fs::write(&old, "abc").unwrap();
        backdate_file(&old, 10);

        let (deleted, freed) = cleanup_paste_files_in(&dir, 7).unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(freed, 3);
        assert!(!session.exists(), "empty session dir removed");
    }

    #[test]
    fn fresh_files_survive_zero_day_cleanup() {
        let dir = temp_cleanup_dir("zero");
        fs::write(dir.join("pasted-today.txt"), "today").unwrap();
        let (deleted, _) = cleanup_paste_files_in(&dir, 1).unwrap();
        assert_eq!(deleted, 0);
        assert!(dir.join("pasted-today.txt").exists());
    }
}

// ── Per-session stats persistence tests (~/.pure/sessions/<id>/stats.json) ──
#[cfg(test)]
mod session_stats_tests {
    use super::*;

    fn temp_home(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pure-stats-{}-{}", label, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    /// Point HOME at a temp dir for the duration of the closure so
    /// `sessions_dir()` resolves inside it.
    fn with_temp_home<T>(dir: &std::path::Path, f: impl FnOnce() -> T) -> T {
        let _guard = super::test_home_lock().lock().unwrap();
        let old = std::env::var_os("HOME");
        std::env::set_var("HOME", dir);
        let result = f();
        match old {
            Some(v) => std::env::set_var("HOME", v),
            None => std::env::remove_var("HOME"),
        }
        result
    }

    // One test, three checks: `std::env::set_var("HOME", ...)` is process-global,
    // so separate parallel tests would clobber each other's HOME. Run sequentially.
    #[test]
    fn stats_roundtrip_missing_and_delete() {
        let home = temp_home("seq");
        let _ = fs::create_dir_all(&home);
        let stats = serde_json::json!({
            "provider": "deepseek-openai",
            "usage": { "promptTokens": 100, "completionTokens": 50, "cacheHitTokens": 30, "cacheMissTokens": 70 },
            "searches": [{ "query": "rust", "ts": 1 }],
            "fileWrites": [{ "path": "/a/b.ts", "ts": 2, "success": true }],
            "fileReads": [{ "path": "/a/c.ts", "ts": 3 }],
            "commands": [{ "command": "cargo test", "ts": 4, "success": false }],
        });

        with_temp_home(&home, || {
            // 1) Missing file → None.
            assert!(load_session_stats_impl("sess-1").unwrap().is_none());

            // 2) Save then load round-trips verbatim, as a real file in the session dir.
            save_session_stats_impl("sess-1", &stats).unwrap();
            let loaded = load_session_stats_impl("sess-1").unwrap().unwrap();
            assert_eq!(loaded, stats);
            assert!(sessions_dir().join("sess-1").join("stats.json").exists());

            // 3) delete_session removes the stats file together with the directory.
            // The heavy cleanup is backgrounded, so assert the synchronous helper
            // directly (delete_session itself only drops the index synchronously).
            cleanup_session_files("sess-1").unwrap();
            assert!(load_session_stats_impl("sess-1").unwrap().is_none());

            // 4) Bulk load collects every session into a map keyed by id.
            let stats_a = serde_json::json!({ "usage": { "promptTokens": 10 }, "searches": [] });
            let stats_b = serde_json::json!({ "usage": { "promptTokens": 20 }, "commands": [] });
            save_session_stats_impl("sess-a", &stats_a).unwrap();
            save_session_stats_impl("sess-b", &stats_b).unwrap();
            // A session dir WITHOUT stats.json must be skipped, not fatal.
            let dir = sessions_dir().join("sess-no-stats");
            fs::create_dir_all(&dir).unwrap();

            let all = load_all_session_stats_impl(None).unwrap();
            let map = all.as_object().unwrap();
            assert_eq!(map.len(), 2);
            assert_eq!(map["sess-a"], stats_a);
            assert_eq!(map["sess-b"], stats_b);
            assert!(!map.contains_key("sess-no-stats"));

            // 5) An allow-list narrows the read to exactly those sessions (the
            // sidebar passes its visible ids; the full sweep stays the default).
            let subset = load_all_session_stats_impl(Some(vec!["sess-b".to_string()])).unwrap();
            let sub_map = subset.as_object().unwrap();
            assert_eq!(sub_map.len(), 1);
            assert_eq!(sub_map["sess-b"], stats_b);
            assert!(!sub_map.contains_key("sess-a"));
            // A requested id without a stats file is simply absent, not fatal.
            let missing = load_all_session_stats_impl(Some(vec!["nope".to_string()])).unwrap();
            assert_eq!(missing.as_object().unwrap().len(), 0);
        });
        let _ = fs::remove_dir_all(&home);
    }

    // ── 8.2 anthropic prompt-cache breakpoints + usage translation ──

    #[test]
    fn anthropic_cache_breakpoints_mark_the_stable_prefix() {
        let mut body = serde_json::json!({
            "model": "m",
            "system": "sys prompt",
            "tools": [
                { "name": "a", "input_schema": {} },
                { "name": "b", "input_schema": {} },
            ],
            "messages": [
                { "role": "user", "content": "turn one" },
                { "role": "assistant", "content": [
                    { "type": "text", "text": "working" },
                    { "type": "tool_use", "id": "t1", "name": "a", "input": {} },
                ] },
                { "role": "user", "content": [ { "type": "tool_result", "tool_use_id": "t1", "content": "ok" } ] },
            ],
        });
        apply_anthropic_cache_breakpoints(&mut body);

        // System promoted to blocks with the marker.
        assert_eq!(body["system"][0]["type"], "text");
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        // Last tool marked, earlier tools untouched.
        assert!(body["tools"][1].get("cache_control").is_some());
        assert!(body["tools"][0].get("cache_control").is_none());
        // Second-to-last message's LAST block marked (tool_use), its text block not.
        let prefix = &body["messages"][1];
        assert!(prefix["content"][1].get("cache_control").is_some());
        assert!(prefix["content"][0].get("cache_control").is_none());
        // The newest message stays unmarked — it changes every request.
        assert!(body["messages"][2]["content"][0].get("cache_control").is_none());
    }

    #[test]
    fn anthropic_system_blocks_skip_empty_parts_and_keep_one_breakpoint() {
        let parts = vec![
            (String::new(), true),
            ("base".to_string(), true),
            ("summary".to_string(), false),
            (String::new(), false),
        ];
        let blocks = anthropic_system_blocks(&parts);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["text"], "base");
        assert_eq!(blocks[0]["cache_control"]["type"], "ephemeral");
        assert!(blocks[1].get("cache_control").is_none());
        assert_eq!(blocks[1]["text"], "summary");

        // 没有稳定块（只有摘要/回填）：断点退回最后一块，别丢掉断点。
        let fallback = anthropic_system_blocks(&[("summary".to_string(), false)]);
        assert_eq!(fallback[0]["cache_control"]["type"], "ephemeral");

        // 全是空文本：不发 system（空 text 块会被直接 400）。
        assert!(anthropic_system_blocks(&[(String::new(), true)]).is_empty());
    }

    #[test]
    fn anthropic_cache_breakpoints_leave_prebuilt_system_blocks_alone() {
        // 多块 system（基础 system 带断点、压缩摘要排在后面）由请求构造
        // 侧按 internal 标记拆好，镜像函数不能再把整块拼成一段字符串。
        let mut body = serde_json::json!({
            "system": [
                { "type": "text", "text": "base", "cache_control": { "type": "ephemeral" } },
                { "type": "text", "text": "summary" },
            ],
            "messages": [
                { "role": "user", "content": "turn one" },
                { "role": "assistant", "content": "done" },
            ],
        });
        apply_anthropic_cache_breakpoints(&mut body);
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert!(body["system"][1].get("cache_control").is_none());
        assert_eq!(body["system"][1]["text"], "summary");
    }

    #[test]
    fn anthropic_cache_breakpoints_handle_string_content_and_single_message() {
        // String-content prefix message (plain user turn) is promoted to blocks.
        let mut body = serde_json::json!({
            "messages": [
                { "role": "user", "content": "earlier ask" },
                { "role": "user", "content": "newest ask" },
            ],
        });
        apply_anthropic_cache_breakpoints(&mut body);
        let prefix = &body["messages"][0];
        assert_eq!(prefix["content"][0]["type"], "text");
        assert_eq!(prefix["content"][0]["cache_control"]["type"], "ephemeral");
        assert!(body["messages"][1]["content"].is_string());

        // Single message: nothing is stable yet — complete no-op.
        let mut single = serde_json::json!({
            "messages": [ { "role": "user", "content": "only ask" } ],
        });
        apply_anthropic_cache_breakpoints(&mut single);
        assert!(single["messages"][0]["content"].is_string());
        assert!(single.get("system").is_none());
        assert!(single.get("tools").is_none());
    }

    #[test]
    fn anthropic_thinking_blocks_round_trip_with_signatures() {
        let message = serde_json::json!({
            "role": "assistant",
            "content": "answer",
            "thinkingBlocks": [
                { "type": "thinking", "thinking": "plan", "signature": "sig-1" },
                { "type": "thinking", "thinking": "unsigned" },
                { "type": "redacted_thinking", "data": "opaque" }
            ]
        });
        let blocks = anthropic_thinking_request_blocks(&message);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["type"], "thinking");
        assert_eq!(blocks[0]["signature"], "sig-1");
        assert_eq!(blocks[1]["type"], "redacted_thinking");
        assert_eq!(blocks[1]["data"], "opaque");
    }

    #[test]
    fn anthropic_thinking_result_drops_half_blocks_and_keeps_order() {
        let mut blocks = BTreeMap::new();
        blocks.insert(2, serde_json::json!({
            "type": "thinking", "thinking": "second", "signature": "s2"
        }));
        blocks.insert(0, serde_json::json!({
            "type": "thinking", "thinking": "first", "signature": "s1"
        }));
        blocks.insert(1, serde_json::json!({
            "type": "thinking", "thinking": "no sig", "signature": ""
        }));
        blocks.insert(3, serde_json::json!({
            "type": "redacted_thinking", "data": "opaque"
        }));
        let result = anthropic_thinking_result_blocks(blocks);
        assert_eq!(result.len(), 3);
        assert_eq!(result[0]["thinking"], "first");
        assert_eq!(result[1]["thinking"], "second");
        assert_eq!(result[2]["type"], "redacted_thinking");
    }

    #[test]
    fn without_thinking_removes_only_the_optional_capability() {
        let body = serde_json::json!({
            "thinking": { "type": "enabled", "budget_tokens": 8192 },
            "max_tokens": 9216,
            "messages": [
                { "role": "assistant", "thinkingBlocks": [{ "type": "thinking" }] }
            ]
        });
        let relaxed = without_thinking(&body).unwrap();
        assert!(relaxed.get("thinking").is_none());
        assert_eq!(relaxed["max_tokens"], 9216);
        assert!(relaxed["messages"][0].get("thinkingBlocks").is_none());
        assert!(without_thinking(&serde_json::json!({ "max_tokens": 1 })).is_none());
    }

    #[test]
    fn anthropic_max_tokens_stays_above_the_thinking_budget() {
        assert_eq!(anthropic_max_tokens(8192, Some(4096)), 8192);
        assert_eq!(anthropic_max_tokens(2048, Some(4096)), 5120);
        assert_eq!(anthropic_max_tokens(8192, None), 8192);
    }

    #[test]
    fn anthropic_usage_translates_to_openai_shape() {
        let mapped = anthropic_usage_to_openai(&serde_json::json!({
            "input_tokens": 100,
            "cache_read_input_tokens": 700,
            "cache_creation_input_tokens": 50,
            "output_tokens": 42,
        }));
        // Total billed prompt includes cached + cache-write portions.
        assert_eq!(mapped["prompt_tokens"], 850.0);
        assert_eq!(mapped["completion_tokens"], 42.0);
        assert_eq!(mapped["prompt_cache_hit_tokens"], 700.0);
        assert_eq!(mapped["prompt_cache_miss_tokens"], 150.0);

        // Missing/absent fields degrade to zero, never NaN.
        let bare = anthropic_usage_to_openai(&serde_json::json!({ "input_tokens": 10 }));
        assert_eq!(bare["prompt_tokens"], 10.0);
        assert_eq!(bare["prompt_cache_hit_tokens"], 0.0);
        assert_eq!(bare["completion_tokens"], 0.0);
    }

    // ── anthropic user 图片：image_url data URI → image block ──

    #[test]
    fn anthropic_user_image_url_data_uri_becomes_image_block() {
        // OpenAI wire 形状（mapMessages 折图后的 user turn）：text + image_url。
        let message = serde_json::json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "这张图里是什么？" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,aGVsbG8=" } },
            ],
        });
        let converted = anthropic_image_blocks(&message);
        let image = &converted["content"][1];
        assert_eq!(image["type"], "image");
        assert_eq!(image["source"]["type"], "base64");
        assert_eq!(image["source"]["media_type"], "image/png");
        assert_eq!(image["source"]["data"], "aGVsbG8=");
        // 相邻 text block 与消息其余字段不动。
        assert_eq!(
            converted["content"][0],
            serde_json::json!({ "type": "text", "text": "这张图里是什么？" })
        );
        assert_eq!(converted["role"], "user");

        // jpeg：header 里的 ;base64 标记剥干净，media_type 取分号前段。
        let jpeg = anthropic_image_blocks(&serde_json::json!({
            "role": "user",
            "content": [
                { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,/9j/4AAQ" } },
            ],
        }));
        assert_eq!(jpeg["content"][0]["source"]["media_type"], "image/jpeg");
        assert_eq!(jpeg["content"][0]["source"]["data"], "/9j/4AAQ");
    }

    #[test]
    fn anthropic_user_image_url_unknown_shapes_pass_through() {
        // http(s) 直链不是 data URI：原样保留 image_url block，不静默丢。
        let https = anthropic_image_blocks(&serde_json::json!({
            "role": "user",
            "content": [
                { "type": "image_url", "image_url": { "url": "https://example.com/cat.png" } },
            ],
        }));
        assert_eq!(https["content"][0]["type"], "image_url");
        assert_eq!(https["content"][0]["image_url"]["url"], "https://example.com/cat.png");

        // 畸形 data URI（缺逗号 / 空 payload / 空串）：改不出来，原样透传。
        for url in ["data:image/png", "data:image/png;base64,", ""] {
            let shaped = anthropic_image_blocks(&serde_json::json!({
                "role": "user",
                "content": [ { "type": "image_url", "image_url": { "url": url } } ],
            }));
            assert_eq!(shaped["content"][0]["type"], "image_url");
            assert_eq!(shaped["content"][0]["image_url"]["url"], url);
        }

        // 无图的 string content 消息（绝大多数 user turn）原样返回。
        let plain = serde_json::json!({ "role": "user", "content": "只问一句" });
        assert_eq!(anthropic_image_blocks(&plain), plain);
    }

    #[test]
    fn anthropic_tool_result_reshapes_wire_array_into_block_array() {
        // W4-2 带截图的 tool 消息（TS mapMessages 产物）→ text + image blocks。
        let shaped = anthropic_tool_result(&serde_json::json!({
            "role": "tool",
            "tool_call_id": "call_1",
            "content": [
                { "type": "text", "text": "Screenshot saved" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } },
            ],
        }));
        assert_eq!(shaped["type"], "tool_result");
        assert_eq!(shaped["tool_use_id"], "call_1");
        assert_eq!(shaped["content"][0], serde_json::json!({"type":"text","text":"Screenshot saved"}));
        assert_eq!(shaped["content"][1]["type"], "image");
        assert_eq!(shaped["content"][1]["source"]["media_type"], "image/png");
        assert_eq!(shaped["content"][1]["source"]["data"], "AAAA");
    }

    #[test]
    fn anthropic_tool_result_keeps_string_content_and_skips_empty_text() {
        // 无图 string content：旧形状原样。
        let plain = anthropic_tool_result(&serde_json::json!({
            "role": "tool", "tool_call_id": "c2", "content": "plain",
        }));
        assert_eq!(plain["content"], "plain");

        // 空文本 part 跳过（anthropic 拒收空 text block）；全空回落空串。
        let empties = anthropic_tool_result(&serde_json::json!({
            "role": "tool", "tool_call_id": "c3",
            "content": [ { "type": "text", "text": "" } ],
        }));
        assert_eq!(empties["content"], "");

        // 非 data URI 的 image_url（https 直链）：改写不出来，原样保留不静默丢。
        let https = anthropic_tool_result(&serde_json::json!({
            "role": "tool", "tool_call_id": "c4",
            "content": [ { "type": "image_url", "image_url": { "url": "https://x/cat.png" } } ],
        }));
        assert_eq!(https["content"][0]["type"], "image_url");
        assert_eq!(https["content"][0]["image_url"]["url"], "https://x/cat.png");
    }
}

#[cfg(test)]
mod extract_title_tests {
    use super::*;

    #[test]
    fn skips_internal_engine_messages() {
        // 真实 B 会话形状：裁剪后的头部全是 internal 失败重试注。
        let messages = serde_json::json!([
            { "role": "system", "content": "system" },
            { "role": "user", "content": "Tool call execute_command failed: Command failed with exit code 1", "internal": true },
            { "role": "user", "content": "Attempt 1: Command failed with exit code 124", "internal": true },
            { "role": "assistant", "content": "错误说明 output 目录不在仓库里。" },
            { "role": "user", "content": "从youtube上面随便给我下一个15s左右的视频" },
        ]);
        assert_eq!(extract_title(messages.as_array().unwrap()), "从youtu…");
    }

    #[test]
    fn strips_task_context_shell() {
        // 真实 A 会话形状：用户消息带 <task_context> 协议壳，原话在壳外。
        let messages = serde_json::json!([
            { "role": "system", "content": "system" },
            { "role": "assistant", "content": "这个需求的核心是对齐用的原型演示。" },
            { "role": "user", "content": "<task_context>\n<artifact_output_rule>…</artifact_output_rule>\n</task_context>\n\n构建一个香港 HVC 保障原型" },
        ]);
        assert_eq!(extract_title(messages.as_array().unwrap()), "构建一个香港…");
    }

    #[test]
    fn empty_after_strip_keeps_scanning_and_falls_back() {
        let scanning = serde_json::json!([
            { "role": "user", "content": "<task_context>只有壳</task_context>", "internal": true },
            { "role": "user", "content": "真正的问题在这" },
        ]);
        assert_eq!(extract_title(scanning.as_array().unwrap()), "真正的问题在…");
        let fallback = serde_json::json!([
            { "role": "user", "content": "[粘贴图片/截图: x]", "internal": true },
        ]);
        assert_eq!(extract_title(fallback.as_array().unwrap()), "New chat");
    }

    #[test]
    fn incomplete_shell_returns_content_unchanged() {
        // 壳不完整（只有开标 / 闭标在前）→ 原样返回，与前端同规则。
        assert_eq!(strip_task_context("没有壳的原话"), "没有壳的原话");
        assert_eq!(strip_task_context("<task_context>只有开标"), "<task_context>只有开标");
        assert_eq!(
            strip_task_context("</task_context>闭标在开标前 <task_context>x"),
            "</task_context>闭标在开标前 <task_context>x"
        );
        assert_eq!(strip_task_context("<task_context>壳</task_context>\n\n壳外原话"), "壳外原话");
    }
}

#[cfg(test)]
mod tool_quarantine_tests {
    use super::*;

    fn sandbox(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pure-q14-{}-{}-{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("good_tool")).unwrap();
        std::fs::create_dir_all(dir.join("victim")).unwrap();
        dir
    }

    fn state() -> serde_json::Value {
        serde_json::json!({
            "consecutiveFailures": 3,
            "totalCalls": 4,
            "lastFailureAt": 1_700_000_000_000u64,
            "quarantinedAt": 1_700_000_000_001u64,
        })
    }

    #[test]
    fn quarantines_then_reinstates_idempotently() {
        let dir = sandbox("roundtrip");
        let marker = dir.join("good_tool").join("QUARANTINED.json");

        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, Some("坏了".into()), Some(state())).unwrap();
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&marker).unwrap()).unwrap();
        assert_eq!(written["quarantined"], serde_json::json!(true));
        assert_eq!(written["reason"], serde_json::json!("坏了"));
        assert_eq!(written["consecutiveFailures"], serde_json::json!(3));

        // Reinstate is a delete; running it when there is nothing to delete must
        // not error, or the dashboard's button breaks on an already-clean tool.
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
        assert!(!marker.exists());
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
    }

    #[test]
    fn traversing_names_are_clamped_never_followed() {
        let parent = sandbox("traversal");
        // tools/ sits next to a real victim dir, so an escaping join would
        // actually reach it — a write we can assert on rather than guess about.
        let dir = parent.join("tools");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(dir.join("good_tool")).unwrap();

        for evil in ["../victim", "../../victim", "good_tool/../../victim", "/etc", "..", ""] {
            let _ = set_tool_quarantined_in(&dir, evil, QuarantineOp::Quarantine, Some("x".into()), Some(state()));
            let _ = set_tool_quarantined_in(&dir, evil, QuarantineOp::Reinstate, None, None); // the DELETE branch
        }
        // Nothing outside tools/ was touched — not written, not deleted.
        assert!(!parent.join("victim").join("QUARANTINED.json").exists());
        assert!(!PathBuf::from("/etc").join("QUARANTINED.json").exists());
        // A traversing name is clamped to its last component, so it lands inside
        // tools/ at worst. `good_tool` is the only real tool there.
        assert!(dir.join("good_tool").is_dir());
        let strays: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name != "good_tool")
            .collect();
        assert!(strays.is_empty(), "unexpected entries created under tools/: {:?}", strays);
    }

    #[test]
    fn unknown_tool_name_is_an_error() {
        let dir = sandbox("unknown");
        // Not a traversing name, just not a tool: must say so rather than create
        // a directory or write into the tools root.
        assert!(set_tool_quarantined_in(&dir, "no_such_tool", QuarantineOp::Quarantine, Some("x".into()), Some(state())).is_err());
        assert!(set_tool_quarantined_in(&dir, "no_such_tool", QuarantineOp::Reinstate, None, None).is_err());
        assert!(!dir.join("no_such_tool").exists());
    }

    #[test]
    fn record_op_persists_counters_instead_of_deleting() {
        // Regression anchor for the bug that made the gate inert: `record` and
        // `reinstate` used to be spelled the same way (`reason: None`), so every
        // counter write was consumed as a delete. The gate then only ever fired
        // on "three failures inside ONE turn" — exactly the slow breakage it
        // exists to catch.
        let dir = sandbox("record");
        let marker = dir.join("good_tool").join("QUARANTINED.json");
        for calls in 1..=2u64 {
            let mut s = state();
            s["consecutiveFailures"] = serde_json::json!(calls);
            s["totalCalls"] = serde_json::json!(calls + 1);
            set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Record, None, Some(s)).unwrap();
            assert!(marker.exists(), "record op must keep the marker on disk");
            let back: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&marker).unwrap()).unwrap();
            assert_eq!(back["quarantined"], serde_json::json!(false));
            assert_eq!(back["consecutiveFailures"], serde_json::json!(calls));
            assert!(back.get("reason").is_none(), "a recorded counter carries no reason");
        }
        // Only `reinstate` removes it, and it stays idempotent.
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
        assert!(!marker.exists());
        set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Reinstate, None, None).unwrap();
    }

    #[test]
    fn quarantine_op_requires_a_reason() {
        let dir = sandbox("noreason");
        assert!(set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, None, Some(state())).is_err());
    }

    #[test]
    fn marker_filename_constant_is_the_one_on_disk() {
        // The scan and the writer must agree on the filename or the gate silently
        // stops seeing what it wrote.
        assert_eq!(QUARANTINE_MARKER_FILE, "QUARANTINED.json");
    }

    #[test]
    fn bad_state_and_missing_dir_are_errors_not_panics() {
        let dir = sandbox("errors");
        assert!(set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, Some("x".into()), None).is_err());
        assert!(set_tool_quarantined_in(&dir, "good_tool", QuarantineOp::Quarantine, Some("x".into()), Some(serde_json::json!("nope"))).is_err());
        assert!(set_tool_quarantined_in(&dir, "not_a_tool", QuarantineOp::Quarantine, Some("x".into()), Some(state())).is_err());
        assert!(set_tool_quarantined_in(&dir, "not_a_tool", QuarantineOp::Reinstate, None, None).is_err());
    }

    #[test]
    fn unreadable_marker_never_quarantines() {
        let dir = sandbox("badmarker");
        let tool_dir = dir.join("good_tool");
        // Every one of these must read back as "not quarantined": a corrupted
        // marker may not permanently kill a working tool.
        for (label, body) in [
            ("broken", "{ not json"),
            ("empty", ""),
            ("false", r#"{"quarantined": false}"#),
            ("string", r#"{"quarantined": "true"}"#),
            ("array", "[]"),
            ("null", "null"),
        ] {
            std::fs::write(tool_dir.join("QUARANTINED.json"), body).unwrap();
            let parsed = std::fs::read_to_string(tool_dir.join("QUARANTINED.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .filter(|value| value.get("quarantined").and_then(|v| v.as_bool()) == Some(true));
            assert!(parsed.is_none(), "{} marker must not quarantine", label);
        }
    }
}

#[cfg(test)]
mod gateway_launch_candidates {
    use super::*;

    /// 侧车递送面必须被候选表覆盖，且候选里绝不能出现 GUI 自身。
    ///
    /// 这条测试钉的是一个真事故：`gateway_start` 曾在 Windows 的候选表里放裸名
    /// `pure.exe`——CreateProcess 对不含路径分隔符的名字按「应用目录优先」解析，
    /// 命中的是 GUI 自己的可执行文件（点启动弹出第二个 pure 窗口，spawn 还返回
    /// 成功，于是「启动成功」却没有任何网关在跑）。2026-10-01 修过一次，
    /// 10-07 又回潮，所以把「Windows 候选必须是绝对路径」变成断言。
    #[test]
    fn candidates_cover_sidecar_and_never_include_the_gui_itself() {
        let dir = if cfg!(windows) {
            PathBuf::from(r"C:\Program Files\pure")
        } else {
            PathBuf::from("/Applications/pure.app/Contents/MacOS")
        };
        let exe = dir.join(if cfg!(windows) { "pure.exe" } else { "pure" });
        let sidecar = if cfg!(windows) { "pure-cli.exe" } else { "pure-cli" };

        let candidates = gateway_cli_candidates(&exe);
        assert!(
            candidates.iter().any(|p| p == &dir.join(sidecar)),
            "缺少 exe 同目录侧车候选（本地构建脚本 / 手工拷贝场景）"
        );
        assert!(
            candidates.iter().any(|p| p == &dir.join("binaries").join(sidecar)),
            "缺少资源面 binaries/ 侧车候选（tauri bundle.resources 里的 binaries/*）"
        );
        assert!(
            !candidates.iter().any(|p| p == &exe),
            "候选表里不允许出现 GUI 自身"
        );

        if cfg!(windows) {
            // 裸名在 Windows 上永远不安全：CreateProcess 的应用目录优先搜索
            // 与 cwd 无关，autodetect 守卫（canonicalize 相对 cwd）拦不住它。
            for candidate in &candidates {
                assert!(
                    candidate.is_absolute(),
                    "Windows 上不接受裸名候选（会被应用目录劫持）: {}",
                    candidate.display()
                );
            }
        }
    }

    /// 依赖面板与启动逻辑必须看同一份候选表，否则会出现「面板说 CLI 已装、
    /// 启动时却找不到」的分裂。
    #[test]
    fn dependency_panel_and_launch_share_one_candidate_table() {
        let exe = if cfg!(windows) {
            PathBuf::from(r"C:\Program Files\pure\pure.exe")
        } else {
            PathBuf::from("/Applications/pure.app/Contents/MacOS/pure")
        };
        let from_launch = gateway_cli_candidates(&exe);
        // 面板侧直接遍历同一函数的结果，这里断言它的形状（顺序即优先级）。
        assert_eq!(from_launch.first().map(|p| p.to_path_buf()), Some(exe.parent().unwrap().join(if cfg!(windows) { "pure-cli.exe" } else { "pure-cli" })));
    }
}


#[cfg(test)]
mod asset_scope_dotdir_contract {
    use super::*;

    /// asset protocol 的 scope 契约（2026-11-13 破图根治刀的锁）：
    /// tauri 的 fs scope 在 unix 上强制 require_literal_leading_dot=true，
    /// glob 的 `**` 因此匹配不了任何含点开头组件的路径——而 pure 的生成图
    /// 全部住在 ~/.pure/...（`.pure` 是点目录）。配置 scope ["**"] 形同虚设，
    /// markdown 内联本地图被 asset handler 一律 403。修法 = setup 里
    /// allow_directory(~/.pure, recursive) 追加字面前缀 + /** 模式。
    /// 这组断言用与 tauri 2.12 完全相同的 MatchOptions 钉死 glob 语义：
    /// 通配碰不了点组件、字面点组件 + /** 放行全量。tauri 升级若改了
    /// leading_dot 或匹配语义，这里先红。
    #[test]
    fn wildcard_scope_never_matches_dotdirs_but_literal_grant_does() {
        let dot_path = PathBuf::from(pure_home_dir())
            .join(".pure")
            .join("workspace")
            .join("73657373696f6e5f313739343537343739303539335f31")
            .join("valley_dusk.png");
        let canonical: PathBuf = dot_path.components().collect();
        let plain_path: PathBuf = PathBuf::from("/Users/someone/work/pic.png").components().collect();

        let opts = glob::MatchOptions {
            require_literal_separator: true,
            require_literal_leading_dot: cfg!(unix),
            case_sensitive: true,
        };

        // 配置形态 ["**"]：unix 上对点目录路径永远 false（403 的直接原因）。
        // Windows 的 MatchOptions 没有 leading-dot 约束（opts 里就是 cfg!(unix)），
        // `**` 照常匹配——这条前提只在 unix 上成立。
        if cfg!(unix) {
            let wildcard = glob::Pattern::new("**").unwrap();
            assert!(
                !wildcard.matches_path_with(&canonical, opts),
                "** 不得匹配点目录路径（否则本测试前提失效，修复可退役）"
            );
            assert!(wildcard.matches_path_with(&plain_path, opts));
        }

        // 修复形态：allow_directory(~/.pure) 推入的字面前缀 + /** 模式。
        let grant = glob::Pattern::new(&format!(
            "{}/**",
            glob::Pattern::escape(PathBuf::from(pure_home_dir()).join(".pure").to_string_lossy().as_ref())
        ))
        .unwrap();
        assert!(
            grant.matches_path_with(&canonical, opts),
            "allow_directory 的字面放行必须覆盖 ~/.pure 下的生成图路径"
        );
        assert!(
            !grant.matches_path_with(&plain_path, opts),
            "字面放行不得越界到 ~/.pure 之外"
        );
    }
}

#[cfg(all(test, target_os = "macos"))]
mod objc_exception_guard_contract {
    /// 真机判例（2026-12-11）：vendored wry 的 `start_task` 入口要先用 objc2 的
    /// @try 接住 WKURLSchemeTask 抛的 NSException，再交给 catch_unwind 接 Rust
    /// panic。前者的退化形态不是编译错误，而是运行时 abort——foreign exception
    /// 撞上 catch_unwind 的 landing pad 会走 `__rust_foreign_exception` 直接打死
    /// 进程（`pure-2026-12-11-145532.ips`）。所以这里真的抛一个异常，确认本构建
    /// 的 catch 接得住：panic=abort、或 objc2 的 exception 特性没开，这条先红。
    #[test]
    fn catching_objc_exceptions_works_in_this_build() {
        use objc2::ffi::objc_exception_throw;
        use objc2::runtime::AnyObject;
        use objc2_foundation::NSString;

        let caught = objc2::exception::catch(|| {
            let payload = NSString::from_str("pure-objc-exception-probe");
            let ptr = objc2::rc::Retained::as_ptr(&payload) as *mut AnyObject;
            unsafe { objc_exception_throw(ptr) }
        });
        assert!(
            caught.is_err(),
            "ObjC 异常没有被接住，start_task 的兜底在真机上会退化成 abort"
        );
    }
}

#[cfg(test)]
mod web_fetch_accept_tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;

    fn read_request(stream: &mut std::net::TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let n = stream.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn spawn_status_server(status: u16, connections: usize) -> (String, std::sync::mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for i in 0..connections {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let seen = read_request(&mut stream);
                let _ = tx.send(seen);
                // 406 用例模拟「首次拒绝 Accept，宽松 Accept 后放行」。
                let reply_status = if status == 406 && i > 0 { 200 } else { status };
                let body = if reply_status == 200 { "ok" } else { "nope" };
                let reason = if reply_status == 200 { "OK" } else { "Not Acceptable" };
                let resp = format!(
                    "HTTP/1.1 {reply_status} {reason}\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (format!("http://{}/page", addr), rx)
    }

    #[tokio::test]
    async fn browser_accept_header_is_sent_by_fetch_page_with_follow() {
        let (url, rx) = spawn_status_server(200, 1);
        let page = fetch_page_with_follow(&url, None).await.expect("fetch");
        assert!(page.ok);
        assert_eq!(page.body, "ok");
        let req = rx.recv().expect("request").to_ascii_lowercase();
        assert!(req.contains("accept: text/html"), "missing browser Accept: {req}");
    }

    #[tokio::test]
    async fn fetch_page_command_defaults_accept_when_caller_omits_it() {
        let (url, rx) = spawn_status_server(200, 1);
        let outcome = fetch_page(url, None, None, None, Some(5000), None).await.expect("fetch");
        assert_eq!(outcome.status, 200);
        let req = rx.recv().expect("request").to_ascii_lowercase();
        assert!(req.contains("accept: text/html"), "missing browser Accept: {req}");
    }

    #[tokio::test]
    async fn not_acceptable_is_retried_once_with_wildcard_accept() {
        let (url, rx) = spawn_status_server(406, 2);
        let page = fetch_page_with_follow(&url, None).await.expect("fetch");
        assert!(page.ok, "retry with */* should succeed");
        assert_eq!(page.status, 200);
        let first = rx.recv().expect("first request").to_ascii_lowercase();
        assert!(first.contains("accept: text/html"));
        let second = rx.recv().expect("second request").to_ascii_lowercase();
        assert!(second.contains("accept: */*"), "retry should use wildcard Accept: {second}");
    }
}
