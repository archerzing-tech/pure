// src-tauri/src/http_client.rs
// 从 lib.rs 按域拆出（P4-1）：HTTP 客户端/代理/TLS/LLM 连接探测。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

#[cfg(test)]
pub(crate) static TEST_HOME_LOCK: std::sync::OnceLock<StdMutex<()>> = std::sync::OnceLock::new();

#[cfg(test)]
pub(crate) fn test_home_lock() -> &'static StdMutex<()> {
    TEST_HOME_LOCK.get_or_init(|| StdMutex::new(()))
}

/// 测试临时目录名用的标签：线程名在 Windows 上是 `模块::用例`，冒号属非法文件
/// 名（Os error 123）——直接拿去拼目录，这一族的会话落盘测试全红，还会毒化
/// test_home_lock 级联出 PoisonError（2026-11-28 Windows 实测 8 例）。
#[cfg(test)]
pub(crate) fn test_tmp_tag() -> String {
    std::thread::current()
        .name()
        .unwrap_or("test")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

pub(crate) fn build_http_client(timeout: std::time::Duration, proxy_url: Option<&str>) -> Result<reqwest::Client, String> {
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
pub(crate) fn build_llm_stream_client_resolved(resolved_proxy: Option<&str>) -> Result<reqwest::Client, String> {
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
pub(crate) fn llm_stream_clients(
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
pub(crate) static TLS_VERIFY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn tls_verify_enabled() -> bool {
    TLS_VERIFY.load(std::sync::atomic::Ordering::Relaxed)
}

pub(crate) fn clear_llm_stream_client_cache() {
    if let Ok(mut map) = llm_stream_clients().lock() {
        map.clear();
    }
}

/// Settings → 网络代理: the WebView owns the persisted config (localStorage /
/// config.json), so it pushes the flag at startup and on every save.
#[tauri::command]
pub(crate) fn set_tls_verify(enabled: bool) -> Result<(), String> {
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
pub(crate) fn reset_llm_stream_clients() -> Result<(), String> {
    clear_llm_stream_client_cache();
    Ok(())
}

pub(crate) fn cached_llm_stream_client(proxy_spec: Option<&str>) -> Result<reqwest::Client, String> {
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
pub(crate) fn evict_llm_stream_client(proxy_spec: Option<&str>) {
    let resolved = effective_proxy_url(proxy_spec.unwrap_or(""));
    let key = resolved.unwrap_or_else(|| "direct".to_string());
    if let Ok(mut map) = llm_stream_clients().lock() {
        map.remove(&key);
    }
}

/// Shared tail of every client builder: apply the optional proxy, then build.
pub(crate) fn finalize_http_client(mut builder: reqwest::ClientBuilder, proxy_url: Option<&str>) -> Result<reqwest::Client, String> {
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
pub(crate) const SYSTEM_PROXY_MARKER: &str = "system://";

/// Resolve a WebView proxy spec into a concrete, auth-injected proxy URL, or
/// None for direct. Empty → None (reqwest / child processes then fall back to
/// the standard proxy env vars automatically). `system://` → the OS system
/// proxy (macOS scutil / Windows registry), or None when unset. Anything else
/// → the literal manual URL. Auth injection reuses resolve_proxy_auth so a
/// manual username/password still applies; the OS proxy URL carries no
/// username, so it passes through untouched.
pub(crate) fn effective_proxy_url(spec: &str) -> Option<String> {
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
pub(crate) fn system_proxy_url_from(os: &Option<(String, String, String, &'static str)>) -> Option<String> {
    let (scheme, host, port, _) = os.as_ref()?;
    Some(if port.is_empty() {
        format!("{scheme}{host}")
    } else {
        format!("{scheme}{host}:{port}")
    })
}

pub(crate) fn detect_system_proxy_url_uncached() -> Option<String> {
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
pub(crate) static SYSTEM_PROXY_CACHE: std::sync::Mutex<Option<(std::time::Instant, Option<String>)>> = std::sync::Mutex::new(None);
pub(crate) const SYSTEM_PROXY_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);

pub(crate) fn resolve_system_proxy_url() -> Option<String> {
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
pub(crate) fn refresh_system_proxy_cache() {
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

pub(crate) fn valid_proxy_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    ["http://", "https://", "socks5://", "socks5h://"].iter().any(|prefix| lower.starts_with(prefix))
}

/// Rust secret slot holding the proxy password (desktop only). The username
/// travels with the proxy URL from the WebView; the password never does — it
/// is stored in ~/.pure/secrets.json and injected here just before use.
pub(crate) const PROXY_PASSWORD_SECRET_KEY: &str = "proxy.password";

/// Fill the missing password into a proxy URL whose username is already
/// embedded (`scheme://user@host:port` → `scheme://user:pass@host:port`).
/// Leaves the URL untouched when it already carries a password, has no
/// username, or no password is stored. reqwest percent-decodes the embedded
/// credentials, so reserved characters round-trip correctly.
pub(crate) fn resolve_proxy_auth(proxy_url: &str) -> String {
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
pub(crate) fn inject_proxy_password(proxy_url: &str, password: Option<&str>) -> String {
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
pub(crate) struct LlmConnectionProbe {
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
pub(crate) fn models_url_for(base_url: &str, anthropic: bool) -> String {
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
pub(crate) async fn probe_llm_endpoint(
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
pub(crate) async fn test_llm_connection(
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
pub(crate) struct ProxyProbe {
    ok: bool,
    latency_ms: u64,
    error: String,
}

#[tauri::command]
pub(crate) async fn probe_proxy(proxy_url: String) -> Result<ProxyProbe, String> {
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
pub(crate) async fn warm_llm_route(proxy_spec: Option<&str>, base_url: &str) -> Option<u128> {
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
pub(crate) static LLM_INFLIGHT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub(crate) fn llm_inflight() -> usize {
    LLM_INFLIGHT.load(std::sync::atomic::Ordering::SeqCst)
}

/// RAII 计数守卫：chat_stream 的每一条退出路径（正常完成/错误/取消）都经
/// Drop 归还计数，与 ChatCancelGuard 同纪律。
pub(crate) struct LlmInflightGuard;

impl Drop for LlmInflightGuard {
    fn drop(&mut self) {
        LLM_INFLIGHT.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// 预热 tick 的跳过判定（纯函数，可单测）：在飞流式请求存在时让路；没配
/// 端点（初始化早期）无事可做。
pub(crate) fn warm_skip_reason(inflight: usize, base_url: &str) -> Option<&'static str> {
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
pub(crate) async fn warm_llm_routes(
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
