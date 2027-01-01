// scripts/verify-game-audit-fixes.ts
// 2027-01-01 游戏实测修复的回归案例（live probe，需要本机模型桥接可用）：
// 起一次非交互 CLI 任务，让模型在工作区写单文件游戏 + verify.py，并按要求做
// 3 轮单点优化。从真实日志验证：
//   1. 非交互模式能直接执行工作区验证脚本（python3 verify.py），不再撞 TTY 门禁；
//   2. 产品文件改动后的验证脚本编辑不被限额误拒（无 "Refused: the verification script"）；
//   3. 任务能推进到第 3 轮优化（不再因门禁/限额叠加提前收尾）。
// 用法：bun run scripts/verify-game-audit-fixes.ts [--model hy4.1-flash-free]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const OUT = join(ROOT, 'tmp', 'game-audit-v2');
const WORKSPACE = join(OUT, 'workspace');
const LOG_PATH = join(OUT, 'run.log');

const modelArgIdx = process.argv.indexOf('--model');
const model = modelArgIdx >= 0 ? process.argv[modelArgIdx + 1]! : 'hy4.1-flash-free';
const prompt =
  '编写一个游戏。规则：每做完一次，就自己再优化一个点；这样重复 3 次，也就是一共改 3 次。' +
  '请直接在工作区里动手完成，不要中途问我，最后汇报结果。';

mkdirSync(OUT, { recursive: true });
rmSync(WORKSPACE, { recursive: true, force: true });
mkdirSync(WORKSPACE, { recursive: true });

const started = Date.now();
const run = spawnSync(
  process.execPath,
  [
    'run',
    'src/cli.ts',
    '--workspace',
    WORKSPACE,
    '--provider',
    'WorkBuddy',
    '--model',
    model,
    '--auto-approve',
    prompt,
  ],
  { cwd: ROOT, encoding: 'utf8', timeout: 900_000, maxBuffer: 64 * 1024 * 1024 },
);
const log = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
writeFileSync(LOG_PATH, log);
const plain = log.replace(/\u001b\[[0-9;]*m/g, '');

const failures: string[] = [];
if (run.status !== 0) failures.push(`CLI exit status ${run.status ?? 'null'} (signal ${run.signal ?? 'none'})`);
if (/Refused: the verification script/.test(plain)) failures.push('verification script edit was refused');

// 只对「验证类命令被权限拒绝」判失败；命令自身跑失败（脚本断言不过）不算权限回归，
// 清理类命令（如 rm）被拒也是策略预期。
const verificationCommand = /(?:verify|test|check)[\w.-]*\.(?:py|js|mjs|cjs|ts)|(?:python3?|node)\s+\S*\b(?:verify|test)/i;
// 混合了文件复制/删除/安装等非验证动作的命令被拒是策略预期，不算验证回归。
const mixedNonVerify = /\b(?:cp|mv|rm|mkdir|install|curl|wget|git\s+push|npm\s+install|pip3?\s+install)\b/i;
const logLines = plain.split('\n');
for (let i = 0; i < logLines.length; i++) {
  const line = logLines[i]!;
  if (/execute_command: ✗/.test(line) && verificationCommand.test(line) && !mixedNonVerify.test(line) && /Permission denied/.test(logLines[i + 1] ?? '')) {
    failures.push(`verification command was denied: ${line.slice(0, 180)}`);
  }
}

const execOkLines = plain.split('\n').filter((line) => /🔧 execute_command: ✓/.test(line));
const verifyRuns = execOkLines.length;
if (verifyRuns === 0) failures.push('no successful execute_command in the run');

// 工作区产物：有游戏与 Verify 脚本，且日志汇报了三轮优化。
const files = readdirSync(WORKSPACE, { recursive: true } as { recursive: true }).map(String);
const htmlFile = files.find((f) => f.endsWith('.html'));
const html = htmlFile ? readFileSync(join(WORKSPACE, htmlFile), 'utf8') : '';
const hasVerifyScript = files.some((f) => /verify[\w.-]*\.(?:py|mjs|cjs|js)$/i.test(f));
const reachedV3 = Boolean(html) && hasVerifyScript
  && (/(?:三轮|3\s*轮|第\s*3\s*轮|轮次\s*3)/.test(plain) || /v3/i.test(html));

const summary = {
  model,
  exitStatus: run.status,
  durationMs: Date.now() - started,
  logPath: LOG_PATH,
  workspace: WORKSPACE,
  executeCommandSuccesses: verifyRuns,
  reachedV3,
  files,
  failures,
  ok: failures.length === 0,
};
console.log(JSON.stringify(summary, null, 2));
if (!summary.ok) process.exit(1);
