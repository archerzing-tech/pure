// src/cliHarness.ts
// Harness construction for the CLI — split out of src/cli.ts (audit ①). Owns the
// cross-session memory store (WASM-wrapped FSMemoryStore), the tool registry
// (+ MCP + subagent wiring), the state store, and the createHarness() factory
// that assembles the runnable Harness for one-shot / REPL sessions. Depends on
// cliConfig + cliAdapter + the shared default-harness factory — never on the
// run-loop module (acyclic graph).
import { Harness } from './harness/Harness';
import { createDefaultHarnessConfig } from './coding-agent/defaultHarnessConfig';
import { NodeToolAdapter } from './adapter/node/NodeToolAdapter';
import { FSStore } from './adapter/storage/FSStore';
import { SQLiteStore } from './adapter/storage/SQLiteStore';
import { ToolRegistry, Tags, BUILT_IN_TOOLS, setCustomPresentationCardsLoader } from './coding-agent/ToolRegistry';
import { BranchWorktreeManager } from './coding-agent/branchWorktree';
import type { GitRunner } from './shared/worktreeBinding';
import type { ToolRuntime } from './tools/runtime';
import { MCPClient } from './harness/mcp/MCPClient';
import { CliCapabilityToolAdapter, withConnectTimeout } from './harness/cliCapabilityTools';
import { DYNAMIC_CAPABILITY_TOOL_DEFS } from './shared/dynamicCapabilityTools';
import { compileExternalTools, createExternalToolsCommandExecutor, type ExternalToolExec } from './harness/externalTools';
import { QUARANTINE_MARKER_FILE } from './harness/toolQuarantine';
import type { TaggedTool } from './coding-agent/types';
import { HOME, loadConfig, saveConfig, type PureConfig } from './cliConfig';
import { createCliErrorLogSink } from './cliErrorLog';
import { BUILT_IN_SUBAGENTS, CODING_AGENT_ROLES, SubagentOrchestrator, type SubagentProgress } from './coding-agent/SubagentOrchestrator';
import { SteerBus } from './coding-agent/steerBus';
import { DelegationControlPlane } from './coding-agent/delegationControl';
import { FoldInLedger } from './coding-agent/foldInLedger';
import { RoundClosePlane } from './coding-agent/roundClosePlane';
import { InterjectOrchestrator } from './coding-agent/interjectOrchestrator';
import { DynamicInsertionCoordinator } from './coding-agent/DynamicInsertionCoordinator';
import { steerFrameText } from './shared/insertionMessaging';
import { commandReuseSessionIfEnabled } from './shared/commandReuseLedger';
import { steerDeliversTo } from './shared/steerTargeting';
import { branchPathKey, type BranchRawFilePort } from './shared/branchOverlayPort';
import { asBranchMergeCommitPort } from './shared/branchMergeCommit';
import { compileExternalSubagents, isExternalSubagentManifest } from './harness/externalSubagents';
import { compilePersonaOverlays } from './harness/personaOverlays';
import { loadOverlayText, overlayGuardPaths, parseOverlayGuardMeta } from './harness/overlayGuard';
import { conventionsForPaths, workspaceRelativePath } from './shared/conventions';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile as readFileContent } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { PermissionManager } from './coding-agent/PermissionManager';
import { createCliPermissionHandler, createCliHookGate } from './cli_permission';
import type { PermissionMode, PermissionRequestHandler } from './coding-agent/types';
import type { Verifier } from './coding-agent/Verifier';
import { FSMemoryStore } from './adapter/memory/FSMemoryStore';
import { scanToolCorrections } from './adapter/memory/toolCorrections';
import { createEmbeddingMemoryStore } from './shared/memoryFactory';
import { harvestUserPreferences } from './shared/memory';
import { distillSkill, pickDistillSource } from './shared/skillDistill';
import { writeAutoSkillDir } from './cliSkillStore';
import { promptBudgetForProvider, promptBudgetLiveLine, supportsLightAuxCall } from './shared/providers';
import { buildExtractPrompt, type SummarizeForExtract } from './shared/webExtract';
import { promptAssembler, type PromptSkill } from './shared/PromptAssembler';
import { renderBranchLedger } from './shared/branchLedger';
import { loadAppSkills } from './cliRepl';
import { promptObservability } from './shared/promptObservability';
import { FilePromptObservationStore } from './shared/FilePromptObservationStore';
import { failureHistoryFromMemories } from './engine/FailurePolicy';
import { cyan, dim, green, red, yellow } from './termcolors';
import type { MCPServerConfig } from './adapter/mcp/MCPTransport';
import type { IStateStore, IMemoryStore, LLMAdapter, ToolAdapter, ToolDefinition, EngineLlmPhase } from './shared/types';
import { phaseModelOverrides, reflectModelFor } from './shared/phaseModels';
import { createAdapter } from './cliAdapter';
import { DEFAULT_BUDGET, evolutionCfg, PURE_DIR } from './cliConfig';
import { loadUserHooks } from './shared/userHooks';
import { createGatedUserHookRunner, createNodeUserHookRunner } from './shared/userHookRunner';
import { evolutionOptedIn } from './shared/evolutionSwitch';
import { loadHookApprovals } from './shared/userHookApprovals';
import { takeBuildParallelNudge } from './shared/parallelNudge';
import type { CliArgs } from './cliConfig';

// E0.1 — mirror finished prompt/run observations to ~/.pure/observations/cli.jsonl.
// The singleton previously only fed the in-process ring buffer (no durable
// record); the sink is best-effort and never breaks a run.
promptObservability.setSink(new FilePromptObservationStore(`${PURE_DIR}/observations/cli.jsonl`));

// 阶段 13.3 — persona overlays for the CLI host: node:fs does the IO, the
// shared compiler validates (same split as the GUI's Tauri invoke). Pure
// function of the filesystem + role set; a broken file warns, never throws.
export function loadCliPersonaOverlays(externalDefs: { name: string }[]): Map<string, string> {
  const dir = process.env.PURE_PERSONAS_DIR
    ?? join(process.env.HOME ?? process.env.USERPROFILE ?? '.', '.pure', 'personas');
  // 护栏路径的基准是 pure home（overlayGuardPaths 给 pure-home 相对路径）——
  // 直接 join 到 dir（已是 personas 目录）会双层错位、永不读到 meta，回退
  // 过滤整体失效。这个错法真实发生过，测试锁在 cliPersonaOverlays.test.ts。
  const guardBase = dirname(dir);
  let sources: { file: string; text: string }[] = [];
  try {
    sources = readdirSync(dir).filter((f) => f.endsWith('.overlay.md')).sort().map((file) => {
      // P1-2 回退护栏 — 装载侧过滤：meta.revertedAt ⇒ 回 .bak 前版或 base；
      // 手写文件无 meta 照装（与 GUI 装载同一份决策 loadOverlayText）。
      const role = file.replace(/\.overlay\.md$/, '');
      const paths = overlayGuardPaths(role);
      const meta = parseOverlayGuardMeta(readFileOrNull(join(guardBase, paths.meta)));
      const text = loadOverlayText(meta, readFileSync(join(dir, file), 'utf8'), readFileOrNull(join(guardBase, paths.bak)));
      return { file, text: text ?? '' };
    }).filter((s) => s.text !== '');
  } catch {
    return new Map();
  }
  const knownRoles = [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES, ...externalDefs].map((d) => d.name);
  const { overlays, errors } = compilePersonaOverlays(sources, knownRoles);
  for (const line of errors) {
    process.stderr.write(`  ${yellow('[persona-overlays]')} ${dim(line)}\n`);
  }
  return overlays;
}

