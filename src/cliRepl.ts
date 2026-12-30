// src/cliRepl.ts
// CLI run-loop layer — split out of src/cli.ts (audit ①). Owns the interactive
// and one-shot loops (runRepl / runOneShot), the shared engine-event consumer
// (consumeTurn), the delivery gate (+ quality-repair rounds), and the banner /
// prompt-assembly / print helpers those loops need. Depends on cliConfig +
// cliAdapter + cliHarness — never on cli.ts itself (acyclic graph).
import * as readline from 'node:readline';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { StreamManager } from './harness/StreamManager';
import { CliWireframeStream } from './shared/cliDiagram';
import { takeFormValidationFeedback } from './shared/formValidationFeedback';
import { planProviderSelfHeal, recordProviderHealEvent, takeProviderHealFacts } from './shared/providerSelfHeal';
import { takeSchemaQuarantineFacts } from './shared/schemaQuarantineHeal';
import { takeCacheWindowDisclosure } from './shared/cacheWindow';
import { takeFailureStatusFacts } from './shared/failureStatus';
import { recordEndpointCacheOutcome } from './shared/endpointCacheQuality';
import { takeBuildParallelNudge } from './shared/parallelNudge';
import { WorldStateRenderer } from './shared/worldStateRender';
import type { RequestWorkflowStage } from './shared/requestWorkflow';
import { compileTurnRoute, prefetchTurnRoute } from './coding-agent/turnRoute';
import { describeTiming, type InputTiming } from './coding-agent/inputDecision';
import { currentTimeContext, formatTimeContextLine } from './shared/timeContext';
import type { IntentAssessment, TaskMode } from './coding-agent/types';
import { ToolRegistry } from './coding-agent/ToolRegistry';
import { PermissionManager } from './coding-agent/PermissionManager';
import { createCliPermissionHandler, setCliReplInputActive } from './cli_permission';
import { shutdownBrowserSession } from './tools/impl/browser';
import { isBareWorkspace } from './shared/delivery';
import { BUILT_IN_SUBAGENTS, CODING_AGENT_ROLES } from './coding-agent/SubagentOrchestrator';
import { dim, bold, red, green, yellow, cyan, purple, frameGray } from './termcolors';
import { sanitizeForTerminal } from './termwidth';
import { ThinkingCard } from './cli-thinking';
import { formatToolErrorLine, logoRowPlan, LOGO_WORDMARK_W } from './cli_toolrow';
import { buildCliCapabilities, formatPromptBudgetDiagnostic, promptAssembler, resolvePromptBudget, type PromptSkill } from './shared/PromptAssembler';
import {
  loadMergedConventionsWithDiagnostics,
  formatConventionsDiagnostics,
  syncSeededAgentsMd,
} from './shared/conventions';
import { DEFAULT_AGENTS_MD } from './shared/defaultAgentsMd';
import { buildShellContext } from './shared/shellEnv';
import { parseSkillMarkdown } from './shared/skillFiles';
import { mergeTranscriptWithTurn } from './shared/conversation';
import { formatCliIntentAssessment, resolveCliAutoApprove } from './cliIntent';
import { customProviderFor, promptBudgetForProvider, providerDef } from './shared/providers';
import { parseInputHistory, rememberInput } from './shared/inputHistory';
import { blockedHosts } from './shared/netGuard';
import { detectNetworkSummary, detectRuntimeVersions } from './adapter/node/NodeToolAdapter';
import { buildTaskContract, discoverWorkspace, formatTaskContract, workspaceProfileSummary, type TaskContract, type WorkspaceProfile } from './shared/delivery';
import { buildRepairPrompt, hasRepairableQualityFindings, qualityGateSummary, runProjectQualityGate, type ProjectQualityGateResult } from './ui/projectQualityGate';
import { describeModelNote } from './ui/modelNoteLabel';
import type { Harness } from './harness/Harness';
import type { MCPClient } from './harness/mcp/MCPClient';
import { parseMcpPromptCommand, describeMcpPrompt, MCP_PROMPT_COMMAND } from './shared/mcpPrompt';
import { estimateMessageTokens } from './shared/tokenEstimate';
import type { EngineEvent, Message, TokenUsage, ToolAdapter, ToolDefinition } from './shared/types';
import type { LLMAdapter } from './shared/types';
import type { UserTurnContext } from './shared/promptLayers';
import { formatProjectConventionsBlock, wantsHandsOnWorkflow } from './shared/promptLayers';
import { CHAT_HISTORY_BUDGET_TOKENS, ChatTaskEscalationFilter, contextBudgetForMode, filterToolsForProfile, projectHistoryForChat, resolveContextMode, type ContextMode, type ToolProfile } from './shared/contextMode';
import { renderBranchLedger, type BranchLedgerEntry } from './shared/branchLedger';
import { collectRepoMap } from './shared/repoMapSource';
import { collectVerificationEntry } from './shared/verificationEntrySource';
import { loadConfig, defaultCliAutoApprove, PURE_DIR, resolveDefaultModel } from './cliConfig';
import { runCliSleepCycle } from './evolution/cliHost';

/**
 * Input-level time semantics in the terminal: nothing durable outlives the
 * process, so the only honest way to honour "10 分钟后再跑" is to wait here. A
 * foreground REPL is exactly the thing the user is watching, and the turn's own
 * AbortController already owns "cancel this" (Ctrl-C / Stop).
 *
 * Returns false when the wait was aborted, so the caller can skip the turn
 * instead of pretending it ran. `now` is never a deferral here, and a fresh CLI
 * turn has nothing to queue behind either, so only `at` waits. */
async function waitForScheduledInput(timing: InputTiming, signal?: AbortSignal): Promise<boolean> {
  if (timing.mode !== 'at' || typeof timing.at !== 'number') return true;
  const waitMs = timing.at - Date.now();
  if (waitMs <= 0) return true;
  if (signal?.aborted) return false;
  process.stdout.write(`  ${yellow('⏳')} ${dim(`已排期：${describeTiming(timing)}执行（Ctrl-C 取消）`)}\n`);
  return await new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, waitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
import type { CliArgs } from './cliConfig';
import { createAdapter, resolveReflectAdapter } from './cliAdapter';
import { createHarness, distillSkillFromMemory, learnFromInput, printToolCorrectionHints } from './cliHarness';
import { matchSkillDistillInstruction } from './shared/skillDistill';

// CLI version for the banner + startup line. The standalone binary bakes the
// released version in at compile time via scripts/build-cli.ts (--define
// process.env.PURE_CLI_VERSION, read from package.json), so it can never drift
// from the release. Dev runs (`bun run cli`) read package.json directly; the
// final literal is only a last-resort fallback so the banner never prints empty.
function resolveCliVersion(): string {
  const injected = process.env.PURE_CLI_VERSION;
  if (injected && injected !== 'undefined') {
    return /^v/i.test(injected) ? injected : `v${injected}`;
  }
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version?: string };
    if (pkg?.version) return `v${pkg.version}`;
  } catch {
    // Compiled binary has no package.json beside it — use the fallback.
  }
  return 'v1.9.7';
}

const CLI_VERSION = resolveCliVersion();

// ── Logo ──

function renderLogo() {
  const F = frameGray;
  const RST = '\x1b[0m';
  const BOLD = '\x1b[0;1m';
  const DIM = '\x1b[0;2m';
  const PPR = '\x1b[0;1;38;5;141m';
  const PPD = '\x1b[0;38;5;141m';

  // Big block-art wordmark. Each letterform is exactly 10 cols × 6 rows.
  // Per-letter SGR mirrors the GUI wordmark weights:
  //   P/U = bold white  ·  R = dim white  ·  E = bold purple  ·  · = purple dot
  // Explicit RESET-then-apply (\x1b[0;*-m) prevents attribute state bleed across letters.
  const P = [
    ' ██████╗  ',
    ' ██╔══██╗ ',
    ' ██████╔╝ ',
    ' ██╔═══╝  ',
    ' ██║      ',
    ' ╚═╝      ',
  ];
  const U = [
    ' ██╗   ██╗',
    ' ██║   ██║',
    ' ██║   ██║',
    ' ██║   ██║',
    ' ╚██████╔╝',
    '  ╚═════╝ ',
  ];
  const Rg = [
    ' ██████╗  ',
    ' ██╔══██╗ ',
    ' ██████╔╝ ',
    ' ██╔══██╗ ',
    ' ██║  ██║ ',
    ' ╚═╝  ╚═╝ ',
  ];
  const E = [
    ' ███████╗ ',
    ' ██╔════╝ ',
    ' ██████╗  ',
    ' ██╔══╝   ',
    ' ███████╗ ',
    ' ╚══════╝ ',
  ];

  // Shrink-to-fit keeps the box within the terminal down to 44 cols (CI, ssh,
  // narrow tmux panes). Default inner (76) yields exactly 80 cols including
  // the leading 2-space indent. The wordmark below is W=45 cols wide — when
  // the box can't fit it (cols < 49) the wordmark rows are dropped for a
  // compact fallback, so no line ever overflows the border (see logoRowPlan).
  const INDENT = 2;
  const WANT_INNER = 76;
  const cols = process.stdout.columns ?? 80;
  const inner = Math.min(WANT_INNER, Math.max(40, cols - INDENT - 2));
  const border = '═'.repeat(inner);
  const blank = ' '.repeat(inner);

  // Each wordmark row: 4 letters (10 each) + 3 single-space gaps + 2 cols tail.
  // Row 5 substitutes the trailing whitespace slot with a purple · flush against E,
  // keeping every row uniform at LOGO_WORDMARK_W visible cols.
  const W = LOGO_WORDMARK_W;
  const lines: string[] = [];
  for (let i = 0; i < 6; i++) {
    const isLast = i === 5;
    lines.push(
      `${BOLD}${P[i]}${RST}`
      + ` `
      + `${BOLD}${U[i]}${RST}`
      + ` `
      + `${DIM}${Rg[i]}${RST}`
      + ` `
      + `${PPR}${E[i]}${RST}`
      + (isLast ? ` ${PPD}·${RST}` : '  '),
    );
  }

  const center = (visibleLen: number, text: string): string => {
    const left = Math.max(0, Math.floor((inner - visibleLen) / 2));
    const right = Math.max(0, inner - left - visibleLen);
    return ' '.repeat(left) + text + ' '.repeat(right);
  };

  // Plain ASCII so .length === visible column count and centering is exact.
  const tagline = '---- terminal coding agent ----';
  const ver = CLI_VERSION;

  console.log('');
  console.log(`  ${F('╔' + border + '╗')}`);
  console.log(`  ${F('║')}${blank}${F('║')}`);
  // Narrow terminals (inner < W, i.e. cols < 49): the 45-col wordmark would
  // overflow the box border (center() clamps the negative padding, leaving the
  // row wider than the frame — see logoRowPlan). Render a compact one-line
  // PURE mark instead so every row stays within the box.
  const rowPlan = logoRowPlan(inner);
  for (let i = 0; i < rowPlan.length; i++) {
    const plan = rowPlan[i];
    if (plan === true) {
      console.log(`  ${F('║')}${center(W, lines[i])}${F('║')}`);
    } else if (plan === 'mark') {
      console.log(`  ${F('║')}${center(4, `${PPR}PURE${RST}`)}${F('║')}`);
    } else {
      console.log(`  ${F('║')}${blank}${F('║')}`);
    }
  }
  console.log(`  ${F('║')}${blank}${F('║')}`);
  console.log(`  ${F('║')}${center(tagline.length, dim(tagline))}${F('║')}`);
  console.log(`  ${F('║')}${center(ver.length, dim(ver))}${F('║')}`);
  console.log(`  ${F('║')}${blank}${F('║')}`);
  console.log(`  ${F('╚' + border + '╝')}`);
  console.log('');
}

