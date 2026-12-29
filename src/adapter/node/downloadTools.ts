// src/adapter/node/downloadTools.ts
// download_file 处理器族：多协议下载链、分块/续传、代理与进度上报。
// 从 NodeToolAdapter.ts 拆出（P4-1），行为不变；首位多接 ctx 上下文。

import { basename, dirname, isAbsolute, join, normalize, resolve as pathResolve, relative as pathRelative, sep } from 'node:path';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, stat, writeFile, readFile, rename, unlink, mkdir, rm, appendFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import { spawn } from 'node:child_process';
import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition } from '../../shared/types';
import { blockedHostMessage, detectResponseHijack, hijackErrorMessage, hostBlocked, isNetworkError, netFailureHint, recordNetFailure, recordNetSuccess } from '../../shared/netGuard';
import { primaryRewrite } from '../../shared/sourceRewrite';
import { recordNetOutcome, unblockAttemptsBeforeMirror, directLatencyEmaOf } from '../../shared/netRoute';
import { downloadHub, type DownloadProgress, type DownloadController } from '../../shared/downloadHub';
import { cookieHeaderFor, decodeBody, runWebSearch } from '../../tools/impl/webSearch';
import { cliFetch, hostMatchesNoProxy, isPrivateHost, parseProxy } from '../../shared/cliFetch';
import { extractMetaRefreshUrl, extractPdfText, extractPdfViaPdftotext, fetchWithRetry, refererFor, resolveRedirectTarget, scrapeViaFirecrawl, scrapeViaWayback } from './fetchFallback';
import { BROWSER_UA } from '../../shared/platformUa';
import type { NodeToolContext } from './toolContext';
import { resolveDownloadOutDir } from './shared';
import { parseContentDispositionFilename } from './webFormat';

// ── download_file: 资源下载（多线程加速 / 断点续传 / 暂停 / 失败换方式重试）──
// 通过 downloadHub 上报实时进度并接收暂停/继续/取消指令；引擎只在完成时回传
// 一个 ToolResult，所以进度用独立通道推给 GUI。

/** Browser-like request headers for a download: UA + Accept, a same-origin
 * Referer (many CDNs / hotlink-protected hosts reject referer-less clients)
 * and any cookies the shared jar holds for the host. */
export function downloadHeaders(ctx: NodeToolContext, url: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': BROWSER_UA, Accept: '*/*' };
  const referer = refererFor(url);
  if (referer) headers.Referer = referer;
  const cookies = cookieHeaderFor(url);
  if (cookies) headers.Cookie = cookies;
  return { ...headers, ...(extra ?? {}) };
}

/** 下载专用：显式 proxy 参数优先，其次环境变量。 */
export function resolveDownloadProxy(ctx: NodeToolContext, targetUrl: string, proxyArg?: string): { proxy: string; bypass: boolean } {
  let proxy = (proxyArg && proxyArg.trim()) || '';
  if (!proxy) {
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
      const v = process.env[key]?.trim();
      if (v) {
        proxy = v;
        break;
      }
    }
  }
  const noProxy = process.env['NO_PROXY'] || process.env['no_proxy'] || '';
  let host = '';
  try {
    host = new URL(targetUrl).hostname;
  } catch {
    /* ignore malformed url */
  }
  const bypass = !proxy || isPrivateHost(host) || hostMatchesNoProxy(host, noProxy);
  return { proxy: bypass ? '' : proxy, bypass };
}

