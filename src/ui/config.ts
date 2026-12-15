// src/ui/config.ts
// App configuration model: types, defaults, persistence and the API-key
// secret hand-off to Rust. Split out of settings.ts so the model (needed by
// chat.ts and main.ts at startup) never drags the settings panel DOM module
// into the eager bundle — the panel itself is lazy-loaded on first open.

import { isTauriRuntime, loadTauriCore } from '../shared/tauri';
import { isWindowsPlatform } from '../shared/backgroundCommand';
import { SECRET_KEY } from '../adapter/rust/RustLLMAdapter';
import { DEFAULT_AUTO_CONTINUE_MAX_ROUNDS } from './autoContinue';
import { customProviderFor, defaultModelFor, isProviderId, providerDef, providerOverrideFor, PROVIDERS, isLocalEndpoint, type CustomProvider, type ProviderId, type ProviderOverride, type ReasoningEffortSetting } from '../shared/providers';
import type { ProbedCapability } from '../shared/capabilityProbe';
import type { EvolutionConfig } from '../adapter/memory/evolution';
import type { HubSkill } from './skillHub';
import type { ProxyConfig } from '../shared/proxy';
import { normalizeProxyConfig } from '../shared/proxy';
import { DEFAULT_GITHUB_MIRROR } from '../shared/githubAccel';
import type { PhaseModelConfig } from '../shared/phaseModels';
import { sanitizePhaseModelConfig } from '../shared/phaseModels';
import { activeCharacterProfile } from '../character';
import type { CustomCardInput } from '../shared/presentationLibrary';