// Lightweight environment context for the CLI, mirroring the GUI's
// buildEnvironmentContext (chat.ts): only the location pre-seed lives here —
// it derives from PURE_LOCATION and holds for the whole session. Time and
// circuit-broken hosts are turn-scoped and ride buildCliEnvFacts (user-turn
// injection, 缓存地基刀A 2026-11-06) so the session prefix never carries a
// stale date or a per-session host list.
function buildEnvironmentContext(): string {
  const city = (process.env.PURE_LOCATION ?? process.env.PURE_CITY ?? '').trim();
  if (!city) {
    return `Environment: the user has NOT configured a location — when a task depends on where they are (trip planning, weather, local services), ask for it or state the assumption clearly.`;
  }
  return `Environment: user location is ${city} (PURE_LOCATION). Use ${city} as the user's home base — e.g. the departure point for trip planning, the reference for weather / local services.`;
}   // Probe installed runtime versions (node / bun / python3 / rustc / git) once per process
// and inject them into the system prompt, reusing the NodeToolAdapter probe so
// sys_info() and the prompt always report identical versions. CLI runs inside
// Bun, so the spawn is synchronous — cheap, one-time, at first prompt build.
let cachedRuntimes: string | null = null;
function buildRuntimesContext(): string {
  if (cachedRuntimes === null) cachedRuntimes = detectRuntimeVersions().join('  ');
  return `\nEnvironment runtimes (installed on this machine): ${cachedRuntimes}. Use the actual versions above when the task depends on a runtime or tool version (e.g. writing a package.json engines field, a requirements.txt, or a CI/git workflow), and assume a tool is NOT installed when it is absent from this list.`;
}

// Network environment pre-seed, mirroring the GUI: sync detection (system
// proxy / env proxy / VPN) at prompt build, cached per process — live
// reachability stays in sys_info(), which the NodeToolAdapter reports on
// demand.
let cachedNetwork: string | null = null;
function buildNetworkContext(): string {
  if (cachedNetwork === null) cachedNetwork = detectNetworkSummary();
  return `\nEnvironment network (this machine): ${cachedNetwork}. Use it to choose what will actually work: if international is blocked, prefer domestic search engines (cn.bing.com / sogou / baidu / 360) and domestic sources, and expect Google/DuckDuckGo to fail; if a system/env proxy is listed, requests route through it when proxy is enabled.`;
}

// OS/shell pre-seed mirroring the GUI: the CLI backend (NodeToolAdapter)
// executes through PowerShell on Windows and `sh -c` elsewhere, so the model
// gets the matching command syntax instead of guessing `mkdir -p` on Windows.
function buildShellContextLine(): string {
  return buildShellContext(`${process.platform} ${process.arch}`);
}

/** Scan the app skills directory (~/.pure/skills/<name>/SKILL.md) and the
 * project's .agents/skills/<name>/SKILL.md, parse each SKILL.md frontmatter,
 * and return the bodies for system-prompt injection — the same directory the
 * capability-gap protocol tells the agent to install community skills into.
 * Unreadable entries are skipped; a missing directory is an empty list. */
export function loadAppSkills(): PromptSkill[] {
  const home = process.env.HOME || os.homedir();
  const base = process.env.PURE_SKILLS_DIR?.trim() || `${home}/.pure`;
  const dirs = [`${base}/skills`, `${process.cwd()}/.agents/skills`];
  const out: PromptSkill[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      // 点开头目录是备份/临时/元数据目录（与 list_app_skills / skillHub 同规）：
      // 不参与技能索引，避免同名备份条目重复注入。
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
      const file = `${dir}/${entry.name}/SKILL.md`;
      if (!existsSync(file)) continue;
      try {
        const parsed = parseSkillMarkdown(readFileSync(file, 'utf8'));
        // path = SKILL.md 文件路径(Progressive disclosure 索引行用);CLI 恒
        // 有文件系统,path 恒携带。
        if (parsed) out.push({ name: parsed.name, body: parsed.body, description: parsed.description, path: file, enabled: true });
      } catch {
        // unreadable skill — skip, never crash the CLI
      }
    }
  }
  return out;
}

let seedSynced = false;
let conventionsWarned = false;
/** 本轮装配跟着请求文本并入 system prompt 的下层约定源。引擎按真读到的
 *  文件注入时拿它去重——两条口子撞在同一份规则上只该付一次 token。 */
let preloadedNestedSources: string[] = [];

async function assembleCliPrompt(
  mode: TaskMode,
  args: CliArgs,
  toolsDefs: ToolDefinition[],
  userText: string,
  context: UserTurnContext,
  mcpClient?: MCPClient,
  worldState?: WorldStateRenderer,
  /** 工程构建回合（流程闸门判定）——system 侧交付形态规则的闸门。 */
  buildTurn = false,
  /** 仓库地图的采集面（工具面）：缺省=地图不采集（无工作区/纯问答）。 */
  tools?: ToolAdapter,
  /** 分支事实（B3.1/B3.5）：在飞账本与「本会话是否派过支」的宿主事实。 */
  delegation?: { live: BranchLedgerEntry[]; hasDelegated: boolean },
  /** 会话键（A-P2 补）：缓存窗口披露信箱按会话隔离，多会话共进程不串话。 */
  sessionId = '',
  /** 智能上下文档位（2026-12-26）：chat 只装轻聊 prompt，不带工具/技能/环境。 */
  contextMode: ContextMode = 'work',
  /** 任务档内的工具面档位（live 只保留实时问答工具，跳过项目约定/技能）。 */
  toolProfile?: ToolProfile,
) {
  const liveTurn = contextMode !== 'chat' && toolProfile === 'live';
  if (contextMode === 'chat') {
    return promptAssembler.assemble({
      surface: 'cli',
      capabilities: '',
      contextMode: 'chat',
      toolDefinitions: [],
      modelIdentity: args.model ? { provider: args.provider, model: args.model } : undefined,
      budget: promptBudgetForProvider(args.customProviders, args.provider, args.model, args.providerOverrides, args.capabilityProbes),
    }, userText);
  }
  const userWorkspace = args.workspace && args.workspace !== 'true'
    ? args.workspace
    : (loadConfig()?.workspace || process.cwd());
  // App layer is always the baked product default (generated from
  // templates/default-agents.md). Reading <cwd>/AGENTS.md here was the double
  // identity bug: in a checkout of this repo the app default *became* this
  // repo's dev conventions, and got seeded into the user's ~/.pure/AGENTS.md.
  // Seeding runs once per process: it upgrades the user's global file toward a
  // newer default (never touching sections they edited), which is not
  // per-turn work.
  if (!seedSynced) {
    seedSynced = true;
    const seedNote = await syncSeededAgentsMd(PURE_DIR, DEFAULT_AGENTS_MD);
    if (seedNote) process.stderr.write(`${seedNote}\n`);
  }
  // 实时问答档（天气/日期等）不背仓库 AGENTS.md 约定：这轮只有联网工具，
  // 不会读写工作区；约定块可达 7k 字符，6 轮问答重发会白付约 1.5 万 token。
  const merged = liveTurn ? undefined : await loadMergedConventionsWithDiagnostics({
    appText: DEFAULT_AGENTS_MD,
    globalUserRoot: PURE_DIR,
    userSpaceRoot: userWorkspace,
    // Paths named in this request pull in the AGENTS.md of their directories
    // (monorepo). Recall-first: a false positive costs a few tokens.
    nestedFrom: userText,
  });
  const conventions = merged?.text ?? '';
  preloadedNestedSources = merged?.diagnostics.layers
    .filter((layer) => layer.name === 'nested')
    .map((layer) => layer.source) ?? [];
  // Soft-budget warnings print once per process: they are about the file the
  // user maintains, not about this turn.
  if (merged && !conventionsWarned && merged.diagnostics.warnings.length > 0) {
    conventionsWarned = true;
    for (const warning of merged.diagnostics.warnings) {
      process.stderr.write(`AGENTS.md: ${warning}\n`);
    }
  }
  // PURE_DEBUG_CONVENTIONS=1 prints which layer each section came from and
  // which sections a child layer replaced (same report as `bun run agents:show`).
  // 仓库符号地图（2026-11-21）：与 GUI 同源。只在动手类回合采集，且由
  // collectRepoMap 自判仓库规模（小仓库返回空串）。扫描走工具面，所以必须
  // 在有工作区工具时才有意义。
  const handsOnTurn = !liveTurn && Boolean(tools) && wantsHandsOnWorkflow(userText, mode);
  const [repoMap, verificationEntry] = handsOnTurn && tools
    ? await Promise.all([collectRepoMap(tools), collectVerificationEntry(tools)])
    : ['', ''];
  if (merged && process.env.PURE_DEBUG_CONVENTIONS === '1') {
    process.stderr.write(`${formatConventionsDiagnostics(merged.diagnostics)}\n`);
  }
  // Only enable the multi_agent protocol when subagent tools are actually in
  // the model-visible list (workspace mode). Plain-chat mode returns an empty
  // toolsDefs and must not be told to delegate.
  const subagentNames = new Set([...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES].map((d) => d.name));
  const hasSubagents = toolsDefs.some((t) => subagentNames.has(t.name));
  const projectConventions = liveTurn ? '' : formatProjectConventionsBlock(conventions);
  const environmentFacts = buildCliEnvironmentFacts();
  const envFacts = buildCliEnvFacts(repoMap, verificationEntry, renderBranchLedger(delegation?.live ?? []), takeCacheWindowDisclosure(sessionId), takeFailureStatusFacts(sessionId));
  // 四期 4b 分区化：REPL 传入了渲染器就走 diff（同内容回合只发指针）；
  // 一次性 -p 模式不传，保持逐字全量。惯例与静态环境独立分区，逐回合变化的
  // 时间行/事件 facts 不会把它们的 hash 一起击穿。
  const renderedEnv = worldState
    ? worldState.renderTurn({ envFacts, projectConventions, environmentFacts })
    : { envFacts, projectConventions, environmentFacts };
  return promptAssembler.assemble({
    surface: 'cli',
    capabilities: buildCliCapabilities(),
    toolDefinitions: toolsDefs,
    modelIdentity: args.model ? { provider: args.provider, model: args.model } : undefined,
    environment: buildEnvironmentContext(),
    // hub 条目显式收窄为 PromptSkill 的字段(name/description/body/enabled),
    // 不把 HubSkill 的 hash 带进装配上下文;description 是索引行的唯一内容。
    skills: liveTurn ? [] : [
      ...(loadConfig()?.hubSkills ?? []).map(({ name, description, body, enabled }) => ({ name, description, body, enabled })),
      ...loadAppSkills(),
    ],
    // MCP resources share the optional-context tier with skills; the client
    // prefetches on connect and bounds the wait, so a slow server never
    // delays the turn indefinitely.
    mcpResources: liveTurn ? undefined : mcpClient ? await mcpClient.collectResourceContext() : undefined,
    mode,
    buildTurn,
    budget: promptBudgetForProvider(args.customProviders, args.provider, args.model, args.providerOverrides, args.capabilityProbes),
    // The CLI merges subagent tools into toolsDefs when it has a workspace, so
    // delegation is possible — enable the multi_agent protocol fragment. Gated
    // on actual subagent tool presence (see hasSubagents above).
    hasSubagents: liveTurn ? false : hasSubagents,
    // B3.5：细则的在场判据是「本会话真派过支」，不再看请求措辞。
    hasDelegationActivity: liveTurn ? false : (delegation?.hasDelegated ?? false),
  }, userText, {
    ...context,
    ...renderedEnv,
  });
}

