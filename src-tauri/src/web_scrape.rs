// src-tauri/src/web_scrape.rs
// 从 lib.rs 按域拆出（P4-1）：网页抓取/反劫持/正文提取。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

/// Key for URL content (web_scrape / web_fetch) — selector and the maxChars
/// bucket are part of the cache identity because they change the output.
pub(crate) fn page_cache_key(url: &str, selector: Option<&str>, max_chars: usize) -> String {
    let bucket = if max_chars <= 20000 {
        "20k"
    } else if max_chars <= 50000 {
        "50k"
    } else {
        "big"
    };
    cache_hash_key(&["page", url.trim(), selector.unwrap_or(""), bucket])
}

pub(crate) struct WebCache {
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
    pub(crate) fn get(&mut self, key: &str) -> Option<String> {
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
    pub(crate) fn set(&mut self, key: &str, value: &str, ttl_ms: u64) {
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
pub(crate) static WEB_CACHE: std::sync::OnceLock<StdMutex<WebCache>> = std::sync::OnceLock::new();

pub(crate) fn web_cache() -> &'static StdMutex<WebCache> {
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
pub(crate) fn strip_noise_tags(html: &str) -> String {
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
pub(crate) fn extract_by_selector(html: &str, selector: &str) -> Vec<String> {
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
pub(crate) fn strip_html_scrape(html: &str) -> String {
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
pub(crate) fn decode_basic_entities(s: &str) -> String {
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
pub(crate) fn extract_scrape_text(html: &str, selector: Option<&str>) -> String {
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
pub(crate) fn is_feed_body(body: &str) -> bool {
    static_regex!(feed_check_re, r"(?is)<(item|entry)>[\s\S]*?</(item|entry)>");
    feed_check_re().is_match(body)
}

// ── RSS parsing (原住 web_public_api.rs，P2-5 收敛刀随模块退役搬回本文件：
//    搜索编排与公共 API 解析器已单源 TS，只有 web_scrape 的 feed 格式化
//    还在 Rust 侧消费它) ──

pub(crate) struct RssItem {
    title: String,
    link: String,
    date: String,
    description: String,
}

pub(crate) fn clean_xml_text(s: &str) -> String {
    static_regex!(cdata_re, r"<!\[CDATA\[|\]\]>");
    static_regex!(tag_re, r"<[^>]+>");
    tag_re().replace_all(&cdata_re().replace_all(s, ""), "").trim().to_string()
}

/// Parse RSS/Atom <item>/<entry> blocks (no XML dependency, mirrors the
/// regex-based parsers in src/tools/impl/webSearch.ts).
pub(crate) fn parse_rss_items(xml: &str, max: usize) -> Vec<RssItem> {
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
pub(crate) fn format_feed_text(body: &str) -> String {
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

/// Compact a JSON body (capped by the caller). Falls back to the raw body
/// when it is not valid JSON. 2026-12-30: was pretty-printed with 2-space
/// indentation, which inflates the token cost of API payloads (wttr.in j1
/// 39k chars → 23k chars compact) and fills the model context with whitespace
/// that re-prefills on every later request.
pub(crate) fn format_json_body(body: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(v) => serde_json::to_string(&v).unwrap_or_else(|_| body.to_string()),
        Err(_) => body.to_string(),
    }
}

/// Cap a string at maxChars with a truncation marker.
pub(crate) fn truncate_text(text: &str, max_chars: usize) -> String {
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
pub(crate) async fn scrape_via_jina(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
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
pub(crate) async fn scrape_via_wayback(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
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
pub(crate) async fn scrape_via_firecrawl(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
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
pub(crate) async fn scrape_fallback(url: &str, proxy_url: Option<&str>) -> Result<Option<String>, String> {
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
pub(crate) fn extract_meta_refresh(html: &str) -> Option<(u32, String)> {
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
pub(crate) fn meta_refresh_delay_secs(content: &str) -> u32 {
    let digits: String = content.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().unwrap_or(0)
}

/// Redirect target only — the follow loop has no use for the delay.
pub(crate) fn extract_meta_refresh_url(html: &str) -> Option<String> {
    extract_meta_refresh(html).map(|(_, target)| target)
}

/// Resolve a possibly-relative meta-refresh target against the page URL.
pub(crate) fn resolve_redirect_target(base: &str, target: &str) -> String {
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
pub(crate) const HIJACK_VISIBLE_TEXT_MAX_CHARS: usize = 200;

/// meta refresh 延迟 ≤ 这个秒数才算「立即跳转」。劫持页用 0；站点自己的「我们搬家
/// 了」页通常给 5 秒以上并且带正文。
pub(crate) const HIJACK_META_REFRESH_MAX_DELAY_SECS: u32 = 3;

/// JS 跳转赋值只在文档头部这么多个字符内找。劫持页的跳转脚本紧跟 <head>；正文
/// 中间的 location.href 更可能是正常站点自己的跳转或分享控件。
pub(crate) const HIJACK_JS_SCAN_CHARS: usize = 4096;

/// 多标签公共后缀表。默认规则是「最后一段是公共后缀」（`*.tld`），这在
/// `github.co.uk` vs `evil.co.uk` 上会把两个不同站点算成同一个 registrable
/// domain，从而漏判后缀拼接钓鱼；表里的条目让这些需要多切一段。
///
/// 收录标准：只收**确定**属于公共后缀的域。宁可不收（漏判，安全方向），也不误收
/// （把同一个站点拆成不同 registrable domain，造成误杀）。不引 psl crate 是为了
/// 不给判定层增加依赖面——这里越少依赖越好审计，表的规模本来也只有几十条。
pub(crate) const MULTI_LABEL_PUBLIC_SUFFIXES: &[&str] = &[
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
pub(crate) fn hijack_blockpage_patterns() -> &'static [&'static regex::Regex] {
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
pub(crate) fn url_host(url: &str) -> Option<String> {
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
pub(crate) fn registrable_domain(host: &str) -> String {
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
pub(crate) fn same_registrable_site(a: &str, b: &str) -> bool {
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
pub(crate) fn is_html_content_type(content_type: &str) -> bool {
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
pub(crate) fn visible_text_len(html: &str) -> usize {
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
pub(crate) fn immediate_offsite_redirect_host(probe: &HijackProbe, base_host: &str) -> Option<String> {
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
pub(crate) async fn fetch_page_with_follow(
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
pub(crate) async fn web_scrape(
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
    fn json_body_compacts_and_passes_through_invalid() {
        assert_eq!(format_json_body("{\n  \"a\": 1,\n  \"b\": [2, 3]\n}"), "{\"a\":1,\"b\":[2,3]}");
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
pub(crate) async fn web_fetch(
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
pub(crate) async fn web_fetch_probe(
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
pub(crate) fn is_textual_content_type(content_type: &str) -> bool {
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

pub(crate) fn strip_html_full(html: &str) -> String {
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