export function requestOnce(ctx: NodeToolContext, urlStr: string, opts: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }, proxy?: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(urlStr);
    } catch {
      reject(new Error(`无效 URL: ${urlStr}`));
      return;
    }
    const headers = downloadHeaders(ctx, urlStr, opts.headers);
    const onResponse = (res: http.IncomingMessage): void => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        requestOnce(ctx, next, opts, proxy).then(resolve, reject);
        return;
      }
      resolve(res);
    };
    const pu = proxy ? parseProxy(proxy) : null;
    // SOCKS 代理原生请求无法处理 —— 返回明确错误，让下载链回退到 curl/aria2c。
    if (pu === 'socks') {
      reject(new Error('SOCKS 代理需由 curl/aria2c 处理'));
      return;
    }
    if (pu && u.protocol === 'http:') {
      // HTTP-over-HTTP 正向代理：请求行带绝对 URL，Host 指向目标主机。
      const req = http.request(
        {
          protocol: pu.url.protocol,
          host: pu.url.hostname,
          port: pu.url.port || (pu.url.protocol === 'https:' ? 443 : 80),
          method: opts.method ?? 'GET',
          path: urlStr,
          headers: { ...headers, Host: u.host },
          signal: opts.signal,
        },
        onResponse,
      );
      req.setTimeout(60_000, () => req.destroy(new Error('下载超时（长时间无数据）')));
      req.on('error', reject);
      req.end();
      return;
    }
    if (pu && u.protocol === 'https:') {
      // HTTPS 经 HTTP 代理：先 CONNECT 隧道，再在隧道上做 TLS 握手。
      const connectReq = http.request({
        host: pu.url.hostname,
        port: pu.url.port || (pu.url.protocol === 'https:' ? 443 : 80),
        method: 'CONNECT',
        path: `${u.hostname}:${u.port || 443}`,
        headers: { Host: `${u.hostname}:${u.port || 443}` },
        signal: opts.signal,
      });
      connectReq.on('connect', (res, socket) => {
        if ((res.statusCode ?? 0) !== 200) {
          socket.destroy();
          reject(new Error(`代理 CONNECT 失败（${res.statusCode}）`));
          return;
        }
        const agent = new https.Agent({});
        // 在 CONNECT 隧道上复用 socket 做 TLS 握手（原生 AgentOptions 类型未暴露
        // createConnection，运行时 http.Agent 支持）。
        (agent as unknown as { createConnection: () => tls.TLSSocket }).createConnection = () =>
          tls.connect({ socket, servername: u.hostname, rejectUnauthorized: true });
        const req = https.request(
          {
            host: u.hostname,
            port: u.port || 443,
            path: u.pathname + u.search,
            method: opts.method ?? 'GET',
            headers,
            agent,
            signal: opts.signal,
          },
          onResponse,
        );
        req.setTimeout(60_000, () => req.destroy(new Error('下载超时（长时间无数据）')));
        req.on('error', reject);
        req.end();
      });
      connectReq.on('error', reject);
      connectReq.end();
      return;
    }
    // 直连（内网或无需代理）。
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: opts.method ?? 'GET',
        headers,
        signal: opts.signal,
      },
      onResponse,
    );
    req.setTimeout(60_000, () => req.destroy(new Error('下载超时（长时间无数据）')));
    req.on('error', reject);
    req.end();
  });
}

export async function getHead(ctx: NodeToolContext, url: string, signal?: AbortSignal, proxy?: string): Promise<{ length: number; acceptRanges: boolean; disposition?: string }> {
  try {
    const res = await requestOnce(ctx, url, { method: 'HEAD', signal }, proxy);
    if ((res.statusCode ?? 0) >= 400) {
      res.resume();
      const r2 = await requestOnce(ctx, url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal }, proxy);
      const len = Number((r2.headers['content-range']?.split('/')[1] ?? r2.headers['content-length'] ?? 0) || 0);
      const ar = r2.headers['accept-ranges'] === 'bytes' || !!r2.headers['content-range'];
      const disposition = parseContentDispositionFilename(r2.headers['content-disposition']);
      r2.resume();
      return { length: len, acceptRanges: ar, disposition };
    }
    const len = Number(res.headers['content-length'] ?? 0) || 0;
    const ar = res.headers['accept-ranges'] === 'bytes';
    const disposition = parseContentDispositionFilename(res.headers['content-disposition']);
    res.resume();
    return { length: len, acceptRanges: ar, disposition };
  } catch {
    return { length: -1, acceptRanges: false };
  }
}

