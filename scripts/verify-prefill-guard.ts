// scripts/verify-prefill-guard.ts
// 预填充守卫的真机探针（2026-12-22，对应 docs/compaction-cache-and-orchestration-design-2026-12.md §A8）。
//
// 要验证的事：首块延迟（TTFT）确实是载荷的物理函数，且 ContextEngine 学出的
// 会话上限（effectiveMaxTokens）会把下一发的载荷压在能快速回首块的区间里。
// 单元测试只能证明策略接线，收敛速度必须拿真实端点读数。
//
// 做法刻意贴引擎的真实发送序列（InspectorLoopEngine.ts 的 THINK 前段）：
//   ① 旧大输出头尾裁剪（pruneOldToolOutputs，水位 = provider 窗口）
//   ② 排期（suggestCompaction）→ compact-now 时 compactBeforeSend
//   ③ streamWithDeadline 请求（status 帧不算首块，与生产同口径）
//   ④ 成功后 observeFirstTokenLatency；首块超时则 notePrefillStall + 按
//      shrinkToTokens（载荷的一半）压缩，与引擎救援同一形状
//   ⑤ 追加一段 read_file 形状的合成大输出，模拟长任务每轮增长的载荷
//
// 用法（会真实花钱，默认每轮一次请求）：
//   bun run verify:prefill-guard -- [--provider glm] [--model glm-4.6] \
//     [--rounds 6] [--seed-tokens 20000] [--grow-tokens 8000] \
//     [--window 1000000] [--first-token-ms 90000] [--dry-run]
//
// 建议先跑 mock 形状（--dry-run 不联网，只打印每轮的估算载荷与排期），确认
// 参数后再打真端点。provider/key 读 ~/.pure/config.json 与 secrets.json，
// 与 CLI 同源；--api-key 可临时覆盖。

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createAdapter } from '../src/evaluation/codingAgentExecutor';
import { baseURLFor, customBaseURL, customProviderFor, promptBudgetForProvider, resolvePromptBudget, type CustomProvider, type ProbedCapability, type ProviderOverride } from '../src/shared/providers';
import { ContextEngine } from '../src/harness/ContextEngine';
import { estimateMessageTokens } from '../src/shared/tokenEstimate';
import { pruneOldToolOutputs } from '../src/shared/toolOutputPrune';
import { streamWithDeadline } from '../src/engine/streamDeadline';
import type { LLMAdapter, LLMChunk, Message } from '../src/shared/types';

// ── 参数 ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const next = argv[index + 1];
  return next && !next.startsWith('--') ? next : '';
};
const num = (name: string, fallback: number): number => {
  const raw = flag(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(`${name} 需要正数，收到 "${raw}"`);
    process.exit(2);
  }
  return parsed;
};
const rounds = Math.floor(num('--rounds', 6));
/** 初始用户消息的体量（token）：一次就站在大载荷上，不用先爬几十轮。 */
const seedTokens = Math.floor(num('--seed-tokens', 20_000));
/** 每轮新增的合成 read_file 输出体量（token）。 */
const growTokens = Math.floor(num('--grow-tokens', 8_000));
const firstTokenMs = Math.floor(num('--first-token-ms', 90_000));
const windowOverride = flag('--window') ? Math.floor(num('--window', 1_000_000)) : undefined;
const dryRun = argv.includes('--dry-run');
/** 材料形态：synth（重复行）/ prose（英文散文）/ code（TS 源码）/ json（结构化数据）。
 *  estimateTextTokens 对拉丁文本分字符类计（字母 5.5 / 数字 1.5 / 标点 1.5 /
 *  空白 2.5，2026-12-22 标定，见 §A8）；真实分词器在
 *  散文、源码、JSON 上密度不同，所以标定必须分形态量，不能拿一种推全部。 */
const content = (flag('--content') || 'synth') as 'synth' | 'prose' | 'code' | 'json';
if (!['synth', 'prose', 'code', 'json'].includes(content)) {
  console.error('--content 只能是 synth / prose / code / json');
  process.exit(2);
}

// ── 配置与钥匙（镜像产品：env > config.json > custom 条目 > secrets.json）──
interface PureConfigLite {
  provider?: string;
  model?: string;
  apiKey?: string;
  customProviders?: CustomProvider[];
  providerOverrides?: Record<string, ProviderOverride>;
  capabilityProbes?: Record<string, ProbedCapability>;
}
let cfg: PureConfigLite = {};
try {
  cfg = JSON.parse(await readFile(join(homedir(), '.pure', 'config.json'), 'utf8')) as PureConfigLite;
} catch {
  // 没有配置文件就只用 CLI 参数 + 环境变量；缺钥匙在下面报。
}
const provider = flag('--provider') || cfg.provider || 'glm';
const custom = customProviderFor(cfg.customProviders, provider);
const model = flag('--model') || custom?.defaultModel || cfg.model || 'glm-4.6';

