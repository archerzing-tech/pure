// src/shared/__tests__/writeTruncation.test.ts
// 截断启发式：只在确定性的缺尾形状上报，正常文件不误报。

import { describe, expect, it } from 'bun:test';
import { detectTruncatedWrite, judgeWriteOutputBudget, WRITE_OUTPUT_BUDGET_SHARE } from '../writeTruncation';

describe('detectTruncatedWrite', () => {
  it('HTML 完整文档/脚本/样式闭合时不报，缺闭合时分别报', () => {
    expect(detectTruncatedWrite('index.html', '<!doctype html><html><body><script>1</script><style>.a{}</style></body></html>')).toBeNull();
    expect(detectTruncatedWrite('index.html', '<!doctype html><html><body><div>hi')).toEqual({ signal: 'html-unclosed' });
    expect(detectTruncatedWrite('index.html', '<html><body><script>console.log(1)')).toEqual({ signal: 'html-unclosed' });
    expect(detectTruncatedWrite('index.html', '<div><script>const a = 1')).toEqual({ signal: 'html-unclosed-script' });
    expect(detectTruncatedWrite('index.html', '<div><style>.a{color:red')).toEqual({ signal: 'html-unclosed-style' });
    // fragment 没有 html/body 不算文档缺尾
    expect(detectTruncatedWrite('partial.html', '<div>hi</div>')).toBeNull();
  });

  it('JSON 解析失败报 json-invalid，合法 JSON 与空文件不报', () => {
    expect(detectTruncatedWrite('data.json', '{"a":1}')).toBeNull();
    expect(detectTruncatedWrite('data.json', '   ')).toBeNull();
    expect(detectTruncatedWrite('data.json', '{"a":1,"b":')).toEqual({ signal: 'json-invalid' });
  });

  it('JS/TS 正常代码（含字符串、注释、正则、模板插值）不误报', () => {
    const code = [
      "const re = /[{}]/g;",
      'const s = "brace { in string";',
      "// comment with { and (`",
      "/* block } comment */",
      'const t = `hello ${name} and ${ { a: 1 }.a }`;',
      'function f(x) { return x / 2; }',
      'export default f;',
    ].join('\n');
    expect(detectTruncatedWrite('src/app.js', code)).toBeNull();
    expect(detectTruncatedWrite('src/app.tsx', 'const el = <div>{items.map((x) => <span>{x}</span>)}</div>;')).toBeNull();
  });

  it('JS/TS 缺尾：括号未配平、字符串/注释/模板未闭合、末尾悬空运算符', () => {
    expect(detectTruncatedWrite('src/app.js', 'function f() { if (x) { return 1; }')).toEqual({ signal: 'unbalanced-brackets' });
    expect(detectTruncatedWrite('src/app.js', 'const s = "unfinished')).toEqual({ signal: 'unterminated-string' });
    expect(detectTruncatedWrite('src/app.ts', 'const t = `hello ${name')).toEqual({ signal: 'unterminated-string' });
    expect(detectTruncatedWrite('src/app.ts', '/* unfinished comment')).toEqual({ signal: 'unterminated-comment' });
    expect(detectTruncatedWrite('src/app.ts', 'const total = a + b *')).toEqual({ signal: 'dangling-operator' });
    expect(detectTruncatedWrite('src/app.ts', 'const link = a =>')).toEqual({ signal: 'dangling-operator' });
  });

  it('非代码/标记扩展名一律不报', () => {
    expect(detectTruncatedWrite('README.md', '# hi {\n')).toBeNull();
    expect(detectTruncatedWrite('notes.txt', '("unclosed')).toBeNull();
  });
});

describe('judgeWriteOutputBudget', () => {
  it('非写工具、无输出上限或体量在安全份额内放行', () => {
    const smallWrite = JSON.stringify({ path: 'a.html', content: 'hello world' });
    expect(judgeWriteOutputBudget('write_file', smallWrite, 32_768).refuse).toBe(false);
    expect(judgeWriteOutputBudget('write_file', smallWrite, undefined).refuse).toBe(false);
    expect(judgeWriteOutputBudget('read_file', JSON.stringify({ path: 'a.html', content: 'x'.repeat(50_000) }), 8_192).refuse).toBe(false);
    // 阈值边界：刚好等于上限份额内不拒。
    const limit = Math.floor(8_192 * WRITE_OUTPUT_BUDGET_SHARE);
    expect(limit).toBeGreaterThan(0);
    expect(judgeWriteOutputBudget('write_file', JSON.stringify({ path: 'a.js', content: 'a'.repeat(600) }), 8_192).refuse).toBe(false);
  });

  it('大中文写入在 8192 输出上限下被拒并给出 append 分段方案，在 32768 下放行', () => {
    const raw = JSON.stringify({ path: 'game/index.html', content: '中'.repeat(10_000) });
    const low = judgeWriteOutputBudget('write_file', raw, 8_192);
    expect(low.refuse).toBe(true);
    expect(low.message).toContain('append:true');
    expect(low.message).toContain('8192');
    expect(judgeWriteOutputBudget('write_file', raw, 32_768).refuse).toBe(false);
    // edit_file 同样受管（整段替换也会在生成时被截断）。
    expect(judgeWriteOutputBudget('edit_file', JSON.stringify({ path: 'a.js', oldString: 'a', newString: '中'.repeat(10_000) }), 8_192).refuse).toBe(true);
  });
});
