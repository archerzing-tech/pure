// src/adapter/node/NodeToolAdapter.ts
// v0.4 — 16 built-in file/command/web/git tools. Schemas come from
// shared/toolDefs.ts (single source of truth shared with the GUI adapter).
// Fixes: handleWriteFile uses proper fs.mkdir() instead of fragile .ensure hack.
// P4-1：巨石按 file/command/web/download 拆到同目录模块，本文件保留适配器骨架、
// 工具分发与共享编排；对外导出路径不变。

import { basename, dirname, isAbsolute, join, normalize, resolve as pathResolve, relative as pathRelative, sep } from 'node:path';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, stat, writeFile, readFile, rename, unlink, mkdir, rm, appendFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition } from '../../shared/types';
import type { BranchRawRead } from '../../shared/branchOverlayPort';
import { BUILT_IN_TOOL_DEFS, TOOL_METADATA } from '../../shared/toolDefs';
import { DESKTOP_APP_TOOL_DEFS, desktopAppToolkitEnabled } from '../../shared/desktopAppToolkit';
import { runGitTool, type GitToolName } from '../../tools/impl/git';
import { runBrowserTool, runScreenshotTool } from '../../tools/impl/browser';
import { runAppProbeTool, runBinaryQueryTool, type AppIntelOutcome } from '../../tools/impl/appProbe';
import { runAppRuntimeProbeTool, runDesktopUiMapTool } from '../../tools/impl/appRuntime';
import { runAppCopyTool, runAppRollbackTool, runAppVerifyTool } from '../../tools/impl/appExtend';
import { readDevToolsPort } from '../../channels/rasterize/headlessChrome';
import type { ArgvRunOptions, ArgvRunResult, ArtifactKind, ChromeLaunch } from '../../tools/runtime';
import { formatCommandError, isBenignNoMatchExit, parseToolArgsStrict } from '../../shared/format';
import { cacheQualityLiveLine } from '../../shared/endpointCacheQuality';
import { condenseToolBody, type SummarizeForExtract } from '../../shared/webExtract';
import { recordNetOutcome, unblockAttemptsBeforeMirror, directLatencyEmaOf } from '../../shared/netRoute';
import { isHiddenToolName, isPublicToolName } from '../../shared/toolDefs';
import type { WorkspaceRestoreResult, WorkspaceSnapshotBatch, WorkspaceSnapshotEntry, WorkspaceSnapshotPort } from '../../shared/workspaceSnapshot';
import { cachedDirectPublicApi } from './publicApis';
import { expandTilde, resolveWorkspacePath, type PathPolicyFs } from '../../tools/impl/pathPolicy';
import { cliFetch, hostMatchesNoProxy, isPrivateHost, parseProxy } from '../../shared/cliFetch';
import { extractFileText, decodeTextBytes, looksBinary, MAX_SEARCH_FILE_BYTES } from './fileText';
import { expandEnvTokens } from '../../channels/rasterize/chromeCandidates';
import { ProbeGuardError, diagnoseNetwork, renderProbeReport, renderProbeReportForHuman } from '../../shared/node/netProbe';
import { formatNetworkPostureLine, networkPosture } from '../../shared/network/posture';
import { TypeDiagnosticsService, formatTypeDiagnostics } from './typeDiagnostics';

import type { DownloadController, DownloadProgress } from '../../shared/downloadHub';
import type { NodeToolContext } from './toolContext';
import { artifactRelativeSegments, AppIntelToolName, NodeToolConfig } from './shared';
import { nodePathPolicyFs, detectRuntimeVersions, detectNetworkSummary, detectReachability, detectLocalTimeLine, detectLocaleEncoding, detectIpGeoLine, hasSymlinkComponent, createAbortController } from './runtime';
import { handleReadFile, handleWriteFile, handleEditFile, handleSearchFiles, handleFindFiles, handleListFiles, handleCreateDirectory, handleCreateDocument, handleDiffFiles, handleGlobFiles, handleReplaceFiles } from './fileTools';
import { invalidateFileReadCache } from './fileReadCache';
import { handleExecuteCommand, handleTaskList, handleTaskKill, handleSwitchPackageSource } from './commandTools';
import { handleResearcherWeb, handleResearcherDocs, handleCodeSearcher, handleCodeSearcherFallback, runSearchTool, handleWebFetch, handleWebPublicApi, handleWebScrape } from './webTools';
import { handleDownloadFile, downloadChain, getRangeBuffer, downloadChunked } from './downloadTools';
export * from './shared';
export { detectRuntimeVersions, extendedProbePath, detectNetworkSummary, detectLocalTimeLine } from './runtime';
export { readResponseText, stripHtml, extractReadableText } from './webFormat';

