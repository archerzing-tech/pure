// src/adapter/node/fileTools.ts
// 文件类工具处理器：读/写/编辑/搜索/查找/列目录/创建/文档/对比/批量替换。
// 从 NodeToolAdapter.ts 拆出（P4-1），行为不变；首位多接 ctx 上下文。

import { basename, dirname, isAbsolute, join, normalize, resolve as pathResolve, relative as pathRelative, sep } from 'node:path';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, stat, writeFile, readFile, rename, unlink, mkdir, rm, appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition } from '../../shared/types';
import { readFileHeadFooter, readFileHeadSlice, readFileRangeFooter, readFileRangeSlice } from '../../shared/readFileHead';
import { formatEditHunk, formatNumberedLines, lineRangeAt, stripLineNumberGutter } from '../../shared/lineGutter';
import { formatSymbolOutline } from '../../shared/symbolOutline';
import { generateDocument } from '../../shared/docGen';
import { formatBaselineFindings, pageBaselineCheck } from '../../shared/pageBaselineCheck';
import { BACKGROUND_LOG_MISS_HINT, buildBackgroundLaunchPlan, buildBackgroundResult, buildWrapperScript, isBackgroundLogPath } from '../../shared/backgroundCommand';
import { IMAGE_READ_MAX_BYTES, imageMimeForPath, sniffImageMime } from '../../shared/imageFiles';
import { classifyRewrite, rewriteRefusal } from '../../shared/rewriteGate';
import { extractFileText, decodeTextBytes, looksBinary, MAX_SEARCH_FILE_BYTES } from './fileText';
import { editStringNotFoundError, findEditMatch, type EditMatch } from '../../shared/editMatch';
import { isThirdPartyPath, THIRD_PARTY_DIR_NAMES } from '../../shared/thirdPartyScope';
import { TypeDiagnosticsService, formatTypeDiagnostics } from './typeDiagnostics';
import type { NodeToolContext } from './toolContext';
import { IS_WINDOWS, DEFAULT_MAX_LIST_RESULTS, ABSOLUTE_MAX_LIST_RESULTS, tokenizeFindQuery, resolveDocumentPath, statSafeSize } from './shared';
import { createAbortController } from './runtime';
import { canonicalReadPath, fileReadFingerprint, invalidateFileReadCache, lookupFileReadCache, rememberFileReadCache } from './fileReadCache';

// ── Tool handlers ──

