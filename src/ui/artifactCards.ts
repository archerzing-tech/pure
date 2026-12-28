// src/ui/artifactCards.ts
// Smart result display for generated files. After a turn completes, the files
// the agent actually wrote are surfaced at the END of the final assistant
// bubble as clickable cards. The governing rule is the one a human colleague
// follows: whenever the user would need to ask "改好的文件在哪?", the answer
// must already be on screen —
//   * A file the agent EDITED in place (the file the user handed over) is
//     always shown, whatever its extension.
//   * The single file a build/persist/modify request asked for ("写一个脚本",
//     "把结果保存成文件", "把这个文件改成xxx") is always shown.
//   * Other single final deliverables are shown as clickable cards.
//   * Multiple office/text files are shown as cards only when there are at most
//     MAX_FILE_CARDS of them; helper scripts are omitted unless explicitly
//     requested as the deliverable.
//   * A multi-file project is represented by one clickable workspace-directory
//     link, so a generated project never floods the transcript with cards.
//   * Intermediate byproducts (raw data dumps, scratch files) and folders are
//     deliberately omitted — nobody needs to be told where the temp files went.
// Artifacts are collected from successful write_file / edit_file /
// replace_files tool results during one send() turn — see chat.ts's ToolResult
// handler. Rendering is deliberately declarative (the
// planArtifactDisplay decision is a pure function) so the threshold logic is
// unit-testable without a DOM.

import { resolvePathForOpen, openPathLink } from './pathLink';
import { assetUrlFor } from './assetUrl';
import { mountLottie } from './lottiePlayer';
import { isTauriRuntime, tauriInvoke } from '../shared/tauri';
import { copyTextToClipboard } from '../shared/clipboard';
import { showToast as toast } from '../shared/toast';
import { t } from '../shared/i18n';
import { richPresentationEnabled } from '../shared/presentationPack';

export interface ArtifactItem {
  /** Generated file path as the tool received it. */
  path: string;
  /** How this file came to exist. 'edit' = an existing file the agent modified
   * in place (edit_file / replace_files) — the strongest "the user must be
   * told where this ended up" signal, because it is the very file the user
   * put on the table. 'create' = newly written. Legacy persisted items have
   * no op and are treated like 'create'. */
  op?: 'edit' | 'create';
}

export const MAX_FILE_CARDS = 10;

export interface ArtifactDisplayOptions {
  /** The user's request for this turn, used to hide implementation byproducts. */
  userRequest?: string;
  /** The producing session's workspace. Pinned onto every card so opening the
   * artifact resolves against the session that WROTE the file — not against
   * whichever conversation is visible when the card is clicked (the two differ
   * whenever a background session finished while another chat was open). */
  workspace?: string;
}

export type ArtifactDisplay =
  | { mode: 'none' }
  | { mode: 'files'; items: ArtifactItem[] }
  | { mode: 'project'; items: ArtifactItem[] };

/**
 * True when a written file is an INTERMEDIATE byproduct of an information
 * query rather than a user-facing deliverable — e.g. data the model fetched
 * and stashed to disk mid-task (weather_raw.js, raw_*.json, *.raw), or
 * editor/tool scratch files (*.tmp, *.bak, ~). Such files are stripped from
 * the end-of-turn result cards so the transcript only surfaces artifacts the
 * user actually asked for.
 */
export function isIntermediateArtifact(path: string): boolean {
  const leaf = path.split(/[\\/]+/).pop() ?? path;
  const lower = leaf.toLowerCase();
  // Raw-data dump naming the model invents while answering lookups
  // (weather_raw.js, raw_data.json, result.raw, *_raw.sql …).
  if (lower.includes('_raw') || lower.includes('.raw') || lower.startsWith('raw_')) return true;
  // Common scratch / temp-file suffixes.
  if (/(?:^|\.)(tmp|temp|bak|swp|part|crdownload|orig)$/.test(lower)) return true;
  if (lower.endsWith('~')) return true;
  return false;
}

// Data-like extensions that pair with a `*_raw.*` sibling.
const DATA_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'json', 'txt', 'csv', 'tsv', 'yaml', 'yml', 'xml', 'sql', 'md', 'markdown']);

/**
 * True when `path` is the "tidy" sibling of a raw-data dump written in the
 * same turn: models commonly stash BOTH `{topic}_raw.<ext>` (raw fetch) and
 * `{topic}.js` / `{topic}.json` (processed copy) while answering a lookup.
 * When the pair appears together, neither is a user-facing deliverable.
 * Real artifacts (game.html, index.html, …) are never matched — the sibling
 * must be a data-like extension and the raw twin must share the exact stem.
 */
