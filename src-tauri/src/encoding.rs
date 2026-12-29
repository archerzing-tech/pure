// src-tauri/src/encoding.rs
// 从 lib.rs 按域拆出（P4-1）：文件文本提取与编码解码（docx/xlsx/pdf/rtf/CLIXML）。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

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
pub(crate) const MAX_READ_BYTES: u64 = 64 * 1024 * 1024;
/// search_files skips files above this size (they would dominate the scan).
pub(crate) const MAX_SEARCH_FILE_BYTES: u64 = 32 * 1024 * 1024;

pub(crate) fn hex_digit(b: u8) -> u8 {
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
pub(crate) fn strip_ansi(s: &str) -> String {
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
pub(crate) fn decode_text_bytes(bytes: &[u8]) -> String {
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
pub(crate) fn xml_text_in_tag(xml: &str, tag: &str) -> String {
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
pub(crate) fn zip_entry_xml_text(bytes: &[u8], entry: &str, tag: &str) -> Option<String> {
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
pub(crate) fn zip_entries_xml_text(bytes: &[u8], predicate: impl Fn(&str) -> bool, tag: &str) -> Option<String> {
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
pub(crate) fn zip_read_text<R: std::io::Read + std::io::Seek>(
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
pub(crate) fn push_xml_ref(bytes: &[u8], out: &mut String) {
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

pub(crate) fn unescape_xml(raw: &str) -> String {
    quick_xml::escape::unescape(raw)
        .map(|cow| cow.into_owned())
        .unwrap_or_else(|_| raw.to_string())
}

/// `<si>` entries of sharedStrings.xml, rich-text runs joined.
pub(crate) fn xlsx_shared_strings(xml: &str) -> Vec<String> {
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
pub(crate) fn xlsx_sheet_names(xml: &str) -> Vec<String> {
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
pub(crate) fn xlsx_sheet_text(xml: &str, shared: &[String]) -> String {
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
pub(crate) fn worksheet_entry_index(name: &str) -> Option<usize> {
    name.strip_prefix("xl/worksheets/sheet")?
        .strip_suffix(".xml")?
        .parse()
        .ok()
}

/// Extract text from an xlsx/xlsm workbook. The old sharedStrings-only path
/// missed inline strings (SheetJS writes those by default) and numeric cells,
/// so those workbooks came back as an empty file. Reads every worksheet and
/// keeps the sheet name ahead of its rows.
pub(crate) fn xlsx_extract_text(bytes: &[u8]) -> (String, String) {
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
pub(crate) fn pdf_streams(bytes: &[u8]) -> Vec<Vec<u8>> {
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
pub(crate) fn inflate_pdf_stream(stream: &[u8]) -> Option<Vec<u8>> {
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

pub(crate) fn is_ascii_text(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(|&b| b == b'\n' || b == b'\r' || b == b'\t' || (0x20..=0x7E).contains(&b))
}

pub(crate) fn looks_like_pdf_content(text: &str) -> bool {
    text.contains("Tj") || text.contains("TJ") || text.contains("BT") || text.contains("Tf")
}

pub(crate) fn hex_to_units(hex: &str) -> Vec<u16> {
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

pub(crate) fn parse_pdf_cmap(data: &[u8]) -> BTreeMap<u16, Vec<u16>> {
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
pub(crate) fn read_pdf_string(bytes: &[u8], i: usize, cmaps: &[BTreeMap<u16, Vec<u16>>]) -> (String, usize) {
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
pub(crate) fn pdf_content_text(content: &[u8], cmaps: &[BTreeMap<u16, Vec<u16>>]) -> String {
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
pub(crate) fn pdf_extract_text(bytes: &[u8]) -> (String, String) {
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
pub(crate) fn rtf_extract_text(bytes: &[u8]) -> String {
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
pub(crate) fn looks_binary(bytes: &[u8]) -> bool {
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

pub(crate) fn describe_binary(bytes: &[u8]) -> &'static str {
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
pub(crate) fn extract_file_text(bytes: &[u8], path: &std::path::Path) -> (String, String) {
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
pub(crate) fn decode_process_output(bytes: &[u8]) -> String {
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
pub(crate) fn unwrap_clixml(stderr: String) -> String {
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
pub(crate) fn decode_clixml_escapes(text: &str) -> String {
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
pub(crate) fn normalize_powershell_stderr(bytes: &[u8]) -> String {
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