export interface PureConfig {
  /** Provider id — typed from the registry so the two can never drift. */
  provider: ProviderId | string;
  /**
   * User-defined OpenAI-compatible providers (Settings → LLM → 添加自定义供应商).
   * Keyless local endpoints (Ollama / LM Studio) are send-ready without a key;
   * desktop keys live in Rust secrets under `llm.apiKey.<id>` (see
   * customSecretKey). Config v5.
   */
  customProviders: CustomProvider[];
  /** Model lists for built-in providers; custom-provider lists stay on their provider entry for compatibility. */
  providerModels: Record<string, string[]>;
  /** Optional display names per built-in model (provider id → model id → human label). */
  providerModelNames: Record<string, Record<string, string>>;
  /**
   * Per-provider overrides for the built-in providers (config v10): a custom
   * display name, endpoint (proxy / mirror) and per-provider API key, edited
   * in Settings → LLM → 连接设置. Custom providers already own these fields,
   * so this map only ever holds entries for the built-ins.
   */
  providerOverrides: Record<string, ProviderOverride>;
  /** W1b-1 自探测的缓存（shared/capabilityProbe 产出，键 provider::model，
   * 条目含端点快照——换端点即失效）。manifest 没档的模型组合从这里拿
   * 端点自述的窗口；设置面连通性测试顺延写入，agent 可按键删改。 */
  capabilityProbes?: Record<string, ProbedCapability>;  /** 自探测开关（默认开）：false 时连通性测试不再顺延探测、缓存值也不
   *  再生效——窗口全部回落保守档 + 现状行告警。 */
  probeCapabilities?: boolean;
  /**
   * 跨回合命令复用（2026-12-06 第 4 步灰度，默认关）：同一会话里上一回合
   * 真跑过、之后没有任何改世界的动作，同参命令直接复用真实输出。误复用的
   * 代价（拿旧输出当新证据）高于多跑一次，所以先只给显式打开的会话。
   * 设置页「通用 → 跨回合命令去重」是主入口（2026-12-07 面板化），手改
   * config.json 与 agent 语义写盘走同一条通道；环境变量 PURE_CROSS_TURN_DEDUPE=1
   * 对 CLI 与桌面端主进程同样生效。命中次数单独计入 stats.json 的 commandReuseHits。
   */
  crossTurnDedupe?: boolean;
  /**
   * P1-2（2026-11-13 性能审计）：历史截图降级开关（默认开）。开时只有最近
   * 两条带图用户消息原图上传，更早的换缩略图，省掉每轮 MB 级的重复上传；
   * 关掉即完全回到旧行为（所有历史图全量重传）。
   */
  trimHistoricalImages?: boolean;
  apiKey: string;
  /**
   * True when an API key is stored outside the WebView (Rust secrets in the
   * desktop app). The raw key is then never persisted to localStorage.
   */
  hasApiKey: boolean;
  /**
   * User-configured location/city (Settings → General → Environment), used
   * as the location baseline when answering questions that depend on "where
   * the user is" (trip planning → departure point, weather, local services).
   * Can be filled manually or via the "auto-detect" IP lookup. Empty =
   * unknown; sys_info() reports it to the model as the location.
   */
  city: string;
  model: string;
  /**
   * 9.2 — per-phase model routing (experimental, Settings → LLM → 按阶段模型
   * 路由): model ids on the SAME provider for the THINK / HANDOVER / REFLECT
   * phases. Undefined or missing phases follow the main model; reroute
   * filtering (main-model equality) happens at adapter-build time.
   */
  phaseModels?: PhaseModelConfig;
  /**
   * 刀 3 组合式自定义表现形式卡（docs/presentation-capability-library.md）：
   * { id, base, ...想覆盖的判据字段 } 数组。真实源在本键——GUI 面板没有编辑
   * 界面，agent 语义写盘与用户手改文件是两条同源通道；注册进表现库与围栏
   * 路由后 presentation_guide 可拉、自定义围栏 tag 走 base 渲染管线。
   */
  presentationCards?: CustomCardInput[];
  baseURL: string;
  language: 'zh-CN' | 'en';
  theme: 'light' | 'dark' | 'system';
  fontSize: 'small' | 'medium' | 'large';
  density: 'compact' | 'comfortable' | 'spacious';
  /**
   * Settings → Appearance → 工具卡片默认展开. Tool rows open as they appear
   * so the user can follow input/output live (historic behavior, default).
   * Off: new rows render collapsed to the one-line summary; clicking a row
   * still opens it. Applies at creation time in both live chat and replay.
   */
  toolCardsExpanded: boolean;
  /**
   * 活跃性格内核 id（人格轨道 刀 5，Settings → General → 性格）。内核决定「怎么做」
   * （决策面：mode 阈值 / 验证密度 / 步子大小 / 确认倾向 / 并行上限 / 插话门）
   * 与「怎么说」（表达面）两张投影，同一内核出典保证跨情境一致。
   *
   * 值是名册里的稳定 id（src/character/registry.ts）；缺失或不认识的值回退
   * 默认内核「老手快线」，不会抛——手改配置或版本回退留下的陈旧值不该炸启动。
   * 宿主在启动时把它注入运行时（src/ui/main.ts），不在此处直接生效。
   */
  characterProfileId: string;
  /**
   * Tool-call approval policy. 缺省来源是活跃内核的 confirmTendency（见 defaults）；
   * 用户在这里存下的值优先，内核不覆盖人的决定。
   */
  permissionMode: 'auto' | 'confirm' | 'restricted';
  /**
   * Optional macOS Seatbelt sandbox for agent shell commands. When enabled,
   * commands run under /usr/bin/sandbox-exec with writes confined to the
   * workspace + temp dirs and network outbound-only. No-op on non-macOS or
   * when sandbox-exec is unavailable.
   *
   * Default: OFF (config v16, 2026-09-21) — pure's permission mode already
   * defaults to auto-approve, and auto-approve + kernel write confinement is
   * a contradictory pair: every pip/venv install into the user home dies with
   * EPERM ("我的命令沙箱只允许写 /tmp 和工作区"). Full-disk absolute-path
   * reachability is the product contract; the sandbox stays as an explicit
   * opt-in backstop (set "sandboxCommands": true in the stored config) for
   * anyone who wants kernel-level confinement back.
   */
  sandboxCommands: boolean;
  autoPermRead: boolean;
  autoPermWrite: boolean;
  autoPermCmd: boolean;
  autoPermGit: boolean;
  toolFS: boolean;
  toolCmd: boolean;
  toolGit: boolean;
  toolBrowser: boolean;
  /**
   * Optional Tavily Search API key (Settings → Tools → Web Tools). When set,
   * web_search uses the Tavily API after Serper (stable index, no HTML
   * scraping) and falls back to the free HTML backends (cn.bing / DDG / Bing).
   */
  tavilyApiKey: string;
  /**
   * Optional Serper.dev Search API key (Settings → Tools → Web Tools). When
   * set, web_search uses the Serper API first — a real Google index, the best
   * quality for both Chinese and English (~2500 free trial queries).
   */
  serperApiKey: string;
  /**
   * Optional SearXNG instance URL (Settings → Tools → Web Tools). Intranet /
   * self-hosted metasearch: aggregates dozens of upstream engines behind one
   * JSON endpoint — the standard answer for corporate networks where the
   * public engines are blocked. Mirrors the SEARXNG_URL env var in the CLI.
   */
  searxngUrl: string;
  skills: Record<string, boolean>;
  /**
   * Third-party skills installed from an open-source skill hub (Settings →
   * Skills → Skill Hub). Each entry carries the downloaded SKILL.md body;
   * enabled entries inject only an index line into the system prompt — the
   * body is fetched on demand by read_agent_skill (chat.ts / cli.ts).
   */
  hubSkills: HubSkill[];
  mcpServers: Array<{
    name: string;
    transport: 'stdio' | 'http';
    command?: string[];
    url?: string;
    requestTimeoutMs?: number;
    /** OAuth (6.4) for protected HTTP servers: presence of this field turns
     *  on the 登录 button in Settings → MCP. scopes/clientId are optional —
     *  without a clientId the flow uses RFC 7591 dynamic registration. */
    auth?: { scopes?: string[]; clientId?: string; clientSecret?: string };
  }>;
  /**
   * MCP tool-name prefixes to hide from the model (e.g. ['scrapling__bulk_']).
   * Filtered tools stay connected server-side but are never registered, so
   * third-party MCP tool lists don't crowd out built-in tool selection.
   */
  mcpExcludedPrefixes: string[];
  /** Network proxy used by desktop LLM and agent requests. It is opt-in; an empty or invalid URL means direct connection. LLM and tool traffic have independent switches. */
  proxy: ProxyConfig;
  /**
   * TLS 证书校验开关（Settings → 网络代理）。语义与直觉相反，按用户口径：
   * undefined / false = 默认不校验（内网 TLS 拦截网关的自签根证书不在系统
   * 信任库，严格校验会让每个外部请求直接 "certificate verify failed"）；
   * true = 校验（直连公网用户防中间人）。只影响桌面 Rust 侧的全部 reqwest
   * 出口（LLM / 搜索 / 工具），CLI（Node）不经过这里。
   */
  tlsVerify?: boolean;
  /**
   * GitHub 下载加速（Settings → General → GitHub 加速）：选中的前缀代理 key。
   * 'direct' = 关闭；公共节点（ghfast / gh-proxy / ghproxy-net）或 'custom'。
   * 只在 GitHub 公开下载面上生效（release 资产 / raw / codeload / objects），
   * 一律附带「其余节点 → 直连」的回退链。默认 direct：第三方公益代理不该在
   * 用户没显式打开时接管下载。
   */
  githubMirror: string;
  /** 用户自建 / 自选的加速前缀；仅当 githubMirror === 'custom' 时使用。 */
  customGithubMirror: string;
  /**
   * Bumped when a config migration changes field semantics. v2: toolBrowser
   * became a functional gate (was a decorative no-op defaulting to false);
   * legacy configs that stored the old meaningless `false` are migrated to
   * `true` so existing users keep web tools. v7: proxy defaults and per-scope
   * proxy switches were made explicit. v13: added autoContinue /
   * autoContinueMaxRounds (long-task auto-continue, default off).
   */
  configVersion: number;
  /**
   * When true (default), assistant messages format progressively during
   * streaming (code blocks colorize, mermaid slots show source). When false,
   * the bubble's textContent stays raw for the entire stream and the full
   * renderMarkdown pipeline only runs once on Completed — saving CPU on
   * low-end hardware, at the cost of watching an inert plaintext bubble until
   * the assistant finishes.
   */
  streamingRender: boolean;
  /**
   * Show the model's live reasoning in the chat. Default ON (2026-10-30 用户
   * 指令): reasoning already streams into the card, and removing it when the
   * answer starts reads as content vanishing. OFF hides the reasoning text
   * but keeps the status card (retry/failover notices live there).
   */
  showThinking: boolean;
  /**
   * Manual task-mode override from the composer's mode selector (Settings-adjacent,
   * persisted with the rest of the config). 'auto' keeps the Planner's per-task
   * auto-detection (simple → yolo, complex → plan/build); a forced value wins
   * for every turn until switched back to auto. YOLO suppresses plan review,
   * plan/build always run it.
   */
  taskMode: 'auto' | 'yolo' | 'plan' | 'build';
  /**
   * 会话级思考努力档（阶段 1 旋钮）：'auto' 按每模型行设置与 2026+ 名单解析；
   * 'low'|'medium'|'high' 强制该档（只在模型本来就收 reasoning_effort 时生效，
   * 不给无推理模型凭空加参数——见 resolveReasoningEffort 的 override 语义）；
   * 'off' 撤参。优先级：单轮覆盖（寒暄轻档/修复轮升档）> 本字段 > 每模型行 >
   * auto 名单。字段缺席 = 'auto'（老配置零迁移）。
   */
  sessionEffort?: 'auto' | 'off' | 'low' | 'medium' | 'high';
  /**
   * Reasoning effort is a PER-MODEL setting and lives with the model's other
   * config: `modelBudgets[model].reasoningEffort` on the custom-provider
   * entry or the built-in provider override (same row as 最大上下文 /
   * 最大输出). Support auto-detection (2026+ family pattern) and wire
   * resolution live in shared/providers.ts (resolveReasoningEffort).
   */
  /**
   * Long-task auto-continue (see docs/auto-continue-design.md): when enabled,
   * a complex plan task automatically keeps executing after each stage
   * boundary instead of waiting for a manual "继续". Default off — off keeps
   * the historical per-stage human confirmation rhythm. Works in every
   * permission mode; in confirm mode a pending permission prompt is a natural
   * stop point (the turn stays streaming until the user decides).
   */
  autoContinue: boolean;
  /**
   * Engine-level anti-stall guard (EngineContext.continueGuard): recovers
   * turns where the model stopped calling tools while plan stages remained.
   * Independent of autoContinue — the guard keeps the CURRENT turn alive;
   * the chain decides whether another turn starts at all.
   */
  planContinueGuard: boolean;
  /**
   * Max auto rounds per user message (loop protection; also enforced by stall
   * detection). Edited in Settings → General next to the auto-continue toggle
   * (1..50, default 20).
   */
  autoContinueMaxRounds: number;
  /**
   * P3-3 — cap on concurrently in-flight read tool calls in one
   * execution pool (default 5 when absent). A batch of N parallel
   * delegations otherwise starts N sub-engines and N LLM streams at
   * once; beyond the cap the extra reads queue, not reject. Optional
   * so stored configs without it keep the engine default — no
   * migration. Edited nowhere in the UI yet: a power knob for the
   * stored config until a settings row asks for it.
   */
  maxReadConcurrency?: number;
  /**
   * 后台委派开关（2026-11-18 档二）：默认开——委派立刻返回受理收执，子任务
   * 在后台跑，产出稍后以内部消息送达，主线同时干自己的活。显式 false 回到
   * 同步委派（批次等它跑完）。kill switch：出问题时不必回退版本，改这一个
   * 键即可。
   */
  detachDelegations?: boolean;
  /**
   * 支级写账 overlay（B-P3a-2b）：默认关 = 子代理的写照旧落工作区。打开后
   * 编辑只进支账，模型用 merge_branch 显式请求才落盘；命令仍看工作区版本。
   * 与 CLI 的 PURE_BRANCH_OVERLAY=1 是同一个开关的两面。
   */
  branchOverlay?: boolean;
  /**
   * Offline basemap tile cache size cap in MB (Settings → General). The Rust
   * fetch_map_tile evicts the oldest tiles past this byte budget.
   */
  mapTileCacheMB: number;
  /** Optional TianDiTu browser key; empty keeps the source disabled. */
  mapTileKey: string;
  /**
   * Memory evolution thresholds (Settings → Memory → 遗忘速度). Engine units:
   * recencyHalfLifeMs / dormantGraceMs in milliseconds, scores in 0..1 — the
   * settings panel converts days↔ms and percent↔fraction. Undefined (or
   * partial) entries fall back to the engine defaults (EVOLUTION_DEFAULTS).
   */
  evolution?: Partial<EvolutionConfig>;
  /**
   * Scheduled tasks (Settings → 定时任务). Frontend-scheduled: the app fires a
   * task at its daily HH:MM or every N minutes and enqueues the text into the
   * task queue. Only meaningful while the app is running — no Rust/OS layer.
   */
  schedules?: ScheduleDef[];
}

