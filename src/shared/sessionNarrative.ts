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

function verdictOf(earlier: HalfSlice, later: HalfSlice): { text: string; tone: NarrativeTone } {
  const enough = earlier.count >= 3 && later.count >= 3;
  if (!enough) {
    return { tone: 'insufficient', text: t('stats.narrative.verdict.insufficient', '命令还太少，看不出走势') };
  }
  const a = earlier.failureRate ?? 0;
  const b = later.failureRate ?? 0;
  const diff = round1(b - a);
  if (Math.abs(diff) < SESSION_FAILURE_THRESHOLD_PP) {
    return { tone: 'flat', text: t('stats.narrative.verdict.flat', '前后半段差不多') };
  }
  return diff < 0
    ? { tone: 'better', text: t('stats.narrative.verdict.better', '后半段更顺：失败变少') }
    : { tone: 'worse', text: t('stats.narrative.verdict.worse', '后半段出错变多') };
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
      bullets: [t('stats.narrative.empty.hint', '跑一次带工具调用的任务后，这里会说清本会话跑得顺不顺。')],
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
      bullets.push(t('stats.narrative.failures.solo', '命令失败率 {b}%（仅一半有样本，没有对照）').replace('{b}', num(b ?? 0)));
    } else {
      const diff = round1(b - a);
      bullets.push(Math.abs(diff) < 0.1
        ? t('stats.narrative.failures.same', '命令失败率前后都是 {b}%').replace('{b}', num(b))
        : t('stats.narrative.failures.compare', '命令失败率前半段 {a}% → 后半段 {b}%（{diff} 个百分点）')
          .replace('{a}', num(a)).replace('{b}', num(b)).replace('{diff}', signed(diff)));
    }
  }
  if (verdict.tone === 'insufficient') {
    bullets.push(t('stats.narrative.samples', '至少要有 {n} 条命令（前后各 3 条）才谈得上走势，现在 {total} 条。')
      .replace('{n}', String(MIN_COMMANDS_FOR_SESSION_VERDICT))
      .replace('{total}', String(total)));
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

  return { headline, verdict: verdict.text, tone: verdict.tone, bullets };
}
