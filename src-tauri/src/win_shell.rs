//! Windows shell plumbing moved verbatim from lib.rs (2026-12-14 clean-up).
//! Call sites in lib.rs resolve these names through a `use win_shell::{...}`
//! re-bind at the crate root; the twin-lock tests stay in lib.rs untouched.

#[allow(unused_imports)]
use base64::Engine as _;
#[allow(unused_imports)]
use std::process::Stdio;

type TokioCommand = tokio::process::Command;

// ── Silent child processes ──
// A Windows GUI app has no attached console, so every console child (cmd,
// git, node, powershell, …) spawns a fresh console window that flashes on
// screen for each tool call. CREATE_NO_WINDOW hides it. Both wrappers are
// no-ops on Unix/macOS, so call sites use them everywhere.
#[cfg(windows)]
use std::os::windows::process::CommandExt as _;

// CREATE_NO_WINDOW — Windows flag that suppresses the console window a child
// process would otherwise open when the parent GUI app has no console.
#[allow(dead_code)] // only referenced from cfg(windows) bodies
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[allow(unused_mut)] // mut is only used by the cfg(windows) body
pub(crate) fn silent_child(mut cmd: std::process::Command) -> std::process::Command {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[allow(unused_mut)] // mut is only used by the cfg(windows) body
pub(crate) fn silent_child_tokio(mut cmd: TokioCommand) -> TokioCommand {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// Wrap every command with an explicit exit-code resolution. Semantics
/// (Windows 判例 2026-11-14，真机判例钉死，与 TS encodePowerShellCommand 同刀):
///
/// 1. 换行拼接而非 `; ` 单行——单行下命令以 `# 注释` 结尾会把整个 wrapper 吞
///    进注释（wrapper 永不执行）；here-string `"@` 收尾要求终止符独占行，
///    同行追加必炸解析。
/// 2. `$ProgressPreference='SilentlyContinue'`：PS 5.1 在 stderr 被重定向时
///    把进度流也序列化成 CLIXML 粘进 stderr，一大坨 <Objs…><Obj S="progress">
///    把真实报错淹没。进度条是交互终端的东西，重定向场景零价值——源头关掉。
/// 3. 退出码透传：`$__pure_prev` 记命令执行前的 $LASTEXITCODE 基线。cmdlet
///    不动 $LASTEXITCODE（值 = 基线 → 残留歧义消解），native exe/bat 一定改
///    它 → 改动即「本条是 native」，透传真实退出码。旧 wrapper
///    `if ($?) { exit $LASTEXITCODE } else { exit 1 }` 把一切非零压成 1，与
///    良性 exit-1 白名单（grep/git diff 的「无匹配」豁免）叠加后，128 类真实
///    失败被标成 success；且 PS 5.1 在 `2>&1` 下把 stderr 非空的成功 native
///    命令的 `$?` 打成 false（NativeCommandError），成功被报失败——真实码
///    透传双双修复。无 native 参与时按 `$?` 兜底（cmdlet 失败 exit 1，
///    成功 exit 0）。
/// 4. 编码前导（Windows 判例 2026-11-20，用户真机报 Set-Content 把中文写坏，
///    与 TS shared/powershellEncoding.ts 同刀，两侧必须一致）：PS 5.1 的
///    Set-Content/Add-Content/Out-File 缺省按系统 ANSI 代码页落盘
///    （zh-CN=GBK），中文内容落盘的字节就是坏的。`$PSDefaultParameterValues`
///    只填缺省参数——命令里显式写了 `-Encoding` 的不受影响；`'utf8'` 在 5.1
///    带 BOM（5.1 没有 utf8NoBOM，保住中文优先于去 BOM），pwsh 7 下同一句
///    即无 BOM。Console 编码治 native exe 输出乱码；重定向下设句柄可能抛
///    「句柄无效」——catch 兜住，前导绝不能弄死命令本身。
#[cfg(any(windows, test))]
pub(crate) fn powershell_command_wrapped(command: &str) -> String {
    format!(
        "try {{ [Console]::InputEncoding = [Text.UTF8Encoding]::new($false) }} catch {{ }}\ntry {{ [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) }} catch {{ }}\n$OutputEncoding = [Text.UTF8Encoding]::new($false)\n$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'\n$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'\n$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'\n$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'\n$ProgressPreference='SilentlyContinue'\n$__pure_prev = $LASTEXITCODE\n{command}\nif (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -ne $__pure_prev)) {{ exit $LASTEXITCODE }}\nif ($?) {{ exit 0 }}\nexit 1"
    )
}

/// Encode text as base64 of its UTF-16LE bytes — the transport PowerShell's
/// `-EncodedCommand` expects. Kept available in tests on every platform; the
/// production helper is compiled only where the Windows caller exists.
#[cfg(any(windows, test))]
pub(crate) fn utf16le_base64(text: &str) -> String {
    let mut bytes: Vec<u8> = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(&bytes)
}

/// Encode a command for `powershell.exe -EncodedCommand` (base64 of UTF-16LE).
/// Passing the command as a plain `-Command` argument subjects it to the
/// Windows command-line quoting rules (CommandLineToArgvW-style `\"` escaping),
/// which PowerShell re-parses differently — double quotes inside the command
/// can silently break it. The encoded form carries the raw bytes untouched.
/// The exit-code wrapper from powershell_command_wrapped rides along.
#[cfg(any(windows, test))]
pub(crate) fn powershell_encoded_command(command: &str) -> String {
    utf16le_base64(&powershell_command_wrapped(command))
}

/// Windows CreateProcess 命令行硬上限 32767 字符：-EncodedCommand 的参数
/// （≈5.34×命令字符数）撞线即 spawn 失败。阈值直接测编码产物长度（编码是
/// 权威长度，无需推导膨胀系数），留出程序路径 + flags 余量。与 TS
/// powershellNeedsFileLaunch 同刀，两侧必须一致。
#[cfg(any(windows, test))]
pub(crate) const POWERSHELL_CMDLINE_MAX: usize = 32000;

/// 超长命令落盘 .ps1（-File 路径）。带 BOM 的 UTF-8（PS 5.1 对无 BOM 文件
/// 按 ANSI 解码，中文命令整段乱码——backgroundCommand 同判例）；wrapper
/// 明文与 EncodedCommand 路径同一份；尾部自删（$PSCommandPath，PS 3.0+），
/// 删不掉也只是 TEMP 残留，SilentlyContinue 兜底。
#[cfg(any(windows, test))]
pub(crate) fn write_powershell_script_file(command: &str) -> std::io::Result<std::path::PathBuf> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("pure-cmd-{}-{}.ps1", nanos, std::process::id()));
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(powershell_command_wrapped(command).as_bytes());
    bytes.extend_from_slice(b"\nRemove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue\n");
    std::fs::write(&path, &bytes)?;
    Ok(path)
}

