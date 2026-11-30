import { describe, expect, test } from 'bun:test';
import {
  annotateStackLog,
  collectModuleOffsets,
  formatSymbolTable,
  parseFrame,
  parseStackLogLine,
  parseSymbolizerJson,
} from '../guiStackSymbols';

/** 用真实采集行形状：ts / source / kind / episode / sample / stalledMs / frames。 */
function stackLine(frames: string[], kind = 'main_thread_stack'): string {
  return JSON.stringify({
    ts: 1_790_000_000_000,
    source: 'rust',
    kind,
    episode: 1,
    sample: 0,
    stalledMs: 1_600,
    frames,
  });
}

describe('parseFrame', () => {
  test('parses module and hex offset', () => {
    expect(parseFrame('pure.exe+0x406f80')).toEqual({
      module: 'pure.exe',
      offset: 0x406f80,
      name: undefined,
    });
  });

  test('keeps the dbghelp symbol when present', () => {
    expect(parseFrame('win32u.dll+0x1234 (NtUserGetMessage)')).toEqual({
      module: 'win32u.dll',
      offset: 0x1234,
      name: 'NtUserGetMessage',
    });
  });

  test('rejects non-frame text instead of guessing', () => {
    expect(parseFrame('')).toBeNull();
    expect(parseFrame('pure.exe')).toBeNull();
    expect(parseFrame('pure.exe+0xZZ')).toBeNull();
    expect(parseFrame('+0x10')).toBeNull();
  });
});

describe('parseStackLogLine', () => {
  test('reads frames from the two kinds that carry them', () => {
    const entry = parseStackLogLine(stackLine(['pure.exe+0x10', 'ntdll.dll+0x20 (NtWaitForSingleObject)']));
    expect(entry?.kind).toBe('main_thread_stack');
    expect(entry?.frames).toEqual([
      { module: 'pure.exe', offset: 0x10, name: undefined },
      { module: 'ntdll.dll', offset: 0x20, name: 'NtWaitForSingleObject' },
    ]);
    expect(parseStackLogLine(stackLine(['pure.exe+0x10'], 'main_thread_selftest'))?.kind).toBe(
      'main_thread_selftest',
    );
  });

  test('ignores unrelated lines and malformed JSON', () => {
    expect(parseStackLogLine(stackLine(['pure.exe+0x10'], 'main_thread_stall_begin'))).toBeNull();
    expect(parseStackLogLine('not json')).toBeNull();
    expect(parseStackLogLine('{"kind":"main_thread_stack"}')).toBeNull();
    expect(parseStackLogLine('{"kind":"main_thread_stack","frames":"pure.exe+0x1"}')).toBeNull();
  });

  test('skips non-string frames (forward compatibility)', () => {
    const entry = parseStackLogLine(
      JSON.stringify({ kind: 'main_thread_stack', frames: ['pure.exe+0x10', 42, null] }),
    );
    expect(entry?.frames).toHaveLength(1);
  });
});

describe('collectModuleOffsets', () => {
  test('counts duplicates and ignores other modules / already-named frames', () => {
    const counts = collectModuleOffsets(
      [
        {
          kind: 'main_thread_stack',
          frames: [
            { module: 'pure.exe', offset: 0x10 },
            { module: 'pure.exe', offset: 0x10 },
            { module: 'Pure.exe', offset: 0x20 },
            { module: 'pure.exe', offset: 0x30, name: 'already::named' },
            { module: 'ntdll.dll', offset: 0x40 },
          ],
        },
      ],
      'pure.exe',
    );
    expect([...counts.entries()]).toEqual([
      [0x10, 2],
      [0x20, 1],
    ]);
  });
});

describe('parseSymbolizerJson', () => {
  test('reads function/file/line and takes the innermost inline frame', () => {
    const raw = JSON.stringify([
      {
        Address: '0x406f80',
        ModuleName: 'pure.exe',
        Symbol: [
          {
            FunctionName: 'pure::ui::on_message',
            FileName: 'src/ui/chat.rs',
            Line: 123,
            Column: 5,
          },
          { FunctionName: 'tao::window::proc', FileName: 'tao/src/window.rs', Line: 999 },
        ],
      },
      { Address: '0x10', ModuleName: 'pure.exe', Symbol: [{ FunctionName: 'pure::main' }] },
      { Address: '0x20', ModuleName: 'pure.exe', Symbol: [] },
    ]);
    const resolved = parseSymbolizerJson(raw);
    expect(resolved.get(0x406f80)).toEqual({
      name: 'pure::ui::on_message',
      file: 'src/ui/chat.rs',
      line: 123,
      column: 5,
    });
    expect(resolved.get(0x10)).toEqual({
      name: 'pure::main',
      file: undefined,
      line: undefined,
      column: undefined,
    });
    expect(resolved.has(0x20)).toBe(false);
  });

  test('returns empty map on malformed output instead of throwing', () => {
    expect(parseSymbolizerJson('').size).toBe(0);
    expect(parseSymbolizerJson('not json').size).toBe(0);
    expect(parseSymbolizerJson('{"Address":"0x1"}').size).toBe(0);
  });
});

describe('annotateStackLog', () => {
  const resolved = new Map([
    [0x406f80, { name: 'pure::ui::on_message', file: 'src/ui/chat.rs', line: 123 }],
  ]);

  test('appends symbols to target frames and leaves everything else untouched', () => {
    const unrelated = '{"ts":1,"kind":"main_thread_stall_begin"}';
    const log = [stackLine(['pure.exe+0x406f80', 'win32u.dll+0x1234 (NtUserGetMessage)']), unrelated].join('\n');
    const result = annotateStackLog(log, 'pure.exe', resolved);
    expect(result.annotated).toBe(1);
    expect(result.unresolved).toBe(0);
    const [annotatedLine, keptLine] = result.text.split('\n');
    expect(JSON.parse(annotatedLine).frames).toEqual([
      'pure.exe+0x406f80 (pure::ui::on_message)',
      'win32u.dll+0x1234 (NtUserGetMessage)',
    ]);
    expect(keptLine).toBe(unrelated);
  });

  test('does not double-annotate frames that already carry a name', () => {
    const log = stackLine(['pure.exe+0x406f80 (already::here)']);
    const result = annotateStackLog(log, 'pure.exe', resolved);
    expect(result.annotated).toBe(0);
    expect(result.alreadyNamed).toBe(1);
    expect(JSON.parse(result.text).frames).toEqual(['pure.exe+0x406f80 (already::here)']);
  });

  test('counts unresolved frames and keeps the original text', () => {
    const log = stackLine(['pure.exe+0xdead']);
    const result = annotateStackLog(log, 'pure.exe', resolved);
    expect(result.unresolved).toBe(1);
    expect(JSON.parse(result.text).frames).toEqual(['pure.exe+0xdead']);
  });

  test('leaves malformed lines byte-identical', () => {
    const log = 'garbage\n{"kind":"main_thread_stack","frames":[]}';
    expect(annotateStackLog(log, 'pure.exe', resolved).text).toBe(log);
  });
});

describe('formatSymbolTable', () => {
  test('sorts by offset descending and includes count plus file:line', () => {
    const table = formatSymbolTable(
      'pure.exe',
      new Map([
        [0x20, { name: 'b', file: 'b.rs', line: 2 }],
        [0x10, { name: 'a' }],
      ]),
      new Map([
        [0x10, 2],
        [0x20, 1],
        [0x30, 4],
      ]),
    );
    expect(table.split('\n')).toEqual(['pure.exe+0x20  ×1  b at b.rs:2', 'pure.exe+0x10  ×2  a']);
  });
});
