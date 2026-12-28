// src/shared/providers.ts
import type { ToolDefinition } from './types';
import { estimateTextTokens } from './tokenEstimate';
import { modelCapabilitySummary, resolveModelCapability } from './modelCapabilities';
import type { ProbedCapability } from './capabilityProbe';
import { probedCapabilityKey } from './capabilityProbe';

// Declarative registry of supported LLM providers — the single source of
// truth for provider ids, display labels and default models, shared by the
// GUI (settings panel, sidebar, chat) and the CLI so the values never drift.
// Adding a new provider is a one-file change: add an entry here, its i18n
// labels in shared/i18n.ts and — if it should appear in the GUI dropdown — a
// matching <option> in index.html.

export type ProviderId =
  | 'deepseek-openai'
  | 'qwen'
  | 'glm'
  | 'moonshot'
  | 'anthropic'
  | 'minimax'
  | 'openai'
  | 'openrouter'
  | 'nvidia';

export interface PromptBudgetConfig {
  provider?: string;
  model?: string;
  contextWindowTokens?: number;
  outputReserveTokens?: number;
  safetyMarginTokens?: number;
  /** Tokens already consumed by an assembled system prompt. */
  usedInputTokens?: number;
  /** W1b-1 自探测的缓存读数（config.json `capabilityProbes`）。插在
   * manifest 之后、保守回落之前——探测只填 manifest 的空档，不推翻族
   * 知识（一次探测读数不该盖过厂商策展值）。 */
  probedBudget?: { contextWindowTokens: number; outputReserveTokens?: number };
}

export interface ResolvedPromptBudget {
  provider?: string;
  model?: string;
  contextWindowTokens: number;
  outputReserveTokens: number;
  safetyMarginTokens: number;
  availableInputTokens: number;
  source: 'override' | 'provider-model' | 'probed' | 'fallback';
}

const PROMPT_BUDGET_FALLBACK = {
  // 2026-11-17 出厂基线上调：原 32k/4096 是 2025 年的保守值——未识别模型
  // 几乎必然 ≥128k 输入（免费/中转托管模型也一样），32k 兜底让压缩在
  // ~2 万 token 就开闸（真机判例：xingchen free 每回合弹「上下文快到顶」）；
  // 输出 4096 则会让思考型未知模型把预算烧在暗推理上、可见回答为空
  // （chat.ts 的 deepseek 判例同因）。乐观误判的代价有界：context 类拒绝
  // 会现场解析真实上限并当轮自愈（parseProviderContextLimit 覆盖中英文
  // 报文），设置页连通性测试也会把真实读数写进 capabilityProbes；本地
  // 运行时不受影响——ollama/lmstudio 有自己的保守规则（主机约束）。
  contextWindowTokens: 131_072,
  outputReserveTokens: 8_192,
  safetyMarginTokens: 1_024,
};

/** Output reserve may claim at most this share of the window; the rest stays input. */
const OUTPUT_RESERVE_MAX_SHARE = 0.75;
/** 小窗口（本地/自建端点常见的 4k–16k）分法：输出只拿 25%，把大头留给输入。
 *
 * 2026-12-10 判例：自定义 provider 的窗口只有 16k，输出侧继承了出厂 8192
 * （50%），可用输入只剩 7168，而纯的系统提示词 + 工具清单本身约 6100 token——
 * 新会话只发一句 hello 也越过 85% 软线，弹出「上下文用得比较多，正在腾挪
 * 空间」，可压缩削不掉系统前缀，压完仍是同一份超线载荷，随后请求被端点拒绝。
 * 只对**没有被成对声明**的预留生效（显式给 reserve，或窗口与 reserve 同来自
 * 族表/端点探测，都是成对意图）；族默认配对与显式成对值逐字节不变。
 * 1024 是输出地板：再小的窗口也要给模型留出说话的空间。 */
const SMALL_WINDOW_TOKENS = 32_768;
const SMALL_WINDOW_OUTPUT_SHARE = 0.25;
const SMALL_WINDOW_MIN_OUTPUT = 1_024;
/** 极窄窗口（2k 及以下）的输出份额上限：1024 的输出地板在 2048 窗口上就等于
 *  半个窗口，再扣 1024 安全余量后可用输入精确归零（被 `Math.max(1, …)`
 *  兜成 1 token）。输出最多占一半，另一半才留给输入。 */
const SMALL_WINDOW_MAX_OUTPUT_SHARE = 0.5;
/** 极窄窗口的输入地板（窗口的 25%，最多 512）：没有它，2k 窗口的可用输入
 *  只剩 1 token——装配层会把整份系统提示词判成超预算并全部剥掉，GUI 里只
 *  看到「窗口装不下」而没有任何可发内容。地板从安全余量里让，安全余量是
 *  估算误差的缓冲，不是硬需求；输出预留不因此低于上面那个地板之外的分配。 */
const SMALL_WINDOW_MIN_INPUT = 512;
const SMALL_WINDOW_INPUT_SHARE = 0.25;
/** 显式窗口的输出预留份额（2026-11-17 全 provider 审计）：用户把窗口显式
 *  调小是对**输入预算**的表达，族里动辄 128k 的输出天花板不该原样跟着
 *  扣（150k 窗口 − 131k 预留 = 输入只剩 36k 的真机判例）。显式窗口小于
 *  族窗口时，输出预留夹到窗口的 1/4——每回合的真实输出远小于此，而
 *  输入+max_tokens ≤ 窗口的不变量照旧成立（availableInput 就是按同一
 *  个预留扣出来的）。
 *
 *  这里不设「输出保底 32768」（2026-12-10 复核判例）：32k 窗口上保底把
 *  输出顶到 24576，可用输入只剩 7168，而系统提示词 + 工具清单约 6.9k——
 *  窗口从 32767 加到 32768，可用输入反而从 23552 掉到 7168（−69.6%），
 *  而「32k」正是用户手填窗口时最常敲的值。1/4 份额在 131072 以下一律
 *  小于 32768，保底只可能在窗口 ≥ 131072 时生效，那时 1/4 已够到保底，
 *  等于从不生效：与其留一条永不触发的规则，不如让输出随窗口线性增长，
 *  可用输入随之单调，任何窗口都不会被挤到装不下系统前缀。 */
const EXPLICIT_WINDOW_OUTPUT_SHARE = 0.25;

/**
 * Per-family budget defaults = each model generation's published maximums
 * (blank settings input inherits these). The knowledge now lives in the
 * capability manifest (src/shared/modelCapabilities.ts) — one ordered rule
 * table shared with the reasoning/vision traits, so adding a model generation
 * is a data edit instead of a third hand-written branch. Verified against
 * 2026-08 vendor docs; where a ceiling claim came from a single source the
 * request cap sits one safe tier below it, because max_tokens is validated
 * server-side and an over-ceiling cap fails EVERY request.
 */
function promptBudgetDefaults(provider: string, model: string): { contextWindowTokens: number; outputReserveTokens: number } | undefined {
  return resolveModelCapability(provider, model).budget;
}

/** Effective budget defaults for the settings placeholders: the model
 * family's published maximums, or the conservative fallback for unknown
 * models. Blank settings inputs inherit exactly these numbers. */