export function isDataDumpPair(path: string, allPaths: string[]): boolean {
  const leaf = path.split(/[\\/]+/).pop() ?? path;
  const dot = leaf.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = leaf.slice(dot + 1).toLowerCase();
  if (!DATA_EXTENSIONS.has(ext)) return false;
  const stem = leaf.slice(0, dot).toLowerCase();
  return allPaths.some((other) => {
    if (other === path) return false;
    const otherLeaf = (other.split(/[\\/]+/).pop() ?? other).toLowerCase();
    const otherDot = otherLeaf.lastIndexOf('.');
    if (otherDot <= 0) return false;
    return otherLeaf.slice(0, otherDot) === `${stem}_raw`;
  });
}

const CARD_FRIENDLY_EXTENSIONS = new Set([
  // Office and plain-text documents.
  'md', 'markdown', 'txt', 'pdf', 'doc', 'docx', 'rtf', 'odt', 'tex', 'org',
  'ppt', 'pptx', 'odp', 'xls', 'xlsx', 'ods', 'csv', 'tsv',
  // Standalone HTML and shell/script documents explicitly intended for direct
  // opening. General source files stay project-level when there is more than
  // one artifact, avoiding a card wall for coding projects.
  'html', 'htm', 'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1',
]);

const FINAL_DELIVERABLE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'heic', 'lot', 'lottie',
  'md', 'markdown', 'txt', 'pdf', 'doc', 'docx', 'rtf', 'odt', 'tex', 'org',
  'ppt', 'pptx', 'odp', 'xls', 'xlsx', 'ods', 'csv', 'tsv', 'html', 'htm',
]);

const SCRIPT_OR_SOURCE_EXTENSIONS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'rb', 'php', 'rs', 'go', 'java',
  'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'css', 'scss', 'sass', 'sh', 'bash', 'zsh',
  'bat', 'cmd', 'ps1', 'json', 'yaml', 'yml', 'xml', 'sql', 'vue', 'svelte',
]);

export function isCardFriendlyArtifact(path: string): boolean {
  const leaf = path.split(/[\\/]+/).pop() ?? path;
  const dot = leaf.lastIndexOf('.');
  return dot > 0 && CARD_FRIENDLY_EXTENSIONS.has(leaf.slice(dot + 1).toLowerCase());
}

function artifactExtension(path: string): string {
  const leaf = path.split(/[\\/]+/).pop() ?? path;
  const dot = leaf.lastIndexOf('.');
  return dot > 0 ? leaf.slice(dot + 1).toLowerCase() : '';
}

export function isFinalDeliverableArtifact(path: string): boolean {
  return FINAL_DELIVERABLE_EXTENSIONS.has(artifactExtension(path));
}

function isScriptOrSourceArtifact(path: string): boolean {
  return SCRIPT_OR_SOURCE_EXTENSIONS.has(artifactExtension(path));
}

function requestLooksLikeProject(request: string): boolean {
  return /(?:项目|工程|网站|网页应用|web\s*app|website|应用|app|dashboard|系统|project|coding)/i.test(request);
}

/** True when the request IMPERATIVELY asks to build code ("开发一个爬虫",
 * "写一个脚本") even without a project noun. Distinguishes a real multi-file
 * build from a lookup/planning request that only left stashed data files. */
function requestLooksLikeBuild(request: string): boolean {
  return /(?:请|帮我|麻烦你|给我)?(?:编写|编|写|开发|制作|创建|搭建|实现|构建|做一个|做个|写一个|写个|开发一个|实现一个|写段|搭一个|重构|重写|修复|部署|迁移)/i.test(request.slice(0, 80));
}

/**
 * True when the request asks to produce, persist, or change a file — the
 * situations where a human colleague would ALWAYS end with "文件在 xxx":
 *  - build verbs ("写一个脚本", "开发一个工具")
 *  - persist verbs, anywhere in the sentence ("把结果保存成文件",
 *    "导出成 csv", "打包成 zip")
 *  - modify verbs on an existing file ("把这个文件改成多环境",
 *    "修复 config.yaml", "优化一下这个脚本")
 * A lookup/planning request ("帮我制定旅游规划") matches none of these — its
 * stray data files stay hidden.
 */
function requestAsksForFileChange(request: string): boolean {
  if (!request) return false;
  if (requestLooksLikeBuild(request)) return true;
  return /(?:保存|存成|存为|存到|存入|存个|另存|写进|写入|写出|导出|输出|落盘|打包|压缩|归档|保存为|导出为|改成|改为|换成|替换成|更新|调整|修改|修复|修复掉|优化|完善|重构|fix|update|modify|refactor|improve|save|export|archive|zip)/i.test(request);
}

function requestLooksLikeFinalVisualOrDocument(request: string): boolean {
  return /(?:画|绘制|图片|图像|插画|海报|封面|文档|报告|word|ppt|excel|表格|pdf|markdown|文本)/i.test(request);
}

