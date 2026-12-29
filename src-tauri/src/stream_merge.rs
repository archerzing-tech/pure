// src-tauri/src/stream_merge.rs
// 从 lib.rs 按域拆出（P4-1）：命令/下载流式输出合并与取消。
// 行为不变；依赖 crate 根导入，条目 pub(crate) 供根部/同级模块复用。

#![allow(unused_imports)]

use crate::*;

/// Track running shell commands (keyed by the LLM tool-call id) so the GUI can
/// cancel one mid-run: execute_command_stream registers the child pid when it
/// starts and removes it when it exits; kill_command SIGKILLs the process
/// group. The child is spawned with process_group(0), so its pgid equals its
/// pid and killing the group takes down sh plus any grandchildren (npm
/// install, cargo build, …) instead of orphaning them.
pub(crate) type CommandRegistry = StdMutex<BTreeMap<String, u32>>;

// Track in-flight LLM streaming requests (keyed by a per-call request id) so
// the GUI can abort one mid-stream: chat_stream registers a oneshot cancel
// Sender under `requestId` when it starts and removes it when it finishes
// (via ChatCancelGuard, which fires on every exit path); a Stop click calls
// cancel_chat_stream, which sends on that channel. The stream loop then
// selects on it and bails out of the SSE read immediately — instead of the
// abandoned task lingering (generating AND billing output tokens) until the
// idle timeout. Mirror of the CommandRegistry pattern above.
pub(crate) type ChatStreamRegistry = Arc<StdMutex<BTreeMap<String, tokio::sync::oneshot::Sender<()>>>>;

// Track in-flight native downloads (download_file_stream, keyed by the LLM
// tool-call id) so a Stop can abort the transfer: a download has no child pid
// to SIGKILL, so the registry holds a oneshot cancel channel instead and the
// download's request/chunk awaits select on it. kill_command checks this
// registry after CommandRegistry, so the GUI keeps a single kill entry point.
// A NEWTYPE over the same map shape as ChatStreamRegistry (the register/
// cancel helpers are shared): tauri's manage() is keyed by concrete type, so
// managing a second instance of the bare alias would panic at startup.
pub(crate) type CancelMap = ChatStreamRegistry;
#[derive(Clone, Default)]
pub(crate) struct DownloadCancelRegistry(pub(crate) CancelMap);

/// Spawn `sh -c <command>` in its own process group (Unix) so a cancellation
/// can kill the whole command tree. process_group(0) makes the child its own
/// group leader (pgid == pid), which is what kill_process_group targets.
pub(crate) fn spawn_shell_command(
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
pub(crate) fn kill_process_group(pid: i32) -> std::io::Result<()> {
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
pub(crate) fn kill_process_group(pid: i32) -> std::io::Result<()> {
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
pub(crate) struct StreamLineSplitter {
    pending: Vec<u8>,
}

/// One streamed chunk: `progress` marks a lone-`\r` redraw (the GUI replaces its
/// last progress line) vs a normal `\n`-terminated line (the GUI appends).
pub(crate) struct StreamLine {
    pub(crate) line: String,
    pub(crate) progress: bool,
}

pub(crate) fn trim_trailing_ws(slice: &[u8]) -> &[u8] {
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
    pub(crate) fn new() -> Self {
        Self { pending: Vec::new() }
    }

    /// Feed freshly-read bytes; returns the complete chunks they produced.
    pub(crate) fn push(&mut self, bytes: &[u8]) -> Vec<StreamLine> {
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
    pub(crate) fn finish(&mut self) -> Vec<StreamLine> {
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
pub(crate) const COMMAND_LINE_FLUSH_MS: u128 = 100;
pub(crate) const COMMAND_LINE_FLUSH_BYTES: usize = 8 * 1024;

pub(crate) struct LineBatch {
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
pub(crate) fn send_line_batch(ch: &Channel<String>, kind: &str, content: &str, progress: bool) -> bool {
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
pub(crate) fn unwrap_clixml_if_windows(text: String) -> String {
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
pub(crate) fn clixml_lines(text: String) -> Vec<StreamLine> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split('\n')
        .map(|line| StreamLine { line: line.to_string(), progress: false })
        .collect()
}

/// Guard against a document that never closes (a tool that merely prints
/// lines starting with `<Objs` would otherwise buffer the whole stream).
pub(crate) const CLIXML_STREAM_BUFFER_CAP: usize = 1024 * 1024;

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
pub(crate) struct StreamClixmlFilter {
    stderr: bool,
    pending: Option<String>,
}

impl StreamClixmlFilter {
    pub(crate) fn new(stderr: bool) -> Self {
        #[cfg(not(windows))]
        let stderr = false;
        Self { stderr, pending: None }
    }

    pub(crate) fn feed(&mut self, chunks: Vec<StreamLine>) -> Vec<StreamLine> {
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

    pub(crate) fn flush(&mut self) -> Vec<StreamLine> {
        match self.pending.take() {
            Some(buf) => clixml_lines(unwrap_clixml_if_windows(buf)),
            None => Vec::new(),
        }
    }
}

/// Drain one command pipe through StreamLineSplitter, pushing lines to the
/// Channel batched (see LineBatch) as `{ "type": <kind>, "content": ... }`.
pub(crate) async fn stream_pipe_lines<R>(raw: R, ch: Channel<String>, kind: &'static str)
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
pub(crate) async fn execute_command_stream_inner(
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
pub(crate) async fn execute_command_stream(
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
pub(crate) fn expand_download_path(spec: &str, workspace: &str, home: &str) -> String {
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
pub(crate) async fn download_file_stream(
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
pub(crate) async fn kill_command(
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
pub(crate) async fn create_directory(workspace: String, path: String) -> Result<String, String> {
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
pub(crate) async fn diff_files(workspace: String, path_a: String, path_b: String) -> Result<String, String> {
    run_blocking(move || diff_files_impl(workspace, path_a, path_b)).await
}

pub(crate) fn diff_files_impl(workspace: String, path_a: String, path_b: String) -> Result<String, String> {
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