export function promptBudgetDefaultFor(provider: string, model: string): { contextWindowTokens: number; outputReserveTokens: number } {
  const defaults = promptBudgetDefaults(provider, model);
  return {
    contextWindowTokens: defaults?.contextWindowTokens ?? PROMPT_BUDGET_FALLBACK.contextWindowTokens,
    outputReserveTokens: defaults?.outputReserveTokens ?? PROMPT_BUDGET_FALLBACK.outputReserveTokens,
  };
}

export function resolvePromptBudget(config: PromptBudgetConfig = {}): ResolvedPromptBudget {
  const provider = config.provider?.trim() || undefined;
  const model = config.model?.trim() || undefined;
  const defaults = provider || model
    ? promptBudgetDefaults(provider ?? '', model ?? '')
    : undefined;
  const hasOverride = config.contextWindowTokens !== undefined
    || config.outputReserveTokens !== undefined
    || config.safetyMarginTokens !== undefined;
  // 输出预留的一个值两个角色（2026-11-17 审计定性）：发送侧 max_tokens
  // （该模型的输出天花板，族知识是厂商发布的真实上限）+ 输入预算扣减。
  // 溯源顺序不变：显式 > 族 > 探测 > 通用兜底。
  // 误配对根因（真机判例 2026-11-17：custom001 显式 window=150000 时
  // 继承了 deepseek 家族 131072 的输出预留——那是配 1M 家族窗口的——被
  // 75% 上限夹到 112500 后可用输入只剩 36476，85% 触发线每回合都被真实
  // 载荷越过，「上下文快到顶了」每回合都弹）：
  //   · 显式窗口（用户只表达输入预算）不整体继承族/探测预留——输出侧仍
  //     受族天花板封顶（gpt-4o 的 16k 不会被抬到 1/4 份额），但按窗口份额
  //     分（EXPLICIT_WINDOW_OUTPUT_SHARE），输入侧保住四分之三；
  //   · 没有显式窗口时族配对原样保留（缺省路径行为逐字节不变）；
  //   · 显式给预留的用户成对意图原样生效；75% 上限护栏只对显式预留与
  //     缺省路径继续兜底（防 availableInput=1 的最后一道，与继承无关）。
  const windowIsExplicit = config.contextWindowTokens !== undefined;
  const contextWindowTokens = Math.max(1, config.contextWindowTokens ?? defaults?.contextWindowTokens ?? config.probedBudget?.contextWindowTokens ?? PROMPT_BUDGET_FALLBACK.contextWindowTokens);
  const outputCeiling = config.outputReserveTokens
    ?? defaults?.outputReserveTokens
    ?? config.probedBudget?.outputReserveTokens
    ?? PROMPT_BUDGET_FALLBACK.outputReserveTokens;
  // 显式窗口的输出份额带 1024 地板，保证极窄窗口上输出仍有说话空间。
  const explicitWindowOutputReserve = Math.min(
    outputCeiling,
    Math.max(SMALL_WINDOW_MIN_OUTPUT, Math.floor(contextWindowTokens * EXPLICIT_WINDOW_OUTPUT_SHARE)),
  );
  // 显式窗口「重申」族窗口（≥ 族默认）时按族配对分：用户把设置框填成与
  // 占位符相同的值时，语义上等于留空。此前它仍走「只表达输入预算」的显式
  // 分支，moonshot-v1-8k 填 8192 输出从族配对的 4096 砍到 2048——与注释和
  // 测试里「显式窗口 ≥ 族窗口时不夹」的承诺相反（审查判例 2026-12-10）。
  // 只对比族默认（manifest），不比探测读数：探测是端点事实，不是用户承诺。
  const restatesFamilyWindow = windowIsExplicit
    && defaults?.contextWindowTokens !== undefined
    && contextWindowTokens >= defaults.contextWindowTokens;
  const pairedOutputReserve = windowIsExplicit && config.outputReserveTokens === undefined && !restatesFamilyWindow
    ? explicitWindowOutputReserve
    : outputCeiling;
  // An output reserve equal to the whole window — a mis-paired combination,
  // e.g. a 128_000 provider-level window override meeting glm's 128_000
  // default reserve — resolves to availableInputTokens = 1 and strips every
  // assembled fragment. No shipped default exceeds 75% (the highest is
  // minimax at 64%), so that cap only fires on mis-paired combinations.
  //
  // 小窗口上 75% 仍不够：16k 窗口继承出厂 8192 输出 + 1024 安全余量只剩
  // 7168 输入，而系统提示词本身就有约 5300 token + 工具清单约 780——一句
  // hello 即越过 85% 触发线。未成对声明的预留在小窗口上按 25% 分，输入侧
  // 才有真实工作余量；成对声明（显式 reserve、族配对、端点探测自带 reserve）
  // 保持原份额不变。
  const reserveIsPaired = config.outputReserveTokens !== undefined
    || restatesFamilyWindow
    || (!windowIsExplicit && defaults?.outputReserveTokens !== undefined)
    || (!windowIsExplicit && config.probedBudget?.outputReserveTokens !== undefined);
  const smallWindowSharePath = contextWindowTokens < SMALL_WINDOW_TOKENS && !reserveIsPaired;
  const reserveShareCap = smallWindowSharePath
    ? Math.min(
        Math.max(SMALL_WINDOW_MIN_OUTPUT, Math.floor(contextWindowTokens * SMALL_WINDOW_OUTPUT_SHARE)),
        Math.floor(contextWindowTokens * SMALL_WINDOW_MAX_OUTPUT_SHARE),
      )
    : Math.max(1, Math.floor(contextWindowTokens * OUTPUT_RESERVE_MAX_SHARE));
  const outputReserveTokens = Math.max(0, Math.min(pairedOutputReserve, reserveShareCap));
  const smallWindowInputFloor = smallWindowSharePath
    ? Math.min(SMALL_WINDOW_MIN_INPUT, Math.floor(contextWindowTokens * SMALL_WINDOW_INPUT_SHARE))
    : 0;
  const usedInputTokens = Math.max(0, config.usedInputTokens ?? 0);
  // 安全余量要给输入让出最后 1 token：非法窗口（0 / 负数被上面夹成 1）上
  // 余量兜底为 1、输入兜底为 1，三段和会变成 2 > 窗口，破坏「三段精确
  // 等于窗口」的不变量（审查判例 2026-12-10）。合法窗口上 `Math.max(1, …)`
  // 的输入兜底本来就不会触发，这一项对它们逐字节无影响。
  let safetyMarginTokens = Math.max(0, Math.min(
    config.safetyMarginTokens ?? PROMPT_BUDGET_FALLBACK.safetyMarginTokens,
    Math.max(0, contextWindowTokens - outputReserveTokens - 1),
  ));
  // 极窄窗口的输入地板从安全余量里让（见 SMALL_WINDOW_MIN_INPUT 注释）；
  // 安全余量让完还不够时可用输入停在 1 是物理事实，不再从输出侧抢。
  const rawInputTokens = contextWindowTokens - outputReserveTokens - safetyMarginTokens - usedInputTokens;
  if (rawInputTokens < smallWindowInputFloor) {
    safetyMarginTokens = Math.max(0, safetyMarginTokens - (smallWindowInputFloor - rawInputTokens));
  }
  const availableInputTokens = Math.max(
    1,
    contextWindowTokens - outputReserveTokens - safetyMarginTokens - usedInputTokens,
  );
  return {
    provider,
    model,
    contextWindowTokens,
    outputReserveTokens,
    safetyMarginTokens,
    availableInputTokens,
    source: hasOverride ? 'override' : defaults ? 'provider-model' : config.probedBudget ? 'probed' : 'fallback',
  };
}