function requestExplicitlyRequestsScript(request: string): boolean {
  if (requestLooksLikeFinalVisualOrDocument(request) && !/(?:脚本|python|javascript|typescript|shell|bash)\s*(?:文件|脚本)?\s*(?:本身|代码|程序)/i.test(request)) return false;
  return /(?:写|编写|生成|创建|实现|开发|write|create|generate|build|implement).{0,24}(?:python|javascript|typescript|js|jsx|ts|tsx|脚本|shell|bash|powershell|script)/i.test(request);
}

const WEB_IMPLEMENTATION_EXTENSIONS = new Set([
  'html', 'htm', 'css', 'scss', 'sass', 'less',
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'vue', 'svelte',
]);

/** 可被“修订回合”继承的文档类交付物（不含网页/图片/源码脚本）。 */
const DOCUMENT_DELIVERABLE_EXTENSIONS = new Set([
  'pptx', 'ppt', 'docx', 'doc', 'xlsx', 'xls', 'pdf', 'md', 'markdown',
  'txt', 'csv', 'tsv', 'odt', 'rtf', 'tex', 'org', 'odp', 'ods',
]);
const AUX_VISUAL_EXTENSIONS = new Set([
  'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'ico', 'lot', 'lottie',
]);

function isWebImplementationPath(path: string): boolean {
  return WEB_IMPLEMENTATION_EXTENSIONS.has(artifactExtension(path));
}

function isDocumentDeliverablePath(path: string): boolean {
  return DOCUMENT_DELIVERABLE_EXTENSIONS.has(artifactExtension(path));
}

function requestLooksLikeWebRevision(request: string): boolean {
  return /(?:网站|网页|页面|前端|界面|web\s*app|website|webpage|web\s*page|\bui\b)/i.test(request);
}

function requestLooksLikeRevision(request: string): boolean {
  if (!request) return false;
  // 修订请求多为口语短句（「字体调大一点」「加一副架构图」「把标题换掉」），
  // 只列「修改/调整」会漏；但单字「加/改」在首次构建里也常见（「做一个网站
  // 并加上登录」），所以只认搭配了对象补语的修订动词，不用裸单字。
  return /(?:修改|改成|改为|改一下|改掉|改改|改得|改[深浅大小高低亮暗长短宽窄]|调整|调[大小高低亮暗快慢深浅长短]|调一下|调成|调为|换一下|换成|换掉|换了|替换|删掉|删除|去掉|移除|增加|添加|补充|补齐|加(?:一|个|副|张|页|段|行|点|些|上|入|到|进|两)|精简|完善|微调|重做|重新|不满意|第二版|再改|更新|优化|修复|美化|丰富|重排|润色|修订|update|change|modify|adjust|fix|refine|polish|improve|edit|revise|redo|tweak|remove|delete|add)/i.test(request);
}

function requestLooksLikeCodeTask(request: string): boolean {
  return /(?:代码|函数|接口|数据库|脚本|测试|报错|编译|构建|部署|组件|模块|仓库|git|npm|bun|python|node|javascript|typescript|bug|api|sql|\.ts\b|\.js\b|\.py\b)/i.test(request);
}

