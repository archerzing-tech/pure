// src/shared/__tests__/verificationHygiene.test.ts
// 验证卫生与重复验证硬收口（2026-12-24 审计 backlog 1/4）的判据：
// 临时路径、脚本落点、文件哈希复用、无改动重复验证拦截与放行。

import { describe, expect, it } from 'bun:test';
import {
  MAX_IDENTICAL_VERIFICATION_RUNS,
  commandWritesFiles,
  commandWritesOnlyVerificationScripts,
  createRepeatVerificationGuard,
  createVerificationReuseGuard,
  MAX_VERIFICATION_SCRIPT_EDITS,
  MAX_VERIFICATION_SCRIPT_FILES,
  hashVerificationInputs,
  isTemporaryPath,
  isVerificationScriptCommand,
  isVerificationScriptPath,
  judgeVerificationLocation,
  shouldReuseVerification,
  normalizeVerificationCommand,
  verificationInvocationSignatures,
  verificationReuseKey,
  verificationSelfFailureHint,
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

  it('验证脚本路径判定收紧：产品源码 check.ts / test-util.ts 不算校验脚本', () => {
    expect(isVerificationScriptPath('tests/verify_sum.js')).toBe(true);
    expect(isVerificationScriptPath('game/verify.mjs')).toBe(true);
    expect(isVerificationScriptPath('brick-breaker/verify.py')).toBe(true);
    expect(isVerificationScriptPath('scripts/check.sh')).toBe(true);
    expect(isVerificationScriptPath('/tmp/e2e_dungeon.js')).toBe(true);
    expect(isVerificationScriptPath('scripts/e2e/smoke.mjs')).toBe(true);
    expect(isVerificationScriptPath('src/check.ts')).toBe(false);
    expect(isVerificationScriptPath('src/test-util.ts')).toBe(false);
    expect(isVerificationScriptPath('game/check.ts')).toBe(false);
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
    expect(isVerificationScriptCommand('python3 brick-breaker/verify.py')).toBe(true);
    expect(isVerificationScriptCommand('python3 -u tests/verify.py 2>&1 | tail -20')).toBe(true);
    expect(isVerificationScriptCommand('bash tests/verify.sh')).toBe(true);
    expect(isVerificationScriptCommand('sh -e scripts/check.sh')).toBe(true);
    expect(isVerificationScriptCommand('./tests/verify.sh')).toBe(true);
    expect(isVerificationScriptCommand('scripts/verify.py')).toBe(true);
    expect(isVerificationScriptCommand('node -e "console.log(1)"')).toBe(false);
    expect(isVerificationScriptCommand('git status')).toBe(false);
  });

  it('Python/shell 验证命令跨写法归一：cd 前缀、绝对路径与相对路径同签名', () => {
    expect(normalizeVerificationCommand('cd /ws && python3 verify.py')).toBe('python3 /ws/verify.py');
    expect(normalizeVerificationCommand('python3 /ws/verify.py')).toBe('python3 /ws/verify.py');
    expect(normalizeVerificationCommand('cd /ws && bash tests/verify.sh')).toBe('bash /ws/tests/verify.sh');
    expect(normalizeVerificationCommand('/ws/tests/verify.sh')).toBe('/ws/tests/verify.sh');
    expect(normalizeVerificationCommand('cd /ws && ./tests/verify.sh')).toBe('/ws/tests/verify.sh');
  });

  it('同命令无代码改动跑到第三次起被拦，连续拒绝达上限后 windDown 收尾（不再放行重跑）', () => {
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
    expect(third.windDown).toBeUndefined();
    expect(third.message).toContain('without any code change');
    // 第一次拒绝后仍计数拒绝；第二次拒绝达上限 → 要求收尾，不再放行。
    const fourth = guard.judge('execute_command', raw);
    expect(fourth.refuse).toBe(true);
    expect(fourth.windDown).toBe(true);
    const fifth = guard.judge('execute_command', raw);
    expect(fifth.refuse).toBe(true);
    expect(fifth.windDown).toBe(true);
    // 产品文件真改了才重开额度。
    guard.invalidate();
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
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

  it('只改校验脚本不重置重复计数：改脚本重跑仍计入同一条验证账', () => {
    const guard = createRepeatVerificationGuard(() => false);
    const raw = JSON.stringify({ command: 'node game/verify.mjs', workdir: '/ws' });
    guard.observe('execute_command', raw);
    guard.observe('execute_command', raw);
    const decision = guard.judge('execute_command', raw);
    expect(decision.refuse).toBe(true);
    // 改脚本不是产品代码改动：没有新的清账入口，第三次仍被拦下。
    expect(guard.runCount('node /ws/game/verify.mjs')).toBe(2);
    expect(decision.message).toContain('verification script');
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

describe('验证脚本落点拒写（生产判据）', () => {
  it('write_file/edit_file 往临时目录写验证脚本被拒，并给 tests/ 落点', () => {
    const write = judgeVerificationLocation('write_file', JSON.stringify({ path: '/tmp/e2e_dungeon.js', content: 'x' }));
    expect(write.refuse).toBe(true);
    expect(write.message).toContain('tests/e2e_dungeon.js');
    const edit = judgeVerificationLocation('edit_file', JSON.stringify({ path: '/private/tmp/diag_exit.js', oldText: 'a', newText: 'b' }));
    expect(edit.refuse).toBe(true);
    expect(edit.message).toContain('tests/diag_exit.js');
  });

  it('普通临时文件、工作区内文件、非写工具不受管', () => {
    expect(judgeVerificationLocation('write_file', JSON.stringify({ path: '/tmp/notes.txt', content: 'x' })).refuse).toBe(false);
    expect(judgeVerificationLocation('write_file', JSON.stringify({ path: 'tests/verify_dungeon.js', content: 'x' })).refuse).toBe(false);
    expect(judgeVerificationLocation('read_file', JSON.stringify({ path: '/tmp/e2e_dungeon.js' })).refuse).toBe(false);
    expect(judgeVerificationLocation('execute_command', args('node /tmp/e2e_dungeon.js')).refuse).toBe(false);
  });

  it('工作区本身落在临时目录时（判例 /private/tmp/we），工作区内的验证脚本放行', () => {
    const inside = JSON.stringify({ path: '/private/tmp/we/tests/e2e.js', content: 'x' });
    const outside = JSON.stringify({ path: '/tmp/dungeon_verify/e2e.js', content: 'x' });
    expect(judgeVerificationLocation('write_file', inside, '/tmp/we').refuse).toBe(false);
    expect(judgeVerificationLocation('write_file', outside, '/private/tmp/we').refuse).toBe(true);
  });

  it('execute_command 往临时目录重定向写验证脚本（含 heredoc）也被拒，普通重定向放行', () => {
    const heredoc = args("cat > /tmp/verify_sum.js <<'EOF'\nconst sum = 5050;\nEOF\nnode /tmp/verify_sum.js");
    const heredocDecision = judgeVerificationLocation('execute_command', heredoc);
    expect(heredocDecision.refuse).toBe(true);
    expect(heredocDecision.message).toContain('tests/verify_sum.js');
    expect(judgeVerificationLocation('execute_command', args('printf "x" > /tmp/e2e_dungeon.mjs')).refuse).toBe(true);
    expect(judgeVerificationLocation('execute_command', args('echo hi | tee /tmp/diag_gen.js')).refuse).toBe(true);
    // 管道/输出日志/工作区内重定向不算写验证脚本。
    expect(judgeVerificationLocation('execute_command', args('node tests/verify.js > /tmp/verify.out')).refuse).toBe(false);
    expect(judgeVerificationLocation('execute_command', args('node tests/e2e.js 2>&1 | head -20')).refuse).toBe(false);
    expect(judgeVerificationLocation('execute_command', args('cat > tests/verify.js <<\'EOF\'\n1\nEOF')).refuse).toBe(false);
  });

  it('落点名认「作为独立段出现的验证词」：run_tests.mjs / my-verify.js 也算（2026-12-26 探针）', () => {
    expect(judgeVerificationLocation('write_file', JSON.stringify({ path: '/tmp/run_tests.mjs', content: 'x' })).refuse).toBe(true);
    expect(judgeVerificationLocation('write_file', JSON.stringify({ path: '/tmp/my-verify.js', content: 'x' })).refuse).toBe(true);
    expect(judgeVerificationLocation('write_file', JSON.stringify({ path: '/tmp/diagnose_game.js', content: 'x' })).refuse).toBe(true);
    // 不撞普通名字：checkout.js / patch.js 不是验证脚本。
    expect(judgeVerificationLocation('write_file', JSON.stringify({ path: '/tmp/checkout.js', content: 'x' })).refuse).toBe(false);
    expect(judgeVerificationLocation('write_file', JSON.stringify({ path: '/tmp/patch.js', content: 'x' })).refuse).toBe(false);
  });

  it('shell 里把验证脚本搬进临时目录（cp/mv/ln/install 与 Windows copy/move）同样被拒', () => {
    expect(judgeVerificationLocation('execute_command', args('cp tests/verify.mjs /tmp/verify.mjs')).refuse).toBe(true);
    expect(judgeVerificationLocation('execute_command', args('mv verify.mjs /tmp/verify.mjs')).refuse).toBe(true);
    expect(judgeVerificationLocation('execute_command', args('ln -s tests/verify.mjs /tmp/verify.mjs')).refuse).toBe(true);
    expect(judgeVerificationLocation('execute_command', args('install -m 644 tests/verify.mjs /tmp/verify.mjs')).refuse).toBe(true);
    expect(judgeVerificationLocation('execute_command', args('copy tests\\verify.mjs %TEMP%\\verify.mjs')).refuse).toBe(true);
    expect(judgeVerificationLocation('execute_command', args('Copy-Item -Path tests/verify.mjs -Destination $env:TEMP/verify.mjs')).refuse).toBe(true);
    // 工作区内的搬动、普通文件搬动、非临时目标都不管。
    expect(judgeVerificationLocation('execute_command', args('cp tests/verify.mjs tests/verify_copy.mjs')).refuse).toBe(false);
    expect(judgeVerificationLocation('execute_command', args('cp src/main.ts /tmp/main.ts')).refuse).toBe(false);
  });

  it('临时目录的环境变量写法也认（$TMPDIR / %TEMP% / $env:TEMP）', () => {
    expect(isTemporaryPath('$TMPDIR/verify.js')).toBe(true);
    expect(isTemporaryPath('%TEMP%/verify.js')).toBe(true);
    expect(isTemporaryPath('$env:TEMP\\verify.js')).toBe(true);
    expect(isTemporaryPath('tests/verify.js')).toBe(false);
  });

  it('自定义写工具（create_file_with_content）与 mcp__ 前缀写工具同样受管，读工具不受管', () => {
    const custom = JSON.stringify({ path: '/tmp/e2e_custom.js', content: 'x' });
    expect(judgeVerificationLocation('create_file_with_content', custom).refuse).toBe(true);
    expect(judgeVerificationLocation('mcp__fs__write_file', custom).refuse).toBe(true);
    expect(judgeVerificationLocation('mcp__fs__create_file', JSON.stringify({ file_path: '/tmp/verify.js' })).refuse).toBe(true);
    // 读类工具（read_file 等）看到临时验证脚本不算写，放行。
    expect(judgeVerificationLocation('read_file', JSON.stringify({ path: '/tmp/e2e_custom.js' })).refuse).toBe(false);
    // 写类工具搁工作区内也放行。
    expect(judgeVerificationLocation('create_file_with_content', JSON.stringify({ path: 'tests/e2e.js', content: 'x' })).refuse).toBe(false);
  });
});

describe('验证命令归一化（同一脚本的不同写法视为同一条）', () => {
  it('折叠 cd 前缀、管道尾巴、2>&1 与 workdir', () => {
    expect(normalizeVerificationCommand('node game/verify.mjs', '/ws')).toBe('node /ws/game/verify.mjs');
    expect(normalizeVerificationCommand('cd /ws/game && node verify.mjs 2>&1 | tail -30', '/ws')).toBe('node /ws/game/verify.mjs');
    expect(normalizeVerificationCommand('cd game && node verify.mjs 2>&1 | tail -40', '/ws')).toBe('node /ws/game/verify.mjs');
    expect(normalizeVerificationCommand('cd /ws/game && node verify.mjs 2>&1 | tail -35', '/ws')).toBe('node /ws/game/verify.mjs');
  });

  it('多脚本链保留每段验证，echo 尾巴不改变签名（复测第 7 轮绕法）', () => {
    const base = normalizeVerificationCommand('node tests/run_tests.mjs && node tests/report.test.mjs', '/ws');
    const bypass = normalizeVerificationCommand('node tests/run_tests.mjs && node tests/report.test.mjs && echo BOTH_PASSED', '/ws');
    expect(bypass).toBe(base);
    expect(bypass).toBe('node /ws/tests/run_tests.mjs && node /ws/tests/report.test.mjs');
    expect(normalizeVerificationCommand('cd /ws && node tests/run_tests.mjs && echo OK', '/other')).toBe('node /ws/tests/run_tests.mjs');
  });

  it('测试运行器保留范围：不同文件/通配/过滤条件是不同签名，等价路径写法归一', () => {
    expect(normalizeVerificationCommand('node --test tests/analytics.test.mjs', '/ws'))
      .toBe('node --test /ws/tests/analytics.test.mjs');
    expect(normalizeVerificationCommand(`node --test 'tests/*.test.mjs'`, '/ws'))
      .toBe('node --test /ws/tests/*.test.mjs');
    expect(normalizeVerificationCommand('cd /ws && node --test tests/analytics.test.mjs', '/other'))
      .toBe('node --test /ws/tests/analytics.test.mjs');
    // 整套（无参数）与窄范围不是同一签名：只跑一个文件不能冒充全套通过。
    expect(normalizeVerificationCommand('node --test', '/ws')).toBe('node --test');
    expect(normalizeVerificationCommand('bun test tests/foo.test.ts', '/ws')).toBe('bun test /ws/tests/foo.test.ts');
    expect(normalizeVerificationCommand('bun test', '/ws')).toBe('bun test');
    // --test-name-pattern 的取值（过滤范围）也进签名。
    expect(normalizeVerificationCommand('node --test --test-name-pattern foo tests/a.mjs', '/ws'))
      .toBe('node --test --test-name-pattern foo /ws/tests/a.mjs');
    expect(normalizeVerificationCommand('node --test --test-name-pattern foo tests/a.mjs', '/ws'))
      .not.toBe(normalizeVerificationCommand('node --test --test-name-pattern bar tests/a.mjs', '/ws'));
    // 非 --test 的脚本运行不折叠：它们指向不同脚本。
    expect(normalizeVerificationCommand('node tests/run_tests.mjs && node tests/report.test.mjs', '/ws'))
      .toBe('node /ws/tests/run_tests.mjs && node /ws/tests/report.test.mjs');
  });

  it('commandWritesFiles：只认真改写工作区的 shell 命令，引号里的 > 不算重定向', () => {
    for (const command of [
      'printf x > /tmp/a.js',
      'cat > tests/verify.js <<\'EOF\'\n1\nEOF',
      'echo hi | tee out/summary.json',
      'sed -i "s/a/b/" src/analytics.mjs',
      'sed -i.bak "s/a/b/" src/analytics.mjs',
      'perl -pi -e "s/a/b/" src/analytics.mjs',
      'mv a.mjs b.mjs',
      'cp tests/verify.mjs /tmp/verify.mjs',
      'rm -f out/summary.json',
      'mkdir -p out',
      'git checkout -- src/analytics.mjs',
      'git reset --hard HEAD',
      'git restore src/analytics.mjs',
      'node -e "require(\'fs\').writeFileSync(\'a.mjs\', \'x\')"',
      'python3 -c "open(\'a.txt\', \'w\').write(\'x\')"',
      'cargo fix --allow-dirty',
      'npm run build',
      'curl -sSo out.bin https://example.com/x',
      'patch -p1 < fix.diff',
    ]) {
      expect(commandWritesFiles(command)).toBe(true);
    }
    for (const command of [
      'node src/analytics.mjs',
      'node --test tests/analytics.test.mjs',
      'ls -la',
      'git status',
      'git diff --stat',
      'node src/analytics.mjs 2>&1 | tail -20',
      'node --test tests/analytics.test.mjs 2>/dev/null',
      'cat README.md',
      'echo "a > b"',
      'echo "mv a b"',
      'node -e "console.log(1)"',
      'git log --oneline -5',
      'npm test',
      'curl -s https://example.com/data.json',
    ]) {
      expect(commandWritesFiles(command)).toBe(false);
    }
  });

  it('commandWritesOnlyVerificationScripts：只写 verify 脚本的 heredoc/重定向不算改产品', () => {
    expect(commandWritesOnlyVerificationScripts("cat > game/verify.mjs <<'EOF'\nconsole.log(1)\nEOF")).toBe(true);
    expect(commandWritesOnlyVerificationScripts('printf v2 > ./game/verify.mjs')).toBe(true);
    expect(commandWritesOnlyVerificationScripts('printf v2 > tests/verify.mjs && node game/verify.mjs')).toBe(true);
    expect(commandWritesOnlyVerificationScripts('printf x > game/index.html')).toBe(false);
    expect(commandWritesOnlyVerificationScripts('printf x > game/verify.mjs && printf y > game/index.html')).toBe(false);
    expect(commandWritesOnlyVerificationScripts('echo hi | tee game/verify.mjs')).toBe(false);
    expect(commandWritesOnlyVerificationScripts('sed -i "s/a/b/" game/verify.mjs')).toBe(false);
    expect(commandWritesOnlyVerificationScripts('node game/verify.mjs')).toBe(false);
  });

  it('Windows 路径用同一张表：盘符绝对写法与 workdir 写法归一', () => {
    expect(normalizeVerificationCommand('node verify.mjs', 'C:/ws/game')).toBe('node C:/ws/game/verify.mjs');
    expect(normalizeVerificationCommand('cd C:\\ws\\game && node verify.mjs 2>&1 | tail -5', 'C:/ws'))
      .toBe('node C:/ws/game/verify.mjs');
    expect(normalizeVerificationCommand('cmd /c "node C:\\ws\\game\\verify.mjs"'))
      .toBe('node C:/ws/game/verify.mjs');
    expect(isVerificationScriptCommand('cmd /c "node C:\\ws\\tests\\run_tests.mjs"')).toBe(true);
  });

  it('剥 shell 包装器：bash -c / sh -c 与直接跑是同一个签名', () => {
    expect(normalizeVerificationCommand(`bash -c "node /ws/game/verify.mjs"`)).toBe('node /ws/game/verify.mjs');
    expect(normalizeVerificationCommand(`sh -c 'node game/verify.mjs'`, '/ws')).toBe('node /ws/game/verify.mjs');
    expect(normalizeVerificationCommand(`bash -lc "cd /ws/game && node verify.mjs 2>&1 | tail -5"`)).toBe('node /ws/game/verify.mjs');
    expect(isVerificationScriptCommand(`bash -c "node /ws/game/verify.mjs"`)).toBe(true);
    expect(isVerificationScriptCommand('cmd /c "node tests/run_tests.mjs"')).toBe(true);
  });

  it('shell 循环包住的验证同样是验证命令（2026-12-26 真机：for 循环把 3 次验证当一个工具调用）', () => {
    const loop = `for i in 1 2 3; do echo "=== RUN $i ==="; node --test tests/analytics.test.mjs; done`;
    expect(isVerificationScriptCommand(loop)).toBe(true);
    expect(normalizeVerificationCommand(loop, '/ws')).toBe('node --test /ws/tests/analytics.test.mjs');
    expect(normalizeVerificationCommand(`while true; do node --test tests/analytics.test.mjs; done`, '/ws'))
      .toBe('node --test /ws/tests/analytics.test.mjs');
    // for 循环里的 echo 不算验证；只有循环体里的 node --test 算。
    expect(isVerificationScriptCommand('for i in 1 2 3; do echo $i; done')).toBe(false);
    expect(normalizeVerificationCommand('for i in 1 2 3; do echo $i; done')).toBe('echo $i');
  });

  it('包一层 shell 的重复验证同样被拦（2026-12-26 探针：旧实现当普通成功命令还清掉已通过结论）', () => {
    const abs = '/Users/ericever/.pure/workspace/x/game/verify.mjs';
    const guard = createRepeatVerificationGuard(() => false);
    guard.observe('execute_command', args(`node ${abs}`));
    guard.observe('execute_command', args(`bash -c "node ${abs}"`));
    expect(guard.runCount(`sh -c 'node ${abs}'`)).toBe(2);
    expect(guard.judge('execute_command', args(`sh -c 'node ${abs}'`)).refuse).toBe(true);
  });

  it('单条 shell 命令里串多次验证按调用次数计数：echo 串联与 for 循环都不能整体放行（2026-12-26 真机）', () => {
    const chained = `echo '=== RUN 1 ==='; node game/verify.js; echo "EXIT=$?"; echo '=== RUN 2 ==='; node game/verify.js; echo "EXIT=$?"; echo '=== RUN 3 ==='; node game/verify.js`;
    expect(verificationInvocationSignatures(chained, '/ws')).toEqual([
      'node /ws/game/verify.js',
      'node /ws/game/verify.js',
      'node /ws/game/verify.js',
    ]);
    const guard = createRepeatVerificationGuard(() => false);
    const raw = JSON.stringify({ command: chained, workdir: '/ws' });
    const decision = guard.judge('execute_command', raw);
    expect(decision.refuse).toBe(true);
    expect(decision.message).toContain('3 times at once');
    // 单次包装写法仍算一次，正常放行；执行后计数为一。
    const single = JSON.stringify({ command: `echo READY; node game/verify.js 2>&1 | tail -5`, workdir: '/ws' });
    expect(guard.judge('execute_command', single).refuse).toBe(false);
    guard.observe('execute_command', single);
    expect(guard.runCount('node /ws/game/verify.js')).toBe(1);
    const loop = JSON.stringify({ command: 'for i in 1 2 3; do node game/verify.js; done', workdir: '/ws' });
    expect(verificationInvocationSignatures(JSON.parse(loop).command, '/ws')).toHaveLength(3);
    expect(guard.judge('execute_command', loop).refuse).toBe(true);
  });

  it('复用的规范签名把 echo 串联/循环都归到被跑的验证脚本本身', () => {
    const reuse = createVerificationReuseGuard(() => false);
    reuse.noteResult('execute_command', JSON.stringify({ command: 'node game/verify.js', workdir: '/ws' }), true);
    const chained = JSON.stringify({ command: `echo RUN1; node game/verify.js; echo RUN2; node game/verify.js; echo RUN3; node game/verify.js`, workdir: '/ws' });
    expect(reuse.judge('execute_command', chained).refuse).toBe(true);
    expect(reuse.judge('execute_command', JSON.stringify({ command: 'for i in 1 2 3; do node game/verify.js; done', workdir: '/ws' })).refuse).toBe(true);
    expect(reuse.hasPassed('node /ws/game/verify.js')).toBe(true);
  });

  it('重复守卫按归一化签名计数：换写法不绕过', () => {
    const guard = createRepeatVerificationGuard(() => false);
    const a = JSON.stringify({ command: 'node game/verify.mjs', workdir: '/Users/ericever/.pure/workspace/x' });
    const b = args('cd /Users/ericever/.pure/workspace/x/game && node verify.mjs 2>&1 | tail -30');
    guard.observe('execute_command', a);
    guard.observe('execute_command', b);
    expect(guard.judge('execute_command', args('cd /Users/ericever/.pure/workspace/x/game && node verify.mjs 2>&1 | tail -40')).refuse).toBe(true);
  });
});

describe('验证失败归因与跨回合复用 key（2026-12-26 继续优化）', () => {
  it('失败堆栈落在验证脚本自身时给定向提示，普通产品错误不触发', () => {
    const argsJson = JSON.stringify({ command: 'node game/verify.js', workdir: '/ws' });
    const stack = `AssertionError [ERR_ASSERTION]: Values have same structure\n    at file:///ws/game/verify.js:55:10`;
    const hint = verificationSelfFailureHint('execute_command', argsJson, stack);
    expect(hint).toContain('verification script itself');
    expect(hint).toContain('verify.js');
    expect(verificationSelfFailureHint('execute_command', argsJson, 'Error: ReferenceError: foo is not defined')).toBe('');
    expect(verificationSelfFailureHint('execute_command', JSON.stringify({ command: 'node src/app.js' }), stack)).toBe('');
  });

  it('verificationReuseKey 把 echo 串联/循环验证命令归到同一验证签名，非验证命令返回 undefined', () => {
    const raw = JSON.stringify({
      command: `echo RUN1; node game/verify.js; echo RUN2; node game/verify.js; echo RUN3; node game/verify.js`,
      workdir: '/ws',
    });
    expect(verificationReuseKey('execute_command', raw, () => false)).toBe('verify::node /ws/game/verify.js');
    const loop = JSON.stringify({ command: 'for i in 1 2 3; do node game/verify.js; done', workdir: '/ws' });
    expect(verificationReuseKey('execute_command', loop, () => false)).toBe('verify::node /ws/game/verify.js');
    expect(verificationReuseKey('execute_command', JSON.stringify({ command: 'ls -la' }), () => false)).toBeUndefined();
  });
});

describe('已通过验证的结论复用（生产判据）', () => {
  const isProject = (c: string) => c.includes('bun test');
  const writeA = JSON.stringify({ path: 'game/index.html', content: 'A' });
  const writeB = JSON.stringify({ path: 'game/index.html', content: 'B' });

  it('上次通过、写入指纹未变 → 拒绝重跑并指出复用结论', () => {
    const guard = createVerificationReuseGuard(isProject);
    guard.noteWrite('write_file', writeA);
    guard.noteResult('execute_command', args('node tests/e2e_dungeon.js'), true);
    expect(guard.hasPassed('node tests/e2e_dungeon.js')).toBe(true);
    const decision = guard.judge('execute_command', args('node tests/e2e_dungeon.js'));
    expect(decision.refuse).toBe(true);
    expect(decision.message).toContain('already passed');
  });

  it('写入变了放行；写回同一内容（指纹回到通过时）再拒；失败清掉已通过', () => {
    const guard = createVerificationReuseGuard(isProject);
    const raw = args('node tests/e2e.js');
    guard.noteWrite('write_file', writeA);
    guard.noteResult('execute_command', raw, true);
    guard.noteWrite('write_file', writeB);
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
    guard.noteWrite('write_file', writeA);
    expect(guard.judge('execute_command', raw).refuse).toBe(true);
    guard.noteResult('execute_command', raw, false);
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
  });

  it('只改验证脚本本身不算产品代码改动，但要清掉旧「已通过」让新断言真跑一次', () => {
    const guard = createVerificationReuseGuard(() => false);
    guard.noteWrite('write_file', JSON.stringify({ path: 'game/index.html', content: 'A' }));
    guard.noteResult('execute_command', args('node game/verify.mjs'), true);
    // 只改 verify.mjs（新增检查项）→ 不能回放旧脚本的通过输出。
    guard.noteWrite('edit_file', JSON.stringify({ path: 'game/verify.mjs', oldString: 'a', newString: 'b' }));
    expect(guard.hasPassed('node game/verify.mjs')).toBe(false);
    const decision = guard.judge('execute_command', args('node game/verify.mjs'));
    expect(decision.refuse).toBe(false);
    guard.noteResult('execute_command', args('node game/verify.mjs'), true, '14 checks passed');
    expect(guard.judge('execute_command', args('node game/verify.mjs')).replay).toBe('14 checks passed');
  });

  it('不同写法命中同一条已通过结论（归一化签名）', () => {
    const guard = createVerificationReuseGuard(() => false);
    guard.noteResult('execute_command', args('cd /ws/game && node verify.mjs 2>&1 | tail -30'), true);
    expect(guard.judge('execute_command', args('node /ws/game/verify.mjs')).refuse).toBe(true);
  });

  it('测试范围不同的命令互不复用、互不累加；同一范围换写法仍命中同一条（2026-12-26 审计）', () => {
    const ws = (command: string) => JSON.stringify({ command, workdir: '/ws' });
    const reuse = createVerificationReuseGuard(() => false);
    reuse.noteResult('execute_command', ws('node --test tests/analytics.test.mjs'), true);
    expect(reuse.hasPassed('node --test /ws/tests/analytics.test.mjs')).toBe(true);
    // 换写法但仍是同一文件 → 同一条签名，复用。
    expect(reuse.judge('execute_command', ws('cd /ws && node --test tests/analytics.test.mjs')).refuse).toBe(true);
    // 其它文件、通配（不同范围）、整套、不同过滤条件都不能拿这份结论复用。
    expect(reuse.judge('execute_command', ws('node --test tests/other.test.mjs')).refuse).toBe(false);
    expect(reuse.judge('execute_command', ws(`node --test 'tests/*.test.mjs'`)).refuse).toBe(false);
    expect(reuse.judge('execute_command', ws('node --test')).refuse).toBe(false);
    expect(reuse.judge('execute_command', ws('node --test --test-name-pattern other tests/analytics.test.mjs')).refuse).toBe(false);

    const repeat = createRepeatVerificationGuard(() => false);
    const a = ws('node --test tests/analytics.test.mjs');
    const b = ws('node --test tests/other.test.mjs');
    repeat.observe('execute_command', a);
    repeat.observe('execute_command', a);
    expect(repeat.judge('execute_command', a).refuse).toBe(true);
    // 另一个文件是另一本账：前两次不牵连它，它自己跑满两次才拦。
    expect(repeat.judge('execute_command', b).refuse).toBe(false);
    repeat.observe('execute_command', b);
    repeat.observe('execute_command', b);
    expect(repeat.judge('execute_command', b).refuse).toBe(true);
    expect(repeat.judge('execute_command', ws('node --test')).refuse).toBe(false);
  });

  it('首次回放缓存输出，再要重跑则拒绝并累计到 windDown；invalidate 清空；非验证命令不管', () => {
    const guard = createVerificationReuseGuard(isProject);
    const raw = args('bun test');
    guard.noteResult('execute_command', raw, true, '42 tests passed');
    // 首次命中：不真跑，回放上次通过输出。
    const replay = guard.judge('execute_command', raw);
    expect(replay.refuse).toBe(true);
    expect(replay.replay).toBe('42 tests passed');
    expect(replay.windDown).toBeUndefined();
    expect(replay.message).toContain('Reused');
    expect(replay.message).toContain('42 tests passed');
    // 回放后仍要重跑：第一次拒绝、第二次达上限 windDown。
    const firstRefusal = guard.judge('execute_command', raw);
    expect(firstRefusal.refuse).toBe(true);
    expect(firstRefusal.windDown).toBeUndefined();
    expect(firstRefusal.replay).toBeUndefined();
    const windDown = guard.judge('execute_command', raw);
    expect(windDown.refuse).toBe(true);
    expect(windDown.windDown).toBe(true);
    // 产品文件真变了：放行。
    guard.noteWrite('write_file', JSON.stringify({ path: 'a.js', content: 'changed' }));
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
    guard.invalidate();
    expect(guard.judge('execute_command', raw).refuse).toBe(false);
    expect(guard.judge('execute_command', args('ls -la')).refuse).toBe(false);
    expect(guard.judge('read_file', rawFile).refuse).toBe(false);
  });

  it('产品文件成功改写会重置验证脚本编辑配额（2027-01-01 游戏实测）', () => {
    const guard = createVerificationReuseGuard(isProject);
    const writeScript = JSON.stringify({ path: 'verify.py', content: 'v1' });
    // 首次创建不占配额。
    expect(guard.judgeWrite('write_file', writeScript).refuse).toBe(false);
    guard.noteScriptEdit('verify.py');
    for (let i = 0; i < MAX_VERIFICATION_SCRIPT_EDITS; i++) {
      expect(guard.judgeWrite('write_file', writeScript).refuse).toBe(false);
      guard.noteScriptEdit('verify.py');
    }
    expect(guard.judgeWrite('write_file', writeScript).refuse).toBe(true);
    // 改产品文件后，下一轮同步断言是正常循环，脚本改写重新放行。
    guard.noteWrite('edit_file', JSON.stringify({ path: 'neon-snake.html', oldString: 'a', newString: 'b' }));
    expect(guard.judgeWrite('write_file', writeScript).refuse).toBe(false);
    guard.noteScriptEdit('verify.py');
    expect(guard.judgeWrite('write_file', writeScript).refuse).toBe(false);
  });

  it('验证脚本改写单独限额：首次创建不占配额，超过后拒绝并累计到 windDown', () => {
    const guard = createVerificationReuseGuard(isProject);
    const writeScript = JSON.stringify({ path: 'game/verify.mjs', content: 'v1' });
    expect(guard.judgeWrite('write_file', writeScript).refuse).toBe(false);
    guard.noteScriptEdit('game/verify.mjs');
    for (let i = 0; i < MAX_VERIFICATION_SCRIPT_EDITS; i++) {
      expect(guard.judgeWrite('write_file', writeScript).refuse).toBe(false);
      guard.noteScriptEdit('game/verify.mjs');
    }
    const over = guard.judgeWrite('write_file', writeScript);
    expect(over.refuse).toBe(true);
    expect(over.message).toContain('verification script');
    const windDown = guard.judgeWrite('write_file', writeScript);
    expect(windDown.refuse).toBe(true);
    expect(windDown.windDown).toBe(true);
    // 产品文件不受脚本限额牵连；shell 重定向改写脚本也受管。
    expect(guard.judgeWrite('write_file', JSON.stringify({ path: 'game/index.html', content: 'x' })).refuse).toBe(false);
    expect(guard.judgeWrite('execute_command', args("cat > game/verify.mjs <<'EOF'\n1\nEOF")).refuse).toBe(true);
    // 改脚本后旧结论作废，新检查必须真跑一次；产品指纹本身不受影响。
    guard.noteWrite('write_file', JSON.stringify({ path: 'game/index.html', content: 'A' }));
    guard.noteResult('execute_command', args('node game/verify.mjs'), true, 'ok');
    guard.noteScriptEdit('game/verify.mjs');
    expect(guard.hasPassed('node game/verify.mjs')).toBe(false);
    expect(guard.judge('execute_command', args('node game/verify.mjs')).refuse).toBe(false);
  });

  it('新验证脚本文件数有上限：不能靠换文件名绕开改写配额', () => {
    const guard = createVerificationReuseGuard(isProject);
    for (let i = 0; i < MAX_VERIFICATION_SCRIPT_FILES; i++) {
      const path = `tests/verify${i}.py`;
      const raw = JSON.stringify({ path, content: 'v1' });
      expect(guard.judgeWrite('write_file', raw).refuse).toBe(false);
      guard.noteScriptEdit(path);
    }
    const extra = JSON.stringify({ path: 'tests/verify_extra.py', content: 'v1' });
    expect(guard.judgeWrite('write_file', extra).refuse).toBe(true);
  });
});
