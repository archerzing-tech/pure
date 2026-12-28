// src/tools/impl/appProbe.ts
// 桌面应用探索与静态查询的单源实现（docs/desktop-app-extension-design-2026-12.md P0）。
// 只读：探测已编译应用（.app/.exe/安装目录）并输出带证据与置信度的形态判断，
// 产物落 ~/.pure/appmap/<slug>/（manifest.json / inventory.json / probes/*）。
// 不修改目标应用、不读用户数据；大输出只落盘，回给模型的只有摘要与路径。
// 本模块不 import 任何 node:*：宿主原语只有 ToolRuntime（runArgv / resolveExecutable /
// writeArtifact），CLI 与 GUI 共用同一份探测逻辑；平台判断靠工具可用性探测而非 process.platform。

import type { ArgvRunResult, ToolRuntime } from '../runtime';
import { POWERSHELL_ENCODING_LINES } from '../../shared/powershellEncoding';

export type AppForm =
  | 'electron'
  | 'tauri'
  | 'webview2'
  | 'dotnet'
  | 'java'
  | 'python'
  | 'unity'
  | 'flutter'
  | 'qt'
  | 'native-macos'
  | 'native-windows'
  | 'native-linux'
  | 'unknown';

export interface FormVerdict {
  form: AppForm;
  confidence: number;
  evidence: string[];
}

export interface SignatureInfo {
  signed?: boolean;
  authority?: string;
  identifier?: string;
  teamId?: string;
  hardened?: boolean;
  notarized?: boolean | null;
  flags?: string;
  entitlements?: string[];
  raw?: string;
}

export interface ProbeFsFacts {
  fileKind?: string;
  architectures?: string[];
  sha256?: string;
  sizeBytes?: number;
  plist?: Record<string, unknown>;
  signature?: SignatureInfo;
  topLevel?: string[];
  resources?: string[];
  frameworks?: string[];
  dataDirs?: string[];
  markerHits?: string[];
}

export interface AppIntelOutcome {
  ok: boolean;
  output: string;
}

export interface ExtensionSeam {
  tier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4';
  idea: string;
  policy: string;
}

const FORM_SEAMS: Record<AppForm, ExtensionSeam[]> = {
  electron: [
    { tier: 'T0', idea: '外部 UI 自动化 / 本地 CDP / URL scheme / 配置目录', policy: '首选，不改应用' },
    { tier: 'T1', idea: '在副本上解包 app.asar，改 JS 资源后重打包', policy: '次选，保留原安装' },
    { tier: 'T2', idea: '启动包装器注入 preload/main 或环境变量', policy: '须用户确认' },
  ],
  tauri: [
    { tier: 'T0', idea: '外部 UI 自动化 / 启动参数 / 配置文件 / 本地 API', policy: '首选，不改应用' },
    { tier: 'T1', idea: '修改 WebView 前端资源或配置（副本）', policy: '次选' },
    { tier: 'T2', idea: 'Rust/原生 Hook 或包装器注入', policy: '须用户确认' },
  ],
  webview2: [
    { tier: 'T0', idea: '外部 UI 自动化 / 配置文件 / 本地 API / 启动参数', policy: '首选' },
    { tier: 'T1', idea: '修改 Web 资源或配置（副本）', policy: '次选' },
    { tier: 'T2', idea: 'WebView2 注入或启动包装器', policy: '须用户确认' },
  ],
  dotnet: [
    { tier: 'T0', idea: '外部 UI 自动化 / 配置 / 插件目录 / CLI', policy: '首选' },
    { tier: 'T1', idea: '托管 DLL 重编译或补丁（副本）', policy: '次选' },
    { tier: 'T2', idea: 'DOTNET_STARTUP_HOOKS 外部 Hook', policy: '须用户确认' },
  ],
  java: [
    { tier: 'T0', idea: '外部 UI 自动化 / 配置 / 启动参数 / 插件', policy: '首选' },
    { tier: 'T1', idea: 'jar/资源改动（副本）', policy: '次选' },
    { tier: 'T2', idea: '-javaagent 注入', policy: '须用户确认' },
  ],
  python: [
    { tier: 'T0', idea: '配置目录 / 启动参数 / 外部自动化', policy: '首选' },
    { tier: 'T1', idea: '解包打包脚本或资源（副本）', policy: '次选' },
    { tier: 'T2', idea: '启动 wrapper / sitecustomize 注入', policy: '须用户确认' },
  ],
  unity: [
    { tier: 'T0', idea: '外部 UI 自动化 / 配置 / 存档目录', policy: '首选（原生改动门槛高）' },
    { tier: 'T1', idea: '托管 DLL / 插件目录（副本）', policy: '次选' },
    { tier: 'T2', idea: '运行时 Hook', policy: '须用户确认' },
  ],
  flutter: [
    { tier: 'T0', idea: '外部 UI 自动化 / 启动参数 / 配置', policy: '首选' },
    { tier: 'T1', idea: 'assets 资源改动（副本）', policy: '次选' },
    { tier: 'T2', idea: '原生库 Hook', policy: '须用户确认' },
  ],
  qt: [
    { tier: 'T0', idea: '外部 UI 自动化 / 配置 / 插件目录 / CLI', policy: '首选' },
    { tier: 'T1', idea: 'Qt 插件或资源改动（副本）', policy: '次选' },
    { tier: 'T2', idea: '原生 Hook', policy: '须用户确认' },
  ],
  'native-macos': [
    { tier: 'T0', idea: 'AX 自动化 / 快捷键 / URL scheme / 配置 / CLI', policy: '首选' },
    { tier: 'T1', idea: '资源/配置改动（副本）', policy: '次选' },
    { tier: 'T2', idea: 'Frida/dylib Hook 或启动包装器', policy: '须用户确认' },
    { tier: 'T3', idea: 'Mach-O 补丁 + 重签名（副本）', policy: '最后手段，须确认' },
  ],
  'native-windows': [
    { tier: 'T0', idea: 'UIA 自动化 / 配置 / CLI / URL scheme', policy: '首选' },
    { tier: 'T1', idea: '资源/配置改动（副本）', policy: '次选' },
    { tier: 'T2', idea: 'Frida/DLL Hook 或启动包装器', policy: '须用户确认' },
    { tier: 'T3', idea: 'PE 补丁（副本）', policy: '最后手段，须确认' },
  ],
  'native-linux': [
    { tier: 'T0', idea: 'AT-SPI/外部自动化 / 配置 / CLI', policy: '首选' },
    { tier: 'T1', idea: '资源/配置改动（副本）', policy: '次选' },
    { tier: 'T2', idea: 'LD_PRELOAD / Frida Hook', policy: '须用户确认' },
  ],
  unknown: [
    { tier: 'T0', idea: '先补证据：binary_query 查询 imports/symbols/strings，或运行应用做 UI/日志观测', policy: '证据不足时不上来改二进制' },
    { tier: 'T4', idea: '无公开扩展缝或存在保护时，转外部伴侣/自动化或说明限制', policy: '止损' },
  ],
};

/** 由证据推断形态，返回按置信度降序排列的候选；没有证据时诚实返回 unknown。 */
export function classifyAppForm(facts: ProbeFsFacts): FormVerdict[] {
  const files = [
    ...(facts.topLevel ?? []),
    ...(facts.resources ?? []),
    ...(facts.frameworks ?? []),
  ].map((s) => s.toLowerCase());
  const hasFile = (re: RegExp): boolean => files.some((f) => re.test(f));
  const markers = (facts.markerHits ?? []).map((s) => s.toLowerCase());
  const marker = (re: RegExp): string | undefined => (facts.markerHits ?? []).find((m) => re.test(m.toLowerCase()));
  const kind = (facts.fileKind ?? '').toLowerCase();
  const verdicts: FormVerdict[] = [];
  const add = (form: AppForm, confidence: number, evidence: string[]): void => {
    if (evidence.length > 0) verdicts.push({ form, confidence, evidence });
  };

  // Electron：app.asar / Electron Framework 是最硬证据；仅靠字符串标记时降置信度。
  const electronEv: string[] = [];
  if (hasFile(/app\.asar$/)) electronEv.push('Resources/app.asar present');
  if (hasFile(/electron framework/)) electronEv.push('Electron Framework present');
  const electronMarker = marker(/electron|v8_context_snapshot/);
  if (electronMarker) electronEv.push(`executable marker: ${electronMarker.trim().slice(0, 60)}`);
  if (electronEv.length > 0) add('electron', hasFile(/app\.asar$/) ? 0.95 : hasFile(/electron framework/) ? 0.9 : 0.75, electronEv);

  // Tauri：tauri 协议/宏标记；Linux 的 webkit2gtk 是弱证据，Windows 的 WebView2Loader.dll 只算 WebView2。
  const tauriEv: string[] = [];
  const tauriMarker = marker(/tauri/);
  if (tauriMarker) tauriEv.push(`executable marker: ${tauriMarker.trim().slice(0, 60)}`);
  if (!tauriMarker && hasFile(/webkit2gtk/)) tauriEv.push('WebKitGTK runtime library present');
  if (tauriEv.length > 0) add('tauri', tauriMarker ? 0.8 : 0.45, tauriEv);

  const webview2Ev: string[] = [];
  if (hasFile(/webview2loader\.dll/)) webview2Ev.push('WebView2Loader.dll present');
  const webview2Marker = marker(/webview2/);
  if (webview2Marker) webview2Ev.push(`executable marker: ${webview2Marker.trim().slice(0, 60)}`);
  // Tauri 也有 WebView2 依赖；只有没有 tauri 证据时才把 WebView2 作为主候选。
  if (webview2Ev.length > 0 && tauriEv.length === 0) add('webview2', 0.65, webview2Ev);

  const dotnetEv: string[] = [];
  if (/mono\/\.net assembly|\.net assembly|\.net executable/.test(kind)) dotnetEv.push(`file(1): ${facts.fileKind?.slice(0, 100)}`);
  if (hasFile(/\.dll$/) && hasFile(/\.exe$/)) dotnetEv.push('managed .dll alongside .exe');
  const dotnetMarker = marker(/mscorlib|system\.runtime|coreclr|bsjb/);
  if (dotnetMarker) dotnetEv.push(`executable marker: ${dotnetMarker.trim().slice(0, 60)}`);
  if (dotnetEv.length > 0) add('dotnet', /mono\/\.net/.test(kind) ? 0.85 : 0.6, dotnetEv);

  const javaEv: string[] = [];
  if (hasFile(/\.jar$/)) javaEv.push('.jar present');
  if (hasFile(/\.class$/)) javaEv.push('.class files present');
  if (hasFile(/libjvm|jre\/|jmod/)) javaEv.push('JVM runtime present');
  const javaMarker = marker(/java\.lang|openjdk|libjvm/);
  if (javaMarker) javaEv.push(`executable marker: ${javaMarker.trim().slice(0, 60)}`);
  if (javaEv.length > 0) add('java', javaEv.length >= 2 ? 0.85 : 0.6, javaEv);

  const pythonEv: string[] = [];
  if (hasFile(/pyinstaller|_mei|python3\.\d+|python\d+\.dll/)) pythonEv.push('Python runtime/archive naming present');
  const pythonMarker = marker(/pyinstaller|pyi-runtime|python3\.\d+/);
  if (pythonMarker) pythonEv.push(`executable marker: ${pythonMarker.trim().slice(0, 60)}`);
  if (pythonEv.length > 0) add('python', 0.65, pythonEv);

  const unityEv: string[] = [];
  if (hasFile(/unityplayer|il2cpp|unity framework/)) unityEv.push('Unity runtime files present');
  const unityMarker = marker(/unityplayer|il2cpp/);
  if (unityMarker) unityEv.push(`executable marker: ${unityMarker.trim().slice(0, 60)}`);
  if (unityEv.length > 0) add('unity', 0.8, unityEv);

  const flutterEv: string[] = [];
  if (hasFile(/libflutter|libapp\.so|flutter_assets/)) flutterEv.push('Flutter runtime files present');
  const flutterMarker = marker(/libflutter|flutter_assets/);
  if (flutterMarker) flutterEv.push(`executable marker: ${flutterMarker.trim().slice(0, 60)}`);
  if (flutterEv.length > 0) add('flutter', 0.85, flutterEv);

  const qtEv: string[] = [];
  if (hasFile(/qt[56]|libqt|plugins\/platforms/)) qtEv.push('Qt runtime/plugins present');
  const qtMarker = marker(/qt[56]\.|libqt[56]/);
  if (qtMarker) qtEv.push(`executable marker: ${qtMarker.trim().slice(0, 60)}`);
  if (qtEv.length > 0) add('qt', 0.65, qtEv);

  const nativeEvidence = (form: AppForm, re: RegExp): void => {
    if (re.test(kind)) add(form, 0.55, [`file(1): ${facts.fileKind?.slice(0, 100)}`]);
  };
  nativeEvidence('native-macos', /mach-o/);
  nativeEvidence('native-windows', /pe32/);
  nativeEvidence('native-linux', /\belf\b/);

  const seen = new Set<AppForm>();
  const deduped = verdicts
    .sort((a, b) => b.confidence - a.confidence)
    .filter((v) => (seen.has(v.form) ? false : (seen.add(v.form), true)));
  if (deduped.length === 0) {
    return [{ form: 'unknown', confidence: 0.2, evidence: ['no framework, runtime, or file-format evidence matched'] }];
  }
  return deduped;
}

