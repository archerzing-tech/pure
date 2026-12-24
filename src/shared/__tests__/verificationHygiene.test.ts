// src/shared/__tests__/verificationHygiene.test.ts
// 验证卫生与重复验证硬收口（2026-12-24 审计 backlog 1/4）的判据：
// 临时路径、脚本落点、文件哈希复用、无改动重复验证拦截与放行。

import { describe, expect, it } from 'bun:test';
import {
  MAX_IDENTICAL_VERIFICATION_RUNS,
  createRepeatVerificationGuard,
  hashVerificationInputs,
  isTemporaryPath,
  isVerificationScriptCommand,
  shouldReuseVerification,
  suggestVerificationScriptPath,
} from '../verificationHygiene';

const args = (command: string) => JSON.stringify({ command });
const rawFile = JSON.stringify({ path: 'game/index.html' });

describe('临时路径与验证脚本落点', () => {
  it('识别 /tmp、/private/tmp、/var/folders 与 Windows Temp', () => {
    expect(isTemporaryPath('/tmp/verify_dungeon.js')).toBe(true);
    expect(isTemporaryPath('/private/tmp/diag_exit.js')).toBe(true);
    expect(isTemporaryPath('/var/folders/ab/cd/T/chrome-profile')).toBe(true);
    expect(isTemporaryPath('C:\\Users\\me\\AppData\\Local\\Temp\\diag.js')).toBe(true);
    expect(isTemporaryPath('tests/verify_dungeon.js')).toBe(false);
    expect(isTemporaryPath('scripts/e2e/smoke.mjs')).toBe(false);
  });

  it('临时脚本建议落到工作区 tests/ 下，去掉目录与临时前缀', () => {
    expect(suggestVerificationScriptPath('/tmp/verify_dungeon.js')).toBe('tests/verify_dungeon.js');
    expect(suggestVerificationScriptPath('../diag gen.js')).toBe('tests/diag-gen.js');
    expect(suggestVerificationScriptPath('')).toBe('tests/verify.mjs');
  });
});

describe('按文件哈希复用验收结论', () => {
  it('同输入同顺序哈希稳定，内容或路径变化就变', () => {
    const a = hashVerificationInputs([
      { path: 'game/index.html', content: 'abc' },
      { path: 'tests/verify.js', content: 'v1' },
    ]);
    const b = hashVerificationInputs([
      { path: 'game/index.html', content: 'abc' },
      { path: 'tests/verify.js', content: 'v1' },
    ]);
    const reordered = hashVerificationInputs([
      { path: 'tests/verify.js', content: 'v1' },
      { path: 'game/index.html', content: 'abc' },
    ]);
    const changed = hashVerificationInputs([
      { path: 'game/index.html', content: 'abcd' },
      { path: 'tests/verify.js', content: 'v1' },
    ]);
    expect(a).toBe(b);
    expect(a).toBe(reordered);
    expect(a).not.toBe(changed);
  });

  it('输入没变且上次通过才复用；失败的不复用', () => {
    expect(shouldReuseVerification({ fingerprint: 'h1', passed: true }, 'h1')).toBe(true);
    expect(shouldReuseVerification({ fingerprint: 'h1', passed: false }, 'h1')).toBe(false);
    expect(shouldReuseVerification({ fingerprint: 'h1', passed: true }, 'h2')).toBe(false);
    expect(shouldReuseVerification(undefined, 'h1')).toBe(false);
  });
});

describe('验证命令识别与重复验证守卫', () => {
  it('认自建验证脚本命令（含 /tmp 诊断脚本），普通命令不算', () => {
    expect(isVerificationScriptCommand('node /tmp/verify_dungeon.js')).toBe(true);
    expect(isVerificationScriptCommand('node /tmp/diag_gen.js 2>&1 | head -35')).toBe(true);
    expect(isVerificationScriptCommand('bun run tests/verify.mjs')).toBe(true);
    expect(isVerificationScriptCommand('node -e "console.log(1)"')).toBe(false);
    expect(isVerificationScriptCommand('git status')).toBe(false);
  });

  it('同命令无代码改动跑到第三次起被拦，拒绝两次后放行一次', () => {
    const guard = createRepeatVerificationGuard(() => false);
    const raw = args('node /tmp/verify_dungeon.js');
    // 前两次放行，执行后计数。
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
    guard.observe('execute_command', raw);
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
    guard.observe('execute_command', raw);
    expect(guard.runCount('node /tmp/verify_dungeon.js')).toBe(MAX_IDENTICAL_VERIFICATION_RUNS);
    // 第三次起拦下，并说明理由。
    const third = guard.judge('execute_command', raw);
    expect(third.refuse).toBe(true);
    expect(third.message).toContain('without any code change');
    expect(guard.judge('execute_command', raw).refuse).toBe(true);
    // 连续拒绝上限到了：放行一次，避免死循环。
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
    expect(guard.runCount('node /tmp/verify_dungeon.js')).toBe(0);
  });

  it('写入后计数作废：改了代码可以再验', () => {
    const guard = createRepeatVerificationGuard(() => false);
    const raw = args('node /tmp/verify_dungeon.js');
    guard.observe('execute_command', raw);
    guard.observe('execute_command', raw);
    expect(guard.judge('execute_command', raw).refuse).toBe(true);
    guard.invalidate();
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
  });

  it('不同命令各自计数；项目级验证命令（如 bun test）也受管', () => {
    const guard = createRepeatVerificationGuard((c) => c === 'bun test');
    const project = args('bun test');
    guard.observe('execute_command', project);
    guard.observe('execute_command', project);
    expect(guard.judge('execute_command', project).refuse).toBe(true);
    // 换一条命令不受牵连。
    expect(guard.judge('execute_command', args('node /tmp/diag_gen.js')).refuse).toBe(false);
    // 非 execute_command 工具不受管。
    expect(guard.judge('read_file', rawFile).refuse).toBe(false);
  });
});
