// src/adapter/node/webTools.ts
// Web/搜索类工具处理器：researcher_*、code_searcher、web_search、web_fetch、web_scrape。
// 从 NodeToolAdapter.ts 拆出（P4-1），行为不变；首位多接 ctx 上下文。

import { basename, dirname, isAbsolute, join, normalize, resolve as pathResolve, relative as pathRelative, sep } from 'node:path';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, stat, writeFile, readFile, rename, unlink, mkdir, rm, appendFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition } from '../../shared/types';
import { blockedHostMessage, detectResponseHijack, hijackErrorMessage, hostBlocked, isNetworkError, netFailureHint, recordNetFailure, recordNetSuccess } from '../../shared/netGuard';
import { condenseToolBody, type SummarizeForExtract } from '../../shared/webExtract';
import { filterResearchSources, isOfficialDocumentationSource, makeResearchPayload, parseWebSearchText, type ResearchSource } from '../../shared/research';
import { cachedDirectPublicApi } from './publicApis';
import { pageCacheKey, PAGE_TTL_MS, webCache } from './webCache';
import { cookieHeaderFor, decodeBody, runWebSearch } from '../../tools/impl/webSearch';
import { extractScrapeText, formatFeedText, formatJsonBody, isFeedBody, scrapeViaJina, truncateText } from './webScrape';
import { cliFetch, hostMatchesNoProxy, isPrivateHost, parseProxy } from '../../shared/cliFetch';
import { extractMetaRefreshUrl, extractPdfText, extractPdfViaPdftotext, fetchWithRetry, refererFor, resolveRedirectTarget, scrapeViaFirecrawl, scrapeViaWayback } from './fetchFallback';
import { isThirdPartyPath, THIRD_PARTY_DIR_NAMES } from '../../shared/thirdPartyScope';
import { destFromUrl } from '../../shared/network/dest';
import { recordAttempt } from '../../shared/network/ledger';
import type { NodeToolContext } from './toolContext';
import { isRipgrepUnavailable, createAbortController } from './runtime';
import { readResponseText, isTextualContentType, formatPageBody } from './webFormat';

export async function handleResearcherWeb(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
  const prompt = String(args.prompt ?? args.query ?? '').trim();
  return runResearch(ctx, prompt, 'researcher_web', args, signal, start);
}

export async function handleResearcherDocs(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
  const library = String(args.library ?? '').trim();
  const topic = String(args.topic ?? '').trim();
  const version = typeof args.version === 'string' ? args.version.trim() : '';
  const query = [library, topic, version, 'official documentation API reference'].filter(Boolean).join(' ');
  return runResearch(ctx, query, 'researcher_docs', args, signal, start, { library, topic, version });
}

