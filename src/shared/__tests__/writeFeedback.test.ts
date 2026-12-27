// src/shared/__tests__/writeFeedback.test.ts
// 写入即时反馈（2026-11-23）：用户判例「同一个任务里反复出现 1.2 万字符的写入」。
// 这层只在工具结果里补一句成本事实，判定权仍归模型。

import { describe, it, expect } from 'bun:test';
import {
  getWriteFeedbackWatch,
  LARGE_WRITE_CHARS,
  REWRITE_MIN_CHARS,
  createWriteFeedbackWatch,
  writeVolumeChars,
  verificationScriptOversized,
} from '../writeFeedback';

const big = (n: number) => 'x'.repeat(n);

const write = (path: string, content: string, extra: Record<string, unknown> = {}) => ({
  toolName: 'write_file',
  args: { path, content, ...extra },
  success: true,
});

describe('writeVolumeChars', () => {
  it('只认非 append 的 write_file 正文体量', () => {
    expect(writeVolumeChars('write_file', { path: 'a.ts', content: big(9000) })).toBe(9000);
    expect(writeVolumeChars('write_file', { path: 'a.ts', content: big(9000), append: true })).toBe(0);
    expect(writeVolumeChars('edit_file', { path: 'a.ts', oldString: 'a', newString: big(9000) })).toBe(0);
    expect(writeVolumeChars('write_file', { path: 'a.ts' })).toBe(0);
  });

  it('参数是原始 JSON 字符串时同样能算（引擎侧的形态）', () => {
    expect(writeVolumeChars('write_file', JSON.stringify({ path: 'a.ts', content: big(7000) }))).toBe(7000);
    expect(writeVolumeChars('write_file', '{not json')).toBe(0);
  });
});

