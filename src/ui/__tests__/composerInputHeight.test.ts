// src/ui/__tests__/composerInputHeight.test.ts
// 大量文字不能把输入框无限撑高：首屏/对话 textarea 的 JS 自动增高与 CSS
// max-height 必须同一上限，并允许框内滚动（2026-12-26 用户要求）。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('输入框大量文字高度上限', () => {
  it('main.ts 自动增高使用固定上限常量（不再写死散落数字）', () => {
    expect(main).toContain('const PROMPT_MAX_HEIGHT = 120;');
    expect(main).toContain('const LANDING_PROMPT_MAX_HEIGHT = 160;');
    expect(main).toContain('Math.min(landingPrompt.scrollHeight, LANDING_PROMPT_MAX_HEIGHT)');
    expect(main).toContain('Math.min(promptEl.scrollHeight, PROMPT_MAX_HEIGHT)');
    expect(main).not.toContain('Math.min(landingPrompt.scrollHeight, 200)');
  });

  it('CSS max-height 与 JS 上限对齐，并开启框内滚动', () => {
    expect(styles).toMatch(/#landing-prompt \{[\s\S]{0,700}max-height: 160px;\s*\n\s*overflow-y: auto;/);
    expect(styles).toMatch(/#prompt \{[\s\S]{0,700}max-height: 120px;\s*\n\s*overflow-y: auto;/);
  });
});
