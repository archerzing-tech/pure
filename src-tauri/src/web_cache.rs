// src-tauri/src/web_cache.rs
// 从 lib.rs 按域拆出（P4-1）：Web/瓦片/预览资源缓存。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  Web tool result cache (~/.pure/cache/web-cache.json)
//  Shared TTL cache for web_search / web_public_api / web_scrape / web_fetch
//  results — the SAME file and key scheme as the Node CLI (src/adapter/node/
//  webCache.ts, FNV-1a over the same key parts), so CLI and GUI share warm
//  results instead of each paying the free-tier quota. Bounded (200 entries,
//  oldest-first eviction, per-value size cap), corrupt-file tolerant,
//  PURE_WEB_CACHE=off disables, PURE_CACHE_DIR overrides the base dir.
// ═══════════════════════════════════════════════════════════════════════════════

pub(crate) const WEB_CACHE_MAX_ENTRIES: usize = 200;
/// 180_000 bytes = the largest UTF-8 shape 60k all-CJK chars can produce —
/// the TS mirror caps at MAX_VALUE_CHARS = 60_000 (UTF-16 units), so both
/// sides of the shared cache file accept the same page without re-truncating
/// each other. A shortened value carries TRUNCATION_MARKER (kept inside the
/// cap) instead of passing silently as the full page.
pub(crate) const WEB_CACHE_MAX_VALUE_BYTES: usize = 180_000;
pub(crate) const WEB_CACHE_TRUNCATION_MARKER: &str = "\n\n[cache copy truncated - re-run the tool for the full text]";
pub(crate) const PAGE_TTL_MS: u64 = 60 * 60 * 1000;

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub(crate) struct CacheRecord {
    pub(crate) v: String,
    /// Epoch ms when the record was written.
    pub(crate) t: u64,
    /// TTL in ms — records past t+ttl are expired.
    pub(crate) ttl: u64,
}

/// FNV-1a 64-bit — byte-identical to the Node side's fnv1a64 (webCache.ts) so
/// CLI and GUI produce the same cache keys for the same query/URL.
pub(crate) fn fnv1a64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    h
}

pub(crate) fn cache_hash_key(parts: &[&str]) -> String {
    format!("{:x}", fnv1a64(&parts.join("\0")))
}

pub(crate) fn web_cache_file() -> PathBuf {
    let base =
        std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("web-cache.json")
}

pub(crate) fn web_cache_enabled() -> bool {
    web_cache_enabled_with(std::env::var("PURE_WEB_CACHE").ok().as_deref())
}

/** The flag semantics, pure so tests can pin it without touching process env
 *  (env is process-global; parallel tests must not race on it). Enabled by
 *  default; an EXPLICIT empty string disables — `PURE_WEB_CACHE=` is the user
 *  turning it off on purpose, which is a different value from unset. This
 *  matches the Node webCacheEnabled (`flag !== ''` guard); the previous
 *  `unwrap_or_default` flattened unset and empty into one value and silently
 *  diverged from Node on the empty case (2026-11-08 两端分叉盘点刀 ⑧). */
