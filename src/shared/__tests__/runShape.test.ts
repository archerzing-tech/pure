// src/shared/__tests__/runShape.test.ts
// 形态推断的口径：按工具名取主导族、过半才算、平票落 edit > shell > research >
// delegate；前后半段按窗口天数对半分。纯规则，断言不依赖时钟。

import { describe, it, expect } from 'bun:test';
import {
  classifyRunShape,
  SHAPE_DOMINANCE,
  summarizeShapeEffects,
} from '../runShape';
import type { AgentRunObservation } from '../promptObservability';

const DAY = 86_400_000;

function run(startedAt: number, toolNames: string[], complete = true): AgentRunObservation {
  return {
    type: 'agent_run',
    traceId: `t_${startedAt}_${toolNames.join('')}`,
    startedAt,
    eventCounts: {},
    toolCalls: toolNames.map((toolName) => ({ toolName, success: true, durationMs: 1 })),
    reasoningChars: 0,
    outputChars: 0,
    outcome: { isComplete: complete, interrupted: false },
  };
}

describe('classifyRunShape', () => {
  it('取主导族：改文件占多数就是 edit', () => {
    expect(classifyRunShape(['read_file', 'write_file', 'edit_file'])).toBe('edit');
  });

  it('命令占多数就是 shell，读占多数就是 research', () => {
    expect(classifyRunShape(['run_command', 'run_command', 'read_file'])).toBe('shell');
    expect(classifyRunShape(['grep', 'read_file', 'write_file'])).toBe('research');
  });

  it('平票按固定顺序落 edit —— 结论可复现，不随调用顺序变', () => {
    expect(classifyRunShape(['run_command', 'write_file'])).toBe('edit');
    expect(classifyRunShape(['grep', 'run_command'])).toBe('shell');
  });

  it('主导族不到一半就是 mixed', () => {
    const tools = ['write_file', 'run_command', 'grep', 'task'];
    expect(1 / tools.length).toBeLessThan(SHAPE_DOMINANCE);
    expect(classifyRunShape(tools)).toBe('mixed');
  });

  it('没有工具调用、或全都认不出来，是 other', () => {
    expect(classifyRunShape([])).toBe('other');
    expect(classifyRunShape(['mystery_tool'])).toBe('other');
  });
});

describe('summarizeShapeEffects', () => {
  const windowStart = 0;
  const laterHalfStart = 4 * DAY;

  it('前后半段各归各的，完成率按未中断且完成算', () => {
    const effects = summarizeShapeEffects([
      run(1 * DAY, ['write_file'], true),
      run(2 * DAY, ['edit_file'], false),
      run(5 * DAY, ['write_file'], true),
    ], { windowStart, laterHalfStart });
    const edit = effects.find((effect) => effect.shape === 'edit')!;
    expect(edit.earlier).toMatchObject({ runs: 2, completed: 1, completionRate: 50 });
    expect(edit.later).toMatchObject({ runs: 1, completed: 1, completionRate: 100 });
  });

  it('没出现的形态不进结果；按总 run 数降序，平票按固定顺序', () => {
    const effects = summarizeShapeEffects([
      run(1 * DAY, ['run_command']),
      run(2 * DAY, ['grep']),
      run(3 * DAY, ['write_file']),
      run(5 * DAY, ['run_command']),
    ], { windowStart, laterHalfStart });
    expect(effects.map((effect) => effect.shape)).toEqual(['shell', 'edit', 'research']);
  });

  it('某半段没有 run 时完成率是 null，不是 0', () => {
    const effects = summarizeShapeEffects([run(1 * DAY, ['grep'])], { windowStart, laterHalfStart });
    expect(effects[0].later).toMatchObject({ runs: 0, completionRate: null, failuresPerRun: null });
  });
});