function dedupeArtifacts(items: ArtifactItem[]): ArtifactItem[] {
  const seen = new Set<string>();
  const out: ArtifactItem[] = [];
  for (const item of items) {
    const key = item.path.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export interface ReconcileArtifactsOptions {
  /** 本轮用户请求。 */
  userRequest?: string;
  /** 本轮开始前会话里已有的产物（用于修订回合找回上一版文档路径与识别网页项目）。 */
  priorArtifacts?: ArtifactItem[];
}

/**
 * 回合收尾前对产物清单做一次语义校正（2026-12-26 用户反馈）：
 *  - 网页/前端项目的修订回合只改了 html/css/js 等实现文件时，用户直接刷新页面
 *    即可，不再把改动的源码文件铺成产物卡；文档类交付物照常保留。
 *  - 文档/演示文稿的修订回合如果只改了生成脚本（或根本没写文档工具），不能因此
 *    丢掉用户要打开的那份文档——把上一版文档路径捞回来当本轮交付卡（更新后同一
 *    路径，用户点开就是新版），帮助桩脚本仍然隐藏。
 * 返回替换后的本轮产物清单；空数组表示本轮不显示/不持久化产物卡。
 */
export function reconcileTurnArtifacts(items: ArtifactItem[], options: ReconcileArtifactsOptions = {}): ArtifactItem[] {
  const request = options.userRequest?.trim() ?? '';
  const prior = options.priorArtifacts ?? [];
  if (!request) return items;

  // 网页/前端改版：必须已有网页项目上下文（历史产物里有网页实现文件），或
  // 本轮直接改了已存在的网页实现文件（op=edit）。不能只看请求里出现「网站+
  // 加/改」——首次构建「做一个网站并加上登录」也会命中，会把新产物全藏掉。
  // 同一会话先做网站后再改文档也要分清：本轮没碰网页实现文件、请求也不提
  // 网页时，不能因为历史里有 html 就把文档修订卡吞掉。
  const priorHasWeb = prior.some(a => isWebImplementationPath(a.path));
  const touchesWebFiles = items.some(a => isWebImplementationPath(a.path));
  const webContext = (touchesWebFiles && (priorHasWeb || items.some(a => isWebImplementationPath(a.path) && a.op === 'edit')))
    || (priorHasWeb && requestLooksLikeWebRevision(request));
  if (webContext && requestLooksLikeRevision(request)) {
    const kept = items.filter(item => !isWebImplementationPath(item.path));
    if (!kept.some(item => isDocumentDeliverablePath(item.path) || AUX_VISUAL_EXTENSIONS.has(artifactExtension(item.path)))) {
      return [];
    }
    return dedupeArtifacts(kept);
  }

  if (!requestLooksLikeRevision(request)) return items;

  const priorDocs = dedupeArtifacts(prior.filter(a => isDocumentDeliverablePath(a.path)));
  if (priorDocs.length === 0) return items;

  const requestDocHint = requestLooksLikeFinalVisualOrDocument(request)
    || /(?:第\s*[一二三四五六七八九十0-9]+\s*页|幻灯片|版式|字体|配色|标题|段落|目录|封面)/i.test(request);
  const docRevision = requestDocHint || !requestLooksLikeCodeTask(request);
  if (!docRevision) return items;

  const currentMainDocs = items.filter(a => isDocumentDeliverablePath(a.path));
  if (currentMainDocs.length > 0) {
    // 当前回合用工具写出了新版文档：丢掉同回合改的 helper 脚本，保留文档卡。
    return dedupeArtifacts(items.filter(a => !isScriptOrSourceArtifact(a.path)));
  }
  const currentVisuals = items.filter(a => AUX_VISUAL_EXTENSIONS.has(artifactExtension(a.path)));
  if (currentVisuals.length > 0) {
    // 文档里追加图（如 md 加架构图）：保留本轮新图 + 上一版文档。
    return dedupeArtifacts([...currentVisuals, ...priorDocs]);
  }
  // 只改了生成脚本 / 用命令重生成：把上一版文档路径作为本轮交付卡送回。
  return dedupeArtifacts(priorDocs);
}

function compactArtifactFiles(items: ArtifactItem[]): ArtifactDisplay {
  if (items.length === 0) return { mode: 'none' };
  if (items.length === 1 || (items.length <= MAX_FILE_CARDS && items.every(item => isCardFriendlyArtifact(item.path)))) {
    return { mode: 'files', items };
  }
  return { mode: 'project', items };
}

/** Dedupe + strip intermediate artifacts (raw dumps, scratch files) and data
 * dump pairs. Shared by planArtifactDisplay and computeProjectDir so both see
 * only the user-facing artifacts. */
function keptArtifacts(items: ArtifactItem[]): ArtifactItem[] {
  const all = items.map((item) => item.path);
  const seen = new Set<string>();
  return items.filter((item) => {
    const path = item.path.trim();
    if (!path) return false;
    const key = path.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
    if (seen.has(key)) return false;
    seen.add(key);
    if (isIntermediateArtifact(path)) return false;
    if (isDataDumpPair(path, all)) return false;
    return true;
  });
}

/**
 * Locate the real project directory the agent generated, given the files it
 * wrote this session. When every kept artifact lives under the SAME top-level
 * subfolder (e.g. all under `my-app/`), that folder is the project directory
 * and the directory card should point there, NOT at the workspace root. Returns
 * the relative subfolder (e.g. `my-app`) or `null` when files are spread across
 * the workspace root (caller falls back to the workspace path).
 *
 * `workspace` is the session workspace: artifacts often carry ABSOLUTE paths
 * (`D:/tmp/proj/a.ts`, `/tmp/proj/a.ts`) because the model wrote them that
 * way. Without relativizing first, the drive letter `D:` — or the root folder
 * `tmp` — becomes the "project directory" and the card renders as
 * `<workspace>/D:` (真机 2026-12-06 判例：项目目录卡显示 D:\tmp\walltest/D:).
 */
export function computeProjectDir(items: ArtifactItem[], workspace?: string): string | null {
  const kept = keptArtifacts(items);
  if (kept.length === 0) return null;
  const ws = (workspace ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  const firstSegments = kept.map((item) => {
    let p = item.path.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    const absolute = p.startsWith('/') || /^[A-Za-z]:\//.test(p) || p.startsWith('~');
    if (absolute) {
      const resolved = resolvePathForOpen(item.path, workspace).replaceAll('\\', '/');
      // 工作区之外的文件不构成项目目录：退回工作区卡，别把盘符当子目录。
      if (!ws || !(resolved.toLowerCase() === ws.toLowerCase()
        || resolved.toLowerCase().startsWith(`${ws.toLowerCase()}/`))) return '';
      p = resolved.slice(ws.length).replace(/^\/+/, '');
      if (!p) return ''; // 文件就在工作区根上
    }
    const idx = p.indexOf('/');
    return idx >= 0 ? p.slice(0, idx) : ''; // '' means the file is at the workspace root
  });
  // Any file at the root, or multiple different top-level folders → not one
  // project subdir; the caller uses the workspace root.
  if (firstSegments.some((seg) => seg === '')) return null;
  const first = firstSegments[0];
  if (!firstSegments.every((seg) => seg === first)) return null;
  return first;
}

/** Choose a compact end-of-turn presentation without exposing implementation files. */
export function planArtifactDisplay(items: ArtifactItem[], options: ArtifactDisplayOptions = {}): ArtifactDisplay {
  const kept = keptArtifacts(items);
  if (kept.length === 0) return { mode: 'none' };

  const request = options.userRequest?.trim() ?? '';
  const explicitScript = request.length > 0 && requestExplicitlyRequestsScript(request);
  const projectRequest = request.length > 0 && requestLooksLikeProject(request);
  const finalDeliverables = kept.filter(item => isFinalDeliverableArtifact(item.path));
  const hasImplementationFiles = kept.some(item => isScriptOrSourceArtifact(item.path));

  // 项目级构建只给入口（2026-12-06 用户定案）：项目里改了配置、又写了十几个
  // 文件时，「有一个文件是 edit」的旧分支会先命中，把整仓摊成卡墙，入口反而
  // 被埋掉。一个项目就是一个入口——项目目录卡；文档/视觉类请求不受此限（报告
  // 与图纸本身就是逐个交付物）。
  if (!explicitScript && projectRequest && !requestLooksLikeFinalVisualOrDocument(request) && kept.length > 1) {
    return { mode: 'project', items: kept };
  }

  // ── Human rules, before any extension heuristics ──
  // A colleague who edits a file you handed them, or writes the one file you
  // asked for, ALWAYS ends with where the file is — regardless of whether its
  // extension "looks like a deliverable". Source/data extensions only decide
  // presentation for AMBIGUOUS writes (stashed lookups, helper scripts), never
  // for these:
  //   1. Edited-in-place files (edit_file / replace_files): the strongest
  //      signal there is — this is the file the user put on the table.
  //   2. The lone artifact of a build/persist/modify request ("写一个脚本",
  //      "把结果保存成文件", "把这个文件改成多环境"): it IS the deliverable.
  //      Exception: when the request's object is a visual/document product
  //      ("制作一张海报") and the only file left is a script, the script was
  //      the means, not the point — showing it would read as "this is your
  //      poster". Nothing survives, as before.
  // Both stay under the card ceiling; a bigger mixed turn falls through to the
  // project-directory link below, which still names a location.
  const edits = kept.filter((item) => item.op === 'edit');
  const singleDeliverable = kept.length === 1
    && requestAsksForFileChange(request)
    && !(requestLooksLikeFinalVisualOrDocument(request) && isScriptOrSourceArtifact(kept[0].path));
  if ((edits.length > 0 || singleDeliverable) && kept.length <= MAX_FILE_CARDS) {
    return { mode: 'files', items: kept };
  }

  // For visual/document tasks, implementation files are working material. Only
  // the requested final files remain visible; if none survived, show nothing.
  if (!explicitScript && requestLooksLikeFinalVisualOrDocument(request) && finalDeliverables.length > 0) {
    return compactArtifactFiles(finalDeliverables);
  }
  if (!explicitScript && requestLooksLikeFinalVisualOrDocument(request) && hasImplementationFiles) {
    return { mode: 'none' };
  }

  // A coding/project request is represented by its directory, never by a wall
  // of source/config cards. This takes precedence even when README/index.html
  // is also present in the generated project.
  if (!explicitScript && projectRequest && hasImplementationFiles) {
    return { mode: 'project', items: kept };
  }

  // Without request context (legacy snapshots), a final document/image next to
  // source files is still safely reduced to the user-facing deliverables.
  if (!explicitScript && finalDeliverables.length > 0 && finalDeliverables.length < kept.length) {
    return compactArtifactFiles(finalDeliverables);
  }

  if (!explicitScript && hasImplementationFiles && kept.every(item => isScriptOrSourceArtifact(item.path))) {
    // Only source/data files remain. A real multi-file build → directory link;
    // a non-build request that only left stashed data behind → nothing.
    if (request.length === 0 || requestLooksLikeBuild(request)) {
      return kept.length === 1 ? { mode: 'none' } : { mode: 'project', items: kept };
    }
    return { mode: 'none' };
  }

  return compactArtifactFiles(kept);
}

// ── DOM rendering ──

// Icons mirror the composer's paste chips: a tinted icon cell whose glyph AND
// color follow the FILE FORMAT (code / image / doc / data / archive), so a
// saved-file card reads like its upload counterpart.
const FILE_ICON =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M3 1.5h6l3.5 3.5v9a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5z" fill="none" stroke="currentColor" stroke-linejoin="round"/><path d="M9 1.5V5h3.5" fill="none" stroke="currentColor" stroke-linejoin="round"/></svg>';
const CODE_ICON =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5 2.5 8 6 12.5"/><path d="M10 3.5 13.5 8 10 12.5"/></svg>';
const IMAGE_ICON =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.5" cy="6.5" r="1.2"/><path d="M2.5 11.5 6 8l2.5 2.5 2-2 3 3"/></svg>';
const DOC_ICON =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 2h6L13 5.5V13a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"/><path d="M9.5 2v3.5H13"/><path d="M5.5 8.5h5M5.5 11h5"/></svg>';
const DATA_ICON =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M6 6.5V13"/></svg>';
const ARCHIVE_ICON =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6 4 3.5h8l1 2.5v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6z"/><path d="M6.5 8h3"/></svg>';
const OPEN_HINT_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 3.5H3a.5.5 0 0 0-.5.5v9a.5.5 0 0 0 .5.5h9a.5.5 0 0 0 .5-.5v-3.5"/><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5 8 8"/></svg>';
const PROJECT_ICON =
  '<svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.5h4l1.5 1.8h7.5v7.2a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"/><path d="M2.5 5.5v-1a1 1 0 0 1 1-1h3l1.5 1.8h5.5"/></svg>';

/**
 * Pick a format icon (glyph + tint class) for a file path so the card reads
 * like the composer's paste chips. Unknown extensions fall back to the
 * generic file glyph.
 */
const nativeIconCache = new Map<string, string | null>();
const nativeIconRequests = new Map<string, Promise<string | null>>();
const MAX_NATIVE_ICON_CACHE = 128;

function cacheNativeIcon(path: string, icon: string | null): void {
  // Keep this cache bounded: a long session can surface many generated paths,
  // and native icon data URLs are held as full strings rather than tiny handles.
  nativeIconCache.delete(path);
  nativeIconCache.set(path, icon);
  while (nativeIconCache.size > MAX_NATIVE_ICON_CACHE) {
    const oldest = nativeIconCache.keys().next().value;
    if (oldest === undefined) break;
    nativeIconCache.delete(oldest);
  }
}

async function nativeFileIcon(path: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const resolved = resolvePathForOpen(path);
  if (!resolved) return null;
  if (nativeIconCache.has(resolved)) {
    const value = nativeIconCache.get(resolved) ?? null;
    // LRU touch so frequently revisited artifacts remain cheap to render.
    cacheNativeIcon(resolved, value);
    return value;
  }
  const pending = nativeIconRequests.get(resolved);
  if (pending) return pending;
  const request = tauriInvoke<string>('get_file_icon', { path: resolved })
    .then((icon) => {
      const value = icon.startsWith('data:image/') ? icon : null;
      cacheNativeIcon(resolved, value);
      return value;
    })
    .catch(() => {
      cacheNativeIcon(resolved, null);
      return null;
    })
    .finally(() => nativeIconRequests.delete(resolved));
  nativeIconRequests.set(resolved, request);
  return request;
}

export function artifactKindLabel(path: string): string {
  const leaf = path.split(/[\\/]+/).pop() ?? '';
  const dot = leaf.lastIndexOf('.');
  const ext = dot > 0 ? leaf.slice(dot + 1).toUpperCase() : '';
  return ext || t('artifacts.file');
}

export function fileIconMeta(path: string): { svg: string; cls: string } {
  const leaf = path.split(/[\\/]+/).pop() ?? '';
  const dot = leaf.lastIndexOf('.');
  const ext = dot > 0 ? leaf.slice(dot + 1).toLowerCase() : '';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp', 'avif', 'heic', 'lot', 'lottie'].includes(ext)) return { svg: IMAGE_ICON, cls: 'artifact-icon-img' };
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'css', 'scss', 'sass', 'html', 'htm', 'py', 'rs', 'go', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'bash', 'zsh', 'zig', 'swift', 'vue', 'svelte'].includes(ext)) return { svg: CODE_ICON, cls: 'artifact-icon-code' };
  if (['md', 'markdown', 'txt', 'pdf', 'doc', 'docx', 'rtf', 'tex', 'org'].includes(ext)) return { svg: DOC_ICON, cls: 'artifact-icon-doc' };
  if (['csv', 'tsv', 'xlsx', 'xls', 'sql', 'db', 'sqlite', 'parquet'].includes(ext)) return { svg: DATA_ICON, cls: 'artifact-icon-data' };
  if (['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz'].includes(ext)) return { svg: ARCHIVE_ICON, cls: 'artifact-icon-archive' };
  return { svg: FILE_ICON, cls: '' };
}

/** Card title: the leaf name; secondary line: the path as written. */
function splitNamePath(path: string): { name: string; rest: string } {
  const trimmed = path.trim().replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (idx < 0) return { name: trimmed, rest: '' };
  return { name: trimmed.slice(idx + 1), rest: trimmed.slice(0, idx + 1) };
}

/** Raster formats the core artifact card can show straight through an <img>. */
const RASTER_PREVIEW_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'avif', 'ico']);
const LOTTIE_PREVIEW_EXTENSIONS = new Set(['lot', 'lottie']);
/** P3-2：WebP 与 Lottie 属于富呈现表现包；包关闭时仍显示可点击文件卡，
 *  但不挂内联富预览（核心保留基础图片/文件卡）。 */