describe('createWriteFeedbackWatch', () => {
  it('小写入不提醒', () => {
    const watch = createWriteFeedbackWatch();
    expect(watch.note(write('src/a.ts', big(LARGE_WRITE_CHARS - 1)))).toBe('');
  });

  it('首次大写入给体量与拆分形状，且只给一次', () => {
    const watch = createWriteFeedbackWatch();
    const note = watch.note(write('src/app.js', big(12_340)));
    expect(note).toContain('chars=12340');
    expect(note).toContain('kb=12.3KB');
    expect(note).toContain('append-chunks');
    expect(note).toContain('edit_file');
    expect(note).toContain('parallel-batch');
    // 同一路径的第二次大整写走「重写」分支，不再重复首次提示
    const second = watch.note(write('src/app.js', big(12_000)));
    expect(second).not.toContain('kind=first');
    expect(second).toContain('kind=rewrite');
  });

  it('同路径整写第二次：点明磁盘上已有内容，改走 edit_file', () => {
    const watch = createWriteFeedbackWatch();
    watch.note(write('src/styles.css', big(9_000)));
    const note = watch.note(write('src/styles.css', big(10_500)));
    expect(note).toContain('path=src/styles.css');
    expect(note).toContain('previous_chars=9000');
    expect(note).toContain('edit_file');
    expect(note).toContain('end:append-chunks');
    // 同路径重写提示每会话只一条，避免长任务里刷屏
    expect(watch.note(write('src/styles.css', big(8_000)))).toBe('');
  });

  it('append 分段是被鼓励的形状：不提醒，但计入重写时的「已有体量」', () => {
    const watch = createWriteFeedbackWatch();
    expect(watch.note(write('src/big.ts', big(7_000), { append: true }))).toBe('');
    expect(watch.note(write('src/big.ts', big(7_000), { append: true }))).toBe('');
    const rewrite = watch.note(write('src/big.ts', big(14_000)));
    // append 之后是首次整写，给的是首次提示（此时确实还没整份重来过）
    expect(rewrite).toContain('kind=first');
  });

  it('append 之后的重写：用累计体量说明白写了多少', () => {
    const watch = createWriteFeedbackWatch();
    watch.note(write('src/big.ts', big(14_000))); // 首次整写
    watch.note(write('src/big.ts', big(2_000), { append: true })); // 续写
    const rewrite = watch.note(write('src/big.ts', big(15_000)));
    expect(rewrite).toContain('kind=rewrite');
    expect(rewrite).toContain('previous_chars=16000');
  });

  it('中等文档重写也提醒（2026-11-26 判例：1.2k–6k 曾因 6k 早退完全静默）', () => {
    const watch = createWriteFeedbackWatch();
    // 首次写入 3000 字符（设计文档典型体量）：低于 6k，首次提示不说（合理）。
    expect(watch.note(write('docs/design.md', big(3_000)))).toBe('');
    // 「简化文档」→ 整篇重写到 2000 字符：文件里已有内容，必须给出事实与可选动作。
    const note = watch.note(write('docs/design.md', big(2_000)));
    expect(note).toContain('kind=rewrite');
    expect(note).toContain('edit_file');
    expect(note).toContain('previous_chars=3000');
    // 缩小型重写额外点明「逐节删除可保住未改动部分原文」。
    expect(note).toContain('shrink=true');
  });

  it('放大型重写不出现 shrink 措辞', () => {
    const watch = createWriteFeedbackWatch();
    watch.note(write('docs/plan.md', big(2_000)));
    const note = watch.note(write('docs/plan.md', big(2_400)));
    expect(note).toContain('kind=rewrite');
    expect(note).not.toContain('shrink=true');
  });

  it('小补丁不计为重写：整写 12k 之后再来 800 字符不算重新生成', () => {
    const watch = createWriteFeedbackWatch();
    watch.note(write('src/app.js', big(12_000)));
    expect(watch.note(write('src/app.js', big(REWRITE_MIN_CHARS - 1)))).toBe('');
  });

  it('失败、非 write_file、缺 path 一律不提醒', () => {
    const watch = createWriteFeedbackWatch();
    expect(watch.note({ ...write('src/a.ts', big(20_000)), success: false })).toBe('');
    expect(watch.note({ toolName: 'edit_file', args: { path: 'a.ts', newString: big(20_000) }, success: true })).toBe('');
    expect(watch.note({ toolName: 'write_file', args: { content: big(20_000) }, success: true })).toBe('');
    expect(watch.note({ toolName: 'write_file', success: true })).toBe('');
  });

  it('含空白的路径不抛错：空白 percent 编码并显式声明，普通路径字节不变', () => {
    const watch = createWriteFeedbackWatch();
    const note = watch.note(write('docs/My Design.md', big(7_000)));
    expect(note).toContain('path=docs/My%20Design.md');
    expect(note).toContain('path_encoding=ws-percent');
    expect(note).not.toContain('My Design'); // 方言值里不留原始空白，一行形状不被用户路径打破
    const rewrite = watch.note(write('docs/My Design.md', big(3_000)));
    expect(rewrite).toContain('path=docs/My%20Design.md');
    expect(rewrite).toContain('path_encoding=ws-percent');
    expect(rewrite).not.toContain('My Design');
    const plain = createWriteFeedbackWatch().note(write('docs/design.md', big(7_000)));
    expect(plain).toContain('path=docs/design.md');
    expect(plain).not.toContain('path_encoding');
  });

  it('MCP 前缀名按基础名识别（mcp__fs__write_file）', () => {
    const watch = createWriteFeedbackWatch();
    const note = watch.note({ toolName: 'mcp__fs__write_file', args: { path: 'a.txt', content: big(8_000) }, success: true });
    expect(note).toContain('chars=8000');
  });

  it('验证脚本过大时给精简提示：绝对阈值 8KB 或逼近主产物体量', () => {
    const watch = createWriteFeedbackWatch();
    const bigVerify = watch.note(write('tests/verify.js', big(8_500)));
    expect(bigVerify).toContain('kind=verify-script');
    expect(bigVerify).toContain('chars=8500');
    expect(bigVerify).toContain('keep-the-verification-script-minimal');
    // 同一路径只提示一次
    expect(watch.note(write('tests/verify.js', big(9_000)))).not.toContain('kind=verify-script');
    // 逼近主产物：主产物 10KB，验证脚本 5KB 也提示
    const watch2 = createWriteFeedbackWatch();
    expect(watch2.note(write('src/game.js', big(10_000)))).toContain('kind=first');
    const ratio = watch2.note(write('tests/check.js', big(5_000)));
    expect(ratio).toContain('kind=verify-script');
    // 小验证脚本（低于 4KB）即使相对占比高也不提示
    const watch3 = createWriteFeedbackWatch();
    watch3.note(write('src/game.js', big(9_000)));
    expect(watch3.note(write('tests/check.js', big(2_000)))).not.toContain('kind=verify-script');
    expect(verificationScriptOversized(8_000, 0)).toBe(true);
    expect(verificationScriptOversized(5_000, 6_000)).toBe(true);
    expect(verificationScriptOversized(2_999, 5_000)).toBe(false);
  });

  it('截断启发式：缺尾的 HTML/JSON/JS 写入给出 truncated 提示，完整内容不提示', () => {
    const watch = createWriteFeedbackWatch();
    const html = watch.note(write('index.html', '<!doctype html><html><body><div>half'));
    expect(html).toContain('kind=truncated');
    expect(html).toContain('signal=html-unclosed');
    expect(html).toContain('append-the-missing-tail');
    const json = watch.note(write('data.json', '{"a":1,"b":'));
    expect(json).toContain('kind=truncated');
    expect(json).toContain('signal=json-invalid');
    const js = watch.note(write('src/app.js', 'function f() { return 1;'));
    expect(js).toContain('signal=unbalanced-brackets');
    // 完整内容不被误报
    expect(watch.note(write('good.html', '<!doctype html><html><body>ok</body></html>'))).toBe('');
    expect(watch.note(write('good.json', '{"a":1}'))).toBe('');
    expect(watch.note(write('good.js', 'export const a = 1;'))).toBe('');
    // append 分段可能是半截正文，不做截断判定
    expect(watch.note(write('part.html', '<div', { append: true }))).toBe('');
  });

  it('不同路径各自给首次提示；reset 清空会话账', () => {
    const watch = createWriteFeedbackWatch();
    expect(watch.note(write('a.js', big(7_000)))).toContain('a.js');
    expect(watch.note(write('b.js', big(7_000)))).toContain('b.js');
    watch.reset();
    expect(watch.note(write('a.js', big(7_000)))).toContain('kind=first');
  });
});


