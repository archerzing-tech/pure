// src/cliAdapter.ts
// Adapter construction for the CLI — split out of src/cli.ts (audit ①). Maps a
// parsed CliArgs invocation to a concrete LLMAdapter (mock / user-defined
// OpenAI-compatible / built-in provider), plus the provider display labels used
// by `pure config`. Depends only on cliConfig + shared providers — never on the
// harness or run-loop modules (acyclic graph).
import { MockLLMAdapter } from './adapter/mock/MockLLMAdapter';
import { createDeepSeekAdapter, createQwenAdapter, createGLMAdapter, OpenAICompatibleAdapter } from './adapter/openai/OpenAICompatibleAdapter';
import { DeepSeekAnthropicAdapter } from './adapter/deepseek/DeepSeekAnthropicAdapter';
import { baseURLFor, customBaseURL, customProviderFor, customProviderLabel, planThinkingOffExtraBody, providerOverrideFor, promptBudgetForProvider, protocolForURL, resolvePromptBudget, resolveProviderProtocol, resolveReasoningEffort, resolveAnthropicThinkingBudget, type ReasoningEffortSetting } from './shared/providers';
import { reflectModelFor } from './shared/phaseModels';
import { bold, cyan, dim, red } from './termcolors';
import type { LLMAdapter } from './shared/types';
import type { CliArgs } from './cliConfig';

/** `opts.disableThinking` builds the JUDGE flavour of the same adapter: identical
 *  provider / model / endpoint resolution, with the vendor's hidden reasoning
 *  switched off. Used for the "judge but light" host calls (turn routing, insert
 *  classification), whose whole output is a small JSON — measured on
 *  glm-5.3-flash (2026-10-14, same route prompt, four real requests): thinking
 *  off → 2.4–3.9s to first byte / 3.1–6.0s complete; thinking on → 10.9–35.1s /
 *  12.2–38.3s. At the old 12s cap that difference alone decided whether the turn
 *  got routed at all. Providers without a thinking switch get no extra body and
 *  behave exactly as before. */
