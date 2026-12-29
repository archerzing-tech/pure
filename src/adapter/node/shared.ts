// src/adapter/node/shared.ts
// Node 适配器共享纯辅助：Windows/PowerShell 命令编码、工具产物路径、查询分词、
// 文档路径落点与配置类型。从 NodeToolAdapter.ts 原样拆出（P4-1），行为不变。

import { basename, dirname, isAbsolute, join, normalize, resolve as pathResolve, relative as pathRelative, sep } from 'node:path';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, stat, writeFile, readFile, rename, unlink, mkdir, rm, appendFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import type { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import type { ArgvRunOptions, ArgvRunResult, ArtifactKind, ChromeLaunch } from '../../tools/runtime';
import { POWERSHELL_ENCODING_LINES } from '../../shared/powershellEncoding';
import { condenseToolBody, type SummarizeForExtract } from '../../shared/webExtract';
import { stripPowerShellStartupProgress } from '../../shared/powershellOutput';
import { expandTilde, resolveWorkspacePath, type PathPolicyFs } from '../../tools/impl/pathPolicy';
import { extractFileText, decodeTextBytes, looksBinary, MAX_SEARCH_FILE_BYTES } from './fileText';
export const IS_WINDOWS = process.platform === 'win32';

/** Bun 的 Windows spawn 不做 PATH 搜索也不补 .exe（CreateProcess 的
 * lpApplicationName 形态）——裸 `'powershell'` 直接 ENOENT，2026-10-14 CI
 * 实测。所以 Windows 的两个内建 shell 都用系统目录绝对路径：PowerShell 与
 * cmd 自 XP 起钉在这两个位置，不依赖用户 PATH。 */
export function windowsSystemShell(name: 'powershell.exe' | 'cmd.exe'): string {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return name === 'cmd.exe'
    ? join(root, 'System32', 'cmd.exe')
    : join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Encode a command for powershell.exe -EncodedCommand (base64 of UTF-16LE),
 * with the exit-code wrapper appended so a failing command reports non-zero
 * (mirrors Rust powershell_encoded_command). The encoded form bypasses the
 * Windows command-line quoting mangling (CommandLineToArgvW-style `\"`
 * escaping) a plain -Command argument is subject to. Exported for tests.
 *
 * `$ProgressPreference='SilentlyContinue'`（Windows 判例 2026-11-14，与 Rust
 * powershell_command_wrapped 同刀）：PS 5.1 在 stderr 被重定向时把进度流也
 * 序列化成 CLIXML 粘进 stderr（zh-CN 首次模块加载的「正在准备首次使用模块」
 * 就是这个形态），把真实报错淹没。进度条是交互终端的东西，重定向场景零
 * 价值——源头关掉；不改变 $?/退出码语义。
 *
 * 换行拼接 + 退出码透传（Windows 判例 2026-11-14，真机判例钉死，与 Rust
 * 同刀）：①单行 `; ` 拼接下命令尾部 `# 注释` 会把整个 wrapper 吞进注释、
 * here-string `"@` 收尾炸解析——换行后 wrapper 各自独立成行；②
 * `$__pure_prev` 记命令前的 $LASTEXITCODE 基线，cmdlet 不动它、native
 * exe/bat 一定改它——改动即「本条是 native」，透传真实退出码。旧
 * `if ($?) { exit $LASTEXITCODE } else { exit 1 }` 把一切非零压成 1，与良性
 * exit-1 白名单（grep/git diff 无匹配）叠加后 128 类真失败被标 success；
 * PS 5.1 在 `2>&1` 下把 stderr 非空的成功 native 命令的 `$?` 打成 false，
 * 成功被报失败——真实码透传双双修复。
 *
 * 编码前导（Windows 判例 2026-11-20，用户真机报 Set-Content 把中文写坏）：
 * PS 5.1 的 Set-Content/Add-Content/Out-File 缺省按系统 ANSI 代码页落盘
 * （zh-CN=GBK），中文内容落盘的字节就是坏的——前导把三个文件 cmdlet 的
 * 缺省编码兜到 UTF-8 并治 Console/管道乱码；行文本唯一源在
 * shared/powershellEncoding.ts（hook 入口共用），与 Rust
 * powershell_command_wrapped 同刀，两侧必须一致。 */
export function powershellWrappedCommand(command: string): string {
  return `${POWERSHELL_ENCODING_LINES.join('\n')}\n$ProgressPreference='SilentlyContinue'\n$__pure_prev = $LASTEXITCODE\n${command}\nif (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -ne $__pure_prev)) { exit $LASTEXITCODE }\nif ($?) { exit 0 }\nexit 1`;
}

export function encodePowerShellCommand(command: string): string {
  return Buffer.from(powershellWrappedCommand(command), 'utf16le').toString('base64');
}

/** Windows CreateProcess 命令行硬上限 32767 字符：-EncodedCommand 的参数长
 *  度 ≈ 5.34×命令字符数（UTF-16LE ×2 再 base64 ×4/3），超限即 spawn 失败，
 *  模型面对一个 ENOENT/ENAMETOOLONG 无路可走。判据直接测编码产物长度——
 *  编码是权威长度，无需自己推导膨胀系数（与 Rust powershell_needs_file_launch
 *  同刀，阈值两侧一致）。 */
export const POWERSHELL_CMDLINE_MAX = 32000;

export function powershellNeedsFileLaunch(command: string): boolean {
  return encodePowerShellCommand(command).length > POWERSHELL_CMDLINE_MAX;
}

/** 超长命令的 -File 启动参数。-File 受 ExecutionPolicy 管辖（-EncodedCommand
 *  不受），Windows 客户端默认 Restricted 必须显式 Bypass（backgroundCommand
 *  的 detach 同款）。 */
export function powershellFileLaunchArgs(scriptFile: string): string[] {
  return [windowsSystemShell('powershell.exe'), '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile];
}

/** Drain a child-process stream to a string (node:child_process shape,
 * where stdout/stderr are node Readables rather than bun's Response-compatible
 * streams). 解码走 decodeTextBytes 的 UTF-8 strict → GB18030 → Big5 链（与
 * Rust decode_process_output 同刀，Windows 判例 2026-11-14）：zh-CN Windows
 * 上 PowerShell/cmd 自身输出是 OEM(GBK)，git/pip/node 输出 UTF-8——纯
 * UTF-8 解码把中文报错整段糊成 U+FFFD。 */
export function collectStreamText(stream: Readable | null): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    if (!stream) return resolvePromise('');
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolvePromise(decodeTextBytes(Buffer.concat(chunks))));
  });
}

