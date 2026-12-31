// src/ui/__tests__/statsPanelUsage.test.ts
// GUI 统计面板的用量读数（2026-12-03 双视图对照）：与 CLI 同源（同一份引擎
// Completed.payload.usage、同一个 hit/(hit+miss) 口径），且端点不报 usage 时
// 画「—」而不是 0——0 读起来像「这轮没花钱」，实际是「不知道」。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const main = readFileSync(`${import.meta.dir}/../main.ts`, 'utf8');
const html = readFileSync(`${import.meta.dir}/../../../index.html`, 'utf8');
const chat = readFileSync(`${import.meta.dir}/../chat.ts`, 'utf8');
const sidebar = readFileSync(`${import.meta.dir}/../sessionSidebar.ts`, 'utf8');
const store = readFileSync(`${import.meta.dir}/../store.ts`, 'utf8');
const i18n = readFileSync(`${import.meta.dir}/../../shared/i18n.ts`, 'utf8');

describe('统计面板的用量读数', () => {
  it('输入/输出与缓存命中按 usageKnown 门控：未知画「—」，不拿 0 顶账', () => {
    expect(main).toContain('const usageKnown = usage !== undefined');
    expect(main).toContain("setText('stat-input', usageKnown ? formatTokens(usage?.promptTokens) : '—');");
    expect(main).toContain("setText('stat-output', usageKnown ? formatTokens(usage?.completionTokens) : '—');");
    expect(main).toContain("setText('stat-cache-hit', usageKnown ? formatTokens(hit) : '—');");
  });

  it('命中率仍是 hit/(hit+miss)，miss 缺省时用 prompt−hit 回算（与 CLI 同一口径）', () => {
    expect(main).toContain('const miss = usage?.cacheMissTokens ?? Math.max(0, (usage?.promptTokens ?? 0) - hit);');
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
    expect(main).toContain('formatCacheDigest(timings, {');
    expect(main).toContain('formatTurnUsageLine(last?.usage, last?.ttftMs)');
  });

  it('导出报告的 usage 字段在未知时也画「—」，不拿 0 顶账', () => {
    expect(main).toContain('const usageKnown = usage !== undefined');
    expect(main).toContain("const tokens = (n: number | undefined): string => (usageKnown ? formatTokens(n) : '—');");
    expect(main).toContain("'## 逐回合缓存'");
  });

  it('面板、导出与左栏都按真实总消耗读（usage + auxUsage 分账合并）', () => {
    expect(main).toContain('const usage = totalSessionUsage(stats.usage, stats.auxUsage);');
    expect(main).toContain('const cost = estimateCostUsd(usage, provider);');
    expect(sidebar).toContain('const usage = stats ? totalSessionUsage(stats.usage, stats.auxUsage) : undefined;');
    expect(sidebar).toContain('estimateCostUsd(usage, stats?.provider');
  });

  it('升级标记丢弃的 chat 回复也把这次模型调用的 usage 并入总账', () => {
    const idx = chat.indexOf('if (completedEscalation) {');
    expect(idx).toBeGreaterThan(-1);
    const block = chat.slice(idx, idx + 900);
    expect(block).toContain('this.recordEngineRun(event.payload.turnCount, event.payload.usage);');
  });
});

describe('轮次一栏跟着会话走（2026-12 跨天累计判例）', () => {
  it('面板读累计字段，文案改成会话累计而非本次运行', () => {
    expect(main).toContain("setText('stat-turns', String(stats.totalTurns ?? stats.turns ?? 0));");
    expect(i18n).toContain("'stats.turns.subtitle': '本会话累计与模型的交互次数'");
    expect(html).toContain('本会话累计与模型的交互次数');
  });

  it('每次 run 收口累加到会话，峰值口径仍保留', () => {
    expect(chat).toContain('this.recordEngineRun(event.payload.turnCount);');
    // 交付门禁内部的修复轮 / 收尾轮也是引擎 run，不能只挂主回合。
    expect(chat).toContain('this.recordEngineRun(fixEvent.payload.turnCount, fixEvent.payload.usage);');
    expect(chat).toContain('this.recordEngineRun(closingEvent.payload.turnCount, closingEvent.payload.usage);');
    expect(chat).toContain('addRunTurns(this.sessionStats, next);');
    expect(store).toContain('stats.totalTurns = seed + delta;');
    expect(store).toContain(': turns;'); // 旧档播种：峰值不丢
  });

  it('会话从历史唤起时先等磁盘统计落地，再落新账', () => {
    expect(chat).toContain('await this.statsReady;');
    expect(chat).toContain('this.syncSessionStats(id);');
    expect(chat).toContain('this.syncSessionStats(saved.sessionId);');
    expect(store).toContain('if ((statsWriteSeq.get(sessionId) ?? 0) !== seqBefore) return;');
  });
});

describe('压缩成本与收益同屏（P0-2）', () => {
  it('面板展示净省/驱逐与摘要调用账，旧档缺字段隐藏而不是写 0', () => {
    expect(html).toContain('id="stat-compaction-detail"');
    expect(main).toContain('stats.compactionSavedTokens');
    expect(main).toContain('stats.auxCalls?.compaction');
    expect(main).toContain('stats.auxUsage?.compaction');
    expect(main).toContain('compactionDetail.hidden = parts.length === 0;');
    expect(i18n).toContain("'stats.compaction.saved': '净省'");
    expect(i18n).toContain("'stats.compaction.saved': 'saved'");
    expect(i18n).toContain("'stats.compaction.usageMissing': '用量未报'");
    expect(i18n).toContain("'stats.compaction.usageMissing': 'usage not reported'");
  });

  it('GUI 压缩摘要接线：L2 回调与编码器 onAuxUsage 都落 compaction 账', () => {
    expect(chat).toContain("onSummaryUsage: (usage) => this.recordAuxUsage('compaction', usage)");
    expect(chat).toContain("onAuxUsage: (kind, usage) => this.recordAuxUsage(kind, usage)");
    expect(chat).toContain("private recordAuxUsage(kind: 'reflect' | 'sideAnswer' | 'compaction'");
    expect(chat).toContain('this.sessionStats.compactionSavedTokens');
    expect(chat).toContain('this.sessionStats.compactionEvictedMessages');
  });
});