export async function getRangeBuffer(ctx: NodeToolContext, url: string, start: number, end: number, signal?: AbortSignal, proxy?: string): Promise<Buffer> {
  const res = await requestOnce(ctx, url, { method: 'GET', headers: { Range: `bytes=${start}-${end}` }, signal }, proxy);
  const status = res.statusCode ?? 200;
  if (status >= 400) {
    res.resume();
    throw new Error(`HTTP ${status}`);
  }
  // 服务器无视 Range 回 200 全量 body：喂进分块会把整个文件写错位。报错
  // 让分块路径下走兜底链——单流与外部工具都天然兼容 200。
  if (status !== 206) {
    res.resume();
    throw new Error(`HTTP ${status}（服务器未按 Range 返回分片）`);
  }
  const chunks: Buffer[] = [];
  for await (const c of res as unknown as AsyncIterable<Buffer>) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** Single-connection streaming download with pause/resume + resume support. */
export async function streamRange(ctx: NodeToolContext, url: string, outPath: string, startOffset: number, controller: DownloadController, emit: (p: Partial<DownloadProgress>) => void, total: number, filename: string, proxy?: string): Promise<number> {
  const fd = await open(outPath, startOffset > 0 ? 'r+' : 'w');
  let written = startOffset;
  let lastEmit = Date.now();
  let lastBytes = written;
  try {
    while (!controller.aborted) {
      if (controller.paused) {
        await controller.waitWhilePaused();
        if (controller.aborted) break;
      }
      const headers: Record<string, string> = {};
      if (written > 0) headers.Range = `bytes=${written}-`;
      let res: http.IncomingMessage;
      try {
        res = await requestOnce(ctx, url, { method: 'GET', headers, signal: controller.signal }, proxy);
      } catch (err) {
        if (controller.paused && !controller.aborted) {
          await controller.waitWhilePaused();
          continue;
        }
        throw err;
      }
      if ((res.statusCode ?? 200) >= 400 && (res.statusCode ?? 200) !== 206) {
        res.resume();
        throw new Error(`HTTP ${res.statusCode}`);
      }
      let stopped = false;
      try {
        for await (const chunk of res as unknown as AsyncIterable<Buffer>) {
          if (controller.paused) {
            stopped = true;
            (res as unknown as { destroy?: () => void }).destroy?.();
            break;
          }
          await fd.write(chunk, 0, chunk.length, written);
          written += chunk.length;
          const now = Date.now();
          if (now - lastEmit > 250 || (total > 0 && written >= total)) {
            const dt = (now - lastEmit) / 1000;
            const speed = dt > 0 ? (written - lastBytes) / dt : 0;
            lastEmit = now;
            lastBytes = written;
            emit({ downloaded: written, total, percent: total > 0 ? Math.min(100, Math.floor((written / total) * 100)) : -1, speed, state: controller.paused ? 'paused' : 'downloading', filename });
          }
        }
      } catch (err) {
        res.resume();
        if (controller.paused && !controller.aborted) {
          await controller.waitWhilePaused();
          continue;
        }
        throw err;
      }
      if (stopped) continue;
      break;
    }
  } finally {
    await fd.close();
  }
  return written;
}

/** Parallel chunked download (aria2-like) with per-chunk pause/resume. */
export async function downloadChunked(ctx: NodeToolContext, url: string, outPath: string, total: number, connections: number, controller: DownloadController, emit: (p: Partial<DownloadProgress>) => void, filename: string, proxy?: string): Promise<number> {
  const chunkSize = Math.ceil(total / connections);
  const fd = await open(outPath, 'w');
  // fd 生命周期收口（2026-10 审计 P0）：任何一条路径都必须关掉句柄，且
  // 关闭后残余 worker 的迟到写入必须被丢弃——否则 fallback 会与幽灵
  // worker 双写同一文件，产出静默损坏。
  let fdOpen = true;
  const closeOnce = async (): Promise<void> => {
    if (!fdOpen) return;
    fdOpen = false;
    await fd.close();
  };
  const done = new Array<boolean>(connections).fill(false);
  let written = 0;
  let firstError: unknown;
  // runOne 不向外抛：错误记进 firstError，让 Promise.all 等全部 worker 落
  // 定。早退会把残余 worker 挂在无人 await 的 promise 上，fd 关闭后还在写。
  const runOne = async (i: number): Promise<void> => {
    if (done[i]) return;
    const s = i * chunkSize;
    const e = Math.min(total - 1, s + chunkSize - 1);
    let buf: Buffer;
    try {
      buf = await ctx.getRangeBuffer(url, s, e, controller.signal, proxy);
    } catch (err) {
      if (controller.paused && !controller.aborted) return;
      firstError ??= err;
      return;
    }
    // 短供分片（206 但字节数不足）：照单全收会让 done 标记虚真、written
    // 虚报，最终以「成功」落一个带洞文件。判错走失败路径，由兜底链重下。
    if (buf.length !== e - s + 1) {
      firstError ??= new Error(`分片 ${i} 短供：要 ${e - s + 1} 字节，实得 ${buf.length}`);
      return;
    }
    try {
      await fd.write(buf, 0, buf.length, s);
    } catch (err) {
      if (!fdOpen) return; // 关闭后的迟到写入：下载已在失败收场，静默丢弃
      firstError ??= err;
      return;
    }
    done[i] = true;
    written += buf.length;
    emit({ downloaded: written, total, percent: Math.min(100, Math.floor((written / total) * 100)), state: controller.paused ? 'paused' : 'downloading', filename });
  };
  try {
    const workers: Promise<void>[] = [];
    for (let i = 0; i < connections; i++) workers.push(runOne(i));
    await Promise.all(workers);
    // 重试环只在没有真实错误时进入；出错后已决定整体失败，继续重试只会
    // 把失败拖成死循环。
    while (done.includes(false) && !controller.aborted && !firstError) {
      if (controller.paused) await controller.waitWhilePaused();
      if (controller.aborted) break;
      for (let i = 0; i < connections; i++) if (!done[i]) await runOne(i);
    }
  } finally {
    await closeOnce();
  }
  if (firstError) throw firstError;
  if (controller.aborted && done.includes(false)) throw new Error('已取消');
  // 成功路径 written === total（每片都验过字节数）；返回真实写入量，
  // 不再拿 total 虚报。
  return written;
}

export async function downloadNative(ctx: NodeToolContext, url: string, outPath: string, opts: { connections: number; resume: boolean; controller: DownloadController; emit: (p: Partial<DownloadProgress>) => void; filename: string; proxy?: string }): Promise<{ ok: boolean; size?: number; via?: string; error?: string; expected?: number }> {
  try {
    const head = await getHead(ctx, url, opts.controller.signal, opts.proxy);
    const total = head.length ?? -1;
    const expected = total > 0 ? total : undefined;
    let startOffset = 0;
    if (opts.resume) {
      try {
        const st = await stat(outPath);
        startOffset = st.size;
        if (total > 0 && startOffset >= total) return { ok: true, size: startOffset, via: 'native-resume', expected };
      } catch {
        /* no partial yet */
      }
    }
    const canRange = head.acceptRanges && total > 0;
    const chunked = canRange && total > 1024 * 1024 && opts.connections > 1 && startOffset === 0;
    if (chunked) {
      try {
        const size = await ctx.downloadChunked(url, outPath, total, opts.connections, opts.controller, opts.emit, opts.filename, opts.proxy);
        return { ok: true, size, via: 'native-chunked', expected };
      } catch (e: unknown) {
        // 分块失败留下的是稀疏带洞文件：已写分片推高文件尺寸、洞在中途。
        // 所有兜底（curl -C -/wget -c/streamRange）都按尺寸续传，只补尾部
        // 不补洞；尺寸一旦填满 total，兜底拿到的 416 还会被当「无需续传」，
        // 带洞文件就此标成下载成功。删掉残缺件，所有兜底从零开始。
        await unlink(outPath).catch(() => {});
        if (opts.controller.paused || opts.controller.aborted) {
          const size = await streamRange(ctx, url, outPath, 0, opts.controller, opts.emit, total, opts.filename, opts.proxy);
          // 取消不再走成功路径：abort 下的 streamRange 立即返回 0，报 ok
          // 会把「用户取消」虚报成 0 字节成功。
          if (opts.controller.aborted && !opts.controller.paused) return { ok: false, error: (e as Error)?.message || '已取消' };
          return { ok: true, size, via: 'native-resume', expected };
        }
        return { ok: false, error: (e as Error)?.message };
      }
    }
    const size = await streamRange(ctx, url, outPath, startOffset, opts.controller, opts.emit, total, opts.filename, opts.proxy);
    return { ok: true, size, via: startOffset > 0 ? 'native-resume' : 'native', expected };
  } catch (e: unknown) {
    return { ok: false, error: (e as Error)?.message };
  }
}

/** Infer a download file name: URL basename first, refined by the server's
 * Content-Disposition header when present (best-effort, 8s budget). */
export async function inferDownloadFilename(ctx: NodeToolContext, url: string, proxy?: string): Promise<string> {
  let filename = '';
  try {
    filename = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  } catch {
    /* ignore */
  }
  try {
    const head = await getHead(ctx, url, AbortSignal.timeout(8000), proxy);
    if (head.disposition) filename = head.disposition;
  } catch {
    /* best-effort */
  }
  filename = (filename || 'download').replace(/[^\w.\-一-龥]+/g, '_');
  return filename || 'download';
}

export function commandExists(ctx: NodeToolContext, cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = spawn(process.platform === 'win32' ? 'where' : 'which', [cmd]);
    probe.on('error', () => resolve(false));
    probe.on('close', (code) => resolve(code === 0));
  });
}