function readFileOrNull(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

// ── 阶段 13.4 CLI 半边 — external script tools ──
// ~/.pure/tools/<name>/TOOL.json 与 GUI 同路装载：node:fs 做 IO，共享编译器
// compileExternalTools 校验（与 loadCliPersonaOverlays / Rust list_external_tools
// 同一款拆分）。此前只有 GUI（Tauri invoke）装载，CLI 完全不载——同一份
// manifest 两端能力面不一致。无目录/空目录安静跳过；单个坏 manifest 降级为
// 告警行，不拖垮整批（编译器既有容错）。PURE_TOOLS_DIR env 覆盖目录（Rust
// 扫描同款，测试用）。
export interface CliExternalTools {
  tools: TaggedTool[];
  /** name → exec 模板（编译器只出 TaggedTool，模板从这里随行）。 */
  execs: Map<string, ExternalToolExec>;
}

export function loadCliExternalTools(evolutionEnabled = false): CliExternalTools {
  const empty: CliExternalTools = { tools: [], execs: new Map() };
  // P3-3：进化层 opt-in，默认不装载外部工具；宿主显式传 true（配置
  // skills.evolution=true 或 PURE_EVOLUTION_ENABLED=1）才加载。
  if (!evolutionEnabled) return empty;
  const dir = process.env.PURE_TOOLS_DIR
    ?? join(process.env.HOME ?? process.env.USERPROFILE ?? '.', '.pure', 'tools');
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return empty; // 无目录安静跳过
  }
  const sources: { file: string; text: string }[] = [];
  for (const name of names) {
    // 停用门（13.4）：QUARANTINED.json 标 quarantined:true 的工具两端同停——
    // 停用是盘上事实，不读它等于 CLI 把 GUI 已停的工具偷偷装回来。读不到/
    // 坏标记一律当没停用（Rust 侧同款：标记坏了不该让工具永久死掉）。
    try {
      const marker = JSON.parse(readFileSync(join(dir, name, QUARANTINE_MARKER_FILE), 'utf8')) as { quarantined?: unknown };
      if (marker?.quarantined === true) continue;
    } catch { /* 没有标记 = 没停用 */ }
    try {
      sources.push({ file: `${name}/TOOL.json`, text: readFileSync(join(dir, name, 'TOOL.json'), 'utf8') });
    } catch { /* 无 TOOL.json 的目录不是工具 */ }
  }
  const { tools, errors } = compileExternalTools(sources, (toolName) => names.includes(toolName));
  for (const line of errors) {
    process.stderr.write(`  ${yellow('[external-tools]')} ${dim(line)}\n`);
  }
  // exec 模板从原始 manifest 提取（与 GUI 的 loadGuiExternalTools 同源拆法）：
  // 编译器已验证每个名字，这里只挑装载成功的那份；rawParams 随行。
  const execs = new Map<string, ExternalToolExec>();
  for (const source of sources) {
    try {
      const m = JSON.parse(source.text) as { name?: string; exec?: string; timeoutMs?: number; rawParams?: string[] };
      if (m.name && m.exec && tools.some((t) => t.name === m.name)) {
        execs.set(m.name, {
          name: m.name,
          exec: m.exec,
          timeoutMs: Math.min(600_000, Math.max(5_000, Math.floor(m.timeoutMs ?? 120_000))),
          ...(Array.isArray(m.rawParams) ? { rawParams: m.rawParams.filter((p): p is string => typeof p === 'string') } : {}),
        });
      }
    } catch { /* 坏 manifest 编译器已报 */ }
  }
  return { tools, execs };
}

// ── CLI cross-session memory (IMemoryStore) ──
// File-backed store under ~/.pure/memories/{projectHash}/memories.jsonl,
// replacing the old single ~/.pure/memory.json UserProfile. The Harness
// searches it at session start (PromptComposer injects the top memories into
// the system prompt) and writes a successful_pattern when a session completes.
// WASM (v2.1): the store is wrapped in WASMEmbeddingStore — the same
// transformers.js-WASM semantic retrieval the GUI uses — so recall is
// vector-similarity based instead of literal keyword matching. The WASM model
// is lazy: it only downloads (~80MB, cached after first use) on the first
// search over a NON-EMPTY corpus, and any embedder failure (offline / no
// model / WASM unavailable) falls back to keyword search, so the CLI keeps
// working exactly as before in every environment. Scripts/CI that don't want
// the first-search download can force keyword mode with PURE_MEMORY_KEYWORD=1.
// E0.4 — released single-file binaries can't load transformers.js (its static
// onnxruntime-node import can't be bundled), so the compiled build injects the
// OrtWebEmbedder (embedded ort-wasm runtime + q8 MiniLM) through the wrapper's
// embedder seam instead. Dev runs (`bun run cli`) keep the transformers.js
// path; the embedder module never loads there.
function buildInnerMemoryStore(): FSMemoryStore {
  return new FSMemoryStore(`${PURE_DIR}/memories`, '', evolutionCfg);
}

async function buildCliMemoryStore(): Promise<IMemoryStore> {
  if (process.env.PURE_MEMORY_KEYWORD) return buildInnerMemoryStore();
  if (process.env.PURE_CLI_VERSION) {
    try {
      const { createOrtWebEmbedder } = await import('./adapter/memory/OrtWebEmbedder');
      const ortEmbedder = createOrtWebEmbedder({
        onProgress: (message) => process.stderr.write(`${dim(`[memory] ${message}`)}\n`),
      });
      return createEmbeddingMemoryStore({
        store: buildInnerMemoryStore(),
        getEvolution: () => evolutionCfg,
        embed: ortEmbedder.embed,
        embedBatch: ortEmbedder.embedBatch,
      });
    } catch (err) {
      // Embedder module failed to load — fall through to the plain wrapper;
      // its transformers import will fail in a binary too and degrade to
      // keyword search (pre-E0.4 released behavior).
      process.stderr.write(`${dim(`[memory] ort embedder unavailable (${err instanceof Error ? err.message : String(err)}); keyword fallback`)}\n`);
    }
  }
  return createEmbeddingMemoryStore({
    store: buildInnerMemoryStore(),
    getEvolution: () => evolutionCfg,
  });
}

const memoryStore = await buildCliMemoryStore();

// E1.3 — startup surfacing for tool-correction suggestions. Scans ALL project
// buckets of the inner FS store (tool cautions are machine-level, not
// per-project) and prints a compact list to stderr — advisory only, piped
// one-shot output stays clean. Approval lives in the GUI settings
// (工具使用建议 card); the CLI never writes these notes by itself.
function printToolCorrectionHints(): void {
  try {
    const suggestions = scanToolCorrections(buildInnerMemoryStore().listAllEntries());
    if (suggestions.length === 0) return;
    process.stderr.write(`  ${yellow('⚠')} ${dim(`近期工具失败模式（GUI 设置页 → 工具，可采纳为长期注意）：`)}\n`);
    for (const s of suggestions.slice(0, 3)) {
      process.stderr.write(`    ${dim(`· ${s.toolName} — ${s.errorClass} ×${s.count}（近 ${s.windowDays} 天）`)}\n`);
    }
    if (suggestions.length > 3) {
      process.stderr.write(`    ${dim(`… 等 ${suggestions.length} 条`)}\n`);
    }
  } catch {
    // Suggestions are informational — a scan failure never blocks startup.
  }
}