export async function handleReadFile(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const path = await ctx.resolve(String(args.path));
  // 行号 gutter（2026-11-22）：正文默认带 `N→` 坐标系；outline 自带行号不
  // 重复加，空文件与显式 lineNumbers:false 保持旧形态。
  const numbered = args.lineNumbers !== false;

  if (!existsSync(path)) {
    // 后台日志的引用悬空（见 BACKGROUND_LOG_MISS_HINT）：给结构化出路，别让
    // 模型对同一路径反复重试绕圈。
    if (isBackgroundLogPath(String(args.path))) {
      return ctx.fail(null, start, `read_file: ${BACKGROUND_LOG_MISS_HINT}`);
    }
    return ctx.fail(null, start, `File not found: ${String(args.path)}`);
  }

  let meta: ReturnType<typeof statSync>;
  try {
    meta = statSync(path);
  } catch {
    if (isBackgroundLogPath(String(args.path))) {
      return ctx.fail(null, start, `read_file: ${BACKGROUND_LOG_MISS_HINT}`);
    }
    return ctx.fail(null, start, `File not found: ${String(args.path)}`);
  }
  if (meta.isDirectory()) {
    // 目录不报错（2026-10-22）：模型经常只把 path 精确到目录层——过去
    // 报「是目录，请用 list_files」等于整轮白跑 + 一次空转往返。这里
    // 直接以 list_files 同款非递归格式给出目录内容，一次往返就能继续。
    return readDirectoryListing(ctx, path, String(args.path), start);
  }

  // 图片视觉输入（电脑端操作能力 P2）：read_file 读本机图片直接走
  // ToolResult.images 通道（screenshot 的 W4-2 回路同款），模型亲眼看到
  // 图，不经过文本抽取。startLine/endLine 对图片无意义，忽略。
  const imageMime = imageMimeForPath(path);
  if (imageMime) {
    if (meta.size > IMAGE_READ_MAX_BYTES) {
      return ctx.fail(null, start, `read_file: 图片 ${(meta.size / 1024 / 1024).toFixed(1)}MB 超过视觉读取上限 ${Math.round(IMAGE_READ_MAX_BYTES / 1024 / 1024)}MB。先用 execute_command 压缩再读：macOS 'sips -Z 1600 <path> --out <smaller.png>'，Windows PowerShell 用 System.Drawing 缩放。`);
    }
    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    // 签名才是判据（2026-11-23 大屏 A/B）：扩展名 .png 的下载物常是 HTML/XML
    // 错误页，当图片附进请求会让端点回 400 并终止整轮。这类文件按文本读出
    // 来反而有用——错误体里就写着为什么没下到。
    const sniffed = sniffImageMime(bytes);
    if (!sniffed) {
      const { text: body, note } = await extractFileText(bytes, path);
      const readable = body.trim();
      ctx.readPaths.add(path);
      return {
        id: `tool_${Date.now()}`,
        toolName: 'read_file',
        result: `read_file: '${String(args.path)}' 的扩展名是图片（${imageMime}），但内容不是可解码的图片（签名不匹配；下载失败时错误页常被原样存成图片名）。已按文本读取，未作为图片附给模型：\n\n${readable || note || '(binary or empty)'}`,
        success: true,
        duration: Date.now() - start,
      };
    }
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const dataUrl = `data:${sniffed};base64,${btoa(binary)}`;
    return {
      id: `tool_${Date.now()}`,
      toolName: 'read_file',
      result: `[image: ${String(args.path)} — ${sniffed}, ${(meta.size / 1024).toFixed(0)}KB — returned as a visible image attachment]`,
      success: true,
      duration: Date.now() - start,
      images: [{ dataUrl, mimeType: sniffed, path, sizeBytes: meta.size }],
    };
  }

  if (meta.size > ctx.maxFileSize) {
    // Points at code_searcher, not search_files: the model-facing tool list
    // deliberately hides search_files (superseded), and a recommendation the
    // model cannot follow ends in "Unknown tool".
    return ctx.fail(null, start, `read_file: 文件 ${(meta.size / 1024 / 1024).toFixed(0)}MB 超过读取上限 ${Math.round(ctx.maxFileSize / 1024 / 1024)}MB；可以改用 code_searcher 搜索其中的内容，或用 execute_command 分段读取。`);
  }

  // 缓存 key 用解析并规范化的绝对路径；指纹只查文件元数据，不读盘。
  const canonical = canonicalReadPath(path);
  const fingerprint = fileReadFingerprint(path);
  const cachedText = fingerprint ? lookupFileReadCache(canonical, fingerprint) : undefined;
  const withCacheMeta = (result: ToolResult): ToolResult => ({
    ...result,
    // 首次读也带规范化路径：引擎据此区分同回合/跨回合命中文案，不做命中判定。
    readCachePath: canonical,
    ...(cachedText !== undefined ? { readCacheHit: true as const } : {}),
  });

  // A3 同刀（Rust read_text_range_prefix 镜像）：显式行范围（start+end 都给）
  // 先试流式首窗——40MB 日志只取 1000–1200 行时不必整份读/解码/切分。返回
  // null（容器格式 / 窗口碰首行 / EOF 早于窗口结束 / 拿不准）回退全文路径。
  const rangeStart = typeof args.startLine === 'number' ? Math.max(1, args.startLine) : null;
  const rangeEnd = typeof args.endLine === 'number' ? Math.max(1, args.endLine) : null;

  // 倒置范围（startLine > endLine）不能静默返回空片：模型拿到空结果会浪费一次
  // 调用并再次重读（2027-01-01 游戏实测 startLine=50,endLine=40）。
  if (args.outline !== true && rangeStart !== null && rangeEnd !== null && rangeStart > rangeEnd) {
    return ctx.fail(null, start, `read_file: invalid range startLine=${rangeStart} > endLine=${rangeEnd} — both are 1-indexed and endLine must be >= startLine.`);
  }

  let text: string;
  if (cachedText !== undefined) {
    text = cachedText || '(empty file)';
  } else {
    // outline 是全文语义：行范围对它无意义（schema 已写明忽略），不能走窗口捷径。
    if (args.outline !== true && rangeStart !== null && rangeEnd !== null) {
      const windowed = await readTextRangeWindow(ctx, path, rangeStart, rangeEnd);
      if (windowed !== null) {
        return explicitRangeResult(ctx, windowed.split('\n'), rangeStart, start, numbered);
      }
    }

    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    const { text: extracted, note } = await extractFileText(bytes, path);
    const trimmed = extracted.trim();
    if (!trimmed && note) {
      return ctx.fail(null, start, `read_file: '${String(args.path)}' — ${note}`);
    }
    if (!trimmed) {
      text = '(empty file)';
    } else {
      text = trimmed;
      // 缓存解码后的完整正文（trim 口径与后续格式化一致）；目录/图片/超限/
      // 不可解码在上面已分别返回，不会误缓存。
      if (fingerprint) rememberFileReadCache(canonical, fingerprint, trimmed);
    }
  }
  // 读前门的凭据：目录与图片在上面的分支已经返回，这里只记真正看过内容的
  // 文件。outline 也算看过（模型至少知道结构与行号）。
  ctx.readPaths.add(path);

  // 符号大纲（2026-11-17）：整份读进来后只回声明行 + 行号。放在范围分支之前
  // ——outline 是全文语义，startLine/endLine 对它没有意义（schema 已写明）。
  if (args.outline === true) {
    return withCacheMeta({
      id: `tool_${Date.now()}`,
      toolName: 'read_file',
      result: formatSymbolOutline(String(args.path), text),
      success: true,
      duration: Date.now() - start,
    });
  }

  const lines = text.split('\n');

  // 给了范围就走显式分支（含「范围=整个文件」——与 Rust 侧
  // slice_read_file_text 的任一给出即显式语义对齐，旧版这里整个文件范围
  // 会掉进头部路径，两端分叉）：小范围逐字给；行内超长 / 超预算才截断加
  // 标记脚注（explicitRangeResult，与 Rust finish_explicit_range 镜像）。
  if (rangeStart !== null || rangeEnd !== null) {
    const startLine = rangeStart ?? 1;
    const endLine = rangeEnd !== null ? Math.min(rangeEnd, lines.length) : lines.length;
    return withCacheMeta(explicitRangeResult(ctx, lines.slice(startLine - 1, endLine), startLine, start, numbered));
  }

  // 刀 D1（2026-10-10）真杠杆：默认（未给范围）大文件只回头部切片 + 总行数
  // + 建议范围，不做硬截断——小文件零变化，真大文件不再整份进上下文逼出
  // 引擎 40k 盲截（截掉的尾巴连总行数都不知道）。头部预算按引擎
  // capToolResult 的 40k chars 留足余量，脚注在引擎截断下也能存活。
  const head = readFileHeadSlice(lines);
  if (head.count < lines.length) {
    // 首行超长（单行 JSON / minified JS）时 count=0 但 text 非空：脚注换成
    // "行号续读不可用"的出路文案，别再报"以上是前 0 行"把正文吞掉。
    return withCacheMeta({
      id: `tool_${Date.now()}`,
      toolName: 'read_file',
      result: `${numbered ? formatNumberedLines(head.text.split('\n'), 1) : head.text}\n\n${readFileHeadFooter(head.count, lines.length, head.partialFirstLine)}`,
      success: true,
      duration: Date.now() - start,
    });
  }

  return withCacheMeta({
    id: `tool_${Date.now()}`,
    toolName: 'read_file',
    result: numbered && text !== '(empty file)' ? formatNumberedLines(lines, 1) : text,
    success: true,
    duration: Date.now() - start,
  });
}

/**
 * 显式范围的统一出口（readFileRangeSlice 单源）：小范围且无行内超长时
 * 逐字等于原始 join（语义零漂移）；行内超长截断加标记；整体超预算按行
 * 截断并追加续读脚注——否则范围请求大到撞引擎 40k 盲截时，盲截 notice
 * 的「请用 startLine/endLine」对刚做过这件事的模型是循环指路。
 */