/** Fast, conservative CJK-aware estimate shared by prompt and history budgets. */
export function estimatePromptTokens(text: string): number {
  return estimateTextTokens(text);
}

/**
 * Estimate the tokens sent outside the messages array for function/tool
 * schemas. Providers serialize these definitions separately, so message-only
 * accounting is not enough to protect a real context window.
 */
export function estimateToolDefinitionTokens(tools: readonly ToolDefinition[] = []): number {
  if (tools.length === 0) return 0;
  return estimatePromptTokens(JSON.stringify(tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.input_schema,
  }))));
}

/**
 * A user-defined OpenAI-compatible provider (Settings → LLM → 添加自定义供应商).
 * Unlike the built-in registry above, custom providers are persisted per-user
 * (GUI: PureConfig.customProviders in localStorage; CLI: ~/.pure/config.json)
 * and may be keyless — local endpoints like Ollama / LM Studio need no API key,
 * in which case the Authorization header is omitted entirely.
 */
export interface CustomProvider {
  /** Optional provider/model-specific context metadata for custom endpoints. */
  contextWindowTokens?: number;
  outputReserveTokens?: number;
  safetyMarginTokens?: number;
  modelBudgets?: Record<string, {
    contextWindowTokens?: number;
    outputReserveTokens?: number;
    safetyMarginTokens?: number;
    /** Reasoning-effort setting for THIS model (same row as the budgets —
     * deepseek-v4-flash vs deepseek-v4-pro differ). */
    reasoningEffort?: ReasoningEffortSetting;
  }>;
  /** Stable slug used as the provider id (e.g. 'ollama', 'openrouter'). */
  id: string;
  /** Display name (e.g. 'Ollama (local)'). */
  name: string;
  /** OpenAI-compatible base URL (e.g. http://localhost:11434/v1). */
  baseURL: string;
  /**
   * Wire protocol for this endpoint ('openai' / 'anthropic'); unset or 'auto'
   * detects from the URL (see protocolForURL). Lets an Anthropic-compatible
   * endpoint live on an arbitrary URL (proxy / mirror) without a /anthropic
   * path segment.
   */
  protocol?: LLMProtocol;
  /** Suggested models, comma-separated in the settings form. */
  models: string[];
  /** Optional display names per model id (model id → human label). */
  modelNames?: Record<string, string>;
  /** Default model used when config.model is empty. */
  defaultModel: string;
  /** API key when the endpoint requires one; empty = keyless (local). */
  apiKey: string;
  /** True when the key lives in Rust secrets (desktop) instead of storage. */
  hasApiKey: boolean;
  /** True for local endpoints (Ollama / LM Studio) that need no API key. */
  local?: boolean;
  /**
   * 透传到请求体顶层的额外字段（JSON 对象）。Windows 上 WorkBuddy 的兼容
   * 端点必须在顶层显式带 `enable_thinking: true` 才流式吐 `reasoning_content`；
   * 各家自定义端点的思考开关又不统一，按 provider 行开放透传比硬编码厂商名
   * 稳。被端点 400 拒收的键由 paramRejectionHeal 记账撤参，不打断回合。
   */
  extraBody?: Record<string, unknown>;
  /**
   * API Key 是否必须（设置面板 apiKey 旁的 toggle）。false = 非必须：没有
   * key 也算已配置（进模型列表、可发起回合），请求不带鉴权头。缺省 = 必须
   * （local 预设与 loopback 端点本来就按非必须处理，无需写此字段）。
   */
  keyRequired?: boolean;
  /**
   * True when this provider exposes an OpenAI-compatible text-to-image API
   * (`/images/generations`). When enabled, the GUI registers a generate_image
   * tool and tells the model to use it for image requests instead of ```svg
   * blocks (which remain the automatic fallback when disabled / unavailable).
   */
  imageGen?: boolean;
  /**
   * The provider's text-to-image model id (e.g. 'gpt-image-1', 'dall-e-3').
   * When unset but imageGen is true, the chat model itself is used if its name
   * looks like an image model, otherwise 'gpt-image-1'.
   */
  imageGenModel?: string;
}

/**
 * Per-provider overrides for BUILT-IN providers (config v10). Custom providers
 * already carry their own name/baseURL/key on their entry, so this map only
 * holds user edits for the built-ins (deepseek-openai / qwen / glm, …): a
 * custom display name, a custom endpoint (proxy / mirror), and a per-provider
 * API key. Desktop keys live in Rust secrets under `llm.apiKey.<id>` (same
 * slot scheme as custom providers) and never round-trip through storage.
 */
export type LLMProtocol = 'openai' | 'anthropic' | 'auto';

export interface ProviderOverride {
  /** Wire protocol used by this provider endpoint; auto detects from the URL. */
  protocol?: LLMProtocol;
  /** Custom display name shown on the card / summary instead of the i18n label. */
  name?: string;
  /** Custom OpenAI-compatible base URL overriding the registry default. */
  baseURL?: string;
  /** Provider-wide context window fallback. */
  contextWindowTokens?: number;
  /** Provider-wide maximum output-token fallback. */
  outputReserveTokens?: number;
  /** Provider-wide safety margin kept outside the input and output budgets. */
  safetyMarginTokens?: number;
  /** Model-specific budget overrides keyed by model id. */
  modelBudgets?: Record<string, {
    contextWindowTokens?: number;
    outputReserveTokens?: number;
    safetyMarginTokens?: number;
    /** Reasoning-effort setting for THIS model (same row as the budgets —
     * deepseek-v4-flash vs deepseek-v4-pro differ). */
    reasoningEffort?: ReasoningEffortSetting;
  }>;
  /** Browser-mode per-provider API key (desktop keeps it in Rust secrets). */
  apiKey?: string;
  /** True when the key lives in Rust secrets under `llm.apiKey.<id>`. */
  hasApiKey?: boolean;
  /**
   * API Key 是否必须（同 CustomProvider.keyRequired：false = 非必须，无 key
   * 也算已配置）。缺省 = 必须；override 指向 loopback 端点时同按非必须处理。
   */
  keyRequired?: boolean;
}

/**
 * One-click Ollama preset (Settings → LLM → Ollama 一键预设). Uses the
 * OpenAI-compatible endpoint of a local Ollama daemon (default port 11434) and
 * a set of common coding-oriented tags — the user can edit models later.
 */
export const OLLAMA_PRESET: CustomProvider = {
  id: 'ollama',
  name: 'Ollama (local)',
  baseURL: 'http://localhost:11434/v1',
  models: ['qwen2.5-coder:7b', 'llama3.1:8b', 'deepseek-r1:8b'],
  defaultModel: 'qwen2.5-coder:7b',
  apiKey: '',
  hasApiKey: false,
  local: true,
};

/**
 * Quick-add presets for popular OpenAI-compatible cloud endpoints (Settings →
 * LLM → 快捷预设). Each is a plain CustomProvider the user can tweak before
 * saving; keyed entries (OpenAI / OpenRouter / NVIDIA NIM) need an API key,
 * local Ollama works keyless.
 */
export const OPENAI_PRESET: CustomProvider = {
  id: 'openai',
  name: 'OpenAI',
  baseURL: 'https://api.openai.com/v1',
  models: ['gpt-4o-mini', 'gpt-4o', 'o3-mini'],
  defaultModel: 'gpt-4o-mini',
  apiKey: '',
  hasApiKey: false,
  // The OpenAI API key also authorizes the Images API, so the preset ships
  // with text-to-image enabled (gpt-image-1) — image requests then render as
  // real <img> cards instead of SVG. Users can turn it off or pick dall-e-3.
  imageGen: true,
  imageGenModel: 'gpt-image-1',
};