/** A scheduled auto-submission. `kind` selects which trigger field is used. */
export interface ScheduleDef {
  id: string;
  /** Task text submitted through the queue when the schedule fires. */
  text: string;
  kind: 'daily' | 'interval';
  /** daily: local time "HH:MM" (24h) to fire each day. */
  time?: string;
  /** interval: fire every N minutes (≥ 1). */
  minutes?: number;
  enabled: boolean;
}

export const STORAGE_KEY = 'pure_config';

/** Default offline basemap tile cache budget (MB). */
export const DEFAULT_MAP_TILE_CACHE_MB = 200;

/**
 * Built-in MCP servers shipped with pure. `web-search` wraps the
 * DuckDuckGo-based @sthbryan/web-search-mcp server (search / fetch_page /
 * query tools, no API key) — it strengthens web search, especially for
 * Chinese queries. Users can remove it in Settings → MCP like any other
 * server; the removal is persisted (the config v3 migration only re-adds it
 * once).
 */
/**
 * Launch command of the built-in web-search server. macOS/Linux keep `bunx`;
 * Windows must use `npx`: bun 1.4.3 的 bunx 垫片在 Windows 上跑不动这个包
 * （包 bin 的 `#!/usr/bin/env -S …` shebang 解析不了，直接报
 * `interpreter executable "-S" not found`，子进程当场退出），npx 同一条
 * 命令能起。平台差异必须在默认值里表达：命令数组是写进配置的，不能到
 * spawn 时再猜。
 */
export function defaultWebSearchCommand(isWindows: boolean = isWindowsPlatform()): string[] {
  return [isWindows ? 'npx' : 'bunx', '-y', '@sthbryan/web-search-mcp'];
}

export const DEFAULT_MCP_SERVERS: PureConfig['mcpServers'] = [
  {
    name: 'web-search',
    transport: 'stdio',
    command: defaultWebSearchCommand(),
  },
];

/** 把内置 web-search 的旧默认命令（bunx）换成当前平台该用的那条。
 *  只动「命令仍是旧默认」的条目——用户改过命令的不碰。非 Windows 上
 *  新旧默认相同，直接原样返回。 */
export function upgradeWebSearchCommand(
  servers: PureConfig['mcpServers'],
  isWindows: boolean = isWindowsPlatform(),
): PureConfig['mcpServers'] {
  if (!isWindows) return servers;
  const legacy = 'bunx -y @sthbryan/web-search-mcp';
  const next = defaultWebSearchCommand(true);
  return servers.map((s) =>
    s.name === 'web-search' && Array.isArray(s.command) && s.command.join(' ') === legacy
      ? { ...s, command: next }
      : s,
  );
}

/** True when `name` is one of the built-in (non user-added) MCP servers. */
export function isDefaultMcpServer(name: string): boolean {
  return DEFAULT_MCP_SERVERS.some((s) => s.name === name);
}

/**
 * One-click preset for the Scrapling MCP server (D4Vinci/Scrapling): adaptive
 * stealth web scraping via `uvx --from "scrapling[ai]" scrapling mcp`. The
 * `--from "scrapling[ai]"` is REQUIRED — the bare `scrapling` PyPI package
 * ships no CLI deps (verified 2026-08: `uvx scrapling mcp` dies with
 * `ModuleNotFoundError: No module named 'click'`; the MCP server ships in the
 * `[ai]` extra, which pulls `[fetchers]` → click). requestTimeoutMs is 120s
 * because the browser-backed tools (stealthy_fetch / fetch) launch a browser
 * and may solve Cloudflare challenges — the default 30s is too short.
 * Opt-in (not a default) because it needs Python + uv and ships a browser
 * fetcher; users install it once with `pip install "scrapling[ai]"` (README).
 */
export const SCRAPLING_MCP_PRESET: PureConfig['mcpServers'][number] = {
  name: 'scrapling',
  transport: 'stdio',
  command: ['uvx', '--from', 'scrapling[ai]', 'scrapling', 'mcp'],
  requestTimeoutMs: 120_000,
};