/** Artifact 落盘路径段：`appmap` 允许 `<slug>/file` 嵌套，其余只保留单段。
 * 过滤 `.` / `..`，避免净化后仍拼出 base 目录之外的路径（与 Rust
 * save_artifact 的逐段净化同规则）。 */
export function artifactRelativeSegments(kind: ArtifactKind, basename: string): string[] {
  if (kind === 'appmap') {
    return basename
      .split(/[\\/]+/)
      .map((seg) => seg.replace(/[^a-zA-Z0-9._-]+/g, '-'))
      .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  }
  const safe = basename.replace(/[^a-zA-Z0-9._-]+/g, '-');
  return safe.length > 0 && safe !== '.' && safe !== '..' ? [safe] : [];
}

export type AppIntelToolName = 'app_probe' | 'binary_query' | 'desktop_ui_map' | 'app_runtime_probe' | 'app_copy' | 'app_verify' | 'app_rollback';

export const DEFAULT_MAX_LIST_RESULTS = 2000;
export const ABSOLUTE_MAX_LIST_RESULTS = 5000;

/** CJK ideographs (CJK Unified, Ext-A, Compatibility) — the query-tokenizer
 * must split Chinese/Japanese/Korean queries into bigrams because Chinese has
 * no word boundaries; "我的学历" is far less useful as a needle than "学历". */
export const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

/** Single CJK characters that are grammatical particles / pronouns, never
 * content words ("的了我你他是"). Bigrams containing any of these are dropped
 * from find_files queries, so "学历" survives tokenizing "我的学历" while the
 * noise pairs "我的" / "的学" do not. */