export class NodeToolAdapter implements ToolAdapter, NodeToolContext {
  workspace: string;
  /** 原始 config.workspace 是否非空（CLI 裸会话没带工作区）。pathResolve 会
   * 把空串吞成进程 cwd，而 create_document 的相对路径在无工作区时必须落
   * ~/Downloads 而不是 cwd（刀 9 判例），所以这个布尔要在解析前记下。 */
  workspaceGiven: boolean;
  /** create_document 的 ~/Downloads 锚与 `~` 展开所用的主目录；可注入让测试
   * 不碰真实 Downloads（与 expandTilde 的注入式 home 同一约定）。 */
  homeDir: string;
  commandTimeout: number;
  maxFileSize: number;
  maxSnapshotBytes: number;
  location: string;
  private readonly llmBudgetLine: string | undefined;
  private readonly cacheQualityKeys: { provider: string; model: string } | undefined;
  readonly summarizeForExtract: SummarizeForExtract | undefined;
  private sessionId: string;
  private latestWriteBatch: WorkspaceSnapshotBatch | null = null;
  private snapshotSequence = 0;
  /** 本会话成功读过的绝对路径——write_file 读前门的凭据（2026-11-22）。 */
  readPaths = new Set<string>();
  /** 会话级换源（switch_package_source）注入的环境变量：只随本会话后续命令
   *  生效，不落盘，进程退出即消失。 */
  sessionSourceEnv: Record<string, string> = {};
  /** 写后即时诊断（2026-12-01）：tsserver 按工作区常驻，编辑后直接拿增量
   *  诊断，模型不必再跑一遍 typecheck 才知道改坏了什么。 */
  typeDiagnostics: TypeDiagnosticsService;

  /** 给质量门禁用：工作区级真实类型诊断（tsserver/pyright/go vet/cargo check）。
   *  门禁传的是相对工作区的子项目路径（如 `my-app`），这里必须先对 workspace
   *  解析成绝对路径：GUI 宿主进程的 cwd 不是工作区，直接用相对路径会诊断错目录。 */
  async diagnoseProject(projectDir: string): Promise<import('../../shared/tsDiagnostics').TsDiagnostic[]> {
    try {
      const result = await this.typeDiagnostics.diagnoseProject(pathResolve(this.workspace, projectDir));
      return result.diagnostics.map((d) => ({
        file: d.file,
        line: d.line,
        column: d.column,
        code: d.code,
        message: d.message,
        severity: d.severity === 'error' || d.severity === 'warning' ? d.severity : 'warning',
      }));
    } catch {
      return [];
    }
  }

  private tools: ToolDefinition[] = [
    ...BUILT_IN_TOOL_DEFS,
    ...(desktopAppToolkitEnabled() ? DESKTOP_APP_TOOL_DEFS : []),
  ];

  constructor(config: NodeToolConfig) {
    this.workspaceGiven = config.workspace.trim().length > 0;
    this.workspace = pathResolve(config.workspace);
    this.homeDir = config.homeDir || homedir();
    this.sessionId = config.sessionId ?? '';
    this.commandTimeout = config.commandTimeout ?? 30000;
    this.maxFileSize = config.maxFileSize ?? 64 * 1024 * 1024; // 64MB — matches the Rust read_file cap
    this.maxSnapshotBytes = config.maxSnapshotBytes ?? 8 * 1024 * 1024;
    this.location = (config.location ?? '').trim();
    this.llmBudgetLine = config.llmBudgetLine;
    this.cacheQualityKeys = config.cacheQualityKeys;
    this.summarizeForExtract = config.summarizeForExtract;
    this.typeDiagnostics = new TypeDiagnosticsService(this.workspace);
  }

