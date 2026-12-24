// src/shared/failureStatus.ts
// B3.6 — 失败现状注入（2026-12-03）。
//
// 问题：FailurePolicy 每轮都按失败账升级（retry → reflect → degrade → stop），
// 但这段状态只活在引擎的 `failures` 数组里——回合结束就散，下一回合的模型
// 看不到「上一回合已经撞了几次、离宿主的停手线还有多远」，于是同一个死路
// 常被原样再走一遍。FailureLedger 把教训写进了记忆，却没有人把它当回合事实
// 递回模型。
//
// 口径（决策边界：宿主递事实，模型做判断）：这里只报计数、实际阈值、最近
// 一次失败与死路摘要——stop 仍由宿主确定性执行，措辞不指挥模型「必须放弃」，
// 只把「还剩多少空间」摊开。阈值从 FAILURE_LADDER 取，和 FailurePolicy 的
// 分支共用同一组常量，避免事实与执行漂移。
//
// 投递：引擎在每次 FailurePolicyDecision 后 record，干净的工具体轮 reset；
// GUI/CLI 的 user-turn 装配（buildEnvFacts / buildCliEnvFacts）读走注入。
// 读即清：失败现状属于「上一回合」，不是常驻会话事实。按 sessionId 分槽，
// 不让并发的子代理会话串话。

import type { FailureAction, FailureRecord } from './types';
import { classifyFailure } from './netGuard';

/** FailurePolicy 的实际阶梯阈值。事实行引用的数字必须与执行分支同源。 */
export const FAILURE_LADDER = {
  identicalReflectAt: 2,
  identicalDegradeAt: 3,
  identicalQuarantineAt: 5,
  identicalStopAt: 8,
  verifyStopAt: 5,
  classReflectAt: 3,
  classDegradeAt: 4,
  sameTypeRetryMax: 2,
  sameTypeReflectMax: 4,
  sameTypeDegradeAt: 5,
  sameTypeSalvageAt: 6,
  sameTypeStopAt: 8,
  contextStopAt: 2,
  gatewayStopAt: 2,
  // 上游 5xx / broken pipe：瞬时故障，重试一次仍同错就停，不再磨 5 连败。
  upstreamStopAt: 3,
} as const;

/** 同一次死路的身份（工具 + 错误原文）；与 FailurePolicy 的重复检测共用。
 *  toolName 把「web_fetch 在 URL A 失败」和「read_file 失败」分开，message
 *  标识同一个死路（如某工具反复回同一种 unsupported content type）。 */
export function failureRepeatKey(f: FailureRecord): string {
  return `${f.toolName ?? ''}::${f.message}`;
}

export interface FailureLadderStatus {
  type: FailureRecord['type'];
  toolName?: string;
  message: string;
  /** 与最近失败同类型、且来自纯失败轮的记录数（FailurePolicy 同口径）。 */
  sameTypeCount: number;
  /** 同工具同错误原文的重复数。 */
  identicalRepeats: number;
  /** 同工具同错误类别的次数（generic 不计，与 FailurePolicy 同口径）。 */
  classRepeats: number;
  failureClass: string;
  actionKind: FailureAction['kind'];
  quarantined: boolean;
}

export interface FailureDeadEnd {
  label: string;
  message: string;
  count: number;
}

export interface FailureStatusSnapshot {
  status: FailureLadderStatus;
  deadEnds: FailureDeadEnd[];
  updatedAt: number;
}

/** 从同一份失败账算出策略刚刚看到的阶梯状态。计数谓词与 decide() 一致。 */
export function failureLadderStatus(
  failures: readonly FailureRecord[],
  action: FailureAction,
): FailureLadderStatus | null {
  if (failures.length === 0) return null;
  const last = failures[failures.length - 1];
  const sameTypeCount = failures.filter(f => f.type === last.type && !f.roundHadSuccess).length;
  const identicalRepeats = failures.filter(f => failureRepeatKey(f) === failureRepeatKey(last)).length;
  const failureClass = classifyFailure(last.message);
  const classRepeats = failureClass === 'generic'
    ? 0
    : failures.filter(f => f.toolName === last.toolName && classifyFailure(f.message) === failureClass).length;
  return {
    type: last.type,
    toolName: last.toolName,
    message: last.message,
    sameTypeCount,
    identicalRepeats,
    classRepeats,
    failureClass,
    actionKind: action.kind,
    quarantined: action.kind === 'degrade' && action.quarantineLastCall === true,
  };
}

