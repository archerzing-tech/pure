import { describe, expect, it, afterEach } from 'bun:test';
import { completionAuditEnabled, isReadOnlyRequest, looksLikeActionRequest, looksLikeWorkspaceMutationRequest, renderCompletionAuditNudge } from '../completionAudit';

describe('looksLikeActionRequest — 动手类请求判定', () => {
  it('中文动作词命中', () => {
    for (const prompt of [
      '帮我把这个函数重命名成 computeTotal',
      '实现一个蛇游戏，单文件 HTML',
      '修复 login 页的报错',
      '给 README 加一节安装说明',
      '删掉遗留的 utils/old.ts',
      '运行一下测试',
      '提交并推送',
    ]) {
      expect(looksLikeActionRequest(prompt)).toBe(true);
    }
  });

  it('英文动作词必须整词命中', () => {
    expect(looksLikeActionRequest('fix the flaky login test')).toBe(true);
    expect(looksLikeActionRequest('Refactor this module into two files')).toBe(true);
    // address / readdress 里的 add 不算动词
    expect(looksLikeActionRequest('what does this address field mean?')).toBe(false);
  });

  it('纯问答不触发', () => {
    for (const prompt of [
      '什么是闭包？',
      '这个仓库用了哪些依赖？',
      '为什么测试会挂？',
      'how does the engine loop work?',
      'explain the diff between these two files',
    ]) {
      expect(looksLikeActionRequest(prompt)).toBe(false);
    }
  });

  it('问句里有动词仍是问答，除非明确托付', () => {
    expect(looksLikeActionRequest('为什么 build 失败了？')).toBe(false);
    expect(looksLikeActionRequest('can you explain why the build fails?')).toBe(false);
    expect(looksLikeActionRequest('能帮我改一下这个吗？')).toBe(true);
    expect(looksLikeActionRequest('could you fix the login redirect?')).toBe(true);
  });

  it('装配后的上下文块先剥掉再判形（CLI 纯问答 turn 4 判例）', () => {
    // `<task_context>` 里带着工具名与工作流指令，不能让它把问答判成施工。
    const wrapped = '<task_context>\nmode: build\nYou may write files and edit code.\n</task_context>\n\n什么是一个纯函数？用一句话回答。';
    expect(looksLikeActionRequest(wrapped)).toBe(false);
    const wrappedAction = '<task_context>\nmode: build\n</task_context>\n\n帮我修一下 login 的报错';
    expect(looksLikeActionRequest(wrappedAction)).toBe(true);
  });

  it('代码块里的动词不当作请求', () => {
    expect(looksLikeActionRequest('这段是什么意思：\n```ts\nadd(a, b)\n```')).toBe(false);
  });

  it('空请求不触发', () => {
    expect(looksLikeActionRequest('   ')).toBe(false);
  });
});

describe('isReadOnlyRequest — 只读验证任务不被落定核查逼着改工作区', () => {
  it('明确只读/不要修改的请求命中', () => {
    for (const prompt of [
      '只读运行测试',
      '请只读运行一下 tests，不要修改任何文件',
      '别改代码，跑一遍现有测试看看结果',
      'run the tests only, do not modify files',
      'read-only check: run the test suite',
      'just run the tests without changing anything',
      'no changes needed, only check the test output',
      '只执行一条命令，不要改写：node -e "console.log(1)" 2>&1 | tail -5',
      '原样执行这条命令，不要改写',
      'run this command verbatim, do not rewrite it',
    ]) {
      expect(isReadOnlyRequest(prompt)).toBe(true);
    }
  });

  it('正常施工请求不误判为只读', () => {
    for (const prompt of [
      '帮我修复测试失败的用例',
      '给 report.mjs 新增 paidOrderCount 字段',
      '把 A1008 改成 refunded 并补测试',
      'run the tests and fix whatever fails',
      '只改 report.mjs 这一处',
      // 只读片段之外还有施工动作：不能因为命中半句否定/「只运行」就跳过落定核查。
      '不要改代码，帮我写个新文件',
      '只运行测试，把失败修了',
      'read-only check, but fix the failing test first',
      '只执行命令，然后修好失败的测试',
    ]) {
      expect(isReadOnlyRequest(prompt)).toBe(false);
    }
  });

  it('子句里的否定不是只读：宾语不是文件/代码/工作区/项目（2026-12-26 探针）', () => {
    for (const prompt of [
      '优化这个函数的性能，不要写注释。',
      '不要修改测试，只改 analytics.mjs 的实现口径。',
      '别改 README，修一下 report.mjs 的汇总 bug。',
      '把 A1008 改成 refunded，不要动 tests/ 里的断言。',
      'do not modify tests, but fix the parser bug in parser.mjs.',
      'do not edit the README; fix the parser bug first.',
    ]) {
      expect(isReadOnlyRequest(prompt)).toBe(false);
    }
  });

  it('整句就是一句否定时仍按只读处理', () => {
    for (const prompt of ['不要修改。', '请别改任何文件', 'do not modify anything', '别改动。']) {
      expect(isReadOnlyRequest(prompt)).toBe(true);
    }
  });

  it('装配后的上下文块先剥掉再判', () => {
    const wrapped = '<task_context>\nmode: build\nYou may write files.\n</task_context>\n\n只读运行测试';
    expect(isReadOnlyRequest(wrapped)).toBe(true);
  });
});

describe('looksLikeWorkspaceMutationRequest — 只读效果兜底', () => {
  it('只运行/执行/检查命令不算改工作区，施工动词才算', () => {
    expect(looksLikeWorkspaceMutationRequest('只执行一条命令，不要改写')).toBe(false);
    expect(looksLikeWorkspaceMutationRequest('运行一下这条命令看看退出码')).toBe(false);
    expect(looksLikeWorkspaceMutationRequest('检查测试输出')).toBe(false);
    expect(looksLikeWorkspaceMutationRequest('帮我实现一个计数器')).toBe(true);
    expect(looksLikeWorkspaceMutationRequest('运行测试并修复失败')).toBe(true);
    expect(looksLikeWorkspaceMutationRequest('run this command verbatim')).toBe(false);
    expect(looksLikeWorkspaceMutationRequest('fix the failing test')).toBe(true);
  });
});

describe('阶段 3 开关与提醒文案', () => {
  const orig = process.env.PURE_COMPLETION_AUDIT;
  afterEach(() => {
    if (orig === undefined) delete process.env.PURE_COMPLETION_AUDIT; else process.env.PURE_COMPLETION_AUDIT = orig;
  });

  it('默认开，PURE_COMPLETION_AUDIT=0 关', () => {
    delete process.env.PURE_COMPLETION_AUDIT;
    expect(completionAuditEnabled()).toBe(true);
    process.env.PURE_COMPLETION_AUDIT = '0';
    expect(completionAuditEnabled()).toBe(false);
  });

  it('文案给出两条出路而不是判定完成', () => {
    const note = renderCompletionAuditNudge();
    expect(note).toContain('completion_audit');
    expect(note).toContain('just a question');
    expect(note).toContain('say so plainly');
  });
});
