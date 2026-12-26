// 缓存窗口观测与压缩排期（2026-12 A-P1，纯逻辑，无 IO）。
//
// 为什么是「观测驱动」而不是「TTL 表」：provider 的前缀缓存有效期只有
// Anthropic 协议显式声明（5 分钟 ephemeral），openai 协议那批主力端点
// （DeepSeek / GLM 等）靠自动前缀缓存，有效期不公开且量级是小时。按一张
// 会过期的 provider 表排期，等于给多数端点做零收益的等待。这里只认宿主
// 真实能拿到的两组事实：
//   1. 每次请求的命中/未命中（TokenUsage 的 cache 字段）；
//   2. 本轮距上次压缩发了几次请求（发送轮次是宿主确知的量）。
// 判据：连续命中就推迟，首次未命中立即压，压后按发送轮次冷却；硬预算与
// 过期正文写入（stale-write）不允许被推迟——物理不变量压倒缓存经济。
//
// 本模块只产出排期与一行事实披露；接线（suggestCompaction / defer 注入）
// 是 A-P2 的事，默认行为必须与今天的 85%→70% 逐字节一致。
//
// 跨回合披露（A-P2 补）：回合内注入只对那一次请求有效，下一回合装配时
// 引擎早已不在场——idle 压缩与冷却状态得靠这条读即清通道递话，否则模型
// 只能从 85% 猜「刚才压没压」。只记 defer：compact-now 之后前缀已经换掉，
// 再念旧命中率是过期事实。

import type { TokenUsage } from './types';

export interface CacheWindowSample {
  /** Date.now()，只用于展示与滑窗上限，不参与判定。 */
  at: number;
  provider: string;
  model: string;
  promptTokens: number;
  /** 命中的 prompt token（provider 未给 cache 字段时记 0，仅用于判冷）。 */
  hitTokens: number;
  /** 未命中的 prompt token（provider 未给 cache 字段时按整段 prompt 记 miss）。 */
  missTokens: number;
  /** provider 这次是否真的报了 cache 字段；false 时披露写 no hit data 而不是 0% hit。 */
  cacheReported: boolean;
  /** 压缩代次：每次压缩 +1；同代次的命中才说明前缀还在。 */
  prefixGen: number;
}

export interface CacheWindowConfig {
  /** 默认 2：写缓存后至少连续命中两次，才值得为它推迟一次压缩。 */
  minWarmReads: number;
  /** 默认 3：压完连续 3 次请求内不再改写（除硬预算 / stale-write）。 */
  cooldownSends: number;
  /** 默认 0.05：剩余头寸低于窗口的 5% 时不再推迟，再等会撞硬线。
   *
   * 为什么不是设计稿初版的 0.15：软线本身是 85%，超过软线时剩余头寸必然
   * 已经 <15%——两道门互斥，推迟永远不会发生。改成 5% 后推迟带宽是
   * 「已过 85%、剩余 >5%」，既真的存在，又给硬线留了兜底。 */
  deferHeadroomRatio: number;
  /** 硬预算余量：估计值逼近上限到这个余量内，缓存让位于物理不变量。 */
  hardMarginTokens: number;
  /** 默认 12，与 endpointCacheQuality 的滑窗同量级。 */
  maxSamples: number;
  /** 冷缓存绝对压缩水位（provider 单位）：0% 命中且大窗口下 85% 软线可能
   *  始终够不着，每步都在全价重付膨胀转录（2026-12-25 复测：单步 11 万、
   *  compactions 停在 2）。0 = 关。 */
  coldFloorTokens: number;
}

export const DEFAULT_CACHE_WINDOW_CONFIG: CacheWindowConfig = {
  minWarmReads: 2,
  cooldownSends: 3,
  deferHeadroomRatio: 0.05,
  hardMarginTokens: 4_000,
  maxSamples: 12,
  coldFloorTokens: 60_000,
};