/** 为 curl/aria2c/wget 构造带代理的环境变量（直连时返回 undefined，沿用原环境）。 */
export function proxyEnv(ctx: NodeToolContext, proxy?: string): NodeJS.ProcessEnv | undefined {
  if (!proxy) return undefined;
  return {
    ...process.env,
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    ALL_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    all_proxy: proxy,
  };
}

/** 轮询部分文件大小，向 UI 推送实时进度（curl/aria2c/wget 不原生上报进度，
 * 故通过 stat 落盘文件估算）。返回停止函数。 */
export function startDownloadProgressPoller(ctx: NodeToolContext, outPath: string, controller: DownloadController, emit: (p: Partial<DownloadProgress>) => void, filename: string): () => void {
  const timer = setInterval(() => {
    if (controller.aborted) {
      clearInterval(timer);
      return;
    }
    try {
      const size = statSync(outPath).size;
      emit({ downloaded: size, total: -1, percent: -1, speed: 0, state: 'downloading', filename });
    } catch {
      /* 部分文件尚未创建 */
    }
  }, 300);
  return () => clearInterval(timer);
}

export async function downloadViaCurl(ctx: NodeToolContext, url: string, outPath: string, opts: { resume: boolean; controller: DownloadController; emit: (p: Partial<DownloadProgress>) => void; filename: string; proxy?: string }): Promise<{ ok: boolean; size?: number; error?: string }> {
  const hasCurl = await commandExists(ctx, 'curl');
  if (!hasCurl) return { ok: false, error: 'curl 不可用' };
  return new Promise((resolve) => {
    const args = ['-L', '--retry', '3', '--retry-delay', '1', '-C', '-'];
    if (opts.proxy) args.push('--proxy', opts.proxy);
    args.push('-o', outPath, url);
    const child = spawn('curl', args, { signal: opts.controller.signal, env: proxyEnv(ctx, opts.proxy) } as { signal: AbortSignal; env: NodeJS.ProcessEnv });
    // Bun 1.4.3 Linux：子进程退出后 stdio 管道里滞留未读数据时，child
    // 'close' 事件永不触发——curl 往 stderr 写的进度条（几百字节）就足以
    // 卡死整条兜底链（2026-10 CI 实证：有 data 监听、-s 静默或 stdio
    // ignore 都正常，唯独有输出且无人读必挂；macOS/Windows 不复现）。
    // resume 排干两侧，close 恢复照常。
    child.stdout?.resume();
    child.stderr?.resume();
    const stop = startDownloadProgressPoller(ctx, outPath, opts.controller, opts.emit, opts.filename);
    child.on('error', (e) => {
      stop();
      resolve({ ok: false, error: e.message });
    });
    child.on('close', async (code) => {
      stop();
      if (code === 0) {
        try {
          const st = await stat(outPath);
          resolve({ ok: true, size: st.size });
        } catch {
          resolve({ ok: false, error: '无法读取下载文件' });
        }
      } else {
        resolve({ ok: false, error: `curl 退出码 ${code}` });
      }
    });
  });
}