const RICH_PREVIEW_EXTENSIONS = new Set(['webp', 'lot', 'lottie']);

/** True when a model-written file gets an inline thumbnail in its artifact card. */
export function hasInlineArtifactPreview(path: string): boolean {
  const ext = artifactExtension(path);
  if (ext === 'svg' || RASTER_PREVIEW_EXTENSIONS.has(ext)) return true;
  return richPresentationEnabled() && RICH_PREVIEW_EXTENSIONS.has(ext);
}

/**
 * Best-effort inline preview for a model-written picture: SVG (rendered via an
 * <img> data URL so scripts never run), raster images including WebP (loaded
 * through asset://), and Lottie animations (.lot / .lottie played by
 * lottiePlayer). The clickable card still works when preview fails.
 */
async function previewArtifact(path: string, card: HTMLElement, ext: string): Promise<void> {
  const resolved = resolvePathForOpen(path);
  if (!resolved) return;
  const isAbsolute = resolved.startsWith('/') || resolved.startsWith('~') || /^[A-Za-z]:[\\/]/.test(resolved);
  if (!isAbsolute) return;
  const preview = document.createElement('span');
  preview.className = 'artifact-card-preview';
  if (LOTTIE_PREVIEW_EXTENSIONS.has(ext)) {
    const host = document.createElement('span');
    host.className = 'md-lottie';
    preview.appendChild(host);
    card.insertBefore(preview, card.firstChild);
    void mountLottie(host, resolved);
    return;
  }
  if (RASTER_PREVIEW_EXTENSIONS.has(ext)) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = assetUrlFor(resolved);
    preview.appendChild(img);
    card.insertBefore(preview, card.firstChild);
    return;
  }
  const idx = Math.max(resolved.lastIndexOf('/'), resolved.lastIndexOf('\\'));
  if (idx <= 0) return;
  const workspace = resolved.slice(0, idx);
  try {
    const content = await tauriInvoke<string>('read_file', { workspace, path: resolved });
    if (!content || !/<svg[\s>]/i.test(content)) return;
    const bytes = new TextEncoder().encode(content);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    const img = document.createElement('img');
    img.alt = '';
    img.src = `data:image/svg+xml;base64,${btoa(bin)}`;
    preview.appendChild(img);
    card.insertBefore(preview, card.firstChild);
  } catch {
    // Preview is best-effort; the clickable card still works.
  }
}

