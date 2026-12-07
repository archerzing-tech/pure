// src/engine/BudgetManager.ts
// v0.3 — tracks token usage, turn count, and elapsed time.
// Exposes remaining() and gracePeriodEnd for BudgetWarning events.

import type { BudgetConfig, BudgetSnapshot } from '../shared/types';
import { estimateTextTokens } from '../shared/tokenEstimate';

export type BudgetStatus = 'ok' | 'warning' | 'exceeded';

/** 主线程首块等待默认档（与子代理 deriveSubagentBudget 的 90s 同档）。
 *  原 300s 让大上下文冷缓存的首发回合静默等满 5 分钟，UI 只能显示
 *  「还在等模型开口」；缩短后走引擎的压缩重发救援，把不可控长静默换成
 *  有界的短往返。 */
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 90_000;

export class BudgetManager {
  private config: BudgetConfig;
  private tokensUsed = 0;
  private turnCount = 0;
  private toolCallCount = 0;
  private startTime: number;
  private warningIssued = false;
  private exceededWarned = false;
  private graceTurnsUsed = 0;
  public readonly gracePeriodEnd: number;

  constructor(config: BudgetConfig) {
    this.config = config;
    this.startTime = Date.now();
    this.gracePeriodEnd = this.startTime + config.maxExecutionTime + 60000;
  }

  countTokens(text: string): number {
    return estimateTextTokens(text);
  }

  addTokens(text: string) {
    this.tokensUsed += this.countTokens(text);
  }

  incrementTurn() {
    this.turnCount++;
  }

  incrementToolCall() {
    this.toolCallCount++;
  }

  check(): BudgetStatus {
    const elapsed = Date.now() - this.startTime;

    // HARD caps (opt-in). When none are set the run is elastic and never stops
    // on its own — only a user abort or a hard cap can end it.
    const hardTurns = this.config.hardMaxTurns ?? 0;
    const hardTokens = this.config.hardMaxTokens ?? 0;
    const hardTime = this.config.hardMaxTime ?? 0;
    const hardHit =
      (hardTurns > 0 && this.turnCount >= hardTurns) ||
      (hardTokens > 0 && this.tokensUsed >= hardTokens) ||
      (hardTime > 0 && elapsed >= hardTime);
    if (hardHit) {
      if (this.graceTurnsUsed < this.config.graceTurns) {
        this.graceTurnsUsed++;
        return 'warning';
      }
      return 'exceeded';
    }

    // SOFT limits: warn once, then continue. The agent is never hard-stopped by
    // the soft budget, so a long but productive task runs to completion.
    const turnRatio = this.turnCount / this.config.maxTurns;
    const tokenRatio = this.tokensUsed / this.config.maxTotalTokens;
    const timeRatio = elapsed / this.config.maxExecutionTime;

    if (turnRatio >= 1 || tokenRatio >= 1 || timeRatio >= 1) {
      if (!this.exceededWarned) {
        this.exceededWarned = true;
        return 'warning';
      }
      return 'ok';
    }

    if (turnRatio >= this.config.warningThreshold || tokenRatio >= this.config.warningThreshold || timeRatio >= this.config.warningThreshold) {
      if (!this.warningIssued) {
        this.warningIssued = true;
        return 'warning';
      }
    }

    return 'ok';
  }

  /** Returns remaining budget across all dimensions. */
  remaining(): { turns: number; tokens: number; time: number } {
    return {
      turns: Math.max(0, this.config.maxTurns - this.turnCount),
      tokens: Math.max(0, this.config.maxTotalTokens - this.tokensUsed),
      time: Math.max(0, this.config.maxExecutionTime - (Date.now() - this.startTime)),
    };
  }

  /**
   * Wall-clock deadline for ONE LLM stream round, derived from the cap that
   * actually ends the run. remaining().time clamps at 0 once the SOFT cap
   * passes — feeding it straight into the per-round stream timeout turned the
   * elastic budget into a 1ms guillotine: every later round timed out
   * instantly and the failure policy escalated to a stop, contradicting "the
   * agent is never hard-stopped by the soft budget". After the soft cap
   * expires the run is elastic by design, so the per-round ceiling falls back
   * to the soft cap duration itself; a configured hardMaxTime always wins.
   */
  streamDeadlineMs(): number {
    const hardTime = this.config.hardMaxTime ?? 0;
    if (hardTime > 0) return Math.max(1, hardTime - (Date.now() - this.startTime));
    const softLeft = this.remaining().time;
    return softLeft > 0 ? softLeft : Math.max(1, this.config.maxExecutionTime);
  }

  /**
   * First-chunk ceiling for one stream round (see BudgetConfig). A stalled
   * connection is a provider problem, not slow generation — reasoning models
   * emit reasoning deltas while they think, so genuine work never trips this.
   *
   * `retries` 沿用重试放宽一倍的历史口径；`compacted` 表示这一轮已经把
   * payload 压小过——放宽的是链路抖动纾解，不是预填充成本，反而拖慢。
   */
  streamFirstTokenMs(retries = 0, compacted = false): number {
    const base = this.config.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS;
    if (compacted) return base;
    return retries > 0 ? base * 2 : base;
  }

  snapshot(): BudgetSnapshot {
    return {
      turns: { used: this.turnCount, max: this.config.maxTurns },
      tokens: { used: this.tokensUsed, max: this.config.maxTotalTokens },
      // The engine has a single loop counter (turnCount) — "iterations" is the
      // same counter, so its max is the turn budget, not a fabricated ×3.
      iterations: { used: this.turnCount, max: this.config.maxTurns },
      // No tool-call budget is configured; max is an order-of-magnitude display
      // estimate derived from the turn cap (not a real limit).
      toolCalls: { used: this.toolCallCount, max: this.config.maxTurns * 10 },
      elapsed: Date.now() - this.startTime,
    };
  }
}