  getTools(): ToolDefinition[] {
    return this.tools.filter((tool) => isPublicToolName(tool.name) && !isHiddenToolName(tool.name));
  }

  getMetadata(toolName: string): { sideEffects?: boolean; isWrite?: boolean } | undefined {
    return TOOL_METADATA[toolName];
  }

  getSnapshotPort(): WorkspaceSnapshotPort {
    return {
      getLatestWriteBatch: () => this.latestWriteBatch,
      undoLastWriteBatch: () => this.undoLastWriteBatch(),
    };
  }

  /**
   * 支级 overlay 的原始读口（B-P3a-2b 前置）：账本要的是文件字节，不是
   * read_file 给模型的带行号/头部切片。二进制、目录、超限都诚实拒绝——
   * 拼一份「差不多」的基线会让三路合并把别人的改动判成 clean。
   */
  async readBranchFile(pathArg: string, maxBytes: number): Promise<BranchRawRead> {
    let path: string;
    try {
      path = await this.resolve(pathArg);
    } catch (err) {
      return { ok: false, reason: 'unreadable', error: err instanceof Error ? err.message : String(err) };
    }
    if (!existsSync(path)) return { ok: false, reason: 'missing', error: `File not found: ${pathArg}` };

    let meta: ReturnType<typeof statSync>;
    try {
      meta = statSync(path);
    } catch (err) {
      return { ok: false, reason: 'unreadable', error: err instanceof Error ? err.message : String(err) };
    }
    if (meta.isDirectory()) return { ok: false, reason: 'unreadable', error: `'${pathArg}' is a directory` };
    if (meta.size > maxBytes) {
      return { ok: false, reason: 'too-large', error: `'${pathArg}' is ${meta.size} bytes, over the ${maxBytes}-byte branch overlay limit` };
    }

    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    if (looksBinary(bytes)) {
      return { ok: false, reason: 'unreadable', error: `'${pathArg}' is a binary file; the branch overlay holds text only` };
    }
    return { ok: true, content: decodeTextBytes(bytes) };
  }

  // ── 支级合并的落盘端口（B-P3a-3）────────────────────────────────────
  // 契约在 shared/branchMergeCommit.ts：同目录临时文件 + rename，失败清理
  // 临时文件。绝不直接覆盖——写到一半进程死掉会留下半份文件。

  /** 主树此刻的内容；null = 不存在（create 的前像、回滚的删除依据）。 */
  async readCurrent(pathArg: string): Promise<string | null> {
    const path = await this.resolve(pathArg);
    try {
      return await readFile(path, 'utf8');
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return null;
      throw err;
    }
  }

