// src/__tests__/cliArgs.test.ts
// 真机判例（2026-12-20）：`pure --workspace <dir> --yes "问题"` 里 --yes 把提问
// 当成自己的值吞掉，args.prompt 为空后进入 REPL 空等。布尔开关必须只置真。
import { describe, expect, it } from 'bun:test';
import { parseCliFlags } from '../cliConfig';

describe('parseCliFlags', () => {
  it('keeps a positional prompt after --yes / --auto-approve / --prompt-on-tool', () => {
    for (const flag of ['--yes', '--auto-approve', '--prompt-on-tool']) {
      const { flags, positional } = parseCliFlags(['--workspace', 'D:/tmp/ws', flag, '修复这个问题']);
      expect(flags.workspace).toBe('D:/tmp/ws');
      expect(flags[flag.slice(2)]).toBe('true');
      expect(positional).toEqual(['修复这个问题']);
    }
  });

  it('still consumes the value of value-taking flags', () => {
    const { flags, positional } = parseCliFlags(['--provider', 'qwen', '--workspace', 'D:/tmp/ws', '问题']);
    expect(flags.provider).toBe('qwen');
    expect(flags.workspace).toBe('D:/tmp/ws');
    expect(positional).toEqual(['问题']);
  });
});
