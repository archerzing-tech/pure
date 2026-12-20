// src/cliConfig.ts
// CLI configuration layer — split out of src/cli.ts (audit ①). Everything about
// the CLI's persisted config: file paths (~/.pure), PureConfig read/write, the
// CliArgs invocation shape, provider / API-key resolution, memory-evolution
// overrides, and the budget + permission defaults. Leaf module — the adapter /
// harness / run-loop modules all import from here, so nothing above it may be
// imported back (keeps the module graph acyclic).
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { red } from './termcolors';
import { customProviderFor, defaultModelFor, scrubLegacyModelTokenBudgets } from './shared/providers';
import type { CustomProvider, ProviderOverride } from './shared/providers';
import type { ProbedCapability } from './shared/capabilityProbe';
import type { MCPServerConfig } from './adapter/mcp/MCPTransport';
import { activeCharacterProfile } from './character';
import type { EvolutionConfig } from './adapter/memory/evolution';
import type { BudgetConfig } from './shared/types';
import type { PhaseModelConfig } from './shared/phaseModels';

// ── CLI persistence paths (file-based, since Bun doesn't have localStorage) ──

// Windows has no HOME env var (USERPROFILE instead) and no /tmp; os.homedir()
// resolves the platform home directory on every OS.
export const HOME = process.env.HOME || os.homedir();
export const PURE_DIR = `${HOME}/.pure`;
export const CONFIG_PATH = `${PURE_DIR}/config.json`;

// Persisted provider credentials. Mirror of the GUI's PureConfig (src/ui/config.ts),
// but stored on disk so the Node/Bun CLI can read them. The GUI's localStorage
// config is browser-only and cannot be reached from the CLI.
export interface PureConfig {
  provider: string;
  apiKey: string;
  model: string;
  workspace?: string;
  /**
   * User-defined OpenAI-compatible providers (mirror of the GUI's
   * PureConfig.customProviders). Keyless local endpoints (Ollama / LM Studio)
   * send without an Authorization header.
   */
  customProviders?: CustomProvider[];
  /**
   * Per-provider overrides for the built-in providers (mirror of the GUI's
   * PureConfig.providerOverrides): a custom display name, endpoint (proxy /
   * mirror) and per-provider API key. Desktop keys live in the Rust secrets
   * file (~/.pure/secrets.json, slot 'llm.apiKey.<id>'); browser-mode keys
   * sit here as plain `apiKey` entries.
   */
  providerOverrides?: Record<string, ProviderOverride>;
  /** W1b-1 自探测的缓存（shared/capabilityProbe 产出，键 provider::model）。
   * manifest 没档的模型组合从这里拿端点自述的窗口；agent 可按键删改。 */
  capabilityProbes?: Record<string, ProbedCapability>;
  /** 自探测开关（默认开）。关掉后设置面连通性测试不再顺延探测、缓存值
   * 也不再生效——窗口全部回落保守档 + 现状行告警。 */
  probeCapabilities?: boolean;
  /**
   * Third-party skills installed via the GUI's Skill Hub (Settings → Skills →
   * Skill Hub). Enabled entries contribute an index line to the CLI's system
   * prompt; read_agent_skill loads the body on demand, identical to the GUI.
   */
  hubSkills?: Array<{ name: string; description: string; source: string; body: string; enabled: boolean }>;
  /**
   * Feature switches — the GUI's config.ts owns the default table; the CLI only
   * reads/toggles entries in the same shared config.json: `evolution` mirrors
   * the master kill switch, and the sleep-time orchestrator flips failing
   * skill gates off here (settings.ts「一键应用」同一语义).
   */
  skills?: Record<string, boolean>;
  /** MCP servers written by the GUI Settings → MCP page. */
  mcpServers?: MCPServerConfig[];
  /** MCP tool-name prefixes to hide (GUI Settings → MCP). */
  mcpExcludedPrefixes?: string[];
  /**
   * 9.2 — per-phase model routing (experimental): the GUI's Settings → LLM →
   * 按阶段模型路由 section writes the same field the GUI reads, so terminal
   * and desktop sessions route phases identically. Model ids stay on the
   * configured provider.
   */
  phaseModels?: PhaseModelConfig;
  /**
   * 活跃性格内核 id（人格轨道 刀 5）。与 GUI 同源：两边读写 ~/.pure/config.json
   * 的同一个字段（GUI 的 localStorage 镜像见 src/ui/config.ts）。
   *
   * 终端侧还有 `--character <id>` 可以单次覆盖（parseArgs 里 flag 优先于配置）。
   * 不认识的值一律回退默认内核「老手快线」，不报错——手改配置不该炸启动。
   */
  characterProfileId?: string;
  /** 会话努力档（GUI 同源字段，见 CliArgs.effort 注）。 */
  sessionEffort?: 'auto' | 'off' | 'low' | 'medium' | 'high';
  /** 刀 3 组合式自定义表现形式卡（与 GUI 同源，见 src/ui/config.ts 同名键）。 */
  presentationCards?: import('./shared/presentationLibrary').CustomCardInput[];
}

