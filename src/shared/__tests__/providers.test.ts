import { describe, it, expect } from 'bun:test';
import {
  CUSTOM_PRESETS,
  NVIDIA_PRESET,
  OLLAMA_PRESET,
  OPENAI_PRESET,
  OPENROUTER_PRESET,
  PROVIDERS,
  baseURLFor,
  customBaseURL,
  customDefaultModel,
  customProviderFor,
  customProviderLabel,
  nextCustomProviderId,
  parseExtraBodyJson,
  validateCustomProviderId,
  scrubLegacyModelTokenBudgets,
  defaultModelFor,
  imageGenEnabled,
  imageGenModelFor,
  isImageModelName,
  isProviderId,
  promptBudgetForProvider,
  promptBudgetDefaultFor,
  promptBudgetLiveLine,
  protocolForURL,
  firstTokenHintTimeoutMs,
  resolveProviderProtocol,
  providerOverrideFor,
  resolvePromptBudget,
  isReasoningModelName,
  resolveReasoningEffort,
  resolveAnthropicThinkingBudget,
  planThinkingOffExtraBody,
  supportsLightAuxCall,
  isCustomKeyless,
  isCustomProviderId,
  isLocalEndpoint,
  type CustomProvider,
  type ProviderOverride,
} from '../providers';

const OLLAMA: CustomProvider = { ...OLLAMA_PRESET };

const KEYED: CustomProvider = {
  id: 'openrouter',
  name: 'OpenRouter',
  baseURL: 'https://openrouter.ai/api/v1',
  models: ['anthropic/claude-3.5-sonnet', 'openai/gpt-4o'],
  defaultModel: 'anthropic/claude-3.5-sonnet',
  apiKey: 'sk-test',
  hasApiKey: false,
};

/** 内置舰队：每个 provider 的模型库 + 默认模型（去重）。
 *  matrix guard 与旧 fleet guard 共用同一份集合。 */
function shippedPairs(): Array<{ id: string; model: string }> {
  const combos: Array<{ id: string; model: string }> = [];
  for (const provider of PROVIDERS) {
    for (const model of new Set([...provider.models, provider.defaultModel])) {
      combos.push({ id: provider.id, model });
    }
  }
  return combos;
}

