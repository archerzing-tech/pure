// src/tools/impl/__tests__/webSearch.test.ts
// 编排层契约测试（runWebSearch）：单源编排的层次序、缓存短路、冷却语义
// （含换路重试的 ignoreCooldown）、全失败/空结果两文案、CJK 相关性门。
// 后端解析器的网络形状在 searchParser.test.ts；这里全部用假 fetchPage。

import { describe, expect, it, beforeEach } from 'bun:test';
import {
  runWebSearch,
  quota,
  resetSearchCookieJar,
  resultsRelevant,
  resetSearchBackendHealth,
  backendHealthSnapshot,
  backendHealthScore,
  BACKEND_HEALTH_CACHE_KEY,
  BACKEND_HEALTH_TTL_MS,
  type PageFetchResult,
  type SearchNetDeps,
  type BackendHealthRecord,
} from '../webSearch';

const ok = (body: string, contentType = 'application/json'): PageFetchResult => ({
  status: 200,
  finalUrl: 'https://backend.example/',
  contentType,
  setCookie: null,
  body: new TextEncoder().encode(body),
});

const serperHit = JSON.stringify({
  organic: [{ title: 'Rust language', link: 'https://rust-lang.org/', snippet: 'systems language' }],
});

/** 只会应答 serper 的假网：URL 含 serper.dev 返回命中，其余全空对象。 */
function serperOnlyNet(calls: string[]): SearchNetDeps {
  return {
    fetchPage: async (url) => {
      calls.push(url);
      return url.includes('serper.dev') ? ok(serperHit) : ok('{}');
    },
    env: (key) => (key === 'SERPER_API_KEY' ? 'test-key' : ''),
  };
}

function keylessNet(calls: string[], respond: (url: string) => PageFetchResult): SearchNetDeps {
  return {
    fetchPage: async (url) => {
      calls.push(url);
      return respond(url);
    },
    env: () => '',
  };
}

beforeEach(() => {
  quota.clear();
  resetSearchCookieJar();
  resetSearchBackendHealth();
});