export async function runResearch(ctx: NodeToolContext, query: string, kind: 'researcher_web' | 'researcher_docs', args: Record<string, unknown>, signal: AbortSignal | undefined, start: number, context: { library?: string; topic?: string; version?: string } = {}): Promise<ToolResult> {
  if (!query) return ctx.fail(null, start, 'Research prompt/query must not be empty', kind);
  const requestedSources = typeof args.maxSources === 'number' && Number.isFinite(args.maxSources)
    ? Math.min(8, Math.max(1, Math.floor(args.maxSources)))
    : 5;
  const maxChars = typeof args.maxCharsPerSource === 'number' && Number.isFinite(args.maxCharsPerSource)
    ? Math.min(12000, Math.max(500, Math.floor(args.maxCharsPerSource)))
    : 4000;
  const allowedDomains = Array.isArray(args.allowedDomains)
    ? args.allowedDomains.map(String).map((domain) => domain.trim().toLowerCase()).filter(Boolean)
    : [];
  const search = await runSearchTool(ctx, query, Math.min(20, Math.max(requestedSources, requestedSources * 2)), 'web_search', start);
  if (!search.success) return { ...search, toolName: kind };

  const rawSources = parseWebSearchText(typeof search.result === 'string' ? search.result : '');
  const filteredSources = filterResearchSources(rawSources, allowedDomains);
  const filtered = rawSources.length - filteredSources.length;
  let sources = filteredSources;
  const failed: string[] = [];
  const fetchContent = args.fetchContent !== false;
  const selected = sources.slice(0, requestedSources);
  if (fetchContent) {
    const enriched = await Promise.all(selected.map(async (source): Promise<ResearchSource> => {
      const page = await handleWebFetch(ctx, { url: source.url, maxChars }, signal, Date.now());
      if (!page.success) {
        failed.push(`${source.url}: ${page.error ?? 'fetch failed'}`);
        return source;
      }
      return { ...source, content: typeof page.result === 'string' ? page.result : String(page.result ?? '') };
    }))
    .catch((error) => {
      failed.push(error instanceof Error ? error.message : String(error));
      return selected;
    });
    sources = enriched;
  } else {
    sources = selected;
  }

  if (sources.length === 0) {
    const detail = allowedDomains.length > 0
      ? `No usable research sources matched the allowed domains: ${allowedDomains.join(', ')}`
      : 'No usable research sources were returned by the available search backends';
    return ctx.fail(null, start, `${detail}. Rephrase the query or broaden the allowed domain list; do not repeat the unchanged query.`, kind);
  }

  const result = makeResearchPayload(kind, query, sources, {
    failed,
    filtered,
    officialVerified: kind === 'researcher_docs'
      ? sources.some((source) => isOfficialDocumentationSource(context.library ?? '', source.url))
      : undefined,
    versionMatched: kind === 'researcher_docs' && context.version
      ? sources.some((source) => `${source.url} ${source.snippet} ${source.content ?? ''}`.includes(context.version!))
      : kind === 'researcher_docs',
    truncated: filteredSources.length > selected.length,
    ...context,
  });
  return {
    id: `tool_${Date.now()}`,
    toolName: kind,
    result,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleCodeSearcher(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
  const query = String(args.query ?? args.pattern ?? '').trim();
  if (!query) return ctx.fail(null, start, 'code_searcher query must not be empty', 'code_searcher');
  const searchDir = await ctx.resolve(String(args.path || '.'));
  const workspaceRoot = realpathSync(ctx.workspace);
  const scope = pathRelative(workspaceRoot, searchDir) || '.';
  const perFile = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
    ? Math.min(100, Math.max(1, Math.floor(args.maxResults)))
    : 15;
  const globalMax = typeof args.globalMaxResults === 'number' && Number.isFinite(args.globalMaxResults)
    ? Math.min(1000, Math.max(1, Math.floor(args.globalMaxResults)))
    : 250;
  const timeoutSeconds = typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds)
    ? Math.min(30, Math.max(1, args.timeoutSeconds))
    : 10;
  // 排除表与 THIRD_PARTY_DIR_NAMES 同源：列目录 / glob / find / rg 四条路
  // 口径一致，三方件默认都在理解范围之外。
  const rgArgs = ['--json', '--no-config', '--line-number', '--color', 'never', '--hidden', '--max-filesize', '8M'];
  for (const dir of THIRD_PARTY_DIR_NAMES) rgArgs.push('--glob', `!**/${dir}/**`);
  if (args.caseSensitive === false) rgArgs.push('--ignore-case');
  if (Array.isArray(args.globs)) {
    for (const glob of args.globs) {
      if (typeof glob === 'string' && glob.trim()) rgArgs.push('--glob', glob.trim());
    }
  }
  rgArgs.push('--', query, scope);

  const abort = createAbortController(signal, timeoutSeconds * 1000);
  try {
    const rgPath = Bun.which('rg');
    if (!rgPath) return handleCodeSearcherFallback(ctx, query, searchDir, scope, args, start);
    const proc = Bun.spawn([rgPath, ...rgArgs], { cwd: ctx.workspace, stdout: 'pipe', stderr: 'pipe', signal: abort.signal });
    const matches: Array<{ path: string; line: number; column?: number; text: string }> = [];
    const perFileCounts = new Map<string, number>();
    let truncated = false;
    let buffer = '';
    const decoder = new TextDecoder();
    const consumeLine = (line: string): void => {
      if (!line || truncated) return;
      let event: any;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type !== 'match') return;
      const data = event.data ?? {};
      const rawPath = typeof data.path?.text === 'string' ? data.path.text : '';
      if (!rawPath) return;
      const rawRelativePath = isAbsolute(rawPath) ? pathRelative(workspaceRoot, rawPath) : rawPath;
      // Strip a leading ./ or .\ (ripgrep on Windows reports paths as .\app.ts)
      // and normalize to POSIX separators so the LLM sees subdir/app.ts on
      // every platform (no backslash JSON-escaping in tool output).
      const relativePath = rawRelativePath.replace(/^\.(?:[\\/])/, '').replace(/\\/g, '/');
      const count = perFileCounts.get(relativePath) ?? 0;
      if (count >= perFile) return;
      perFileCounts.set(relativePath, count + 1);
      const submatch = Array.isArray(data.submatches) ? data.submatches[0] : undefined;
      matches.push({
        path: relativePath,
        line: Number(data.line_number ?? 0),
        ...(typeof submatch?.start === 'number' ? { column: submatch.start + 1 } : {}),
        text: typeof data.lines?.text === 'string' ? data.lines.text.replace(/\n$/, '') : '',
      });
      if (matches.length >= globalMax) {
        truncated = true;
        abort.abort();
      }
    };

    const reader = proc.stdout.getReader();
    try {
      while (!truncated) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          consumeLine(line);
          if (truncated) break;
        }
      }
      if (!truncated) {
        buffer += decoder.decode();
        consumeLine(buffer);
      }
    } catch (error: any) {
      if (!truncated) throw error;
    } finally {
      reader.releaseLock();
    }

    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    const exitCode = proc.exitCode ?? -1;
    if (!truncated && exitCode !== 0 && exitCode !== 1) {
      return ctx.fail(null, start, stderr.trim() || `rg failed with exit code ${exitCode}`, 'code_searcher');
    }

    return {
      id: `tool_${Date.now()}`,
      toolName: 'code_searcher',
      result: JSON.stringify({
        kind: 'code_search',
        query,
        scope,
        matches,
        truncated,
        diagnostics: [],
        fileSizeLimitBytes: 8 * 1024 * 1024,
        searchedAt: new Date().toISOString(),
      }),
      success: true,
      duration: Date.now() - start,
    };
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      const message = signal?.aborted
        ? 'code_searcher cancelled by the caller'
        : `code_searcher timed out after ${timeoutSeconds}s`;
      return ctx.fail(null, start, message, 'code_searcher');
    }
    if (isRipgrepUnavailable(error)) {
      return handleCodeSearcherFallback(ctx, query, searchDir, scope, args, start);
    }
    return ctx.fail(null, start, error?.message ?? 'code_searcher failed', 'code_searcher');
  } finally {
    abort.cleanup();
  }
}