export async function downloadViaAria2(ctx: NodeToolContext, url: string, outPath: string, opts: { controller: DownloadController; emit: (p: Partial<DownloadProgress>) => void; filename: string; proxy?: string }): Promise<{ ok: boolean; size?: number; error?: string }> {
  const hasAria2 = await commandExists(ctx, 'aria2c');
  if (!hasAria2) return { ok: false, error: 'aria2c 不可用' };
  return new Promise((resolve) => {
    const args = [
      '-x', '8', '-s', '8', '-k', '1M', '-c',
      '--max-tries=5', '--timeout=30', '--retry-wait=3',
      '--file-allocation=none', '--console-log-level=warn',
    ];
    if (opts.proxy) args.push('--all-proxy', opts.proxy);
    args.push('-d', dirname(outPath), '-o', basename(outPath), url);
    const child = spawn('aria2c', args, { signal: opts.controller.signal, env: proxyEnv(ctx, opts.proxy) } as { signal: AbortSignal; env: NodeJS.ProcessEnv });
    // 同 downloadViaCurl：Bun 1.4.3 Linux 下无人读的 stdio 管道会让
    // 'close' 永不触发，aria2c 的控制台输出更多，更是必挂。
    child.stdout?.resume();
    child.stderr?.resume();
    const stop = startDownloadProgressPoller(ctx, outPath, opts.controller, opts.emit, opts.filename);
    child.on('error', (e) => {
      stop();
      resolve({ ok: false, error: e.message });
    });
    child.on('close', async (code) => {
      stop();
      if (code === 0) {
        try {
          const st = await stat(outPath);
          resolve({ ok: true, size: st.size });
        } catch {
          resolve({ ok: false, error: '无法读取下载文件' });
        }
      } else {
        resolve({ ok: false, error: `aria2c 退出码 ${code}` });
      }
    });
  });
}

