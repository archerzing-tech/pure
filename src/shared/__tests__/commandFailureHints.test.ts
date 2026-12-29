// src/shared/__tests__/commandFailureHints.test.ts
// 常见命令失败机械归因提示（2026-12-29）：只加提示、不自动重跑，
// 且 CLI/GUI 共用的 formatCommandError 走同一处分类。

import { describe, expect, it } from 'bun:test';
import {
  appendCommandFailureHint,
  classifyCommandFailure,
  commandFailureHint,
} from '../commandFailureHints';
import { formatCommandError } from '../format';

describe('commandFailureHints 常见失败归因', () => {
  it('识别常见失败类别', () => {
    expect(classifyCommandFailure('sh: 1: foo: not found')).toBe('command_not_found');
    expect(classifyCommandFailure("'foo' is not recognized as an internal or external command")).toBe('command_not_found');
    expect(classifyCommandFailure('bash: ./run.sh: Permission denied')).toBe('permission_denied');
    expect(classifyCommandFailure('Error: listen EADDRINUSE: address already in use 127.0.0.1:3000')).toBe('port_in_use');
    expect(classifyCommandFailure('write failed: ENOSPC: no space left on device')).toBe('disk_full');
    expect(classifyCommandFailure('Command timed out after 60000ms')).toBe('timeout_truncated');
    expect(classifyCommandFailure('curl: (28) Failed to connect: Operation timed out')).toBe('network_timeout');
    expect(classifyCommandFailure('plain boom')).toBeNull();
  });

  it('提示只给下一步建议，不触发自动重跑', () => {
    expect(commandFailureHint('sh: 1: foo: not found')).toContain('verify the command name/path');
    expect(commandFailureHint('bash: ./run.sh: Permission denied')).toContain('Permission denied');
    expect(commandFailureHint('Error: listen EADDRINUSE')).toContain('Port already in use');
    expect(commandFailureHint('write failed: ENOSPC')).toContain('Disk space exhausted');
    expect(commandFailureHint('Command timed out after 60000ms')).toContain('background:true');
    expect(commandFailureHint('curl: (28) Operation timed out')).toContain('connectivity or proxy');
    expect(commandFailureHint('plain boom')).toBe('');
  });

  it('已自带恢复路径的超时 salvage 文案不重复追加提示', () => {
    const note = 'Command timed out after 120000ms and was terminated — partial output above. For long builds/tests: rerun with background:true (returns pid + logFile immediately, poll with task_list), or pass timeoutMs up to 600000.';
    expect(commandFailureHint(note)).toBe('');
    expect(formatCommandError(124, note)).toBe(`Command failed with exit code 124:\n${note}`);
  });

  it('formatCommandError 追加归因提示，普通失败保持原样', () => {
    const failed = formatCommandError(127, 'sh: 1: foo: not found');
    expect(failed).toContain('Command failed with exit code 127');
    expect(failed).toContain('Hint: Executable or path not found');
    expect(formatCommandError(3, '[stderr]\nboom')).toBe('Command failed with exit code 3:\n[stderr]\nboom');
    expect(appendCommandFailureHint('Error: listen EADDRINUSE')).toContain('Hint: Port already in use');
  });
});