/** env 可覆盖（A/B 与回退用）；缺省 6 万 token：0% 命中会话在 6 万即压，
 *  原 10 万线对几万 token 的单步上下文永远不触发（2026-12-26 真机实测）。 */
export function coldCompactionFloorTokens(): number {
  const raw = typeof process === 'undefined' ? undefined : process.env?.PURE_COLD_COMPACT_FLOOR_TOKENS;
  if (raw === undefined) return 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 60_000;
}

export interface CacheWindowState {
  /** 最近若干次请求的命中序列（最旧在前，长度受 maxSamples 约束）。 */
  samples: CacheWindowSample[];
  /** 压缩代次：每次真压缩 +1，用于区分「压前命中」与「压后命中」。 */
  prefixGen: number;
  /** 同一代次内连续「读回的增长部分」的请求次数：cache read 比上一发长
   *  才算暖（只命中固定 system 前缀不算）；一次 miss 或一次回落到零。 */
  warmStreak: number;
  /** 距上次压缩发了几次请求；压后归零，是冷却期的计时轴。
   *  只有 prefixGen > 0（真压过一代）时它才有冷却语义：新会话的 0 表示
   *  「还没压过」，不是「刚压完」。 */
  sendsSinceCompaction: number;
  /** 仅展示与披露用，不参与判定（TTL 不可知，判定不看时间）。 */
  lastCompactionAt: number | null;
}

export type CompactionAction = 'none' | 'defer' | 'compact-now';

export type CompactionReason =
  | 'hard-budget'
  | 'manual'
  | 'stale-write'
  | 'cooldown'
  | 'cache-cold'
  | 'warm-window'
  | 'headroom-low'
  | 'defer-disabled'
  | 'below-soft';

export interface CompactionBudget {
  /** 当前窗口估计 token（含已入账的对话）。 */
  estimatedTokens: number;
  /** provider / 模型窗口上限。 */
  maxTokens: number;
  /** 待发送工具结果的 token（尚未入账，但这一发就会占）。 */
  toolTokens: number;
}

export interface CompactionSchedule {
  action: CompactionAction;
  /** 交给 compact(...,{soft}) 的 trigger（比例），也是给人看的数值。 */
  trigger: number;
  /** 压到多少（比例）。 */
  target: number;
  /** 同一决定的**绝对水位**（provider 单位）。
   *
   * 硬线是 max − hardMarginTokens，不是某个固定分数：小窗口（≤ 约 2.7 万）
   * 里硬线先于 85% 命中，执行器若自己折回比例，就会把「硬线已到」重算成
   * 「还没到软线」，那一发照旧撞 provider 拒绝。max 未知时为 0（调用方退回
   * 比例口径）。 */
  triggerTokens: number;
  /** 压到多少（绝对，provider 单位）；与 triggerTokens 同来源。 */
  targetTokens: number;
  reason: CompactionReason;
  /** 一行事实披露：进 user turn 的 envFacts，不写成指令。 */
  disclosure: string;
}

/** 最近一次 defer 的披露行；nil 表示没有可跨回合递话的事实（已压 / 未到
 *  软线 / 没数据）。宿主在 envFacts 装配处读走，读即清——同一行不重复念。
 *
 *  按会话键隔离（2026-12-02）：模块级单槽在多窗口/多会话共进程时会串话，
 *  一个会话的 defer 事实可能被另一个会话的 envFacts 取走。键由宿主给
 *  （ContextEngine 的 `cacheWindowKey`），缺省空串保持单会话旧行为。 */
const pendingDisclosures = new Map<string, string>();

export function recordCacheWindowDisclosure(disclosure: string | null | undefined, key = ''): void {
  const trimmed = disclosure && disclosure.trim() ? disclosure : null;
  if (trimmed) pendingDisclosures.set(key, trimmed);
  else pendingDisclosures.delete(key);
}

export function takeCacheWindowDisclosure(key = ''): string | undefined {
  const value = pendingDisclosures.get(key);
  pendingDisclosures.delete(key);
  return value ?? undefined;
}

