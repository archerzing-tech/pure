// src/ui/__tests__/skillActionButtonStyle.test.ts
// 2026-12-26 用户要求：技能更新/安装/删除按钮要跟应用风格一致，并在亮/暗
// 主题下都看得清。此前 HTML 误用了不存在的 .settings-btn，.hub-update-btn
// 也没有任何规则，按钮落回浏览器原生皮。这里锁住接线与主题令牌样式。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const settings = readFileSync(new URL('../settings.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('技能卡片动作按钮样式（亮/暗主题可视）', () => {
  it('不再使用拼错的 settings-btn，更新/删除/安装按钮类名一致', () => {
    expect(settings).not.toContain('settings-btn');
    expect(settings).toContain('class="app-skill-update"');
    expect(settings).toContain('class="app-skill-delete"');
    expect(settings).toContain('class="hub-update-btn"');
    expect(settings).toContain('class="hub-install-btn"');
  });

  it('更新/安装/删除按钮有完整主题令牌样式，不落回浏览器默认按钮', () => {
    expect(styles).toMatch(/\.hub-install-btn,\s*\.hub-update-btn \{[\s\S]{0,800}color: color-mix\(in srgb, var\(--accent\) 78%, var\(--text\)\);[\s\S]{0,400}background: color-mix\(in srgb, var\(--accent\) 10%, var\(--bg-input\)\);/);
    expect(styles).toMatch(/\.hub-install-btn,\s*\.hub-update-btn \{[\s\S]{0,900}border: 1px solid color-mix\(in srgb, var\(--accent\) 45%, var\(--border\)\);/);
    expect(styles).toMatch(/\.app-skill-update,\s*\.app-skill-delete \{[\s\S]{0,600}font-size: var\(--fs-11\);/);
    expect(styles).toMatch(/\.app-skill-update \{[\s\S]{0,260}background: color-mix\(in srgb, var\(--accent\) 10%, var\(--bg-input\)\);/);
    expect(styles).toMatch(/\.app-skill-delete \{[\s\S]{0,260}background: color-mix\(in srgb, var\(--danger\) 8%, var\(--bg-input\)\);/);
    // 禁用态与悬停态都要有反馈，且随主题换色（只用主题令牌，不写死颜色）。
    expect(styles).toMatch(/\.hub-update-btn:disabled \{[\s\S]{0,120}opacity: 0\.55;/);
    expect(styles).toMatch(/\.app-skill-update:disabled,\s*\.app-skill-delete:disabled \{[\s\S]{0,120}opacity: 0\.55;/);
    expect(styles).toContain('color: var(--accent);\n  background: var(--accent-soft);\n  border-color: var(--accent);');
    expect(styles).toContain('color: var(--danger);\n  background: var(--danger-soft);\n  border-color: var(--danger);');
  });

  it('亮/暗主题都定义了按钮用到的令牌', () => {
    const root = styles.slice(styles.indexOf(':root {'), styles.indexOf('[data-theme="dark"] {'));
    const dark = styles.slice(styles.indexOf('[data-theme="dark"] {'));
    for (const token of ['--accent', '--accent-soft', '--text', '--bg-input', '--border', '--danger', '--danger-soft']) {
      expect(root).toContain(`${token}:`);
      expect(dark).toContain(`${token}:`);
    }
  });
});