export async function handleCodeSearcherFallback(ctx: NodeToolContext, query: string, searchDir: string, scope: string, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const flags = args.caseSensitive === false ? 'i' : '';
  let matcher: RegExp;
  try {
    matcher = new RegExp(query, flags);
  } catch (error: any) {
    return ctx.fail(null, start, `Invalid regular expression: ${error?.message ?? String(error)}`, 'code_searcher');
  }
  const perFile = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
    ? Math.min(100, Math.max(1, Math.floor(args.maxResults)))
    : 15;
  const globalMax = typeof args.globalMaxResults === 'number' && Number.isFinite(args.globalMaxResults)
    ? Math.min(1000, Math.max(1, Math.floor(args.globalMaxResults)))
    : 250;
  const globs = Array.isArray(args.globs)
    ? args.globs.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    : [];
  let globMatchers: Bun.Glob[];
  try {
    globMatchers = globs.map((pattern) => new Bun.Glob(pattern));
  } catch (error: any) {
    return ctx.fail(null, start, `Invalid code_searcher glob: ${error?.message ?? String(error)}`, 'code_searcher');
  }
  const matches: Array<{ path: string; line: number; column?: number; text: string }> = [];
  const workspaceRoot = realpathSync(ctx.workspace);
  let truncated = false;

  const searchFile = async (fullPath: string, entry: string): Promise<void> => {
    if (truncated || matches.length >= globalMax) {
      truncated = true;
      return;
    }
    if (/(^|[\\/])(?:\.git|node_modules|dist|build|target)(?:[\\/]|$)/.test(entry)) return;
    const globPath = pathRelative(workspaceRoot, fullPath) || entry;
    if (globMatchers.length > 0 && !globMatchers.some((candidate) => candidate.match(entry) || candidate.match(globPath))) return;

    let canonicalPath: string;
    try {
      const stat = lstatSync(fullPath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink()) return;
      canonicalPath = realpathSync(fullPath);
    } catch {
      return;
    }

    let text: string;
    try {
      const file = Bun.file(canonicalPath);
      if (file.size > 8 * 1024 * 1024) return;
      text = await file.text();
    } catch {
      return;
    }

    // pathRelative() keeps the platform separator on Windows (subdir\app.ts);
    // normalize to POSIX so path fields stay consistent across platforms.
    const relativePath = (pathRelative(workspaceRoot, canonicalPath) || entry).replace(/\\/g, '/');
    let fileMatches = 0;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (fileMatches >= perFile) break;
      if (matches.length >= globalMax) {
        truncated = true;
        break;
      }
      const found = line.search(matcher);
      if (found < 0) continue;
      matches.push({ path: relativePath, line: index + 1, column: found + 1, text: line });
      fileMatches++;
      if (matches.length >= globalMax) truncated = true;
    }
  };

  try {
    const target = lstatSync(searchDir, { throwIfNoEntry: false });
    if (target?.isFile()) {
      await searchFile(searchDir, scope);
    } else {
      const glob = new Bun.Glob('**/*');
      for await (const entry of glob.scan({ cwd: searchDir, absolute: false, onlyFiles: true, dot: true, followSymlinks: false })) {
        if (truncated) break;
        await searchFile(join(searchDir, entry), entry);
      }
    }
  } catch (error: any) {
    return ctx.fail(null, start, error?.message ?? 'code_searcher fallback failed', 'code_searcher');
  }

  return {
    id: `tool_${Date.now()}`,
    toolName: 'code_searcher',
    result: JSON.stringify({
      kind: 'code_search',
      query,
      scope,
      matches,
      truncated,
      diagnostics: ['ripgrep unavailable; used the Bun filesystem fallback'],
      fileSizeLimitBytes: 8 * 1024 * 1024,
      searchedAt: new Date().toISOString(),
    }),
    success: true,
    duration: Date.now() - start,
  };
}

