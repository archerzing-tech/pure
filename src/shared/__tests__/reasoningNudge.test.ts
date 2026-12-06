import { describe, it, expect, beforeEach } from 'bun:test';
import {
  beginReasoningNudgeTurn,
  recordReasoningVolume,
  resetReasoningNudgeForTests,
  takeReasoningNudge,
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
