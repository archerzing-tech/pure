// src-tauri/src/web_io.rs
// 从 lib.rs 按域拆出（P4-1）：Web 搜索抓取原语与编码。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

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
pub(crate) const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.54 Safari/537.36";

#[cfg(not(target_os = "windows"))]
pub(crate) const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.54 Safari/537.36";

// 浏览器式 Accept：reqwest 不像 curl/undici 那样自带 `Accept: */*`，缺了它
// 部分站点（内容协商严格的站点、反爬网关）会直接回 406 Not Acceptable。
pub(crate) const BROWSER_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,text/plain;q=0.7,*/*;q=0.5";
// ── Charset-aware HTTP body decoding ──
// `Response::text()` only honors a Content-Type charset when one is declared
// and silently assumes UTF-8 otherwise — GBK/GB2312 pages (common on Chinese
// sites) then decode as mojibake. The charset is resolved in priority order:
// Content-Type header charset → HTML <meta> charset sniff → UTF-8. Mirrors
// readResponseText in src/adapter/node/NodeToolAdapter.ts.

/// Extract the charset parameter from a Content-Type header, if declared.
pub(crate) fn charset_from_content_type(content_type: &str) -> Option<String> {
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
pub(crate) fn sniff_html_charset(head: &[u8]) -> Option<String> {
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
pub(crate) fn decode_bytes_with_label(bytes: &[u8], label: Option<&str>) -> String {
    let encoding = label
        .filter(|l| !is_utf8_family_label(l))
        .and_then(|l| encoding_rs::Encoding::for_label(l.as_bytes()));
    let (decoded, _) = match encoding {
        Some(enc) => enc.decode_with_bom_removal(bytes),
        None => encoding_rs::UTF_8.decode_with_bom_removal(bytes),
    };
    decoded.into_owned()
}

pub(crate) async fn response_text_with_charset(resp: reqwest::Response) -> Result<String, String> {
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

pub(crate) fn is_utf8_family_label(label: &str) -> bool {
    matches!(
        label.to_ascii_lowercase().as_str(),
        "utf-8" | "utf8" | "us-ascii" | "ascii" | "iso-8859-1" | "iso8859-1" | "latin1" | "latin-1"
    )
}

/// True when the query contains CJK ideographs (CJK Unified Ideographs, CJK
/// Extension A, and CJK Compatibility Ideographs) — the trigger for routing a
/// search through the China Bing backend (cn.bing.com) first. Mirrored by
/// NodeToolAdapter.ts `containsCJK`; both sides have matching tests.
pub(crate) fn is_chinese_query(query: &str) -> bool {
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
pub(crate) struct PageFetchOutcome {
    pub(crate) status: u16,
    /// redirect follow 后落点（cookie 域归属与劫持检测要用）。
    pub(crate) final_url: String,
    pub(crate) content_type: String,
    /// 原始 Set-Cookie 头（多值逗号连接）：jar 的管理权在 TS 侧——本原语
    /// 不带 cookie store（reqwest 默认即无），否则两侧 jar 会打架。
    pub(crate) set_cookie: Option<String>,
    /// body 字节 base64 过 IPC（charset 解码在 TS 单源——GBK 页必须活着过桥）。
    pub(crate) body_base64: String,
}

/// Bare page-fetch primitive for the TS web-search single source.
#[tauri::command]
pub(crate) async fn fetch_page(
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
pub(crate) async fn web_cache_get(key: String) -> Option<String> {
    run_blocking(move || Ok(web_cache().lock().unwrap().get(&key)))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub(crate) async fn web_cache_set(key: String, value: String, ttl_ms: u64) {
    let _ = run_blocking(move || {
        web_cache().lock().unwrap().set(&key, &value, ttl_ms);
        Ok::<(), String>(())
    })
    .await;
}

/// Minimal percent-encoding for URL path/query components (RFC 3986 unreserved
/// + %XX for the rest). web_scrape 的 wayback 兜底在用；此前住搜索栈旁边
/// 被连带删过一轮，实际是 scrape 链的依赖。
pub(crate) fn urlencoding(s: &str) -> String {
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

pub(crate) fn html_decode(s: &str) -> String {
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
pub(crate) fn decode_numeric_entities(s: &str) -> String {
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
        // home 注入固定值：测试并行修改进程 HOME 会造成随机假红（Windows CI 实测）。
        let ws = temp_workspace("tilde");
        let sep = std::path::MAIN_SEPARATOR;
        let home = if cfg!(windows) { r"C:\Users\pure-tester" } else { "/Users/pure-tester" };
        let r = resolve_with_home(&ws, &format!("~{sep}pure-tilde-probe.txt"), home).unwrap();
        assert!(r.is_absolute(), "{}", r.display());
        // Windows 的 canonicalize 会给绝对路径加 `\\?\` 前缀，拿纯 HOME 直接
        // starts_with 会假红；两边都归一掉 verbatim 前缀再比（2026-11-28 实测）。
        let strip_verbatim = |p: &str| p.trim_start_matches(r"\\?\").to_string();
        assert!(
            strip_verbatim(&r.to_string_lossy()).starts_with(&strip_verbatim(home)),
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