/**
 * web_search 执行单源（tools/impl/webSearch，P2-5）：本适配器注入原语——
 * fetchPage 用 cliFetch（环境代理路由 + 75% 打通预算），env 读 process.env，
 * cache 读写共享盘上 web-cache.json。三条路径共用：web_search case、
 * researcher_web（直调，跳过 Tier-2 fast path）、web_public_api 的
 * searchOnMiss 升级。
 */
export async function runSearchTool(ctx: NodeToolContext, query: string, maxResults: number, toolName: string, start: number): Promise<ToolResult> {
  const outcome = await runWebSearch(query, maxResults, {
    fetchPage: async (url, init) => {
      const resp = await cliFetch(url, {
        headers: init?.headers,
        method: init?.method,
        body: init?.body,
        redirect: 'follow',
        ...(init?.timeoutMs ? { signal: AbortSignal.timeout(init.timeoutMs) } : {}),
      });
      return {
        status: resp.status,
        finalUrl: resp.url || url,
        contentType: resp.headers.get('content-type') || '',
        setCookie: resp.headers.get('set-cookie'),
        body: new Uint8Array(await resp.arrayBuffer()),
      };
    },
    env: (k) => process.env[k]?.trim() ?? '',
    cacheGet: (key) => webCache().get(key),
    cacheSet: (key, value, ttlMs) => webCache().set(key, value, ttlMs),
  });
  return outcome.ok
    ? { id: `tool_${Date.now()}`, toolName, result: outcome.output, success: true, duration: Date.now() - start }
    : ctx.fail(null, start, outcome.output, toolName);
}

/**
 * The shared "get the page ANYWAY" chain composed by web_fetch and web_scrape:
 *   1. direct fetch (browser headers, transient-error retry, meta-refresh
 *      follow, feed/JSON formatting, direct PDF text extraction)
 *   2. Jina Reader (r.jina.ai) — blocked / JS-heavy / binary pages
 *   3. Wayback Machine — the closest archived snapshot of a dead/blocked page
 *   4. Firecrawl (opt-in FIRECRAWL_API_KEY) — the hardest anti-bot pages
 * Returns { text, via } on success, { hijack } when the direct answer was
 * condemned by the response-hijack verdict, or null when every tier failed, so
 * both callers degrade uniformly instead of failing on the first obstacle.
 */
