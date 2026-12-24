// src/shared/__tests__/sessionNarrative.test.ts
// 统计面板「本会话小结」的口径：命令按时间对半切、失败率方向、样本不足不下结论。
// 与仪表盘的窗口摘要同一条纪律，所以断言也只看结论词与要点内容。

import { describe, it, expect } from 'bun:test';
import {
  buildSessionNarrative,
  splitSessionHalves,
  MIN_COMMANDS_FOR_SESSION_VERDICT,
} from '../sessionNarrative';

function commands(successes: boolean[]) {
  return successes.map((success, index) => ({ ts: 1_000 + index, success }));
}

const base = { fileWrites: 0, fileReads: 0, reuseHits: 0, subagentReuseHits: 0 };

describe('splitSessionHalves', () => {
  it('按时间对半切，后半段是最近的命令', () => {
    const { earlier, later } = splitSessionHalves([1, 2, 3, 4, 5]);
    expect(earlier).toEqual([1, 2]);
    expect(later).toEqual([3, 4, 5]);
  });
});

describe('buildSessionNarrative', () => {
  it('完全没动过工具时不说顺不顺', () => {
    const narrative = buildSessionNarrative({ commands: [], ...base });
    expect(narrative.tone).toBe('empty');
    expect(narrative.headline).toContain('还没有动过工具');
    expect(narrative.bullets).toHaveLength(1);
  });

  it('后半段失败变少时说更好，并给出前后失败率', () => {
    const narrative = buildSessionNarrative({
      commands: commands([false, false, false, true, true, true]),
      ...base,
    });
    expect(narrative.tone).toBe('better');
    expect(narrative.verdict).toBe('后半段更好');
    expect(narrative.bullets.join('\n')).toContain('前半段 100% → 后半段 0%');
  });

  it('后半段错误变多时说的也是变差', () => {
    const narrative = buildSessionNarrative({
      commands: commands([true, true, true, false, false, false]),
      ...base,
    });
    expect(narrative.tone).toBe('worse');
    expect(narrative.verdict).toBe('后半段更差');
  });

  it('两段都在小幅失败时按持平处理，不把噪声当走势', () => {
    // 前半 2/3 失败（66.7%），后半 2/3 失败（66.7%）——差 0 个百分点。
    const narrative = buildSessionNarrative({
      commands: commands([true, false, false, true, false, false]),
      ...base,
    });
    expect(narrative.tone).toBe('flat');
    expect(narrative.bullets.join('\n')).toContain('前后都是');
  });

  it('命令太少时不下结论，也不拿一条命令去算百分比', () => {
    const narrative = buildSessionNarrative({ commands: commands([true, false]), ...base });
    expect(narrative.tone).toBe('insufficient');
    const text = narrative.bullets.join('\n');
    expect(text).toContain(`前后各 ${MIN_COMMANDS_FOR_SESSION_VERDICT} 条命令`);
    // 样本不足时报原始计数（1/2 条失败），而不是「0% → 100%」这种伪对照。
    expect(text).toContain('1/2 条命令失败');
    expect(text).not.toContain('→');
  });

  it('复用命中、改动文件、压缩次数各补一条要点', () => {
    const narrative = buildSessionNarrative({
      commands: commands([true, true, true, true, true, true]),
      fileWrites: 4,
      fileReads: 9,
      reuseHits: 3,
      subagentReuseHits: 2,
      compactions: 1,
    });
    expect(narrative.headline).toContain('6 条命令');
    const text = narrative.bullets.join('\n');
    expect(text).toContain('复用命中 5 次（主线 3 · 子 agent 2）');
    expect(text).toContain('改动了 4 个文件');
    expect(text).toContain('上下文被压缩 1 次');
  });

  it('有 usage 时报 prompt 总量、缓存命中与单轮均摊', () => {
    const narrative = buildSessionNarrative({
      commands: commands([true, true, true, true, true, true]),
      ...base,
      usage: { promptTokens: 1_000_000, cacheHitTokens: 250_000, completionTokens: 3_000 },
      turns: 20,
    });
    const text = narrative.bullets.join('\n');
    expect(text).toContain('prompt 1,000,000 tokens');
    expect(text).toContain('缓存命中 25%');
    expect(text).toContain('单轮均摊 50,000 tokens');
    // 命中率不低时不告警。
    expect(text).not.toContain('缓存命中偏低');
  });

  it('高 prompt 量且缓存命中低于 10% 时给告警', () => {
    // 2026-12-24 复测会话形态：1,179 万 prompt、1.3% 命中。
    const narrative = buildSessionNarrative({
      commands: commands([true, true, true, true, true, true]),
      ...base,
      usage: { promptTokens: 11_788_210, cacheHitTokens: 154_944 },
      turns: 170,
    });
    const text = narrative.bullets.join('\n');
    expect(text).toContain('缓存命中 1.3%');
    expect(text).toContain('缓存命中偏低');
  });

  it('供应商没报缓存分账时不编命中率，也不告警', () => {
    const narrative = buildSessionNarrative({
      commands: commands([true, true, true, true, true, true]),
      ...base,
      usage: { promptTokens: 500_000 },
      turns: 10,
    });
    const text = narrative.bullets.join('\n');
    expect(text).toContain('prompt 500,000 tokens');
    expect(text).toContain('缓存命中 —');
    expect(text).not.toContain('缓存命中偏低');
  });
});