function createAdapter(args: CliArgs, opts: { disableThinking?: boolean } = {}): { adapter: LLMAdapter; label: string } {
  if (args.provider === 'mock') {
    return { adapter: new MockLLMAdapter(), label: 'Mock (v0.1)' };
  }

  // User-defined OpenAI-compatible provider (Ollama / LM Studio / any
  // /v1/chat/completions endpoint). Keyless entries send no Authorization
  // header; keyed ones use their own key from the custom entry.
  const custom = customProviderFor(args.customProviders, args.provider);
  /** Vendor extra body for the judge flavour; undefined = provider has no switch. */
  const judgeExtraBody = (endpoint?: string, model?: string): Record<string, unknown> | undefined => (opts.disableThinking
    ? planThinkingOffExtraBody(args.provider, endpoint ?? customBaseURL(args.customProviders, args.provider, args.providerOverrides), model)
    : undefined);
  // 会话努力档（阶段 1）：与 GUI 同口径——judge 轻档与单轮覆盖优先，会话档是
  // 缺省。effort='off' 时不发 reasoning_effort（撤参语义同 resolve 的 sticky
  // off）；high/medium/low 只在模型本来收该参数时生效（词表闸在 resolve 里）。
  const effortOverride: ReasoningEffortSetting | undefined = opts.disableThinking ? undefined : args.effort;
  const sessionExtraBody = (endpoint?: string, model?: string): Record<string, unknown> | undefined => {
    if (!effortOverride) return undefined;
    const res = resolveReasoningEffort(
      { provider: args.provider, model: model ?? args.model, customProviders: args.customProviders, providerOverrides: args.providerOverrides, protocol: resolveProviderProtocol(undefined, endpoint ?? customBaseURL(args.customProviders, args.provider, args.providerOverrides), Boolean(endpoint), undefined) },
      effortOverride,
    );
    return res.effort ? { reasoning_effort: res.effort } : undefined;
  };
  if (custom) {
    if (!custom.baseURL) {
      console.error(`${red('❌')} Custom provider ${cyan(custom.name)} is missing a base URL. Run ${bold('pure config')} to fix it.`);
      process.exit(1);
    }
    const model = args.model || custom.defaultModel;
    const maxTokens = resolvePromptBudget(
      promptBudgetForProvider(args.customProviders, args.provider, model, args.providerOverrides, args.capabilityProbes),
    ).outputReserveTokens;
    const apiKey = custom.apiKey || args.apiKey;
    const mergedExtraBody = { ...custom.extraBody, ...(judgeExtraBody(custom.baseURL) ?? sessionExtraBody(custom.baseURL, model)) };
    return {
      adapter: new OpenAICompatibleAdapter({
        baseURL: custom.baseURL,
        apiKey,
        model,
        maxTokens,
        extraBody: Object.keys(mergedExtraBody).length > 0 ? mergedExtraBody : undefined,
      }),
      label: `${custom.name} (${model})`,
    };
  }

  if (!args.apiKey) {
    console.error(`${red('❌')} No API key configured for ${cyan(args.provider)}.`);
    console.error(`    ${dim('Run')} ${bold('pure config')} ${dim('to set up your provider and API key once for all sessions.')}`);
    console.error(`    ${dim('Or pass it inline:')} ${bold('pure --api-key <key>')}`);
    console.error(`    ${dim('Or set an env var:')}  DEEPSEEK_API_KEY / DASHSCOPE_API_KEY / ZHIPU_API_KEY / MOONSHOT_API_KEY / MINIMAX_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY / NVIDIA_API_KEY`);
    process.exit(1);
  }

  const maxTokens = resolvePromptBudget(
    promptBudgetForProvider(args.customProviders, args.provider, args.model, args.providerOverrides, args.capabilityProbes),
  ).outputReserveTokens;

  // Built-in providers honor a per-provider endpoint override (proxy / mirror)
  // from ~/.pure/config.json providerOverrides, mirroring the GUI settings.
  const builtinOverride = providerOverrideFor(args.providerOverrides, args.provider);
  const endpoint = builtinOverride?.baseURL || undefined;
  const displayName = customProviderLabel(args.customProviders, args.provider, args.providerOverrides);

  switch (args.provider) {
    case 'qwen': {
      // A configured override (e.g. a DashScope compatible-mode endpoint or a
      // gateway) replaces the dedicated workspace deployment, so the
      // workspace requirement only applies to the default path.
      if (!endpoint) {
        const wsId = process.env.DASHSCOPE_WORKSPACE_ID ?? '';
        if (!wsId) { console.error('❌ Qwen requires DASHSCOPE_WORKSPACE_ID env var'); process.exit(1); }
        return { adapter: createQwenAdapter(args.apiKey, wsId, args.model, undefined, maxTokens, sessionExtraBody(undefined, args.model)), label: `${displayName} (${args.model})` };
      }
      return { adapter: createQwenAdapter(args.apiKey, '', args.model, endpoint, maxTokens, sessionExtraBody(endpoint, args.model)), label: `${displayName} (${args.model})` };
    }
    case 'glm': {
      // 用户可以把 glm 覆盖成 Anthropic 兼容端点（如 open.bigmodel.cn/api/anthropic，
      // GUI 设置页就这么配）。CLI/gateway 同样按端点 URL 探测协议，别把 OpenAI 格式
      // 打到 anthropic 端点上 —— 那只会得到 4xx 或空回复。
      if (endpoint && protocolForURL(endpoint) === 'anthropic') {
        const thinkingBudget = resolveAnthropicThinkingBudget({ provider: args.provider, model: args.model, customProviders: args.customProviders, providerOverrides: args.providerOverrides, protocol: 'anthropic' }, effortOverride);
        return { adapter: new DeepSeekAnthropicAdapter({ apiKey: args.apiKey, model: args.model, baseURL: endpoint, maxTokens, thinkingBudget }), label: `${displayName} (${args.model})` };
      }
      return { adapter: createGLMAdapter(args.apiKey, args.model, endpoint, maxTokens, judgeExtraBody(endpoint, args.model) ?? sessionExtraBody(endpoint, args.model)), label: `${displayName} (${args.model})` };
    }
    case 'deepseek-openai':
      return { adapter: createDeepSeekAdapter(args.apiKey, args.model, endpoint, maxTokens, sessionExtraBody(endpoint, args.model)), label: `${displayName} (${args.model})` };
    // The remaining built-ins are plain OpenAI-compatible endpoints;
    case 'moonshot':
    case 'minimax':
    case 'openai':
    case 'openrouter':
    case 'nvidia':
      return {
        adapter: new OpenAICompatibleAdapter({ baseURL: endpoint || baseURLFor(args.provider), apiKey: args.apiKey, model: args.model, maxTokens, extraBody: judgeExtraBody(endpoint, args.model) ?? sessionExtraBody(endpoint, args.model) }),
        label: `${displayName} (${args.model})`,
      };
    default:
      return { adapter: createDeepSeekAdapter(args.apiKey, args.model, endpoint, maxTokens, sessionExtraBody(endpoint, args.model)), label: `${displayName} (${args.model})` };
  }
}