export const OPENROUTER_PRESET: CustomProvider = {
  id: 'openrouter',
  name: 'OpenRouter',
  baseURL: 'https://openrouter.ai/api/v1',
  models: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4', 'deepseek/deepseek-r1'],
  defaultModel: 'openai/gpt-4o-mini',
  apiKey: '',
  hasApiKey: false,
};

export const NVIDIA_PRESET: CustomProvider = {
  id: 'nvidia',
  name: 'NVIDIA NIM',
  baseURL: 'https://integrate.api.nvidia.com/v1',
  models: ['meta/llama-3.1-8b-instruct', 'deepseek-ai/deepseek-r1', 'mistralai/mixtral-8x7b-instruct'],
  defaultModel: 'meta/llama-3.1-8b-instruct',
  apiKey: '',
  hasApiKey: false,
};

/** All one-click presets (Settings → LLM → 快捷预设), keyed by slug. */
export const CUSTOM_PRESETS: readonly CustomProvider[] = [
  OLLAMA_PRESET,
  OPENAI_PRESET,
  OPENROUTER_PRESET,
  NVIDIA_PRESET,
];

export interface ProviderDef {
  id: ProviderId;
  /** Short label for the sidebar / status bar / context panel. */
  label: string;
  /** Default model used when config.model is empty (placeholder + fallback). */
  defaultModel: string;
  /**
   * Default model library shown when the user hasn't customized the list yet
   * (Settings → LLM → provider card → 模型库). First entry == defaultModel.
   */
  models: string[];
  /** i18n key for the full display name in settings dropdowns. */
  i18nKey: string;
  /** Default API base URL. */
  baseURL: string;
  /** Default wire protocol for this provider. */
  protocol: Exclude<LLMProtocol, 'auto'>;
  /**
   * DeepSeek-family providers share the same API base / budget tuning; other
   * providers get their own (larger) token budget (see ui/chat.ts).
   */
  deepSeekFamily: boolean;
  /**
   * Built-in text-to-image model (OpenAI /images/generations). When set, the
   * provider exposes the generate_image tool like a custom provider with
   * imageGen enabled.
   */
  imageGenModel?: string;
}

export const PROVIDERS: readonly ProviderDef[] = [
  { id: 'deepseek-openai', label: 'DeepSeek', defaultModel: 'deepseek-flash', models: ['deepseek-flash', 'deepseek-v4-pro'], i18nKey: 'provider.deepseek-openai', baseURL: 'https://api.deepseek.com', protocol: 'openai', deepSeekFamily: true },
  { id: 'qwen', label: 'Qwen', defaultModel: 'qwen3-coder-next', models: ['qwen3-coder-next', 'qwen3-max'], i18nKey: 'provider.qwen', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol: 'openai', deepSeekFamily: false },
  { id: 'glm', label: 'GLM', defaultModel: 'glm-5.3-flash', models: ['glm-5.3-flash', 'glm-5.3', 'glm-5.2', 'glm-5.2-flash'], i18nKey: 'provider.glm', baseURL: 'https://api.z.ai/api/coding/paas/v4', protocol: 'openai', deepSeekFamily: false },
  { id: 'moonshot', label: 'Moonshot', defaultModel: 'kimi-k3', models: ['kimi-k3', 'kimi-k2.6'], i18nKey: 'provider.moonshot', baseURL: 'https://api.moonshot.cn/v1', protocol: 'openai', deepSeekFamily: false },
  { id: 'minimax', label: 'MiniMax', defaultModel: 'MiniMax-M2.7', models: ['MiniMax-M2.7', 'MiniMax-M2'], i18nKey: 'provider.minimax', baseURL: 'https://api.minimaxi.com/anthropic', protocol: 'anthropic', deepSeekFamily: false },
  { id: 'anthropic', label: 'Anthropic', defaultModel: 'claude-sonnet-5', models: ['claude-sonnet-5', 'claude-sonnet-4-5', 'claude-opus-5', 'claude-haiku-5'], i18nKey: 'provider.anthropic', baseURL: 'https://api.anthropic.com/v1', protocol: 'anthropic', deepSeekFamily: false },
  { id: 'openai', label: 'OpenAI', defaultModel: 'gpt-5.2', models: ['gpt-5.2', 'gpt-4o-mini', 'o3-mini'], i18nKey: 'provider.openai', baseURL: 'https://api.openai.com/v1', protocol: 'openai', deepSeekFamily: false, imageGenModel: 'gpt-image-1' },
  { id: 'openrouter', label: 'OpenRouter', defaultModel: 'openai/gpt-4o-mini', models: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4', 'deepseek/deepseek-r1'], i18nKey: 'provider.openrouter', baseURL: 'https://openrouter.ai/api/v1', protocol: 'openai', deepSeekFamily: false },
  { id: 'nvidia', label: 'NVIDIA', defaultModel: 'meta/llama-3.1-8b-instruct', models: ['meta/llama-3.1-8b-instruct', 'deepseek-ai/deepseek-r1', 'mistralai/mixtral-8x7b-instruct'], i18nKey: 'provider.nvidia', baseURL: 'https://integrate.api.nvidia.com/v1', protocol: 'openai', deepSeekFamily: false },
];

const PROVIDER_BY_ID = new Map<string, ProviderDef>(PROVIDERS.map((p) => [p.id, p]));

/** True when `value` is a known provider id (narrows to ProviderId). */
export function isProviderId(value: string): value is ProviderId {
  return PROVIDER_BY_ID.has(value);
}

// ── Custom-provider resolution (built-ins + user-defined, same lookups) ──

/** Find a custom provider by id (undefined when absent). */
export function customProviderFor(
  customs: readonly CustomProvider[] | undefined | null,
  id: string | undefined | null,
): CustomProvider | undefined {
  if (!customs || !id) return undefined;
  return customs.find((p) => p.id === id);
}

/** Return the next stable id for a manually added custom provider. */
export function nextCustomProviderId(
  customs: readonly Pick<CustomProvider, 'id'>[] | undefined | null,
): string {
  const used = new Set((customs ?? []).map((provider) => provider.id));
  for (let n = 1; n <= 999; n += 1) {
    const id = `custom${String(n).padStart(3, '0')}`;
    if (!used.has(id)) return id;
  }
  throw new Error('No available custom provider id');
}

/** 校验自定义供应商 ID：非空、字符合法、不与内置或其他自定义供应商重复。
 *  ID 会进密钥槽名（llm.apiKey.<id>）、探测缓存键（<id>::<model>）与代理直连名单，
 *  带空格/斜杠/冒号的 ID 会让这些键解析错位，所以只许字母、数字、连字符、下划线，
 *  必须以字母或数字开头，最长 64 字符。返回 trim 后的 id，调用方据此落盘。 */
export const CUSTOM_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function validateCustomProviderId(
  raw: string,
  customs: readonly Pick<CustomProvider, 'id'>[] | undefined | null,
  currentId?: string,
): { ok: true; id: string } | { ok: false; reason: 'empty' | 'duplicate' | 'invalid' } {
  const id = raw.trim();
  if (!id) return { ok: false, reason: 'empty' };
  if (!CUSTOM_PROVIDER_ID_PATTERN.test(id)) return { ok: false, reason: 'invalid' };
  if (isProviderId(id)) return { ok: false, reason: 'duplicate' };
  if ((customs ?? []).some((provider) => provider.id === id && provider.id !== currentId)) {
    return { ok: false, reason: 'duplicate' };
  }
  return { ok: true, id };
}

/** 2026-12-15：token 上限改由模型能力清单/端点探测自动给出，UI 不再提供手填。
 *  旧版 UI 写进 modelBudgets 的窗口/输出值会继续覆盖最优默认值，加载配置时
 *  在 GUI（ui/config）与 CLI（cliConfig）两条路径都清掉它们，保留同区的
 *  reasoningEffort 与 safetyMarginTokens。返回是否真的改了配置（决定是否回写）。
 *  供应商级（非按模型）的 token 字段不在清理范围：那是配置文件级的手工调参口。 */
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

export function scrubLegacyModelTokenBudgets(cfg: {
  customProviders?: readonly { modelBudgets?: Record<string, StoredModelBudget> }[] | null;
  providerOverrides?: Record<string, { modelBudgets?: Record<string, StoredModelBudget> }> | null;
}): boolean {
  let changed = false;
  for (const entry of cfg.customProviders ?? []) {
    if (scrubModelBudgets(entry)) changed = true;
  }
  for (const override of Object.values(cfg.providerOverrides ?? {})) {
    if (scrubModelBudgets(override)) changed = true;
  }
  return changed;
}

/** Find a built-in provider override by id (undefined when absent). */
export function providerOverrideFor(
  overrides: Record<string, ProviderOverride> | undefined | null,
  id: string | undefined | null,
): ProviderOverride | undefined {
  if (!overrides || !id) return undefined;
  const override = overrides[id];
  if (!override) return undefined;
  // An all-empty override is a stale tombstone — treat it as absent.
  // keyRequired 例外（2026-11-10）：false 是用户的「非必须」决策，单独存在
  // 时是真配置不是墓碑，绝不能折叠掉。
  if (!override.protocol && !override.name && !override.baseURL
    && override.contextWindowTokens === undefined
    && override.outputReserveTokens === undefined
    && override.safetyMarginTokens === undefined
    && !override.modelBudgets
    && override.keyRequired === undefined
    && !override.apiKey && !override.hasApiKey) {
    return undefined;
  }
  return override;
}

/** 端点比较前归一化：尾斜杠与 host 大小写不改变端点身份。严格字符串相等
 *  会把「只补了一个 /」的健康读数作废（审查判例 2026-12-10），用户随后回落
 *  出厂窗口、压缩提前开闸，而且无从归因。只做 URL 语义上等价的两件事：
 *  host 小写、去尾斜杠；path 大小写不动（`/V1` 与 `/v1` 在不同网关上不是
 *  同一个端点），query 原样保留。非法 URL 退化成只去尾斜杠。 */
export function normalizeEndpoint(endpoint: string | undefined): string | undefined {
  if (!endpoint) return endpoint;
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  } catch {
    return endpoint.replace(/\/+$/, '');
  }
}