  async atomicWrite(pathArg: string, content: string): Promise<void> {
    const path = await this.resolve(pathArg);
    const dir = dirname(path);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.${basename(path)}.pure-merge-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`);
    try {
      await writeFile(tmp, content, 'utf8');
      await rename(tmp, path);
      invalidateFileReadCache(path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** 删除（create 的回滚）；文件已不存在视为幂等成功。 */
  async atomicRemove(pathArg: string): Promise<void> {
    const path = await this.resolve(pathArg);
    await rm(path, { force: true });
    invalidateFileReadCache(path);
  }

  async execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    const start = Date.now();
    // 非法/被截断的参数必须在执行前拒绝：safeParseArgs 的 {} 兜底会让
    // write_file 把空参数写成 undefined 文件并回报成功。
    const parsed = parseToolArgsStrict(toolCall.function.arguments);
    if (parsed.error) {
      return { id: toolCall.id, toolName: toolCall.function.name, error: parsed.error, success: false, duration: Date.now() - start };
    }
    const args = parsed.args;

    try {
      switch (toolCall.function.name) {
        case 'read_file': return await handleReadFile(this, args, start);
        case 'write_file': return await handleWriteFile(this, args, start);
        case 'edit_file': return await handleEditFile(this, args, start);
        case 'search_files': return await handleSearchFiles(this, args, start);
        case 'find_files': return await handleFindFiles(this, args, start);
        case 'list_files': return await handleListFiles(this, args, start);
        case 'execute_command': return await handleExecuteCommand(this, args, signal, start);
        case 'task_list': return await handleTaskList(this, start);
        case 'task_kill': return await handleTaskKill(this, args, start);
        case 'create_directory': return await handleCreateDirectory(this, args, start);
        case 'create_document': return await handleCreateDocument(this, args, start);
        case 'diff_files': return await handleDiffFiles(this, args, signal, start);
        case 'researcher_web': return await handleResearcherWeb(this, args, signal, start);
        case 'researcher_docs': return await handleResearcherDocs(this, args, signal, start);
        case 'code_searcher': return await handleCodeSearcher(this, args, signal, start);
        case 'web_search': {
          // Tier-2 fast path: structured intents (weather/geocode/news/wiki/IP/
          // FX/stock/GitHub) are answered from curated no-key public APIs
          // instead of search backends; only general queries fall through to
          // a real search. researcher_web calls handleWebSearch directly, so
          // this fast path never hijacks research queries.
          const direct = await cachedDirectPublicApi(String(args.query ?? ''));
          if (direct.outcome) {
            return {
              id: `tool_${Date.now()}`,
              toolName: 'web_search',
              result: `${direct.cached ? '[cached] ' : ''}[${direct.outcome.source}] ${direct.outcome.text}`,
              success: true,
              duration: Date.now() - start,
            };
          }
          return await runSearchTool(this,
            String(args.query ?? ''),
            Math.min(typeof args.maxResults === 'number' ? args.maxResults : 10, 20),
            'web_search',
            start,
          );
        }
        case 'web_fetch': return await handleWebFetch(this, args, signal, start);
        case 'download_file': return await handleDownloadFile(this, args, signal, start, toolCall.id);
        case 'web_public_api': return await handleWebPublicApi(this, args, start);
        case 'web_scrape': return await handleWebScrape(this, args, signal, start);
        case 'glob_files': return await handleGlobFiles(this, args, start);
        case 'replace_files': return await handleReplaceFiles(this, args, start);
        case 'git_diff':
        case 'git_log':
        case 'git_status':
        case 'git_commit':
        case 'git_branch': return await this.handleGitTool(toolCall.function.name as GitToolName, args, signal, start);
        case 'browser':
        case 'screenshot': return await this.handleBrowserTool(toolCall.function.name as 'browser' | 'screenshot', args, toolCall.id, start);
        case 'app_probe':
        case 'binary_query':
        case 'desktop_ui_map':
        case 'app_runtime_probe':
        case 'app_copy':
        case 'app_verify':
        case 'app_rollback': return await this.handleAppIntelTool(toolCall.function.name as AppIntelToolName, args, toolCall.id, signal, start);
        case 'sys_info': return await this.handleSysInfo(start);
        case 'diagnose_network': return await this.handleDiagnoseNetwork(args, start);
        case 'switch_package_source': return await handleSwitchPackageSource(this, args, start);
        default:
          return this.fail(toolCall, start, `Unknown tool "${toolCall.function.name}". If it is a deferred built-in or MCP tool, call discover_tools with "${toolCall.function.name}" (or its keywords) and retry — do not invent tool names.`);
      }
    } catch (err: any) {
      return this.fail(toolCall, start, err?.message ?? String(err));
    }
  }

  okResult(toolName: string, result: string, start: number): ToolResult {
    return {
      id: `tool_${Date.now()}`,
      toolName,
      result,
      success: true,
      duration: Date.now() - start,
    };
  }

  // ── 网络诊断 / 换源 ──
  // 两者都默认「只读」：诊断不改任何东西，换源默认 session 档（不落盘），
  // file 档必须由模型同时传 confirm:true 与 dry_run:false 才放行。

  private async handleDiagnoseNetwork(args: Record<string, unknown>, start: number): Promise<ToolResult> {
    const target = String(args.target ?? '').trim();
    if (!target) {
      return this.fail(null, start, 'diagnose_network: target must not be empty — pass the URL or domain that is failing.', 'diagnose_network');
    }
    const asStrings = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.map(String).filter(Boolean) : undefined;
    try {
      const report = await diagnoseNetwork(target, {
        ...(asStrings(args.allowlist) ? { allowlist: asStrings(args.allowlist) } : {}),
        ...(asStrings(args.denylist) ? { denylist: asStrings(args.denylist) } : {}),
        ...(typeof args.port === 'number' ? { port: args.port } : {}),
        // DNS/DoH 与 HTTP 走同一条出口路由（含用户配的代理），但 TCP/TLS 是裸
        // 套接字拨号、**不经过代理**。如实声明，否则「必须走代理才通」的网络里
        // 会得到「tcp-timeout → 改用代理」的结论，而代理本来就已经配好了。
        exitPathNote: 'TCP/TLS 为直连拨号（不经应用代理）；DNS/DoH 与 HTTP 走应用出口路由（含代理）',
        deps: { fetchImpl: ((input: any, init?: RequestInit) => cliFetch(String(input), init ?? {})) as unknown as typeof fetch },
      });
      const baseText = args.humanReadable
        ? renderProbeReportForHuman(report)
        : renderProbeReport(report);
      // 末尾附一行实测现状（与 GUI 同一格式化器同一口径）：本次探测是这一跳
      // 的读数，这一行是学习表/账本里的历史读数，两者互补而不互相覆盖。CLI
      // 侧没有集中的代理配置字段（走 cliFetch 的环境代理），所以代理面如实
      // unknown，不假装读过。
      const text = `${baseText}\n${formatNetworkPostureLine(networkPosture(target, {}, Date.now(), directLatencyEmaOf))}`;
      // 不可达不是「工具坏了」：用 success:true + 结构化结论返回，让模型读到
      // 归因而不是把它当成需要重试的执行错误。
      return this.okResult('diagnose_network', text, start);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ProbeGuardError || /拒绝|不在允许名单/.test(msg)) {
        return this.fail(null, start, `diagnose_network: ${msg}`, 'diagnose_network');
      }
      return this.fail(null, start, `diagnose_network failed: ${msg}`, 'diagnose_network');
    }
  }

  /** The five git tools share the single-source implementation; this adapter
   * contributes the runtime primitive only (W3/D1=A). */
  private async handleGitTool(name: GitToolName, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
    const outcome = await runGitTool(name, args, this, { signal, timeoutMs: this.commandTimeout });
    if (outcome.ok) {
      return { id: `tool_${Date.now()}`, toolName: name, result: outcome.output, success: true, duration: Date.now() - start };
    }
    return this.fail(null, start, outcome.output, name);
  }

  /** ToolRuntime primitive: run an argv array directly — no shell, so quoting
   * never enters the picture. Generalized from the old git spawn skeleton;
   * timeout and user-abort both resolve with exit code 124 + a note on
   * stderr (mirroring execute_command's Rust-side timeout shape). Public:
   * the adapter itself satisfies ToolRuntime, which implementations pass as
   * `this`. */
  async runArgv(argv: string[], options: ArgvRunOptions = {}): Promise<ArgvRunResult> {
    const timeoutMs = options.timeoutMs ?? this.commandTimeout;
    const abort = createAbortController(options.signal, timeoutMs);
    try {
      const proc = Bun.spawn(argv, {
        cwd: options.cwd ?? this.workspace,
        stdout: 'pipe',
        stderr: 'pipe',
        signal: abort.signal,
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;
      return { exitCode: proc.exitCode ?? -1, stdout, stderr };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { exitCode: 124, stdout: '', stderr: `Command timed out after ${timeoutMs}ms` };
      }
      throw err;
    } finally {
      abort.cleanup();
    }
  }

  /** ToolRuntime primitive: existence probe the CLI host can do directly. */
  async resolveExecutable(candidates: string[]): Promise<string | null> {
    for (const raw of candidates) {
      if (!raw) continue;
      // %LOCALAPPDATA% 这类用户级安装点：宿主能读环境变量，WebView 不能。
      const candidate = expandEnvTokens(raw);
      if (candidate.includes('/') || candidate.includes('\\')) {
        if (existsSync(candidate)) return candidate;
      } else {
        // Windows 的 Bun.which 不保证套 PATHEXT，带不上 .exe 就再试一次。
        const found = Bun.which(candidate)
          ?? (candidate.includes('.') ? null : Bun.which(`${candidate}.exe`));
        if (found) return found;
      }
    }
    return null;
  }

  /** ToolRuntime primitive: spawn a throwaway-profile headless Chrome and
   * parse the DevTools port off its stderr (same bare-CDP pattern as the
   * channel rasterizer — no puppeteer). The background task reaps the
   * process and removes the profile after Chrome exits (Browser.close or a
   * crash). */
  async launchHeadlessChrome(chromePath: string, args: string[]): Promise<ChromeLaunch | null> {
    const profileDir = mkdtempSync(join(tmpdir(), 'pure-browser-'));
    const proc = Bun.spawn([chromePath, ...args, `--user-data-dir=${profileDir}`], { stdout: 'ignore', stderr: 'pipe' });
    const port = await readDevToolsPort(proc, 30_000);
    if (!port) {
      try { proc.kill(); } catch { /* already gone */ }
      try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* best effort */ }
      return null;
    }
    void (async () => {
      await proc.exited;
      try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* best effort */ }
    })();
    return { port, pid: proc.pid };
  }

  /** ToolRuntime primitive: artifacts persist under ~/.pure/cache/<kind>/ on
   * both hosts (same tree the generated-image cache uses). */
  async writeArtifact(kind: ArtifactKind, basename: string, bytes: Uint8Array): Promise<string> {
    const segments = artifactRelativeSegments(kind, basename);
    if (segments.length === 0) {
      throw new Error(kind === 'appmap' ? 'writeArtifact(appmap): basename must not be empty' : 'writeArtifact: basename must not be empty');
    }
    if (kind === 'appmap') {
      // AppMap 目录在 ~/.pure/appmap/ 下；basename 允许 `<slug>/manifest.json` 这类相对嵌套。
      const root = join(homedir(), '.pure', 'appmap');
      const path = join(root, ...segments);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
      return path;
    }
    const dir = join(homedir(), '.pure', 'cache', kind === 'screenshot' ? 'screenshots' : kind);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, segments[0]!);
    writeFileSync(path, bytes);
    return path;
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
      return this.fail(null, start, err instanceof Error ? err.message : 'browser tool failed', name);
    }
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
      return this.fail(null, start, err instanceof Error ? err.message : 'app intel tool failed', name);
    }
  }

  private async handleSysInfo(start: number): Promise<ToolResult> {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || process.env.TZ || 'unknown';
    const lang = Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || process.env.LC_ALL || process.env.LC_CTYPE || 'unknown';
    const encoding = detectLocaleEncoding(lang);
    // time/os 行与 Rust sys_info 同形（detect_current_time / detect_os_version
    // 是权威侧，2026-11-08 分叉盘点刀 ⑥ 对齐）：时间 "YYYY-MM-DD HH:MM:SS TZ"
    // （此前 toString 的长英文格式与 GUI 同屏两个形状）；macOS 走 sw_vers 出
    // "macOS <ver> (<arch>)"，Linux/其余保持 uname/平台行。
    const time = detectLocalTimeLine(new Date(), tz);
    let osVersion = `${process.platform} ${process.arch}`;
    try {
      if (process.platform === 'darwin') {
        const swVers = Bun.spawnSync({ cmd: ['sw_vers', '-productVersion'], stdout: 'pipe', stderr: 'pipe' });
        if (swVers.exitCode === 0) osVersion = `macOS ${new TextDecoder().decode(swVers.stdout).trim()} (${process.arch})`;
      } else {
        const uname = Bun.spawnSync({ cmd: ['uname', '-srm'], stdout: 'pipe', stderr: 'pipe' });
        if (uname.exitCode === 0) osVersion = new TextDecoder().decode(uname.stdout).trim();
      }
    } catch {}
    // Mirrors the Rust sys_info output shape (timezone/language/time/os
    // aligned under the same 10-char label column) plus the user-configured
    // location when present (CLI: PURE_LOCATION / PURE_CITY env var), the
    // installed runtimes (node / bun / python3 / rustc / git --version), and
    // the network environment (system proxy / env proxy / VPN / reachability).
    const location = this.location
      ? `${this.location} (user-set)`
      : 'not set';
    const runtimes = detectRuntimeVersions().join('  ');
    const network = `${detectNetworkSummary()}; reach: ${await detectReachability()}`;
    const ipLine = await detectIpGeoLine();

    const cacheLine = this.cacheQualityKeys
      ? cacheQualityLiveLine(this.cacheQualityKeys.provider, this.cacheQualityKeys.model)
      : undefined;
    return {
      id: `tool_${Date.now()}`,
      toolName: 'sys_info',
      result: `timezone:  ${tz}\nlanguage:  ${lang}\nencoding:  ${encoding}\nip:        ${ipLine}\ntime:      ${time}\nos:        ${osVersion}\nlocation:  ${location}\nruntimes:  ${runtimes}\nnetwork:   ${network}${this.llmBudgetLine ? `\n\n${this.llmBudgetLine}` : ''}${cacheLine ? `\n${cacheLine}` : ''}`,
      success: true,
      duration: Date.now() - start,
    };
  }

  async captureWriteBatch(toolName: string, paths: string[]): Promise<WorkspaceSnapshotBatch> {
    this.latestWriteBatch = null;
    const entries: WorkspaceSnapshotEntry[] = [];
    for (const path of [...new Set(paths)]) {
      if (hasSymlinkComponent(this.workspace, path)) {
        throw new Error(`Snapshot refuses symlink path: ${path}`);
      }
      const full = await this.resolve(path);
      if (!existsSync(full)) {
        entries.push({ path, existed: false, kind: 'file' });
        continue;
      }
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        entries.push({ path, existed: true, kind: 'directory' });
      } else {
        // 快照是脚手架不是闸门（2026-11-17）：旧实现超预算直接 throw 把整次
        // 写入拒掉——append 到大日志 / 大数据文件被撤销快照的预算硬拦，是
        // 「写入中断」类。降级为跳过该文件的快照（写入照做，结果自带
        // 「未提供撤销快照」注记）。判断用 stat.size，不再为算预算整份读盘。
        if (stat.size > this.maxSnapshotBytes) {
          entries.push({ path, existed: true, kind: 'file' });
          continue;
        }
        const content = await Bun.file(full).text();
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
      const full = await this.resolve(entry.path);
      if (existsSync(full) && !lstatSync(full).isDirectory()) {
        entry.afterContent = await Bun.file(full).text();
        if (new TextEncoder().encode(entry.afterContent).byteLength > this.maxSnapshotBytes) continue;
        if (!entry.existed || entry.afterContent !== entry.content) finished.push(entry);
      } else if (!entry.existed && existsSync(full)) {
        finished.push(entry);
      }
    }
    batch.entries = finished;
    if (finished.length > 0) this.latestWriteBatch = batch;
    return finished.length > 0;
  }

  async tryFinishWriteBatch(batch: WorkspaceSnapshotBatch, changedPaths: string[]): Promise<boolean> {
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
      if (hasSymlinkComponent(this.workspace, entry.path)) {
        conflicts.push(entry.path);
        continue;
      }
      let full: string;
      try { full = await this.resolve(entry.path); } catch { conflicts.push(entry.path); continue; }
      const exists = existsSync(full);
      const currentIsDirectory = exists && lstatSync(full).isDirectory();
      if (!entry.existed) {
        if (!exists) continue;
        if ((entry.kind === 'directory') !== currentIsDirectory) {
          conflicts.push(entry.path);
          continue;
        }
        if (entry.kind === 'directory') {
          try { await rm(full, { recursive: false }); invalidateFileReadCache(full); removedPaths.push(entry.path); }
          catch { conflicts.push(entry.path); }
          continue;
        }
        if (entry.afterContent !== undefined && (await Bun.file(full).text()) !== entry.afterContent) {
          conflicts.push(entry.path);
          continue;
        }
        try { await rm(full); invalidateFileReadCache(full); removedPaths.push(entry.path); } catch { conflicts.push(entry.path); }
        continue;
      }
      if (entry.kind === 'directory') {
        if (!exists || !currentIsDirectory) {
          conflicts.push(entry.path);
          continue;
        }
        await mkdir(full, { recursive: true });
        restoredPaths.push(entry.path);
        continue;
      }
      // 防御守卫：无旧内容的文件条目（快照降级产物）不可「恢复」——写空串
      // 等于毁文件。如实报冲突。
      if (entry.content === undefined) {
        conflicts.push(entry.path);
        continue;
      }
      if (!exists || currentIsDirectory) {
        conflicts.push(entry.path);
        continue;
      }
      if (entry.afterContent !== undefined && (await Bun.file(full).text()) !== entry.afterContent) {
        conflicts.push(entry.path);
        continue;
      }
      await mkdir(dirname(full), { recursive: true });
      await Bun.write(full, entry.content ?? '');
      invalidateFileReadCache(full);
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

  // ── Helpers ──

  // 拆出的 download/web 处理器经由这些转发方法回到实例：测试与本会话仍可覆盖
  // downloadChain / getRangeBuffer 这类 seam（P4-1 拆分前它们本来就是实例方法）。
  downloadChain(
    url: string,
    outPath: string,
    opts: { connections: number; resume: boolean; controller: DownloadController; emit: (p: Partial<DownloadProgress>) => void; filename: string; proxy?: string },
  ): Promise<{ ok: boolean; size?: number; via?: string; error?: string; expected?: number }> {
    return downloadChain(this, url, outPath, opts);
  }

  getRangeBuffer(url: string, start: number, end: number, signal?: AbortSignal, proxy?: string): Promise<Buffer> {
    return getRangeBuffer(this, url, start, end, signal, proxy);
  }

  downloadChunked(
    url: string,
    outPath: string,
    total: number,
    connections: number,
    controller: DownloadController,
    emit: (p: Partial<DownloadProgress>) => void,
    filename: string,
    proxy?: string,
  ): Promise<number> {
    return downloadChunked(this, url, outPath, total, connections, controller, emit, filename, proxy);
  }

  handleCodeSearcherFallback(
    query: string,
    searchDir: string,
    scope: string,
    args: Record<string, unknown>,
    start: number,
  ): Promise<ToolResult> {
    return handleCodeSearcherFallback(this, query, searchDir, scope, args, start);
  }

  // 路径解析链上移 impl/pathPolicy（P2-5 第三子刀）：本适配器只注 node:fs
  // 原语；词法归一/`..` 越根拒绝/workspace 空校验/trim 语义与 GUI 侧 Rust
  // path_policy 由行为锁（pathPolicyFixtures.json）钉住。
  resolve(filePath: string): Promise<string> {
    return resolveWorkspacePath(this.workspace, filePath, nodePathPolicyFs, this.homeDir);
  }

  fail(toolCall: ToolCall | null, start: number, error: string, fallbackToolName?: string): ToolResult {
    return {
      id: `tool_${Date.now()}`,
      toolName: toolCall?.function?.name ?? fallbackToolName ?? 'unknown',
      error,
      success: false,
      duration: Date.now() - start,
    };
  }
}
// ── 代理 / 内网识别 ──
// 实现住在 src/shared/cliFetch.ts（此前这里与 fetchFallback.ts 各有一份，两份
// 都在用，SOCKS 文案已经漂移）。这里只做 re-export：调用点（下载链的 node:http
// 路径、搜索后端、结构化 API）都从这一个入口拿，语义不可能再分叉。
export {
  cliFetch,
  cliProxyFor,
  hostMatchesNoProxy,
  isPrivateHost,
  parseProxy,
  resolveEnvProxy,
  type CliProxyRoute,
} from '../../shared/cliFetch';


// expandTilde 已上移 impl/pathPolicy（P2-5 第三子刀，与 Rust expand_tilde_with
// 同构互为镜像、行为锁 pathPolicyFixtures.json 两侧同源消费）。旧导入经
// re-export 保持兼容；默认 home 仍是真实 homedir（Windows 只设 USERPROFILE，
// node:os homedir 已处理）。
export { expandTilde };
