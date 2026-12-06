import { describe, it, expect } from 'bun:test';
import { callKey, stableStringify } from '../commandKey';

describe('callKey（命令身份单一出典）', () => {
  it('对象键顺序无关', () => {
    expect(callKey('execute_command', '{"command":"bun test","cwd":"/a"}'))
      .toBe(callKey('execute_command', '{"cwd":"/a","command":"bun test"}'));
  });

  it('工具名、参数值不同则 key 不同', () => {
    expect(callKey('execute_command', '{"command":"bun test"}')).not.toBe(callKey('read_file', '{"command":"bun test"}'));
    expect(callKey('execute_command', '{"command":"bun test"}')).not.toBe(callKey('execute_command', '{"command":"bun lint"}'));
  });

  it('嵌套对象与数组按同规则归一', () => {
    expect(stableStringify({ b: [2, { d: 4, c: 3 }], a: 1 }))
      .toBe('{"a":1,"b":[2,{"c":3,"d":4}]}');
  });

  it('非 JSON 参数按原文确定映射，空参数按 {}', () => {
    expect(callKey('execute_command', ' not json ')).toBe(callKey('execute_command', ' not json '));
    expect(callKey('execute_command', ' not json ')).not.toBe(callKey('execute_command', 'not json'));
    expect(callKey('execute_command', '')).toBe(callKey('execute_command', '{}'));
  });
});