/** Build a budget input from persisted custom-provider metadata. `probed` 是
 * config.json `capabilityProbes` 的缓存（W1b-1 自探测）：manifest 没档的
 * 组合才消费它，且端点与探测时不一致即作废——窗口是端点的事实，换了
 * 端点旧读数就是别人的窗口。 */
export function promptBudgetForProvider(
  customs: readonly CustomProvider[] | undefined | null,
  provider: string | undefined,
  model: string | undefined,
  overrides?: Record<string, ProviderOverride> | null,
  probed?: Record<string, ProbedCapability> | null,
): PromptBudgetConfig {
  const custom = customProviderFor(customs, provider);
  const normalizedModel = model?.trim() || undefined;
  const modelOverride = normalizedModel ? custom?.modelBudgets?.[normalizedModel] : undefined;
  const providerOverride = providerOverrideFor(overrides, provider);
  const builtinModelOverride = normalizedModel ? providerOverride?.modelBudgets?.[normalizedModel] : undefined;
  const probe = normalizedModel && provider && probed ? probed[probedCapabilityKey(provider, normalizedModel)] : undefined;
  const currentEndpoint = custom?.baseURL ?? providerOverride?.baseURL ?? PROVIDER_BY_ID.get(provider ?? '')?.baseURL;
  const probeUsable = probe && (!probe.endpoint || !currentEndpoint
    || normalizeEndpoint(probe.endpoint) === normalizeEndpoint(currentEndpoint)) ? probe : undefined;
  return {
    provider,
    model: normalizedModel,
    contextWindowTokens: modelOverride?.contextWindowTokens
      ?? custom?.contextWindowTokens
      ?? builtinModelOverride?.contextWindowTokens
      ?? providerOverride?.contextWindowTokens,
    outputReserveTokens: modelOverride?.outputReserveTokens
      ?? custom?.outputReserveTokens
      ?? builtinModelOverride?.outputReserveTokens
      ?? providerOverride?.outputReserveTokens,
    safetyMarginTokens: modelOverride?.safetyMarginTokens
      ?? custom?.safetyMarginTokens
      ?? builtinModelOverride?.safetyMarginTokens
      ?? providerOverride?.safetyMarginTokens,
    ...(probeUsable?.contextWindowTokens ? { probedBudget: { contextWindowTokens: probeUsable.contextWindowTokens, outputReserveTokens: probeUsable.outputReserveTokens } } : {}),
  };
}

/** The model-visible budget snapshot for sys_info's live-settings line
 *  (2026-11-03 定调：设置自愈的裁决权归模型，pure 只补感知手脚——现状可见
 *  +知识可查+改了真生效；何时调、调成多少全部归模型)。一行 ASCII 说清三件
 *  事：本会话实际跑的值（promptBudgetForProvider 从 config.json 捡到的配置
 *  经 resolvePromptBudget 解析）、这个模型的家族天花板（认不认识）、去哪调。
 *  `scope` 必须按面说真话（说明句=行为判据判例）：GUI 回合边界活检热生效，
 *  CLI 启动时装配一次 config，改了要新会话才生效。 */
export function promptBudgetLiveLine(
  customs: readonly CustomProvider[] | undefined | null,
  provider: string | undefined,
  model: string | undefined,
  overrides?: Record<string, ProviderOverride> | null,
  scope: 'next turn' | 'next session' = 'next turn',
  probed?: Record<string, ProbedCapability> | null,
): string {
  const effective = resolvePromptBudget(promptBudgetForProvider(customs, provider, model, overrides, probed));
  const family = promptBudgetDefaultFor(provider ?? '', model ?? '');
  const source = effective.source === 'override'
    ? 'explicit-override'
    : effective.source === 'provider-model'
      ? 'family-defaults'
      : effective.source === 'probed'
        ? 'probed-from-endpoint'
        : 'conservative-fallback';
  const familyNote = effective.source === 'fallback'
    ? `family defaults unknown (model not recognized - conservative fallback window=${family.contextWindowTokens} is in effect; set an override or run a settings connectivity test to probe the endpoint if you know the real limits)`
    : effective.source === 'probed'
      ? `window probed from the endpoint's /models metadata (manifest has no family entry - set an explicit override if you know better than the endpoint)`
      : `family defaults window=${family.contextWindowTokens} outputReserve=${family.outputReserveTokens}`;
  const scopeNote = scope === 'next turn'
    ? 'applies from your next turn'
    : 'applies from your NEXT session (CLI reads config at startup)';
  const capabilityNote = modelCapabilitySummary(resolveModelCapability(provider ?? '', model ?? ''));
  return `llm budget: provider=${provider ?? 'unknown'} model=${model ?? 'unknown'} window=${effective.contextWindowTokens} outputReserve=${effective.outputReserveTokens} safetyMargin=${effective.safetyMarginTokens} source=${source}; ${familyNote}; ${capabilityNote}; tune with "providerOverrides" or "customProviders.modelBudgets" in ~/.pure/config.json - ${scopeNote}`;
}

