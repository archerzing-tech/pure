// src/ui/__tests__/statsPanelUsage.test.ts
// GUI 统计面板的用量读数（2026-12-03 双视图对照）：与 CLI 同源（同一份引擎
// Completed.payload.usage、同一个 hit/(hit+miss) 口径），且端点不报 usage 时
// 画「—」而不是 0——0 读起来像「这轮没花钱」，实际是「不知道」。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const main = readFileSync(`${import.meta.dir}/../main.ts`, 'utf8');
const html = readFileSync(`${import.meta.dir}/../../../index.html`, 'utf8');

describe('统计面板的用量读数', () => {
  it('输入/输出与缓存命中按 usageKnown 门控：未知画「—」，不拿 0 顶账', () => {
    expect(main).toContain('const usageKnown = stats.usage !== undefined');
    expect(main).toContain("setText('stat-input', usageKnown ? formatTokens(stats.usage?.promptTokens) : '—');");
    expect(main).toContain("setText('stat-output', usageKnown ? formatTokens(stats.usage?.completionTokens) : '—');");
    expect(main).toContain("setText('stat-cache-hit', usageKnown ? formatTokens(hit) : '—');");
  });

  it('命中率仍是 hit/(hit+miss)，miss 缺省时用 prompt−hit 回算（与 CLI 同一口径）', () => {
    expect(main).toContain('const miss = stats.usage?.cacheMissTokens ?? Math.max(0, (stats.usage?.promptTokens ?? 0) - hit);');
    expect(main).toContain('const rate = total > 0 ? Math.round((hit / total) * 100) : null;');
  });

  it('逐回合命中率进面板：骤降行带 ⚠，与导出共用同一份纯函数', () => {
    expect(main).toContain("import { formatCacheDigest, formatTurnUsageLine, summarizeTurnCache } from '../shared/turnCache';");
    expect(main).toContain("setText('stat-cache-turns-summary'");
    expect(main).toContain("setText('stat-cache-turns'");
    expect(main).toContain("`${s.dropped ? '⚠ ' : '  '}#${s.turn}");
  });

  it('两个复制按钮在场且已接线（读数要能粘进验收记录）', () => {
    expect(html).toContain('id="stats-copy-cache-btn"');
    expect(html).toContain('id="stats-copy-turn-btn"');
    expect(main).toContain('initStatsCopyButtons();');
    expect(main).toContain('formatCacheDigest(stats.turnTimings ?? []');
    expect(main).toContain('formatTurnUsageLine(last?.usage, last?.ttftMs)');
  });

  it('导出报告的 usage 字段在未知时也画「—」，不拿 0 顶账', () => {
    expect(main).toContain('const usageKnown = stats.usage !== undefined');
    expect(main).toContain("const tokens = (n: number | undefined): string => (usageKnown ? formatTokens(n) : '—');");
    expect(main).toContain("'## 逐回合缓存'");
  });
});
