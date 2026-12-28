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
//
// 状态按 run 持有（2026-12-25 审计）：模块级单例会在同进程并行会话/子代理
// 之间清场与互相收紧，且「本回合余下轮次」的收紧会跨长子回合一直压着
// 后续合法深推理；run 级 tracker 把收紧限定在下一个 THINK 轮。

/** 单轮 reasoning 正文到这个量才提醒（正常编码轮多为 1–5K；2026-12-27
 *  四轮复测：write_file 单步 12.6K 仍在反复推演测试 stub，软提醒提前到 6K）。 */
const REASONING_NUDGE_CHARS = 5_000;
/** 首轮规划硬顶：首步要定方案但不必写成小作文；16K 在 4.15.1 四轮复测里
 *  仍在第 1/3 轮开局触发截断提示（截断本身又打断规划），收紧到 10K——仍是
 *  正常编码轮 1–5K 上限的约 2 倍余量。 */
export const PLANNING_REASONING_CAP_CHARS = 10_000;
/** 执行中后续步骤收紧到 6K（2026-12-28）：正常编码轮 1–5K，6K 只比实测上限
 *  高一点，足以做完下一步决策；首轮的规划空间不再延续到每一轮工具之后。 */
export const EXECUTION_REASONING_CAP_CHARS = 6_000;
/** 被验证守卫拦下后的思考硬顶（2026-12-25 复测判例）：守卫已经给出「别再
 *  重跑、改代码或收尾」的确定性理由，模型却继续在脑内演算测试 stub 的帧
 *  时间（单步 31s）。此时把下一轮思考收紧到 4k 字符，逼它动手或收手。 */
const GUARD_TIGHTENED_CAP_CHARS = 4_000;

/** 模型侧思考控制生效时的极端失控兜底：正常靠 reasoning_effort / thinking
 *  budget 压低思考，这个字符线只防端点完全无视参数、长烧不止的极端情况。 */
export const EMERGENCY_REASONING_CAP_CHARS = 32_000;

export interface ReasoningNudgeTracker {
  /** 本轮 THINK 的 reasoning 硬顶（PURE_REASONING_CAP_CHARS 优先；0 = 关）。
   *  仅当模型侧思考控制不可用时由引擎使用。 */
  capChars(): number;
  /** 模型侧控制生效时的极端兜底线（env 覆盖同 capChars；默认 32K）。 */
  emergencyCapChars(): number;
  /** 本轮交给模型侧的思考上限（只降不升）：首轮规划 medium，之后 low。 */
  effortCeiling(): 'low' | 'medium';
  /** 验证守卫拒绝后调用：只收紧下一轮 THINK，不再压住余下整回合。 */
  tightenNextRound(): void;
  /** 每轮 THINK 开始时调用（推进轮次，上一轮的临时收紧失效）。 */
  beginRound(): void;
  /** 单轮结束后记账：reasoning 字符数越阈且本回合尚未送达时落一条处方。 */
  noteRoundVolume(chars: number): void;
  /** 读走处方（读即清）。无处方返回空串。 */
  takeNudge(): string;
}

/**
 * 思考硬顶（阶段 1）：单轮 reasoning 字符数到这个量就停消费本轮流——不
 * 是劝，是断。appwall 判例单轮烧到 5 万字符还在自检，正文只剩 1.3K；
 * 软提醒（5K 线）只在配平点送达一次，救不了已经在流里烧的这一轮。
 * 首轮 16K 给规划留出余量，后续执行轮收到 8K；env
 * `PURE_REASONING_CAP_CHARS` 可覆盖，0 = 关（A/B 对照需要同一代码跑两个臂，
 * 关闸与开闸必须同源，见 stopAtGreenEnabled 判例）。
 * WebView 里没有 process，落到默认分支。
 */
function envCapChars(): number | undefined {
  const raw = typeof process === 'undefined' ? undefined : process.env?.PURE_REASONING_CAP_CHARS;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

export function createReasoningNudgeTracker(): ReasoningNudgeTracker {
  let pending: string | null = null;
  let delivered = false;
  let round = 0;
  let tightenedRound = -1;

  return {
    capChars(): number {
      const fromEnv = envCapChars();
      if (fromEnv !== undefined) return fromEnv;
      if (tightenedRound === round) return GUARD_TIGHTENED_CAP_CHARS;
      return round <= 1 ? PLANNING_REASONING_CAP_CHARS : EXECUTION_REASONING_CAP_CHARS;
    },
    emergencyCapChars(): number {
      const fromEnv = envCapChars();
      if (fromEnv !== undefined) return fromEnv;
      return EMERGENCY_REASONING_CAP_CHARS;
    },
    effortCeiling(): 'low' | 'medium' {
      return round <= 1 ? 'medium' : 'low';
    },
    tightenNextRound(): void {
      tightenedRound = round + 1;
    },
    beginRound(): void {
      round += 1;
    },
    noteRoundVolume(chars: number): void {
      if (delivered) return;
      if (pending !== null) return;
      if (!(chars >= REASONING_NUDGE_CHARS)) return;
      const grouped = String(chars).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      pending = `Reasoning volume this round: ${grouped} characters — well past what this step needs. ` +
        'Tool results you already have answer the open questions: stop re-deriving or re-verifying them, ' +
        'take the next concrete action with a tool call, and when that passes, report and stop.';
    },
    takeNudge(): string {
      const p = pending;
      pending = null;
      if (p) delivered = true;
      return p ?? '';
    },
  };
}