/** True when `id` refers to a user-defined custom provider. */
export function isCustomProviderId(
  customs: readonly CustomProvider[] | undefined | null,
  id: string | undefined | null,
): boolean {
  return !!customProviderFor(customs, id);
}

// ── Text-to-image capability (generate_image tool) ──
// The GUI exposes an image-generation tool only when the connected provider /
// model actually supports it. Detection is (1) an explicit per-provider
// setting, or (2) an image-capable model name (gpt-image-*, dall-e-*, cogview*,
// flux*, gemini-*-image, …). When it is OFF — the default for DeepSeek / Qwen /
// GLM and most custom endpoints — models answer image requests with ```svg
// blocks (the SVG output contract), which stays the universal fallback.

/** Model-name patterns that indicate the model itself can generate images. */
const IMAGE_MODEL_PATTERN =
  /(?:gpt-image|dall-e|dall_e|image-1|cogview|flux|sdxl|stable-diffusion|nano-banana|imagen|gemini-[0-9.]+-[a-z-]*image|imagegen)/i;

/** True when a model id looks like a text-to-image model. */
export function isImageModelName(model: string | undefined | null): boolean {
  return !!model && IMAGE_MODEL_PATTERN.test(model.trim());
}

/**
 * True when the connected provider/model should expose the generate_image
 * tool: the custom provider explicitly enables it, or the active model name
 * matches an image-capable model. Built-in providers (deepseek/qwen/glm) only
 * light up via the model-name rule (e.g. cogview / flux names).
 */
export function imageGenEnabled(
  customs: readonly CustomProvider[] | undefined | null,
  provider: string | undefined | null,
  model: string | undefined | null,
): boolean {
  const custom = customProviderFor(customs, provider);
  if (custom?.imageGen === true) return true;
  if (custom?.imageGenModel?.trim()) return true;
  if (providerDef(provider)?.imageGenModel?.trim()) return true;
  return isImageModelName(model);
}

/**
 * The text-to-image model id used by generate_image: the provider's explicit
 * imageGenModel, else the chat model itself when it is image-capable, else the
 * provider default ('gpt-image-1'). Only meaningful when imageGenEnabled().
 */
export function imageGenModelFor(
  customs: readonly CustomProvider[] | undefined | null,
  provider: string | undefined | null,
  model: string | undefined | null,
): string {
  const custom = customProviderFor(customs, provider);
  const explicit = custom?.imageGenModel?.trim();
  if (explicit) return explicit;
  const builtin = providerDef(provider)?.imageGenModel?.trim();
  if (builtin) return builtin;
  if (isImageModelName(model)) return model!.trim();
  return 'gpt-image-1';
}

// ── Reasoning-effort capability (`reasoning_effort` request parameter) ──
// DATA, deliberately conservative: only model families from 2026 onwards are
// assumed to accept `reasoning_effort`; anything unmatched defaults to NOT
// supported (Settings → LLM can force a specific provider::model on/off).
// Adding a new family is a one-line diff here plus one test line.

export type ReasoningEffortLevel = 'low' | 'medium' | 'high';

/** 端点实测词表：各家对 reasoning_effort 的合法档位并不统一（2026-11-18
 *  真机 400 判例：DeepSeek V4.1 的 chat_template_kwargs 只收 low / high /
 *  xhigh / max / 整数 1-100——没有 medium）。命中模型的族且档位不在词表里
 *  时撤参不发：端点默认档就是「中」的最近解释，一次 400 比没旋钮贵得多。
 *  只挡已知端点；未知端点由 paramRejectionHeal 兜底（一次 400 换整会话
 *  撤参）——两层合起来才是「考虑所有的模型」。 */
const REASONING_EFFORT_VOCABULARIES: readonly { pattern: RegExp; levels: readonly ReasoningEffortLevel[] }[] = [
  { pattern: /deepseek-(?:v[4-9]|r[2-9])/i, levels: ['low', 'high'] },
];
/** Per-model reasoning setting, stored alongside the model's token budgets:
 * 'off' never sends the parameter, a concrete level forces it, and absence
 * (undefined) means auto — the 2026+ name pattern decides, then medium. */
export type ReasoningEffortSetting = 'off' | ReasoningEffortLevel;

const REASONING_EFFORT_RANK: Record<ReasoningEffortLevel, number> = { low: 1, medium: 2, high: 3 };

/** 只降不升：返回基础档与回合上限中较低的一档；任一侧 'off' 即关闭。
 *  引擎的按轮思考上限走这里，绝不把用户显式选的低档/关闭抬高。 */
export function capReasoningEffort(
  base: ReasoningEffortSetting | undefined,
  ceiling: ReasoningEffortSetting,
): ReasoningEffortSetting {
  if (base === 'off' || ceiling === 'off') return 'off';
  if (base === undefined) return ceiling;
  return REASONING_EFFORT_RANK[base] <= REASONING_EFFORT_RANK[ceiling] ? base : ceiling;
}

/** 把想要的档位适配到端点实测词表：命中原词表却不含该档时降到词表里
 *  不高于该档的最高档（DeepSeek V4.1 只收 low/high，medium 要落 low）；
 *  连低档都不收返回 undefined（不发这个参数）。 */
export function fitReasoningEffortToVocabulary(
  model: string | undefined | null,
  desired: ReasoningEffortLevel,
): ReasoningEffortLevel | undefined {
  const vocab = REASONING_EFFORT_VOCABULARIES.find((v) => v.pattern.test(model ?? ''));
  if (!vocab) return desired;
  if (vocab.levels.includes(desired)) return desired;
  const allowed = vocab.levels
    .filter((level) => REASONING_EFFORT_RANK[level] <= REASONING_EFFORT_RANK[desired])
    .sort((a, b) => REASONING_EFFORT_RANK[b] - REASONING_EFFORT_RANK[a]);
  return allowed[0];
}

/** 思考档 → Anthropic thinking budget token（与 resolveAnthropicThinkingBudget
 *  同一映射，供适配器按轮把预算只降不升）。 */
export function thinkingBudgetForEffort(level: ReasoningEffortLevel): number {
  return level === 'low' ? 4_096 : level === 'high' ? 16_384 : 8_192;
}

/** True when a model id matches a known 2026+ reasoning-capable family. The
 *  family list is part of the capability manifest, next to the budget tables
 *  it has to stay consistent with (providers.test.ts pins the agreement). */
export function isReasoningModelName(model: string | undefined | null): boolean {
  return resolveModelCapability(undefined, model).reasoning.supported;
}