pub(crate) fn web_cache_enabled_with(flag: Option<&str>) -> bool {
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

pub(crate) const MAP_TILE_CACHE_DEFAULT_MAX_BYTES: u64 = 200 * 1024 * 1024;

pub(crate) fn map_tile_cache_dir() -> PathBuf {
    let base = std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("map-tiles")
}

pub(crate) fn map_tile_cache_path(url: &str) -> PathBuf {
    map_tile_cache_dir().join(format!("{:x}.png", fnv1a64(url)))
}

pub(crate) const MAP_TILE_MAX_BYTES: usize = 8 * 1024 * 1024;

pub(crate) fn map_tile_mime(bytes: &[u8]) -> Option<&'static str> {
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
pub(crate) struct MapTilePayload {
    data: String,
    mime: String,
}

pub(crate) fn map_tile_payload(bytes: &[u8]) -> Result<MapTilePayload, String> {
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
pub(crate) fn evict_dir_oldest_first(dir: &PathBuf, max_bytes: u64) {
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
pub(crate) fn evict_map_tile_cache(dir: &PathBuf, max_bytes: u64) {
    evict_dir_oldest_first(dir, max_bytes)
}

/// Reused map-tile clients, keyed by the RESOLVED proxy URL ("direct" when
/// none). One map generation fires 30+ concurrent tile fetches; building a
/// fresh client per call threw away every pooled connection and paid a full
/// DNS+TCP+TLS handshake per tile (worst case behind a proxy/gateway). Same
/// precedent as llm_stream_clients. Cleared together with it on TLS-verify
/// changes so no client keeps the previous policy.
pub(crate) fn map_tile_clients(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, reqwest::Client>> {
    static CLIENTS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, reqwest::Client>>> =
        std::sync::OnceLock::new();
    CLIENTS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Throttle for the O(n) directory eviction scan: one full read_dir+metadata
/// pass per written tile stalls the async runtime on caches with tens of
/// thousands of files (200MB budget). Every 64th miss runs the scan instead —
/// worst-case overshoot is 64 tiles ≈ a few MB against a 200MB budget.
pub(crate) fn map_tile_evict_tick() -> bool {
    static WRITES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 64 == 0
}

/// Fetch one map tile, serving it from the local disk cache when available and
/// otherwise fetching + caching it. Only real image bytes are cached, so an HTML
/// block page or JSON error can never poison the offline tile cache.
#[tauri::command]
pub(crate) async fn fetch_map_tile(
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

pub(crate) const PREVIEW_ASSET_CACHE_DEFAULT_MAX_BYTES: u64 = 512 * 1024 * 1024;
pub(crate) const PREVIEW_ASSET_MAX_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const PREVIEW_ASSET_FETCH_TIMEOUT_SECS: u64 = 30;

pub(crate) fn preview_asset_cache_dir() -> PathBuf {
    let base = std::env::var("PURE_CACHE_DIR").unwrap_or_else(|_| format!("{}/.pure", pure_home_dir()));
    PathBuf::from(base).join("cache").join("preview-assets")
}

pub(crate) fn preview_asset_base(url: &str) -> String {
    format!("{:x}", fnv1a64(url))
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct PreviewAssetMeta {
    file: String,
    mime: String,
}

/// Cache hit = sidecar exists AND the named file is still on disk. A sidecar
/// whose file was evicted just means "refetch", never a broken path.
pub(crate) fn preview_asset_cached(url: &str) -> Option<(PathBuf, String)> {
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
pub(crate) fn preview_asset_extension(url: &str, mime: &str, bytes: &[u8]) -> String {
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

pub(crate) fn preview_asset_mime(url: &str, content_type: Option<&str>) -> String {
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
pub(crate) fn preview_asset_is_html(bytes: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(256)])
        .trim_start()
        .to_ascii_lowercase();
    head.starts_with("<!doctype html") || head.starts_with("<html")
}

/// Only public http(s) targets. The card is model-generated code running in a
/// privileged bridge; without this it could use the host to reach the user's
/// router, metadata endpoint or local services. Redirects are followed by
/// reqwest, so this is a literal-address guard, not a DNS-rebinding defense.
pub(crate) fn preview_asset_url_allowed(raw: &str) -> bool {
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

pub(crate) fn preview_asset_evict_tick() -> bool {
    static WRITES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 32 == 0
}

/// Cache one preview asset and return its absolute path. The WebView converts
/// that path to asset:// itself (assetUrlFor), so the bytes never cross IPC.
#[tauri::command]
pub(crate) async fn cache_preview_asset(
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
pub(crate) fn map_tile_debug_log(url: &str, proxy_url: Option<&str>, outcome: &str, ms: u64, err: &str) {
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
pub(crate) async fn map_tile_cache_usage() -> Result<serde_json::Value, String> {
    run_blocking(map_tile_cache_usage_impl).await
}

pub(crate) fn map_tile_cache_usage_impl() -> Result<serde_json::Value, String> {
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
pub(crate) async fn clear_map_tile_cache() -> Result<serde_json::Value, String> {
    run_blocking(clear_map_tile_cache_impl).await
}

pub(crate) fn clear_map_tile_cache_impl() -> Result<serde_json::Value, String> {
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