export function defaults(): PureConfig {
  return {
    provider: 'deepseek-openai',
    apiKey: '',
    hasApiKey: false,
    city: '',
    model: '',
    baseURL: '',
    language: 'zh-CN',
    // 新装默认暗色：2026-12 起启动基线就是深色，用户显式选过的值仍然优先
    // （defaults() 只在没有存储值/字段缺失时生效）。
    theme: 'dark',
    fontSize: 'medium',
    density: 'comfortable',
    toolCardsExpanded: true,
    trimHistoricalImages: true,
    crossTurnDedupe: false,
    // 性格内核（刀 1 收拢，刀 5 改活读）：这五个默认值 = **当前活跃内核**的确认倾向。
    // 「工匠慢线」在台上时，新装的默认就是逐步确认——但用户自己存过的值仍然优先
    // （defaults() 只在没有存储、或字段缺失时管用），内核不覆盖人的决定。
    characterProfileId: activeCharacterProfile().id,
    permissionMode: activeCharacterProfile().decision.confirmTendency.permissionMode,
    sandboxCommands: false,
    autoPermRead: activeCharacterProfile().decision.confirmTendency.autoApprove.read,
    autoPermWrite: activeCharacterProfile().decision.confirmTendency.autoApprove.write,
    autoPermCmd: activeCharacterProfile().decision.confirmTendency.autoApprove.cmd,
    autoPermGit: activeCharacterProfile().decision.confirmTendency.autoApprove.git,
    toolFS: true,
    toolCmd: true,
    toolGit: true,
    toolBrowser: true,
    tavilyApiKey: '',
    serperApiKey: '',
    searxngUrl: '',
    skills: { 'code-review': true, 'web-research': true, memory: true, planning: true, evolution: true },
    hubSkills: [],
    mcpServers: [...DEFAULT_MCP_SERVERS],
    mcpExcludedPrefixes: [],
    customProviders: [],
    providerModels: {},
    providerModelNames: {},
    providerOverrides: {},
    proxy: normalizeProxyConfig({ enabled: false, llmEnabled: false, toolsEnabled: false, url: '', username: '', password: '', hasPassword: false, bypassProviders: [] }),
    githubMirror: DEFAULT_GITHUB_MIRROR,
    customGithubMirror: '',
    // 默认关闭(2026-11-24 真机判例):流式渲染的逐拍 DOM 更新是 Windows
    // 「流式中拖窗口挂起」的撞车源——与拖动的 SetWindowPos 同步链互等,
    // 主线程停泵整机无响应。块级流式(markdown.ts 4769 行形态)是关闭后的
    // 形态:沉淀块低频渲染,回复体验仍是渐进的,只牺牲逐拍跟随。
    streamingRender: false,
    showThinking: true,
    taskMode: 'auto',
    autoContinue: true,
    autoContinueMaxRounds: DEFAULT_AUTO_CONTINUE_MAX_ROUNDS,
    branchOverlay: false,
    /** Engine-level anti-stall guard: when the model ends a turn with plain
     *  text while plan stages remain, re-enter THINK with a continue directive
     *  (bounded at 3 per turn). Independent of autoContinue — the guard keeps
     *  the CURRENT turn alive; the chain decides whether another turn starts. */
    planContinueGuard: true,
    mapTileCacheMB: DEFAULT_MAP_TILE_CACHE_MB,
    mapTileKey: '',
    schedules: [],
    configVersion: 17,
  };
}

/**
 * In the desktop app the API key lives in Rust secrets (~/.pure/secrets.json,
 * 0600) and must never round-trip through localStorage. When one is supplied
 * via the settings form or the ?apikey= launch URL, store it with the Rust
 * backend and scrub it from the config object before it is persisted.
 */
async function syncSecretToRust(key: string, value: string): Promise<void> {
  const core = await loadTauriCore();
  if (!core) return;
  try {
    await core.invoke('secret_set', { key, value });
  } catch (e) {
    console.warn('[pure] failed to store API key in Rust secrets:', e);
  }
}

async function deleteSecretFromRust(key: string): Promise<void> {
  const core = await loadTauriCore();
  if (!core) return;
  try {
    await core.invoke('secret_delete', { key });
  } catch (e) {
    console.warn('[pure] failed to remove API key from Rust secrets:', e);
  }
}

const MAX_PROVIDER_MODELS = 30;

export function uniqueModels(models: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of models) {
    if (typeof value !== 'string') continue;
    const model = value.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    result.push(model);
    if (result.length >= MAX_PROVIDER_MODELS) break;
  }
  return result;
}

export function normalizeProviderModels(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string[]> = {};
  for (const [provider, models] of Object.entries(raw as Record<string, unknown>)) {
    const normalized = uniqueModels(Array.isArray(models) ? models : []);
    if (normalized.length > 0) result[provider] = normalized;
  }
  return result;
}

/**
 * Apply a default-model choice picked from the LLM page's top bar: the
 * provider is derived from the model's library, the model is ensured to be
 * in that library, and custom providers remember it as their defaultModel.
 * Pure function (no storage) so the choice logic is unit-testable.
 */
export function withDefaultModel(cfg: PureConfig, provider: string, model: string): PureConfig {
  const custom = customProviderFor(cfg.customProviders ?? [], provider);
  const next: PureConfig = { ...cfg, provider: provider as PureConfig['provider'], model };
  if (custom) {
    next.customProviders = (cfg.customProviders ?? []).map(p =>
      p.id === provider ? { ...p, defaultModel: model } : p);
  } else {
    next.providerModels = {
      ...normalizeProviderModels(cfg.providerModels),
      [provider]: uniqueModels([...(cfg.providerModels?.[provider] ?? []), model]),
    };
  }
  return next;
}

/** Return the models shown for one provider, with built-ins retaining a usable fallback. */
export function modelListForProvider(cfg: PureConfig, provider: string): string[] {
  const custom = customProviderFor(cfg.customProviders ?? [], provider);
  const stored = custom ? custom.models : cfg.providerModels?.[provider];
  const current = provider === cfg.provider ? cfg.model?.trim() : '';
  const def = providerDef(provider);
  if (custom) {
    return uniqueModels([...(custom.models ?? []), current, custom.defaultModel?.trim() || def?.defaultModel || '']);
  }
  // A user-configured library wins as-is; only empty libraries fall back to
  // the registry's default model list (so new registry entries never get
  // mixed into a library the user deliberately built).
  if (stored && stored.length > 0) {
    return uniqueModels([...stored, current]);
  }
  return uniqueModels([...(def?.models ?? [defaultModelFor(provider)]), current]);
}

/**
 * （applyModelSelfHeal 已随决策边界改革刀一退役，2026-11-04：自动改配置是
 * 5856e63 被否的闭环形状；处方改走 providerSelfHeal 事件器 → envFacts，
 * 模型自己经设置语义操作改 config.json。）
 */

/**
 * True when an API key is available (localStorage in browser / Rust secrets
 * in Tauri). Declared as a type predicate so `if (!hasConfiguredKey(cfg))`
 * narrows `cfg` to a non-null PureConfig for the rest of the block.
 */
export function hasConfiguredKey(cfg: PureConfig | null): cfg is PureConfig {
  if (!cfg) return false;
  if (cfg.apiKey || cfg.hasApiKey) return true;
  // Key 非必须的供应商（toggle=false / 本地预设 / loopback 端点）没有 key
  // 也 send-ready——请求不带鉴权头（与 providerHasKey 同判据，2026-11-10）。
  if (providerKeyOptional(cfg, cfg.provider)) return true;
  // A custom provider is always send-ready: keyed ones carry their own key
  // (entry, or Rust secrets via hasApiKey), keyless locals (Ollama / LM
  // Studio) need none — the transport omits the Authorization header.
  const custom = (cfg.customProviders ?? []).find((p) => p.id === cfg.provider);
  if (custom) {
    if (custom.apiKey || custom.hasApiKey || custom.local) return true;
    if (custom.baseURL && isLocalEndpoint(custom.baseURL)) return true;
    return false;
  }
  // A built-in provider may carry its own per-provider key (override).
  const override = providerOverrideFor(cfg.providerOverrides, cfg.provider);
  if (override?.apiKey || override?.hasApiKey) return true;
  return false;
}

/**
 * 该供应商的 API Key 是否「非必须」（2026-11-10 定案：opencode/claude-code 式
 * 配置即列表——是否需要 key 由用户在设置面板 apiKey 旁的 toggle 直接定夺，
 * 不做可用性探测判断）。非必须 = 没有 key 也算已配置：进模型列表、可发起
 * 回合，请求不带鉴权头。判据：显式 keyRequired===false，或本地预设/loopback
 * 端点（这两类天生免 key）。
 */