describe('resolvePromptBudget', () => {
  it('adapts the input budget to provider/model families', () => {
    const deepseek = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash' });
    const qwen = resolvePromptBudget({ provider: 'qwen', model: 'qwen3-coder-next' });
    expect(deepseek.contextWindowTokens).toBe(1_000_000);
    expect(deepseek.outputReserveTokens).toBe(131_072);
    expect(qwen.contextWindowTokens).toBe(262_144);
    expect(qwen.outputReserveTokens).toBe(65_536);
    // V4's million-token window dwarfs the 256k coder tier.
    expect(deepseek.availableInputTokens).toBeGreaterThan(qwen.availableInputTokens);
  });

  it('splits model tiers within a family (legacy vs long-context generations)', () => {
    const glm = resolvePromptBudget({ provider: 'glm', model: 'glm-5.3-flash' });
    expect(glm.contextWindowTokens).toBe(1_000_000);
    // Legacy V3-era DeepSeek endpoints keep the previous generation's window.
    const legacy = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-chat' });
    expect(legacy.contextWindowTokens).toBe(128_000);
    // The V4 line is named by generation (`v4`) OR by tier (`flash` / `pro`):
    // the current default `deepseek-flash` is V4.1-Flash, so matching only `v4`
    // had silently left the app default on the legacy 128k window.
    expect(defaultModelFor('deepseek-openai')).toBe('deepseek-flash');
    expect(resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-flash' }).contextWindowTokens).toBe(1_000_000);
    expect(resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-pro' }).contextWindowTokens).toBe(1_000_000);
    expect(resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-reasoner' }).contextWindowTokens).toBe(128_000);
    // Claude 1M tiers (Sonnet 5 / Opus 5) vs the 4.5-and-earlier 200k window.
    expect(resolvePromptBudget({ provider: 'anthropic', model: 'claude-sonnet-5' }).contextWindowTokens).toBe(1_000_000);
    expect(resolvePromptBudget({ provider: 'anthropic', model: 'claude-sonnet-4-5' }).contextWindowTokens).toBe(200_000);
    // GPT-5.x: 400k total (272k in + 128k out).
    const gpt5 = resolvePromptBudget({ provider: 'openai', model: 'gpt-5.2' });
    expect(gpt5.contextWindowTokens).toBe(400_000);
    expect(gpt5.outputReserveTokens).toBe(128_000);
  });

  it('an explicit window never inherits a family/probed output reserve', () => {
    // 真机判例 2026-11-17：custom001 显式 window=150000 没设预留，继承了
    // deepseek 家族 131072（配 1M 家族窗口的）——被 75% 上限夹到 112500，
    // 可用输入只剩 36476，85% 触发线每回合都被真实载荷越过，「上下文快到
    // 顶了」每回合都弹。
    // 修复分两层：显式窗口不继承族预留（输入预算是用户在调的旋钮）；
    // 输出侧仍取族天花板（砍输入不该砍输出能力），但夹到窗口份额——
    // 输入+max_tokens ≤ 窗口的严格校验不变量照旧成立。
    const custom = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash', contextWindowTokens: 150_000 });
    expect(custom.outputReserveTokens).toBe(37_500); // max(32768, 150000×0.25)
    expect(custom.availableInputTokens).toBe(150_000 - 37_500 - 1_024);
    // 显式成对给的照旧成对生效（窗口换、预留自定）。
    const paired = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash', contextWindowTokens: 150_000, outputReserveTokens: 16_384 });
    expect(paired.outputReserveTokens).toBe(16_384);
    expect(paired.availableInputTokens).toBe(150_000 - 16_384 - 1_024);
    // 显式窗口 ≥ 族窗口时不夹（族配对原样）：用户重申 1M 与缺省等价。
    const full = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash', contextWindowTokens: 1_000_000 });
    expect(full.outputReserveTokens).toBe(131_072);
    expect(full.availableInputTokens).toBe(1_000_000 - 131_072 - 1_024);
    // 族天花板比 1/4 份额小的（gpt-4o 16384 < 16000？否）只封顶：
    // 64k 的 1/4 是 16000，落在天花板 16384 之下，输出取 16000。
    const gpt4o = resolvePromptBudget({ provider: 'openai', model: 'gpt-4o', contextWindowTokens: 64_000 });
    expect(gpt4o.outputReserveTokens).toBe(16_000); // min(16384, 64000×0.25)
    // 没有显式窗口时家族配对原样保留（这是缺省路径，行为不变）。
    const family = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash' });
    expect(family.contextWindowTokens).toBe(1_000_000);
    expect(family.outputReserveTokens).toBe(131_072);
  });

  it('keeps a usable input budget on small windows instead of inheriting a large-window reserve (2026-12-10)', () => {
    // 真机判例：自定义/本地端点只给 8k–16k 窗口，输出侧继承了出厂 8192 或
    // 族天花的输出预留，扣完安全余量后可用输入只剩 1~1024 token。装配层把
    // 提示词填满这个“预算”，新会话一句 hello 就过 85% 触发线，弹「上下文
    // 用得比较多，正在腾挪空间」，压完仍是同一份系统前缀。
    for (const window of [4_096, 8_192, 16_384]) {
      const probed = resolvePromptBudget({ provider: 'custom001', model: 'local', probedBudget: { contextWindowTokens: window } });
      // 未成对声明的输出预留夹到窗口的 25%（1024 地板），安全余量后输入仍有真实余量。
      expect(probed.outputReserveTokens).toBeLessThanOrEqual(Math.floor(window * 0.25));
      expect(probed.availableInputTokens).toBeGreaterThanOrEqual(Math.floor(window * 0.25));
      // 三段仍精确等于窗口（输入 + 输出 + 安全余量 ≤ 窗口的旧不变量不变）。
      expect(probed.availableInputTokens + probed.outputReserveTokens + probed.safetyMarginTokens).toBe(window);
    }
    // 显式窗口同样按小窗口分法，不再被 32k 输出保底吃掉。
    const explicit = resolvePromptBudget({ provider: 'custom001', model: 'local', contextWindowTokens: 8_192 });
    expect(explicit.outputReserveTokens).toBe(2_048);
    expect(explicit.availableInputTokens).toBe(5_120);
    // 成对声明不重分：族配对（moonshot-v1-8k）与显式 reserve 逐字节不变。
    const curated = resolvePromptBudget({ provider: 'moonshot', model: 'moonshot-v1-8k' });
    expect(curated.outputReserveTokens).toBe(4_096);
    expect(curated.availableInputTokens).toBe(8_192 - 4_096 - 1_024);
    // 大窗口行为不变。
    expect(resolvePromptBudget({ provider: 'glm', model: 'glm-5.3-flash' }).outputReserveTokens).toBe(128_000);
  });

  it('keeps an input floor on 2k-and-below windows instead of collapsing to one token', () => {
    // 判例（2026-12-10 跟进）：2048 窗口上输出地板 1024 + 安全余量 1024 精确
    // 吃掉整个窗口，可用输入被 Math.max(1, …) 兜成 1 token——装配层会把整份
    // 系统提示词判成超预算并剥光，界面只剩「窗口装不下」。输入地板从安全余量
    // 里让：2048 → 输入 512 / 输出 1024 / 余量 512；1024 → 256 / 512 / 256；
    // 512 → 128 / 256 / 128。三段仍精确等于窗口。
    for (const [window, input, output, margin] of [
      [2_048, 512, 1_024, 512],
      [1_024, 256, 512, 256],
      [512, 128, 256, 128],
    ] as const) {
      const explicit = resolvePromptBudget({ contextWindowTokens: window });
      expect(explicit.availableInputTokens).toBe(input);
      expect(explicit.outputReserveTokens).toBe(output);
      expect(explicit.safetyMarginTokens).toBe(margin);
      expect(input + output + margin).toBe(window);
      // 端点探测来的窗口走同一条分法（用户没显式声明时能力探测是唯一事实源）。
      const probed = resolvePromptBudget({ provider: 'custom001', model: 'local', probedBudget: { contextWindowTokens: window } });
      expect(probed.availableInputTokens).toBe(input);
      expect(probed.outputReserveTokens).toBe(output);
      expect(probed.safetyMarginTokens).toBe(margin);
    }
    // 成对声明不重分：显式 reserve 在 2048 窗口上照旧按 75% 上限夹到 1536，
    // 输入 1 是用户自己的成对意图。安全余量让出最后 1 token（2048−1536−1
    // =511），三段和才精确等于窗口——修前这里是 512，三段和 2049 超窗。
    const paired = resolvePromptBudget({ contextWindowTokens: 2_048, outputReserveTokens: 4_096 });
    expect(paired.outputReserveTokens).toBe(1_536);
    expect(paired.safetyMarginTokens).toBe(511);
    expect(paired.availableInputTokens).toBe(1);
    expect(paired.availableInputTokens + paired.outputReserveTokens + paired.safetyMarginTokens).toBe(2_048);
    // 4k 以上本来就有真实余量，地板不参与。
    const fourK = resolvePromptBudget({ contextWindowTokens: 4_096 });
    expect(fourK.availableInputTokens).toBe(2_048);
    expect(fourK.safetyMarginTokens).toBe(1_024);
  });

  it('holds the input budget across the 32k threshold instead of dropping it (2026-12-10)', () => {
    // 审查判例：显式窗口的输出保底 32768 与小窗口阈值 SMALL_WINDOW_TOKENS
    // 恰好同值，32767 → 32768 时窗口多 1 token，可用输入从 23552 掉到
    // 7168（−69.6%），而系统提示词 + 工具清单本身约 6.9k。32768 又是
    // 用户手填窗口最常见的值，这条断崖直接吃掉一句 hello 之外的所有输入。
    // 保底改为一律按窗口 1/4 分后，阈值两侧连续，输入随窗口单调。
    const at = (window: number) => resolvePromptBudget({
      provider: 'deepseek-openai',
      model: 'deepseek-v4-flash',
      contextWindowTokens: window,
    });
    const justBelow = at(32_767);
    const exactly = at(32_768);
    const justAbove = at(32_769);
    expect(justBelow.availableInputTokens).toBe(23_552);
    expect(exactly.availableInputTokens).toBe(23_552);
    expect(justAbove.availableInputTokens).toBe(23_553);
    expect(exactly.availableInputTokens).toBeGreaterThanOrEqual(justBelow.availableInputTokens);
    // 阈值邻域与整个中窗口段都不低于窗口的 1/4，且三段和精确等于窗口。
    for (const window of [32_767, 32_768, 32_769, 40_000, 43_690, 65_536, 131_072]) {
      const budget = at(window);
      expect(budget.availableInputTokens).toBeGreaterThanOrEqual(Math.floor(window * 0.25));
      expect(budget.availableInputTokens + budget.outputReserveTokens + budget.safetyMarginTokens).toBe(window);
      expect(budget.outputReserveTokens).toBe(Math.min(131_072, Math.floor(window * 0.25)));
    }
    // 拐点只出现在族天花板（deepseek v4 的 131072）与 1/4 份额相交处，
    // 之后输出不再增长、输入继续单调。
    expect(at(500_000).outputReserveTokens).toBe(125_000);
    expect(at(524_288).outputReserveTokens).toBe(131_072);
    expect(at(1_000_000).outputReserveTokens).toBe(131_072);
    // 族配对（无显式窗口）逐字节不变：131072 预留 + 867904 输入。
    const family = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash' });
    expect(family.outputReserveTokens).toBe(131_072);
    expect(family.availableInputTokens).toBe(867_904);
  });

  it('caps an output reserve that would eat the whole window (mis-paired override)', () => {
    // Explicit reserves are capped by the same share.
    const explicit = resolvePromptBudget({ contextWindowTokens: 10_000, outputReserveTokens: 9_500, safetyMarginTokens: 0 });
    expect(explicit.outputReserveTokens).toBe(7_500);
    expect(explicit.availableInputTokens).toBe(2_500);
    // No shipped default trips the cap: glm's real pairing keeps 87% input,
    // o1's 50% reserve (the highest default share) stays untouched.
    const glm = resolvePromptBudget({ provider: 'glm', model: 'glm-5.3-flash', safetyMarginTokens: 0 });
    expect(glm.outputReserveTokens).toBe(128_000);
    expect(glm.availableInputTokens).toBe(872_000);
    const o1 = resolvePromptBudget({ provider: 'openai', model: 'o1' });
    expect(o1.outputReserveTokens).toBe(100_000);
  });

  it('inserts the probed window between the manifest and the fallback (W1b-1)', () => {
    // 探测只填 manifest 的空档，不推翻族知识：有档的模型读数不消费。
    const known = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash', probedBudget: { contextWindowTokens: 1 } });
    expect(known.source).toBe('provider-model');
    expect(known.contextWindowTokens).toBe(1_000_000);
    // manifest 无档（收窄后的自定义组合）才落到探得值；探得输出缺席时
    // 输出预留落出厂兜底（2026-11-17 起 8192）。
    const probed = resolvePromptBudget({ provider: 'openrouter', model: 'foo-1', probedBudget: { contextWindowTokens: 983_040 } });
    expect(probed.source).toBe('probed');
    expect(probed.contextWindowTokens).toBe(983_040);
    expect(probed.outputReserveTokens).toBe(8_192);
    // 显式 override 永远最高——探得值连 override 的补空位都占不到。
    const overridden = resolvePromptBudget({ provider: 'openrouter', model: 'foo-1', contextWindowTokens: 128_000, probedBudget: { contextWindowTokens: 983_040 } });
    expect(overridden.source).toBe('override');
    expect(overridden.contextWindowTokens).toBe(128_000);
  });

  it('picks up the probed cache only when the endpoint still matches', () => {
    const probed = { 'openrouter::foo-1': { contextWindowTokens: 983_040, endpoint: 'https://openrouter.ai/api/v1', probedAt: '2026-11-04T00:00:00Z' } };
    const picked = promptBudgetForProvider(undefined, 'openrouter', 'foo-1', undefined, probed);
    expect(picked.probedBudget?.contextWindowTokens).toBe(983_040);
    // provider 后来改了 endpoint（override）：端点快照不符，读数作废——
    // 窗口是端点的事实，换了端点旧读数就是别人的窗口。
    const moved = promptBudgetForProvider(undefined, 'openrouter', 'foo-1', { openrouter: { baseURL: 'https://mirror.example/v1' } }, probed);
    expect(moved.probedBudget).toBeUndefined();
    // manifest 有档的组合连读都不会读（探测挂点也跳过，这里兜底）。
    const known = promptBudgetForProvider(undefined, 'deepseek-openai', 'deepseek-v4-flash', undefined, probed);
    expect(known.probedBudget).toBeUndefined();
  });

  it('keeps at least a quarter of the window for input across every shipped default pairing', () => {
    // Guards the whole fleet, not just glm: any future default (or new
    // provider) whose reserve outgrows its window fails here, not in
    // production as a silently stripped prompt.
    for (const { id, model } of shippedPairs()) {
      const budget = resolvePromptBudget({ provider: id, model });
      const floor = Math.floor(budget.contextWindowTokens * 0.25);
      if (budget.availableInputTokens < floor) {
        throw new Error(`${id}/${model}: availableInput ${budget.availableInputTokens} below 25% of window (${floor})`);
      }
    }
  });

  it('holds the budget invariants across a (window, reserve, margin) matrix (2026-12-10)', () => {
    // 审查指出的覆盖缺口：旧 guard 只跑缺省配对，采样点全落在安全区，
    // 「阈值附近的连续函数断层」完全拦不住。这里把窗口、显式预留、
    // 安全余量三轴同时铺开，断言的是一组不依赖具体分法的物理性质：
    //   1) 三段和精确等于窗口（输入 + 输出 + 安全余量；契约层不变式）；
    //   2) 可用输入至少 1 token（否则装配层会把整份提示词剥光）；
    //   3) 同一 (reserve, margin) 下，可用输入随窗口单调不减（断崖即违反）；
    //   4) 未成对声明的路径上，可用输入不低于窗口的 1/4。
    const windows = [512, 1_024, 2_048, 4_096, 8_192, 16_384, 32_767, 32_768, 32_769, 40_000, 43_690, 65_536, 131_072];
    const reserves = [undefined, 2_048, 32_768];
    const margins = [undefined, 512];
    const pairs = shippedPairs();
    expect(pairs.length).toBeGreaterThanOrEqual(20);
    const violations: string[] = [];
    for (const { id, model } of pairs) {
      for (const reserve of reserves) {
        for (const margin of margins) {
          let previousInput = 0;
          for (const window of windows) {
            const budget = resolvePromptBudget({
              provider: id,
              model,
              contextWindowTokens: window,
              ...(reserve === undefined ? {} : { outputReserveTokens: reserve }),
              ...(margin === undefined ? {} : { safetyMarginTokens: margin }),
            });
            const tag = `${id}/${model} w=${window} reserve=${reserve ?? '-'} margin=${margin ?? '-'}`;
            const sum = budget.availableInputTokens + budget.outputReserveTokens + budget.safetyMarginTokens;
            if (sum !== window) violations.push(`${tag}: 三段和 ${sum} ≠ ${window}`);
            if (budget.outputReserveTokens > window) violations.push(`${tag}: 输出 ${budget.outputReserveTokens} > 窗口`);
            if (budget.availableInputTokens < 1) violations.push(`${tag}: 输入 ${budget.availableInputTokens} < 1`);
            if (budget.availableInputTokens < previousInput) {
              violations.push(`${tag}: 输入随窗口下降 ${previousInput} → ${budget.availableInputTokens}`);
            }
            previousInput = budget.availableInputTokens;
            if (reserve === undefined && budget.availableInputTokens < Math.floor(window * 0.25)) {
              violations.push(`${tag}: 输入 ${budget.availableInputTokens} < 25% 地板 ${Math.floor(window * 0.25)}`);
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('reproduces the family pairing when an explicit window restates the family window (2026-12-10)', () => {
    // 审查判例：用户把设置框填成与占位符完全相同的值，语义上等于留空，
    // 但旧代码仍走「显式窗口只表达输入预算」的 1/4 规则——moonshot-v1-8k
    // 填 8192 把输出从族配对的 4096 砍到 2048，与注释里「显式窗口 ≥ 族
    // 窗口时不夹」的承诺相反。重申族窗口现在等同于族配对。
    const family = resolvePromptBudget({ provider: 'moonshot', model: 'moonshot-v1-8k' });
    const restated = resolvePromptBudget({ provider: 'moonshot', model: 'moonshot-v1-8k', contextWindowTokens: 8_192 });
    expect(restated.outputReserveTokens).toBe(family.outputReserveTokens);
    expect(restated.availableInputTokens).toBe(family.availableInputTokens);
    // 更大的显式窗口同理（重述 1M 与留空等价）。
    const dsFamily = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash' });
    const dsRestated = resolvePromptBudget({ provider: 'deepseek-openai', model: 'deepseek-v4-flash', contextWindowTokens: 1_000_000 });
    expect(dsRestated.outputReserveTokens).toBe(dsFamily.outputReserveTokens);
    // 比族窗口更小的显式窗口仍按 1/4 分（那是用户在调输入预算，不是重申）。
    const shrunk = resolvePromptBudget({ provider: 'moonshot', model: 'moonshot-v1-8k', contextWindowTokens: 4_096 });
    expect(shrunk.outputReserveTokens).toBe(1_024);
    expect(shrunk.availableInputTokens).toBe(2_048);
    // 显式预留仍是显式用户的成对意图，不因重申族窗口被改回族值。
    const pairedAgainstFamily = resolvePromptBudget({ provider: 'moonshot', model: 'moonshot-v1-8k', contextWindowTokens: 8_192, outputReserveTokens: 1_024 });
    expect(pairedAgainstFamily.outputReserveTokens).toBe(1_024);
  });

  it('treats a trailing slash and host case as the same endpoint when validating a probe', () => {
    // 审查判例：严格字符串相等会把「只补了一个 /」的健康读数作废，用户
    // 随后回落出厂窗口、压缩提前开闸，且完全无从归因。
    const probed = { 'openrouter::foo-1': { contextWindowTokens: 983_040, endpoint: 'https://openrouter.ai/api/v1', probedAt: '2026-11-04T00:00:00Z' } };
    for (const baseURL of ['https://openrouter.ai/api/v1/', 'https://OpenRouter.ai/api/v1', 'https://openrouter.ai/api/v1']) {
      const picked = promptBudgetForProvider(undefined, 'openrouter', 'foo-1', { openrouter: { baseURL } }, probed);
      expect(picked.probedBudget?.contextWindowTokens).toBe(983_040);
    }
    // path 大小写不是格式差异：`/v1` 与 `/V1` 在不同网关上不是同一个端点。
    const differentPath = promptBudgetForProvider(undefined, 'openrouter', 'foo-1', { openrouter: { baseURL: 'https://openrouter.ai/api/v1/V1' } }, probed);
    expect(differentPath.probedBudget).toBeUndefined();
    // 换 host 仍算换端点（旧读数作废的原始意图不变）。
    const moved = promptBudgetForProvider(undefined, 'openrouter', 'foo-1', { openrouter: { baseURL: 'https://mirror.example/api/v1' } }, probed);
    expect(moved.probedBudget).toBeUndefined();
  });

  it('keeps the three-segment sum on non-positive windows instead of minting an extra token', () => {
    // 审查判例：0 / 负数窗口被夹成 1 后，安全余量与可用输入各自兜底，兜出
    // 2 个 token，破坏「三段和等于窗口」。设置页的数字框能敲出 0/负数。
    for (const window of [0, -5, 1, 2]) {
      const budget = resolvePromptBudget({ contextWindowTokens: window });
      const sum = budget.availableInputTokens + budget.outputReserveTokens + budget.safetyMarginTokens;
      expect(sum).toBe(budget.contextWindowTokens);
      expect(budget.availableInputTokens).toBeGreaterThanOrEqual(1);
      expect(budget.contextWindowTokens).toBe(Math.max(1, window));
    }
  });

  it('uses explicit limits for unknown/custom models and accounts for consumed input', () => {
    const budget = resolvePromptBudget({
      provider: 'custom-local',
      model: 'my-model',
      contextWindowTokens: 1_000,
      outputReserveTokens: 200,
      safetyMarginTokens: 50,
      usedInputTokens: 100,
    });
    expect(budget.source).toBe('override');
    expect(budget.availableInputTokens).toBe(650);
  });
  it('uses persisted custom provider/model metadata before family fallbacks', () => {
    const custom: CustomProvider = {
      ...OLLAMA,
      contextWindowTokens: 48_000,
      outputReserveTokens: 6_000,
      modelBudgets: { 'tiny-coder': { contextWindowTokens: 16_000, outputReserveTokens: 2_000 } },
    };
    const input = promptBudgetForProvider([custom], 'ollama', 'tiny-coder');
    const budget = resolvePromptBudget(input);
    expect(budget.contextWindowTokens).toBe(16_000);
    expect(budget.outputReserveTokens).toBe(2_000);
    expect(budget.source).toBe('override');
  });
  it('falls back to builtin providerOverrides budgets for built-in providers', () => {
    const overrides: Record<string, ProviderOverride> = {
      'deepseek-openai': {
        contextWindowTokens: 96_000,
        outputReserveTokens: 12_000,
        modelBudgets: { 'deepseek-v4-flash': { contextWindowTokens: 32_000, outputReserveTokens: 4_000 } },
      },
    };
    // Model-specific override wins over the provider-wide fallback.
    const perModel = promptBudgetForProvider([], 'deepseek-openai', 'deepseek-v4-flash', overrides);
    expect(perModel.contextWindowTokens).toBe(32_000);
    expect(perModel.outputReserveTokens).toBe(4_000);
    // Another model on the same provider inherits the provider-wide budget.
    const providerWide = promptBudgetForProvider([], 'deepseek-openai', 'deepseek-chat', overrides);
    expect(providerWide.contextWindowTokens).toBe(96_000);
    expect(providerWide.outputReserveTokens).toBe(12_000);
    // No overrides → no budget (family defaults take over downstream).
    expect(promptBudgetForProvider([], 'deepseek-openai', 'deepseek-chat').contextWindowTokens).toBeUndefined();
  });
  it('prefers persisted custom-provider budgets over builtin providerOverrides', () => {
    const custom: CustomProvider = { ...OLLAMA, contextWindowTokens: 48_000 };
    const overrides: Record<string, ProviderOverride> = { ollama: { contextWindowTokens: 16_000 } };
    expect(promptBudgetForProvider([custom], 'ollama', 'tiny-coder', overrides).contextWindowTokens).toBe(48_000);
  });
  it('exposes the effective budget defaults shown in the settings placeholders', () => {
    // Known family → published maximum.
    expect(promptBudgetDefaultFor('glm', 'glm-5.3-flash').contextWindowTokens).toBe(1_000_000);
    expect(promptBudgetDefaultFor('glm', 'glm-5.3-flash').outputReserveTokens).toBe(128_000);
    // Unknown model → the out-of-box baseline, never a fabricated ceiling.
    // 2026-11-17：32k/4096 是上一代基线——托管未知模型几乎必然 ≥128k 输入，
    // 32k 兜底让压缩在 2 万 token 开闸（真机判例）；乐观误判由 context 类
    // 拒绝的现场解析 + 连通性探测自愈，本地运行时另有保守规则不受影响。
    const unknown = promptBudgetDefaultFor('some-unknown', 'mystery-model');
    expect(unknown.contextWindowTokens).toBe(131_072);
    expect(unknown.outputReserveTokens).toBe(8_192);
  });
});

describe('promptBudgetLiveLine（sys_info 的预算现状行——模型自调预算的感知手脚）', () => {
  // 2026-11-03 定调：pure 不做自动闭环，只保证「现状可见+知识可查+改了真
  // 生效」；何时调、调成多少归模型。这行就是前两件的载体——生效值、家族
  // 天花板、source 三态、调法指路，一行 ASCII 说清。
  it('known model reports family-defaults source with the ceilings side by side', () => {
    const line = promptBudgetLiveLine([], 'deepseek-openai', 'deepseek-v4-pro');
    expect(line).toContain('provider=deepseek-openai model=deepseek-v4-pro');
    expect(line).toContain('window=1000000 outputReserve=131072');
    expect(line).toContain('source=family-defaults');
    expect(line).toContain('family defaults window=1000000 outputReserve=131072');
    expect(line).toContain('providerOverrides');
    expect(line).toContain('~/.pure/config.json');
  });

  it('an explicit config override is labeled as such so the model can see it deviates from the family', () => {
    const overrides: Record<string, ProviderOverride> = {
      'deepseek-openai': { modelBudgets: { 'deepseek-chat': { contextWindowTokens: 16_000, outputReserveTokens: 4_000 } } },
    };
    const line = promptBudgetLiveLine([], 'deepseek-openai', 'deepseek-chat', overrides);
    expect(line).toContain('window=16000 outputReserve=4000');
    expect(line).toContain('source=explicit-override');
    // 对比空间在场：配置 16k vs 家族天花板 128k，模型一眼看出差距。
    expect(line).toContain('family defaults window=128000');
  });

  it('an unknown model names the conservative fallback instead of fabricating a ceiling', () => {
    const line = promptBudgetLiveLine([], 'some-unknown', 'mystery-model');
    expect(line).toContain('window=131072 outputReserve=8192');
    expect(line).toContain('source=conservative-fallback');
    expect(line).toContain('family defaults unknown');
    expect(line).toContain('set an override');
  });

  it('the scope note tells the truth per surface (GUI hot-reload vs CLI startup-time config)', () => {
    // 说明句=行为判据判例：GUI 回合边界活检热生效；CLI 启动装配一次，写
    // 「next turn」模型就会在当会话空等一个永不生效的改动。
    expect(promptBudgetLiveLine([], 'glm', 'glm-5.3-flash', undefined, 'next turn')).toContain('applies from your next turn');
    expect(promptBudgetLiveLine([], 'glm', 'glm-5.3-flash', undefined, 'next session')).toContain('applies from your NEXT session');
    expect(promptBudgetLiveLine([], 'glm', 'glm-5.3-flash', undefined, 'next session')).toContain('CLI reads config at startup');
  });

  it('carries the manifest verdict so the model can see what it is assumed to be running on', () => {
    // 能力清单（W1）落地后，这行不只说窗口：命中了哪条规则、推理参数发不发、
    // 能不能看图，一并可见——模型不需要猜「我这个模型有什么能力」。
    expect(promptBudgetLiveLine([], 'deepseek-openai', 'deepseek-v4-pro'))
      .toContain('capabilities: rule=deepseek reasoning=yes vision=unknown');
    expect(promptBudgetLiveLine([], 'some-unknown', 'mystery-model'))
      .toContain('capabilities: rule=none reasoning=no vision=unknown');
  });

  it('stays pure ASCII so the line is greppable in a compiled sidecar', () => {
    // sidecar 中文锚不可靠判例：打进 sidecar 的模型可见行全 ASCII。
    for (const line of [
      promptBudgetLiveLine([], 'deepseek-openai', 'deepseek-v4-pro'),
      promptBudgetLiveLine([], 'some-unknown', 'mystery-model', undefined, 'next session'),
    ]) {
      expect(/^[\x20-\x7E]*$/.test(line)).toBe(true);
    }
  });
});

describe('customProviderFor', () => {
  it('finds a custom provider by id', () => {
    expect(customProviderFor([OLLAMA, KEYED], 'ollama')?.name).toBe('Ollama (local)');
    expect(customProviderFor([OLLAMA, KEYED], 'openrouter')?.baseURL).toBe('https://openrouter.ai/api/v1');
  });

  it('returns undefined for unknown ids / empty lists', () => {
    expect(customProviderFor([OLLAMA], 'nope')).toBeUndefined();
    expect(customProviderFor(undefined, 'ollama')).toBeUndefined();
    expect(customProviderFor(null, 'ollama')).toBeUndefined();
    expect(customProviderFor([], undefined)).toBeUndefined();
  });
});

describe('nextCustomProviderId', () => {
  it('returns a zero-padded custom id and fills the first available slot', () => {
    expect(nextCustomProviderId([])).toBe('custom001');
    expect(nextCustomProviderId([{ id: 'custom001' }, { id: 'custom003' }])).toBe('custom002');
  });

  it('ignores legacy slug ids while avoiding exact custom-id collisions', () => {
    expect(nextCustomProviderId([{ id: 'custom' }, { id: 'custom-2' }, { id: 'custom001' }])).toBe('custom002');
  });
});

describe('isCustomProviderId', () => {
  it('distinguishes custom ids from built-ins', () => {
    expect(isCustomProviderId([OLLAMA], 'ollama')).toBe(true);
    expect(isCustomProviderId([OLLAMA], 'deepseek-openai')).toBe(false);
    expect(isCustomProviderId(undefined, 'ollama')).toBe(false);
  });
});

describe('custom label / model / baseURL resolution', () => {
  it('resolves custom providers by their saved name', () => {
    expect(customProviderLabel([OLLAMA], 'ollama')).toBe('Ollama (local)');
    // Unknown ids fall back to the raw id.
    expect(customProviderLabel([], 'deepseek-openai')).toBe('DeepSeek');
    expect(customProviderLabel([], 'weird-id')).toBe('weird-id');
  });

  it('resolves default model and base URL, custom-first', () => {
    expect(customDefaultModel([OLLAMA], 'ollama')).toBe('qwen2.5-coder:7b');
    expect(customBaseURL([OLLAMA], 'ollama')).toBe('http://localhost:11434/v1');
    // Built-ins keep their registry defaults.
    expect(customDefaultModel([], 'qwen')).toBe(defaultModelFor('qwen'));
    expect(customBaseURL([], 'glm')).toBe('https://api.z.ai/api/coding/paas/v4');
  });
});

describe('provider overrides (built-in name / endpoint / key edits)', () => {
  const OVERRIDES: Record<string, ProviderOverride> = {
    qwen: { baseURL: 'https://my-mirror.example.com/v1' },
    glm: { name: 'GLM 国内网关', baseURL: 'https://gateway.example.com/v1', hasApiKey: true },
    'deepseek-openai': {},
  };

  it('providerOverrideFor returns the entry, ignoring empty tombstones', () => {
    expect(providerOverrideFor(OVERRIDES, 'qwen')?.baseURL).toBe('https://my-mirror.example.com/v1');
    expect(providerOverrideFor(OVERRIDES, 'glm')?.name).toBe('GLM 国内网关');
    // An all-empty entry is a stale tombstone — treated as absent.
    expect(providerOverrideFor(OVERRIDES, 'deepseek-openai')).toBeUndefined();
    expect(providerOverrideFor(OVERRIDES, 'unknown')).toBeUndefined();
    expect(providerOverrideFor(undefined, 'qwen')).toBeUndefined();
  });

  it('keeps budget-only overrides instead of dropping them as tombstones', () => {
    const budgetOverrides: Record<string, ProviderOverride> = {
      'deepseek-openai': { contextWindowTokens: 96_000 },
      glm: { modelBudgets: { 'glm-5.3-flash': { outputReserveTokens: 8_000 } } },
    };
    expect(providerOverrideFor(budgetOverrides, 'deepseek-openai')).toEqual({ contextWindowTokens: 96_000 });
    expect(providerOverrideFor(budgetOverrides, 'glm')?.modelBudgets).toEqual({ 'glm-5.3-flash': { outputReserveTokens: 8_000 } });
  });

  it('customBaseURL honors a built-in override before the registry default', () => {
    expect(customBaseURL([], 'qwen', OVERRIDES)).toBe('https://my-mirror.example.com/v1');
    // Providers without an override keep the registry URL.
    expect(customBaseURL([], 'deepseek-openai', OVERRIDES)).toBe('https://api.deepseek.com');
    // Custom providers still win over the override map (they never appear in it).
    expect(customBaseURL([OLLAMA], 'ollama', OVERRIDES)).toBe('http://localhost:11434/v1');
    // Legacy call shape (no overrides) keeps working.
    expect(customBaseURL([], 'glm')).toBe('https://api.z.ai/api/coding/paas/v4');
  });

  it('customProviderLabel honors a built-in name override before the registry label', () => {
    expect(customProviderLabel([], 'glm', OVERRIDES)).toBe('GLM 国内网关');
    expect(customProviderLabel([], 'qwen', OVERRIDES)).toBe('Qwen');
    // Custom providers resolve by their own name first.
    expect(customProviderLabel([OLLAMA], 'ollama', OVERRIDES)).toBe('Ollama (local)');
  });
});

describe('isCustomKeyless', () => {
  it('true only for custom providers with no key', () => {
    expect(isCustomKeyless([OLLAMA], 'ollama')).toBe(true);
    expect(isCustomKeyless([KEYED], 'openrouter')).toBe(false);
    expect(isCustomKeyless([OLLAMA], 'deepseek-openai')).toBe(false);
    expect(isCustomKeyless(undefined, 'ollama')).toBe(false);
  });

  it('a stored key (Rust secrets, hasApiKey) counts as configured', () => {
    const withStoredKey: CustomProvider = { ...OLLAMA, apiKey: '', hasApiKey: true };
    expect(isCustomKeyless([withStoredKey], 'ollama')).toBe(false);
  });
});

describe('isLocalEndpoint (2026-11-04 本地无 key 服务支持)', () => {
  it('loopback hosts and mDNS-style suffixes are local — key stays optional', () => {
    // LM Studio / vLLM / llama.cpp / Ollama 默认端口形态全命中。
    expect(isLocalEndpoint('http://localhost:1234/v1')).toBe(true);
    expect(isLocalEndpoint('http://127.0.0.1:8080/v1')).toBe(true);
    expect(isLocalEndpoint('http://127.9.1.1:8000')).toBe(true); // 127/8 全段
    expect(isLocalEndpoint('http://[::1]:11434/v1')).toBe(true);
    expect(isLocalEndpoint('http://0.0.0.0:8000')).toBe(true);
    expect(isLocalEndpoint('http://mybox.local:1234/v1')).toBe(true);
    expect(isLocalEndpoint('http://box.internal:8080')).toBe(true);
    expect(isLocalEndpoint('localhost:11434/v1')).toBe(true); // 无 scheme 容错
  });

  it('remote endpoints are not local — the key requirement stays on', () => {
    expect(isLocalEndpoint('https://api.openai.com/v1')).toBe(false);
    expect(isLocalEndpoint('https://api.deepseek.com')).toBe(false);
    // 相似形状反例：域名后缀骗不过（notlocalhost / evil.local.attacker）。
    expect(isLocalEndpoint('https://notlocalhost.example.com/v1')).toBe(false);
    expect(isLocalEndpoint('https://api.example.local.attacker.com')).toBe(false);
    // 公网 IPv4（哪怕 10.x 内网穿透）不算「本地无 key」——判定只钉 loopback。
    expect(isLocalEndpoint('http://10.0.0.5:8000/v1')).toBe(false);
    // 垃圾输入不炸。
    expect(isLocalEndpoint('')).toBe(false);
    expect(isLocalEndpoint(undefined)).toBe(false);
    expect(isLocalEndpoint('http://[bad ipv6')).toBe(false);
  });

  it('hostname match is case-insensitive and IPv6 bracket forms both work', () => {
    expect(isLocalEndpoint('http://LOCALHOST:1234/v1')).toBe(true);
    expect(isLocalEndpoint('http://MyBox.LOCAL:1234')).toBe(true);
    expect(isLocalEndpoint('http://[::1]:8080')).toBe(true);
  });
});

describe('OLLAMA_PRESET', () => {
  it('is a complete keyless local preset', () => {
    expect(OLLAMA_PRESET.id).toBe('ollama');
    expect(OLLAMA_PRESET.baseURL).toBe('http://localhost:11434/v1');
    expect(OLLAMA_PRESET.models.length).toBeGreaterThan(0);
    expect(OLLAMA_PRESET.defaultModel).toBe(OLLAMA_PRESET.models[0]);
    expect(OLLAMA_PRESET.apiKey).toBe('');
    expect(OLLAMA_PRESET.hasApiKey).toBe(false);
    expect(OLLAMA_PRESET.local).toBe(true);
  });
});

describe('cloud quick presets (OpenAI / OpenRouter / NVIDIA)', () => {
  it('OPENAI_PRESET points at the official OpenAI-compatible endpoint', () => {
    expect(OPENAI_PRESET.id).toBe('openai');
    expect(OPENAI_PRESET.baseURL).toBe('https://api.openai.com/v1');
    expect(OPENAI_PRESET.models.length).toBeGreaterThan(0);
    expect(OPENAI_PRESET.defaultModel).toBe(OPENAI_PRESET.models[0]);
    expect(OPENAI_PRESET.apiKey).toBe('');
    expect(OPENAI_PRESET.local).toBeUndefined();
    // Ships with text-to-image enabled (gpt-image-1) so image requests render
    // as real pictures instead of SVG.
    expect(OPENAI_PRESET.imageGen).toBe(true);
    expect(OPENAI_PRESET.imageGenModel).toBe('gpt-image-1');
  });

  it('OPENROUTER_PRESET uses the /api/v1 endpoint and model-per-org naming', () => {
    expect(OPENROUTER_PRESET.id).toBe('openrouter');
    expect(OPENROUTER_PRESET.baseURL).toBe('https://openrouter.ai/api/v1');
    expect(OPENROUTER_PRESET.defaultModel).toMatch(/^[a-z0-9-]+\//);
  });

  it('NVIDIA_PRESET uses the NIM integrate endpoint', () => {
    expect(NVIDIA_PRESET.id).toBe('nvidia');
    expect(NVIDIA_PRESET.baseURL).toBe('https://integrate.api.nvidia.com/v1');
    expect(NVIDIA_PRESET.defaultModel).toMatch(/^[a-z0-9-]+\//);
  });

  it('CUSTOM_PRESETS lists all four chips with unique ids', () => {
    expect(CUSTOM_PRESETS.map(p => p.id)).toEqual(['ollama', 'openai', 'openrouter', 'nvidia']);
    expect(new Set(CUSTOM_PRESETS.map(p => p.id)).size).toBe(CUSTOM_PRESETS.length);
    for (const p of CUSTOM_PRESETS) {
      expect(p.baseURL).not.toBe('');
      expect(p.models.length).toBeGreaterThan(0);
    }
  });
});

describe('text-to-image capability detection', () => {
  it('detects image-capable model names', () => {
    expect(isImageModelName('gpt-image-1')).toBe(true);
    expect(isImageModelName('dall-e-3')).toBe(true);
    expect(isImageModelName('cogview-4')).toBe(true);
    expect(isImageModelName('flux-dev')).toBe(true);
    expect(isImageModelName('gemini-2.5-flash-image')).toBe(true);
    expect(isImageModelName('deepseek-v4-flash')).toBe(false);
    expect(isImageModelName('gpt-4o-mini')).toBe(false);
    expect(isImageModelName('')).toBe(false);
    expect(isImageModelName(undefined)).toBe(false);
  });

  it('enables via the explicit custom-provider flag', () => {
    const openai: CustomProvider = { ...OPENAI_PRESET };
    expect(imageGenEnabled([openai], 'openai', 'gpt-4o-mini')).toBe(true);
    expect(imageGenModelFor([openai], 'openai', 'gpt-4o-mini')).toBe('gpt-image-1');
  });

  it('enables via an image-capable chat model name even without the flag', () => {
    expect(imageGenEnabled([], 'openai', 'gpt-image-1')).toBe(true);
    expect(imageGenModelFor([], 'openai', 'gpt-image-1')).toBe('gpt-image-1');
    // Built-in providers light up the same way (e.g. a cogview model on GLM).
    expect(imageGenEnabled([], 'glm', 'cogview-4')).toBe(true);
  });

  it('prefers the explicit image model over the chat model', () => {
    const custom: CustomProvider = { ...OPENAI_PRESET, imageGenModel: 'dall-e-3' };
    expect(imageGenModelFor([custom], 'openai', 'gpt-4o-mini')).toBe('dall-e-3');
  });

  it('stays disabled for plain chat models without the flag', () => {
    expect(imageGenEnabled([], 'deepseek-openai', 'deepseek-v4-flash')).toBe(false);
    expect(imageGenEnabled([OLLAMA], 'ollama', 'qwen2.5-coder:7b')).toBe(false);
    expect(imageGenEnabled([], 'qwen', 'qwen3-coder-next')).toBe(false);
    expect(imageGenEnabled([], 'glm', 'glm-5.2')).toBe(false);
  });

  it('falls back to gpt-image-1 as the default image model', () => {
    const custom: CustomProvider = { ...OLLAMA, imageGen: true };
    expect(imageGenModelFor([custom], 'ollama', 'qwen2.5-coder:7b')).toBe('gpt-image-1');
  });

  it('treats the new built-in OpenAI entry as image-capable', () => {
    expect(imageGenEnabled([], 'openai', 'gpt-5.2')).toBe(true);
    expect(imageGenModelFor([], 'openai', 'gpt-5.2')).toBe('gpt-image-1');
    // A user-supplied custom entry with the same id wins over the built-in.
    const custom: CustomProvider = { ...OPENAI_PRESET, imageGenModel: 'dall-e-3' };
    expect(imageGenModelFor([custom], 'openai', 'gpt-5.2')).toBe('dall-e-3');
  });

  it('infers the wire protocol from the endpoint URL', () => {
    expect(protocolForURL('https://api.minimaxi.com/anthropic')).toBe('anthropic');
    expect(protocolForURL('https://api.minimaxi.com/anthropic/')).toBe('anthropic');
    expect(protocolForURL('https://api.deepseek.com/anthropic')).toBe('anthropic');
    // 官方域也是厂商事实（W1b-2 内置后）。
    expect(protocolForURL('https://api.anthropic.com/v1')).toBe('anthropic');
    expect(protocolForURL('https://api.openai.com/v1')).toBe('openai');
    expect(protocolForURL('https://openrouter.ai/api/v1')).toBe('openai');
    expect(protocolForURL('')).toBe('openai');
    expect(protocolForURL(undefined)).toBe('openai');
  });

  it('lets an overridden GLM Anthropic endpoint select the Anthropic wire protocol', () => {
    expect(resolveProviderProtocol(
      'openai',
      'https://open.bigmodel.cn/api/anthropic',
      true,
    )).toBe('anthropic');
    // An explicit protocol choice remains authoritative over URL detection.
    expect(resolveProviderProtocol(
      'openai',
      'https://open.bigmodel.cn/api/anthropic',
      true,
      'openai',
    )).toBe('openai');
    // The registry protocol remains the default when the endpoint is untouched.
    expect(resolveProviderProtocol('openai', 'https://api.z.ai/api/coding/paas/v4', false)).toBe('openai');
  });

  it('ships the 8 built-in providers with the official endpoints and model libraries', () => {
    expect(PROVIDERS).toHaveLength(9);
    expect(baseURLFor('moonshot')).toBe('https://api.moonshot.cn/v1');
    expect(baseURLFor('minimax')).toBe('https://api.minimaxi.com/anthropic');
    expect(baseURLFor('openai')).toBe('https://api.openai.com/v1');
    expect(baseURLFor('openrouter')).toBe('https://openrouter.ai/api/v1');
    expect(baseURLFor('nvidia')).toBe('https://integrate.api.nvidia.com/v1');
    expect(isProviderId('deepseek-anthropic')).toBe(false);
    expect(PROVIDERS.find((p) => p.id === 'minimax')?.protocol).toBe('anthropic');
    expect(PROVIDERS.find((p) => p.id === 'nvidia')?.protocol).toBe('openai');
    for (const def of PROVIDERS) {
      expect(def.models.length).toBeGreaterThan(0);
      expect(def.models[0]).toBe(def.defaultModel);
    }
  });

  describe('firstTokenHintTimeoutMs', () => {
    it('keeps the fast-chat default for quick providers and models', () => {
      expect(firstTokenHintTimeoutMs('qwen', 'qwen3-coder-next')).toBe(15_000);
      expect(firstTokenHintTimeoutMs('openai', 'gpt-4o')).toBe(15_000);
      expect(firstTokenHintTimeoutMs('anthropic', 'claude-sonnet')).toBe(15_000);
      expect(firstTokenHintTimeoutMs('glm', 'glm-4-plus')).toBe(15_000);
    });

    it('raises the budget for slow-reasoning models (deepseek-reasoner, o1/o3)', () => {
      expect(firstTokenHintTimeoutMs('deepseek-openai', 'deepseek-reasoner')).toBe(30_000);
      expect(firstTokenHintTimeoutMs('openai', 'o1')).toBe(30_000);
      expect(firstTokenHintTimeoutMs('openai', 'o3-mini')).toBe(30_000);
      // The deepseek family is slow to first token even on its fast chat model.
      expect(firstTokenHintTimeoutMs('deepseek-openai', 'deepseek-v4-flash')).toBe(30_000);
    });

    it('raises the budget for local endpoints (ollama / LM Studio)', () => {
      expect(firstTokenHintTimeoutMs('ollama', 'llama3.1')).toBe(30_000);
      expect(firstTokenHintTimeoutMs('lmstudio', 'qwen2.5-coder')).toBe(30_000);
    });

    it('is resilient to missing inputs', () => {
      expect(firstTokenHintTimeoutMs(undefined, undefined)).toBe(15_000);
      expect(firstTokenHintTimeoutMs('', '')).toBe(15_000);
      expect(firstTokenHintTimeoutMs(null, null)).toBe(15_000);
    });
  });
});

describe('reasoning-effort capability detection', () => {
  it('matches 2026+ reasoning-capable model families by name', () => {
    // 2026+ families → supported. claude-sonnet-4-6 and the qwen N-max tier
    // are on the list because promptBudgetDefaults treats them as the current
    // generation — the two capability tables must not disagree.
    for (const model of [
      'gpt-5.2', 'openai/gpt-5.2', 'glm-5.3-flash', 'glm-5.2', 'deepseek-v4-flash', 'deepseek-r2',
      'kimi-k3', 'MiniMax-M2.7', 'gemini-3-pro', 'claude-5-sonnet', 'claude-sonnet-4-6',
      'claude-sonnet-4.6', 'qwen3.5-max', 'qwen3-max', 'qwq-32b', 'qwen4',
    ]) {
      expect(isReasoningModelName(model)).toBe(true);
    }
    // Pre-2026 / non-reasoning names → NOT supported (the conservative rule).
    for (const model of [
      'gpt-4o-mini', 'o3-mini', 'qwen3-coder-next', 'qwen2.5-coder:7b', 'glm-4.5',
      'deepseek-reasoner', 'deepseek-r1', 'anthropic/claude-sonnet-4', 'kimi-k2.6', 'MiniMax-M1',
      'gemini-2.5-flash', '', undefined,
    ]) {
      expect(isReasoningModelName(model)).toBe(false);
    }
    // Same model id, different capability: glm-5.2 draws images via SVG only
    // but DOES accept reasoning_effort.
    expect(isImageModelName('glm-5.2')).toBe(false);
    expect(isReasoningModelName('glm-5.2')).toBe(true);
  });

  it('resolveReasoningEffort reads the per-model row setting (modelBudgets)', () => {
    // Auto (no setting): the 2026+ pattern decides, level medium.
    expect(resolveReasoningEffort({ provider: 'openai', model: 'gpt-5.2' }))
      .toEqual({ supported: true, effort: 'medium' });
    expect(resolveReasoningEffort({ provider: 'qwen', model: 'qwen3-coder-next' }))
      .toEqual({ supported: false });
    // The setting lives ON THE MODEL ROW (same slot as the token budgets):
    // deepseek-v4-flash and deepseek-v4-pro carry DIFFERENT values.
    const custom: CustomProvider = {
      ...OLLAMA_PRESET, id: 'ds', name: 'DS', baseURL: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash', 'deepseek-v4-pro'],
      modelBudgets: {
        'deepseek-v4-flash': { reasoningEffort: 'low' },
        'deepseek-v4-pro': { reasoningEffort: 'high' },
      },
    };
    expect(resolveReasoningEffort({ provider: 'ds', model: 'deepseek-v4-flash', customProviders: [custom] }))
      .toEqual({ supported: true, effort: 'low' });
    expect(resolveReasoningEffort({ provider: 'ds', model: 'deepseek-v4-pro', customProviders: [custom] }))
      .toEqual({ supported: true, effort: 'high' });
    // A sibling model without its own row entry falls back to auto.
    expect(resolveReasoningEffort({ provider: 'ds', model: 'deepseek-chat', customProviders: [custom] }))
      .toEqual({ supported: false });
    // 'off' silences even a 2026+ model.
    const off: CustomProvider = {
      ...custom,
      modelBudgets: { 'deepseek-v4-flash': { reasoningEffort: 'off' } },
    };
    expect(resolveReasoningEffort({ provider: 'ds', model: 'deepseek-v4-flash', customProviders: [off] }))
      .toEqual({ supported: false });
  });

  it('resolveAnthropicThinkingBudget：只给 Claude 3.7/4，思考旋钮复用同一档位', () => {
    // 官方 Claude 4 + anthropic 协议：默认中档 8k。
    expect(resolveAnthropicThinkingBudget({ provider: 'anthropic', model: 'claude-sonnet-4-5', protocol: 'anthropic' }))
      .toBe(8_192);
    // 其他 anthropic 兼容端点不保证吃 thinking 字段，一律不发。
    expect(resolveAnthropicThinkingBudget({ provider: 'glm', model: 'glm-5.3', protocol: 'anthropic' }))
      .toBeUndefined();
    expect(resolveAnthropicThinkingBudget({ provider: 'deepseek', model: 'deepseek-v4.1', protocol: 'anthropic' }))
      .toBeUndefined();
    // 非 anthropic 协议不开启。
    expect(resolveAnthropicThinkingBudget({ provider: 'anthropic', model: 'claude-sonnet-4-5', protocol: 'openai' }))
      .toBeUndefined();
    // 模型行的低/中/高/关闭旋钮直接映射预算。
    const custom: CustomProvider = {
      ...OLLAMA_PRESET, id: 'anth', name: 'Anth', baseURL: 'https://api.anthropic.com',
      defaultModel: 'claude-opus-4-1', models: ['claude-opus-4-1'],
      modelBudgets: { 'claude-opus-4-1': { reasoningEffort: 'high' } },
    };
    expect(resolveAnthropicThinkingBudget({ provider: 'anth', model: 'claude-opus-4-1', customProviders: [custom], protocol: 'anthropic' }))
      .toBe(16_384);
    const off: CustomProvider = { ...custom, modelBudgets: { 'claude-opus-4-1': { reasoningEffort: 'off' } } };
    expect(resolveAnthropicThinkingBudget({ provider: 'anth', model: 'claude-opus-4-1', customProviders: [off], protocol: 'anthropic' }))
      .toBeUndefined();
    // 单轮覆盖（修复轮升 high）不改模型行设置，只影响这一条适配器；
    // 用户显式关闭思考时保持关闭，不偷偷为修复轮打开。
    expect(resolveAnthropicThinkingBudget(
      { provider: 'anth', model: 'claude-opus-4-1', customProviders: [off], protocol: 'anthropic' }, 'high',
    )).toBeUndefined();
    expect(resolveAnthropicThinkingBudget(
      { provider: 'anthropic', model: 'claude-sonnet-4-5', protocol: 'anthropic' }, 'high',
    )).toBe(16_384);
    expect(resolveAnthropicThinkingBudget(
      { provider: 'anth', model: 'claude-opus-4-1', customProviders: [custom], protocol: 'anthropic' }, 'off',
    )).toBeUndefined();
  });

  it('端点词表：DeepSeek V4.x 合法档位不含 medium——缺档撤参不发（2026-11-18 真机 400 判例）', () => {
    // auto（medium）被词表撤掉：端点默认档就是 medium 的最近解释。
    expect(resolveReasoningEffort({ provider: 'deepseek', model: 'deepseek-v4.1' }))
      .toEqual({ supported: false });
    expect(resolveReasoningEffort({ provider: 'deepseek', model: 'deepseek-v4-flash' }))
      .toEqual({ supported: false });
    // 词表内的档位原样发。
    expect(resolveReasoningEffort({ provider: 'deepseek', model: 'deepseek-v4.1' }, 'low'))
      .toEqual({ supported: true, effort: 'low' });
    expect(resolveReasoningEffort({ provider: 'deepseek', model: 'deepseek-v4.1' }, 'high'))
      .toEqual({ supported: true, effort: 'high' });
    // 显式选了 medium 也一样撤：用户旋钮不能把回合打成 400。
    expect(resolveReasoningEffort({ provider: 'deepseek', model: 'deepseek-v4.1' }, 'medium'))
      .toEqual({ supported: false });
    // 词表外的族不受影响。
    expect(resolveReasoningEffort({ provider: 'openai', model: 'gpt-5.2' }))
      .toEqual({ supported: true, effort: 'medium' });
  });

  it('resolveReasoningEffort: built-in override via modelBudgets, custom wins, anthropic gated', () => {
    const override = {
      glm: {
        modelBudgets: { 'glm-5.3-flash': { reasoningEffort: 'high' as const } },
      },
    };
    // Built-in override row setting forces the level despite being a matched
    // name anyway (the override is what makes an UNMATCHED name send).
    expect(resolveReasoningEffort({ provider: 'glm', model: 'glm-5.3-flash', providerOverrides: override }))
      .toEqual({ supported: true, effort: 'high' });
    expect(resolveReasoningEffort({ provider: 'glm', model: 'glm-5.2', providerOverrides: override }))
      .toEqual({ supported: true, effort: 'medium' });
    // Custom-provider entry wins over the built-in override.
    const custom: CustomProvider = {
      ...OLLAMA_PRESET, id: 'glm', name: 'GLM proxy', baseURL: 'https://glm.example.com/v1',
      defaultModel: 'glm-5.3-flash', models: ['glm-5.3-flash'],
      modelBudgets: { 'glm-5.3-flash': { reasoningEffort: 'off' } },
    };
    expect(resolveReasoningEffort({ provider: 'glm', model: 'glm-5.3-flash', customProviders: [custom], providerOverrides: override }))
      .toEqual({ supported: false });
    // Anthropic-protocol endpoints never receive the parameter (they reject
    // unknown top-level fields), even with an explicit level.
    expect(resolveReasoningEffort({ provider: 'glm', model: 'glm-5.3-flash', providerOverrides: override, protocol: 'anthropic' }))
      .toEqual({ supported: false });
    // No model → nothing.
    expect(resolveReasoningEffort({ provider: 'openai', model: '  ' })).toEqual({ supported: false });
  });

  it('resolveReasoningEffort: 每调用覆盖（判例/路由/简单回合降档）', () => {
    // 覆盖只「降档或撤回」本来就会带参数的一次调用：gpt-5.2 自动档 medium，
    // 判例/路由那一次压到 low。
    expect(resolveReasoningEffort({ provider: 'openai', model: 'gpt-5.2' }, 'low'))
      .toEqual({ supported: true, effort: 'low' });
    // 'off' 撤回参数（模型仍可能自行推理，但对不支持「关思考」的 provider
    // 至少不再显式加档）。
    expect(resolveReasoningEffort({ provider: 'openai', model: 'gpt-5.2' }, 'off'))
      .toEqual({ supported: false });
    // 不给本就不支持推理的模型凭空加参数：覆盖是空操作。
    expect(resolveReasoningEffort({ provider: 'qwen', model: 'qwen3-coder-next' }, 'low'))
      .toEqual({ supported: false });
    // undefined = 完全按现状解析（不加此参逐字节一致）。
    expect(resolveReasoningEffort({ provider: 'openai', model: 'gpt-5.2' }, undefined))
      .toEqual({ supported: true, effort: 'medium' });
  });
});

describe('planThinkingOffExtraBody（压暗思考参数）', () => {
  it('glm-5.3 系强制思考模型发 enabled+low（官方口径，disabled 已废弃）', () => {
    expect(planThinkingOffExtraBody('glm', 'https://open.bigmodel.cn/api/anthropic', 'glm-5.3-flash'))
      .toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'low' });
    expect(planThinkingOffExtraBody('glm', 'https://api.z.ai/api/coding/paas/v4', 'glm-5.3'))
      .toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'low' });
  });

  it('老 GLM 照旧发 disabled（4.5/4.6/5.0-5.2 实测生效）', () => {
    expect(planThinkingOffExtraBody('glm', 'https://open.bigmodel.cn/api/paas/v4', 'glm-4.6'))
      .toEqual({ thinking: { type: 'disabled' } });
    // 未带模型时保守回退 disabled（旧调用方逐字节兼容）。
    expect(planThinkingOffExtraBody('glm', 'https://open.bigmodel.cn/api/anthropic'))
      .toEqual({ thinking: { type: 'disabled' } });
  });

  it('非 GLM provider / 非 bigmodel 端点不给参数', () => {
    expect(planThinkingOffExtraBody('deepseek-openai', 'https://api.deepseek.com', 'glm-5.3-flash')).toBeUndefined();
    expect(planThinkingOffExtraBody(undefined, undefined, undefined)).toBeUndefined();
  });

  it('custom provider 名字不带 glm 但端点是 bigmodel 也命中（host 兜底）', () => {
    expect(planThinkingOffExtraBody('my-relay', 'https://open.bigmodel.cn/api/anthropic', 'glm-5.3-flash'))
      .toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'low' });
  });
});

describe('supportsLightAuxCall（后台轻档调用能力）', () => {
  it('支持 reasoning_effort low / GLM 关思考 / 官方 Claude 的端点可用', () => {
    // DeepSeek V4 系：能发 reasoning_effort=low（词表允许 low）。
    expect(supportsLightAuxCall({ provider: 'deepseek', model: 'deepseek-v4-flash' })).toBe(true);
    // GLM 5.3：走 thinking enabled + reasoning_effort low。
    expect(supportsLightAuxCall({ provider: 'glm', model: 'glm-5.3-flash' })).toBe(true);
    // 普通无暗推理模型：轻档补全本身就很轻。
    expect(supportsLightAuxCall({ provider: 'openai', model: 'gpt-4o' })).toBe(true);
    // 官方 Claude 3.7/4：走原生 thinking 预算控制。
    expect(supportsLightAuxCall({ provider: 'anthropic', model: 'claude-sonnet-4-5', protocol: 'anthropic' })).toBe(true);
  });

  it('命中已知推理族却没有可用旋钮时返回 false（应走模板 lesson）', () => {
    // deepseek-reasoner 不在 2026+ reasoning_effort 名单，也没有关思考开关。
    expect(supportsLightAuxCall({ provider: 'deepseek', model: 'deepseek-reasoner' })).toBe(false);
    // 模型行显式关闭 reasoning_effort（撤参）时，推理族仍然会暗思考。
    const custom: CustomProvider = {
      ...OLLAMA_PRESET, id: 'ds', name: 'DS', baseURL: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'],
      modelBudgets: { 'deepseek-v4-flash': { reasoningEffort: 'off' } },
    };
    expect(supportsLightAuxCall({ provider: 'ds', model: 'deepseek-v4-flash', customProviders: [custom] })).toBe(false);
  });
});

describe('parseExtraBodyJson（自定义供应商额外请求体）', () => {
  it('空白 = 撤掉字段；合法对象原样返回', () => {
    expect(parseExtraBodyJson('')).toEqual({ ok: true });
    expect(parseExtraBodyJson('   ')).toEqual({ ok: true });
    expect(parseExtraBodyJson('{"enable_thinking": true}')).toEqual({ ok: true, value: { enable_thinking: true } });
  });

  it('非对象或坏 JSON 判失败，防止半截配置落盘', () => {
    expect(parseExtraBodyJson('[1, 2]')).toEqual({ ok: false });
    expect(parseExtraBodyJson('"str"')).toEqual({ ok: false });
    expect(parseExtraBodyJson('{"enable_thinking":')).toEqual({ ok: false });
  });
});

describe('validateCustomProviderId（自定义供应商 ID 校验）', () => {
  const customs = [{ id: 'custom001' }, { id: 'my-relay' }];

  it('接受合法 ID 并 trim 两端空白', () => {
    expect(validateCustomProviderId('  my-gateway_2  ', customs)).toEqual({ ok: true, id: 'my-gateway_2' });
    expect(validateCustomProviderId('a', customs)).toEqual({ ok: true, id: 'a' });
    expect(validateCustomProviderId('custom002', customs)).toEqual({ ok: true, id: 'custom002' });
  });

  it('空 ID 判 empty', () => {
    expect(validateCustomProviderId('', customs)).toEqual({ ok: false, reason: 'empty' });
    expect(validateCustomProviderId('   ', customs)).toEqual({ ok: false, reason: 'empty' });
  });

  it('与内置或其他自定义重复判 duplicate；改自己不算重复', () => {
    expect(validateCustomProviderId('openai', customs)).toEqual({ ok: false, reason: 'duplicate' });
    expect(validateCustomProviderId('my-relay', customs)).toEqual({ ok: false, reason: 'duplicate' });
    expect(validateCustomProviderId('my-relay', customs, 'my-relay')).toEqual({ ok: true, id: 'my-relay' });
  });

  it('含空格/斜杠/冒号/以符号开头/超长判 invalid（这些字符会污染密钥槽与缓存键）', () => {
    expect(validateCustomProviderId('my relay', customs)).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomProviderId('my/relay', customs)).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomProviderId('my::relay', customs)).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomProviderId('-relay', customs)).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomProviderId('_relay', customs)).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomProviderId('a'.repeat(65), customs)).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomProviderId('a'.repeat(64), customs)).toEqual({ ok: true, id: 'a'.repeat(64) });
    expect(validateCustomProviderId('供应商', customs)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('scrubLegacyModelTokenBudgets（2026-12-15 token 上限自动档清理）', () => {
  it('清掉 modelBudgets 里的窗口/输出覆盖，保留 reasoningEffort', () => {
    const cfg = {
      customProviders: [{
        id: 'custom001',
        modelBudgets: {
          'm1': { contextWindowTokens: 32000, outputReserveTokens: 4096, reasoningEffort: 'high' as const },
          'm2': { contextWindowTokens: 32000 },
        },
      }],
      providerOverrides: {},
    };
    expect(scrubLegacyModelTokenBudgets(cfg)).toBe(true);
    expect(cfg.customProviders[0].modelBudgets as Record<string, unknown> | undefined).toEqual({ m1: { reasoningEffort: 'high' } });
  });

  it('保留 safetyMarginTokens，只清窗口/输出', () => {
    const cfg = {
      customProviders: [],
      providerOverrides: { glm: { modelBudgets: { 'glm-5.2': { contextWindowTokens: 64000, safetyMarginTokens: 1024 } } } },
    };
    expect(scrubLegacyModelTokenBudgets(cfg)).toBe(true);
    expect(cfg.providerOverrides.glm.modelBudgets as Record<string, unknown> | undefined).toEqual({ 'glm-5.2': { safetyMarginTokens: 1024 } });
  });

  it('整条只剩 token 覆盖时删掉整个 modelBudgets；没改动时返回 false', () => {
    const cfg = {
      customProviders: [{ id: 'c1', modelBudgets: { m: { outputReserveTokens: 100 } } }],
      providerOverrides: {},
    };
    expect(scrubLegacyModelTokenBudgets(cfg)).toBe(true);
    expect(cfg.customProviders[0].modelBudgets).toBeUndefined();

    const clean = {
      customProviders: [{ id: 'c1', modelBudgets: { m: { reasoningEffort: 'low' as const } } }],
      providerOverrides: { glm: { modelBudgets: {} } },
    };
    expect(scrubLegacyModelTokenBudgets(clean)).toBe(false);
    expect(scrubLegacyModelTokenBudgets({})).toBe(false);
    expect(scrubLegacyModelTokenBudgets({ customProviders: null, providerOverrides: null })).toBe(false);
  });

  it('供应商级 token 字段不在清理范围（配置手工调参口保留）', () => {
    const cfg = {
      customProviders: [{ id: 'c1', contextWindowTokens: 128000, modelBudgets: { m: { contextWindowTokens: 64000 } } }],
      providerOverrides: {},
    };
    expect(scrubLegacyModelTokenBudgets(cfg)).toBe(true);
    expect((cfg.customProviders[0] as { contextWindowTokens?: number }).contextWindowTokens).toBe(128000);
  });
});
