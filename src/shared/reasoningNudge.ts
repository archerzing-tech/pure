// src/shared/reasoningNudge.ts
// 思考体量的回合内反馈（2026-12-06 appwall 真机判例）：同一个 user 回合里
// 单轮流式 reasoning 最高到 5 万字符、整回合 27 万字符，模型在里面反复
// "Let me check…" 自检；写完的正文只有 1.3 千字符，中间还触发了 5 次
// compaction。常驻提示词已写 "reason to plan, not to draft"，但那是一句
// 抽象纪律；模型在那一轮里没有任何成本信号。
//
// 这一层只做感知，和 parallelNudge 同构：单轮 reasoning 越过阈值就记一条
// 体量事实，引擎在下一个工具配平点作为 internal user 消息送达一次（每回合
// 至多一次）。裁决权仍在模型——它可以说证据确实不够，也可以立刻动手。
// shared 层不碰存储，不读 i18n。

/** 单轮 reasoning 正文到这个量才提醒（≈ 一篇长文的思考；正常编码轮多为 1–5K）。 */
const REASONING_NUDGE_CHARS = 12_000;

/**
 * 思考硬顶（阶段 1）：单轮 reasoning 字符数到这个量就停消费本轮流——不
 * 是劝，是断。appwall 判例单轮烧到 5 万字符还在自检，正文只剩 1.3K；
 * 软提醒（12K 线）只在配平点送达一次，救不了已经在流里烧的这一轮。
 * 32K 是正常编码轮（1–5K）的 6 倍以上，深推理任务（复杂规划/调试）仍有
 * 足够空间。env `PURE_REASONING_CAP_CHARS` 可覆盖，0 = 关（A/B 对照需要
 * 同一代码跑两个臂，关闸与开闸必须同源，见 stopAtGreenEnabled 判例）。
 * WebView 里没有 process，落到默认分支。
 */
export function reasoningCapChars(): number {
  const raw = typeof process === 'undefined' ? undefined : process.env?.PURE_REASONING_CAP_CHARS;
  if (raw === undefined) return tightenedThisTurn ? GUARD_TIGHTENED_CAP_CHARS : 32_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : (tightenedThisTurn ? GUARD_TIGHTENED_CAP_CHARS : 32_000);
}

/** 被验证守卫拦下后的思考硬顶（2026-12-25 复测判例）：守卫已经给出「别再
 *  重跑、改代码或收尾」的确定性理由，模型却继续在脑内演算测试 stub 的帧
 *  时间（单步 31s）。此时把余下轮次的思考收紧到 6k 字符，逼它动手或收手。 */
const GUARD_TIGHTENED_CAP_CHARS = 6_000;

let pending: string | null = null;
let deliveredThisTurn = false;
let tightenedThisTurn = false;

/** 回合边界清场：引擎每次 run 开始时调用。 */
export function beginReasoningNudgeTurn(): void {
  pending = null;
  deliveredThisTurn = false;
  tightenedThisTurn = false;
}

/** 本回合出现验证守卫拒绝后调用：生效到本回合结束，不跨回合污染深推理任务。 */
export function tightenReasoningCapForTurn(): void {
  tightenedThisTurn = true;
}

/** 单轮结束后记账：reasoning 字符数越阈且本回合尚未送达时落一条处方。 */
export function recordReasoningVolume(chars: number): void {
  if (deliveredThisTurn) return;
  if (pending !== null) return;
  if (!(chars >= REASONING_NUDGE_CHARS)) return;
  const grouped = String(chars).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  pending = `Reasoning volume this round: ${grouped} characters — well past what this step needs. ` +
    'Tool results you already have answer the open questions: stop re-deriving or re-verifying them, ' +
    'take the next concrete action with a tool call, and when that passes, report and stop.';
}

/** 读走处方（读即清）。无处方返回空串。 */
export function takeReasoningNudge(): string {
  const p = pending;
  pending = null;
  if (p) deliveredThisTurn = true;
  return p ?? '';
}

/** 测试与跨回合清场用。 */
export function resetReasoningNudgeForTests(): void {
  pending = null;
  deliveredThisTurn = false;
}