export async function downloadViaWget(ctx: NodeToolContext, url: string, outPath: string, opts: { controller: DownloadController; emit: (p: Partial<DownloadProgress>) => void; filename: string; proxy?: string }): Promise<{ ok: boolean; size?: number; error?: string }> {
  const hasWget = await commandExists(ctx, 'wget');
  if (!hasWget) return { ok: false, error: 'wget 不可用' };
  return new Promise((resolve) => {
    const args = ['-c', '-q', '--tries=5', '--timeout=30', '-O', outPath, url];
    const child = spawn('wget', args, { signal: opts.controller.signal, env: proxyEnv(ctx, opts.proxy) } as { signal: AbortSignal; env: NodeJS.ProcessEnv });
    // 同 downloadViaCurl：Bun 1.4.3 Linux 下无人读的 stdio 管道会让
    // 'close' 永不触发（wget -q 时输出少但残留仍足以踩雷）。
    child.stdout?.resume();
    child.stderr?.resume();
    const stop = startDownloadProgressPoller(ctx, outPath, opts.controller, opts.emit, opts.filename);
    child.on('error', (e) => {
      stop();
      resolve({ ok: false, error: e.message });
    });
    child.on('close', async (code) => {
      stop();
      if (code === 0) {
        try {
          const st = await stat(outPath);
          resolve({ ok: true, size: st.size });
        } catch {
          resolve({ ok: false, error: '无法读取下载文件' });
        }
      } else {
        resolve({ ok: false, error: `wget 退出码 ${code}` });
      }
    });
  });
}