/** Cap on a rehydrated file read: the ContextEngine truncates what enters the
 *  prompt, but there is no reason to hold a 64MB file in memory to do it. */
const REHYDRATION_READ_CAP = 20_000;

function learnFromInput(text: string, sessionId: string, projectPath: string): Promise<unknown> {
  const entries = harvestUserPreferences(text, { sessionId, projectPath });
  return Promise.all(entries.map(e => memoryStore.add(e).catch(() => '')));
}

// ── E2.2 沉淀成技能（CLI 侧编排）──
// 「把这个做法沉淀成技能」命中后：从全部项目桶挑最近的过程记忆，让模型扩写成
// SKILL.md，落 ~/.pure/skills/auto-<name>/。结果用可判别联合返回，文案归
// cliRepl（这里不打印）。
export type SkillDistillOutcome =
  | { ok: true; name: string; dir: string }
  | { ok: false; reason: 'no-source' | 'llm-failed' | 'write-failed'; detail?: string };

async function distillSkillFromMemory(llm: LLMAdapter, instruction: string): Promise<SkillDistillOutcome> {
  let source;
  try {
    source = pickDistillSource(buildInnerMemoryStore().listAllEntries());
  } catch {
    return { ok: false, reason: 'no-source' };
  }
  if (!source) return { ok: false, reason: 'no-source' };

  const skill = await distillSkill(llm, source.content, instruction);
  if (!skill) return { ok: false, reason: 'llm-failed' };

  try {
    const dir = writeAutoSkillDir(skill);
    return { ok: true, name: skill.name, dir };
  } catch (err) {
    return { ok: false, reason: 'write-failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

// ── Terminal rendering for subagent activity ──
// So the user can SEE the multi-agent delegation (which agent is working, when
// it finishes, how long it took) instead of only the final tool result line.
// Printed as indented progress lines that commit immediately (not part of the
// streaming answer).
const cliSubagentProgress: SubagentProgress = {
  onStart: (a) => {
    const task = a.inputSnippet ? ` — ${a.inputSnippet}` : '';
    process.stdout.write(`  ${cyan(`◈ ${a.agentName}`)} ${dim(`${a.agentRole}`)}${dim(task)}\n`);
  },
  onState: (a) => {
    if (a.state) process.stdout.write(`    ${dim(`↳ ${agentStateToCli(a.state)}`)}\n`);
  },
  onTool: (a) => {
    if (a.toolName) process.stdout.write(`    ${dim(`↳ 调用 ${a.toolName}`)}\n`);
  },
  onDone: (a) => {
    const ms = typeof a.durationMs === 'number' ? ` ${dim(`(${(a.durationMs / 1000).toFixed(1)}s`)}` : '';
    const tokens = typeof a.tokensUsed === 'number' ? ` · ${a.tokensUsed} tok` : '';
    const mark = a.status === 'timed_out' ? yellow('⏱ 超时') : a.success ? '✓' : red('✗');
    process.stdout.write(`  ${green(`◈ ${a.agentName}`)} ${mark}${ms}${tokens}${ms ? ')' : ''}\n`);
  },
  onError: (a) => {
    const note = a.error ? ` ${dim(`↳ ${a.error.slice(0, 80)}`)}` : '';
    process.stdout.write(`  ${red(`◈ ${a.agentName}`)} ✗${note}\n`);
  },
};

function agentStateToCli(state: string): string {
  switch (state) {
    case 'THINK': return '思考中';
    case 'ACT': return '执行中';
    case 'OBSERVE': return '观察中';
    case 'VERIFY': return '验证中';
    case 'TERMINATE': return '收尾中';
    default: return state;
  }
}

/** 引擎侧下层约定的 CLI 实现：把本批读到的文件归一成工作区相对路径，再取
 *  目录链上的 AGENTS.md/CLAUDE.md。delivered 是会话级账（引擎也拿它做跨轮
 *  去重），同一份规则只在首次读到时付费，长会话不必每轮重复买。 */
function createCliWorkspaceConventions(
  projectPath: string,
  delivered: Set<string> = new Set(),
): (paths: string[]) => Promise<{ source: string; text: string }[]> {
  return async (paths) => {
    try {
      const rel = paths
        .map((path) => workspaceRelativePath(path, projectPath))
        .filter((path) => path && !path.startsWith('..'));
      if (rel.length === 0) return [];
      return await conventionsForPaths(
        rel,
        async (source) => {
          try {
            return await readFileContent(resolve(projectPath, source), 'utf8');
          } catch {
            return null;
          }
        },
        delivered,
      );
    } catch {
      return [];
    }
  };
}

async function createTools(
  workspace: string,
  autoApprove = false,
  sessionId = '',
  mcpServers?: MCPServerConfig[],
  mcpExcludedPrefixes?: string[],
  permissionMode: PermissionMode = 'NORMAL',
  permissionHandler?: PermissionRequestHandler,
  evolutionEnabled = false,
  llmBudgetLine?: string,
  extractSummarizer?: SummarizeForExtract,
  cacheQualityKeys?: { provider: string; model: string },
): Promise<{ tools?: ToolAdapter; toolsDefs: ToolDefinition[]; mcpClient?: MCPClient }> {
  if (!workspace) return { toolsDefs: [] };

  // 绝对性判断必须平台感知：Windows 的 'C:\…' 不以 '/' 开头，老的
  // startsWith('/') 会把绝对路径当相对名拼出「cwd + C:\…」的畸形路径——
  // spawn 的 cwd 因此不存在，bun 的报错却把 ENOENT 嫁接给可执行文件
  // （oven-sh/bun#24012），2026-10-14 四轮 Windows CI 红全由它而来。
  const resolved = isAbsolute(workspace) ? workspace : `${process.cwd()}/${workspace}`;
  // Pass the user-configured location (PURE_LOCATION / PURE_CITY env var) so
  // sys_info() reports it as the location baseline, mirroring the GUI.
  const adapter = new NodeToolAdapter({
    workspace: resolved,
    sessionId,
    location: process.env.PURE_LOCATION ?? process.env.PURE_CITY,
    // 设置自愈的感知手脚（2026-11-03）：sys_info 带预算现状行，模型看得见
    // 当前窗口/输出预留才知道预算错配长什么样。值由调用点算好传入（与
    // promptAssembler 的预算同源——args 装配态），scope 必须说真话——CLI 的
    // 会话参数启动时装配一次，盘上改动新会话才生效。
    llmBudgetLine,
    // 抓取后提炼层（shared/webExtract 编排）：CLI 侧此前未接，工具
    // description 的 auto-condensed 承诺在 CLI 上不兑现（虚假承诺）。
    summarizeForExtract: extractSummarizer,
    // 缓存质量行取数键（2026-11-05 感知手脚）：键在装配时给，行文案 sys_info
    // 时现算——滑动窗口随会话跑动变化，装配态快照会失真。
    cacheQualityKeys,
  });

  // P1-8: wire PermissionManager + write confirmation into the CLI direct
  // path. The engine executes tools through ctx.tools; wrapping the adapter
  // in a ToolRegistry puts every call behind the same permission gate the GUI
  // uses (read auto-approve / write + command confirm / session cache).
  // toolsDefs are the composite adapter's own (the CLI-available built-ins
  // plus the five dynamic capability tools) so the LLM never sees
  // registry-only git_* tools it cannot actually call.
  // `autoApprove` (driven by --auto-approve) flips that gate to fully open:
  // every tool call is allowed without prompting. Useful for piped / scripted
  // invocations where no human is at the keyboard to answer y/n/a.
  const mcpDefs: ToolDefinition[] = [];
  let mcpClient: MCPClient | undefined;
  // 动态能力工具（skill 搜索/安装、MCP 搜索/连接/自定义注册）的 CLI 宿主：
  // 连接与持久化闭包在这里（才有 MCPClient、registry 与共享 config.json 的
  // 装配语境），registry 的 delegate 换成组合适配器后五个动态名被它拦下
  // 执行，其余工具照旧走 NodeToolAdapter。GUI 在 TauriToolAdapter 内联实现
  // 同一组工具——两侧的 registry 注册（下方循环）与权限门同构。
  let registry: ToolRegistry;
  const capAdapter = new CliCapabilityToolAdapter(adapter, {
    connectMcp: async (server, signal) => {
      let client = mcpClient;
      if (!client) {
        client = new MCPClient({
          servers: [],
          sessionId,
          excludedPrefixes: mcpExcludedPrefixes,
          onToolDiscovered: (tool) => registry.register(tool),
        });
        registerActiveMcpClient(client);
        registry.setMCPExecutor(client);
        mcpClient = client;
      }
      await withConnectTimeout(client.connectServer(server), `MCP ${server.name} connection`);
      // 持久化进共享 config.json（GUI Settings → MCP 写同一份数据），下次
      // 启动 connectAll 自动重连。
      const current = loadConfig() ?? ({} as PureConfig);
      const servers = [...(current.mcpServers ?? [])];
      const existing = servers.findIndex((item) => item.name === server.name);
      if (existing >= 0) servers[existing] = server;
      else servers.push(server);
      saveConfig({ ...current, mcpServers: servers });
      return { tools: client.getTools(), persisted: true };
    },
  });
  registry = new ToolRegistry(capAdapter);
  // 错误台账（shared/errorLog.ts）：CLI 有 node:fs，直写同一份 JSONL。
  registry.setErrorLogSink(createCliErrorLogSink());
  // 刀 3：自定义表现形式卡的盘上加载经注入口进来（ToolRegistry 不能静态
  // import cliConfig——它同时活在 GUI 浏览器 bundle 里）。
  setCustomPresentationCardsLoader(() => loadConfig()?.presentationCards);
  // 通道来源默认 PLAN（只读）并由 gateway 注入审批 handler；CLI 保持 NORMAL +
  // 终端 y/n/a。同一接口，两个表面，PermissionManager 本身零改动。
  registry.setPermissionManager(new PermissionManager(permissionMode, permissionHandler ?? createCliPermissionHandler(autoApprove, { authorizeVerificationCommands: true })));

  // MCP servers: GUI-written ~/.pure/config.json `mcpServers` plus repeatable
  // --mcp-server flags. Tools are registered into the same registry as the
  // built-ins (permission-gated like the GUI) and routed to the MCPClient.
  // Prefix exclusions (mcpExcludedPrefixes) keep third-party tool lists from
  // crowding out the built-in selection.
  if (mcpServers && mcpServers.length > 0) {
    mcpClient = new MCPClient({
      servers: mcpServers,
      sessionId,
      excludedPrefixes: mcpExcludedPrefixes,
      onToolDiscovered: (tool) => registry.register(tool),
    });
    registerActiveMcpClient(mcpClient);
    registry.setMCPExecutor(mcpClient);
    await mcpClient.connectAll();
    // Register tools from any server that connected (allSettled tolerates
    // individual failures, e.g. a missing uvx for the Scrapling preset).
    for (const tool of mcpClient.getTaggedTools()) registry.register(tool);
    mcpDefs.push(...mcpClient.getTools());
  }

  // 动态能力五工具注册进 registry：known 才能过 registry.execute 的查找，
  // tags 决定权限门（连接/注册会启动第三方进程或连远程服务，与 GUI 同为
  // DESTRUCTIVE/high 弹确认）。
  for (const tool of DYNAMIC_CAPABILITY_TOOL_DEFS) {
    // configure_channel 与 MCP 连接同档：改盘上凭据配置（探活后落盘），
    // 用户确认后才执行。
    const risky = tool.name === 'connect_mcp_server' || tool.name === 'register_mcp_server' || tool.name === 'configure_channel';
    registry.register({
      ...tool,
      tags: risky ? [Tags.DESTRUCTIVE] : [Tags.READ],
      riskLevel: risky ? 'high' : 'low',
      serverName: 'pure-capabilities',
    });
  }

  // 阶段 13.4 CLI 半边 — 外部脚本工具与 GUI 同路装载（MCP 同款通路）：
  // 编译 → 注册进 registry（与 GUI 同款内建同名拒收，register 否则会静默
  // 顶掉内建）→ 绑执行器（翻译成 execute_command 打 registry 的 delegate）。
  // 模型可见性走 registry.getTools() 的 EXTERNAL 开口，createHarness 末尾
  // 重算 toolsDefs 时自然带上，这里不用另拼清单。
  const external = loadCliExternalTools(evolutionEnabled);
  if (external.tools.length > 0) {
    const builtinToolNames = new Set(BUILT_IN_TOOLS.map((t) => t.name));
    for (const tool of external.tools) {
      if (builtinToolNames.has(tool.name)) {
        process.stderr.write(`  ${yellow('[external-tools]')} ${dim(`"${tool.name}" collides with a built-in — skipped`)}\n`);
        continue;
      }
      registry.register(tool);
    }
    if (external.execs.size > 0) {
      registry.setExternalToolsExecutor(
        createExternalToolsCommandExecutor(external.execs, registry.getDelegate()),
        external.execs.keys(),
      );
    }
  }

  return { tools: registry, toolsDefs: [...capAdapter.getTools(), ...mcpDefs], mcpClient };
}

// ── Storage factory ──

function createStore(args: CliArgs): IStateStore | undefined {
  if (args.stateDb) return new SQLiteStore(args.stateDb);
  return new FSStore();
}

// ── Harness factory ──

// 通道宿主（gateway）经由这里复用同一份 createHarness 装配。全是可选覆盖：
// 不传时行为与本字段存在前逐字节一致（CLI / GUI 路径不受影响）。
export interface HarnessOverrides {
  sessionId?: string;
  /** 需要持久化 checkpoint（通道会话重启后要能续聊）。 */
  persistState?: boolean;
  permissionMode?: PermissionMode;
  permissionHandler?: PermissionRequestHandler;
  evolutionEnabled?: boolean;
  workspaceAvailable?: boolean;
  /** 直接指定验证器。 */
  verifier?: Verifier;
  /** 按最终 LLM adapter 构造验证器（通道档要 GUI 那档的 LLM 复核）。 */
  verifierFactory?: (llm: LLMAdapter) => Verifier;
  /** 本轮装配已随请求文本并入 system prompt 的下层约定源。引擎侧按真读到
   *  文件注入时据此跳过：同一份规则一轮只付一次。不接 = 不去重。 */
  conventionsPreloaded?: () => string[];
}

/** createHarness 的返回形状（S2 起 steerBus = 转向队列入队口）。 */
export interface CliHarness {
  harness: import('./harness/Harness').Harness;
  tools: ToolAdapter | undefined;
  toolsDefs: import('./shared/types').ToolDefinition[];
  store: IStateStore | undefined;
  sessionId: string;
  projectPath: string;
  mcpClient: MCPClient | undefined;
  steerBus: SteerBus;
  /** S2 第五刀 — 控制面三件（起飞闸/折入账/收尾派发序），远程通道宿主的
   *  入队与读数口（入队面还空着，见构造处注释）。 */
  delegationControl: DelegationControlPlane;
  /** 折入账暴露口。注意：roundClose.foldSettle 目前是空桩（见构造处注释）——
   *  未来通道宿主往 folds 折入并调 dispatch 前，先把桩换成真缝，否则折入
   *  残差静默不派。 */
  folds: FoldInLedger;
  roundClose: RoundClosePlane;
  /** S2 第六刀 — 插话分类编排暴露口（见构造处注释：休眠，插话输入路未接）。 */
  interjectOrchestrator: InterjectOrchestrator;
  /** 子代理编排器只读面（B3.1/B3.5）：分支事实账本与「本会话是否派过支」。 */
  subagentOrchestrator?: SubagentOrchestrator;
}

async function createHarness(args: CliArgs, overrides: HarnessOverrides = {}): Promise<CliHarness> {
  const { adapter } = createAdapter(args);
  // P0-3 — 进化总开关与项目域在 createTools 之前算好：编排器（子代理记忆
  // 注入）与 Harness（父侧）用同一份，与 GUI 的 chat.ts 装配同构。
  // P3-3：进化层默认关闭（opt-in）；显式 overrides 优先，其次读
  // config.skills.evolution（GUI 同源）或 PURE_EVOLUTION_ENABLED=1；
  // PURE_EVOLUTION_DISABLED=1 仍强制关闭。
  const evolutionEnabled = overrides.evolutionEnabled
    ?? evolutionOptedIn((() => { try { return loadConfig()?.skills?.evolution; } catch { return undefined; } })());
  // Project-scoped memory: resolved workspace (same as createTools uses).
  // 显式声明无工作区（通道 workspace:null）时不能用 process.cwd() 兜底：
  // 否则通道闲聊会读写 gateway 启动目录那个项目的记忆桶，跨项目串台。
  const projectPath = args.workspace
    ? (isAbsolute(args.workspace) ? args.workspace : `${process.cwd()}/${args.workspace}`)
    : (overrides.workspaceAvailable === false ? '' : process.cwd());
  // 9.2 — per-phase model routing (experimental): each phase naming a
  // different model rebuilds through createAdapter ({ ...args, model }), so
  // endpoint overrides, prompt budgets and provider quirks resolve exactly
  // like the main adapter. The main call above already validated the key, so
  // the phase rebuilds cannot hit the missing-key exit again.
  const phaseOverrides = phaseModelOverrides(args.phaseModels, args.model);
  const phaseAdapters = new Map<EngineLlmPhase, LLMAdapter>();
  for (const [phase, model] of Object.entries(phaseOverrides) as [EngineLlmPhase, string][]) {
    phaseAdapters.set(phase, createAdapter({ ...args, model }).adapter);
  }
  const llmFor = phaseAdapters.size > 0
    ? (phase: EngineLlmPhase) => phaseAdapters.get(phase)
    : undefined;
  if (llmFor) {
    const routed = Object.entries(phaseOverrides).map(([phase, model]) => `${phase}→${model}`).join(', ');
    process.stderr.write(`  ${dim('[phase-routing]')} ${dim(routed)}\n`);
  }
  const sessionId = overrides.sessionId ?? (args.resume || `session_${Date.now()}`);
  // S2 第一刀 — 转向队列同接：CLI/通道宿主从此拥有与 GUI 同一份投递/消费
  // 语义（SteerBus）。今天入队面还空着（CLI 没有插话输入路），行为与省略
  // takeSteerMessages 逐字节一致；随返回值暴露 bus，是远程遥控（手机经通道
  // 插话）的入队口。
  const steerBus = new SteerBus();
  // S2 第五刀 — 控制面同接（比照 steerBus 先例）：CLI 从此拥有与 GUI 同一份
  // 起飞闸/折入账/收尾派发序的实现。今天插话输入路仍空着（cliRepl 没有中途
  // 插话），FoldInLedger/RoundClosePlane 以中性读数构造并随返回值暴露——
  // 远程遥控（通道宿主）的入队口；dispatch 在 CLI 尚无调用方（回合收尾钩子
  // 未接），接通时再把读数换成真账。真正的引擎缝先接实：起飞闸
  // gateDelegations（委派批次出生时按区分词拦下取消/停支挂号）。
  const delegationControl = new DelegationControlPlane();
  const folds = new FoldInLedger();
  const roundClose = new RoundClosePlane({
    activityCount: () => 0,
    isStreaming: () => false,
    autoContinuePending: () => false,
    steerSettleRound: () => steerBus.settleRound(),
    delegationSettleRound: () => delegationControl.settleRound(),
    foldSettle: () => [],
    resumeFallback: () => delegationControl.settleResumesFallback(),
    settleReceipts: () => {},
    supersedeAutoContinue: () => {},
    reenter: () => {},
    narrateHandoff: () => {},
    timer: (fn, ms) => setTimeout(fn, ms),
  });
  // S2 第六刀 — 插话编排同接（比照 steerBus/roundClose 先例）：CLI 从此拥有
  // 与 GUI 同一份五分类裁决序/序列化链/思考窗寄存器的实现。今天插话输入路仍
  // 空着：宿主读数全部中性（流态恒 false、分支视图恒空、无 abort 把手），
  // 动作缝里 delegation/roundClose/steerRunningTurn（进 steerBus）是真缝，
  // send/abort/DOM 投影（ack/回显/收执）休眠——判定 LLM 未接（decideLlm 恒
  // null 时 decide 走字面安全网，休眠下不会被调用）。远程通道宿主接插话输入
  // 时，把这些缝换成真账即可；GUI 的 chat.ts 装配是权威参照。
  const interjectOrchestrator = new InterjectOrchestrator({
    decider: new DynamicInsertionCoordinator(),
    delegation: delegationControl,
    isStreaming: () => false,
    isAborted: () => false,
    decideSignal: () => undefined,
    decideLlm: () => null,
    insertionContext: () => '（当前任务）',
    hasDelegationInFlight: () => false,
    runningBranches: () => [],
    stoppedBranches: () => [],
    coveringCandidates: () => [],
    // 缺口②机械排除同接（缺口②剔除候选面/执行缝）：CLI 委派账休眠（在飞
    // 恒空 ⇒ 已结算面恒空、无产出可剔），与 atAggregationWindow 同一休眠语义。
    settledBranches: () => [],
    stripSettledBranchOutput: () => false,
    registerStrippedBranch: () => {},
    branchLabel: (name) => name,
    // 整理窗读数（GUI 权威参照）：CLI 插话输入路休眠中（流态恒 false），
    // 恒 false 即休眠语义；输入路接通时换成通道宿主的真读数。
    atAggregationWindow: () => false,
    // 续跑预检同接（第 2 期第三刀）：store 在下方才建（const store），缝延
    // 迟求值没问题；CLI 的 checkpoint 走 FSStore 落盘，重启后 probe 仍命中。
    probeResume: (name, args) => SubagentOrchestrator.probeResumeCheckpoint(store, sessionId, name, args),
    // 嘴/手分开（2026-10-28 并线/另线改版）：CLI 插话输入路休眠（流态恒
    // false），THINK 流读数恒 false、重入把手 no-op 即休眠语义；输入路接通
    // 时换成通道宿主的真读数（GUI 的 chat.ts 装配是权威参照）。
    isThinkingStreamActive: () => false,
    abortReenter: () => {},
    // send 缝休眠：cliRepl 没有单条消息入口（引擎整回合跑），插话输入路接通
    // 时把这里换成通道宿主的真发送缝；空函数保证休眠期零副作用。
    send: () => {},
    abort: () => {},
    stopBranchByCallId: () => null,
    steerRunningTurn: (text, images, ack, target, cancel) => steerBus.enqueue({ message: { role: 'user', content: steerFrameText(text, cancel), images }, target, displayText: text, images }),
    queueInterjectTask: (text, images, displayText, priority) => roundClose.queueTask({ text, images, displayText, ts: Date.now(), priority }),
    foldInScopeAddition: () => {},
    answerMidrunQuestion: async () => {},
    askMidrunClarification: async () => {},
    deferTimedInsert: () => false,
    createAck: () => null,
    settleAck: () => {},
    discardAckRow: () => {},
    echoUser: () => {},
    logDecision: () => {},
  });
  const createdTools = await createTools(
    args.workspace,
    args.autoApprove,
    sessionId,
    args.mcpServers,
    args.mcpExcludedPrefixes,
    overrides.permissionMode,
    overrides.permissionHandler,
    evolutionEnabled,
    // 预算现状行与 631/747 的 promptAssembler 同源（args 装配态），scope=
    // next session 说真话：CLI 盘上改动新会话才生效。
    promptBudgetLiveLine(args.customProviders, args.provider, args.model, args.providerOverrides, 'next session', args.capabilityProbes),
    // 提炼回调复用主 adapter（GUI 版特意造 disableThinking 实例；CLI 的
    // createAdapter 错误分支是 process.exit 不能在提炼工厂里复用——提炼是
    // 增强，慢/失败都被编排兜住：45s 硬上限防拖死，空要点回退原文）。
    // mock 会话不给回调：mock 回复包上「已提炼」头等于毒化上下文。
    args.provider === 'mock'
      ? undefined
      : (url, text, signal) => adapter.complete([{ role: 'user', content: buildExtractPrompt(url, text) }], [], signal).then((res) => res.content),
    // 端点缓存质量行取数键：provider/model 与预算行同源（args 装配态）。
    args.provider === 'mock' ? undefined : { provider: args.provider, model: args.model },
  );
  const tools = createdTools.tools;
  let toolsDefs = createdTools.toolsDefs;
  // 分支控制工具（stop_branch）的清单追加面：编排器在下面有注册表的分支里
  // 才创建，先给空实现占位（无编排器 = 无在飞支 = 工具不可见，语义一致）。
  let branchControlDefs: () => ToolDefinition[] = () => [];
  const store = (args.resume || overrides.persistState) ? createStore(args) : undefined;

  // Default Harness plumbing (ContextEngine + rule-based verifier + default
  // hooks + default failure policy) shared with the GUI's CodingAgent — one
  // factory, no drift between the two entrypoints. Declared BEFORE the
  // subagent orchestrator so both the harness AND the subagents reuse the same
  // escalating failure policy.
  const plumbing = createDefaultHarnessConfig({
    llm: adapter,
    promptBudget: promptBudgetForProvider(args.customProviders, args.provider, args.model, args.providerOverrides, args.capabilityProbes),
    toolsProvider: () => tools?.getTools() ?? toolsDefs,
    cacheWindowKey: sessionId,
    // E1.2 — preload the cross-session failure history from error_pattern
    // memories so already-seen traps escalate the failure ladder immediately.
    // 必须带 projectPath：FSMemoryStore 缺省会读 defaultProject('')，既读不到
    // 当前项目，语义也和 GUI（缺省全项目）不一致。
    failureHistory: failureHistoryFromMemories(memoryStore.list({ type: 'error_pattern', activeOnly: true, projectPath })),
    // 9.1 — L3 rehydration: after a compaction drops messages, re-read the
    // files this session most recently wrote so the model resumes against the
    // real on-disk contents instead of a summary's memory of them. The CLI has
    // no plan/todo surface, so only the file half is wired.
    rehydration: {
      readFile: async (path: string) => {
        try {
          const text = await readFileContent(resolve(projectPath, path), 'utf8');
          return text.length > REHYDRATION_READ_CAP ? text.slice(0, REHYDRATION_READ_CAP) : text;
        } catch {
          return undefined;
        }
      },
    },
  });

  // P2-3：recall_history 调同一引擎的已驱逐历史/摘要只读归档。
  if (tools instanceof ToolRegistry) {
    tools.setHistoryRecall({
      recall: (query, options) => plumbing.contextEngine.recallEvictedHistory(query, options),
    });
  }

  // 起飞闸的角色集：与下面注册进 orchestrator/tools 的子代理名单同源（gate
  // 只按角色名认委派批次）。子代理面关着时恒空 = gate 恒放行。
  const cliSubagentNames = new Set<string>();
  // 后台委派端口（2026-11-18 档二）：工具面打开时头建，Harness 与编排器
  // 共享同一份在飞账；工具面关着 = 无端口（委派本来也不存在）。
  let subagentOrchestrator: SubagentOrchestrator | undefined;
  if (tools && tools instanceof ToolRegistry) {
    // Full delegation surface, mirroring the GUI: both the built-in reviewers
    // and the coding roles (task_planner / code_editor / researcher /
    // ui_designer / deep_thinker / bash_executor), so the CLI can satisfy the
    // multi_agent protocol instead of only being able to review/audit.
    // 阶段 13.2 — declarative roles from ~/.pure/subagents/*.json join the
    // surface too (compile once at startup; a broken file warns and is skipped).
    const externalRoles = (() => {
      const dir = process.env.PURE_SUBAGENTS_DIR
        ?? join(process.env.HOME ?? process.env.USERPROFILE ?? '.', '.pure', 'subagents');
      let sources: { file: string; text: string }[] = [];
      try {
        // 旁挂账（`<role>.trial.json`）不是 manifest。它没有 `name` 字段，喂给
        // compileExternalSubagents 会每次启动都吐一行假告警，还把这个角色算两次。
        // Rust 侧的扫描早就排除了它；这份 node:fs 扫描是第三份，得跟上。
        sources = readdirSync(dir)
          .filter(isExternalSubagentManifest)
          .sort()
          .map((file) => ({ file, text: readFileSync(join(dir, file), 'utf8') }));
      } catch {
        return { defs: [], errors: [] as string[] };
      }
      const reserved = [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES].map((d) => d.name);
      return compileExternalSubagents(sources, reserved);
    })();
    for (const line of externalRoles.errors) {
      process.stderr.write(`  ${yellow('[external-subagents]')} ${dim(line)}\n`);
    }
    // B-P3a-3：合并需要原子写端口（临时文件 + rename）。Node 适配器已实现；
    // 探不到就不 spread，merge_branch 诚实拒绝。
    const branchCommitPort = process.env.PURE_BRANCH_OVERLAY === '1'
      ? asBranchMergeCommitPort(tools.getDelegate())
      : undefined;
    // B-P3b-1 支级 worktree：git 走 delegate 的 argv 原语（不经 shell），
    // 工作树里的工具面是一份绑定到那个目录的 NodeToolAdapter。只有开了支级
    // 写账（PURE_BRANCH_OVERLAY=1）的会话才给 isolate 面——与 overlay 同一
    // 个实验开关，不让默认路径多出行为变化。
    const branchWorktree = process.env.PURE_BRANCH_OVERLAY === '1'
      ? new BranchWorktreeManager({
          git: (async (gitArgs: string[], cwd: string) => {
            const runtime = tools.getDelegate() as unknown as ToolRuntime;
            const result = await runtime.runArgv(['git', ...gitArgs], { cwd });
            if (result.exitCode !== 0) {
              throw new Error(result.stderr.trim() || result.stdout.trim() || `git exited with ${result.exitCode}`);
            }
            return result.stdout;
          }) as GitRunner,
          pureHome: join(HOME, '.pure'),
          workspace: projectPath,
          sessionId,
          toolsFor: (workspace) => new NodeToolAdapter({ workspace, sessionId: `${sessionId}-branch` }),
        })
      : undefined;
    const orchestrator = new SubagentOrchestrator({
      llm: adapter,
      parentTools: tools,
      parentToolsDefsProvider: () => tools.getTools(),
      defaultBudget: DEFAULT_BUDGET,
      // Subagent resume (CLI has a stateStore) + bounded budget + live progress
      // so the terminal shows which subagent is working.
      parentSessionId: sessionId,
      stateStore: store,
      progress: cliSubagentProgress,
      // Same escalating retry policy as the CLI parent harness.
      failurePolicy: plumbing.failurePolicy,
      // 阶段 13.3 — persona overlays (~/.pure/personas/*.overlay.md) merge into
      // the matching role's system prompt at spawn time.
      personaOverlays: loadCliPersonaOverlays(externalRoles.defs),
      // P0-3 两柱焊点 — 子代理记忆注入：同一份 CLI 记忆库 + 工作区项目域 +
      // 进化总开关（函数顶算好，与 Harness 那份同源零漂移）。
      memory: memoryStore,
      memoryProjectPath: projectPath,
      evolutionEnabled,
      // Skill 索引进子 agent（2026-11-12）：与 assembleCliPrompt 的 skills
      // 同源（hub 收窄四字段 + CLI app skills，path 恒携带），spawn 时实时
      // 解析，buildSkills 单一出典。
      skillsProvider: (): PromptSkill[] => [
        ...(loadConfig()?.hubSkills ?? []).map(({ name, description, body, enabled }) => ({ name, description, body, enabled })),
        ...loadAppSkills(),
      ],
      // 后台委派（2026-11-18 档二）：CLI 与 GUI 同口径默认开；PURE_DETACHED_
      // DELEGATION=0 是终端侧的回滚面（GUI 走 config.detachDelegations）。
      detachDelegations: process.env.PURE_DETACHED_DELEGATION !== '0',
      // 支级 overlay（B-P3a-2b，实验）：打开后子 agent 的编辑落支账、不落
      // 会话树，命令仍看树。缺省关 = 写透（既有委派用例零回归）；显式回退
      // 面就是 PURE_BRANCH_OVERLAY=0。没有原始读口就不开（没基线做不了账）。
      ...(process.env.PURE_BRANCH_OVERLAY === '1'
        ? {
            branchOverlay: true,
            branchRawFile: tools.getDelegate() as unknown as BranchRawFilePort,
            branchKeyOf: (pathArg: string) => branchPathKey(projectPath, pathArg),
            ...(branchCommitPort ? { branchCommit: branchCommitPort } : {}),
            ...(branchWorktree ? { branchWorktree } : {}),
          }
        : {}),
      // B3.2：模型 steer_branch 与用户插话共用同一条队列；用户条目（有原话）
      // 优先，模型不得覆盖。CLI 没有插话输入路时这两条只会是空转。
      enqueueSteer: (target, message, source) => steerBus.enqueue({ message, target, displayText: '', source }),
      hasPendingUserSteer: (callId, branchName) => steerBus.entries().some((entry) =>
        entry.source !== 'model' && Boolean(entry.displayText) && steerDeliversTo(entry.target, { branchCallId: callId, branchName })),
      hasPendingModelSteer: (callId, branchName) => steerBus.entries().some((entry) =>
        entry.source === 'model' && steerDeliversTo(entry.target, { branchCallId: callId, branchName })),
    });
    subagentOrchestrator = orchestrator;
    for (const def of [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES, ...externalRoles.defs]) {
      orchestrator.register(def);
      tools.register(def);
      cliSubagentNames.add(def.name);
    }
    tools.setSubagentExecutor(orchestrator);
    // merge_branch 的执行面也在编排器（它持有支账）；权限闸仍由注册表先跑。
    tools.setBranchMergeControl(orchestrator);
    // Model-visible tools = public tools + subagent tools, so the parent LLM
    // can actually delegate (getTools() alone filters subagents out).
    // stop_branch 条件追加：有在飞委派支时才可见（分支控制工具）。
    branchControlDefs = () => orchestrator.branchControlToolDefs();
    toolsDefs = [
      ...tools.getResidentTools(),
      ...tools.getSubagentTools(),
      ...branchControlDefs(),
      ...tools.getActivatedDeferredTools(),
    ];
  }

  // User hooks (hooks.json): only the global layer (~/.pure) is loaded for
  // now. The workspace layer is project-provided and waits for its permission
  // gate (first-enable confirmation) before it may run anything.
  const userHooks = await loadUserHooks({ globalUserRoot: PURE_DIR });
  // 2.3: every hook — even from the trusted global layer — passes the gate on
  // first use. "Always allow" is cached per command text in
  // ~/.pure/hooks-approved.json; a session answer lasts the session only.
  // Skipped (unapproved) hooks are logged to stderr, never silent.
  const hookGate = createCliHookGate(await loadHookApprovals(PURE_DIR));
  const userHookRunner = createGatedUserHookRunner(
    createNodeUserHookRunner({ cwd: projectPath }),
    hookGate,
    (hook, event) => process.stderr.write(`  ${dim('[hooks]')} ${dim(`unapproved ${event} hook skipped: ${hook.command}`)}\n`),
  );

  // 会话级「已进转录」的约定源：宿主读盘与引擎注入共用同一份账，跨轮不
  // 重复注入（长会话同一目录被反复读也只付一次）。恢复/续跑时从已有转录
  // 回灌，避免历史里已注入的目录约定在续跑后再次写入。
  const conventionsDelivered = (() => {
    const out = new Set<string>();
    const resumed = store?.loadSession(sessionId)?.state?.messages ?? [];
    for (const m of resumed) {
      if (m.role !== 'user' || !m.internal || typeof m.content !== 'string') continue;
      const match = m.content.match(/<project_conventions\s+source="([^"]+)">/);
      if (match?.[1]) out.add(match[1]);
    }
    return out;
  })();
  const harness = new Harness({
    sessionId,
    llm: adapter,
    // 反思 LLM 只在能压住暗思考的端点上跑；不支持的端点直接走模板 lesson。
    reflection: {
      enabled: supportsLightAuxCall({
        provider: args.provider,
        model: reflectModelFor(args.phaseModels, args.model) ?? args.model,
        customProviders: args.customProviders,
        providerOverrides: args.providerOverrides,
      }),
    },
    // 下层 AGENTS.md 的引擎侧通路（2026-11-15）：模型真读了哪个文件，就把
    // 那个目录的规则带进下一轮。请求文本里的路径提示仍是提前量，两条口子
    // 共用 conventionsForPaths 一份实现。
    workspaceConventions: createCliWorkspaceConventions(projectPath, conventionsDelivered),
    conventionsPreloaded: overrides.conventionsPreloaded,
    conventionsDelivered,
    // 跨回合命令复用账（2026-12-06 第 3 步）：一个进程 = 一个会话，账随 Harness
    // 存活；灰度开关关着就是 undefined（引擎退回同回合短路）。
    commandReuse: commandReuseSessionIfEnabled(),
    llmFor,
    // 回合中途的拆分处方（体量过阈且零委派时由 shared/parallelNudge 记下，
    // 引擎在每个工具配平点拉一次；空串＝无事）。GUI 同款。
    pullTurnParallelNudge: () => takeBuildParallelNudge(),
    // 回合账在引擎里（2026-11-23 收口）：这里只回答「这次调用是不是委派」。
    isDelegationCall: (toolName) => cliSubagentNames.has(toolName),
    tools,
    toolsDefs,
    // 工具 deferred 化（框架改革三期）：discover_tools 激活的长尾/MCP 工具要
    // 在同一 run 的下一个请求就可见——清单逐请求重算（与 GUI 的 CodingAgent
    // 同款），启动时钉死的 toolsDefs 只作无注册表路径的兜底。
    toolsDefsProvider: tools instanceof ToolRegistry
      ? () => [
          ...tools.getResidentTools(),
          ...tools.getSubagentTools(),
          ...branchControlDefs(),
          ...tools.getActivatedDeferredTools(),
        ]
      : undefined,
    budget: DEFAULT_BUDGET,
    stateStore: store,
    memory: memoryStore,
    projectPath,
    workspaceAvailable: overrides.workspaceAvailable ?? true,
    promptAssembler,      promptBudget: promptBudgetForProvider(args.customProviders, args.provider, args.model, args.providerOverrides, args.capabilityProbes),
    // G-3 fix: the ContextEngine (with LLM summarization fallback) is wired in
    // so long REPL sessions don't grow without bound — the CLI's Harness never
    // had a contextEngine configured.
    contextEngine: plumbing.contextEngine,
    // P1-1 (async verification): the CLI uses the pure rule-based verifier
    // (non-empty-output check — a hard failure still triggers an in-engine
    // rewrite). The LLM re-check of the final answer is NOT run synchronously
    // here: the round-trip it added after the answer stream kept the CLI stuck
    // in "verifying…" and a failed verdict rewrote the answer just printed.
    // 通道来源没有人在旁边看输出，验证是唯一的质量闸 —— 由 overrides 换成
    // GUI 那档（含 LLM 复核），延迟换正确性（设计文档 §5.2）。
    verifier: overrides.verifier ?? overrides.verifierFactory?.(adapter) ?? plumbing.verifier,
    // Lifecycle hooks + escalating failure recovery policy.
    hooks: plumbing.hooks,
    userHooks,
    userHookRunner,
    failurePolicy: plumbing.failurePolicy,
    // P0 棘轮 + P3-3 — 进化总开关的 CLI 形态（默认关闭，opt-in）。
    // 控归因记账、后台编排、E1.1 反思器及子代理记忆注入；函数顶算好，
    // 与编排器同一份。
    evolutionEnabled,
    // S2 — 引擎在 THINK 边界拉转向队列（空队列 = 与省略时行为一致）。
          takeSteerMessages: (recipient) => steerBus.drain(recipient),
    // S2 第五刀 — 委派批次出生时过起飞闸：取消/停支挂号按区分词拦下（CLI
    // 今天无插话输入路，挂号簿恒空 = 与省略时行为一致；通道宿主经暴露的
    // delegationControl 挂号即生效）。
    gateDelegations: async (calls) => delegationControl.gate(calls, cliSubagentNames),
    // 后台委派端口（2026-11-18 档二）：与 GUI 同一形状——配平点送结果、
    // 收尾前等收齐。
    detachedBranches: subagentOrchestrator,
    // 在飞支账本（B3.1）：CLI 与 GUI 同源，引擎 HANDOVER 也看得到。
    liveBranchFacts: () => renderBranchLedger(subagentOrchestrator?.branchView() ?? []),
    // 人格轨道 刀 5 — 长会话人格漂移探针（与 GUI 的 CodingAgent 同源打开）。
    // 触发时机 / 判定口径 / 成本上界见 src/character/drift.ts。
    characterDrift: true,
  });

  return { harness, tools, toolsDefs, store, sessionId, projectPath, mcpClient: createdTools.mcpClient, steerBus, delegationControl, folds, roundClose, interjectOrchestrator, subagentOrchestrator };
}

// ── cli.ts 顶层兜底的 MCP 收口（审计批 6③）──
// runRepl / runOneShot 中途抛错时，它们各自出口的 disconnectAll 全部跳过，
// MCP stdio 子进程挂着管道成孤儿；同时 main().catch(console.error) 让失败
// 进程仍以 0 退出，脚本调用无从分辨成败。createTools 是 CLI 侧唯一创建点，
// 在这里登记当前客户端，供入口兜底统一 reap（成功路径的常规 disconnectAll
// 与本 reap 幂等互容：StdioTransport.close 置空 proc，HttpTransport 释放
// 读端，二次调用皆安全）。
let activeMcpClient: MCPClient | undefined;

export function registerActiveMcpClient(client: MCPClient | undefined): void {
  activeMcpClient = client;
}

/** 断开登记的 MCP 客户端并清登记。吞错——退出兜底路径自己不能再抛。 */
export function reapCliMcp(): void {
  try {
    activeMcpClient?.disconnectAll();
  } catch { /* best effort：收尾不再抛 */ }
  activeMcpClient = undefined;
}

export { memoryStore, learnFromInput, cliSubagentProgress, createTools, createStore, createHarness, printToolCorrectionHints, distillSkillFromMemory };