/** CLI 面的模型失效处方上下文（2026-11-05 审视补齐刀一 CLI 生产端）：与 GUI
 *  modelListForProvider 同构地组「该 provider 当前的模型清单」——自定义 provider
 *  用其模型库，内置 provider 用注册表默认库；args.model（已按 flag>env>config>
 *  defaults 兜底）作为当前模型并入。CLI 不读 GUI 侧的 providerModels 存储字段
 *  （不进 CliArgs），清单如实按 CLI 可见来源组。 */
function cliProviderHealContext(args: CliArgs): { provider: string; model: string; models: string[] } {
  const custom = customProviderFor(args.customProviders, args.provider);
  const def = providerDef(args.provider);
  const fallback = resolveDefaultModel(args.provider, args.customProviders);
  const raw = custom
    ? [...(custom.models ?? []), custom.defaultModel?.trim() || def?.defaultModel || '', args.model]
    : [...(def?.models ?? [fallback]), args.model];
  const models = [...new Set(raw.map((m) => m.trim()).filter(Boolean))];
  return { provider: args.provider, model: args.model, models };
}

/** CLI 侧静态机器环境事实（非交互模式 / runtimes / network / shell）：进程内
 *  探测一次后内容稳定，独立成 user-turn 分区走 WorldStateRenderer diff，
 *  不被每回合变化的时间行/事件 facts 拖着整段重发。 */
function buildCliEnvironmentFacts(): string {
  const parts: string[] = [];
  // 非交互能力边界先说清（2026-11-23 大屏 A/B）：stdin 不是 TTY 时，需要确认的
  // 操作（执行命令是 high risk → danger，非 TTY 永不自动批准）直接失败，交付闸
  // 的 review 也拿不到确认。这条事实过去只在第一个 ✗ 里出现，模型于是把整轮
  // 预算花在「换种方式试探权限」上（download_file 探网络、read_file 验下载物），
  // 而探测动作本身把回合烧光。开工前讲明，探测就不必发生。
  if (!process.stdin.isTTY) {
    parts.push([
      '<non_interactive_mode>',
      'This run is NON-INTERACTIVE (stdin is not a TTY) — these are facts, not obstacles:',
      '- The project\'s own verification entries (test / typecheck / build / lint / check) ARE authorized for this run: run them, pipes included (`npm test 2>&1 | tail -30`). Everything else that would need a TTY confirmation is denied — installs, writes outside the workspace, arbitrary commands — and the delivery gate\'s review step cannot confirm either.',
      '- Do NOT probe for permission with other tools (download_file/read_file/list_files): a denied call tells you nothing new, and a download that fails may save an HTML/XML error body under an image name.',
      '- Verify with the command you actually ran. Only when no verification entry exists at all: change exactly what the failing assertion or the request names — do not retune unrelated constants or restyle unrelated lines to feel safe.',
      '- Produce the files directly; list in the final answer anything that would have needed a denied command (install/build) instead of trying it twice.',
      '</non_interactive_mode>',
    ].join('\n'));
  }
  const runtimes = buildRuntimesContext().trim();
  const network = buildNetworkContext().trim();
  const shell = buildShellContextLine().trim();
  if (runtimes) parts.push(runtimes);
  if (network) parts.push(network);
  if (shell) parts.push(shell);
  return parts.join('\n\n');
}

/** P2 下沉（2026-10-27）：CLI 侧逐回合环境事实拼装，与 GUI 的 buildEnvFacts 同构；
 *  惯例与静态机器环境各自独立分区（见 assembleCliPrompt），这里只拼每回合可能
 *  变化的部分：时间基准行、熔断注、事件回流与工具面采集的账本事实。
 *  刀 6 CLI 面回流（2026-11-03）：围栏块在文本投影/线框渲染失败时 cliDiagram
 *  记了事件——每回合装配读走（读即清）注入 envFacts 区，模型看到自己上一
 *  回合哪些块没渲染出来。无事件=空串，零注入。 */
function buildCliEnvFacts(repoMap?: string, verificationEntry?: string, branchLedger?: string, cacheWindowFacts?: string, failureStatusFacts?: string): string {
  const parts: string[] = [];
  // 时间基准行常驻（刀A，2026-11-06）：每回合现算现注入，timeContext 设计
  // 意图落地；不再冻进 system 首回合前缀。
  const time = formatTimeContextLine(currentTimeContext()).trim();
  if (time) parts.push(time);
  // Capability brief (planner reads this): hosts that tripped the network
  // circuit breaker this session must not appear in any plan step that
  // depends on reaching them. 有熔断才出现。
  const blocked = blockedHosts();
  if (blocked.length) parts.push(`Known-unreachable hosts this session (circuit-broken): ${blocked.join(', ')} — do not plan or attempt downloads/fetches from them; use inline/local alternatives instead.`);
  const formFeedback = takeFormValidationFeedback();
  if (formFeedback) parts.push(formFeedback);
  // 刀一 自愈处方回流（2026-11-04）：与 GUI 面同构，模型失效中断的处方
  // 下回合送达，裁决权归模型。
  const healFacts = takeProviderHealFacts();
  if (healFacts) parts.push(healFacts);
  // schema 隔离摘除披露（2026-11-07 决策边界）：二振被摘的工具亮灯下送，
  // 模型不再对着已消失的工具空耗轮次。
  const quarantineFacts = takeSchemaQuarantineFacts();
  if (quarantineFacts) parts.push(quarantineFacts);
  // 项目验证入口（2026-11-22）：与 GUI 面同源同形；空串（无清单/探测失败）跳过。
  const verification = verificationEntry?.trim();
  if (verification) parts.push(verification);
  // 生产侧并行提醒的下一回合通道（2026-11-23，与 GUI buildEnvFacts 同款）：
  // 引擎中途拉取是主路；这里是上回合结束前没被拉走的那一条的兜底，读即清。
  const parallelNudge = takeBuildParallelNudge();
  if (parallelNudge) parts.push(parallelNudge);
  // 仓库符号地图（2026-11-21）：与 GUI 面同源同形。只有动手类回合才传进来，
  // 空串（小仓库/无工具面）直接跳过。
  const map = repoMap?.trim();
  if (map) parts.push(map);
  // 分支事实账本（2026-12 B3.1）：与 GUI 面同源同形；无在飞支时为空串。
  const branches = branchLedger?.trim();
  if (branches) parts.push(branches);
  // 缓存窗口事实（A-P3）：与 GUI buildEnvFacts 同源同形；上一发 defer 的
  // 那一行在这里到达下一回合，读即清，无推迟零注入。
  const cacheWindow = cacheWindowFacts?.trim();
  if (cacheWindow) parts.push(`CACHE WINDOW (host fact, from the previous request): ${cacheWindow}`);
  // 失败现状（2026-12 B3.6）：与 GUI buildEnvFacts 同源同形，读即清。
  const failureStatus = failureStatusFacts?.trim();
  if (failureStatus) parts.push(failureStatus);
  return parts.join('\n\n');
}

/** `/prompts` — list the prompt templates the connected MCP servers publish. */
async function printMcpPrompts(mcpClient?: MCPClient): Promise<void> {
  if (!mcpClient) {
    process.stdout.write(`  ${yellow('!')} 未配置 MCP 服务器。\n`);
    return;
  }
  const prompts = await mcpClient.listPrompts();
  if (prompts.length === 0) {
    process.stdout.write(`  ${dim('已连接的 MCP 服务器没有提供 prompt 模板。')}\n`);
    return;
  }
  process.stdout.write(`  ${dim(`MCP prompt 模板（${prompts.length}）：用 ${MCP_PROMPT_COMMAND} <key> [key=value …] 调用`)} \n`);
  for (const prompt of prompts) {
    process.stdout.write(`  ${cyan('⚡')} ${prompt.key} ${dim(describeMcpPrompt(prompt))}\n`);
    for (const arg of prompt.arguments ?? []) {
      const flag = arg.required ? '*' : '';
      process.stdout.write(`      ${dim(`${arg.name}${flag}${arg.description ? ` — ${arg.description}` : ''}`)}\n`);
    }
  }
}

