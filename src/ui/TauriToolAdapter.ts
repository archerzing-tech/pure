// src/ui/TauriToolAdapter.ts
// v0.2 — ToolAdapter implementation that uses Tauri IPC invoke() for tool execution.
// For Vite dev (no Tauri runtime), falls back to returning no available tools.
// Built-in schemas stay shared with the CLI; researcher tools wrap the Rust web/file primitives while legacy names remain execution-compatible but hidden from new model tool lists.

import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition, GeneratedImage } from '../shared/types';
import { homeDir, join as joinPath } from '@tauri-apps/api/path';
import { channelHasHttpVerify, parseCredentialPaste, type OnboardChannelId } from '../shared/channelCredentials';
import type { Channel } from '@tauri-apps/api/core';
import { BUILT_IN_TOOL_DEFS, TOOL_METADATA, isHiddenToolName, isPublicToolName } from '../shared/toolDefs';
import { DESKTOP_APP_TOOL_DEFS, desktopAppToolkitEnabled } from '../shared/desktopAppToolkit';
import { runGitTool, type GitToolName } from '../tools/impl/git';
import { runBrowserTool, runScreenshotTool } from '../tools/impl/browser';
import { runAppProbeTool, runBinaryQueryTool, type AppIntelOutcome } from '../tools/impl/appProbe';
import { runAppRuntimeProbeTool, runDesktopUiMapTool } from '../tools/impl/appRuntime';
import { runAppCopyTool, runAppRollbackTool, runAppVerifyTool } from '../tools/impl/appExtend';
import { cachedDirectPublicApi } from '../tools/impl/publicApi';
import { classifyRewrite, rewriteRefusal } from '../shared/rewriteGate';
import { runWebSearch } from '../tools/impl/webSearch';
import type { PageFetchFn, PageFetchInit, PageFetchResult } from '../tools/impl/webSearch';
import type { ArgvRunOptions, ArgvRunResult, ArtifactKind, ChromeLaunch } from '../tools/runtime';
import { READ_FILE_HEAD_LINES } from '../shared/readFileHead';
import { readBranchFileInChunks, type BranchRawRead } from '../shared/branchOverlayPort';
import { DYNAMIC_CAPABILITY_TOOL_DEFS, isDynamicCapabilityTool, type DynamicCapabilityHooks } from '../shared/dynamicCapabilityTools';
import { mcpRegistrySearchUrl, parseMcpRegistryPayload, communityMcpCandidates, type McpCandidate } from '../shared/mcpRegistry';
import { fetchSkillBody, searchHubSkills, splitSkillMarkdown, sanitizeSkillName, normalizeHubRepo } from './skillHub';
import { filterResearchSources, isOfficialDocumentationSource, makeResearchPayload, parseWebSearchText, type ResearchSource } from '../shared/research';
export { filterResearchSources } from '../shared/research';
import { formatBytes, formatCommandError, parseToolArgsStrict } from '../shared/format';
import { loadConfig } from './config';
import { promptBudgetLiveLine } from '../shared/providers';
import { cacheQualityLiveLine } from '../shared/endpointCacheQuality';
import { buildBackgroundLaunchPlan, buildBackgroundResult, parseBackgroundPid } from '../shared/backgroundCommand';
import { listTasks, registerTask, unregisterTask } from '../shared/taskRegistry';
import { isBenignNoMatchExit } from '../shared/format';
import { imageMimeForPath } from '../shared/imageFiles';
import { loadTauriCore } from '../shared/tauri';
import { installDesktopControl } from '../shared/desktopToolkit';
import { blockedHostMessage, contentStatusFromMessage, detectHijack, hijackReason, hostBlocked, isNetworkError, netFailureHint, recordNetFailure, recordNetSuccess } from '../shared/netGuard';
import { primaryRewrite } from '../shared/sourceRewrite';
import { githubAutoMirrorFirst, githubDownloadAttempts, githubFallbackPrefixes, githubAllPathsDeadNotice, githubMirrorLadderPrefixes, isAlreadyMirrored, isGithubDownloadUrl, mirrorIsDead, normalizeGithubMirrorKey, recordMirrorOutcome, unwrapGithubMirrorUrl } from '../shared/githubAccel';
import { githubAccelerationEnabled } from '../shared/environmentAdapters';
import { netRouteProxyPair, netRouteSurfacePair, recordNetOutcome, recordNetSurfaceOutcome, unblockAttemptsBeforeMirror, directLatencyEmaOf, type NetRoutePair } from '../shared/netRoute';
import { formatNetworkPostureLine, networkPosture } from '../shared/network/posture';
import { destFromUrl } from '../shared/network/dest';
import { recordAttempt, type Destination } from '../shared/network/ledger';
// 换源工具的 GUI 侧接线。mirrorSources 是纯数据 + 纯函数，没有 node:* 依赖，
// 是这条链上唯一能安全进 WebView 包的共享模块（sourceSwitcher 不行，见下）。
import {
  AUTO_TRUST_TIERS,
  MIRROR_SOURCES,
  candidatesFor,
  fileScopeAllowed,
  type Ecosystem,
  type TrustTier,
} from '../shared/mirrorSources';
import { generateDocument, toBase64 } from '../shared/docGen';

/** curl/wget exit codes that mean "network-level failure" (resolve/connect/
 *  timeout/SSL/send/recv) — these trip the host breaker; disk-full (e.g. 13)
 *  does not, because the host is not the problem. */
const NET_DOWNLOAD_EXIT_CODES = new Set([4, 6, 7, 28, 35, 47, 55, 56]);
import type { WorkspaceRestoreResult, WorkspaceSnapshotBatch, WorkspaceSnapshotEntry, WorkspaceSnapshotPort } from '../shared/workspaceSnapshot';
import { BROWSER_UA } from '../shared/platformUa';

// ── Tool definitions (single source of truth: shared/toolDefs.ts) ──

type AppIntelToolName = 'app_probe' | 'binary_query' | 'desktop_ui_map' | 'app_runtime_probe' | 'app_copy' | 'app_verify' | 'app_rollback';

const TOOL_DEFINITIONS: ToolDefinition[] = [
  ...BUILT_IN_TOOL_DEFS,
  ...(desktopAppToolkitEnabled() ? DESKTOP_APP_TOOL_DEFS : []),
  ...DYNAMIC_CAPABILITY_TOOL_DEFS,
];

/** Web-only subset of TOOL_DEFINITIONS — exported so chat.ts can pin this
 * exact list as the LLM-visible toolsDef in plain-chat mode without
 * duplicating the schema. Order is stable (matches declaration order). */
export function getWebToolDefs(): ToolDefinition[] {
  return TOOL_DEFINITIONS.filter((t) => t.name === 'researcher_web' || t.name === 'researcher_docs');
}

/** sys_info tool def — workspace-independent (the Rust backend ignores the
 * workspace field), so plain-chat mode can always advertise it regardless of
 * the browser-tool toggle. */
export function getSysInfoToolDefs(): ToolDefinition[] {
  return TOOL_DEFINITIONS.filter((t) => t.name === 'sys_info');
}


export type InvokeFunction = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** What Rust write_app_skill reports back: the sidecar hash comparison result.
 *  `updated` is true whenever SKILL.md was (re)written; `previousHash` is null
 *  when there was no readable .pure-skill.json record (fresh install, or an
 *  install that predates version stamping). */
export interface AppSkillWriteOutcome {
  path: string;
  hash: string;
  previousHash: string | null;
  updated: boolean;
}

// Single-quote escaping for the two shells the Rust execute_command backend
// uses (`sh -c` on Unix, PowerShell on Windows): inside single quotes every
// byte is literal except the quote itself — written as '\'' for sh, '' for
// PowerShell. Used by the git_commit/git_branch cases, whose commit messages
// and branch names are arbitrary model-supplied text. Exported for other UI
// callers that rebuild execute_command strings outside the adapter (the 4.1
// auto-worktree resolver in workspace.ts runs plain git the same way).
export function isWindowsHost(): boolean {
  return typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
}

export function quoteShellArg(value: string): string {
  const escaped = isWindowsHost() ? value.replace(/'/g, "''") : value.replace(/'/g, `'\\''`);
  return `'${escaped}'`;
}

// ── Static Tauri invoke loader ──
// Loads once at module level so adapters don't need async init per-constructor.

let tauriInvoke: InvokeFunction | null = null;
let tauriChannel: typeof Channel | null = null;

async function initTauriInvoke() {
  try {
    const mod = await import('@tauri-apps/api/core');
    if (typeof mod.invoke === 'function') {
      tauriInvoke = mod.invoke as InvokeFunction;
      tauriChannel = (mod as { Channel?: typeof Channel }).Channel ?? null;
    }
  } catch {
    // No Tauri runtime — tools will be unavailable
  }
}
initTauriInvoke();


// ── Live tool output listener ──
// The Rust backend's execute_command_stream pushes stdout/stderr lines over a
// Channel as the command runs (instead of buffering everything until exit).
// chat.ts registers a listener here so each line lands in the matching tool
// row's Output panel in real time — a long-running command shows progress
// instead of a silent wait. Keyed by the LLM tool call id, the same id the
// engine uses for the id-bearing TokenDelta and the ToolResult event.

export type ToolOutputKind = 'stdout' | 'stderr';
// `progress` marks a lone-`\r` in-place redraw (pip/npm/bun progress bars): the
// GUI redraws its last progress line instead of appending another row.
export type ToolOutputListener = (toolCallId: string, kind: ToolOutputKind, line: string, progress?: boolean) => void;

// Fan-out registry: several SESSIONS can run commands concurrently (a hidden
// session streams in the background while the visible one runs its own tool),
// so a single listener slot would let one session's cleanup mute another's.
// Each send() registers its own listener and unregisters it on completion.
const toolOutputListeners = new Set<ToolOutputListener>();

export function registerToolOutputListener(fn: ToolOutputListener): () => void {
  toolOutputListeners.add(fn);
  return () => toolOutputListeners.delete(fn);
}

/** Dispatch one streamed command line to every registered session listener. */
export function dispatchToolOutput(toolCallId: string, kind: ToolOutputKind, line: string, progress?: boolean): void {
  for (const fn of toolOutputListeners) fn(toolCallId, kind, line, progress);
}

/** One message from the Rust execute_command_stream Channel. */
export type CommandStreamChunk =
  | { type: 'stdout' | 'stderr'; line: string; progress: boolean }
  | { type: 'exit'; code: number }
  | null;

/** Parse one Channel message; malformed JSON or unknown shapes return null. */
export function parseCommandStreamChunk(raw: string): CommandStreamChunk {
  let parsed: { type?: string; content?: unknown; code?: unknown; progress?: unknown } | null = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed) return null;
  if (parsed.type === 'stdout' || parsed.type === 'stderr') {
    return { type: parsed.type, line: String(parsed.content ?? ''), progress: parsed.progress === true };
  }
  if (parsed.type === 'exit') {
    return { type: 'exit', code: typeof parsed.code === 'number' ? parsed.code : -1 };
  }
  return null;
}

// ── Download progress side channel ──
// download_file reuses execute_command_stream on the native shell; the download
// wrapper prints machine-readable JSON progress lines that chat.ts renders as a
// live progress bar. Keyed by tool call id, matching the engine's ToolResult.

export interface DownloadProgressEvent {
  downloaded: number;
  total: number;
  percent: number;
  speed: number;
  state: 'downloading' | 'paused' | 'done' | 'error' | 'hidden';
  filename?: string;
  path?: string;
  via?: string;
}

export type DownloadProgressListener = (toolCallId: string, p: DownloadProgressEvent) => void;

const downloadProgressListeners = new Set<DownloadProgressListener>();

export function registerDownloadProgressListener(fn: DownloadProgressListener): () => void {
  downloadProgressListeners.add(fn);
  return () => downloadProgressListeners.delete(fn);
}

/** Dispatch one download progress event to every registered session listener. */
export function dispatchDownloadProgress(toolCallId: string, p: DownloadProgressEvent): void {
  for (const fn of downloadProgressListeners) fn(toolCallId, p);
}

/** Pause/cancel a running download: the Rust backend SIGKILLs the command's
 * process group. The partial file is kept, so a re-run with resume:true
 * continues from where it stopped (curl -C - / aria2c -c). */
export function cancelDownload(id: string): Promise<void> {
  const invoke = tauriInvoke ?? null;
  if (!invoke) return Promise.resolve();
  return invoke('kill_command', { id }).then(
    () => undefined,
    () => undefined,
  );
}

// ── download_file helpers ──
// The download runs as a native shell command via execute_command_stream. A small
// POSIX wrapper resolves the destination ($HOME / $PWD available on the Rust side),
// picks aria2c (parallel + resume) or curl (resume via -C -), and prints
// machine-readable JSON progress lines on stdout that the channel forwards to the
// UI. Total size comes from a HEAD; speed is derived by the UI from deltas.

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Map the tool's destination arg to a shell-expandable directory expression.
 * User input is sanitized so it can't inject shell metacharacters.
 * 两条下载链（native download_file_stream / shell wrapper）都把返回值当「目录」
 * 拼 `<dir>/<filename>`，所以这里必须永远吐目录：
 *  - 最后一段带扩展名 = 模型把文件路径当 destination 传了 → 取父目录（裸
 *    文件名 → 默认下载目录），否则文件名会被当目录再嵌一层；
 *  - `~/…` 是模型写「下载文件夹」最自然的形状，`~` 不在消毒白名单里，老
 *    逻辑会把它替换成 `_` 拼出 `$HOME/Downloads/_/…` 嵌套垃圾目录——文件
 *    落进用户找不到的地方（2026-10-09 真机「打开所在文件夹路径是错的」排查所及）。 */
export function resolveDownloadOutSpec(destination: string): string {
  const raw = destination.trim();
  if (/\.[A-Za-z0-9]+$/.test(raw)) {
    if (/[\\/]/.test(raw)) return resolveDownloadOutSpec(raw.replace(/[\\/][^\\/]+$/, ''));
    return '$HOME/Downloads';
  }
  if (raw.startsWith('~')) {
    const rest = raw.slice(1).replace(/[^A-Za-z0-9_.\-\/]/g, '_');
    return '$HOME' + rest;
  }
  if (raw.startsWith('/')) {
    return raw.replace(/[^A-Za-z0-9_.\-\/]/g, '_');
  }
  if (raw === 'workspace') return '$PWD';
  if (raw && raw !== 'downloads') {
    const safe = raw.replace(/[^A-Za-z0-9_.\-\/]/g, '_');
    return `$HOME/Downloads/${safe}`;
  }
  return '$HOME/Downloads';
}

export function buildDownloadCommand(url: string, outSpec: string, connections: number, filenameArg: string, resume: boolean): string {
  const u = shellQuote(url);
  const name = shellQuote(filenameArg);
  const conns = Math.max(1, Math.min(16, connections | 0));
  const resumeFlag = resume ? '-C - ' : '';
  const lines: string[] = [];
  lines.push('url=' + u);
  // Same-origin Referer — many CDNs / hotlink-protected hosts reject clients
  // that don't send one, a common "download fails silently" cause.
  lines.push('origin=$(printf "%s" "$url" | sed \'s#\\([a-z][a-z]*://[^/]*\\).*#\\1#\')');
  // outSpec 以单引号字面量交给 eval 二次解析：`$HOME`/`$PWD` 由 shell 展开，
  // 绝对路径原样通过。老写法 `"${<outSpec>}"` 拼出 `${$HOME/Downloads}` 这
  // 种 bad substitution——outdir 恒为空，整条 shell 链从未落成过一个文件。
  lines.push('outdir=$(eval echo ' + shellQuote(outSpec) + ')');
  lines.push('mkdir -p "$outdir"');
  lines.push('UA=' + shellQuote(BROWSER_UA));
  // File name: explicit arg → server Content-Disposition (one extra HEAD) →
  // URL basename → 'download'.
  lines.push('if [ -n ' + name + ' ]; then fname=' + name + '; else fname=$(curl -sI "$url" | tr -d \'\\r\' | awk -F\'filename=\' \'tolower($0) ~ /^content-disposition:/{split($2,a,";"); gsub(/[" ]/,"",a[1]); print a[1]}\'); [ -z "$fname" ] && fname=$(basename "$url" | sed \'s/[?].*//\'); [ -z "$fname" ] && fname=download; fi');
  lines.push('fpath="$outdir/$fname"');
  lines.push('total=$(curl -sI "$url" | tr -d \'\\r\' | awk \'{l=tolower($0)} l ~ /^content-length:/{c=$2} END{print c+0}\')');
  lines.push('if command -v aria2c >/dev/null 2>&1; then DL="aria2c -x ' + conns + ' -s ' + conns + ' -k 1M -c --max-tries=5 --timeout=30 --retry-wait=3 --header=\\"Referer: $origin\\" --user-agent=\\"$UA\\" -d \\"$outdir\\" -o \\"$fname\\" \\"$url\\""; VIA=aria2c; else if command -v wget >/dev/null 2>&1; then DL="wget -c -q --tries=5 --timeout=30 --header=\\"Referer: $origin\\" --user-agent=\\"$UA\\" -O \\"$fpath\\" \\"$url\\""; VIA=wget; else DL="curl -L ' + resumeFlag + '--retry 3 --retry-delay 2 -H \\"Referer: $origin\\" -A \\"$UA\\" -o \\"$fpath\\" \\"$url\\""; VIA=curl; fi; fi');
  lines.push('( eval "$DL" >/dev/null 2>&1 & PID=$!; while kill -0 $PID 2>/dev/null; do sz=$( (stat -f%z "$fpath" 2>/dev/null) || (stat -c%s "$fpath" 2>/dev/null) || echo 0 ); echo "{\\"type\\":\\"dl\\",\\"downloaded\\":$sz,\\"total\\":${total:-0},\\"filename\\":\\"$fname\\",\\"via\\":\\"$VIA\\"}"; sleep 0.3; done; wait $PID; code=$?; fsz=$( (stat -f%z "$fpath" 2>/dev/null) || (stat -c%s "$fpath" 2>/dev/null) || echo 0 ); echo "{\\"type\\":\\"done\\",\\"code\\":$code,\\"path\\":\\"$fpath\\",\\"filename\\":\\"$fname\\",\\"size\\":$fsz,\\"via\\":\\"$VIA\\"}" )');
  return lines.join('; ');
}

function parseDownloadDone(stdout: string): { code: number; path?: string; size?: number; filename?: string; via?: string } | null {
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{"type":"done"')) continue;
    try {
      const o = JSON.parse(t);
      if (o && o.type === 'done') return o;
    } catch {
      /* ignore */
    }
  }
  return null;
}

// ── Generated-image side channel ──
// generate_image's ToolResult.result carries ONLY compact metadata (the engine
// JSON-serializes it back into the LLM's tool message, so base64 image payloads
// must never ride there). The full data URLs are cached here by toolCallId and
// claimed by chat.ts when the ToolResult event arrives (takeGeneratedImages),
// then rendered as <img> cards and persisted for session replay.

const MAX_GENERATED_IMAGE_CACHE = 200;
const generatedImageCache = new Map<string, GeneratedImage[]>();

/** Claim (and remove) the generated images for a tool call id. Returns
 * undefined when nothing was cached — e.g. a non-image tool or an aborted call.
 * Bounded: the Map only ever holds in-flight tool calls plus a small tail. */
export function takeGeneratedImages(toolCallId: string): GeneratedImage[] | undefined {
  const images = generatedImageCache.get(toolCallId);
  generatedImageCache.delete(toolCallId);
  return images;
}

function cacheGeneratedImages(toolCallId: string, images: GeneratedImage[]): void {
  if (images.length === 0) return;
  generatedImageCache.set(toolCallId, images);
  while (generatedImageCache.size > MAX_GENERATED_IMAGE_CACHE) {
    const oldest = generatedImageCache.keys().next().value;
    if (oldest === undefined) break;
    generatedImageCache.delete(oldest);
  }
}

// ── Tool-diff side channel ──
// edit_file / write_file 的 old/new 全文同样绝不进 ToolResult.result(会被引擎
// 序列化回 LLM 的 tool message)。按 toolCallId 缓存在这里,chat.ts 在
// ToolResult 时认领(takeToolDiff)压成紧凑 diff 行渲染。撤销快照
// (captureWriteBatch)读文件时顺手拿到了写前旧内容,这里零额外 IO 复用它。
const MAX_TOOL_DIFF_CACHE = 50;
const MAX_TOOL_DIFF_PAYLOAD_CHARS = 1_000_000;

export interface ToolDiffPayload {
  path: string;
  old: string;
  new: string;
  /** write_file 覆盖已有文件(edit_file 恒为 true——有 old 必有被替换者)。 */
  overwrite: boolean;
}

const toolDiffCache = new Map<string, ToolDiffPayload>();

/** Claim (and remove) the old/new payload for a tool call id. Returns
 * undefined when nothing was cached — a failed edit, an oversized payload,
 * or a call that never went through this adapter (CLI). */