const ENV_KEY: Record<string, string | undefined> = {
  'deepseek-openai': process.env.DEEPSEEK_API_KEY,
  'deepseek-anthropic': process.env.DEEPSEEK_API_KEY,
  qwen: process.env.DASHSCOPE_API_KEY,
  glm: process.env.ZHIPU_API_KEY,
  moonshot: process.env.MOONSHOT_API_KEY,
  minimax: process.env.MINIMAX_API_KEY,
  openai: process.env.OPENAI_API_KEY,
  openrouter: process.env.OPENROUTER_API_KEY,
  nvidia: process.env.NVIDIA_API_KEY,
};
let apiKey = flag('--api-key') || ENV_KEY[provider] || custom?.apiKey || cfg.apiKey || '';
if (!apiKey && !dryRun) {
  try {
    const secrets = JSON.parse(await readFile(join(homedir(), '.pure', 'secrets.json'), 'utf8')) as Record<string, unknown>;
    // secrets.json 是扁平键（"llm.apiKey.<provider>"），不是嵌套对象。
    apiKey = String(secrets[`llm.apiKey.${provider}`] ?? secrets['llm.apiKey'] ?? '').trim();
  } catch {
    // fall through
  }
}
if (!apiKey && !dryRun) {
  console.error(`没有 ${provider} 的钥匙（env / config.json apiKey / secrets.json / --api-key）。`);
  process.exit(2);
}
const baseURL = customBaseURL(cfg.customProviders, provider, cfg.providerOverrides) ?? baseURLFor(provider);

// ── 装配（与生产的 ContextEngine 同参数形状）────────────────────────────
const budget = promptBudgetForProvider(
  cfg.customProviders,
  provider,
  model,
  cfg.providerOverrides,
  cfg.capabilityProbes,
);
const resolved = resolvePromptBudget(budget);
/** 探针的窗口：--window 可强行模拟 1M 大窗口，否则用产品解析出的可用输入。 */
const maxTokens = windowOverride ?? resolved.availableInputTokens;

const llm: LLMAdapter = dryRun
  ? {
      // dry-run 用空流：只走压缩/排期/估算，不发请求。
      stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'dry-run summary', toolCalls: [] }),
    }
  : createAdapter({ provider, model, apiKey, baseURL });

const engine = new ContextEngine({
  maxMessages: 20,
  maxTokens,
  // L2 摘要用同一个适配器：救援/主动压缩的中文摘要路径也走真实模型。
  llm,
  tools: [],
});

const PROSE_SAMPLE = [
  'The compaction layer runs before every send and measures the payload in provider tokens.',
  'A long session spends most of its window on tool output, not on the conversation itself.',
  'When the first token takes too long, the cause is usually server-side prefill of a large request.',
  'The guard learns a lower ceiling from observed latency and relaxes it again after healthy rounds.',
  'Nothing here decides what the model should do; it only bounds how much text gets resent.',
].join(' ');
const CODE_SAMPLE = [
  'export function compactBeforeSend(messages: Message[], schedule?: CompactionSchedule) {',
  "  const trigger = schedule?.triggerTokens ?? Math.floor(configuredMax * 0.85);",
  '  const kept = messages.filter((message, index) => index < messages.length - 2);',
  "  return { messages: kept, evicted: messages.length - kept.length, reason: 'soft-budget' };",
  '}',
  'const DEFAULT_WINDOW_TOKENS = 131_072;',
  'interface ProbeResult { round: number; ttftMs: number; payloadTokens: number }',
].join('\n');
const JSON_SAMPLE = JSON.stringify(
  Array.from({ length: 6 }, (_, index) => ({
    id: `tool_${index + 1}`,
    name: index % 2 === 0 ? 'read_file' : 'code_searcher',
    ok: true,
    durationMs: 120 + index * 37,
    path: `src/harness/ContextEngine${index}.ts`,
  })),
  null,
  2,
);

/** 生成指定 token 估算量的材料。估算与实际由同一个函数量，所以标定时
 *  两边的输入必须完全一致。 */
