// src/shared/sessionNarrative.ts
// 右侧统计面板顶部的「本会话小结」：把一堆计数说成一句话。
//
// 与仪表盘那段窗口摘要同一个立场（见 evolutionNarrative.ts 的三条克制）：
// 不打分、样本不足不下结论、只说方向与门槛。这里的两半是**按时间切**的：
// 把本会话的命令按先后对半分，比较后半段与前期的失败率——统计面板回答的是
// 「这次会话跑得顺不顺」，不是「模型整体有多强」。
//
// 为什么用命令失败率当主指标：它是本面板里唯一既有成功/失败标记、又能在一次
// 会话里攒出多个样本的量。写入与读取只有计数，没有「失败」这一说。

import { t } from './i18n';
import type { NarrativeTone } from './evolutionNarrative';

/** 用量观测量：只看 prompt 总账与缓存命中（供应商报了多少就用多少，没报就不显示）。 */
export interface SessionUsageInput {
  promptTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  completionTokens?: number;
}

/** 高均摊/低命中的提示线：2026-12-24 复测会话 prompt 1,179 万、缓存命中 1.3%、
 *  170 轮均摊 6.9 万——这个量级下每轮都在全量重付，必须让人看见。 */
export const USAGE_PROMPT_WARN_TOKENS = 200_000;
export const USAGE_LOW_CACHE_HIT_PERCENT = 10;

/** 判定门槛：一条会话至少要有这么多条命令，前后各半才有 3 条样本。 */
export const MIN_COMMANDS_FOR_SESSION_VERDICT = 6;

/** 失败率差小于这个值按持平处理（百分点）。 */
export const SESSION_FAILURE_THRESHOLD_PP = 10;

export interface SessionNarrativeInput {
  /** 命令历史（按时间先后，含 success 标记）。 */
  commands: ReadonlyArray<{ ts: number; success: boolean }>;
  fileWrites: number;
  fileReads: number;
  /** 跨回合命令复用命中（主线 + 子 agent 已合并传入）。 */
  reuseHits: number;
  subagentReuseHits: number;
  compactions?: number;
  /** 会话累计用量（stats.usage）：prompt token 总量与缓存命中。 */
  usage?: SessionUsageInput;
  /** 本会话累计模型轮数（用于单轮均摊）；缺省时不显示均摊。 */
  turns?: number;
}

export interface SessionNarrative {
  headline: string;
  verdict: string;
  tone: NarrativeTone;
  bullets: string[];
}

