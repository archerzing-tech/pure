import { describe, expect, it } from 'bun:test';
import { platformShortcutText } from '../i18n';

// 2026-12-07 多平台审计：提示语写死 ⌘，Windows 上按提示的键什么都不会发生。
describe('platformShortcutText', () => {
  it('rewrites ⌘ to Ctrl+ on Windows labels', () => {
    expect(platformShortcutText('新建对话 (⌘N)', 'win32')).toBe('新建对话 (Ctrl+N)');
    expect(platformShortcutText('Settings (⌘,)', 'windows x86_64')).toBe('Settings (Ctrl+,)');
  });

  it('keeps ⌘ on macOS and Linux', () => {
    expect(platformShortcutText('新建对话 (⌘N)', 'darwin')).toBe('新建对话 (⌘N)');
    expect(platformShortcutText('新建对话 (⌘N)', 'macOS 15.4 (arm64)')).toBe('新建对话 (⌘N)');
    expect(platformShortcutText('新建对话 (⌘N)', 'Linux 6.8 arm64')).toBe('新建对话 (⌘N)');
  });

  it('leaves text without shortcuts untouched', () => {
    expect(platformShortcutText('设置', 'win32')).toBe('设置');
  });
});