export async function fetchPageWithFallbacks(ctx: NodeToolContext, url: string, opts: { selector?: string; signal?: AbortSignal }): Promise<{ text: string; via: string } | { hijack: string } | { httpStatus: number } | null> {
  // P0b 账本：链上每一层是一条 transport（direct / reader / mirror:*），
  // 各自留 Attempt 样本——层的产出与否、耗时多长，是 P1 兜底链证据化的地基。
  const dest = destFromUrl(url, 'web-page', 'html');
  // 1) Direct fetch. 早期 return 多，用 settle 防双记：任何一条出路只入一次账。
  const t0 = Date.now();
  let directSettled = false;
  let directHttpStatus: number | undefined;
  const settleDirect = (ok: boolean, hijack?: boolean): void => {
    if (directSettled) return;
    directSettled = true;
    recordAttempt(dest, {
      transport: 'direct',
      ok,
      ms: Date.now() - t0,
      msScope: 'total',
      ...(hijack ? { failure: 'hijack' as const } : {}),
      ...(!ok && directHttpStatus !== undefined ? { status: directHttpStatus } : {}),
    });
  };
  try {
    const resp = await fetchWithRetry(url, { signal: opts.signal });
    if (!resp.ok && resp.status >= 400 && resp.status < 500) directHttpStatus = resp.status;
    if (resp.ok) {
      const contentType = resp.headers.get('content-type') || '';
      if (/pdf/i.test(contentType) || /\.pdf($|\?)/i.test(url)) {
        // PDF payloads: extract text directly before falling through to the
        // rendering tiers (which can also read PDFs but cost rate-limited
        // free quota).
        const pdfText = await extractPdfDirect(ctx, await resp.arrayBuffer());
        if (pdfText) {
          settleDirect(true);
          return { text: pdfText, via: 'pdf' };
        }
      } else if (isTextualContentType(contentType)) {
        let html = await readResponseText(resp);
        // Landing pages that JS-redirect via <meta http-equiv="refresh"> extract
        // to nothing — follow up to 3 hops until the page carries real content.
        let finalUrl = resp.url || url;
        for (let hop = 0; hop < 3; hop++) {
          const target = extractMetaRefreshUrl(html);
          if (!target) break;
          const nextUrl = resolveRedirectTarget(url, target);
          if (nextUrl === url) break;
          const nextResp = await fetchWithRetry(nextUrl, { signal: opts.signal });
          if (!nextResp.ok) break;
          html = await readResponseText(nextResp);
          finalUrl = nextResp.url || nextUrl;
        }
        // 判定排在一切之前，且用的是**抽文本之前**的原始 body。被改写的 200
        // 广告页既不能进正文，也不能进页面缓存：否则上层会把这次“成功”记到 netRoute，
        // 把 direct 路由钉死。Rust 侧同样在 fetch_page_with_follow 里拒绝继续试兜底渲染层。
        const hijack = detectResponseHijack({ requestUrl: url, finalUrl, contentType, body: html });
        if (hijack) {
          settleDirect(false, true);
          return { hijack: hijackErrorMessage(hijack, { requestUrl: url, finalUrl, contentType, body: html }) };
        }
        const text = formatPageBody(html, contentType, opts.selector);
        if (text.trim()) {
          settleDirect(true);
          return { text: text.trim(), via: 'direct' };
        }
      }
    }
  } catch {
    /* fall through to the next tier */
  }
  settleDirect(false); // 404 / 网络异常 / 正文为空——direct 这条路没产出

  // 2) Jina Reader renders blocked / JS-heavy / binary pages as text.
  const jinaT0 = Date.now();
  const jina = await scrapeViaJina(url, process.env.PURE_JINA_API_KEY);
  recordAttempt(dest, { transport: 'reader', ok: !!jina && jina.trim().length > 0, ms: Date.now() - jinaT0, msScope: 'total' });
  if (jina) return { text: jina.trim(), via: 'jina' };

  // 3) Wayback Machine: the closest archived snapshot of a dead/blocked page.
  const waybackT0 = Date.now();
  const wayback = await scrapeViaWayback(url);
  let waybackText: string | null = null;
  if (wayback) {
    const text = formatPageBody(wayback, '', opts.selector);
    if (text.trim()) waybackText = text.trim();
  }
  recordAttempt(dest, { transport: 'mirror:wayback', ok: waybackText !== null, ms: Date.now() - waybackT0, msScope: 'total' });
  if (waybackText) return { text: waybackText, via: 'wayback' };

  // 4) Firecrawl (opt-in key): server-side rendering for the hardest pages.
  const firecrawlT0 = Date.now();
  const firecrawl = await scrapeViaFirecrawl(url, process.env.FIRECRAWL_API_KEY);
  recordAttempt(dest, { transport: 'mirror:firecrawl', ok: !!firecrawl && firecrawl.trim().length > 0, ms: Date.now() - firecrawlT0, msScope: 'total' });
  if (firecrawl) return { text: firecrawl.trim(), via: 'firecrawl' };

  // direct 层亲见的内容性 4xx 必须带出去：404 是「资源不存在」的回答，
  // 上层不该把它当「路挂了」喂熔断器（recordNetFailure 会翻直连记忆）。
  if (directHttpStatus !== undefined) return { httpStatus: directHttpStatus };
  return null;
}