/** 回退开关：`PURE_CACHE_WINDOW_DEFER=0` 关掉 defer（与验收即停 / 无进展 /
 *  写回馈同款，便于同码 A/B 与真机回退）。关掉后「缓存还热」不再推迟，
 *  软线以上照旧按 85% 压——也就是引入 defer 之前的行为；硬预算、
 *  stale-write、未到软线三条不受影响。 */
export function cacheWindowDeferEnabled(): boolean {
  return typeof process === 'undefined' || process.env?.PURE_CACHE_WINDOW_DEFER !== '0';
}

export function emptyCacheWindowState(): CacheWindowState {
  return { samples: [], prefixGen: 0, warmStreak: 0, sendsSinceCompaction: 0, lastCompactionAt: null };
}

function finite(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export interface CacheSampleMeta {
  provider?: string;
  model?: string;
}

/**
 * 记一次请求的 usage（纯：返回新状态，不改入参）。
 *
 * 调用方必须按「请求」聚合后再调用：Anthropic 把 cache read/write 拆在
 * message_start 与 message_delta 两帧，逐 chunk 记会把一次请求数成两次。
 * provider 没给 cache 字段时按「未知 = 整段 miss」处理——没有命中证据就
 * 不推迟压缩，与今天的行为一致。
 */
export function observeRequestUsage(
  state: CacheWindowState,
  usage: TokenUsage,
  now: number,
  cfg: CacheWindowConfig = DEFAULT_CACHE_WINDOW_CONFIG,
  meta: CacheSampleMeta = {},
): CacheWindowState {
  const promptTokens = finite(usage.promptTokens);
  const hitTokens = finite(usage.cacheHitTokens);
  const cacheReported = usage.cacheHitTokens !== undefined || usage.cacheMissTokens !== undefined;
  const missTokens = usage.cacheMissTokens !== undefined
    ? finite(usage.cacheMissTokens)
    : (usage.cacheHitTokens === undefined ? promptTokens : 0);
  const sample: CacheWindowSample = {
    at: now,
    provider: meta.provider ?? '',
    model: meta.model ?? '',
    promptTokens,
    hitTokens,
    missTokens,
    cacheReported,
    prefixGen: state.prefixGen,
  };
  const max = Math.max(1, Math.floor(cfg.maxSamples));
  const samples = [...state.samples, sample].slice(-max);
  // 暖窗判据（2026-12-03 修订）：`hit > 0` 会被 system 前缀命中满足——稳定
  // 的 system 块每回合都在缓存里，所以「一次命中」什么也没证明；正文全 miss
  // 时它照样把压缩推到 95% 硬线前，而那一次被迫压缩正是最贵的一种。
  // provider 不给分段 usage（cache read 只有总量），能核对的等价事实是增长
  // 方向：正文断点每发前移，正文真在缓存里时这一发的 cache read 必然比上一发
  // 长；只命中固定 system 前缀时它停在系统段不动。上下两发都必须是同一代次
  // 才比较——压缩后再念上一代读数是过期事实。
  const previous = state.samples.length > 0 ? state.samples[state.samples.length - 1] : undefined;
  const warm = hitTokens > 0 && previous !== undefined &&
    previous.prefixGen === state.prefixGen && hitTokens > previous.hitTokens;
  return {
    samples,
    prefixGen: state.prefixGen,
    warmStreak: warm ? state.warmStreak + 1 : 0,
    sendsSinceCompaction: state.sendsSinceCompaction + 1,
    lastCompactionAt: state.lastCompactionAt,
  };
}

/** 记一次真压缩（纯）：换代次、清连续命中、重置冷却计时。 */
export function noteCompaction(state: CacheWindowState, at: number): CacheWindowState {
  return {
    samples: state.samples,
    prefixGen: state.prefixGen + 1,
    warmStreak: 0,
    sendsSinceCompaction: 0,
    lastCompactionAt: at,
  };
}

function hitRate(samples: readonly CacheWindowSample[]): number | null {
  for (let i = samples.length - 1; i >= 0; i--) {
    const sample = samples[i];
    // 最新一发 provider 根本没报缓存字段：读数未知，不写成 0% 命中。
    if (!sample.cacheReported) return null;
    const total = sample.hitTokens + sample.missTokens;
    if (total > 0) return sample.hitTokens / total;
  }
  return null;
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function disclosureFor(
  state: CacheWindowState,
  budget: CompactionBudget,
  action: CompactionAction,
  reason: CompactionReason,
  trigger: number,
): string {
  const rate = hitRate(state.samples);
  const consumed = budget.estimatedTokens + budget.toolTokens;
  const headroom = budget.maxTokens > 0 ? Math.max(0, 1 - consumed / budget.maxTokens) : 0;
  const outcome = action === 'defer'
    ? `compaction deferred at ${pct(trigger)}`
    : action === 'compact-now'
      ? `compaction now (${reason})`
      : `compaction not due (${pct(trigger)} soft line)`;
  return [
    'cache window:',
    rate === null ? 'no hit data' : `${pct(rate)} hit`,
    `${state.warmStreak}-hit streak`,
    `${pct(headroom)} headroom left`,
    outcome,
  ].join(' · ');
}

/**
 * 决定这一发之前要不要压缩（纯，短路判定）。
 *
 * 顺序即优先级：硬预算 / 人工 > stale-write > 未到软线 > 冷却 > 热窗推迟 >
 * 头寸不足 > 冷缓存。前两条不允许被缓存经济推迟——它们省的是固定成本或
 * 物理上限，与命中率无关。
 */
export function planCompaction(
  state: CacheWindowState,
  budget: CompactionBudget,
  opts: { force?: boolean; staleWrite?: boolean; allowDefer?: boolean } = {},
  cfg: CacheWindowConfig = DEFAULT_CACHE_WINDOW_CONFIG,
): CompactionSchedule {
  const max = Math.max(0, budget.maxTokens);
  const consumed = Math.max(0, budget.estimatedTokens) + Math.max(0, budget.toolTokens);
  const hardLine = Math.max(0, max - Math.max(0, cfg.hardMarginTokens));
  const softTrigger = 0.85;
  const softTarget = 0.7;
  const deferredTrigger = 0.95;
  const nearHard = max > 0 && consumed >= hardLine;
  const overSoft = max > 0 && consumed >= softTrigger * max;

  // 绝对水位（2026-12-03）：除了恒定 85% 的软线，只有硬预算是「另一条线」
  // （max − hardMarginTokens）。它折成 85% 再折回来会丢掉精度，所以排期把
  // 它一起交出去，执行器不必再自己算一遍。
  const emit = (
    action: CompactionAction,
    trigger: number,
    target: number,
    reason: CompactionReason,
    absoluteTrigger?: number,
    absoluteTarget?: number,
  ): CompactionSchedule => ({
    action,
    trigger,
    target,
    triggerTokens: absoluteTrigger !== undefined && absoluteTrigger > 0
      ? Math.round(absoluteTrigger)
      : (max > 0 ? Math.round(trigger * max) : 0),
    targetTokens: absoluteTarget !== undefined && absoluteTarget > 0
      ? Math.round(absoluteTarget)
      : (max > 0 ? Math.round(target * max) : 0),
    reason,
    disclosure: disclosureFor(state, budget, action, reason, trigger),
  });

  // 1. 物理不变量：逼近硬线或人工要求，缓存没有让路的资格。
  if (nearHard) return emit('compact-now', softTrigger, softTarget, 'hard-budget', hardLine);
  if (opts.force) return emit('compact-now', softTrigger, softTarget, 'manual');

  // 2. 过期正文写入：每轮重发的固定成本，推迟它直接变慢变贵。
  if (opts.staleWrite) return emit('compact-now', softTrigger, softTarget, 'stale-write');

  // 3. 未到软线：不压，也不披露成本动作。
  if (!overSoft) {
    // 冷缓存绝对水位（2026-12-25 复测）：大窗口 + 0% 命中时 85% 软线可能
    // 永远不到（单步 11 万 token 对 300k 窗口只有 37%），上下文却每步全价
    // 重付。没有可保前缀时按绝对量压一次，与 toolOutputPrune 的 60k 绝对线
    // 同理；有命中或热窗时仍按原排期，不打断缓存。
    // 只认同一压缩代次里 provider 真正报过的低命中样本：不报 cache 字段的
    // provider（no hit data）不能当成 0% 命中，只命中固定 system 前缀也不算
    // 正文有缓存。绝对触发 + 绝对目标同源，避免大窗口下目标 0.7×max 高于
    // 触发线而原地不驱逐（2026-12-25 审计）。
    const currentSamples = state.samples.filter(
      (s) => s.prefixGen === state.prefixGen && s.cacheReported,
    );
    const cold = currentSamples.length > 0 && currentSamples.every((s) => {
      const total = s.hitTokens + s.missTokens;
      return total > 0 && s.hitTokens / total < 0.1;
    });
    const floor = cfg.coldFloorTokens;
    if (cold && floor > 0 && consumed >= floor) {
      return emit('compact-now', softTrigger, softTarget, 'cache-cold', floor, Math.max(1, floor * softTarget));
    }
    return emit('none', softTrigger, softTarget, 'below-soft');
  }

  // 回退开关（2026-12-03）：`PURE_CACHE_WINDOW_DEFER=0` 时「缓存还热」不再
  // 推迟，软线以上照旧按 85% 压——引入 defer 之前的行为。只关这一条：
  // 硬预算 / stale-write / 未到软线三条不受影响。
  const deferAllowed = opts.allowDefer ?? cacheWindowDeferEnabled();

  // 4. 冷却期内：刚压过一代前缀，立刻再改是纯浪费；把触发线抬高，
  //    只给「真到 95%」留一条出路（硬线已在 #1 处理）。
  //    前提是有真实命中增长（warmStreak > 0）：prefixGen 只说明「压过」，
  //    不说明「有缓存可保」；provider 从不报命中或最近全 miss 时，把触发线
  //    抬到 95% 只会让上下文多膨胀 10% 后再做一次更重的压缩（2026-12-19
  //    判例：0% hit 的会话 29 次压缩后仍每次 defer 到 95%）。
  //    prefixGen 也是前提：新会话的 sendsSinceCompaction === 0 表示「从未压
  //    过」，不是「刚压完」——不区分的话每个会话的第一次软线压缩都会被
  //    无缘无故推后三发，而那时根本没有可保的缓存。
  if (
    state.prefixGen > 0 &&
    state.sendsSinceCompaction < Math.max(0, cfg.cooldownSends) &&
    state.warmStreak > 0
  ) {
    if (deferAllowed) return emit('defer', deferredTrigger, softTarget, 'cooldown');
    return emit('compact-now', softTrigger, softTarget, 'defer-disabled');
  }

  // 5. 连续命中且头寸充足：缓存还热，等它自然断掉再一次性改。
  const minWarm = Math.max(1, cfg.minWarmReads);
  const headroom = max > 0 ? 1 - consumed / max : 0;
  if (state.warmStreak >= minWarm && headroom > cfg.deferHeadroomRatio) {
    if (deferAllowed) return emit('defer', softTrigger, softTarget, 'warm-window');
    return emit('compact-now', softTrigger, softTarget, 'defer-disabled');
  }

  // 6. 热窗但头寸不足：再等会撞硬线，那时被迫压更贵。
  if (state.warmStreak >= minWarm) {
    return emit('compact-now', softTrigger, softTarget, 'headroom-low');
  }

  // 7. 没有可保的缓存（无数据 / 首次 miss / 刚压完）：行为与今天一致。
  return emit('compact-now', softTrigger, softTarget, 'cache-cold');
}