describe('getWriteFeedbackWatch 跨 run 共享账本（2026-11-26 文档修订判例）', () => {
  it('同一路径跨实例记账：生成 run 与修订 run 分开建 watch，重写提示仍触发', () => {
    // 模拟真实时序：生成 run 建实例 A 写入文档；修订 run 建实例 B 整篇重写。
    // 单例让 B 读到 A 的账本——这正是「文档生成→简化」两段分处两个 run 的场景。
    const genRun = getWriteFeedbackWatch();
    genRun.note(write('docs/design.md', big(4_200)));
    const reviseRun = getWriteFeedbackWatch();
    const note = reviseRun.note(write('docs/design.md', big(2_800)));
    expect(note).toContain('kind=rewrite');
    expect(note).toContain('previous_chars=4200');
    expect(note).toContain('shrink=true');
  });

  it('reset() 仍可显式清场（新会话/换工作区）', () => {
    const w = getWriteFeedbackWatch();
    w.note(write('docs/x.md', big(4_000)));
    w.reset();
    expect(w.note(write('docs/x.md', big(4_000)))).toBe(''); // 清场后是首次写入，4k < 6k 静默
    getWriteFeedbackWatch().reset();
  });

  it('edit_file 把验证脚本改到越线也提示 verify-script（复测第 3 轮判例）', () => {
    const watch = createWriteFeedbackWatch();
    const bigVerify = 'x'.repeat(5_000);
    watch.noteModel(write('game/verify.mjs', bigVerify));
    // 多次 edit 增量把脚本推到 8KB 以上。
    const grow = JSON.stringify({ path: 'game/verify.mjs', oldString: 'x', newString: 'x' + 'y'.repeat(3_200) });
    const note = watch.noteModel({ toolName: 'edit_file', args: grow, success: true });
    expect(note?.raw).toContain('kind=verify-script');
    expect(note?.raw).toContain('keep-the-verification-script-minimal');
    // 小幅改动（未再涨 2KB）不重复刷屏。
    const tiny = JSON.stringify({ path: 'game/verify.mjs', oldString: 'x', newString: 'xy' });
    expect(watch.noteModel({ toolName: 'edit_file', args: tiny, success: true })).toBeNull();
    // 继续膨胀到 +2KB 以上再提醒一次（12KB 巨型脚本不会被一次提示放过）。
    const growMore = JSON.stringify({ path: 'game/verify.mjs', oldString: 'y', newString: 'y' + 'z'.repeat(2_100) });
    const again = watch.noteModel({ toolName: 'edit_file', args: growMore, success: true });
    expect(again?.raw).toContain('kind=verify-script');
  });
});