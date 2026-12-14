// src/shared/runShape.ts
// 进化仪表盘的「任务结构」对照：把窗口切前后两半时，如果任务本身换了形状，
// 完成率的升降可能只是「后半段题更简单」，不是能力变化。前后半段对比没有分层
// 就排除不了这个解释，所以这里补一个按工具画像分类的切片。
//
// 刻意**不做**真正的任务分类：观测记录里没有 prompt 正文（只存哈希），也没有
// 项目/目录字段，按语义给任务贴标签只能靠猜。这里用的是可复现的代理信号——
// 这一轮调用了哪些工具、哪一族占主导——并把「这是推断，不是任务标签」写在
// 页面说明里，不让读者把它当成真分类。
//
// 口径：
//   1. 每族按工具名子串认（名字见下方 FAMILIES）；判定顺序固定为
//      edit > shell > research > delegate，平票时落前者——落盘动作最能说明
//      这一轮在改东西，命令次之。
//   2. 主导族占全部调用 ≥50% 才算该形态，否则 mixed；一次工具都没调是 other。
//   3. 前后两半按窗口天数对半分（与 evolutionNarrative 的切法同源），后半段
//      在奇数天时多一天。
// 纯函数，不碰 DOM / 存储 / 时钟。

import type { AgentRunObservation } from './promptObservability';

export type RunShape = 'edit' | 'shell' | 'research' | 'delegate' | 'mixed' | 'other';

/** 判定顺序即优先级：先命中的族优先，平票落前面的。 */
export const RUN_SHAPE_ORDER: readonly RunShape[] = ['edit', 'shell', 'research', 'delegate'];

/** 工具名 → 形态族的判定表（子串匹配，小写）。新增工具时把它归到最近的一族，
 *  归不进去就让它落 mixed/other——宁可粗，不要在聚合层猜语义。 */
const FAMILIES: Record<Exclude<RunShape, 'mixed' | 'other'>, readonly string[]> = {
  edit: ['write_file', 'edit_file', 'apply_patch', 'str_replace', 'create', 'delete', 'move', 'rename', 'mkdir'],
  shell: ['command', 'shell', 'bash', 'powershell', 'pwsh', 'terminal', 'exec'],
  research: ['read', 'grep', 'glob', 'list_', 'search', 'fetch', 'web', 'browse', 'find'],
  delegate: ['subagent', 'delegate', 'spawn'],
};

/** 主导族占全部调用达到这个比例才算该形态。 */
export const SHAPE_DOMINANCE = 0.5;

type ShapeFamily = Exclude<RunShape, 'mixed' | 'other'>;

function familyOf(toolName: string): ShapeFamily | null {
  const name = toolName.toLowerCase();
  for (const shape of RUN_SHAPE_ORDER as readonly ShapeFamily[]) {
    if (FAMILIES[shape].some((needle) => name.includes(needle))) return shape;
  }
  return null;
}

/** 一轮 run 的形态：按工具调用次数取主导族，不够一半就是 mixed。 */
export function classifyRunShape(toolNames: readonly string[]): RunShape {
  if (toolNames.length === 0) return 'other';
  const counts = new Map<RunShape, number>();
  for (const name of toolNames) {
    const family = familyOf(name);
    if (!family) continue;
    counts.set(family, (counts.get(family) ?? 0) + 1);
  }
  let best: RunShape | null = null;
  let bestCount = 0;
  for (const shape of RUN_SHAPE_ORDER) {
    const count = counts.get(shape) ?? 0;
    if (count > bestCount) {
      best = shape;
      bestCount = count;
    }
  }
  if (best === null) return 'other';
  return bestCount / toolNames.length >= SHAPE_DOMINANCE ? best : 'mixed';
}

export interface ShapeHalfEffect {
  runs: number;
  completed: number;
  /** 完成率百分比（一位小数）；这半段没有 run 时为 null。 */
  completionRate: number | null;
  toolFailures: number;
  /** 每单工具失败数（一位小数）；没有 run 时为 null。 */
  failuresPerRun: number | null;
}

export interface ShapeEffect {
  shape: RunShape;
  earlier: ShapeHalfEffect;
  later: ShapeHalfEffect;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function emptyHalf(): ShapeHalfEffect {
  return { runs: 0, completed: 0, completionRate: null, toolFailures: 0, failuresPerRun: null };
}

function finishHalf(half: ShapeHalfEffect): void {
  half.completionRate = half.runs > 0 ? round1((half.completed / half.runs) * 100) : null;
  half.failuresPerRun = half.runs > 0 ? round1(half.toolFailures / half.runs) : null;
}

/**
 * 按形态 × 前后半段切片。只返回窗口内真的出现过的形态，按总 run 数降序——
 * 样本少的形态排后面，读者先看主结构。
 */
export function summarizeShapeEffects(
  runs: readonly AgentRunObservation[],
  options: { windowStart: number; laterHalfStart: number },
): ShapeEffect[] {
  const byShape = new Map<RunShape, ShapeEffect>();
  for (const record of runs) {
    const shape = classifyRunShape(record.toolCalls.map((call) => call.toolName));
    const effect = byShape.get(shape) ?? { shape, earlier: emptyHalf(), later: emptyHalf() };
    const half = record.startedAt >= options.laterHalfStart ? effect.later : effect.earlier;
    half.runs++;
    if (record.outcome?.isComplete && !record.outcome.interrupted) half.completed++;
    for (const call of record.toolCalls) {
      if (!call.success) half.toolFailures++;
    }
    byShape.set(shape, effect);
  }
  const effects = [...byShape.values()];
  for (const effect of effects) {
    finishHalf(effect.earlier);
    finishHalf(effect.later);
  }
  return effects.sort((a, b) => {
    const runsA = a.earlier.runs + a.later.runs;
    const runsB = b.earlier.runs + b.later.runs;
    if (runsA !== runsB) return runsB - runsA;
    return RUN_SHAPE_ORDER.concat('mixed', 'other').indexOf(a.shape) - RUN_SHAPE_ORDER.concat('mixed', 'other').indexOf(b.shape);
  });
}