export function extensionSeamsFor(form: AppForm): ExtensionSeam[] {
  return FORM_SEAMS[form] ?? FORM_SEAMS.unknown;
}

function sanitizeSlugPart(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'app';
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 稳定的 AppMap slug：取应用根路径 basename（去常见扩展名）+ 路径哈希，保证
 * app_probe 与 binary_query 指向同一个应用时落到同一目录。 */
export function appSlug(rootPath: string): string {
  const last = rootPath.split(/[\\/]+/).filter(Boolean).pop() ?? 'app';
  const base = sanitizeSlugPart(last.replace(/\.(app|exe)$/i, ''));
  return `${base}-${fnv1a(rootPath)}`;
}

// ── 宿主与命令原语 ──────────────────────────────────────────────────────────

export interface Host {
  mode: 'macos' | 'windows' | 'linux' | 'unknown';
  sh: string | null;
  powershell: string | null;
  plutil: string | null;
  codesign: string | null;
  spctl: string | null;
  lipo: string | null;
  otool: string | null;
  nm: string | null;
  strings: string | null;
  shasum: string | null;
  sha256sum: string | null;
  file: string | null;
  find: string | null;
  external: Record<string, string | null>;
}

const EXTERNAL_CANDIDATES: Record<string, string[]> = {
  asar: ['asar', 'asar.cmd'],
  rizin: ['rizin'],
  radare2: ['radare2', 'r2'],
  frida: ['frida', 'frida-trace'],
  lldb: ['lldb', '/usr/bin/lldb'],
  ghidra: ['analyzeHeadless', '/opt/ghidra/support/analyzeHeadless'],
  ilspycmd: ['ilspycmd'],
  jadx: ['jadx'],
  java: ['java'],
  dotnet: ['dotnet'],
};

export async function detectHost(runtime: ToolRuntime): Promise<Host> {
  const probe = (candidates: string[]): Promise<string | null> =>
    runtime.resolveExecutable(candidates).catch(() => null);
  const [sh, powershell, plutil, codesign, spctl, lipo, otool, nm, strings, shasum, sha256sum, file, find] = await Promise.all([
    probe(['/bin/sh', 'sh']),
    probe(['powershell.exe', 'powershell', 'pwsh']),
    probe(['/usr/bin/plutil', 'plutil']),
    probe(['/usr/bin/codesign', 'codesign']),
    probe(['/usr/sbin/spctl', 'spctl']),
    probe(['/usr/bin/lipo', 'lipo']),
    probe(['/usr/bin/otool', 'otool']),
    probe(['/usr/bin/nm', 'nm']),
    probe(['/usr/bin/strings', 'strings']),
    probe(['/usr/bin/shasum', 'shasum']),
    probe(['/usr/bin/sha256sum', 'sha256sum']),
    probe(['/usr/bin/file', 'file']),
    probe(['/usr/bin/find', 'find']),
  ]);
  const mode: Host['mode'] = plutil || codesign
    ? 'macos'
    : powershell && !sh
      ? 'windows'
      : powershell
        ? 'windows'
        : sh
          ? 'linux'
          : 'unknown';
  const external: Record<string, string | null> = {};
  const entries = Object.entries(EXTERNAL_CANDIDATES);
  const found = await Promise.all(entries.map(([, candidates]) => probe(candidates)));
  entries.forEach(([name], index) => {
    external[name] = found[index] ?? null;
  });
  return { mode, sh, powershell, plutil, codesign, spctl, lipo, otool, nm, strings, shasum, sha256sum, file, find, external };
}

export async function runCmd(runtime: ToolRuntime, argv: string[], timeoutMs = 8000, signal?: AbortSignal): Promise<ArgvRunResult> {
  const program = argv[0];
  if (!program) return { exitCode: -1, stdout: '', stderr: 'empty argv' };
  try {
    return await runtime.runArgv(argv, { timeoutMs, signal });
  } catch (err) {
    return { exitCode: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  }
}

export async function runSh(runtime: ToolRuntime, host: Host, script: string, args: string[], timeoutMs = 8000, signal?: AbortSignal): Promise<ArgvRunResult> {
  if (!host.sh) return { exitCode: -1, stdout: '', stderr: 'no POSIX shell available' };
  return runCmd(runtime, [host.sh, '-c', script, '_', ...args], timeoutMs, signal);
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** 与 NodeToolAdapter / Rust 侧同口径：Windows CreateProcess 命令行上限 32767
 * 字符，-EncodedCommand 的 base64 长度超过它时进程根本起不来。 */
const POWERSHELL_CMDLINE_MAX = 32000;

/** Windows PowerShell 的 -Command 会把后续参数拼进脚本文本，而不是绑定到 $args
 * （还会让含空格/引号的路径直接破坏脚本或注入命令）。脚本与参数改为 UTF-16LE
 * 编码后的 -EncodedCommand，参数用单引号字面量作为脚本块实参传入。前导复用
 * 共享编码行，避免 zh-CN Windows 上 PowerShell 输出中文路径/报错按 GBK 乱码。 */
function encodePowerShell(script: string): string {
  let binary = '';
  for (let i = 0; i < script.length; i += 1) {
    const code = script.charCodeAt(i);
    binary += String.fromCharCode(code & 0xff, code >>> 8);
  }
  return btoa(binary);
}

export async function runPowerShell(runtime: ToolRuntime, host: Host, script: string, args: string[], timeoutMs = 8000, signal?: AbortSignal): Promise<ArgvRunResult> {
  if (!host.powershell) return { exitCode: -1, stdout: '', stderr: 'no PowerShell available' };
  const preamble = `${POWERSHELL_ENCODING_LINES.join('\n')}\n$ProgressPreference='SilentlyContinue'`;
  const body = args.length > 0 ? `& {\n${script}\n} ${args.map(psQuote).join(' ')}` : script;
  const encoded = encodePowerShell(`${preamble}\n${body}`);
  if (encoded.length > POWERSHELL_CMDLINE_MAX) {
    return {
      exitCode: -1,
      stdout: '',
      stderr: `PowerShell command too long for -EncodedCommand (${encoded.length} > ${POWERSHELL_CMDLINE_MAX}); shorten the command/arguments or split the check`,
    };
  }
  return runCmd(runtime, [host.powershell, '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], timeoutMs, signal);
}

export async function resolveTargetPath(runtime: ToolRuntime, host: Host, raw: string, signal?: AbortSignal): Promise<string | null> {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (host.mode === 'windows' && host.powershell) {
    const script = `$p=$args[0]; if($p -eq '~'){$p=$env:USERPROFILE} elseif($p.StartsWith('~/')){$p=Join-Path $env:USERPROFILE $p.Substring(2)}; if(Test-Path -LiteralPath $p){ try{(Resolve-Path -LiteralPath $p).ProviderPath}catch{$p} }`;
    const r = await runPowerShell(runtime, host, script, [trimmed], 6000, signal);
    const out = r.stdout.trim();
    return out || null;
  }
  if (!host.sh) return null;
  const script = `p="$1"; case "$p" in "~") p="$HOME";; "~/"*) p="$HOME/\${p#~/}";; esac;
if [ -e "$p" ]; then
  if [ -d "$p" ]; then (cd "$p" 2>/dev/null && pwd -P);
  else d="$(dirname "$p")"; b="$(basename "$p")"; (cd "$d" 2>/dev/null && printf '%s/%s\\n' "$(pwd -P)" "$b"); fi
fi`;
  const r = await runSh(runtime, host, script, [trimmed], 6000, signal);
  const first = r.stdout.split('\n').map((l) => l.trim()).find(Boolean);
  return first || null;
}

export async function pathKind(runtime: ToolRuntime, host: Host, path: string, signal?: AbortSignal): Promise<'dir' | 'file' | 'missing'> {
  if (host.mode === 'windows' && host.powershell) {
    const script = `$p=$args[0]; if(Test-Path -LiteralPath $p -PathType Container){'dir'} elseif(Test-Path -LiteralPath $p -PathType Leaf){'file'} else {'missing'}`;
    const r = await runPowerShell(runtime, host, script, [path], 4000, signal);
    const out = r.stdout.trim();
    return out === 'dir' || out === 'file' ? out : 'missing';
  }
  const script = `if [ -d "$1" ]; then printf 'dir'; elif [ -f "$1" ]; then printf 'file'; else printf 'missing'; fi`;
  const r = await runSh(runtime, host, script, [path], 4000, signal);
  const out = r.stdout.trim();
  return out === 'dir' || out === 'file' ? out : 'missing';
}

export async function resolveProcessPath(runtime: ToolRuntime, host: Host, needle: string, signal?: AbortSignal): Promise<string | null> {
  if (host.mode === 'windows' && host.powershell) {
    const script = `$p=$args[0]; if($p -match '^\\d+$'){ (Get-Process -Id ([int]$p) -ErrorAction SilentlyContinue).Path } else { (Get-Process -Name $p -ErrorAction SilentlyContinue | Where-Object {$_.Path} | Select-Object -First 1).Path }`;
    const r = await runPowerShell(runtime, host, script, [needle], 6000, signal);
    const out = r.stdout.split('\n').map((l) => l.trim()).find(Boolean);
    return out || null;
  }
  const script = `if [ "$2" = "pid" ]; then ps -p "$1" -o comm= 2>/dev/null | head -n 1;
else ps -axo pid=,comm= 2>/dev/null | grep -i -F -- "$1" | grep -v grep | head -n 1 | sed -E 's/^[[:space:]]*[0-9]+[[:space:]]+//'; fi`;
  const isPid = /^\d+$/.test(needle);
  const r = await runSh(runtime, host, script, [needle, isPid ? 'pid' : 'name'], 6000, signal);
  const out = r.stdout.split('\n').map((l) => l.trim()).find(Boolean);
  return out || null;
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

async function readTextFile(runtime: ToolRuntime, host: Host, path: string, signal?: AbortSignal): Promise<string> {
  if (host.mode === 'windows' && host.powershell) {
    const r = await runPowerShell(runtime, host, `if (Test-Path -LiteralPath $args[0]) { Get-Content -Raw -LiteralPath $args[0] }`, [path], 6000, signal);
    return r.exitCode === 0 ? r.stdout : '';
  }
  if (host.sh) {
    const r = await runSh(runtime, host, `cat "$1" 2>/dev/null`, [path], 6000, signal);
    return r.exitCode === 0 ? r.stdout : '';
  }
  return '';
}

export async function readAppMapJson(runtime: ToolRuntime, host: Host, slug: string, file: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  let text = '';
  if (host.mode === 'windows' && host.powershell) {
    const script = `$f=Join-Path $env:USERPROFILE ".pure\\appmap\\$($args[0])\\$($args[1])"; if(Test-Path -LiteralPath $f){Get-Content -Raw -LiteralPath $f}`;
    const r = await runPowerShell(runtime, host, script, [slug, file], 4000, signal);
    text = r.stdout.trim();
  } else if (host.sh) {
    const r = await runSh(runtime, host, `cat "$HOME/.pure/appmap/$1/$2" 2>/dev/null`, [slug, file], 4000, signal);
    text = r.stdout.trim();
  }
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return toRecord(parsed) ?? null;
  } catch {
    return null;
  }
}

export async function writeAppMapFile(runtime: ToolRuntime, slug: string, relativePath: string, content: string): Promise<string | null> {
  try {
    return await runtime.writeArtifact('appmap', `${slug}/${relativePath}`, new TextEncoder().encode(content));
  } catch {
    return null;
  }
}

function parsePlistSummary(plist: Record<string, unknown>): {
  bundleId?: string;
  name?: string;
  version?: string;
  executable?: string;
  urlSchemes: string[];
  documentExtensions: string[];
} {
  const str = (key: string): string | undefined => {
    const v = plist[key];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };
  const urlSchemes: string[] = [];
  const urlTypes = plist.CFBundleURLTypes;
  if (Array.isArray(urlTypes)) {
    for (const item of urlTypes) {
      const rec = toRecord(item);
      const schemes = rec?.CFBundleURLSchemes;
      if (Array.isArray(schemes)) {
        for (const s of schemes) if (typeof s === 'string' && s.trim()) urlSchemes.push(s.trim());
      }
    }
  }
  const documentExtensions: string[] = [];
  const docTypes = plist.CFBundleDocumentTypes;
  if (Array.isArray(docTypes)) {
    for (const item of docTypes) {
      const rec = toRecord(item);
      const exts = rec?.CFBundleTypeExtensions;
      if (Array.isArray(exts)) {
        for (const e of exts) if (typeof e === 'string' && e.trim()) documentExtensions.push(e.trim());
      }
      const name = rec?.CFBundleTypeName;
      if (typeof name === 'string' && name.trim()) documentExtensions.push(name.trim());
    }
  }
  return {
    bundleId: str('CFBundleIdentifier'),
    name: str('CFBundleDisplayName') ?? str('CFBundleName'),
    version: str('CFBundleShortVersionString') ?? str('CFBundleVersion'),
    executable: str('CFBundleExecutable'),
    urlSchemes,
    documentExtensions,
  };
}

async function readInfoPlist(runtime: ToolRuntime, host: Host, bundleRoot: string, signal?: AbortSignal): Promise<{ raw?: Record<string, unknown>; summary: ReturnType<typeof parsePlistSummary>; plistPath: string } | null> {
  const plistPath = `${bundleRoot}/Contents/Info.plist`;
  if (!host.plutil) return null;
  const r = await runCmd(runtime, [host.plutil, '-convert', 'json', '-o', '-', plistPath], 6000, signal);
  if (r.exitCode !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    const raw = toRecord(parsed);
    if (!raw) return null;
    return { raw, summary: parsePlistSummary(raw), plistPath };
  } catch {
    return null;
  }
}

export function appRootFromPath(targetPath: string): string {
  const m = targetPath.match(/^(.*\.app)(?:\/|$)/i);
  return m && m[1] ? m[1] : targetPath;
}

export interface ResolvedAppTarget {
  appRoot: string;
  executable?: string;
  isBundle: boolean;
  plist?: { raw?: Record<string, unknown>; summary: ReturnType<typeof parsePlistSummary>; plistPath: string };
  kind: 'dir' | 'file' | 'missing';
  identityName: string;
  slug: string;
}

export async function resolveAppTarget(runtime: ToolRuntime, host: Host, targetPath: string, signal?: AbortSignal): Promise<ResolvedAppTarget> {
  const appRoot = appRootFromPath(targetPath);
  const kind = await pathKind(runtime, host, appRoot, signal);
  const isBundle = /\.app$/i.test(appRoot) && kind === 'dir';
  const last = appRoot.split(/[\\/]+/).filter(Boolean).pop() ?? appRoot;
  let plist: ResolvedAppTarget['plist'];
  if (isBundle && host.mode === 'macos') {
    const read = await readInfoPlist(runtime, host, appRoot, signal);
    if (read) plist = read;
  }
  let executable: string | undefined;
  if (isBundle) {
    const exeName = plist?.summary.executable ?? last.replace(/\.app$/i, '');
    executable = `${appRoot}/Contents/MacOS/${exeName}`;
  } else if (kind === 'file') {
    executable = targetPath;
  } else if (kind === 'dir') {
    if (host.mode === 'windows' && host.powershell) {
      const script = `Get-ChildItem -LiteralPath $args[0] -Filter *.exe -File -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName`;
      const r = await runPowerShell(runtime, host, script, [appRoot], 5000, signal);
      const out = r.stdout.split('\n').map((l) => l.trim()).find(Boolean);
      if (out) executable = out;
    } else if (host.sh) {
      const script = `find "$1" -maxdepth 2 -type f \\( -name '*.exe' -o -perm -111 \\) 2>/dev/null | head -n 1`;
      const r = await runSh(runtime, host, script, [appRoot], 5000, signal);
      const out = r.stdout.split('\n').map((l) => l.trim()).find(Boolean);
      if (out) executable = out;
    }
  }
  const identityName = plist?.summary.name ?? last;
  return { appRoot, executable, isBundle, plist, kind, identityName, slug: appSlug(appRoot) };
}

// ── app_probe ───────────────────────────────────────────────────────────────

async function listViaSh(runtime: ToolRuntime, host: Host, path: string, depth: number, limit: number, signal?: AbortSignal): Promise<string[]> {
  if (!host.sh) return [];
  const script = `find "$1" -maxdepth "$2" -mindepth 1 -not -name '.DS_Store' 2>/dev/null | head -n "$3"`;
  const r = await runSh(runtime, host, script, [path, String(depth), String(limit)], 6000, signal);
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

async function listViaPowerShell(runtime: ToolRuntime, host: Host, path: string, depth: number, limit: number, signal?: AbortSignal): Promise<string[]> {
  if (!host.powershell) return [];
  const script = `$root=$args[0]; $d=[int]$args[1]; $n=[int]$args[2]; Get-ChildItem -LiteralPath $root -Recurse -Depth $d -ErrorAction SilentlyContinue | Select-Object -First $n -ExpandProperty FullName`;
  const r = await runPowerShell(runtime, host, script, [path, String(depth), String(limit)], 8000, signal);
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

function relativePaths(root: string, paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (p === root) continue;
    const rel = p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p.startsWith(`${root}\\`) ? p.slice(root.length + 1) : p;
    out.push(rel.replace(/\\/g, '/'));
  }
  return out;
}

function parseCodesign(verbose: string, entitlementsRaw: string, spctlOut: string, spctlExit: number): SignatureInfo {
  const info: SignatureInfo = {};
  const signed = !/not signed at all/i.test(verbose) && /Identifier=|Signature=/.test(verbose);
  info.signed = signed;
  if (signed) {
    const authority = verbose.match(/^Authority=(.+)$/m)?.[1]?.trim();
    if (authority) info.authority = authority;
    const identifier = verbose.match(/^Identifier=(.+)$/m)?.[1]?.trim();
    if (identifier) info.identifier = identifier;
    const teamId = verbose.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim();
    if (teamId && teamId !== 'not set') info.teamId = teamId;
    const flags = verbose.match(/^flags=(.+)$/m)?.[1]?.trim();
    if (flags) info.flags = flags;
    info.hardened = /runtime/i.test(verbose);
  }
  if (/notarized/i.test(spctlOut)) info.notarized = true;
  else if (spctlExit === 0) info.notarized = false;
  else info.notarized = null;
  if (entitlementsRaw.trim()) {
    const keys = [...entitlementsRaw.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1] ?? '').filter(Boolean);
    if (keys.length > 0) info.entitlements = [...new Set(keys)].slice(0, 20);
  }
  const rawLines = verbose.split('\n').map((l) => l.trim()).filter(Boolean);
  info.raw = rawLines.slice(0, 12).join('\n');
  return info;
}

function nextProbesFor(form: AppForm, hasAsar: boolean): string[] {
  switch (form) {
    case 'electron':
      return [
        hasAsar ? 'binary_query target=<asar path or app> query=asar' : 'locate Resources/app.asar and run binary_query query=asar',
        'app_runtime_probe (P1) 或手动启动应用记录进程/端口/日志',
        'desktop_ui_map (P1) 列出窗口与菜单',
        '在副本上解包资源验证扩展缝（T1），或先评估 T0 外部自动化',
      ];
    case 'tauri':
    case 'webview2':
      return [
        'binary_query query=strings filter=<需求关键词>',
        '检查 Resources/前端资源目录与配置目录',
        'desktop_ui_map (P1) 看界面入口；评估 T0 配置/自动化',
      ];
    case 'dotnet':
      return [
        'binary_query query=symbols（已安装 ilspycmd 时列出托管类型）',
        'binary_query query=decompile filter=<Namespace.Type>（已安装 ilspycmd 时反编译单个类型）',
        '检查插件目录与配置；评估 T0/T1',
      ];
    case 'java':
      return [
        'binary_query query=imports / strings filter=<需求关键词>',
        'binary_query query=decompile filter=<com.example.Class>（已安装 jadx 时反编译单个类）',
        '检查 jar/配置目录与插件目录；评估 T0 启动参数或外部自动化',
      ];
    case 'unknown':
      return ['binary_query query=imports', 'binary_query query=strings filter=<关键词>', '运行应用做动态/UI 观测（P1 工具）'];
    default:
      return [
        'binary_query query=imports 查看依赖与框架',
        'binary_query query=strings filter=<需求关键词>',
        'desktop_ui_map (P1) 列出窗口/控件/快捷键',
        '评估 T0 外部自动化/配置/CLI，再考虑 T1/T2',
      ];
  }
}

interface ManifestLike {
  schema: number;
  generatedAt: string;
  slug: string;
  appmapDir?: string;
  identity: Record<string, unknown>;
  signature?: SignatureInfo;
  form: { primary: AppForm; confidence: number; evidence: string[]; alternatives: FormVerdict[] };
  inventory: Record<string, unknown>;
  protectedHints: string[];
  tools: Record<string, boolean>;
  nextProbes: string[];
  extensionSeams: ExtensionSeam[];
  errors: string[];
}

export async function runAppProbeTool(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
  signal?: AbortSignal,
): Promise<AppIntelOutcome> {
  try {
    const rawPathArg = String(args.path ?? '').trim();
    const rawProcess = String(args.process ?? '').trim();
    const refresh = args.refresh === true;
    if (!rawPathArg && !rawProcess) {
      return { ok: false, output: 'app_probe requires `path` (app bundle / executable / install dir) or `process` (name or PID). Nothing was modified.' };
    }
    const host = await detectHost(runtime);
    if (host.mode === 'unknown') {
      return { ok: false, output: 'app_probe: no usable shell or probe environment was found (need /bin/sh on macOS/Linux, or PowerShell on Windows).' };
    }
    let targetPath: string | null = null;
    if (rawPathArg) targetPath = await resolveTargetPath(runtime, host, rawPathArg, signal);
    else targetPath = await resolveProcessPath(runtime, host, rawProcess, signal);
    if (!targetPath) {
      return { ok: false, output: `app_probe: could not resolve ${rawPathArg ? `path "${rawPathArg}"` : `process "${rawProcess}"`} to an existing file or bundle.` };
    }
    const resolved = await resolveAppTarget(runtime, host, targetPath, signal);
    if (resolved.kind === 'missing') {
      return { ok: false, output: `app_probe: target not found: ${targetPath}` };
    }
    const slug = resolved.slug;
    const manifestPath = `~/.pure/appmap/${slug}/manifest.json`;

    if (!refresh) {
      const existing = await readAppMapJson(runtime, host, slug, 'manifest.json', signal);
      if (existing) {
        const summary = {
          action: 'reused',
          note: 'Existing AppMap manifest found; pass refresh:true to re-probe (e.g. after the app updated).',
          manifestPath,
          manifest: existing,
        };
        return { ok: true, output: JSON.stringify(summary, null, 2) };
      }
    }

    const errors: string[] = [];
    const identity: Record<string, unknown> = {
      name: resolved.identityName,
      path: resolved.appRoot,
      executable: resolved.executable,
      platform: host.mode,
    };
    if (resolved.plist?.summary.bundleId) identity.bundleId = resolved.plist.summary.bundleId;
    if (resolved.plist?.summary.version) identity.version = resolved.plist.summary.version;
    const plistSummary = resolved.plist?.summary;

    const facts: ProbeFsFacts = { plist: resolved.plist?.raw };
    const exe = resolved.executable;

    if (exe && host.file) {
      const r = await runCmd(runtime, [host.file, exe], 5000, signal);
      const line = r.stdout.split('\n')[0] ?? '';
      const kind = line.replace(new RegExp(`^${exe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*`), '').trim();
      if (kind) {
        facts.fileKind = kind;
        identity.fileKind = kind;
      }
    }
    if (exe && host.lipo) {
      const r = await runCmd(runtime, [host.lipo, '-archs', exe], 5000, signal);
      const archs = r.stdout.trim().split(/\s+/).filter(Boolean);
      if (archs.length > 0) {
        facts.architectures = archs;
        identity.architectures = archs;
      }
    } else if (facts.fileKind) {
      const archs = facts.fileKind.match(/\b(arm64|x86_64|i386|armv7|ppc)\b/g);
      if (archs && archs.length > 0) {
        facts.architectures = [...new Set(archs)];
        identity.architectures = facts.architectures;
      }
    }
    if (exe) {
      if (host.shasum) {
        const r = await runCmd(runtime, [host.shasum, '-a', '256', exe], 8000, signal);
        const hash = r.stdout.trim().split(/\s+/)[0] ?? '';
        if (r.exitCode === 0 && /^[0-9a-f]{64}$/i.test(hash)) {
          facts.sha256 = hash.toLowerCase();
          identity.sha256 = facts.sha256;
        }
      } else if (host.sha256sum) {
        const r = await runCmd(runtime, [host.sha256sum, exe], 8000, signal);
        const hash = r.stdout.trim().split(/\s+/)[0] ?? '';
        if (r.exitCode === 0 && /^[0-9a-f]{64}$/i.test(hash)) {
          facts.sha256 = hash.toLowerCase();
          identity.sha256 = facts.sha256;
        }
      }
      if (host.sh) {
        const r = await runSh(runtime, host, `wc -c < "$1" 2>/dev/null | tr -d '[:space:]'`, [exe], 4000, signal);
        const size = Number(r.stdout.trim());
        if (Number.isFinite(size) && size > 0) {
          facts.sizeBytes = size;
          identity.sizeBytes = size;
        }
      } else if (host.mode === 'windows' && host.powershell) {
        const script = `(Get-Item -LiteralPath $args[0] -ErrorAction SilentlyContinue).Length`;
        const r = await runPowerShell(runtime, host, script, [exe], 4000, signal);
        const size = Number(r.stdout.trim());
        if (Number.isFinite(size) && size > 0) {
          facts.sizeBytes = size;
          identity.sizeBytes = size;
        }
      }
    }

    // 签名/公证/entitlements（macOS）。
    if (host.mode === 'macos' && host.codesign) {
      const sigTarget = resolved.isBundle ? resolved.appRoot : (exe ?? resolved.appRoot);
      const verbose = await runCmd(runtime, [host.codesign, '-d', '--verbose=4', sigTarget], 8000, signal);
      const entitlements = await runCmd(runtime, [host.codesign, '-d', '--entitlements', ':-', sigTarget], 8000, signal);
      let spctlOut = '';
      let spctlExit = -1;
      if (host.spctl) {
        const spctl = await runCmd(runtime, [host.spctl, '--assess', '--type', 'execute', '--verbose=4', sigTarget], 8000, signal);
        spctlOut = `${spctl.stdout}\n${spctl.stderr}`;
        spctlExit = spctl.exitCode;
      }
      const parsedSig = parseCodesign(`${verbose.stdout}\n${verbose.stderr}`, entitlements.stdout, spctlOut, spctlExit);
      facts.signature = parsedSig;
    }

    // 资源清单（有界）。
    if (host.mode === 'windows' && host.powershell) {
      const paths = await listViaPowerShell(runtime, host, resolved.appRoot, resolved.kind === 'dir' ? 2 : 0, 160, signal);
      facts.topLevel = relativePaths(resolved.appRoot, paths);
    } else if (host.sh) {
      const topPaths = await listViaSh(runtime, host, resolved.appRoot, resolved.isBundle ? 2 : 1, 160, signal);
      facts.topLevel = relativePaths(resolved.appRoot, topPaths);
      if (resolved.isBundle) {
        const resPaths = await listViaSh(runtime, host, `${resolved.appRoot}/Contents/Resources`, 1, 80, signal);
        facts.resources = relativePaths(resolved.appRoot, resPaths);
        const fwPaths = await listViaSh(runtime, host, `${resolved.appRoot}/Contents/Frameworks`, 1, 80, signal);
        facts.frameworks = relativePaths(resolved.appRoot, fwPaths);
      }
    }

    // 配置与数据目录（只看是否存在，不读内容）。
    const dataDirCandidates: string[] = [];
    if (host.mode === 'macos' && host.sh) {
      const bundleId = plistSummary?.bundleId ?? '';
      const name = resolved.identityName;
      const script = `for d in "$HOME/Library/Application Support/$1" "$HOME/Library/Caches/$1" "$HOME/Library/Preferences/$1.plist"; do
  [ -n "$1" ] && [ -e "$d" ] && printf '%s\\n' "$d"
done
for d in "$HOME/Library/Application Support/$2" "$HOME/Library/Logs/$2"; do
  [ -n "$2" ] && [ -e "$d" ] && printf '%s\\n' "$d"
done`;
      const r = await runSh(runtime, host, script, [bundleId, name], 5000, signal);
      dataDirCandidates.push(...r.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
    } else if (host.mode === 'windows' && host.powershell) {
      const script = `$n=$args[0]; foreach($d in @((Join-Path $env:APPDATA $n), (Join-Path $env:LOCALAPPDATA $n))){ if(Test-Path -LiteralPath $d){$d} }`;
      const r = await runPowerShell(runtime, host, script, [resolved.identityName], 5000, signal);
      dataDirCandidates.push(...r.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
    }
    if (dataDirCandidates.length > 0) facts.dataDirs = [...new Set(dataDirCandidates)];

    // 定向标记扫描：strings 管道只抽取框架标记 token（grep -o + head 早停），
    // 不把全量 strings 读进上下文；只保留短 token，避免巨行进 manifest。
    // Electron 已有 app.asar / Electron Framework 硬证据时跳过扫描（省数秒）。
    const decisiveElectron = [...(facts.resources ?? []), ...(facts.frameworks ?? []), ...(facts.topLevel ?? [])]
      .some((f) => /app\.asar$|electron framework/i.test(f));
    if (!decisiveElectron && exe && host.sh && host.strings) {
      const pattern = 'app\\.asar|electron|Electron|tauri://|__TAURI|tauri_plugin|tauri::|WebView2|libflutter|flutter_assets|UnityPlayer|il2cpp|libcef|PyInstaller|pyi-runtime|python3\\.[0-9]+|libQt[0-9]|mscorlib|System\\.Runtime|coreclr|BSJB|UPX!|v8_context_snapshot';
      const script = `strings -n 8 "$1" 2>/dev/null | grep -o -E "$2" 2>/dev/null | head -n 120`;
      const r = await runSh(runtime, host, script, [exe, pattern], 9000, signal);
      const hits = [...new Set(r.stdout.split('\n').map((l) => l.trim()).filter((l) => l && l.length <= 80))].slice(0, 12);
      if (r.exitCode === 124) errors.push('marker scan timed out; evidence may be partial');
      if (hits.length > 0) facts.markerHits = hits;
    }

    const verdicts = classifyAppForm(facts);
    const primary = verdicts[0] ?? { form: 'unknown' as AppForm, confidence: 0.2, evidence: ['no evidence collected'] };
    const protectedHints: string[] = [];
    if ((facts.markerHits ?? []).some((h) => /UPX!|VMProtect|Themida/i.test(h)) || /upx/i.test(facts.fileKind ?? '')) {
      protectedHints.push('packer/protector marker detected (e.g. UPX); do not patch or inject without explicit authorization');
    }
    const hasAsar = (facts.resources ?? []).some((f) => /app\.asar$/i.test(f)) || (facts.topLevel ?? []).some((f) => /app\.asar$/i.test(f));

    const tools: Record<string, boolean> = {};
    for (const [name, found] of Object.entries(host.external)) tools[name] = Boolean(found);
    tools.nm = Boolean(host.nm);
    tools.otool = Boolean(host.otool);
    tools.strings = Boolean(host.strings);
    tools.plutil = Boolean(host.plutil);
    tools.codesign = Boolean(host.codesign);
    tools.lipo = Boolean(host.lipo);

    const inventory: Record<string, unknown> = {
      topLevel: facts.topLevel ?? [],
      resources: facts.resources ?? [],
      frameworks: facts.frameworks ?? [],
      dataDirs: facts.dataDirs ?? [],
    };
    if (resolved.plist?.raw) {
      inventory.plistKeys = Object.keys(resolved.plist.raw).slice(0, 40);
      if (plistSummary) {
        inventory.plist = {
          bundleId: plistSummary.bundleId,
          name: plistSummary.name,
          version: plistSummary.version,
          executable: plistSummary.executable,
          urlSchemes: plistSummary.urlSchemes,
          documentExtensions: plistSummary.documentExtensions.slice(0, 20),
        };
      }
    }
    const nextProbes = nextProbesFor(primary.form, hasAsar);
    const seams = extensionSeamsFor(primary.form);
    const manifest: ManifestLike = {
      schema: 1,
      generatedAt: new Date().toISOString(),
      slug,
      identity,
      signature: facts.signature,
      form: {
        primary: primary.form,
        confidence: primary.confidence,
        evidence: primary.evidence,
        alternatives: verdicts.slice(1, 4),
      },
      inventory,
      protectedHints,
      tools,
      nextProbes,
      extensionSeams: seams,
      errors,
    };
    const manifestPathActual = await writeAppMapFile(runtime, slug, 'manifest.json', JSON.stringify(manifest, null, 2));
    const inventoryPath = await writeAppMapFile(runtime, slug, 'inventory.json', JSON.stringify({ slug, identity, inventory, form: manifest.form }, null, 2));
    const rawProbe = [
      `generatedAt: ${manifest.generatedAt}`,
      `target: ${resolved.appRoot}`,
      `executable: ${exe ?? ''}`,
      `fileKind: ${facts.fileKind ?? ''}`,
      `architectures: ${(facts.architectures ?? []).join(' ')}`,
      `sha256: ${facts.sha256 ?? ''}`,
      `signature: ${JSON.stringify(facts.signature ?? null)}`,
      `markerHits: ${(facts.markerHits ?? []).join('\n')}`,
      `errors: ${errors.join('; ')}`,
    ].join('\n');
    const rawPath = await writeAppMapFile(runtime, slug, 'probes/probe-raw.txt', rawProbe);
    const appmapDir = manifestPathActual ? manifestPathActual.replace(/\/manifest\.json$/, '') : `~/.pure/appmap/${slug}`;
    // P3 经验沉淀复用：同一 AppMap slug 或同一已安装路径验证通过过的记录直接提示，
    // 避免每次从零探索；只回最多 3 条，不把整个经验库塞进上下文。
    const experienceIndex = await readAppMapJson(runtime, host, '_experience', 'index.json', signal);
    const experienceEntries = Array.isArray(experienceIndex?.entries)
      ? experienceIndex.entries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
      : [];
    const priorExperience = experienceEntries
      .filter((e) => e.slug === slug || e.appRoot === identity.path)
      .slice(0, 3);

    // 摘要（模型读）；完整清单落盘，原始大输出不进上下文。
    const signatureSummary = facts.signature
      ? {
          signed: facts.signature.signed,
          authority: facts.signature.authority,
          identifier: facts.signature.identifier,
          hardened: facts.signature.hardened,
          notarized: facts.signature.notarized,
          entitlementCount: facts.signature.entitlements?.length ?? 0,
        }
      : undefined;
    const summary = {
      action: 'probed',
      slug,
      appmapDir,
      identity: {
        name: identity.name,
        path: identity.path,
        bundleId: identity.bundleId,
        version: identity.version,
        executable: exe,
        architectures: facts.architectures,
        sha256: facts.sha256,
        sizeBytes: facts.sizeBytes,
        fileKind: facts.fileKind,
      },
      form: {
        primary: primary.form,
        confidence: primary.confidence,
        evidence: primary.evidence,
        alternatives: verdicts.slice(1, 3).map((v) => ({ form: v.form, confidence: v.confidence })),
      },
      signature: signatureSummary,
      inventory: {
        dataDirs: facts.dataDirs ?? [],
        resourceCount: (facts.resources ?? []).length,
        frameworkCount: (facts.frameworks ?? []).length,
        keyResources: (facts.resources ?? []).filter((f) => /app\.asar|\.pak$|index\.html|\.jar$|\.dll$|\.framework$/i.test(f)).slice(0, 12),
        urlSchemes: plistSummary?.urlSchemes ?? [],
        documentExtensions: plistSummary?.documentExtensions.slice(0, 10) ?? [],
      },
      protectedHints,
      extensionSeams: seams,
      availableTools: Object.entries(tools).filter(([, ok]) => ok).map(([name]) => name),
      next_probes: nextProbes,
      priorExperience,
      artifactPaths: [manifestPathActual, inventoryPath, rawPath].filter((p): p is string => Boolean(p)),
      errors,
      note: 'Read-only probe; the target app was not modified. Full facts are on disk in manifest.json.',
    };
    return { ok: true, output: JSON.stringify(summary, null, 2) };
  } catch (err) {
    return { ok: false, output: `app_probe failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ── binary_query ────────────────────────────────────────────────────────────

const BINARY_QUERIES = ['plist', 'codesign', 'symbols', 'imports', 'exports', 'strings', 'asar', 'functions', 'xrefs', 'decompile'] as const;
type BinaryQuery = (typeof BINARY_QUERIES)[number];

/** 深度查询的 selector 只允许地址/符号名字符：它会被拼进 rizin 的 `-c` 命令串，
 * 禁止空白与命令分隔符以防注入 rizin 命令。 */
export function isSafeRizinSelector(label: string): boolean {
  return label.length > 0 && label.length <= 128 && /^[A-Za-z0-9_.$@:+\-]+$/.test(label);
}

/** 托管程序集/ZIP 类归档的扩展名判断：只用来决定把 decompile/symbols 路由给
 * ilspycmd/jadx 还是原生深度工具，不当作形态判定的证据。 */
export function isManagedAssemblyPath(path: string): boolean {
  return /\.(?:dll|exe)$/i.test(path);
}

export function isJavaArchivePath(path: string): boolean {
  return /\.(?:jar|class|apk|dex|aar|xapk|apkm|apks)$/i.test(path);
}

/** 托管类型/Java 类选择器：允许命名空间点、嵌套类型 +、泛型反引号与数组 []。
 * 参数经 argv 直传、不拼 shell，这里仍拒绝空白/控制字符/引号并限长。 */
export function isSafeManagedSelector(label: string): boolean {
  return label.length > 0 && label.length <= 200 && /^[A-Za-z0-9_.$@+\-`<>,\[\]]+$/.test(label);
}

// Ghidra headless 回退脚本（rizin/radare2 缺席时使用）。脚本只读当前程序，
// 用 PURE_GHIDRA_BEGIN/END 标记把结果与 analyzeHeadless 的冗长日志分开；
// 选择子先经 isSafeRizinSelector 校验，再作为脚本参数传入（不经 shell 拼接）。
const GHIDRA_BINARY_QUERY_SCRIPT = `import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.decompiler.DecompiledFunction;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.ReferenceIterator;
import ghidra.program.model.symbol.Symbol;
import ghidra.program.model.symbol.SymbolIterator;

public class PureBinaryQuery extends GhidraScript {
    @Override
    public void run() throws Exception {
        String[] argv = getScriptArgs();
        String mode = argv.length > 0 ? argv[0] : "functions";
        String selector = argv.length > 1 ? argv[1] : "";
        println("PURE_GHIDRA_BEGIN");
        try {
            if ("functions".equals(mode)) {
                FunctionIterator it = currentProgram.getFunctionManager().getFunctions(true);
                while (it.hasNext()) {
                    Function f = it.next();
                    println(f.getEntryPoint() + " " + f.getName());
                }
            } else if ("xrefs".equals(mode)) {
                Address target = resolveAddress(selector);
                if (target == null) {
                    println("PURE_GHIDRA_ERROR: selector not found: " + selector);
                } else {
                    ReferenceIterator refs = currentProgram.getReferenceManager().getReferencesTo(target);
                    while (refs.hasNext()) {
                        Reference ref = refs.next();
                        Address from = ref.getFromAddress();
                        Function fn = currentProgram.getFunctionManager().getFunctionContaining(from);
                        println(from + " -> " + target + " [" + ref.getReferenceType() + "] " + (fn != null ? fn.getName() : "?"));
                    }
                }
            } else if ("decompile".equals(mode)) {
                Address target = resolveAddress(selector);
                Function fn = null;
                if (target != null) {
                    fn = currentProgram.getFunctionManager().getFunctionContaining(target);
                    if (fn == null) fn = currentProgram.getFunctionManager().getFunctionAt(target);
                }
                if (fn == null) {
                    println("PURE_GHIDRA_ERROR: function not found: " + selector);
                } else {
                    DecompInterface ifc = new DecompInterface();
                    ifc.openProgram(currentProgram);
                    DecompileResults res = ifc.decompileFunction(fn, 60, monitor);
                    if (res != null && res.decompileCompleted()) {
                        DecompiledFunction df = res.getDecompiledFunction();
                        String c = df != null ? df.getC() : null;
                        if (c != null) {
                            for (String line : c.split("\\n")) println(line);
                        }
                    } else {
                        println("PURE_GHIDRA_ERROR: decompile failed: " + (res != null ? res.getErrorMessage() : "null result"));
                    }
                    ifc.dispose();
                }
            } else {
                println("PURE_GHIDRA_ERROR: unknown mode " + mode);
            }
        } catch (Throwable t) {
            println("PURE_GHIDRA_ERROR: " + t.getClass().getSimpleName() + ": " + t.getMessage());
        }
        println("PURE_GHIDRA_END");
    }

    private Address resolveAddress(String selector) {
        SymbolIterator syms = currentProgram.getSymbolTable().getSymbols(selector);
        while (syms.hasNext()) {
            return syms.next().getAddress();
        }
        try {
            Address a = currentProgram.getAddressFactory().getAddress(selector);
            if (a != null && currentProgram.getMemory().contains(a)) return a;
        } catch (Throwable ignored) {
            // fall through to full symbol scan
        }
        SymbolIterator all = currentProgram.getSymbolTable().getAllSymbols(true);
        while (all.hasNext()) {
            Symbol s = all.next();
            String nm = s.getName(true);
            if (nm != null && nm.equals(selector)) return s.getAddress();
        }
        return null;
    }
}
`;

/** 从 analyzeHeadless 日志里切出脚本标记之间的行（去 Ghidra 日志前缀），
 * 标记缺失说明分析失败/超时，按错误返回。 */
export function parseGhidraMarkedOutput(raw: string): { lines: string[]; error?: string } {
  const all = raw.split(/\r?\n/);
  const findMarker = (name: string, from: number): number => all.findIndex((l, i) => i >= from && l.includes(name));
  const begin = findMarker('PURE_GHIDRA_BEGIN', 0);
  if (begin < 0) return { lines: [], error: 'Ghidra headless produced no script markers (analysis may have failed or timed out)' };
  const end = findMarker('PURE_GHIDRA_END', begin + 1);
  const bodyEnd = end < 0 ? all.length : end;
  const stripPrefix = (line: string): string => line
    .replace(/^\s*(?:INFO|WARN|ERROR|DEBUG|TRACE)\s+/i, '')
    .replace(/^\s*\S*PureBinaryQuery\.java>\s*/i, '')
    .trim();
  const lines: string[] = [];
  let error: string | undefined;
  for (const rawLine of all.slice(begin + 1, bodyEnd)) {
    const line = stripPrefix(rawLine);
    if (!line) continue;
    if (line.startsWith('PURE_GHIDRA_ERROR:')) {
      error = line.slice('PURE_GHIDRA_ERROR:'.length).trim();
      continue;
    }
    lines.push(line);
  }
  if (error) return { lines, error };
  if (end < 0) return { lines, error: 'Ghidra headless output ended before PURE_GHIDRA_END (timed out or crashed)' };
  return { lines };
}

function unavailable(query: BinaryQuery, target: string, slug: string | undefined, reason: string, hint: string, artifactPaths: string[] = []): AppIntelOutcome {
  return {
    ok: true,
    output: JSON.stringify({
      query,
      target,
      app: slug,
      available: false,
      reason,
      hint,
      artifactPaths,
    }, null, 2),
  };
}

function summarizeLines(lines: string[], filter: string | undefined, maxResults: number): { matches: string[]; matched: number } {
  const needle = (filter ?? '').toLowerCase();
  const filtered = needle ? lines.filter((l) => l.toLowerCase().includes(needle)) : lines;
  return { matches: filtered.slice(0, maxResults), matched: filtered.length };
}

async function runCappedLines(
  runtime: ToolRuntime,
  host: Host,
  argv: string[],
  maxLines = 20000,
  timeoutMs = 12000,
  signal?: AbortSignal,
): Promise<ArgvRunResult> {
  const program = argv[0];
  if (!program) return { exitCode: -1, stdout: '', stderr: 'empty argv' };
  if (host.sh) {
    const quoted = argv.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    // argv 由本模块构造（含用户 filter 但不入 shell 拼接），这里仍只做一次安全引用。
    // 不能用 `cmd | head`：POSIX 管道的退出码是 head 的，外部工具失败会被
    // 误判成成功（2026-12-27 自编 Broken.Type 案例踩到）。先落临时文件再截行，
    // 保留命令本身的退出码。
    const script = `tmp="$(mktemp "\${TMPDIR:-/tmp}/pure-cap.XXXXXX")" || exit 125
${quoted} > "$tmp" 2>&1
code=$?
head -n ${maxLines} "$tmp"
rm -f "$tmp"
exit $code`;
    const r = await runSh(runtime, host, script, [], timeoutMs, signal);
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }
  const r = await runCmd(runtime, argv, timeoutMs, signal);
  const lines = r.stdout.split('\n');
  return lines.length > maxLines
    ? { exitCode: r.exitCode, stdout: lines.slice(0, maxLines).join('\n'), stderr: r.stderr }
    : r;
}

export async function runBinaryQueryTool(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
  signal?: AbortSignal,
): Promise<AppIntelOutcome> {
  try {
    const targetArg = String(args.target ?? '').trim();
    const queryRaw = String(args.query ?? '').trim().toLowerCase();
    if (!targetArg) {
      return { ok: false, output: 'binary_query requires `target` (an app bundle, executable, .asar, or an existing AppMap slug).' };
    }
    if (!BINARY_QUERIES.includes(queryRaw as BinaryQuery)) {
      return { ok: false, output: `binary_query: unsupported query "${queryRaw}". Supported: ${BINARY_QUERIES.join(', ')}.` };
    }
    const query = queryRaw as BinaryQuery;
    const filter = typeof args.filter === 'string' && args.filter.trim() ? args.filter.trim() : undefined;
    const maxResultsRaw = Number(args.maxResults);
    const maxResults = Number.isFinite(maxResultsRaw) ? Math.min(300, Math.max(1, Math.trunc(maxResultsRaw))) : 60;
    const maxBytesRaw = Number(args.maxBytes);
    const maxBytes = Number.isFinite(maxBytesRaw) ? Math.min(100_000_000, Math.max(1_000_000, Math.trunc(maxBytesRaw))) : 20_000_000;

    const host = await detectHost(runtime);
    if (host.mode === 'unknown') {
      return { ok: false, output: 'binary_query: no usable shell or probe environment was found.' };
    }
    let targetPath = await resolveTargetPath(runtime, host, targetArg, signal);
    let slug: string | undefined;
    if (!targetPath && !/[\\/]/.test(targetArg)) {
      // 允许直接传 AppMap slug：从 manifest 找回应用路径。
      const manifest = await readAppMapJson(runtime, host, targetArg, 'manifest.json', signal);
      const identity = toRecord(manifest?.identity);
      if (typeof identity?.path === 'string') {
        targetPath = await resolveTargetPath(runtime, host, identity.path, signal);
        slug = targetArg;
      }
    }
    if (!targetPath) return { ok: false, output: `binary_query: target not found: ${targetArg}` };

    const resolved = await resolveAppTarget(runtime, host, targetPath, signal);
    if (resolved.kind === 'missing') return { ok: false, output: `binary_query: target not found: ${targetPath}` };
    const appSlugValue = slug ?? resolved.slug;
    const exe = resolved.executable ?? (resolved.kind === 'file' ? targetPath : undefined);
    const artifactPaths: string[] = [];
    const writeRaw = async (name: string, content: string): Promise<void> => {
      const filterSuffix = filter ? `-${fnv1a(filter)}` : '';
      const path = await writeAppMapFile(runtime, appSlugValue, `probes/${query}${filterSuffix}-${name}.txt`, content);
      if (path) artifactPaths.push(path);
    };
    const wrap = (payload: Record<string, unknown>): AppIntelOutcome => ({
      ok: true,
      output: JSON.stringify({
        query,
        target: resolved.appRoot,
        executable: exe,
        app: appSlugValue,
        ...payload,
        artifactPaths,
      }, null, 2),
    });

    if (query === 'plist') {
      if (!host.plutil) return unavailable(query, resolved.appRoot, appSlugValue, 'plutil is not available on this host', 'plutil is built into macOS; on Windows/Linux inspect the target config files directly.');
      const plistPath = /\.plist$/i.test(targetPath) ? targetPath : `${resolved.appRoot}/Contents/Info.plist`;
      const r = await runCmd(runtime, [host.plutil, '-convert', 'json', '-o', '-', plistPath], 6000, signal);
      if (r.exitCode !== 0) {
        return unavailable(query, resolved.appRoot, appSlugValue, `no readable plist at ${plistPath}`, 'Pass a .app bundle containing Contents/Info.plist, or target a .plist file.', artifactPaths);
      }
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = toRecord(JSON.parse(r.stdout));
      } catch {
        parsed = undefined;
      }
      await writeRaw('raw', r.stdout);
      if (!parsed) return wrap({ available: true, summary: 'plist parsed but not JSON-object shaped', rawPath: artifactPaths[0] });
      const summary = parsePlistSummary(parsed);
      const keys = Object.keys(parsed).slice(0, 60);
      return wrap({
        available: true,
        plistPath,
        parsed: {
          bundleId: summary.bundleId,
          name: summary.name,
          version: summary.version,
          executable: summary.executable,
          urlSchemes: summary.urlSchemes,
          documentExtensions: summary.documentExtensions.slice(0, 20),
        },
        keys,
        confidence: 0.95,
        evidence: [`plutil -convert json ${plistPath}`],
      });
    }

    if (query === 'codesign') {
      if (host.mode !== 'macos' || !host.codesign) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'codesign is only available on macOS', 'On Windows use signtool/Get-AuthenticodeSignature; on Linux check package signatures.');
      }
      const sigTarget = resolved.isBundle ? resolved.appRoot : (exe ?? resolved.appRoot);
      const verbose = await runCmd(runtime, [host.codesign, '-d', '--verbose=4', sigTarget], 8000, signal);
      const entitlements = await runCmd(runtime, [host.codesign, '-d', '--entitlements', ':-', sigTarget], 8000, signal);
      let spctlOut = '';
      let spctlExit = -1;
      if (host.spctl) {
        const spctl = await runCmd(runtime, [host.spctl, '--assess', '--type', 'execute', '--verbose=4', sigTarget], 8000, signal);
        spctlOut = `${spctl.stdout}\n${spctl.stderr}`;
        spctlExit = spctl.exitCode;
      }
      const parsed = parseCodesign(`${verbose.stdout}\n${verbose.stderr}`, entitlements.stdout, spctlOut, spctlExit);
      await writeRaw('raw', [
        '$ codesign -d --verbose=4',
        verbose.stdout,
        verbose.stderr,
        '$ codesign -d --entitlements :-',
        entitlements.stdout,
        entitlements.stderr,
        '$ spctl --assess --verbose=4',
        spctlOut,
      ].join('\n'));
      return wrap({
        available: true,
        signature: parsed,
        confidence: 0.95,
        evidence: [`codesign -d --verbose=4 ${sigTarget}`],
      });
    }

    // 托管 .NET 类型列表：nm 对托管 DLL 无效，ilspycmd 已安装时改为 -l cisde；
    // 未安装则诚实降级，不把 nm 的空输出当成「没有类型」。
    const runIlspyList = async (targetAssembly: string): Promise<AppIntelOutcome> => {
      const ilspy = host.external.ilspycmd;
      if (!ilspy) {
        return unavailable(query, targetAssembly, appSlugValue, 'ilspycmd is not installed (optional external tool, not auto-installed)', 'Install ILSpy CLI ("dotnet tool install -g ilspycmd") to list .NET types; meanwhile use imports/symbols/strings or read config/plugins.', artifactPaths);
      }
      const r = await runCappedLines(runtime, host, [ilspy, '-l', 'cisde', targetAssembly], 20000, 30000, signal);
      const lines = [...new Set(r.stdout.split('\n').map((l) => l.trim()).filter(Boolean))];
      await writeRaw('raw', r.stdout);
      if (r.exitCode !== 0 || lines.length === 0) {
        return unavailable(query, targetAssembly, appSlugValue, `ilspycmd failed: ${(r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`).slice(0, 180)}`, 'Run "ilspycmd -l cisde <assembly>" manually; older ilspycmd builds may need "-l c" instead.', artifactPaths);
      }
      const { matches, matched } = summarizeLines(lines, filter, maxResults);
      return wrap({
        available: true,
        tool: ilspy,
        engine: 'ilspycmd-list-types',
        targetAssembly,
        summary: `${lines.length} managed types from ilspycmd${filter ? `; ${matched} matched "${filter}"` : ''}`,
        matches,
        totalLines: lines.length,
        matched,
        truncated: lines.length >= 20000 || matched > matches.length,
        rawPath: artifactPaths[0],
        confidence: 0.85,
        evidence: [`${ilspy} -l cisde ${targetAssembly}`],
        next: 'Pick a fully qualified type name (Namespace.Type; nested types use +) and call query=decompile filter=<type>.',
      });
    };

    if (query === 'symbols' || query === 'exports') {
      if (query === 'symbols' && exe && /\.dll$/i.test(exe)) {
        return runIlspyList(exe);
      }
      if (!host.nm) {
        if (query === 'symbols' && exe && host.external.ilspycmd) return runIlspyList(exe);
        return unavailable(query, resolved.appRoot, appSlugValue, 'nm is not available on this host', 'Install binutils (nm) or pass a binary to strings/imports instead.');
      }
      if (!exe) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'no executable resolved for this target', 'Pass the app executable path directly.');
      }
      const nmArgs = query === 'exports'
        ? host.mode === 'macos'
          ? [host.nm, '-gU', exe]
          : [host.nm, '-g', '--defined-only', exe]
        : [host.nm, exe];
      const r = await runCappedLines(runtime, host, nmArgs, 20000, 12000, signal);
      const rawLines = r.stdout.split('\n').filter((l) => l.trim());
      await writeRaw('raw', r.stdout);
      // .NET Framework 的 .exe 是托管程序集，nm 读不出符号（非零退出或只有报错行）时
      // 退回 ilspycmd 类型列表；只看空输出会把 nm 的报错当成符号。
      if (query === 'symbols' && /^\.exe$/i.test(exe.slice(exe.lastIndexOf('.'))) && (r.exitCode !== 0 || rawLines.length === 0) && host.external.ilspycmd) {
        return runIlspyList(exe);
      }
      const { matches, matched } = summarizeLines(rawLines, filter, maxResults);
      return wrap({
        available: true,
        summary: `${rawLines.length} lines from nm${filter ? `; ${matched} matched filter "${filter}"` : ''}`,
        matches,
        totalLines: rawLines.length,
        matched,
        truncated: rawLines.length >= 20000 || matched > matches.length,
        rawPath: artifactPaths[0],
        confidence: 0.85,
        evidence: [`${nmArgs[0]} on ${exe}`],
      });
    }

    if (query === 'imports') {
      if (host.mode === 'macos' && host.otool && exe) {
        const r = await runCappedLines(runtime, host, [host.otool, '-L', exe], 4000, 10000, signal);
        const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !l.startsWith(`${exe}:`));
        await writeRaw('raw', r.stdout);
        const { matches, matched } = summarizeLines(lines, filter, maxResults);
        return wrap({
          available: true,
          summary: `${lines.length} linked libraries from otool -L${filter ? `; ${matched} matched` : ''}`,
          matches,
          totalLines: lines.length,
          matched,
          truncated: matched > matches.length,
          rawPath: artifactPaths[0],
          confidence: 0.9,
          evidence: [`otool -L ${exe}`],
        });
      }
      if (host.mode === 'linux' && host.sh && exe) {
        const r = await runSh(runtime, host, `ldd "$1" 2>/dev/null | head -n 4000`, [exe], 10000, signal);
        const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
        await writeRaw('raw', r.stdout);
        const { matches, matched } = summarizeLines(lines, filter, maxResults);
        return wrap({
          available: true,
          summary: `${lines.length} lines from ldd${filter ? `; ${matched} matched` : ''}`,
          matches,
          totalLines: lines.length,
          matched,
          truncated: matched > matches.length,
          rawPath: artifactPaths[0],
          confidence: 0.8,
          evidence: [`ldd ${exe}`],
        });
      }
      return unavailable(query, resolved.appRoot, appSlugValue, 'no built-in import lister for this host/form', 'On Windows install dumpbin (Visual Studio) or Dependencies; on macOS otool -L is built in.', artifactPaths);
    }

    if (query === 'strings') {
      if (!host.strings || !host.sh) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'strings is not available on this host', 'Install binutils (strings) or use macOS/Linux; Windows can use Git Bash or Sysinternals strings.');
      }
      if (!exe) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'no executable resolved for this target', 'Pass the executable file or app bundle path directly.');
      }
      const script = `head -c "$2" "$1" 2>/dev/null | strings -n 6 2>/dev/null | head -n 20000`;
      const r = await runSh(runtime, host, script, [exe, String(maxBytes)], 14000, signal);
      const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      await writeRaw('raw', r.stdout);
      const { matches, matched } = summarizeLines(lines, filter, maxResults);
      return wrap({
        available: true,
        summary: `scanned first ${maxBytes} bytes of ${exe} (bounded); ${lines.length} strings collected${filter ? `, ${matched} matched "${filter}"` : ''}`,
        matches,
        totalLines: lines.length,
        matched,
        truncated: lines.length >= 20000 || matched > matches.length,
        rawPath: artifactPaths[0],
        confidence: 0.8,
        evidence: [`strings -n 6 | head (bounded ${maxBytes} bytes) on ${exe}`],
      });
    }

    if (query === 'asar') {
      const candidates = [
        `${resolved.appRoot}/Contents/Resources/app.asar`,
        `${resolved.appRoot}/resources/app.asar`,
        /\.asar$/i.test(targetPath) ? targetPath : '',
      ].filter(Boolean);
      let asarPath: string | undefined;
      for (const candidate of candidates) {
        if ((await pathKind(runtime, host, candidate, signal)) === 'file') {
          asarPath = candidate;
          break;
        }
      }
      if (!asarPath) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'no app.asar found under the target', 'This does not look like an Electron app.asar layout; check the form verdict from app_probe.', artifactPaths);
      }
      const asarCli = host.external.asar;
      if (!asarCli) {
        return unavailable(query, asarPath, appSlugValue, 'asar CLI is not installed (optional external tool, not auto-installed)', `Install with "npm i -g @electron/asar", then run: npx @electron/asar list "${asarPath}". Re-call binary_query after installing.`, artifactPaths);
      }
      const r = await runCappedLines(runtime, host, [asarCli, 'list', asarPath], 20000, 12000, signal);
      if (r.exitCode !== 0) {
        return unavailable(query, asarPath, appSlugValue, `asar CLI failed: ${r.stderr.trim().slice(0, 160)}`, 'Try "npx @electron/asar list <path>" manually in a copy of the app.', artifactPaths);
      }
      const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      await writeRaw('raw', r.stdout);
      const { matches, matched } = summarizeLines(lines, filter, maxResults);
      return wrap({
        available: true,
        asarPath,
        summary: `${lines.length} entries in app.asar${filter ? `; ${matched} matched "${filter}"` : ''}`,
        matches,
        totalLines: lines.length,
        matched,
        truncated: lines.length >= 20000 || matched > matches.length,
        rawPath: artifactPaths[0],
        confidence: 0.9,
        evidence: [`${asarCli} list ${asarPath}`],
      });
    }

    // 托管 .NET / Java 反编译（P3 扩展）：ilspycmd 只反编译单个类型，jadx 用
    // --single-class 只反编译单个类；避免整包反编译倾倒进上下文。与原生
    // rizin/Ghidra 分开路由，因为 rizin 对 .NET/Java 字节码帮不上忙。
    const selector = filter ?? '';
    const decompileTarget = resolved.kind === 'file' ? targetPath : exe;
    if (query === 'decompile' && decompileTarget && isManagedAssemblyPath(decompileTarget)) {
      if (!selector) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'decompile requires filter=<fully qualified type name>', 'Use query=symbols to list managed types (ilspycmd -l cisde), then query=decompile filter=Namespace.Type.', artifactPaths);
      }
      if (!isSafeManagedSelector(selector)) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'decompile filter contains unsupported characters for a type name', 'Use a fully qualified type name: letters, digits, _ . $ @ + - ` < > , [ ] (max 200 chars).', artifactPaths);
      }
      const ilspy = host.external.ilspycmd;
      if (ilspy) {
        const r = await runCappedLines(runtime, host, [ilspy, '-t', selector, decompileTarget], 8000, 30000, signal);
        const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
        await writeRaw('raw', r.stdout);
        if (r.exitCode === 0 && lines.length > 0) {
          const { matches, matched } = summarizeLines(lines, undefined, maxResults);
          return wrap({
            available: true,
            tool: ilspy,
            engine: 'ilspycmd',
            selector,
            summary: `${lines.length} decompiled lines for ${selector} from ilspycmd`,
            matches,
            totalLines: lines.length,
            matched,
            truncated: matched > matches.length,
            rawPath: artifactPaths[0],
            confidence: 0.8,
            evidence: [`${ilspy} -t ${selector} ${decompileTarget}`],
            note: 'Decompiled C# is evidence, not a finished patch. Validate behavior on a working copy (app_copy + app_verify) before proposing any T2/T3 change.',
          });
        }
        // .dll 只有托管这一条路；.exe 可能是原生 PE，失败后继续走原生深度工具（若已安装）。
        if (/\.dll$/i.test(decompileTarget)) {
          return unavailable(query, resolved.appRoot, appSlugValue, `ilspycmd failed for ${selector}: ${(r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`).slice(0, 160)}`, 'Run query=symbols to list fully qualified type names, then pass filter=Namespace.Type (nested types use +).', artifactPaths);
        }
      } else if (/\.dll$/i.test(decompileTarget)) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'ilspycmd is not installed (optional external tool, not auto-installed)', 'Install ILSpy CLI ("dotnet tool install -g ilspycmd"), then re-run binary_query query=decompile filter=<Namespace.Type>. Meanwhile use imports/symbols/strings.', artifactPaths);
      }
    }

    if (query === 'decompile' && decompileTarget && isJavaArchivePath(decompileTarget)) {
      if (!selector) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'decompile requires filter=<fully qualified class name>', 'Pass the class name, e.g. com.example.MainActivity (inner classes use $).', artifactPaths);
      }
      if (!isSafeManagedSelector(selector)) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'decompile filter contains unsupported characters for a class name', 'Use a fully qualified class name: letters, digits, _ . $ @ + - ` < > , [ ] (max 200 chars).', artifactPaths);
      }
      const jadx = host.external.jadx;
      if (!jadx) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'jadx is not installed (optional external tool, not auto-installed)', 'Install jadx (https://github.com/skylot/jadx) and re-run binary_query query=decompile filter=<com.example.Class>; alternative: javap -c -p on the jar/class.', artifactPaths);
      }
      const outPath = await writeAppMapFile(runtime, appSlugValue, `probes/java-decompile-${fnv1a(`${selector}:${decompileTarget}`)}.java`, '');
      if (!outPath) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'could not allocate a probe output path under the AppMap', 'Check that ~/.pure/appmap is writable.', artifactPaths);
      }
      const r = await runCappedLines(runtime, host, [jadx, '--single-class', selector, '--single-class-output', outPath, decompileTarget], 4000, 60000, signal);
      await writeRaw('raw', r.stdout);
      const source = await readTextFile(runtime, host, outPath, signal);
      const lines = source.split('\n').map((l) => l.trim()).filter(Boolean);
      if (r.exitCode !== 0 || lines.length === 0) {
        return unavailable(query, resolved.appRoot, appSlugValue, `jadx failed for ${selector}: ${(r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`).slice(0, 160)}`, 'Check the fully qualified class name (inner classes use $) and that the input is .jar/.class/.apk/.dex; jadx needs a Java runtime.', artifactPaths);
      }
      if (!artifactPaths.includes(outPath)) artifactPaths.push(outPath);
      const { matches, matched } = summarizeLines(lines, undefined, maxResults);
      return wrap({
        available: true,
        tool: jadx,
        engine: 'jadx',
        selector,
        summary: `${lines.length} decompiled lines for ${selector} from jadx`,
        matches,
        totalLines: lines.length,
        matched,
        truncated: matched > matches.length,
        rawPath: outPath,
        confidence: 0.75,
        evidence: [`${jadx} --single-class ${selector} ${decompileTarget}`],
        note: 'Decompiled Java is evidence, not a finished patch. Validate behavior on a working copy (app_copy + app_verify) before proposing any T2/T3 change.',
      });
    }

    // 深度查询（P3）：functions / xrefs / decompile 优先走 rizin/radare2；
    // rizin/radare2 缺席但检测到 Ghidra headless 时回退到 analyzeHeadless；
    // 两者都缺席时诚实降级（available:false + 安装提示），不失败整次查询。
    const deepTool = host.external.rizin ?? host.external.radare2;
    const ghidraTool = host.external.ghidra;
    if (!deepTool && !ghidraTool) {
      return unavailable(
        query,
        resolved.appRoot,
        appSlugValue,
        `${query} needs an optional deep-analysis tool (rizin or radare2, or Ghidra headless) — none found on PATH`,
        'Install rizin/radare2 or Ghidra (analyzeHeadless) for functions/xrefs/decompile; without them use symbols/imports/strings plus dynamic observation (desktop_ui_map / app_runtime_probe).',
        artifactPaths,
      );
    }
    if (!exe) {
      return unavailable(query, resolved.appRoot, appSlugValue, 'no executable resolved for deep query', 'Pass the executable file or app bundle path directly.', artifactPaths);
    }
    if ((query === 'xrefs' || query === 'decompile') && (!selector || !isSafeRizinSelector(selector))) {
      return unavailable(
        query,
        resolved.appRoot,
        appSlugValue,
        query === 'xrefs' ? 'xrefs requires filter=<symbol or address>' : 'decompile requires filter=<function symbol or address>',
        'Example filter: sym.imp.objc_msgSend or 0x100003f20 (only letters, digits, _ . $ @ : + - allowed). Use query=functions first to list addresses.',
        artifactPaths,
      );
    }
    if (!deepTool && ghidraTool) {
      const scriptPath = await writeAppMapFile(runtime, appSlugValue, 'ghidra/PureBinaryQuery.java', GHIDRA_BINARY_QUERY_SCRIPT);
      if (!scriptPath) {
        return unavailable(query, resolved.appRoot, appSlugValue, 'could not write the Ghidra helper script into the AppMap', 'Install rizin/radare2 for built-in deep queries, or run analyzeHeadless manually on a copy.', artifactPaths);
      }
      const scriptDir = scriptPath.replace(/[\\/][^\\/]+$/, '');
      const projectDir = `${scriptDir}/project`;
      if (host.mode === 'windows' && host.powershell) {
        await runPowerShell(runtime, host, `New-Item -ItemType Directory -Force -Path $args[0] | Out-Null`, [projectDir], 5000, signal);
      } else if (host.sh) {
        await runSh(runtime, host, `mkdir -p "$1"`, [projectDir], 5000, signal);
      }
      const projectName = `pureq-${fnv1a(`${appSlugValue}:${exe}:${Date.now()}`)}`;
      const ghidraArgv = [
        ghidraTool,
        projectDir,
        projectName,
        '-import',
        exe,
        '-scriptPath',
        scriptDir,
        '-postScript',
        'PureBinaryQuery.java',
        query,
        selector,
        '-deleteProject',
      ];
      const r = await runCappedLines(runtime, host, ghidraArgv, 8000, 120000, signal);
      await writeRaw('raw', r.stdout);
      const parsed = parseGhidraMarkedOutput(r.stdout);
      if (parsed.error) {
        return wrap({
          available: false,
          tool: ghidraTool,
          engine: `ghidra-${query}`,
          selector: query === 'functions' ? undefined : selector,
          reason: `Ghidra headless ${query} failed: ${parsed.error}`,
          hint: 'Run analyzeHeadless manually on a copy with the script saved under the AppMap (ghidra/PureBinaryQuery.java), or install rizin/radare2 for the built-in deep path.',
          rawPath: artifactPaths[0],
        });
      }
      const { matches, matched } = summarizeLines(parsed.lines, query === 'functions' ? filter : undefined, maxResults);
      return wrap({
        available: true,
        tool: ghidraTool,
        engine: `ghidra-${query}`,
        selector: query === 'functions' ? undefined : selector,
        summary: `${parsed.lines.length} ${query === 'functions' ? 'functions' : query === 'xrefs' ? 'xref lines' : 'decompile lines'} from Ghidra headless${query === 'functions' && filter ? `; ${matched} matched "${filter}"` : ''}`,
        matches,
        totalLines: parsed.lines.length,
        matched,
        truncated: matched > matches.length,
        rawPath: artifactPaths[0],
        confidence: parsed.lines.length > 0 ? (query === 'functions' ? 0.8 : 0.75) : 0.4,
        evidence: [`${ghidraTool} -import ${exe} -postScript PureBinaryQuery.java ${query}${query === 'functions' ? '' : ` ${selector}`}`],
        next: query === 'functions'
          ? 'Pick a function address/symbol from matches and call xrefs or decompile with filter=<address|symbol> (raw output may be large; use filter).'
          : undefined,
        note: 'Ghidra headless output is evidence, not a finished patch. Validate behavior on a working copy (app_copy + app_verify) before proposing any T2/T3 change.',
      });
    }
    if (!deepTool) {
      return unavailable(query, resolved.appRoot, appSlugValue, `${query} needs an optional deep-analysis tool`, 'Install rizin/radare2 or Ghidra headless.', artifactPaths);
    }
    const rizinScript = `"$1" -q -e scr.color=0 -c "$3" "$2" 2>&1 | head -n 5000`;
    const runRizin = async (cmd: string): Promise<ArgvRunResult> =>
      host.sh
        ? runSh(runtime, host, rizinScript, [deepTool, exe, cmd], 25000, signal)
        : runCmd(runtime, [deepTool, '-q', '-e', 'scr.color=0', '-c', cmd, exe], 25000, signal);
    if (query === 'functions') {
      const r = await runRizin('aa; afl');
      const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) {
        return unavailable(query, resolved.appRoot, appSlugValue, `rizin returned no function list (exit ${r.exitCode})`, 'The binary may be packed or rizin failed to analyze; try symbols/imports/strings or run rizin manually on a copy.', artifactPaths);
      }
      await writeRaw('raw', r.stdout);
      const { matches, matched } = summarizeLines(lines, filter, maxResults);
      return wrap({
        available: true,
        tool: deepTool,
        summary: `${lines.length} functions from rizin afl${filter ? `; ${matched} matched "${filter}"` : ''}`,
        matches,
        totalLines: lines.length,
        matched,
        truncated: lines.length >= 5000 || matched > matches.length,
        rawPath: artifactPaths[0],
        confidence: 0.8,
        evidence: [`${deepTool} -q -c 'aa; afl' ${exe}`],
        next: 'Pick a function address/symbol from matches and call xrefs or decompile with filter=<address|symbol> (raw output may be large; use filter).',
      });
    }
    if (query === 'xrefs') {
      const r = await runRizin(`aa; s ${selector}; axt`);
      const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      await writeRaw('raw', r.stdout);
      const { matches, matched } = summarizeLines(lines, undefined, maxResults);
      return wrap({
        available: true,
        tool: deepTool,
        selector,
        summary: `${lines.length} lines from rizin axt on ${selector}${lines.length === 0 ? ' (no xrefs found)' : ''}`,
        matches,
        totalLines: lines.length,
        matched,
        truncated: matched > matches.length,
        rawPath: artifactPaths[0],
        confidence: lines.length > 0 ? 0.8 : 0.5,
        evidence: [`${deepTool} -q -c 'aa; s ${selector}; axt' ${exe}`],
      });
    }
    // decompile：优先 pdc（伪 C），不可用或空输出时退回 pdf（反汇编）。
    let engine = 'pdc';
    let r = await runRizin(`aa; s ${selector}; pdc`);
    let lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    const pdcFailed = lines.length === 0 || lines.some((l) => /unknown command|invalid command|Usage:/i.test(l));
    if (pdcFailed) {
      engine = 'pdf';
      r = await runRizin(`aa; s ${selector}; pdf`);
      lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    }
    await writeRaw('raw', r.stdout);
    const { matches, matched } = summarizeLines(lines, undefined, maxResults);
    return wrap({
      available: true,
      tool: deepTool,
      selector,
      engine,
      summary: `${lines.length} lines from rizin ${engine} on ${selector}${engine === 'pdf' ? ' (pseudo-C unavailable, disassembly fallback)' : ''}`,
      matches,
      totalLines: lines.length,
      matched,
      truncated: matched > matches.length,
      rawPath: artifactPaths[0],
      confidence: lines.length > 0 ? 0.75 : 0.4,
      evidence: [`${deepTool} -q -c 'aa; s ${selector}; ${engine}' ${exe}`],
      note: 'Disassembly/pseudo-C is evidence, not a finished patch. Validate behavior on a working copy (app_copy + app_verify) before proposing any T2/T3 change.',
    });
  } catch (err) {
    return { ok: false, output: `binary_query failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