export function providerKeyOptional(cfg: PureConfig, id: string): boolean {
  const custom = customProviderFor(cfg.customProviders ?? [], id);
  if (custom) {
    return custom.keyRequired === false || custom.local === true || isLocalEndpoint(custom.baseURL);
  }
  const override = providerOverrideFor(cfg.providerOverrides, id);
  if (override?.keyRequired === false) return true;
  const baseURL = override?.baseURL ?? providerDef(id)?.baseURL ?? '';
  return !!baseURL && isLocalEndpoint(baseURL);
}

/**
 * True when one provider is usable from the model dropdown and shows 已配置 on
 * the Settings → LLM card: it must have a Base URL plus either an API key
 * (keyed built-in or custom provider) or a key that is not required
 * (keyRequired=false toggle, keyless local endpoints, loopback override).
 * A provider missing its endpoint or its key is 未配置 — a key without a
 * Base URL is unusable, and vice versa.
 */
export function providerHasKey(cfg: PureConfig, id: string): boolean {
  if (providerKeyOptional(cfg, id)) {
    // 非必须 key：有 Base URL 即算已配置（custom 的 baseURL 在下面分支兜底）。
    const custom = customProviderFor(cfg.customProviders ?? [], id);
    if (custom) return !!custom.baseURL;
    const override = providerOverrideFor(cfg.providerOverrides, id);
    const baseURL = override?.baseURL ?? providerDef(id)?.baseURL ?? '';
    return !!baseURL;
  }
  const custom = customProviderFor(cfg.customProviders ?? [], id);
  if (custom) {
    if (!custom.baseURL) return false;
    if (custom.apiKey || custom.hasApiKey === true || custom.local === true) return true;
    if (isLocalEndpoint(custom.baseURL)) return true;
    return false;
  }
  const override = providerOverrideFor(cfg.providerOverrides, id);
  // Built-ins always carry a default endpoint; an override may blank it.
  const baseURL = override?.baseURL ?? providerDef(id)?.baseURL ?? '';
  if (!baseURL) return false;
  // The legacy global key (cfg.apiKey / cfg.hasApiKey) belongs to the ACTIVE
  // provider alone — sharing it with every built-in lit up「已配置」cards and
  // dropdown models for providers the user never configured a key for.
  if (id === cfg.provider) {
    return !!cfg.apiKey || cfg.hasApiKey === true || !!override?.apiKey || override?.hasApiKey === true;
  }
  return !!override?.apiKey || override?.hasApiKey === true;
}

// Cached parse of the config: loadConfig() JSON.parses localStorage and is
// called on hot paths (every send, every streaming-state change, sidebar
// updates). Re-parsing hundreds of times per turn is wasted work — cache the
// result until a save actually rewrites it. The apikey URL param is constant
// for the page session, so caching is safe there too. Returns a shallow copy
// so callers can't mutate the shared cache.
let configCache: PureConfig | null | undefined;

export function invalidateConfigCache(): void {
  configCache = undefined;
}

/** 盘上 config.json 的 GUI 已知快照（设置 agent 化，2026-11-01 定调：设置对
 *  agent 触手可及）：initConfigFile 镜像时、每次合并保存后更新。persistConfig
 *  靠它做字段级 diff——GUI 没动而盘上动了的字段（agent 改的设置）在保存时
 *  存活，不被面板的全量副本覆盖。 */
let diskSnapshot: PureConfig | null = null;

/**
 * 字段级合并（纯函数）：GUI 面板要保存的完整配置（incoming）与盘上当前
 * 内容（disk）在「GUI 已知快照」（known）的见证下合并。
 * - 盘上没动过（disk === known）→ GUI 值：正常面板保存。
 * - GUI 没动、盘上动了 → 盘上值：agent/手改的设置存活，不被 clobber。
 * - 两边都动了 → 盘上值：真实源赢；GUI 下一次 loadConfig 会看到合并结果。
 * 嵌套对象（mcpServers / providerOverrides / hubSkills…）整体比较不做深
 * 合并：局部深合并会让「agent 删掉一个 server」被 GUI 的旧列表救回来。
 */
export function mergeConfigPreservingDisk<T extends object>(
  incoming: T,
  disk: T | null | undefined,
  known: T | null | undefined,
): T {
  if (!disk || !known) return incoming;
  const changed = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
  const out: Record<string, unknown> = { ...(incoming as Record<string, unknown>) };
  const d = disk as Record<string, unknown>;
  const k = known as Record<string, unknown>;
  // 先尊重「盘上删除」：known 有而 disk 没有的键 = agent/手改把它删了，
  // 不许被 GUI 的陈旧副本复活（只遍历 disk 键的合并看不见删除）。
  for (const key of Object.keys(k)) {
    if (DISK_NEVER_WINS.has(key as keyof PureConfig)) continue;
    if (!(key in d)) delete out[key];
  }
  for (const key of Object.keys(d)) {
    if (DISK_NEVER_WINS.has(key as keyof PureConfig)) continue;
    if (!(key in incoming)) {
      // 盘上有而 GUI 副本没有的键（agent 新增/降级迁移遗留）：保留盘上值。
      out[key] = d[key];
      continue;
    }
    if (changed(d[key], k[key])) out[key] = d[key];
    // 其余情况保持 incoming 值（GUI 改动的字段赢或双方都没动）。
  }
  return out as T;
}

/** Fire-and-forget write of the config to ~/.pure/config.json (desktop). The
 * WebView mirrors the file into localStorage at startup and writes it back on
 * every save, so a user who hand-edits config.json sees the change after the
 * next launch.
 * 设置 agent 化（2026-11-01）：写盘前先读盘合并（mergeConfigPreservingDisk）
 * ——agent 改过且 GUI 面板没碰的字段存活，面板保存不再是全量覆盖写。
 * Secrets are never in this object — autoSave scrubs them first；apiKey 不参
 * 与盘上赢面（防止把文件里的明文密钥合并复活）。 */
const DISK_NEVER_WINS = new Set<keyof PureConfig>(['apiKey']);

async function saveConfigToRust(cfg: PureConfig): Promise<void> {
  if (!isTauriRuntime()) return;
  const core = await loadTauriCore();
  if (!core) return;
  try {
    const disk = await core.invoke<unknown>('load_config').catch(() => null) as PureConfig | null;
    const merged = mergeConfigPreservingDisk(cfg, disk, diskSnapshot);
    await core.invoke('save_config', { config: merged });
    diskSnapshot = merged;
  } catch (e) {
    console.warn('[pure] failed to save config file:', e);
  }
}

/** Push the TLS-verify toggle into Rust. The config lives in the WebView
 * (localStorage / config.json) where Rust can't read it, so the flag is
 * synced at startup and on every persist; Rust drops its cached LLM stream
 * clients on change so no client keeps the old certificate policy. */
export function syncTlsVerifyToRust(cfg: PureConfig): void {
  if (!isTauriRuntime()) return;
  void loadTauriCore()
    .then((core) => core?.invoke('set_tls_verify', { enabled: cfg.tlsVerify === true }))
    .catch((e) => console.warn('[pure] failed to sync tlsVerify:', e));
}