/** 把本回合的失败账按「工具 × 错误原文」归并成死路摘要（≥2 次才够格）。 */
function summarizeDeadEnds(failures: readonly FailureRecord[]): FailureDeadEnd[] {
  const seen = new Map<string, FailureDeadEnd>();
  for (const f of failures) {
    const key = failureRepeatKey(f);
    const label = f.toolName ?? f.type;
    const prev = seen.get(key);
    if (prev) prev.count += 1;
    else seen.set(key, { label, message: f.message, count: 1 });
  }
  return [...seen.values()]
    .filter(d => d.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, 4);
}

// ── 会话槽（读即清；进程级模块状态按 sessionId 分槽，见 c59040d 判例） ──

const MAX_SESSIONS = 64;
const TTL_MS = 15 * 60_000;
const snapshots = new Map<string, FailureStatusSnapshot>();

function prune(now: number): void {
  for (const [key, snap] of snapshots) {
    if (now - snap.updatedAt > TTL_MS) snapshots.delete(key);
  }
  while (snapshots.size > MAX_SESSIONS) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
}

/** 引擎每次发出 FailurePolicyDecision 后调用：记下这一回合的阶梯现状。 */
export function recordFailureStatus(
  sessionKey: string,
  failures: readonly FailureRecord[],
  action: FailureAction,
): void {
  const status = failureLadderStatus(failures, action);
  if (!status || !sessionKey) return;
  const now = Date.now();
  snapshots.set(sessionKey, {
    status,
    deadEnds: summarizeDeadEnds(failures),
    updatedAt: now,
  });
  prune(now);
}

/** 干净工具体轮证明链路已恢复：阶梯与死路一起作废（与 failures 清零同点）。 */
export function resetFailureStatus(sessionKey: string): void {
  if (sessionKey) snapshots.delete(sessionKey);
}

function excerpt(message: string, limit = 120): string {
  const cleaned = message.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

/** 读走本会话的失败现状（读即清）渲染成 envFacts 行；无现状返回空串。 */
export function takeFailureStatusFacts(sessionKey: string): string {
  const snap = snapshots.get(sessionKey);
  if (!snap) return '';
  snapshots.delete(sessionKey);
  if (Date.now() - snap.updatedAt > TTL_MS) return '';

  const s = snap.status;
  const L = FAILURE_LADDER;
  const counts = [
    `${s.sameTypeCount} same-type failure(s)`,
    `${s.identicalRepeats} identical repeat(s)`,
    s.failureClass === 'generic' ? '' : `${s.classRepeats} of the same class (${s.failureClass})`,
  ].filter(Boolean).join(', ');
  const last = `${s.toolName ?? s.type} — "${excerpt(s.message)}"`;
  const ceilings = `identical call → quarantine at ${L.identicalQuarantineAt} repeats / stop at ${L.identicalStopAt} (LLM requests stop at ${L.identicalQuarantineAt}); same verification → stop at ${L.verifyStopAt}; same class → degrade at ${L.classDegradeAt}; same type → salvage at ${L.sameTypeSalvageAt} / stop at ${L.sameTypeStopAt}; context or gateway rejections → stop at ${L.contextStopAt}; transient upstream 5xx / broken pipe → stop at ${L.upstreamStopAt}`;
  const dead = snap.deadEnds.length
    ? ` Dead ends this streak: ${snap.deadEnds.map(d => `${d.label} ×${d.count} ("${excerpt(d.message, 80)}")`).join('; ')}.`
    : '';
  return `FAILURE LADDER (host fact, from the previous turn; it resets after a clean round): last verdict "${s.actionKind}"; ${counts}. Last failure: ${last}. Host ceilings: ${ceilings}.${dead} The stop is still enforced by the host; whether the evidence is enough is your call.`;
}

/** 测试与跨面清场用（模块级状态，读即清语义）。 */
export function resetFailureStatusForTests(): void {
  snapshots.clear();
}