describe('runWebSearch 编排契约', () => {
  it('缓存命中直接短路，零网络调用', async () => {
    const calls: string[] = [];
    const outcome = await runWebSearch('rust async', 10, {
      ...serperOnlyNet(calls),
      cacheGet: () => '早前的搜索结果',
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.output).toBe('[cached] 早前的搜索结果');
    expect(calls).toEqual([]);
  });

  it('API 后端命中即返回，不再打结构化/HTML 扇出', async () => {
    const calls: string[] = [];
    const outcome = await runWebSearch('rust async', 10, serperOnlyNet(calls));
    expect(outcome.ok).toBe(true);
    expect(calls.filter((u) => u.includes('serper.dev'))).toHaveLength(1);
    // 结构化层（RSS/JSON API）与 HTML 引擎一个都不该被打。
    expect(calls.every((u) => u.includes('serper.dev'))).toBe(true);
    expect(outcome.output).toContain('https://rust-lang.org/');
  });

  it('全后端网络级失败 → ok:false 文案（GUI 换路重试依赖它上抛）', async () => {
    const outcome = await runWebSearch('rust async', 10, {
      fetchPage: async () => {
        throw new Error('unable to connect');
      },
      env: () => '',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toContain('Web search failed on all backends');
    expect(outcome.output).toContain('unable to connect');
    expect(outcome.output.length).toBeLessThanOrEqual(300);
  });

  it('后端应答但无命中 → ok:true 空结果文案（不触发换路）', async () => {
    const outcome = await runWebSearch('rust async', 10, keylessNet([], () => ok('<html></html>', 'text/html')));
    expect(outcome.ok).toBe(true);
    expect(outcome.output).toContain('No results found for');
    expect(outcome.output.length).toBeLessThanOrEqual(300);
    expect(outcome.output).not.toContain('DuckDuckGo Instant');
  });

  it('冷却默认生效：进过冷却的后端下一轮直接跳过', async () => {
    const first: string[] = [];
    await runWebSearch('rust async', 10, keylessNet(first, () => {
      throw new Error('unable to connect');
    }));
    expect(first.length).toBeGreaterThan(0);
    const second: string[] = [];
    await runWebSearch('rust async', 10, keylessNet(second, () => ok('<html></html>', 'text/html')));
    expect(second).toEqual([]); // 全部处于 30s 冷却，零调用
  });

  it('ignoreCooldown（换路重试轮）跳过冷却重新打后端', async () => {
    const first: string[] = [];
    await runWebSearch('rust async', 10, keylessNet(first, () => {
      throw new Error('unable to connect');
    }));
    const retried: string[] = [];
    const outcome = await runWebSearch('rust async', 10, keylessNet(retried, () => ok('<html></html>', 'text/html')), { ignoreCooldown: true });
    expect(retried.length).toBeGreaterThan(0);
    expect(outcome.ok).toBe(true);
  });

  it('CJK 相关性门：应答与查询无重叠 bigram → 结果被拒，降级后续层', async () => {
    // 查询含 ≥2 个显著 CJK bigram；serper 返回纯英文无关结果 → 门拒收，
    // 编排继续往下（这里后续层全空 → 空结果文案带 irrelevant 计数语义）。
    const calls: string[] = [];
    const unrelated = JSON.stringify({
      organic: [{ title: 'Angular framework', link: 'https://angular.dev/', snippet: 'web framework' }],
    });
    const outcome = await runWebSearch('重庆到成都的高铁时刻表', 10, {
      fetchPage: async (url) => {
        calls.push(url);
        return url.includes('serper.dev') ? ok(unrelated) : ok('<html></html>', 'text/html');
      },
      env: (key) => (key === 'SERPER_API_KEY' ? 'test-key' : ''),
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.output).not.toContain('angular.dev');
    // 被拒后编排没有提前收尾：HTML/结构化扇出仍被尝试过。
    expect(calls.some((u) => !u.includes('serper.dev'))).toBe(true);
  });

  it('成功结果写缓存（cacheSet 收到编排输出）', async () => {
    let stored: { key: string; value: string; ttlMs: number } | null = null;
    await runWebSearch('rust async', 10, {
      ...serperOnlyNet([]),
      cacheGet: () => undefined,
      cacheSet: (key, value, ttlMs) => {
        stored = { key, value, ttlMs };
      },
    });
    expect(stored).not.toBeNull();
    expect(stored!.value).toContain('https://rust-lang.org/');
    expect(stored!.ttlMs).toBe(15 * 60 * 1000);
  });

  it('后端健康度跨进程保留：冷却与统计写入共享缓存，重启后仍跳过冷却后端', async () => {
    const store = new Map<string, string>();
    const ttlByKey = new Map<string, number>();
    const cacheDeps = {
      cacheGet: (key: string) => store.get(key),
      cacheSet: (key: string, value: string, ttlMs: number) => {
        store.set(key, value);
        ttlByKey.set(key, ttlMs);
      },
    };
    const firstCalls: string[] = [];
    await runWebSearch('rust async', 10, {
      ...keylessNet(firstCalls, () => {
        throw new Error('unable to connect');
      }),
      ...cacheDeps,
    });
    expect(firstCalls.length).toBeGreaterThan(0);
    expect(store.has(BACKEND_HEALTH_CACHE_KEY)).toBe(true);
    expect(ttlByKey.get(BACKEND_HEALTH_CACHE_KEY)).toBe(BACKEND_HEALTH_TTL_MS);
    const saved = JSON.parse(store.get(BACKEND_HEALTH_CACHE_KEY)!) as Record<string, BackendHealthRecord>;
    expect(saved['DuckDuckGo']?.fail).toBeGreaterThanOrEqual(1);
    expect(saved['DuckDuckGo']?.blockedUntil).toBeGreaterThan(Date.now());
    expect(saved['DuckDuckGo']?.lastError).toContain('unable to connect');

    // 模拟进程重启：清空内存配额与健康表，仅保留共享缓存。
    quota.clear();
    resetSearchBackendHealth();
    const secondCalls: string[] = [];
    const outcome = await runWebSearch('rust async', 10, {
      ...keylessNet(secondCalls, () => ok('<html></html>', 'text/html')),
      ...cacheDeps,
    });
    expect(secondCalls).toEqual([]);
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toContain('Web search failed on all backends');
  });

  it('成功应答记录 ok 与延迟统计，并在失败文案里附带后端健康摘要', async () => {
    const store = new Map<string, string>();
    const outcome = await runWebSearch('rust async', 10, {
      ...serperOnlyNet([]),
      cacheGet: (key) => store.get(key),
      cacheSet: (key, value) => store.set(key, value),
    });
    expect(outcome.ok).toBe(true);
    const health = backendHealthSnapshot();
    expect(health.serper?.ok).toBe(1);
    expect(health.serper?.fail).toBe(0);
    expect(health.serper?.samples).toBe(1);
    expect(health.serper?.lastOkAt).toBeGreaterThan(0);
    const saved = JSON.parse(store.get(BACKEND_HEALTH_CACHE_KEY)!) as Record<string, BackendHealthRecord>;
    expect(saved.serper?.ok).toBe(1);

    // 全失败文案带上健康摘要，便于判断「今天搜索为什么慢/失败」。
    resetSearchBackendHealth();
    const failOutcome = await runWebSearch('rust async', 10, {
      fetchPage: async () => {
        throw new Error('boom');
      },
      env: () => '',
    });
    expect(failOutcome.ok).toBe(false);
    expect(failOutcome.output).toContain('Recent backend health:');
    expect(failOutcome.output).toContain('fail=1');
  });

  it('按持久健康度排序：稳定且快的后端优先，失败多的后端后置', () => {
    const now = Date.now();
    const good: BackendHealthRecord = {
      ok: 8, fail: 0, empty: 0, samples: 8, totalLatencyMs: 800,
      lastLatencyMs: 100, lastOkAt: now, lastFailAt: 0, lastError: '', blockedUntil: 0, updatedAt: now,
    };
    const bad: BackendHealthRecord = {
      ok: 0, fail: 6, empty: 0, samples: 0, totalLatencyMs: 0,
      lastLatencyMs: 8000, lastOkAt: 0, lastFailAt: now, lastError: 'timeout', blockedUntil: 0, updatedAt: now,
    };
    const neutral: BackendHealthRecord = {
      ok: 0, fail: 0, empty: 0, samples: 0, totalLatencyMs: 0,
      lastLatencyMs: 0, lastOkAt: 0, lastFailAt: 0, lastError: '', blockedUntil: 0, updatedAt: 0,
    };
    expect(backendHealthScore(good)).toBeGreaterThan(backendHealthScore(neutral));
    expect(backendHealthScore(bad)).toBeLessThan(backendHealthScore(neutral));
    expect(backendHealthScore(good)).toBeGreaterThan(backendHealthScore({ ...good, totalLatencyMs: 80_000 }));

    // 通过缓存恢复健康表后，Jina 顺序应把健康后端排前（Bing 失败多、DDG 稳定）。
    const now2 = Date.now();
    const blockedUntil = now2 + 600_000;
    const blockedRecord = { ...neutral, blockedUntil, updatedAt: now2 };
    const health = {
      'DuckDuckGo Instant': blockedRecord,
      Wikipedia: blockedRecord,
      'Google News RSS': blockedRecord,
      DuckDuckGo: blockedRecord,
      Bing: blockedRecord,
      Brave: blockedRecord,
      Mojeek: blockedRecord,
      'Bing via Jina': bad,
      'DDG via Jina': good,
    };
    const store = new Map<string, string>([[BACKEND_HEALTH_CACHE_KEY, JSON.stringify(health)]]);
    const calls: string[] = [];
    quota.clear();
    resetSearchBackendHealth();
    return (async () => {
      await runWebSearch('rust async', 10, {
        fetchPage: async (url) => {
          calls.push(url);
          throw new Error('jina down');
        },
        env: () => '',
        cacheGet: (key) => store.get(key),
        cacheSet: (key, value) => store.set(key, value),
      });
      const jinaCalls = calls.filter((u) => u.includes('r.jina.ai'));
      expect(jinaCalls).toHaveLength(3);
      expect(jinaCalls[0]).toContain('html.duckduckgo.com');
      expect(jinaCalls[1]).toContain('google.com');
      expect(jinaCalls[2]).toContain('bing.com');
    })();
  });
});

describe('resultsRelevant 纯函数判例（原 Rust relevance_gate 行为锁随收敛刀搬 TS）', () => {
  // 2026-11-03 真机案例 session_1793706272041_1：cn.bing.com 用天眼查
  // 企业/税号页回答「西安未来7天天气预报」。查询的显著 bigram
  // 西安/安未/天天/天气/气预/预报 在垃圾集 0 覆盖 → 拒收，竞速滚动到
  // 下一个后端，而不是把诱发反复搜索的垃圾递给模型。
  const garbage = [
    {
      title: '南方电网公司企业信息免费查询平台_年报/公示信息查询 - 天眼查',
      snippet: '南方电网公司 热门公司有哪些？天眼查热门公司频道为您提供南方电网公司企业查询、公司查询、工商信息查询',
      url: 'https://www.tianyancha.com/8509c0',
    },
    {
      title: '至本医疗科技（上海）有限公司税号查询_纳税人识别号',
      snippet: '至本医疗科技 (上海) 有限公司，成立于2016年，位于上海市',
      url: 'https://tax.tianyancha.com/3052820770',
    },
  ];

  it('0 覆盖的垃圾集被拒收', () => {
    expect(resultsRelevant('西安未来7天天气预报', garbage)).toBe(false);
  });

  it('覆盖 ≥2 个显著 bigram 的真实结果被接受', () => {
    const real = [{
      title: '西安天气预报7天查询',
      snippet: '西安未来7天天气预报，今日多云，气温 8~14°C',
      url: 'https://www.weather.com.cn/xian7d',
    }];
    expect(resultsRelevant('西安未来7天天气预报', real)).toBe(true);
  });

  it('显著 bigram <2 的查询恒接受（无法判断）', () => {
    expect(resultsRelevant('的了吗', garbage)).toBe(true);
  });

  it('非 CJK 查询恒接受', () => {
    expect(resultsRelevant('rust async runtime', garbage)).toBe(true);
  });

  it('回归：西安天气查询不因「西安 + 实时路况」覆盖 2/6 被放行', () => {
    const weatherGarbage = [
      { title: '西安旅游攻略', snippet: '西安必去景点', url: 'https://x.example/1' },
      { title: '百度地图', snippet: '西安实时路况查询', url: 'https://map.baidu.com/2' },
      { title: '长安百科', snippet: '', url: 'https://x.example/3' },
    ];
    expect(resultsRelevant('西安 2026年12月30日 今天天气 实时 气温', weatherGarbage)).toBe(false);
    const weatherReal = [{
      title: '西安天气预报',
      snippet: '今天西安天气多云，实时气温 8°C',
      url: 'https://www.weather.com.cn/xian',
    }];
    expect(resultsRelevant('西安 2026年12月30日 今天天气 实时 气温', weatherReal)).toBe(true);
  });
});
