// src/adapter/node/__tests__/webTools.test.ts
// Adapter-level wiring for the Tier-2/3 web tools: web_search structured fast
// path, web_public_api dispatch, and web_scrape extraction with Jina fallback
// (all network calls mocked).

import { describe, expect, it, beforeAll, afterAll, afterEach, beforeEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NodeToolAdapter } from '../NodeToolAdapter';
import { isNetworkError } from '../../../shared/netGuard';
import { quota } from '../publicApis';
import { resetWebCache } from '../webCache';
import type { ToolCall } from '../../../shared/types';

const originalFetch = globalThis.fetch;
let cacheDir: string;

function call(name: string, args: Record<string, unknown>): ToolCall {
  return {
    id: `call_${name}`,
    index: 0,
    function: { name, arguments: JSON.stringify(args) },
  };
}

function mockFetchByUrl(routes: Record<string, { body: unknown; contentType?: string; status?: number }>): void {
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    for (const [prefix, route] of Object.entries(routes)) {
      if (url.startsWith(prefix)) {
        return new Response(
          typeof route.body === 'string' ? route.body : JSON.stringify(route.body),
          { status: route.status ?? 200, headers: { 'Content-Type': route.contentType ?? 'application/json' } },
        );
      }
    }
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
}

const WEATHER_GEO = {
  results: [{ name: '北京', latitude: 39.9, longitude: 116.4, country: '中国' }],
};
const WEATHER_FORECAST = {
  timezone: 'Asia/Shanghai',
  current: { time: '2026-08-16T12:00', temperature_2m: 27, apparent_temperature: 29, relative_humidity_2m: 55, precipitation: 0, weather_code: 2, wind_speed_10m: 12 },
  daily: {
    time: ['2026-08-16', '2026-08-17'],
    temperature_2m_max: [30, 31],
    temperature_2m_min: [22, 23],
    precipitation_probability_max: [10, 20],
    weather_code: [2, 3],
  },
};