export async function downloadViaFetch(ctx: NodeToolContext, url: string, outPath: string, controller: DownloadController, emit: (p: Partial<DownloadProgress>) => void, proxy?: string): Promise<{ ok: boolean; size?: number; error?: string }> {
  try {
    const res = await cliFetch(url, { signal: controller.signal, headers: downloadHeaders(ctx, url) });
    if (!res.ok || !res.body) return { ok: false, error: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 50 * 1024 * 1024) return { ok: false, error: '文件过大，fetch 兜底仅支持小文件' };
    await writeFile(outPath, buf);
    emit({ downloaded: buf.length, total: buf.length, percent: 100, speed: 0, state: 'done' });
    return { ok: true, size: buf.length };
  } catch (e: unknown) {
    return { ok: false, error: (e as Error)?.message };
  }
}

/** 对**单个** URL 跑完整条下载链（native → curl → aria2c → wget → fetch），
 *  返回首个成功或聚合错误。抽出成方法是为了让 S2 改写能在原 URL 与镜像
 *  端点之间复用同一条链，而不是各写一份。 */
export async function downloadChain(ctx: NodeToolContext, url: string, outPath: string, opts: { connections: number; resume: boolean; controller: DownloadController; emit: (p: Partial<DownloadProgress>) => void; filename: string; proxy?: string }): Promise<{ ok: boolean; size?: number; via?: string; error?: string; expected?: number }> {
  const errors: string[] = [];
  const native = await downloadNative(ctx, url, outPath, opts);
  if (native.ok) return { ...native, via: native.via ?? 'native' };
  errors.push(native.error ?? '');
  const curl = await downloadViaCurl(ctx, url, outPath, opts);
  if (curl.ok) return { ...curl, via: 'curl' };
  errors.push(curl.error ?? '');
  const aria2 = await downloadViaAria2(ctx, url, outPath, opts);
  if (aria2.ok) return { ...aria2, via: 'aria2c' };
  errors.push(aria2.error ?? '');
  const wget = await downloadViaWget(ctx, url, outPath, opts);
  if (wget.ok) return { ...wget, via: 'wget' };
  errors.push(wget.error ?? '');
  const fetched = await downloadViaFetch(ctx, url, outPath, opts.controller, opts.emit, opts.proxy);
  if (fetched.ok) return { ...fetched, via: 'fetch' };
  errors.push(fetched.error ?? '');
  return { ok: false, error: errors.filter(Boolean).join('；') || '未知错误' };
}

export function downloadOk(ctx: NodeToolContext, outPath: string, size: number, duration: number, via: string, toolCallId: string, expected?: number, rewrite?: { from: string; to: string; rule: string }): ToolResult {
  // Known content-length but a shorter file → the transfer did not complete
  // cleanly; surface it (informational, not a hard failure).
  const sizeMismatch = typeof expected === 'number' && expected > 0 && size < expected;
  const summary: Record<string, unknown> = { kind: 'download', path: outPath, size, durationMs: duration, via };
  if (sizeMismatch) summary.sizeMismatch = true;
  // S2 单请求改写：成功时如实标注「实际是从镜像端点取的」，不让字节等价被
  // 静默默认成「就是原站给的」。
  if (rewrite) summary.rewrite = rewrite;
  downloadHub.emitProgress(toolCallId, { downloaded: size, total: size, percent: 100, speed: 0, state: 'done', filename: basename(outPath), via });
  return { id: toolCallId, toolName: 'download_file', result: JSON.stringify(summary), success: true, duration };
}