const fixture = (tokens: number, tag: string): string => {
  const target = tokens * 4;
  const line = content === 'prose'
    ? `${PROSE_SAMPLE}\n`
    : content === 'code'
      ? `${CODE_SAMPLE}\n`
      : content === 'json'
        ? `${JSON_SAMPLE}\n`
        : `// ${tag}: synthetic fixture line for the prefill guard probe\n`;
  return `${tag}\n${line.repeat(Math.max(1, Math.ceil(target / line.length)))}`;
};

let messages: Message[] = [
  { role: 'system', content: 'You are a diagnostic probe. Reply with one short line. Do not use tools.' },
  {
    role: 'user',
    content: `这是长上下文探针的材料（${content}，用于测量首块延迟与估价比）。收到后只回一行 OK。\n\n${fixture(seedTokens, 'seed')}`,
  },
];

// ── 输出工具 ────────────────────────────────────────────────────────────
const k = (tokens: number | undefined): string =>
  tokens === undefined ? '—' : tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}k` : `${tokens}`;
const sec = (ms: number | undefined): string => (ms === undefined ? '—' : `${(ms / 1000).toFixed(1)}s`);
const pad = (text: string, width: number): string => text.padEnd(width, ' ');

console.log('预填充守卫探针');
console.log(`  provider=${provider} model=${model} window=${k(maxTokens)} firstTokenCap=${sec(firstTokenMs)}`);
console.log(`  rounds=${rounds} seed=${k(estimateMessageTokens(messages))} grow/round=${k(growTokens)} content=${content} dryRun=${dryRun}`);
console.log('');
console.log(`${pad('#', 3)} ${pad('载荷(est)', 10)} ${pad('provider', 10)} ${pad('cacheHit', 9)} ${pad('TTFT', 7)} ${pad('上限', 8)} 动作`);

let stalls = 0;
const ttfts: number[] = [];
let compactionCount = 0;
let guardTriggers = 0;

for (let round = 1; round <= rounds; round++) {
  const actions: string[] = [];

  // ① 头尾裁剪（引擎同款，水位 = provider 窗口）
  const windowTokens = engine.inputWindowTokens();
  if (windowTokens && windowTokens > 0) {
    const pruned = pruneOldToolOutputs(messages, windowTokens);
    if (pruned.prunedCount > 0 && pruned.messages !== messages) {
      messages = pruned.messages;
      actions.push(`prune×${pruned.prunedCount}`);
    }
  }

  // ② 排期 → 压缩
  const schedule = engine.suggestCompaction(messages);
  if (schedule.action === 'compact-now') {
    const before = estimateMessageTokens(messages);
    const result = await engine.compactBeforeSend(messages, schedule);
    messages = result.messages;
    compactionCount += 1;
    actions.push(
      `compact→${k(estimateMessageTokens(messages))}` +
      (result.evictedMessages ? ` evict${result.evictedMessages}` : '') +
      (result.microcompactedToolResults ? ` L1×${result.microcompactedToolResults}` : '') +
      (result.microcompactedWriteBodies ? ` L1b×${result.microcompactedWriteBodies}` : '') +
      (result.summarized ? ' sum' : '') +
      ` (was ${k(before)})`,
    );
  } else if (schedule.action === 'defer') {
    actions.push('defer(cache warm)');
  }

  const payloadBefore = estimateMessageTokens(messages);
  const ceilingBefore = engine.prefillCeilingTokens();

  if (dryRun) {
    console.log(`${pad(String(round), 3)} ${pad(k(payloadBefore), 10)} ${pad('—', 10)} ${pad('—', 9)} ${pad('—', 7)} ${pad(k(ceilingBefore), 8)} ${actions.join(' · ') || 'send'}`);
  } else {
    const startedAt = Date.now();
    let firstTokenAt: number | undefined;
    let promptTokens: number | undefined;
    let cacheHitTokens: number | undefined;
    let reply = '';
    let failure: Error | undefined;
    try {
      for await (const chunk of streamWithDeadline(llm, messages, [], undefined, 600_000, firstTokenMs, 120_000)) {
        if (chunk.type === 'status') continue;
        firstTokenAt ??= Date.now();
        if (chunk.type === 'usage') {
          promptTokens = chunk.usage.promptTokens ?? promptTokens;
          cacheHitTokens = chunk.usage.cacheHitTokens ?? cacheHitTokens;
        }
        if (chunk.type === 'content') reply += chunk.content;
        if (chunk.type === 'done') reply = chunk.content || reply;
      }
    } catch (error) {
      failure = error as Error;
    }

    const ttft = firstTokenAt === undefined ? undefined : firstTokenAt - startedAt;
    if (failure) {
      const firstTokenFailure = /first.?token/i.test(failure.message);
      actions.push(firstTokenFailure ? 'STALL(first token)' : `error: ${failure.message.slice(0, 60)}`);
      if (firstTokenFailure) {
        stalls += 1;
        // 与引擎救援同形状：先学上限，再按「载荷的一半」压。
        const learned = engine.notePrefillStall(payloadBefore) ?? 0;
        guardTriggers += 1;
        const shrinkTo = Math.max(16_000, Math.floor(payloadBefore / 2));
        const rescued = await engine.compact(messages, {
          force: true,
          aggressive: true,
          skipSummary: true,
          shrinkToTokens: shrinkTo,
        });
        messages = rescued.messages;
        actions.push(`guard→${k(learned)} shrink→${k(estimateMessageTokens(messages))}`);
      }
      // 超时轮也要留一行：否则表里会凭空少一轮，读的人会以为那一发没发生。
      console.log(`${pad(String(round), 3)} ${pad(k(payloadBefore), 10)} ${pad(k(promptTokens), 10)} ${pad(k(cacheHitTokens), 9)} ${pad(sec(ttft), 7)} ${pad(k(engine.prefillCeilingTokens()), 8)} ${actions.join(' · ')}`);
    } else {
      ttfts.push(ttft ?? 0);
      // 与引擎同源：把 provider 报的 prompt 体量喂回估价比（usageScale）。
      if (promptTokens !== undefined) engine.observePromptUsage(promptTokens, messages);
      const ceiling = engine.prefillCeilingTokens();
      if (ttft !== undefined) engine.observeFirstTokenLatency(ttft, promptTokens ?? payloadBefore);
      const ceilingAfter = engine.prefillCeilingTokens();
      const guardFired = ceilingAfter !== ceiling;
      if (guardFired) guardTriggers += 1;
      console.log(
        `${pad(String(round), 3)} ${pad(k(payloadBefore), 10)} ${pad(k(promptTokens), 10)} ${pad(k(cacheHitTokens), 9)} ` +
        `${pad(sec(ttft), 7)} ${pad(k(ceilingAfter), 8)} ${actions.join(' · ') || 'send'}` +
        `${guardFired ? ` · guard→${k(ceilingAfter)}` : ''}` +
        `${promptTokens ? ` · 比=${(promptTokens / Math.max(1, payloadBefore)).toFixed(3)}` : ''}`,
      );
      if (reply) messages.push({ role: 'assistant', content: reply.slice(0, 400) });
    }
  }

  // ⑤ 每轮追加一段 read_file 形状的合成大输出（长任务的载荷增长源）。
  const toolCallId = `grow_${round}`;
  messages.push({
    role: 'assistant',
    content: '',
    toolCalls: [{ id: toolCallId, index: 0, function: { name: 'read_file', arguments: JSON.stringify({ path: `fixtures/big-${round}.txt` }) } }],
  });
  messages.push({
    role: 'tool',
    content: fixture(growTokens, `round ${round} fixture`),
    toolCallId,
    toolName: 'read_file',
  });
}

// ── 汇总（只陈述读数，不给结论性判断）──────────────────────────────────
const median = (values: number[]): number | undefined => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[middle - 1]! + sorted[middle]!) / 2) : sorted[middle]!;
};
const finalPayload = estimateMessageTokens(messages);
console.log('');
console.log('汇总');
console.log(`  成功请求=${ttfts.length} 首块超时=${stalls} 压缩次数=${compactionCount} 守卫触发=${guardTriggers}`);
console.log(`  TTFT 最小=${sec(ttfts.length ? Math.min(...ttfts) : undefined)} 中位=${sec(median(ttfts))} 最大=${sec(ttfts.length ? Math.max(...ttfts) : undefined)}`);
console.log(`  学出的上限=${k(engine.prefillCeilingTokens())} 最终载荷=${k(finalPayload)}`);
console.log(`  估价比（provider ÷ 估算，1 = 不偏不倚）：usageScale=${engine.getEstimateScale().toFixed(3)}`);
console.log('');
console.log('读法：上限从 — 变成某个数，且之后的载荷 ≤ 上限 → 守卫真的在管这一发；');
console.log('      上限为 — 且载荷持续变大 → 这个端点在观测窗内没有慢到 45s（或无 usage 上报），守卫未触发。');