describe('CLI Tier-2/3 web tool wiring', () => {
  let workspace: string;
  let adapter: NodeToolAdapter;

  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), 'pure-web-tools-'));
    adapter = new NodeToolAdapter({ workspace });
    delete process.env.SERPER_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.PURE_JINA_API_KEY;
  });

  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Isolate the shared web cache: temp dir + fresh singleton per test so a
    // test's cached results never leak into the next one (or the real home).
    cacheDir = mkdtempSync(join(tmpdir(), 'pure-web-tools-cache-'));
    process.env.PURE_CACHE_DIR = cacheDir;
    resetWebCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetWebCache();
    delete process.env.PURE_CACHE_DIR;
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it('exposes web_public_api and web_fetch while hiding folded legacy aliases', () => {
    const names = adapter.getTools().map((tool) => tool.name);
    expect(names).toContain('web_public_api');
    // web_search/web_fetch 自 2026-10-31 P0-1 起公开可见。
    expect(names).toContain('web_search');
    expect(names).toContain('web_fetch');
    // P3-5：web_scrape 并入 web_fetch、glob_files 并入 list_files，默认不再广告；
    // 执行面仍保留（下方兼容用例继续走旧名）。
    expect(names).not.toContain('web_scrape');
    expect(names).not.toContain('glob_files');
    expect(names).not.toContain('search_files');
  });

  it('PURE_LEGACY_TOOL_ALIASES=1 restores folded aliases to the catalog', () => {
    const prev = process.env.PURE_LEGACY_TOOL_ALIASES;
    process.env.PURE_LEGACY_TOOL_ALIASES = '1';
    try {
      const names = adapter.getTools().map((tool) => tool.name);
      expect(names).toContain('web_scrape');
      expect(names).toContain('glob_files');
      expect(names).not.toContain('search_files');
    } finally {
      if (prev === undefined) delete process.env.PURE_LEGACY_TOOL_ALIASES;
      else process.env.PURE_LEGACY_TOOL_ALIASES = prev;
    }
  });

  it('web_public_api answers an FX lookup from the direct API tier', async () => {
    mockFetchByUrl({ 'https://api.frankfurter.app/': { body: { rates: { CNY: 7.2 }, date: '2026-08-16' } } });
    const result = await adapter.execute(call('web_public_api', { query: '100 usd to cny' }));
    expect(result.success).toBe(true);
    expect(result.toolName).toBe('web_public_api');
    expect(String(result.result)).toContain('[Frankfurter (ECB)]');
    expect(String(result.result)).toContain('100 USD = 720.00 CNY');
  });

  it('web_public_api auto-escalates to web search when no structured source matches', async () => {
    mockFetchByUrl({ 'https://': { body: '<html></html>', contentType: 'text/html' } });
    const result = await adapter.execute(call('web_public_api', { query: 'react hooks 教程' }));
    expect(result.success).toBe(true);
    expect(result.toolName).toBe('web_public_api');
    expect(String(result.result)).toContain('No results found');
    // 换层必须让模型知道：工具名仍是 web_public_api，结果头不标注来源就冒充了结构化源。
    expect(String(result.result)).toContain('[auto-fallback');
    expect(String(result.result)).toContain('served by web search');
  });

  it('web_public_api respects searchOnMiss:false and fails with recovery guidance', async () => {
    const result = await adapter.execute(call('web_public_api', { query: '写一个爬虫脚本', searchOnMiss: false }));
    expect(result.success).toBe(false);
    expect(result.toolName).toBe('web_public_api');
    expect(result.error).toContain('researcher_web');
  });

  it('web_public_api rejects an empty query', async () => {
    const result = await adapter.execute(call('web_public_api', { query: '' }));
    expect(result.success).toBe(false);
  });

  it('web_search answers structured queries through the direct-API fast path', async () => {
    mockFetchByUrl({
      'https://geocoding-api.open-meteo.com/': { body: WEATHER_GEO },
      'https://api.open-meteo.com/': { body: WEATHER_FORECAST },
    });
    const result = await adapter.execute(call('web_search', { query: '北京天气' }));
    expect(result.success).toBe(true);
    expect(result.toolName).toBe('web_search');
    expect(String(result.result)).toContain('[Open-Meteo]');
    expect(String(result.result)).toContain('27°C');
  });

  it('web_search falls through to search backends for general queries', async () => {
    // All backends return an empty page → the classic "no results" success
    // message proves the direct-API tier did NOT answer this query.
    mockFetchByUrl({ 'https://': { body: '<html></html>', contentType: 'text/html' } });
    const result = await adapter.execute(call('web_search', { query: 'react hooks 教程' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('No results found');
    expect(String(result.result)).not.toContain('[');
  });

  it('web_scrape strips navigation and extracts readable text', async () => {
    mockFetchByUrl({
      'https://example.com/article': {
        body: '<html><nav>menu</nav><main><h1>Story</h1><p>First &amp; second paragraph.</p></main><footer>bye</footer></html>',
        contentType: 'text/html',
      },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/article' }));
    expect(result.success).toBe(true);
    const text = String(result.result);
    expect(text).toContain('Story');
    expect(text).toContain('First & second paragraph.');
    expect(text).not.toContain('menu');
    expect(text).not.toContain('bye');
  });

  it('web_scrape honors a selector scope', async () => {
    mockFetchByUrl({
      'https://example.com/side': {
        body: '<div id="main"><p>Main content</p></div><div id="sidebar"><p>Side content</p></div>',
        contentType: 'text/html',
      },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/side', selector: '#main' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('Main content');
    expect(String(result.result)).not.toContain('Side content');
  });

  it('P3-5 web_fetch absorbs selector scoping', async () => {
    mockFetchByUrl({
      'https://example.com/side-fetch': {
        body: '<div id="main"><p>Main content</p></div><div id="sidebar"><p>Side content</p></div>',
        contentType: 'text/html',
      },
    });
    const result = await adapter.execute(call('web_fetch', { url: 'https://example.com/side-fetch', selector: '#main' }));
    expect(result.success).toBe(true);
    expect(result.toolName).toBe('web_fetch');
    expect(String(result.result)).toContain('Main content');
    expect(String(result.result)).not.toContain('Side content');
  });

  it('P3-5 web_fetch formats RSS feeds as a numbered list', async () => {
    mockFetchByUrl({
      'https://example.com/feed-fetch': {
        body: '<rss><channel><item><title>One</title><link>https://example.com/1</link><description>Lead one.</description></item></channel></rss>',
        contentType: 'application/rss+xml',
      },
    });
    const result = await adapter.execute(call('web_fetch', { url: 'https://example.com/feed-fetch' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('1. One');
    expect(String(result.result)).toContain('Lead one.');
  });

  it('P3-5 web_fetch compacts JSON payloads', async () => {
    mockFetchByUrl({
      'https://api.example.com/data-fetch': { body: { ok: true, items: [1, 2] }, contentType: 'application/json' },
    });
    const result = await adapter.execute(call('web_fetch', { url: 'https://api.example.com/data-fetch' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('{"ok":true,"items":[1,2]}');
  });

  it('P3-5 web_fetch extracts text directly from a PDF', async () => {
    const { deflateSync } = await import('node:zlib');
    const content = 'BT /F1 12 Tf 72 720 Td (Direct PDF fetch extraction) Tj ET';
    const deflated = deflateSync(new TextEncoder().encode(content));
    const head = new TextEncoder().encode('%PDF-1.4\n4 0 obj\n<< /Filter /FlateDecode >>\nstream\n');
    const tail = new TextEncoder().encode('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF');
    const pdfBytes = new Uint8Array([...head, ...deflated, ...tail]);
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://example.com/paper-fetch.pdf')) {
        return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
    const result = await adapter.execute(call('web_fetch', { url: 'https://example.com/paper-fetch.pdf' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('Direct PDF fetch extraction');
  });

  it('web_scrape formats RSS feeds as a numbered list', async () => {
    mockFetchByUrl({
      'https://example.com/feed': {
        body: '<rss><channel><item><title>One</title><link>https://example.com/1</link><description>Lead one.</description></item></channel></rss>',
        contentType: 'application/rss+xml',
      },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/feed' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('1. One');
    expect(String(result.result)).toContain('Lead one.');
  });

  it('web_scrape compacts JSON payloads', async () => {
    mockFetchByUrl({
      'https://api.example.com/data': { body: { ok: true, items: [1, 2] }, contentType: 'application/json' },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://api.example.com/data' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('{"ok":true,"items":[1,2]}');
  });

  it('web_scrape falls back to Jina Reader on HTTP errors', async () => {
    mockFetchByUrl({
      'https://example.com/blocked': { body: 'Forbidden', status: 403 },
      'https://r.jina.ai/': { body: 'Rendered by Jina Reader', contentType: 'text/plain' },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/blocked' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('Rendered by Jina Reader');
  });

  it('web_scrape falls back to Jina Reader for binary content types', async () => {
    mockFetchByUrl({
      'https://example.com/doc.pdf': { body: '%PDF-1.4', contentType: 'application/pdf' },
      'https://r.jina.ai/': { body: 'PDF text extracted', contentType: 'text/plain' },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/doc.pdf' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('PDF text extracted');
  });

  it('web_scrape fails with guidance when direct fetch and Jina both fail', async () => {
    mockFetchByUrl({
      'https://example.com/dead': { body: 'Forbidden', status: 403 },
      'https://r.jina.ai/': { body: '', status: 503 },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/dead' }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('researcher_web');
  });

  it('web_fetch falls back to Wayback when direct fetch and Jina both fail', async () => {
    mockFetchByUrl({
      'https://example.com/removed': { body: 'Forbidden', status: 403 },
      'https://r.jina.ai/': { body: '', status: 503 },
      'https://archive.org/wayback/available': {
        body: { archived_snapshots: { closest: { url: 'https://web.archive.org/web/20260828000000/https://example.com/removed', status: '200' } } },
      },
      'https://web.archive.org/web/': { body: '<html><body><h1>Archived copy</h1><p>captured content</p></body></html>', contentType: 'text/html' },
    });
    const result = await adapter.execute(call('web_fetch', { url: 'https://example.com/removed' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('captured content');
  });

  it('web_scrape falls through to Wayback when Jina is unavailable', async () => {
    mockFetchByUrl({
      'https://example.com/old': { body: 'Unavailable For Legal Reasons', status: 451 },
      'https://r.jina.ai/': { body: '', status: 503 },
      'https://archive.org/wayback/available': {
        body: { archived_snapshots: { closest: { url: 'https://web.archive.org/web/20260828000000/https://example.com/old', status: '200' } } },
      },
      'https://web.archive.org/web/': { body: '<html><body><p>archived body</p></body></html>', contentType: 'text/html' },
    });
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/old' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('archived body');
  });

  it('web_fetch follows a meta-refresh redirect to the real page', async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://example.com/landing')) {
        return new Response('<html><head><meta http-equiv="refresh" content="0; url=https://example.com/real"></head><body></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      if (url.startsWith('https://example.com/real')) {
        return new Response('<html><body><main><h1>Real content here</h1></main></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
    const result = await adapter.execute(call('web_fetch', { url: 'https://example.com/landing' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('Real content here');
  });

  it('web_fetch 拒绝被改写的 200 挡板页（不进正文、不记成功）', async () => {
    // 旧行为：只看 resp.ok，被中间设备改写的 200 广告页被当成真内容交给模型，
    // 更坏的是上层会把这次“成功”记到 netRoute，把 direct 路由钉死。
    // 现在 CLI 走与 Rust 同源的四信号判定（shared/netGuard.detectResponseHijack）。
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://example.com/hijacked')) {
        return new Response('<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1><hr><center>nginx</center></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url.startsWith('https://r.jina.ai/')) return new Response('', { status: 503 });
      if (url.startsWith('https://archive.org/wayback/available')) return new Response('{}', { status: 200 });
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
    const result = await adapter.execute(call('web_fetch', { url: 'https://example.com/hijacked' }));
    expect(result.success).toBe(false);
    const msg = String(result.error ?? '');
    // 文案里必须出现 Network interception：上层 isNetworkError / classifyFailure 靠它归类。
    expect(msg).toContain('Network interception');
    expect(msg).toContain('blockpage-fingerprint');
    expect(isNetworkError(msg)).toBe(true);
  });

  it('正文足长时不得被误杀（与 Rust 一致：指纹只在正文几乎为空时才定罪）', async () => {
    // 一张带 <title>Just a moment...</title> 但正文很长的页面：Rust 侧 C && B 不成立、且不跨域，
    // 故放过。正文里提到 403 的文档页也必须放过——误杀的代价是一次无效重试。
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://example.com/mentions')) {
        return new Response(`<html><head><title>Just a moment...</title></head><body><p>${'Real documentation prose about proxies and retries. '.repeat(10)}</p><p>403 Forbidden is documented behavior.</p></body></html>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
    const result = await adapter.execute(call('web_fetch', { url: 'https://example.com/mentions' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('Real documentation prose');
  });

  it('web_scrape extracts text directly from a fetched PDF without Jina', async () => {
    const { deflateSync } = await import('node:zlib');
    const content = 'BT /F1 12 Tf 72 720 Td (Direct PDF extraction works) Tj ET';
    const deflated = deflateSync(new TextEncoder().encode(content));
    const head = new TextEncoder().encode('%PDF-1.4\n4 0 obj\n<< /Filter /FlateDecode >>\nstream\n');
    const tail = new TextEncoder().encode('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF');
    const pdfBytes = new Uint8Array([...head, ...deflated, ...tail]);
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://example.com/paper.pdf')) {
        return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
    const result = await adapter.execute(call('web_scrape', { url: 'https://example.com/paper.pdf' }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('Direct PDF extraction works');
  });

  it('skips an API backend in cooldown instead of calling it', async () => {
    const called: string[] = [];
    globalThis.fetch = (async (input: any) => {
      called.push(String(input));
      return new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }) as unknown as typeof fetch;
    process.env.SERPER_API_KEY = 'serper-test';
    quota.markBlocked('serper', 60_000);
    try {
      const result = await adapter.execute(call('web_search', { query: 'react hooks 教程' }));
      expect(result.success).toBe(true);
      expect(called.some((u) => u.includes('google.serper.dev'))).toBe(false);
      expect(called.some((u) => u.includes('sogou.com') || u.includes('duckduckgo.com') || u.includes('bing.com'))).toBe(true);
    } finally {
      delete process.env.SERPER_API_KEY;
      quota.clear();
    }
  });

  it('web_search serves an identical repeat query from the cache without re-fetching', async () => {
    let called = 0;
    globalThis.fetch = (async () => {
      called += 1;
      return new Response(JSON.stringify({ organic: [{ title: 'T', link: 'https://r.example.com/1', snippet: 'c' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    process.env.SERPER_API_KEY = 'serper-test';
    try {
      const first = await adapter.execute(call('web_search', { query: 'react hooks 教程' }));
      expect(first.success).toBe(true);
      expect(called).toBe(1);
      const second = await adapter.execute(call('web_search', { query: 'react hooks 教程' }));
      expect(second.success).toBe(true);
      expect(called).toBe(1); // cache hit — no network
      expect(String(second.result)).toContain('[cached]');
    } finally {
      delete process.env.SERPER_API_KEY;
    }
  });

  it('web_public_api repeat queries hit the per-intent cache with a cached marker', async () => {
    let called = 0;
    globalThis.fetch = (async () => {
      called += 1;
      return new Response(JSON.stringify({ rates: { CNY: 7.2 }, date: '2026-08-16' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const first = await adapter.execute(call('web_public_api', { query: '100 usd to cny' }));
    expect(first.success).toBe(true);
    expect(called).toBe(1);
    const second = await adapter.execute(call('web_public_api', { query: '100 usd to cny' }));
    expect(second.success).toBe(true);
    expect(called).toBe(1);
    expect(String(second.result)).toContain('[cached]');
    expect(String(second.result)).toContain('Frankfurter');
  });

  it('web_scrape serves a repeat URL from the page cache', async () => {
    let called = 0;
    globalThis.fetch = (async (input: any) => {
      called += 1;
      const url = String(input);
      if (url.startsWith('https://example.com/article')) {
        return new Response('<html><body><article><h1>Hello</h1><p>World</p></article></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
    const first = await adapter.execute(call('web_scrape', { url: 'https://example.com/article' }));
    expect(first.success).toBe(true);
    expect(String(first.result)).toContain('Hello');
    expect(called).toBe(1);
    const second = await adapter.execute(call('web_scrape', { url: 'https://example.com/article' }));
    expect(second.success).toBe(true);
    expect(called).toBe(1); // cache hit — no re-fetch
    expect(String(second.result)).toContain('Hello');
  });
});