/** Direct PDF text: JS extractor first, then the poppler CLI if installed. */
export async function extractPdfDirect(ctx: NodeToolContext, bytes: ArrayBuffer): Promise<string | null> {
  const text = extractPdfText(new Uint8Array(bytes));
  if (text) return text;
  try {
    const tmp = join(tmpdir(), `pure-pdf-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
    await writeFile(tmp, Buffer.from(bytes));
    const viaPoppler = await extractPdfViaPdftotext(tmp);
    await rm(tmp, { force: true }).catch(() => {});
    return viaPoppler;
  } catch {
    return null;
  }
}

export async function handleWebFetch(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
  const url = String(args.url);
  const selector = typeof args.selector === 'string' ? args.selector.trim() || undefined : undefined;
  const maxChars = Math.min(typeof args.maxChars === 'number' ? args.maxChars : 20000, 50000);

  // Host circuit breaker: a known-dead host fails instantly with a skip
  // directive instead of walking the full fallback chain again.
  if (hostBlocked(url)) {
    return ctx.fail(null, start, blockedHostMessage(url), 'web_fetch');
  }

  // Page cache: the same URL (with the same selector/maxChars bucket) served
  // within the hour comes from disk — news pages change but an agent loop
  // re-reading the same article mid-task does not need a second fetch.
  const pageKey = pageCacheKey(url, selector, maxChars);
  const cachedPage = webCache().get(pageKey);
  if (cachedPage !== undefined) {
    return {
      id: `tool_${Date.now()}`,
      toolName: 'web_fetch',
      result: await condenseToolBody(url, args, cachedPage, ctx.summarizeForExtract),
      success: true,
      duration: Date.now() - start,
    };
  }
  // The full chain (direct + Jina + Wayback + Firecrawl) needs a wider budget
  // than a single direct fetch; the user-cancel signal still aborts it.
  const abort = createAbortController(signal, 60000);

  try {
    const outcome = await fetchPageWithFallbacks(ctx, url, { selector, signal: abort.signal });
    if (outcome && 'httpStatus' in outcome) {
      // 4xx 主机可达，但不是所有 4xx 都等于「资源不存在」：403/406/429 是
      // 站点拒绝请求（UA/请求头/限流），说成页面已删除会把模型带偏。
      const status = outcome.httpStatus;
      const reason = status === 404 || status === 410
        ? 'the page does not exist (or is permanently gone)'
        : status === 406
          ? 'the site rejected the request headers (406 Not Acceptable)'
          : status === 403
            ? 'the site refused access (403 Forbidden)'
            : status === 429
              ? 'the site rate-limited this request (429 Too Many Requests)'
              : `the site refused the request (HTTP ${status})`;
      return ctx.fail(null, start, `HTTP ${status} — ${reason}. The host itself is reachable; do NOT retry web_fetch on this URL; use researcher_web to find a mirror or a different source.`, 'web_fetch');
    }
    if (!outcome) {
      // The chain failed everywhere: feed the breaker so a repeat visit to
      // this host fails instantly next time.
      const { tripped } = recordNetFailure(url);
      return ctx.fail(
        null,
        start,
        tripped
          ? blockedHostMessage(url, 'Fetch failed on all tiers (direct / Jina Reader / Wayback / Firecrawl)')
          : `Fetch failed on all tiers (direct / Jina Reader / Wayback / Firecrawl) — the page is blocked, removed, or requires interactive rendering. Do NOT retry web_fetch on this URL; use researcher_web to find a mirror or a different source.`,
        'web_fetch',
      );
    }
    // 被判定为劫持：不记成功、不进缓存，并把这次失败记给熔断器——
    // recordNetFailure 让 netRoute 把 direct 翻面（走代理），那才是真正能把页面拿回来的路径。
    // 错误文案里必须出现“Network interception”：isNetworkError / classifyFailure 靠它把这次失败归类成网络类。
    if ('hijack' in outcome) {
      recordNetFailure(url);
      return ctx.fail(null, start, outcome.hijack, 'web_fetch');
    }
    recordNetSuccess(url);
    const truncated = outcome.text.length > maxChars ? outcome.text.slice(0, maxChars) + '\n\n[truncated]' : outcome.text;
    webCache().set(pageKey, truncated || '(empty page)', PAGE_TTL_MS);

    return {
      id: `tool_${Date.now()}`,
      toolName: 'web_fetch',
      result: await condenseToolBody(url, args, truncated || '(empty page)', ctx.summarizeForExtract),
      success: true,
      duration: Date.now() - start,
    };
  } finally {
    abort.cleanup();
  }
}

export async function handleWebPublicApi(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const query = String(args.query ?? '').trim();
  if (!query) return ctx.fail(null, start, 'web_public_api query must not be empty', 'web_public_api');
  const { outcome, cached } = await cachedDirectPublicApi(
    query,
    typeof args.category === 'string' ? args.category : undefined,
    ctx.location,
  );
  if (outcome) {
    return {
      id: `tool_${Date.now()}`,
      toolName: 'web_public_api',
      result: `${cached ? '[cached] ' : ''}[${outcome.source}] ${outcome.text}`,
      success: true,
      duration: Date.now() - start,
    };
  }
  // Auto-escalation (L2 → L1): the direct tier had nothing for this query,
  // so fall through to web search instead of forcing a second model
  // round-trip. Opt out with searchOnMiss:false. The result is head-marked
  // so the model knows this output came from search, not a structured
  // source — the tool name alone would mislabel it.
  if (args.searchOnMiss !== false) {
    const search = await runSearchTool(ctx, query, 8, 'web_public_api', start);
    if (search.success) {
      return {
        ...search,
        result: `[auto-fallback: no structured-data source matched "${query}", served by web search]\n${search.result}`,
      };
    }
  }
  return ctx.fail(
    null,
    start,
    `No structured-data source matched "${query}" and web search also failed. web_public_api covers weather/geocode/news/wiki/IP/FX/stock/GitHub lookups — for anything else use researcher_web instead of retrying this tool with the same query (auto-fallback to search is off when searchOnMiss:false).`,
    'web_public_api',
  );
}

export async function handleWebScrape(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
  const url = String(args.url ?? '').trim();
  if (!url) return ctx.fail(null, start, 'web_scrape url must not be empty', 'web_scrape');
  const selector = typeof args.selector === 'string' ? args.selector.trim() || undefined : undefined;
  const maxChars = Math.min(typeof args.maxChars === 'number' ? args.maxChars : 20000, 50000);

  // Page cache: same URL + selector + maxChars bucket within the hour.
  const pageKey = pageCacheKey(url, selector, maxChars);
  const cachedPage = webCache().get(pageKey);
  if (cachedPage !== undefined) {
    return ctx.okResult('web_scrape', await condenseToolBody(url, args, cachedPage, ctx.summarizeForExtract), start);
  }
  // The full chain (direct + Jina + Wayback + Firecrawl) needs a wider budget
  // than a single direct fetch; the user-cancel signal still aborts it.
  const abort = createAbortController(signal, 60000);

  try {
    const outcome = await fetchPageWithFallbacks(ctx, url, { selector, signal: abort.signal });
    if (outcome && 'hijack' in outcome) {
      recordNetFailure(url);
      return ctx.fail(null, start, outcome.hijack, 'web_scrape');
    }
    if (outcome && 'httpStatus' in outcome) {
      // 内容性 4xx：主机可达、资源不存在——不喂熔断器，如实告诉模型状态码。
      return ctx.fail(null, start, `HTTP ${outcome.httpStatus} — no readable content could be obtained from ${url}; the page does not exist (or is permanently gone). The host itself is reachable; do NOT retry web_scrape on this URL; use researcher_web to find a different page.`, 'web_scrape');
    }
    if (!outcome) {
      return ctx.fail(null, start, `No readable content could be obtained from ${url} on any tier (direct / Jina Reader / Wayback / Firecrawl) — the page is blocked, removed, or requires interactive rendering. Do NOT retry web_scrape on this URL; use researcher_web to find a mirror or a different page.`, 'web_scrape');
    }
    const page = truncateText(outcome.text, maxChars);
    webCache().set(pageKey, page, PAGE_TTL_MS);
    return ctx.okResult('web_scrape', await condenseToolBody(url, args, page, ctx.summarizeForExtract), start);
  } finally {
    abort.cleanup();
  }
}