/**
 * Build one generated-file card. The native button semantics provide
 * Enter/Space activation and the hover hint makes the action discoverable.
 */
function createArtifactCard(item: ArtifactItem, workspace?: string): HTMLButtonElement | null {
  const path = item.path;
  if (!path) return null;
  const meta = fileIconMeta(path);

  const card = document.createElement('button');
  card.type = 'button';
  card.className = `artifact-card ${meta.cls}`;
  card.setAttribute('data-path', path);
  if (workspace !== undefined) card.setAttribute('data-workspace', workspace);
  card.title = t('artifacts.clickHint');
  card.setAttribute('aria-label', `${t('artifacts.openFile')}: ${path}`);
  card.innerHTML =
    `<span class="artifact-icon artifact-icon-loading ${meta.cls}">${meta.svg}</span>` +
    `<span class="artifact-text"><span class="artifact-name"><span class="artifact-name-text"></span></span><span class="artifact-path"></span><span class="artifact-meta"><span class="artifact-kind"></span><span class="artifact-action"></span></span></span>` +
    `<span class="artifact-open-hint" aria-hidden="true">${OPEN_HINT_ICON}</span>`;
  const iconEl = card.querySelector<HTMLElement>('.artifact-icon')!;
  void nativeFileIcon(path).then((icon) => {
    if (!icon || !iconEl.isConnected) return;
    iconEl.classList.add('artifact-icon-native');
    iconEl.innerHTML = '<img src="" alt="" aria-hidden="true">';
    iconEl.querySelector<HTMLImageElement>('img')!.src = icon;
  }).finally(() => {
    iconEl.classList.remove('artifact-icon-loading');
  });
  const nameEl = card.querySelector<HTMLElement>('.artifact-name')!;
  const nameTextEl = card.querySelector<HTMLElement>('.artifact-name-text')!;
  const pathEl = card.querySelector<HTMLElement>('.artifact-path')!;
  const kindEl = card.querySelector<HTMLElement>('.artifact-kind')!;
  const actionEl = card.querySelector<HTMLElement>('.artifact-action')!;
  const { name, rest } = splitNamePath(path);
  nameTextEl.textContent = name || path;
  pathEl.textContent = rest;
  kindEl.textContent = artifactKindLabel(path);
  actionEl.textContent = t('artifacts.openAction');
  card.addEventListener('click', () => openPathLink(path, workspace));
  // Inline preview for model-written pictures/animation files (the write_file
  // fallback path) so the media still renders in the chat even when the model
  // chose to save a file instead of emitting a fence.
  if (hasInlineArtifactPreview(path) && isTauriRuntime()) {
    void previewArtifact(path, card, artifactExtension(path));
  }
  return card;
}