/**
 * Single choke point for persisting a changed config: writes localStorage
 * (runtime + browser mirror), drops the cache, and mirrors to the desktop
 * config file. Every settings/main write should go through here instead of
 * a raw localStorage.setItem so the file stays in sync.
 */
export function persistConfig(cfg: PureConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch (err) {
    // A quota/private-mode failure here silently drops the user's settings —
    // surface it instead of pretending the write succeeded.
    console.warn('[pure] failed to persist config to localStorage:', err);
  }
  invalidateConfigCache();
  syncTlsVerifyToRust(cfg);
  if (isTauriRuntime()) void saveConfigToRust(cfg);
}

/**
 * Desktop startup: make ~/.pure/config.json the source of truth for this
 * launch. If the file exists, mirror it into localStorage (where the sync
 * loadConfig() reads) so a hand edit applies now; if it doesn't, seed it from
 * the existing localStorage config (one-time migration). Browser mode is a
 * no-op — localStorage is the only store there.
 */
export async function initConfigFile(): Promise<void> {
  if (!isTauriRuntime()) return;
  const core = await loadTauriCore();
  if (!core) return;
  try {
    const fileCfg = await core.invoke<unknown>('load_config');
    if (fileCfg != null) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(fileCfg));
      invalidateConfigCache();
      diskSnapshot = fileCfg as PureConfig;
    } else {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as PureConfig;
          await core.invoke('save_config', { config: parsed });
          diskSnapshot = parsed;
        } catch (err) {
          console.warn('[pure] failed to seed config file from localStorage:', err);
        }
      }
    }
  } catch (err) {
    console.warn('[pure] config file init failed:', err);
  }
  // The file/localStorage mirror above decided this launch's config — push
  // the TLS flag it carries into Rust (default off = don't verify).
  syncTlsVerifyToRust(loadConfig() ?? defaults());
}

/**
 * 回合边界活检（设置 agent 化，2026-11-01）：盘上 config.json 被 agent/手改
 * 过（与已知快照不符）就重新 mirror 进 localStorage 并失效缓存——本回合
 * 装配读到的就是新值，热生效，不用重启。每个用户回合开头调一次；返回是
 * 否发生了变化。known 快照为 null（init 尚未跑过）时保守直接采纳盘上值。
 */
export async function refreshConfigFromFile(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const core = await loadTauriCore();
  if (!core) return false;
  try {
    const fileCfg = await core.invoke<unknown>('load_config') as PureConfig | null;
    if (fileCfg == null) return false;
    if (diskSnapshot !== null && JSON.stringify(fileCfg) === JSON.stringify(diskSnapshot)) return false;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(fileCfg));
    diskSnapshot = fileCfg;
    invalidateConfigCache();
    return true;
  } catch {
    return false;
  }
}