export const CJK_STOP_CHARS = new Set(['的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '与', '和', '及', '都', '这', '那', '个', '要', '就', '还', '而', '或', '没', '有', '不', '把', '被', '对', '从', '到', '以', '中', '里', '上', '下', '之', '等', '什', '么', '谁']);

/** Turn a free-form find_files query into searchable needle tokens. Latin
 * queries are lowercased words (len >= 3); CJK queries become length-2
 * bigrams that survive the stop-char filter. Empty / single-char CJK remnants
 * are dropped. Returns a de-duplicated, sorted array. */
export function tokenizeFindQuery(query: string): string[] {
  const out = new Set<string>();
  const segments = query.split(/[\s,，。;；:：、|/\\()（）"']+/).filter((s) => s.length > 0);
  for (let seg of segments) {
    if (CJK_RE.test(seg)) {
      seg = seg.toLowerCase();
      if (seg.length >= 2) {
        for (let i = 0; i + 1 < seg.length; i++) {
          const pair = seg.slice(i, i + 2);
          if ([...pair].some((ch) => CJK_STOP_CHARS.has(ch))) continue;
          out.add(pair);
        }
      }
    } else {
      const word = seg.toLowerCase();
      if (word.length >= 3 || /[0-9]/.test(word)) out.add(word);
    }
  }
  return [...out].sort();
}

// Lives in shared/powershellOutput.ts since the user-hook runner captures
// PowerShell output the same way; re-exported here because the adapter is
// where callers (and the Windows quality-gate tests) expect to find it.
export { stripPowerShellStartupProgress };

/** Resolve the download destination directory for the Node chain (CLI /
 * sidecar). 口径与 GUI 的 resolveDownloadOutSpec 对齐（2026-10-11）：裸文件名
 * 是「名字」不是目录——落 ~/Downloads，不再套出 `name.ext/name.ext` 一层同
 * 名嵌套；`~/…` 按真实 home 展开，不再在 Downloads 里孵出字面量 `~` 目录；
 * 带扩展名的绝对路径视作文件本身、落点取其父目录。 */
export function resolveDownloadOutDir(destination: string, home: string, cwd: string): string {
  const raw = destination.trim();
  if (!raw || raw === 'downloads') return join(home, 'Downloads');
  const inner = raw === '~' ? '' : raw.slice(2);
  const expanded = raw.startsWith('~/') || raw === '~'
    ? join(home, inner.replace(/[^A-Za-z0-9_.\-\/]/g, '_'))
    : raw;
  if (isAbsolute(expanded)) {
    // `/a/b/c.png` 读作文件本身：下载进它的父目录。
    if (/\.[A-Za-z0-9]+$/.test(expanded)) {
      const parent = expanded.replace(/[\\/][^\\/]+$/, '');
      return parent && isAbsolute(parent) ? parent : join(home, 'Downloads');
    }
    return expanded;
  }
  if (expanded === 'workspace') return cwd;
  // 裸文件名（无路径分隔）：是文件名，落 Downloads。
  if (/\.[A-Za-z0-9]+$/.test(expanded) && !expanded.includes('/')) return join(home, 'Downloads');
  return join(home, 'Downloads', expanded.replace(/[^A-Za-z0-9_.\-\/]/g, '_'));
}

/** create_document 的落点解析（Node/CLI 链）。语义逐条对齐 Rust 侧
 * resolve_document_path（src-tauri/src/lib.rs，其单测
 * resolve_document_path_matches_the_delivery_semantics 是权威口径）：
 * `~`/`$HOME` 前缀展开（Node 侧统一走 expandTilde，另认 `~\` 与
 * `%USERPROFILE%`）；绝对路径原样（全盘可达契约）；相对路径有工作区锚
 * 工作区、没工作区落 ~/Downloads，子目录结构保留——绝不落进程 cwd
 * （2026-10-12 刀 9 判例：交付卡报「已生成」而文件在没人找得到的地方）。
 * 与 Rust 同款「三不」：不安全化文件名、重名不加序号（直接覆盖）、不补
 * 扩展名——落点即报告路径。改必须与 Rust 侧同步。home 可注入，测试不碰
 * 进程环境。 */
export function resolveDocumentPath(spec: string, workspace: string, home = homedir()): string {
  const expanded = expandTilde(spec, home);
  if (isAbsolute(expanded)) return expanded;
  const ws = workspace.replace(/[/\\]+$/, '');
  return ws ? `${ws}/${expanded}` : join(home, 'Downloads', expanded);
}

/** Size of a file for ordering find_files scans, or Number.MAX_SAFE_INTEGER
 * if the stat fails (unreadable files sort last and get skipped). */
export function statSafeSize(p: string): number {
  try {
    const meta = statSync(p);
    return meta.isFile() ? meta.size : Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

export interface NodeToolConfig {
  workspace: string;
  sessionId?: string;
  commandTimeout?: number;
  maxFileSize?: number;
  maxSnapshotBytes?: number;
  /**
   * User-configured location/city (CLI: PURE_LOCATION / PURE_CITY env var).
   * Reported by sys_info() as the location baseline for answers that depend
   * on where the user is (trip planning, weather, local services).
   */
  location?: string;
  /** 主目录替身（测试注入）。create_document 无工作区时的 ~/Downloads 锚、
   * 路径参数里的 `~`/`$HOME` 展开都用它；缺省 = 真实 homedir()。 */
  homeDir?: string;
  /** sys_info 追加的预算行（promptBudgetLiveLine 产物）。CLI 面的 adapter
   * 不持有 LLM config，由 cliHarness 装配会话时算好传入；缺省不拼。 */
  llmBudgetLine?: string;
  /** sys_info 追加的缓存质量行的取数键（2026-11-05 感知手脚）。行文案在
   * sys_info 时现算（滑动窗口是活的，装配态快照会失真）；adapter 仍不持有
   * config，只拿键。缺省不拼。 */
  cacheQualityKeys?: { provider: string; model: string };
  /** web_fetch/web_scrape 超长正文的提炼回调（shared/webExtract 编排）。
   * CLI 侧由 cliAdapter 按当前会话配置构造；缺席 = 原文直返（与未接线时
   * 行为一致），工具 description 的 auto-condensed 承诺必须有这个回调才
   * 兑现。 */
  summarizeForExtract?: SummarizeForExtract;
}