// ── Task-mode integration (mirrors the GUI's yolo → plan/build switching) ──
// The Planner auto-classifies every request. Complex multi-step tasks run in an
// explicit BUILD/PLAN mode: a mode line is printed to the terminal (so the user
// sees the switch) AND a directive is injected into the system prompt so the
// model structures its work into visible, step-by-step phases.
/** Print the yolo → plan/build switch for the current request (complex only). */
function printModeSwitch(mode: TaskMode): void {
  if (mode === 'yolo') return;
  const label = mode === 'build' ? 'Build mode' : 'Plan mode';
  process.stdout.write(`  ${cyan('🧭')} ${cyan(label)} ${dim('— complex multi-step task, will execute in phases')}\n`);
}

function printWorkflowStage(stage: RequestWorkflowStage, bareWorkspace = false): void {
  if (stage === 'direct') return;
  // 空工作区没有「既有范围」要探（2026-11-23 判例）：从零搭建的首步就是写文件，
  // 「先探再决定范围」在这里是纯粹的额外一问。
  if (bareWorkspace && stage === 'probe') return;
  const message = stage === 'probe'
    ? '先做只读工作区探针，再决定具体修改范围'
    : stage === 'plan'
      ? '先形成任务专属执行计划，再按证据推进'
      : '先完成安全确认，再允许写入或破坏性操作';
  process.stdout.write(`  ${cyan('↳')} ${dim(message)}\n`);
}

function printIntentAssessment(assessment: IntentAssessment, bareWorkspace = false): void {
  process.stdout.write(formatCliIntentAssessment(assessment, { bareWorkspace }));
}

/** Apply the CLI permission stance (per-run flag + global default). 请求风险
 *  不再进来（2026-10-10）：风险轮照常自动放行，护栏在操作分级的 danger
 *  档（createCliPermissionHandler），不在每轮重建的立场上。 */
function applyCliIntentPermission(
  tools: ToolAdapter | undefined,
  args: CliArgs,
): void {
  if (!(tools instanceof ToolRegistry)) return;
  // 显式 --auto-approve 直接生效：取反后再回落到内核默认会让那个开关形同不存在
  // （2026-12-07 pty 实测：确认倾向的内核 + --auto-approve 仍逐条弹 y/n/a）。
  const autoApprove = args.autoApproveForced === true
    ? true
    : resolveCliAutoApprove(!args.autoApprove, defaultCliAutoApprove());
  tools.setPermissionManager(new PermissionManager('NORMAL', createCliPermissionHandler(autoApprove, { authorizeVerificationCommands: true })));
}

// ── Shared event consumer ──

