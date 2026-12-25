import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  beginReasoningNudgeTurn,
  recordReasoningVolume,
  resetReasoningNudgeForTests,
  takeReasoningNudge,
  reasoningCapChars,
  tightenReasoningCapForTurn,
} from '../reasoningNudge';

beforeEach(() => resetReasoningNudgeForTests());

describe('reasoningNudge', () => {
  it('低于阈值的思考不注水', () => {
    recordReasoningVolume(5_000);
    expect(takeReasoningNudge()).toBe('');
  });

  it('越阈后给出带体量的处方', () => {
    recordReasoningVolume(27_000);
    const note = takeReasoningNudge();
    expect(note).toContain('27,000 characters');
    expect(note).toContain('next concrete action');
  });

  it('同一回合只送达一次，新回合才可再记', () => {
    recordReasoningVolume(20_000);
    expect(takeReasoningNudge()).not.toBe('');
    recordReasoningVolume(40_000);
    expect(takeReasoningNudge()).toBe('');
    beginReasoningNudgeTurn();
    recordReasoningVolume(20_000);
    expect(takeReasoningNudge()).not.toBe('');
  });
});

describe('reasoningCapChars 硬顶', () => {
  const orig = process.env.PURE_REASONING_CAP_CHARS;
  afterEach(() => { if (orig === undefined) delete process.env.PURE_REASONING_CAP_CHARS; else process.env.PURE_REASONING_CAP_CHARS = orig; });
  it('缺省 32K', () => { delete process.env.PURE_REASONING_CAP_CHARS; expect(reasoningCapChars()).toBe(32_000); });
  it('env 覆盖与关闸', () => {
    process.env.PURE_REASONING_CAP_CHARS = '100';
    expect(reasoningCapChars()).toBe(100);
    process.env.PURE_REASONING_CAP_CHARS = '0';
    expect(reasoningCapChars()).toBe(0);
  });
  it('非法值回落缺省', () => {
    process.env.PURE_REASONING_CAP_CHARS = 'abc';
    expect(reasoningCapChars()).toBe(32_000);
    process.env.PURE_REASONING_CAP_CHARS = '-5';
    expect(reasoningCapChars()).toBe(32_000);
  });
  it('验证守卫拒绝后本回合收紧到 6K，新回合恢复；env 显式覆盖仍优先', () => {
    delete process.env.PURE_REASONING_CAP_CHARS;
    tightenReasoningCapForTurn();
    expect(reasoningCapChars()).toBe(6_000);
    process.env.PURE_REASONING_CAP_CHARS = '100';
    expect(reasoningCapChars()).toBe(100);
    delete process.env.PURE_REASONING_CAP_CHARS;
    beginReasoningNudgeTurn();
    expect(reasoningCapChars()).toBe(32_000);
  });
});
