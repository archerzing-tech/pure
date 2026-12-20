// src/__tests__/appSkillLoader.test.ts
// CLI 技能装载器扫描 ~/.pure/skills/<name>/SKILL.md：点开头目录（备份/临时/
// 元数据）不参与索引，避免同名备份技能重复进 system prompt（2026-12-19 会话：
// .backup-reverse-engineer-anything-* 与正式技能同名重复注入）。

import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

describe('loadAppSkills hidden skill directories', () => {
  it('skips dot-prefixed backup directories but keeps the real skill', async () => {
    const base = mkdtempSync(join(os.tmpdir(), 'pure-skills-hidden-'));
    const prev = process.env.PURE_SKILLS_DIR;
    process.env.PURE_SKILLS_DIR = base;
    try {
      const visible = join(base, 'skills', 'visible-skill');
      const hidden = join(base, 'skills', '.backup-visible-skill-20261101-102800');
      mkdirSync(visible, { recursive: true });
      mkdirSync(hidden, { recursive: true });
      writeFileSync(
        join(visible, 'SKILL.md'),
        '---\nname: visible-skill\ndescription: Real skill\n---\nUse the real skill.\n',
      );
      writeFileSync(
        join(hidden, 'SKILL.md'),
        '---\nname: backup-visible-skill\ndescription: Backup copy\n---\nOld backup copy.\n',
      );

      const { loadAppSkills } = await import('../cliRepl');
      const skills = loadAppSkills();
      expect(skills.some((s) => s.name === 'visible-skill')).toBe(true);
      expect(skills.some((s) => s.name === 'backup-visible-skill')).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.PURE_SKILLS_DIR;
      else process.env.PURE_SKILLS_DIR = prev;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
