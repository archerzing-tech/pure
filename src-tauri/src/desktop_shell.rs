// src-tauri/src/desktop_shell.rs
// 从 lib.rs 按域拆出（P4-1）：图标/打开路径/通知/托盘/错误日志。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

// ═══════════════════════════════════════════════════════════════════════════════
//  Open Path (clickable transcript paths → Finder / default app)
// ═══════════════════════════════════════════════════════════════════════════════/// True for the URL schemes that should be handed to the system browser or
/// mail client. Keep this allowlist narrow: `open_path` is exposed to the
/// WebView and must not become a generic URI launcher.
pub(crate) fn is_external_open_url(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

/// Reject unsupported URI schemes while allowing normal POSIX paths and
/// Windows drive paths (`C:\\...`).
pub(crate) fn has_unsupported_uri_scheme(raw: &str) -> bool {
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
pub(crate) fn decode_file_uri_path(value: &str) -> Option<String> {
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
pub(crate) fn parse_linux_icon_value(value: &str) -> Option<String> {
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
pub(crate) fn linux_theme_icon_path(name: &str) -> Option<PathBuf> {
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
pub(crate) fn linux_icon_data(path: &str) -> Result<String, String> {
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
pub(crate) fn windows_icon_data(path: &str) -> Result<String, String> {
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
pub(crate) async fn get_file_icon(path: String) -> Result<String, String> {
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
pub(crate) async fn open_path(path: String) -> Result<(), String> {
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
pub(crate) fn reveal_target(raw: &str) -> Option<String> {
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
pub(crate) struct RevealOutcome {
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
pub(crate) async fn reveal_path(path: String) -> Result<RevealOutcome, String> {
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
pub(crate) struct TurnNotification {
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
pub(crate) async fn send_turn_notification(app: tauri::AppHandle, notification: TurnNotification) -> Result<(), String> {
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
pub(crate) fn record_notification_error(message: &str) {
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
pub(crate) fn set_dock_badge(app: tauri::AppHandle, count: u32) {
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
pub(crate) struct TraySessionItem {
    id: String,
    title: String,
}

// The tray icon handle lives in managed state so the menu can be rebuilt
// (set_menu) whenever the running-session set changes. The frontend owns the
// session state; Rust only renders what it is handed.
#[derive(Default)]
pub(crate) struct TrayHandle(pub(crate) StdMutex<Option<tauri::tray::TrayIcon>>);

// Mirror of the latest pushed running-session snapshot (the same pushes that
// rebuild the menu). The close handler (on_window_event below) reads it to
// decide hide-vs-quit without owning session state itself.
#[derive(Default)]
pub(crate) struct TraySessions(pub(crate) StdMutex<Vec<TraySessionItem>>);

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
pub(crate) struct NapToken(objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>);
// SAFETY：activity token 是 NSProcessInfo 颁发的透明句柄，beginActivity/
// endActivity 本身线程安全；跨线程持有只为配对释放，不借它碰任何 UI 对象。
// （tauri 的 manage 要求 Send+Sync，而 Retained<ProtocolObject> 默认两者皆无。）
#[cfg(target_os = "macos")]
unsafe impl Send for NapToken {}
#[cfg(target_os = "macos")]
unsafe impl Sync for NapToken {}
#[cfg(not(target_os = "macos"))]
pub(crate) type NapToken = ();

#[derive(Default)]
pub(crate) struct NapGuard(StdMutex<Option<NapToken>>);

pub(crate) fn update_nap_guard(app: &tauri::AppHandle) {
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
pub(crate) enum CloseDisposition {
    BackgroundAndHint,
    Quit,
    Close,
}

/// One append-only line per shutdown decision into ~/.pure/exit_audit.log
/// (epoch-ms, same clock as the session ledger). A crash leaves an .ips; a
/// clean exit leaves nothing — this is the nothing-catcher, so a "pure 闪退"
/// report can be answered by reading one file instead of unified-log
/// archaeology. Never panics, never blocks shutdown on failure.
pub(crate) fn audit_exit(reason: &str) {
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

pub(crate) fn format_audit_line(ts_ms: u128, reason: &str) -> String {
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
pub(crate) fn gui_error_log(entries: Vec<String>) {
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
pub(crate) fn set_webview_occlusion_detection(window: tauri::WebviewWindow, enabled: bool) -> Result<bool, String> {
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
pub(crate) fn webview_frame_nudge(window: tauri::WebviewWindow) -> Result<bool, String> {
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
pub(crate) const ERROR_LOG_ROTATE_BYTES: u64 = 1_000_000;
/// 字段截断上限——与 TS 侧 ERROR_LOG_FIELD_CAP 同值(4000)。
pub(crate) const ERROR_LOG_FIELD_CAP_CHARS: usize = 4000;

/// 超限整文件让位给 .old(同名 .old 直接覆盖,只保一代)。失败静默——轮转
/// 永远不能阻断写入主路径。
pub(crate) fn rotate_error_log_if_needed_max(path: &str, max_bytes: u64) {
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
pub(crate) fn append_error_log_line_at(line: &str, path: &str, max_bytes: u64) {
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
pub(crate) fn truncate_error_field(s: &str) -> String {
    s.chars().take(ERROR_LOG_FIELD_CAP_CHARS).collect()
}

/// 错误台账四源之一:Rust panic 落同一份 JSONL(source:"rust")。GUI 进程里
/// Rust 侧的崩溃此前只有 console/系统日志,调测时与页面错误对不上账;钩子
/// 在 setup 里进程级安装一次。台账自身永不 panic:全 best-effort,序列化
/// 失败退化成固定占位行。
pub(crate) fn install_panic_error_hook() {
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

pub(crate) fn close_disposition(running_sessions: usize, open_windows: usize) -> CloseDisposition {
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
pub(crate) fn update_tray_sessions(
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
pub(crate) fn show_all_windows(app: &tauri::AppHandle) {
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