/**
 * Resolve the reasoning-effort wire value for a turn. The setting lives ON
 * THE MODEL — `modelBudgets[model].reasoningEffort`, the same slot as the
 * model's token budgets (deepseek-v4-flash vs deepseek-v4-pro differ) — with
 * custom-provider entries taking precedence over built-in overrides:
 *   'off'            → never send
 *   'low'|'medium'|'high' → always send that level
 *   unset (auto)     → the 2026+ name pattern decides, then medium
 * Anthropic-protocol endpoints are excluded for now — they reject unknown
 * top-level body fields, and the anthropic thinking API has a different shape.
 * Accepts PureConfig structurally (providers.ts must not import ui/config.ts).
 */
export function resolveReasoningEffort(
  cfg: {
    provider?: string | null;
    model?: string | null;
    customProviders?: readonly CustomProvider[] | null;
    providerOverrides?: Record<string, ProviderOverride> | null;
    protocol?: 'openai' | 'anthropic' | string | null;
  },
  /** Per-call override for a SINGLE call (判例/路由这类「判断但轻」的一次性
   *  调用，或简单回合的降档）：只在模型本来就会收到推理参数时生效——不支持
   *  的模型照样一个参数都不发。'off' 撤回参数；具体档位强制该档。undefined
   *  = 完全按每模型设置/名单解析（行为与不加此参逐字节一致）。 */
  effortOverride?: ReasoningEffortSetting,
): { supported: boolean; effort?: ReasoningEffortLevel } {
  const model = cfg.model?.trim();
  if (!model) return { supported: false };
  const custom = customProviderFor(cfg.customProviders, cfg.provider);
  const override = providerOverrideFor(cfg.providerOverrides, cfg.provider);
  // Same precedence as promptBudgetForProvider: custom entry → built-in override.
  const setting: ReasoningEffortSetting | undefined
    = custom?.modelBudgets?.[model]?.reasoningEffort
      ?? override?.modelBudgets?.[model]?.reasoningEffort;
  if (cfg.protocol === 'anthropic') return { supported: false };
  const base: { supported: boolean; effort?: ReasoningEffortLevel }
    = setting === 'off' ? { supported: false }
      : setting === 'low' || setting === 'medium' || setting === 'high' ? { supported: true, effort: setting }
        // Auto: only models on the 2026+ list get the parameter (level medium).
        : isReasoningModelName(model) ? { supported: true, effort: 'medium' } : { supported: false };
  // The override only DOWNSHIFTS a call that would already carry the parameter
  // (or withdraws it) — it never adds reasoning to a model that takes none.
  let final = base;
  if (effortOverride !== undefined && base.supported) {
    final = effortOverride === 'off' ? { supported: false } : { supported: true, effort: effortOverride };
  }
  // 端点词表闸（见 REASONING_EFFORT_VOCABULARIES）：档位不在该端点词表里就
  // 撤参——显式选的档被端点打回也一样，用户旋钮不能把回合打成 400。
  if (final.effort) {
    const vocab = REASONING_EFFORT_VOCABULARIES.find((v) => v.pattern.test(model));
    if (vocab && !vocab.levels.includes(final.effort)) return { supported: false };
  }
  return final;
}

/**
 * Anthropic 扩展思考预算。只对官方 Claude 3.7/4 系 + anthropic 协议生效：
 * 其他 anthropic 兼容端点（GLM / MiniMax / DeepSeek 的 /anthropic）不保证接受
 * `thinking` 字段，误发一次就是整回合 400。模型的「思考深度」旋钮复用同一
 * 优先级：off 不发，low/medium/high 映射 4k/8k/16k，未设置按中档。
 *
 * 不在这里受 maxTokens 约束：Rust 侧会把 max_tokens 抬到 budget 之上，
 * 满足 Anthropic「max_tokens 必须大于 budget_tokens」的硬约束。
 */
export function resolveAnthropicThinkingBudget(
  cfg: {
    provider?: string | null;
    model?: string | null;
    customProviders?: readonly CustomProvider[] | null;
    providerOverrides?: Record<string, ProviderOverride> | null;
    protocol?: 'openai' | 'anthropic' | string | null;
  },
  /** 单轮覆盖（修复轮升档）：不写进配置，只影响这一条适配器。 */
  effortOverride?: ReasoningEffortSetting,
): number | undefined {
  if (cfg.protocol !== 'anthropic') return undefined;
  const model = cfg.model?.trim();
  if (!model || !/claude-(?:[a-z]+-)?(?:3[-.]7|4)/i.test(model)) return undefined;
  const custom = customProviderFor(cfg.customProviders, cfg.provider);
  const override = providerOverrideFor(cfg.providerOverrides, cfg.provider);
  const rowSetting: ReasoningEffortSetting | undefined
    = custom?.modelBudgets?.[model]?.reasoningEffort
      ?? override?.modelBudgets?.[model]?.reasoningEffort;
  // 显式关闭优先于单轮升档：用户把思考关了，就不在修复轮偷偷打开。
  if (rowSetting === 'off') return undefined;
  const setting = effortOverride ?? rowSetting;
  if (setting === 'off') return undefined;
  if (setting === 'low') return 4_096;
  if (setting === 'high') return 16_384;
  return 8_192;
}

/** Display label for a provider id, resolving custom providers by name. */
export function customProviderLabel(
  customs: readonly CustomProvider[] | undefined | null,
  id: string | undefined | null,
  overrides?: Record<string, ProviderOverride> | null,
): string {
  return customProviderFor(customs, id)?.name
    ?? providerOverrideFor(overrides, id)?.name
    ?? providerLabel(id);
}

/** Default model for a provider id, custom-aware; falls back to built-in. */
export function customDefaultModel(
  customs: readonly CustomProvider[] | undefined | null,
  id: string | undefined | null,
): string {
  return customProviderFor(customs, id)?.defaultModel ?? defaultModelFor(id ?? '');
}

/** Base URL for a provider id, custom-aware; falls back to built-in. */
export function customBaseURL(
  customs: readonly CustomProvider[] | undefined | null,
  id: string | undefined | null,
  overrides?: Record<string, ProviderOverride> | null,
): string {
  return customProviderFor(customs, id)?.baseURL
    ?? providerOverrideFor(overrides, id)?.baseURL
    ?? baseURLFor(id ?? '');
}

/**
 * True when the provider is a custom, keyless endpoint (Ollama / LM Studio):
 * sending works without any API key — the Authorization header is omitted.
 */
export function isCustomKeyless(
  customs: readonly CustomProvider[] | undefined | null,
  id: string | undefined | null,
): boolean {
  const custom = customProviderFor(customs, id);
  return !!custom && !custom.apiKey && !custom.hasApiKey;
}

/**
 * True when the base URL points at a loopback / mDNS-style local service
 * (localhost, 127.x, ::1, *.local, *.internal): such services ship without an
 * API key, so the settings form relaxes its key requirement and hints that the
 * field may stay empty. Judged from the URL at read time — NOT persisted — so
 * editing a provider from a remote endpoint to a local one (or back) takes
 * effect immediately instead of waiting for a stale `local` snapshot flag.
 */
export function isLocalEndpoint(baseURL: string | undefined | null): boolean {
  if (!baseURL) return false;
  let host: string;
  try {
    const url = new URL(baseURL.includes('://') ? baseURL : `http://${baseURL}`);
    // WHATWG URL keeps brackets on IPv6 hostnames — strip before matching.
    host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '::' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) return m[1] === '127' || (m[1] === '0' && m[2] === '0' && m[3] === '0' && m[4] === '0');
  return false;
}

export function providerDef(id: string | undefined | null): ProviderDef | undefined {
  return id ? PROVIDER_BY_ID.get(id) : undefined;
}

