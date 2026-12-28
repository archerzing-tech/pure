// P2-1 结构化任务状态：确定性折算、独立预算、跨压缩解析续存。
import { describe, expect, it } from 'bun:test';
import {
  TASK_STATE_BUDGET_TOKENS,
  TASK_STATE_PREFIX,
  emptyTaskState,
  foldCompactionTaskState,
  formatCompactionTaskState,
  parseCompactionTaskState,
} from '../compactionTaskState';
import { estimateTextTokens } from '../tokenEstimate';
import type { Message } from '../types';

function call(id: string, name: string, args: Record<string, unknown>, result: string): Message[] {
  return [
    { role: 'assistant', content: '', toolCalls: [{ id, index: 0, function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', content: result, toolCallId: id, toolName: name },
  ];
}

describe('compactionTaskState', () => {
  it('folds changed files, passed/failed commands, errors and open questions deterministically', () => {
    const messages: Message[] = [
      ...call('w1', 'write_file', { path: 'src/a.ts', content: 'x' }, 'ok'),
      ...call('c1', 'execute_command', { command: 'bun test' }, 'ok 12 pass'),
      ...call('c2', 'execute_command', { command: 'bun run lint' }, 'Error: exit 1\nsecond line'),
      ...call('r1', 'read_file', { path: 'src/b.ts' }, 'Error: ENOENT no such file'),
      { role: 'assistant', content: 'I updated the parser.\nShould I rename the flag?', internal: false },
    ];
    const state = foldCompactionTaskState(messages);
    expect(state.changedFiles).toEqual(['src/a.ts']);
    expect(state.passedCommands).toEqual(['bun test']);
    expect(state.failedCommands).toEqual([{ command: 'bun run lint', error: 'exit 1 second line' }]);
    expect(state.errors).toEqual([{ tool: 'read_file', excerpt: 'Error: ENOENT no such file' }]);
    expect(state.openQuestions).toEqual(['Should I rename the flag?']);
  });

  it('a later success supersedes an earlier failure for the same command', () => {
    const failed = foldCompactionTaskState([...call('c1', 'execute_command', { command: 'bun test' }, 'Error: 1 fail')]);
    expect(failed.failedCommands).toHaveLength(1);
    const passed = foldCompactionTaskState(
      [...call('c2', 'execute_command', { command: 'bun test' }, 'ok')],
      failed,
    );
    expect(passed.failedCommands).toEqual([]);
    expect(passed.passedCommands).toEqual(['bun test']);
  });

  it('ignores cleared placeholders and keeps prior state across eviction', () => {
    const prior = foldCompactionTaskState([
      ...call('w1', 'write_file', { path: 'src/old.ts', content: 'x' }, 'ok'),
      ...call('c1', 'execute_command', { command: 'bun test' }, 'ok'),
    ]);
    const cleared: Message[] = [
      ...call('w2', 'write_file', { path: 'src/new.ts', content: 'y' }, 'ok'),
      ...call('c2', 'execute_command', { command: 'bun run build' }, '[old execute_command result cleared after compaction — 100 chars omitted.]'),
    ];
    const state = foldCompactionTaskState(cleared, prior);
    expect(state.changedFiles).toEqual(['src/new.ts', 'src/old.ts']);
    expect(state.passedCommands).toEqual(['bun test']);
  });

  it('formats a standalone block within its own budget and parses it back', () => {
    const messages: Message[] = [
      ...call('w1', 'write_file', { path: 'src/a.ts', content: 'x' }, 'ok'),
      ...call('c1', 'execute_command', { command: 'bun test' }, 'ok'),
      ...call('c2', 'execute_command', { command: 'bun run lint' }, 'Error: lint failed'),
      { role: 'assistant', content: 'Done?\nOr keep going?' },
    ];
    const state = foldCompactionTaskState(messages);
    const formatted = formatCompactionTaskState(state)!;
    expect(formatted.content.startsWith(TASK_STATE_PREFIX)).toBe(true);
    expect(formatted.counts.changedFiles).toBe(1);
    expect(formatted.counts.passedCommands).toBe(1);
    expect(formatted.counts.failedCommands).toBe(1);
    expect(formatted.counts.tokens).toBeLessThanOrEqual(TASK_STATE_BUDGET_TOKENS);
    expect(parseCompactionTaskState(formatted.content)).toEqual(state);
  });

  it('trims entries to fit a small budget instead of exceeding it', () => {
    const paths = Array.from({ length: 20 }, (_, i) => `src/very/long/path/number-${i}/component.ts`);
    const state = {
      ...emptyTaskState(),
      changedFiles: paths,
    };
    const formatted = formatCompactionTaskState(state, 120)!;
    expect(estimateTextTokens(formatted.content)).toBeLessThanOrEqual(120);
    expect(formatted.counts.changedFiles).toBeGreaterThan(0);
    expect(formatted.counts.changedFiles).toBeLessThan(paths.length);
  });

  it('returns undefined when there is nothing to state', () => {
    expect(formatCompactionTaskState(emptyTaskState())).toBeUndefined();
  });
});