async function consumeTurn(
  events: AsyncGenerator<EngineEvent, void, void>,
  streamMgr: StreamManager,
  heal?: { provider: string; model: string; models: string[] },
  detectChatEscalation = false,
): Promise<{ output: string; messages: Message[]; turnCount: number; ok: boolean; usage?: TokenUsage; ttftMs: number | null; escalated: boolean }> {
  // 首字时间与 GUI 同一触发（chat.ts 的 markFirstToken）：TokenDelta 或
  // ReasoningDelta 的第一次出现。两侧都是「发出去 → 第一个流字节」，差在
  // 起点：GUI 从 send() 入口起（含探针/装配），CLI 从这个消费者起（已装配完）。
  const turnStartedAt = Date.now();
  let firstTokenAt: number | undefined;
  const markFirstToken = (): void => {
    if (firstTokenAt === undefined) firstTokenAt = Date.now();
  };
  let finalOutput = '';
  let messages: Message[] = [];
  let turnCount = 1;
  let ok = true;
  let usage: TokenUsage | undefined;
  // P1-4：chat 档流式过滤升级标记；一旦命中就吞掉本轮文本，交宿主用任务档重跑。
  const escalationFilter = detectChatEscalation ? new ChatTaskEscalationFilter() : undefined;
  let escalated = false;

  // Diagram wireframe conversion: mermaid/puml fenced blocks from the model
  // stream as raw source; the converter holds open diagram fences until they
  // complete and then emits a box-drawing wireframe instead. Everything else
  // streams through unchanged (streamMgr keeps the 16ms token batching).
  const wireframe = new CliWireframeStream(chunk => streamMgr.feed({ type: 'TokenDelta', timestamp: Date.now(), payload: { content: chunk, stateId: `wf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, isToolCall: false } }));

  // ── Thinking indicator ──
  // The CLI never waits silently: a `💭 thinking…` line is printed the moment
  // the turn starts (so the user isn't staring at a frozen cursor while the
  // model reasons / the API round-trips), and reasoning deltas (DeepSeek/Qwen/
  // GLM `reasoning_content`) live-update that line in place — a dim purple
  // tail-preview that keeps scrolling as the model thinks. The first visible
  // answer token or tool call commits the line; a later reasoning phase (after
  // tool results) opens a fresh line, mirroring the GUI's per-iteration
  // thinking card. On non-TTY stdout the indicator is skipped entirely so
  // piped/scripted output stays clean.
  const tty = !!process.stdout.isTTY;
  let thinking = false;
  let thinkingCard: ThinkingCard | null = null;
  // Once the visible answer has begun streaming, never open another thinking
  // card — a stray ReasoningDelta after the answer would otherwise redraw the
  // box over the streamed answer (engine emits reasoning strictly before
  // content per iteration, so this is purely defensive).
  let answered = false;
  // Thinking renders as a FLAT CARD (see cli-thinking.ts): height-capped,
  // tail-following scroll window into the reasoning stream, content in PLAIN
  // non-highlighted text. On end it collapses to a one-line summary so the
  // transcript stays clean.
  const startThinking = () => {
    if (!tty || thinking || answered) return;
    thinking = true;
    thinkingCard = new ThinkingCard({
      write: s => process.stdout.write(s),
      columns: () => process.stdout.columns || 80,
    });
    thinkingCard.redraw();
  };
  const updateThinking = (delta: string) => {
    if (!tty || !thinking || !thinkingCard) return;
    // Sanitize on ACCUMULATION: a leaked ANSI escape / control byte from the
    // reasoning stream must never survive into later redraws.
    thinkingCard.append(sanitizeForTerminal(delta));
    thinkingCard.redraw();
  };
  const endThinking = () => {
    if (!tty || !thinking) return;
    thinking = false;
    if (thinkingCard) {
      process.stdout.write(`${dim(thinkingCard.collapse())}\n`);
      thinkingCard = null;
    }
  };

  // StateChange (e.g. [THINK → VERIFY]) is intentionally not rendered:
  // the CLI's user-facing surface is the thinking indicator + streamed output
  // + tool results, and per-phase state banners just add noise on every turn.
  startThinking();

  try {
    for await (const event of events) {
      switch (event.type) {
        case 'TokenDelta':
          markFirstToken();
          // P1-4：chat 档先过滤升级标记；命中时一个字符都不吐给终端，宿主
          // 随后用任务档重跑同一句话。
          if (escalationFilter && !event.payload.isToolCall && event.payload.content) {
            const step = escalationFilter.feed(event.payload.content);
            if (step.escalated) {
              escalated = true;
              endThinking();
              break;
            }
            if (!step.visible) break;
            endThinking();
            answered = true;
            wireframe.feed(step.visible);
            break;
          }
          // First visible answer token (or a tool call) marks the end of the
          // thinking phase — commit the indicator line, then stream normally.
          // Only a real content token (not a tool call) counts as "the answer
          // started" — tool calls are followed by more reasoning iterations.
          if (event.payload.isToolCall || event.payload.content) {
            endThinking();
            if (!event.payload.isToolCall) answered = true;
          }
          if (event.payload.content) wireframe.feed(event.payload.content);
          else streamMgr.feed(event);
          break;
        case 'ReasoningDelta':
          markFirstToken();
          if (event.payload.content) {
            // Reasoning can resume after tool results (each LLM iteration), so
            // a fresh indicator line opens whenever a new reasoning phase begins.
            startThinking();
            updateThinking(event.payload.content);
          }
          break;
        case 'ToolResult':
          endThinking();
          streamMgr.stop();
          const toolResult = event.payload.result;
          // 后台委派两态（2026-11-18 档二）：受理收执不是完成（否则终端把刚派
          // 出去的活印成 ✓），结算也不是同一条被重跑一次。
          if (event.payload.backgroundSettle === true) {
            process.stdout.write(`  ${purple(`🔧 ${event.payload.toolName}`)}: ${dim('⤷ 后台结果已送达')}\n`);
            streamMgr.start();
            break;
          }
          if (toolResult.deferred === true) {
            process.stdout.write(`  ${purple(`🔧 ${event.payload.toolName}`)}: ${yellow('⏳ 后台运行中')}\n`);
            streamMgr.start();
            break;
          }
          const status = toolResult.success ? green('✓') : red('✗');
          // 跨回合复用标记（2026-12-06 第 4 步）：不是一次真执行，标出来——
          // 灰度期间命中率要能从终端日志看出来。
          const reuseTag = toolResult.reusedFrom === 'session' ? ` ${dim('⟳ 复用会话早前输出')}` : '';
          process.stdout.write(`  ${purple(`🔧 ${event.payload.toolName}`)}: ${status} ${dim(`(${event.payload.duration}ms)`)}${reuseTag}\n`);
          // A failed tool used to be an opaque `✗` — the reason (missing path,
          // command stderr, …) was only visible to the model. Print it for the
          // terminal user too: sanitized, collapsed to one line, truncated.
          if (!toolResult.success && toolResult.error) {
            const reason = formatToolErrorLine(toolResult.error);
            if (reason) process.stdout.write(`  ${dim('  ↳')} ${red(reason)}\n`);
          }
          // 结构化模型通知翻成人话（P2）：终端也是人类界面，正文零扫描。
          for (const note of event.payload.notes ?? []) {
            const label = describeModelNote(note);
            if (label) process.stdout.write(`  ${dim(`  ↳ ${label}`)}\n`);
          }
          streamMgr.start();
          break;
        case 'ModelNote': {
          const label = describeModelNote(event.payload.note);
          if (label) process.stdout.write(`  ${dim(label)}\n`);
          break;
        }
        case 'Completed':
          endThinking();
          if (escalationFilter && !escalated) {
            const tail = escalationFilter.flush();
            if (tail) wireframe.feed(tail);
          }
          streamMgr.stop();
          finalOutput = event.payload.finalOutput ?? '';
          messages = event.payload.messages ?? [];
          turnCount = event.payload.turnCount;
          usage = event.payload.usage;
          // A turn that truly completed (interrupted=false) succeeded even if
          // it passed through recoverable VERIFY_FAILED retries earlier — don't
          // let the sticky `ok=false` from an intermediate recoverable error
          // mislabel the final summary as ❌. The engine ALWAYS emits a trailing
          // Completed (also after Interrupted, with interrupted=true), so gate
          // on the payload: aborted/budget-exhausted runs must stay ❌.
          if (!event.payload.interrupted) ok = true;
          // 端点缓存质量归账（感知手脚）：heal 三处调用点都传（provider/model
          // 从 args 解析），缺省消费者（无 heal）不采集——安全缺省。
          if (heal && event.payload.usage) {
            recordEndpointCacheOutcome(heal.provider, heal.model, event.payload.usage);
          }
          break;
        case 'Error':
          endThinking();
          streamMgr.stop();
          // Recoverable errors (VERIFY_FAILED → retry loop) are an internal
          // iteration, not a user-facing failure — show them in yellow like
          // an Interrupted notice. Only unrecoverable errors get the red ⚠.
          const recoverableErr = event.payload.recoverable === true;
          process.stdout.write(`\n  ${recoverableErr ? yellow('↻') : red('⚠')}  ${recoverableErr ? yellow(event.payload.code) : red(event.payload.code)}: ${dim(event.payload.message)}\n`);
          ok = false;
          break;
        case 'Interrupted': {
          endThinking();
          streamMgr.stop();
          process.stdout.write(`\n  ${yellow('⏹')}  ${dim(event.payload.reason)}\n`);
          // 验证守卫 windDown 是引擎主动交接：handover assistant 只入账不流式，
          // CLI 若不补印，用户只看到一条 ⏹ 后接 ❌、拿不到任何结论（2026-12-30
          // 真机判例：改测试脚本超限后静默失败）。按正常收尾保留转录并标记成功。
          if (event.payload.reasonCode === 'verification_guard_stop') {
            // 只印本次 handover 的正文字段：从 messages 反向取最后一条 assistant
            // 在交接 LLM 失败时会误把上一回合的旧回复当结论重印一遍。
            const handover = event.payload.handover?.trim();
            if (handover) process.stdout.write(`\n${handover}\n`);
            ok = true;
            break;
          }
          // 刀一 CLI 生产端（2026-11-05 审视补齐）：此前 CLI 只有消费端
          // （buildCliEnvFacts 读处方）没有生产端——纯 CLI 跑模型失效时处方
          // 永不入账，消费端是死接线。与 GUI 面同判同记：命中「模型没了」
          // 即记处方事件，下一回合 envFacts 送达模型自行裁决。
          if (heal && event.payload.reasonCode === 'failure_policy_stop') {
            const plan = planProviderSelfHeal({
              message: event.payload.reason,
              provider: heal.provider,
              model: heal.model,
              models: heal.models,
            });
            if (plan) {
              recordProviderHealEvent(plan);
              process.stdout.write(`  ${dim('  ↳ 处方已记下：下一回合 pure 会看到它，可自行调整模型库接续。')}\n`);
            }
          }
          ok = false;
          break;
        }
      }
    }
  } finally {
    // Every path — normal completion, engine Error/Interrupted, or an adapter
    // throwing — commits the thinking line so the shell prompt never prints
    // onto a dangling `💭 thinking…` cursor. Idempotent (guarded by `thinking`).
    // Also flush the wireframe converter so a trailing open diagram fence
    // degrades to its raw source instead of being dropped.
    endThinking();
    if (escalationFilter && !escalated) {
      const tail = escalationFilter.flush();
      if (tail) wireframe.feed(tail);
    }
    wireframe.flush();
    streamMgr.stop();
  }
  // usage 必须跟着返回：它被收了一整路（`case 'Completed'`）却漏在 return
  // 外面，于是 `PURE_USAGE_REPORT=1` 永远报「provider reported none」——真机
  // 读数一直是错的，不是端点不报（2026-12-03 判例）。
  return {
    output: finalOutput,
    messages,
    turnCount,
    ok,
    usage,
    ttftMs: firstTokenAt === undefined ? null : firstTokenAt - turnStartedAt,
    escalated,
  };
}

async function runCliDeliveryGate(
  tools: ToolAdapter,
  profile: WorkspaceProfile,
  authorizeCommands: boolean,
): Promise<ProjectQualityGateResult> {
  process.stdout.write(`\n  ${cyan('🧪')} ${cyan('Delivery gate')} ${dim('— review, audit, typecheck, test, lint, build')}\n`);
  // 非交互模式的确认路径（2026-11-23 大屏 A/B）：没有 TTY 就没人能批准，过去
  // 交付闸必然以「review 拿不到确认」收场，与「用户已经用 `-p` 授权本次运行」
  // 矛盾。这里把闸自己的验证命令当作宿主手脚执行，并明说这件事；模型在回合
  // 里发起的命令仍走权限闸，不会被这条授权刷开。
  if (authorizeCommands) {
    process.stdout.write(`  ${dim('🔐 非交互模式：交付闸的验证命令以本次运行的授权执行；模型自己发起的命令仍按原规则处理。')}\n`);
  }
  const result = await runProjectQualityGate(tools, {
    profile,
    authorizeCommands,
    onPhase: (phase, status, summary) => {
      const icon = status === 'active' ? '●' : status === 'passed' ? '✓' : status === 'failed' ? '✗' : status === 'not_applicable' ? '–' : '!';
      process.stdout.write(`  ${status === 'passed' ? green(icon) : status === 'failed' ? red(icon) : yellow(icon)} ${phase}: ${summary ?? status}\n`);
    },
    onCheck: (check) => {
      if (check.output && check.status !== 'passed') {
        const line = check.output.split(/\r?\n/).map((value) => value.trim()).filter(Boolean).at(-1);
        if (line) process.stdout.write(`    ${dim('↳')} ${dim(line.slice(0, 240))}\n`);
      }
    },
  });
  process.stdout.write(result.passed
    ? `  ${green('✅')} ${green('项目允许交付')}\n`
    : `  ${red('⛔')} ${red('项目暂不交付')}: ${qualityGateSummary(result)}\n`);
  return result;
}

const MAX_CLI_QUALITY_REPAIR_ROUNDS = 3;

async function runCliDeliveryGateWithRepair(
  tools: ToolAdapter,
  profile: WorkspaceProfile,
  harness: Harness,
  systemPrompt: string,
  messages: Message[],
  streamMgr: StreamManager,
  signal?: AbortSignal,
  heal?: { provider: string; model: string; models: string[] },
  authorizeCommands = false,
): Promise<{ result: ProjectQualityGateResult; messages: Message[] }> {
  // 交付闸判的必须是「此刻磁盘上的项目」：profile 是回合开始前探的，而本回合
  // 刚建出 package.json / 测试文件时，它会说「未发现标准验证入口」，verify 于是
  // 以 verify-missing-tests 硬失败——非交互模式最典型的新项目场景（2026-11-23）。
  // 探不到时退回传入的快照。
  let currentProfile = profile;
  try {
    currentProfile = await discoverWorkspace(tools);
  } catch {
    /* 保留传入快照 */
  }
  let currentMessages = messages;
  let result = await runCliDeliveryGate(tools, currentProfile, authorizeCommands);
  let rounds = 0;
  while (!result.passed && rounds < MAX_CLI_QUALITY_REPAIR_ROUNDS && hasRepairableQualityFindings(result) && !signal?.aborted) {
    rounds += 1;
    process.stdout.write(`  ${yellow('↻')} ${yellow(`开始第 ${rounds}/${MAX_CLI_QUALITY_REPAIR_ROUNDS} 轮质量修复`)}\\n`);
    const repairResult = await consumeTurn(
      harness.continueTurn(systemPrompt, currentMessages, buildRepairPrompt(result), signal),
      streamMgr,
      heal,
    );
    if (repairResult.messages.length > 0) currentMessages = repairResult.messages;
    if (!repairResult.ok) break;
    currentProfile = await discoverWorkspace(tools);
    result = await runCliDeliveryGate(tools, currentProfile, authorizeCommands);
  }
  if (!result.passed && rounds >= MAX_CLI_QUALITY_REPAIR_ROUNDS && hasRepairableQualityFindings(result)) {
    process.stdout.write(`  ${red('⛔')} ${red(`质量修复达到 ${MAX_CLI_QUALITY_REPAIR_ROUNDS} 轮上限，项目暂不交付`)}\\n`);
  }
  return { result, messages: currentMessages };
}

// ── One-shot mode ──

// E2.2 —「把这个做法沉淀成技能」的 CLI 输出侧：编排在 cliHarness（挑来源、
// 扩写、落盘），这里只管把结果用人话讲出来。one-shot / REPL 两个入口共用。
async function runSkillDistillCli(llm: LLMAdapter, instruction: string): Promise<void> {
  process.stdout.write(`  ${dim('🛠 正在把最近沉淀的做法整理成技能…')}\n`);
  const outcome = await distillSkillFromMemory(llm, instruction);
  if (outcome.ok) {
    process.stdout.write(`  ${green('✓')} 已沉淀为技能 ${cyan(outcome.name)}\n`);
    process.stdout.write(`    ${dim(`${outcome.dir} — 下个会话自动带上；GUI 设置 → 技能 里可删。`)}\n`);
    return;
  }
  if (outcome.reason === 'no-source') {
    process.stdout.write(`  ${yellow('!')} 暂时没有可沉淀的过程记忆——先完整跑一个多步任务，再说「沉淀成技能」。\n`);
  } else if (outcome.reason === 'llm-failed') {
    process.stdout.write(`  ${yellow('!')} 这次没整理成技能（模型回复不完整），换个说法再试一次。\n`);
  } else {
    process.stdout.write(`  ${red('!')} 技能写盘失败：${outcome.detail ?? '未知原因'}\n`);
  }
}

async function runOneShot(args: CliArgs) {
  const { adapter, label } = createAdapter(args);
  const { harness, tools, sessionId, projectPath, toolsDefs, mcpClient, subagentOrchestrator } = await createHarness(args, {
    conventionsPreloaded: () => preloadedNestedSources,
  });
  const hasTools = toolsDefs.length > 0;
  await learnFromInput(args.prompt, sessionId, projectPath);

  // E2.2 — 沉淀指令在 one-shot 里直接处理掉：不进引擎（这是一条给 pure 自己
  // 的元指令，不是任务）。MCP 子进程照常断开，避免挂住退出。
  if (matchSkillDistillInstruction(args.prompt)) {
    renderLogo();
    console.log(`  ${bold('pure')}  ${dim(CLI_VERSION)} ${dim('—')} ${cyan(label)}`);
    console.log(`  📝 ${args.prompt}`);
    console.log(dim('─'.repeat(50)));
    await runSkillDistillCli(adapter, args.prompt);
    mcpClient?.disconnectAll();
    return;
  }

  renderLogo();
  console.log(`  ${bold('pure')}  ${dim(CLI_VERSION)} ${dim('—')} ${cyan(label)}`);
  if (hasTools) console.log(`  📁 ${dim('Workspace:')} ${projectPath} ${dim('(' + toolsDefs.length + ' tools)')}`);
  if (args.resume) console.log(`  💾 ${dim('Session:')} ${sessionId.slice(0, 12)}…`);
  console.log(`  📝 ${args.prompt}`);
  console.log(dim('─'.repeat(50)));

  // Logical-trap pre-scan: if the request itself is contradictory/impossible,
  // warn the user and inject the trap notice into the system prompt so the
  // model verifies the premise instead of following it into a failure loop.
  // One producer, shared with the GUI (turnRoute.ts): the same mechanical
  // shape + word-list safety gates, the same recorded decision. The pre-turn
  // LLM router retired 2026-11-06 — nothing here awaits a verdict.
  const route = compileTurnRoute(prefetchTurnRoute(args.prompt), { hasTools });
  const workflow = route.workflow;
  const analysis = workflow.analysis;
  if (route.defer && !(await waitForScheduledInput(route.timing))) {
    mcpClient?.disconnectAll();
    return;
  }
  // 空工作区的判据要看磁盘，不能只看请求里的词（2026-11-23 判例：从零做待办页，
  // 「删除」是按钮功能，却让开场打出一条「先只读探查、列受影响对象」）。这里
  // 先探一次，下文复用同一份 profile，不重复付费。
  const probeProfile = tools && (workflow.needsDeliveryGate || workflow.needsProbe)
    ? await discoverWorkspace(tools)
    : undefined;
  const bareWorkspace = probeProfile ? isBareWorkspace(probeProfile) : false;
  printIntentAssessment(analysis.intent, bareWorkspace);
  printWorkflowStage(workflow.stage, bareWorkspace);
  if (workflow.probeRequired && !workflow.probeAvailable) {
    process.stdout.write(`  ${yellow('⚠')} ${yellow('需要只读探针，但当前没有可用工作区工具，已诚实降级')}\n`);
  }
  applyCliIntentPermission(tools, args);
  printModeSwitch(analysis.mode);
  // 智能上下文切换：轻聊请求只走最小 prompt、零工具、无工作区探针；任务请求
  // 恢复完整工具面并把有效窗口封顶，长会话由摘要 + 滑动窗口滚动。
  const contextDecision = resolveContextMode({
    userText: args.prompt,
    forcedMode: analysis.mode !== 'yolo' ? analysis.mode : undefined,
    hasHistory: false,
  });
  // P1-4：chat 档若模型返回升级标记，同一句请求自动以任务档重跑一次，不要求
  // 用户重发。重跑只发生在宿主侧，原始请求/历史不重复打印、不重复入账。
  let contextMode = contextDecision.mode;
  let contextModeReason = contextDecision.reason;
  let toolProfile: ToolProfile | undefined = contextDecision.toolProfile;
  const availableInputTokens = resolvePromptBudget(
    promptBudgetForProvider(args.customProviders, args.provider, args.model, args.providerOverrides, args.capabilityProbes),
  ).availableInputTokens;
  const streamMgr = new StreamManager(chunk => process.stdout.write(chunk), { flushIntervalMs: 16 });
  const startTime = Date.now();
  printToolCorrectionHints();
  let systemPrompt = '';
  let needsDeliveryGate = false;
  let workspaceProfile: WorkspaceProfile | undefined;
  let result: Awaited<ReturnType<typeof consumeTurn>> = {
    output: '', messages: [], turnCount: 0, ok: false, ttftMs: null, escalated: false,
  };
  let escalationRetried = false;
  for (;;) {
    harness.setContextMode(contextMode, contextBudgetForMode(contextMode, availableInputTokens));
    harness.setContextModeReason(contextModeReason);
    harness.setToolProfile(toolProfile);
    const turnToolsDefs = contextMode === 'chat' ? [] : filterToolsForProfile(toolsDefs, toolProfile);
    needsDeliveryGate = contextMode !== 'chat' && toolProfile !== 'live' && !!tools && workflow.needsDeliveryGate;
    const needsIntentProbe = contextMode !== 'chat' && toolProfile !== 'live' && workflow.needsProbe;
    workspaceProfile = undefined;
    let taskContract: TaskContract | undefined;
    if ((needsDeliveryGate || needsIntentProbe) && tools) {
      workspaceProfile = probeProfile ?? await discoverWorkspace(tools);
      taskContract = buildTaskContract(args.prompt, workspaceProfile);
      process.stdout.write(`  ${dim('🔎 Explore:')} ${dim(workspaceProfileSummary(workspaceProfile))}\\n`);
      if (needsDeliveryGate) process.stdout.write(`  ${dim('📋 Contract:')} ${dim(`${taskContract.acceptanceCriteria.length} 项验收标准，验证证据将决定是否交付`)}\\n`);
    }
    // Assemble system + user context together so tool schemas, priorities, and
    // the final budget report are computed against the same provider window.
    const assembly = await assembleCliPrompt(analysis.mode, args, turnToolsDefs, args.prompt, {
      ...workflow.userContext,
      contract: taskContract ? formatTaskContract(taskContract) : undefined,
    }, mcpClient, undefined, needsDeliveryGate, tools, {
      live: subagentOrchestrator?.branchView() ?? [],
      hasDelegated: subagentOrchestrator?.hasDelegated() ?? false,
    }, sessionId, contextMode, toolProfile);
    systemPrompt = assembly.systemPrompt;
    const userTurn = assembly.userPrompt ?? args.prompt;
    const budgetDiagnostic = formatPromptBudgetDiagnostic(assembly.budget);
    if (budgetDiagnostic) process.stderr.write(`  ${yellow('⚠')} ${dim(budgetDiagnostic)}\\n`);
    streamMgr.start();
    result = await consumeTurn(
      harness.run(systemPrompt, userTurn),
      streamMgr,
      cliProviderHealContext(args),
      contextMode === 'chat',
    );
    if (contextMode === 'chat' && result.escalated && !escalationRetried) {
      escalationRetried = true;
      contextMode = 'work';
      contextModeReason = 'chat-escalation';
      toolProfile = undefined;
      continue;
    }
    break;
  }
  let ok = result.ok;
  if (needsDeliveryGate && tools) {
    const profile = workspaceProfile ?? await discoverWorkspace(tools);
    if (!workspaceProfile) process.stdout.write(`  ${dim('🔎 Explore:')} ${dim(workspaceProfileSummary(profile))}\\n`);
    const delivery = await runCliDeliveryGateWithRepair(tools, profile, harness, systemPrompt, result.messages, streamMgr, undefined, cliProviderHealContext(args), !process.stdin.isTTY);
    ok = ok && delivery.result.passed;
  }

  process.stdout.write('\n');
  console.log(dim('─'.repeat(50)));
  const emoji = ok ? green('✅') : red('❌');
  const time = dim(`${Date.now() - startTime}ms`);
  const turn = dim(`| turn ${result.turnCount}`);
  process.stdout.write(`  ${emoji} ${time} ${turn}\n`);
  // 用量插桩（PURE_USAGE_REPORT=1）：真机 A/B 需要「这轮到底写了多少上下文、
  // 模型回了多少」的硬读数。引擎已在 Completed 上聚合了本回合所有 LLM 调用的
  // usage，这里只是把它打出来——默认关，不改变日常输出。交付闸的修复轮另算
  // （它们自己的 Completed 不进这份合计）。
  if (process.env.PURE_USAGE_REPORT === '1') {
    const u = result.usage;
    if (u) {
      const parts = [`prompt ${u.promptTokens ?? '?'}`, `completion ${u.completionTokens ?? '?'}`,
        ...(u.cacheHitTokens !== undefined ? [`cache hit ${u.cacheHitTokens}`] : []),
        // 首字时间与 GUI 的 turnTimings.ttftMs 同一字段（同一触发、起点略
        // 不同），两面同屏才能对得上「慢在首字还是慢在整轮」。
        ...(result.ttftMs !== null ? [`ttft ${result.ttftMs}ms`] : [])];
      console.log(dim(`usage: ${parts.join(' / ')}`));
    } else {
      // 端点不报 usage 时（火山引擎的流式响应就没有）用同一套估算器量转写体量：
      // 这不是账单数字，只是「每轮要重发多大的上下文」的硬读数，报数时须标注。
      const estimated = estimateMessageTokens(result.messages);
      console.log(dim(`usage: provider reported none — estimated final transcript ${estimated} tokens over ${result.messages.length} messages`));
    }
  }

  // E1.1 — a triggered turn launched a fire-and-forget lesson reflection; give
  // it a bounded window to land before the process exits (no-op when the turn
  // didn't trigger one).
  await harness.settleReflections();

  // P0-1 — sleep-time 进化循环（oneshot 短预算版）：直喂刚结束的会话 + 观测→
  // 建议增量路由。进程内 in-turn 反思已写过的会话被 reflect: 查重跳过 ——
  // 这里只补漏（反思失败/超时）+ 跑建议路由；总开关关了直接零开销。
  await runCliSleepCycle({ llm: resolveReflectAdapter(args, adapter), sessionId, projectPath, messages: result.messages, budget: 'cli' });

  // 浏览器会话是「每进程一份、空闲 5 分钟才关」：一次性模式答完就该关掉，
  // 否则 CDP websocket 把进程吊在已完成状态（2026-11-23 实测答完 260s 不退）。
  await shutdownBrowserSession();

  // MCP subprocesses keep stdio pipes open — without an explicit disconnect the
  // event loop never drains and the one-shot CLI would hang after finishing.
  mcpClient?.disconnectAll();
}

// ── REPL mode ──

async function runRepl(args: CliArgs) {
  const { adapter, label } = createAdapter(args);
  const { harness, tools, sessionId, projectPath, toolsDefs, mcpClient, subagentOrchestrator } = await createHarness(args, {
    conventionsPreloaded: () => preloadedNestedSources,
  });
  const hasTools = toolsDefs.length > 0;

  renderLogo();
  process.stdout.write(`  ${bold('pure')}  ${dim(CLI_VERSION)} ${dim('—')} ${cyan(label)}\n`);
  if (hasTools) process.stdout.write(`  📁 ${dim(projectPath)} ${dim(`| ${toolsDefs.length} tools`)}\n`);
  process.stdout.write(`  💾 ${dim(sessionId.slice(0, 12))}…\n`);
  process.stdout.write(`  ${dim('/exit /quit — leave   /clear — reset context   /compact — compact context   /undo — restore last write   /prompts — list MCP prompts   Ctrl+C — cancel')}\n`);
  printToolCorrectionHints();
  console.log('');

  let messages: Message[] = [];
  let compactedHistory: Message[] | null = null;
  let compactedTranscriptLength = 0;
  // 四期 4b 分区化：REPL 进程即会话作用域，/clear 与 /compact 成功时 reset。
  const cliWorldState = new WorldStateRenderer();
  let turnNum = 1;
  let firstTurn = true;
  let lastMode: TaskMode = 'yolo';
  let lastWorkContextMode: ContextMode | undefined;
  let generating = false;
  let currentAbort: AbortController | null = null;
  // First prompt prints tight against the header banner; from turn 2 onward
  // we prepend a blank line so the new `>` sits clearly below the prior
  // `✅ time | turn N` status row instead of hugging it.
  let isFirstPrompt = true;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  setCliReplInputActive(true);

  // ── 输入历史（↑/↓ 翻回之前发过的指令，shell 口径）──
  // 会话内的上下翻是 readline 自带的；这里补的是跨会话那份：
  // 启动时把 ~/.pure/input-history.json（与 GUI 共用一份，格式=字符串数组
  // newest-first）灌进 rl.history，退出时把这段会话新增的行存回去。
  // 存不进/读不出都静默退化为空历史——历史只是锦上添花，绝不挡路。
  const inputHistoryPath = `${os.homedir()}/.pure/input-history.json`;
  let inputHistory: readonly string[] = [];
  try {
    if (existsSync(inputHistoryPath)) inputHistory = parseInputHistory(JSON.parse(readFileSync(inputHistoryPath, 'utf8')));
  } catch {
    inputHistory = [];
  }
  (rl as unknown as { history: string[] }).history = [...inputHistory];
  const saveInputHistory = (): void => {
    try {
      writeFileSync(inputHistoryPath, JSON.stringify(inputHistory));
    } catch {
      // 历史写不进磁盘就算了，退出流程不该被它绊住。
    }
  };

  rl.on('SIGINT', () => {
    if (generating && currentAbort) {
      if (currentAbort.signal.aborted) {
        process.stdout.write('\n  👋 Goodbye.\n');
        saveInputHistory();
        rl.close();
        mcpClient?.disconnectAll();
        process.exit(0);
      }
      currentAbort.abort();
      process.stdout.write('\n  ⏹️  Cancelling... (press Ctrl+C again to force quit)\n');
      return;
    }
    process.stdout.write('\n  👋 Goodbye.\n');
    saveInputHistory();
    rl.close();
    mcpClient?.disconnectAll();
    process.exit(0);
  });

  const askQuestion = (): Promise<string> => {
    const prompt = isFirstPrompt ? '> ' : '\n> ';
    isFirstPrompt = false;
    return new Promise(resolve => { rl.question(prompt, answer => resolve(answer.trim())); });
  };

  while (true) {
    const input = await askQuestion();
    if (!input) continue;
    inputHistory = rememberInput(inputHistory, input);

    if (input === '/exit' || input === '/quit') {
      // E1.1 — brief bounded drain so an in-flight lesson reflection from the
      // last turn still lands; never holds the exit hostage.
      await harness.settleReflections(5_000);
      // P0-1 — 退出前的速战速决版（10s/1 会话/2 调用）：直喂 REPL 消息流跑
      // 一轮进化循环；预算到了立刻走，绝不 hold 退出。空会话（没聊过）不跑。
      if (messages.length > 0) {
        await runCliSleepCycle({ llm: resolveReflectAdapter(args, adapter), sessionId, projectPath, messages, budget: 'exit' });
      }
      process.stdout.write(`  ${dim('👋 Goodbye.')}\n`);
      saveInputHistory();
      mcpClient?.disconnectAll();
      break;
    }
    if (input === '/undo') {
      if (generating) {
        process.stdout.write(`  ${yellow('⏳')} ${dim('请先等待当前执行结束。')}\n`);
        continue;
      }
      const snapshot = tools?.getSnapshotPort?.();
      try {
      const result = snapshot
        ? await snapshot.undoLastWriteBatch()
        : { restored: false, restoredPaths: [], removedPaths: [], conflicts: [], message: '当前会话没有可撤销的写入。' };
      process.stdout.write(`  ${result.restored ? green('↶') : yellow('!')} ${result.message}\n`);
      } catch (error) {
        process.stdout.write(`  ${red('!')} 撤销失败：${error instanceof Error ? error.message : String(error)}\n`);
      }
      continue;
    }

    if (input === '/clear') {
      messages = [];
      compactedHistory = null;
      compactedTranscriptLength = 0;
      cliWorldState.reset();
      firstTurn = true; turnNum = 1;
      process.stdout.write(`  ${dim('🧹 Context cleared.')}\n`);
      continue;
    }

    if (input === '/compact') {
      if (generating) {
        process.stdout.write(`  ${yellow('⏳')} ${dim('请先等待当前执行结束。')}\n`);
        continue;
      }
      const contextEngine = harness.getContextEngine();
      if (!contextEngine || messages.length === 0) {
        process.stdout.write(`  ${yellow('!')} ${dim('当前会话没有可压缩的上下文。')}\n`);
        continue;
      }
      try {
        const compacted = await contextEngine.compact(messages, { force: true });
        if (compacted.compacted) {
          compactedHistory = compacted.messages;
          compactedTranscriptLength = messages.length;
          // 淘汰过历史，分区指针引用的全量拷贝可能不在了——下一回合全量。
          cliWorldState.reset();
        }
        if (compacted.overBudget) {
          const warning = compacted.oversizedNewestGroup
            ? '最新消息过大，已保持完整；当前上下文仍超过 Token 预算。'
            : '系统提示词或摘要本身已超过 Token 预算；已保持 provider 可接受的完整消息结构。';
          process.stdout.write(`  ${yellow('!')} ${yellow(warning)}\n`);
        } else if (!compacted.compacted) {
          process.stdout.write(`  ${dim('✓ 当前上下文已在压缩范围内，无需改变。')}\n`);
        } else {
          const summary = compacted.summarized
            ? '，已生成摘要'
            : compacted.summaryUnavailable ? '，未调用摘要模型' : '';
          process.stdout.write(`  ${green('✓')} ${dim(`上下文已压缩：淘汰 ${compacted.evictedMessages} 条消息${summary}，约 ${compacted.estimatedTokens} tokens`)}\n`);
        }
      } catch (error) {
        process.stdout.write(`  ${red('!')} 上下文压缩失败：${error instanceof Error ? error.message : String(error)}\n`);
      }
      continue;
    }

    if (input === '/prompts') {
      await printMcpPrompts(mcpClient);
      continue;
    }

    // E2.2 —「把这个做法沉淀成技能」拦在引擎外：取最近过程记忆 → 模型扩写
    // → 落 ~/.pure/skills/auto-<name>/。生成中不接受（和 /undo 同规）。
    if (matchSkillDistillInstruction(input)) {
      if (generating) {
        process.stdout.write(`  ${yellow('⏳')} ${dim('请先等待当前执行结束。')}\n`);
        continue;
      }
      await runSkillDistillCli(adapter, input);
      continue;
    }

    // `/mcp-prompt <server__name> [key=value …]` (6.2): expand the server's
    // template into this turn's request. The command IS the explicit ask, so
    // this is the one REPL path allowed to wait on MCP.
    let turnInput = input;
    const promptInvocation = parseMcpPromptCommand(input);
    if (promptInvocation) {
      if (!mcpClient) {
        process.stdout.write(`  ${yellow('!')} 未配置 MCP 服务器，无法调用 prompt 模板。\n`);
        continue;
      }
      const resolved = await mcpClient.getPrompt(promptInvocation.key, promptInvocation.args);
      if (!resolved.ok) {
        process.stdout.write(`  ${red('!')} ${resolved.error}\n`);
        continue;
      }
      process.stdout.write(`  ${cyan('⚡')} ${dim(`MCP prompt ${resolved.key}${resolved.description ? ` — ${resolved.description}` : ''}`)}\n`);
      turnInput = resolved.text;
    }

    currentAbort = new AbortController();
    generating = true;

    const streamMgr = new StreamManager(chunk => process.stdout.write(chunk), { flushIntervalMs: 16 });
    streamMgr.start();

    const startTime = Date.now();
    await learnFromInput(input, sessionId, projectPath);

    // Trap pre-scan per REPL turn (same as one-shot): surface the warning and
    // inject it into the system prompt so the model verifies the premise.
    // The pre-turn LLM router retired 2026-11-06 — compileTurnRoute is
    // synchronous and holds the turn for nothing.
    const route = compileTurnRoute(prefetchTurnRoute(turnInput), {
      hasTools: toolsDefs.length > 0,
    });
    const workflow = route.workflow;
    const analysis = workflow.analysis;
    if (route.defer) {
      streamMgr.stop();
      if (!(await waitForScheduledInput(route.timing, currentAbort.signal))) {
        generating = false;
        currentAbort = null;
        continue;
      }
      streamMgr.start();
    }
    printIntentAssessment(analysis.intent);
    printWorkflowStage(workflow.stage);
    if (workflow.probeRequired && !workflow.probeAvailable) {
      process.stdout.write(`  ${yellow('⚠')} ${yellow('需要只读探针，但当前没有可用工作区工具，已诚实降级')}\n`);
    }
    applyCliIntentPermission(tools, args);
    // Announce mode changes only (not every turn) so long complex sessions
    // stay quiet; the first complex turn switches from yolo and is announced.
    if (analysis.mode !== lastMode) {
      printModeSwitch(analysis.mode);
      lastMode = analysis.mode;
    }
    // 智能上下文切换（与 GUI 同判据）：轻聊档零工具/最小 prompt/最近文本
    // 投影；任务档恢复完整工具面并把有效窗口封顶，长会话由摘要 + 滑动窗口滚动。
    const contextDecision = resolveContextMode({
      userText: turnInput,
      forcedMode: analysis.mode !== 'yolo' ? analysis.mode : undefined,
      hasHistory: messages.length > 0,
      previousMode: messages.length > 0 ? lastWorkContextMode : undefined,
    });
    // P1-4：chat 档模型返回升级标记时，用任务档把同一句请求自动重跑一次，
    // 不把标记轮的消息并入历史，也不要求用户重发。
    let contextMode = contextDecision.mode;
    let contextModeReason = contextDecision.reason;
    let toolProfile: ToolProfile | undefined = contextDecision.toolProfile;
    const availableInputTokens = resolvePromptBudget(
      promptBudgetForProvider(args.customProviders, args.provider, args.model, args.providerOverrides, args.capabilityProbes),
    ).availableInputTokens;
    let systemPrompt = '';
    let needsDeliveryGate = false;
    let workspaceProfile: WorkspaceProfile | undefined;
    let result: Awaited<ReturnType<typeof consumeTurn>> = {
      output: '', messages: [], turnCount: 0, ok: false, ttftMs: null, escalated: false,
    };
    let escalationRetried = false;
    for (;;) {
      harness.setContextMode(contextMode, contextBudgetForMode(contextMode, availableInputTokens));
      harness.setContextModeReason(contextModeReason);
      harness.setToolProfile(toolProfile);
      const turnToolsDefs = contextMode === 'chat' ? [] : filterToolsForProfile(toolsDefs, toolProfile);
      needsDeliveryGate = contextMode !== 'chat' && toolProfile !== 'live' && !!tools && workflow.needsDeliveryGate;
      workspaceProfile = undefined;
      const needsIntentProbe = contextMode !== 'chat' && toolProfile !== 'live' && workflow.needsProbe;
      let taskContract: TaskContract | undefined;
      if ((needsDeliveryGate || needsIntentProbe) && tools) {
        workspaceProfile = await discoverWorkspace(tools);
        taskContract = buildTaskContract(turnInput, workspaceProfile);
        process.stdout.write(`  ${dim('🔎 Explore:')} ${dim(workspaceProfileSummary(workspaceProfile))}\\n`);
        if (needsDeliveryGate) process.stdout.write(`  ${dim('📋 Contract:')} ${dim(`${taskContract.acceptanceCriteria.length} 项验收标准，验证证据将决定是否交付`)}\\n`);
      }
      const assembly = await assembleCliPrompt(analysis.mode, args, turnToolsDefs, turnInput, {
        ...workflow.userContext,
        contract: taskContract ? formatTaskContract(taskContract) : undefined,
      }, mcpClient, cliWorldState, needsDeliveryGate, tools, {
        live: subagentOrchestrator?.branchView() ?? [],
        hasDelegated: subagentOrchestrator?.hasDelegated() ?? false,
      }, sessionId, contextMode, toolProfile);
      systemPrompt = assembly.systemPrompt;
      const userTurn = assembly.userPrompt ?? input;

      const historyMessages = contextMode === 'chat'
        ? projectHistoryForChat(messages, CHAT_HISTORY_BUDGET_TOKENS)
        : compactedHistory && compactedTranscriptLength === messages.length
          ? compactedHistory
          : messages;
      const events = firstTurn
        ? harness.run(systemPrompt, userTurn, currentAbort.signal)
        : harness.continueTurn(systemPrompt, historyMessages, userTurn, currentAbort.signal);

      streamMgr.start();
      result = await consumeTurn(events, streamMgr, cliProviderHealContext(args), contextMode === 'chat');
      if (contextMode === 'chat' && result.escalated && !escalationRetried) {
        escalationRetried = true;
        contextMode = 'work';
        contextModeReason = 'chat-escalation';
        toolProfile = undefined;
        continue;
      }
      break;
    }
    if (contextMode === 'work') lastWorkContextMode = 'work';
    let turnOk = result.ok;
    let turnMessages = result.messages;
    if (needsDeliveryGate && tools && !currentAbort.signal.aborted) {
      const profile = workspaceProfile ?? await discoverWorkspace(tools);
      if (!workspaceProfile) process.stdout.write(`  ${dim('🔎 Explore:')} ${dim(workspaceProfileSummary(profile))}\\n`);
      const delivery = await runCliDeliveryGateWithRepair(tools, profile, harness, systemPrompt, result.messages, streamMgr, currentAbort.signal, cliProviderHealContext(args), !process.stdin.isTTY);
      turnOk = turnOk && delivery.result.passed;
      turnMessages = delivery.messages;
    }
    const automaticCompaction = harness.getLastContextCompactionResult();
    if (automaticCompaction?.overBudget) {
      const warning = automaticCompaction.oversizedNewestGroup
        ? '自动上下文压缩保留了不可拆分的最新消息，但当前窗口仍超过 Token 预算。'
        : '自动上下文压缩发现系统提示词或摘要基线已超过 Token 预算。';
      process.stdout.write(`  ${yellow('!')} ${yellow(warning)}\n`);
    }
    const wasAborted = currentAbort.signal.aborted;
    generating = false;
    currentAbort = null;

    if (turnOk) {
      process.stdout.write('\n');
      const time = dim(`${Date.now() - startTime}ms`);
      const turn = dim(`| turn ${turnNum}`);
      process.stdout.write(`  ${green('✅')} ${time} ${turn}\n`);
      if (turnMessages.length > 0) {
        messages = firstTurn
          ? turnMessages
          : mergeTranscriptWithTurn(messages, turnMessages, input);
      }
      compactedHistory = null;
      compactedTranscriptLength = 0;
      await harness.saveTranscriptCheckpoint(messages, result.turnCount);
      firstTurn = false;
      turnNum++;
      // CLI 闲时预压缩（2026-11-05 补齐双面一致）：GUI 已有 idle soft 预压缩
      // （窗口过 85% 就在空闲槽 shed 到 70%），CLI 此前只有反应式撞墙与手动
      // /compact——长会话的下一轮发送要在关键路径上同步跑 trim + LLM 摘要
      // （最长 60s）。REPL 的轮间空隙就是 idle 槽：结果写 compactedHistory
      // （与 /compact 同一消费通道，下一轮发送免摘要等待）。写缓存时守卫
      // messages 引用——摘要期间用户已提交新一轮（引用被换）就不写脏；
      // soft 档低于触发线时 compact 内部是 no-op（零 LLM 调用），闲调度
      // 本身近乎零成本。
      if (contextMode !== 'chat') {
        const ctx = harness.getContextEngine();
        const source = messages;
        if (ctx && source.length > 0) {
          void (async () => {
            try {
              await new Promise((resolve) => setTimeout(resolve, 0));
              if (messages !== source) return;
              // A-P2：与 GUI 同口径——缓存窗口排期说 defer 就不压，免得把
              // 一段还热的前缀打掉再重写。
              const schedule = ctx.suggestCompaction?.(source);
              if (schedule?.action === 'defer') return;
              // 绝对水位优先（2026-12-03）：排期器按 provider 单位判（硬线是
              // max − hardMarginTokens），idle 槽自己折回 85/70 会在小窗口里
              // 白等那一槽；max 未知（triggerTokens=0）才退回旧值。
              const compaction = schedule && schedule.triggerTokens > 0 && schedule.targetTokens > 0
                ? await ctx.compact(source, {
                    softTokens: { trigger: schedule.triggerTokens, target: schedule.targetTokens },
                  })
                : await ctx.compact(source, { soft: { trigger: 0.85, target: 0.7 } });
              if (messages !== source) return;
              if (compaction.compacted) {
                compactedHistory = compaction.messages;
                compactedTranscriptLength = source.length;
                // 淘汰过历史，分区指针引用的全量拷贝可能不在了（/compact 同款）。
                if (compaction.evictedMessages > 0) cliWorldState.reset();
                process.stdout.write(`  ${dim('↳ 上下文已在后台压缩，下一轮发送免去摘要等待。')}\n`);
              }
            } catch {
              // 后台预压缩绝不打断会话：失败静默，反应式压缩仍在兜底。
            }
          })();
        }
      }
    } else if (wasAborted) {
      if (turnMessages.length > 0) {
        messages = firstTurn
          ? turnMessages
          : mergeTranscriptWithTurn(messages, turnMessages, input);
        await harness.saveTranscriptCheckpoint(messages, result.turnCount);
      }
      process.stdout.write('\n');
      process.stdout.write(`  ${yellow('⏹')}  ${dim(`Cancelled (${Date.now() - startTime}ms)`)}\n`);
    } else {
      // 失败回合同样保留已经发生的转录（工具结果、交接说明）：此前只有成功/
      // 主动取消合并 messages，守卫或失败阶梯中断后下一轮会丢掉整段工作记忆
      // （2026-12-30 真机判例）。
      if (turnMessages.length > 0) {
        messages = firstTurn
          ? turnMessages
          : mergeTranscriptWithTurn(messages, turnMessages, input);
        await harness.saveTranscriptCheckpoint(messages, result.turnCount);
        firstTurn = false;
        turnNum++;
      }
      process.stdout.write('\n');
      process.stdout.write(`  ${red('❌')} ${dim(`${Date.now() - startTime}ms`)}\n`);
    }
  }

  setCliReplInputActive(false);
  rl.close();
}

export { renderLogo, runOneShot, runRepl };