export function loadConfig(): PureConfig | null {  if (configCache !== undefined) {
    return configCache === null ? null : { ...configCache };
  }
  const params = new URLSearchParams(window.location.search);
  if (params.get('apikey')) {
    const base: PureConfig = defaults();
    const cfg: PureConfig = {
      ...base,
      provider: (params.get('provider') as PureConfig['provider']) || base.provider,
      apiKey: params.get('apikey')!,
      model: params.get('model') || '',
    };
    if (isTauriRuntime()) {
      // CLI-launched desktop flow passes the key via URL: store it in Rust
      // secrets (once) and drop it from the in-memory config.
      void syncSecretToRust(SECRET_KEY, cfg.apiKey);
      cfg.hasApiKey = true;
      cfg.apiKey = '';
    }
    configCache = cfg;
    return cfg;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const cfg: PureConfig = { ...defaults(), ...parsed };
      // Both migrations below mutate `cfg` and mark it dirty; the single write
      // at the end persists the result ONCE. Doing the writes inline would be
      // wrong in the Tauri case: a pre-scrub localStorage.setItem(cfg) could
      // leak the raw API key into WebView storage before the legacy-key block
      // cleans it below.
      let needsPersist = false;
      // Config v2 migration: pre-v2 toolBrowser was a decorative toggle that
      // always saved `false` and gated nothing. Once it became a real gate,
      // those legacy `false` values would silently strip web tools from
      // existing installs — restore them once via the version bump.
      if ((parsed.configVersion ?? 1) < 2) {
        cfg.toolBrowser = true;
        cfg.configVersion = 2;
        needsPersist = true;
      }
      // Config v3 migration: the built-in web-search MCP server was added.
      // Existing configs get it ONCE; users who later delete it in Settings →
      // MCP save an explicit list without it (configVersion stays 3), so it
      // never silently returns.
      if ((parsed.configVersion ?? 1) < 3) {
        const current = cfg.mcpServers ?? [];
        if (!current.some((s) => s.name === DEFAULT_MCP_SERVERS[0].name)) {
          cfg.mcpServers = [...DEFAULT_MCP_SERVERS, ...current];
        }
        cfg.configVersion = 3;
        needsPersist = true;
      }
      // Config v4 migration: third-party hub skills (Settings → Skills →
      // Skill Hub) were added. Legacy configs simply start with an empty list.
      if ((parsed.configVersion ?? 1) < 4) {
        cfg.hubSkills = Array.isArray(cfg.hubSkills) ? cfg.hubSkills : [];
        cfg.configVersion = 4;
        needsPersist = true;
      }
      // Config v5 migration: custom providers (Settings → LLM → 添加自定义供应商)
      // were added. Legacy configs start with an empty list.
      if ((parsed.configVersion ?? 1) < 5) {
        cfg.customProviders = Array.isArray(cfg.customProviders) ? cfg.customProviders : [];
        cfg.configVersion = 5;
        needsPersist = true;
      }
      if ((parsed.configVersion ?? 1) < 7) {
        const legacyProxy = normalizeProxyConfig(parsed.proxy);
        // v6 defaults accidentally persisted enabled=true with an empty URL.
        // Treat that shape as the old default, not as an explicit opt-in; a
        // configured proxy URL remains enabled during migration.
        if (!String(parsed.proxy?.url ?? '').trim()) legacyProxy.enabled = false;
        cfg.proxy = legacyProxy;
        cfg.configVersion = 7;
        needsPersist = true;
      } else {
        cfg.proxy = normalizeProxyConfig(cfg.proxy);
      }
      // Config v8: built-in providers gained the same multi-model editor as
      // custom providers. Seed the active provider from the old single model
      // field so existing configurations keep their selected model.
      if ((parsed.configVersion ?? 1) < 8) {
        const lists = normalizeProviderModels(parsed.providerModels);
        const activeModel = typeof cfg.model === 'string' ? cfg.model.trim() : '';
        if (activeModel && !customProviderFor(cfg.customProviders, cfg.provider)) {
          lists[cfg.provider] = uniqueModels([activeModel, ...(lists[cfg.provider] ?? [])]);
        }
        cfg.providerModels = lists;
        cfg.configVersion = 8;
        needsPersist = true;
      } else {
        cfg.providerModels = normalizeProviderModels(cfg.providerModels);
      }
      // Config v9: MCP tool prefix filtering (Settings → MCP → excluded
      // prefixes). Legacy configs start with nothing excluded.
      if ((parsed.configVersion ?? 1) < 9) {
        cfg.mcpExcludedPrefixes = Array.isArray(cfg.mcpExcludedPrefixes) ? cfg.mcpExcludedPrefixes : [];
        cfg.configVersion = 9;
        needsPersist = true;
      }
      // Config v10: built-in providers gained editable name / Base URL / key
      // overrides (providerOverrides). Before v10 the GUI kept a single global
      // baseURL that hijacked EVERY provider's endpoint once filled (the form
      // prefilled it and chat.ts preferred it over the registry URL) — a
      // stale value like a DashScope URL would show on DeepSeek/GLM cards and
      // route every request to it. Migrate a non-default leftover to the
      // provider it was most recently edited for, then scrub the global field
      // so the registry URLs take over again; the user can still override any
      // built-in per provider in the connection drawer.
      if ((parsed.configVersion ?? 1) < 10) {
        cfg.providerOverrides = { ...(cfg.providerOverrides ?? {}) };
        const legacy = typeof parsed.baseURL === 'string' ? parsed.baseURL.trim() : '';
        const isBuiltin = isProviderId(String(cfg.provider));
        const matchesAnyDefault = PROVIDERS.some((p) => p.baseURL === legacy);
        if (legacy && isBuiltin && !matchesAnyDefault && !cfg.providerOverrides[String(cfg.provider)]?.baseURL) {
          cfg.providerOverrides[String(cfg.provider)] = {
            ...cfg.providerOverrides[String(cfg.provider)],
            baseURL: legacy,
          };
        }
        cfg.baseURL = '';
        cfg.configVersion = 10;
        needsPersist = true;
      } else {
        cfg.providerOverrides = { ...(cfg.providerOverrides ?? {}) };
      }
      // Config v11: after the v10 hijack fix, scrub leftover built-in override
      // endpoints that are NOT deliberate. A user-set endpoint would never be
      // one of our own registry URLs (case / whitespace / trailing-slash
      // variants included), and a cross-provider default (e.g. a DashScope
      // URL sitting on DeepSeek, or a trailing-slash copy of the v10
      // migration) is exactly the contamination the fix targeted. Removing
      // them makes every built-in card show its official endpoint again;
      // per-provider overrides entered in the connection drawer stay.
      if ((parsed.configVersion ?? 1) < 11) {
        const overrides = { ...(cfg.providerOverrides ?? {}) };
        const normalize = (url: string) => url.trim().replace(/([^:])\/+$/, '$1').toLowerCase();
        const registryURLs = new Set([
          ...PROVIDERS.map((p) => normalize(p.baseURL)),
          normalize('https://api.z.ai/api/paas/v4'),
          normalize('https://open.bigmodel.cn/api/paas/v4'),
        ]);
        for (const [pid, ovr] of Object.entries(overrides)) {
          if (!ovr?.baseURL) continue;
          if (!registryURLs.has(normalize(ovr.baseURL))) continue;
          const next = { ...ovr };
          delete next.baseURL;
          if (!next.name && !next.apiKey && !next.hasApiKey) delete overrides[pid];
          else overrides[pid] = next;
        }
        cfg.providerOverrides = overrides;
        cfg.baseURL = ''; // belt-and-suspenders: the global field stays empty
        cfg.configVersion = 11;
        needsPersist = true;
      } else {
        cfg.providerOverrides = { ...(cfg.providerOverrides ?? {}) };
      }
      // Config v12: the registry treats DeepSeek as ONE provider (its
      // OpenAI-compatible entry); the separate 'deepseek-anthropic' id is
      // retired. Merge its model list / override into 'deepseek-openai' so
      // existing configs keep working, then drop the stale id everywhere.
      // Lazy: configs that never used the anthropic id are not rewritten.
      if ((parsed.configVersion ?? 1) < 12) {
        const hadAnthropic = String(cfg.provider) === 'deepseek-anthropic'
          || !!cfg.providerModels?.['deepseek-anthropic']
          || !!cfg.providerOverrides?.['deepseek-anthropic'];
        if (String(cfg.provider) === 'deepseek-anthropic') cfg.provider = 'deepseek-openai';
        if (cfg.providerModels?.['deepseek-anthropic']) {
          const merged = uniqueModels([
            ...(cfg.providerModels['deepseek-openai'] ?? []),
            ...cfg.providerModels['deepseek-anthropic'],
          ]);
          cfg.providerModels = { ...cfg.providerModels, 'deepseek-openai': merged };
          delete cfg.providerModels['deepseek-anthropic'];
        }
        if (cfg.providerOverrides?.['deepseek-anthropic']) {
          const merged = { ...(cfg.providerOverrides['deepseek-openai'] ?? {}), ...cfg.providerOverrides['deepseek-anthropic'] };
          cfg.providerOverrides = { ...cfg.providerOverrides };
          delete cfg.providerOverrides['deepseek-anthropic'];
          if (merged.name || merged.baseURL || merged.apiKey || merged.hasApiKey) {
            cfg.providerOverrides['deepseek-openai'] = merged;
          }
        }
        cfg.configVersion = 12;
        if (hadAnthropic) needsPersist = true;
      }
      // Config v13: long-task auto-continue (autoContinue /
      // autoContinueMaxRounds, Settings → General). Purely additive — legacy
      // configs keep running with the default (off); the bump just records the
      // schema so future migrations can assume the fields exist.
      if ((parsed.configVersion ?? 1) < 13) {
        cfg.configVersion = 13;
        needsPersist = true;
      }
      // Config v14: auto-continue becomes the DEFAULT-ON behavior. Complex
      // plans stalled at every stage boundary waiting for a manual "继续" —
      // flipped once here so existing configs inherit the new default (the
      // user can still turn it off; that choice then persists). Also enables
      // the engine-level plan continuation guard.
      if ((parsed.configVersion ?? 1) < 14) {
        cfg.autoContinue = true;
        cfg.planContinueGuard = true;
        cfg.configVersion = 14;
        needsPersist = true;
      }
      // Config v15: authorization prompts are OFF by default (2026-09-17
      // product decision — pure runs without waiting for approvals; the
      // irreversible-destruction UI confirms are unaffected). Existing configs
      // still carrying the old ask-first defaults flip ONCE: 'confirm' (the
      // old default — almost certainly never a deliberate choice) becomes
      // 'auto', and the write/cmd auto-approve toggles turn on. A value saved
      // afterwards in Settings persists (configVersion stays 15), so it never
      // silently reverts; 'restricted' is deliberately left alone — that is an
      // explicit stronger intent, not an old default.
      if ((parsed.configVersion ?? 1) < 15) {
        if (cfg.permissionMode === 'confirm') cfg.permissionMode = 'auto';
        cfg.autoPermWrite = true;
        cfg.autoPermCmd = true;
        cfg.configVersion = 15;
        needsPersist = true;
      }
      // Config v16: the command sandbox is OFF by default (2026-09-21 product
      // decision — full-disk absolute-path reachability is the product
      // contract, and auto-approve + kernel write confinement contradicted
      // each other: venv/pip installs into the user home died with EPERM).
      // Forced ONCE here because the flag never had a Settings toggle, so a
      // persisted `true` (gatherForm backfilled it on every save since the
      // key shipped) was something the user could not turn off from the UI.
      // Setting it back to true afterwards persists (configVersion stays 16).
      if ((parsed.configVersion ?? 1) < 16) {
        cfg.sandboxCommands = false;
        cfg.configVersion = 16;
        needsPersist = true;
      }
      // Config v17: GitHub 加速默认「智能 auto」（2026-10-31 product decision —
      // 加速的使用不该靠人工开关：直连快就走直连，直连被实测打死才自动换镜像，
      // 恢复后自动回到直连）。存量 'direct' 翻一次 auto：旧下拉/设置开关本就
      // 能显式选 direct，这次翻转依据的是产品定调（2026-10-31 加速交给智能体
      // 自动决策，不靠人工开关），不是「没人选过 direct」；auto 证据先行，
      // 直连健康时绝不碰镜像。翻转后显式关掉仍被尊重（存 'direct'，
      // configVersion 不动，不会再次被翻转）。
      if ((parsed.configVersion ?? 1) < 17) {
        if (cfg.githubMirror === 'direct') cfg.githubMirror = 'auto';
        cfg.configVersion = 17;
        needsPersist = true;
      }
      // Config v18: 内置 web-search 在 Windows 上换 npx（见
      // defaultWebSearchCommand 的注释）。旧配置里是 bunx，探针一律
      // 报「MCP server closed stdout」——迁移把「仍是旧默认」的那条换掉。
      if ((parsed.configVersion ?? 1) < 18) {
        cfg.mcpServers = upgradeWebSearchCommand(cfg.mcpServers ?? []);
        cfg.configVersion = 18;
        needsPersist = true;
      }
      if (scrubLegacyModelTokenBudgets(cfg)) needsPersist = true;
      if (isTauriRuntime() && cfg.apiKey) {
        // Legacy migration: move a key previously persisted to localStorage
        // into Rust secrets, then scrub it.
        void syncSecretToRust(SECRET_KEY, cfg.apiKey);
        cfg.hasApiKey = true;
        cfg.apiKey = '';
        needsPersist = true;
      }
      // 9.2: per-phase model routing (experimental). Type-check the stored
      // shape only — values are kept raw so switching the main model later
      // doesn't lose what the user picked per phase.
      cfg.phaseModels = sanitizePhaseModelConfig(parsed.phaseModels);
      if (isTauriRuntime() && cfg.proxy?.password) {
        // Lazy migration: a proxy password previously persisted to
        // localStorage moves into Rust secrets (slot `proxy.password`), and
        // the plaintext is scrubbed from the saved config.
        void syncSecretToRust(PROXY_PASSWORD_SECRET_KEY, cfg.proxy.password);
        cfg.proxy = { ...cfg.proxy, hasPassword: true, password: '' };
        needsPersist = true;
      }
      if (needsPersist) {
        persistConfig(cfg);
      }
      configCache = cfg;
      return cfg;
    }
  } catch (err) {
    // Corrupted/unreadable stored config falls back to defaults, but the user
    // must know the saved settings were NOT loaded — silent defaults look like
    // "settings lost for no reason".
    console.warn('[pure] stored config could not be read; using defaults:', err);
  }
  configCache = null;
  return null;
}