export function explicitRangeResult(ctx: NodeToolContext, rangeLines: string[], rangeStartLine: number, start: number, numbered: boolean): ToolResult {
  const slice = readFileRangeSlice(rangeLines);
  // 行号加在预算判定之后：先按原字符预算决定显示几行，再补 gutter——
  // 否则每行多出的 5-7 个字符会让同一个文件在不同开关下切出不同行数。
  const body = numbered ? formatNumberedLines(slice.text.split('\n'), rangeStartLine) : slice.text;
  const text = slice.shownLines < slice.totalLines
    ? `${body}\n\n${readFileRangeFooter(rangeStartLine, slice.shownLines, slice.totalLines)}`
    : body;
  return {
    id: `tool_${Date.now()}`,
    toolName: 'read_file',
    result: text,
    success: true,
    duration: Date.now() - start,
  };
}

/** 这些格式的正文必须整份参与解析（zip 目录 / pdf 流 / rtf / OLE），不能
 * 按行切窗；含 NUL 的字节连「按 0x0A 分行」都不成立。与 Rust
 * needs_full_extraction 逐字镜像，改必须同步。 */
export function needsFullExtraction(ctx: NodeToolContext, head: Buffer, ext: string): boolean {
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return true;
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))) return true;
  if (head.subarray(0, 4).toString('latin1') === '%PDF') return true;
  if (head.subarray(0, 5).toString('latin1') === '{\\rtf') return true;
  if (head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return true;
  if (head.includes(0)) return true;
  return ['pdf', 'rtf', 'docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm', 'odt', 'ods', 'odp', 'doc', 'xls', 'ppt'].includes(ext);
}

/**
 * A3 同刀（Rust read_text_range_prefix 镜像）：显式行范围的流式首窗读取。
 *
 * 语义对齐全文路径（`text.trim()` 后的 1 基行号、含端点、起点越界返回
 * 空串）。与 Rust 同款回退规则：窗口碰首行（首行可能被 trim() 吃掉前导
 * 空白，逐字比对拿不准）、EOF 早于窗口结束（尾部空白行会被全文路径的
 * trim() 裁掉，同样拿不准）、容器格式 / 二进制、8KB 前缀全空白——一律
 * 返回 null 回退全文路径，宁慢不错。
 *
 * 逐行独立解码（decodeTextBytes）：多字节序列不含 0x0A，按字节分行再解码
 * 与整份解码等价——Rust A3 同判据（真机已验）。
 */
export async function readTextRangeWindow(ctx: NodeToolContext, path: string, start: number, end: number): Promise<string | null> {
  if (start > end) return '';
  if (start <= 1) return null; // 窗口碰首行：trim 前缀差拿不准，回退
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  const PROBE_BYTES = 8 * 1024;
  try {
    // 探测用独立句柄读 8KB 魔数/空白判断（与 Rust 同款：探测读掉的字节
    // 不参与下面的行号）。
    const probe = Buffer.alloc(PROBE_BYTES);
    const handle = await open(path, 'r');
    let probed = 0;
    try {
      probed = (await handle.read(probe, 0, PROBE_BYTES, 0)).bytesRead;
    } finally {
      await handle.close();
    }
    const head = probe.subarray(0, probed);
    if (needsFullExtraction(ctx, head, ext)) return null;
    if (decodeTextBytes(head).trimStart().length === 0 && probed >= PROBE_BYTES) return null;

    const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
    let buf = Buffer.alloc(0);
    let logicalLine = 0;
    let skippingLeadingBlanks = true;
    const kept: string[] = [];
    let done = false;
    try {
      for await (const chunk of stream) {
        buf = Buffer.concat([buf, chunk as Buffer]);
        let idx: number;
        while ((idx = buf.indexOf(0x0a)) !== -1) {
          let lineBytes = buf.subarray(0, idx);
          buf = buf.subarray(idx + 1);
          if (lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d) {
            lineBytes = lineBytes.subarray(0, lineBytes.length - 1);
          }
          const decoded = decodeTextBytes(lineBytes);
          if (skippingLeadingBlanks) {
            // 前导空白行会被全文路径的 trim() 吃掉：行号整体前移。
            if (decoded.trim() === '') continue;
            skippingLeadingBlanks = false;
          }
          logicalLine++;
          if (logicalLine < start) continue;
          kept.push(decoded);
          if (logicalLine >= end) {
            done = true;
            break;
          }
        }
        if (done) break;
      }
    } finally {
      stream.destroy();
    }
    // EOF 早于窗口结束：尾部 trim 语义拿不准，回退全文路径（Rust 同款）。
    if (!done) return null;
    return kept.join('\n');
  } catch {
    return null; // 读不到 / 探测失败：回退全文路径，让它给出结构化报错
  }
}

/**
 * read_file打到目录时的降级路径：给出目录一级内容（与 list_files 非递归
 * 同款式：排序 + 截断上限 + 截断脚注）。返回 success=true——这不是错误，
 * 是模型少跑一轮就能用上的信息。CLI(Node)与 GUI(Rust read_file_impl)
 * 两侧语义必须一致，改哪边都同步另一边。
 */