// ── `pure config` — interactive one-time setup ──
// Writes ~/.pure/config.json so future `pure` invocations work without env vars.

const PROVIDER_LABELS: Record<Exclude<CliArgs['provider'], 'mock'>, string> = {
  'deepseek-openai': 'DeepSeek (OpenAI-compatible API)',
  'qwen': 'Qwen / DashScope',
  'glm': 'GLM / Zhipu',
  'moonshot': 'Moonshot Kimi',
  'minimax': 'MiniMax',
  'openai': 'OpenAI',
  'openrouter': 'OpenRouter',
  'nvidia': 'NVIDIA NIM',
};

const PROVIDER_ENV_HINT: Record<Exclude<CliArgs['provider'], 'mock'>, string> = {
  'deepseek-openai': 'DEEPSEEK_API_KEY',
  'qwen': 'DASHSCOPE_API_KEY',
  'glm': 'ZHIPU_API_KEY',
  'moonshot': 'MOONSHOT_API_KEY',
  'minimax': 'MINIMAX_API_KEY',
  'openai': 'OPENAI_API_KEY',
  'openrouter': 'OPENROUTER_API_KEY',
  'nvidia': 'NVIDIA_API_KEY',
};

/** P0-2（2026-09-30）— sleep-time 反思 / overlay 起草的 LLM 解析（E0.3 的
 *  REFLECT 相位契约，CLI 侧）。配了 --reflect-model / config.phaseModels.reflect
 *  时为那个模型建一个同 provider adapter（端点覆盖、预算、provider 怪癖与主
 *  adapter 同一套解析）；没配或覆盖等于主模型时直接复用调用方手里的主 adapter，
 *  不重建。与 Harness 的 llmFor('REFLECT') ?? llm 同一回退语义。 */
function resolveReflectAdapter(args: CliArgs, main: LLMAdapter): LLMAdapter {
  const model = reflectModelFor(args.phaseModels, args.model);
  return model ? createAdapter({ ...args, model }).adapter : main;
}

/** The judge flavour of the main adapter (same provider / model / endpoint, no
 *  hidden reasoning) for turn routing and insert classification. See
 *  createAdapter's `disableThinking` note for why the routing call cannot ride
 *  the main adapter. A provider with no thinking switch returns the caller's
 *  own adapter — no reconstructed-but-identical shadow adapter (same discipline
 *  as resolveReflectAdapter). */
function resolveJudgeAdapter(args: CliArgs, main: LLMAdapter): LLMAdapter {
  if (args.provider === 'mock') return main;
  const endpoint = customBaseURL(args.customProviders, args.provider, args.providerOverrides);
  if (!planThinkingOffExtraBody(args.provider, endpoint)) return main;
  return createAdapter(args, { disableThinking: true }).adapter;
}

export { createAdapter, resolveReflectAdapter, resolveJudgeAdapter, PROVIDER_LABELS, PROVIDER_ENV_HINT };