/** 2026-12-15：token 上限改由模型能力清单/端点探测自动给出，UI 不再提供手填。
 *  旧版 UI 写进 modelBudgets 的窗口/输出值会继续覆盖最优默认值，这里清掉它们，
 *  保留同区的 reasoningEffort。返回是否真的改了配置（决定是否需要回写）。 */
interface StoredModelBudget {
  contextWindowTokens?: number;
  outputReserveTokens?: number;
  safetyMarginTokens?: number;
  reasoningEffort?: ReasoningEffortSetting;
}

function scrubModelBudgets(owner: { modelBudgets?: Record<string, StoredModelBudget> }): boolean {
  const budgets = owner.modelBudgets;
  if (!budgets) return false;
  let changed = false;
  const next: Record<string, StoredModelBudget> = {};
  for (const [model, budget] of Object.entries(budgets)) {
    if (budget.contextWindowTokens !== undefined || budget.outputReserveTokens !== undefined) changed = true;
    const { contextWindowTokens: _ctx, outputReserveTokens: _out, ...rest } = budget;
    if (rest.reasoningEffort !== undefined || rest.safetyMarginTokens !== undefined) next[model] = rest;
  }
  if (!changed) return false;
  if (Object.keys(next).length > 0) owner.modelBudgets = next;
  else delete owner.modelBudgets;
  return true;
}

function scrubLegacyModelTokenBudgets(cfg: PureConfig): boolean {
  let changed = false;
  for (const entry of cfg.customProviders ?? []) {
    if (scrubModelBudgets(entry)) changed = true;
  }
  for (const override of Object.values(cfg.providerOverrides ?? {})) {
    if (scrubModelBudgets(override)) changed = true;
  }
  return changed;
}

/**
 * Store (or revoke) the Rust-side API key from the settings panel. Exported
 * so the panel can hand the raw key to the backend without ever persisting it.
 */
export async function storeSecretInRust(value: string): Promise<void> {
  await syncSecretToRust(SECRET_KEY, value);
}

export async function revokeSecretFromRust(): Promise<void> {
  await deleteSecretFromRust(SECRET_KEY);
}

/** Rust secrets slot holding the proxy password (desktop only). */
export const PROXY_PASSWORD_SECRET_KEY = 'proxy.password';

export async function storeProxyPasswordInRust(value: string): Promise<void> {
  await syncSecretToRust(PROXY_PASSWORD_SECRET_KEY, value);
}

export async function revokeProxyPasswordFromRust(): Promise<void> {
  await deleteSecretFromRust(PROXY_PASSWORD_SECRET_KEY);
}

/** Rust secrets key under which a provider's own API key is stored
 *  ('llm.apiKey.<id>' — custom providers and per-provider built-in keys). */
export function customSecretKey(id: string): string {
  return `llm.apiKey.${id}`;
}

/**
 * Which Rust secret slot a chat / probe request must read the key from.
 *
 * Built-ins address their OWN slot (`llm.apiKey.<id>`) unconditionally. The
 * per-provider `hasApiKey` flag only records what the settings panel last
 * saved; a key written by another path (CLI hand-off, a manual secrets edit,
 * an older build) leaves secrets populated with the flag unset. Trusting the
 * flag sent those requests to the legacy global slot instead, where a
 * DIFFERENT provider's key sat — OpenRouter answered 401 and every turn died
 * as "已中断：连续多次尝试均失败". Rust's resolve_api_key falls back to the
 * global slot when the per-provider one is missing, so setups predating
 * per-provider slots keep working.
 */
export function providerSecretKeyFor(
  provider: string | undefined | null,
  customs: readonly CustomProvider[] | undefined | null,
): string | undefined {
  if (!provider) return undefined;
  const custom = customProviderFor(customs, provider);
  return customSecretKey(custom ? custom.id : provider);
}

export async function storeCustomSecretInRust(id: string, value: string): Promise<void> {
  await syncSecretToRust(customSecretKey(id), value);
}

export async function revokeCustomSecretFromRust(id: string): Promise<void> {
  await deleteSecretFromRust(customSecretKey(id));
}

/** 自定义供应商改名时把 Rust 密钥槽从旧 ID 搬到新 ID，避免改名丢 key。 */
export async function renameCustomSecretInRust(oldId: string, newId: string): Promise<void> {
  if (!isTauriRuntime() || oldId === newId) return;
  try {
    const core = await loadTauriCore();
    if (!core) return;
    const value = await core.invoke<string | null>('secret_get', { key: customSecretKey(oldId) });
    if (!value) return;
    await core.invoke('secret_set', { key: customSecretKey(newId), value });
    await core.invoke('secret_delete', { key: customSecretKey(oldId) });
  } catch (err) {
    console.warn('[pure] failed to migrate provider secret after rename:', err);
  }
}