interface HalfSlice {
  count: number;
  failureRate: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function num(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function signed(value: number): string {
  return `${value > 0 ? '+' : '−'}${num(Math.abs(value))}`;
}

function aggregate(entries: ReadonlyArray<{ success: boolean }>): HalfSlice {
  if (entries.length === 0) return { count: 0, failureRate: null };
  const failed = entries.filter((entry) => !entry.success).length;
  return { count: entries.length, failureRate: round1((failed / entries.length) * 100) };
}

/** 按时间对半切：前半段是更早的命令，后半段是最近的。 */
export function splitSessionHalves<T>(entries: readonly T[]): { earlier: T[]; later: T[] } {
  const mid = Math.floor(entries.length / 2);
  return { earlier: entries.slice(0, mid), later: entries.slice(mid) };
}

// 徽标词汇与仪表盘那段窗口摘要共用（同一界面里同一件事只有一种说法）：
// 只说「后半段相对前半段的方向」，细节在要点里。
function verdictOf(earlier: HalfSlice, later: HalfSlice): { text: string; tone: NarrativeTone } {
  const enough = earlier.count >= 3 && later.count >= 3;
  if (!enough) {
    return { tone: 'insufficient', text: t('stats.narrative.verdict.insufficient', '样本太少，先不下结论') };
  }
  const a = earlier.failureRate ?? 0;
  const b = later.failureRate ?? 0;
  const diff = round1(b - a);
  if (Math.abs(diff) < SESSION_FAILURE_THRESHOLD_PP) {
    return { tone: 'flat', text: t('stats.narrative.verdict.flat', '前后基本持平') };
  }
  return diff < 0
    ? { tone: 'better', text: t('stats.narrative.verdict.better', '后半段更好') }
    : { tone: 'worse', text: t('stats.narrative.verdict.worse', '后半段更差') };
}

/**
 * 生成小结。没有命令时不编结论——面板上方的用量数字照常显示，这里只说
 * 「还没有可对照的行为」。
 */
export function buildSessionNarrative(input: SessionNarrativeInput): SessionNarrative {
  const total = input.commands.length;
  const writes = input.fileWrites;
  const reads = input.fileReads;

  if (total === 0 && reads === 0 && writes === 0) {
    return {
      headline: t('stats.narrative.headline.empty', '本会话还没有动过工具'),
      verdict: t('stats.narrative.verdict.empty', '没有数据'),
      tone: 'empty',
      bullets: [t('stats.narrative.empty.hint', '跑一次带工具调用的任务后，这里就有对照了。')],
    };
  }

  const { earlier, later } = splitSessionHalves(input.commands);
  const earlierSlice = aggregate(earlier);
  const laterSlice = aggregate(later);
  const verdict = verdictOf(earlierSlice, laterSlice);
  const headline = t('stats.narrative.headline', '本会话 {commands} 条命令 · 读写 {reads}/{writes}')
    .replace('{commands}', String(total))
    .replace('{reads}', String(reads))
    .replace('{writes}', String(writes));

  const bullets: string[] = [];
  if (total > 0) {
    const a = earlierSlice.failureRate;
    const b = laterSlice.failureRate;
    if (verdict.tone === 'insufficient') {
      // 三段样本里拿一半算百分比，会把「前一后一」说成「0% → 100%」。样本不够时
      // 只报原始计数，不做对照——与不下结论是同一条纪律。
      const failed = input.commands.filter((entry) => !entry.success).length;
      bullets.push(t('stats.narrative.failures.total', '{failed}/{total} 条命令失败')
        .replace('{failed}', String(failed)).replace('{total}', String(total)));
    } else if (a === null || b === null) {
      bullets.push(t('stats.narrative.failures.solo', '命令失败率 {b}%（只有一半有样本，没有对照）').replace('{b}', num(b ?? 0)));
    } else {
      const diff = round1(b - a);
      bullets.push(Math.abs(diff) < 0.1
        ? t('stats.narrative.failures.same', '命令失败率 前后都是 {b}%').replace('{b}', num(b))
        : t('stats.narrative.failures.compare', '命令失败率 前半段 {a}% → 后半段 {b}%（{diff} 个百分点）')
          .replace('{a}', num(a)).replace('{b}', num(b)).replace('{diff}', signed(diff)));
    }
  }
  if (verdict.tone === 'insufficient') {
    bullets.push(t('stats.narrative.samples', '判断走势至少要前后各 {n} 条命令，现在前半段 {a} 条、后半段 {b} 条。')
      .replace('{n}', String(MIN_COMMANDS_FOR_SESSION_VERDICT))
      .replace('{a}', String(earlierSlice.count))
      .replace('{b}', String(laterSlice.count)));
  }
  const reuse = input.reuseHits + input.subagentReuseHits;
  if (reuse > 0) {
    bullets.push(input.subagentReuseHits > 0
      ? t('stats.narrative.reuse.split', '复用命中 {n} 次（主线 {main} · 子 agent {sub}），这些没有真执行')
        .replace('{n}', String(reuse))
        .replace('{main}', String(input.reuseHits))
        .replace('{sub}', String(input.subagentReuseHits))
      : t('stats.narrative.reuse', '复用命中 {n} 次，这些没有真执行').replace('{n}', String(reuse)));
  }
  if (writes > 0) {
    bullets.push(t('stats.narrative.writes', '改动了 {n} 个文件').replace('{n}', String(writes)));
  }
  if ((input.compactions ?? 0) > 0) {
    bullets.push(t('stats.narrative.compactions', '上下文被压缩 {n} 次——压缩会改写历史，后面的对照要打折看')
      .replace('{n}', String(input.compactions)));
  }
  // 用量/缓存观测量：只报供应商真实报过的数，不估算、不编造命中率。
  const prompt = input.usage?.promptTokens ?? 0;
  if (prompt > 0) {
    const hit = input.usage?.cacheHitTokens ?? 0;
    const cacheKnown = input.usage?.cacheHitTokens !== undefined || input.usage?.cacheMissTokens !== undefined;
    const rate = cacheKnown ? round1((hit / prompt) * 100) : null;
    const rateText = rate === null ? '—' : `${num(rate)}%`;
    let usageLine = t('stats.narrative.usage', '本会话 prompt {prompt} tokens，缓存命中 {rate}')
      .replace('{prompt}', prompt.toLocaleString('en-US'))
      .replace('{rate}', rateText);
    const turns = input.turns ?? 0;
    if (turns > 0) {
      const avg = Math.round(prompt / turns);
      usageLine += t('stats.narrative.usageAvg', '，单轮均摊 {avg} tokens').replace('{avg}', avg.toLocaleString('en-US'));
    }
    bullets.push(usageLine);
    if (prompt >= USAGE_PROMPT_WARN_TOKENS && rate !== null && rate < USAGE_LOW_CACHE_HIT_PERCENT) {
      bullets.push(t('stats.narrative.cacheWarning', '缓存命中偏低：每轮都在全量重付 prompt，考虑减少上下文变动或换端点'));
    }
  }

  return { headline, verdict: verdict.text, tone: verdict.tone, bullets };
}
