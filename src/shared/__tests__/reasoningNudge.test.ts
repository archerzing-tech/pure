import { describe, it, expect, afterEach } from 'bun:test';
import { createReasoningNudgeTracker, EMERGENCY_REASONING_CAP_CHARS, EXECUTION_REASONING_CAP_CHARS, PLANNING_REASONING_CAP_CHARS } from '../reasoningNudge';

describe('reasoningNudge', () => {
  it('低于阈值的思考不注水', () => {
    const nudge = createReasoningNudgeTracker();
    nudge.noteRoundVolume(4_999);
    expect(nudge.takeNudge()).toBe('');
  });

  it('越阈后给出带体量的处方（5K 线）', () => {
    const nudge = createReasoningNudgeTracker();
    nudge.noteRoundVolume(9_700);
    expect(nudge.takeNudge()).toContain('9,700 characters');
    const nudge2 = createReasoningNudgeTracker();
    nudge2.noteRoundVolume(27_000);
    const note = nudge2.takeNudge();
    expect(note).toContain('27,000 characters');
    expect(note).toContain('next concrete action');
  });

  it('同一回合只送达一次，新 tracker（新 run）可再记，且不同 run 互不串话', () => {
    const a = createReasoningNudgeTracker();
    const b = createReasoningNudgeTracker();
    a.noteRoundVolume(20_000);
    expect(a.takeNudge()).not.toBe('');
    a.noteRoundVolume(40_000);
    expect(a.takeNudge()).toBe('');
    // 并行会话/子代理拿独立 tracker：a 已送达不影响 b。
    b.noteRoundVolume(20_000);
    expect(b.takeNudge()).not.toBe('');
  });
});

describe('reasoningCapChars 硬顶', () => {
  const orig = process.env.PURE_REASONING_CAP_CHARS;
  afterEach(() => { if (orig === undefined) delete process.env.PURE_REASONING_CAP_CHARS; else process.env.PURE_REASONING_CAP_CHARS = orig; });

  it('缺省首轮 10K，执行中后续轮收紧到 6K', () => {
    delete process.env.PURE_REASONING_CAP_CHARS;
    const nudge = createReasoningNudgeTracker();
    nudge.beginRound();
    expect(nudge.capChars()).toBe(PLANNING_REASONING_CAP_CHARS);
    expect(nudge.capChars()).toBe(10_000);
    nudge.beginRound();
    expect(nudge.capChars()).toBe(EXECUTION_REASONING_CAP_CHARS);
    expect(nudge.capChars()).toBe(6_000);
  });

  it('env 覆盖与关闸', () => {
    const nudge = createReasoningNudgeTracker();
    nudge.beginRound();
    process.env.PURE_REASONING_CAP_CHARS = '100';
    expect(nudge.capChars()).toBe(100);
    process.env.PURE_REASONING_CAP_CHARS = '0';
    expect(nudge.capChars()).toBe(0);
  });

  it('非法值回落缺省', () => {
    process.env.PURE_REASONING_CAP_CHARS = 'abc';
    const nudge = createReasoningNudgeTracker();
    nudge.beginRound();
    expect(nudge.capChars()).toBe(10_000);
    nudge.beginRound();
    expect(nudge.capChars()).toBe(6_000);
    process.env.PURE_REASONING_CAP_CHARS = '-5';
    expect(nudge.capChars()).toBe(6_000);
  });

  it('验证守卫拒绝后只收紧下一轮 4K，再下一轮恢复；env 显式覆盖仍优先', () => {
    delete process.env.PURE_REASONING_CAP_CHARS;
    const nudge = createReasoningNudgeTracker();
    nudge.beginRound();
    expect(nudge.capChars()).toBe(10_000);
    nudge.tightenNextRound();
    // 同一轮内还没切轮：不立刻改当前轮的线。
    expect(nudge.capChars()).toBe(10_000);
    nudge.beginRound();
    expect(nudge.capChars()).toBe(4_000);
    process.env.PURE_REASONING_CAP_CHARS = '100';
    expect(nudge.capChars()).toBe(100);
    delete process.env.PURE_REASONING_CAP_CHARS;
    nudge.beginRound();
    expect(nudge.capChars()).toBe(6_000);
  });

  it('模型侧思考上限：首轮 medium、之后 low；极端兜底线 32K，env 可覆盖/关闸', () => {
    delete process.env.PURE_REASONING_CAP_CHARS;
    const nudge = createReasoningNudgeTracker();
    nudge.beginRound();
    expect(nudge.effortCeiling()).toBe('medium');
    expect(nudge.emergencyCapChars()).toBe(EMERGENCY_REASONING_CAP_CHARS);
    expect(EMERGENCY_REASONING_CAP_CHARS).toBeGreaterThan(PLANNING_REASONING_CAP_CHARS);
    nudge.beginRound();
    expect(nudge.effortCeiling()).toBe('low');
    nudge.tightenNextRound();
    nudge.beginRound();
    expect(nudge.effortCeiling()).toBe('low');
    process.env.PURE_REASONING_CAP_CHARS = '0';
    expect(nudge.emergencyCapChars()).toBe(0);
    process.env.PURE_REASONING_CAP_CHARS = '1234';
    expect(nudge.emergencyCapChars()).toBe(1234);
  });

  it('两个 tracker 的收紧状态互不影响（子代理不压主会话，反之亦然）', () => {
    const a = createReasoningNudgeTracker();
    const b = createReasoningNudgeTracker();
    a.beginRound();
    b.beginRound();
    a.tightenNextRound();
    a.beginRound();
    b.beginRound();
    expect(a.capChars()).toBe(4_000);
    expect(b.capChars()).toBe(6_000);
  });
});