/** Short display label ('DeepSeek', 'Qwen', …) or the raw id when unknown. */
export function providerLabel(id: string | undefined | null): string {
  return providerDef(id)?.label ?? (id || '');
}

/** Default model for a provider; falls back to the DeepSeek default. */
export function defaultModelFor(id: string): string {
  return providerDef(id)?.defaultModel ?? 'deepseek-flash';
}

/** Default base URL for a provider; falls back to the DeepSeek endpoint. */
export function baseURLFor(id: string): string {
  return providerDef(id)?.baseURL ?? 'https://api.deepseek.com';
}

/** Infer the wire protocol from a configured endpoint. */
export function protocolForURL(baseURL: string | undefined | null): Exclude<LLMProtocol, 'auto'> {
  // /anthropic 路径段（minimax / deepseek 兼容端点）与官方域（api.anthropic.com）
  // 都是厂商事实；其余端点默认 openai 兼容（用户可显式覆盖协议）。
  return /(?:\/anthropic(?:\/|$)|anthropic\.com)/i.test(baseURL?.trim() ?? '')
    ? 'anthropic'
    : 'openai';
}

/**
 * Resolve the wire protocol for a provider request. A non-auto user override
 * always wins. Otherwise a user-supplied endpoint is authoritative because a
 * built-in provider's registry protocol only describes its default endpoint.
 */
export function resolveProviderProtocol(
  providerProtocol: Exclude<LLMProtocol, 'auto'> | undefined,
  baseURL: string | undefined | null,
  endpointOverridden: boolean,
  protocolOverride?: LLMProtocol,
): Exclude<LLMProtocol, 'auto'> {
  if (protocolOverride && protocolOverride !== 'auto') return protocolOverride;
  if (endpointOverridden || !providerProtocol) return protocolForURL(baseURL);
  return providerProtocol;
}

/**
 * Time-to-first-token budget before the slow-response hint appears on the
 * thinking card. DeepSeek reasoning / o1 / o3 style models and local endpoints
 * (Ollama / LM Studio) routinely take 20s+ before the first token arrives, so
 * the hint must not cry wolf at the fast-chat default; fast chat models keep
 * the shorter default. The provider id alone is not enough — the same provider
 * serves both fast chat models and slow reasoning models.
 */
export function firstTokenHintTimeoutMs(provider: string | undefined | null, model: string | undefined | null): number {
  const id = `${provider ?? ''} ${model ?? ''}`.toLowerCase();
  const slowFirstToken = id.includes('reasoner')
    || id.includes('deepseek')
    || /\bo[13]\b/.test(id)
    || id.includes('ollama')
    || id.includes('lmstudio');
  return slowFirstToken ? 30_000 : 15_000;
}

/**
 * 规划/轻回合的「压暗思考」参数。GLM（bigmodel）两条路：
 * - glm-5.3 系（2026-10 官方文档）：强制思考模型，thinking.type 传 disabled
 *   已不支持——native 端点报 1210 错，anthropic 兼容端点静默忽略（实测）。
 *   官方口径=保 thinking + `reasoning_effort` 压低；实测 compat 端点吃这个
 *   字段，同问 total 10.6s → 5.4s。轻回合的可见叙述本身就是思考，档位固定
 *   low——用户在模型行选的高/中档留给正回合，寒暄不值得深想。
 * - 更老的 GLM（4.5/4.6/5.0-5.2）：`thinking: {"type": "disabled"}` 照旧
 *   生效（2026-09-26 实测第一个可见字 97.7s → 1.4s）。
 * 其他 provider 没有验证过「开着不炸」的等价参数（DeepSeek 无开关、官方
 * Anthropic 以省略为关），返回 undefined 由调用方跳过——静默期靠思考卡
 * 的存活与慢响应提示顶着。
 */
export function planThinkingOffExtraBody(
  provider: string | undefined | null,
  baseURL: string | undefined | null,
  model?: string | undefined | null,
): Record<string, unknown> | undefined {
  const id = `${provider ?? ''}`.toLowerCase();
  const host = `${baseURL ?? ''}`.toLowerCase();
  if (!id.includes('glm') && !host.includes('bigmodel')) return undefined;
  if (/glm-5\.3/.test(`${model ?? ''}`.toLowerCase())) {
    return { thinking: { type: 'enabled' }, reasoning_effort: 'low' };
  }
  return { thinking: { type: 'disabled' } };
}

/**
 * 后台轻档调用（反思 / 旁答 / 判定类）当前端点能否真正压住暗思考。
 * 判据按可靠度递减：
 *   1. 有显式关思考/降档旋钮的端点（GLM 两条路）；
 *   2. 能发 reasoning_effort 且模型族/设置允许压到 low；
 *   3. 官方 Claude 3.7/4 走原生 thinking 预算控制；
 *   4. 其余模型：只要名字不像已知会暗推理的族，轻档调用本身就是普通补全。
 * 命中已知推理族却没有任何可用旋钮（例如不认 reasoning_effort 的老
 * reasoner 端点）返回 false —— 调用方（Harness 反思阶段）应直接走模板
 * lesson，而不是把主模型原样当轻档再烧一遍长思考。
 */
export function supportsLightAuxCall(cfg: {
  provider?: string | null;
  model?: string | null;
  baseURL?: string | null;
  protocol?: string | null;
  customProviders?: readonly CustomProvider[] | null;
  providerOverrides?: Record<string, ProviderOverride> | null;
}): boolean {
  const provider = cfg.provider ?? '';
  const model = (cfg.model ?? customDefaultModel(cfg.customProviders, provider) ?? '').trim();
  if (!model) return false;
  const custom = customProviderFor(cfg.customProviders, provider);
  const builtinOverride = providerOverrideFor(cfg.providerOverrides, provider);
  const baseURL = cfg.baseURL ?? customBaseURL(cfg.customProviders, provider, cfg.providerOverrides);
  const protocol = cfg.protocol ?? resolveProviderProtocol(
    providerDef(provider)?.protocol,
    baseURL,
    Boolean(custom?.baseURL) || Boolean(builtinOverride?.baseURL),
    custom?.protocol ?? builtinOverride?.protocol,
  );
  if (planThinkingOffExtraBody(provider, baseURL, model)) return true;
  const effort = resolveReasoningEffort(
    { provider, model, customProviders: cfg.customProviders, providerOverrides: cfg.providerOverrides, protocol },
    'low',
  );
  if (effort.supported && effort.effort === 'low') return true;
  if (protocol === 'anthropic' && /claude-(?:[a-z]+-)?(?:3[-.]7|4)/i.test(model)) return true;
  if (isReasoningModelName(model)) return false;
  if (/(?:reasoner|\br[1-9]\b|thinking|qwq|\bo[1-9]\b)/i.test(model)) return false;
  return true;
}

/**
 * 解析设置面板里手填的额外请求体。空白 = 撤掉该字段；只接受 JSON 对象
 * （数组 / 字符串 / 数字不是合法的顶层请求体合并源）；格式错时返回 ok:false，
 * 由 UI 提示并保留上次有效值，不把半截 JSON 写进配置或发到端点。
 */
export function parseExtraBodyJson(raw: string): { ok: true; value?: Record<string, unknown> } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/** True for the deepseek-* providers (shared API base / budget tuning). */
export function isDeepSeekFamily(id: string | undefined | null): boolean {
  return providerDef(id)?.deepSeekFamily ?? false;
}
