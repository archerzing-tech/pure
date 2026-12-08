// src/shared/evolutionNarrative.ts
// 进化仪表盘顶部那段人话摘要：「这一窗口里到底变了什么」。
//
// 为什么要有它：面板上原本是 7 个数字块 + 3 张折线 + 一串错误簇，全部是原始
// 口径，读者得自己在脑子里做差、再判断方向。而结论其实可以直接从同一份观测里
// 读出来——把窗口切两半做前后对照即可，不需要新采集、不需要模型参与。
//
// 三条克制（都是刻意的）：
//   1. **不打分**。不给「智能指数 / 进化度」这类综合分：它既不可证伪，又会把
//      「跑了 2 次全成功」和「跑了 200 次 89%」说成同一件事。
//   2. **样本不足就下不了结论**，而不是把 1 次 run 的 100% 当成进步。前后半段
//      各自不足 MIN_RUNS_FOR_VERDICT 时只陈述现象。
//   3. 只说**方向**（升/降/持平），阈值取 1 个百分点 / 0.5 步 / 0.5 次失败，
//      小于它的抖动按「基本持平」处理——这些数字块里已经有了，摘要不重复细节。
//
// 纯函数：不碰 DOM、存储与时钟，窗口边界由 dashboard 带进来。
// 文案走 i18n（中文默认值即键的兜底），与仪表盘其余部分同一套约定。

import { t } from './i18n';
import type { EvolutionDashboard, TrendBucket } from './evolutionDashboard';

/** 前后对照时，任一半段少于这个 run 数就不给「更稳/更差」的结论。 */
export const MIN_RUNS_FOR_VERDICT = 3;

/** 判定门槛：低于这些差值的抖动按「基本持平」处理。 */
export const RATE_THRESHOLD_PP = 1;
export const STEPS_THRESHOLD = 0.5;
export const FAILURES_THRESHOLD = 0.5;

export interface EvolutionExperienceSummary {
  /** 窗口内新增的经验条数（调用方按同一窗口筛好）。 */
  count: number;
  /** 最新一条经验的正文；没有则 null。正文可能很长，截断由这里负责。 */
  latest: string | null;
}

export interface EvolutionNarrativeInput {
  dashboard: EvolutionDashboard;
  experience: EvolutionExperienceSummary;
  /** 窗口内「一键应用」过的建议条数。 */
  appliedCount: number;
  /** 窗口内转正 / 被归档的生成角色名。 */
  promotedRoles?: readonly string[];
  archivedRoles?: readonly string[];
}

/** 总评的语气：只用于给徽标上色，不参与任何判断——判断在 verdictOf 里已经定了，
 *  渲染层若再按数字推一次，两边就会漂。 */
export type NarrativeTone = 'better' | 'mixed' | 'worse' | 'flat' | 'insufficient' | 'empty';

export interface EvolutionNarrative {
  /** 数据句：窗口天数与样本量。 */
  headline: string;
  /** 一句话总评（"比前半段有改进" 之类），渲染成标题旁那枚徽标。 */
  verdict: string;
  tone: NarrativeTone;
  /** 2–5 条要点；空窗口时只有一条「为什么没有」。 */
  bullets: string[];
}

