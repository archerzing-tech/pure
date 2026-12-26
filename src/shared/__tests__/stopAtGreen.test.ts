import { describe, expect, it, afterEach } from 'bun:test';
import { GREEN_GATE_MAX_RERUNS, createGreenGate, createGreenWatch, greenGateMode, isGreenEvidenceCommand, isProjectVerificationCommand, renderGreenRerunRefusal } from '../stopAtGreen';

function args(command: string): string {
  return JSON.stringify({ command });
}

describe('isProjectVerificationCommand — 项目级验证识别', () => {
  it('认全量验证：脚本名与直调命令', () => {
    for (const command of [
      'bun test',
      'bun run typecheck',
      'bun run build',
      'npm test',
      'npm run lint',
      'pnpm run check',
      'yarn build',
      'npx tsc --noEmit',
      'tsc -p tsconfig.json',
      'vitest run',
      'pytest',
      'python -m pytest',
      'go test ./...',
      'cargo test',
      'make check',
      'eslint .',
    ]) {
      expect(isProjectVerificationCommand(command)).toBe(true);
    }
  });

  it('组合命令按段判定：前置 cd 与后置管道不影响语义', () => {
    expect(isProjectVerificationCommand('cd app && bun test 2>&1 | tail -5')).toBe(true);
    expect(isProjectVerificationCommand('CI=1 bun run typecheck')).toBe(true);
    expect(isProjectVerificationCommand('git add -A && npm test')).toBe(true);
  });

  it('认自建验收脚本：node/bun/npx tsx 跑 verify/e2e/smoke 整页验收', () => {
    for (const command of [
      'node scripts/verify.mjs',
      'cd app && node scripts/verify.mjs 2>&1 | tail -25',
      'bun scripts/verify.ts',
      'bun run scripts/verify.mjs',
      'npx tsx scripts/e2e.ts',
      'node --test',
    ]) {
      expect(isProjectVerificationCommand(command)).toBe(true);
    }
  });

  it('局部跑与开发命令不算项目已绿', () => {
    for (const command of [
      'bun test src/a.test.ts',
      'bun test tests/',
      'pytest tests/test_api.py',
      'vitest run src/foo.spec.ts',
      'tsc src/a.ts',
      'go test ./pkg/foo',
      'npm run dev',
      'bun run test:unit',
      'bun build src/index.ts',
      'cat package.json',
      'ls -la',
      // 自建脚本只认验收面文件名：server/build/seed 不是验收。
      'node server.mjs',
      'node scripts/build-assets.mjs',
      'node scripts/verify.mjs --only src/login.ts',
      // 临时目录的一次性 smoke 不是项目验收。
      'node /tmp/smoke.mjs',
      'node /private/tmp/e2e.mjs',
    ]) {
      expect(isProjectVerificationCommand(command)).toBe(false);
    }
  });

  it('heredoc 正文不是命令：cat 写 smoke 脚本不冒充验收（2026-11-21 真机误报）', () => {
    const command = [
      "cd /repo/app && cat > /tmp/smoke.mjs <<'EOF'",
      "import fs from 'node:fs';",
      "// node scripts/verify.mjs 只是正文里的一句话",
      "console.log('smoke');",
      'EOF',
    ].join('\n');
    expect(isProjectVerificationCommand(command)).toBe(false);
    // 正文之外的那条真命令仍按自己的语义判定。
    expect(isProjectVerificationCommand(`${command}\nnode /tmp/smoke.mjs`)).toBe(false);
    expect(isProjectVerificationCommand(`${command}\nnode scripts/verify.mjs`)).toBe(true);
  });
});

describe('isGreenEvidenceCommand — 退出码必须由验收本身决定', () => {
  it('最后一段就是验收：认', () => {
    for (const command of [
      'bun test',
      'cd app && bun test',
      'git add -A && npm test',
      'CI=1 bun run typecheck',
      'node scripts/verify.mjs',
      // shell 循环/包装器包住的验收仍算绿证据（2026-12-26 真机：`for i in 1 2 3; do node --test …; done`）
      'for i in 1 2 3; do node --test tests/analytics.test.mjs; done',
      'for i in 1 2 3; do echo "=== RUN $i ==="; node --test tests/analytics.test.mjs; done',
      'bash -c "bun test"',
    ]) {
      expect(isGreenEvidenceCommand(command), command).toBe(true);
    }
  });

  it('管道 / 分号尾巴 / || true 把退出码换走：不认（2026-11-22 真机假绿）', () => {
    for (const command of [
      'npm run test 2>&1 | tail -30',
      'bun test 2>&1 | tail -5',
      'node scripts/verify.mjs 2>&1 | tail -25',
      'npm run test 2>&1; echo "EXIT=$?"',
      'bun test || true',
    ]) {
      expect(isGreenEvidenceCommand(command), command).toBe(false);
      // 分类面仍认它是「一条验证命令」——只拒绝它当确定性绿证据。
      expect(isProjectVerificationCommand(command), command).toBe(true);
    }
  });
});

describe('createGreenWatch — 每回合一次收束提醒', () => {
  it('首次项目级验证通过时给出提醒，之后不再重复', () => {
    const watch = createGreenWatch();
    expect(watch.observe('execute_command', args('bun test src/a.test.ts'), true)).toBe('');
    const first = watch.observe('execute_command', args('bun test'), true);
    expect(first).toContain('<stop_at_green>');
    expect(first).toContain('bun test');
    expect(watch.observe('execute_command', args('bun run typecheck'), true)).toBe('');
  });

  it('失败、非命令工具、坏参数都不触发', () => {
    const watch = createGreenWatch();
    expect(watch.observe('execute_command', args('bun test'), false)).toBe('');
    expect(watch.observe('read_file', args('bun test'), true)).toBe('');
    expect(watch.observe('execute_command', '{not json', true)).toBe('');
    expect(watch.observe('execute_command', undefined, true)).toBe('');
  });

  it('观察器彼此独立：子代理/续跑不会吃掉父回合的提醒', () => {
    const parent = createGreenWatch();
    const child = createGreenWatch();
    expect(child.observe('execute_command', args('bun run typecheck'), true)).not.toBe('');
    expect(parent.observe('execute_command', args('npm test'), true)).not.toBe('');
  });
});