export async function handleDownloadFile(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number, toolCallId: string): Promise<ToolResult> {
  const url = String(args.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) return ctx.fail(null, start, '请提供以 http(s):// 开头的下载链接');
  // Host circuit breaker: a known-dead download source fails instantly.
  if (hostBlocked(url)) return ctx.fail(null, start, blockedHostMessage(url));

  const proxyArg = typeof args.proxy === 'string' ? args.proxy.trim() : '';
  const { proxy } = resolveDownloadProxy(ctx, url, proxyArg);

  const destination = typeof args.destination === 'string' ? args.destination.trim() : '';
  const filenameArg = typeof args.filename === 'string' ? args.filename.trim() : '';
  const connections = Math.max(1, Math.min(16, Number(args.connections) || 4));
  const resume = args.resume !== false;

  const home = homedir();
  const outDir = resolveDownloadOutDir(destination, home, process.cwd());

  // File name: explicit arg \u2192 URL basename refined by the server's
  // Content-Disposition header (best-effort) \u2192 'download'.
  let filename = filenameArg;
  if (!filename) {
    filename = await inferDownloadFilename(ctx, url, proxy);
  }
  if (!filename) filename = 'download';
  const outPath = join(outDir, filename);
  await mkdir(outDir, { recursive: true });

  const controller = downloadHub.registerController(toolCallId);
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
  const emit = (p: Partial<DownloadProgress>): void =>
    downloadHub.emitProgress(toolCallId, { downloaded: 0, total: -1, percent: -1, speed: 0, state: 'downloading', filename, ...p } as DownloadProgress);

  try {
    // 打通优先：先穷尽出口路线的 75% 预算（首选 → 反向 → 首选·退避重试），
    // 镜像只是之后的兜底——不再一上来就绕开目标主机。
    const routePlan = unblockAttemptsBeforeMirror(url, proxy);
    let allErrors = '';
    for (let i = 0; i < routePlan.length; i++) {
      const attempt = routePlan[i]!;
      const chain = await ctx.downloadChain(url, outPath, { connections, resume, controller, emit, filename, proxy: attempt.proxyUrl });
      if (chain.ok) {
        recordNetOutcome(url, attempt.route, true);
        return downloadOk(ctx, outPath, chain.size ?? 0, Date.now() - start, chain.via ?? 'native', toolCallId, chain.expected);
      }
      const err = chain.error ?? '';
      allErrors = allErrors ? `${allErrors}；[${attempt.route}${attempt.retry ? '·重试' : ''}] ${err}` : err;
      recordNetOutcome(url, attempt.route, false);
      // 非网络类失败（404/403）：换出口答不出同一份字节，直接收场。
      if (!isNetworkError(err)) break;
    }
    // 出口预算用尽仍不行 → 字节一致的镜像端点兜底（仅限网络类失败）。
    const rw = primaryRewrite(url);
    if (rw && isNetworkError(allErrors)) {
      const chain = await ctx.downloadChain(rw.url, outPath, { connections, resume, controller, emit, filename, proxy: routePlan[0]!.proxyUrl });
      if (chain.ok) {
        recordNetSuccess(rw.url);
        return downloadOk(ctx, outPath, chain.size ?? 0, Date.now() - start, chain.via ?? 'native', toolCallId, chain.expected,
          { from: url, to: rw.url, rule: rw.rule });
      }
      allErrors = `${allErrors}；[镜像 ${rw.url}] ${chain.error ?? ''}`;
      // 镜像自己也网络失败：把镜像主机一并计入熔断，下一次别再扑上去。
      if (isNetworkError(chain.error ?? '')) recordNetFailure(rw.url);
    }
    // 全部尝试都失败：移除进度条（失败的下载不应残留进度条，仅成功下载保留）。
    downloadHub.clearProgress(toolCallId);
    allErrors = allErrors || '未知错误';
    if (isNetworkError(allErrors)) {
      const { tripped } = recordNetFailure(url);
      return ctx.fail(null, start, tripped ? blockedHostMessage(url, allErrors) : netFailureHint(url, allErrors));
    }
    return ctx.fail(null, start, `下载失败：${allErrors}`);
  } catch (err: unknown) {
    // 异常同样清理进度条。
    downloadHub.clearProgress(toolCallId);
    return ctx.fail(null, start, `下载异常：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    downloadHub.dispose(toolCallId);
  }
}
