// src/shared/__tests__/writeTruncation.test.ts
// 截断启发式：只在确定性的缺尾形状上报，正常文件不误报。

import { describe, expect, it } from 'bun:test';
import { detectTruncatedWrite, writeFileOutputLimit, writeFileOutputLimitDescription, WRITE_OUTPUT_BUDGET_SHARE } from '../writeTruncation';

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

describe('writeFileOutputLimit（生成前动态输出预算）', () => {
  it('无输出预算返回 null；预算越小上限越保守，且中文上限低于英文/代码', () => {
    expect(writeFileOutputLimit(undefined)).toBeNull();
    expect(writeFileOutputLimit(0)).toBeNull();
    expect(writeFileOutputLimit(-1)).toBeNull();
    const low = writeFileOutputLimit(8_192)!;
    const high = writeFileOutputLimit(32_768)!;
    expect(low.limitChars).toBe(Math.floor(Math.floor(8_192 * WRITE_OUTPUT_BUDGET_SHARE) * 3));
    expect(low.cjkChars).toBe(Math.floor(8_192 * WRITE_OUTPUT_BUDGET_SHARE));
    expect(high.limitChars).toBeGreaterThan(low.limitChars);
    expect(low.cjkChars).toBeLessThan(low.limitChars);
  });

  it('描述替换只改字符上限，保留其余写入纪律措辞', () => {
    const base = 'Size discipline: split only past (~24,000 characters) — the default is one write per file.';
    const low = writeFileOutputLimitDescription(base, 8_192);
    expect(low).not.toContain('~24,000 characters');
    expect(low).toContain('~14,745 characters of English/code (~4,915 CJK characters)');
    expect(low).toContain('the default is one write per file');
    // 未给预算或没有静态锚点时原样返回。
    expect(writeFileOutputLimitDescription(base, undefined)).toBe(base);
    expect(writeFileOutputLimitDescription('custom description', 8_192)).toBe('custom description');
  });
});