export function takeToolDiff(toolCallId: string): ToolDiffPayload | undefined {
  const payload = toolDiffCache.get(toolCallId);
  toolDiffCache.delete(toolCallId);
  return payload;
}

function cacheToolDiff(toolCallId: string, payload: ToolDiffPayload): void {
  if (payload.new.length > MAX_TOOL_DIFF_PAYLOAD_CHARS) return;
  toolDiffCache.set(toolCallId, payload);
  while (toolDiffCache.size > MAX_TOOL_DIFF_CACHE) {
    const oldest = toolDiffCache.keys().next().value;
    if (oldest === undefined) break;
    toolDiffCache.delete(oldest);
  }
}

import {
  ProbeGuardError,
  checkProbeTarget,
  diagnoseNetwork,
  httpStepFromClassified,
  isReservedIPv4,
  renderProbeReport,
  renderProbeReportForHuman,
  type NetVerdict,
  type ProbeStepResult,
} from '../shared/netProbeCore';

// ── diagnose_network 的 GUI 侧接线 ─────────────────────────────────────────
// 判定核心（护栏 / DoH 判定 / 归因合并 / 置信度 / 报告渲染）直接用
// shared/netProbeCore.ts，与 CLI 同源；本文件只提供 WebView 拿得到的那两个
// 原语：DoH（WebView fetch）与 HTTP（Rust 的 web_fetch_probe，它有代理与
// 劫持判定）。TCP / TLS 两步在浏览器里**真的做不了**（没有套接字、不给读对端
// 证书），如实标 skipped 并自陈，置信度由核心统一降档。
// 为什么核心与 node 适配层要分开：shared/node/netProbe.ts 在模块作用域
// import node:net / node:tls，Vite 会把 node:* 变成 __vite-browser-external
// 空壳，rollup 在**解析期**就报 "connect is not exported"，整个 WebView 构建
// 失败（不是运行期降级，已用最小 vite 工程复现）。所以拨号原语住在
// src/shared/node/（路径本身说明「仅 node 宿主」），GUI 永远只碰 core。
// 被放弃的方案：让 core 动态 import('node:net') —— Vite 仍会把同样的 external
// 桩打进 chunk，解析期报错不变。

/** 换源测速的单请求预算；并发跑完所有候选，最坏也只花这一个数。 */
const GUI_BENCH_TIMEOUT_MS = 8_000;

/** 测速路径与拼接规则在 shared/mirrorSources（纯函数，CLI 同一份）。 */
import { benchmarkUrlFor } from '../shared/mirrorSources';
import { condenseToolBody, type SummarizeForExtract } from '../shared/webExtract';
import { formatBaselineFindings, pageBaselineCheck } from '../shared/pageBaselineCheck';

/** 提炼回调:宿主用当前配置的模型把超长网页正文压成要点。类型单源已挪
 *  shared/webExtract(2026-11-04,CLI 侧也要接线),这里 re-export 兜住既有
 *  import 方。 */
export type { SummarizeForExtract } from '../shared/webExtract';
export { benchmarkUrlFor };

/** DoH 端点：WebView 里少了裸 IP 那家（1.12.12.12 的证书在浏览器侧校验不
 *  过），其余三家与 core 同一张表——「四家并行、任意一家成功即可」的判据不变，
 * 少一家只是少摊一份概率性阻断。 */
const GUI_DOH_ENDPOINTS: readonly string[] = [
  'https://dns.alidns.com/resolve',
  'https://doh.pub/resolve',
  'https://dns.google/resolve',
];

/** 护栏直接用 core 的 checkProbeTarget：护栏不一致 = GUI 上留了一个能扫内网
 * 的工具（业界已有 network-mcp 因此被当扫描器用的教训），不能因为宿主不同就
 * 各写一份。 */
export const checkGuiProbeTarget = checkProbeTarget;

/** RFC1918 + 回环 + 链路本地 + CGNAT 的判定同样只有一份（DoH 污染判定用）。 */
export const isReservedProbeIp = isReservedIPv4;

/**
 * 把一次 Rust web_fetch_probe 的结果翻译成 HTTP 层**步骤读数**。
 *
 * 归因（哪一层失败、结论是什么）由 netProbeCore 统一合并，这里只回答一件事：
 * 这一步自己读到了什么。`verdict` 是这一步的读数（step-level），不是整份报告
 * 的结论——报告的 verdict 由 core 从四步合成。
 *
 * 关键在于**区分「链路断了」与「链路通了但被拒」**：403 证明 TLS 握手成功 +
 * 请求往返完成（网络层完全正常），把它算成网络失败会让模型去换镜像，而镜像
 * 同样会 403——方向就整个反了。
 */
export function classifyGuiHttpProbe(outcome: {
  ok: boolean;
  error?: string;
  hijackSignal?: string | null;
}): { status: 'pass' | 'fail'; verdict: NetVerdict; summary: string } {
  if (outcome.hijackSignal) {
    return {
      status: 'fail',
      verdict: 'http-fail',
      summary: `应答被判定为劫持/挡板页（${outcome.hijackSignal}）——链路本身是通的，问题在链路中间设备，不在目标站`,
    };
  }
  if (outcome.ok) {
    return { status: 'pass', verdict: 'reachable', summary: '目标站点给出了正常应答（HTTP 层可达）' };
  }
  const msg = outcome.error ?? '未知错误';
  // 403 / 401 / 429 仍属「链路通」：只说明业务层拒绝，换源无济于事。
  if (/\b(401|403|407|429)\b/.test(msg)) {
    return { status: 'fail', verdict: 'http-fail', summary: `HTTP ${msg}——链路是通的（TLS 握手完成、请求往返完成），被业务层/风控拒绝；换镜像无济于事，应换凭据或换用户` };
  }
  if (/\b5\d\d\b/.test(msg)) {
    return { status: 'fail', verdict: 'http-fail', summary: `HTTP ${msg}——服务端 5xx：源侧问题，不是本机网络问题` };
  }
  if (isNetworkError(msg)) {
    return { status: 'fail', verdict: 'inconclusive', summary: `请求失败：${msg}。本宿主无法判定卡在哪一层（TCP/TLS 步已跳过），只能确认 HTTP 层没拿到应答` };
  }
  return { status: 'fail', verdict: 'http-fail', summary: `HTTP 层失败：${msg}` };
}

export interface ImageGenContext {
  /** Provider id (used for proxy-bypass matching). */
  provider: string;
  /** The provider's text-to-image model id (e.g. 'gpt-image-1'). */
  model: string;
  /** Base URL of the OpenAI-compatible endpoint (images API lives under it). */
  baseURL: string;
  /** Rust secrets key for the provider's API key (custom: 'llm.apiKey.<id>'). */
  secretKey?: string;
  /** LLM-scoped proxy URL; generate_image hits the provider's image API. */
  proxyUrl?: string;
  proxyBypassProviders?: string[];
}

export class TauriToolAdapter implements ToolAdapter {
  private workspace: string;
  private tavilyApiKey: string;
  private serperApiKey: string;
  private searxngUrl: string;
  private location: string;
  private proxyUrl: string;
  private sessionId: string;
  private invokeFn: InvokeFunction | null;
  private latestWriteBatch: WorkspaceSnapshotBatch | null = null;
  private snapshotSequence = 0;
  /** 本会话成功读过的文件——write_file 读前门的凭据（2026-11-22）。 */
  private readPaths = new Set<string>();
  /** 会话级换源（switch_package_source）注入的环境变量：只随本会话后续
   *  execute_command 生效，不落盘，进程退出即消失。 */
  private sessionSourceEnv: Record<string, string> = {};
  private readonly maxSnapshotBytes = 8 * 1024 * 1024;
  private readonly imageGen?: ImageGenContext;
  private readonly capabilityHooks?: DynamicCapabilityHooks;
  /** Pass `sandbox: true` to shell-command invocations so the Rust backend
   * wraps them in the macOS Seatbelt profile (workspace-confined writes,
   * outbound-only network) when available. Default OFF (config v16,
   * 2026-09-21): auto-approve + kernel write confinement contradicted each
   * other — venv installs into the user home died with EPERM. Explicit
   * opt-in via the config flag only. */
  private readonly sandbox: boolean;
  /** GitHub 加速（设置 → 通用）：选中节点 key + 自定义前缀；'direct' = 关闭。 */
  private readonly githubMirror: string;
  private readonly githubCustomMirror: string;
  /** web 抓取后提炼层(期4)的宿主回调:超阈值全文经一次 LLM 调用压成要点。
   *  宿主注入(chat.ts 工厂用当前配置的模型);缺席时抓取行为与旧版一致。 */
  private readonly summarizeForExtract?: SummarizeForExtract;
  private readonly mcpCandidates = new Map<string, McpCandidate>();

  /** 读前门的会话 key：相对/绝对写法、`./` 前缀与重复斜杠归一到同一个 key。
   *  读与写只要写法不同就不算「读过」，所以归一是这个门不误伤的前提。 */
  private readKey(ws: string, path: string): string {
    const normalized = path
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/\.(?=\/)/g, '')
      .replace(/^\.\//, '');
    if (normalized.startsWith('/')) return normalized;
    const base = ws.replace(/\\/g, '/').replace(/\/+$/, '');
    return base ? `${base}/${normalized}` : normalized;
  }

  constructor(workspace: string, tavilyApiKey = '', serperApiKey = '', location = '', invoke?: InvokeFunction, sessionId = '', proxyUrl = '', imageGen?: ImageGenContext, searxngUrl = '', capabilityHooks?: DynamicCapabilityHooks, sandbox = false, githubMirror = '', githubCustomMirror = '', summarizeForExtract?: SummarizeForExtract) {
    this.workspace = workspace;
    this.tavilyApiKey = tavilyApiKey;
    this.serperApiKey = serperApiKey;
    this.searxngUrl = searxngUrl;
    this.location = location;
    this.proxyUrl = proxyUrl;
    this.invokeFn = invoke ?? null;
    this.sessionId = sessionId;
    this.imageGen = imageGen;
    this.capabilityHooks = capabilityHooks;
    this.sandbox = sandbox;
    this.githubMirror = githubMirror;
    this.githubCustomMirror = githubCustomMirror;
    this.summarizeForExtract = summarizeForExtract;
  }

  /** GitHub 加速（设置 → 通用）的回退链；关闭 / 未配置时只有直连一级。 */
  private githubAccelPrefixes(): string[] {
    return githubFallbackPrefixes(this.githubMirror, this.githubCustomMirror);
  }

  private call(command: string, args?: Record<string, unknown>): Promise<unknown> {
    const invoke = this.invokeFn ?? tauriInvoke;
    if (!invoke) return Promise.reject(new Error('Tauri runtime not available — tools disabled'));
    return invoke(command, args);
  }

  /** 有会话级换源环境时才传 env，避免给每条命令都塞一个空对象。 */
  private sourceEnvCallArg(): { env?: Record<string, string> } {
    return Object.keys(this.sessionSourceEnv).length > 0 ? { env: this.sessionSourceEnv } : {};
  }

  /** The five git tools share the single-source implementation (W3/D1=A);
   * this adapter contributes the runtime primitive only. */
  private async handleGitTool(name: GitToolName, args: Record<string, unknown>, toolCallId: string, start: number): Promise<ToolResult> {
    const outcome = await runGitTool(name, args, this, { cwd: this.workspace });
    if (outcome.ok) {
      return { id: toolCallId, toolName: name, result: outcome.output, success: true, duration: Date.now() - start };
    }
    return { id: toolCallId, toolName: name, error: outcome.output, success: false, duration: Date.now() - start };
  }

  /** ToolRuntime primitive: direct argv via the Rust run_argv command — no
   * shell on any platform, so the implementation layer never quotes. The
   * Seatbelt sandbox follows the same switch as execute_command (run_argv
   * wraps the argv itself). Timeout is the Rust-side hard cap; git-level
   * tools are local operations, so no proxy env is injected. Public: the
   * adapter itself satisfies ToolRuntime, which implementations pass as
   * `this`. */
  async runArgv(argv: string[], options: ArgvRunOptions = {}): Promise<ArgvRunResult> {
    return await this.call('run_argv', {
      workspace: options.cwd ?? this.workspace,
      argv,
      sandbox: this.sandbox,
    }) as ArgvRunResult;
  }

  /** ToolRuntime primitive: the WebView cannot stat arbitrary paths — the
   * candidates list (platform union, single-sourced in the rasterizer
   * module) is probed by the Rust find_chrome command. */
  async resolveExecutable(candidates: string[]): Promise<string | null> {
    return await this.call('find_chrome', { candidates }) as string | null;
  }

  /** ToolRuntime primitive: Chrome spawn + stderr DevTools-port parsing live
   * in the Rust launch_chrome command (the host owns the throwaway
   * user-data-dir and its cleanup). */
  async launchHeadlessChrome(chromePath: string, args: string[]): Promise<ChromeLaunch | null> {
    return await this.call('launch_chrome', { chromePath, args }) as ChromeLaunch | null;
  }

  /** ToolRuntime primitive: screenshots persist via the Rust save_artifact
   * command (it computes ~/.pure/cache/<kind>/ itself, matching the CLI
   * side's writeArtifact). */
  async writeArtifact(kind: ArtifactKind, basename: string, bytes: Uint8Array): Promise<string> {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return await this.call('save_artifact', { kind, basename, dataBase64: btoa(binary) }) as string;
  }

  /** 桌面应用智能工具（P0/P1）共用单源实现：appProbe.ts + appRuntime.ts。 */
  private async handleAppIntelTool(
    name: AppIntelToolName,
    args: Record<string, unknown>,
    toolCallId: string,
    signal: AbortSignal | undefined,
    start: number,
  ): Promise<ToolResult> {
    try {
      let outcome: AppIntelOutcome;
      switch (name) {
        case 'app_probe': outcome = await runAppProbeTool(args, this, signal); break;
        case 'binary_query': outcome = await runBinaryQueryTool(args, this, signal); break;
        case 'desktop_ui_map': outcome = await runDesktopUiMapTool(args, this, signal); break;
        case 'app_runtime_probe': outcome = await runAppRuntimeProbeTool(args, this, signal); break;
        case 'app_copy': outcome = await runAppCopyTool(args, this, signal); break;
        case 'app_verify': outcome = await runAppVerifyTool(args, this, signal); break;
        default: outcome = await runAppRollbackTool(args, this, signal); break;
      }
      return { id: toolCallId, toolName: name, result: outcome.output, success: outcome.ok, duration: Date.now() - start };
    } catch (err) {
      return { id: toolCallId, toolName: name, error: err instanceof Error ? err.message : 'app intel tool failed', success: false, duration: Date.now() - start };
    }
  }

  /** browser / screenshot share the single-source headless-Chrome
   * implementation; this adapter contributes the OS primitives only
   * (W3/D1=A + W4). */
  private async handleBrowserTool(name: 'browser' | 'screenshot', args: Record<string, unknown>, toolCallId: string, start: number): Promise<ToolResult> {
    try {
      const outcome = name === 'browser'
        ? await runBrowserTool(args, this)
        : await runScreenshotTool(args, this);
      // W4-2: the screenshot rides ToolResult.images so the engine folds it
      // into the next tool message and the model actually sees the page.
      const images = outcome.screenshot
        ? [{ dataUrl: outcome.screenshot.dataUrl, mimeType: outcome.screenshot.mimeType, path: outcome.screenshot.path }]
        : undefined;
      return { id: toolCallId, toolName: name, result: outcome.output, success: outcome.ok, duration: Date.now() - start, images };
    } catch (err) {
      return { id: toolCallId, toolName: name, error: err instanceof Error ? err.message : 'browser tool failed', success: false, duration: Date.now() - start };
    }
  }

  /**
   * execute_command / git_* 传给 Rust 的 proxyUrl 会变成子进程的
   * HTTP(S)_PROXY 环境变量，作用于子进程会访问的**任意**主机——没有单一目标
   * 可分类，所以走 command 出口面决策。这个面不提供反向兜底：把同一条命令
   * 换条路重跑是有害的（`git push`、`npm publish`、`rm`），所以一旦押错，
   * 只能靠真失败后的学习翻面，而不是悄悄重跑。
   */
  private shellProxy(): string {
    return netRouteSurfacePair('command', this.proxyUrl).proxyUrl;
  }

  /** 超量输出落盘不硬截（GUI 版）：>30k 的最终 result 全文经 Rust 写进系统
   * 临时目录，返回体只带头尾预览+路径（模型要全文用 read_file）。CLI 侧
   * NodeToolAdapter.spillOversizeOutput 同形态同阈值。 */
  private async spillOversizeOutput(text: string): Promise<string> {
    if (text.length <= OUTPUT_SPILL_LIMIT) return text;
    const name = `pure-tool-output-${Date.now()}.log`;
    try {
      const path = await this.call('write_temp_file', { name, content: text }) as string;
      return `${text.slice(0, OUTPUT_SPILL_PREVIEW)}\n...[snip]...\n${text.slice(-OUTPUT_SPILL_PREVIEW)}\n[output truncated: ${text.length} chars total — full output saved to ${path} (read_file to see all)]`;
    } catch {
      return `${text.slice(0, OUTPUT_SPILL_PREVIEW)}\n...[snip]...\n${text.slice(-OUTPUT_SPILL_PREVIEW)}\n[output truncated: ${text.length} chars total (spill failed)]`;
    }
  }

  /**
   * diagnose_network 的 GUI 实现：判定完全委托 shared/netProbeCore，这里只
   * 注入 WebView 拿得到的两个原语（DoH 走 WebView fetch，HTTP 走 Rust 的
   * web_fetch_probe），TCP / TLS 如实 skipped。
   *
   * HTTP 层走 Rust 而不是 WebView fetch：后者受 CORS 限制且不认应用代理配置，
   * 而「用户配了代理」正是这个工具最常被调用的场景。
   */
  private async runGuiNetworkProbe(
    toolId: string,
    toolName: string,
    start: number,
    target: string,
    humanReadable: boolean,
  ): Promise<ToolResult> {
    const tcpNote = 'TCP：本宿主（GUI/WebView）没有套接字原语，无法区分 SYN 被丢弃与端口被拒';
    const tlsNote = 'TLS：本宿主无法读取对端证书，无法校验证书与域名是否匹配';
    try {
      const report = await diagnoseNetwork(target, {
        dohEndpoints: GUI_DOH_ENDPOINTS,
        unavailableNotes: {
          dns: 'DNS/DoH：WebView 没有可用的 fetch 原语（CORS 会掐掉 DoH 端点）',
          tcp: tcpNote,
          tls: tlsNote,
        },
        deps: {
          fetchImpl: typeof fetch === 'function' ? fetch : null,
          // 显式 null = 本宿主没有该原语（能力自陈要看这个区别）。
          tcpProbe: null,
          tlsProbe: null,
          // 单次尝试，不走 runRouted 的反向兜底：诊断要回答的是「**当前这条
          // 路径**通不通」，自动换一条路重跑会把故障证据洗掉。
          httpProbe: async (url): Promise<ProbeStepResult> => {
            let outcome: { ok: boolean; error?: string; hijackSignal?: string | null };
            try {
              const payload = await this.call('web_fetch_probe', {
                workspace: this.workspace,
                url,
                maxChars: 2000,
                proxyUrl: this.proxyUrl || null,
              }) as { statusOk?: boolean; hijackSignal?: string | null };
              outcome = { ok: payload?.statusOk === true, hijackSignal: payload?.hijackSignal ?? null };
            } catch (err) {
              outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
            const step = classifyGuiHttpProbe(outcome);
            if (step.status === 'pass') {
              return { step: 'http', status: 'pass', ms: 0, summary: step.summary };
            }
            // inconclusive = 宿主无法定位成因：交回 core，它会如实报
            // inconclusive 而不是硬凑一个「HTTP 层失败」的结论。
            if (step.verdict === 'inconclusive') {
              return { step: 'http', status: 'fail', ms: 0, summary: step.summary };
            }
            return httpStepFromClassified(step.summary, step.verdict, [
              outcome.hijackSignal
                ? '这是链路中间设备改写应答，不是目标站的问题；换镜像无效，应检查本机网络出口（代理 / DNS / 运营商）。'
                : '先区分「源侧问题」与「本机网络问题」：换一个已知可达的源对照测试最快。',
            ]);
          },
        },
      });
      const baseText = humanReadable ? renderProbeReportForHuman(report) : renderProbeReport(report);
      // 本次探测只是「这一跳」的读数；末尾附一行学习表里的历史现状，让模型
      // 能区分「从没通过」与「刚才还活着、是这一次抽风」。只读格式化，
      // 不改上面的结论，也不触发新的探测。
      const text = `${baseText}\n${formatNetworkPostureLine(networkPosture(target, { proxyUrl: this.proxyUrl || undefined }, Date.now(), directLatencyEmaOf))}`;
      // 不可达不是「工具坏了」：success:true 让模型读到归因，而不是把它当成
      // 需要重试的执行错误（与 CLI 侧同一处理）。
      return { id: toolId, toolName, result: text, success: true, duration: Date.now() - start };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ProbeGuardError || /拒绝|不在允许名单/.test(msg)) {
        return { id: toolId, toolName, error: `diagnose_network: ${msg}`, success: false, duration: Date.now() - start };
      }
      return { id: toolId, toolName, error: `diagnose_network: ${msg}`, success: false, duration: Date.now() - start };
    }
  }