/** Render one project-directory card instead of expanding a project into file cards.
 * The card points at the generated project subdirectory (computeProjectDir) — not
 * always the workspace root — and offers both "reveal in file manager" and a
 * copy-path action. */
function createProjectDirectoryLink(projectPath: string, workspace?: string): HTMLElement {
  const target = projectPath.trim() || '.';
  const resolved = resolvePathForOpen(target, workspace).replace(/[\\/]\.$/, '') || target;

  const card = document.createElement('div');
  card.className = 'artifact-project-link';
  card.title = `${t('artifacts.openDir')}: ${resolved}`;
  card.setAttribute('aria-label', `${t('artifacts.openDir')}: ${resolved}`);
  card.addEventListener('click', () => openPathLink(target, workspace));

  const icon = document.createElement('span');
  icon.className = 'artifact-project-icon';
  icon.innerHTML = PROJECT_ICON;

  const text = document.createElement('span');
  text.className = 'artifact-project-text';
  const label = document.createElement('span');
  label.className = 'artifact-project-label';
  label.textContent = t('artifacts.project');
  const path = document.createElement('span');
  path.className = 'artifact-project-path';
  path.textContent = resolved;
  const count = document.createElement('span');
  count.className = 'artifact-project-count';
  count.textContent = t('artifacts.projectContents');
  text.append(label, path, count);

  const actions = document.createElement('span');
  actions.className = 'artifact-project-actions';
  const hint = document.createElement('span');
  hint.className = 'artifact-open-hint';
  hint.setAttribute('aria-hidden', 'true');
  hint.innerHTML = OPEN_HINT_ICON;
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'artifact-project-copy';
  copy.textContent = t('artifacts.copyDir');
  copy.addEventListener('click', (e) => {
    e.stopPropagation();
    void copyTextToClipboard(resolved).then((ok) => toast(ok ? t('path.copied') : t('path.copyFailed')));
  });
  actions.append(hint, copy);

  card.append(icon, text, actions);
  return card;
}

/**
 * Append the compact generated-result presentation into `host`. Folders are
 * filtered before this function is called and again by planArtifactDisplay as
 * a defensive boundary. `projectPath` is absolute for live turns when known;
 * '.' resolves through the active session workspace during replay.
 */
export function renderArtifactCards(
  host: HTMLElement,
  items: ArtifactItem[],
  projectPath = '.',
  options: ArtifactDisplayOptions = {},
): void {
  const plan = planArtifactDisplay(items, options);
  if (plan.mode === 'none') return;

  const wrap = document.createElement('div');
  wrap.className = plan.mode === 'project' ? 'artifact-project' : 'artifact-cards';
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', plan.mode === 'project' ? t('artifacts.project') : t('artifacts.group'));

  if (plan.mode === 'project') {
    wrap.appendChild(createProjectDirectoryLink(projectPath, options.workspace));
  } else {
    for (const item of plan.items) {
      const card = createArtifactCard(item, options.workspace);
      if (card) wrap.appendChild(card);
    }
  }

  host.appendChild(wrap);
}