export function readDirectoryListing(ctx: NodeToolContext, path: string, displayPath: string, start: number): ToolResult {
  const DIR_LISTING_MAX = 2000;
  const entries = readdirSync(path, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
  const truncated = entries.length > DIR_LISTING_MAX;
  const items = entries.slice(0, DIR_LISTING_MAX);
  const listing = items.length > 0 ? items.join('\n') : '(empty directory)';
  const head = `[read_file：'${displayPath}' 是目录，以下为其内容${truncated ? `（前 ${DIR_LISTING_MAX} 项）` : ''}；读具体文件请在 path 补全到文件名。]`;
  const footnote = truncated ? `\n\n[截断] 仅显示前 ${DIR_LISTING_MAX} 项；目录还有更多内容，请缩小 path 或用 list_files 的 pattern 过滤。` : '';
  return {
    id: `tool_${Date.now()}`,
    toolName: 'read_file',
    result: `${head}\n\n${listing}${footnote}`,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleWriteFile(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  // 缺字段不能 String(undefined) 后写成名为 undefined 的文件并回报成功。
  const pathArg = typeof args.path === 'string' ? args.path : '';
  const content = typeof args.content === 'string' ? args.content : '';
  if (!pathArg.trim()) return ctx.fail(null, start, 'write_file requires a non-empty string "path" argument.');
  if (typeof args.content !== 'string') return ctx.fail(null, start, 'write_file requires a string "content" argument.');
  const path = await ctx.resolve(pathArg);
  const append = args.append === true;
  // 读前门（2026-11-22）：覆写一个本会话没读过的已有文件，会静默丢掉模型
  // 从未见过的内容（配置、导出、测试）。新建、追加、显式 overwrite:true 不
  // 受此门限制。
  if (!append && args.overwrite !== true && existsSync(path) && !ctx.readPaths.has(path)) {
    return ctx.fail(
      null,
      start,
      `write_file refused: ${pathArg} already exists and has not been read in this session. Read it first with read_file (then edit_file for a targeted change), or pass overwrite:true to replace the whole file.`,
    );
  }
  const batch = await ctx.captureWriteBatch('write_file', [pathArg]);
  // 局部改动硬闸：上面的读前门只挡「没读过」，模型传 overwrite:true 就能绕过，
  // 然后照样把几乎一样的全文重发一遍——那本来是 edit_file 的活。用撤销快照里的
  // 磁盘旧内容算改动比例，只拦「只改了一小段」；整体重写照常放行，不误伤。
  if (!append) {
    const verdict = classifyRewrite(batch.entries[0]?.content, content);
    if (verdict.blocked) return ctx.fail(null, start, rewriteRefusal(pathArg, verdict));
  }
  // 整份重写已读过的文件（2026-11-23 一次性 CLI 判例）：模型只改一个函数
  // 也用 write_file 把全文重发一遍，文件一大就是几千 token 的一轮。事实放在
  // 结果里，让下一次改动看见；不拦，重写仍有正当场景。
  const wholeFileRewriteOfKnown = !append && existsSync(path) && ctx.readPaths.has(path);

  // Ensure parent directory exists
  const dir = dirname(path);
  if (dir && dir !== path) {
    await mkdir(dir, { recursive: true });
  }

  if (append) await appendFile(path, content);
  else await Bun.write(path, content);
  // 写入口定向失效：覆盖同毫秒内写到相同大小这种指纹看不出的写入。
  invalidateFileReadCache(path);
  ctx.readPaths.add(path);
  const undoAvailable = await ctx.tryFinishWriteBatch(batch, [pathArg]);

  // 编辑后即时诊断（2026-12-01）：write_file 写入后同步拿增量诊断，让模型立刻看到。
  const diagInfo = await diagnoseAfterWrite(ctx, path);

  // 累计锚点（2026-11-17 大文件分段写判例）：append 分段写是教过的策略，
  // 但结果只报本次字节数——模型续写时不知道文件已有多大、还差多少。
  // 「file now M bytes」就是那个锚。
  let sizeNote = '';
  try {
    sizeNote = ` (file now ${statSync(path).size} bytes)`;
  } catch { /* 写后 stat 失败不连累结果 */ }

  // 页面底线自检（2026-11-24 对拍落地刀）：HTML/CSS 交付物的机械可判底线
  // （aria/焦点环/reduced-motion/对比度）随返回体注入发现。感知非闸门：
  // 修不修由模型裁决，绝不拦截写入。
  const baseline = append ? '' : formatBaselineFindings(pageBaselineCheck(String(args.path), content));

  return {
    id: `tool_${Date.now()}`,
    toolName: 'write_file',
    result: `${append ? 'Appended' : 'Wrote'} ${content.length} bytes to ${String(args.path)}${sizeNote}${wholeFileRewriteOfKnown ? ' (whole-file rewrite of a file you had already read — for the next targeted change, edit_file sends only the diff)' : ''}${undoAvailable ? '' : ' (当前写入未提供撤销快照)'}${baseline}${diagInfo}`,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleEditFile(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const pathArg = String(args.path);
  const path = await ctx.resolve(pathArg);
  // 允许模型把带行号的显示层整块复制进 oldString/newString：只有整块都带
  // gutter 才剥离（判据见 shared/lineGutter.ts）。
  const oldStr = stripLineNumberGutter(String(args.oldString)) ?? String(args.oldString);
  const newStr = stripLineNumberGutter(String(args.newString)) ?? String(args.newString);
  const allowMultiple = Boolean(args.allowMultiple);

  const file = Bun.file(path);
  if (!(await file.exists())) {
    return ctx.fail(null, start, `File not found: ${String(args.path)}`);
  }

  const text = await file.text();
  const match = findEditMatch(text, oldStr);
  if (!match) {
    return ctx.fail(null, start, editStringNotFoundError(String(args.path), oldStr), 'edit_file');
  }

  const occurrences = match.normalizedText.split(match.normalizedOld).length - 1;
  if (occurrences > 1 && !allowMultiple) {
    return ctx.fail(null, start, `Found ${occurrences} occurrences of the string. Set allowMultiple:true to replace all, or provide more context to narrow the match.`);
  }

  const replacement = match.lineEnding === 'crlf' ? newStr.replace(/\r?\n/g, '\r\n') : newStr.replace(/\r\n/g, '\n');
  const newText = allowMultiple
    ? match.text.replaceAll(match.old, replacement)
    : match.text.slice(0, match.index) + replacement + match.text.slice(match.index + match.old.length);
  const batch = await ctx.captureWriteBatch('edit_file', [pathArg]);
  await Bun.write(path, newText);
  invalidateFileReadCache(path);
  const undoAvailable = await ctx.tryFinishWriteBatch(batch, [pathArg]);

  // 改动回显（2026-11-22）：只回「替换了几处」时，模型无法确认改在了预期
  // 位置，只能再读一遍；给它带行号的 ±3 行窗口，这一轮就读得回来。
  const range = lineRangeAt(newText, match.index, replacement);
  const hunk = formatEditHunk(newText, range.startLine, range.endLine);
  // 编辑后即时诊断：拿当前文件的增量诊断并追加到返回体，让模型每次编辑后立刻看到错误。
  const diagInfo = await diagnoseAfterWrite(ctx, path);
  return {
    id: `tool_${Date.now()}`,
    toolName: 'edit_file',
    result: `Replaced ${allowMultiple ? occurrences : 1} occurrence(s) in ${pathArg} (now ${newText.split('\n').length} lines)${match.lineEnding === 'crlf' ? ' (matched CRLF line endings)' : ''}${undoAvailable ? '' : ' (当前写入未提供撤销快照)'}.\nChanged region:\n${hunk}${diagInfo}`,
    success: true,
    duration: Date.now() - start,
  };
}

/** 编辑后/写入后同步诊断（2026-12-01）。按文件后缀用 tsserver/pyright/go vet/cargo check
 *  取增量诊断，把结果拼接到 ToolResult 的 result 字符串尾部。出错或不可用时
 *  返回空字符串，不阻断编辑结果。 */
export async function diagnoseAfterWrite(ctx: NodeToolContext, path: string): Promise<string> {
  try {
    const result = await ctx.typeDiagnostics.diagnoseFile(path);
    if (result.provider === 'none' || result.diagnostics.length === 0) return '';
    const formatted = formatTypeDiagnostics(result);
    if (!formatted) return '';
    return `\n${formatted}`;
  } catch {
    return '';
  }
}

export async function handleSearchFiles(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const pattern = String(args.pattern);
  const pathArg = args.path ? String(args.path) : '';
  const searchDir = pathArg.trim() ? await ctx.resolve(pathArg) : await ctx.resolve('.');

  if (!existsSync(searchDir)) {
    return ctx.fail(null, start, `search_files: '${pathArg || '.'}' 不存在。若这是 Windows 绝对路径，请确认路径拼写正确且磁盘上确实存在。`);
  }

  const max = Math.min(Math.max(1, typeof args.maxResults === 'number' ? Math.floor(args.maxResults) : 50), 500);
  const ignoreCase = args.caseSensitive !== true;
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;

  const results: string[] = [];
  const skipped: string[] = [];

  // Search one file: extract text via the format-aware engine (PDF/DOCX/
  // XLSX/GBK text now searchable), report skip reasons instead of silently
  // ignoring unreadable files.
  const searchOneFile = async (entryPath: string, base: string): Promise<void> => {
    let meta: ReturnType<typeof statSync>;
    try {
      meta = statSync(entryPath);
    } catch {
      skipped.push(`${basename(entryPath)}（无法读取文件信息）`);
      return;
    }
    if (!meta.isFile()) return;
    if (meta.size > MAX_SEARCH_FILE_BYTES) {
      skipped.push(`${basename(entryPath)}（文件 ${(meta.size / 1024 / 1024).toFixed(1)}MB 超过搜索上限 32MB）`);
      return;
    }
    const bytes = new Uint8Array(await Bun.file(entryPath).arrayBuffer());
    const { text: fileText, note } = await extractFileText(bytes, entryPath);
    if (!fileText.trim() && note) {
      skipped.push(`${basename(entryPath)}（${note}）`);
      return;
    }
    const relPath = pathRelative(base, entryPath) || basename(entryPath);
    for (const [idx, line] of fileText.split('\n').entries()) {
      if (results.length >= max) break;
      const hay = ignoreCase ? line.toLowerCase() : line;
      if (hay.includes(needle)) {
        results.push(`${relPath}:${idx + 1}: ${line.trim()}`);
      }
    }
  };

  // A `path` pointing at a single FILE searches that file directly — models
  // often point search_files at the document they think contains the answer.
  if (statSync(searchDir).isFile()) {
    const base = dirname(searchDir);
    await searchOneFile(searchDir, base);
  } else {
    let fileGlob = String(args.filePattern || '**/*');
    // Models echo Windows paths (D:\tmp\*.docx) verbatim; on non-Windows
    // platforms backslashes are literal filename characters, so normalize.
    if (!IS_WINDOWS) fileGlob = fileGlob.replace(/\\/g, '/');
    const glob = new Bun.Glob(fileGlob);
    for await (const entry of glob.scan({ cwd: searchDir, absolute: false })) {
      if (results.length >= max) break;
      await searchOneFile(join(searchDir, entry), searchDir);
    }
  }

  let out = results.length > 0 ? results.join('\n') : `No matches found for "${pattern}"`;
  if (skipped.length > 0) {
    const display = skipped.slice(0, 8);
    const more = skipped.length - 8;
    if (more > 0) display.push(`…等共 ${skipped.length} 个`);
    out += `\n\n[提示] ${skipped.length} 个文件无法解析文本内容（扫描版 PDF / 加密文档 / 旧版二进制 / 超大文件），已跳过：${display.join('、')}\n如需读取这些文件，请单独 read_file 它们查看具体原因。`;
  }

  return {
    id: `tool_${Date.now()}`,
    toolName: 'search_files',
    result: out,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleFindFiles(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const query = String(args.query ?? '').trim();
  if (!query) {
    return ctx.fail(null, start, 'find_files: query 不能为空。请给出要查找的主题词，例如 "学历" 或 "education"。');
  }
  const pathArg = args.path ? String(args.path) : '';
  const searchDir = pathArg.trim() ? await ctx.resolve(pathArg) : await ctx.resolve('.');

  if (!existsSync(searchDir)) {
    return ctx.fail(null, start, `find_files: '${pathArg || '.'}' 不存在。若这是 Windows 绝对路径，请确认路径拼写正确且磁盘上确实存在。`);
  }

  const max = Math.min(Math.max(1, typeof args.maxResults === 'number' ? Math.floor(args.maxResults) : 10), 30);
  const ignoreCase = args.caseSensitive !== true;
  const needles = tokenizeFindQuery(query);
  if (needles.length === 0) {
    return ctx.fail(null, start, `find_files: 无法从查询 "${query}" 中提取有效关键词（只剩助词/停用词）。请换更具体的词，例如 "学历"、"毕业证" 或 "education"。`);
  }

  // ── Stage 0: filename scan (cheap — no content reads) ────────────────
  // Collect every file's path + a filename score = how many needles appear
  // in the (case-folded) basename. A file named 学历证明.pdf is the strongest
  // possible signal and costs zero extraction time.
  type Candidate = {
    rel: string;
    nameScore: number;
    hits: number;
    snippets: string[];
    skipNote?: string;
  };
  const candidates: Candidate[] = [];
  const skipped: string[] = [];

  const fold = (s: string) => (ignoreCase ? s.toLowerCase() : s);
  const nameScoreOf = (name: string): number => {
    const folded = fold(name);
    let score = 0;
    for (const n of needles) if (folded.includes(n)) score++;
    return score;
  };

  // Scan one file for content hits, capturing up to 3 snippet lines. Never
  // returns full file content — that's what read_file is for.
  const scanOneFile = async (entryPath: string, base: string): Promise<Candidate | undefined> => {
    let meta: ReturnType<typeof statSync>;
    try {
      meta = statSync(entryPath);
    } catch {
      return undefined;
    }
    if (!meta.isFile()) return undefined;
    const relPath = pathRelative(base, entryPath) || basename(entryPath);
    const nameScore = nameScoreOf(basename(entryPath));
    if (meta.size > MAX_SEARCH_FILE_BYTES) {
      return { rel: relPath, nameScore, hits: 0, snippets: [], skipNote: `文件 ${(meta.size / 1024 / 1024).toFixed(1)}MB 超过搜索上限 32MB` };
    }
    const bytes = new Uint8Array(await Bun.file(entryPath).arrayBuffer());
    const { text: fileText, note } = await extractFileText(bytes, entryPath);
    if (!fileText.trim() && note) {
      return { rel: relPath, nameScore, hits: 0, snippets: [], skipNote: note };
    }
    let hits = 0;
    const snippets: string[] = [];
    for (const [idx, line] of fileText.split('\n').entries()) {
      const hay = fold(line);
      if (needles.some((n) => hay.includes(n))) {
        hits++;
        if (snippets.length < 3) snippets.push(`${relPath}:${idx + 1}: ${line.trim().slice(0, 200)}`);
      }
    }
    return { rel: relPath, nameScore, hits, snippets };
  };

  // ── Stage 1: ranked content scan with a budget ───────────────────────
  // Content extraction is the expensive part (PDF/DOCX/XLSX all parse).
  // The budget: scan filename-matching files first (highest signal), then
  // keep going until either we've found `max` files with content hits or
  // we've scanned `budget` files total — never the whole tree blindly.
  const budget = max * 6 + 20;
  const found: Candidate[] = [];
  const seen = new Set<string>();

  const consider = async (entryPath: string, base: string): Promise<void> => {
    if (found.length >= max) return;
    if (seen.has(entryPath)) return;
    seen.add(entryPath);
    const cand = await scanOneFile(entryPath, base);
    if (!cand) return;
    const isEmptyHit = cand.snippets.length === 0 && cand.hits === 0 && cand.nameScore === 0;
    if (cand.hits > 0 || cand.nameScore > 0) {
      found.push(cand);
    }
    if (isEmptyHit && cand.skipNote) {
      skipped.push(`${basename(entryPath)}（${cand.skipNote}）`);
    }
  };

  if (statSync(searchDir).isFile()) {
    await consider(searchDir, dirname(searchDir));
  } else {
    // 1) Filename matches first — cheapest and strongest signal.
    const fileGlob = String(args.filePattern || '**/*');
    const globAll = new Bun.Glob(!IS_WINDOWS ? fileGlob.replace(/\\/g, '/') : fileGlob);
    // 三方件默认不在理解范围：搜索目录或 filePattern 明确指名依赖目录才进去。
    const explicitScope = isThirdPartyPath(pathRelative(ctx.workspace, searchDir)) || isThirdPartyPath(fileGlob);
    const allFiles: { entry: string; nameScore: number }[] = [];
    for await (const entry of globAll.scan({ cwd: searchDir, absolute: false })) {
      if (!explicitScope && isThirdPartyPath(entry)) continue;
      const folded = fold(basename(entry));
      let nameScore = 0;
      for (const n of needles) if (folded.includes(n)) nameScore++;
      allFiles.push({ entry, nameScore });
    }
    allFiles.sort((a, b) => b.nameScore - a.nameScore);
    // Only content-scan files whose NAME contains a needle (typically a
    // handful) — the long tail goes to the budgeted phase below so a
    // no-match query never degenerates into a full-tree content scan.
    for (const f of allFiles) {
      if (found.length >= max || f.nameScore === 0) break;
      await consider(join(searchDir, f.entry), searchDir);
    }
    // 2) Fall back to scanning until budget exhausts, size-ascending so the
    //    cheap files get checked before the slow multi-MB documents.
    const unscanned = allFiles
      .filter((f) => !seen.has(join(searchDir, f.entry)))
      .sort((a, b) => {
        const sa = statSafeSize(join(searchDir, a.entry));
        const sb = statSafeSize(join(searchDir, b.entry));
        return sa - sb;
      });
    for (const f of unscanned) {
      if (found.length >= max || seen.size >= budget) break;
      await consider(join(searchDir, f.entry), searchDir);
    }
  }

  // ── Ranking + output ─────────────────────────────────────────────────
  // Sort: content-hit files first (strongest proof), then filename-only
  // matches. Within a tier, more hits wins.
  found.sort((a, b) => {
    const aProof = a.hits > 0 ? 1 : 0;
    const bProof = b.hits > 0 ? 1 : 0;
    if (aProof !== bProof) return bProof - aProof;
    if (a.hits !== b.hits) return b.hits - a.hits;
    return a.rel.localeCompare(b.rel);
  });
  const top = found.slice(0, max);

  let out: string;
  if (top.length === 0) {
    // ── Fallback (兜底) ────────────────────────────────────────────────
    out = `find_files "${query}": 在 ${searchDir} 未找到匹配文件。`;
    const scannedTotal = seen.size;
    out += `\n已扫描 ${scannedTotal} 个文件（${skipped.length} 个无法解析文本，已跳过）。`;
    out += `\n[兜底建议] 换更宽泛的关键词（如 "学历" 的同类词：毕业证/学位/education），关闭大小写（caseSensitive:false），或用 filePattern 缩小范围（如 "*.{docx,pdf,txt}"）；若文件在子目录，可先 list_files 查看目录结构。`;
  } else {
    out = `find_files "${query}": 找到 ${top.length} 个候选文件`;
    const scannedTotal = seen.size;
    out += `（扫描 ${scannedTotal} 个文件，${skipped.length} 个跳过）。以下为最可能包含 "${query}" 的文件，按相关度排序，每个仅附前 3 行命中片段：`;
    top.forEach((c, i) => {
      const tag = c.hits > 0 ? `${c.hits} 处命中` : '仅文件名命中';
      out += `\n\n${i + 1}. ${c.rel}（${tag}${c.nameScore > 0 ? ' · 文件名包含关键词' : ''}）`;
      for (const s of c.snippets) out += `\n   ${s}`;
      if (c.snippets.length === 0) out += `\n   （${c.skipNote ?? '文件名包含关键词，但内容无命中'}）`;
    });
    out += `\n\n[提示] 需查看完整内容时，用 read_file 读取以上文件（可用 startLine/endLine 只读片段）。`;
  }

  if (skipped.length > 0) {
    const display = skipped.slice(0, 8);
    const more = skipped.length - 8;
    if (more > 0) display.push(`…等共 ${skipped.length} 个`);
    out += `\n\n[提示] ${skipped.length} 个文件无法解析文本内容（扫描版 PDF / 加密文档 / 旧版二进制 / 超大文件），已跳过：${display.join('、')}\n如需读取这些文件，请单独 read_file 它们查看具体原因。`;
  }

  return {
    id: `tool_${Date.now()}`,
    toolName: 'find_files',
    result: out,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleListFiles(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const dirPath = await ctx.resolve(String(args.path || '.'));
  const recursive = Boolean(args.recursive);
  const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';

  // Bun.file(dirPath).exists() returns false for DIRECTORIES (Bun.file only
  // resolves regular files) — every real directory was misreported as
  // missing. existsSync + statSync().isDirectory() accept both; statSync
  // follows symlinks, matching how the glob below resolves the cwd.
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    return ctx.fail(null, start, `Directory not found: ${String(args.path || '.')}`);
  }

  const requestedMax = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
    ? Math.floor(args.maxResults)
    : DEFAULT_MAX_LIST_RESULTS;
  const maxResults = Math.min(Math.max(1, requestedMax), ABSOLUTE_MAX_LIST_RESULTS);

  // P3-5：合并旧 glob_files 入口——带 pattern 时只返回匹配文件，路径相对
  // 搜索目录（与旧 glob_files 契约一致）；三方件过滤规则不变。
  if (pattern) {
    const files: string[] = [];
    // 与 find_files 同一约定：模型照抄 Windows 分隔符时，非 Windows 平台上反斜杠是
    // 字面文件名字符，必须归一化；Windows 保持原样交给 Bun.Glob。
    const globPattern = !IS_WINDOWS ? pattern.replace(/\\/g, '/') : pattern;
    const glob = new Bun.Glob(globPattern);
    const explicitScope = isThirdPartyPath(pathRelative(ctx.workspace, dirPath)) || isThirdPartyPath(pattern);
    let truncated = false;
    for await (const entry of glob.scan({ cwd: dirPath, absolute: false, onlyFiles: true })) {
      if (!explicitScope && isThirdPartyPath(entry)) continue;
      if (files.length >= maxResults) {
        truncated = true;
        break;
      }
      files.push(entry);
    }
    files.sort();
    const listing = files.length > 0 ? files.join('\n') : `No files matching "${pattern}"`;
    return {
      id: `tool_${Date.now()}`,
      toolName: 'list_files',
      result: truncated
        ? `${listing}\n\n[截断] 仅显示前 ${maxResults} 项；请缩小 pattern 或提高 maxResults。`
        : listing,
      success: true,
      duration: Date.now() - start,
    };
  }

  const items: string[] = [];
  const glob = new Bun.Glob(recursive ? '**/*' : '*');
  let truncated = false;
  // 三方件默认不在理解范围：请求本身落在依赖目录里（明确指名）才不过滤。
  const explicitScope = isThirdPartyPath(pathRelative(ctx.workspace, dirPath));
  let skippedThirdParty = false;

  for await (const entry of glob.scan({ cwd: dirPath, absolute: false, onlyFiles: false })) {
    if (!explicitScope && isThirdPartyPath(entry)) {
      skippedThirdParty = true;
      continue;
    }
    if (items.length >= maxResults) {
      truncated = true;
      break;
    }
    items.push(entry);
  }

  items.sort();
  const listing = items.length > 0 ? items.join('\n') : '(empty directory)';
  const result = truncated
    ? `${listing}\n\n[截断] 仅显示前 ${maxResults} 项；目录还有更多内容，请缩小 path 或用 pattern 过滤。${skippedThirdParty ? '依赖目录（node_modules 等）默认跳过。' : ''}`
    : listing;
  return {
    id: `tool_${Date.now()}`,
    toolName: 'list_files',
    result,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleCreateDirectory(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const pathArg = String(args.path);
  const dirPath = await ctx.resolve(pathArg);
  const batch = await ctx.captureWriteBatch('create_directory', [pathArg]);

  await mkdir(dirPath, { recursive: true });
  if (!batch.entries[0]?.existed) await ctx.tryFinishWriteBatch(batch, [pathArg]);

  return {
    id: `tool_${Date.now()}`,
    toolName: 'create_directory',
    result: `Created directory: ${String(args.path)}`,
    success: true,
    duration: Date.now() - start,
  };
}

// create_document 的 Node 侧执行路径（此前只下发不执行，调用必得
// "Unknown tool"）。GUI 侧经 save_file_binary（IPC + base64 + Rust 落盘），
// Node 在本进程内直接生成并写盘，参数形状与结果报告文案与 GUI 保持同构
// ——模型在两端看到同一工具契约。
export async function handleCreateDocument(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const format = typeof args.format === 'string' ? args.format.trim() : '';
  const pathArg = typeof args.path === 'string' ? args.path.trim() : '';
  if (!format || !pathArg) {
    return {
      id: `tool_${Date.now()}`,
      toolName: 'create_document',
      error: 'create_document: format 与 path 为必填字段',
      success: false,
      duration: Date.now() - start,
    };
  }

  const bytes = await generateDocument(format, args.spec);
  // 相对路径锚定语义与 Rust resolve_document_path 一致（见该函数注释）；
  // 落点再过 ctx.resolve 拿 symlink 之后的真实路径。报告必须用落盘实路径
  // ——用模型输入报就是「卡片在、文件不在」的 2026-10-11 bug 类。
  // 报告文案走 normalize：Windows 下 ctx.resolve 保留输入里的正斜杠，
  // 报出去 C:\…\docs/报表.xlsx 混分隔符（2026-11-05 CI 判例）——normalize
  // 给平台原生形态，指向同一文件，落盘语义不变。
  const target = normalize(await ctx.resolve(resolveDocumentPath(pathArg, ctx.workspaceGiven ? ctx.workspace : '', ctx.homeDir)));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  invalidateFileReadCache(target);

  return {
    id: `tool_${Date.now()}`,
    toolName: 'create_document',
    result: `文档已生成：${target}（${format.toUpperCase()}，${(bytes.length / 1024).toFixed(1)} KB）`,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleDiffFiles(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
  const pathA = await ctx.resolve(String(args.pathA));
  const pathB = await ctx.resolve(String(args.pathB));
  // Diff can hang on huge files or network-mounted workspaces (a stuck NFS
  // read blocks forever) — bound it with the same timeout/abort treatment as
  // the other subprocess tools instead of stalling the whole agent loop.
  const abort = createAbortController(signal, ctx.commandTimeout);

  try {
    // Windows ships no `diff`; fall back to `git diff --no-index` (Git for
    // Windows ships git.exe) with the same exit-code convention.
    let proc;
    try {
      proc = Bun.spawn(['diff', '-u', pathA, pathB], {
        cwd: ctx.workspace,
        stdout: 'pipe',
        stderr: 'pipe',
        signal: abort.signal,
      });
    } catch {
      proc = Bun.spawn(['git', 'diff', '--no-index', '--', pathA, pathB], {
        cwd: ctx.workspace,
        stdout: 'pipe',
        stderr: 'pipe',
        signal: abort.signal,
      });
    }

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;

    // A killed process may exit non-zero without throwing AbortError —
    // report the real reason (timeout vs caller cancel) explicitly.
    if (abort.signal.aborted) {
      const message = signal?.aborted
        ? 'diff_files cancelled by the caller'
        : `diff_files timed out after ${ctx.commandTimeout}ms`;
      return ctx.fail(null, start, message);
    }

    if (proc.exitCode === 0) {
      return {
        id: `tool_${Date.now()}`,
        toolName: 'diff_files',
        result: '(files are identical)',
        success: true,
        duration: Date.now() - start,
      };
    }

    if (proc.exitCode === 1) {
      return {
        id: `tool_${Date.now()}`,
        toolName: 'diff_files',
        result: stdout.trim() || '(files differ)',
        success: true,
        duration: Date.now() - start,
      };
    }

    return ctx.fail(null, start, stderr.trim() || `diff failed with exit code ${proc.exitCode}`);
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      const message = signal?.aborted
        ? 'diff_files cancelled by the caller'
        : `diff_files timed out after ${ctx.commandTimeout}ms`;
      return ctx.fail(null, start, message);
    }
    return ctx.fail(null, start, err?.message ?? 'diff failed');
  } finally {
    abort.cleanup();
  }
}

export async function handleGlobFiles(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const pattern = String(args.pattern);
  const searchDir = await ctx.resolve(String(args.path || '.'));
  const maxResults = typeof args.maxResults === 'number' ? args.maxResults : 200;

  const results: string[] = [];
  const glob = new Bun.Glob(pattern);
  // 三方件默认不在理解范围：path 落在依赖目录里、或 pattern 本身指名了
  // 依赖目录（如 "node_modules/**"）才算明确请求，否则跳过。
  const explicitScope = isThirdPartyPath(pathRelative(ctx.workspace, searchDir)) || isThirdPartyPath(pattern);

  for await (const entry of glob.scan({ cwd: searchDir, absolute: false, onlyFiles: true })) {
    if (!explicitScope && isThirdPartyPath(entry)) continue;
    if (results.length >= maxResults) break;
    results.push(entry);
  }

  results.sort();

  return {
    id: `tool_${Date.now()}`,
    toolName: 'glob_files',
    result: results.length > 0 ? results.join('\n') : `No files matching "${pattern}"`,
    success: true,
    duration: Date.now() - start,
  };
}

export async function handleReplaceFiles(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const files = Array.isArray(args.files) ? args.files.map(String) : [];
  const oldStr = String(args.oldString);
  const newStr = String(args.newString);
  const allowMultiple = Boolean(args.allowMultiple);

  if (files.length === 0) {
    return ctx.fail(null, start, 'No files specified');
  }

  const results: string[] = [];
  let totalOccurrences = 0;
  let errors = 0;
  const batch = await ctx.captureWriteBatch('replace_files', files);

  for (const filePath of files) {
    try {
      const path = await ctx.resolve(filePath);
      const file = Bun.file(path);
      if (!(await file.exists())) {
        results.push(`✗ ${filePath}: file not found`);
        errors++;
        continue;
      }

      const text = await file.text();
      const occurrences = text.split(oldStr).length - 1;

      if (occurrences === 0) {
        results.push(`− ${filePath}: string not found`);
        continue;
      }

      if (occurrences > 1 && !allowMultiple) {
        results.push(`✗ ${filePath}: found ${occurrences} occurrences — set allowMultiple:true or narrow match`);
        errors++;
        continue;
      }

      const newText = allowMultiple ? text.replaceAll(oldStr, newStr) : text.replace(oldStr, newStr);
      await Bun.write(path, newText);
      invalidateFileReadCache(path);
      results.push(`✓ ${filePath}: replaced ${allowMultiple ? occurrences : 1} occurrence(s)`);
      totalOccurrences += allowMultiple ? occurrences : 1;
    } catch (err: any) {
      results.push(`✗ ${filePath}: ${err?.message ?? String(err)}`);
      errors++;
    }
  }

  const summary = `${results.length} file(s) processed, ${totalOccurrences} replacement(s), ${errors} error(s)`;
  const undoAvailable = totalOccurrences > 0 ? await ctx.tryFinishWriteBatch(batch, files) : false;

  return {
    id: `tool_${Date.now()}`,
    toolName: 'replace_files',
    result: `${summary}${totalOccurrences > 0 && !undoAvailable ? ' (当前写入未提供撤销快照)' : ''}\n${results.join('\n')}`,
    success: errors === 0,
    duration: Date.now() - start,
  };
}