export function loadConfig(): PureConfig | null {
  try {
    if (!existsSync(CONFIG_PATH)) return null;
    const raw = readFileSync(CONFIG_PATH, 'utf-8');
    if (!raw) return null;
    const cfg = JSON.parse(raw) as Partial<PureConfig>;
    // Only the provider is required: keyless custom providers (Ollama / LM
    // Studio) legitimately save with an empty apiKey.
    if (cfg && cfg.provider) {
      // 与 GUI 同口径（scrubLegacyModelTokenBudgets 在 shared）：旧版 UI 写进
      // modelBudgets 的手填 token 上限不清掉会继续压过能力清单/探测档。
      // CLI 不走 GUI 的迁移链，这里单独清并回写，保证只用终端的用户也受益。
      if (scrubLegacyModelTokenBudgets(cfg)) saveConfig(cfg as PureConfig);
      return cfg as PureConfig;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveConfig(cfg: PureConfig): void {
  try {
    mkdirSync(PURE_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
  } catch (e) {
    console.error(`${red('❌')} Failed to write ${CONFIG_PATH}: ${(e as Error).message}`);
  }
}

/**
 * Merge the `pure config` wizard's answers over the config currently on disk.
 * The wizard only asks about provider / key / model / workspace / custom
 * providers; everything else in the shared file — GUI-owned state like
 * `mcpServers`, `mcpExcludedPrefixes`, `hubSkills`, plus `providerOverrides`
 * and any field added later — must survive the re-run untouched. Rebuilding
 * the object field-by-field (the old approach) silently erased every section
 * the wizard does not know about.
 */
export function mergeWizardConfig(
  existing: PureConfig | null,
  picked: Pick<PureConfig, 'provider' | 'apiKey' | 'model' | 'workspace' | 'customProviders'>,
): PureConfig {
  return { ...existing, ...picked };
}

/**
 * Resolve a built-in provider's per-provider API key from the Rust secrets
 * file (~/.pure/secrets.json, slot `llm.apiKey.<id>`) — the same slot the GUI
 * desktop app writes when the user saves a per-provider key, so terminal and
 * GUI sessions share the same credential. Returns '' when absent/unreadable.
 */
export function resolveOverrideSecretKey(provider: string): string {
  try {
    const path = `${PURE_DIR}/secrets.json`;
    if (!existsSync(path)) return '';
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const value = raw[`llm.apiKey.${provider}`];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

// 布尔开关不接值：`pure --yes "问题"` 里紧跟的提问是位置参数，不是 --yes 的值。
// 旧解析器统一吞下一个非 -- 开头的词，真机实测会进入空 REPL 且既不报错也不执行。
const BOOLEAN_CLI_FLAGS = new Set(['yes', 'auto-approve', 'prompt-on-tool', 'confirm', 'dry-run', 'json', 'help', 'version']);

export function parseCliFlags(raw: string[]): { flags: Record<string, string>; positional: string[] } {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!raw[i].startsWith('--')) {
      positional.push(raw[i]);
      continue;
    }
    const key = raw[i].slice(2);
    if (BOOLEAN_CLI_FLAGS.has(key)) {
      flags[key] = 'true';
      continue;
    }
    const val = raw[i + 1] && !raw[i + 1].startsWith('--') ? raw[++i] : 'true';
    flags[key] = val;
  }
  return { flags, positional };
}

// ── Parsed CLI invocation ──
// Lives here (not in cli.ts) because cliAdapter / cliHarness / cliRepl all
// consume the parsed shape and none of them may import cli.ts (acyclic graph).

export interface CliArgs {
  prompt: string;
  /** Built-in id, 'mock', or a user-defined custom provider id (see customProviders). */
  provider: string;
  model: string;
  apiKey: string;
  workspace: string;
  resume: string;
  stateDb: string;
  /** User-defined custom providers from ~/.pure/config.json. */
  customProviders?: CustomProvider[];
  /** Per-provider built-in overrides (name / Base URL / key) from ~/.pure/config.json. */
  providerOverrides?: Record<string, ProviderOverride>;
  /** 自探测缓存与开关（~/.pure/config.json，W1b-1）。 */
  capabilityProbes?: Record<string, ProbedCapability>;
  probeCapabilities?: boolean;
  /**
   * MCP servers: ~/.pure/config.json `mcpServers` (written by GUI Settings →
   * MCP) plus repeatable `--mcp-server "<name>:<command-or-url>"` flags — e.g.
   * `--mcp-server "scrapling:uvx --from scrapling[ai] scrapling mcp"`.
   * Values containing `://` are treated as http (SSE) URLs.
   */
  mcpServers?: MCPServerConfig[];
  /** MCP tool-name prefixes to hide (config.json + --mcp-exclude-prefix). */
  mcpExcludedPrefixes?: string[];
  /** 9.2 — phase-model overrides after merging config.json with
   * --think-model / --handover-model / --reflect-model / --judge-model
   * (flags win). */
  phaseModels?: PhaseModelConfig;
  /** 会话努力档（阶段 1）：--effort off|low|medium|high|auto > config.json
   * sessionEffort > auto。'auto'/缺席不传覆盖，resolve 行为逐字节不变。
   * 与 GUI 同源字段（~/.pure/config.json 的 sessionEffort）。 */
  effort?: 'off' | 'low' | 'medium' | 'high';
  /**
   * True when every tool call (read, write, execute_command, web_search, …)
   * should be approved without prompting. Defaults to true so a one-shot
   * `pure "do thing"` runs straight through — the operator has already
   * reviewed the prompt and is responsible for what happens. Pass
   * `--prompt-on-tool` to opt back into the interactive y/n/a flow
   * (useful when debugging or working in a supervised shell).
   * 默认值现在由活跃性格内核给出（见 defaultCliAutoApprove）：确认倾向的内核
   * 在台上时这里可能是 false，此时 `--auto-approve`（别名 `--yes`）显式压过
   * 内核默认——脚本化多回合没有人在键盘前，一问就卡死。danger 档仍不自动放行。
   */
  autoApprove: boolean;
  /** 显式给了 `--auto-approve` / `--yes`：REPL 路径不能再把 autoApprove 取反
   *  后回落到内核默认（那样开关形同不存在，2026-12-07 pty 实测）。 */
  autoApproveForced?: boolean;
}

// ── Provider / API-key resolution ──
// Precedence for provider/apiKey/model: --flag > env var > ~/.pure/config.json > defaults.
// This lets you `pure config` once and never worry about env vars again, while still
// allowing one-off overrides per invocation.

/** Pick the right env var for a provider so we honor per-provider keys, not just any key. */
export function envKeyForProvider(provider: string): string | undefined {
  switch (provider) {
    case 'deepseek-openai':
      return process.env.DEEPSEEK_API_KEY;
    case 'qwen':
      return process.env.DASHSCOPE_API_KEY;
    case 'glm':
      return process.env.ZHIPU_API_KEY;
    case 'moonshot':
      return process.env.MOONSHOT_API_KEY;
    case 'minimax':
      return process.env.MINIMAX_API_KEY;
    case 'openai':
      return process.env.OPENAI_API_KEY;
    case 'openrouter':
      return process.env.OPENROUTER_API_KEY;
    case 'nvidia':
      return process.env.NVIDIA_API_KEY;
    default:
      return process.env.DEEPSEEK_API_KEY ?? process.env.DASHSCOPE_API_KEY ?? process.env.ZHIPU_API_KEY
        ?? process.env.MOONSHOT_API_KEY ?? process.env.MINIMAX_API_KEY ?? process.env.OPENAI_API_KEY
        ?? process.env.OPENROUTER_API_KEY ?? process.env.NVIDIA_API_KEY;
  }
}

export function resolveDefaultModel(provider: string, customs?: CustomProvider[]): string {
  // Shared provider registry (src/shared/providers.ts) is the single source
  // of truth for the GUI + CLI default models; only the CLI-only 'mock'
  // provider keeps its special case here. Custom providers resolve their own.
  if (provider === 'mock') return 'mock';
  return customProviderFor(customs, provider)?.defaultModel ?? defaultModelFor(provider);
}

export function autoDetectProvider(): CliArgs['provider'] {
  if (process.env.DEEPSEEK_API_KEY) return 'deepseek-openai';
  if (process.env.DASHSCOPE_API_KEY) return 'qwen';
  if (process.env.ZHIPU_API_KEY) return 'glm';
  if (process.env.MOONSHOT_API_KEY) return 'moonshot';
  if (process.env.MINIMAX_API_KEY) return 'minimax';
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.OPENROUTER_API_KEY) return 'openrouter';
  if (process.env.NVIDIA_API_KEY) return 'nvidia';
  return 'deepseek-openai';
}

/** True if any provider API-key env var is set. */
export function hasAnyApiKeyEnv(): boolean {
  return !!(envKeyForProvider('default'));
}

// ── Memory evolution overrides ──

// 进化阈值（对应 GUI 设置面板的"遗忘速度"）：CLI 无 UI，用环境变量配置。
// 与引擎单位一致 —— 天数转毫秒、百分比转 0..1 小数，未设置的项用引擎默认。
export function cliEvolutionConfig(): Partial<EvolutionConfig> | undefined {
  const cfg: Partial<EvolutionConfig> = {};
  // days()/pct() 对空串（Number('') === 0）返回 NaN 而非 0 —— 半衰期/宽限为 0
  // 会让 healthScore 除零、记忆整体静默失效，必须整体拒绝非法天数。
  // 百分比边界与 GUI 设置面板的输入框 min/max 对齐（10-90 / 5-40 / 1-15 /
  // 30-90），CLI 与 UI 的校验口径一致。
  const days = (v: string | undefined) => {
    if (v === undefined || v.trim() === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n * 24 * 3600 * 1000 : NaN;
  };
  const pct = (v: string | undefined, min: number, max: number) => {
    if (v === undefined || v.trim() === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n / 100 : NaN;
  };
  const half = days(process.env.PURE_MEMORY_HALF_LIFE_DAYS);
  const grace = days(process.env.PURE_MEMORY_DORMANT_GRACE_DAYS);
  const active = pct(process.env.PURE_MEMORY_ACTIVE_MIN, 10, 90);
  const dormant = pct(process.env.PURE_MEMORY_DORMANT_MAX, 5, 40);
  const floor = pct(process.env.PURE_MEMORY_DELETE_FLOOR, 1, 15);
  const similarity = pct(process.env.PURE_MEMORY_SUPERSEDE_SIMILARITY, 30, 90);
  if (!Number.isNaN(half)) cfg.recencyHalfLifeMs = half;
  if (!Number.isNaN(grace)) cfg.dormantGraceMs = grace;
  if (!Number.isNaN(active)) cfg.activeMin = active;
  if (!Number.isNaN(dormant)) cfg.dormantMax = dormant;
  if (!Number.isNaN(floor)) cfg.deleteFloor = floor;
  if (!Number.isNaN(similarity)) cfg.supersedeSimilarity = similarity;
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

export const evolutionCfg = cliEvolutionConfig();

// ── Defaults ──

// Elastic by default: no hard caps are set, so the agent is never hard-stopped
// mid-task by a step / token / time limit — it runs to completion. maxTurns is
// a soft "warn once" threshold only; raise it so very long tasks don't even warn.
export const DEFAULT_BUDGET: BudgetConfig = {
  maxTurns: 1000,
  maxTotalTokens: 4_000_000,
  maxExecutionTime: 7_200_000,
  warningThreshold: 0.9,
  graceTurns: 3,
};

// Single source of truth for the CLI's permission stance. CLI is invoked by a
// human who has already read the prompt — they own the consequences of ordinary
// tool calls, so we auto-approve by default. `--prompt-on-tool` (handled in
// parseArgs) inverts this for users who want the original interactive y/n/a flow.
// Request-risk assessments no longer flip the stance (2026-10-10, 修「做着做
// 着突然没权限」）：高风险轮照常自动放行、风险提示行照打；唯一的交互门是
// dangerLevel==='danger' 的操作本身（createCliPermissionHandler 的 carve-out）
// ——对破坏性操作的护栏是操作分级，不是模型的每轮判词。
// 刀 5（人格轨道）：这个默认值现在由**当前活跃性格内核**给出。默认内核
// （老手快线）的确认倾向是 auto，所以上面的立场逐字不变；把「工匠慢线」放在
// 台上时它的确认倾向是 confirm，终端默认就该逐步问——那是那个内核的定义，
// 不是全局默认被改了（蓝图 §4 红线 4）。函数而非常量：宿主注入活跃内核晚于
// 模块加载，常量会在那一刻之前就被固化。
export function defaultCliAutoApprove(): boolean {
  return activeCharacterProfile().decision.confirmTendency.permissionMode === 'auto';
}

/**
 * 活跃性格内核 id 的取值级次：`--character <id>` > config.json。`--character`
 * 后面不带值时 flag 解析器给的是字面 'true'（见 cli.ts 的 parseArgs），那不是
 * 合法 id，当没给。返回值交给 `setActiveCharacterProfile()`——认不出的 id 由它
 * 挡下（保持默认内核），本函数不管校验。
 */
export function resolveCharacterProfileId(
  flagValue: string | undefined,
  configured: string | undefined,
): string | undefined {
  const picked = flagValue && flagValue !== 'true' ? flagValue : undefined;
  return picked ?? configured;
}