describe('阶段 2 硬收口（PURE_GREEN_GATE）', () => {
  const orig = process.env.PURE_GREEN_GATE;
  const origLegacy = process.env.PURE_STOP_AT_GREEN;
  afterEach(() => {
    if (orig === undefined) delete process.env.PURE_GREEN_GATE; else process.env.PURE_GREEN_GATE = orig;
    if (origLegacy === undefined) delete process.env.PURE_STOP_AT_GREEN; else process.env.PURE_STOP_AT_GREEN = origLegacy;
  });

  it('默认 off（A/B 无收益），soft/hard 可显式切，旧开关当 off 别名', () => {
    delete process.env.PURE_GREEN_GATE;
    delete process.env.PURE_STOP_AT_GREEN;
    expect(greenGateMode()).toBe('off');
    process.env.PURE_GREEN_GATE = 'hard';
    expect(greenGateMode()).toBe('hard');
    process.env.PURE_GREEN_GATE = 'soft';
    expect(greenGateMode()).toBe('soft');
    process.env.PURE_GREEN_GATE = 'nonsense';
    expect(greenGateMode()).toBe('off');
    process.env.PURE_STOP_AT_GREEN = '0';
    delete process.env.PURE_GREEN_GATE;
    expect(greenGateMode()).toBe('off');
  });

  it('soft 档从不拦重复验收，只提醒一次', () => {
    const gate = createGreenGate('soft');
    expect(gate.observe('execute_command', args('bun test'), true)).not.toBe('');
    expect(gate.judgeRerun('execute_command', args('bun test')).refuse).toBe(false);
    expect(gate.forced()).toBe(false);
  });

  it('hard 档只拦绿后的项目验收，写文件与局部测试照旧放行', () => {
    const gate = createGreenGate('hard');
    // 未绿之前不拦
    expect(gate.judgeRerun('execute_command', args('bun test')).refuse).toBe(false);
    gate.observe('execute_command', args('bun run typecheck'), true);
    expect(gate.judgeRerun('execute_command', args('bun run typecheck')).refuse).toBe(true);
    expect(gate.judgeRerun('write_file', JSON.stringify({ path: 'a.ts', content: 'x' })).refuse).toBe(false);
    // 局部测试不算项目验收：绿前绿后都放行
    expect(gate.judgeRerun('execute_command', args('bun test src/a.test.ts')).refuse).toBe(false);
    // 管道尾巴不是证据，同样不拦
    expect(gate.judgeRerun('execute_command', args('bun test 2>&1 | tail -5')).refuse).toBe(false);
  });

  it('配额用尽后强制落定，文案点明工具清单已撤', () => {
    const gate = createGreenGate('hard');
    gate.observe('execute_command', args('bun test'), true);
    for (let i = 0; i < GREEN_GATE_MAX_RERUNS; i++) {
      const d = gate.judgeRerun('execute_command', args('bun test'));
      expect(d.refuse).toBe(true);
      expect(d.forced).toBe(false);
    }
    const last = gate.judgeRerun('execute_command', args('bun test'));
    expect(last.refuse).toBe(true);
    expect(last.forced).toBe(true);
    expect(gate.forced()).toBe(true);
    expect(renderGreenRerunRefusal('bun test', true)).toContain('tool list is withdrawn');
    expect(renderGreenRerunRefusal('bun test', false)).toContain('hand the work over now');
  });

  it('失败的验收不算绿', () => {
    const gate = createGreenGate('hard');
    expect(gate.observe('execute_command', args('bun test'), false)).toBe('');
    expect(gate.sawGreen()).toBe(false);
    expect(gate.judgeRerun('execute_command', args('bun test')).refuse).toBe(false);
  });

  it('改世界作废旧绿：写一步验一步不算重复验收（长尾样本判例）', () => {
    const gate = createGreenGate('hard');
    gate.observe('execute_command', args('bun run typecheck'), true);
    expect(gate.sawGreen()).toBe(true);
    // 树变了：旧绿不再代表当前源码
    gate.invalidate();
    expect(gate.sawGreen()).toBe(false);
    expect(gate.judgeRerun('execute_command', args('bun run typecheck')).refuse).toBe(false);
    // 新一轮绿重新成立，配额也从零起算
    gate.observe('execute_command', args('bun run typecheck'), true);
    for (let i = 0; i < GREEN_GATE_MAX_RERUNS; i++) {
      expect(gate.judgeRerun('execute_command', args('bun run typecheck')).refuse).toBe(true);
    }
    expect(gate.forced()).toBe(false);
  });

  it('作废旧绿不复位已撤的工具，也不重复发收束提醒', () => {
    const gate = createGreenGate('hard');
    expect(gate.observe('execute_command', args('bun test'), true)).toContain('<stop_at_green>');
    for (let i = 0; i <= GREEN_GATE_MAX_RERUNS; i++) gate.judgeRerun('execute_command', args('bun test'));
    expect(gate.forced()).toBe(true);
    gate.invalidate();
    expect(gate.forced()).toBe(true);
    expect(gate.observe('execute_command', args('bun test'), true)).toBe('');
  });
});
