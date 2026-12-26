// src/ui/__tests__/appSkillUpdateToast.test.ts
// 2026-12-26 审计 P3：旧版 write_app_skill 只回字符串 path，updateAppSkill 却拿
// 它拼「— → —」的版本对比 toast，像是改了但两个 hash 都不明。按已写入如实提示。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const settings = readFileSync(new URL('../settings.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const i18n = readFileSync(new URL('../../shared/i18n.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('updateAppSkill 字符串返回值 toast（P3）', () => {
  it('字符串返回值走无版本对比文案，不再伪造 — → —', () => {
    expect(settings).toContain("this.toast(t('skills.updatedLegacyToast').replace('{s}', name));");
    expect(settings).not.toContain("replace('{old}', '—').replace('{new}', '—')");
    expect(i18n).toContain("'skills.updatedLegacyToast': '已更新技能 {s}'");
    expect(i18n).toContain("'skills.updatedLegacyToast': 'Updated skill {s}'");
  });
});