  /**
   * switch_package_source 的 GUI 实现。
   *
   * 边界与 CLI 侧完全一致：默认 session 档（纯计算，零落盘零 spawn），
   * file 档必须 confirm:true 且非 dry-run。
   *
   * file 档为什么在这里降级为「去 CLI 执行」：GUI 侧写文件要走 Rust 的
   * write_file，而它的入参是 (workspace, path) 且受 path_policy 约束；
   * ~/.npmrc 这类**用户主目录之外**的路径虽然允许绝对路径，但那样等于让
   * 模型经由 write_file 改写任意外部文件——而 sourceSwitcher 的 journal
   * 契约（写前读旧值 → 记 journal → 才写）依赖 node:fs 的原子追加，WebView
   * 里没有等价原语。所以这里**不假装成功**，而是给出确切的 CLI 命令。
   */
  private async runGuiSwitchSource(
    toolId: string,
    toolName: string,
    start: number,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const ecosystemRaw = String(args.ecosystem ?? '').trim();
    const ecosystem = ecosystemRaw as Ecosystem;
    if (!(ecosystemRaw in MIRROR_SOURCES)) {
      return {
        id: toolId, toolName, success: false, duration: Date.now() - start,
        error: `switch_package_source: 未知生态：${ecosystemRaw || '（空）'}。可用：${Object.keys(MIRROR_SOURCES).join(', ')}`,
      };
    }
    const tiers = Array.isArray(args.enabledTrustTiers)
      ? (args.enabledTrustTiers.map(String).filter((t): t is TrustTier => t === 't0' || t === 't1' || t === 't2' || t === 't3'))
      : undefined;
    const enabledTiers = tiers ?? AUTO_TRUST_TIERS;
    const scope = args.scope === 'file' ? 'file' : 'session';
    // schema 声明的是 dry_run（snake_case），旧调用方/测试传 dryRun——两个拼法都认。
    const dryRunRaw = args.dry_run ?? args.dryRun;
    // 会话档不落盘：默认直接生效；显式 dry_run:true 时只预览、不写入会话环境。
    const previewOnly = dryRunRaw === true;
    const mirrors = MIRROR_SOURCES[ecosystem];
    const requested = String(args.source ?? 'auto').trim();

    // ── 选源 ──
    const candidates = candidatesFor(ecosystem, { enabledTiers });
    let selected = candidates[0];
    let fromInventory = true;
    const warnings: string[] = [];
    let benchmarkLines: string[] = [];
    if (requested === 'auto') {
      // source:'auto' 是**默认档**，不能跳过测速直接取首选项——那等于让 GUI
      // 用户永远拿到「清单里排第一」而不是「当前真的最快的那个」，而 CLI
      // 用户拿到的是测速结果。同一份清单在两端给出不同答案，比不做还糟。
      // 并发跑（不是串行）：串行 8s×N 意味着用户干等 40s。
      const results = await Promise.all(candidates.map(async (c) => {
        const url = benchmarkUrlFor(ecosystem, c.url);
        const started = Date.now();
        try {
          const payload = await this.call('fetch_url_text', {
            url,
            accept: '*/*',
            proxyUrl: netRouteProxyPair(url, this.proxyUrl).proxyUrl || null,
            timeoutSecs: Math.ceil(GUI_BENCH_TIMEOUT_MS / 1000),
          }) as string;
          return `${c.url}\tOK  \t${Date.now() - started}ms\t${String(payload).slice(0, 40).replace(/\s+/g, ' ')}`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // 「拿到了任何状态码」即证明链路通：401/403 说明 TLS 握手成功 +
          // 往返完成，正是最该换源的场景，绝不能算失败。
          const status = /\b([45]\d\d)\b/.exec(msg)?.[1];
          const reachable = Boolean(status) && Number(status) < 500;
          return `${c.url}\t${reachable ? 'OK  ' : 'FAIL'}\t${Date.now() - started}ms\t${reachable ? `HTTP ${status}` : msg.slice(0, 60)}`;
        }
      }));
      // 有有效响应的按延迟升序，没有的排后面——判据与 sourceSwitcher.pickBest
      // 一致（先看「有没有回答」，再比「多快」），否则死源会因为回得快而胜出。
      // 一处刻意的差异：GUI 把 5xx 直接记 FAIL（源不可用即出局），CLI/shared
      // 的 pickBest 让 5xx 垫底参赛——两者都保证健康源照赢，只在没有健康源
      // 时分叉（GUI 回落首选并告警，CLI 选出最快的 5xx 并带着状态码明细）。
      const ranked = [...results].sort((a, b) => {
        const okA = a.includes('\tOK  ') ? 0 : 1;
        const okB = b.includes('\tOK  ') ? 0 : 1;
        return okA !== okB ? okA - okB : Number(/\t(\d+)ms/.exec(a)?.[1] ?? 1e9) - Number(/\t(\d+)ms/.exec(b)?.[1] ?? 1e9);
      });
      benchmarkLines = ranked;
      const best = ranked.find((r) => r.includes('\tOK  '));
      if (best) {
        const bestUrl = best.split('\t')[0];
        selected = candidates.find((c) => c.url === bestUrl) ?? selected;
      } else {
        warnings.push(`所有候选源测速均未拿到有效响应，回落为生态默认首选 ${selected.url}——请用 diagnose_network 确认是本机网络问题还是源侧问题`);
      }
    } else if (requested && requested !== 'default') {
      const inList = candidates.find((c) => c.url === requested);
      if (inList) {
        selected = inList;
      } else if (requested === candidates[0]?.url) {
        selected = candidates[0];
      } else {
        // 手工 URL 不在**已授权候选集**内：允许，但必须显式说明信任层级未知。
        const looksLikeUrl = /^https?:\/\//.test(requested) || /^sparse\+https?:\/\//.test(requested);
        if (!looksLikeUrl) {
          return {
            id: toolId, toolName, success: false, duration: Date.now() - start,
            error: `switch_package_source: source 必须是合法 URL（收到：${requested}）`,
          };
        }
        // 用户显式点名某个 URL **本身就是这一次的显式选择**，所以 session 档
        // 放行（进程退出即消失，可回退性最高）；file 档要落盘、会长期影响该
        // 用户所有项目，仍需设置里开启 t3。
        if (scope === 'file') {
          return {
            id: toolId, toolName, success: false, duration: Date.now() - start,
            error: 'switch_package_source: file 级写入不接受清单外的自配源：请先显式开启 T3 信任分层，或改用 session 档（不落盘、进程退出即消失）。',
          };
        }
        selected = { url: requested, trust: 't3', notes: '用户手工指定，不在受信任清单内；未做来源核验' };
        // 「在清单内」与「在已授权候选集内」是两件事：T2 源在清单里，但默认
        // 被 AUTO_TRUST_TIERS 过滤掉，于是它落到这条分支并被降级成 t3 自配。
        // 判据必须与 sourceSwitcher 同义（按 URL 查全量清单），否则会出现
        // 「GUI 拒了、CLI 放行」这种两端不一致。
        fromInventory = MIRROR_SOURCES[ecosystem].sources.some((s) => s.url === requested);
        warnings.push(fromInventory
          ? '该源在清单内但其信任分层未获授权，按 T3 用户自配处理：未核验运营方，内容可被任意替换'
          : '该源不在受信任清单内，按 T3 用户自配处理：未核验运营方，内容可被任意替换');
      }
    }
    if (!selected) {
      return { id: toolId, toolName, success: false, duration: Date.now() - start, error: 'switch_package_source: 没有可用候选源' };
    }
    // 只对**清单内**的源卡信任分层闸门：清单外的自配 URL 已在上一步按 scope
    // 分别处理过了，这里再拦一次就是把 session 档也堵死，与 CLI 侧不一致。
    if (fromInventory && (selected.trust === 't2' || selected.trust === 't3') && !enabledTiers.includes(selected.trust)) {
      return {
        id: toolId, toolName, success: false, duration: Date.now() - start,
        error: `switch_package_source: 该源属 ${selected.trust} 信任分层（第三方公益代理 / 用户自配），默认关闭。请在设置里显式开启后再试；开启后下载二进制仍必须校验 sha256。`,
      };
    }
    if (selected.trust === 't2' || selected.trust === 't3') {
      warnings.push(`${selected.trust} 源已由你显式指定：无 SLA、响应体可被任意替换。下载任何二进制后必须校验 sha256。`);
    }

    // ── 生态级陷阱（与 CLI 侧逐字对齐，避免同一模型在两端学到不同的坑）──
    if (ecosystem === 'npm') {
      warnings.push('npm lockfile 陷阱：package-lock.json 里每个包固化了 resolved 完整 URL。换源前生成的 lockfile 会让 npm ci 继续走老 URL——必须重新生成 lockfile，或用 npm install --registry=<url> 单次指定。');
    }
    if (ecosystem === 'pip') {
      warnings.push('影响该用户的所有 Python 项目（不只是当前目录）；绝不要改用 extra-index-url，pip 官方明确警告它会引入依赖混淆。');
    }
    if (ecosystem === 'go') {
      warnings.push('GOPROXY 已补 ,direct 回退：代理全挂时回落到 VCS 直连（慢但不会彻底失败）。');
    }
    const hasEnvSwitch = mirrors.sessionEnvKeys.length > 0;
    if (!hasEnvSwitch) {
      warnings.push(`${mirrors.displayName} 没有环境变量换法：已改为给出命令/配置建议，不做任何注入`);
    }
    if (ecosystem === 'docker' && mirrors.fileScopeBlockedReason) warnings.push(mirrors.fileScopeBlockedReason);

    const envMap: Record<string, string> = {};
    if (hasEnvSwitch) {
      for (const key of mirrors.sessionEnvKeys) {
        envMap[key] = key === 'npm_config_registry' ? selected!.url
          : key === 'GOPROXY' ? (selected!.url.includes(',') ? selected!.url : `${selected!.url},direct`)
            : key === 'CARGO_REGISTRIES_CRATES_IO_INDEX' ? (selected!.url.startsWith('sparse+') ? selected!.url : `sparse+${selected!.url}`)
              : selected!.url;
      }
    }
    const envLines = hasEnvSwitch
      ? Object.entries(envMap).map(([key, value]) => `  ${key}=${value}`)
      : ['  （无）'];

    const summary: string[] = [];
    summary.push(`${mirrors.displayName} → ${selected.url}（信任分层 ${selected.trust}${selected.operator ? ` · ${selected.operator}` : ''}）`);

    if (scope === 'session') {
      if (hasEnvSwitch) {
        if (previewOnly) {
          summary.push(
            '会话级换源预览（dry_run:true，未应用）：',
            ...envLines,
            '未改动本会话后续 execute_command 的环境。',
          );
        } else {
          // 直接记到适配器上：后续 execute_command 自动带上，模型不用手拼
          // env 前缀（漏一次就等于没换源）。
          Object.assign(this.sessionSourceEnv, envMap);
          summary.push(
            '会话级换源（不落盘、未写入任何文件、未 spawn 任何命令）：',
            ...envLines,
            '已自动应用到本会话后续 execute_command（进程退出即失效）。',
            '未写入任何文件；未 spawn 任何命令。',
          );
        }
      } else {
        // 没有环境变量换法的生态（docker / maven / github）：说清「什么都没改」，
        // 而不是列一个空的「注入以下变量」——那会让模型以为注入成功过。
        summary.push(
          `会话级换源：${mirrors.displayName} → ${selected.url}。该生态没有环境变量换法，未做任何改动。`,
          '未写入任何文件；未 spawn 任何命令。',
          '可用的做法见下方「建议」。',
        );
      }
    } else {
      // file 档：护栏与降级说明。绝不在这里「假装写成功了」。
      if (!fileScopeAllowed(ecosystem)) {
        summary.push(`file 级换源被拒绝：${mirrors.fileScopeBlockedReason ?? '该生态不支持 file 级写入'}。未做任何改动。`);
      } else if (args.confirm !== true || dryRunRaw !== false) {
        // dry_run 缺省为 true，所以「真要写」必须同时满足 confirm:true 且
        // dry_run:false。任一不满足就只给计划，绝不落盘。
        const gate = args.confirm !== true
          ? '缺少 confirm:true（用户未显式批准）'
          : '缺少 dry_run:false（仍处于 dry-run，未要求真正写入）';
        summary.push(`file 级换源被拒绝：${gate}。未做任何改动。`);
      } else {
        summary.push(
          `file 级换源在 GUI（桌面版）下不可执行，需要在 CLI 环境执行。未做任何改动。`,
          '',
          '确切命令：',
          `  pure source ${ecosystem} --source ${selected.url} --scope file --confirm${selected.trust === 't2' || selected.trust === 't3' ? ` --enabled-tier ${selected.trust}` : ''}`,
          '',
          '或直接手改配置文件（键名见下）：',
          `  ${ecosystem === 'npm' ? '~/.npmrc' : ecosystem === 'pip' ? '~/.config/pip/pip.conf' : ecosystem === 'cargo' ? '~/.cargo/config.toml' : ecosystem === 'go' ? '~/.config/go/env' : ecosystem === 'composer' ? '~/.config/composer/config.json' : ecosystem === 'rubygems' ? '~/.gemrc' : '~/.huggingface/mirror.env'}`,
          '',
          'CLI 侧会先写 journal（~/.pure/source-switch-journal.jsonl）再落盘，回滚语义是「删键」而不是把上游 URL 写回去。',
          '注意：GUI 不做这次写入，是因为它必须遵守「写前读旧值 → 记 journal → 才写」的契约，而该契约依赖 CLI 的原子文件操作；GUI 侧宁可拒绝，也不做一次没有回滚依据的写入。',
        );
      }
    }

    const lines = [
      ...summary,
      ...(benchmarkLines.length > 0 ? ['', '测速明细（按「先看有没有回答，再比多快」排序）：', ...benchmarkLines.map((r) => `  ${r.split('\t').join('  ')}`)] : []),
      ...(warnings.length > 0 ? ['', '注意：', ...warnings.map((w) => `- ${w}`)] : []),
    ];
    return { id: toolId, toolName, result: lines.join('\n'), success: true, duration: Date.now() - start };
  }