interface HalfSlice {
  runs: number;
  completionRate: number | null;
  stepsPerRun: number | null;
  failuresPerRun: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 数字进句子：整数不带小数点，其余保留一位。 */
function num(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function signed(value: number): string {
  return `${value > 0 ? '+' : '−'}${num(Math.abs(value))}`;
}

function aggregate(buckets: readonly TrendBucket[]): HalfSlice {
  let runs = 0;
  let completed = 0;
  let toolCalls = 0;
  let toolFailures = 0;
  for (const bucket of buckets) {
    runs += bucket.runs;
    completed += bucket.completed;
    toolCalls += bucket.toolCalls;
    toolFailures += bucket.toolFailures;
  }
  return {
    runs,
    completionRate: runs > 0 ? round1((completed / runs) * 100) : null,
    stepsPerRun: runs > 0 ? round1(toolCalls / runs) : null,
    failuresPerRun: runs > 0 ? round1(toolFailures / runs) : null,
  };
}

/** 窗口切两半：前段是更早那半，后段是最近那半。奇数天时后段多一天——「最近的
 *  变化」比「更早的变化」更值得多给一天，也让后段永远非空（窗口最后一天必在）。 */
export function splitNarrativeHalves(buckets: readonly TrendBucket[]): { earlier: TrendBucket[]; later: TrendBucket[] } {
  const mid = Math.floor(buckets.length / 2);
  return { earlier: buckets.slice(0, mid), later: buckets.slice(mid) };
}

function compareRate(earlier: HalfSlice, later: HalfSlice): string | null {
  const b = later.completionRate;
  if (b === null) return null;
  const a = earlier.completionRate;
  if (a === null) return t('evolution.narrative.rate.solo', '完成率 {b}%（前半段没跑过，没有对照）').replace('{b}', num(b));
  const diff = round1(b - a);
  if (Math.abs(diff) < RATE_THRESHOLD_PP) {
    return t('evolution.narrative.rate.same', '完成率 {b}%，与前半段持平').replace('{b}', num(b));
  }
  return t('evolution.narrative.rate', '完成率从 {a}% 到 {b}%（{diff} 个百分点）')
    .replace('{a}', num(a)).replace('{b}', num(b)).replace('{diff}', signed(diff));
}

function compareSteps(earlier: HalfSlice, later: HalfSlice): string | null {
  const b = later.stepsPerRun;
  if (b === null) return null;
  const a = earlier.stepsPerRun;
  if (a === null) return t('evolution.narrative.steps.solo', '平均每单 {b} 步（前半段没跑过）').replace('{b}', num(b));
  const diff = round1(b - a);
  if (Math.abs(diff) < STEPS_THRESHOLD) {
    return t('evolution.narrative.steps.same', '平均每单 {b} 步，与前半段持平').replace('{b}', num(b));
  }
  return t(diff < 0 ? 'evolution.narrative.steps.down' : 'evolution.narrative.steps.up',
    diff < 0 ? '平均每单从 {a} 步降到 {b} 步（{diff}）' : '平均每单从 {a} 步升到 {b} 步（{diff}）')
    .replace('{a}', num(a)).replace('{b}', num(b)).replace('{diff}', signed(diff));
}

function compareFailures(earlier: HalfSlice, later: HalfSlice): string | null {
  const a = earlier.failuresPerRun;
  const b = later.failuresPerRun;
  if (a === null || b === null) return null;
  // 两段都干净时这句话没有信息量，交给上面的完成率句子。
  if (a === 0 && b === 0) return null;
  const diff = round1(b - a);
  if (Math.abs(diff) < FAILURES_THRESHOLD) {
    return t('evolution.narrative.failures.same', '每单失败 {b} 次，与前半段持平').replace('{b}', num(b));
  }
  return t(diff < 0 ? 'evolution.narrative.failures.down' : 'evolution.narrative.failures.up',
    diff < 0 ? '每单失败从 {a} 次降到 {b} 次（{diff}）' : '每单失败从 {a} 次升到 {b} 次（{diff}）')
    .replace('{a}', num(a)).replace('{b}', num(b)).replace('{diff}', signed(diff));
}

const VERDICT_KEYS: Record<string, [string, string]> = {
  improved: ['evolution.narrative.verdict.improved', '比前半段有改进'],
  allBetter: ['evolution.narrative.verdict.allBetter', '比前半段全面变好（{n} 项）'],
  regressed: ['evolution.narrative.verdict.regressed', '比前半段退了一步'],
  allWorse: ['evolution.narrative.verdict.allWorse', '几项都在变差'],
  mixed: ['evolution.narrative.verdict.mixed', '有得有失，好坏相反'],
  flat: ['evolution.narrative.verdict.flat', '和前半段比基本没变化'],
  insufficient: ['evolution.narrative.verdict.insufficient', '样本还太少，先不下结论'],
};

function verdictText(kind: keyof typeof VERDICT_KEYS, better = 0): string {
  const [key, fallback] = VERDICT_KEYS[kind];
  return t(key, fallback).replace('{n}', String(better));
}

/** 三项对照各自算「更好 / 更差」，合成一句总评；样本不足时不给结论。 */
function verdictOf(earlier: HalfSlice, later: HalfSlice): { text: string; tone: NarrativeTone; enough: boolean } {
  const enough = earlier.runs >= MIN_RUNS_FOR_VERDICT && later.runs >= MIN_RUNS_FOR_VERDICT;
  if (!enough) return { enough, tone: 'insufficient', text: verdictText('insufficient') };

  let better = 0;
  let worse = 0;
  const judge = (diff: number | null, dir: 1 | -1, threshold: number) => {
    if (diff === null || Math.abs(diff) < threshold) return;
    if (diff * dir > 0) better += 1;
    else worse += 1;
  };
  judge(earlier.completionRate !== null && later.completionRate !== null ? later.completionRate - earlier.completionRate : null, 1, RATE_THRESHOLD_PP);
  judge(earlier.stepsPerRun !== null && later.stepsPerRun !== null ? later.stepsPerRun - earlier.stepsPerRun : null, -1, STEPS_THRESHOLD);
  judge(earlier.failuresPerRun !== null && later.failuresPerRun !== null ? later.failuresPerRun - earlier.failuresPerRun : null, -1, FAILURES_THRESHOLD);

  if (better === 0 && worse === 0) return { enough, tone: 'flat', text: verdictText('flat') };
  if (better > 0 && worse === 0) return { enough, tone: 'better', text: verdictText(better === 1 ? 'improved' : 'allBetter', better) };
  if (worse > 0 && better === 0) return { enough, tone: 'worse', text: verdictText(worse === 1 ? 'regressed' : 'allWorse') };
  return { enough, tone: 'mixed', text: verdictText('mixed') };
}

/** 经验正文在句子里的长度上限：一段话撑满整张卡时，读者反而抓不到重点。 */
const QUOTE_LIMIT = 60;

/**
 * 生成摘要。调用方负责：窗口内经验条数与最新正文、已应用建议数、窗口内
 * 转正/归档的角色名。任何一项缺数据都只是少一条要点，不影响其它句子。
 */
export function buildEvolutionNarrative(input: EvolutionNarrativeInput): EvolutionNarrative {
  const { dashboard } = input;
  const days = dashboard.buckets.length;

  if (dashboard.windowRuns === 0) {
    return {
      headline: t('evolution.narrative.headline.empty', '最近 {days} 天还没有跑过任务').replace('{days}', String(days)),
      verdict: t('evolution.narrative.verdict.empty', '还没有数据'),
      tone: 'empty',
      bullets: [t('evolution.narrative.empty.hint', '完成率、步数、失败密度都要有 run 才谈得上变化——先跑一次多步任务，这里就有对照了。')],
    };
  }

  const { earlier: earlierBuckets, later: laterBuckets } = splitNarrativeHalves(dashboard.buckets);
  const earlier = aggregate(earlierBuckets);
  const later = aggregate(laterBuckets);
  const verdict = verdictOf(earlier, later);
  const headline = t('evolution.narrative.headline', '最近 {days} 天跑了 {runs} 次')
    .replace('{days}', String(days))
    .replace('{runs}', String(dashboard.windowRuns));

  const bullets: string[] = [];
  for (const line of [compareRate(earlier, later), compareSteps(earlier, later), compareFailures(earlier, later)]) {
    if (line) bullets.push(line);
  }

  if (!verdict.enough) {
    bullets.push(t('evolution.narrative.samples', '判断「变好还是变差」至少要前后各 {n} 次运行（现在 {a} / {b}）。')
      .replace('{n}', String(MIN_RUNS_FOR_VERDICT))
      .replace('{a}', String(earlier.runs))
      .replace('{b}', String(later.runs)));
  }

  // 学到的：这是「进化了什么」最直接的一组证据——经验库是唯一会被写下来的产物。
  if (input.experience.count > 0) {
    const latest = (input.experience.latest ?? '').trim();
    const quote = latest.length > QUOTE_LIMIT ? `${latest.slice(0, QUOTE_LIMIT)}…` : latest;
    bullets.push(quote
      ? t('evolution.narrative.experience.some', '新沉淀 {n} 条经验，最近一条：{text}')
        .replace('{n}', String(input.experience.count))
        .replace('{text}', quote)
      : t('evolution.narrative.experience.countOnly', '新沉淀 {n} 条经验').replace('{n}', String(input.experience.count)));
  } else {
    bullets.push(t('evolution.narrative.experience.none', '这段时间没有新沉淀的经验——经验来自失败复盘与成功的可复用做法，没沉淀通常说明任务太顺或太碎。'));
  }

  if (input.appliedCount > 0) {
    bullets.push(t('evolution.narrative.applied', '应用了 {n} 条建议（效果见下方「已应用的建议」）').replace('{n}', String(input.appliedCount)));
  }
  const promoted = (input.promotedRoles ?? []).filter(Boolean);
  if (promoted.length > 0) {
    bullets.push(t('evolution.narrative.promoted', '{roles} 转正——试用期表现够格，正式进入可委派面').replace('{roles}', promoted.join('、')));
  }
  const archived = (input.archivedRoles ?? []).filter(Boolean);
  if (archived.length > 0) {
    bullets.push(t('evolution.narrative.archived', '{roles} 被归档——派得多但没跑赢父角色，可随时重新启用').replace('{roles}', archived.join('、')));
  }

  return { headline, verdict: verdict.text, tone: verdict.tone, bullets };
}