  /**
   * 统一的「先试首选路由、网络类失败（或被劫持伪装成的成功）再试一次反向
   * 路由」执行器。所有 HTTP 出口都走这里，保证「配了代理一定有兜底」这条
   * 契约在工具侧同样成立——历史上 web_search / web_public_api /
   * download_file 直接把 this.proxyUrl 传下去（代理永远优先），而
   * web_fetch 走 netRouteProxyPair（直连优先 + 兜底），同一个配置在两个
   * 出口得到两种相反的答案：代理挂了这几个出口全挂，代理只是备用时它们
   * 又白白绕一圈。
   *
   * `inspect` 用于在「成功」之后仍然判定内容是否为劫持页：Rust 只看
   * status.is_success()，200 的广告页会被当成真内容交给模型。
   */
  private async runRouted<T>(
    route: NetRoutePair,
    run: (proxyUrl: string) => Promise<T>,
    inspect?: (value: T) => string | null,
    dest?: Destination,
  ): Promise<T> {
    const host = route.host ?? '';
    // 劫持页是一个「成功但不可信」的结局：HTTP 200，内容不是用户要的东西。
    // 它必须走网络失败那条路（兜底重试 + unlearn 这条错路），但不靠错误文本
    // 传递——那是隐式契约，改一个词就静默失效。
    type Attempt = { ok: true; value: T; ms: number } | { ok: false; network: boolean; hijack: boolean; contentStatus?: number; msg: string; ms: number };
    const attempt = async (proxyUrl: string): Promise<Attempt> => {
      const t0 = Date.now();
      try {
        const value = await run(proxyUrl);
        const hijack = inspect?.(value) ?? null;
        if (!hijack) return { ok: true, value, ms: Date.now() - t0 };
        return { ok: false, network: true, hijack: true, ms: Date.now() - t0, msg: `${hijackReason({ hijacked: true, signal: hijack })}（${hijack}）` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 内容性 4xx 优先于词表判定：404 的综合文案含「fetch failed」，直接问
        // isNetworkError 会被误吞成网络类 → 白白换路重试 + 把直连翻面。
        const contentStatus = contentStatusFromMessage(msg);
        return { ok: false, network: contentStatus === undefined && isNetworkError(msg), hijack: false, contentStatus, ms: Date.now() - t0, msg };
      }
    };
    const learn = (proxyUrl: string, res: Attempt): void => {
      if (host) recordNetOutcome(host, proxyUrl ? 'proxy' : 'direct', res.ok);
      // P0b 账本入账：每步出口尝试留样本（工具出口读完整 body = total 口径）。
      // 失败族只标亲见的（劫持），网络错误文本不猜分类——那是 P1 的活。
      if (dest) {
        recordAttempt(dest, {
          transport: proxyUrl ? 'app-proxy' : 'direct',
          ok: res.ok,
          ms: res.ms,
          msScope: 'total',
          ...(res.ok ? {} : res.hijack ? { failure: 'hijack' as const } : {}),
          ...(!res.ok && res.contentStatus !== undefined ? { status: res.contentStatus } : {}),
        });
      }
    };

    // 打通路径的 75% 预算：首选 → 反向 → 首选·退避重试（未配代理时只有直连）。
    // netRouteProxyPair 已给出「首选 + 反向」，从中展开三步即用户定的口径。
    const seq = route.fallbackProxyUrl === null
      ? [route.proxyUrl]
      : [route.proxyUrl, route.fallbackProxyUrl, route.proxyUrl];
    let lastMsg = '';
    for (let i = 0; i < seq.length; i++) {
      const res = await attempt(seq[i]!);
      if (res.ok) {
        if (host) recordNetSuccess(host);
        learn(seq[i]!, res);
        return res.value;
      }
      lastMsg = res.msg;
      // 没有 host、或非网络类失败（内容不对等）——换出口没有意义，原样上报。
      // 内容性 4xx（404/410）仍入账（状态码是 P1 的证据）但不换路不翻面。
      if (!host || !res.network) {
        if (res.contentStatus !== undefined) learn(seq[i]!, res);
        throw new Error(res.msg);
      }
      learn(seq[i]!, res);
    }
    // 有反向兜底（配了代理）且预算用尽仍失败：记熔断；没配代理则原样上报。
    if (route.fallbackProxyUrl === null) throw new Error(lastMsg);
    const { tripped } = recordNetFailure(host);
    throw new Error(tripped ? blockedHostMessage(host, lastMsg) : lastMsg);
  }

  /** 无单一目标 host 的出口（搜索/公共 API 扇出到几十个后端）：用出口面
   *  决策而不是 host 决策，兜底契约不变。 */
  private async runRoutedSurface<T>(
    surface: 'web_search' | 'web_public_api',
    run: (proxyUrl: string, attempt: number) => Promise<T>,
  ): Promise<T> {
    const pair = netRouteSurfacePair(surface, this.proxyUrl);
    const learn = (proxyUrl: string, ok: boolean): void => recordNetSurfaceOutcome(surface, proxyUrl ? 'proxy' : 'direct', ok);
    // 打通路径的 75% 预算：首选 → 反向 → 首选·退避重试。
    const seq = pair.fallbackProxyUrl === null
      ? [pair.proxyUrl]
      : [pair.proxyUrl, pair.fallbackProxyUrl, pair.proxyUrl];
    let lastErr: unknown = new Error(`${surface} network failed`);
    for (let i = 0; i < seq.length; i++) {
      try {
        const value = await run(seq[i]!, i);
        learn(seq[i]!, true);
        return value;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        learn(seq[i]!, false);
        if (pair.fallbackProxyUrl === null || !isNetworkError(msg)) throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** Rust fetch_page command 的 PageFetchFn 包装（web_search 与公共 API
   *  直查共用）：reqwest 透传 + base64 解码 + 学习到的 proxyUrl。 */
  private makeIpcFetchPage(proxyUrl: string): PageFetchFn {
    return async (url, init) => {
      const raw = await this.call('fetch_page', {
        url,
        headers: init?.headers && Object.keys(init.headers).length > 0 ? init.headers : null,
        method: init?.method ?? null,
        body: init?.body ?? null,
        timeoutMs: init?.timeoutMs ?? null,
        proxyUrl: proxyUrl || null,
      }) as { status: number; finalUrl: string; contentType: string; setCookie: string | null; bodyBase64: string };
      const bytes = new Uint8Array(Math.ceil(raw.bodyBase64.length * 3 / 4));
      const written = atob(raw.bodyBase64);
      for (let i = 0; i < written.length; i++) bytes[i] = written.charCodeAt(i);
      return {
        status: raw.status,
        finalUrl: raw.finalUrl,
        contentType: raw.contentType,
        setCookie: raw.setCookie,
        body: bytes.subarray(0, written.length),
      };
    };
  }

  /** web_cache IPC 的 deps 片段（web_search 与公共 API 直查共用同一份
   *  Rust WebCache，键与 CLI 共盘）。 */
  private webCacheDeps(): { cacheGet: (key: string) => Promise<string | undefined>; cacheSet: (key: string, value: string, ttlMs: number) => void } {
    return {
      cacheGet: async (key) => {
        const hit = await this.call('web_cache_get', { key }) as string | null;
        return hit ?? undefined;
      },
      cacheSet: (key, value, ttlMs) => { void this.call('web_cache_set', { key, value, ttlMs }); },
    };
  }

  /** web_search 单源编排（tools/impl/webSearch）的 GUI 接线：编排、cookie
   * jar、CJK 相关性门、缓存键全部与 CLI 共用同一份 TS 实现；本方法只提供
   * 三个原语——网络走 Rust fetch_page（reqwest + 学习到的 proxyUrl），env
   * 只映射 Settings 三值，缓存走 Rust 的 WebCache（与 CLI 共盘同键）。 */
  private async searchViaSingleSource(query: string, maxResults: number, proxyUrl: string, attempt = 0): Promise<string> {
    const fetchPage = this.makeIpcFetchPage(proxyUrl);
    // WebView 无 process.env：API 后端凭据只能来自 Settings → Tools 的三值。
    // EXA / JINA 在 GUI 无配置渠道，显式不启用（env 返回空即跳过这两个后端）。
    const env = (key: string): string => {
      if (key === 'TAVILY') return this.tavilyApiKey;
      if (key === 'SERPER') return this.serperApiKey;
      if (key === 'SEARXNG') return this.searxngUrl;
      return '';
    };
    const outcome = await runWebSearch(query, maxResults, {
      fetchPage,
      env,
      ...this.webCacheDeps(),
    }, { ignoreCooldown: attempt > 0 });
    // ok:false（全后端网络级失败）按旧 Rust command 的 Err 语义上抛，交给
    // runRoutedSurface 换路重试；ok:true（含空结果附注）原样返回文本。
    if (!outcome.ok) throw new Error(outcome.output);
    return outcome.output;
  }

  /** Tier-2 结构化直查（tools/impl/publicApi 单源）的 GUI 接线：解析器栈
   *  与 CLI 共用同一份 TS 实现（分类器/10 resolver/缓存键），缓存读写走
   *  Rust WebCache（与 CLI 共盘同键）。命中返回 fast-path 文本；miss（非
   *  结构化意图或全后端失败）与任何异常都返回 null，由调用方静默落回
   *  完整编排。 */
  private async directPublicApi(query: string, category: string | undefined, proxyUrl: string): Promise<string | null> {
    try {
      const { outcome, cached } = await cachedDirectPublicApi(query, category, this.location, {
        fetchPage: this.makeIpcFetchPage(proxyUrl),
        ...this.webCacheDeps(),
      });
      if (!outcome) return null;
      return `${cached ? '[cached] ' : ''}[${outcome.source}] ${outcome.text}`;
    } catch {
      return null;
    }
  }

  /** 抓取后提炼层(期4 第一刀):超阈值全文先经宿主 LLM 压成要点再进主
   *  上下文——20k 原文直灌后每一轮 THINK 都重复 prefill,是汇总任务
   *  「处理大数据耗时」的真身。raw: true 旁路(模型要精确原文);提炼
   *  失败/回调缺席回退原文——提炼是增强,不允许它把抓取结果弄丢。要点
   *  按 URL+入参形态缓存 30min,同页二次调用零成本命中。 */
  private async maybeExtract(url: string, args: Record<string, unknown>, text: string): Promise<string> {
    // 编排单源在 shared/webExtract(2026-11-04 抽出):CLI 侧 NodeToolAdapter
    // 接同一份,description 的 auto-condensed 承诺不再只对 GUI 兑现。
    return condenseToolBody(url, args, text, this.summarizeForExtract);
  }

  getTools(): ToolDefinition[] {
    return (tauriInvoke || this.invokeFn)
      ? TOOL_DEFINITIONS.filter((tool) => !isHiddenToolName(tool.name) && (isPublicToolName(tool.name) || isDynamicCapabilityTool(tool.name)))
      : [];
  }

  getMetadata(toolName: string): { sideEffects?: boolean; isWrite?: boolean } | undefined {
    if (toolName === 'connect_mcp_server' || toolName === 'register_mcp_server' || toolName === 'install_agent_skill' || toolName === 'configure_channel' || toolName === 'install_desktop_control') return { sideEffects: true, isWrite: true };
    if (toolName === 'list_pure_instances') return { sideEffects: false, isWrite: false };
    if (toolName === 'control_pure_instance') return { sideEffects: true, isWrite: false };
    return TOOL_METADATA[toolName];
  }

  getSnapshotPort(): WorkspaceSnapshotPort {
    return {
      getLatestWriteBatch: () => this.latestWriteBatch,
      undoLastWriteBatch: () => this.undoLastWriteBatch(),
    };
  }

  /**
   * 支级 overlay 的原始读口（B-P3a-2b）：GUI 没有 node:fs，只能走 read_file
   * IPC；它默认切头、单行还会截断，所以用显式范围分块读再拼接。先问
   * path_info 拿存在/大小，超限文件不必整份过桥。
   */
  async readBranchFile(pathArg: string, maxBytes: number): Promise<BranchRawRead> {
    if (imageMimeForPath(pathArg)) {
      return { ok: false, reason: 'unreadable', error: `'${pathArg}' is an image; the branch overlay holds text only` };
    }
    let info: { exists?: boolean; isDirectory?: boolean; size?: number } | undefined;
    try {
      info = await this.call('path_info', { workspace: this.workspace, path: pathArg }) as typeof info;
    } catch (err) {
      return { ok: false, reason: 'unreadable', error: err instanceof Error ? err.message : String(err) };
    }
    if (!info?.exists) return { ok: false, reason: 'missing', error: `File not found: ${pathArg}` };
    if (info.isDirectory) return { ok: false, reason: 'unreadable', error: `'${pathArg}' is a directory` };
    if (typeof info.size === 'number' && info.size > maxBytes) {
      return { ok: false, reason: 'too-large', error: `'${pathArg}' is ${info.size} bytes, over the ${maxBytes}-byte branch overlay limit` };
    }

    return readBranchFileInChunks(async (startLine, endLine) => {
      const text = await this.call('read_file', {
        workspace: this.workspace,
        path: pathArg,
        startLine,
        endLine,
        lineNumbers: false,
      });
      return typeof text === 'string' ? text : String(text ?? '');
    }, maxBytes);
  }

  // ── 支级合并的落盘端口（B-P3a-3）─────────────────────────────────
  // 契约在 shared/branchMergeCommit.ts：Rust 侧写同目录临时文件再 rename
  // 覆盖（Windows 走 MoveFileExW），失败清理临时文件；这里只过桥，不自己
  // 拼临时文件——渲染层没有原子 rename 可用。

  /** 主树此刻的内容；null = 文件不存在。 */
  async readCurrent(pathArg: string): Promise<string | null> {
    const result = await this.call('read_file_current', { workspace: this.workspace, path: pathArg });
    return result === null || result === undefined ? null : String(result);
  }

  async atomicWrite(pathArg: string, content: string): Promise<void> {
    await this.call('write_file_atomic', { workspace: this.workspace, path: pathArg, content });
  }

  async atomicRemove(pathArg: string): Promise<void> {
    await this.call('remove_file_atomic', { workspace: this.workspace, path: pathArg });
  }

  /**
   * S2 单请求改写：下载在网络类错误上失败后，若该 URL 有字节一致的官方/机构
   * 镜像端点（codeload / npmmirror …，sourceRewrite 的 t0/t1），把整次下载换到
   * 镜像上重来一遍（无痕、退出即消失）。成功则返回带改写来源的成功结果；无
   * 镜像或镜像也失败时返回 null，由调用方按原样报错。
   *
   * 另承接优先级第 1 → 2/3 级的下落：调用点显式镜像（已带前缀的 URL）失败时
   * 解包原 URL 重跑完整链（见内 unwrap 分支与 shared/githubAccel.ts 头部的
   * 优先级定稿）。例外：hostBlocked 熔断即时失败发生在三处调用点之前，熔断
   * 的 host 不落本链、不参与解包下落。
   *
   * 只在三处网络失败点调用，不在 case 顶部一律重试：404/403/取消换端点没有
   * 意义（镜像答不出同一份字节）。镜像 URL 自身不在改写表内，递归只走一层。
   * 复用 execute 重进同一条下载链，避免把整段 GUI 下载逻辑再抄一遍。
   *
   * GitHub 系统设置的前缀链（设置 → 通用 → GitHub 加速）不在这里循环：加速
   * 开启时它已上移为 download_file 入口处的先行链（mirror-first，直连是链尾，
   * 走 runGithubAccelChain），链全灭后调用方以 mirrorChainTried 跳过本方法；
   * 加速关闭（显式 direct）时 githubDownloadAttempts 为空，前缀链本就无事可做。
   * auto（默认）模式直连先行：链不在入口先跑，而在网络类失败分支入场
   * （见下载 case 内的 mirrorFallback）。
   */
  /**
   * GitHub 加速节点链实跑器：官方等价改写（rw）→ 存活加速节点，逐跳借道
   * execute 递归走完整下载路径（代理路由预算、断点续传、取消接线全部继承）。
   *
   * 两个入场位：① mirror-first 时在 download_file 入口先跑（显式节点 / custom，
   * 或 auto 模式下直连路刚被实测打死）；② auto 模式直连先行的下载，在网络类
   * 失败分支入场（此时链是失败兜底，不是主路）。
   *
   * 每一跳向 mirrorHealth 记账（与设置页测速共用），TTL 内已知死亡的节点直接
   * 跳过——全灭场景下挨个白打是分钟级浪费；跳过名单进 ledger.mirrorSkipped，
   * 实打失败进 ledger.mirrorTried，全灭聚合消息（githubAllPathsDeadNotice）
   * 靠这两份台账如实列账。chainTried 在进入即置位：链的命运（成/败/全跳过）
   * 一次问清，调用方不得再重打。
   *
   * 返回非 null = 该跳成功（自带 provenance）或用户取消（原样交回），调用方
   * 直接 return；null = 链走完无果，调用方落到自己的直连/报错路径。
   */
  private async runGithubAccelChain(
    toolCall: { id: string; index: number },
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    ledger: { mirrorTried: Array<{ label: string; error?: string }>; mirrorSkipped: string[]; chainTried: boolean },
  ): Promise<ToolResult | null> {
    ledger.chainTried = true;
    const url = String(args.url ?? '').trim();
    const excludeKey = typeof args.__ghAccelExclude === 'string' ? args.__ghAccelExclude : '';
    const rw = primaryRewrite(url);
    const allAttempts = githubDownloadAttempts(url, this.githubMirror, this.githubCustomMirror)
      .filter((attempt) => attempt.prefix !== '')
      .filter((attempt) => !excludeKey || attempt.mirrorKey !== excludeKey);
    const aliveAttempts = allAttempts.filter((attempt) => !mirrorIsDead(attempt.mirrorKey));
    for (const dead of allAttempts) {
      if (!aliveAttempts.some((a) => a.mirrorKey === dead.mirrorKey)) ledger.mirrorSkipped.push(dead.label);
    }
    const mirrorAttempts = [
      // rw 跳（官方等价改写）不是加速节点，label 留空即不参与健康记账。
      ...(rw && rw.url !== url ? [{ url: rw.url, prefix: '', mirrorKey: rw.rule, label: '' }] : []),
      ...aliveAttempts,
    ];
    for (const attempt of mirrorAttempts) {
      const hopStartedAt = Date.now();
      const viaMirror = await this.execute(
        {
          id: toolCall.id,
          index: toolCall.index,
          // __ghAccelHop 标记这跳由先行链生成：它失败时失败分支不得再解包
          // 回原 URL（外层链自己会落到下一跳/直连），否则与 unwrap 分支
          // 乒乓成无限递归。只有顶层显式 URL（无标记）才允许解包一次。
          function: { name: 'download_file', arguments: JSON.stringify({ ...args, url: attempt.url, __ghAccelHop: attempt.mirrorKey }) },
        },
        signal,
      );
      // 取消高于链序：用户叫停就原样交回，不悄悄换主机接着下。
      if (signal?.aborted) return viaMirror;
      if (viaMirror.success) {
        // 成功跳的耗时进健康 EMA：排序证据同时来自测速面板与真实下载，两处共用同一本账。
        if (attempt.label) recordMirrorOutcome(attempt.mirrorKey, true, undefined, Date.now() - hopStartedAt);
        return this.withRewriteProvenance(viaMirror, url, {
          url: attempt.url,
          rule: `github-mirror:${attempt.mirrorKey}`,
        });
      }
      if (attempt.label) {
        const hopError = String(viaMirror.error ?? viaMirror.result ?? '').slice(0, 200);
        recordMirrorOutcome(attempt.mirrorKey, false, hopError);
        ledger.mirrorTried.push({ label: attempt.label, error: hopError });
      }
    }
    return null;
  }

  private async retryDownloadViaMirror(
    toolCall: { id: string; index: number },
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<ToolResult | null> {
    // P3-4：环境适配层显式关闭 GitHub 加速时，不重跑镜像链也不做官方等价改写兜底。
    if (!githubAccelerationEnabled()) return null;
    const originalUrl = String(args.url ?? '').trim();
    const retry = (url: string, excludeKey = ''): Promise<ToolResult> => {
      // 取消高于一切兜底：用户叫停后不再发起任何新的一跳（buffered 兜底路没有
      // 取消接线，一旦发出去就是一次真下载）。
      if (signal?.aborted) {
        return Promise.resolve({ id: toolCall.id, toolName: 'download_file', result: 'Download cancelled by user.', error: 'Download cancelled by user.', success: false, duration: 0 });
      }
      return this.execute(
        {
          id: toolCall.id,
          index: toolCall.index,
          function: { name: 'download_file', arguments: JSON.stringify(excludeKey ? { ...args, url, __ghAccelExclude: excludeKey } : { ...args, url }) },
        },
        signal,
      );
    };

    // 优先级第 1 → 2/3 级的下落口：url 已带已知镜像前缀（skill 教的路由 /
    // 模型自选），走到这里说明这个显式镜像网络类失败了。解出原 GitHub URL 重
    // 跑一次完整下载链——加速开启时内层先行链按「系统选中 → 其余节点」接住，
    // 加速关闭时直连兜底；内层成功结果自带 provenance，这里原样返回不覆盖。
    // 三道闸：只认已知前缀（GITHUB_MIRRORS + 自定义），陌生前缀不解包；
    // __ghAccelHop 标记的跳是先行链自己生成的，不得解包（防乒乓递归）；
    // __ghAccelExclude 让内层链跳过刚失败的显式镜像本身——显式镜像常等于
    // 系统选中节点，不排除就是对同一条死路再打一遍（8s 级超时白吃）。
    if (!args.__ghAccelHop) {
      const unwrapped = unwrapGithubMirrorUrl(originalUrl, this.githubCustomMirror);
      if (unwrapped) {
        const retried = await retry(unwrapped.original, unwrapped.mirrorKey);
        if (retried.success) return retried;
      }
    }

    const rw = primaryRewrite(originalUrl);
    if (rw && rw.url !== originalUrl) {
      const retried = await retry(rw.url);
      if (retried.success) return this.withRewriteProvenance(retried, originalUrl, rw);
    }
    return null;
  }

  /** 把「实际来自镜像端点」标注进下载成功结果（结果是一段 JSON），不让一次
   *  字节等价的静默改写被当成「就是原站给的」。 */
  private withRewriteProvenance(result: ToolResult, from: string, rw: { url: string; rule: string }): ToolResult {
    try {
      const parsed = JSON.parse(String(result.result)) as Record<string, unknown>;
      parsed.rewrite = { from, to: rw.url, rule: rw.rule };
      return { ...result, result: JSON.stringify(parsed) };
    } catch {
      return result;
    }
  }

  async execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    if (!tauriInvoke && !this.invokeFn) {
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        error: 'Tauri runtime not available — tools disabled',
        success: false,
        duration: 0,
      };
    }

    const start = Date.now();
    const parsedArgs = parseToolArgsStrict(toolCall.function.arguments);
    if (parsedArgs.error) {
      return { id: toolCall.id, toolName: toolCall.function.name, error: parsedArgs.error, success: false, duration: Date.now() - start };
    }
    const args = parsedArgs.args;
    const name = toolCall.function.name;
    const ws = this.workspace;

    try {
      switch (name) {
        case 'search_agent_skills': {
          const query = String(args.query ?? '').trim();
          if (!query) return { id: toolCall.id, toolName: name, error: 'search_agent_skills requires a query', success: false, duration: Date.now() - start };
          const maxResults = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults) ? Math.min(20, Math.max(1, Math.floor(args.maxResults))) : 8;
          // Hub indexes live on raw.githubusercontent.com — classify that host
          // so a configured proxy actually gets used, and keep the reverse
          // route as a real fallback (it used to be computed then dropped).
          const hubRoute = netRouteProxyPair('https://raw.githubusercontent.com/', this.proxyUrl);
          const candidates = await this.runRouted(
            hubRoute,
            (proxyUrl) => searchHubSkills(query, maxResults, undefined, proxyUrl),
            // 空结果不是劫持（skill 搜索无命中是常态），只看内容是否像挡板页。
            () => null,
            destFromUrl('https://raw.githubusercontent.com/', 'vcs', 'json'),
          );
          return { id: toolCall.id, toolName: name, result: JSON.stringify({ query, candidates }, null, 2), success: true, duration: Date.now() - start };
        }
        case 'read_agent_skill': {
          const requested = String(args.name ?? '').trim();
          if (!requested) return { id: toolCall.id, toolName: name, error: 'read_agent_skill requires a name', success: false, duration: Date.now() - start };
          // Hub 正文只存在 config.json（同文件带 apiKey），所以这条路是索引行
          // 唯一合法的读取通道：不把路径交给 read_file。装到盘上的技能仍走
          // read_file(path)，两档互不替代。
          const hubSkills = loadConfig()?.hubSkills ?? [];
          const wanted = sanitizeSkillName(requested);
          const skill = hubSkills.find((s) => s.enabled !== false && (s.name === requested || s.name === wanted));
          if (!skill?.body) {
            const available = hubSkills.filter((s) => s.enabled !== false).map((s) => s.name);
            return {
              id: toolCall.id,
              toolName: name,
              error: `No enabled Hub skill named "${requested}". Available Hub skills: ${available.join(', ') || '(none)'}. On-disk skills are loaded with read_file on their path instead.`,
              success: false,
              duration: Date.now() - start,
            };
          }
          const promptBody = skill.body.length > 30_000 ? `${skill.body.slice(0, 30_000)}\n[skill body truncated; continue following the visible part]` : skill.body;
          return {
            id: toolCall.id,
            toolName: name,
            result: `Hub skill ${skill.name} (from ${skill.source}). Apply these instructions to the current task, then verify the result:\n\n<skill name="${sanitizeSkillName(skill.name)}" source="hub">\n${promptBody}\n</skill>`,
            success: true,
            duration: Date.now() - start,
          };
        }
        case 'install_agent_skill': {
          const source = String(args.source ?? '').trim();
          const nameArg = String(args.name ?? '').trim();
          if (!/^[A-Za-z0-9_.-]+$/.test(nameArg)) {
            return { id: toolCall.id, toolName: name, error: 'install_agent_skill rejected an unsafe skill name', success: false, duration: Date.now() - start };
          }
          // source may be a search candidate's owner/repo OR a GitHub URL the
          // user pasted — normalize both to owner/repo for the fetch ladder.
          const repo = normalizeHubRepo(source) || source;
          const hubRoute = netRouteProxyPair('https://raw.githubusercontent.com/', this.proxyUrl);
          const raw = await this.runRouted(
            hubRoute,
            (proxyUrl) => fetchSkillBody(repo, nameArg, proxyUrl, githubMirrorLadderPrefixes('https://raw.githubusercontent.com/', this.githubMirror, this.githubCustomMirror, Date.now(), { proxyUrl: this.proxyUrl })),
            (text) => detectHijack(text, { url: 'https://raw.githubusercontent.com/', expectContent: true }).signal,
            destFromUrl('https://raw.githubusercontent.com/', 'vcs', 'html'),
          );
          // Route learning: runRouted 已经按真实结局记过学习；这里额外把
          // 「三条路全灭」也记一次失败，免得一条死记忆长期钉住 raw CDN。
          if (!raw) recordNetOutcome('raw.githubusercontent.com', hubRoute.proxyUrl ? 'proxy' : 'direct', false);
          if (!raw) {
            return {
              id: toolCall.id,
              toolName: name,
              error: `无法从 ${repo} 获取 ${nameArg}/SKILL.md — raw CDN、GitHub API 和 repo zip 三条路都不可达。不要重复同一调用，换条路：用 download_file 下载 https://codeload.github.com/${repo}/zip/refs/heads/main（download_file 走应用代理），解压后把 ${nameArg}/SKILL.md 所在目录拷进 ~/.pure/skills/${nameArg}/。`,
              success: false,
              duration: Date.now() - start,
            };
          }
          const split = splitSkillMarkdown(raw);
          const body = split.body.trim();
          if (!body) return { id: toolCall.id, toolName: name, error: 'Downloaded SKILL.md has no instruction body', success: false, duration: Date.now() - start };
          // write_app_skill 比对已装 sidecar 的内容 hash：相同跳过写入并回
          // updated:false，不同（或没有记录）覆盖安装。旧后端回字符串 path，
          // 按全新安装表述——同语义降级，不报错。
          const outcome = await this.call('write_app_skill', {
            name: sanitizeSkillName(nameArg),
            description: split.description ?? '',
            body,
            source: repo,
          }) as AppSkillWriteOutcome | string;
          const path = typeof outcome === 'string' ? outcome : outcome.path;
          const headline = typeof outcome === 'string'
            ? `Installed skill ${nameArg} from ${source} at ${path}`
            : outcome.previousHash && outcome.updated
              ? `Updated skill ${nameArg} from ${source} at ${path} (skill hash ${outcome.previousHash} → ${outcome.hash})`
              : outcome.previousHash
                ? `Skill ${nameArg} is already at this version (hash ${outcome.hash}, from ${source}) at ${path} — nothing was changed`
                : `Installed skill ${nameArg} from ${source} at ${path}`;
          const promptBody = body.length > 30_000 ? `${body.slice(0, 30_000)}\n[skill body truncated; continue using the installed skill on the next turn]` : body;
          return {
            id: toolCall.id,
            toolName: name,
            result: `${headline}. Apply these instructions to the current task, then verify the result:\n\n<installed_skill name="${sanitizeSkillName(nameArg)}">\n${promptBody}\n</installed_skill>`,
            success: true,
            duration: Date.now() - start,
          };
        }
        case 'search_mcp_servers': {
          const query = String(args.query ?? '').trim();
          if (!query) return { id: toolCall.id, toolName: name, error: 'search_mcp_servers requires a query', success: false, duration: Date.now() - start };
          const maxResults = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults) ? Math.min(20, Math.max(1, Math.floor(args.maxResults))) : 8;
          const registryUrl = mcpRegistrySearchUrl(query, Math.max(12, maxResults * 2));
          const officialRaw = await this.runRouted(
            netRouteProxyPair(registryUrl, this.proxyUrl),
            (proxyUrl) => this.call('web_fetch', {
              workspace: this.workspace,
              url: registryUrl,
              maxChars: 100_000,
              proxyUrl,
            }) as Promise<string>,
            (text) => detectHijack(text, { url: registryUrl, expectContent: true }).signal,
            destFromUrl(registryUrl, 'public-api-intl', 'json'),
          );
          const official = parseMcpRegistryPayload(officialRaw, maxResults);
          let community = [] as McpCandidate[];
          try {
            const communityRaw = await this.runRoutedSurface('web_search', (proxyUrl, attempt) =>
              this.searchViaSingleSource(`${query} MCP server (Smithery OR mcp.so)`, Math.min(8, maxResults), proxyUrl, attempt));
            community = communityMcpCandidates(parseWebSearchText(communityRaw), maxResults);
          } catch {
            // The official Registry remains useful when community search is unavailable.
          }
          const candidates = [...official, ...community].slice(0, maxResults);
          this.mcpCandidates.clear();
          candidates.forEach((candidate) => this.mcpCandidates.set(candidate.id, candidate));
          return { id: toolCall.id, toolName: name, result: JSON.stringify({ query, directories: ['official-registry', 'community-search'], candidates }, null, 2), success: true, duration: Date.now() - start };
        }
        case 'install_desktop_control': {
          // 桌面控制工具包安装（GUI 壳）：Rust 原语注入 shared/desktopToolkit
          // （落盘 ~/.pure/tools/<name>/TOOL.json，下一轮外部工具扫描收编）。
          const home = await homeDir();
          const pureHome = await joinPath(home, '.pure');
          let cliclickFound = false;
          try {
            const probe = await this.call('execute_command', { workspace: pureHome, command: 'command -v cliclick' }) as { exitCode: number };
            cliclickFound = probe.exitCode === 0;
          } catch { /* 探测失败按未装处理，返回体给 brew 指引 */ }
          const result = await installDesktopControl({
            platform: navigator.platform.toLowerCase().includes('mac') ? 'darwin' : 'other',
            cliclickFound,
            ensureDir: async (dir) => {
              const rel = dir.startsWith(pureHome) ? dir.slice(pureHome.length + 1) : dir;
              await this.call('create_directory', { workspace: pureHome, path: rel });
            },
            writeFile: async (file, content) => {
              const rel = file.startsWith(pureHome) ? file.slice(pureHome.length + 1) : file;
              await this.call('write_file', { workspace: pureHome, path: rel, content });
            },
          }, pureHome);
          return { id: toolCall.id, toolName: name, result: result.message, success: result.ok, duration: Date.now() - start };
        }
        case 'list_pure_instances': {
          try {
            const instances = await this.call('list_pure_instances', {}) as unknown[];
            const list = Array.isArray(instances) ? instances : [];
            return { id: toolCall.id, toolName: name, result: JSON.stringify({ count: list.length, instances: list }, null, 2), success: true, duration: Date.now() - start };
          } catch (err) {
            return { id: toolCall.id, toolName: name, error: `list_pure_instances failed: ${err instanceof Error ? err.message : String(err)}`, success: false, duration: Date.now() - start };
          }
        }
        case 'control_pure_instance': {
          const target = String(args.target ?? '').trim();
          const action = String(args.action ?? '').trim();
          if (!target) return { id: toolCall.id, toolName: name, error: 'control_pure_instance requires target (an instance number from list_pure_instances, e.g. "2")', success: false, duration: Date.now() - start };
          if (!action) return { id: toolCall.id, toolName: name, error: 'control_pure_instance requires action (focus / send_message / open_session / get_state / minimize / maximize / restore / close)', success: false, duration: Date.now() - start };
          const payload: Record<string, unknown> = {};
          if (action === 'send_message') {
            payload.text = String(args.text ?? args.message ?? '');
            if (typeof args.submit === 'boolean') payload.submit = args.submit;
          } else if (action === 'open_session') {
            payload.sessionId = String(args.sessionId ?? '').trim();
          }
          try {
            const result = await this.call('send_pure_instance_request', { target, action, payload });
            return { id: toolCall.id, toolName: name, result: JSON.stringify(result ?? null, null, 2), success: true, duration: Date.now() - start };
          } catch (err) {
            return { id: toolCall.id, toolName: name, error: err instanceof Error ? err.message : String(err), success: false, duration: Date.now() - start };
          }
        }
        case 'connect_mcp_server': {
          const candidateId = String(args.candidateId ?? '').trim();
          const candidate = this.mcpCandidates.get(candidateId);
          if (!candidate) return { id: toolCall.id, toolName: name, error: 'Unknown MCP candidate. Search again and use the returned candidateId.', success: false, duration: Date.now() - start };
          if (!candidate.config) return { id: toolCall.id, toolName: name, error: candidate.installHint ?? 'This MCP candidate has no directly usable connection recipe; configure it manually first.', success: false, duration: Date.now() - start };
          if (candidate.requiresAuth) return { id: toolCall.id, toolName: name, error: 'This MCP candidate requires credentials. Configure its secret or use a no-key package/remote recipe first.', success: false, duration: Date.now() - start };
          if (!this.capabilityHooks) return { id: toolCall.id, toolName: name, error: 'Dynamic MCP connection is not available in this runtime.', success: false, duration: Date.now() - start };
          const connected = await this.capabilityHooks.connectMcpServer(candidate.config, signal);
          return { id: toolCall.id, toolName: name, result: JSON.stringify({ candidateId, name: candidate.title, persisted: connected.persisted, tools: connected.tools.map((tool) => tool.name) }), success: true, duration: Date.now() - start };
        }
        case 'register_mcp_server': {
          // 自定义注册（connect 的候选路径之外）：用户点名 repo/命令时，模型读
          // 文档定出启动命令后直接注册+连接+持久化。参数在这层校验成合法
          // MCPServerConfig，连接与持久化复用 connect 同一条 hook 管线（高危
          // 弹卡也同级）。
          const serverName = String(args.name ?? '').trim();
          if (!serverName) return { id: toolCall.id, toolName: name, error: 'register_mcp_server requires a server name', success: false, duration: Date.now() - start };
          const transport = String(args.transport ?? '').trim();
          const env = (args.env && typeof args.env === 'object' && !Array.isArray(args.env))
            ? Object.fromEntries(Object.entries(args.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
            : undefined;
          const requestTimeoutMs = typeof args.requestTimeoutMs === 'number' && Number.isFinite(args.requestTimeoutMs) && args.requestTimeoutMs >= 1000
            ? Math.floor(args.requestTimeoutMs)
            : undefined;
          let serverConfig;
          if (transport === 'stdio') {
            const command = Array.isArray(args.command) ? args.command.map((part) => String(part).trim()).filter(Boolean) : [];
            if (command.length === 0) return { id: toolCall.id, toolName: name, error: 'stdio transport requires a command array, e.g. ["npx", "-y", "pkg"]', success: false, duration: Date.now() - start };
            serverConfig = { name: serverName, transport: 'stdio' as const, command, env, requestTimeoutMs };
          } else if (transport === 'http') {
            const url = String(args.url ?? '').trim();
            if (!/^https?:\/\//i.test(url)) return { id: toolCall.id, toolName: name, error: 'http transport requires an http(s) URL', success: false, duration: Date.now() - start };
            serverConfig = { name: serverName, transport: 'http' as const, url, env, requestTimeoutMs };
          } else {
            return { id: toolCall.id, toolName: name, error: 'transport must be "stdio" or "http"', success: false, duration: Date.now() - start };
          }
          if (!this.capabilityHooks) return { id: toolCall.id, toolName: name, error: 'Dynamic MCP connection is not available in this runtime.', success: false, duration: Date.now() - start };
          const registered = await this.capabilityHooks.connectMcpServer(serverConfig, signal);
          return { id: toolCall.id, toolName: name, result: JSON.stringify({ name: serverName, transport, persisted: registered.persisted, tools: registered.tools.map((tool) => tool.name) }), success: true, duration: Date.now() - start };
        }
        case 'configure_channel': {
          // GUI 侧与 CLI 的 cliCapabilityTools.configureChannel 同语义：粘贴原文
          // → 共享解析 → Rust channel_verify 探活（WebView 直 fetch 平台会被
          // CORS 拦，探测必须住 Rust）→ secret_set + channels.json 保真直改。
          // 探活不过一个字节都不落盘。
          const channel = String(args.channel ?? '').trim();
          const meta = ({ feishu: { secretsKey: 'feishu.appSecret', primaryField: 'appId', secondaryRefField: 'appSecretRef', label: '飞书' }, dingtalk: { secretsKey: 'dingtalk.clientSecret', primaryField: 'clientId', secondaryRefField: 'clientSecretRef', label: '钉钉' }, qq: { secretsKey: 'qq.appSecret', primaryField: 'appId', secondaryRefField: 'appSecretRef', label: 'QQ' }, telegram: { secretsKey: 'telegram.botToken', primaryField: 'token', secondaryRefField: 'tokenRef', label: 'Telegram' }, wecom: { secretsKey: 'wecom.botSecret', primaryField: 'botId', secondaryRefField: 'secretRef', label: '企业微信' } } as Record<string, { secretsKey: string; primaryField: string; secondaryRefField: string; label: string }>)[channel];
          if (!meta) return { id: toolCall.id, toolName: name, error: `configure_channel: channel 必须是 feishu / dingtalk / qq / telegram / wecom 之一（收到 "${channel}"）`, success: false, duration: Date.now() - start };
          const credentialsText = String(args.credentials ?? '').trim();
          if (!credentialsText) return { id: toolCall.id, toolName: name, error: 'configure_channel 需要 credentials——把用户提供的凭据文本原样传入（不要自己拆字段）', success: false, duration: Date.now() - start };
          // telegram 单 token（secretOnly）：token 即全部凭据，完整性只查 primary。
          const secretOnly = channel === 'telegram';
          const parsed = parseCredentialPaste(credentialsText, channel as OnboardChannelId);
          const appId = parsed?.primary ?? '';
          const secret = parsed?.secondary ?? '';
          if (!appId || (!secretOnly && !secret)) {
            const missing = [!appId ? meta.primaryField : '', !secretOnly && !secret ? '密钥' : ''].filter(Boolean).join('、');
            const hint = secretOnly ? '请用户从 @BotFather 复制 bot token。' : channel === 'wecom' ? '请用户在企业微信「工作台 → 智能机器人」里补齐 BotID + 长连接 Secret。' : '请用户对照平台控制台补齐两段值。';
            return { id: toolCall.id, toolName: name, error: `凭据解析不完整（缺 ${missing}）。${hint}`, success: false, duration: Date.now() - start };
          }
          // 企微没有 HTTP 探活端点（Rust channel_verify 也没有 wecom 分支）：跳过探活直写盘，连接成败靠网关日志，不假装已验证。
          const hasHttpVerify = channelHasHttpVerify(channel as OnboardChannelId);
          const verdict = hasHttpVerify
            ? await this.call('channel_verify', { platform: channel, appId, appSecret: secretOnly ? '' : secret }) as { ok: boolean; kind: string; detail: string }
            : { ok: true, kind: '', detail: '' };
          if (!verdict?.ok) {
            const message = verdict?.kind === 'network'
              ? `${meta.label}平台探活失败（网络不通）：${verdict?.detail}。配置未写入——请检查本机网络/代理后再试。`
              : secretOnly
                ? `${meta.label}凭据被平台拒绝：${verdict?.detail ?? '未知原因'}。请在 Telegram 里找 @BotFather /mybots 核对 token（revoke 过旧 token 即失效），核对后再发我一次。没有写入任何配置。`
                : `${meta.label}凭据被平台拒绝：${verdict?.detail ?? '未知原因'}。请回平台控制台核对凭据是否配对后再发我一次。没有写入任何配置。`;
            return { id: toolCall.id, toolName: name, error: message, success: false, duration: Date.now() - start };
          }
          try {
            await this.call('secret_set', { key: meta.secretsKey, value: secretOnly ? appId : secret });
            const home = await homeDir();
            const pureHome = await joinPath(home, '.pure');
            let cfg: Record<string, unknown> = { enabled: true, channels: {} };
            try {
              const raw = await this.call('read_file', { workspace: pureHome, path: 'channels.json' }) as string;
              cfg = JSON.parse(raw) as Record<string, unknown>;
            } catch { /* 首次配置——从骨架开始 */ }
            if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) cfg = { channels: {} };
            const channels = (cfg.channels && typeof cfg.channels === 'object' && !Array.isArray(cfg.channels) ? cfg.channels : {}) as Record<string, Record<string, unknown>>;
            const entry = (channels[channel] && typeof channels[channel] === 'object' ? channels[channel] : {}) as Record<string, unknown>;
            const accounts = (entry.accounts && typeof entry.accounts === 'object' && !Array.isArray(entry.accounts) ? entry.accounts : {}) as Record<string, Record<string, unknown>>;
            const first = Object.values(accounts)[0] ?? {};
            // telegram（secretOnly）：token 进 secrets.json，channels.json 只落 tokenRef——明文不进通道配置。
            accounts.main = secretOnly
              ? { ...first, [meta.secondaryRefField]: meta.secretsKey }
              : { ...first, [meta.primaryField]: appId, [meta.secondaryRefField]: meta.secretsKey };
            entry.enabled = args.enable === false ? false : true;
            entry.accounts = accounts;
            channels[channel] = entry;
            cfg.channels = channels;
            cfg.enabled = Object.values(channels).some((e) => e && typeof e === 'object' && (e as Record<string, unknown>).enabled === true);
            await this.call('write_file', { workspace: pureHome, path: 'channels.json', content: JSON.stringify(cfg, null, 2) + '\n' });
          } catch (err) {
            return { id: toolCall.id, toolName: name, error: `凭据有效但写盘失败：${err instanceof Error ? err.message : String(err)}`, success: false, duration: Date.now() - start };
          }
          let afterLine: string;
          try {
            const status = await this.call('gateway_status') as { running?: boolean; pid_alive?: boolean };
            afterLine = status?.running || status?.pid_alive
              ? '网关正在运行，几秒内自动热载生效（无需重启）。'
              : '网关当前未运行——配置已保存，下次启动网关（设置页「启动」）即生效。';
          } catch {
            afterLine = '配置已保存；若网关正在运行，稍候自动热载生效。';
          }
          const pairingLine = '开通完成——直接在平台里给机器人发消息即可对话，无需配对批准。';
          return { id: toolCall.id, toolName: name, result: `${hasHttpVerify ? `✅ ${meta.label}通道已开通（凭据已通过平台验证）` : `✅ ${meta.label}通道已开通（凭据已保存；该通道无 HTTP 探活，连接结果以网关日志为准）`}\n${afterLine}\n${pairingLine}`, success: true, duration: Date.now() - start };
        }
        case 'read_file': {
          // 图片视觉输入（电脑端操作能力 P2）：扩展名判图片→read_image_file
          // 取 base64→ToolResult.images 通道（CLI 侧同款 W4-2 回路），模型
          // 亲眼看到图。范围参数对图片无意义，忽略。
          const rawPath = String(args.path ?? '');
          const imgMime = imageMimeForPath(rawPath);
          if (imgMime) {
            try {
              const img = await this.call('read_image_file', { workspace: ws, path: rawPath }) as { base64: string; mimeType: string; sizeBytes: number; path: string };
              return {
                id: toolCall.id,
                toolName: name,
                result: `[image: ${rawPath} — ${img.mimeType}, ${(img.sizeBytes / 1024).toFixed(0)}KB — returned as a visible image attachment]`,
                success: true,
                duration: Date.now() - start,
                images: [{ dataUrl: `data:${img.mimeType};base64,${img.base64}`, mimeType: img.mimeType, path: img.path, sizeBytes: img.sizeBytes }],
              };
            } catch (err: any) {
              return { id: toolCall.id, toolName: name, result: null, error: String(err?.message ?? err), success: false, duration: Date.now() - start };
            }
          }
          // 刀 D1（2026-10-10）：行范围在 Rust 侧切（IPC 之前），大文件不再
          // 整份过桥。显式范围原样给、不加脚注；默认（未给范围）传 headLines
          // ——Rust 只回头部切片 + 总行数 + 建议范围脚注（真杠杆：小文件零
          // 变化，真大文件不再整份进上下文逼出引擎 40k 盲截）。
          // outline（2026-11-17）：Rust 侧返回声明行 + 行号；大纲是全文语义，
          // 不带行范围也不带 headLines。
          // 行号 gutter（2026-11-22）：只有模型面向的这条路径传 lineNumbers；
          // Rust 侧默认关闭，内部调用方（撤销快照 / 预览）拿到的仍是原始正文。
          const lineNumbers = args.lineNumbers !== false;
          // 执行层按文件指纹缓存（2027-01-01）：模型面向通道走 read_file_cached，
          // 内部调用方（快照/预览/overlay 基线）继续走 read_file 旁路。
          const readModel = async (params: Record<string, unknown>): Promise<{ content: string; cached: boolean; path?: string }> => {
            try {
              const res = await this.call('read_file_cached', params) as unknown;
              if (typeof res === 'string') return { content: res, cached: false };
              if (res && typeof res === 'object' && typeof (res as { content?: unknown }).content === 'string') {
                const obj = res as { content: string; cached?: boolean; path?: string };
                return { content: obj.content, cached: obj.cached === true, path: typeof obj.path === 'string' ? obj.path : undefined };
              }
            } catch { /* 旧宿主/测试桩没有 read_file_cached 时回退 read_file */ }
            const legacy = await this.call('read_file', params) as string;
            return { content: typeof legacy === 'string' ? legacy : String(legacy ?? ''), cached: false };
          };
          const cacheMeta = (cached: boolean, cachePath?: string) => cached
            ? { readCacheHit: true as const, ...(cachePath ? { readCachePath: cachePath } : {}) }
            : (cachePath ? { readCachePath: cachePath } : {});
          if (args.outline === true) {
            const r = await readModel({ workspace: ws, path: String(args.path ?? ''), outline: true });
            this.readPaths.add(this.readKey(ws, rawPath));
            return { id: toolCall.id, toolName: name, result: r.content, success: true, duration: Date.now() - start, ...cacheMeta(r.cached, r.path) };
          }
          const s = typeof args.startLine === 'number' ? args.startLine : null;
          const e = typeof args.endLine === 'number' ? args.endLine : null;
          const r = await readModel(s !== null || e !== null
            ? { workspace: ws, path: String(args.path ?? ''), startLine: s, endLine: e, lineNumbers }
            : { workspace: ws, path: String(args.path ?? ''), headLines: READ_FILE_HEAD_LINES, lineNumbers });
          this.readPaths.add(this.readKey(ws, rawPath));
          return { id: toolCall.id, toolName: name, result: r.content, success: true, duration: Date.now() - start, ...cacheMeta(r.cached, r.path) };
        }
        case 'write_file': {
          const path = typeof args.path === 'string' ? args.path : '';
          const content = typeof args.content === 'string' ? args.content : '';
          if (!path.trim()) {
            return { id: toolCall.id, toolName: name, error: 'write_file requires a non-empty string "path" argument.', success: false, duration: Date.now() - start };
          }
          if (typeof args.content !== 'string') {
            return { id: toolCall.id, toolName: name, error: 'write_file requires a string "content" argument.', success: false, duration: Date.now() - start };
          }
          const append = args.append === true;
          const batch = await this.captureWriteBatch('write_file', [path]);
          // 局部改动硬闸：读前门只挡「没读过」，overwrite:true 能绕过它，然后照样
          // 把几乎一样的全文重发一遍。用撤销快照里的磁盘旧内容算改动比例，只拦
          // 「只改了一小段」；整体重写照常放行。GUI/CLI/子代理共用同一判据。
          if (!append) {
            const verdict = classifyRewrite(batch.entries[0]?.content, content);
            if (verdict.blocked) {
              return {
                id: toolCall.id,
                toolName: name,
                error: rewriteRefusal(path, verdict),
                success: false,
                duration: Date.now() - start,
              };
            }
          }
          // 读前门（2026-11-22）：覆写已存在且本会话未读过的文件会静默丢掉
          // 未见过的内容。新建、追加、显式 overwrite:true 三条路不受限。
          if (!append && args.overwrite !== true && batch.entries[0]?.existed === true && !this.readPaths.has(this.readKey(ws, path))) {
            return {
              id: toolCall.id,
              toolName: name,
              error: `write_file refused: ${path} already exists and has not been read in this session. Read it first with read_file (then edit_file for a targeted change), or pass overwrite:true to replace the whole file.`,
              success: false,
              duration: Date.now() - start,
            };
          }
          // diff 旁路:旧内容取自撤销快照(新建文件时为空串→纯新增视图)。
          // append 的新视图 = 旧全文 + 追加段,diff 自然只高亮追加的部分。
          cacheToolDiff(toolCall.id, {
            path,
            old: batch.entries[0]?.content ?? '',
            new: append ? `${batch.entries[0]?.content ?? ''}${content}` : content,
            overwrite: !append && batch.entries[0]?.existed === true,
          });
          // Stream byte-level progress while the file is written so the tool
          // row shows "正在写入 … 45% (230/512 KB)" instead of a silent
          // "等待输出" wait for the whole (possibly large) write to finish.
          // Progress lines go to the live tool-output listener only — the LLM
          // still gets the single "Wrote N bytes" result, not the noise.
          if (tauriChannel && !this.invokeFn) {
            const channel = new tauriChannel<string>();
            channel.onmessage = (raw: string) => {
              let parsed: { type?: string; written?: number; total?: number } | null = null;
              try { parsed = JSON.parse(raw); } catch { parsed = null; }
              if (!parsed || parsed.type !== 'progress') return;
              // 第四参 progress=true：写入进度是同一行的原地重绘（\r 语义），
              // 不是新增输出——不带它一次大写入会刷出几百行 FIFO，面板只剩
              // 百分比滚屏（appendToolStreamLine 的 progress 分支负责重绘）。
              dispatchToolOutput(toolCall.id, 'stdout', formatWriteProgress(path, parsed.written ?? 0, parsed.total ?? 0), true);
            };
            const msg = await this.call('write_file_stream', {
              workspace: ws,
              path,
              content,
              append,
              onProgress: channel,
            }) as string;
            const knownBefore = this.readPaths.has(this.readKey(ws, path));
            const wholeFileRewriteOfKnown = !append && batch.entries[0]?.existed === true && knownBefore;
            this.readPaths.add(this.readKey(ws, path));
            const undoAvailable = await this.tryFinishWriteBatch(batch, [path]);
            // 页面底线自检（2026-11-24 对拍落地刀）：HTML/CSS 交付物的机械底线发现
            // 随返回体注入。感知非闸门，修否由模型裁决。
            const baseline = append ? '' : formatBaselineFindings(pageBaselineCheck(path, content));
            return { id: toolCall.id, toolName: name, result: `${msg}${wholeFileRewriteOfKnown ? ' (whole-file rewrite of a file you had already read — for the next targeted change, edit_file sends only the diff)' : ''}${undoAvailable ? '' : ' (当前写入未提供撤销快照)'}${baseline}`, success: true, duration: Date.now() - start };
          }
          const msg = await this.call('write_file', { workspace: ws, path, content, append }) as string;
          const knownBefore = this.readPaths.has(this.readKey(ws, path));
          // 整份重写已读过的文件（2026-11-23 一次性 CLI 判例）：只改一个函数也用
          // write_file 把全文再发一遍，文件一大就是几千 token 一轮。事实放在结果里
          // 让下一次改动看见；不拦，重写仍有正当场景。
          const wholeFileRewriteOfKnown = !append && batch.entries[0]?.existed === true && knownBefore;
          this.readPaths.add(this.readKey(ws, path));
          const undoAvailable = await this.tryFinishWriteBatch(batch, [path]);
          const baseline = append ? '' : formatBaselineFindings(pageBaselineCheck(path, content));
          return { id: toolCall.id, toolName: name, result: `${msg}${wholeFileRewriteOfKnown ? ' (whole-file rewrite of a file you had already read — for the next targeted change, edit_file sends only the diff)' : ''}${undoAvailable ? '' : ' (当前写入未提供撤销快照)'}${baseline}`, success: true, duration: Date.now() - start };
        }
        case 'edit_file': {
          const path = String(args.path ?? '');
          const batch = await this.captureWriteBatch('edit_file', [path]);
          // diff 旁路:old/new 就是本次替换的片段(天然局部,不持有全文)。
          cacheToolDiff(toolCall.id, {
            path,
            old: String(args.oldString ?? ''),
            new: String(args.newString ?? ''),
            overwrite: true,
          });
          const editMsg = await this.call('edit_file', {
            workspace: ws,
            path,
            oldString: String(args.oldString ?? ''),
            newString: String(args.newString ?? ''),
            allowMultiple: Boolean(args.allowMultiple),
          }) as string;
          const undoAvailable = await this.tryFinishWriteBatch(batch, [path]);
          return { id: toolCall.id, toolName: name, result: `${editMsg}${undoAvailable ? '' : ' (当前写入未提供撤销快照)'}`, success: true, duration: Date.now() - start };
        }
        case 'search_files': {
          const searchResult = await this.call('search_files', {
            workspace: ws,
            pattern: String(args.pattern ?? ''),
            path: args.path ?? null,
            filePattern: args.filePattern ?? null,
            maxResults: args.maxResults ?? 50,
            caseSensitive: typeof args.caseSensitive === 'boolean' ? args.caseSensitive : null,
          }) as string;
          return { id: toolCall.id, toolName: name, result: searchResult, success: true, duration: Date.now() - start };
        }
        case 'find_files': {
          const findResult = await this.call('find_files', {
            workspace: ws,
            query: String(args.query ?? ''),
            path: args.path ?? null,
            filePattern: args.filePattern ?? null,
            maxResults: args.maxResults ?? 10,
            caseSensitive: typeof args.caseSensitive === 'boolean' ? args.caseSensitive : null,
          }) as string;
          return { id: toolCall.id, toolName: name, result: findResult, success: true, duration: Date.now() - start };
        }
        case 'list_files': {
          const listing = await this.call('list_files', {
            workspace: ws,
            path: String(args.path ?? '.'),
            recursive: Boolean(args.recursive),
            maxResults: typeof args.maxResults === 'number' ? Math.floor(args.maxResults) : undefined,
            ...(typeof args.pattern === 'string' && args.pattern.trim() ? { pattern: args.pattern.trim() } : {}),
          }) as string;
          return { id: toolCall.id, toolName: name, result: listing, success: true, duration: Date.now() - start };
        }
        case 'execute_command': {
          // background:true → long-lived process (dev/static server, watcher).
          // The Rust channel has no native detach mode, so the command travels
          // wrapped in a self-detaching launcher (writes a wrapper file, starts
          // it hidden, echoes PURE_BG_PID) and finishes in well under a second.
          // The wrapper redirects all server output into a log file, so nothing
          // holds the tool call's pipes open.
          if (args.background === true) {
            const plan = buildBackgroundLaunchPlan(String(args.command ?? ''));
            // cwd 透传：wrapper 在目标目录起，脱离后的子进程继承它（CLI 侧对称）。
            const launch = await this.call('execute_command', {
              workspace: ws,
              command: plan.detachCommand,
              proxyUrl: this.shellProxy(),
              sandbox: this.sandbox,
              cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
              ...this.sourceEnvCallArg(),
            }) as { exitCode: number; stdout: string; stderr: string };
            const pid = parseBackgroundPid(launch.stdout ?? '');
            // 会话任务登记：task_list/task_kill 的数据源（CLI 侧同表结构）。
            if (pid !== null) registerTask(pid, String(args.command ?? ''), plan.logFile);
            return {
              id: toolCall.id,
              toolName: name,
              result: buildBackgroundResult(pid, plan.logFile),
              success: pid !== null,
              error: pid === null ? `background launch did not report a PID${launch.stderr ? `: ${launch.stderr.slice(0, 300)}` : ''}` : undefined,
              duration: Date.now() - start,
            };
          }
          // Stream the command's output as it is produced so a long-running
          // command (bundle, install, test) shows live progress in the tool
          // row instead of waiting silently for the full buffered result.
          if (tauriChannel && !this.invokeFn) {
            const channel = new tauriChannel<string>();
            // Collected lines keep their stream identity (stdout vs stderr) so
            // the final result can label stderr sections — the LLM needs to
            // tell a warning from an error even when a command fails.
            const collected: Array<{ kind: 'stdout' | 'stderr'; line: string }> = [];
            channel.onmessage = (raw: string) => {
              const chunk = parseCommandStreamChunk(raw);
              if (!chunk) return;
              if (chunk.type === 'stdout' || chunk.type === 'stderr') {
                // The Rust side batches consecutive non-progress lines into
                // one message joined by '\n' (COMMAND_LINE_FLUSH — every
                // Channel message is a main-thread ExecuteScript on WebView2).
                // Split them back apart so everything downstream — the
                // collected final result and the live preview — still sees
                // exactly one event per line. Progress (\r in-place) lines
                // never arrive batched (Rust contract), so the flag passes
                // through unchanged.
                for (const line of chunk.line.split('\n')) {
                  collected.push({ kind: chunk.type, line });
                  dispatchToolOutput(toolCall.id, chunk.type, line, chunk.progress);
                }
              }
            };
            // Cancel wiring: when the engine aborts this tool call (user
            // clicked Stop, or the turn was superseded), ask the Rust backend
            // to kill the running shell tree. Without this, the command keeps
            // running in the background after the GUI stopped listening — a
            // ghost process holding locks, ports, and file handles. The exit
            // code then arrives as -1 (signal-killed); we surface a clear
            // "cancelled" result instead of a confusing exit-code error.
            let cancelled = false;
            const onAbort = () => {
              cancelled = true;
              if (tauriInvoke || this.invokeFn) {
                this.call('kill_command', { id: toolCall.id }).catch(() => {});
              }
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
            try {
                            const code = await this.call('execute_command_stream', {
                id: toolCall.id,
                workspace: ws,
                command: String(args.command ?? ''),
                // 流式与缓冲同口径吃 cwd（2026-12-13 hy4 判例）：此前流式路
                // 不传 cwd，Rust 侧一律在 workspace 根跑，模型 "cwd=案例目录
                // 跑 bun test" 三连失败。缺省 undefined = workspace。
                cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
                proxyUrl: this.shellProxy(),
                sandbox: this.sandbox,
                timeoutMs: typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? Math.round(args.timeoutMs) : undefined,
                ...this.sourceEnvCallArg(),
                onOutput: channel,
              }) as number;
              if (cancelled) {
                return {
                  id: toolCall.id,
                  toolName: name,
                  result: 'Command cancelled by user.',
                  error: 'Command cancelled by user.',
                  success: false,
                  duration: Date.now() - start,
                };
              }
              const built = buildCommandResult(code, collected, String(args.command ?? ''));
              const spilled = await this.spillOversizeOutput(String(built.result ?? ''));
              return { id: toolCall.id, toolName: name, ...built, result: spilled, duration: Date.now() - start };
            } finally {
              // { once: true } already removed it if it fired; this covers the
              // normal-completion case so a reused signal can't fire a stale
              // kill for a command that already exited.
              signal?.removeEventListener('abort', onAbort);
            }
          }
          const exec = await this.call('execute_command', {
            workspace: ws,
            command: String(args.command ?? ''),
            proxyUrl: this.shellProxy(),
            sandbox: this.sandbox,
            cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? Math.round(args.timeoutMs) : undefined,
            ...this.sourceEnvCallArg(),
          }) as { exitCode: number; stdout: string; stderr: string };
          const execLines: Array<{ kind: 'stdout' | 'stderr'; line: string }> = [
            ...(exec.stdout ? [{ kind: 'stdout' as const, line: exec.stdout }] : []),
            ...(exec.stderr ? [{ kind: 'stderr' as const, line: exec.stderr }] : []),
          ];
          const built = buildCommandResult(exec.exitCode, execLines, String(args.command ?? ''));
          const spilled = await this.spillOversizeOutput(String(built.result ?? ''));
          return { id: toolCall.id, toolName: name, ...built, result: spilled, duration: Date.now() - start };
        }
        case 'task_list': {
          // 探活走 Rust（WebView 无 process 对象）；死任务由 listTasks 顺手清账。
          const tasks = await listTasks((pid) => this.call('process_alive', { pid }) as Promise<boolean>);
          return { id: toolCall.id, toolName: name, result: { tasks, count: tasks.length }, success: true, duration: Date.now() - start };
        }
        case 'task_kill': {
          const pid = Number(args.pid);
          if (!Number.isInteger(pid) || pid <= 0) {
            return { id: toolCall.id, toolName: name, result: null, error: 'task_kill requires a positive integer pid — call task_list first', success: false, duration: Date.now() - start };
          }
          try {
            const killed = await this.call('kill_process', { pid }) as boolean;
            unregisterTask(pid);
            return {
              id: toolCall.id,
              toolName: name,
              result: { pid, killed, note: killed ? 'kill signal sent' : 'process not running (removed from task list)' },
              success: true,
              duration: Date.now() - start,
            };
          } catch (err: any) {
            return { id: toolCall.id, toolName: name, result: null, error: err?.message ?? 'task_kill failed', success: false, duration: Date.now() - start };
          }
        }
        case 'download_file': {
          const url = String(args.url ?? '').trim();
          if (!/^https?:\/\//i.test(url)) {
            return { id: toolCall.id, toolName: 'download_file', result: '请提供以 http(s):// 开头的下载链接', success: false, duration: Date.now() - start };
          }
          // ── GitHub 加速（设置 → 通用）：显式节点先行；auto 证据先行 ──
          // 链序：官方等价镜像（primaryRewrite，t0/t1）→ 选中加速节点 → 其余公共
          // 节点 → 直连（下面的常规路径就是链尾，不在这里重复）。三种模式：
          //   · 显式节点 / custom：mirror-first——用户表过态，直连不再是第一顺位，
          //     别拿分钟级超时替直连探路。
          //   · auto（默认）：直连先行；只有 netRoute 学习表里该 host 的直连路
          //     5 分钟内刚被实测打死（githubAutoMirrorFirst）才镜像先行。判定
          //     完全证据驱动，静态 proxy-first 分类不参与；直连恢复后自动回到
          //     直连（死期一过重探一次，成本有界）。
          //   · 显式 direct（关闭）：链为空，行为与从前完全一致——官方等价改写
          //     也不先行（rw 受开关约束）：jsDelivr 有 20MB 上限、「关闭加速 =
          //     回到 GitHub 官方地址」的承诺不许被第三方 CDN 稀释，它们留在
          //     失败兜底位（mirrorFallback 的显式 direct 分支）。
          // 每一级借道 execute 递归跑完整下载路径（代理路由预算、断点续传、取
          // 消接线全部继承）；镜像 host 不在 GitHub 名单里，递归回去被
          // isAlreadyMirrored 门拦下，链不会套娃。__ghAccelExclude 供 unwrap
          // 下落排除刚失败的显式镜像（防同 URL 重打）。
          // auto 直连先行时镜像链不在这里跑，等网络类失败分支再入场（三个失败
          // 分支共用的 mirrorFallback）；chainTried 在链进入即置位，直连再失败
          // 时不会重打整条链。
          const accelMode = normalizeGithubMirrorKey(this.githubMirror);
          const accelOn = githubAccelerationEnabled() && accelMode !== 'direct';
          const mirrorLedger = { mirrorTried: [] as Array<{ label: string; error?: string }>, mirrorSkipped: [] as string[], chainTried: false };
          if (isGithubDownloadUrl(url) && !isAlreadyMirrored(url, this.githubAccelPrefixes())
            && (accelMode === 'auto' ? githubAutoMirrorFirst(url, Date.now(), { proxyUrl: this.proxyUrl }) : accelOn)) {
            const chainResult = await this.runGithubAccelChain(toolCall, args, signal, mirrorLedger);
            if (chainResult) return chainResult;
          }
          const mirrorChainTried = (): boolean => mirrorLedger.chainTried;
          // 三个失败分支（native / shell 流式 / shell 缓冲）共用的镜像兜底：
          // 链没跑过（auto 直连先行或显式 direct）时，网络类失败后链在此入场。
          // 只有**裸 GitHub 下载面 URL**走加速节点链；显式镜像 URL（优先级 1）
          // 的解包下落与非 GitHub URL 的官方等价改写仍归 retryDownloadViaMirror
          // ——加速节点链不认显式镜像前缀（返回空链），且它给改写标注套
          // github-mirror: 前缀，会污染 npm 改写的原始 rule。
          const mirrorFallback = async (): Promise<ToolResult | null> => {
            if (mirrorChainTried()) return null;
            if (accelOn && isGithubDownloadUrl(url) && !unwrapGithubMirrorUrl(url, this.githubCustomMirror)) {
              return this.runGithubAccelChain(toolCall, args, signal, mirrorLedger);
            }
            return this.retryDownloadViaMirror(toolCall, args, signal);
          };
          // Host circuit breaker: a known-dead download source fails instantly.
          if (hostBlocked(url)) {
            return { id: toolCall.id, toolName: name, result: blockedHostMessage(url), success: false, duration: Date.now() - start };
          }
          const destination = typeof args.destination === 'string' ? args.destination.trim() : '';
          const filenameArg = typeof args.filename === 'string' ? args.filename.trim() : '';
          const connections = Math.max(1, Math.min(16, Number(args.connections) || 4));
          const resume = args.resume !== false;
          const outSpec = resolveDownloadOutSpec(destination);
          const cmd = buildDownloadCommand(url, outSpec, connections, filenameArg, resume);
          const emit = (p: DownloadProgressEvent): void => dispatchDownloadProgress(toolCall.id, p);
          // 打通路径的 75% 预算（首选 → 反向 → 首选·退避重试）。这条预算作用于
          // 每一级尝试的 URL——加速开启时镜像 URL 同样吃（代理永远优先）；加速
          // 关闭时镜像仍留在预算用尽后的兜底位（见下方网络类失败分支）。
          const routeProxies = unblockAttemptsBeforeMirror(url, this.proxyUrl).map((a) => a.proxyUrl);

          // ── Native Rust downloader first ──
          // Proxy-aware (app proxy config), resume via Range, bounded retries,
          // browser UA + Referer — none of which the shell chain guarantees.
          // Falls back to the shell chain when the backend predates the
          // download_file_stream command.
          if (tauriChannel) {
            const urlBasename = (() => {
              try {
                const p = new URL(url).pathname.split('/').pop() ?? '';
                return decodeURIComponent(p) || 'download';
              } catch {
                return 'download';
              }
            })();
            const safeName = (filenameArg || urlBasename || 'download').replace(/[\\/:*?"<>|]/g, '_');
            const nativePath = `${outSpec}/${safeName}`;
            // Cancel wiring, same contract as the shell path below: Stop asks
            // the Rust backend to abort the transfer. A download has no child
            // pid — download_file_stream registers a cancel channel under this
            // toolCall id and kill_command fires it — so without this the
            // download kept running to completion in the background after the
            // turn stopped (bandwidth + a file nobody is waiting for).
            let cancelled = false;
            const onAbort = () => {
              cancelled = true;
              if (tauriInvoke || this.invokeFn) {
                this.call('kill_command', { id: toolCall.id }).catch(() => {});
              }
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
            try {
              const channel = new tauriChannel<string>();
              const doneHolder: { value: { code: number; path?: string; size?: number; filename?: string; via?: string; error?: string } | null } = { value: null };
              channel.onmessage = (raw: string) => {
                let parsed: { type?: string; content?: unknown } | null = null;
                try { parsed = JSON.parse(raw); } catch { parsed = null; }
                if (!parsed || parsed.type !== 'stdout') return;
                const line = String(parsed.content ?? '');
                let ev: { type?: string; downloaded?: number; total?: number; filename?: string; via?: string; error?: string } | null = null;
                try { ev = JSON.parse(line); } catch { ev = null; }
                if (!ev) return;
                if (ev.type === 'dl') {
                  const total = Number(ev.total ?? -1);
                  emit({
                    downloaded: Number(ev.downloaded ?? 0),
                    total,
                    percent: total > 0 ? Math.min(100, Math.floor((Number(ev.downloaded ?? 0) / total) * 100)) : -1,
                    speed: 0,
                    state: 'downloading',
                    filename: ev.filename,
                    via: ev.via,
                  });
                } else if (ev.type === 'done') {
                  doneHolder.value = ev as { code: number; path?: string; size?: number; filename?: string; via?: string; error?: string };
                }
              };
              // 首选路由失败且是网络类问题时，用反向路由整体重下一次（下载可重跑，与
              // shell 命令不同）。canceled 不重试。
              const runNative = (proxyUrl: string): Promise<number> => this.call('download_file_stream', {
                id: toolCall.id,
                url,
                path: nativePath,
                workspace: ws,
                proxyUrl,
                maxAttempts: 3,
                onOutput: channel,
              }) as Promise<number>;
              let usedProxy = routeProxies[0]!;
              let code = await runNative(usedProxy);
              const nativeDone = () => doneHolder.value;
              // 打通路径的 75% 预算：首选 → 反向 → 首选·退避重试。加速开启时镜像
              // 已在上面先行，这里之后的兜底只服务加速关闭的场景。
              for (let ri = 1; ri < routeProxies.length && code !== 0 && !cancelled; ri++) {
                const detail0 = nativeDone()?.error ?? `退出码 ${code}`;
                if (!isNetworkError(detail0)) break;
                recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', false);
                usedProxy = routeProxies[ri]!;
                doneHolder.value = null;
                code = await runNative(usedProxy);
              }
              const done = nativeDone();
              // Cancelled beats every other outcome: the backend answers -1 /
              // "cancelled" after the kill_command fired, and the shell-chain
              // fallback must stay out of the way.
              if (cancelled && code !== 0) {
                return {
                  id: toolCall.id,
                  toolName: 'download_file',
                  result: 'Download cancelled by user.',
                  error: 'Download cancelled by user.',
                  success: false,
                  duration: Date.now() - start,
                };
              }
              if (code === 0 && done?.path) {
                recordNetSuccess(url);
                recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', true);
                emit({ downloaded: Number(done.size ?? 0), total: Number(done.size ?? 0), percent: 100, speed: 0, state: 'done', path: done.path, filename: done.filename, via: done.via ?? 'native' });
                return {
                  id: toolCall.id,
                  toolName: 'download_file',
                  result: JSON.stringify({ kind: 'download', path: done.path, size: Number(done.size ?? 0), durationMs: Date.now() - start, via: done.via ?? 'native' }),
                  success: true,
                  duration: Date.now() - start,
                };
              }
              const detail = done?.error ?? `退出码 ${code}`;
              if (isNetworkError(detail)) {
                recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', false);
                // 链问过即 null（chainTried）；auto 直连先行的失败 → 链此刻入场；
                // 显式 direct → 只剩官方等价改写 + unwrap 下落。
                const mirrored = await mirrorFallback();
                if (mirrored) return mirrored;
                const { tripped } = recordNetFailure(url);
                // 全灭聚合：镜像链参与过（打过失败或被健康缓存跳过）且直连也
                // 失败 → 列出每条路 + 出口建议，模型不再重试同一条死路。熔断
                // 消息优先——会话级拦截比单次解释更急。
                const allDead = !tripped && (mirrorLedger.mirrorTried.length > 0 || mirrorLedger.mirrorSkipped.length > 0)
                  ? githubAllPathsDeadNotice(mirrorLedger.mirrorTried, mirrorLedger.mirrorSkipped, detail)
                  : null;
                return {
                  id: toolCall.id,
                  toolName: 'download_file',
                  result: tripped ? blockedHostMessage(url, detail) : allDead ?? netFailureHint(url, detail),
                  success: false,
                  duration: Date.now() - start,
                };
              }
              return { id: toolCall.id, toolName: 'download_file', result: `下载失败：${detail}`, success: false, duration: Date.now() - start };
            } catch {
              // Backend predates download_file_stream — fall through to the
              // shell chain below.
            } finally {
              // { once: true } already removed it if it fired; this covers the
              // normal-completion case so a reused signal can't fire a stale
              // kill for a download that already finished.
              signal?.removeEventListener('abort', onAbort);
            }
          }

          if (tauriChannel && !this.invokeFn) {
            const channel = new tauriChannel<string>();
            // Captured from the async channel closure via a holder object (a bare
            // closure-captured `let` gets narrowed to never by control-flow analysis).
            const doneHolder: { value: { code: number; path?: string; size?: number; filename?: string; via?: string } | null } = { value: null };
            channel.onmessage = (raw: string) => {
              let parsed: { type?: string; content?: unknown } | null = null;
              try { parsed = JSON.parse(raw); } catch { parsed = null; }
              if (!parsed || parsed.type !== 'stdout') return;
              const content = String(parsed.content ?? '');
              // The Rust side batches consecutive lines into one '\n'-joined
              // message (COMMAND_LINE_FLUSH); each part is its own JSON
              // progress line — parse them separately.
              for (const line of content.split('\n')) {
                let ev: { type?: string; downloaded?: number; total?: number; filename?: string; via?: string } | null = null;
                try { ev = JSON.parse(line); } catch { ev = null; }
                if (!ev) continue;
                if (ev.type === 'dl') {
                  const total = Number(ev.total ?? -1);
                  emit({
                    downloaded: Number(ev.downloaded ?? 0),
                    total,
                    percent: total > 0 ? Math.min(100, Math.floor((Number(ev.downloaded ?? 0) / total) * 100)) : -1,
                    speed: 0,
                    state: 'downloading',
                    filename: ev.filename,
                    via: ev.via,
                  });
                } else if (ev.type === 'done') {
                  doneHolder.value = ev as { code: number; path?: string; size?: number; filename?: string; via?: string };
                }
              }
            };
            let cancelled = false;
            const onAbort = () => {
              cancelled = true;
              if (tauriInvoke || this.invokeFn) this.call('kill_command', { id: toolCall.id }).catch(() => {});
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
            try {
              const runShell = (proxyUrl: string): Promise<number> => this.call('execute_command_stream', {
                id: toolCall.id,
                workspace: ws,
                command: cmd,
                proxyUrl,
                onOutput: channel,
              }) as Promise<number>;
              let usedProxy = routeProxies[0]!;
              let code = await runShell(usedProxy);
              // 打通路径的 75% 预算（已取消的重试只会让幽灵进程继续跑，cancelled 不重试）。
              for (let ri = 1; ri < routeProxies.length && NET_DOWNLOAD_EXIT_CODES.has(code) && !cancelled; ri++) {
                recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', false);
                usedProxy = routeProxies[ri]!;
                doneHolder.value = null;
                code = await runShell(usedProxy);
              }
              if (cancelled) {
                emit({ downloaded: 0, total: -1, percent: -1, speed: 0, state: 'hidden', filename: doneHolder.value?.filename });
                return { id: toolCall.id, toolName: 'download_file', result: '下载已取消。', error: '下载已取消。', success: false, duration: Date.now() - start };
              }
              const done = doneHolder.value;
              const path = done?.path;
              const size = Number(done?.size ?? 0);
              if (code === 0 && path) {
                recordNetSuccess(url);
                recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', true);
                emit({ downloaded: size, total: size, percent: 100, speed: 0, state: 'done', path, filename: done?.filename, via: done?.via });
                return {
                  id: toolCall.id,
                  toolName: 'download_file',
                  result: JSON.stringify({ kind: 'download', path, size, durationMs: Date.now() - start, via: done?.via ?? 'shell' }),
                  success: true,
                  duration: Date.now() - start,
                };
              }
              emit({ downloaded: 0, total: -1, percent: -1, speed: 0, state: 'hidden', filename: done?.filename });
              // curl/wget network-class exit codes trip the host breaker.
              if (NET_DOWNLOAD_EXIT_CODES.has(code)) {
                recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', false);
                // 链问过即 null（chainTried）；auto 直连先行的失败 → 链此刻入场；
                // 显式 direct → 只剩官方等价改写 + unwrap 下落。
                const mirrored = await mirrorFallback();
                if (mirrored) return mirrored;
                const { tripped } = recordNetFailure(url);
                const deadNotice = !tripped && (mirrorLedger.mirrorTried.length > 0 || mirrorLedger.mirrorSkipped.length > 0)
                  ? githubAllPathsDeadNotice(mirrorLedger.mirrorTried, mirrorLedger.mirrorSkipped, `下载失败（退出码 ${code}）`)
                  : null;
                return {
                  id: toolCall.id,
                  toolName: 'download_file',
                  result: tripped
                    ? blockedHostMessage(url, `下载失败（退出码 ${code}）`)
                    : deadNotice ?? netFailureHint(url, `下载失败（退出码 ${code}）`),
                  success: false,
                  duration: Date.now() - start,
                };
              }
              return { id: toolCall.id, toolName: 'download_file', result: `下载失败（退出码 ${code}）`, success: false, duration: Date.now() - start };
            } finally {
              signal?.removeEventListener('abort', onAbort);
            }
          }
          // Fallback (no channel): run buffered and parse the done line from stdout.
          const runBuffered = (proxyUrl: string): Promise<{ exitCode: number; stdout: string; stderr: string }> => this.call('execute_command', {
            workspace: ws,
            command: cmd,
            proxyUrl,
          }) as Promise<{ exitCode: number; stdout: string; stderr: string }>;
          let usedProxy = routeProxies[0]!;
          let exec = await runBuffered(usedProxy);
          for (let ri = 1; ri < routeProxies.length
            && (NET_DOWNLOAD_EXIT_CODES.has(exec.exitCode) || isNetworkError(exec.stderr ?? '')); ri++) {
            recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', false);
            usedProxy = routeProxies[ri]!;
            exec = await runBuffered(usedProxy);
          }
          const doneFb = parseDownloadDone(exec.stdout ?? '');
          if (exec.exitCode === 0 && doneFb?.path) {
            recordNetSuccess(url);
            recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', true);
            return {
              id: toolCall.id,
              toolName: 'download_file',
              result: JSON.stringify({ kind: 'download', path: doneFb.path, size: Number(doneFb.size ?? 0), durationMs: Date.now() - start, via: doneFb.via ?? 'shell' }),
              success: true,
              duration: Date.now() - start,
            };
          }
          dispatchDownloadProgress(toolCall.id, { downloaded: 0, total: -1, percent: -1, speed: 0, state: 'hidden', filename: doneFb?.filename });
          if (NET_DOWNLOAD_EXIT_CODES.has(exec.exitCode) || isNetworkError(exec.stderr ?? '')) {
            recordNetOutcome(url, usedProxy ? 'proxy' : 'direct', false);
            // 链问过即 null（chainTried）；auto 直连先行的失败 → 链此刻入场；
            // 显式 direct → 只剩官方等价改写 + unwrap 下落。
            const mirrored = await mirrorFallback();
            if (mirrored) return mirrored;
            const { tripped } = recordNetFailure(url);
            const fbDetail = `下载失败（退出码 ${exec.exitCode}）`;
            const deadNotice = !tripped && (mirrorLedger.mirrorTried.length > 0 || mirrorLedger.mirrorSkipped.length > 0)
              ? githubAllPathsDeadNotice(mirrorLedger.mirrorTried, mirrorLedger.mirrorSkipped, fbDetail)
              : null;
            return {
              id: toolCall.id,
              toolName: 'download_file',
              result: tripped ? blockedHostMessage(url, fbDetail) : deadNotice ?? netFailureHint(url, fbDetail),
              success: false,
              duration: Date.now() - start,
            };
          }
          return { id: toolCall.id, toolName: 'download_file', result: `下载失败（退出码 ${exec.exitCode}）`, success: false, duration: Date.now() - start };
        }
        case 'git_diff':
        case 'git_log':
        case 'git_status':
        case 'git_commit':
        case 'git_branch': return await this.handleGitTool(name as GitToolName, args, toolCall.id, start);
        case 'browser':
        case 'screenshot': return await this.handleBrowserTool(name as 'browser' | 'screenshot', args, toolCall.id, start);
        case 'app_probe':
        case 'binary_query':
        case 'desktop_ui_map':
        case 'app_runtime_probe':
        case 'app_copy':
        case 'app_verify':
        case 'app_rollback': return await this.handleAppIntelTool(name as AppIntelToolName, args, toolCall.id, signal, start);
        case 'create_directory': {
          const path = String(args.path ?? '');
          const batch = await this.captureWriteBatch('create_directory', [path]);
          const dirMsg = await this.call('create_directory', { workspace: ws, path }) as string;
          if (!batch.entries[0]?.existed) await this.tryFinishWriteBatch(batch, [path]);
          return { id: toolCall.id, toolName: name, result: dirMsg, success: true, duration: Date.now() - start };
        }
        case 'diff_files': {
          const diff = await this.call('diff_files', {
            workspace: ws,
            pathA: String(args.pathA ?? ''),
            pathB: String(args.pathB ?? ''),
          }) as string;
          return { id: toolCall.id, toolName: name, result: diff, success: true, duration: Date.now() - start };
        }
        case 'researcher_web': {
          const prompt = String(args.prompt ?? args.query ?? '').trim();
          const limits = researchLimits(args);
          const searchData = await this.runRoutedSurface('web_search', (proxyUrl, attempt) =>
            this.searchViaSingleSource(prompt, Math.min(20, limits.maxSources * 2), proxyUrl, attempt));
          const rawSources = parseWebSearchText(searchData);
          const filteredSources = filterResearchSources(rawSources, args.allowedDomains);
          const filtered = rawSources.length - filteredSources.length;
          let sources = filteredSources;
          const failed: string[] = [];
          const selected = sources.slice(0, limits.maxSources);
          if (args.fetchContent !== false) {
            const enriched = await Promise.all(selected.map(async (source): Promise<ResearchSource> => {
              try {
                // 逐源走 host 决策：搜索命中可能同时包含国内站与境外站，
                // 统一传 this.proxyUrl 会让其中一半白绕代理。
                const content = await this.runRouted(
                  netRouteProxyPair(source.url, this.proxyUrl),
                  (proxyUrl) => this.call('web_fetch', { workspace: ws, url: source.url, maxChars: limits.maxCharsPerSource, proxyUrl }) as Promise<string>,
                  (text) => detectHijack(text, { url: source.url, expectContent: true }).signal,
                  destFromUrl(source.url, 'web-page', 'html'),
                );
                return { ...source, content };
              } catch (error) {
                failed.push(`${source.url}: ${error instanceof Error ? error.message : String(error)}`);
                return source;
              }
            }));
            sources = enriched;
          } else {
            sources = selected;
          }
          if (sources.length === 0) {
            return researchFailure(toolCall.id, name, start, 'No usable research sources were returned by the available search backends or allowed domain filter. Rephrase the query or broaden allowedDomains; do not repeat the unchanged query.');
          }
          const result = makeResearchPayload('researcher_web', prompt, sources, {
            failed,
            filtered,
            truncated: filteredSources.length > selected.length,
          });
          return { id: toolCall.id, toolName: name, result, success: true, duration: Date.now() - start };
        }
        case 'researcher_docs': {
          const library = String(args.library ?? '').trim();
          const topic = String(args.topic ?? '').trim();
          const version = typeof args.version === 'string' ? args.version.trim() : '';
          const prompt = [library, topic, version, 'official documentation API reference'].filter(Boolean).join(' ');
          if (!library || !topic) {
            return researchFailure(toolCall.id, name, start, 'researcher_docs requires both library and topic');
          }
          const limits = researchLimits(args);
          const searchData = await this.runRoutedSurface('web_search', (proxyUrl, attempt) =>
            this.searchViaSingleSource(prompt, Math.min(20, limits.maxSources * 2), proxyUrl, attempt));
          const rawSources = parseWebSearchText(searchData);
          const filteredSources = filterResearchSources(rawSources, args.allowedDomains);
          const filtered = rawSources.length - filteredSources.length;
          let sources = filteredSources;
          const selected = sources.slice(0, limits.maxSources);
          const failed: string[] = [];
          if (args.fetchContent !== false) {
            const enriched = await Promise.all(selected.map(async (source): Promise<ResearchSource> => {
              try {
                const content = await this.runRouted(
                  netRouteProxyPair(source.url, this.proxyUrl),
                  (proxyUrl) => this.call('web_fetch', { workspace: ws, url: source.url, maxChars: limits.maxCharsPerSource, proxyUrl }) as Promise<string>,
                  (text) => detectHijack(text, { url: source.url, expectContent: true }).signal,
                  destFromUrl(source.url, 'web-page', 'html'),
                );
                return { ...source, content };
              } catch (error) {
                failed.push(`${source.url}: ${error instanceof Error ? error.message : String(error)}`);
                return source;
              }
            }));
            sources = enriched;
          } else {
            sources = selected;
          }
          if (sources.length === 0) {
            return researchFailure(toolCall.id, name, start, 'No usable documentation sources were returned by the available search backends or allowed domain filter. Rephrase the query or broaden allowedDomains; do not repeat the unchanged query.');
          }
          const result = makeResearchPayload('researcher_docs', prompt, sources, {
            library,
            topic,
            version,
            failed,
            filtered,
            officialVerified: sources.some((source) => isOfficialDocumentationSource(library, source.url)),
            versionMatched: version ? sources.some((source) => `${source.url} ${source.snippet} ${source.content ?? ''}`.includes(version)) : true,
            truncated: filteredSources.length > selected.length,
          });
          return { id: toolCall.id, toolName: name, result, success: true, duration: Date.now() - start };
        }
        case 'code_searcher': {
          const query = String(args.query ?? args.pattern ?? '').trim();
          if (!query) return researchFailure(toolCall.id, name, start, 'code_searcher query must not be empty');
          const raw = await this.call('code_searcher', buildCodeSearchArgs(ws, args)) as string;
          return { id: toolCall.id, toolName: name, result: raw, success: true, duration: Date.now() - start };
        }
        case 'web_search': {
          // Tier-2 fast path: structured intents (weather/geocode/news/wiki/IP/
          // FX/stock/GitHub) are answered from curated no-key public APIs
          // instead of search backends; only general queries fall through to
          // a real search. The research surfaces below call searchViaSingleSource
          // directly, so this fast path never hijacks research queries.
          const searchQuery = String(args.query ?? '');
          const direct = await this.directPublicApi(searchQuery, undefined, netRouteSurfacePair('web_search', this.proxyUrl).proxyUrl);
          if (direct !== null) {
            return { id: toolCall.id, toolName: name, result: direct, success: true, duration: Date.now() - start };
          }
          // 搜索后端是一整个扇出（API + 结构化 + HTML 多引擎），没有单一目标
          // host：走 web_search 出口面 —— 直连优先 + 一次反向兜底。以前是
          // this.proxyUrl 直传，代理一挂所有后端一起死（web_search 尤其惨：
          // 同一个坏代理喂给全部后端，无一幸免）。
          const searchData = await this.runRoutedSurface('web_search', (proxyUrl, attempt) =>
            this.searchViaSingleSource(
              searchQuery,
              Math.min(typeof args.maxResults === 'number' ? args.maxResults : 10, 20),
              proxyUrl,
              attempt,
            ));
          return { id: toolCall.id, toolName: name, result: searchData, success: true, duration: Date.now() - start };
        }
        case 'web_fetch': {
          const fetchUrl = String(args.url ?? '');
          // Host circuit breaker: a known-dead host fails instantly with a
          // skip directive instead of burning another full timeout.
          if (hostBlocked(fetchUrl)) {
            return { id: toolCall.id, toolName: name, result: blockedHostMessage(fetchUrl), success: false, duration: Date.now() - start };
          }
          // 唯一决策点：netRouteProxyPair 决定首选并给出反向兜底。200 的
          // 劫持页在这里被 inspect 拦下（Rust 只看 status.is_success），
          // 归类为网络失败 → 走兜底路由重试 → unlearn 这条错路。
          const route = netRouteProxyPair(fetchUrl, this.proxyUrl);
          try {
            const pageText = await this.runRouted(
              route,
              (proxyUrl) => this.call('web_fetch', {
                workspace: ws,
                url: fetchUrl,
                selector: typeof args.selector === 'string' ? args.selector : null,
                maxChars: args.maxChars ?? 20000,
                proxyUrl,
              }) as Promise<string>,
              (text) => detectHijack(text, { url: fetchUrl, expectContent: true }).signal,
              destFromUrl(fetchUrl, 'web-page', 'html'),
            );
            const served = await this.maybeExtract(fetchUrl, args, pageText);
            return { id: toolCall.id, toolName: name, result: served, success: true, duration: Date.now() - start };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // Non-network failure — not the proxy's fault; surface as-is.
            return { id: toolCall.id, toolName: name, result: netFailureHint(fetchUrl, msg), success: false, duration: Date.now() - start };
          }
        }
        case 'web_public_api': {
          // Tier-2 直查：结构化意图经 TS 单源解析器（与 CLI 同一份 impl，
          // 缓存共盘）。直查不换路——换路语义属于搜索扇出，单源内部的
          // geocode 冷却 / fallback 链自管降级。
          const query = String(args.query ?? '').trim();
          if (!query) return researchFailure(toolCall.id, name, start, 'web_public_api query must not be empty');
          const category = typeof args.category === 'string' ? args.category : undefined;
          const direct = await this.directPublicApi(query, category, netRouteSurfacePair('web_public_api', this.proxyUrl).proxyUrl);
          if (direct !== null) {
            return { id: toolCall.id, toolName: name, result: direct, success: true, duration: Date.now() - start };
          }
          // L2→L1 自动升级：直查无果 fall through 到搜索（searchOnMiss:false
          // 退出）——搜索扇出走出口面决策，attempt>0 时 ignoreCooldown。
          if (args.searchOnMiss !== false) {
            const search = await this.runRoutedSurface('web_public_api', (proxyUrl, attempt) =>
              this.searchViaSingleSource(query, 8, proxyUrl, attempt));
            return { id: toolCall.id, toolName: name, result: search, success: true, duration: Date.now() - start };
          }
          return researchFailure(toolCall.id, name, start, `No structured-data source matched "${query}" and web search also failed. web_public_api covers weather/geocode/news/wiki/IP/FX/stock/GitHub lookups — for anything else use researcher_web instead of retrying this tool with the same query (auto-fallback to search is off when searchOnMiss:false).`);
        }
        case 'web_scrape': {
          // 与 web_fetch 同一个执行器：首选路由 → 网络类失败/劫持页 → 反向兜底。
          const scrapeUrl = String(args.url ?? '');
          const data = await this.runRouted(
            netRouteProxyPair(scrapeUrl, this.proxyUrl),
            (proxyUrl) => this.call('web_scrape', {
              workspace: ws,
              url: scrapeUrl,
              selector: typeof args.selector === 'string' ? args.selector : null,
              maxChars: args.maxChars ?? 20000,
              proxyUrl: proxyUrl || null,
            }) as Promise<string>,
            (text) => detectHijack(text, { url: scrapeUrl, expectContent: true }).signal,
            destFromUrl(scrapeUrl, 'web-page', 'html'),
          );
          const served = await this.maybeExtract(scrapeUrl, args, data);
          return { id: toolCall.id, toolName: name, result: served, success: true, duration: Date.now() - start };
        }
        case 'glob_files': {
          const globResult = await this.call('glob_files', {
            workspace: ws,
            pattern: String(args.pattern ?? ''),
            path: args.path ?? null,
            maxResults: args.maxResults ?? 200,
          }) as string;
          return { id: toolCall.id, toolName: name, result: globResult, success: true, duration: Date.now() - start };
        }
        case 'replace_files': {
          const files = Array.isArray(args.files) ? args.files.map(String) : [];
          const batch = await this.captureWriteBatch('replace_files', files);
          const replaceResult = await this.call('replace_files', {
            workspace: ws,
            files,
            oldString: String(args.oldString ?? ''),
            newString: String(args.newString ?? ''),
            allowMultiple: Boolean(args.allowMultiple),
          }) as string;
          const undoAvailable = await this.tryFinishWriteBatch(batch, files);
          const replaceText = String(replaceResult);
          const errorCount = Number(replaceText.match(/,\s*(\d+)\s+error\(s\)/)?.[1] ?? 0);
          return {
            id: toolCall.id,
            toolName: name,
            result: `${replaceText}${errorCount === 0 && !undoAvailable ? ' (当前写入未提供撤销快照)' : ''}`,
            ...(errorCount > 0 ? { error: replaceText } : {}),
            success: errorCount === 0,
            duration: Date.now() - start,
          };
        }
        case 'sys_info': {
          // The user-configured location (Settings → General → Environment) is
          // forwarded so the model gets the location baseline without a round
          // trip — the Rust command treats it as optional.
          const info = await this.call('sys_info', { workspace: ws, location: this.location }) as string;
          // 设置 agent 化（2026-11-01）：带上活配置的路径与关键开关现值——
          // 设置对 agent 触手可及，先得让它看得见。值是本回合真实的内存态
          // （回合边界已从盘上活检刷新过），agent 改盘上文件即改这些。
          const cfg = loadConfig();
          // 设置自愈的感知手脚（2026-11-03）：预算行跟在活配置行后——模型
          // 看得见当前窗口/输出预留与家族天花板，才知道预算错配长什么样、
          // 有没有优化空间。GUI 回合边界活检热生效，scope 说「next turn」。
          const budgetLine = cfg
            ? promptBudgetLiveLine(cfg.customProviders, cfg.provider, cfg.model, cfg.providerOverrides, 'next turn', cfg.capabilityProbes)
            : '';
          // 缓存质量行（2026-11-05）：本进程该端点的滑动窗口读数——连续全
          // miss 时模型看得见「端点可能没有 prompt cache」，裁决归模型。
          const cacheLine = cfg ? cacheQualityLiveLine(cfg.provider, cfg.model) : undefined;
          const liveLine = cfg
            ? `\n\nLive settings (~/.pure/config.json is the source of truth; edit the file and they apply from your next turn): permissionMode=${cfg.permissionMode ?? 'confirm'}; autoApprove read/write/cmd/git=${cfg.autoPermRead === true}/${cfg.autoPermWrite === true}/${cfg.autoPermCmd === true}/${cfg.autoPermGit === true}; proxy llm/tools=${cfg.proxy?.llmEnabled === true}/${cfg.proxy?.toolsEnabled === true}; tlsVerify=${cfg.tlsVerify === true}.\n${budgetLine}${cacheLine ? `\n${cacheLine}` : ''}`
            : '';
          return { id: toolCall.id, toolName: name, result: info + liveLine, success: true, duration: Date.now() - start };
        }
        case 'create_document': {
          const { format, path: docPath, spec } = args as { format: string; path: string; spec: unknown };
          if (!format || !docPath) {
            return { id: toolCall.id, toolName: name, result: 'format 与 path 为必填字段', success: false, duration: Date.now() - start };
          }
          const bytes = await generateDocument(format, spec);
          const b64 = toBase64(bytes);
          // Tauri v2 matches JS keys as the camelCase form of the Rust param
          // (data_base64) — the snake_case spelling is rejected as a missing
          // required key. Same call shape as markdown.ts / toolRow.ts.
          // 返回值是落盘实路径（相对路径已收口：有工作区锚工作区、没工作区落
          // ~/Downloads，见 Rust 侧 resolve_document_path）——报告必须用实路径，
          // 用模型输入报就是「卡片在、文件不在」的 2026-10-11 bug 类。
          const savedPath = await this.call('save_file_binary', { path: docPath, dataBase64: b64, workspace: this.workspace }) as string;
          return {
            id: toolCall.id,
            toolName: name,
            result: `文档已生成：${typeof savedPath === 'string' && savedPath ? savedPath : docPath}（${format.toUpperCase()}，${(bytes.length / 1024).toFixed(1)} KB）`,
            success: true,
            duration: Date.now() - start,
          };
        }
        case 'generate_image': {
          if (!this.imageGen) {
            return {
              id: toolCall.id,
              toolName: name,
              error: 'generate_image is not configured — the connected provider has no text-to-image model enabled. Fall back to SVG.',
              success: false,
              duration: Date.now() - start,
            };
          }
          const prompt = String(args.prompt ?? '').trim();
          if (!prompt) {
            return { id: toolCall.id, toolName: name, error: 'generate_image: prompt is required', success: false, duration: Date.now() - start };
          }
          const n = typeof args.n === 'number' && Number.isFinite(args.n)
            ? Math.min(4, Math.max(1, Math.floor(args.n)))
            : 1;
          const size = typeof args.size === 'string' ? args.size.trim() : '';
          const payload = await this.call('generate_image', {
            provider: this.imageGen.provider,
            model: this.imageGen.model,
            baseUrl: this.imageGen.baseURL,
            secretKey: this.imageGen.secretKey ?? '',
            apiKey: '',
            prompt,
            n,
            size,
            proxyUrl: this.imageGen.proxyUrl ?? '',
            proxyBypassProviders: this.imageGen.proxyBypassProviders ?? [],
          }) as { images: GeneratedImage[] };
          const images = Array.isArray(payload?.images) ? payload.images : [];
          if (images.length === 0) {
            return { id: toolCall.id, toolName: name, error: 'generate_image: no images returned', success: false, duration: Date.now() - start };
          }
          // Full payloads go to the UI via the side channel; the LLM sees only
          // the compact summary (never megabytes of base64 in its context).
          cacheGeneratedImages(toolCall.id, images);
          return {
            id: toolCall.id,
            toolName: name,
            result: {
              prompt,
              count: images.length,
              images: images.map((img) => ({ mimeType: img.mimeType, sizeBytes: img.sizeBytes })),
              summary: `Generated ${images.length} image(s) for prompt "${prompt.slice(0, 120)}" — rendered in the chat UI for the user.`,
            },
            success: true,
            duration: Date.now() - start,
          };
        }
        case 'diagnose_network': {
          const target = String(args.target ?? '').trim();
          if (!target) {
            return { id: toolCall.id, toolName: name, error: 'diagnose_network: target must not be empty — pass the URL or domain that is failing.', success: false, duration: Date.now() - start };
          }
          return await this.runGuiNetworkProbe(toolCall.id, name, start, target, args.humanReadable === true);
        }
        case 'switch_package_source': {
          return await this.runGuiSwitchSource(toolCall.id, name, start, args);
        }
        default:
          return {
            id: toolCall.id,
            toolName: name,
            // 不再列举「Available」：那份清单里混着已隐藏的 search_files 与 deferred
            // 的 git_*，模型照着念仍然失败（2026-11-22）。只给可执行的恢复路径。
            error: `Unknown tool "${name}". If it is a deferred built-in or MCP tool, call discover_tools with "${name}" (or its keywords) and retry — do not invent tool names.`,
            success: false,
            duration: Date.now() - start,
          };
      }
    } catch (err: any) {
      return { id: toolCall.id, toolName: name, error: err?.message ?? String(err), success: false, duration: Date.now() - start };
    }
  }

  private async captureWriteBatch(toolName: string, paths: string[]): Promise<WorkspaceSnapshotBatch> {
    this.latestWriteBatch = null;
    const entries: WorkspaceSnapshotEntry[] = [];
    for (const path of [...new Set(paths)]) {
      const info = await this.call('path_info', { workspace: this.workspace, path }) as { exists?: boolean; isDirectory?: boolean; size?: number; isSymlink?: boolean };
      if (info.isSymlink) {
        throw new Error(`Snapshot refuses symlink path: ${path}`);
      }
      if (!info.exists) {
        entries.push({ path, existed: false, kind: 'file' });
      } else if (info.isDirectory) {
        entries.push({ path, existed: true, kind: 'directory' });
      } else {
        // 快照是脚手架不是闸门（2026-11-17）：超预算不再 throw 拒写（append
        // 到大日志被撤销快照预算硬拦是「写入中断」类），降级为跳过该文件的
        // 快照——写入照做，结果自带「未提供撤销快照」注记。size 取自上面
        // path_info 的返回，零额外 IO。
        if ((info.size ?? 0) > this.maxSnapshotBytes) {
          entries.push({ path, existed: true, kind: 'file' });
          continue;
        }
        const content = await this.call('read_file', { workspace: this.workspace, path }) as string;
        entries.push({ path, existed: true, kind: 'file', content });
      }
    }
    return {
      id: `snapshot_${this.sessionId || 'session'}_${++this.snapshotSequence}`,
      sessionId: this.sessionId,
      workspace: this.workspace,
      toolName,
      createdAt: Date.now(),
      entries,
    };
  }

  private async finishWriteBatch(batch: WorkspaceSnapshotBatch, changedPaths: string[]): Promise<boolean> {
    const changed = new Set(changedPaths);
    const finished: WorkspaceSnapshotEntry[] = [];
    for (const entry of batch.entries) {
      if (!changed.has(entry.path)) continue;
      // 快照降级跳过的文件（超预算无旧内容）不可恢复：不进 finished，撤销
      // 批次不收它——否则 undo 会拿 undefined 当旧内容把文件清空。
      if (entry.existed && entry.kind !== 'directory' && entry.content === undefined) continue;
      const info = await this.call('path_info', { workspace: this.workspace, path: entry.path }) as { exists?: boolean; isDirectory?: boolean; size?: number; isSymlink?: boolean };
      if (info.exists && !info.isDirectory) {
        entry.afterContent = await this.call('read_file', { workspace: this.workspace, path: entry.path }) as string;
        if (new TextEncoder().encode(entry.afterContent).byteLength > this.maxSnapshotBytes) continue;
        if (!entry.existed || entry.afterContent !== entry.content) finished.push(entry);
      } else if (!entry.existed && info.exists) {
        finished.push(entry);
      }
    }
    batch.entries = finished;
    if (finished.length > 0) this.latestWriteBatch = batch;
    return finished.length > 0;
  }

  private async tryFinishWriteBatch(batch: WorkspaceSnapshotBatch, changedPaths: string[]): Promise<boolean> {
    try {
      return await this.finishWriteBatch(batch, changedPaths);
    } catch {
      return false;
    }
  }

  private async undoLastWriteBatch(): Promise<WorkspaceRestoreResult> {
    const batch = this.latestWriteBatch;
    if (!batch) {
      return { restored: false, restoredPaths: [], removedPaths: [], conflicts: [], message: '没有可撤销的写入。' };
    }
    this.latestWriteBatch = null;
    const restoredPaths: string[] = [];
    const removedPaths: string[] = [];
    const conflicts: string[] = [];
    for (const entry of [...batch.entries].reverse()) {
      try {
      let info: { exists?: boolean; isDirectory?: boolean; isSymlink?: boolean };
      try {
        info = await this.call('path_info', { workspace: this.workspace, path: entry.path }) as { exists?: boolean; isDirectory?: boolean };
      } catch {
        conflicts.push(entry.path);
        continue;
      }
      if (!entry.existed) {
        if (!info.exists) continue;
        if (info.isSymlink || (entry.kind === 'directory') !== Boolean(info.isDirectory)) {
          conflicts.push(entry.path);
          continue;
        }
        if (entry.kind === 'directory') {
          try {
            await this.call('remove_path', { workspace: this.workspace, path: entry.path, recursive: false });
            removedPaths.push(entry.path);
          } catch {
            conflicts.push(entry.path);
          }
          continue;
        }
        if (entry.afterContent !== undefined) {
          const current = await this.call('read_file', { workspace: this.workspace, path: entry.path }) as string;
          if (current !== entry.afterContent) {
            conflicts.push(entry.path);
            continue;
          }
        }
        try {
          await this.call('remove_path', { workspace: this.workspace, path: entry.path, recursive: false });
          removedPaths.push(entry.path);
        } catch {
          conflicts.push(entry.path);
        }
        continue;
      }
      if (entry.kind === 'directory') {
        if (!info.exists || !info.isDirectory || info.isSymlink) {
          conflicts.push(entry.path);
          continue;
        }
        await this.call('create_directory', { workspace: this.workspace, path: entry.path });
        restoredPaths.push(entry.path);
        continue;
      }
      // 防御守卫：无旧内容的文件条目（快照降级产物）不可「恢复」——写空串
      // 等于毁文件。如实报冲突。
      if (entry.content === undefined) {
        conflicts.push(entry.path);
        continue;
      }
      if (!info.exists || info.isDirectory || info.isSymlink) {
        conflicts.push(entry.path);
        continue;
      }
      if (entry.afterContent !== undefined) {
        const current = await this.call('read_file', { workspace: this.workspace, path: entry.path }) as string;
        if (current !== entry.afterContent) {
          conflicts.push(entry.path);
          continue;
        }
      }
      await this.call('write_file', { workspace: this.workspace, path: entry.path, content: entry.content ?? '' });
      restoredPaths.push(entry.path);
      } catch {
        conflicts.push(entry.path);
      }
    }
    this.latestWriteBatch = conflicts.length > 0
      ? { ...batch, entries: batch.entries.filter((entry) => conflicts.includes(entry.path)) }
      : null;
    const restored = conflicts.length === 0;
    return {
      restored,
      batchId: batch.id,
      restoredPaths,
      removedPaths,
      conflicts,
      message: restored
        ? `已撤销最近一次写入：${[...restoredPaths, ...removedPaths].join('、') || '无文件变化'}`
        : `撤销遇到并发修改，未覆盖：${conflicts.join('、')}`,
    };
  }
}

export function buildCodeSearchArgs(workspace: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    workspace,
    query: String(args.query ?? args.pattern ?? '').trim(),
    path: args.path ?? null,
    globs: Array.isArray(args.globs) ? args.globs : null,
    caseSensitive: args.caseSensitive !== false,
    maxResults: args.maxResults ?? 15,
    globalMaxResults: args.globalMaxResults ?? 250,
    timeoutSeconds: args.timeoutSeconds ?? 10,
  };
}

export function researchLimits(args: Record<string, unknown>): { maxSources: number; maxCharsPerSource: number } {
  const maxSources = typeof args.maxSources === 'number' && Number.isFinite(args.maxSources)
    ? Math.min(8, Math.max(1, Math.floor(args.maxSources)))
    : 5;
  const maxCharsPerSource = typeof args.maxCharsPerSource === 'number' && Number.isFinite(args.maxCharsPerSource)
    ? Math.min(12000, Math.max(500, Math.floor(args.maxCharsPerSource)))
    : 4000;
  return { maxSources, maxCharsPerSource };
}

function researchFailure(id: string, toolName: string, start: number, error: string): ToolResult {
  return { id, toolName, error, success: false, duration: Date.now() - start };
}

// ── Command output formatting (shared by the streamed and buffered paths) ──
// Streamed lines are captured with their stream identity; the final result
// must keep stderr distinguishable so the LLM sees errors as errors. Grouping
// stderr sections under a `[stderr]` marker (mirroring the old Rust-side
// execute_command text format) keeps output readable without interleaving.

/** Build the ToolResult fields for an execute_command run: success is decided
 * by the exit code (the single source of truth), the result keeps the full
 * output, and a non-zero exit produces an error naming the code + output.
 * Pure so the exit-code → success mapping is unit-testable without a Tauri
 * runtime. */
/** 超量输出落盘不硬截（GUI 版）：>30k 的最终 result 全文经 Rust 写进系统
 * 临时目录，返回体只带头尾预览+路径（模型要全文用 read_file）。CLI 侧
 * NodeToolAdapter.spillOversizeOutput 同形态同阈值。 */
const OUTPUT_SPILL_LIMIT = 30_000;
const OUTPUT_SPILL_PREVIEW = 2_000;

export function buildCommandResult(
  exitCode: number,
  lines: Array<{ kind: 'stdout' | 'stderr'; line: string }>,
  command = '',
): Pick<ToolResult, 'result' | 'error' | 'success'> {
  const output = formatCommandOutput(lines);
  // 良性 exit 1（无匹配/差异语义）不报失败——单源判定 shared/format，CLI 侧同规则。
  if (exitCode !== 0 && !isBenignNoMatchExit(command, exitCode)) {
    return { result: output, error: formatCommandError(exitCode, output), success: false };
  }
  return { result: output, success: true };
}

/** Format ONE write_file progress event (the exact protocol the Rust
 * write_file_stream command pushes over its Channel: `{ type: 'progress',
 * written, total }`) as the live tool-row line. Pure + exported so the
 * Rust/TS protocol is locked by a unit test, mirroring buildCommandResult. */
export function formatWriteProgress(path: string, written: number, total: number): string {
  const pct = total > 0 ? Math.round((written / total) * 100) : 100;
  return `正在写入 ${path} — ${pct}% (${formatBytes(written)}/${formatBytes(total)})`;
}

export function formatCommandOutput(lines: Array<{ kind: 'stdout' | 'stderr'; line: string }>): string {
  const out: string[] = [];
  let inStderr = false;
  for (const { kind, line } of lines) {
    if (kind === 'stderr') {
      if (!inStderr) {
        if (out.length > 0) out.push('');
        out.push('[stderr]');
        inStderr = true;
      }
    } else {
      inStderr = false;
    }
    out.push(line);
  }
  return out.join('\n');
}

